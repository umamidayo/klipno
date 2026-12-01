//! Locating FFmpeg, probing hardware encoders and building encoder arguments.

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// A `Command` that never flashes a console window.
pub fn command(exe: &Path) -> Command {
    let mut c = Command::new(exe);
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tools {
    pub ffmpeg: PathBuf,
    pub ffprobe: PathBuf,
    /// Hardware backends that actually work on this machine, best first.
    pub backends: Vec<String>,
    pub version: String,
}

fn candidates(override_path: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if !override_path.trim().is_empty() {
        let p = PathBuf::from(override_path.trim());
        out.push(if p.is_dir() { p.join("ffmpeg.exe") } else { p });
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            out.push(dir.join("ffmpeg.exe"));
            out.push(dir.join("bin").join("ffmpeg.exe"));
        }
    }
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            out.push(dir.join("ffmpeg.exe"));
        }
    }
    // winget installs aren't on PATH until a new login shell, so look there too.
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let winget = PathBuf::from(local).join("Microsoft").join("WinGet");
        out.push(winget.join("Links").join("ffmpeg.exe"));
        if let Ok(rd) = std::fs::read_dir(winget.join("Packages")) {
            for pkg in rd.flatten() {
                if !pkg.file_name().to_string_lossy().contains("FFmpeg") {
                    continue;
                }
                if let Ok(inner) = std::fs::read_dir(pkg.path()) {
                    for build in inner.flatten() {
                        out.push(build.path().join("bin").join("ffmpeg.exe"));
                    }
                }
            }
        }
    }
    out
}

pub fn locate(override_path: &str) -> Result<Tools> {
    let ffmpeg = candidates(override_path)
        .into_iter()
        .find(|p| p.is_file())
        .ok_or_else(|| anyhow!("FFmpeg not found. Install it (winget install Gyan.FFmpeg) or set its path in Settings."))?;
    let ffprobe = ffmpeg.with_file_name("ffprobe.exe");
    if !ffprobe.is_file() {
        return Err(anyhow!("ffprobe.exe not found next to {}", ffmpeg.display()));
    }
    let out = command(&ffmpeg).arg("-version").output().context("running ffmpeg -version")?;
    let version = String::from_utf8_lossy(&out.stdout).lines().next().unwrap_or("").to_string();
    let backends = ["nvenc", "amf", "qsv"]
        .into_iter()
        .filter(|b| probe_backend(&ffmpeg, b))
        .map(String::from)
        .collect();
    Ok(Tools { ffmpeg, ffprobe, backends, version })
}

/// The encoder being listed doesn't mean the GPU exists; encode one tiny frame to be sure.
fn probe_backend(ffmpeg: &Path, backend: &str) -> bool {
    command(ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=256x256:r=30", "-frames:v", "1"])
        .args(["-c:v", &format!("h264_{backend}"), "-f", "null", "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Picks the backend to use given the user's preference and what's available.
pub fn resolve_backend(pref: &str, tools: &Tools) -> String {
    if pref != "auto" && (pref == "x264" || tools.backends.iter().any(|b| b == pref)) {
        return pref.to_string();
    }
    tools.backends.first().cloned().unwrap_or_else(|| "x264".into())
}

/// Constant-quality value for a quality preset (lower = better).
fn cq(quality: &str, codec: &str) -> u32 {
    let base = match quality {
        "low" => 30,
        "medium" => 26,
        "ultra" => 18,
        _ => 22,
    };
    if codec == "av1" { base + 6 } else { base }
}

/// Bitrate cap (Mbit/s) of a recording preset at 1080p60. Ultra stops at movie quality (Blu-ray
/// video peaks at 40); anything higher is a custom bitrate under Advanced.
pub fn preset_mbps(quality: &str) -> u32 {
    match quality {
        "potato" => 4,
        "low" => 8,
        "medium" => 15,
        "ultra" => 40,
        _ => 25,
    }
}

/// A preset's cap (kbit/s) for what's actually recorded: the 1080p60 figure scaled by pixel count
/// ^0.75 and frame rate ^0.6 (bigger frames and neighbouring frames share detail, so bits grow
/// slower than pixels). Ultra then lands near movie quality at any size: ~113 Mbps at 4K60, like
/// a 4K Blu-ray. Must match `presetMbps` in Settings.tsx.
pub fn preset_kbps(quality: &str, width: u32, height: u32, fps: u32) -> u32 {
    let pixels = (width as f64 * height as f64 / (1920.0 * 1080.0)).powf(0.75);
    let frames = (fps.max(1) as f64 / 60.0).powf(0.6);
    ((preset_mbps(quality) as f64 * 1000.0 * pixels * frames).round() as u32).max(500)
}

#[cfg(test)]
#[test]
fn preset_scales_with_size_and_fps() {
    assert_eq!(preset_kbps("high", 1920, 1080, 60), 25_000, "1080p60 is the reference");
    assert_eq!(preset_kbps("ultra", 3840, 2160, 60) / 1000, 113, "4K Ultra ~ 4K Blu-ray");
    assert_eq!(preset_kbps("high", 2560, 1440, 60) / 1000, 38);
    assert_eq!(preset_kbps("high", 1920, 1080, 30) / 1000, 16);
    assert_eq!(preset_kbps("high", 1920, 1080, 144) / 1000, 42);
    assert_eq!(preset_kbps("potato", 320, 180, 30), 500, "never below 0.5 Mbps");
}

/// AAC encoder arguments for an audio bitrate, for the output streams matching `spec` ("" = all,
/// ":a:0" = the first audio track). FFmpeg's AAC won't go below ~24 kbps at 48 kHz stereo, so the
/// lowest bitrates also drop to mono and a lower sample rate (measured: 16k -> 16.6 kbps at
/// 16 kHz mono, 8k -> 7.5 kbps at 8 kHz mono).
pub fn aac_args(kbps: u32, spec: &str) -> Vec<String> {
    let mut a = vec![format!("-c{spec}"), "aac".into(), format!("-b{spec}"), format!("{kbps}k")];
    let low = match kbps {
        0..=8 => Some(8000),
        9..=16 => Some(16000),
        _ => None,
    };
    if let Some(rate) = low {
        a.extend([format!("-ac{spec}"), "1".into(), format!("-ar{spec}"), rate.to_string()]);
    }
    a
}

/// How the encoder spends bits.
pub enum Rate<'a> {
    /// Constant quality preset ("low".."ultra"); file size varies with content.
    Quality(&'a str),
    /// Target average bitrate in Mbit/s (VBR, peaks up to 1.5x).
    Bitrate(u32),
    /// Hard cap in kbit/s (for exports that must fit a file-size limit).
    Capped(u32),
}

/// Encoder arguments. `realtime` favours latency (recording); otherwise quality (exports).
pub fn video_encoder_args(backend: &str, codec: &str, rate: Rate, fps: u32, realtime: bool) -> Vec<String> {
    let codec = if backend == "x264" { "h264" } else { codec };
    let mut a: Vec<String> = Vec::new();
    fn push(a: &mut Vec<String>, xs: &[&str]) {
        a.extend(xs.iter().map(|s| s.to_string()));
    }
    let (q, kbps, capped) = match rate {
        Rate::Quality(quality) => (cq(quality, codec).to_string(), None, false),
        Rate::Bitrate(mbps) => (String::new(), Some(mbps * 1000), false),
        Rate::Capped(k) => (String::new(), Some(k), true),
    };
    // VBR around the target, allowed to peak at 1.5x for fast motion (or not at all when the
    // output has to fit a size limit).
    let vbr = |a: &mut Vec<String>, k: u32| {
        let (peak, buf) = if capped { (k, k) } else { (k * 3 / 2, k * 2) };
        push(a, &["-b:v", &format!("{k}k"), "-maxrate", &format!("{peak}k"), "-bufsize", &format!("{buf}k")]);
    };
    match backend {
        "nvenc" => {
            push(&mut a, &["-c:v", &format!("{codec}_nvenc"), "-preset", if realtime { "p4" } else { "p6" }]);
            if realtime {
                push(&mut a, &["-tune", "ll"]);
            }
            match kbps {
                None => push(&mut a, &["-rc", "vbr", "-cq", &q, "-b:v", "0"]),
                Some(k) => {
                    push(&mut a, &["-rc", "vbr"]);
                    vbr(&mut a, k);
                }
            }
            push(&mut a, &["-spatial-aq", "1"]);
        }
        "amf" => {
            push(&mut a, &["-c:v", &format!("{codec}_amf"), "-usage", if realtime { "lowlatency" } else { "transcoding" }]);
            match kbps {
                None => {
                    push(&mut a, &["-rc", "cqp", "-qp_i", &q, "-qp_p", &q]);
                    if codec != "av1" {
                        push(&mut a, &["-qp_b", &q]);
                    }
                }
                Some(k) => {
                    push(&mut a, &["-rc", "vbr_peak"]);
                    vbr(&mut a, k);
                }
            }
        }
        "qsv" => {
            push(&mut a, &["-c:v", &format!("{codec}_qsv"), "-preset", if realtime { "veryfast" } else { "slow" }]);
            match kbps {
                None => push(&mut a, &["-global_quality", &q]),
                Some(k) => vbr(&mut a, k),
            }
        }
        _ => {
            push(&mut a, &["-c:v", "libx264", "-preset", if realtime { "veryfast" } else { "medium" }, "-pix_fmt", "yuv420p"]);
            match kbps {
                None => push(&mut a, &["-crf", &q]),
                Some(k) => vbr(&mut a, k),
            }
        }
    }
    if realtime {
        // Keyframe every second so the replay buffer can be cut on segment boundaries.
        push(&mut a, &["-g", &fps.to_string(), "-force_key_frames", "expr:gte(t,n_forced*1)"]);
        if backend == "nvenc" {
            push(&mut a, &["-forced-idr", "1"]);
        }
    }
    a
}

/// Filter chain appended after `ddagrab` to deliver frames in a form the encoder accepts.
pub fn capture_filter(backend: &str, output_height: u32) -> String {
    if output_height > 0 {
        // FFmpeg's scale_d3d11 can't allocate scaled textures on many drivers, so scale on CPU.
        let scaled = format!("hwdownload,format=bgra,scale=-2:{output_height}:flags=bicubic,format=nv12");
        return if backend == "qsv" { format!("{scaled},hwupload=extra_hw_frames=8") } else { scaled };
    }
    match backend {
        // NVENC and AMF consume D3D11 textures directly: zero-copy, frames never touch the CPU.
        "nvenc" | "amf" => String::new(),
        "qsv" => "hwmap=derive_device=qsv,format=qsv".into(),
        _ => "hwdownload,format=bgra,format=yuv420p".into(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub has_audio: bool,
    /// Number of audio tracks (Klipno's separate-tracks clips have 3: game + mic, game, mic).
    #[serde(default)]
    pub audio_tracks: u32,
    pub video_codec: String,
    pub size: u64,
}

pub fn probe(ffprobe: &Path, file: &Path) -> Result<MediaInfo> {
    let out = command(ffprobe)
        .args(["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate", "-of", "json"])
        .arg(file)
        .output()?;
    let v: serde_json::Value = serde_json::from_slice(&out.stdout)?;
    let mut info = MediaInfo {
        duration: v["format"]["duration"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0.0),
        size: std::fs::metadata(file).map(|m| m.len()).unwrap_or(0),
        ..Default::default()
    };
    for s in v["streams"].as_array().into_iter().flatten() {
        match s["codec_type"].as_str() {
            Some("video") if info.width == 0 => {
                info.width = s["width"].as_u64().unwrap_or(0) as u32;
                info.height = s["height"].as_u64().unwrap_or(0) as u32;
                info.video_codec = s["codec_name"].as_str().unwrap_or("").into();
                if let Some((n, d)) = s["avg_frame_rate"].as_str().and_then(|r| r.split_once('/')) {
                    let (n, d): (f64, f64) = (n.parse().unwrap_or(0.0), d.parse().unwrap_or(1.0));
                    info.fps = if d > 0.0 { n / d } else { 0.0 };
                }
            }
            Some("audio") => {
                info.has_audio = true;
                info.audio_tracks += 1;
            }
            _ => {}
        }
    }
    Ok(info)
}

/// (start_time, duration) of a media file in seconds, from the container's timestamps.
pub fn probe_span(ffprobe: &Path, file: &Path) -> Result<(f64, f64)> {
    let out = command(ffprobe)
        .args(["-v", "error", "-show_entries", "format=start_time,duration", "-of", "csv=p=0"])
        .arg(file)
        .output()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut it = text.trim().split(',').map(|v| v.trim().parse::<f64>());
    match (it.next(), it.next()) {
        (Some(Ok(s)), Some(Ok(d))) => Ok((s, d)),
        _ => Err(anyhow!("couldn't read clip timing")),
    }
}

/// (start_time, duration) of the first video stream, in seconds.
pub fn probe_video_span(ffprobe: &Path, file: &Path) -> Result<(f64, f64)> {
    let out = command(ffprobe)
        .args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=start_time,duration", "-of", "csv=p=0"])
        .arg(file)
        .output()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut it = text.trim().split(',').map(|v| v.trim().parse::<f64>());
    match (it.next(), it.next()) {
        (Some(Ok(s)), Some(Ok(d))) => Ok((s, d)),
        _ => Err(anyhow!("couldn't read clip timing")),
    }
}
