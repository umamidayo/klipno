//! Small Win32 helpers: foreground window inspection, process liveness,
//! DXGI output enumeration and the click-through overlay window.

use std::path::Path;
use windows_sys::Win32::Foundation::{CloseHandle, HWND, RECT, STILL_ACTIVE};
use windows_sys::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

#[derive(Debug, Clone)]
pub struct Foreground {
    pub hwnd: isize,
    pub pid: u32,
    pub exe_path: String,
    /// Lower-case file name, e.g. "valorant-win64-shipping.exe".
    pub exe: String,
    pub title: String,
    /// The window exactly covers its monitor (exclusive or borderless fullscreen).
    pub fullscreen: bool,
    pub monitor: isize,
    /// Window class, e.g. "Chrome_WidgetWin_1" for every Chromium/Electron app.
    pub class: String,
}

pub fn foreground() -> Option<Foreground> {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() || IsIconic(hwnd) != 0 {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 || pid == std::process::id() {
            return None;
        }
        let exe_path = process_path(pid)?;
        let exe = Path::new(&exe_path).file_name()?.to_string_lossy().to_lowercase();

        let mut buf = [0u16; 256];
        let n = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        let title = String::from_utf16_lossy(&buf[..n.max(0) as usize]).trim().to_string();

        let mut cls = [0u16; 64];
        let n = GetClassNameW(hwnd, cls.as_mut_ptr(), cls.len() as i32);
        let class = String::from_utf16_lossy(&cls[..n.max(0) as usize]);
        let is_shell = matches!(class.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd");
        // Tray apps and overlays often own invisible monitor-sized tool / click-through windows.
        let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        let helper = ex & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT) != 0;

        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let mut fullscreen = false;
        if let Some(m) = monitor_rect(monitor as isize) {
            let mut r: RECT = std::mem::zeroed();
            if GetWindowRect(hwnd, &mut r) != 0 {
                fullscreen = !is_shell && !helper && r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom;
            }
        }
        Some(Foreground { hwnd: hwnd as isize, pid, exe_path, exe, title, fullscreen, monitor: monitor as isize, class })
    }
}

fn process_path(pid: u32) -> Option<String> {
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return None;
        }
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len);
        CloseHandle(h);
        (ok != 0).then(|| String::from_utf16_lossy(&buf[..len as usize]))
    }
}

/// The process's main window: its largest visible, unowned top-level window.
/// Used to follow a game whose window gets recreated (e.g. after changing video settings).
pub fn main_window(pid: u32) -> Option<isize> {
    struct Search {
        pid: u32,
        best: Option<(i64, isize)>,
    }
    unsafe extern "system" fn visit(hwnd: HWND, lparam: isize) -> windows_sys::core::BOOL {
        unsafe {
            let s = &mut *(lparam as *mut Search);
            let mut wpid = 0u32;
            GetWindowThreadProcessId(hwnd, &mut wpid);
            if wpid == s.pid && IsWindowVisible(hwnd) != 0 && GetWindow(hwnd, GW_OWNER).is_null() {
                let mut r: RECT = std::mem::zeroed();
                if GetWindowRect(hwnd, &mut r) != 0 {
                    let area = (r.right - r.left) as i64 * (r.bottom - r.top) as i64;
                    if area > 0 && s.best.is_none_or(|(a, _)| area > a) {
                        s.best = Some((area, hwnd as isize));
                    }
                }
            }
            1
        }
    }
    let mut search = Search { pid, best: None };
    unsafe {
        EnumWindows(Some(visit), &mut search as *mut Search as isize);
    }
    search.best.map(|(_, h)| h)
}

/// Processes that have a visible, titled, top-level app window: (pid, exe path, title of the
/// largest such window). What a user sees on the taskbar, so it's what they'd pick a game from.
pub fn windowed_apps() -> Vec<(u32, String, String)> {
    unsafe extern "system" fn visit(hwnd: HWND, lparam: isize) -> windows_sys::core::BOOL {
        unsafe {
            let found = &mut *(lparam as *mut std::collections::HashMap<u32, (i64, String)>);
            let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            // Cloaked = "visible" but hidden by Windows (suspended Store apps, other desktops).
            let mut cloaked = 0u32;
            let _ = windows_sys::Win32::Graphics::Dwm::DwmGetWindowAttribute(
                hwnd,
                windows_sys::Win32::Graphics::Dwm::DWMWA_CLOAKED as u32,
                &mut cloaked as *mut u32 as *mut _,
                4,
            );
            if IsWindowVisible(hwnd) == 0 || cloaked != 0 || !GetWindow(hwnd, GW_OWNER).is_null() || ex & WS_EX_TOOLWINDOW != 0 {
                return 1;
            }
            let mut buf = [0u16; 256];
            let n = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            let title = String::from_utf16_lossy(&buf[..n.max(0) as usize]).trim().to_string();
            let mut r: RECT = std::mem::zeroed();
            if title.is_empty() || GetWindowRect(hwnd, &mut r) == 0 {
                return 1;
            }
            let area = (r.right - r.left) as i64 * (r.bottom - r.top) as i64;
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if area > 0 && found.get(&pid).is_none_or(|(a, _)| area > *a) {
                found.insert(pid, (area, title));
            }
            1
        }
    }
    let mut found = std::collections::HashMap::<u32, (i64, String)>::new();
    unsafe {
        EnumWindows(Some(visit), &mut found as *mut _ as isize);
    }
    found.into_iter().filter_map(|(pid, (_, title))| Some((pid, process_path(pid)?, title))).collect()
}

/// Running processes whose (lower-case) exe name is in `exes`: (pid, exe).
pub fn find_processes(exes: &[String]) -> Vec<(u32, String)> {
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::*;
    let mut found = Vec::new();
    if exes.is_empty() {
        return found;
    }
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return found;
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snap, &mut e);
        while ok != 0 {
            let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
            let name = String::from_utf16_lossy(&e.szExeFile[..len]).to_lowercase();
            if exes.iter().any(|x| *x == name) {
                found.push((e.th32ProcessID, name));
            }
            ok = Process32NextW(snap, &mut e);
        }
        CloseHandle(snap);
    }
    found
}

/// HMONITOR of the monitor a window is (mostly) on.
pub fn monitor_of(hwnd: isize) -> isize {
    unsafe { MonitorFromWindow(hwnd as HWND, MONITOR_DEFAULTTONEAREST) as isize }
}

/// Puts Klipno in a job object that ends every child process (the FFmpeg recorders) when
/// Klipno exits, however it exits: quit, crash, Task Manager, or an update replacing the exe.
/// Children inherit the job automatically (unless started with CREATE_BREAKAWAY_FROM_JOB).
/// The handle is intentionally kept open until exit.
pub fn kill_children_on_exit() -> bool {
    use windows_sys::Win32::System::JobObjects::*;
    use windows_sys::Win32::System::Threading::GetCurrentProcess;
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return false;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        // BREAKAWAY_OK: the update installer is started outside the job (see
        // `updates::spawn_detached`) so it survives Klipno closing for the update.
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
        let ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) != 0
            && AssignProcessToJobObject(job, GetCurrentProcess()) != 0;
        ok
    }
}

/// Process owning the foreground window.
pub fn foreground_pid() -> Option<u32> {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        (pid != 0).then_some(pid)
    }
}

pub fn is_minimized(hwnd: isize) -> bool {
    unsafe { IsIconic(hwnd as HWND) != 0 }
}

/// Where a window's content (client area) sits, as a `ddagrab` capture region:
/// (output index, x, y, width, height relative to that output, covers the whole output).
/// None while minimized / zero-sized.
pub fn window_region(hwnd: isize) -> Option<(u32, i32, i32, u32, u32, bool)> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
    unsafe {
        let h = hwnd as HWND;
        if IsIconic(h) != 0 {
            return None;
        }
        let mut rc: RECT = std::mem::zeroed();
        if GetClientRect(h, &mut rc) == 0 {
            return None;
        }
        let mut tl = POINT { x: 0, y: 0 };
        ClientToScreen(h, &mut tl);
        let (l, t, r, b) = (tl.x, tl.y, tl.x + rc.right, tl.y + rc.bottom);
        let (cx, cy) = ((l + r) / 2, (t + b) / 2);
        let o = outputs()
            .into_iter()
            .find(|o| cx >= o.x && cx < o.x + o.width as i32 && cy >= o.y && cy < o.y + o.height as i32)?;
        // Clamp to the output and round to even sizes for the encoder.
        let x0 = l.max(o.x) - o.x;
        let y0 = t.max(o.y) - o.y;
        let x1 = r.min(o.x + o.width as i32) - o.x;
        let y1 = b.min(o.y + o.height as i32) - o.y;
        let (w, hgt) = (((x1 - x0).max(0) as u32) & !1, ((y1 - y0).max(0) as u32) & !1);
        if w < 64 || hgt < 64 {
            return None;
        }
        let full = x0 == 0 && y0 == 0 && w >= o.width - 1 && hgt >= o.height - 1;
        Some((o.index, x0, y0, w, hgt, full))
    }
}

/// Adds/removes Klipno from the per-user "Run" key so it starts with Windows (in the tray).
pub fn set_run_at_startup(enabled: bool) -> anyhow::Result<()> {
    use windows_sys::Win32::System::Registry::{RegDeleteKeyValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};
    let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let key = wide(r"Software\Microsoft\Windows\CurrentVersion\Run");
    let name = wide("Klipno");
    unsafe {
        if enabled {
            let exe = std::env::current_exe()?;
            let cmd = wide(&format!("\"{}\" --minimized", exe.display()));
            let rc = RegSetKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), REG_SZ, cmd.as_ptr().cast(), (cmd.len() * 2) as u32);
            if rc != 0 {
                anyhow::bail!("couldn't update the startup entry (error {rc})");
            }
        } else {
            // Missing value is fine.
            RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr());
        }
    }
    Ok(())
}

/// Windows build number (e.g. 19045 = Windows 10 22H2, 22000+ = Windows 11).
pub fn windows_build() -> u32 {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};
    let key: Vec<u16> = "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\0".encode_utf16().collect();
    let val: Vec<u16> = "CurrentBuildNumber\0".encode_utf16().collect();
    let mut buf = [0u16; 32];
    let mut size = (buf.len() * 2) as u32;
    let rc = unsafe {
        RegGetValueW(HKEY_LOCAL_MACHINE, key.as_ptr(), val.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut size)
    };
    if rc != 0 {
        return 0;
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len]).trim().parse().unwrap_or(0)
}

/// Windows Graphics Capture can hide its yellow "being captured" border only on Windows 11.
pub fn borderless_window_capture() -> bool {
    static BUILD: std::sync::OnceLock<u32> = std::sync::OnceLock::new();
    *BUILD.get_or_init(windows_build) >= 22000
}

/// Still a real, visible window (minimized counts as alive).
pub fn window_alive(hwnd: isize) -> bool {
    unsafe { IsWindow(hwnd as HWND) != 0 && IsWindowVisible(hwnd as HWND) != 0 }
}

pub fn process_alive(pid: u32) -> bool {
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return false;
        }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(h, &mut code);
        CloseHandle(h);
        ok != 0 && code == STILL_ACTIVE as u32
    }
}

pub fn monitor_rect(monitor: isize) -> Option<RECT> {
    unsafe {
        let mut mi: MONITORINFO = std::mem::zeroed();
        mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        (GetMonitorInfoW(monitor as _, &mut mi) != 0).then_some(mi.rcMonitor)
    }
}

/// A display as FFmpeg's `ddagrab` numbers it (outputs of the default adapter).
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Output {
    pub index: u32,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub primary: bool,
    #[serde(skip)]
    pub monitor: isize,
}

pub fn outputs() -> Vec<Output> {
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1};
    let mut out = Vec::new();
    unsafe {
        let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else { return out };
        let Ok(adapter) = factory.EnumAdapters1(0) else { return out };
        let mut i = 0;
        while let Ok(o) = adapter.EnumOutputs(i) {
            if let Ok(d) = o.GetDesc() {
                let r = d.DesktopCoordinates;
                let len = d.DeviceName.iter().position(|&c| c == 0).unwrap_or(d.DeviceName.len());
                out.push(Output {
                    index: i,
                    name: String::from_utf16_lossy(&d.DeviceName[..len]).trim_start_matches(r"\\.\").to_string(),
                    x: r.left,
                    y: r.top,
                    width: (r.right - r.left) as u32,
                    height: (r.bottom - r.top) as u32,
                    primary: r.left == 0 && r.top == 0,
                    monitor: d.Monitor.0 as isize,
                });
            }
            i += 1;
        }
    }
    out
}

/// The `ddagrab` output index showing `monitor`, if it's on the default adapter.
pub fn output_for_monitor(monitor: isize) -> Option<u32> {
    outputs().into_iter().find(|o| o.monitor == monitor).map(|o| o.index)
}

/// Best-effort name of the app in the foreground, used to name and group desktop clips.
pub fn foreground_app_name() -> Option<String> {
    const GENERIC: [&str; 6] = ["explorer.exe", "klipno.exe", "searchhost.exe", "startmenuexperiencehost.exe", "shellexperiencehost.exe", "applicationframehost.exe"];
    let fg = foreground()?;
    if GENERIC.contains(&fg.exe.as_str()) {
        return Some("Desktop".into());
    }
    // "Page title - Google Chrome" -> "Google Chrome"; game titles rarely contain " - ".
    let title = fg.title.rsplit(" - ").next().unwrap_or("").trim().to_string();
    let name = if title.is_empty() { Path::new(&fg.exe).file_stem()?.to_string_lossy().into_owned() } else { title };
    let clean = crate::clips::sanitize_name(&name);
    (!clean.is_empty()).then_some(clean)
}

// ---------------------------------------------------------------- overlay window

/// Makes a window a non-activating tool window that screen capture can't see (so the
/// "recording" / "clip saved" toast never ends up in a clip).
///
/// Must run BEFORE the window is made click-through: `SetWindowDisplayAffinity` fails
/// (ERROR_NOT_ENOUGH_MEMORY) on WS_EX_LAYERED windows, but an exclusion set first survives
/// becoming layered (verified: excluded-then-layered window = 0 captured pixels).
pub fn prepare_overlay(hwnd: isize) -> bool {
    unsafe {
        let h = hwnd as HWND;
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
        SetWindowLongPtrW(h, GWL_EXSTYLE, ex | (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST) as isize);
        // Debug escape hatch so the overlay can be screenshotted during development.
        if std::env::var_os("KLIPNO_OVERLAY_CAPTURABLE").is_some() {
            return true;
        }
        SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE) != 0
    }
}

/// Whether the overlay is currently hidden from capture.
pub fn excluded_from_capture(hwnd: isize) -> bool {
    let mut a = 0u32;
    unsafe { GetWindowDisplayAffinity(hwnd as HWND, &mut a) != 0 && a == WDA_EXCLUDEFROMCAPTURE }
}

/// Shows the overlay in the top-right corner of `monitor` without stealing focus from the game.
pub fn show_overlay(hwnd: isize, monitor: Option<isize>) {
    unsafe {
        let h = hwnd as HWND;
        let mon = monitor.unwrap_or_else(|| MonitorFromWindow(GetForegroundWindow(), MONITOR_DEFAULTTONEAREST) as isize);
        let mut w: RECT = std::mem::zeroed();
        GetWindowRect(h, &mut w);
        if let Some(m) = monitor_rect(mon) {
            let width = w.right - w.left;
            let margin = 24;
            SetWindowPos(h, HWND_TOPMOST, m.right - width - margin, m.top + margin, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE);
        }
        ShowWindow(h, SW_SHOWNOACTIVATE);
        SetWindowPos(h, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE);
    }
}

pub fn hide_window(hwnd: isize) {
    unsafe {
        ShowWindow(hwnd as HWND, SW_HIDE);
    }
}


#[cfg(test)]
mod tests {
    /// Which window styles can be excluded from screen capture?
    /// Run with: cargo test affinity_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn affinity_probe() {
        use windows_sys::Win32::Foundation::GetLastError;
        use windows_sys::Win32::UI::WindowsAndMessaging::*;
        let class: Vec<u16> = "STATIC ".encode_utf16().collect();
        let combos: [(&str, u32); 4] = [
            ("plain topmost", WS_EX_TOPMOST | WS_EX_TOOLWINDOW),
            ("+ NOREDIRECTIONBITMAP", WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOREDIRECTIONBITMAP),
            ("+ LAYERED|TRANSPARENT", WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_TRANSPARENT),
            ("tauri overlay (all)", WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOREDIRECTIONBITMAP | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE),
        ];
        for (name, ex) in combos {
            unsafe {
                let h = CreateWindowExW(ex, class.as_ptr(), std::ptr::null(), WS_POPUP, 0, 0, 100, 100, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null());
                let ok = SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE);
                let err = GetLastError();
                let mut cur = 0u32;
                GetWindowDisplayAffinity(h, &mut cur);
                println!("{name:28} set={ok} err={err} affinity_now={cur:#x}");
                DestroyWindow(h);
            }
        }
        // Order trick: exclude first, then become layered + click-through.
        unsafe {
            let ex = WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOREDIRECTIONBITMAP | WS_EX_NOACTIVATE;
            let h = CreateWindowExW(ex, class.as_ptr(), std::ptr::null(), WS_POPUP, 0, 0, 100, 100, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null());
            let ok = SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE);
            let cur_ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
            SetWindowLongPtrW(h, GWL_EXSTYLE, cur_ex | (WS_EX_LAYERED | WS_EX_TRANSPARENT) as isize);
            let mut cur = 0u32;
            GetWindowDisplayAffinity(h, &mut cur);
            let ex_now = GetWindowLongPtrW(h, GWL_EXSTYLE) as u32;
            println!("exclude-then-layer: set={ok} affinity_after_layering={cur:#x} layered={}", ex_now & WS_EX_LAYERED != 0);
            DestroyWindow(h);
        }
    }

    /// Writes then removes the HKCU Run entry. Run with: cargo test startup_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn startup_probe() {
        let query = || {
            let o = std::process::Command::new("reg")
                .args(["query", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/v", "Klipno"])
                .output()
                .unwrap();
            String::from_utf8_lossy(&o.stdout).lines().find(|l| l.contains("Klipno")).map(|l| l.trim().to_string())
        };
        super::set_run_at_startup(true).unwrap();
        let on = query();
        super::set_run_at_startup(false).unwrap();
        let off = query();
        println!("ENABLED: {on:?}\nDISABLED: {off:?}");
        assert!(on.is_some_and(|l| l.contains("--minimized")));
        assert!(off.is_none());
    }
}

#[cfg(test)]
mod apps_probe {
    /// Lists what "Add game" would offer right now. Run with:
    /// cargo test windowed_apps_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn windowed_apps_probe() {
        let apps = super::windowed_apps();
        for (pid, path, title) in &apps {
            println!("{pid:>6}  {title}  ({path})");
        }
        assert!(!apps.is_empty());
    }
}
