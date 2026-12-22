use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    /// Where finished clips are written.
    pub clips_dir: PathBuf,
    /// Seconds kept in the replay buffer / length of a saved clip.
    pub replay_seconds: u32,
    pub fps: u32,
    /// "games" (record only while a game runs) | "desktop" (always record `monitor`) | "off"
    pub capture_mode: String,
    /// "quality" (the `quality` preset's fixed bitrate, see `ffmpeg::preset_mbps`) | "bitrate" (custom `bitrate_mbps`)
    pub rate_control: String,
    pub bitrate_mbps: u32,
    /// "low" | "medium" | "high" | "ultra"
    pub quality: String,
    /// "h264" | "hevc" | "av1"
    pub codec: String,
    /// "auto" | "nvenc" | "amf" | "qsv" | "x264"
    pub encoder: String,
    /// DXGI output index of the monitor to capture (Desktop mode).
    pub monitor: u32,
    /// Games mode: "window" (only the game's window, via Windows Graphics Capture)
    /// | "monitor" (the whole monitor the game is on).
    pub game_capture: String,
    /// Output height; 0 = native. Non-native goes through a CPU scaler.
    pub output_height: u32,
    pub capture_cursor: bool,
    pub system_audio: bool,
    pub mic_enabled: bool,
    /// Empty string = default input device.
    pub mic_device: String,
    pub mic_volume: f32,
    /// Master switch for the mic effects below (their own values are kept); off = the raw mic.
    pub mic_effects: bool,
    /// Low-cut filter (~80 Hz) for rumble, desk thumps and breath pops.
    pub mic_high_pass: bool,
    /// RNNoise neural noise suppression (fans, keyboard, background).
    pub mic_noise_suppression: bool,
    pub mic_gate: bool,
    pub mic_gate_threshold_db: f32,
    /// "always" | "push" (record the mic only while a bind is held) | "toggle" (each press flips it).
    pub mic_mode: String,
    /// Keys for `mic_mode`, e.g. "Ctrl+KeyV", "Mouse4". Several so one app's bind isn't forced on another.
    pub mic_binds: Vec<String>,
    pub system_volume: f32,
    /// Which output(s) "game audio" records: "" = the Windows default (follows changes),
    /// "*" = all outputs mixed, otherwise a device name.
    pub system_audio_device: String,
    /// Size limit for Klipno's own clips. 0 = none. Clipping stops at the limit, unless
    /// `auto_cleanup` frees room by removing the oldest clips.
    pub storage_limit_gb: f64,
    /// Remove the oldest clips (to the Recycle Bin) to stay under the limit and the max age.
    pub auto_cleanup: bool,
    /// With `auto_cleanup`: remove clips older than this many days. 0 = off.
    pub max_clip_age_days: u32,
    pub hotkey: String,
    pub screenshot_hotkey: String,
    pub area_hotkey: String,
    pub preferred_hotkey: String,
    pub screenshot_mode: String,
    pub screenshot_delay: u32,
    pub screenshot_delay_scope: String,
    pub screenshot_countdown: bool,
    pub remember_area: bool,
    pub screenshot_format: String,
    pub screenshot_height: u32,
    pub screenshot_dir: PathBuf,
    pub screenshot_cursor: bool,
    pub screenshot_sound: bool,
    pub screenshot_sound_kind: String,
    pub screenshot_sound_path: String,
    pub screenshot_sound_volume: f32,
    pub screenshot_copy: bool,
    pub screenshot_after: String,
    /// Show the on-screen "recording" / "clip saved" notification.
    pub show_overlay: bool,
    /// "disk" (rolling segment files) | "memory" (nothing written until a clip is saved).
    pub buffer_location: String,
    /// Keep game and mic as extra audio tracks next to the mixed track.
    pub separate_audio_tracks: bool,
    /// AAC bitrate (kbit/s) for each recorded audio track: 8 / 16 / 32 / 64 / 96 / 128 / 192 / 320
    /// (16 and below are mono at a lower sample rate, see `ffmpeg::aac_args`).
    pub audio_kbps: u32,
    /// Start with Windows (minimized to the tray).
    pub launch_at_startup: bool,
    /// Open to the tray instead of showing the window, even when launched by hand.
    pub start_minimized: bool,
    /// Look for a newer Klipno on GitHub now and then.
    pub auto_update_check: bool,
    pub organize_by_app: bool,
    pub play_sound_on_save: bool,
    /// "chime" | "pop" | "marimba" | "shutter" | "coin" | "custom"
    pub clip_sound: String,
    /// 0..1
    pub clip_sound_volume: f32,
    /// WAV file used when `clip_sound` is "custom".
    pub clip_sound_path: String,
    pub close_to_tray: bool,
    /// Optional explicit path to ffmpeg.exe.
    pub ffmpeg_path: String,
    /// Preset theme id ("klipno", "daylight", …) or "custom:<id>". Applied by the UI only.
    pub theme: String,
    /// Accent override as "#rrggbb"; empty = the theme's own accent.
    pub accent: String,
    pub custom_themes: Vec<CustomTheme>,
    /// The first-run welcome flow has been completed (or skipped).
    pub onboarded: bool,
    /// Newest version whose patch notes the user has seen (Home shows newer ones once).
    pub last_seen_version: String,
    /// Folders whose music and sounds show in the editor's Sounds library.
    pub sound_folders: Vec<PathBuf>,
    /// UI language code ("en", "es", "ja", "ko", "th"); "" = follow Windows. Applied by the UI.
    pub language: String,
    /// Other apps' clip folders shown in the Library where they are: never copied, moved or
    /// cleaned up by Klipno.
    pub linked_folders: Vec<PathBuf>,
}

/// A user-made theme: a name and colour tokens (see `src/lib/theme.ts`).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct CustomTheme {
    pub id: String,
    pub name: String,
    pub colors: std::collections::BTreeMap<String, String>,
}

impl Default for Settings {
    fn default() -> Self {
        let clips_dir = std::env::var_os("USERPROFILE")
            .map(|p| PathBuf::from(p).join("Videos").join("Klipno"))
            .unwrap_or_else(|| PathBuf::from("Klipno"));
        Self {
            clips_dir,
            replay_seconds: 30,
            fps: 60,
            capture_mode: "games".into(),
            rate_control: "quality".into(),
            bitrate_mbps: 30,
            quality: "high".into(),
            codec: "h264".into(),
            encoder: "auto".into(),
            monitor: 0,
            game_capture: "window".into(),
            output_height: 0,
            capture_cursor: true,
            system_audio: true,
            mic_enabled: false,
            mic_device: String::new(),
            mic_volume: 1.0,
            mic_effects: false,
            mic_high_pass: true,
            mic_noise_suppression: true,
            mic_gate: true,
            mic_gate_threshold_db: -45.0,
            mic_mode: "always".into(),
            mic_binds: Vec::new(),
            system_volume: 1.0,
            system_audio_device: String::new(),
            storage_limit_gb: 0.0,
            auto_cleanup: false,
            max_clip_age_days: 0,
            // Alt+F10 is taken by NVIDIA Instant Replay on most GeForce machines.
            hotkey: "Alt+F8".into(),
            screenshot_hotkey: "Alt+F7".into(),
            area_hotkey: "Alt+F6".into(),
            preferred_hotkey: String::new(),
            screenshot_mode: "fullscreen".into(),
            screenshot_delay: 0,
            screenshot_delay_scope: "both".into(),
            screenshot_countdown: true,
            remember_area: false,
            screenshot_format: "png".into(),
            screenshot_height: 0,
            screenshot_dir: PathBuf::new(),
            screenshot_cursor: true,
            screenshot_sound: false,
            screenshot_sound_kind: "shutter".into(),
            screenshot_sound_path: String::new(),
            screenshot_sound_volume: 0.6,
            screenshot_copy: false,
            screenshot_after: "save".into(),
            show_overlay: true,
            buffer_location: "disk".into(),
            separate_audio_tracks: false,
            audio_kbps: 192,
            launch_at_startup: false,
            start_minimized: false,
            auto_update_check: true,
            organize_by_app: true,
            play_sound_on_save: true,
            clip_sound: "chime".into(),
            clip_sound_volume: 0.6,
            clip_sound_path: String::new(),
            close_to_tray: true,
            ffmpeg_path: String::new(),
            theme: "klipno".into(),
            accent: String::new(),
            custom_themes: Vec::new(),
            onboarded: false,
            last_seen_version: String::new(),
            sound_folders: Vec::new(),
            language: String::new(),
            linked_folders: Vec::new(),
        }
    }
}

impl Settings {
    pub fn load(path: &Path) -> Self {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|s| {
                let mut v: Self = serde_json::from_str(&s).ok()?;
                // Settings saved before the welcome flow existed belong to people already set up.
                if !s.contains("\"onboarded\"") {
                    v.onboarded = true;
                }
                // Limits set before the switch existed always cleaned up: keep doing that.
                if !s.contains("\"autoCleanup\"") {
                    v.auto_cleanup = v.storage_limit_gb > 0.0 || v.max_clip_age_days > 0;
                }
                // Saved before the effects switch existed: keep whatever effects were on.
                if !s.contains("\"micEffects\"") {
                    v.mic_effects = v.mic_high_pass || v.mic_noise_suppression || v.mic_gate;
                }
                Some(v)
            })
            .map(Self::sanitized)
            .unwrap_or_default()
    }

    pub fn save(&self, path: &Path) -> anyhow::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(path, serde_json::to_string_pretty(self)?)?;
        Ok(())
    }

    pub fn sanitized(mut self) -> Self {
        self.screenshot_delay = self.screenshot_delay.min(60);
        if self.screenshot_mode != "area" { self.screenshot_mode = "fullscreen".into(); }
        if !matches!(self.screenshot_delay_scope.as_str(), "area" | "fullscreen") { self.screenshot_delay_scope = "both".into(); }
        if !matches!(self.screenshot_format.as_str(), "jpg" | "webp") { self.screenshot_format = "png".into(); }
        if !matches!(self.screenshot_after.as_str(), "view" | "edit") { self.screenshot_after = "save".into(); }
        if !self.screenshot_dir.is_absolute() { self.screenshot_dir.clear(); }
        self.replay_seconds = self.replay_seconds.clamp(5, 600);
        self.fps = self.fps.clamp(15, 240);
        self.bitrate_mbps = self.bitrate_mbps.clamp(2, 300);
        self.audio_kbps = self.audio_kbps.clamp(8, 320);
        if !matches!(self.buffer_location.as_str(), "disk" | "memory") {
            self.buffer_location = "disk".into();
        }
        if !matches!(self.capture_mode.as_str(), "games" | "desktop" | "off") {
            self.capture_mode = "games".into();
        }
        if !matches!(self.mic_mode.as_str(), "always" | "push" | "toggle") {
            self.mic_mode = "always".into();
        }
        self.mic_binds.retain(|b| !b.trim().is_empty());
        self.mic_volume = self.mic_volume.clamp(0.0, 4.0);
        self.system_volume = self.system_volume.clamp(0.0, 4.0);
        self.mic_gate_threshold_db = self.mic_gate_threshold_db.clamp(-90.0, 0.0);
        self.clip_sound_volume = self.clip_sound_volume.clamp(0.0, 1.0);
        self.screenshot_sound_volume = self.screenshot_sound_volume.clamp(0.0, 1.0);
        if self.screenshot_sound_kind != "custom" && !crate::sounds::BUILTIN.contains(&self.screenshot_sound_kind.as_str()) {
            self.screenshot_sound_kind = "shutter".into();
        }
        self.storage_limit_gb = self.storage_limit_gb.max(0.0);
        if self.clip_sound != "custom" && !crate::sounds::BUILTIN.contains(&self.clip_sound.as_str()) {
            self.clip_sound = "chime".into();
        }
        self
    }

    pub fn mic_params(&self) -> crate::micfx::MicParams {
        crate::micfx::MicParams {
            high_pass: self.mic_effects && self.mic_high_pass,
            suppression: self.mic_effects && self.mic_noise_suppression,
            gate: self.mic_effects && self.mic_gate,
            gate_threshold_db: self.mic_gate_threshold_db,
            volume: self.mic_volume,
        }
    }

    /// Settings that require restarting the capture pipeline when changed.
    /// (Mic processing and mic volume apply live, so they are not part of this.)
    /// (Which monitor to capture is decided by the capture director, not here.)
    pub fn capture_signature(&self) -> String {
        format!(
            "{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
            self.buffer_location,
            self.replay_seconds,
            self.fps,
            self.quality,
            self.rate_control,
            self.bitrate_mbps,
            self.codec,
            self.encoder,
            self.output_height,
            self.capture_cursor,
            self.system_audio,
            self.mic_enabled,
            self.mic_device,
            self.system_audio_device,
            self.system_volume,
            self.ffmpeg_path,
            self.audio_kbps
        )
    }
}

#[cfg(test)]
mod onboarding_tests {
    use super::*;

    #[test]
    fn welcome_only_for_new_users() {
        let dir = std::env::temp_dir().join("klipno_onboarding_test");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("settings.json");

        // No settings file yet: a brand-new user.
        let _ = std::fs::remove_file(&p);
        assert!(!Settings::load(&p).onboarded);

        // Saved by a version from before the welcome existed: already set up.
        std::fs::write(&p, r#"{"fps": 60}"#).unwrap();
        assert!(Settings::load(&p).onboarded);

        // Saved since: the stored value wins.
        let s = Settings { onboarded: false, ..Default::default() };
        s.save(&p).unwrap();
        assert!(!Settings::load(&p).onboarded);
    }

    #[test]
    fn mic_effects_switch() {
        let dir = std::env::temp_dir().join("klipno_mic_effects_test");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("settings.json");
        // New installs start with effects off: the raw mic, whatever the effects' own values.
        let fresh = Settings::default();
        assert!(!fresh.mic_effects);
        let m = fresh.mic_params();
        assert!(!m.high_pass && !m.suppression && !m.gate);
        // Settings from before the switch keep their effects.
        std::fs::write(&p, r#"{"micNoiseSuppression":true,"micGate":false,"micHighPass":false}"#).unwrap();
        let old = Settings::load(&p);
        assert!(old.mic_effects && old.mic_params().suppression && !old.mic_params().gate);
        // Saved with the switch off: stays off.
        Settings { mic_effects: false, ..old }.save(&p).unwrap();
        assert!(!Settings::load(&p).mic_effects);
    }
}
