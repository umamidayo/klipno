//! Microphone processing: low-cut filter -> RNNoise noise suppression -> noise gate -> gain.
//!
//! Runs inside the capture callback on 10 ms mono frames at 48 kHz (RNNoise's native
//! format). Parameters are shared behind an `RwLock` so the UI can change them live
//! without restarting the recorder.

use nnnoiseless::DenoiseState;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, RwLock};

pub const FRAME: usize = DenoiseState::FRAME_SIZE; // 480 samples = 10 ms at 48 kHz
const SR: f32 = 48_000.0;
/// Gate stays open this long after the level drops below the threshold (no chopped word endings).
const HOLD_FRAMES: u32 = 25; // 250 ms
/// The gate closes only once the level is this far below the opening threshold.
const HYSTERESIS_DB: f32 = 4.0;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MicParams {
    pub high_pass: bool,
    pub suppression: bool,
    pub gate: bool,
    pub gate_threshold_db: f32,
    /// Linear output gain.
    pub volume: f32,
}

impl Default for MicParams {
    fn default() -> Self {
        Self { high_pass: true, suppression: true, gate: true, gate_threshold_db: -45.0, volume: 1.0 }
    }
}

pub type SharedParams = Arc<RwLock<MicParams>>;

/// Levels for the UI meter. Stores the loudest frame since the last read (linear RMS as
/// f32 bits — non-negative floats order the same as their bit patterns, so `fetch_max` works).
#[derive(Default)]
pub struct Meter {
    input: AtomicU32,
    detect: AtomicU32,
    output: AtomicU32,
    gate_open: AtomicBool,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Levels {
    /// Raw microphone level (dBFS).
    pub input_db: f32,
    /// Level the gate listens to: after the low-cut and noise suppression (dBFS).
    pub level_db: f32,
    /// What ends up in the recording (dBFS).
    pub output_db: f32,
    pub gate_open: bool,
    /// Push-to-talk / toggle: whether the bind currently lets the mic through.
    pub bind_open: bool,
}

impl Meter {
    fn put(slot: &AtomicU32, rms: f32) {
        slot.fetch_max(rms.max(0.0).to_bits(), Ordering::Relaxed);
    }

    pub fn take(&self, bind_open: bool) -> Levels {
        let read = |slot: &AtomicU32| to_db(f32::from_bits(slot.swap(0, Ordering::Relaxed)));
        Levels {
            input_db: read(&self.input),
            level_db: read(&self.detect),
            output_db: read(&self.output),
            gate_open: self.gate_open.load(Ordering::Relaxed),
            bind_open,
        }
    }
}

pub fn to_db(rms: f32) -> f32 {
    if rms <= 1e-6 { -96.0 } else { (20.0 * rms.log10()).max(-96.0) }
}

fn rms(x: &[f32]) -> f32 {
    (x.iter().map(|s| s * s).sum::<f32>() / x.len().max(1) as f32).sqrt()
}

/// Second-order Butterworth high-pass (RBJ cookbook).
struct HighPass {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    x1: f32,
    x2: f32,
    y1: f32,
    y2: f32,
}

impl HighPass {
    fn new(cutoff: f32) -> Self {
        let w0 = 2.0 * std::f32::consts::PI * cutoff / SR;
        let alpha = w0.sin() / (2.0 * std::f32::consts::FRAC_1_SQRT_2);
        let cos = w0.cos();
        let a0 = 1.0 + alpha;
        Self {
            b0: (1.0 + cos) / 2.0 / a0,
            b1: -(1.0 + cos) / a0,
            b2: (1.0 + cos) / 2.0 / a0,
            a1: -2.0 * cos / a0,
            a2: (1.0 - alpha) / a0,
            x1: 0.0,
            x2: 0.0,
            y1: 0.0,
            y2: 0.0,
        }
    }

    fn run(&mut self, x: f32) -> f32 {
        let y = self.b0 * x + self.b1 * self.x1 + self.b2 * self.x2 - self.a1 * self.y1 - self.a2 * self.y2;
        self.x2 = self.x1;
        self.x1 = x;
        self.y2 = self.y1;
        self.y1 = y;
        y
    }
}

pub struct MicProcessor {
    params: SharedParams,
    /// False while a push-to-talk / toggle bind holds the mic closed.
    pub bind_open: Arc<AtomicBool>,
    pub meter: Arc<Meter>,
    denoise: Box<DenoiseState<'static>>,
    hp: HighPass,
    pending: Vec<f32>,
    frame: Vec<f32>,
    scratch_in: Vec<f32>,
    scratch_out: Vec<f32>,
    warmed_up: bool,
    open: bool,
    hold: u32,
    gain: f32,
}

impl MicProcessor {
    pub fn new(params: SharedParams) -> Self {
        Self {
            params,
            bind_open: Arc::new(AtomicBool::new(true)),
            meter: Arc::new(Meter::default()),
            denoise: DenoiseState::new(),
            hp: HighPass::new(80.0),
            pending: Vec::with_capacity(FRAME * 4),
            frame: vec![0.0; FRAME],
            scratch_in: vec![0.0; FRAME],
            scratch_out: vec![0.0; FRAME],
            warmed_up: false,
            open: false,
            hold: 0,
            gain: 0.0,
        }
    }

    /// Feeds mono 48 kHz samples; appends processed samples (in 10 ms blocks) to `out`.
    /// `raw` (if given) receives the unprocessed samples aligned with `out`, for A/B tests.
    pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>, mut raw: Option<&mut Vec<f32>>) {
        self.pending.extend_from_slice(input);
        let mut consumed = 0;
        while self.pending.len() - consumed >= FRAME {
            self.frame.copy_from_slice(&self.pending[consumed..consumed + FRAME]);
            consumed += FRAME;
            if let Some(r) = raw.as_deref_mut() {
                r.extend_from_slice(&self.frame);
            }
            self.process_frame();
            out.extend_from_slice(&self.frame);
        }
        self.pending.drain(..consumed);
    }

    fn process_frame(&mut self) {
        let p = *self.params.read().unwrap();
        Meter::put(&self.meter.input, rms(&self.frame));

        if p.high_pass {
            for s in self.frame.iter_mut() {
                *s = self.hp.run(*s);
            }
        }

        if p.suppression {
            // RNNoise works on 16-bit-scaled floats.
            for (d, s) in self.scratch_in.iter_mut().zip(&self.frame) {
                *d = s * 32768.0;
            }
            self.denoise.process_frame(&mut self.scratch_out, &self.scratch_in);
            if self.warmed_up {
                for (d, s) in self.frame.iter_mut().zip(&self.scratch_out) {
                    *d = s / 32768.0;
                }
            } else {
                // The first output frame has fade-in artifacts.
                self.frame.fill(0.0);
                self.warmed_up = true;
            }
        }

        let level = to_db(rms(&self.frame));
        Meter::put(&self.meter.detect, rms(&self.frame));

        if p.gate {
            if level >= p.gate_threshold_db {
                self.open = true;
                self.hold = HOLD_FRAMES;
            } else if level >= p.gate_threshold_db - HYSTERESIS_DB && self.open {
                self.hold = HOLD_FRAMES;
            } else if self.hold > 0 {
                self.hold -= 1;
            } else {
                self.open = false;
            }
        } else {
            self.open = true;
        }
        // Push-to-talk / toggle binds close the mic through the same click-free ramp.
        let open = self.open && self.bind_open.load(Ordering::Relaxed);
        self.meter.gate_open.store(open, Ordering::Relaxed);

        // Fast attack (~2 ms) so word onsets aren't clipped; smooth release (~60 ms) so the
        // gate never clicks.
        let target = if open { 1.0 } else { 0.0 };
        let attack = 1.0 / (0.002 * SR);
        let release = 1.0 - (-1.0 / (0.060 * SR)).exp();
        for s in self.frame.iter_mut() {
            if self.gain < target {
                self.gain = (self.gain + attack).min(target);
            } else {
                self.gain += (target - self.gain) * release;
            }
            *s *= self.gain * p.volume;
        }
        Meter::put(&self.meter.output, rms(&self.frame));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(freq: f32, amp: f32, n: usize) -> Vec<f32> {
        (0..n).map(|i| amp * (2.0 * std::f32::consts::PI * freq * i as f32 / SR).sin()).collect()
    }

    fn proc(p: MicParams) -> MicProcessor {
        MicProcessor::new(Arc::new(RwLock::new(p)))
    }

    #[test]
    fn gate_blocks_quiet_and_passes_loud() {
        let p = MicParams { suppression: false, high_pass: false, gate: true, gate_threshold_db: -30.0, volume: 1.0 };
        let mut m = proc(p);
        let mut out = Vec::new();
        // -46 dBFS tone: below threshold -> silenced.
        m.process(&tone(440.0, 0.007, FRAME * 50), &mut out, None);
        assert!(to_db(rms(&out[FRAME * 40..])) < -80.0, "quiet signal leaked through");
        assert!(!m.meter.take(true).gate_open);
        // -9 dBFS tone: opens.
        out.clear();
        m.process(&tone(440.0, 0.5, FRAME * 20), &mut out, None);
        assert!(to_db(rms(&out[FRAME * 5..])) > -12.0);
        assert!(m.meter.take(true).gate_open);
    }

    #[test]
    fn gate_holds_then_releases() {
        let p = MicParams { suppression: false, high_pass: false, gate: true, gate_threshold_db: -30.0, volume: 1.0 };
        let mut m = proc(p);
        let mut out = Vec::new();
        m.process(&tone(440.0, 0.5, FRAME * 10), &mut out, None);
        out.clear();
        m.process(&vec![0.0; FRAME * 10], &mut out, None);
        assert!(m.meter.gate_open.load(Ordering::Relaxed), "should still be in hold");
        m.process(&vec![0.0; FRAME * 40], &mut out, None);
        assert!(!m.meter.gate_open.load(Ordering::Relaxed), "should close after hold");
    }

    #[test]
    fn high_pass_removes_rumble() {
        let p = MicParams { suppression: false, high_pass: true, gate: false, gate_threshold_db: -90.0, volume: 1.0 };
        let mut m = proc(p);
        let mut out = Vec::new();
        m.process(&tone(30.0, 0.5, FRAME * 100), &mut out, None);
        let rumble = to_db(rms(&out[FRAME * 50..]));
        out.clear();
        m.process(&tone(1000.0, 0.5, FRAME * 100), &mut out, None);
        let voice = to_db(rms(&out[FRAME * 50..]));
        assert!(voice - rumble > 12.0, "30 Hz only {:.1} dB below 1 kHz", voice - rumble);
    }

    fn white_noise(n: usize, amp: f32) -> Vec<f32> {
        let mut seed = 12345u32;
        (0..n)
            .map(|_| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                ((seed >> 8) as f32 / (1 << 24) as f32 - 0.5) * amp
            })
            .collect()
    }

    fn reduction(noise: &[f32]) -> f32 {
        let p = MicParams { suppression: true, high_pass: false, gate: false, gate_threshold_db: -90.0, volume: 1.0 };
        let mut m = proc(p);
        let mut out = Vec::new();
        m.process(noise, &mut out, None);
        to_db(rms(&noise[FRAME * 200..])) - to_db(rms(&out[FRAME * 200..]))
    }

    /// Real-speech check: KLIPNO_SPEECH_WAV (16-bit mono 48 kHz) + fan noise + keyboard clicks,
    /// through the default chain. Writes `<input>.noisy.wav` / `<input>.processed.wav`.
    /// Run with: cargo test speech_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn speech_probe() {
        let path = std::path::PathBuf::from(std::env::var("KLIPNO_SPEECH_WAV").expect("set KLIPNO_SPEECH_WAV"));
        let bytes = std::fs::read(&path).unwrap();
        let data = bytes.windows(4).position(|w| w == b"data").expect("data chunk") + 8;
        let speech: Vec<f32> = bytes[data..].chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();

        // 1 s of room before and after the sentence.
        let pad = 48_000;
        let mut clean = vec![0.0f32; pad];
        clean.extend(&speech);
        clean.extend(vec![0.0f32; pad]);
        // Fan: low-passed noise (~-40 dBFS). Keyboard: short clicks every 0.37 s.
        let mut y = 0.0f32;
        let k = 1.0 - (-2.0 * std::f32::consts::PI * 300.0 / SR).exp();
        let fan: Vec<f32> = white_noise(clean.len(), 0.12).into_iter().map(|x| { y += k * (x - y); y }).collect();
        let noisy: Vec<f32> = clean
            .iter()
            .enumerate()
            .map(|(i, &s)| {
                let click = if i % 17_760 < 96 { 0.25 * (-((i % 17_760) as f32) / 20.0).exp() * if i % 2 == 0 { 1.0 } else { -1.0 } } else { 0.0 };
                s + fan[i] + click
            })
            .collect();

        let mut m = proc(MicParams::default());
        let mut out = Vec::new();
        m.process(&noisy, &mut out, None);

        // Classify 10 ms frames by the clean speech: active vs silent.
        let (mut sp_in, mut sp_out, mut gap_in, mut gap_out) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        for (i, c) in clean.chunks_exact(FRAME).enumerate().skip(10) {
            if (i + 1) * FRAME > out.len() {
                break;
            }
            let o = &out[i * FRAME..(i + 1) * FRAME];
            let n = &noisy[i * FRAME..(i + 1) * FRAME];
            if to_db(rms(c)) > -35.0 {
                sp_in.extend_from_slice(c);
                sp_out.extend_from_slice(o);
            } else if c.iter().all(|s| *s == 0.0) {
                gap_in.extend_from_slice(n);
                gap_out.extend_from_slice(o);
            }
        }
        let speech_change = to_db(rms(&sp_out)) - to_db(rms(&sp_in));
        let (gin, gout) = (to_db(rms(&gap_in)), to_db(rms(&gap_out)));
        println!("speech level change: {speech_change:+.1} dB  ({} ms of speech)", sp_in.len() / 48);
        println!("noise in pauses: {gin:.1} dB in -> {gout:.1} dB out ({} ms of pauses)", gap_in.len() / 48);
        // Long silences (well past the gate's hold): before and after the sentence.
        let lead = to_db(rms(&out[24_000..48_000]));
        let tail_start = pad + speech.len() + 24_000;
        let tail = to_db(rms(&out[tail_start..out.len().min(tail_start + 20_000)]));
        let between = to_db(rms(&gap_out));
        println!("long silences: before {lead:.1} dB, after {tail:.1} dB; short pauses between words {between:.1} dB");
        crate::mictest::write_wav(&path.with_extension("noisy.wav"), &noisy).unwrap();
        crate::mictest::write_wav(&path.with_extension("processed.wav"), &out).unwrap();
        assert!(speech_change > -4.0, "speech lost {speech_change:.1} dB");
        assert!(gout < gin - 25.0, "noise in pauses only reduced to {gout:.1} dB");
        assert!(lead < -90.0 && tail < -90.0, "gate didn't close in silence: {lead:.1} / {tail:.1} dB");
    }

    #[test]
    fn suppression_reduces_steady_noise() {
        // Broadband hiss (hardest case for RNNoise).
        let hiss = white_noise(FRAME * 300, 0.11);
        // Fan-like rumble: white noise through a one-pole low-pass at ~300 Hz.
        let mut y = 0.0f32;
        let k = 1.0 - (-2.0 * std::f32::consts::PI * 300.0 / SR).exp();
        let fan: Vec<f32> = white_noise(FRAME * 300, 0.6).into_iter().map(|x| { y += k * (x - y); y }).collect();
        let (h, f) = (reduction(&hiss), reduction(&fan));
        println!("noise reduction: hiss {h:.1} dB, fan {f:.1} dB");
        assert!(h > 5.0, "hiss only reduced by {h:.1} dB");
        assert!(f > 10.0, "fan noise only reduced by {f:.1} dB");
    }
}
