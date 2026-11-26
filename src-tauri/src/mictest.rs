//! Microphone test: a live level meter, and a recording of any length (up to 5 minutes) that
//! can be played back through the processing chain with whatever settings are on screen.

use crate::audio::{self, SAMPLE_RATE};
use crate::micbind::{self, BindGate};
use crate::micfx::{Levels, MicParams, MicProcessor, SharedParams};
use anyhow::{anyhow, Result};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, RwLock};
use std::thread::JoinHandle;
use std::time::Duration;

/// The longest test recording (samples at 48 kHz).
pub const MAX_SECS: usize = 300;

struct Capture {
    raw: Vec<f32>,
    /// Whether the bind held the mic open, per 10 ms frame (what the recorder would have done).
    open: Vec<bool>,
}

/// The last test recording, unprocessed, and the bind timeline it was made with.
static LAST: Mutex<(Vec<f32>, Vec<bool>)> = Mutex::new((Vec::new(), Vec::new()));

/// The mic-test keys: the same mode and binds the recorder uses, polled live.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Binds {
    pub mode: String,
    pub keys: Vec<String>,
}

pub struct MicTest {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    params: SharedParams,
    binds: Arc<Mutex<Binds>>,
    capture: Arc<Mutex<Option<Capture>>>,
}

impl MicTest {
    pub fn start(device: String, params: MicParams, binds: Binds, on_level: impl Fn(Levels) + Send + 'static) -> Result<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let shared: SharedParams = Arc::new(RwLock::new(params));
        let binds = Arc::new(Mutex::new(binds));
        let capture: Arc<Mutex<Option<Capture>>> = Arc::new(Mutex::new(None));
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();

        let (stop2, shared2, binds2, capture2) = (stop.clone(), shared.clone(), binds.clone(), capture.clone());
        let thread = std::thread::Builder::new().name("klipno-mictest".into()).spawn(move || {
            let mut processor = MicProcessor::new(shared2);
            let meter = processor.meter.clone();
            let bind_open = processor.bind_open.clone();
            let handler_open = bind_open.clone();
            let (mut mono, mut out, mut raw) = (Vec::new(), Vec::new(), Vec::new());
            let handler = move |st: &[f32]| {
                mono.clear();
                mono.extend(st.chunks_exact(2).map(|c| (c[0] + c[1]) * 0.5));
                out.clear();
                raw.clear();
                processor.process(&mono, &mut out, Some(&mut raw));
                let mut cap = capture2.lock().unwrap();
                if let Some(c) = cap.as_mut() {
                    if c.raw.len() < MAX_SECS * SAMPLE_RATE as usize {
                        c.raw.extend_from_slice(&raw);
                        c.open.extend(std::iter::repeat(handler_open.load(Ordering::Relaxed)).take(raw.len() / 480));
                    }
                }
            };
            let host = cpal::default_host();
            let stream = match audio::find_input(&host, &device).and_then(|d| audio::open(&d, false, handler, Arc::new(AtomicBool::new(false)))) {
                Ok(s) => s,
                Err(e) => {
                    let _ = ready_tx.send(Err(e.to_string()));
                    return;
                }
            };
            let _ = ready_tx.send(Ok(()));
            let mut gate = BindGate::new("always");
            let mut current = Binds::default();
            let mut ticks = 0u32;
            while !stop2.load(Ordering::Relaxed) {
                // Keys are polled every 10 ms, so a press is caught the same way the recorder does.
                std::thread::sleep(Duration::from_millis(10));
                let b = binds2.lock().unwrap().clone();
                if b != current {
                    gate = BindGate::new(&b.mode);
                    current = b;
                }
                let (open, _) = gate.step(micbind::held(&current.keys));
                bind_open.store(open, Ordering::Relaxed);
                ticks += 1;
                if ticks % 3 == 0 {
                    on_level(meter.take(open));
                }
            }
            drop(stream);
        })?;

        match ready_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(())) => Ok(Self { stop, thread: Some(thread), params: shared, binds, capture }),
            Ok(Err(e)) => Err(anyhow!("Couldn't open the microphone: {e}")),
            Err(_) => Err(anyhow!("The microphone took too long to open")),
        }
    }

    pub fn set_binds(&self, b: Binds) {
        *self.binds.lock().unwrap() = b;
    }

    pub fn update(&self, p: MicParams) {
        *self.params.write().unwrap() = p;
    }

    /// A handle that can record without holding on to the `MicTest` itself.
    pub fn capture_handle(&self) -> CaptureHandle {
        CaptureHandle(self.capture.clone())
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for MicTest {
    fn drop(&mut self) {
        self.stop();
    }
}

pub struct CaptureHandle(Arc<Mutex<Option<Capture>>>);

impl CaptureHandle {
    /// Starts recording (any length, up to `MAX_SECS`).
    pub fn start(&self) {
        *self.0.lock().unwrap() = Some(Capture { raw: Vec::with_capacity(SAMPLE_RATE as usize * 30), open: Vec::new() });
    }

    /// Stops recording and keeps it for `render`; returns its length in seconds.
    pub fn stop(&self) -> Result<f32> {
        let c = self.0.lock().unwrap().take().ok_or_else(|| anyhow!("Nothing is being recorded"))?;
        if c.raw.len() < SAMPLE_RATE as usize / 4 {
            return Err(anyhow!("No audio arrived from the microphone"));
        }
        let secs = c.raw.len() as f32 / SAMPLE_RATE as f32;
        *LAST.lock().unwrap() = (c.raw, c.open);
        Ok(secs)
    }
}

/// The last recording through the processing chain with `params` (a fresh chain, as a clip
/// would start), as mono 48 kHz samples.
pub fn render(params: MicParams) -> Result<Vec<f32>> {
    let (raw, open) = LAST.lock().unwrap().clone();
    if raw.is_empty() {
        return Err(anyhow!("Record something first"));
    }
    Ok(process(&raw, &open, params))
}

/// Runs a take through a fresh chain, in 10 ms blocks like the capture callback, with the mic
/// held closed in the frames where the bind was up (`open`, one flag per block).
fn process(raw: &[f32], open: &[bool], params: MicParams) -> Vec<f32> {
    let mut p = MicProcessor::new(Arc::new(RwLock::new(params)));
    let mut out = Vec::with_capacity(raw.len());
    for (i, block) in raw.chunks(480).enumerate() {
        p.bind_open.store(open.get(i).copied().unwrap_or(true), Ordering::Relaxed);
        p.process(block, &mut out, None);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replays_a_recording_with_any_settings() {
        // A loud tone, then near silence: with the gate on, the quiet half goes silent.
        let rate = SAMPLE_RATE as usize;
        let raw: Vec<f32> = (0..rate * 2).map(|i| if i < rate { 0.3 * (i as f32 * 0.05).sin() } else { 0.0005 * (i as f32 * 0.05).sin() }).collect();
        let open = MicParams { suppression: false, high_pass: false, gate: false, gate_threshold_db: -90.0, volume: 1.0 };
        let gated = MicParams { gate: true, gate_threshold_db: -40.0, ..open };
        let rms = |x: &[f32]| (x.iter().map(|s| s * s).sum::<f32>() / x.len() as f32).sqrt();
        let (a, b) = (process(&raw, &[], open), process(&raw, &[], gated));
        assert_eq!(a.len(), raw.len(), "nothing lost or added");
        let tail = rate + rate / 2..rate * 2;
        assert!(rms(&a[tail.clone()]) > 0.0002, "without the gate the quiet part stays");
        assert!(rms(&b[tail]) < 0.00005, "the gate silences it");
        assert!(rms(&b[rate / 4..rate]) > 0.1, "the loud part passes");
    }

    #[test]
    fn replay_applies_the_bind_timeline() {
        // A steady tone with the bind closed for the second half: that half comes out silent.
        let rate = SAMPLE_RATE as usize;
        let raw: Vec<f32> = (0..rate * 2).map(|i| 0.3 * (i as f32 * 0.05).sin()).collect();
        let frames = raw.len() / 480;
        let open: Vec<bool> = (0..frames).map(|f| f < frames / 2).collect();
        let params = MicParams { suppression: false, high_pass: false, gate: false, gate_threshold_db: -90.0, volume: 1.0 };
        let out = process(&raw, &open, params);
        let rms = |x: &[f32]| (x.iter().map(|s| s * s).sum::<f32>() / x.len() as f32).sqrt();
        assert!(rms(&out[..rate / 2]) > 0.1, "bind open: the mic is heard");
        assert!(rms(&out[rate + rate / 2..]) < 0.01, "bind closed: silent");
    }
}

/// Writes mono 48 kHz 16-bit PCM WAV.
pub fn write_wav(path: &Path, samples: &[f32]) -> Result<()> {
    let data_len = (samples.len() * 2) as u32;
    let mut f = std::io::BufWriter::new(std::fs::File::create(path)?);
    f.write_all(b"RIFF")?;
    f.write_all(&(36 + data_len).to_le_bytes())?;
    f.write_all(b"WAVEfmt ")?;
    f.write_all(&16u32.to_le_bytes())?; // fmt chunk size
    f.write_all(&1u16.to_le_bytes())?; // PCM
    f.write_all(&1u16.to_le_bytes())?; // mono
    f.write_all(&SAMPLE_RATE.to_le_bytes())?;
    f.write_all(&(SAMPLE_RATE * 2).to_le_bytes())?; // byte rate
    f.write_all(&2u16.to_le_bytes())?; // block align
    f.write_all(&16u16.to_le_bytes())?; // bits per sample
    f.write_all(b"data")?;
    f.write_all(&data_len.to_le_bytes())?;
    for s in samples {
        f.write_all(&((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes())?;
    }
    f.flush()?;
    Ok(())
}
