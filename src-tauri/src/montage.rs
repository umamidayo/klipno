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

/// A sound in an auto montage's sequence.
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
    #[serde(default)]
    pub track: usize,
}

/// Anything on a track of an edit project: a clip, video or image on a video track (where it
/// overlaps the clip before it, the overlap is a `transition`), or a sound on an audio track.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    pub file: PathBuf,
    /// Where it starts on the timeline, seconds.
    pub at: f64,
    /// The part of the file that plays.
    pub start: f64,
    pub end: f64,
    pub volume: f64,
    #[serde(default)]
    pub track: usize,
    #[serde(default = "fade")]
    pub transition: String,
    /// Effects, applied in order (see `item_chain`).
    #[serde(default)]
    pub effects: Vec<Effect>,
    /// Makes this a text clip (`file` is then empty).
    #[serde(default)]
    pub text: Option<TextSpec>,
    /// Playback speed (0.5 = half speed, twice as long on the timeline).
    #[serde(default = "one")]
    pub speed: f64,
}

fn one() -> f64 {
    1.0
}

fn fade() -> String {
    "fade".into()
}

/// An effect setting: a fixed value, or keyframes [source time, value] (linear to the next) or
/// [time, value, 1] (eases in and out). Must match `Param` in src/lib/project.ts.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(untagged)]
pub enum Param {
    Fixed(f64),
    Keys { k: Vec<Vec<f64>> },
}

impl Param {
    fn keys(&self) -> Vec<(f64, f64, bool)> {
        let Param::Keys { k } = self else { return vec![] };
        let mut k: Vec<_> = k.iter().filter(|x| x.len() >= 2).map(|x| (x[0], x[1], x.get(2).is_some_and(|e| *e != 0.0))).collect();
        k.sort_by(|a, b| a.0.total_cmp(&b.0));
        k
    }

    fn animated(&self) -> bool {
        self.keys().len() > 1
    }

    /// The value at source time `t`: like `valueAt` in project.ts (linear, or eased in and out).
    pub fn value_at(&self, t: f64) -> f64 {
        let k = self.keys();
        let (Some(first), Some(last)) = (k.first(), k.last()) else { return self.first() };
        if t <= first.0 {
            return first.1;
        }
        for w in k.windows(2) {
            let ((t0, v0, ease), (t1, v1, _)) = (w[0], w[1]);
            if t < t1 {
                let mut u = (t - t0) / (t1 - t0).max(1e-9);
                if ease {
                    u = u * u * (3.0 - 2.0 * u);
                }
                return v0 + (v1 - v0) * u;
            }
        }
        last.1
    }

    /// The value before any keyframe (for settings FFmpeg can't change per frame).
    fn first(&self) -> f64 {
        match self {
            Param::Fixed(v) => *v,
            Param::Keys { .. } => self.keys().first().map_or(0.0, |x| x.1),
        }
    }

    /// An FFmpeg expression of `var` (the source time) that follows the keyframes.
    pub fn expr(&self, var: &str) -> String {
        let k = self.keys();
        let Some(&(_, vl, _)) = k.last() else { return format!("{:.4}", self.first()) };
        let mut e = format!("{vl:.4}");
        for w in k.windows(2).rev() {
            let ((t0, v0, ease), (t1, v1, _)) = (w[0], w[1]);
            let u = format!("(({var}-{t0:.4})/{:.6})", (t1 - t0).max(1e-6));
            let shape = if ease { format!("{u}*{u}*(3-2*{u})") } else { u };
            e = format!("if(lt({var},{t1:.4}),{v0:.4}+({:.6})*{shape},{e})", v1 - v0);
        }
        format!("if(lt({var},{:.4}),{:.4},{e})", k[0].0, k[0].1)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Effect {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub params: std::collections::HashMap<String, Param>,
}

impl Effect {
    fn p(&self, id: &str, def: f64) -> Param {
        self.params.get(id).cloned().unwrap_or(Param::Fixed(def))
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct TextSpec {
    pub content: String,
    pub size: f64,
    pub color: String,
    #[serde(default)]
    pub r#box: bool,
    #[serde(default)]
    pub outline: bool,
    #[serde(default)]
    pub shadow: bool,
    #[serde(default)]
    pub font: Option<FontChoice>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct FontChoice {
    pub family: String,
    #[serde(default)]
    pub style: String,
    pub file: PathBuf,
}

/// An item's volume keyframes as an FFmpeg expression of its audio's own time, if it has any.
fn volume_keys(m: &Media) -> Option<String> {
    m.effects.iter().find(|e| e.kind == "volume").map(|e| e.p("level", 1.0).expr(&m.source_var("t")))
}

/// FFmpeg filters for one clip: its picture fitted into the frame, its effects, transparent
/// around it, `len` seconds from 0. Effects must match the preview's in Studio.tsx.
#[allow(clippy::too_many_arguments)]
fn item_chain(v: &Media, input: Option<usize>, k: usize, w: u32, h: u32, fps: u32, len: f64, tmp: &Path) -> Result<String> {
    let var = v.source_var("t"); // source time
    let eff = |ty: &str| v.effects.iter().find(|e| e.kind == ty);
    let mut f: Vec<String> = Vec::new();
    // Settings FFmpeg can't animate with an expression follow their keyframes through timed
    // commands (one per frame where the value changes), sent to the named filter.
    let mut cmds: Vec<(f64, String)> = Vec::new();
    let mut follow = |target: &str, opt: &str, p: &Param, fmt: &dyn Fn(f64) -> String| {
        if !p.animated() {
            return;
        }
        let mut last = String::new();
        for n in 0..=((len * fps as f64).ceil() as usize) {
            let t = n as f64 / fps as f64;
            let value = fmt(p.value_at(v.start + t * v.speed()));
            if value != last {
                cmds.push((t, format!("{target} {opt} {value}")));
                last = value;
            }
        }
    };
    let head = match (&v.text, input) {
        // Retimed first, so everything after (effects, fps, trim) works in timeline time.
        (None, Some(i)) => format!("[{i}:v]setpts=(PTS-STARTPTS)/{:.6},scale={w}:{h}:force_original_aspect_ratio=decrease,setsar=1,fps={fps}", v.speed()),
        _ => format!("color=c=black@0:s={w}x{h}:r={fps}:d={:.4},format=yuva420p", len + 0.1),
    };
    // On the picture itself, before it gets a transparent surround.
    for e in &v.effects {
        match e.kind.as_str() {
            "color" => f.push(format!(
                "eq=brightness='{}':contrast='{}':saturation='{}':eval=frame",
                e.p("brightness", 0.0).expr(&var),
                e.p("contrast", 1.0).expr(&var),
                e.p("saturation", 1.0).expr(&var)
            )),
            "bw" => f.push(format!("hue=s='1-max(0,min(1,{}))'", e.p("amount", 1.0).expr(&var))),
            "blur" => {
                let p = e.p("amount", 6.0);
                let sigma = |a: f64| format!("{:.3}", a.max(0.0) * h as f64 / 1080.0);
                if p.animated() || p.first() > 0.05 {
                    f.push(format!("gblur@blur{k}=sigma={}", sigma(p.first())));
                    follow(&format!("gblur@blur{k}"), "sigma", &p, &sigma);
                }
            }
            "vignette" => f.push(format!("vignette=angle='0.1+1.2*({})':eval=frame", e.p("strength", 0.5).expr(&var))),
            "hue" => f.push(format!("hue=h='{}'", e.p("degrees", 0.0).expr(&var))),
            "mirror" => f.push("hflip".into()),
            "sharpen" => {
                // Contrast-adaptive sharpening: strength 0..1 (Klipno's amount is 0..2).
                let p = e.p("amount", 0.8);
                let strength = |a: f64| format!("{:.3}", (a / 2.0).clamp(0.0, 1.0));
                f.push(format!("cas@sharp{k}=strength={}", strength(p.first())));
                follow(&format!("cas@sharp{k}"), "strength", &p, &strength);
            }
            _ => {}
        }
    }
    if v.text.is_none() {
        f.push("format=yuva420p".into());
        if let Some(e) = eff("crop") {
            // Each edge is a transparent box over the picture (so it can be keyframed). A box
            // under 2 px is moved off the picture: a zero size would mean "the whole frame".
            for (id, size_opt, place) in [
                ("left", "w", "x='if(lt(w,2),-4,0)':y=0:h=ih"),
                ("right", "w", "x='if(lt(w,2),iw+4,iw-w)':y=0:h=ih"),
                ("top", "h", "y='if(lt(h,2),-4,0)':x=0:w=iw"),
                ("bottom", "h", "y='if(lt(h,2),ih+4,ih-h)':x=0:w=iw"),
            ] {
                let p = e.p(id, 0.0);
                if !p.animated() && p.first() < 0.0005 {
                    continue;
                }
                let dim = if size_opt == "w" { "iw" } else { "ih" };
                // +1 px: a zero size would mean "the whole frame". (No commas: they'd split the timed commands.)
                let size = move |c: f64| format!("{dim}*{:.4}+1", c.clamp(0.0, 0.45));
                let name = format!("drawbox@crop{id}{k}");
                f.push(format!("{name}={place}:{size_opt}='{}':color=black@0:t=fill:replace=1", size(p.first())));
                follow(&name, size_opt, &p, &size);
            }
        }
        f.push(format!("pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black@0"));
    }
    if let Some(e) = eff("transform") {
        let ivar = v.source_var("it");
        f.push(format!(
            "zoompan=z='max(1,{})':x='(iw-iw/zoom)/2*(1+({}))':y='(ih-ih/zoom)/2*(1+({}))':d=1:s={w}x{h}:fps={fps}",
            e.p("zoom", 1.0).expr(&ivar),
            e.p("x", 0.0).expr(&ivar),
            e.p("y", 0.0).expr(&ivar)
        ));
    }
    let chosen = v.text.as_ref().and_then(|t| t.font.as_ref()).map(|f| f.file.clone()).filter(|f| f.is_file());
    if let (Some(t), Some(font)) = (&v.text, chosen.or_else(|| font(&["seguibl.ttf", "segoeuib.ttf", "arialbd.ttf"]))) {
        let file = tmp.join(format!("text{k}.txt"));
        std::fs::write(&file, &t.content)?;
        let e = eff("text");
        let p = |id: &str, def: f64| e.map_or(Param::Fixed(def), |e| e.p(id, def)).expr(&var);
        let color = if t.color.len() == 7 && t.color.starts_with('#') && t.color[1..].chars().all(|c| c.is_ascii_hexdigit()) { format!("0x{}", &t.color[1..]) } else { "white".into() };
        let size = (t.size.clamp(8.0, 400.0) * h as f64 / 1080.0).round();
        f.push(format!(
            "drawtext=fontfile={}:textfile={}:fontsize={size}:fontcolor={color}:x='({})*w-text_w/2':y='({})*h-text_h/2':alpha='max(0,min(1,{}))'{}",
            filter_path(&font),
            filter_path(&file),
            p("x", 0.5),
            p("y", 0.85),
            p("opacity", 1.0),
            [
                if t.r#box { format!(":box=1:boxcolor=black@0.55:boxborderw={}", (size / 3.0).round()) } else { String::new() },
                if t.outline { format!(":borderw={}:bordercolor=black@0.9", (size / 18.0).round().max(1.0)) } else { String::new() },
                if t.shadow { format!(":shadowcolor=black@0.6:shadowx={0}:shadowy={0}", (size / 16.0).round().max(1.0)) } else { String::new() },
            ]
            .concat()
        ));
    }
    if let Some(e) = eff("rotate") {
        f.push(format!("rotate=a='({})*PI/180':c=none", e.p("angle", 0.0).expr(&var)));
    }
    if let Some(e) = eff("fade") {
        let (fi, fo) = (e.p("in", 0.5).first().clamp(0.0, len / 2.0), e.p("out", 0.5).first().clamp(0.0, len / 2.0));
        if fi > 0.01 {
            f.push(format!("fade=t=in:st=0:d={fi:.4}:alpha=1"));
        }
        if fo > 0.01 {
            f.push(format!("fade=t=out:st={:.4}:d={fo:.4}:alpha=1", len - fo));
        }
    }
    if let Some(e) = eff("opacity") {
        let p = e.p("amount", 1.0);
        let aa = |a: f64| format!("{:.4}", a.clamp(0.0, 1.0));
        f.push(format!("colorchannelmixer@alpha{k}=aa={}", aa(p.first())));
        follow(&format!("colorchannelmixer@alpha{k}"), "aa", &p, &aa);
    }
    f.push(format!("trim=duration={len:.4},settb=AVTB,setpts=PTS-STARTPTS"));
    if !cmds.is_empty() {
        let file = tmp.join(format!("commands{k}.txt"));
        std::fs::write(&file, cmds.iter().map(|(t, c)| format!("{t:.4} {c};\n")).collect::<String>())?;
        // First in the chain, so its clock is the clip's own (0 at its start, after the speed change).
        f.insert(0, format!("sendcmd=f={}", filter_path(&file)));
    }
    Ok(format!("{head},{}[p{k}];", f.join(",")))
}

impl Media {
    fn speed(&self) -> f64 {
        if self.speed.is_finite() { self.speed.clamp(0.1, 10.0) } else { 1.0 }
    }

    /// How long it lasts on the timeline.
    pub fn len(&self) -> f64 {
        ((self.end - self.start) / self.speed()).max(0.05)
    }

    /// The source time at the item's own timeline time `t`, as an FFmpeg expression.
    fn source_var(&self, t: &str) -> String {
        format!("({t}*{:.6}+{:.4})", self.speed(), self.start)
    }

    /// `atempo` steps for the speed (each between 0.5 and 2, which every FFmpeg accepts). Keeps the pitch.
    fn tempo(&self) -> String {
        let mut s = self.speed();
        let mut out = String::new();
        while s > 2.0 + 1e-9 {
            out.push_str(",atempo=2");
            s /= 2.0;
        }
        while s < 0.5 - 1e-9 {
            out.push_str(",atempo=0.5");
            s /= 0.5;
        }
        if (s - 1.0).abs() > 1e-6 {
            out.push_str(&format!(",atempo={s:.6}"));
        }
        out
    }
}

/// An edit: items placed freely on video tracks (V1 at the bottom) and audio tracks. Must
/// match `Project` in src/lib/project.ts.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    #[serde(default)]
    pub video: Vec<Media>,
    #[serde(default)]
    pub audio: Vec<Media>,
    #[serde(default)]
    pub video_tracks: Vec<Track>,
    #[serde(default)]
    pub audio_tracks: Vec<Track>,
    pub title: Option<Title>,
    #[serde(default)]
    pub fade_out: bool,
    /// "#rrggbb" for the title card's accent line.
    #[serde(default)]
    pub accent: String,
    /// Output size and frame rate; 0 = match the first clip.
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub fps: u32,
    /// In and out points: export just this part.
    #[serde(default)]
    pub range: Option<(f64, f64)>,
}

/// Track header settings. Video tracks' volume/mute/solo act on their clips' sound.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Track {
    pub volume: f64,
    pub mute: bool,
    pub solo: bool,
    pub hidden: bool,
}

impl Default for Track {
    fn default() -> Self {
        Self { volume: 1.0, mute: false, solo: false, hidden: false }
    }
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

/// Auto montage's plan: back-to-back items with transitions (the editor places them on V1).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Sequence {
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

impl Project {
    /// The video's length: where the last picture ends.
    pub fn total(&self) -> f64 {
        let title = self.title.as_ref().map_or(0.0, |t| t.duration.max(0.5));
        self.video.iter().map(|v| v.at.max(0.0) + v.len()).fold(title, f64::max)
    }

    /// How loud a track plays: 0 when muted or another track is soloed. Must match `trackGain` in project.ts.
    pub fn track_gain(&self, video: bool, i: usize) -> f64 {
        let solo = self.video_tracks.iter().chain(&self.audio_tracks).any(|t| t.solo);
        let t = (if video { &self.video_tracks } else { &self.audio_tracks }).get(i).cloned().unwrap_or_default();
        if t.mute || (solo && !t.solo) { 0.0 } else { t.volume.clamp(0.0, 2.0) }
    }

    fn track_hidden(&self, i: usize) -> bool {
        self.video_tracks.get(i).is_some_and(|t| t.hidden)
    }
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

/// Start (seconds) of the most intense `len`-second stretch: loudness of mono `samples` at
/// `rate` Hz plus `input` (key/mouse presses per 0.1 s, empty when the clip has none), each
/// scaled to its own peak so they count equally. The middle of the clip with neither to go by.
pub fn best_moment(samples: &[f32], rate: f32, duration: f64, len: f64, input: &[f32]) -> f64 {
    let latest = (duration - len).max(0.0);
    let step = (rate * 0.1) as usize;
    let mut rms: Vec<f32> = if samples.len() < step * 4 {
        Vec::new()
    } else {
        samples.chunks(step).map(|c| (c.iter().map(|x| x * x).sum::<f32>() / c.len() as f32).sqrt()).collect()
    };
    let has_input = input.iter().any(|&x| x > 0.0);
    if rms.is_empty() && !has_input {
        return latest / 2.0;
    }
    let peak = |v: &[f32]| v.iter().cloned().fold(0.0f32, f32::max).max(1e-9);
    let (pr, pi) = (peak(&rms), peak(input));
    rms.resize(rms.len().max(input.len()), 0.0);
    for (i, r) in rms.iter_mut().enumerate() {
        *r = *r / pr + if has_input { input.get(i).copied().unwrap_or(0.0) / pi } else { 0.0 };
    }
    let win = ((len / 0.1).round() as usize).max(1);
    (loudest_window(&rms, win) as f64 * 0.1).min(latest)
}

/// A saved clip's key/mouse activity per 0.1 s (see `activity`); empty for clips without it.
fn input_activity(tools: &Tools, path: &Path, duration: f64) -> Vec<f32> {
    crate::activity::read(tools, path).map_or_else(Vec::new, |tag| crate::activity::per_step(&tag, duration, 0.1))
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
#[cfg(test)]
pub fn layout(p: &Sequence, fps: f64) -> (f64, Vec<(f64, f64, f64)>, f64) {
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
pub fn auto(tools: &Tools, req: &AutoRequest, music: Option<(PathBuf, Option<f64>)>, progress: impl Fn(f64, &str)) -> Result<Sequence> {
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
    let inputs: Vec<Vec<f32>> = req.clips.iter().zip(&durations).map(|(p, &d)| input_activity(tools, p, d)).collect();
    progress(0.85, "Matching the beat…");
    let beats = match &music {
        Some((path, bpm)) => {
            let s = decode_mono(tools, path, 11025);
            if s.is_empty() {
                return Err(anyhow!("Couldn't read the music file"));
            }
            analyze(&s, 11025.0, *bpm)
        }
        // duration 0: no song to scan for a start point (f64::MAX here made plan() loop forever).
        None => Beats { period: 0.5, phase: 0.0, duration: 0.0, energy: vec![1.0], hop: f64::MAX },
    };
    let title = req.title.as_ref().filter(|t| !t.text.trim().is_empty() || !t.subtitle.trim().is_empty());
    let plan = plan(&durations, &beats, req.beats_per_clip, title.is_some(), |i, len| best_moment(&sounds[i], RATE as f32, durations[i], len, &inputs[i]))?;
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
    Ok(Sequence {
        items,
        music: None,
        audio: match &music {
            Some((path, _)) => vec![AudioItem { file: path.clone(), at: 0.0, start: plan.music_start, end: plan.music_start + plan.total, volume: 0.9, track: 0 }],
            None => vec![],
        },
        title: title.map(|t| Title { duration: plan.title_len, ..t.clone() }),
        transition: plan.xd,
        fade_out: true,
        accent: req.accent.clone(),
        ..Default::default()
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
/// One video track's pieces in time order: (index into `project.video`, or None for the title
/// card on V1; start; end).
fn pieces(project: &Project, track: usize) -> Vec<(Option<usize>, f64, f64)> {
    let mut out: Vec<_> = project.video.iter().enumerate().filter(|(_, v)| v.track == track).map(|(k, v)| (Some(k), v.at.max(0.0), v.at.max(0.0) + v.len())).collect();
    if track == 0 {
        if let Some(t) = &project.title {
            out.push((None, 0.0, t.duration.max(0.5)));
        }
    }
    out.sort_by(|a, b| a.1.total_cmp(&b.1).then(a.0.map_or(-1, |k| k as i64).cmp(&b.0.map_or(-1, |k| k as i64))));
    out
}

/// Choices from the export dialog.
#[derive(Deserialize, Clone, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct ExportOptions {
    /// "medium" | "high" | "ultra" (constant quality).
    pub quality: String,
    /// "" = the recording codec from Settings, else "h264" | "hevc" | "av1".
    pub codec: String,
    pub audio_kbps: u32,
}

impl Default for ExportOptions {
    fn default() -> Self {
        Self { quality: "high".into(), codec: String::new(), audio_kbps: 192 }
    }
}

#[cfg(test)]
pub fn render(tools: &Tools, backend: &str, codec: &str, project: &Project, out: &Path, progress: impl Fn(f64, &str)) -> Result<()> {
    render_with(tools, backend, codec, project, out, &ExportOptions::default(), progress)
}

pub fn render_with(tools: &Tools, backend: &str, codec: &str, project: &Project, out: &Path, options: &ExportOptions, progress: impl Fn(f64, &str)) -> Result<()> {
    if project.video.is_empty() {
        return Err(anyhow!("The timeline has no video"));
    }
    progress(0.0, "Preparing…");
    let still = |w: u32, h: u32| ffmpeg::MediaInfo { duration: 0.0, width: w, height: h, fps: 0.0, has_audio: false, audio_tracks: 0, video_codec: String::new(), size: 0 };
    let infos: Vec<ffmpeg::MediaInfo> = project
        .video
        .iter()
        .map(|it| match ffmpeg::probe(&tools.ffprobe, &it.file) {
            _ if it.text.is_some() => still(0, 0),
            Ok(i) if is_image(&it.file) => ffmpeg::MediaInfo { has_audio: false, ..i },
            Ok(i) => i,
            Err(_) if is_image(&it.file) => still(0, 0),
            Err(e) => ffmpeg::MediaInfo { video_codec: format!("ERR {e}"), ..still(0, 0) },
        })
        .collect();
    if let Some((it, i)) = project.video.iter().zip(&infos).find(|(_, i)| i.video_codec.starts_with("ERR ")) {
        return Err(anyhow!("Can't read {}: {}", it.file.display(), &i.video_codec[4..]));
    }

    // Output format: the earliest video's size (at most 1080p) and 60 or 30 fps; 1080p30 for
    // an all-image edit.
    let first = project.video.iter().zip(&infos).filter(|(it, _)| !is_image(&it.file) && it.text.is_none()).min_by(|a, b| (a.0.track, a.0.at).partial_cmp(&(b.0.track, b.0.at)).unwrap()).map(|(_, i)| i);
    let (w0, h0) = first.map_or((1920.0, 1080.0), |i| (i.width.max(2) as f64, i.height.max(2) as f64));
    let scale = (1080.0 / h0).min(1.0);
    let (mut w, mut h) = (((w0 * scale / 2.0).round() * 2.0) as u32, ((h0 * scale / 2.0).round() * 2.0) as u32);
    let mut fps = if first.is_some_and(|i| i.fps >= 50.0) { 60 } else { 30 };
    // The project's own output settings win.
    if project.width >= 16 && project.height >= 16 {
        (w, h) = ((project.width.min(7680) / 2) * 2, (project.height.min(7680) / 2) * 2);
    }
    if (1..=240).contains(&project.fps) {
        fps = project.fps;
    }
    let total = project.total();

    // Unique per render: two exports (or tests) at once must not share the graph file.
    static RENDERS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n_render = RENDERS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = std::env::temp_dir().join(format!("klipno-edit-{}-{n_render}", std::process::id()));
    std::fs::create_dir_all(&tmp)?;
    let accent = if project.accent.len() == 7 && project.accent.starts_with('#') && project.accent[1..].chars().all(|c| c.is_ascii_hexdigit()) {
        format!("0x{}", &project.accent[1..])
    } else {
        "0xff4655".into()
    };

    let mut g = String::new();
    let afmt = "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo";
    // FFmpeg input of each video item (text clips have none), then the audio items.
    let mut inputs = 0;
    let input_of: Vec<Option<usize>> = project
        .video
        .iter()
        .map(|v| {
            v.text.is_none().then(|| {
                inputs += 1;
                inputs - 1
            })
        })
        .collect();
    let tracks = project.video_tracks.len().max(project.video.iter().map(|v| v.track + 1).max().unwrap_or(1));
    // Each clip's sound fades over the transitions it's part of: (in, out) lengths.
    let mut fades = vec![(0.02f64, 0.03f64); project.video.len()];

    // Black underneath; then each video track, bottom to top. A track is one chain: clips
    // that overlap blend with xfade, gaps are transparent, so lower tracks show through.
    g.push_str(&format!("color=c=black:s={w}x{h}:r={fps}:d={total:.4},format=yuva420p,settb=AVTB[base];"));
    let mut cur = "base".to_string();
    let mut gaps = 0;
    let mut gap = |g: &mut String, d: f64| {
        gaps += 1;
        g.push_str(&format!("color=c=black@0:s={w}x{h}:r={fps}:d={d:.4},format=yuva420p,settb=AVTB[gap{gaps}];"));
        format!("gap{gaps}")
    };
    for track in 0..tracks {
        let ps = pieces(project, track);
        for pair in ps.windows(2) {
            let ov = pair[0].2.min(pair[1].2) - pair[1].1;
            if ov > 0.01 {
                if let Some(k) = pair[1].0 {
                    fades[k].0 = ov;
                }
                if let Some(k) = pair[0].0 {
                    fades[k].1 = ov;
                }
            }
        }
        if ps.is_empty() || project.track_hidden(track) {
            continue;
        }
        let mut chain: Option<String> = None;
        let mut chain_end = 0.0;
        for (j, &(piece, at, end)) in ps.iter().enumerate() {
            let len = end - at;
            let label = match piece {
                Some(k) => {
                    g.push_str(&item_chain(&project.video[k], input_of[k], k, w, h, fps, len, &tmp)?);
                    format!("p{k}")
                }
                None => {
                    title_card(&mut g, project.title.as_ref().unwrap(), &tmp, w, h, fps, len, &accent)?;
                    "title".into()
                }
            };
            let label = match chain {
                None if at > 0.001 => {
                    let gp = gap(&mut g, at);
                    g.push_str(&format!("[{gp}][{label}]concat=n=2:v=1:a=0[t{track}c{j}];"));
                    format!("t{track}c{j}")
                }
                None => label,
                Some(c) if chain_end - at > 0.01 => {
                    let ov = (chain_end - at).min(len);
                    let tr = piece.map_or("fade", |k| project.video[k].transition.as_str());
                    let tr = if valid_transition(tr) { tr } else { "fade" };
                    g.push_str(&format!("[{c}][{label}]xfade=transition={tr}:duration={ov:.4}:offset={:.4}[t{track}c{j}];", chain_end - ov));
                    format!("t{track}c{j}")
                }
                Some(c) if at - chain_end > 0.001 => {
                    let gp = gap(&mut g, at - chain_end);
                    g.push_str(&format!("[{c}][{gp}][{label}]concat=n=3:v=1:a=0[t{track}c{j}];"));
                    format!("t{track}c{j}")
                }
                Some(c) => {
                    g.push_str(&format!("[{c}][{label}]concat=n=2:v=1:a=0[t{track}c{j}];"));
                    format!("t{track}c{j}")
                }
            };
            chain = Some(label);
            chain_end = at + len;
        }
        g.push_str(&format!("[{cur}][{}]overlay=eof_action=pass:format=auto[v{track}];", chain.unwrap()));
        cur = format!("v{track}");
    }
    // Just the In/Out range, if one is set; the ending fade goes at its end.
    let (r0, r1) = project.range.filter(|(a, b)| b - a > 0.05 && *a < total).map_or((0.0, total), |(a, b)| (a.max(0.0), b.min(total)));
    let out_len = r1 - r0;
    let fade = if project.fade_out { 1.2f64.min(out_len / 4.0) } else { 0.0 };
    g.push_str(&format!("[{cur}]trim=start={r0:.4}:end={r1:.4},setpts=PTS-STARTPTS,format=yuv420p"));
    if fade > 0.0 {
        g.push_str(&format!(",fade=t=out:st={:.4}:d={fade:.4}", out_len - fade));
    }
    g.push_str("[vout];");

    // Sound: every clip's own audio and every audio-track item, each delayed to its place
    // and mixed over a silent bed as long as the video.
    // (input, length, start, volume, (fade in, fade out), volume keyframes as an expression, tempo filters)
    let mut voices: Vec<(usize, f64, f64, f64, (f64, f64), Option<String>, String)> = Vec::new();
    for (k, v) in project.video.iter().enumerate() {
        let vol = v.volume.clamp(0.0, 2.0) * project.track_gain(true, v.track);
        if let (Some(input), true) = (input_of[k], infos[k].has_audio && vol > 0.0 && v.at < total) {
            voices.push((input, v.len().min(total - v.at), v.at.max(0.0), vol, fades[k], volume_keys(v), v.tempo()));
        }
    }
    // A video without sound dropped on an audio track has nothing to play.
    let audio: Vec<&Media> = project
        .audio
        .iter()
        .filter(|a| a.at < total && a.end > a.start && project.track_gain(false, a.track) > 0.0)
        .filter(|a| !is_image(&a.file) && ffmpeg::probe(&tools.ffprobe, &a.file).map_or(true, |i| i.has_audio))
        .collect();
    for (j, a) in audio.iter().enumerate() {
        voices.push((inputs + j, a.len().min(total - a.at), a.at.max(0.0), a.volume.clamp(0.0, 2.0) * project.track_gain(false, a.track), (0.02, 0.03), volume_keys(a), a.tempo()));
    }
    g.push_str(&format!("anullsrc=r=48000:cl=stereo,atrim=duration={total:.4},{afmt}[bed];"));
    let mut mix = "[bed]".to_string();
    for (s, (idx, len, at, vol, (fi, fo), keys, tempo)) in voices.iter().enumerate() {
        let (idx, len, at, vol, fi, fo) = (*idx, *len, *at, *vol, *fi, *fo);
        let gain = keys.as_ref().map_or(format!("{vol:.3}"), |k| format!("'{vol:.3}*max(0,{k})':eval=frame"));
        let (fi, fo) = (fi.min(len / 2.0), fo.min(len / 2.0));
        g.push_str(&format!(
            "[{idx}:a:0]aresample=48000,{afmt},asetpts=PTS-STARTPTS{tempo},apad=whole_dur={len:.4},atrim=duration={len:.4},afade=t=in:d={fi:.4},afade=t=out:st={:.4}:d={fo:.4},volume={gain},adelay={}:all=1,apad=whole_dur={total:.4},atrim=duration={total:.4}[s{s}];",
            len - fo,
            (at * 1000.0).round() as u64
        ));
        mix.push_str(&format!("[s{s}]"));
    }
    g.push_str(&format!("{mix}amix=inputs={}:duration=first:normalize=0", voices.len() + 1));
    g.push_str(&format!(",atrim=start={r0:.4}:end={r1:.4},asetpts=PTS-STARTPTS"));
    if fade > 0.0 {
        g.push_str(&format!(",afade=t=out:st={:.4}:d={fade:.4}", out_len - fade));
    }
    g.push_str(",alimiter=limit=0.95[aout]");

    let mut c = ffmpeg::command(&tools.ffmpeg);
    c.args(["-hide_banner", "-loglevel", "error", "-y"]);
    for it in project.video.iter().filter(|v| v.text.is_none()).chain(audio.iter().copied()) {
        // Source seconds: at 2x speed a 4 s clip reads 8 s of the file.
        let t = format!("{:.4}", if it.text.is_none() && !is_image(&it.file) { (it.end - it.start).max(0.05) } else { it.len() } + 0.1);
        if is_gif(&it.file) {
            // GIFs loop for as long as they're on the timeline.
            c.args(["-ignore_loop", "0", "-t", &t, "-i"]).arg(&it.file);
        } else if is_image(&it.file) {
            c.args(["-loop", "1", "-framerate", &fps.to_string(), "-t", &t, "-i"]).arg(&it.file);
        } else {
            c.args(["-ss", &format!("{:.4}", it.start.max(0.0)), "-t", &t, "-i"]).arg(&it.file);
        }
    }
    let graph_file = tmp.join("graph.txt");
    std::fs::write(&graph_file, &g)?;
    // "-/option file" reads the value from a file (the graph can be long).
    c.arg("-/filter_complex").arg(&graph_file);
    c.args(["-map", "[vout]", "-map", "[aout]", "-c:a", "aac", "-b:a", &format!("{}k", options.audio_kbps.clamp(96, 320)), "-t", &format!("{out_len:.4}")]);
    let quality = if matches!(options.quality.as_str(), "medium" | "high" | "ultra") { options.quality.as_str() } else { "high" };
    c.args(ffmpeg::video_encoder_args(backend, codec, ffmpeg::Rate::Quality(quality), fps, false));
    c.args(["-movflags", "+faststart", "-progress", "pipe:1", "-nostats"]).arg(out);

    progress(0.02, "Rendering…");
    let result = run(c, out, out_len, |p| progress(0.02 + 0.97 * p, "Rendering…"));
    let _ = std::fs::remove_dir_all(&tmp);
    result?;
    progress(1.0, "Done");
    Ok(())
}

/// The title card as `[title]` (text through files, so user text never needs filter escaping).
#[allow(clippy::too_many_arguments)]
fn title_card(g: &mut String, t: &Title, tmp: &Path, w: u32, h: u32, fps: u32, len: f64, accent: &str) -> Result<()> {
    let title_file = tmp.join("title.txt");
    let sub_file = tmp.join("subtitle.txt");
    std::fs::write(&title_file, t.text.trim())?;
    std::fs::write(&sub_file, t.subtitle.trim())?;
    g.push_str(&format!("color=c=0x0b0d12:s={w}x{h}:r={fps}:d={len:.4},format=yuva420p"));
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
    g.push_str(",settb=AVTB,setpts=PTS-STARTPTS[title];");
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
            // Placed on V1 the way the editor's `migrate` does.
            let (_, slots, _) = layout(&project, 60.0);
            let placed = Project {
                video: project.items.iter().zip(&slots).map(|(it, &(at, _, _))| Media { file: it.clip.clone(), at, start: it.start, end: it.end, volume: it.volume, track: 0, transition: it.transition.clone(), effects: vec![], text: None, speed: 1.0 }).collect(),
                audio: project.audio.iter().map(|a| Media { file: a.file.clone(), at: a.at, start: a.start, end: a.end, volume: a.volume, track: 0, transition: fade(), effects: vec![], text: None, speed: 1.0 }).collect(),
                title: project.title.clone(),
                fade_out: true,
                ..Default::default()
            };
            render(&tools, &backend, "h264", &placed, &out, |_, _| {}).unwrap();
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
        let start = best_moment(&s, rate, 10.0, 2.0, &[]);
        assert!((5.0..=6.0).contains(&start), "{start}");
        assert_eq!(best_moment(&[], rate, 10.0, 2.0, &[]), 4.0, "silent clips use the middle");
        // A burst of presses at 1-3 s with steady sound: the input decides.
        let flat = vec![0.5f32; (rate * 10.0) as usize];
        let input: Vec<f32> = (0..100).map(|i| if (10..30).contains(&i) { 5.0 } else { 0.0 }).collect();
        assert!((best_moment(&flat, rate, 10.0, 2.0, &input) - 1.0).abs() < 0.11, "input bursts count");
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
            let project = Sequence {
                items: p.segs.iter().map(|s| Item { clip: PathBuf::from("x"), start: s.start, end: s.start + s.len, volume: 1.0, transition: "fade".into(), transition_duration: None }).collect(),
                music: None,
                audio: vec![],
                title: title.then(|| Title { text: "T".into(), subtitle: String::new(), duration: p.title_len }),
                transition: p.xd,
                fade_out: true,
                accent: String::new(),
                ..Default::default()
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
        let p = Sequence { items: vec![item(0.0, 4.0, "fade"), item(2.0, 3.0, "cut"), item(0.0, 0.6, "slideleft")], music: None, audio: vec![], title: None, transition: 0.5, fade_out: false, accent: String::new(), ..Default::default() };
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

    #[test]
    fn plan_without_music_finishes() {
        // Same grid auto() uses when no song is picked; used to hang.
        let beats = Beats { period: 0.5, phase: 0.0, duration: 0.0, energy: vec![1.0], hop: f64::MAX };
        let p = plan(&[30.0; 4], &beats, 0, false, |_, _| 0.0).unwrap();
        assert_eq!(p.music_start, 0.0);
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
        let item = |p: &PathBuf, at: f64, tr: &str| Media { file: p.clone(), at, start: 0.0, end: 4.0, volume: 1.0, track: 0, transition: tr.into(), effects: vec![], text: None, speed: 1.0 };
        let project = Project { video: vec![item(&files[0], 0.0, "fade"), item(&files[1], 3.0, "slideleft")], ..Default::default() };
        let out = dir.join("out.mp4");
        render(&tools, &ffmpeg::resolve_backend("auto", &tools), "h264", &project, &out, |_, _| {}).unwrap();
        // Transition spans 3.0-4.0 s; at 3.5 s the frame is half red, half blue.
        let raw = std::process::Command::new(&tools.ffmpeg).args(["-v", "error", "-ss", "3.5", "-i"]).arg(&out).args(["-frames:v", "1", "-vf", "scale=8:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).output().unwrap().stdout;
        let px: Vec<(u8, u8, u8)> = raw.chunks(3).map(|c| (c[0], c[1], c[2])).collect();
        println!("PIXELS {px:?}");
        assert!(px.iter().any(|p| p.0 > 150 && p.2 < 100), "no red mid-transition");
        assert!(px.iter().any(|p| p.2 > 150 && p.0 < 100), "no blue mid-transition");
    }

    /// A square green clip on V2 from 1 s to 2 s sits over red V1, with V1 showing around it.
    /// Run with: cargo test tracks_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn tracks_probe() {
        let tools = ffmpeg::locate("").unwrap();
        let dir = std::env::temp_dir().join("klipno_tracks_probe");
        std::fs::create_dir_all(&dir).unwrap();
        let mut files = Vec::new();
        for (c, s) in [("red", "640x360"), ("green", "360x360")] {
            let p = dir.join(format!("{c}.mp4"));
            assert!(std::process::Command::new(&tools.ffmpeg).args(["-v", "error", "-y", "-f", "lavfi", "-i", &format!("color=c={c}:s={s}:r=30:d=4"), "-f", "lavfi", "-i", "sine=d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-shortest"]).arg(&p).status().unwrap().success());
            files.push(p);
        }
        let m = |f: &PathBuf, at: f64, end: f64, track: usize| Media { file: f.clone(), at, start: 0.0, end, volume: 1.0, track, transition: "fade".into(), effects: vec![], text: None, speed: 1.0 };
        // V1: red 0-3 s, a gap, red again 3.5-4 s (the gap must be black, the clip after it on time).
        let project = Project {
            video: vec![m(&files[0], 0.0, 3.0, 0), m(&files[1], 1.0, 1.0, 1), m(&files[0], 3.5, 0.5, 0)],
            video_tracks: vec![Track::default(), Track::default()],
            audio_tracks: vec![Track { solo: true, ..Track::default() }],
            ..Default::default()
        };
        assert_eq!(project.track_gain(true, 1), 0.0, "solo on A1 silences V2");
        let out = dir.join("out.mp4");
        render(&tools, &ffmpeg::resolve_backend("auto", &tools), "h264", &project, &out, |_, _| {}).unwrap();
        let row = |t: &str| -> Vec<(u8, u8, u8)> {
            let raw = std::process::Command::new(&tools.ffmpeg).args(["-v", "error", "-ss", t, "-i"]).arg(&out).args(["-frames:v", "1", "-vf", "scale=8:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).output().unwrap().stdout;
            raw.chunks(3).map(|c| (c[0], c[1], c[2])).collect()
        };
        let (before, during, gap, after) = (row("0.5"), row("1.5"), row("3.2"), row("3.8"));
        println!("BEFORE {before:?}\nDURING {during:?}\nGAP {gap:?}\nAFTER {after:?}");
        assert!(gap.iter().all(|p| p.0 < 30 && p.1 < 30 && p.2 < 30), "a gap is black");
        assert!(after.iter().all(|p| p.0 > 150), "the clip after the gap plays on time");
        assert!(before.iter().all(|p| p.0 > 150 && p.1 < 100), "V1 alone before the overlay");
        assert!(during[0].0 > 150 && during[0].1 < 100, "V1 shows beside the pillarboxed overlay");
        assert!(during[4].1 > 80 && during[4].0 < 100, "V2 covers the middle");
    }

    /// Effects, keyframes, text and the output size: a red clip turned grey, zoomed in over
    /// time, with white text in a box, rendered vertical.
    /// Run with: cargo test effects_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn effects_probe() {
        let tools = ffmpeg::locate("").unwrap();
        let dir = std::env::temp_dir().join("klipno_effects_probe");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("bars.mp4");
        // Left half red, right half blue.
        assert!(std::process::Command::new(&tools.ffmpeg).args(["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=4[a];color=c=blue:s=320x180:r=30:d=4[b];[a][b]hstack", "-c:v", "libx264", "-pix_fmt", "yuv420p"]).arg(&src).status().unwrap().success());
        let fx = |kind: &str, params: &[(&str, Param)]| Effect { kind: kind.into(), params: params.iter().map(|(k, v)| (k.to_string(), v.clone())).collect() };
        let clip = Media {
            file: src.clone(),
            at: 0.0,
            start: 0.0,
            end: 4.0,
            volume: 1.0,
            track: 0,
            transition: fade(),
            // Zoom 1x until 1 s, then 2x from 2 s, panned fully left: only red is left.
            effects: vec![fx("transform", &[("zoom", Param::Keys { k: vec![vec![1.0, 1.0], vec![2.0, 2.0, 1.0]] }), ("x", Param::Fixed(-1.0))]), fx("color", &[("saturation", Param::Fixed(0.0))]), fx("hue", &[("degrees", Param::Fixed(90.0))]), fx("mirror", &[]), fx("sharpen", &[]), fx("rotate", &[("angle", Param::Fixed(0.0))])],
            text: None,
            speed: 1.0,
        };
        let text = Media { file: PathBuf::new(), at: 0.0, start: 0.0, end: 4.0, volume: 0.0, track: 1, transition: fade(), effects: vec![fx("text", &[("y", Param::Fixed(0.12))])], text: Some(TextSpec { content: "HELLO".into(), size: 200.0, color: "#ffffff".into(), r#box: false, outline: true, shadow: true, font: None }), speed: 1.0 };
        let project = Project { video: vec![clip, text], video_tracks: vec![Track::default(), Track::default()], width: 360, height: 640, fps: 30, ..Default::default() };
        let out = dir.join("out.mp4");
        render(&tools, &ffmpeg::resolve_backend("auto", &tools), "h264", &project, &out, |_, _| {}).unwrap();
        let info = ffmpeg::probe(&tools.ffprobe, &out).unwrap();
        assert_eq!((info.width, info.height), (360, 640), "the project's size");
        // A row across the picture (at 640 tall, the 32:9 picture spans y 269-370) and a column through the text at the top.
        let grab = |t: &str, vf: &str| -> Vec<(u8, u8, u8)> {
            let raw = std::process::Command::new(&tools.ffmpeg).args(["-v", "error", "-ss", t, "-i"]).arg(&out).args(["-frames:v", "1", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).output().unwrap().stdout;
            raw.chunks(3).map(|c| (c[0], c[1], c[2])).collect()
        };
        let band = |t: &str| grab(t, "crop=360:30:0:300,scale=8:1");
        let (early, late, mid) = (band("0.5"), band("3.0"), grab("0.5", "crop=40:640:160:0,scale=1:16"));
        println!("EARLY {early:?}\nLATE {late:?}\nMID {mid:?}");
        let grey = |p: &(u8, u8, u8)| (p.0 as i32 - p.2 as i32).abs() < 25;
        assert!(early.iter().chain(&late).all(grey), "saturation 0 makes it grey");
        let spread = |v: &[(u8, u8, u8)]| v.iter().map(|p| p.0).max().unwrap() as i32 - v.iter().map(|p| p.0).min().unwrap() as i32;
        assert!(spread(&early) > 20, "both halves (two greys) before the zoom");
        assert!(spread(&late[..6]) < 15, "zoomed into the left half: one grey");
        assert!(mid.iter().any(|p| p.0 > 150 && p.1 > 150 && p.2 > 150), "white text at the top");
    }

    /// Volume keyframes: a tone faded in from silence over 2 s is far quieter at the start.
    /// Run with: cargo test volume_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn volume_probe() {
        let tools = ffmpeg::locate("").unwrap();
        let dir = std::env::temp_dir().join("klipno_volume_probe");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("tone.mp4");
        assert!(std::process::Command::new(&tools.ffmpeg).args(["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=3", "-f", "lavfi", "-i", "sine=f=440:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-shortest"]).arg(&src).status().unwrap().success());
        let ramp = Effect { kind: "volume".into(), params: [("level".to_string(), Param::Keys { k: vec![vec![0.0, 0.0], vec![2.0, 1.0]] })].into_iter().collect() };
        let clip = Media { file: src, at: 0.0, start: 0.0, end: 3.0, volume: 1.0, track: 0, transition: fade(), effects: vec![ramp], text: None, speed: 1.0 };
        let out = dir.join("out.mp4");
        render(&tools, &ffmpeg::resolve_backend("auto", &tools), "h264", &Project { video: vec![clip], ..Default::default() }, &out, |_, _| {}).unwrap();
        let mean = |from: &str| -> f64 {
            let o = std::process::Command::new(&tools.ffmpeg).args(["-hide_banner", "-ss", from, "-t", "0.3", "-i"]).arg(&out).args(["-af", "volumedetect", "-f", "null", "-"]).output().unwrap();
            let log = String::from_utf8_lossy(&o.stderr).into_owned();
            log.split("mean_volume: ").nth(1).and_then(|r| r.split(' ').next()).and_then(|v| v.parse().ok()).unwrap_or(-91.0)
        };
        let (early, late) = (mean("0.1"), mean("2.3"));
        println!("EARLY {early} dB LATE {late} dB");
        assert!(late - early > 15.0, "faded in: {early} -> {late}");
    }

    /// Speed and the In/Out range: a 4 s clip at 2x lasts 2 s (with its sound sped up), at 0.5x
    /// 8 s; exporting In 1 s to Out 3 s of the slow one gives 2 s.
    /// Run with: cargo test speed_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn speed_probe() {
        let tools = ffmpeg::locate("").unwrap();
        let dir = std::env::temp_dir().join("klipno_speed_probe");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.mp4");
        assert!(std::process::Command::new(&tools.ffmpeg).args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=4", "-f", "lavfi", "-i", "sine=f=440:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-shortest"]).arg(&src).status().unwrap().success());
        let clip = |speed: f64| Media { file: src.clone(), at: 0.0, start: 0.0, end: 4.0, volume: 1.0, track: 0, transition: fade(), effects: vec![], text: None, speed };
        let backend = ffmpeg::resolve_backend("auto", &tools);
        for (speed, range, want) in [(2.0, None, 2.0), (0.5, None, 8.0), (0.5, Some((1.0, 3.0)), 2.0)] {
            let out = dir.join(format!("out-{speed}-{}.mp4", range.is_some()));
            render(&tools, &backend, "h264", &Project { video: vec![clip(speed)], range, ..Default::default() }, &out, |_, _| {}).unwrap();
            let i = ffmpeg::probe(&tools.ffprobe, &out).unwrap();
            println!("SPEED {speed} RANGE {range:?}: {:.2}s audio={}", i.duration, i.has_audio);
            assert!((i.duration - want).abs() < 0.15, "{speed} {range:?}: {} vs {want}", i.duration);
            assert!(i.has_audio);
        }
    }

    /// Keyframed crop, opacity, blur and black & white (timed commands and expressions): a red
    /// clip over blue, at 0.5 s whole and opaque; at 2.5 s its left quarter cropped away and half
    /// see-through; black & white takes the red out over time.
    /// Run with: cargo test keyed_effects_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn keyed_effects_probe() {
        let tools = ffmpeg::locate("").unwrap();
        let dir = std::env::temp_dir().join("klipno_keyed_probe");
        std::fs::create_dir_all(&dir).unwrap();
        let mk = |c: &str| {
            let f = dir.join(format!("{c}.mp4"));
            assert!(std::process::Command::new(&tools.ffmpeg).args(["-v", "error", "-y", "-f", "lavfi", "-i", &format!("color=c={c}:s=320x180:r=30:d=3"), "-c:v", "libx264", "-pix_fmt", "yuv420p"]).arg(&f).status().unwrap().success());
            f
        };
        let (red, blue) = (mk("red"), mk("blue"));
        let keys = |a: f64, b: f64| Param::Keys { k: vec![vec![1.0, a], vec![2.0, b]] };
        let fx = |kind: &str, params: Vec<(&str, Param)>| Effect { kind: kind.into(), params: params.into_iter().map(|(k, v)| (k.to_string(), v)).collect() };
        let clip = |f: &PathBuf, track: usize, effects: Vec<Effect>| Media { file: f.clone(), at: 0.0, start: 0.0, end: 3.0, volume: 1.0, track, transition: fade(), effects, text: None, speed: 1.0 };
        let top = vec![fx("crop", vec![("left", keys(0.0, 0.25))]), fx("opacity", vec![("amount", keys(1.0, 0.5))]), fx("blur", vec![("amount", keys(0.0, 0.0))])];
        let project = Project { video: vec![clip(&blue, 0, vec![]), clip(&red, 1, top)], video_tracks: vec![Track::default(), Track::default()], ..Default::default() };
        let out = dir.join("out.mp4");
        render(&tools, &ffmpeg::resolve_backend("auto", &tools), "h264", &project, &out, |_, _| {}).unwrap();
        let row = |t: &str| -> Vec<(u8, u8, u8)> {
            let raw = std::process::Command::new(&tools.ffmpeg).args(["-v", "error", "-ss", t, "-i"]).arg(&out).args(["-frames:v", "1", "-vf", "scale=8:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).output().unwrap().stdout;
            raw.chunks(3).map(|c| (c[0], c[1], c[2])).collect()
        };
        let (early, late) = (row("0.5"), row("2.5"));
        println!("EARLY {early:?}\nLATE {late:?}");
        assert!(early.iter().all(|p| p.0 > 200 && p.2 < 60), "whole and opaque before the keys");
        assert!(late[0].2 > 200 && late[0].0 < 60, "left quarter cropped: blue shows");
        assert!(late[5].0 > 90 && late[5].2 > 90, "half see-through: red and blue mixed");
        // Black & white keyed from 0 to 1 over 1 s..2 s.
        let bw = Project { video: vec![clip(&red, 0, vec![fx("bw", vec![("amount", keys(0.0, 1.0))])])], ..Default::default() };
        render(&tools, &ffmpeg::resolve_backend("auto", &tools), "h264", &bw, &out, |_, _| {}).unwrap();
        let (a, b) = (row("0.5")[4], row("2.5")[4]);
        println!("BW {a:?} -> {b:?}");
        assert!(a.0 > 200 && a.2 < 60 && (b.0 as i32 - b.2 as i32).abs() < 20, "red, then grey");
    }

    #[test]
    fn keyframes_become_ffmpeg_expressions() {
        assert_eq!(Param::Fixed(2.5).expr("t"), "2.5000");
        let e = Param::Keys { k: vec![vec![2.0, 1.0], vec![0.0, 0.0]] }.expr("t");
        assert_eq!(e, "if(lt(t,0.0000),0.0000,if(lt(t,2.0000),0.0000+(1.000000)*((t-0.0000)/2.000000),1.0000))");
        let eased = Param::Keys { k: vec![vec![0.0, 0.0, 1.0], vec![1.0, 2.0]] }.expr("t");
        assert!(eased.contains("((t-0.0000)/1.000000)*((t-0.0000)/1.000000)*(3-2*((t-0.0000)/1.000000))"), "{eased}");
    }
}
