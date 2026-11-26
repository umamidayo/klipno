//! Klipno Setup: installs, updates and uninstalls Klipno with Klipno's own look.
//!
//! The same exe is the uninstaller: install copies it into the install folder as
//! `uninstall.exe`, registered in Windows' "Installed apps" (the same `Klipno` entry the old
//! NSIS installer used, so older installs update in place and `pnpm update-app` keeps working).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::io::{self, Read, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter};
use tauri_plugin_dialog::DialogExt;

static PAYLOAD: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/payload.zst"));
const VERSION: &str = env!("KLIPNO_VERSION");
const UNINSTALL_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Klipno";
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DETACHED_PROCESS: u32 = 0x0000_0008;

/// Set once uninstalling finished: on exit, a detached `cmd` removes uninstall.exe and the folder.
static UNINSTALLED: AtomicBool = AtomicBool::new(false);
static UNINSTALL_DIR: std::sync::Mutex<Option<PathBuf>> = std::sync::Mutex::new(None);

// ---------------------------------------------------------------- payload

struct Entry {
    name: String,
    size: u64,
}

fn read_n<const N: usize>(r: &mut impl Read) -> io::Result<[u8; N]> {
    let mut b = [0u8; N];
    r.read_exact(&mut b)?;
    Ok(b)
}

/// Opens the payload and reads its header: (reader positioned at the first file, total bytes, file count).
fn open_payload() -> io::Result<(zstd::Decoder<'static, io::BufReader<&'static [u8]>>, u64, u32)> {
    let mut d = zstd::Decoder::new(PAYLOAD)?;
    d.window_log_max(27)?;
    if &read_n::<5>(&mut d)? != b"KLPN1" {
        return Err(io::Error::other("damaged installer"));
    }
    let total = u64::from_le_bytes(read_n(&mut d)?);
    let count = u32::from_le_bytes(read_n(&mut d)?);
    Ok((d, total, count))
}

fn next_entry(r: &mut impl Read) -> io::Result<Entry> {
    let len = u16::from_le_bytes(read_n(r)?) as usize;
    let mut name = vec![0u8; len];
    r.read_exact(&mut name)?;
    let size = u64::from_le_bytes(read_n(r)?);
    Ok(Entry { name: String::from_utf8_lossy(&name).into_owned(), size })
}

/// Names of every file the payload installs (to remove exactly those on uninstall).
fn payload_names() -> io::Result<Vec<String>> {
    let (mut d, _, count) = open_payload()?;
    let mut names = Vec::new();
    for _ in 0..count {
        let e = next_entry(&mut d)?;
        io::copy(&mut (&mut d).take(e.size), &mut io::sink())?;
        names.push(e.name);
    }
    Ok(names)
}

// ---------------------------------------------------------------- registry

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn reg_set_str(key: &str, name: &str, value: &str) -> io::Result<()> {
    use windows_sys::Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};
    let v = wide(value);
    let rc = unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, wide(key).as_ptr(), wide(name).as_ptr(), REG_SZ, v.as_ptr().cast(), (v.len() * 2) as u32) };
    if rc == 0 { Ok(()) } else { Err(io::Error::from_raw_os_error(rc as i32)) }
}

fn reg_set_dword(key: &str, name: &str, value: u32) -> io::Result<()> {
    use windows_sys::Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_DWORD};
    let rc = unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, wide(key).as_ptr(), wide(name).as_ptr(), REG_DWORD, (&value as *const u32).cast(), 4) };
    if rc == 0 { Ok(()) } else { Err(io::Error::from_raw_os_error(rc as i32)) }
}

fn reg_get_str(root: windows_sys::Win32::System::Registry::HKEY, key: &str, name: &str) -> Option<String> {
    use windows_sys::Win32::System::Registry::{RegGetValueW, RRF_RT_REG_SZ};
    let mut buf = [0u16; 1024];
    let mut len = (buf.len() * 2) as u32;
    let rc = unsafe { RegGetValueW(root, wide(key).as_ptr(), wide(name).as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut len) };
    (rc == 0).then(|| String::from_utf16_lossy(&buf[..(len as usize / 2).saturating_sub(1)]))
}

fn hkcu(key: &str, name: &str) -> Option<String> {
    reg_get_str(windows_sys::Win32::System::Registry::HKEY_CURRENT_USER, key, name)
}

// ---------------------------------------------------------------- helpers

fn local_appdata() -> PathBuf {
    PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap_or_default())
}

/// Where Klipno is installed now, if anywhere (the old installer stored it quoted).
fn installed_dir() -> Option<PathBuf> {
    let dir = PathBuf::from(hkcu(UNINSTALL_KEY, "InstallLocation")?.trim_matches('"'));
    dir.join("klipno.exe").is_file().then_some(dir)
}

/// A folder picked by the user gets its own "Klipno" subfolder, so uninstalling never touches
/// anything else that lives there.
fn normalize_dir(p: &str) -> PathBuf {
    let p = PathBuf::from(p.trim());
    if p.file_name().is_some_and(|n| n.eq_ignore_ascii_case("klipno")) { p } else { p.join("Klipno") }
}

fn hidden(cmd: &str) -> Command {
    let mut c = Command::new(cmd);
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

fn powershell(script: &str) -> io::Result<()> {
    let st = hidden("powershell").args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script]).status()?;
    if st.success() { Ok(()) } else { Err(io::Error::other("PowerShell failed")) }
}

fn ps_quote(p: &Path) -> String {
    format!("'{}'", p.display().to_string().replace('\'', "''"))
}

/// Closes a running Klipno (its recorders exit with it) so its files can be replaced or removed.
/// Closes a running Klipno. Waits for it to quit on its own first (an update closes it right
/// after starting this installer), then force-closes only klipno.exe itself. Never `/T`: that
/// kills Klipno's child processes, and an installer started by Klipno's "Install update" is one
/// of them, so the update killed itself and Klipno stayed on the old version. (Klipno's own
/// FFmpeg processes end with it anyway: they're in a job that closes with Klipno.)
fn stop_klipno() {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while klipno_running() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    if klipno_running() {
        log("Klipno didn't close by itself; closing it");
        let _ = hidden("taskkill").args(["/F", "/IM", "klipno.exe"]).status();
        std::thread::sleep(std::time::Duration::from_millis(800));
    }
}

/// A short log of what setup did, in %TEMP%\klipno-setup.log (kept small), for when an
/// update doesn't seem to take.
fn log(msg: &str) {
    let path = std::env::temp_dir().join("klipno-setup.log");
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > 256 * 1024) {
        let _ = std::fs::remove_file(&path);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
        let _ = writeln!(f, "[{secs}] {VERSION}: {msg}");
    }
}

fn klipno_running() -> bool {
    hidden("tasklist")
        .args(["/FI", "IMAGENAME eq klipno.exe", "/NH"])
        .output()
        .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).to_lowercase().contains("klipno.exe"))
}

/// Writes a file, retrying briefly while Windows still holds the old one.
fn write_retry(path: &Path, data: &[u8]) -> io::Result<()> {
    for i in 0.. {
        match std::fs::write(path, data) {
            Ok(()) => return Ok(()),
            Err(e) if i >= 20 => return Err(e),
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(250)),
        }
    }
    unreachable!()
}

#[derive(Clone, Serialize)]
struct Progress {
    pct: f64,
    label: String,
}

fn progress(app: &AppHandle, pct: f64, label: &str) {
    let _ = app.emit("progress", Progress { pct, label: label.into() });
}

// ---------------------------------------------------------------- commands

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Info {
    version: String,
    uninstall: bool,
    default_dir: String,
    installed_dir: Option<String>,
    installed_version: Option<String>,
    size_mb: u64,
    running: bool,
    /// Started by Klipno's "Install update": installs over the current copy without asking.
    update: bool,
}

fn uninstall_mode() -> bool {
    std::env::args().any(|a| a == "--uninstall")
        || std::env::current_exe().ok().and_then(|p| p.file_name().map(|n| n.eq_ignore_ascii_case("uninstall.exe"))).unwrap_or(false)
}

#[tauri::command]
fn info() -> Result<Info, String> {
    let (_, total, _) = open_payload().map_err(|e| e.to_string())?;
    let installed = installed_dir();
    Ok(Info {
        version: VERSION.into(),
        uninstall: uninstall_mode(),
        default_dir: local_appdata().join("Klipno").display().to_string(),
        installed_version: installed.as_ref().and_then(|_| hkcu(UNINSTALL_KEY, "DisplayVersion")),
        installed_dir: installed.map(|d| d.display().to_string()),
        size_mb: total.div_ceil(1024 * 1024),
        running: klipno_running(),
        update: std::env::args().any(|a| a == "--update"),
    })
}

#[tauri::command]
fn pick_dir(app: AppHandle, current: String) -> Option<String> {
    let start = PathBuf::from(&current);
    let start = start.parent().filter(|p| p.is_dir()).map(Path::to_path_buf).unwrap_or_else(local_appdata);
    let picked = app.dialog().file().set_directory(start).blocking_pick_folder()?;
    Some(normalize_dir(&picked.into_path().ok()?.display().to_string()).display().to_string())
}

#[tauri::command]
async fn install(app: AppHandle, dir: String, desktop: bool, start_menu: bool) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || do_install(&app, &normalize_dir(&dir), desktop, start_menu))
        .await
        .map_err(|e| e.to_string())?
        .map(|d| d.display().to_string())
        .map_err(|e| e.to_string())
}

fn do_install(app: &AppHandle, dir: &Path, desktop: bool, start_menu: bool) -> io::Result<PathBuf> {
    log(&format!("installing to {} (args: {:?})", dir.display(), std::env::args().skip(1).collect::<Vec<_>>()));
    let r = install_files(app, dir, desktop, start_menu);
    match &r {
        Ok(_) => log("installed"),
        Err(e) => log(&format!("install failed: {e}")),
    }
    r
}

fn install_files(app: &AppHandle, dir: &Path, desktop: bool, start_menu: bool) -> io::Result<PathBuf> {
    progress(app, 0.0, "Getting ready…");
    stop_klipno();
    std::fs::create_dir_all(dir)?;

    let (mut d, total, count) = open_payload()?;
    let mut done = 0u64;
    for _ in 0..count {
        let e = next_entry(&mut d)?;
        let dest = dir.join(e.name.replace('/', "\\"));
        if let Some(p) = dest.parent() {
            std::fs::create_dir_all(p)?;
        }
        let mut data = Vec::with_capacity(e.size as usize);
        (&mut d).take(e.size).read_to_end(&mut data)?;
        progress(app, 0.05 + 0.85 * (done as f64 / total.max(1) as f64), &format!("Copying {}…", e.name.rsplit('/').next().unwrap_or(&e.name)));
        write_retry(&dest, &data)?;
        done += e.size;
    }

    progress(app, 0.92, "Registering Klipno with Windows…");
    let me = std::env::current_exe()?;
    let uninstaller = dir.join("uninstall.exe");
    if me != uninstaller {
        write_retry(&uninstaller, &std::fs::read(&me)?)?;
    }
    let exe = dir.join("klipno.exe");
    let k = UNINSTALL_KEY;
    reg_set_str(k, "DisplayName", "Klipno")?;
    reg_set_str(k, "DisplayVersion", VERSION)?;
    reg_set_str(k, "Publisher", "Klipno")?;
    reg_set_str(k, "DisplayIcon", &exe.display().to_string())?;
    reg_set_str(k, "InstallLocation", &dir.display().to_string())?;
    reg_set_str(k, "UninstallString", &format!("\"{}\" --uninstall", uninstaller.display()))?;
    reg_set_dword(k, "NoModify", 1)?;
    reg_set_dword(k, "NoRepair", 1)?;
    reg_set_dword(k, "EstimatedSize", (total / 1024) as u32)?;
    // An existing "start with Windows" entry must follow the app if it moved.
    if hkcu(RUN_KEY, "Klipno").is_some() {
        reg_set_str(RUN_KEY, "Klipno", &format!("\"{}\" --minimized", exe.display()))?;
    }

    progress(app, 0.96, "Creating shortcuts…");
    // shortcut: shortcuts go through WScript.Shell in PowerShell (no COM code here); fine for two links.
    let mut ps = format!(
        "$w = New-Object -ComObject WScript.Shell; function L($p) {{ $s = $w.CreateShortcut($p); $s.TargetPath = {exe}; $s.WorkingDirectory = {dir}; $s.IconLocation = {exe} + ',0'; $s.Save() }}; ",
        exe = ps_quote(&exe),
        dir = ps_quote(dir)
    );
    if start_menu {
        ps += "L (Join-Path ([Environment]::GetFolderPath('Programs')) 'Klipno.lnk'); ";
    }
    if desktop {
        ps += "L (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Klipno.lnk'); ";
    }
    if start_menu || desktop {
        powershell(&ps)?;
    }

    progress(app, 1.0, "Done");
    Ok(dir.to_path_buf())
}

#[tauri::command]
fn launch(app: AppHandle, dir: String) {
    let exe = PathBuf::from(dir).join("klipno.exe");
    log(&format!("starting {}", exe.display()));
    let _ = Command::new(&exe).current_dir(exe.parent().unwrap_or(Path::new("."))).creation_flags(DETACHED_PROCESS).spawn();
    app.exit(0);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Uninstalled {
    clips_dir: Option<String>,
}

#[tauri::command]
async fn uninstall(app: AppHandle, remove_settings: bool) -> Result<Uninstalled, String> {
    tauri::async_runtime::spawn_blocking(move || do_uninstall(&app, remove_settings)).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

fn do_uninstall(app: &AppHandle, remove_settings: bool) -> io::Result<Uninstalled> {
    // The folder this uninstaller lives in (falling back to the registered one).
    let dir = std::env::current_exe()?
        .parent()
        .map(Path::to_path_buf)
        .filter(|d| d.join("klipno.exe").is_file())
        .or_else(installed_dir)
        .ok_or_else(|| io::Error::other("Couldn't find where Klipno is installed"))?;

    progress(app, 0.1, "Closing Klipno…");
    stop_klipno();

    let settings_dir = PathBuf::from(std::env::var_os("APPDATA").unwrap_or_default()).join("com.klipno.app");
    let clips_dir = std::fs::read_to_string(settings_dir.join("settings.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v["clipsDir"].as_str().map(String::from));

    progress(app, 0.3, "Removing files…");
    // Only what we installed: never a recursive delete of the folder, which the user chose.
    for name in payload_names()? {
        let _ = std::fs::remove_file(dir.join(name.replace('/', "\\")));
    }
    let _ = std::fs::remove_dir(dir.join("bin"));

    progress(app, 0.6, "Removing shortcuts…");
    let _ = powershell(
        "Remove-Item (Join-Path ([Environment]::GetFolderPath('Programs')) 'Klipno.lnk'), (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Klipno.lnk') -ErrorAction SilentlyContinue",
    );

    progress(app, 0.8, "Unregistering…");
    unsafe {
        use windows_sys::Win32::System::Registry::{RegDeleteKeyValueW, RegDeleteTreeW, HKEY_CURRENT_USER};
        RegDeleteTreeW(HKEY_CURRENT_USER, wide(UNINSTALL_KEY).as_ptr());
        RegDeleteKeyValueW(HKEY_CURRENT_USER, wide(RUN_KEY).as_ptr(), wide("Klipno").as_ptr());
    }

    if remove_settings {
        progress(app, 0.9, "Removing settings…");
        let _ = std::fs::remove_dir_all(&settings_dir);
        // Logs, thumbnails and the replay buffer cache.
        let _ = std::fs::remove_dir_all(local_appdata().join("com.klipno.app"));
    }

    *UNINSTALL_DIR.lock().unwrap() = Some(dir);
    UNINSTALLED.store(true, Ordering::SeqCst);
    progress(app, 1.0, "Done");
    Ok(Uninstalled { clips_dir })
}

#[tauri::command]
fn quit(app: AppHandle) {
    app.exit(0);
}

// ---------------------------------------------------------------- WebView2

/// The setup UI (and Klipno) need Microsoft Edge WebView2. Windows 11 has it; some Windows 10
/// PCs don't. Offers to install it before opening any window.
fn ensure_webview2() -> bool {
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    const GUID: &str = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    let has = |root, key: String| reg_get_str(root, &key, "pv").is_some_and(|v| !v.is_empty() && v != "0.0.0.0");
    if has(HKEY_LOCAL_MACHINE, format!(r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{GUID}"))
        || has(HKEY_LOCAL_MACHINE, format!(r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{GUID}"))
        || has(HKEY_CURRENT_USER, format!(r"Software\Microsoft\EdgeUpdate\Clients\{GUID}"))
    {
        return true;
    }
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDOK, MB_ICONINFORMATION, MB_OKCANCEL};
    let ask = unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            wide("Klipno needs Microsoft Edge WebView2, which isn't on this PC yet.\n\nClick OK to download and install it (about 2 MB, from Microsoft). Setup continues when it's done.").as_ptr(),
            wide("Klipno Setup").as_ptr(),
            MB_OKCANCEL | MB_ICONINFORMATION,
        )
    };
    if ask != IDOK {
        return false;
    }
    let tmp = std::env::temp_dir().join("MicrosoftEdgeWebview2Setup.exe");
    let ok = powershell(&format!(
        "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile {}",
        ps_quote(&tmp)
    ))
    .is_ok()
        && Command::new(&tmp).args(["/silent", "/install"]).status().is_ok_and(|s| s.success());
    if !ok {
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                wide("WebView2 couldn't be installed. Check your internet connection and run Klipno Setup again.").as_ptr(),
                wide("Klipno Setup").as_ptr(),
                0x10,
            );
        }
    }
    ok
}

fn main() {
    if !ensure_webview2() {
        return;
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![info, pick_dir, install, launch, uninstall, quit])
        .setup(|app| {
            // Keep WebView2's profile out of the user's AppData so setup leaves nothing behind.
            tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
                .title(if uninstall_mode() { "Uninstall Klipno" } else { "Klipno Setup" })
                .inner_size(640.0, 460.0)
                .resizable(false)
                .maximizable(false)
                .decorations(false)
                .center()
                .data_directory(std::env::temp_dir().join("klipno-setup-webview"))
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("setup failed to start")
        .run(|_, event| {
            if let tauri::RunEvent::Exit = event {
                // The uninstaller can't delete itself while running: a detached cmd finishes the job.
                if UNINSTALLED.load(Ordering::SeqCst) {
                    if let Some(dir) = UNINSTALL_DIR.lock().unwrap().clone() {
                        let script = format!(
                            "ping 127.0.0.1 -n 3 >nul & del /f /q \"{0}\\uninstall.exe\" & rmdir \"{0}\"",
                            dir.display()
                        );
                        let _ = Command::new("cmd").args(["/c", &script]).creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS).spawn();
                    }
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every packed file decompresses to exactly the file it was built from.
    #[test]
    fn payload_matches_sources() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("src-tauri");
        let (mut d, total, count) = open_payload().unwrap();
        let mut sum = 0;
        for _ in 0..count {
            let e = next_entry(&mut d).unwrap();
            let mut data = Vec::new();
            (&mut d).take(e.size).read_to_end(&mut data).unwrap();
            let from = match e.name.strip_prefix("bin/") {
                Some(n) => src.join("ffmpeg").join(n),
                None => src.join("target").join("release").join(&e.name),
            };
            assert!(data == std::fs::read(&from).unwrap(), "{} differs", e.name);
            sum += e.size;
        }
        assert_eq!(sum, total);
        assert!(payload_names().unwrap().contains(&"bin/ffmpeg.exe".to_string()));
        assert_eq!(normalize_dir(r"D:\Apps"), PathBuf::from(r"D:\Apps\Klipno"));
        assert_eq!(normalize_dir(r"D:\Apps\klipno"), PathBuf::from(r"D:\Apps\klipno"));
    }
}
