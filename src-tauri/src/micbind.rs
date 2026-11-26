//! Mic keybinds: push-to-talk (mic records while a bind is held) or toggle (each press flips it).
//!
//! Polls key state instead of registering hotkeys, so the keys still reach Discord, OBS and
//! the game: players reuse the bind they already press in those apps.

use std::sync::atomic::Ordering;
use std::time::Duration;
use tauri::AppHandle;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;

/// A `KeyboardEvent.code` (or Ctrl/Alt/Shift/Super/MouseN) -> Windows virtual-key code.
fn vk(code: &str) -> Option<i32> {
    let b = code.as_bytes();
    let n = |p: &str| code.strip_prefix(p).and_then(|r| r.parse::<i32>().ok());
    Some(match code {
        _ if code.len() == 4 && code.starts_with("Key") && b[3].is_ascii_uppercase() => b[3] as i32,
        _ if code.len() == 6 && code.starts_with("Digit") && b[5].is_ascii_digit() => b[5] as i32,
        _ if code.starts_with('F') && n("F").is_some_and(|f| (1..=24).contains(&f)) => 0x6F + n("F")?,
        _ if code.len() == 7 && code.starts_with("Numpad") && b[6].is_ascii_digit() => 0x60 + (b[6] - b'0') as i32,
        "Ctrl" => 0x11, "Alt" => 0x12, "Shift" => 0x10, "Super" => 0x5B,
        "ControlLeft" => 0xA2, "ControlRight" => 0xA3, "ShiftLeft" => 0xA0, "ShiftRight" => 0xA1,
        "AltLeft" => 0xA4, "AltRight" => 0xA5, "MetaLeft" => 0x5B, "MetaRight" => 0x5C,
        "Mouse2" => 0x04, "Mouse4" => 0x05, "Mouse5" => 0x06,
        "Space" => 0x20, "CapsLock" => 0x14, "Tab" => 0x09, "Enter" | "NumpadEnter" => 0x0D, "Backspace" => 0x08,
        "Backquote" => 0xC0, "Minus" => 0xBD, "Equal" => 0xBB, "BracketLeft" => 0xDB, "BracketRight" => 0xDD,
        "Backslash" => 0xDC, "Semicolon" => 0xBA, "Quote" => 0xDE, "Comma" => 0xBC, "Period" => 0xBE, "Slash" => 0xBF,
        "Insert" => 0x2D, "Delete" => 0x2E, "Home" => 0x24, "End" => 0x23, "PageUp" => 0x21, "PageDown" => 0x22,
        "ArrowLeft" => 0x25, "ArrowUp" => 0x26, "ArrowRight" => 0x27, "ArrowDown" => 0x28,
        "Pause" => 0x13, "ScrollLock" => 0x91, "NumLock" => 0x90,
        "NumpadAdd" => 0x6B, "NumpadSubtract" => 0x6D, "NumpadMultiply" => 0x6A, "NumpadDivide" => 0x6F, "NumpadDecimal" => 0x6E,
        _ => return None,
    })
}

/// "Ctrl+KeyV" -> its virtual keys; None if any part is unknown.
fn parse(bind: &str) -> Option<Vec<i32>> {
    bind.split('+').map(vk).collect()
}

fn down(vk: i32) -> bool {
    unsafe { GetAsyncKeyState(vk) as u16 & 0x8000 != 0 }
}

/// Is any of the binds fully held right now?
pub fn held(binds: &[String]) -> bool {
    binds.iter().filter_map(|b| parse(b)).any(|keys| keys.iter().all(|&k| down(k)))
}

/// Turns "is a bind held" into "is the mic open", for one mode ("push" or "toggle"; anything
/// else keeps the mic open). Call `step` on every poll; a press is a rising edge of `held`.
#[derive(Debug, Clone)]
pub struct BindGate {
    mode: String,
    was_held: bool,
    open: bool,
}

impl BindGate {
    pub fn new(mode: &str) -> Self {
        Self { mode: mode.into(), was_held: false, open: true }
    }

    /// Returns whether the mic is open, and whether this poll was a press that flipped it.
    pub fn step(&mut self, held: bool) -> (bool, bool) {
        let mut flipped = false;
        match self.mode.as_str() {
            "push" => self.open = held,
            "toggle" => {
                if held && !self.was_held {
                    self.open = !self.open;
                    flipped = true;
                }
            }
            _ => self.open = true,
        }
        self.was_held = held;
        (self.open, flipped)
    }
}

pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || {
        let mut gate = BindGate::new("always");
        let mut last = (String::new(), Vec::new());
        loop {
            let (mode, binds) = {
                let st = crate::state(&app);
                let s = st.settings.lock().unwrap();
                (if s.mic_enabled { s.mic_mode.clone() } else { String::new() }, s.mic_binds.clone())
            };
            let open_flag = crate::state(&app).recorder.lock().unwrap().mic_bind_open.clone();
            if (&mode, &binds) != (&last.0, &last.1) {
                klog!("[mic] mode \"{mode}\" binds {binds:?}");
                gate = BindGate::new(&mode); // a mode or key change starts with the mic on
                last = (mode.clone(), binds.clone());
            }
            let (open, flipped) = gate.step(held(&binds));
            open_flag.store(open, Ordering::Relaxed);
            if flipped {
                klog!("[mic] toggled {}", if open { "on" } else { "off" });
                let (kind, title) = if open { ("mic-on", "Mic on") } else { ("mic-off", "Mic muted") };
                crate::overlay(&app, kind, title.into(), "Your clips record your microphone only while it's on".into(), None);
            }
            std::thread::sleep(Duration::from_millis(if mode == "push" || mode == "toggle" { 10 } else { 250 }));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_binds() {
        assert_eq!(parse("Ctrl+Shift+KeyM"), Some(vec![0x11, 0x10, 0x4D]));
        assert_eq!(parse("Mouse4"), Some(vec![0x05]));
        assert_eq!(parse("F13"), Some(vec![0x7C]));
        assert_eq!(parse("Digit7"), Some(vec![0x37]));
        assert_eq!(parse("Numpad3"), Some(vec![0x63]));
        assert_eq!(parse("ControlLeft"), Some(vec![0xA2]));
        assert_eq!(parse("Ctrl+Nope"), None);
        assert_eq!(parse("F99"), None);
    }

    #[test]
    fn push_opens_only_while_held() {
        let mut g = BindGate::new("push");
        assert_eq!(g.step(false), (false, false));
        assert_eq!(g.step(true), (true, false));
        assert_eq!(g.step(true), (true, false));
        assert_eq!(g.step(false), (false, false));
    }

    #[test]
    fn toggle_flips_once_per_press() {
        let mut g = BindGate::new("toggle");
        assert_eq!(g.step(false), (true, false));
        assert_eq!(g.step(true), (false, true), "press mutes");
        assert_eq!(g.step(true), (false, false), "holding doesn't flip again");
        assert_eq!(g.step(false), (false, false));
        assert_eq!(g.step(true), (true, true), "next press unmutes");
    }

    #[test]
    fn always_keeps_the_mic_open() {
        let mut g = BindGate::new("always");
        assert_eq!(g.step(true), (true, false));
        assert_eq!(g.step(false), (true, false));
    }
}
