//! The "clip saved" sound: a few built-in sounds (synthesized, so nothing to ship) or a
//! custom WAV file, played through a persistent output stream so it starts instantly.

use anyhow::{anyhow, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::collections::VecDeque;
use std::f32::consts::PI;
use std::path::Path;
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};

const SR: f32 = 48_000.0;
/// Longest custom sound; a wrong file can't blare for minutes.
pub const MAX_SECS: f32 = 10.0;

pub const BUILTIN: [&str; 5] = ["chime", "pop", "marimba", "shutter", "coin"];

/// Mono 48 kHz samples of a built-in sound.
pub fn builtin(name: &str) -> Vec<f32> {
    let mut v = match name {
        "pop" => pop(),
        "marimba" => marimba(),
        "shutter" => shutter(),
        "coin" => coin(),
        _ => chime(),
    };
    fade_out(&mut v, 0.12);
    v
}

/// Smooth (cosine) fade over the last `secs`, so no sound can end in a click.
fn fade_out(v: &mut [f32], secs: f32) {
    let n = len(secs).min(v.len());
    let start = v.len() - n;
    for (i, s) in v[start..].iter_mut().enumerate() {
        *s *= 0.5 * (1.0 + (PI * i as f32 / n as f32).cos());
    }
}

fn len(secs: f32) -> usize {
    (secs * SR) as usize
}

/// A soft bell note: fundamental + inharmonic partials, exponential decay, gentle attack.
fn bell(out: &mut [f32], start: usize, freq: f32, amp: f32, decay: f32) {
    for (i, s) in out[start..].iter_mut().enumerate() {
        let t = i as f32 / SR;
        let attack = (t / 0.004).min(1.0);
        let env = attack * (-t / decay).exp();
        let v = (2.0 * PI * freq * t).sin() + 0.35 * (2.0 * PI * freq * 2.76 * t).sin() * (-t / (decay * 0.4)).exp()
            + 0.12 * (2.0 * PI * freq * 5.4 * t).sin() * (-t / (decay * 0.2)).exp();
        *s += amp * env * v;
    }
}

/// Two-note rising chime (E6 -> B6).
fn chime() -> Vec<f32> {
    // Long enough for the bells to ring out (~-45 dB) before the fade.
    let mut v = vec![0.0; len(1.6)];
    bell(&mut v, 0, 1318.5, 0.28, 0.22);
    bell(&mut v, len(0.085), 1975.5, 0.26, 0.32);
    v
}

/// Bubbly pop: a fast downward pitch sweep.
fn pop() -> Vec<f32> {
    let n = len(0.12);
    let mut phase = 0.0f32;
    (0..n)
        .map(|i| {
            let t = i as f32 / SR;
            let f = 380.0 + 900.0 * (-t / 0.018).exp();
            phase += 2.0 * PI * f / SR;
            let env = (t / 0.002).min(1.0) * (-t / 0.03).exp();
            0.5 * env * phase.sin()
        })
        .collect()
}

/// Wooden three-note phrase falling in a lower register (G5 -> E5 -> C5): calm, not a "ding".
fn marimba() -> Vec<f32> {
    let mut v = vec![0.0; len(1.0)];
    for (start, f) in [(0, 784.0f32), (len(0.11), 659.3), (len(0.22), 523.3)] {
        for (i, s) in v[start..].iter_mut().enumerate() {
            let t = i as f32 / SR;
            let env = (t / 0.002).min(1.0) * (-t / 0.14).exp();
            *s += 0.3 * env * ((2.0 * PI * f * t).sin() + 0.25 * (2.0 * PI * f * 3.93 * t).sin() * (-t / 0.03).exp());
        }
    }
    v
}

/// Camera shutter: two short band-limited noise clicks.
fn shutter() -> Vec<f32> {
    let mut v = vec![0.0; len(0.18)];
    let mut seed = 0x1234_5678u32;
    let mut lp = 0.0f32;
    for (start, amp) in [(0usize, 0.5f32), (len(0.07), 0.35)] {
        for (i, s) in v[start..].iter_mut().enumerate() {
            let t = i as f32 / SR;
            if t > 0.05 {
                break;
            }
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let noise = (seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0;
            lp += 0.35 * (noise - lp);
            *s += amp * lp * (t / 0.001).min(1.0) * (-t / 0.012).exp();
        }
    }
    v
}

/// Arcade power-up: a fast four-note square-wave arpeggio (C6 E6 G6 C7), last note held.
fn coin() -> Vec<f32> {
    let mut v = vec![0.0; len(0.5)];
    let notes = [1046.5f32, 1318.5, 1568.0, 2093.0];
    for (n, f) in notes.into_iter().enumerate() {
        let dur = if n == notes.len() - 1 { 0.3 } else { 0.05 };
        for (i, s) in v[len(0.045 * n as f32)..].iter_mut().enumerate() {
            let t = i as f32 / SR;
            if t > dur {
                break;
            }
            // Odd harmonics only, rolled off: square-ish but not harsh.
            let x = (1..=7).step_by(2).map(|h| (2.0 * PI * f * h as f32 * t).sin() / (h * h) as f32).sum::<f32>();
            let env = (t / 0.003).min(1.0) * (1.0 - t / dur).max(0.0).powf(1.5);
            *s += 0.22 * env * x;
        }
    }
    v
}

/// Loads a PCM (8/16/24/32-bit) or float WAV as mono 48 kHz.
pub fn load_wav(path: &Path) -> Result<Vec<f32>> {
    let b = std::fs::read(path)?;
    if b.len() < 12 || &b[0..4] != b"RIFF" || &b[8..12] != b"WAVE" {
        return Err(anyhow!("not a WAV file"));
    }
    let (mut fmt, mut data) = (None, None);
    let mut i = 12;
    while i + 8 <= b.len() {
        let id = &b[i..i + 4];
        let size = u32::from_le_bytes([b[i + 4], b[i + 5], b[i + 6], b[i + 7]]) as usize;
        let body = &b[i + 8..(i + 8 + size).min(b.len())];
        match id {
            b"fmt " => fmt = Some(body),
            b"data" => data = Some(body),
            _ => {}
        }
        i += 8 + size + (size & 1);
    }
    let (fmt, data) = (fmt.ok_or_else(|| anyhow!("missing fmt chunk"))?, data.ok_or_else(|| anyhow!("missing data chunk"))?);
    let tag = u16::from_le_bytes([fmt[0], fmt[1]]);
    let channels = u16::from_le_bytes([fmt[2], fmt[3]]).max(1) as usize;
    let rate = u32::from_le_bytes([fmt[4], fmt[5], fmt[6], fmt[7]]) as f32;
    let bits = u16::from_le_bytes([fmt[14], fmt[15]]) as usize;
    let float = tag == 3 || (tag == 0xFFFE && fmt.len() >= 26 && fmt[24] == 3);
    let bytes = bits / 8;
    if bytes == 0 {
        return Err(anyhow!("unsupported WAV format"));
    }
    let sample = |c: &[u8]| -> f32 {
        match (bytes, float) {
            (4, true) => f32::from_le_bytes([c[0], c[1], c[2], c[3]]),
            (1, _) => (c[0] as f32 - 128.0) / 128.0,
            (2, _) => i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0,
            (3, _) => (((c[2] as i32) << 24 | (c[1] as i32) << 16 | (c[0] as i32) << 8) >> 8) as f32 / 8_388_608.0,
            (4, false) => i32::from_le_bytes([c[0], c[1], c[2], c[3]]) as f32 / 2_147_483_648.0,
            _ => 0.0,
        }
    };
    let mono: Vec<f32> = data
        .chunks_exact(bytes * channels)
        .map(|f| f.chunks_exact(bytes).map(sample).sum::<f32>() / channels as f32)
        .collect();
    if mono.is_empty() {
        return Err(anyhow!("the WAV file is empty"));
    }
    let mono = resample(&mono, rate, SR);
    Ok(mono.into_iter().take(len(MAX_SECS)).collect())
}

fn resample(x: &[f32], from: f32, to: f32) -> Vec<f32> {
    if (from - to).abs() < 1.0 {
        return x.to_vec();
    }
    let n = (x.len() as f64 * to as f64 / from as f64) as usize;
    (0..n)
        .map(|i| {
            let p = i as f64 * from as f64 / to as f64;
            let j = p as usize;
            let a = (p - j as f64) as f32;
            let s0 = x[j.min(x.len() - 1)];
            let s1 = x[(j + 1).min(x.len() - 1)];
            s0 + (s1 - s0) * a
        })
        .collect()
}

/// Resolves the configured sound to samples.
pub fn resolve(name: &str, custom_path: &str) -> Result<Vec<f32>> {
    if name == "custom" {
        if custom_path.trim().is_empty() {
            return Err(anyhow!("no custom sound file chosen"));
        }
        return load_wav(Path::new(custom_path));
    }
    Ok(builtin(name))
}

// ---------------------------------------------------------------- playback

enum Cmd {
    Play(Vec<f32>, f32),
}

/// A lazily started background thread that owns an always-open output stream (cpal streams
/// aren't Send), so playing a sound has no device-startup delay.
fn player() -> &'static mpsc::Sender<Cmd> {
    static TX: OnceLock<mpsc::Sender<Cmd>> = OnceLock::new();
    TX.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<Cmd>();
        std::thread::Builder::new()
            .name("klipno-sound".into())
            .spawn(move || {
                let queue: Arc<Mutex<VecDeque<f32>>> = Arc::new(Mutex::new(VecDeque::new()));
                let broken = Arc::new(std::sync::atomic::AtomicBool::new(true));
                let mut stream: Option<(cpal::Stream, u32)> = None;
                while let Ok(Cmd::Play(samples, volume)) = rx.recv() {
                    // (Re)open if the device went away or the default device changed.
                    if broken.load(std::sync::atomic::Ordering::Relaxed) || stream.is_none() {
                        stream = open_output(queue.clone(), broken.clone()).ok();
                    }
                    let Some((_, rate)) = stream.as_ref() else { continue };
                    let out = resample(&samples, SR, *rate as f32);
                    let mut q = queue.lock().unwrap();
                    q.clear();
                    q.extend(out.into_iter().map(|s| (s * volume).clamp(-1.0, 1.0)));
                }
            })
            .expect("sound thread");
        tx
    })
}

fn open_output(queue: Arc<Mutex<VecDeque<f32>>>, broken: Arc<std::sync::atomic::AtomicBool>) -> Result<(cpal::Stream, u32)> {
    let device = cpal::default_host().default_output_device().ok_or_else(|| anyhow!("no output device"))?;
    let supported = device.default_output_config()?;
    let config = supported.config();
    let channels = config.channels as usize;
    let rate = config.sample_rate;
    let b2 = broken.clone();
    let err = move |e: cpal::Error| {
        klog!("[sound] {e}");
        b2.store(true, std::sync::atomic::Ordering::Relaxed);
    };
    let stream = match supported.sample_format() {
        cpal::SampleFormat::F32 => device.build_output_stream::<f32, _, _>(
            config,
            move |out: &mut [f32], _| {
                let mut q = queue.lock().unwrap();
                for frame in out.chunks_mut(channels) {
                    let s = q.pop_front().unwrap_or(0.0);
                    frame.fill(s);
                }
            },
            err,
            None,
        )?,
        cpal::SampleFormat::I16 => device.build_output_stream::<i16, _, _>(
            config,
            move |out: &mut [i16], _| {
                let mut q = queue.lock().unwrap();
                for frame in out.chunks_mut(channels) {
                    let s = (q.pop_front().unwrap_or(0.0) * 32767.0) as i16;
                    frame.fill(s);
                }
            },
            err,
            None,
        )?,
        f => return Err(anyhow!("unsupported output format {f:?}")),
    };
    stream.play()?;
    broken.store(false, std::sync::atomic::Ordering::Relaxed);
    Ok((stream, rate))
}

/// Plays samples (mono 48 kHz) at `volume` (0..1). Returns immediately.
pub fn play(samples: Vec<f32>, volume: f32) {
    let _ = player().send(Cmd::Play(samples, volume.clamp(0.0, 1.0)));
}

/// Opens the output stream ahead of time so the first clip sound is instant too.
pub fn warm_up() {
    play(Vec::new(), 0.0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtins_are_short_and_not_clipping() {
        for name in BUILTIN {
            let s = builtin(name);
            let peak = s.iter().fold(0.0f32, |m, x| m.max(x.abs()));
            let secs = s.len() as f32 / SR;
            assert!(peak > 0.1 && peak < 1.0, "{name}: peak {peak}");
            assert!(secs <= 1.6, "{name}: {secs}s");
            // Ends silently (no click): last 5 ms are near zero.
            let tail = s[s.len() - 240..].iter().fold(0.0f32, |m, x| m.max(x.abs()));
            assert!(tail < 0.01, "{name}: ends at {tail}");
        }
    }

    #[test]
    fn wav_roundtrip_through_loader() {
        let dir = std::env::temp_dir().join("klipno_sound_test");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("t.wav");
        let tone: Vec<f32> = (0..48_000).map(|i| 0.5 * (2.0 * PI * 440.0 * i as f32 / SR).sin()).collect();
        crate::mictest::write_wav(&p, &tone).unwrap();
        let back = load_wav(&p).unwrap();
        assert_eq!(back.len(), 48_000);
        assert!((back[1234] - tone[1234]).abs() < 0.001);
    }

    /// Renders every built-in sound to WAV for listening. Run with:
    /// cargo test render_sounds -- --ignored --nocapture
    #[test]
    #[ignore]
    fn render_sounds() {
        let dir = std::env::temp_dir().join("klipno_sounds");
        std::fs::create_dir_all(&dir).unwrap();
        for name in BUILTIN {
            crate::mictest::write_wav(&dir.join(format!("{name}.wav")), &builtin(name)).unwrap();
        }
        println!("WROTE {}", dir.display());
    }
}
