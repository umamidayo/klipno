//! Updates from GitHub Releases. A release is the version tag plus `Klipno-Setup-<version>.exe`
//! and `Klipno-Setup-<version>.exe.sha256` (the release workflow uploads both). Installing
//! downloads the setup over HTTPS from this repository only, checks it against the checksum,
//! and runs it with `--update` (it installs over the current copy and reopens Klipno).
//!
//! Uses Windows' own curl.exe and certutil.exe, so no HTTP or hashing libraries are needed.

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const REPO: &str = "umamidayo/klipno";

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    pub current: String,
    pub latest: String,
    /// A newer version with an installer is out.
    pub available: bool,
    pub notes: String,
    /// The release's page on GitHub.
    pub page: String,
    pub setup_url: Option<String>,
    pub checksum_url: Option<String>,
    pub size: u64,
}

/// Whether version `a` is newer than `b` ("v0.8.0" > "0.7.12").
pub fn newer(a: &str, b: &str) -> bool {
    let parts = |v: &str| v.trim().trim_start_matches(['v', 'V']).split(['.', '-']).map(|p| p.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    let (a, b) = (parts(a), parts(b));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return x > y;
        }
    }
    false
}

fn curl(args: &[&str]) -> Result<Vec<u8>> {
    let out = crate::ffmpeg::command(Path::new("curl.exe"))
        .args(["-sSL", "--fail", "--max-time", "600", "-H", "User-Agent: Klipno-updater"])
        .args(args)
        .output()
        .context("Couldn't run curl (it comes with Windows 10 and 11)")?;
    if !out.status.success() {
        return Err(anyhow!("{}", String::from_utf8_lossy(&out.stderr).trim().trim_start_matches("curl: ")));
    }
    Ok(out.stdout)
}

/// Asks GitHub for the latest release and compares it with `current`.
pub fn check(current: &str) -> Result<Update> {
    #[derive(Deserialize)]
    struct Asset {
        name: String,
        browser_download_url: String,
        size: u64,
    }
    #[derive(Deserialize)]
    struct Release {
        tag_name: String,
        html_url: String,
        #[serde(default)]
        body: Option<String>,
        #[serde(default)]
        assets: Vec<Asset>,
    }
    let body = curl(&["--max-time", "20", "-H", "Accept: application/vnd.github+json", &format!("https://api.github.com/repos/{REPO}/releases/latest")]).context("Couldn't reach GitHub")?;
    let r: Release = serde_json::from_slice(&body).context("GitHub's answer wasn't a release")?;
    let setup = r.assets.iter().find(|a| a.name.starts_with("Klipno-Setup-") && a.name.ends_with(".exe"));
    let checksum = setup.and_then(|s| r.assets.iter().find(|a| a.name == format!("{}.sha256", s.name)));
    let latest = r.tag_name.trim_start_matches(['v', 'V']).to_string();
    Ok(Update {
        available: newer(&latest, current) && setup.is_some() && checksum.is_some(),
        current: current.into(),
        latest,
        notes: r.body.unwrap_or_default(),
        page: r.html_url,
        setup_url: setup.map(|a| a.browser_download_url.clone()),
        checksum_url: checksum.map(|a| a.browser_download_url.clone()),
        size: setup.map_or(0, |a| a.size),
    })
}

/// The SHA-256 in a `.sha256` file ("<hex>" or "<hex>  name").
fn checksum_in(text: &str) -> Option<String> {
    text.split_whitespace().next().filter(|h| h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit())).map(|h| h.to_lowercase())
}

/// The SHA-256 of a file, from certutil's output.
fn sha256(path: &Path) -> Result<String> {
    let out = crate::ffmpeg::command(Path::new("certutil.exe")).arg("-hashfile").arg(path).arg("SHA256").output().context("Couldn't run certutil")?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| l.replace(' ', ""))
        .find(|l| l.len() == 64 && l.chars().all(|c| c.is_ascii_hexdigit()))
        .map(|h| h.to_lowercase())
        .ok_or_else(|| anyhow!("Couldn't check the download"))
}

/// Downloads the setup, checks it, and starts it in update mode. Returns the file it ran.
pub fn install(setup_url: &str, checksum_url: &str) -> Result<PathBuf> {
    let from_repo = format!("https://github.com/{REPO}/releases/download/");
    if !setup_url.starts_with(&from_repo) || !checksum_url.starts_with(&from_repo) {
        return Err(anyhow!("Updates only come from Klipno's own releases"));
    }
    let name = setup_url.rsplit('/').next().filter(|n| n.starts_with("Klipno-Setup-") && n.ends_with(".exe") && !n.contains(['\\', '/', ':'])).ok_or_else(|| anyhow!("That isn't a Klipno installer"))?;
    let want = checksum_in(&String::from_utf8_lossy(&curl(&["--max-time", "30", checksum_url])?)).ok_or_else(|| anyhow!("The release's checksum is unreadable"))?;
    let dir = std::env::temp_dir().join("klipno-update");
    std::fs::create_dir_all(&dir)?;
    let file = dir.join(name);
    curl(&["-o", &file.display().to_string(), setup_url]).context("The download failed")?;
    if sha256(&file)? != want {
        let _ = std::fs::remove_file(&file);
        return Err(anyhow!("The download didn't match the release's checksum, so it wasn't run. Try again later."));
    }
    spawn_detached(&file, &["--update"])?;
    Ok(file)
}

/// Starts `exe` so it outlives Klipno. Klipno's job object kills every child when Klipno exits
/// (see `winutil::kill_children_on_exit`), which used to kill the installer right after the
/// app closed for the update, leaving the old version in place.
fn spawn_detached(exe: &Path, args: &[&str]) -> Result<()> {
    use std::os::windows::process::CommandExt;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    let direct = std::process::Command::new(exe).args(args).creation_flags(CREATE_BREAKAWAY_FROM_JOB | DETACHED_PROCESS).spawn();
    match direct {
        Ok(_) => Ok(()),
        Err(e) => {
            // Breakaway is refused when Klipno also sits in an outer job that doesn't allow it
            // (some launchers do this). WMI creates the process from its own service instead,
            // outside every job of ours.
            klog!("[update] couldn't start the installer outside the job ({e}); using WMI");
            let quote = |s: &str| s.replace('\'', "''");
            let script = format!(
                "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{{ CommandLine = '\"{}\" {}' }}; exit $r.ReturnValue",
                quote(&exe.display().to_string()),
                quote(&args.join(" "))
            );
            let st = std::process::Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &script])
                .creation_flags(0x0800_0000)
                .status()
                .context("Couldn't start the installer")?;
            if st.success() { Ok(()) } else { Err(anyhow!("Couldn't start the installer (WMI error {:?})", st.code())) }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_versions() {
        assert!(newer("0.8.0", "0.7.0"));
        assert!(newer("v0.7.10", "0.7.9"));
        assert!(newer("1.0", "0.99.99"));
        assert!(!newer("0.7.0", "0.7.0"));
        assert!(!newer("v0.7.0", "0.7.1"));
    }

    #[test]
    fn reads_checksums() {
        let h = "A".repeat(64);
        assert_eq!(checksum_in(&format!("{h}  Klipno-Setup-1.0.0.exe\n")), Some(h.to_lowercase()));
        assert_eq!(checksum_in("not a hash"), None);
        assert!(install("https://example.com/Klipno-Setup-1.0.0.exe", "https://example.com/x.sha256").is_err(), "only from the repo's releases");
    }

    /// certutil's hash of a known file. Run with: cargo test hash_probe -- --ignored
    #[test]
    #[ignore]
    fn hash_probe() {
        let f = std::env::temp_dir().join("klipno_hash_probe.txt");
        std::fs::write(&f, b"abc").unwrap();
        assert_eq!(sha256(&f).unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    /// Asks GitHub for the real latest release. Run with: cargo test release_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn release_probe() {
        let u = check("0.0.1").unwrap();
        println!("{u:?}");
        assert!(!u.latest.is_empty());
    }
}

#[cfg(test)]
mod detach_probe {
    use std::process::Command;
    use std::time::Duration;

    fn writer(tag: &str) -> (std::path::PathBuf, Vec<String>) {
        let marker = std::env::temp_dir().join(format!("klipno_probe_{tag}.txt"));
        let script = format!("Start-Sleep 3; Set-Content -Path '{}' -Value ok", marker.display());
        (marker, vec!["-NoProfile".into(), "-Command".into(), script])
    }

    /// The update installer must outlive Klipno's kill-on-close job (as when Klipno closes for
    /// the update). Run with: cargo test detached_child_outlives_job -- --ignored
    #[test]
    #[ignore]
    fn detached_child_outlives_job() {
        let ps = std::path::PathBuf::from(std::env::var("SystemRoot").unwrap()).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        if let Ok(mode) = std::env::var("KLIPNO_PROBE_CHILD") {
            // In a kill-on-close job like Klipno's; returning ends this process and the job.
            assert!(crate::winutil::kill_children_on_exit());
            let (_, args) = writer(&mode);
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            if mode == "detached" {
                super::spawn_detached(&ps, &args).unwrap();
            } else {
                Command::new(&ps).args(&args).spawn().unwrap();
            }
            std::thread::sleep(Duration::from_millis(500));
            return;
        }
        let me = std::env::current_exe().unwrap();
        for mode in ["detached", "plain"] {
            let _ = std::fs::remove_file(writer(mode).0);
            let st = Command::new(&me)
                .args(["updates::detach_probe::detached_child_outlives_job", "--ignored", "--exact"])
                .env("KLIPNO_PROBE_CHILD", mode)
                .status()
                .unwrap();
            assert!(st.success());
        }
        std::thread::sleep(Duration::from_secs(6));
        assert!(writer("detached").0.exists(), "the detached installer must survive the job closing");
        assert!(!writer("plain").0.exists(), "control: an ordinary child is killed with the job");
    }
}