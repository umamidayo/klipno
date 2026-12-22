//! The replay buffer.
//!
//! Two long-lived FFmpeg processes write 2-second MPEG-TS segments into small
//! on-disk rings (`segment_wrap`):
//!
//! * **video**: `ddagrab` (DXGI Desktop Duplication) hands D3D11 textures straight to
//!   the hardware encoder. Nothing else runs in this process: any live input in
//!   the same FFmpeg lets its scheduler stall the capture loop (measured: 59 fps
//!   alone, 32-39 fps with an audio pipe, ~5 fps with bursty real-time audio).
//! * **audio**: mixed PCM from `audio.rs` on stdin, encoded to AAC.
//!
//! Both streams share one origin `t0` (video via capture timestamps anchored at
//! the first frame, audio by sample count), so they line up when a clip is saved by joining the
//! newest segments of each ring and remuxing to MP4 — no re-encode.

use crate::audio::{AudioCapture, AudioConfig, AudioSinks, SAMPLE_RATE};
use crate::ring::{MemRing, Ring, SEGMENT_SECS};
use crate::ffmpeg::{self, Tools};
use crate::settings::Settings;
use anyhow::{anyhow, Context, Result};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::time::{Instant, SystemTime, UNIX_EPOCH};


/// What the video process captures.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Source {
    /// A whole monitor (`ddagrab` output index).
    Monitor(u32),
    /// One window (HWND) via Windows Graphics Capture: only the game, never the desktop,
    /// alt-tabbed apps or notifications. Used on Windows 11, where its border can be hidden.
    Window(isize),
    /// Part of a monitor (a windowed game's client area), cropped on the GPU by `ddagrab`.
    Region { output: u32, x: i32, y: i32, w: u32, h: u32 },
}

impl Source {
    pub fn capture_graph(self, settings: &Settings) -> String {
        let cursor = u8::from(settings.capture_cursor);
        let fps = settings.fps;
        match self {
            Self::Monitor(idx) => format!("ddagrab=output_idx={idx}:framerate={fps}:draw_mouse={cursor}"),
            Self::Region { output, x, y, w, h } => format!(
                "ddagrab=output_idx={output}:framerate={fps}:draw_mouse={cursor}:video_size={w}x{h}:offset_x={x}:offset_y={y}"
            ),
            // Keep the initial size when resized and round to even dimensions for the encoder.
            Self::Window(hwnd) => format!(
                "gfxcapture=hwnd={hwnd}:max_framerate={fps}:capture_cursor={cursor}:resize_mode=scale_aspect:width=-2:height=-2"
            ),
        }
    }
}

/// MPEG-TS adds this offset (2 x the default 0.7 s mux delay) to every timestamp, so time `t`
/// on the recorder's t0 clock is `t + TS_OFFSET` in the ring files.
const TS_OFFSET: f64 = 1.4;
/// Cut a little extra around each tab-out: the other window appears slightly after focus
/// changes, and the game can take a moment to redraw after you come back.
const AWAY_PAD_BEFORE: f64 = 0.3;
// Coming back, games (CS2 included) can take a second to redraw over the old desktop.
const AWAY_PAD_AFTER: f64 = 1.2;

/// Logs when the game isn't the foreground window (alt-tab, minimized), on the t0 clock,
/// so those stretches can be cut out of clips when capturing a monitor region.
struct FocusTracker {
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
    log: std::sync::Arc<std::sync::Mutex<FocusLog>>,
}

#[derive(Default)]
struct FocusLog {
    away: Vec<(f64, f64)>,
    since: Option<f64>,
}

fn clock_secs(t0_us: u128) -> f64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_micros()).unwrap_or(0);
    (now as f64 - t0_us as f64) / 1e6
}

impl FocusTracker {
    fn start(pid: u32, t0_us: u128, keep_secs: f64) -> Self {
        use std::sync::atomic::{AtomicBool, Ordering};
        let stop = std::sync::Arc::new(AtomicBool::new(false));
        let log = std::sync::Arc::new(std::sync::Mutex::new(FocusLog::default()));
        let (stop2, log2) = (stop.clone(), log.clone());
        let thread = std::thread::spawn(move || {
            while !stop2.load(Ordering::Relaxed) {
                let window = crate::winutil::main_window(pid);
                let focused = crate::winutil::foreground_pid() == Some(pid) && !window.is_some_and(crate::winutil::is_minimized);
                let now = clock_secs(t0_us);
                let mut l = log2.lock().unwrap();
                match (focused, l.since) {
                    (false, None) => l.since = Some(now),
                    (true, Some(s)) => {
                        l.away.push((s, now));
                        l.since = None;
                    }
                    _ => {}
                }
                l.away.retain(|&(_, e)| now - e < keep_secs);
                drop(l);
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        });
        Self { stop, thread: Some(thread), log }
    }

    #[cfg(test)]
    fn fake(away: Vec<(f64, f64)>) -> Self {
        let log = FocusLog { away, since: None };
        Self { stop: Default::default(), thread: None, log: std::sync::Arc::new(std::sync::Mutex::new(log)) }
    }

    /// Away intervals (including an ongoing one) on the t0 clock.
    fn away(&self, now: f64) -> Vec<(f64, f64)> {
        let l = self.log.lock().unwrap();
        let mut v = l.away.clone();
        if let Some(s) = l.since {
            v.push((s, now));
        }
        v
    }

    fn stop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

pub struct SavedClip {
    pub path: PathBuf,
    /// Seconds covered by the "Game not in focus" card.
    pub hidden_secs: f64,
}

/// Shown in clips while the game wasn't focused (rendered from assets/unfocused.svg).
const UNFOCUSED_CARD: &[u8] = include_bytes!("../assets/unfocused.png");

/// One audio source's encoder process and ring.
struct AudioTrack {
    /// "system" | "mic"
    kind: &'static str,
    child: Child,
    ring: Ring,
}

pub struct Recorder {
    root: PathBuf,
    video: Option<Child>,
    video_ring: Option<Ring>,
    audio_tracks: Vec<AudioTrack>,
    audio: Option<AudioCapture>,
    started: Option<Instant>,
    t0_us: u128,
    focus: Option<FocusTracker>,
    pub backend: String,
    pub signature: String,
    pub source: Source,
    pub last_error: Option<String>,
    /// Live mic processing parameters, shared with the running capture.
    pub mic_params: crate::micfx::SharedParams,
    /// Push-to-talk / toggle state, written by `micbind` and read by the running capture.
    pub mic_bind_open: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

fn log_tail(path: &Path) -> String {
    let log = fs::read_to_string(path).unwrap_or_default();
    let tail: Vec<&str> = log.lines().rev().take(3).collect();
    tail.into_iter().rev().collect::<Vec<_>>().join(" | ")
}

fn stderr_tail(o: &std::process::Output) -> String {
    String::from_utf8_lossy(&o.stderr).lines().last().unwrap_or("").to_string()
}

impl Recorder {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            video: None,
            video_ring: None,
            audio_tracks: Vec::new(),
            audio: None,
            started: None,
            t0_us: 0,
            focus: None,
            backend: String::new(),
            signature: String::new(),
            source: Source::Monitor(0),
            last_error: None,
            mic_params: std::sync::Arc::new(std::sync::RwLock::new(crate::micfx::MicParams::default())),
            mic_bind_open: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
        }
    }

    fn dir(&self, kind: &str) -> PathBuf {
        self.root.join("ring").join(kind)
    }

    pub fn is_running(&mut self) -> bool {
        let mut dead = None;
        if let Some(c) = self.video.as_mut() {
            if let Ok(Some(status)) = c.try_wait() {
                dead = Some(("video", status));
            }
        }
        for t in self.audio_tracks.iter_mut() {
            if let Ok(Some(status)) = t.child.try_wait() {
                dead = Some((t.kind, status));
            }
        }
        if let Some((name, status)) = dead {
            let tail = log_tail(&self.dir(name).join("ffmpeg.log"));
            self.last_error = Some(format!("{name} capture stopped ({status}). {tail}"));
            crate::klog!("[capture] {}", self.last_error.as_deref().unwrap_or(""));
            self.cleanup_process();
            return false;
        }
        self.video.is_some()
    }

    /// Running right now (no state changes; the director handles crashed processes).
    pub fn is_running_now(&self) -> bool {
        self.video.is_some() && self.started.is_some()
    }

    /// Seconds of footage currently available in the buffer.
    pub fn buffered_secs(&self, settings: &Settings) -> f64 {
        self.started.map(|s| s.elapsed().as_secs_f64().min(settings.replay_seconds as f64)).unwrap_or(0.0)
    }

    /// Output arguments for a ring: rolling segment files, or one stream on stdout.
    /// Returns the ring (and whether stdout must be piped).
    fn ring_output(cmd: &mut std::process::Command, settings: &Settings, dir: &Path, video: bool) -> Ring {
        // Write every packet immediately (also inside the segment muxer's inner muxer):
        // otherwise packets sit in I/O buffers and clips miss the moment before the hotkey.
        // Measured: ~1 s capture-to-disk latency without, ~0.06 s with.
        cmd.args(["-flush_packets", "1"]);
        if settings.buffer_location == "memory" {
            cmd.args(["-f", "mpegts", "pipe:1"]);
            Ring::Memory(MemRing::new(settings.replay_seconds as f64 + 6.0, video))
        } else {
            let wrap = (settings.replay_seconds.div_ceil(SEGMENT_SECS) + 3).to_string();
            let seg = SEGMENT_SECS.to_string();
            cmd.args(["-segment_format_options", "flush_packets=1"]);
            cmd.args(["-f", "segment", "-segment_time", &seg, "-segment_wrap", &wrap, "-reset_timestamps", "0"]);
            cmd.args(["-segment_format", "mpegts", "seg_%03d.ts"]);
            Ring::Disk(dir.to_path_buf())
        }
    }

    /// Spawns an encoder process whose output feeds `ring`.
    fn spawn_into(mut cmd: std::process::Command, ring: &Ring, dir: &Path, stdin: Stdio) -> Result<Child> {
        let log = fs::File::create(dir.join("ffmpeg.log"))?;
        let memory = matches!(ring, Ring::Memory(_));
        cmd.current_dir(dir).stdin(stdin).stderr(Stdio::from(log));
        cmd.stdout(if memory { Stdio::piped() } else { Stdio::null() });
        let mut child = cmd.spawn()?;
        if let Ring::Memory(r) = ring {
            let out = child.stdout.take().ok_or_else(|| anyhow!("no ffmpeg stdout"))?;
            crate::ring::spawn_reader(out, r.clone());
        }
        Ok(child)
    }

    /// Window capture started but has produced (almost) nothing: the game probably uses
    /// true exclusive fullscreen, which Windows Graphics Capture can't see.
    pub fn window_stalled(&self) -> bool {
        let (Source::Window(_), Some(started)) = (self.source, self.started) else { return false };
        if started.elapsed() < std::time::Duration::from_secs(6) {
            return false;
        }
        self.video_ring.as_ref().map(|r| r.bytes()).unwrap_or(0) < 64 * 1024
    }

    /// `focus_pid`: when capturing a monitor (region) for a game, log when that process isn't
    /// in the foreground so tab-outs can be cut from clips.
    pub fn start(&mut self, settings: &Settings, tools: &Tools, source: Source, focus_pid: Option<u32>) -> Result<()> {
        self.stop();
        let _ = fs::remove_dir_all(self.root.join("ring"));
        let vdir = self.dir("video");
        fs::create_dir_all(&vdir)?;

        let backend = ffmpeg::resolve_backend(&settings.encoder, tools);
        let audio_cfg = AudioConfig {
            system: settings.system_audio,
            system_volume: settings.system_volume,
            system_device: settings.system_audio_device.clone(),
            mic: settings.mic_enabled,
            mic_device: settings.mic_device.clone(),
            mic_params: self.mic_params.clone(),
            mic_bind_open: self.mic_bind_open.clone(),
        };

        // The shared clock origin, as an Instant (audio) and wall-clock microseconds (video).
        let origin = Instant::now();
        let t0_us = SystemTime::now().duration_since(UNIX_EPOCH)?.as_micros();

        // ---- video
        let capture = source.capture_graph(settings);
        let timing = capture_timing(t0_us, settings.fps);
        let mut graph = format!("{capture},{timing}");
        let (size, scale_to) = output_size(settings, source);
        let chain = ffmpeg::capture_filter(&backend, scale_to);
        if !chain.is_empty() {
            graph.push(',');
            graph.push_str(&chain);
        }
        graph.push_str("[v]");

        let mut cmd = ffmpeg::command(&tools.ffmpeg);
        cmd.args(["-hide_banner", "-loglevel", "warning", "-nostdin", "-init_hw_device", "d3d11va=d3d"]);
        if backend == "qsv" {
            cmd.args(["-init_hw_device", "qsv=qsv@d3d"]);
        }
        cmd.args(["-filter_hw_device", "d3d", "-filter_complex", &graph, "-map", "[v]"]);
        // The fps filter already produces constant-rate frames. Preserve its first timestamp
        // without padding the capture startup delay with copies of the first frame.
        cmd.args(["-copyts", "-fps_mode:v", "passthrough"]);
        crate::klog!("[capture] {}x{} @ {} fps", size.0, size.1, settings.fps);
        cmd.args(ffmpeg::video_encoder_args(&backend, &settings.codec, record_rate(settings, size), settings.fps, true));
        let vring = Self::ring_output(&mut cmd, settings, &vdir, true);
        self.video = Some(Self::spawn_into(cmd, &vring, &vdir, Stdio::null()).context("failed to start ffmpeg (video)")?);
        self.video_ring = Some(vring);

        // ---- audio: one encoder process per source, so neither can stall the capture loop and
        // game / mic can be kept as separate tracks.
        let mut sinks = AudioSinks { system: None, mic: None };
        for (kind, enabled) in [("system", audio_cfg.system), ("mic", audio_cfg.mic)] {
            if !enabled {
                continue;
            }
            let dir = self.dir(kind);
            fs::create_dir_all(&dir)?;
            let sr = SAMPLE_RATE.to_string();
            let mut cmd = ffmpeg::command(&tools.ffmpeg);
            cmd.args(["-hide_banner", "-loglevel", "warning"]);
            cmd.args(["-f", "f32le", "-ar", &sr, "-ch_layout", "stereo", "-i", "pipe:0"]);
            // Sample n was captured at t0 + n/SR, relative to the same origin as the video.
            cmd.args(["-af", "asetpts=N/SR/TB"]);
            cmd.args(ffmpeg::aac_args(settings.audio_kbps, ":a"));
            let ring = Self::ring_output(&mut cmd, settings, &dir, false);
            let mut child = match Self::spawn_into(cmd, &ring, &dir, Stdio::piped()) {
                Ok(c) => c,
                Err(e) => {
                    self.cleanup_process();
                    return Err(anyhow!("failed to start ffmpeg ({kind} audio): {e}"));
                }
            };
            let stdin: Box<dyn Write + Send> = Box::new(child.stdin.take().ok_or_else(|| anyhow!("no ffmpeg stdin"))?);
            if kind == "system" {
                sinks.system = Some(stdin);
            } else {
                sinks.mic = Some(stdin);
            }
            self.audio_tracks.push(AudioTrack { kind, child, ring });
        }
        if !self.audio_tracks.is_empty() {
            match AudioCapture::start(audio_cfg, origin, sinks) {
                Ok(a) => self.audio = Some(a),
                Err(e) => {
                    self.cleanup_process();
                    return Err(e);
                }
            }
        }

        self.started = Some(origin);
        self.t0_us = t0_us;
        self.focus = focus_pid.map(|pid| FocusTracker::start(pid, t0_us, settings.replay_seconds as f64 + 30.0));
        self.backend = backend;
        self.signature = settings.capture_signature();
        self.source = source;
        self.last_error = None;
        Ok(())
    }

    fn cleanup_process(&mut self) {
        if let Some(mut f) = self.focus.take() {
            f.stop();
        }
        if let Some(mut a) = self.audio.take() {
            a.stop();
        }
        let tracks = std::mem::take(&mut self.audio_tracks);
        for mut c in self.video.take().into_iter().chain(tracks.into_iter().map(|t| t.child)) {
            let _ = c.kill();
            let _ = c.wait();
        }
        self.video_ring = None;
        self.started = None;
    }

    pub fn stop(&mut self) {
        self.cleanup_process();
    }

    /// Marks a clip ending at `pressed_at`: remembers the rings, the press time and tab-outs.
    /// Instant (no I/O), so it runs right when the hotkey is pressed; `Snapshot::finish` reads
    /// the buffer a moment later (once the audio for the press moment has arrived) and does
    /// the FFmpeg work, without holding the recorder.
    pub fn snapshot(&self, settings: &Settings, pressed_at: SystemTime) -> Result<Snapshot> {
        let (Some(started), Some(vring)) = (self.started, self.video_ring.as_ref()) else {
            return Err(anyhow!("The replay buffer isn't running"));
        };
        if started.elapsed() < std::time::Duration::from_millis(1500) || vring.bytes() < 32 * 1024 {
            return Err(anyhow!("Recording only just started — there's nothing to save yet"));
        }
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let id = format!("{}_{}", std::process::id(), NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        let pressed_us = pressed_at.duration_since(UNIX_EPOCH).map(|d| d.as_micros()).unwrap_or(0);
        let pressed_clock = (pressed_us as f64 - self.t0_us as f64) / 1e6;
        Ok(Snapshot {
            dir: self.root.join("saves"),
            id,
            video: vring.clone(),
            audio: self.audio_tracks.iter().map(|t| (t.kind, t.ring.clone())).collect(),
            away: self.focus.as_ref().map(|f| f.away(pressed_clock)).unwrap_or_default(),
            pressed_at,
            pressed_clock,
            backend: self.backend.clone(),
            replay: settings.replay_seconds as f64,
            temps: Vec::new(),
        })
    }

    /// Convenience for tests: snapshot now and finish immediately.
    #[cfg(test)]
    pub fn save_clip(&self, settings: &Settings, tools: &Tools, out: &Path) -> Result<SavedClip> {
        self.snapshot(settings, SystemTime::now())?.finish(settings, tools, out)
    }
}

/// A clip marked at hotkey time (see `Recorder::snapshot`).
pub struct Snapshot {
    dir: PathBuf,
    id: String,
    video: Ring,
    audio: Vec<(&'static str, Ring)>,
    /// Tab-outs on the t0 clock.
    away: Vec<(f64, f64)>,
    pressed_at: SystemTime,
    /// When the hotkey was pressed, on the t0 clock: the clip ends here (so the clip sound,
    /// which starts at the press, is never recorded into it).
    pressed_clock: f64,
    backend: String,
    replay: f64,
    temps: Vec<PathBuf>,
}

/// Audio reaches the buffer a little after it's heard (capture jitter buffer + encoder),
/// so the buffer is read this long after the press to include the clip's last moment.
const SETTLE_AFTER_PRESS: std::time::Duration = std::time::Duration::from_millis(1000);

impl Drop for Snapshot {
    fn drop(&mut self) {
        for t in &self.temps {
            let _ = fs::remove_file(t);
        }
    }
}

impl Snapshot {
    /// Builds the clip at `out`:
    /// 1. stream-copy video + each audio source as separate tracks (aligned on the shared clock),
    /// 2. if there are two sources, put a game+mic mix first (optionally keeping the originals),
    /// 3. if the game was out of focus, cover those stretches with a "Game not in focus" card
    ///    (like Medal): the timeline and all audio are kept, only the picture is hidden.
    pub fn finish(mut self, settings: &Settings, tools: &Tools, out: &Path) -> Result<SavedClip> {
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent)?;
        }
        if let Ok(age) = self.pressed_at.elapsed() {
            if age < SETTLE_AFTER_PRESS {
                std::thread::sleep(SETTLE_AFTER_PRESS - age);
            }
        }
        // Read the rings: a bit more than the replay length, since we're reading after the press.
        fs::create_dir_all(&self.dir)?;
        let span = self.replay + SETTLE_AFTER_PRESS.as_secs_f64() + 1.0;
        let video = self.dir.join(format!("{}_video.ts", self.id));
        self.temps.push(video.clone());
        if self.video.join(span, &video).unwrap_or(0) < 32 * 1024 {
            return Err(anyhow!("The replay buffer was empty — try again in a second"));
        }
        let mut audio: Vec<(&'static str, PathBuf)> = Vec::new();
        for (kind, ring) in &self.audio {
            let path = self.dir.join(format!("{}_{kind}.ts", self.id));
            self.temps.push(path.clone());
            // Extra so the audio fully covers the video's start.
            match ring.join(span + SEGMENT_SECS as f64, &path) {
                Ok(bytes) => {
                    klog!("[clip] {kind} audio: {bytes} bytes");
                    audio.push((kind, path));
                }
                // Not silent any more: a missing mic track used to leave no trace in the log.
                Err(e) => klog!("[clip] {kind} audio left out: {e}"),
            }
        }
        if self.audio.iter().any(|(k, _)| *k == "mic") && !audio.iter().any(|(k, _)| *k == "mic") {
            klog!("[clip] the mic is on but this clip has no mic track");
        }
        let tmp = |name: &str| out.with_extension(format!("{name}.tmp.mp4"));

        // Both inputs share the t0 clock; keep their timestamps (-copyts) and cut all of them at
        // the same instants so they stay aligned, then shift the result to start at zero.
        let (start, dur) = ffmpeg::probe_span(&tools.ffprobe, &video).unwrap_or((0.0, 0.0));
        let end = (start + dur).min(self.pressed_clock + TS_OFFSET).max(start);
        let cut = (end - self.replay).max(start);
        let away = std::mem::take(&mut self.away);
        let mix = audio.len() == 2;

        // ---- 1. aligned stream copy
        let step1 = if mix || !away.is_empty() { tmp("copy") } else { out.to_path_buf() };
        let mut c = ffmpeg::command(&tools.ffmpeg);
        c.args(["-hide_banner", "-loglevel", "error", "-y", "-copyts"]);
        // -seek_timestamp makes the input -ss absolute (normally it's relative to each file's
        // start); it lands on the keyframe at/before `cut`. Under -copyts, output time options
        // compare against those same absolute timestamps, so the end is given with -to (an
        // output -t would also be absolute, and cut clips from a long session down to nothing).
        let ss = format!("{cut:.3}");
        c.args(["-seek_timestamp", "1", "-ss", &ss]).arg("-i").arg(&video);
        for (_, path) in &audio {
            c.args(["-seek_timestamp", "1", "-ss", &ss]).arg("-i").arg(path);
        }
        c.args(["-map", "0:v:0"]);
        for (i, (kind, _)) in audio.iter().enumerate() {
            c.args(["-map", &format!("{}:a:0", i + 1)]);
            c.arg(format!("-metadata:s:a:{i}")).arg(format!("title={}", track_title(kind)));
            // MP4 players show a track's name from its handler_name.
            c.arg(format!("-metadata:s:a:{i}")).arg(format!("handler_name={}", track_title(kind)));
        }
        c.args(["-to", &format!("{end:.3}")]);
        // Key/mouse presses over the clip (from a second early: the cut lands on a keyframe
        // before `cut`), for auto-edit to find the action. Buffer time -> unix time via t0.
        let t0 = crate::activity::unix_secs(self.pressed_at) - self.pressed_clock - TS_OFFSET;
        let input = crate::activity::counts(cut - 1.0 + t0, end + t0).iter().map(|n| n.to_string()).collect::<Vec<_>>().join(",");
        c.arg("-metadata").arg(format!("{}={input}", crate::activity::TAG));
        // use_metadata_tags: MP4 drops custom tags without it (here and in every later rewrite).
        c.args(["-c", "copy", "-avoid_negative_ts", "make_zero", "-movflags", "+faststart+use_metadata_tags"]).arg(&step1);
        let o = c.stdin(Stdio::null()).output();
        match o {
            Ok(o) if o.status.success() => {}
            Ok(o) => return Err(anyhow!("FFmpeg failed to write the clip: {}", stderr_tail(&o))),
            Err(e) => return Err(anyhow!("FFmpeg failed to write the clip: {e}")),
        }
        if step1 == out {
            return Ok(SavedClip { path: out.to_path_buf(), hidden_secs: 0.0 });
        }
        self.temps.push(step1.clone());

        // ---- 2. mix game + mic into the first track
        let mut current = step1;
        if mix {
            let step2 = if away.is_empty() { out.to_path_buf() } else { tmp("mixed") };
            if step2 != out {
                self.temps.push(step2.clone());
            }
            let keep = settings.separate_audio_tracks;
            // Each input is padded/trimmed to start exactly at 0 before mixing, then summed at
            // full level (normalize=0).
            let graph = "[0:a:0]aresample=async=1:first_pts=0[s];[0:a:1]aresample=async=1:first_pts=0[m];\
                         [s][m]amix=inputs=2:normalize=0:duration=first:dropout_transition=0[mix]";
            let mut c = ffmpeg::command(&tools.ffmpeg);
            c.args(["-hide_banner", "-loglevel", "error", "-y", "-i"]).arg(&current);
            c.args(["-filter_complex", graph, "-map", "0:v", "-map", "[mix]"]);
            if keep {
                c.args(["-map", "0:a:0", "-map", "0:a:1"]);
            }
            c.args(["-c:v", "copy", "-c:a", "copy"]);
            c.args(ffmpeg::aac_args(settings.audio_kbps, ":a:0"));
            c.args(["-metadata:s:a:0", "title=Game + Mic", "-metadata:s:a:0", "handler_name=Game + Mic"]);
            if keep {
                c.args(["-metadata:s:a:1", "title=Game", "-metadata:s:a:1", "handler_name=Game"]);
                c.args(["-metadata:s:a:2", "title=Mic", "-metadata:s:a:2", "handler_name=Mic"]);
            }
            c.args(["-movflags", "+faststart+use_metadata_tags"]).arg(&step2);
            let o = c.stdin(Stdio::null()).output()?;
            if !o.status.success() {
                return Err(anyhow!("FFmpeg failed to mix the audio: {}", stderr_tail(&o)));
            }
            if away.is_empty() {
                return Ok(SavedClip { path: out.to_path_buf(), hidden_secs: 0.0 });
            }
            current = step2;
        }

        // ---- 3. cover tab-outs. Map t0-clock times onto the clip: its last video frame is the
        // buffer's frame at `end`, so align the ends: clip_t = clock_t + TS_OFFSET - end + clip_end.
        let (vs, vd) = ffmpeg::probe_video_span(&tools.ffprobe, &current)?;
        let clip_end = vs + vd;
        let shift = TS_OFFSET - end + clip_end;
        let mut spans: Vec<(f64, f64)> = away
            .iter()
            .map(|&(a, b)| ((a - AWAY_PAD_BEFORE + shift).max(0.0), (b + AWAY_PAD_AFTER + shift).min(clip_end)))
            .filter(|(a, b)| b > a)
            .collect();
        spans.sort_by(|x, y| x.0.total_cmp(&y.0));
        if spans.is_empty() {
            fs::copy(&current, out)?;
            return Ok(SavedClip { path: out.to_path_buf(), hidden_secs: 0.0 });
        }
        let card = self.dir.join(format!("{}_card.png", self.id));
        fs::write(&card, UNFOCUSED_CARD)?;
        self.temps.push(card.clone());
        cover_spans(&self.backend, settings, tools, &current, &spans, &card, out)
    }
}

/// Recording bitrate: a preset never goes over its fixed cap, so every clip at that preset comes
/// out consistent; a custom bitrate (Advanced) may peak above its target in fast motion.
/// `size` is the output's width and height (presets scale with it and the frame rate).
fn record_rate(settings: &Settings, (w, h): (u32, u32)) -> ffmpeg::Rate<'static> {
    if settings.rate_control == "bitrate" {
        ffmpeg::Rate::Bitrate(settings.bitrate_mbps)
    } else {
        // NVENC measured ~5% over a VBR cap on busy footage: aim under so the output lands on it.
        ffmpeg::Rate::Capped(ffmpeg::preset_kbps(&settings.quality, w, h, settings.fps) * 95 / 100)
    }
}

/// The recording's width and height, and the height to scale to: 0 when none is set, or when the
/// source is already that tall (scaling runs on the CPU, so it's skipped when it would change nothing).
fn output_size(settings: &Settings, source: Source) -> ((u32, u32), u32) {
    let known = match source {
        Source::Monitor(i) => crate::winutil::outputs().into_iter().find(|o| o.index == i).map(|o| (o.width, o.height)),
        Source::Region { w, h, .. } => Some((w, h)),
        Source::Window(hwnd) => crate::winutil::window_region(hwnd).map(|r| (r.3, r.4)),
    };
    let (w, h) = known.unwrap_or((1920, 1080));
    match settings.output_height {
        0 => ((w, h), 0),
        // Only trust a match when the source size is actually known.
        oh if known.is_some() && oh == h => ((w, h), 0),
        oh => ((w * oh / h.max(1), oh), oh),
    }
}

/// Re-encodes the video of `input` with `card` shown during `spans` (seconds on its own
/// timeline). Audio tracks are copied untouched, so nothing you heard is lost.
fn cover_spans(backend: &str, settings: &Settings, tools: &Tools, input: &Path, spans: &[(f64, f64)], card: &Path, out: &Path) -> Result<SavedClip> {
    let info = ffmpeg::probe(&tools.ffprobe, input)?;
    let (w, h) = (info.width.max(2), info.height.max(2));
    let fps = if info.fps > 0.0 { info.fps } else { settings.fps as f64 };
    // Merge overlapping spans; total hidden time is reported back.
    let mut merged: Vec<(f64, f64)> = Vec::new();
    for &(a, b) in spans {
        match merged.last_mut() {
            Some(last) if a <= last.1 => last.1 = last.1.max(b),
            _ => merged.push((a, b)),
        }
    }
    let hidden_secs = merged.iter().map(|(a, b)| b - a).sum::<f64>();
    let expr = merged.iter().map(|(a, b)| format!("between(t,{a:.3},{b:.3})")).collect::<Vec<_>>().join("+");
    let graph = format!(
        "[1:v]scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=0x07080b,format=yuv420p[card];\
         [0:v]format=yuv420p[base];[base][card]overlay=0:0:enable='{expr}':shortest=1[v]"
    );
    let mut c = ffmpeg::command(&tools.ffmpeg);
    c.args(["-hide_banner", "-loglevel", "error", "-y", "-hwaccel", "auto", "-i"]).arg(input);
    c.args(["-loop", "1", "-framerate", &format!("{fps:.3}"), "-i"]).arg(card);
    c.args(["-filter_complex", &graph, "-map", "[v]", "-map", "0:a?", "-c:a", "copy"]);
    let rate = record_rate(settings, (w, h));
    c.args(ffmpeg::video_encoder_args(backend, &settings.codec, rate, settings.fps, false));
    c.args(["-movflags", "+faststart+use_metadata_tags"]).arg(out);
    let o = c.stdin(Stdio::null()).output()?;
    if !o.status.success() {
        return Err(anyhow!("FFmpeg failed to finish the clip: {}", stderr_tail(&o)));
    }
    Ok(SavedClip { path: out.to_path_buf(), hidden_secs })
}

/// Anchor the first frame to the audio clock, then use capture timestamps. Sampling
/// the wall clock on every frame turns processing stalls into artificial frame gaps.
/// Resample once so genuine capture gaps still occupy their full duration.
fn capture_timing(t0_us: u128, fps: u32) -> String {
    format!("settb=AVTB,setpts='PTS-STARTPTS+if(eq(N,0),st(0,RTCTIME-{t0_us}),ld(0))',fps={fps}")
}

fn track_title(kind: &str) -> &'static str {
    if kind == "mic" { "Mic" } else { "Game" }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Synthetic capture with a 300 ms startup delay and an optional 100 ms gap.
    #[test]
    #[ignore = "requires FFmpeg"]
    fn capture_timing_probe() {
        let tools = ffmpeg::locate("").expect("ffmpeg");
        // Simulate processing jitter independently of the source timestamps.
        let timing = capture_timing(0, 60).replace("RTCTIME", "(300000+42000*eq(mod(N,90),30))");
        for gap in [0, 100_000] {
            let graph = format!(
                "testsrc2=size=160x90:rate=60:duration=12,settb=AVTB,setpts='PTS+9000000+if(gte(N,360),{gap},0)',{timing}[v]"
            );
            let out = ffmpeg::command(&tools.ffmpeg)
                .args(["-v", "error", "-nostdin", "-filter_complex", &graph, "-map", "[v]"])
                .args(["-copyts", "-fps_mode:v", "passthrough", "-f", "framemd5", "-"])
                .output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            let output = String::from_utf8(out.stdout).unwrap();
            let frames: Vec<_> = output.lines().filter(|line| line.starts_with("0,"))
                .map(|line| {
                    let fields: Vec<_> = line.split(',').map(str::trim).collect();
                    (fields[2].parse::<usize>().unwrap(), fields[5])
                }).collect();
            let repeats = if gap == 0 { 0 } else { 6 };
            assert_eq!(frames.len(), 720 + repeats);
            for (i, &(pts, hash)) in frames.iter().enumerate() {
                assert_eq!(pts, 18 + i);
                if i > 0 {
                    assert_eq!(hash == frames[i - 1].1, (360..360 + repeats).contains(&i), "frame {i}");
                }
            }
        }
    }

    /// Pipeline test with known audio (no capture): fake rings holding 12 s of video and two
    /// continuous tones, a tab-out at 4-5 s and a press at 10 s. Every second of every output
    /// track must have sound, including after the cut and right up to the end.
    /// Run with: cargo test tone_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn tone_probe() {
        let tools = ffmpeg::locate("").expect("ffmpeg");
        let root = std::env::temp_dir().join("klipno_tone_probe");
        let _ = fs::remove_dir_all(&root);
        let make = |dir: &str, args: &[&str]| {
            let d = root.join(dir);
            fs::create_dir_all(&d).unwrap();
            let st = std::process::Command::new(&tools.ffmpeg)
                .args(["-v", "error", "-y"])
                .args(args)
                .args(["-f", "mpegts"])
                .arg(d.join("seg_000.ts"))
                .status()
                .unwrap();
            assert!(st.success());
            Ring::Disk(d)
        };
        // Rings that start 100 s into a session, like a long-running buffer.
        // Brightness encodes time: luma = 60 + 10*T, so every frame tells when it was "captured".
        let video = make("video", &[
            "-f", "lavfi", "-i", "color=c=black:s=320x240:r=30:d=12,geq=lum='60+10*T':cb=128:cr=128",
            "-c:v", "libx264", "-g", "60", "-pix_fmt", "yuv420p", "-output_ts_offset", "100",
        ]);
        let game = make("system", &["-f", "lavfi", "-i", "sine=f=440:r=48000:d=14", "-ac", "2", "-c:a", "aac", "-output_ts_offset", "99"]);
        let mic = make("mic", &["-f", "lavfi", "-i", "sine=f=880:r=48000:d=14", "-ac", "2", "-c:a", "aac", "-output_ts_offset", "99"]);
        let settings = Settings { separate_audio_tracks: true, ..Default::default() };
        let pressed_at = SystemTime::now() - std::time::Duration::from_secs(5);
        let snapshot = |away: Vec<(f64, f64)>| Snapshot {
            dir: root.join("saves"),
            id: format!("t{}", away.len()),
            video: video.clone(),
            audio: vec![("system", game.clone()), ("mic", mic.clone())],
            away,
            pressed_at,
            pressed_clock: 110.0,
            backend: "x264".into(),
            replay: 8.0,
            temps: Vec::new(),
        };
        // Two key presses 2.2 s before the hotkey (clock 107.8): the clip ends at the press.
        let press = crate::activity::unix_secs(pressed_at) - 2.2;
        crate::activity::record(press);
        crate::activity::record(press);
        for (name, away) in [("plain", vec![]), ("cut", vec![(104.0, 105.0)])] {
            let out = root.join(format!("{name}.mp4"));
            let saved = snapshot(away.clone()).finish(&settings, &tools, &out).expect("finish");
            let info = ffmpeg::probe(&tools.ffprobe, &out).unwrap();
            let tag = std::process::Command::new(&tools.ffprobe)
                .args(["-v", "error", "-show_entries", "format_tags=klipno_input", "-of", "csv=p=0"])
                .arg(&out)
                .output()
                .unwrap();
            let tag = String::from_utf8_lossy(&tag.stdout).trim().trim_matches('"').to_string();
            let per = crate::activity::per_step(&tag, info.duration, 0.5);
            let at = per.iter().position(|&x| x > 0.0).map(|i| info.duration - i as f64 * 0.5);
            println!("   input tag {tag:?}; presses {at:?} s before the end");
            assert_eq!(per.iter().sum::<f32>(), 2.0, "both presses tagged");
            // Within one 0.5 s bin of where they were pressed.
            assert!(at.is_some_and(|a| (2.2..=2.2 + 2.0 * crate::activity::BIN).contains(&a)), "presses land ~2.2 s before the end");
            println!("== {name}: {:.2}s, hidden {:.2}s", info.duration, saved.hidden_secs);
            // Where is the card? Per-frame average brightness:
            // the card is dark (< 40), the source is >= 60. Frames are 1/30 s apart.
            let o = std::process::Command::new(&tools.ffmpeg)
                .args(["-v", "error", "-i"])
                .arg(&out)
                // 2x2 in the clip's own (limited-range) YUV: 4 luma bytes + 1 U + 1 V per frame.
                .args(["-vf", "scale=2:2:flags=area", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-"])
                .output()
                .unwrap();
            let frames: Vec<(f64, f64)> = o
                .stdout
                .chunks_exact(6)
                .enumerate()
                .map(|(i, f)| (i as f64 / 30.0, f[..4].iter().map(|&y| y as f64).sum::<f64>() / 4.0))
                .collect();
            let dark: Vec<f64> = frames.iter().filter(|f| f.1 < 40.0).map(|f| f.0).collect();
            match (dark.first(), dark.last()) {
                (Some(a), Some(b)) => {
                    let before = frames.iter().rev().find(|f| f.0 < *a).map(|f| f.1).unwrap_or(0.0);
                    let after = frames.iter().find(|f| f.0 > *b).map(|f| f.1).unwrap_or(0.0);
                    println!("  card shown {a:.3}s..{b:.3}s; luma just before {before:.0}, just after {after:.0}");
                    // The padded tab-out (clock 103.7..106.2 = source T 3.7..6.2) must be covered:
                    // the frames right around the card show T~3.7 and T~6.2 (luma 97 and 122).
                    let (t_before, t_after) = ((before - 60.0) / 10.0, (after - 60.0) / 10.0);
                    println!("  source time just before the card {t_before:.2}s, just after {t_after:.2}s (expected 3.70 / 6.20)");
                    assert!((t_before - 3.7).abs() < 0.12 && (t_after - 6.2).abs() < 0.12, "card covers the wrong stretch");
                    assert!(((b - a) - 2.5).abs() < 0.1, "card shown for {:.2}s, expected 2.5s", b - a);
                }
                _ => assert!(away.is_empty(), "no card shown"),
            }
            for track in 0..3 {
                let o = std::process::Command::new(&tools.ffmpeg)
                    .args(["-hide_banner", "-i"])
                    .arg(&out)
                    .args(["-map", &format!("0:a:{track}"), "-af", "asetnsamples=24000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level", "-f", "null", "-"])
                    .output()
                    .unwrap();
                let levels: Vec<i32> = String::from_utf8_lossy(&o.stderr)
                    .lines()
                    .filter_map(|l| l.split("RMS_level=").nth(1))
                    .map(|v| v.trim().parse::<f64>().map(|x| x as i32).unwrap_or(-99))
                    .collect();
                println!("  track {track} RMS per 0.5 s: {levels:?}");
                assert!(levels.iter().all(|&l| l > -40), "{name} track {track} has silence: {levels:?}");
            }
        }
    }

    /// Hardware test (no windows shown): disk and memory rings, game + mic as separate tracks,
    /// and a tab-out cut. Run with: cargo test tracks_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn tracks_probe() {
        let tools = ffmpeg::locate("").expect("ffmpeg");
        for location in ["disk", "memory"] {
            let root = std::env::temp_dir().join(format!("klipno_tracks_{location}"));
            let settings = Settings {
                replay_seconds: 30,
                mic_enabled: true,
                system_audio: true,
                separate_audio_tracks: true,
                buffer_location: location.into(),
                ..Default::default()
            };
            let mut rec = Recorder::new(root.clone());
            rec.start(&settings, &tools, Source::Monitor(0), None).expect("start");
            std::thread::sleep(std::time::Duration::from_secs(7));
            assert!(rec.is_running(), "{location}: recorder died: {:?}", rec.last_error);
            let plain = root.join("plain.mp4");
            rec.save_clip(&settings, &tools, &plain).expect("save plain");
            rec.focus = Some(FocusTracker::fake(vec![(3.0, 4.0)]));
            let cut = root.join("cut.mp4");
            let saved = rec.save_clip(&settings, &tools, &cut).expect("save cut");
            let ram = rec.video_ring.as_ref().map(|r| r.bytes()).unwrap_or(0);
            rec.stop();
            println!("== {location}: removed {:.2}s, video ring {} KB", saved.hidden_secs, ram / 1024);
            for p in [&plain, &cut] {
                let o = std::process::Command::new(&tools.ffprobe)
                    .args(["-v", "error", "-show_entries", "stream=codec_type,duration:stream_tags=title", "-of", "compact=p=0:nk=1"])
                    .arg(p)
                    .output()
                    .unwrap();
                println!("  {}: {}", p.file_name().unwrap().to_string_lossy(), String::from_utf8_lossy(&o.stdout).trim().replace('\n', " | "));
            }
        }
    }

    /// Hardware test (no windows shown): records the monitor for ~9 s, pretends the user was
    /// tabbed out from t=3 s to t=5 s, and saves. Run with: cargo test cut_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn cut_probe() {
        let tools = ffmpeg::locate("").expect("ffmpeg");
        let root = std::env::temp_dir().join("klipno_cut_probe");
        let settings = Settings { replay_seconds: 30, mic_enabled: false, system_audio: true, ..Default::default() };
        let mut rec = Recorder::new(root.clone());
        rec.start(&settings, &tools, Source::Monitor(0), None).expect("start");
        // A finished tab-out mid-clip, and one still ongoing when the clip is saved.
        let fake = FocusTracker::fake(vec![(4.0, 5.0)]);
        fake.log.lock().unwrap().since = Some(7.5);
        rec.focus = Some(fake);
        std::thread::sleep(std::time::Duration::from_secs(9));
        let out = root.join("cut.mp4");
        let now = clock_secs(rec.t0_us);
        let probe_file = root.join("probe_v.ts");
        rec.video_ring.as_ref().unwrap().join(99.0, &probe_file).unwrap();
        let (st, du) = ffmpeg::probe_span(&tools.ffprobe, &probe_file).unwrap();
        println!("LAG: ring ends {:.2}s behind real time", now - (st + du - TS_OFFSET));
        let saved = rec.save_clip(&settings, &tools, &out).expect("save");
        let expected = (1.0 + AWAY_PAD_BEFORE + AWAY_PAD_AFTER) + (now - (7.5 - AWAY_PAD_BEFORE));
        println!("EXPECTED ~{expected:.2}s removed");
        assert!((saved.hidden_secs - expected).abs() < 0.25, "removed {:.2}s, expected {expected:.2}s", saved.hidden_secs);
        let full = root.join("full.mp4");
        rec.focus = None;
        rec.save_clip(&settings, &tools, &full).expect("save full");
        rec.stop();
        println!("REMOVED {:.2}s", saved.hidden_secs);
        for p in [&full, &out] {
            let i = ffmpeg::probe(&tools.ffprobe, p).unwrap();
            println!("{} -> {:.2}s video {}x{} audio={}", p.file_name().unwrap().to_string_lossy(), i.duration, i.width, i.height, i.has_audio);
        }
    }

    /// Hardware test: records an animated test pattern (with sound, so WASAPI loopback is
    /// live) for frame-rate analysis. Run with: cargo test fps_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn fps_probe() {
        let tools = ffmpeg::locate("").expect("ffmpeg");
        let ffplay = tools.ffmpeg.with_file_name("ffplay.exe");
        let mut player = std::process::Command::new(ffplay)
            .args(["-loglevel", "quiet", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=60[out0];sine=f=440:r=48000[out1]"])
            .args(["-x", "1280", "-y", "720", "-left", "100", "-top", "100", "-noborder"])
            .spawn()
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1500));
        let root = std::env::temp_dir().join("klipno_fps_probe");
        let settings = Settings { replay_seconds: 30, mic_enabled: false, system_audio: true, ..Default::default() };
        let mut rec = Recorder::new(root.clone());
        rec.start(&settings, &tools, Source::Monitor(0), None).expect("start");
        std::thread::sleep(std::time::Duration::from_secs(8));
        assert!(rec.is_running(), "recorder died: {:?}", rec.last_error);
        let out = root.join("fps.mp4");
        rec.save_clip(&settings, &tools, &out).expect("save");
        rec.stop();
        let _ = player.kill();
        println!("SAVED {}", out.display());
    }

    /// Hardware test: records the desktop while a window flashes white and beeps at the
    /// same instant, then saves a clip for A/V offset analysis.
    /// Run with: cargo test sync_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn sync_probe() {
        let tools = ffmpeg::locate("").expect("ffmpeg");
        println!("backends: {:?}", tools.backends);
        let root = std::env::temp_dir().join("klipno_sync_probe");
        let settings = Settings { replay_seconds: 12, mic_enabled: false, ..Default::default() };
        let mut rec = Recorder::new(root.clone());
        rec.start(&settings, &tools, Source::Monitor(0), None).expect("start");
        std::thread::sleep(std::time::Duration::from_secs(2));
        let script = r#"
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object Windows.Forms.Form
$f.FormBorderStyle = 'None'; $f.WindowState = 'Maximized'; $f.TopMost = $true; $f.BackColor = 'Black'
$p = New-Object Media.SoundPlayer "$env:TEMP\klipno_beep.wav"; $p.Load()
$f.Show(); $f.Refresh(); Start-Sleep -Milliseconds 800
for ($i = 0; $i -lt 3; $i++) {
  $f.BackColor = 'White'; $f.Refresh(); $p.Play(); Start-Sleep -Milliseconds 250
  $f.BackColor = 'Black'; $f.Refresh(); Start-Sleep -Milliseconds 900
}
$f.Close()
"#;
        let st = std::process::Command::new("powershell").args(["-NoProfile", "-Command", script]).status().unwrap();
        assert!(st.success());
        std::thread::sleep(std::time::Duration::from_secs(1));
        assert!(rec.is_running(), "recorder died: {:?}", rec.last_error);
        let out = root.join("probe.mp4");
        rec.save_clip(&settings, &tools, &out).expect("save");
        rec.stop();
        println!("SAVED {}", out.display());
    }
}
