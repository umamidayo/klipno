use crate::{clips, ffmpeg, recorder::Source, settings::Settings, winutil, Target};
use anyhow::{bail, Context, Result};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

pub fn directory(settings: &Settings) -> PathBuf {
    settings.clips_dir.join("Screenshots")
}

#[derive(serde::Serialize)]
pub struct Screenshot {
    path: PathBuf,
    name: String,
    size: u64,
    modified: u64,
}

pub fn list(dir: &Path) -> Result<Vec<Screenshot>> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut shots = Vec::new();
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("png")) {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(meta) if meta.is_file() => meta,
            Ok(_) => continue,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        let modified = meta.modified()?.duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        shots.push(Screenshot {
            path,
            name: entry.file_name().to_string_lossy().into_owned(),
            size: meta.len(),
            modified: modified.as_millis() as u64,
        });
    }
    shots.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| b.name.cmp(&a.name)));
    Ok(shots)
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

pub fn capture(exe: &Path, settings: &Settings, target: Option<&Target>) -> Result<PathBuf> {
    let selected = source(settings, target)?;
    let graph = format!("{},hwdownload,format=bgra,format=rgb24[v]", selected.capture_graph(settings));
    let dir = directory(settings);
    fs::create_dir_all(&dir)?;
    let stamp = chrono::Local::now().format("Screenshot %Y-%m-%d %H-%M-%S%.3f").to_string();
    let path = clips::unique_path(&dir, &stamp, "png");
    let mut cmd = ffmpeg::command(exe);
    cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-init_hw_device", "d3d11va=d3d"])
        .args(["-filter_hw_device", "d3d", "-filter_complex", &graph, "-map", "[v]"]);
    let png = encode(cmd)?;
    // Reject monitor captures if focus changed while FFmpeg was starting.
    source(settings, target)?;
    save_png(&path, &png)?;
    Ok(path)
}

fn encode(mut cmd: std::process::Command) -> Result<Vec<u8>> {
    use std::io::Read;
    let mut child = cmd.args(["-frames:v", "1", "-c:v", "png", "-compression_level", "3", "-f", "image2pipe", "pipe:1"])
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()?;
    let mut stdout = child.stdout.take().context("Missing screenshot output")?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).map(|_| bytes)
    });
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if start.elapsed() < Duration::from_secs(5) => std::thread::sleep(Duration::from_millis(15)),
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
