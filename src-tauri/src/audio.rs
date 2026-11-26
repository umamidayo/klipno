//! System-audio (WASAPI loopback) and microphone capture. Each source is written as its
//! own 48 kHz stereo f32 stream (so clips can keep game and mic on separate tracks), and
//! every stream is paced by the same wall clock.
//!
//! WASAPI loopback delivers *nothing* while no sound is playing, so a naive
//! "write whatever arrives" approach would make audio drift ahead of video.
//! Instead a writer thread emits exactly `elapsed * 48000` frames: real samples
//! when available, silence otherwise.

use crate::micfx::{MicProcessor, SharedParams};
use anyhow::{anyhow, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};
use std::collections::VecDeque;
use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub const SAMPLE_RATE: u32 = 48_000;
/// Jitter buffer: output trails real time by this much so device callbacks can arrive late.
pub const LATENCY_SECS: f64 = 0.06;
const MAX_QUEUE_SECS: f64 = 0.25;
const TICK: Duration = Duration::from_millis(10);

#[derive(Clone, Debug)]
pub struct AudioConfig {
    pub system: bool,
    pub system_volume: f32,
    /// "" = default output, "*" = all outputs, otherwise a device name.
    pub system_device: String,
    pub mic: bool,
    pub mic_device: String,
    /// Live-adjustable mic processing (gate, noise suppression, low-cut, gain).
    pub mic_params: SharedParams,
    /// Push-to-talk / toggle: false holds the mic closed.
    pub mic_bind_open: Arc<AtomicBool>,
}


type Queue = Arc<Mutex<VecDeque<f32>>>;

/// Where each source's PCM goes (typically the stdin of that source's FFmpeg process).
pub struct AudioSinks {
    pub system: Option<Box<dyn Write + Send>>,
    pub mic: Option<Box<dyn Write + Send>>,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind {
    System,
    Mic,
}

/// One captured source (game audio or mic): its device stream(s), output sink and health.
/// "All outputs" is several loopback streams mixed into one source.
struct Live {
    kind: Kind,
    queues: Vec<Queue>,
    volume: f32,
    sink: Box<dyn Write + Send>,
    streams: Vec<cpal::Stream>,
    /// Set by a stream's error callback when it dies (anything but an under/overrun).
    dead: Arc<AtomicBool>,
    device_ids: Vec<String>,
    last_try: Option<Instant>,
    /// Mic only: what its stream has been delivering (see `Feed`).
    feed: Arc<Feed>,
    /// Reopens in a row because the mic delivered only digital silence (backs off).
    silent_reopens: u32,
}

/// When a mic stream last delivered any data, and any non-zero sample. A stream can stay
/// "healthy" while delivering nothing (Windows stops feeding a shared-mode capture when the
/// device is reset or grabbed) or exact zeros (privacy block, endpoint muted); neither raises
/// an error, so without this the clip just has a silent mic.
struct Feed {
    epoch: Instant,
    data_ms: AtomicU64,
    sound_ms: AtomicU64,
    /// Loudest sample from the device, and after processing (gate, keybind, volume), since the
    /// last `take_peaks` (f32 bits; non-negative floats order like their bits).
    in_peak: AtomicU32,
    out_peak: AtomicU32,
}

impl Feed {
    fn new() -> Arc<Self> {
        Arc::new(Self { epoch: Instant::now(), data_ms: AtomicU64::new(0), sound_ms: AtomicU64::new(0), in_peak: AtomicU32::new(0), out_peak: AtomicU32::new(0) })
    }

    fn record_out(&self, samples: &[f32]) {
        let p = samples.iter().fold(0f32, |m, s| m.max(s.abs()));
        self.out_peak.fetch_max(p.to_bits(), Ordering::Relaxed);
    }

    /// (device peak, recorded peak) in dBFS since the last call.
    fn take_peaks(&self) -> (f32, f32) {
        let db = |bits: u32| crate::micfx::to_db(f32::from_bits(bits));
        (db(self.in_peak.swap(0, Ordering::Relaxed)), db(self.out_peak.swap(0, Ordering::Relaxed)))
    }

    fn now_ms(&self) -> u64 {
        self.epoch.elapsed().as_millis() as u64
    }

    fn record(&self, samples: &[f32]) {
        if samples.is_empty() {
            return;
        }
        let now = self.now_ms();
        self.data_ms.store(now, Ordering::Relaxed);
        self.in_peak.fetch_max(samples.iter().fold(0f32, |m, s| m.max(s.abs())).to_bits(), Ordering::Relaxed);
        if samples.iter().any(|&s| s != 0.0) {
            self.sound_ms.store(now, Ordering::Relaxed);
        }
    }

    /// (ms since any data, ms since any non-zero sample)
    fn ages(&self) -> (u64, u64) {
        let now = self.now_ms();
        (now.saturating_sub(self.data_ms.load(Ordering::Relaxed)), now.saturating_sub(self.sound_ms.load(Ordering::Relaxed)))
    }
}

/// How often dead streams / default-device changes are checked.
const HEAL_EVERY: Duration = Duration::from_millis(500);
const RETRY_EVERY: Duration = Duration::from_secs(1);
/// A mic stream that delivers nothing for this long is reopened.
const MIC_STALL_MS: u64 = 2_000;
/// A mic delivering only exact zeros for this long is reopened (real mics always have a
/// noise floor), then again with doubling waits up to `MIC_SILENT_MAX_WAIT`.
const MIC_SILENT_MS: u64 = 5_000;
const MIC_SILENT_FIRST_WAIT: Duration = Duration::from_secs(15);
const MIC_SILENT_MAX_WAIT: Duration = Duration::from_secs(600);

pub struct AudioCapture {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl AudioCapture {
    /// Starts capture and streams interleaved f32le stereo PCM for each source into its sink
    /// until stopped or a sink fails (e.g. FFmpeg exited). In every stream, frame `n`
    /// corresponds to wall-clock time `origin + n / SAMPLE_RATE`, so they can be timestamped
    /// by sample count alone and stay aligned with each other and the video.
    ///
    /// Sources heal themselves: if a device stream dies (e.g. Windows resets the audio device
    /// when a fullscreen game changes display mode on alt-tab) or the default device changes,
    /// it is reopened. While a source has no stream it produces silence, so its track stays valid.
    pub fn start(cfg: AudioConfig, origin: Instant, sinks: AudioSinks) -> Result<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let stop2 = stop.clone();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<(), String>>();

        let thread = std::thread::Builder::new()
            .name("klipno-audio".into())
            .spawn(move || {
                // cpal streams aren't Send, so they live on this thread for their whole life.
                let host = cpal::default_host();
                let mut sources: Vec<Live> = Vec::new();
                let AudioSinks { system, mic } = sinks;
                for (kind, sink, volume) in [(Kind::System, system, cfg.system_volume), (Kind::Mic, mic, 1.0)] {
                    if let Some(sink) = sink {
                        // Mic gain is applied inside its processor (live-adjustable).
                        let mut live = Live {
                            kind,
                            queues: Vec::new(),
                            volume,
                            sink,
                            streams: Vec::new(),
                            dead: Arc::new(AtomicBool::new(false)),
                            device_ids: Vec::new(),
                            last_try: None,
                            feed: Feed::new(),
                            silent_reopens: 0,
                        };
                        if let Err(e) = reopen(&mut live, &host, &cfg) {
                            klog!("[audio] {kind:?}: {e}");
                        }
                        sources.push(live);
                    }
                }
                let _ = ready_tx.send(Ok(()));
                writer_loop(&mut sources, &host, &cfg, &stop2, origin);
            })?;

        match ready_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return Err(anyhow!(e)),
            Err(_) => return Err(anyhow!("audio devices took too long to open")),
        }
        Ok(Self { stop, thread: Some(thread) })
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for AudioCapture {
    fn drop(&mut self) {
        self.stop();
    }
}

/// The device(s) a source should be capturing right now.
fn wanted_devices(kind: Kind, host: &cpal::Host, cfg: &AudioConfig) -> Result<Vec<cpal::Device>> {
    match kind {
        Kind::System => match cfg.system_device.as_str() {
            "" => Ok(vec![host.default_output_device().ok_or_else(|| anyhow!("no output device"))?]),
            "*" => {
                let all: Vec<cpal::Device> = host.output_devices()?.collect();
                if all.is_empty() {
                    Err(anyhow!("no output devices"))
                } else {
                    Ok(all)
                }
            }
            name => match host.output_devices()?.find(|d| d.to_string() == name) {
                Some(d) => Ok(vec![d]),
                // Chosen device unplugged: fall back to the default rather than record nothing.
                None => Ok(vec![host.default_output_device().ok_or_else(|| anyhow!("no output device"))?]),
            },
        },
        Kind::Mic => Ok(vec![find_input(host, &cfg.mic_device)?]),
    }
}

fn device_id(d: &cpal::Device) -> String {
    d.id().map(|i| i.to_string()).unwrap_or_else(|_| d.to_string())
}

fn ids(devices: &[cpal::Device]) -> Vec<String> {
    let mut v: Vec<String> = devices.iter().map(device_id).collect();
    v.sort();
    v
}

/// (Re)opens a source's stream(s) on the device(s) it should be using.
fn reopen(live: &mut Live, host: &cpal::Host, cfg: &AudioConfig) -> Result<()> {
    live.streams.clear();
    live.queues.clear();
    live.last_try = Some(Instant::now());
    live.feed = Feed::new();
    let devices = wanted_devices(live.kind, host, cfg)?;
    let dead = Arc::new(AtomicBool::new(false));
    let mut errors = Vec::new();
    for device in &devices {
        let q = new_queue();
        let q2 = q.clone();
        let opened = match live.kind {
            Kind::System => open(device, true, move |st: &[f32]| q2.lock().unwrap().extend(st.iter().copied()), dead.clone()),
            Kind::Mic => {
                let mut processor = MicProcessor::new(cfg.mic_params.clone());
                processor.bind_open = cfg.mic_bind_open.clone();
                let (mut mono, mut out) = (Vec::new(), Vec::new());
                let feed = live.feed.clone();
                let handler = move |st: &[f32]| {
                    feed.record(st);
                    mono.clear();
                    mono.extend(st.chunks_exact(2).map(|c| (c[0] + c[1]) * 0.5));
                    out.clear();
                    processor.process(&mono, &mut out, None);
                    feed.record_out(&out);
                    let mut q = q2.lock().unwrap();
                    for s in &out {
                        q.push_back(*s);
                        q.push_back(*s);
                    }
                };
                if let Ok(c) = device.default_input_config() {
                    klog!("[audio] Mic: opening \"{device}\" ({} Hz, {} ch, {:?})", c.sample_rate(), c.channels(), c.sample_format());
                }
                open(device, false, handler, dead.clone())
            }
        };
        match opened {
            Ok(s) => {
                live.streams.push(s);
                live.queues.push(q);
            }
            Err(e) => errors.push(format!("{device}: {e}")),
        }
    }
    live.dead = dead;
    live.device_ids = ids(&devices);
    if live.streams.is_empty() {
        return Err(anyhow!("couldn't open any device ({})", errors.join("; ")));
    }
    for e in errors {
        klog!("[audio] {:?}: skipped {e}", live.kind);
    }
    Ok(())
}

/// Reopens sources whose stream died or whose device(s) changed.
fn heal(sources: &mut [Live], host: &cpal::Host, cfg: &AudioConfig) {
    for live in sources.iter_mut() {
        if live.last_try.is_some_and(|t| t.elapsed() < RETRY_EVERY) {
            continue;
        }
        let dead = live.streams.is_empty() || live.dead.load(Ordering::Relaxed);
        let moved = !dead && wanted_devices(live.kind, host, cfg).map(|d| ids(&d) != live.device_ids).unwrap_or(false);
        let why = if dead {
            Some("stream stopped".to_string())
        } else if moved {
            Some("device changed".to_string())
        } else if live.kind == Kind::Mic {
            mic_problem(live)
        } else {
            None
        };
        if let Some(why) = why {
            match reopen(live, host, cfg) {
                Ok(()) => klog!("[audio] {:?}: {why}, reopened ({} device(s))", live.kind, live.streams.len()),
                Err(e) => klog!("[audio] {:?}: {why}, reopen failed: {e}", live.kind),
            }
        }
    }
}

/// Whether a mic stream that looks alive has silently stopped working.
fn mic_problem(live: &mut Live) -> Option<String> {
    let (data_age, sound_age) = live.feed.ages();
    if data_age >= MIC_STALL_MS {
        live.silent_reopens = 0;
        return Some(format!("no data for {:.1}s", data_age as f64 / 1000.0));
    }
    if sound_age < MIC_SILENT_MS {
        live.silent_reopens = 0;
        return None;
    }
    // Only digital silence: retrying can't hurt (the mic has nothing to lose) but back off so
    // a mic muted on purpose isn't reopened every few seconds forever.
    let wait = MIC_SILENT_FIRST_WAIT
        .saturating_mul(1 << live.silent_reopens.min(10))
        .min(MIC_SILENT_MAX_WAIT);
    if live.silent_reopens > 0 && live.last_try.is_some_and(|t| t.elapsed() < wait) {
        return None;
    }
    live.silent_reopens += 1;
    Some(format!("only digital silence for {:.0}s (attempt {})", sound_age as f64 / 1000.0, live.silent_reopens))
}

fn writer_loop(sources: &mut [Live], host: &cpal::Host, cfg: &AudioConfig, stop: &AtomicBool, start: Instant) {
    let max_queue = (MAX_QUEUE_SECS * SAMPLE_RATE as f64) as usize * 2;
    let keep = (LATENCY_SECS * SAMPLE_RATE as f64) as usize * 2;
    let mut written: u64 = 0;
    let mut buf: Vec<f32> = Vec::new();
    let mut bytes: Vec<u8> = Vec::new();
    let mut last_heal = Instant::now();
    // Once a minute, what the mic delivered and what was recorded: a silent mic in clips shows
    // up here as "device -96 dB" (nothing from Windows) or a device level with "recorded -96 dB"
    // (the gate, a keybind or the volume held it back).
    let mut last_report = Instant::now();

    while !stop.load(Ordering::Relaxed) {
        std::thread::sleep(TICK);
        if last_heal.elapsed() >= HEAL_EVERY {
            last_heal = Instant::now();
            heal(sources, host, cfg);
        }
        if last_report.elapsed() >= Duration::from_secs(60) {
            last_report = Instant::now();
            for live in sources.iter().filter(|l| l.kind == Kind::Mic) {
                let (input, recorded) = live.feed.take_peaks();
                let (data_age, _) = live.feed.ages();
                klog!(
                    "[audio] Mic last minute: device peak {input:.0} dB, recorded peak {recorded:.0} dB, {} stream(s), last data {:.1}s ago, keybind {}",
                    live.streams.len(),
                    data_age as f64 / 1000.0,
                    if cfg.mic_bind_open.load(Ordering::Relaxed) { "open" } else { "holding it closed" }
                );
            }
        }
        let elapsed = start.elapsed().as_secs_f64() - LATENCY_SECS;
        if elapsed <= 0.0 {
            continue;
        }
        // Never skip: if a consumer stalled, the backlog is written (silence where the
        // device queue overflowed) so the sample count stays locked to the wall clock.
        let target = (elapsed * SAMPLE_RATE as f64) as u64;
        let frames = target.saturating_sub(written) as usize;
        if frames == 0 {
            continue;
        }
        for live in sources.iter_mut() {
            buf.clear();
            buf.resize(frames * 2, 0.0);
            // Sum this source's device streams ("all outputs" can be several).
            for queue in &live.queues {
                let mut q = queue.lock().unwrap();
                if q.len() > max_queue {
                    let excess = q.len() - keep;
                    q.drain(..excess & !1);
                }
                let n = q.len().min(frames * 2);
                for (m, s) in buf.iter_mut().zip(q.drain(..n)) {
                    *m += s * live.volume;
                }
            }
            bytes.clear();
            bytes.reserve(buf.len() * 4);
            for s in &buf {
                bytes.extend_from_slice(&s.clamp(-1.0, 1.0).to_le_bytes());
            }
            if live.sink.write_all(&bytes).is_err() {
                return;
            }
        }
        written += frames as u64;
    }
}

fn new_queue() -> Queue {
    Arc::new(Mutex::new(VecDeque::with_capacity(SAMPLE_RATE as usize)))
}

pub fn find_input(host: &cpal::Host, name: &str) -> Result<cpal::Device> {
    if !name.is_empty() {
        if let Ok(devs) = host.input_devices() {
            for d in devs {
                if d.to_string() == name {
                    return Ok(d);
                }
            }
        }
    }
    let d = host.default_input_device().ok_or_else(|| anyhow!("no input device"))?;
    if !name.is_empty() {
        // The saved mic is gone (unplugged, or Windows renamed it): say so, it records another one.
        klog!("[audio] mic \"{name}\" not found; using the Windows default \"{d}\"");
    }
    Ok(d)
}

pub fn list_outputs() -> Vec<String> {
    cpal::default_host()
        .output_devices()
        .map(|it| it.map(|d| d.to_string()).collect())
        .unwrap_or_default()
}

pub fn list_inputs() -> Vec<String> {
    cpal::default_host()
        .input_devices()
        .map(|it| it.map(|d| d.to_string()).collect())
        .unwrap_or_default()
}

/// Opens a capture stream that delivers interleaved 48 kHz stereo f32 frames to `handler`.
/// For `loopback`, `device` is an *output* device and WASAPI transparently captures what it plays.
/// `dead` is set if the stream stops for good (cpal ends a stream on any error other than an
/// under/overrun, e.g. when the device is reset or unplugged).
pub fn open(device: &cpal::Device, loopback: bool, handler: impl FnMut(&[f32]) + Send + 'static, dead: Arc<AtomicBool>) -> Result<cpal::Stream> {
    let supported = if loopback { device.default_output_config()? } else { device.default_input_config()? };
    let config = supported.config();
    let stream = match supported.sample_format() {
        SampleFormat::F32 => build::<f32>(device, &config, handler, dead)?,
        SampleFormat::I16 => build::<i16>(device, &config, handler, dead)?,
        SampleFormat::I32 => build::<i32>(device, &config, handler, dead)?,
        SampleFormat::U16 => build::<u16>(device, &config, handler, dead)?,
        f => return Err(anyhow!("unsupported sample format {f:?}")),
    };
    stream.play()?;
    Ok(stream)
}

fn build<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    mut handler: impl FnMut(&[f32]) + Send + 'static,
    dead: Arc<AtomicBool>,
) -> Result<cpal::Stream>
where
    T: SizedSample + Send + 'static,
    f32: FromSample<T>,
{
    let channels = config.channels as usize;
    let mut resampler = Resampler::new(config.sample_rate, SAMPLE_RATE);
    let mut frames: Vec<[f32; 2]> = Vec::new();
    let mut out: Vec<f32> = Vec::new();
    let stream = device.build_input_stream::<T, _, _>(
        config.clone(),
        move |data: &[T], _| {
            frames.clear();
            for f in data.chunks_exact(channels) {
                frames.push(downmix(f));
            }
            out.clear();
            resampler.process(&frames, &mut out);
            handler(&out);
        },
        move |e: cpal::Error| {
            // Under/overruns are harmless glitches; anything else ends the stream.
            if e.kind() != cpal::ErrorKind::Xrun {
                klog!("[audio] stream stopped: {e}");
                dead.store(true, Ordering::Relaxed);
            }
        },
        None,
    )?;
    Ok(stream)
}

fn downmix<T: SizedSample>(f: &[T]) -> [f32; 2]
where
    f32: FromSample<T>,
{
    let s = |i: usize| f[i].to_sample::<f32>();
    match f.len() {
        1 => [s(0), s(0)],
        2 => [s(0), s(1)],
        // FL FR FC LFE BL BR [SL SR]: fold centre and surrounds into the front pair.
        n if n >= 6 => {
            const K: f32 = 0.707;
            let (mut l, mut r) = (s(0) + K * s(2) + K * s(4), s(1) + K * s(2) + K * s(5));
            if n >= 8 {
                l += K * s(6);
                r += K * s(7);
            }
            [l * 0.5, r * 0.5]
        }
        _ => [s(0), s(1)],
    }
}

/// Minimal linear resampler; good enough for capture where rates are almost always 48 kHz.
struct Resampler {
    step: f64,
    t: f64,
    prev: [f32; 2],
    passthrough: bool,
}

impl Resampler {
    fn new(from: u32, to: u32) -> Self {
        Self { step: from as f64 / to as f64, t: 0.0, prev: [0.0; 2], passthrough: from == to }
    }

    fn process(&mut self, input: &[[f32; 2]], out: &mut Vec<f32>) {
        if self.passthrough {
            out.extend(input.iter().flatten());
            return;
        }
        for cur in input {
            while self.t < 1.0 {
                let a = self.t as f32;
                out.push(self.prev[0] + (cur[0] - self.prev[0]) * a);
                out.push(self.prev[1] + (cur[1] - self.prev[1]) * a);
                self.t += self.step;
            }
            self.t -= 1.0;
            self.prev = *cur;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn live(feed: Arc<Feed>) -> Live {
        Live {
            kind: Kind::Mic,
            queues: Vec::new(),
            volume: 1.0,
            sink: Box::new(std::io::sink()),
            streams: Vec::new(),
            dead: Arc::new(AtomicBool::new(false)),
            device_ids: Vec::new(),
            last_try: None,
            feed,
            silent_reopens: 0,
        }
    }

    fn feed_aged(data_ms: u64, sound_ms: u64) -> Arc<Feed> {
        let f = Arc::new(Feed { epoch: Instant::now() - Duration::from_secs(3600), data_ms: AtomicU64::new(0), sound_ms: AtomicU64::new(0), in_peak: AtomicU32::new(0), out_peak: AtomicU32::new(0) });
        let now = f.now_ms();
        f.data_ms.store(now - data_ms, Ordering::Relaxed);
        f.sound_ms.store(now - sound_ms, Ordering::Relaxed);
        f
    }

    #[test]
    fn feed_tracks_data_and_sound_separately() {
        let f = feed_aged(60_000, 60_000);
        f.record(&[0.0; 64]);
        let (data, sound) = f.ages();
        assert!(data < 100 && sound >= 60_000, "zeros are data, not sound");
        f.record(&[0.0, 0.01]);
        assert!(f.ages().1 < 100);
    }

    #[test]
    fn healthy_mic_is_left_alone() {
        assert_eq!(mic_problem(&mut live(feed_aged(10, 10))), None);
    }

    #[test]
    fn stalled_mic_is_reopened() {
        assert!(mic_problem(&mut live(feed_aged(3_000, 3_000))).unwrap().contains("no data"));
    }

    #[test]
    fn digital_silence_retries_with_backoff() {
        let mut l = live(feed_aged(10, 6_000));
        assert!(mic_problem(&mut l).unwrap().contains("attempt 1"));
        l.last_try = Some(Instant::now());
        assert_eq!(mic_problem(&mut l), None, "waits before retrying");
        l.last_try = Some(Instant::now() - MIC_SILENT_FIRST_WAIT * 2 - Duration::from_secs(1));
        assert!(mic_problem(&mut l).unwrap().contains("attempt 2"));
        l.feed = feed_aged(10, 10);
        assert_eq!(mic_problem(&mut l), None);
        assert_eq!(l.silent_reopens, 0, "sound resets the backoff");
    }
}
