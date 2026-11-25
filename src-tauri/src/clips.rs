//! Clip library: listing, thumbnails, metadata and timeline previews.

use crate::ffmpeg::{self, MediaInfo, Tools};
use anyhow::{anyhow, Result};
use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::UNIX_EPOCH;

const VIDEO_EXT: [&str; 4] = ["mp4", "mkv", "mov", "webm"];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub path: PathBuf,
    pub name: String,
    /// Sub-folder relative to the clips dir (the app/game name), "" for the root.
    pub folder: String,
    pub size: u64,
    /// Milliseconds since the Unix epoch.
    pub modified: u64,
    /// Starred by the user: shown first in favorites, never removed by automatic cleanup.
    pub favorite: bool,
}

pub fn list(root: &Path) -> Vec<Clip> {
    let mut out = Vec::new();
    walk(root, root, 0, &mut out);
    out.sort_by(|a, b| b.modified.cmp(&a.modified));
    out
}

fn walk(root: &Path, dir: &Path, depth: u32, out: &mut Vec<Clip>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let Ok(md) = e.metadata() else { continue };
        if md.is_dir() {
            if depth < 2 && !e.file_name().to_string_lossy().starts_with('.') {
                walk(root, &p, depth + 1, out);
            }
            continue;
        }
        let ext = p.extension().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
        if !VIDEO_EXT.contains(&ext.as_str()) {
            continue;
        }
        // Intermediate files of a clip that's still being built.
        if p.to_string_lossy().ends_with(".tmp.mp4") {
            continue;
        }
        let folder = p
            .parent()
            .and_then(|d| d.strip_prefix(root).ok())
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        out.push(Clip {
            name: p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default(),
            folder,
            size: md.len(),
            modified: md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0),
            favorite: false,
            path: p,
        });
    }
}

/// Cache key that changes whenever the file does.
fn cache_key(path: &Path) -> String {
    let mut h = DefaultHasher::new();
    path.hash(&mut h);
    if let Ok(md) = std::fs::metadata(path) {
        md.len().hash(&mut h);
        md.modified().ok().hash(&mut h);
    }
    format!("{:016x}", h.finish())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipMeta {
    pub thumb: Option<PathBuf>,
    pub info: MediaInfo,
}

/// Probed media info, cached next to the thumbnails (so stats over the whole library stay cheap).
pub fn info(tools: &Tools, cache: &Path, path: &Path) -> Result<MediaInfo> {
    std::fs::create_dir_all(cache)?;
    let info_path = cache.join(format!("{}.json", cache_key(path)));
    if let Some(i) = std::fs::read(&info_path).ok().and_then(|b| serde_json::from_slice(&b).ok()) {
        return Ok(i);
    }
    let i = ffmpeg::probe(&tools.ffprobe, path)?;
    let _ = std::fs::write(&info_path, serde_json::to_vec(&i)?);
    Ok(i)
}

pub fn meta(tools: &Tools, cache: &Path, path: &Path) -> Result<ClipMeta> {
    let info = info(tools, cache, path)?;
    let key = cache_key(path);
    let thumb = cache.join(format!("{key}.jpg"));
    if !thumb.exists() {
        let at = (info.duration * 0.25).min(2.0).to_string();
        let _ = ffmpeg::command(&tools.ffmpeg)
            .args(["-hide_banner", "-loglevel", "error", "-y", "-ss", &at, "-i"])
            .arg(path)
            .args(["-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "4"])
            .arg(&thumb)
            .stdin(Stdio::null())
            .status();
    }
    Ok(ClipMeta { thumb: thumb.exists().then_some(thumb), info })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineAssets {
    /// A horizontal strip of `frames` evenly spaced thumbnails.
    pub filmstrip: Option<PathBuf>,
    pub frames: u32,
    pub waveform: Option<PathBuf>,
}

pub fn timeline_assets(tools: &Tools, cache: &Path, path: &Path) -> Result<TimelineAssets> {
    std::fs::create_dir_all(cache)?;
    let info = ffmpeg::probe(&tools.ffprobe, path)?;
    if info.duration <= 0.0 {
        return Err(anyhow!("Couldn't read clip duration"));
    }
    let key = cache_key(path);
    let frames: u32 = 20;
    let strip = cache.join(format!("{key}_strip.jpg"));
    if !strip.exists() {
        let rate = frames as f64 / info.duration;
        let _ = ffmpeg::command(&tools.ffmpeg)
            .args(["-hide_banner", "-loglevel", "error", "-y", "-skip_frame", "nokey", "-i"])
            .arg(path)
            .args(["-vf", &format!("fps={rate:.5},scale=192:-2,tile={frames}x1"), "-frames:v", "1", "-q:v", "5"])
            .arg(&strip)
            .stdin(Stdio::null())
            .status();
    }
    let wave = cache.join(format!("{key}_wave.png"));
    if info.has_audio && !wave.exists() {
        let _ = ffmpeg::command(&tools.ffmpeg)
            .args(["-hide_banner", "-loglevel", "error", "-y", "-i"])
            .arg(path)
            .args(["-filter_complex", "aformat=channel_layouts=mono,showwavespic=s=2000x120:colors=white:scale=sqrt", "-frames:v", "1"])
            .arg(&wave)
            .stdin(Stdio::null())
            .status();
    }
    Ok(TimelineAssets {
        filmstrip: strip.exists().then_some(strip),
        frames,
        waveform: wave.exists().then_some(wave),
    })
}

/// Which clips to delete to respect the storage limits: everything older than `max_age_ms`,
/// then the oldest clips until the total is under `max_bytes`. Favorites are never removed
/// (they still count toward the total). Pure, so it's easy to test.
pub fn plan_cleanup(clips: &[Clip], max_bytes: Option<u64>, max_age_ms: Option<u64>, now_ms: u64) -> Vec<PathBuf> {
    let mut by_age: Vec<&Clip> = clips.iter().collect();
    by_age.sort_by_key(|c| c.modified);
    let mut total: u64 = clips.iter().map(|c| c.size).sum();
    let mut out = Vec::new();
    for c in by_age.into_iter().filter(|c| !c.favorite) {
        let too_old = max_age_ms.is_some_and(|age| now_ms.saturating_sub(c.modified) > age);
        let over = max_bytes.is_some_and(|max| total > max);
        if too_old || over {
            total -= c.size;
            out.push(c.path.clone());
        }
    }
    out
}

/// The user's starred clips, by path (kept in favorites.json next to the settings).
pub struct Favorites {
    path: PathBuf,
    set: std::collections::HashSet<PathBuf>,
}

impl Favorites {
    pub fn load(path: PathBuf) -> Self {
        let set = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { path, set }
    }

    fn save(&self) {
        let _ = std::fs::write(&self.path, serde_json::to_vec_pretty(&self.set).unwrap_or_default());
    }

    pub fn set(&mut self, clip: &Path, on: bool) {
        if on { self.set.insert(clip.to_path_buf()) } else { self.set.remove(clip) };
        self.save();
    }

    /// Keeps the star when a clip is renamed.
    pub fn moved(&mut self, from: &Path, to: &Path) {
        if self.set.remove(from) {
            self.set.insert(to.to_path_buf());
            self.save();
        }
    }

    pub fn mark(&self, clips: &mut [Clip]) {
        for c in clips {
            c.favorite = self.set.contains(&c.path);
        }
    }
}

pub fn sanitize_name(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| if "<>:\"/\\|?*".contains(c) || c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = trimmed.trim_matches('.').trim();
    trimmed.chars().take(60).collect()
}

/// Returns `dir/stem.ext`, or `dir/stem (2).ext`, ... if it already exists.
pub fn unique_path(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let first = dir.join(format!("{stem}.{ext}"));
    if !first.exists() {
        return first;
    }
    (2..).map(|n| dir.join(format!("{stem} ({n}).{ext}"))).find(|p| !p.exists()).unwrap()
}

pub fn rename(path: &Path, new_name: &str) -> Result<PathBuf> {
    let name = sanitize_name(new_name);
    if name.is_empty() {
        return Err(anyhow!("Name can't be empty"));
    }
    let ext = path.extension().map(|e| e.to_string_lossy().into_owned()).unwrap_or_else(|| "mp4".into());
    let dir = path.parent().ok_or_else(|| anyhow!("bad path"))?;
    let target = dir.join(format!("{name}.{ext}"));
    if target.exists() && target != path {
        return Err(anyhow!("A clip with that name already exists"));
    }
    std::fs::rename(path, &target)?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clip(name: &str, size_mb: u64, age_days: u64, now: u64) -> Clip {
        Clip {
            path: PathBuf::from(name),
            name: name.into(),
            folder: String::new(),
            size: size_mb * 1024 * 1024,
            modified: now - age_days * 86_400_000,
            favorite: false,
        }
    }

    #[test]
    fn cleanup_never_removes_favorites() {
        let now = 1_000 * 86_400_000;
        let mut fav = clip("fav", 100, 60, now);
        fav.favorite = true;
        let clips = vec![clip("new", 100, 1, now), fav, clip("old", 100, 30, now)];
        // Over the limit and past the max age, but starred: the next-oldest goes instead.
        let gone = plan_cleanup(&clips, Some(150 * 1024 * 1024), Some(45 * 86_400_000), now);
        assert_eq!(gone, vec![PathBuf::from("old"), PathBuf::from("new")]);
    }

    #[test]
    fn cleanup_removes_oldest_first_until_under_limit() {
        let now = 1_000 * 86_400_000;
        let clips = vec![clip("new", 100, 1, now), clip("old", 100, 30, now), clip("mid", 100, 10, now)];
        let gone = plan_cleanup(&clips, Some(150 * 1024 * 1024), None, now);
        assert_eq!(gone, vec![PathBuf::from("old"), PathBuf::from("mid")]);
    }

    #[test]
    fn cleanup_removes_clips_past_max_age() {
        let now = 1_000 * 86_400_000;
        let clips = vec![clip("new", 1, 1, now), clip("old", 1, 40, now)];
        assert_eq!(plan_cleanup(&clips, None, Some(30 * 86_400_000), now), vec![PathBuf::from("old")]);
        assert!(plan_cleanup(&clips, None, None, now).is_empty(), "off by default");
    }
}
