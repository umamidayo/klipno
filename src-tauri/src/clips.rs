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
    /// In a linked folder (another app's clips, shown in place): never removed by automatic cleanup.
    pub linked: bool,
}

/// Clips in a linked folder. Sub-folders become the game folder, like in the library; loose
/// clips go under the folder's own name.
pub fn list_linked(dir: &Path) -> Vec<Clip> {
    let own = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "Linked".into());
    let mut out = Vec::new();
    walk(dir, dir, 0, &mut out);
    for c in &mut out {
        c.linked = true;
        c.folder = linked_game_folder(dir, &c.path).unwrap_or_else(|| own.clone());
    }
    out
}

/// The game folder of a clip in linked folder `dir`: its first sub-folder, or the folder's own
/// name for loose clips. None if `file` isn't in `dir`.
pub fn linked_game_folder(dir: &Path, file: &Path) -> Option<String> {
    let rel = file.parent()?.strip_prefix(dir).ok()?;
    let first = rel.components().next().map(|c| c.as_os_str().to_string_lossy().into_owned());
    first.or_else(|| dir.file_name().map(|n| n.to_string_lossy().into_owned()))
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
            linked: false,
            path: p,
        });
    }
}

/// Peaks per second in `audio_peaks`.
pub const PEAK_RATE: usize = 50;

/// The loudest sample (0..1, louder channel) of every 20 ms of a file's sound, for the editor's
/// audio meters. Cached next to the thumbnails; empty when the file has no sound.
pub fn audio_peaks(tools: &Tools, cache: &Path, path: &Path) -> Result<Vec<f32>> {
    std::fs::create_dir_all(cache)?;
    let file = cache.join(format!("{}.peaks.json", cache_key(path)));
    if let Some(v) = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()) {
        return Ok(v);
    }
    const RATE: usize = 8000;
    // Decoded with its own channels (FFmpeg's up/downmixing would change the levels), so the
    // loudest channel counts.
    let probe = ffmpeg::command(&tools.ffprobe)
        .args(["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels", "-of", "csv=p=0"])
        .arg(path)
        .stdin(Stdio::null())
        .output()?;
    let channels: usize = String::from_utf8_lossy(&probe.stdout).trim().parse().unwrap_or(0);
    if channels == 0 {
        std::fs::write(&file, b"[]")?;
        return Ok(vec![]);
    }
    let out = ffmpeg::command(&tools.ffmpeg)
        .args(["-v", "error", "-i"])
        .arg(path)
        .args(["-vn", "-map", "0:a:0", "-ar", &RATE.to_string(), "-f", "f32le", "-"])
        .stdin(Stdio::null())
        .output()?;
    let samples: Vec<f32> = out.stdout.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
    let peaks: Vec<f32> = samples.chunks(channels * RATE / PEAK_RATE).map(|c| (c.iter().fold(0f32, |m, s| m.max(s.abs())) * 1000.0).round() / 1000.0).collect();
    std::fs::write(&file, serde_json::to_vec(&peaks)?)?;
    Ok(peaks)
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
/// At most a few probe/thumbnail jobs at once: scrolling a big library would otherwise start
/// hundreds of FFmpeg processes together and stall the PC. The rest wait their turn.
static JOBS: (std::sync::Mutex<usize>, std::sync::Condvar) = (std::sync::Mutex::new(0), std::sync::Condvar::new());
const MAX_JOBS: usize = 4;
struct JobSlot;
fn job_slot() -> JobSlot {
    let (m, c) = &JOBS;
    let mut n = m.lock().unwrap();
    while *n >= MAX_JOBS {
        n = c.wait(n).unwrap();
    }
    *n += 1;
    JobSlot
}
impl Drop for JobSlot {
    fn drop(&mut self) {
        let (m, c) = &JOBS;
        *m.lock().unwrap() -= 1;
        c.notify_one();
    }
}

pub fn info(tools: &Tools, cache: &Path, path: &Path) -> Result<MediaInfo> {
    std::fs::create_dir_all(cache)?;
    let info_path = cache.join(format!("{}.json", cache_key(path)));
    if let Some(i) = std::fs::read(&info_path).ok().and_then(|b| serde_json::from_slice(&b).ok()) {
        return Ok(i);
    }
    let _slot = job_slot();
    let i = ffmpeg::probe(&tools.ffprobe, path)?;
    let _ = std::fs::write(&info_path, serde_json::to_vec(&i)?);
    Ok(i)
}

pub fn meta(tools: &Tools, cache: &Path, path: &Path) -> Result<ClipMeta> {
    let info = info(tools, cache, path)?;
    let key = cache_key(path);
    let thumb = cache.join(format!("{key}.jpg"));
    if !thumb.exists() {
        let _slot = job_slot();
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
    /// Key/mouse presses per `activity::BIN` seconds, the last ending at the clip's end
    /// (comma-separated, as saved in the clip); None for clips recorded without it.
    pub input: Option<String>,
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
        input: crate::activity::read(tools, path),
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

/// Videos under `src` to bring into the library: (file, library sub-folder, size). Files in a
/// sub-folder go to a folder of the same name (Medal, NVIDIA and others sort clips by game,
/// like Klipno); loose files go to "Imported". Anything already in `library` is skipped.
pub fn import_plan(src: &Path, library: &Path) -> Vec<(PathBuf, String, u64)> {
    fn go(dir: &Path, folder: Option<&str>, depth: u32, lib: &Path, out: &mut Vec<(PathBuf, String, u64)>) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let p = e.path();
            let Ok(md) = e.metadata() else { continue };
            let name = e.file_name().to_string_lossy().into_owned();
            if p.canonicalize().is_ok_and(|c| c.starts_with(lib)) || name.starts_with('.') {
                continue;
            }
            if md.is_dir() {
                if depth < 3 {
                    go(&p, Some(folder.unwrap_or(&name)), depth + 1, lib, out);
                }
                continue;
            }
            let ext = p.extension().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
            if VIDEO_EXT.contains(&ext.as_str()) && !name.ends_with(".tmp.mp4") {
                let f = sanitize_name(folder.unwrap_or("Imported"));
                out.push((p, if f.is_empty() { "Imported".into() } else { f }, md.len()));
            }
        }
    }
    let lib = library.canonicalize().unwrap_or_else(|_| library.to_path_buf());
    let mut out = Vec::new();
    go(src, None, 0, &lib, &mut out);
    out
}

/// Suffix of a copy still being written. A clip only gets its real name once it's complete, so
/// stopping (or Klipno being killed) never leaves a half-copied clip in the library.
pub const PART_EXT: &str = "klipno-part";

/// Moves (or copies) `file` into `library/folder`, never overwriting, keeping its date so it
/// sorts where it belongs. A move across drives is a copy, then the original is deleted.
/// `cancel` stops a copy midway: the unfinished copy is removed and the original is untouched
/// (error kind `Interrupted`).
pub fn import_one(file: &Path, library: &Path, folder: &str, copy: bool, cancel: &std::sync::atomic::AtomicBool) -> std::io::Result<PathBuf> {
    let dir = library.join(folder);
    std::fs::create_dir_all(&dir)?;
    let stem = file.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "Clip".into());
    let ext = file.extension().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_else(|| "mp4".into());
    let target = unique_path(&dir, &stem, &ext);
    if !copy && std::fs::rename(file, &target).is_ok() {
        return Ok(target);
    }
    let part = target.with_extension(format!("{ext}.{PART_EXT}"));
    if let Err(e) = copy_cancellable(file, &part, cancel) {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    if let Ok(t) = std::fs::metadata(file).and_then(|m| m.modified()) {
        let _ = std::fs::File::options().write(true).open(&part).and_then(|f| f.set_modified(t));
    }
    if let Err(e) = std::fs::rename(&part, &target) {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    if !copy {
        // The copy is complete; if the original can't be deleted it's just left in place.
        let _ = std::fs::remove_file(file);
    }
    Ok(target)
}

/// `std::fs::copy` in chunks, checking `cancel` between them.
fn copy_cancellable(from: &Path, to: &Path, cancel: &std::sync::atomic::AtomicBool) -> std::io::Result<()> {
    use std::io::{Read, Write};
    let mut src = std::fs::File::open(from)?;
    let mut dst = std::fs::File::create(to)?;
    let mut buf = vec![0u8; 4 << 20];
    loop {
        if cancel.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, "import stopped"));
        }
        let n = src.read(&mut buf)?;
        if n == 0 {
            break;
        }
        dst.write_all(&buf[..n])?;
    }
    dst.sync_all()
}

/// Copies an earlier import left unfinished (Klipno closed mid-copy), in the library and its folders.
pub fn remove_unfinished_imports(library: &Path) {
    let dirs = std::iter::once(library.to_path_buf()).chain(std::fs::read_dir(library).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir()));
    for d in dirs {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            if e.path().extension().is_some_and(|x| x == PART_EXT) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
}

/// Free bytes on the drive holding `path` (None if unknown).
pub fn free_space(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free = 0u64;
    // SAFETY: `wide` is NUL-terminated and outlives the call; the other outputs may be null.
    let ok = unsafe { windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut()) };
    (ok != 0).then_some(free)
}

/// Whether two paths are on the same drive, so a move is a rename that needs no space.
// shortcut: compares drive letters / UNC shares, so a drive mounted in a folder counts as the
// one it's mounted on (it then asks for space it might not need); use GetVolumePathNameW if that matters.
pub fn same_drive(a: &Path, b: &Path) -> bool {
    let root = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf()).components().next().map(|c| c.as_os_str().to_ascii_lowercase());
    root(a).is_some() && root(a) == root(b)
}

/// Bytes the library's drive needs for an import: everything for a copy, nothing for a move on the same drive.
pub fn import_needs(plan: &[(PathBuf, String, u64)], library: &Path, copy: bool) -> u64 {
    plan.iter().filter(|(f, ..)| copy || !same_drive(f, library)).map(|p| p.2).sum()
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
    #[test]
    fn linked_folder_clips_group_by_game_and_stay_marked() {
        let dir = std::env::temp_dir().join(format!("klipno_linked_test_{}", std::process::id())).join("Medal");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("Valorant").join("2026")).unwrap();
        std::fs::write(dir.join("Valorant").join("a.mp4"), b"x").unwrap();
        std::fs::write(dir.join("Valorant").join("2026").join("b.mp4"), b"x").unwrap();
        std::fs::write(dir.join("loose.mp4"), b"x").unwrap();
        let mut got: Vec<(String, String, bool)> = super::list_linked(&dir).into_iter().map(|c| (c.name, c.folder, c.linked)).collect();
        got.sort();
        assert_eq!(got, vec![("a".into(), "Valorant".into(), true), ("b".into(), "Valorant".into(), true), ("loose".into(), "Medal".into(), true)]);
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
    }

    #[test]
    fn stopped_import_leaves_no_clip_and_keeps_the_original() {
        use std::sync::atomic::AtomicBool;
        let tmp = std::env::temp_dir().join(format!("klipno_import_stop_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let (src, lib) = (tmp.join("src"), tmp.join("lib"));
        std::fs::create_dir_all(&src).unwrap();
        let file = src.join("a.mp4");
        std::fs::write(&file, vec![7u8; 9 << 20]).unwrap();

        let stop = AtomicBool::new(true);
        // A copy (also how a move across drives starts) stopped midway.
        let e = super::import_one(&file, &lib, "Game", true, &stop).unwrap_err();
        assert_eq!(e.kind(), std::io::ErrorKind::Interrupted);
        assert!(file.exists(), "original kept");
        assert_eq!(std::fs::read_dir(lib.join("Game")).unwrap().count(), 0, "no clip or part file left");

        // A real move across "drives" (copy path) completes and removes the original.
        let go = AtomicBool::new(false);
        let out = super::import_one(&file, &lib, "Game", true, &go).unwrap();
        assert_eq!(std::fs::metadata(&out).unwrap().len(), 9 << 20);
        assert!(file.exists(), "copy keeps the original");

        std::fs::write(lib.join("Game").join("b.mp4.klipno-part"), b"x").unwrap();
        super::remove_unfinished_imports(&lib);
        assert!(!lib.join("Game").join("b.mp4.klipno-part").exists());
        assert!(out.exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    use super::*;

    fn clip(name: &str, size_mb: u64, age_days: u64, now: u64) -> Clip {
        Clip {
            path: PathBuf::from(name),
            name: name.into(),
            folder: String::new(),
            size: size_mb * 1024 * 1024,
            modified: now - age_days * 86_400_000,
            favorite: false,
            linked: false,
        }
    }

    #[test]
    fn import_sorts_by_folder_skips_the_library_and_keeps_dates() {
        let root = std::env::temp_dir().join(format!("klipno_import_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (src, lib) = (root.join("Medal"), root.join("Medal").join("Klipno"));
        for d in [src.join("Valorant"), lib.join("Valorant")] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(src.join("Valorant").join("ace.mp4"), b"a").unwrap();
        std::fs::write(src.join("loose.mkv"), b"b").unwrap();
        std::fs::write(src.join("notes.txt"), b"c").unwrap();
        std::fs::write(lib.join("Valorant").join("ace.mp4"), b"old").unwrap();
        let old = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000);
        std::fs::File::options().write(true).open(src.join("loose.mkv")).unwrap().set_modified(old).unwrap();

        let mut plan = import_plan(&src, &lib);
        plan.sort();
        let names: Vec<_> = plan.iter().map(|(p, f, _)| (p.file_name().unwrap().to_string_lossy().into_owned(), f.clone())).collect();
        assert_eq!(names, [("ace.mp4".to_string(), "Valorant".to_string()), ("loose.mkv".into(), "Imported".into())]);

        let moved = import_one(&plan[0].0, &lib, &plan[0].1, false, &Default::default()).unwrap();
        assert_eq!(moved, lib.join("Valorant").join("ace (2).mp4"), "never overwrites");
        assert!(!plan[0].0.exists(), "moved");
        let copied = import_one(&plan[1].0, &lib, &plan[1].1, true, &Default::default()).unwrap();
        assert!(plan[1].0.exists(), "copy keeps the original");
        assert_eq!(std::fs::metadata(&copied).unwrap().modified().unwrap(), old, "keeps the date");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Run with: cargo test peaks_probe -- --ignored
    #[test]
    #[ignore]
    fn peaks_probe() {
        let tools = crate::ffmpeg::locate("").unwrap();
        let dir = std::env::temp_dir().join(format!("klipno_peaks_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("half.wav");
        assert!(std::process::Command::new(&tools.ffmpeg).args(["-v", "error", "-y", "-f", "lavfi", "-i", "aevalsrc=0.5*sin(2*PI*440*t):d=2"]).arg(&f).status().unwrap().success());
        let peaks = audio_peaks(&tools, &dir.join("cache"), &f).unwrap();
        assert!((99..=101).contains(&peaks.len()), "{}", peaks.len());
        assert!(peaks.iter().all(|p| (p - 0.5).abs() < 0.03), "{peaks:?}");
        assert_eq!(audio_peaks(&tools, &dir.join("cache"), &f).unwrap(), peaks, "cached");
        let left = dir.join("left.wav");
        assert!(std::process::Command::new(&tools.ffmpeg).args(["-v", "error", "-y", "-f", "lavfi", "-i", "aevalsrc=0.5*sin(2*PI*440*t)|0:d=1"]).arg(&left).status().unwrap().success());
        assert!(audio_peaks(&tools, &dir.join("cache"), &left).unwrap().iter().all(|p| (p - 0.5).abs() < 0.03), "sound in one channel isn't halved");
        let _ = std::fs::remove_dir_all(&dir);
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
