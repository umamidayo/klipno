//! Input activity (APM) for finding highlights: when keys, mouse buttons and the wheel are used.
//! Only press times are kept, never which key, and only for as long as a replay can reach.
//!
//! Read with Raw Input: Windows hands every press to a hidden window as it happens, without
//! hooking or delaying input, even while a game has focus.
//!
//! Saved clips carry it as the MP4 tag `klipno_input`: press counts per `BIN` seconds, the last
//! bin ending at the clip's end (so it lines up without knowing where the clip's first frame fell).

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use windows_sys::Win32::UI::Input::{
    GetRawInputData, RegisterRawInputDevices, HRAWINPUT, RAWINPUT, RAWINPUTDEVICE, RAWINPUTHEADER, RIDEV_INPUTSINK, RIDEV_REMOVE, RID_INPUT,
    RIM_TYPEKEYBOARD, RIM_TYPEMOUSE,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DispatchMessageW, GetMessageW, SetTimer, HWND_MESSAGE, MSG, WM_INPUT, WM_TIMER};

pub const BIN: f64 = 0.5;
pub const TAG: &str = "klipno_input";
/// Longest replay (600 s) plus slack.
const KEEP_SECS: f64 = 660.0;

static PRESSES: Mutex<VecDeque<f64>> = Mutex::new(VecDeque::new());

pub fn unix_secs(t: SystemTime) -> f64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

/// Listens only while the replay buffer runs: raw mouse input includes every movement, so it
/// isn't left on when there's nothing to save.
pub fn spawn(app: tauri::AppHandle) {
    // try_lock: never wait on the recorder (it can be busy starting or stopping).
    start(move || crate::state(&app).recorder.try_lock().ok().map(|r| r.is_running_now()));
}

/// Runs the Raw Input thread. `active` is asked every half second (None = can't tell right now).
fn start(active: impl Fn() -> Option<bool> + Send + 'static) {
    std::thread::spawn(move || unsafe {
        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        let hwnd = CreateWindowExW(0, class.as_ptr(), std::ptr::null(), 0, 0, 0, 0, 0, HWND_MESSAGE, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null());
        if hwnd.is_null() {
            crate::klog!("[activity] couldn't create the input window");
            return;
        }
        SetTimer(std::ptr::null_mut(), 0, 500, None);
        let (mut on, mut counter) = (false, Counter::default());
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
            match msg.message {
                WM_TIMER => {
                    if let Some(want) = active().filter(|&w| w != on) {
                        // Keyboard (usage 6) and mouse (2). A process gets one registration per
                        // device type, so this takes over tao's own (focused-only, unused by Tauri).
                        let flags = if want { RIDEV_INPUTSINK } else { RIDEV_REMOVE };
                        let target = if want { hwnd } else { std::ptr::null_mut() };
                        let devs = [2u16, 6].map(|usage| RAWINPUTDEVICE { usUsagePage: 1, usUsage: usage, dwFlags: flags, hwndTarget: target });
                        if RegisterRawInputDevices(devs.as_ptr(), 2, size_of::<RAWINPUTDEVICE>() as u32) != 0 {
                            on = want;
                            counter = Counter::default();
                        } else {
                            crate::klog!("[activity] couldn't {} raw input", if want { "register" } else { "remove" });
                        }
                    }
                }
                WM_INPUT => {
                    let mut raw: RAWINPUT = std::mem::zeroed();
                    let mut size = size_of::<RAWINPUT>() as u32;
                    let got = GetRawInputData(msg.lParam as HRAWINPUT, RID_INPUT, (&mut raw as *mut RAWINPUT).cast(), &mut size, size_of::<RAWINPUTHEADER>() as u32);
                    if got != u32::MAX {
                        let n = match raw.header.dwType {
                            RIM_TYPEKEYBOARD => {
                                let k = raw.data.keyboard;
                                counter.key(k.MakeCode, k.Flags, k.VKey)
                            }
                            RIM_TYPEMOUSE => {
                                let b = raw.data.mouse.Anonymous.Anonymous;
                                counter.mouse(b.usButtonFlags, b.usButtonData)
                            }
                            _ => 0,
                        };
                        if n > 0 {
                            log(n);
                        }
                    }
                }
                _ => {}
            }
            DispatchMessageW(&msg); // lets Windows free the raw input buffer
        }
    });
}

fn log(n: usize) {
    let now = unix_secs(SystemTime::now());
    let mut p = PRESSES.lock().unwrap();
    p.extend(std::iter::repeat_n(now, n));
    while p.front().is_some_and(|&t| t < now - KEEP_SECS) {
        p.pop_front();
    }
}

const RI_KEY_BREAK: u16 = 1;
const RI_KEY_E0: u16 = 2;
/// Left, right, middle, 4 and 5 button-down flags.
const MOUSE_DOWNS: u16 = 0x0001 | 0x0004 | 0x0010 | 0x0040 | 0x0100;
/// Vertical and horizontal wheel.
const MOUSE_WHEELS: u16 = 0x0400 | 0x0800;

/// Turns raw key/mouse reports into presses.
struct Counter {
    /// Keys held down, by scan code (+256 when E0-extended; 512 + VK for injected keys with no
    /// scan code), so auto-repeat while a key is held doesn't count again.
    held: [bool; 768],
    /// Wheel travel not yet adding up to a notch (high-resolution wheels report fractions).
    wheel: i32,
}

impl Default for Counter {
    fn default() -> Self {
        Self { held: [false; 768], wheel: 0 }
    }
}

impl Counter {
    fn key(&mut self, make: u16, flags: u16, vkey: u16) -> usize {
        // VK 0xFF: the extra half of the Pause key's two-part code. E0 + scan 0x2A/0x36: the fake
        // Shift Windows wraps around some extended keys (arrows, Insert, ... with Num Lock on).
        if vkey == 0xFF || (flags & RI_KEY_E0 != 0 && matches!(make, 0x2A | 0x36)) {
            return 0;
        }
        let id = if make == 0 { 512 + (vkey as usize & 0xFF) } else { (make as usize & 0xFF) + if flags & RI_KEY_E0 != 0 { 256 } else { 0 } };
        let down = flags & RI_KEY_BREAK == 0;
        let new = down && !self.held[id];
        self.held[id] = down;
        new as usize
    }

    fn mouse(&mut self, flags: u16, data: u16) -> usize {
        let mut n = (flags & MOUSE_DOWNS).count_ones() as usize;
        if flags & MOUSE_WHEELS != 0 {
            self.wheel += (data as i16 as i32).abs();
            n += (self.wheel / 120) as usize;
            self.wheel %= 120;
        }
        n
    }
}

/// Press counts per `BIN` over `[from, to]` (unix seconds), the last bin ending at `to`.
pub fn counts(from: f64, to: f64) -> Vec<u32> {
    bin(PRESSES.lock().unwrap().iter().copied(), from, to)
}

fn bin(presses: impl Iterator<Item = f64>, from: f64, to: f64) -> Vec<u32> {
    let n = ((to - from) / BIN).ceil().max(0.0) as usize;
    let mut v = vec![0; n];
    for p in presses.filter(|&p| p >= from && p < to) {
        let k = ((to - p) / BIN) as usize;
        if k < n {
            v[n - 1 - k] += 1;
        }
    }
    v
}

/// A clip's tag (see the module docs), if it has one.
pub fn read(tools: &crate::ffmpeg::Tools, path: &std::path::Path) -> Option<String> {
    let o = crate::ffmpeg::command(&tools.ffprobe)
        .args(["-v", "error", "-show_entries", &format!("format_tags={TAG}"), "-of", "csv=p=0"])
        .arg(path)
        .output()
        .ok()?;
    let tag = String::from_utf8_lossy(&o.stdout).trim().trim_matches('"').to_string();
    (!tag.is_empty()).then_some(tag)
}

/// `counts` read back from a clip's tag, resampled to one value per `step` seconds of a clip
/// `duration` long (0 where the tag doesn't reach).
pub fn per_step(tag: &str, duration: f64, step: f64) -> Vec<f32> {
    let bins: Vec<f32> = tag.split(',').filter_map(|x| x.trim().parse().ok()).collect();
    let steps = (duration / step).ceil().max(0.0) as usize;
    (0..steps)
        .map(|i| {
            let k = ((duration - (i as f64 + 0.5) * step) / BIN).floor();
            if k < 0.0 || k as usize >= bins.len() { 0.0 } else { bins[bins.len() - 1 - k as usize] }
        })
        .collect()
}

#[cfg(test)]
pub fn record(t: f64) {
    PRESSES.lock().unwrap().push_back(t);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_presses_not_repeats() {
        let mut c = Counter::default();
        // A held key auto-repeats (several downs), then is released: one press.
        assert_eq!([c.key(0x1E, 0, 0x41), c.key(0x1E, 0, 0x41), c.key(0x1E, 0, 0x41), c.key(0x1E, RI_KEY_BREAK, 0x41)], [1, 0, 0, 0]);
        assert_eq!(c.key(0x1E, 0, 0x41), 1, "pressed again");
        // Right Ctrl (E0 1D) is its own key, not Left Ctrl (1D).
        assert_eq!([c.key(0x1D, 0, 0xA2), c.key(0x1D, RI_KEY_E0, 0xA3)], [1, 1]);
        // The fake Shift around an arrow key and the Pause key's extra half don't count.
        assert_eq!([c.key(0x2A, RI_KEY_E0, 0x10), c.key(0x48, RI_KEY_E0, 0x26), c.key(0x1D, 4, 0xFF)], [0, 1, 0]);
        // Mouse: left + right down in one report = 2; their ups = 0.
        assert_eq!(c.mouse(0x0001 | 0x0004, 0), 2);
        assert_eq!(c.mouse(0x0002 | 0x0008, 0), 0);
        // Wheel: a notch (120) = 1; two half-notches = 1; a notch down (-120) = 1.
        assert_eq!(c.mouse(0x0400, 120), 1);
        assert_eq!([c.mouse(0x0400, 60), c.mouse(0x0400, 60)], [0, 1]);
        assert_eq!(c.mouse(0x0400, (-120i16) as u16), 1);
    }

    /// Sends 10 taps each of F24 (unused by apps), Left Shift and Left Ctrl through Windows and
    /// checks Raw Input counts every one exactly once.
    /// Run with: cargo test press_count_probe -- --ignored --nocapture
    #[test]
    #[ignore]
    fn press_count_probe() {
        use std::time::Duration;
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
        let key = |vk: u16, up: bool| {
            let mut i: INPUT = unsafe { std::mem::zeroed() };
            i.r#type = INPUT_KEYBOARD;
            i.Anonymous.ki = KEYBDINPUT { wVk: vk, wScan: 0, dwFlags: if up { KEYEVENTF_KEYUP } else { 0 }, time: 0, dwExtraInfo: 0 };
            unsafe { SendInput(1, &i, std::mem::size_of::<INPUT>() as i32) };
        };
        start(|| Some(true));
        std::thread::sleep(Duration::from_millis(800)); // registers on the first timer tick
        let from = unix_secs(SystemTime::now());
        for vk in [VK_F24, VK_LSHIFT, VK_LCONTROL] {
            for _ in 0..10 {
                // 10 ms taps: shorter than the old 25 ms polling could reliably see.
                key(vk, false);
                std::thread::sleep(Duration::from_millis(10));
                key(vk, true);
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        std::thread::sleep(Duration::from_millis(300));
        let n: u32 = counts(from, unix_secs(SystemTime::now())).iter().sum();
        println!("COUNTED {n} of 30 presses");
        assert_eq!(n, 30);
    }

    #[test]
    fn bins_line_up_with_the_clip_end() {
        // Clip 100..102: presses at 100.2, 101.6 and 101.7; 99.0 and 102.0 fall outside.
        let v = bin([99.0, 100.2, 101.6, 101.7, 102.0].into_iter(), 100.0, 102.0);
        assert_eq!(v, vec![1, 0, 0, 2]);
        let tag = v.iter().map(|c| c.to_string()).collect::<Vec<_>>().join(",");
        // Read back onto a 0.5 s grid of a clip that's only 1.5 s long: the end still lines up.
        assert_eq!(per_step(&tag, 1.5, 0.5), vec![0.0, 0.0, 2.0]);
    }
}
