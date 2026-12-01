//! Non-destructive clip export: keep a set of time ranges, optionally change
//! speed / volume / aspect, and write a new file next to the original.

use crate::clips::unique_path;
use crate::ffmpeg::{self, Tools};
use anyhow::{anyhow, Result};
use serde::Deserialize;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Stdio;

#[derive(Debug, Clone, Deserialize)]
pub struct Range {
    pub start: f64,
    pub end: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub input: PathBuf,
    /// Ranges of the source to keep, in order.
    pub segments: Vec<Range>,
    pub speed: f64,
    pub volume: f64,
    pub mute: bool,
    /// "original" | "16:9" | "9:16" | "1:1" | "4:5"
    pub aspect: String,
    /// Horizontal/vertical crop position, 0 = left/top, 1 = right/bottom.
    pub crop_pos: f64,
    /// 0 = keep source height.
    pub output_height: u32,
    /// "fast" (stream copy, cuts snap to keyframes) | "precise" (re-encode)
    pub mode: String,
    /// Optional output file name (without extension).
    pub name: Option<String>,
    /// Fit the output under this many megabytes, re-encoding as needed.
    #[serde(default)]
    pub target_mb: Option<f64>,
    /// Lower frame rate (0 = keep the source's).
    #[serde(default)]
    pub fps: u32,
    /// Short fade from and to black (and silence) at the start and end.
    #[serde(default)]
    pub fade: bool,
    /// Flip the picture left-right.
    #[serde(default)]
    pub mirror: bool,
    /// Which audio track to keep (0 = the first: the game + mic mix in Klipno's clips).
    #[serde(default)]
    pub audio_track: u32,
    /// Replace the original file (it goes to the Recycle Bin) instead of saving a copy.
    #[serde(default)]
    pub replace_original: bool,
    /// Where a new file goes instead of next to the original (set by Klipno, not the UI).
    #[serde(skip)]
    pub out_dir: Option<PathBuf>,
}

impl ExportRequest {
    fn needs_reencode(&self) -> bool {
        (self.speed - 1.0).abs() > 1e-3
            || (self.volume - 1.0).abs() > 1e-3
            || self.aspect != "original"
            || self.output_height != 0
            || self.target_mb.is_some()
            || self.fps > 0
            || self.fade
            || self.mirror
            || self.audio_track > 0
    }
}

pub fn export(tools: &Tools, backend: &str, codec: &str, req: &ExportRequest, progress: impl Fn(f64)) -> Result<PathBuf> {
    // Saved clips can carry audio before/after the first/last video frame; keep only what has
    // picture, or the extra audio shows over a frozen frame and pushes the streams apart.
    let (vs, vd) = ffmpeg::probe_video_span(&tools.ffprobe, &req.input).unwrap_or((0.0, f64::MAX));
    let segs: Vec<Range> = req
        .segments
        .iter()
        .map(|r| Range { start: r.start.max(vs), end: r.end.min(vs + vd) })
        .filter(|r| r.end - r.start > 0.05)
        .collect();
    if segs.is_empty() {
        return Err(anyhow!("Nothing to export — all of the clip has been cut"));
    }
    let info = ffmpeg::probe(&tools.ffprobe, &req.input)?;
    let dir = req.input.parent().ok_or_else(|| anyhow!("bad input path"))?;
    let stem = req
        .name
        .as_deref()
        .map(crate::clips::sanitize_name)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            let suffix = if req.target_mb.is_some() { "compressed" } else { "edit" };
            format!("{} ({suffix})", req.input.file_stem().unwrap_or_default().to_string_lossy())
        });
    // When overwriting, render next to the original first; it's only replaced once the new
    // file is complete, so a failed export never loses the clip.
    let out = if req.replace_original {
        unique_path(dir, &format!("{} (saving)", req.input.file_stem().unwrap_or_default().to_string_lossy()), "mp4")
    } else {
        let dir = req.out_dir.as_deref().unwrap_or(dir);
        std::fs::create_dir_all(dir)?;
        unique_path(dir, &stem, "mp4")
    };
    let total: f64 = segs.iter().map(|r| r.end - r.start).sum::<f64>() / req.speed.clamp(0.25, 4.0);

    if req.mode == "fast" && !req.needs_reencode() {
        fast_export(tools, req, &segs, &out, &progress)?;
    } else if let Some(mb) = req.target_mb {
        // Aim a little under the limit (container overhead, encoder overshoot); if it still
        // comes out too big, try once more with less.
        let limit = (mb * 1024.0 * 1024.0) as u64;
        let mut budget = mb * 0.92;
        for attempt in 0..3 {
            let size = Some(SizeTarget { mb: budget, total });
            precise_export(tools, backend, codec, req, &segs, &info, &out, total, size, &progress)?;
            let got = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(u64::MAX);
            if got <= limit {
                break;
            }
            if attempt == 2 {
                let _ = std::fs::remove_file(&out);
                return Err(anyhow!("Couldn't fit the clip under {mb:.0} MB — try trimming it shorter"));
            }
            budget *= 0.85 * limit as f64 / got as f64;
        }
    } else {
        precise_export(tools, backend, codec, req, &segs, &info, &out, total, None, &progress)?;
    }
    if req.replace_original {
        let original = req.input.with_extension("mp4");
        if let Err(e) = trash::delete(&req.input) {
            let _ = std::fs::remove_file(&out);
            return Err(anyhow!("Couldn't replace the original (is it open somewhere?): {e}"));
        }
        std::fs::rename(&out, &original)?;
        progress(1.0);
        return Ok(original);
    }
    progress(1.0);
    Ok(out)
}

/// Settings derived from a file-size budget.
#[derive(Clone, Copy)]
struct SizeTarget {
    mb: f64,
    total: f64,
}

impl SizeTarget {
    const AUDIO_KBPS: u32 = 128;

    fn video_kbps(&self, with_audio: bool) -> u32 {
        let all = self.mb * 8192.0 / self.total.max(0.5);
        let audio = if with_audio { Self::AUDIO_KBPS as f64 } else { 0.0 };
        ((all - audio).max(250.0)) as u32
    }

    /// Lower resolution/frame rate when the bitrate is too low to look good at full size.
    fn max_height(&self, kbps: u32) -> u32 {
        match kbps {
            0..=900 => 480,
            901..=2500 => 720,
            2501..=5000 => 1080,
            _ => 0,
        }
    }

    fn max_fps(&self, kbps: u32) -> u32 {
        if kbps < 2000 { 30 } else { 60 }
    }
}

/// Stream-copies each range and concatenates them. Instant, lossless, but cuts land on keyframes
/// (recorded clips have one every second).
fn fast_export(tools: &Tools, req: &ExportRequest, segs: &[Range], out: &Path, progress: &impl Fn(f64)) -> Result<()> {
    let tmp = std::env::temp_dir().join(format!("klipno_export_{}", std::process::id()));
    std::fs::create_dir_all(&tmp)?;
    let mut list = String::new();
    for (i, r) in segs.iter().enumerate() {
        let part = tmp.join(format!("part{i}.mp4"));
        let mut c = ffmpeg::command(&tools.ffmpeg);
        c.args(["-hide_banner", "-loglevel", "error", "-y", "-ss", &format!("{:.3}", r.start), "-i"]).arg(&req.input);
        c.args(["-t", &format!("{:.3}", r.end - r.start), "-map", "0:v:0"]);
        if !req.mute {
            c.args(["-map", "0:a?"]);
        }
        c.args(["-c", "copy", "-avoid_negative_ts", "make_zero"]).arg(&part);
        let st = c.stdin(Stdio::null()).status()?;
        if !st.success() {
            let _ = std::fs::remove_dir_all(&tmp);
            return Err(anyhow!("FFmpeg failed cutting segment {}", i + 1));
        }
        list.push_str(&format!("file '{}'\n", part.to_string_lossy().replace('\\', "/").replace('\'', "'\\''")));
        progress((i + 1) as f64 / (segs.len() + 1) as f64);
    }
    let list_path = tmp.join("list.txt");
    std::fs::write(&list_path, list)?;
    let st = ffmpeg::command(&tools.ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i"])
        .arg(&list_path)
        .args(["-c", "copy", "-movflags", "+faststart"])
        .arg(out)
        .stdin(Stdio::null())
        .status()?;
    let _ = std::fs::remove_dir_all(&tmp);
    if !st.success() {
        return Err(anyhow!("FFmpeg failed joining segments"));
    }
    Ok(())
}

fn even(x: f64) -> u32 {
    ((x / 2.0).floor() as u32 * 2).max(2)
}

#[allow(clippy::too_many_arguments)]
fn precise_export(
    tools: &Tools,
    backend: &str,
    codec: &str,
    req: &ExportRequest,
    segs: &[Range],
    info: &ffmpeg::MediaInfo,
    out: &Path,
    total: f64,
    size: Option<SizeTarget>,
    progress: &impl Fn(f64),
) -> Result<()> {
    let keep = segs.iter().map(|r| format!("between(t,{:.4},{:.4})", r.start, r.end)).collect::<Vec<_>>().join("+");
    let pts = shift_expr(segs);
    let speed = req.speed.clamp(0.25, 4.0);
    let with_audio = info.has_audio && !req.mute;
    let size_kbps = size.map(|s| s.video_kbps(with_audio));

    let mut v = format!("[0:v]select='{keep}',setpts='{pts}'");
    if (speed - 1.0).abs() > 1e-3 {
        v.push_str(&format!(",setpts=PTS/{speed:.4}"));
    }
    if req.mirror {
        v.push_str(",hflip");
    }
    if let Some((aw, ah)) = req.aspect.split_once(':').and_then(|(a, b)| Some((a.parse::<f64>().ok()?, b.parse::<f64>().ok()?))) {
        let (w, h) = (info.width as f64, info.height as f64);
        let target = aw / ah;
        let pos = req.crop_pos.clamp(0.0, 1.0);
        let (cw, ch) = if w / h > target { (even(h * target), even(h)) } else { (even(w), even(w / target)) };
        let x = ((w - cw as f64) * pos).round() as u32;
        let y = ((h - ch as f64) * pos).round() as u32;
        v.push_str(&format!(",crop={cw}:{ch}:{x}:{y}"));
    }
    // Output height: the user's choice, lowered further if a size budget needs it.
    let mut height = req.output_height;
    let mut fps = info.fps.round().max(1.0) as u32;
    if req.fps > 0 && req.fps < fps {
        v.push_str(&format!(",fps={}", req.fps));
        fps = req.fps;
    }
    if let (Some(s), Some(k)) = (size, size_kbps) {
        let cap = s.max_height(k);
        if cap > 0 && info.height > cap && (height == 0 || height > cap) {
            height = cap;
        }
        let fcap = s.max_fps(k);
        if fps > fcap {
            v.push_str(&format!(",fps={fcap}"));
            fps = fcap;
        }
    }
    if height > 0 {
        v.push_str(&format!(",scale=-2:{height}:flags=lanczos"));
    }
    // Fades run on the output timeline (after cuts and speed): up to half a second, never more
    // than a quarter of the clip.
    let fade = (total / 4.0).min(0.5);
    if req.fade && fade > 0.05 {
        v.push_str(&format!(",fade=t=in:d={fade:.3},fade=t=out:st={:.3}:d={fade:.3}", total - fade));
    }
    v.push_str(",format=yuv420p[v]");

    let mut graph = v;
    if with_audio {
        // async=1 fills/trims the few samples where whole audio frames straddle a cut.
        // The chosen track, if the clip has it (separate-tracks clips: 1 = game, 2 = mic).
        let track = if req.audio_track < info.audio_tracks { req.audio_track } else { 0 };
        let mut a = format!(";[0:a:{track}]aselect='{keep}',asetpts='{pts}',aresample=async=1:first_pts=0");
        if (speed - 1.0).abs() > 1e-3 {
            // atempo accepts 0.5..2.0 per instance; chain for larger factors.
            let mut s = speed;
            while s > 2.0 {
                a.push_str(",atempo=2.0");
                s /= 2.0;
            }
            while s < 0.5 {
                a.push_str(",atempo=0.5");
                s /= 0.5;
            }
            a.push_str(&format!(",atempo={s:.4}"));
        }
        if (req.volume - 1.0).abs() > 1e-3 {
            a.push_str(&format!(",volume={:.3}", req.volume.clamp(0.0, 4.0)));
        }
        if req.fade && fade > 0.05 {
            a.push_str(&format!(",afade=t=in:d={fade:.3},afade=t=out:st={:.3}:d={fade:.3}", total - fade));
        }
        a.push_str("[a]");
        graph.push_str(&a);
    }

    let mut c = ffmpeg::command(&tools.ffmpeg);
    c.args(["-hide_banner", "-loglevel", "error", "-y", "-hwaccel", "auto"]);
    // Only decode the span being kept: seek to the first range, stop after the last. -copyts keeps
    // the source timestamps, so the select/setpts expressions above still line up.
    let (from, to) = (segs[0].start, segs[segs.len() - 1].end);
    c.args(["-copyts", "-ss", &format!("{from:.4}"), "-t", &format!("{:.4}", to - from + 0.1), "-i"]).arg(&req.input);
    c.args(["-filter_complex", &graph, "-map", "[v]"]);
    if with_audio {
        let ab = if size.is_some() { format!("{}k", SizeTarget::AUDIO_KBPS) } else { "192k".into() };
        c.args(["-map", "[a]", "-c:a", "aac", "-b:a", &ab]);
    }
    let rate = match size_kbps {
        Some(k) => ffmpeg::Rate::Capped(k),
        None => ffmpeg::Rate::Quality("ultra"),
    };
    // H.264 for size-limited exports: it plays inline in every browser, chat app and phone.
    let codec = if size.is_some() { "h264" } else { codec };
    c.args(ffmpeg::video_encoder_args(backend, codec, rate, fps, false));
    c.args(["-movflags", "+faststart"]);
    run_with_progress(c, out, total, progress)
}

/// setpts/asetpts expression moving the kept ranges back to back from 0. Both streams get the
/// same shift (not each renumbered from its own first frame), so they stay in sync.
fn shift_expr(segs: &[Range]) -> String {
    let mut off = format!("{:.4}", segs[0].start);
    for w in segs.windows(2) {
        off.push_str(&format!("+gte(T,{:.4})*{:.4}", w[1].start, w[1].start - w[0].end));
    }
    format!("(T-({off}))/TB")
}

/// Runs an FFmpeg encode to `out`, reporting progress (0..1) from its `-progress` output
/// against `total` seconds of output. A failed run leaves no partial file.
fn run_with_progress(mut c: std::process::Command, out: &Path, total: f64, progress: &impl Fn(f64)) -> Result<()> {
    c.args(["-progress", "pipe:1", "-nostats"]).arg(out);
    let mut child = c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;

    let stderr = child.stderr.take();
    let err_thread = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut e) = stderr {
            let _ = std::io::Read::read_to_string(&mut e, &mut s);
        }
        s
    });
    if let Some(stdout) = child.stdout.take() {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(us) = line.strip_prefix("out_time_us=").and_then(|v| v.parse::<f64>().ok()) {
                if total > 0.0 {
                    progress((us / 1e6 / total).clamp(0.0, 0.99));
                }
            }
        }
    }
    let status = child.wait()?;
    let errors = err_thread.join().unwrap_or_default();
    if !status.success() {
        let _ = std::fs::remove_file(out);
        return Err(anyhow!("Export failed: {}", errors.lines().last().unwrap_or("unknown FFmpeg error")));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Exports the clip produced by `recorder::tests::sync_probe` in both modes.
    /// Run with: cargo test export_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn export_probe() {
        let tools = ffmpeg::locate("").unwrap();
        let input = std::env::temp_dir().join("klipno_sync_probe").join("probe.mp4");
        let base = ExportRequest {
            input: input.clone(),
            segments: vec![Range { start: 0.5, end: 2.0 }, Range { start: 3.0, end: 5.0 }],
            speed: 1.0, volume: 1.0, mute: false, aspect: "original".into(), crop_pos: 0.5,
            output_height: 0, mode: "fast".into(), name: Some("probe fast".into()), target_mb: None, replace_original: false,
            out_dir: None, fps: 0, fade: false, mirror: false, audio_track: 0,
        };
        let fast = export(&tools, "nvenc", "h264", &base, |_| {}).unwrap();
        let precise_req = ExportRequest {
            mode: "precise".into(), speed: 2.0, volume: 1.5, aspect: "9:16".into(), output_height: 720,
            name: Some("probe precise".into()), ..base
        };
        let t = std::time::Instant::now();
        let precise = export(&tools, "nvenc", "h264", &precise_req, |p| print!("{:.0}% ", p * 100.0)).unwrap();
        println!("\nprecise took {:?}", t.elapsed());
        for p in [fast, precise] {
            let i = ffmpeg::probe(&tools.ffprobe, &p).unwrap();
            println!("OUT {} -> {}x{} {:.2}s audio={}", p.file_name().unwrap().to_string_lossy(), i.width, i.height, i.duration, i.has_audio);
            std::fs::remove_file(p).ok();
        }
    }
}

#[cfg(test)]
mod shift_tests {
    use super::*;

    #[test]
    fn ranges_butt_together() {
        let e = shift_expr(&[Range { start: 1.0, end: 2.0 }, Range { start: 5.0, end: 6.0 }]);
        assert_eq!(e, "(T-(1.0000+gte(T,5.0000)*3.0000))/TB");
    }

    /// Exports `KLIPNO_SYNC_SRC` (a real clip) and checks audio and video come out the same length.
    /// Run with: KLIPNO_SYNC_SRC=path cargo test sync_export_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn sync_export_probe() {
        let tools = ffmpeg::locate("").unwrap();
        let input = PathBuf::from(std::env::var("KLIPNO_SYNC_SRC").unwrap());
        let req = ExportRequest {
            input, segments: vec![Range { start: 40.0, end: 44.0 }, Range { start: 50.0, end: 53.0 }],
            speed: 1.0, volume: 1.0, mute: false, aspect: "original".into(), crop_pos: 0.5,
            output_height: 0, mode: "precise".into(), name: Some("sync probe".into()), target_mb: None, replace_original: false, out_dir: None, fps: 0, fade: false, mirror: false, audio_track: 0,
        };
        let t = std::time::Instant::now();
        let out = export(&tools, "auto", "h264", &req, |_| {}).unwrap();
        println!("took {:?}", t.elapsed());
        let o = std::process::Command::new(&tools.ffprobe)
            .args(["-v", "error", "-show_entries", "stream=codec_type,start_time,duration", "-of", "csv=p=0"])
            .arg(&out).output().unwrap();
        println!("{}", String::from_utf8_lossy(&o.stdout));
    }
}

#[cfg(test)]
mod size_tests {
    use super::*;

    /// A hard-to-compress 30 s 1080p60 clip must come out under 10 MB.
    /// Run with: cargo test size_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn size_probe() {
        let tools = ffmpeg::locate("").unwrap();
        let dir = std::env::temp_dir().join("klipno_size_probe");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let input = dir.join("busy.mp4");
        let st = std::process::Command::new(&tools.ffmpeg)
            .args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=60:d=30,noise=alls=40:allf=t", "-f", "lavfi", "-i", "sine=f=440:d=30"])
            .args(["-c:v", "h264_nvenc", "-cq", "18", "-c:a", "aac", "-shortest"])
            .arg(&input)
            .status()
            .unwrap();
        assert!(st.success());
        let req = ExportRequest {
            input: input.clone(),
            segments: vec![Range { start: 0.0, end: 30.0 }],
            speed: 1.0, volume: 1.0, mute: false, aspect: "original".into(), crop_pos: 0.5,
            output_height: 0, mode: "precise".into(), name: None, target_mb: Some(10.0), replace_original: false, out_dir: None, fps: 0, fade: false, mirror: false, audio_track: 0,
        };
        let t = std::time::Instant::now();
        let out = export(&tools, "nvenc", "h264", &req, |_| {}).unwrap();
        let size = std::fs::metadata(&out).unwrap().len() as f64 / 1024.0 / 1024.0;
        let src = std::fs::metadata(&input).unwrap().len() as f64 / 1024.0 / 1024.0;
        let i = ffmpeg::probe(&tools.ffprobe, &out).unwrap();
        println!("SOURCE {src:.1} MB -> {} {size:.2} MB, {}x{} {:.0} fps, {:.1}s, audio={} in {:?}",
            out.file_name().unwrap().to_string_lossy(), i.width, i.height, i.fps, i.duration, i.has_audio, t.elapsed());
        assert!(size <= 10.0, "{size:.2} MB is over 10 MB");
        assert!(size > 6.0, "{size:.2} MB wastes the budget");
    }
}

#[cfg(test)]
mod replace_tests {
    use super::*;

    /// Overwriting keeps the same path with the edited content and leaves no temp file.
    /// Run with: cargo test replace_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn replace_probe() {
        let tools = ffmpeg::locate("").unwrap();
        let dir = std::env::temp_dir().join("klipno_replace_probe");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let input = dir.join("clip.mp4");
        let st = std::process::Command::new(&tools.ffmpeg)
            .args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=6", "-f", "lavfi", "-i", "sine=d=6", "-c:v", "libx264", "-c:a", "aac", "-shortest"])
            .arg(&input)
            .status()
            .unwrap();
        assert!(st.success());
        let req = ExportRequest {
            input: input.clone(),
            segments: vec![Range { start: 1.0, end: 3.0 }],
            speed: 1.0, volume: 1.0, mute: false, aspect: "original".into(), crop_pos: 0.5,
            output_height: 0, mode: "precise".into(), name: None, target_mb: None, replace_original: true, out_dir: None, fps: 0, fade: false, mirror: false, audio_track: 0,
        };
        let out = export(&tools, "nvenc", "h264", &req, |_| {}).unwrap();
        let files: Vec<String> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        let dur = ffmpeg::probe(&tools.ffprobe, &out).unwrap().duration;
        println!("OUT {} -> {dur:.2}s; folder: {files:?}", out.display());
        assert_eq!(out, input);
        assert!((dur - 2.0).abs() < 0.1);
        assert_eq!(files, vec!["clip.mp4".to_string()]);
    }
}

#[cfg(test)]
mod quick_edit_tests {
    use super::*;

    /// Loudness (dB) of `file`'s only audio track around `hz`.
    fn level_at(tools: &Tools, file: &Path, hz: u32) -> f64 {
        let o = std::process::Command::new(&tools.ffmpeg)
            .args(["-hide_banner", "-i"])
            .arg(file)
            .args(["-af", &format!("bandpass=f={hz}:width_type=h:w=60,volumedetect"), "-f", "null", "-"])
            .output()
            .unwrap();
        let e = String::from_utf8_lossy(&o.stderr);
        e.lines().find_map(|l| l.split("mean_volume:").nth(1)).and_then(|v| v.trim().trim_end_matches(" dB").parse().ok()).unwrap()
    }

    /// Average brightness (0-255) of the frame at `at` seconds.
    fn luma_at(tools: &Tools, file: &Path, at: f64) -> f64 {
        let o = std::process::Command::new(&tools.ffmpeg)
            .args(["-v", "error", "-ss", &format!("{at:.3}"), "-i"])
            .arg(file)
            .args(["-frames:v", "1", "-vf", "scale=32:18,format=gray", "-f", "rawvideo", "-"])
            .output()
            .unwrap();
        assert!(!o.stdout.is_empty(), "no frame at {at:.2}s");
        o.stdout.iter().map(|&b| b as f64).sum::<f64>() / o.stdout.len() as f64
    }

    /// Frame rate, fade, mirror and track choice on the 3-track clip from `recorder::tests::tone_probe`
    /// (game = 440 Hz, mic = 880 Hz). Run tone_probe first, then:
    /// cargo test quick_edits_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn quick_edits_probe() {
        let tools = ffmpeg::locate("").unwrap();
        let input = std::env::temp_dir().join("klipno_tone_probe").join("plain.mp4");
        assert_eq!(ffmpeg::probe(&tools.ffprobe, &input).unwrap().audio_tracks, 3, "needs the separate-tracks clip");
        let req = ExportRequest {
            input, segments: vec![Range { start: 1.0, end: 7.0 }],
            speed: 1.0, volume: 1.0, mute: false, aspect: "original".into(), crop_pos: 0.5,
            output_height: 0, mode: "precise".into(), name: Some("quick edits probe".into()), target_mb: None, replace_original: false,
            out_dir: None, fps: 15, fade: true, mirror: true, audio_track: 2,
        };
        let out = export(&tools, "x264", "h264", &req, |_| {}).unwrap();
        let i = ffmpeg::probe(&tools.ffprobe, &out).unwrap();
        let (mic, game) = (level_at(&tools, &out, 880), level_at(&tools, &out, 440));
        let (first, mid, last) = (luma_at(&tools, &out, 0.0), luma_at(&tools, &out, 3.0), luma_at(&tools, &out, i.duration - 0.15));
        println!("OUT {:.2}s {:.1} fps, {} audio track(s); 880 Hz {mic:.1} dB vs 440 Hz {game:.1} dB; luma first {first:.0} mid {mid:.0} last {last:.0}", i.duration, i.fps, i.audio_tracks);
        std::fs::remove_file(&out).ok();
        assert!((i.fps - 15.0).abs() < 0.5, "frame rate");
        assert_eq!(i.audio_tracks, 1);
        assert!(mic > game + 10.0, "kept the mic track");
        assert!(first < mid * 0.5 && last < mid * 0.5, "fades from and to black");
    }
}
