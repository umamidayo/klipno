use crate::{ffmpeg, recorder::Source, settings::Settings, winutil, Target};

#[path = "screenshot_store.rs"]
mod store;
pub use store::{copy_images, save_capture};
use anyhow::{bail, Context, Result};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

pub fn directory(settings: &Settings) -> PathBuf {
    if settings.screenshot_dir.as_os_str().is_empty() {
        settings.clips_dir.join("Screenshots")
    } else {
        settings.screenshot_dir.clone()
    }
}

#[derive(serde::Serialize)]
pub struct Screenshot {
    path: PathBuf,
    name: String,
    size: u64,
    modified: u64,
    game: String,
    favorite: bool,
}

pub fn list(dir: &Path) -> Result<Vec<Screenshot>> {
    let _guard = store::lock();
    store::check_directory(dir)?;
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let metadata = store::read_metadata(dir)?;
    let mut shots = Vec::new();
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        let Ok(meta) = store::check_image(dir, &path) else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        let details = metadata.get(&name).cloned().unwrap_or_default();
        let modified = meta.modified()?.duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        shots.push(Screenshot {
            path,
            name,
            game: details.game,
            favorite: details.favorite,
            size: meta.len(),
            modified: modified.as_millis() as u64,
        });
    }
    shots.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| b.name.cmp(&a.name)));
    Ok(shots)
}

fn focused_target(fg: &winutil::Foreground, label: String, source: Source) -> Target {
    Target {
        label,
        monitor: match source {
            Source::Monitor(output) | Source::Region { output, .. } => output,
            Source::Window(_) => 0,
        },
        pid: Some(fg.pid),
        exe: Some(fg.exe.clone()),
        hmonitor: Some(fg.monitor),
        window: Some(fg.hwnd),
        source,
        track_focus: false,
    }
}

fn screenshot_label(fg: &winutil::Foreground, games: &crate::GameList) -> Result<Option<String>> {
    if let Some(game) = games.get(&fg.exe) {
        if !game.enabled { bail!("This app is ignored in Games settings"); }
        return Ok(Some(game.name.clone()));
    }
    // Explicit fullscreen screenshots must not enroll an app in automatic recording.
    Ok(fg.fullscreen.then(|| fg.exe.trim_end_matches(".exe").to_owned()))
}

pub(super) fn hotkey_target(st: &crate::AppState, settings: &Settings) -> Result<Option<Target>> {
    if settings.capture_mode != "games" { return Ok(None); }
    let Some(fg) = winutil::foreground() else { return Ok(None) };
    let Some(label) = screenshot_label(&fg, &st.games.lock().unwrap())? else { return Ok(None) };
    let window_only = settings.game_capture == "window" && !st.window_fallback.lock().unwrap().contains(&fg.pid);
    let selected = if window_only && winutil::borderless_window_capture() {
        Source::Window(fg.hwnd)
    } else if window_only {
        match winutil::window_region(fg.hwnd).context("Screenshot window unavailable")? {
            (output, _, _, _, _, true) => Source::Monitor(output),
            (output, x, y, w, h, false) => Source::Region { output, x, y, w, h },
        }
    } else {
        Source::Monitor(winutil::output_for_monitor(fg.monitor).context("Screenshot monitor unavailable")?)
    };
    Ok(Some(focused_target(&fg, label, selected)))
}

pub(super) fn still_focused(target: &Target) -> bool {
    winutil::foreground().is_some_and(|fg| {
        Some(fg.pid) == target.pid && Some(fg.hwnd) == target.window && Some(fg.monitor) == target.hmonitor
    })
}

fn source(settings: &Settings, target: Option<&Target>) -> Result<Source> {
    match settings.capture_mode.as_str() {
        "desktop" => Ok(Source::Monitor(settings.monitor)),
        "games" => {
            let game = target.filter(|t| t.pid.is_some()).context("No game is being captured")?;
            match game.source {
                Source::Window(hwnd) => {
                    if !winutil::window_alive(hwnd) || winutil::is_minimized(hwnd) {
                        bail!("Restore the game window to take a screenshot");
                    }
                }
                _ if winutil::foreground_pid() != game.pid => bail!("Focus the game to take a screenshot"),
                _ => {}
            }
            Ok(game.source)
        }
        _ => bail!("Recording is off"),
    }
}

pub fn capture(exe: &Path, settings: &Settings, target: Option<&Target>) -> Result<Vec<u8>> {
    let selected = source(settings, target)?;
    let mut capture_settings = settings.clone();
    capture_settings.capture_cursor = settings.screenshot_cursor;
    let graph = format!("{},hwdownload,format=bgra,format=rgb24[v]", selected.capture_graph(&capture_settings));
    let mut cmd = ffmpeg::command(exe);
    cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-init_hw_device", "d3d11va=d3d"])
        .args(["-filter_hw_device", "d3d", "-filter_complex", &graph, "-map", "[v]"]);
    let png = encode(cmd)?;
    // Reject monitor captures if focus changed while FFmpeg was starting.
    source(settings, target)?;
    Ok(png)
}

fn encode(mut cmd: std::process::Command) -> Result<Vec<u8>> {
    use std::io::Read;
    let mut child = cmd.args(["-frames:v", "1", "-c:v", "png", "-compression_level", "1", "-f", "image2pipe", "pipe:1"])
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()?;
    let mut stdout = child.stdout.take().context("Missing screenshot output")?;
    let reader = std::thread::Builder::new().name("klipno-screenshot-reader".into()).spawn(move || {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).map(|_| bytes)
    }).map_err(|e| {
        let _ = child.kill();
        let _ = child.wait();
        e
    }).context("Couldn’t start screenshot reader")?;
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if start.elapsed() < Duration::from_secs(5) => std::thread::sleep(Duration::from_millis(4)),
            result => {
                let _ = child.kill();
                let _ = child.wait();
                result?;
                bail!("Screenshot timed out");
            }
        }
    };
    let bytes = reader.join().map_err(|_| anyhow::anyhow!("Screenshot reader stopped"))??;
    if !status.success() || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        bail!("FFmpeg couldn't capture a frame");
    }
    Ok(bytes)
}

async fn run<T: Send + 'static>(
    app: tauri::AppHandle,
    operation: impl FnOnce(&Path) -> Result<T> + Send + 'static,
) -> Result<T, String> {
    let settings = crate::state(&app).settings.lock().unwrap().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let dir = directory(&settings);
        let _guard = store::lock();
        store::check_directory(&dir)?;
        operation(&dir)
    }).await.map_err(|e| e.to_string())?.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn copy_screenshots(app: tauri::AppHandle, paths: Vec<PathBuf>) -> Result<(), String> {
    run(app, move |dir| {
        store::validate(dir, &paths)?;
        copy_images(&paths)
    }).await
}

#[tauri::command]
pub async fn delete_screenshots(app: tauri::AppHandle, paths: Vec<PathBuf>) -> Result<(), String> {
    run(app, move |dir| store::delete(dir, &paths)).await
}

#[tauri::command]
pub async fn favorite_screenshots(app: tauri::AppHandle, paths: Vec<PathBuf>, on: bool) -> Result<(), String> {
    run(app, move |dir| store::favorite(dir, &paths, on)).await
}

#[tauri::command]
pub async fn rename_screenshot(app: tauri::AppHandle, path: PathBuf, name: String) -> Result<PathBuf, String> {
    run(app, move |dir| store::rename(dir, &path, &name)).await
}

#[tauri::command]
pub async fn save_screenshot_edit(
    app: tauri::AppHandle, path: PathBuf, data: Vec<u8>, overwrite: bool,
) -> Result<PathBuf, String> {
    run(app, move |dir| store::edit(dir, &path, &data, overwrite)).await
}

#[cfg(test)]
fn save_png(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let mut file = fs::File::create_new(path)?;
    if let Err(e) = file.write_all(bytes) {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(e.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_png(width: u32, height: u32) -> Vec<u8> {
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(width, height)
            .write_to(&mut out, image::ImageFormat::Png).unwrap();
        out.into_inner()
    }

    #[test]
    fn crops_before_scaling_and_encodes_selected_format() {
        let root = tempfile::tempdir().unwrap();
        let mut settings = Settings::default();
        settings.screenshot_dir = root.path().join("shots");
        let png = sample_png(16, 12);
        for (ext, format, limit, expected) in [
            ("png", image::ImageFormat::Png, 0, (8, 4)),
            ("jpg", image::ImageFormat::Jpeg, 2, (4, 2)),
            ("webp", image::ImageFormat::WebP, 20, (8, 4)),
        ] {
            settings.screenshot_format = ext.into();
            settings.screenshot_height = limit;
            let path = save_capture(&settings, None, &png, Some([8, 8, 8, 4])).unwrap();
            assert_eq!(path.parent(), Some(settings.screenshot_dir.as_path()));
            assert_eq!(path.extension().unwrap(), ext);
            assert_eq!(image::guess_format(&fs::read(&path).unwrap()).unwrap(), format);
            assert_eq!(image::image_dimensions(path).unwrap(), expected);
        }
        for area in [[0, 0, 0, 1], [0, 0, 1, 0], [9, 8, 8, 4], [0, u32::MAX, 1, 2]] {
            assert!(save_capture(&settings, None, &png, Some(area)).is_err());
        }
        assert_eq!(list(&settings.screenshot_dir).unwrap().len(), 3);
    }

    #[test]
    fn alternating_area_and_fullscreen_saves_keep_independent_files() {
        let root = tempfile::tempdir().unwrap();
        let mut settings = Settings::default();
        settings.screenshot_dir = root.path().join("shots");
        settings.screenshot_format = "png".into();
        settings.screenshot_height = 0;
        let png = sample_png(320, 180);
        let mut saved = std::collections::HashMap::new();
        for i in 0..40 {
            let area = (i % 2 == 0).then_some([10, 20, 120, 80]);
            let expected = if area.is_some() { (120, 80) } else { (320, 180) };
            let path = save_capture(&settings, None, &png, area).unwrap();
            assert!(saved.insert(path, expected).is_none());
        }
        assert_eq!(list(&settings.screenshot_dir).unwrap().len(), saved.len());
        for (path, expected) in saved {
            assert_eq!(image::image_dimensions(path).unwrap(), expected);
        }
    }

    #[test]
    fn edits_and_renames_preserve_metadata_and_protect_existing_files() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let mut settings = Settings::default();
        settings.screenshot_dir = dir.to_owned();
        settings.screenshot_format = "jpg".into();
        settings.screenshot_height = 0;
        let path = save_capture(&settings, None, &sample_png(8, 6), None).unwrap();
        store::favorite(dir, std::slice::from_ref(&path), true).unwrap();
        let path = store::rename(dir, &path, "Frame").unwrap();
        let original = fs::read(&path).unwrap();
        let data = sample_png(4, 3);
        let first = store::edit(dir, &path, &data, false).unwrap();
        let second = store::edit(dir, &path, &data, false).unwrap();
        assert_ne!(first, second);
        assert!(store::rename(dir, &first, "Frame").is_err());
        assert!(store::edit(dir, &path, b"invalid", true).is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(store::edit(dir, &path, &data, true).unwrap(), path);
        let shots = list(dir).unwrap();
        assert_eq!(shots.len(), 3);
        for shot in shots {
            assert!(shot.favorite);
            assert_eq!(shot.game, "Desktop");
            assert_eq!(image::image_dimensions(&shot.path).unwrap(), (4, 3));
            assert_eq!(image::guess_format(&fs::read(shot.path).unwrap()).unwrap(), image::ImageFormat::Jpeg);
        }
    }

    #[test]
    fn rejects_unsafe_names_paths_and_hard_links() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("shots");
        fs::create_dir(&dir).unwrap();
        let path = dir.join("frame.png");
        fs::write(&path, sample_png(2, 2)).unwrap();
        for name in ["", "..", "../escape", "a\\b", "file:stream", "NUL", "COM1", "bad."] {
            assert!(store::rename(&dir, &path, name).is_err());
        }
        let other = dir.join("other.txt");
        fs::write(&other, b"text").unwrap();
        assert!(store::check_image(&dir, &other).is_err());
        assert!(store::check_image(&dir, &dir.join("../shots/frame.png")).is_err());
        assert!(store::check_image(root.path(), &path).is_err());
        fs::hard_link(&path, dir.join("alias.png")).unwrap();
        assert!(store::check_image(&dir, &path).is_err());
        assert!(list(&dir).unwrap().is_empty());
    }

    #[test]
    fn lists_only_screenshot_files() {
        let dir = std::env::temp_dir().join(format!("klipno-shots-{}-{}", std::process::id(), chrono::Local::now().timestamp_micros()));
        assert!(list(&dir).unwrap().is_empty());
        fs::create_dir(&dir).unwrap();
        fs::create_dir(dir.join("folder.png")).unwrap();
        fs::write(dir.join("clip.mp4"), b"video").unwrap();
        fs::write(dir.join("one.png"), b"first").unwrap();
        fs::write(dir.join("two.PNG"), b"second").unwrap();
        let shots = list(&dir).unwrap();
        assert_eq!(shots.len(), 2);
        assert!(shots[0].modified >= shots[1].modified);
        assert_eq!(shots[0].name, "two.PNG");
        assert_eq!(shots[0].size, 6);
        assert_eq!(shots[1].path, dir.join("one.png"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn fullscreen_ide_hotkey_uses_focused_window_without_registering_a_game() {
        let root = tempfile::tempdir().unwrap();
        let mut games = crate::GameList::load(root.path().join("games.json"));
        let mut fg = winutil::Foreground {
            hwnd: 42, pid: 123, exe_path: r"C:\Apps\Code.exe".into(), exe: "code.exe".into(),
            title: "private document".into(), fullscreen: true, monitor: 7, class: "Chrome_WidgetWin_1".into(),
        };
        assert!(games.classify(&fg).is_none());
        let label = screenshot_label(&fg, &games).unwrap().unwrap();
        let target = focused_target(&fg, label, Source::Window(fg.hwnd));
        assert_eq!(target.source, Source::Window(42));
        assert_eq!(target.hmonitor, Some(7));
        assert_eq!(target.label, "code");
        assert!(games.games.is_empty());
        fg.fullscreen = false;
        assert!(screenshot_label(&fg, &games).unwrap().is_none());
        games.add_manual(Path::new(&fg.exe_path)).unwrap();
        games.update(&fg.exe, Some(false), None);
        fg.fullscreen = true;
        assert!(screenshot_label(&fg, &games).is_err());
    }

    #[test]
    fn original_png_is_preserved_and_truncated_frames_are_rejected() {
        let root = tempfile::tempdir().unwrap();
        let mut settings = Settings::default();
        settings.screenshot_dir = root.path().join("shots");
        let png = sample_png(240, 135);
        let path = save_capture(&settings, None, &png, None).unwrap();
        assert_eq!(fs::read(path).unwrap(), png);
        assert!(save_capture(&settings, None, &png[..png.len()-12], None).is_err());
        assert_eq!(list(&settings.screenshot_dir).unwrap().len(), 1);
    }

    #[test]
    fn respects_capture_mode() {
        let mut settings = Settings::default();
        settings.capture_mode = "games".into();
        assert!(source(&settings, None).is_err());
        settings.capture_mode = "off".into();
        assert!(source(&settings, None).is_err());
        settings.capture_mode = "desktop".into();
        settings.monitor = 2;
        assert_eq!(source(&settings, None).unwrap(), Source::Monitor(2));
        assert_eq!(directory(&settings), settings.clips_dir.join("Screenshots"));
    }

    #[test]
    #[ignore = "requires FFmpeg"]
    fn screenshot_probe() {
        let tools = ffmpeg::locate("").unwrap();
        let mut cmd = ffmpeg::command(&tools.ffmpeg);
        cmd.args(["-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=60"]);
        let png = encode(cmd).unwrap();
        assert_eq!(&png[16..24], &[0, 0, 1, 64, 0, 0, 0, 180]);
        let path = std::env::temp_dir().join(format!("klipno-shot-{}.png", std::process::id()));
        save_png(&path, &png).unwrap();
        assert!(save_png(&path, b"overwrite").is_err());
        assert_eq!(fs::read(&path).unwrap(), png);
        fs::remove_file(path).unwrap();
    }
}
