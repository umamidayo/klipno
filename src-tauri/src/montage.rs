//! Edit projects: a timeline of clip segments with transitions, optional music and title
//! card, rendered in one FFmpeg pass. "Auto montage" builds a project for you: the best moment
//! of each clip, cut on the music's beat.
//!
//! Timing: each transition overlaps the end of one item and the start of the next. In auto
//! montages the overlap (`xd`) is centred on a beat, so the cut lands on the beat.

use crate::ffmpeg::{self, Tools};
use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Stdio;

/// One clip segment on the timeline.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub clip: PathBuf,
    /// Seconds into the clip.
    pub start: f64,
    pub end: f64,
    /// Game sound level, 0..2 (0 = muted).
    pub volume: f64,
    /// Transition into this item: "cut" or an FFmpeg xfade name ("fade", "slideleft", …).
    pub transition: String,
    /// This transition's length; None = the project's default.
    #[serde(default)]
    pub transition_duration: Option<f64>,
}

/// A sound or song on the audio track.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioItem {
    pub file: PathBuf,
    /// Where it starts on the timeline, seconds.
    pub at: f64,
    /// The part of the file that plays.
    pub start: f64,
    pub end: f64,
    pub volume: f64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Music {
    /// Older projects' single song (now an audio item); kept so they still load.
    pub id: String,
    pub volume: f64,
    /// Seconds into the song where the video starts.
    pub offset: f64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Title {
    pub text: String,
    pub subtitle: String,
    pub duration: f64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub items: Vec<Item>,
    #[serde(default)]
    pub music: Option<Music>,
    #[serde(default)]
    pub audio: Vec<AudioItem>,
    pub title: Option<Title>,
    /// Length of every (non-cut) transition, seconds.
    pub transition: f64,
    pub fade_out: bool,
    /// "#rrggbb" for the title card's accent line.
    #[serde(default)]
    pub accent: String,
}

/// What "Auto montage" needs.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AutoRequest {
    pub clips: Vec<PathBuf>,
    /// A song's path, or "" for none.
    pub music: String,
    /// Beats per clip: 0 = automatic, otherwise 2, 4, 8 or 16.
    #[serde(default)]
    pub beats_per_clip: u32,
    pub game_audio: bool,
    /// None = no title card.
    pub title: Option<Title>,
    #[serde(default)]
    pub accent: String,
}

/// The rhythm of a piece of music.
#[derive(Debug, Clone)]
pub struct Beats {
    /// Seconds per beat.
    pub period: f64,
    /// Time of the first beat.
    pub phase: f64,
    pub duration: f64,
    /// Loudness per `hop` seconds, to find the most energetic section.
    pub energy: Vec<f32>,
    pub hop: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Segment {
    pub clip: usize,
    /// Where in the clip this segment starts, and how long it plays (overlaps included).
    pub start: f64,
    pub len: f64,
    /// Output time of the cut into this segment (a beat).
    pub cut: f64,
}

#[derive(Debug, Clone)]
pub struct Plan {
    pub title_len: f64,
    pub xd: f64,
    pub segs: Vec<Segment>,
    /// Output length; tests check it against `layout()`.
    #[allow(dead_code)]
    pub total: f64,
    pub music_start: f64,
}

const TITLE_BEATS: u32 = 4;
pub const TRANSITIONS: [&str; 10] = ["slideleft", "zoomin", "circleopen", "wipeleft", "smoothright", "radial", "slideup", "fadeblack", "hblur", "circleclose"];

// ---------------------------------------------------------------- analysis (pure)

/// Index of the window of `win` consecutive values with the largest sum.
pub fn loudest_window(values: &[f32], win: usize) -> usize {
    if values.len() <= win || win == 0 {
        return 0;
    }
    let mut sum: f32 = values[..win].iter().sum();
    let (mut best, mut best_sum) = (0, sum);
    for i in win..values.len() {
        sum += values[i] - values[i - win];
        // `>=` prefers later windows on ties: action tends to build towards the save.
        if sum >= best_sum {
            best_sum = sum;
            best = i + 1 - win;
        }
    }
    best
}

/// Start (seconds) of the loudest `len`-second stretch of mono `samples` at `rate` Hz; the
/// middle of the clip when there's no sound to go by.
pub fn best_moment(samples: &[f32], rate: f32, duration: f64, len: f64) -> f64 {
    let latest = (duration - len).max(0.0);
    let step = (rate * 0.1) as usize;
    if samples.len() < step * 4 {
        return latest / 2.0;
    }
    let rms: Vec<f32> = samples.chunks(step).map(|c| (c.iter().map(|x| x * x).sum::<f32>() / c.len() as f32).sqrt()).collect();
    let win = ((len / 0.1).round() as usize).max(1);
    (loudest_window(&rms, win) as f64 * 0.1).min(latest)
}

/// Tempo and beat grid of mono `samples` at `rate` Hz. `known_bpm` skips tempo detection
/// (built-in tracks start exactly on a beat).
pub fn analyze(samples: &[f32], rate: f32, known_bpm: Option<f64>) -> Beats {
    let hop_n = 256usize;
    let hop = hop_n as f64 / rate as f64;
    let energy: Vec<f32> = samples.chunks(hop_n).map(|c| c.iter().map(|x| x * x).sum::<f32>() / c.len() as f32).collect();
    let duration = samples.len() as f64 / rate as f64;
    if let Some(bpm) = known_bpm {
        return Beats { period: 60.0 / bpm, phase: 0.0, duration, energy, hop };
    }
    // Onset strength: rises in log energy of the full signal (kicks, bass) plus of its first
    // difference (hats, snares: the high end), so syncopated kicks under long 808s still show.
    let rise = |e: &[f32]| -> Vec<f32> {
        let log: Vec<f32> = e.iter().map(|x| (x + 1e-9).ln()).collect();
        (0..log.len()).map(|i| if i == 0 { 0.0 } else { (log[i] - log[i - 1]).max(0.0) }).collect()
    };
    let high: Vec<f32> = samples
        .chunks(hop_n)
        .map(|c| c.windows(2).map(|w| (w[1] - w[0]) * (w[1] - w[0])).sum::<f32>() / c.len().max(1) as f32)
        .collect();
    let onset: Vec<f32> = rise(&energy).iter().zip(rise(&high)).map(|(a, b)| a + b).collect();

    // Tempo: autocorrelation over 70-180 BPM. A lag scores with its multiples too (a real beat
    // repeats every 2 and 4 beats), with a gentle preference for ~120 BPM.
    let ac = |lag: f64| -> f64 {
        let l = lag.round() as usize;
        if l == 0 || l >= onset.len() {
            return 0.0;
        }
        let n = onset.len() - l;
        (0..n).map(|i| (onset[i] * onset[i + l]) as f64).sum::<f64>() / n as f64
    };
    let lag_of = |bpm: f64| 60.0 / bpm / hop;
    let (lo, hi) = (lag_of(180.0).floor() as usize, lag_of(70.0).ceil() as usize);
    let prior = |lag: f64| (-0.5 * ((60.0 / (lag * hop) / 120.0).log2() / 0.9).powi(2)).exp();
    let scores: Vec<(usize, f64)> = (lo..=hi).map(|lag| (lag, (ac(lag as f64) + 0.5 * ac(2.0 * lag as f64) + 0.25 * ac(4.0 * lag as f64)) * prior(lag as f64))).collect();
    // The strongest few local maxima are the tempo candidates.
    let mut peaks: Vec<(usize, f64)> = (1..scores.len().saturating_sub(1)).filter(|&i| scores[i].1 >= scores[i - 1].1 && scores[i].1 >= scores[i + 1].1).map(|i| scores[i]).collect();
    peaks.sort_by(|a, b| b.1.total_cmp(&a.1));
    peaks.truncate(6);
    if peaks.is_empty() {
        peaks.push((lag_of(120.0) as usize, 1.0));
    }

    // Each candidate: fit tempo and phase together (the grid that lands on the most onset energy
    // across the song, so a tiny tempo error can't drift the beats), then keep the candidate
    // whose grid hits are strongest on average. A syncopated riff can make a wrong tempo repeat
    // well, but its grid misses the real kicks and snares.
    let grid = |lag: f64, offset: f64| -> (f32, usize) {
        let (mut s, mut n) = (0.0, 0);
        let mut t = offset;
        while (t.round() as usize) < onset.len() {
            s += onset[t.round() as usize];
            n += 1;
            t += lag;
        }
        (s, n.max(1))
    };
    let mut best = (lag_of(120.0), 0.0, f64::MIN);
    for &(cand, _) in &peaks {
        let mut fit = (cand as f64, 0.0, f32::MIN);
        let mut lag = cand as f64 * 0.97;
        while lag <= cand as f64 * 1.03 {
            let mut o = 0.0;
            while o < lag {
                let (g, _) = grid(lag, o);
                if g > fit.2 {
                    fit = (lag, o, g);
                }
                o += 0.5;
            }
            lag += 0.02;
        }
        let (sum, n) = grid(fit.0, fit.1);
        let score = sum as f64 / n as f64 * prior(fit.0);
        if score > best.2 {
            best = (fit.0, fit.1, score);
        }
    }
    Beats { period: best.0 * hop, phase: best.1 * hop, duration, energy, hop }
}

/// Picks clip lengths on the beat grid. `durations` are the clips' lengths in seconds.
/// Returns (clip index, beats) for every clip long enough to use.
pub fn beat_lengths(durations: &[f64], period: f64, xd: f64, beats_per_clip: u32) -> Vec<(usize, u32)> {
    let target = beats_per_clip.max(1).min(16);
    let auto = beats_per_clip == 0;
    let n = durations.len();
    let want = if auto {
        // Aim for ~4 s per clip, shorter when there are many clips.
        let secs = if n <= 6 { 4.0 } else if n <= 15 { 3.0 } else { 2.0 };
        *[2u32, 4, 8, 16].iter().min_by(|a, b| ((**a as f64 * period - secs).abs()).total_cmp(&(**b as f64 * period - secs).abs())).unwrap()
    } else {
        target
    };
    durations
        .iter()
        .enumerate()
        .filter_map(|(i, &d)| {
            let mut b = want;
            while b > 1 && b as f64 * period + xd > d {
                b /= 2;
            }
            (b as f64 * period + xd <= d).then_some((i, b))
        })
        .collect()
}


/// Lays clips on the beat grid: an optional title for `TITLE_BEATS`, then each clip for its
/// beats. `moment(i, len)` gives where in clip i a segment of `len` seconds should start.
pub fn plan(durations: &[f64], beats: &Beats, beats_per_clip: u32, title: bool, moment: impl Fn(usize, f64) -> f64) -> Result<Plan> {
    let p = beats.period;
    let xd = (p * 0.5).min(0.4);
    let lengths = beat_lengths(durations, p, xd, beats_per_clip);
    if lengths.is_empty() {
        return Err(anyhow!("The clips are too short for a montage"));
    }
    let title_beats = if title { TITLE_BEATS } else { 0 };
    let title_len = if title { title_beats as f64 * p + xd / 2.0 } else { 0.0 };
    let mut cut = title_beats as f64 * p;
    let mut segs = Vec::new();
    for (k, &(i, b)) in lengths.iter().enumerate() {
        // Half a transition on each side that has one.
        let has_in = title || k > 0;
        let has_out = k + 1 < lengths.len();
        let len = b as f64 * p + if has_in { xd / 2.0 } else { 0.0 } + if has_out { xd / 2.0 } else { 0.0 };
        let start = moment(i, len).clamp(0.0, (durations[i] - len).max(0.0));
        segs.push(Segment { clip: i, start, len, cut });
        cut += b as f64 * p;
    }
    let total = cut;

    // Start the music at the most energetic stretch that still fits, on a bar line.
    let bar = 4.0 * p;
    let mut music_start = beats.phase;
    let mut best = f32::MIN;
    let mut m0 = beats.phase;
    while m0 + total <= beats.duration {
        let (a, b) = ((m0 / beats.hop) as usize, ((m0 + total) / beats.hop) as usize);
        let e: f32 = beats.energy[a.min(beats.energy.len())..b.min(beats.energy.len())].iter().sum();
        if e > best {
            best = e;
            music_start = m0;
        }
        m0 += bar;
    }
    Ok(Plan { title_len, xd, segs, total, music_start })
}

/// Where everything sits on the output timeline: (title length, per item (offset, length,
/// overlap with the previous), total). Must match `src/lib/project.ts`.
pub fn layout(p: &Project, fps: f64) -> (f64, Vec<(f64, f64, f64)>, f64) {
    let title_len = p.title.as_ref().map_or(0.0, |t| t.duration.max(0.5));
    let mut t = title_len;
    let mut prev_len = title_len;
    let mut out = Vec::new();
    for (k, it) in p.items.iter().enumerate() {
        let len = (it.end - it.start).max(0.1);
        let first = k == 0 && p.title.is_none();
        let overlap = if first {
            0.0
        } else if it.transition == "cut" {
            1.0 / fps
        } else {
            it.transition_duration.unwrap_or(p.transition).max(1.0 / fps).min(len / 2.0).min(prev_len / 2.0)
        };
        let offset = t - overlap;
        out.push((offset, len, overlap));
        t = offset + len;
        prev_len = len;
    }
    (title_len, out, t)
}

/// Builds a project with the best moment of each clip cut on the music's beat.
pub fn auto(tools: &Tools, req: &AutoRequest, music: Option<(PathBuf, Option<f64>)>, progress: impl Fn(f64, &str)) -> Result<Project> {
    if req.clips.len() < 2 {
        return Err(anyhow!("Pick at least two clips"));
    }
    let infos = req.clips.iter().map(|p| ffmpeg::probe(&tools.ffprobe, p)).collect::<Result<Vec<_>>>()?;
    let durations: Vec<f64> = infos.iter().map(|i| i.duration).collect();
    const RATE: u32 = 4000;
    let sounds: Vec<Vec<f32>> = req
        .clips
        .iter()
        .enumerate()
        .map(|(i, p)| {
            progress(0.8 * i as f64 / req.clips.len() as f64, "Finding the best moments…");
            decode_mono(tools, p, RATE)
        })
        .collect();
    progress(0.85, "Matching the beat…");
    let beats = match &music {
        Some((path, bpm)) => {
            let s = decode_mono(tools, path, 11025);
            if s.is_empty() {
                return Err(anyhow!("Couldn't read the music file"));
            }
            analyze(&s, 11025.0, *bpm)
        }
        None => Beats { period: 0.5, phase: 0.0, duration: f64::MAX, energy: vec![1.0], hop: f64::MAX },
    };
    let title = req.title.as_ref().filter(|t| !t.text.trim().is_empty() || !t.subtitle.trim().is_empty());
    let plan = plan(&durations, &beats, req.beats_per_clip, title.is_some(), |i, len| best_moment(&sounds[i], RATE as f32, durations[i], len))?;
    let has_music = music.is_some();
    let items = plan
        .segs
        .iter()
        .enumerate()
        .map(|(k, s)| Item {
            clip: req.clips[s.clip].clone(),
            start: s.start,
            end: s.start + s.len,
            volume: if !req.game_audio && has_music { 0.0 } else if has_music { 0.35 } else { 1.0 },
            transition: if k == 0 { "fade".into() } else { TRANSITIONS[(k - 1) % TRANSITIONS.len()].into() },
            transition_duration: None,
        })
        .collect();
    progress(1.0, "Done");
    Ok(Project {
        items,
        music: None,
        audio: match &music {
            Some((path, _)) => vec![AudioItem { file: path.clone(), at: 0.0, start: plan.music_start, end: plan.music_start + plan.total, volume: 0.9 }],
            None => vec![],
        },
        title: title.map(|t| Title { duration: plan.title_len, ..t.clone() }),
        transition: plan.xd,
        fade_out: true,
        accent: req.accent.clone(),
    })
}

// ---------------------------------------------------------------- rendering

/// Decodes the first audio track of `path` to mono at `rate` Hz (empty when it has none).
pub fn decode_mono(tools: &Tools, path: &Path, rate: u32) -> Vec<f32> {
    let out = ffmpeg::command(&tools.ffmpeg)
        .args(["-v", "error", "-i"])
        .arg(path)
        .args(["-vn", "-map", "0:a:0?", "-ac", "1", "-ar", &rate.to_string(), "-f", "f32le", "-"])
        .stdin(Stdio::null())
        .output();
    out.map(|o| o.stdout.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect()).unwrap_or_default()
}

/// A path inside an FFmpeg filter argument: forward slashes, escaped colon, single-quoted.
fn filter_path(p: &Path) -> String {
    format!("'{}'", p.display().to_string().replace('\\', "/").replace(':', "\\:").replace('\'', "\\'"))
}

fn font(names: &[&str]) -> Option<PathBuf> {
    let dir = PathBuf::from(std::env::var_os("WINDIR").unwrap_or_else(|| "C:\\Windows".into())).join("Fonts");
    names.iter().map(|n| dir.join(n)).find(|p| p.is_file())
}

/// Still images and GIFs can go on the video track too (memes, stickers, slides).
pub fn is_image(p: &Path) -> bool {
    p.extension().is_some_and(|e| matches!(e.to_string_lossy().to_lowercase().as_str(), "png" | "jpg" | "jpeg" | "webp" | "bmp" | "gif"))
}

fn is_gif(p: &Path) -> bool {
    p.extension().is_some_and(|e| e.eq_ignore_ascii_case("gif"))
}

/// Renders a project: the video track (clips, videos, images) with transitions, the title
/// card, the clips' own sound and every audio-track item, mixed. `progress(fraction, stage)`.
pub fn render(tools: &Tools, backend: &str, codec: &str, project: &Project, out: &Path, progress: impl Fn(f64, &str)) -> Result<()> {
    if project.items.is_empty() {
        return Err(anyhow!("The timeline is empty"));
    }
    progress(0.0, "Preparing…");
    let still = |w: u32, h: u32| ffmpeg::MediaInfo { duration: 0.0, width: w, height: h, fps: 0.0, has_audio: false, video_codec: String::new(), size: 0 };
    let infos: Vec<ffmpeg::MediaInfo> = project
        .items
        .iter()
        .map(|it| match ffmpeg::probe(&tools.ffprobe, &it.clip) {
            Ok(i) if is_image(&it.clip) => ffmpeg::MediaInfo { has_audio: false, ..i },
            Ok(i) => i,
            Err(_) if is_image(&it.clip) => still(0, 0),
            Err(e) => ffmpeg::MediaInfo { video_codec: format!("ERR {e}"), ..still(0, 0) },
        })
        .collect();
    if let Some((it, i)) = project.items.iter().zip(&infos).find(|(_, i)| i.video_codec.starts_with("ERR ")) {
        return Err(anyhow!("Can't read {}: {}", it.clip.display(), &i.video_codec[4..]));
    }

    // Output format: the first video's size (at most 1080p) and 60 or 30 fps; 1080p30 for
    // an all-image edit.
    let first = project.items.iter().zip(&infos).find(|(it, _)| !is_image(&it.clip)).map(|(_, i)| i);
    let (w0, h0) = first.map_or((1920.0, 1080.0), |i| (i.width.max(2) as f64, i.height.max(2) as f64));
    let scale = (1080.0 / h0).min(1.0);
    let (w, h) = (((w0 * scale / 2.0).round() * 2.0) as u32, ((h0 * scale / 2.0).round() * 2.0) as u32);
    let fps = if first.is_some_and(|i| i.fps >= 50.0) { 60 } else { 30 };
    let (title_len, slots, total) = layout(project, fps as f64);

    let tmp = std::env::temp_dir().join(format!("klipno-edit-{}-{}", std::process::id(), out.file_stem().unwrap_or_default().to_string_lossy()));
    std::fs::create_dir_all(&tmp)?;
    let accent = if project.accent.len() == 7 && project.accent.starts_with('#') && project.accent[1..].chars().all(|c| c.is_ascii_hexdigit()) {
        format!("0x{}", &project.accent[1..])
    } else {
        "0xff4655".into()
    };

    let mut g = String::new();
    let afmt = "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo";
    // Title card (text through files, so user text never needs filter escaping).
    let mut prev_v: Option<String> = None;
    let mut prev_a: Option<String> = None;
    if let Some(t) = &project.title {
        let title_file = tmp.join("title.txt");
        let sub_file = tmp.join("subtitle.txt");
        std::fs::write(&title_file, t.text.trim())?;
        std::fs::write(&sub_file, t.subtitle.trim())?;
        g.push_str(&format!("color=c=0x0b0d12:s={w}x{h}:r={fps}:d={title_len:.4},format=yuv420p"));
        let bw = w / 10;
        g.push_str(&format!(",drawbox=x={}:y={}:w={bw}:h={}:color={accent}:t=fill:enable='gte(t,0.35)'", (w - bw) / 2, h / 2 + h / 28, (h / 160).max(2)));
        if let (Some(big), Some(small)) = (font(&["seguibl.ttf", "segoeuib.ttf", "arialbd.ttf"]), font(&["segoeui.ttf", "arial.ttf"])) {
            if !t.text.trim().is_empty() {
                g.push_str(&format!(
                    ",drawtext=fontfile={}:textfile={}:fontsize={}:fontcolor=white:x=(w-text_w)/2:y=h/2-text_h-{}:alpha='min(1,max(0,(t-0.1)/0.45))'",
                    filter_path(&big),
                    filter_path(&title_file),
                    h / 10,
                    h / 40
                ));
            }
            if !t.subtitle.trim().is_empty() {
                g.push_str(&format!(
                    ",drawtext=fontfile={}:textfile={}:fontsize={}:fontcolor=0xa3abbd:x=(w-text_w)/2:y=h/2+{}:alpha='min(1,max(0,(t-0.4)/0.45))'",
                    filter_path(&small),
                    filter_path(&sub_file),
                    h / 30,
                    h / 14
                ));
            }
        }
        g.push_str(",settb=AVTB,setpts=PTS-STARTPTS[t];");
        g.push_str(&format!("anullsrc=r=48000:cl=stereo,atrim=duration={title_len:.4},{afmt}[ta];"));
        prev_v = Some("t".into());
        prev_a = Some("ta".into());
    }

    for (k, (it, &(offset, len, overlap))) in project.items.iter().zip(&slots).enumerate() {
        g.push_str(&format!(
            "[{k}:v]scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps},format=yuv420p,trim=duration={len:.4},settb=AVTB,setpts=PTS-STARTPTS[v{k}];"
        ));
        let vol = it.volume.clamp(0.0, 2.0);
        if infos[k].has_audio && vol > 0.0 {
            g.push_str(&format!("[{k}:a:0]aresample=48000,{afmt},asetpts=PTS-STARTPTS,apad=whole_dur={len:.4},atrim=duration={len:.4},volume={vol:.3}[a{k}];"));
        } else {
            g.push_str(&format!("anullsrc=r=48000:cl=stereo,atrim=duration={len:.4},{afmt}[a{k}];"));
        }
        match (&prev_v, &prev_a) {
            (Some(pv), Some(pa)) => {
                let tr = if it.transition == "cut" || !valid_transition(&it.transition) { "fade" } else { it.transition.as_str() };
                g.push_str(&format!("[{pv}][v{k}]xfade=transition={tr}:duration={overlap:.4}:offset={offset:.4}[x{k}];"));
                g.push_str(&format!("[{pa}][a{k}]acrossfade=d={overlap:.4}:c1=tri:c2=tri[y{k}];"));
                prev_v = Some(format!("x{k}"));
                prev_a = Some(format!("y{k}"));
            }
            _ => {
                prev_v = Some(format!("v{k}"));
                prev_a = Some(format!("a{k}"));
            }
        }
    }
    let (pv, pa) = (prev_v.unwrap(), prev_a.unwrap());
    let fade = if project.fade_out { 1.2f64.min(total / 4.0) } else { 0.0 };
    if fade > 0.0 {
        g.push_str(&format!("[{pv}]fade=t=out:st={:.4}:d={fade:.4}[vout];", total - fade));
    } else {
        g.push_str(&format!("[{pv}]null[vout];"));
    }

    // The audio track: each sound delayed to its place, then everything mixed.
    let mut audio: Vec<AudioItem> = project.audio.iter().filter(|a| a.at < total && a.end > a.start).cloned().collect();
    if let Some(m) = &project.music {
        audio.push(AudioItem { file: PathBuf::from(&m.id), at: 0.0, start: m.offset, end: m.offset + total, volume: m.volume });
    }
    let n = project.items.len();
    let mut mix = format!("[{pa}]");
    for (k, a) in audio.iter().enumerate() {
        let len = (a.end - a.start).min(total - a.at).max(0.05);
        let ms = (a.at.max(0.0) * 1000.0).round() as u64;
        g.push_str(&format!(
            "[{}:a:0]aresample=48000,{afmt},asetpts=PTS-STARTPTS,atrim=duration={len:.4},afade=t=in:d=0.02,afade=t=out:st={:.4}:d=0.03,volume={:.3},adelay={ms}:all=1,apad=whole_dur={total:.4},atrim=duration={total:.4}[s{k}];",
            n + k,
            (len - 0.03).max(0.0),
            a.volume.clamp(0.0, 2.0)
        ));
        mix.push_str(&format!("[s{k}]"));
    }
    g.push_str(&format!("{mix}amix=inputs={}:duration=first:normalize=0", audio.len() + 1));
    if fade > 0.0 {
        g.push_str(&format!(",afade=t=out:st={:.4}:d={fade:.4}", total - fade));
    }
    g.push_str(",alimiter=limit=0.95[aout]");

    let mut c = ffmpeg::command(&tools.ffmpeg);
    c.args(["-hide_banner", "-loglevel", "error", "-y"]);
    for (it, &(_, len, _)) in project.items.iter().zip(&slots) {
        if is_gif(&it.clip) {
            // GIFs loop for as long as they're on the timeline.
            c.args(["-ignore_loop", "0", "-t", &format!("{:.4}", len + 0.1), "-i"]).arg(&it.clip);
        } else if is_image(&it.clip) {
            c.args(["-loop", "1", "-framerate", &fps.to_string(), "-t", &format!("{:.4}", len + 0.1), "-i"]).arg(&it.clip);
        } else {
            c.args(["-ss", &format!("{:.4}", it.start.max(0.0)), "-t", &format!("{:.4}", len + 0.1), "-i"]).arg(&it.clip);
        }
    }
    for a in &audio {
        c.args(["-ss", &format!("{:.4}", a.start.max(0.0)), "-t", &format!("{:.4}", (a.end - a.start).max(0.05) + 0.1), "-i"]).arg(&a.file);
    }
    let graph_file = tmp.join("graph.txt");
    std::fs::write(&graph_file, &g)?;
    // "-/option file" reads the value from a file (the graph can be long).
    c.arg("-/filter_complex").arg(&graph_file);
    c.args(["-map", "[vout]", "-map", "[aout]", "-c:a", "aac", "-b:a", "192k", "-t", &format!("{total:.4}")]);
    c.args(ffmpeg::video_encoder_args(backend, codec, ffmpeg::Rate::Quality("high"), fps, false));
    c.args(["-movflags", "+faststart", "-progress", "pipe:1", "-nostats"]).arg(out);

    progress(0.02, "Rendering…");
    let result = run(c, out, total, |p| progress(0.02 + 0.97 * p, "Rendering…"));
    let _ = std::fs::remove_dir_all(&tmp);
    result?;
    progress(1.0, "Done");
    Ok(())
}

fn valid_transition(t: &str) -> bool {
    t == "fade" || TRANSITIONS.contains(&t) || matches!(t, "dissolve" | "slideright" | "wiperight" | "circlecrop")
}

fn run(mut c: std::process::Command, out: &Path, total: f64, progress: impl Fn(f64)) -> Result<()> {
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
                progress((us / 1e6 / total).clamp(0.0, 0.99));
            }
        }
    }
    let status = child.wait()?;
    let errors = err_thread.join().unwrap_or_default();
    if !status.success() {
        let _ = std::fs::remove_file(out);
        return Err(anyhow!("Montage failed: {}", errors.lines().last().unwrap_or("unknown FFmpeg error")));
    }
    Ok(())
}


#[cfg(test)]
mod tests {
    use super::*;

    /// Auto montage + render of generated clips (different sizes/frame rates, one silent) with a
    /// built-in track. Run with: cargo test montage_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn montage_probe() {
        let tools = ffmpeg::locate("").unwrap();
        let dir = std::env::temp_dir().join("klipno_montage_probe");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut clips = Vec::new();
        for (k, (size, rate, sound)) in [("1920x1080", 60, true), ("1280x720", 30, false), ("1440x1016", 60, true), ("1920x1080", 60, true)].into_iter().enumerate() {
            let p = dir.join(format!("c{k}.mp4"));
            let mut c = std::process::Command::new(&tools.ffmpeg);
            c.args(["-v", "error", "-y", "-f", "lavfi", "-i", &format!("testsrc2=s={size}:r={rate}:d=8")]);
            if sound {
                c.args(["-f", "lavfi", "-i", "aevalsrc='if(between(t,5,6),0.8,0.02)*sin(2*PI*440*t)':d=8", "-shortest"]);
            }
            assert!(c.args(["-c:v", "libx264", "-preset", "ultrafast"]).arg(&p).status().unwrap().success());
            clips.push(p);
        }
        // A 126 BPM kick-and-bass loop stands in for a song.
        let track = dir.join("song.wav");
        assert!(std::process::Command::new(&tools.ffmpeg)
            .args(["-v", "error", "-y", "-f", "lavfi", "-i", "aevalsrc='0.8*sin(2*PI*55*t)*exp(-20*mod(t,60/126))+0.2*sin(2*PI*110*t)':d=60:s=44100"])
            .arg(&track)
            .status()
            .unwrap()
            .success());
        let backend = ffmpeg::resolve_backend("auto", &tools);
        for title in [true, false] {
            let req = AutoRequest {
                clips: clips.clone(),
                music: track.display().to_string(),
                beats_per_clip: 0,
                game_audio: true,
                title: title.then(|| Title { text: "Today's highlights".into(), subtitle: "Nov 24 · 4 clips".into(), duration: 0.0 }),
                accent: "#ff4655".into(),
            };
            let project = auto(&tools, &req, Some((track.clone(), None)), |_, _| {}).unwrap();
            let out = dir.join(format!("montage-{title}.mp4"));
            render(&tools, &backend, "h264", &project, &out, |_, _| {}).unwrap();
            let i = ffmpeg::probe(&tools.ffprobe, &out).unwrap();
            let (_, _, total) = layout(&project, 60.0);
            println!("MONTAGE title={title} {}x{} {:.2}s (planned {total:.2}) audio={}", i.width, i.height, i.duration, i.has_audio);
            assert_eq!((i.width, i.height), (1920, 1080));
            assert!((i.duration - total).abs() < 0.1, "{} vs {total}", i.duration);
            assert!(i.has_audio);
            std::process::Command::new(&tools.ffmpeg).args(["-v", "error", "-y", "-ss", "1.2", "-i"]).arg(&out).args(["-frames:v", "1"]).arg(dir.join(format!("frame-{title}.jpg"))).status().unwrap();
        }
        println!("FRAMES {}", dir.display());
    }

    #[test]
    fn loudest_window_finds_the_action() {
        let mut v = vec![0.1f32; 100];
        for x in &mut v[60..70] {
            *x = 1.0;
        }
        assert_eq!(loudest_window(&v, 10), 60);
        // A clip with a loud burst at 6 s: the 2 s highlight lands on it.
        let rate = 1000.0;
        let s: Vec<f32> = (0..10_000).map(|i| if (6000..7000).contains(&i) { 0.9 } else { 0.05 }).collect();
        let start = best_moment(&s, rate, 10.0, 2.0);
        assert!((5.0..=6.0).contains(&start), "{start}");
        assert_eq!(best_moment(&[], rate, 10.0, 2.0), 4.0, "silent clips use the middle");
    }

    #[test]
    fn detects_tempo_and_phase_of_a_click_track() {
        let rate = 11025.0f32;
        let (bpm, offset) = (125.0f64, 0.31f64);
        let n = (rate * 30.0) as usize;
        let period = 60.0 / bpm;
        let mut s = vec![0.0f32; n];
        let mut seed = 1u32;
        for (i, x) in s.iter_mut().enumerate() {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let t = i as f64 / rate as f64;
            let since = (t - offset).rem_euclid(period);
            let click = if t >= offset && since < 0.03 { (1.0 - since / 0.03) as f32 } else { 0.0 };
            *x = click * ((seed >> 9) as f32 / (1u32 << 23) as f32 - 1.0) + 0.002 * ((seed >> 20) as f32 / 4096.0 - 0.5);
        }
        let b = analyze(&s, rate, None);
        assert!((60.0 / b.period - bpm).abs() < 1.5, "bpm {}", 60.0 / b.period);
        let err = ((b.phase - offset).rem_euclid(period)).min((offset - b.phase).rem_euclid(period));
        assert!(err < 0.04, "phase {} vs {offset}", b.phase);
    }


    fn grid() -> Beats {
        Beats { period: 0.5, phase: 0.25, duration: 120.0, energy: vec![1.0; 1000], hop: 0.1 }
    }

    /// Cuts land on beats, and the project the auto montage builds lays out exactly like the plan.
    #[test]
    fn auto_plans_cut_on_beats_with_and_without_title() {
        let durations = [10.0, 3.0, 0.4, 20.0];
        for title in [true, false] {
            let p = plan(&durations, &grid(), 0, title, |_, len| 1.0f64.min(len)).unwrap();
            assert_eq!(p.segs.iter().map(|s| s.clip).collect::<Vec<_>>(), vec![0, 1, 3], "the 0.4 s clip is skipped");
            assert_eq!(p.title_len > 0.0, title);
            for s in &p.segs {
                assert!((s.cut / 0.5 - (s.cut / 0.5).round()).abs() < 1e-9, "cut {}", s.cut);
                assert!(s.start + s.len <= durations[s.clip] + 1e-9);
            }
            // The same plan as a project: every transition is centred on its cut.
            let project = Project {
                items: p.segs.iter().map(|s| Item { clip: PathBuf::from("x"), start: s.start, end: s.start + s.len, volume: 1.0, transition: "fade".into(), transition_duration: None }).collect(),
                music: None,
                audio: vec![],
                title: title.then(|| Title { text: "T".into(), subtitle: String::new(), duration: p.title_len }),
                transition: p.xd,
                fade_out: true,
                accent: String::new(),
            };
            let (title_len, slots, total) = layout(&project, 60.0);
            assert!((title_len - p.title_len).abs() < 1e-9);
            assert!((total - p.total).abs() < 1e-9, "{total} vs {}", p.total);
            for (k, (s, &(offset, _, overlap))) in p.segs.iter().zip(&slots).enumerate() {
                let mid = offset + overlap / 2.0;
                if k > 0 || title {
                    assert!((mid - s.cut).abs() < 1e-9, "transition {k} centred at {mid}, cut at {}", s.cut);
                } else {
                    assert_eq!(offset, 0.0);
                }
            }
            assert!((p.music_start - 0.25) % 2.0 < 1e-9, "music starts on a bar line");
        }
    }

    #[test]
    fn layout_handles_cuts_and_short_items() {
        let item = |s: f64, e: f64, tr: &str| Item { clip: PathBuf::from("x"), start: s, end: e, volume: 1.0, transition: tr.into(), transition_duration: None };
        let p = Project { items: vec![item(0.0, 4.0, "fade"), item(2.0, 3.0, "cut"), item(0.0, 0.6, "slideleft")], music: None, audio: vec![], title: None, transition: 0.5, fade_out: false, accent: String::new() };
        let (t, slots, total) = layout(&p, 50.0);
        assert_eq!(t, 0.0);
        assert_eq!(slots[0], (0.0, 4.0, 0.0), "first item without a title starts at 0");
        assert!((slots[1].2 - 0.02).abs() < 1e-9, "a cut overlaps one frame");
        assert!((slots[2].2 - 0.3).abs() < 1e-9, "a transition never takes more than half an item");
        assert!((total - (4.0 + 1.0 - 0.02 + 0.6 - 0.3)).abs() < 1e-9);
    }

    #[test]
    fn music_starts_at_its_most_energetic_part() {
        // Quiet for 40 s, loud after: a 20 s montage should start in the loud part.
        let energy: Vec<f32> = (0..1200).map(|i| if i >= 400 { 1.0 } else { 0.01 }).collect();
        let beats = Beats { period: 0.5, phase: 0.0, duration: 120.0, energy, hop: 0.1 };
        let p = plan(&[30.0; 4], &beats, 8, true, |_, _| 0.0).unwrap();
        assert!(p.music_start >= 40.0, "{}", p.music_start);
    }
}

#[cfg(test)]
mod transition_probe {
    use super::*;

    /// Red clip + blue clip joined by a slide: a frame mid-transition must contain both.
    /// Run with: cargo test transition_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn transition_probe() {
        let tools = ffmpeg::locate("").unwrap();
        let dir = std::env::temp_dir().join("klipno_transition_probe");
        std::fs::create_dir_all(&dir).unwrap();
        let mut files = Vec::new();
        for c in ["red", "blue"] {
            let p = dir.join(format!("{c}.mp4"));
            assert!(std::process::Command::new(&tools.ffmpeg).args(["-v", "error", "-y", "-f", "lavfi", "-i", &format!("color=c={c}:s=640x360:r=30:d=4"), "-c:v", "libx264", "-pix_fmt", "yuv420p"]).arg(&p).status().unwrap().success());
            files.push(p);
        }
        let item = |p: &PathBuf, tr: &str| Item { clip: p.clone(), start: 0.0, end: 4.0, volume: 1.0, transition: tr.into(), transition_duration: None };
        let project = Project { items: vec![item(&files[0], "fade"), item(&files[1], "slideleft")], music: None, audio: vec![], title: None, transition: 1.0, fade_out: false, accent: String::new() };
        let out = dir.join("out.mp4");
        render(&tools, &ffmpeg::resolve_backend("auto", &tools), "h264", &project, &out, |_, _| {}).unwrap();
        // Transition spans 3.0-4.0 s; at 3.5 s the frame is half red, half blue.
        let raw = std::process::Command::new(&tools.ffmpeg).args(["-v", "error", "-ss", "3.5", "-i"]).arg(&out).args(["-frames:v", "1", "-vf", "scale=8:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).output().unwrap().stdout;
        let px: Vec<(u8, u8, u8)> = raw.chunks(3).map(|c| (c[0], c[1], c[2])).collect();
        println!("PIXELS {px:?}");
        assert!(px.iter().any(|p| p.0 > 150 && p.2 < 100), "no red mid-transition");
        assert!(px.iter().any(|p| p.2 > 150 && p.0 < 100), "no blue mid-transition");
    }
}
