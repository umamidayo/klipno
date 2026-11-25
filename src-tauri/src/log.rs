//! A small file logger: `klog!(...)` writes a timestamped line to `<app log dir>/klipno.log`
//! (and stderr). The file rotates at 5 MB (one previous file kept as `klipno.1.log`), and
//! panics are logged too, so problems in the installed app leave a trace.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const MAX_BYTES: u64 = 5 * 1024 * 1024;

struct Logger {
    dir: PathBuf,
    file: File,
    written: u64,
}

static LOGGER: OnceLock<Mutex<Option<Logger>>> = OnceLock::new();

fn slot() -> &'static Mutex<Option<Logger>> {
    LOGGER.get_or_init(|| Mutex::new(None))
}

fn open(dir: &Path) -> std::io::Result<Logger> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join("klipno.log");
    let written = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let file = OpenOptions::new().create(true).append(true).open(&path)?;
    Ok(Logger { dir: dir.to_path_buf(), file, written })
}

/// Starts logging into `dir`. Safe to call once at startup; later calls are ignored.
pub fn init(dir: PathBuf) {
    let mut s = slot().lock().unwrap();
    if s.is_some() {
        return;
    }
    match open(&dir) {
        Ok(l) => *s = Some(l),
        Err(e) => eprintln!("[log] couldn't open log file in {}: {e}", dir.display()),
    }
    drop(s);
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        write(&format!("[panic] {info}"));
        default(info);
    }));
}

pub fn dir() -> Option<PathBuf> {
    slot().lock().unwrap().as_ref().map(|l| l.dir.clone())
}

pub fn write(msg: &str) {
    let line = format!("{} {msg}\n", chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f"));
    eprint!("{line}");
    let mut s = slot().lock().unwrap();
    let Some(l) = s.as_mut() else { return };
    if l.written + line.len() as u64 > MAX_BYTES {
        let (cur, old) = (l.dir.join("klipno.log"), l.dir.join("klipno.1.log"));
        let _ = std::fs::remove_file(&old);
        let _ = std::fs::rename(&cur, &old);
        match open(&l.dir.clone()) {
            Ok(n) => *l = n,
            Err(_) => return,
        }
    }
    if l.file.write_all(line.as_bytes()).is_ok() {
        l.written += line.len() as u64;
        let _ = l.file.flush();
    }
}

/// `klog!("[area] message {x}")`: log a line (file + stderr).
#[macro_export]
macro_rules! klog {
    ($($t:tt)*) => { $crate::log::write(&format!($($t)*)) };
}

#[cfg(test)]
mod tests {
    #[test]
    fn rotates_and_keeps_one_previous_file() {
        let dir = std::env::temp_dir().join(format!("klipno_log_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut l = super::open(&dir).unwrap();
        l.written = super::MAX_BYTES - 10; // pretend it's nearly full
        *super::slot().lock().unwrap() = Some(l);
        super::write("this line pushes it over the limit");
        super::write("second line");
        assert!(dir.join("klipno.1.log").exists(), "old log kept");
        let current = std::fs::read_to_string(dir.join("klipno.log")).unwrap();
        assert!(current.contains("second line"));
        *super::slot().lock().unwrap() = None;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
