//! Packs the built Klipno (klipno.exe + bundled FFmpeg) into one zstd stream that main.rs
//! embeds, so the setup exe is a single self-contained file.
//!
//! Payload format (inside the zstd stream), all integers little-endian:
//!   b"KLPN1", u64 total uncompressed file bytes, u32 file count,
//!   then per file: u16 name length, UTF-8 name ("klipno.exe", "bin/ffmpeg.exe", …), u64 size, bytes.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

fn main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();

    let conf_path = root.join("src-tauri").join("tauri.conf.json");
    println!("cargo:rerun-if-changed={}", conf_path.display());
    let conf: serde_json::Value = serde_json::from_str(&fs::read_to_string(&conf_path).unwrap()).unwrap();
    println!("cargo:rustc-env=KLIPNO_VERSION={}", conf["version"].as_str().unwrap());

    pack(&root);
    tauri_build::build();
}

fn pack(root: &Path) {
    let exe = root.join("src-tauri").join("target").join("release").join("klipno.exe");
    let ffmpeg = root.join("src-tauri").join("ffmpeg");
    if !exe.is_file() {
        panic!("{} is missing. Build Klipno first: `pnpm tauri build --no-bundle` (scripts/build-setup.ps1 does this).", exe.display());
    }
    if !ffmpeg.join("ffmpeg.exe").is_file() {
        panic!("Bundled FFmpeg is missing. Run `pnpm fetch-ffmpeg` first.");
    }

    let mut files: Vec<(String, PathBuf)> = vec![("klipno.exe".into(), exe)];
    for e in fs::read_dir(&ffmpeg).unwrap().flatten() {
        if e.path().is_file() {
            files.push((format!("bin/{}", e.file_name().to_string_lossy()), e.path()));
        }
    }
    files.sort();
    for (_, p) in &files {
        println!("cargo:rerun-if-changed={}", p.display());
    }
    println!("cargo:rerun-if-changed={}", ffmpeg.display());

    let total: u64 = files.iter().map(|(_, p)| p.metadata().unwrap().len()).sum();
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("payload.zst");
    let mut enc = zstd::Encoder::new(fs::File::create(&out).unwrap(), 19).unwrap();
    // A long window lets ffmpeg.exe/ffprobe.exe/DLLs share matches: much smaller installer.
    enc.long_distance_matching(true).unwrap();
    enc.window_log(27).unwrap();
    enc.multithread(std::thread::available_parallelism().map(|n| n.get() as u32).unwrap_or(4)).unwrap();

    enc.write_all(b"KLPN1").unwrap();
    enc.write_all(&total.to_le_bytes()).unwrap();
    enc.write_all(&(files.len() as u32).to_le_bytes()).unwrap();
    for (name, p) in &files {
        let data = fs::read(p).unwrap();
        enc.write_all(&(name.len() as u16).to_le_bytes()).unwrap();
        enc.write_all(name.as_bytes()).unwrap();
        enc.write_all(&(data.len() as u64).to_le_bytes()).unwrap();
        enc.write_all(&data).unwrap();
    }
    enc.finish().unwrap();
}
