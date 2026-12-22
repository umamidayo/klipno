#[macro_use]
mod log;
mod activity;
mod audio;
mod clips;
mod editor;
mod ffmpeg;
mod fonts;
mod games;
mod micbind;
mod micfx;
mod montage;
mod mictest;
mod recorder;
mod ring;
mod screenshots;
mod area;
mod settings;
mod sounds;
mod updates;
mod winutil;

use games::GameList;
use recorder::{Recorder, Source};
use serde::Serialize;
use settings::Settings;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

type CmdResult<T> = Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// What the replay buffer is (or should be) recording.
#[derive(Clone, Debug, PartialEq)]
struct Target {
    /// Game name, or "Desktop".
    label: String,
    /// `ddagrab` output index.
    monitor: u32,
    /// Game process; recording stops when it exits.
    pid: Option<u32>,
    exe: Option<String>,
    /// HMONITOR, used to place the overlay on the right screen.
    hmonitor: Option<isize>,
    /// The game's window (None = record the whole monitor).
    window: Option<isize>,
    /// What the recorder captures, derived from the fields above.
    source: Source,
    /// Log tab-outs so they can be covered in clips (monitor/region capture of a game).
    track_focus: bool,
}

struct AppState {
    settings: Mutex<Settings>,
    settings_path: PathBuf,
    cache_dir: PathBuf,
    tools: Mutex<Option<ffmpeg::Tools>>,
    tools_error: Mutex<Option<String>>,
    recorder: Mutex<Recorder>,
    games: Mutex<GameList>,
    favorites: Mutex<clips::Favorites>,
    target: Mutex<Option<Target>>,
    /// Serialises director ticks (timer thread vs. commands).
    director: Mutex<Option<Instant>>,
    /// Capture settings changed; the director should restart FFmpeg.
    restart: AtomicBool,
    /// Last hotkey press (debounce: one press = one clip).
    last_press: Mutex<Option<Instant>>,
    hotkey_error: Mutex<Option<String>>,
    overlay_gen: AtomicU64,
    overlay_shot: Mutex<Option<PathBuf>>,
    mic_test: Mutex<Option<mictest::MicTest>>,
    /// Game processes whose window couldn't be captured (exclusive fullscreen): use the monitor.
    window_fallback: Mutex<std::collections::HashSet<u32>>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Status {
    running: bool,
    mode: String,
    target: Option<String>,
    /// The recorded game's exe (None for Desktop), so the menu can ignore it.
    target_exe: Option<String>,
    buffered: f64,
    replay_seconds: u32,
    /// Display recorded in Desktop mode.
    monitor: u32,
    backend: String,
    error: Option<String>,
    ffmpeg_version: Option<String>,
    backends: Vec<String>,
    hotkey: String,
    hotkey_error: Option<String>,
}

fn state(app: &AppHandle) -> State<'_, AppState> {
    app.state::<AppState>()
}

fn tools(app: &AppHandle) -> CmdResult<ffmpeg::Tools> {
    let st = state(app);
    if let Some(t) = st.tools.lock().unwrap().clone() {
        return Ok(t);
    }
    let override_path = st.settings.lock().unwrap().ffmpeg_path.clone();
    match ffmpeg::locate(&override_path) {
        Ok(t) => {
            *st.tools.lock().unwrap() = Some(t.clone());
            *st.tools_error.lock().unwrap() = None;
            Ok(t)
        }
        Err(e) => {
            *st.tools_error.lock().unwrap() = Some(e.to_string());
            Err(e.to_string())
        }
    }
}

fn status(app: &AppHandle) -> Status {
    let st = state(app);
    let settings = st.settings.lock().unwrap().clone();
    let tools = st.tools.lock().unwrap().clone();
    let target = st.target.lock().unwrap().clone();
    let mut rec = st.recorder.lock().unwrap();
    let running = rec.is_running();
    Status {
        running,
        mode: settings.capture_mode.clone(),
        target_exe: target.as_ref().and_then(|t| t.exe.clone()),
        target: target.map(|t| t.label),
        buffered: rec.buffered_secs(&settings),
        replay_seconds: settings.replay_seconds,
        monitor: settings.monitor,
        backend: if running { rec.backend.clone() } else { String::new() },
        error: rec.last_error.clone().or_else(|| st.tools_error.lock().unwrap().clone()),
        ffmpeg_version: tools.as_ref().map(|t| t.version.clone()),
        backends: tools.map(|t| t.backends).unwrap_or_default(),
        hotkey: settings.hotkey,
        hotkey_error: st.hotkey_error.lock().unwrap().clone(),
    }
}

fn emit_status(app: &AppHandle) {
    let _ = app.emit("status", status(app));
}

// ---------------------------------------------------------------- overlay

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct OverlayMsg {
    /// "recording" | "saved" | "error"
    kind: String,
    /// English templates with `{name}` placeholders; the overlay translates and fills them from `vars`.
    title: String,
    body: String,
    vars: std::collections::HashMap<String, String>,
}

/// Shows the on-screen notification for a few seconds on `monitor` (default: the foreground one).
fn overlay(app: &AppHandle, kind: &str, title: &str, body: &str, vars: &[(&str, String)], monitor: Option<isize>) {
    let st = state(app);
    if kind != "countdown" && !st.settings.lock().unwrap().show_overlay {
        return;
    }
    let Some(w) = app.get_webview_window("overlay") else { return };
    let Ok(hwnd) = w.hwnd() else { return };
    let hwnd = hwnd.0 as isize;
    let interactive = kind == "area";
    *st.overlay_shot.lock().unwrap() = if interactive {
        vars.iter().find(|(key, _)| *key == "path").map(|(_, value)| PathBuf::from(value))
    } else {
        None
    };
    let _ = w.set_ignore_cursor_events(!interactive);
    let _ = app.emit_to("overlay", "overlay", OverlayMsg { kind: kind.into(), title: title.into(), body: body.into(), vars: vars.iter().map(|(k, v)| (k.to_string(), v.clone())).collect() });
    winutil::show_overlay(hwnd, monitor);
    if !winutil::excluded_from_capture(hwnd) {
        klog!("[overlay] notification is visible to screen capture");
    }
    let generation = st.overlay_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    let timer = std::thread::Builder::new().name("klipno-overlay-timer".into()).spawn(move || {
        std::thread::sleep(Duration::from_millis(if interactive { 8000 } else { 4200 }));
        if state(&app).overlay_gen.load(Ordering::SeqCst) == generation {
            winutil::hide_window(hwnd);
        }
    });
    if let Err(e) = timer {
        klog!("[overlay] couldn't start notification timer: {e}");
        if st.overlay_gen.load(Ordering::SeqCst) == generation {
            winutil::hide_window(hwnd);
        }
    }
}

fn create_overlay(app: &AppHandle) -> tauri::Result<()> {
    let w = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("index.html".into()))
        .title("Klipno notification")
        .inner_size(380.0, 96.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focusable(false)
        .focused(false)
        .visible(false)
        .build()?;
    // Order matters: capture exclusion fails on layered windows, and click-through makes the
    // window layered. Exclude first, then make it click-through.
    if let Ok(h) = w.hwnd() {
        if !winutil::prepare_overlay(h.0 as isize) {
            klog!("[overlay] couldn't exclude the notification from screen capture");
        }
    }
    let _ = w.set_ignore_cursor_events(true);
    Ok(())
}

fn hotkey_label(app: &AppHandle) -> String {
    state(app).settings.lock().unwrap().hotkey.replace("Key", "").replace("Digit", "")
}

// ---------------------------------------------------------------- capture director

/// Decides what should be recorded right now and makes the recorder match.
/// Runs every second and right after relevant user actions.
fn director_tick(app: &AppHandle) {
    let st = state(app);
    let mut last_attempt = st.director.lock().unwrap();
    let settings = st.settings.lock().unwrap().clone();
    let current = st.target.lock().unwrap().clone();

    let desired: Option<Target> = match settings.capture_mode.as_str() {
        "desktop" => Some(Target {
            label: "Desktop".into(),
            monitor: settings.monitor,
            pid: None,
            exe: None,
            hmonitor: None,
            window: None,
            source: Source::Monitor(settings.monitor),
            track_focus: false,
        }),
        "games" => {
            let mut games = st.games.lock().unwrap();
            let mut fallback = st.window_fallback.lock().unwrap();
            // Window capture that produced nothing -> record that game's monitor instead.
            if let Some(pid) = current.as_ref().and_then(|t| t.pid) {
                if st.recorder.lock().unwrap().window_stalled() && fallback.insert(pid) {
                    klog!("[capture] window capture produced no frames; using the monitor for pid {pid}");
                }
            }
            let want_window = |pid: u32| settings.game_capture == "window" && !fallback.contains(&pid);
            // Keep recording the current game for as long as its process lives (alt-tab is fine).
            let mut d = current.clone().filter(|t| {
                t.pid.is_some_and(winutil::process_alive) && t.exe.as_deref().and_then(|e| games.get(e)).is_none_or(|g| g.enabled)
            });
            // Follow the game's window if it was recreated; honour setting changes.
            if let Some(t) = d.as_mut() {
                let pid = t.pid.unwrap_or(0);
                t.window = if want_window(pid) {
                    match t.window {
                        Some(h) if winutil::window_alive(h) => Some(h),
                        _ => winutil::main_window(pid),
                    }
                } else {
                    None
                };
            }
            if let Some(fg) = winutil::foreground() {
                let same = d.as_ref().and_then(|t| t.pid) == Some(fg.pid);
                if !same {
                    if let Some(name) = games.classify(&fg) {
                        d = Some(Target {
                            label: name,
                            monitor: winutil::output_for_monitor(fg.monitor).unwrap_or(0),
                            pid: Some(fg.pid),
                            exe: Some(fg.exe.clone()),
                            hmonitor: Some(fg.monitor),
                            window: want_window(fg.pid).then(|| winutil::main_window(fg.pid).unwrap_or(fg.hwnd)),
                            source: Source::Monitor(0),
                            track_focus: false,
                        });
                    }
                }
            }
            // Not in the foreground (e.g. Klipno started mid-game, or you're tabbed out while a
            // game loads)? Known games still get recorded; time out of focus is covered in clips.
            if d.is_none() {
                let exes: Vec<String> = games.games.iter().filter(|g| g.enabled).map(|g| g.exe.clone()).collect();
                if let Some((pid, exe)) = winutil::find_processes(&exes).into_iter().next() {
                    let window = winutil::main_window(pid);
                    let hmon = window.map(winutil::monitor_of);
                    d = Some(Target {
                        label: games.get(&exe).map(|g| g.name.clone()).unwrap_or_else(|| exe.clone()),
                        monitor: hmon.and_then(winutil::output_for_monitor).unwrap_or(0),
                        pid: Some(pid),
                        exe: Some(exe),
                        hmonitor: hmon,
                        window: if want_window(pid) { window } else { None },
                        source: Source::Monitor(0),
                        track_focus: false,
                    });
                }
            }
            // Decide how to capture the game (for every way it was found: foreground or process).
            if let Some(t) = d.as_mut() {
                let prev = current.as_ref().filter(|c| c.pid == t.pid).map(|c| c.source);
                let wgc = winutil::borderless_window_capture();
                t.source = match t.window {
                    // Windows 11: true window capture, no visible border.
                    Some(h) if wgc => Source::Window(h),
                    // Windows 10: capture the window's area of the monitor (no yellow border)
                    // and cover tab-outs in clips instead. Keep the last region while the game
                    // is minimized so alt-tabbing doesn't restart (and empty) the buffer.
                    Some(h) => match winutil::window_region(h) {
                        Some((out, _, _, _, _, true)) => Source::Monitor(out),
                        Some((output, x, y, w, hgt, false)) => Source::Region { output, x, y, w, h: hgt },
                        None => prev.unwrap_or(Source::Monitor(t.monitor)),
                    },
                    None => Source::Monitor(t.monitor),
                };
                t.track_focus = t.window.is_some() && !wgc;
            }
            fallback.retain(|pid| winutil::process_alive(*pid));
            d
        }
        _ => None,
    };

    let running = st.recorder.lock().unwrap().is_running();
    // Focus tracking is part of the recorder's setup, so a change in it also restarts it.
    let key = |t: &Target| (t.source, t.pid, t.track_focus);
    let changed = desired.as_ref().map(key) != current.as_ref().map(key);
    // A new window for the same game (or a window->monitor fallback) isn't a new session.
    let new_session = desired.as_ref().map(|t| t.pid) != current.as_ref().map(|t| t.pid);
    let restart = st.restart.swap(false, Ordering::SeqCst);

    match &desired {
        None => {
            if running || current.is_some() {
                if let Some(c) = &current {
                    klog!("[capture] stopped recording {}", c.label);
                }
                st.recorder.lock().unwrap().stop();
            }
        }
        Some(t) => {
            let retry_ok = last_attempt.is_none_or(|i| i.elapsed() > Duration::from_secs(3));
            if changed || restart || (!running && retry_ok) {
                *last_attempt = Some(Instant::now());
                if let Ok(tl) = tools(app) {
                    let mut rec = st.recorder.lock().unwrap();
                    match rec.start(&settings, &tl, t.source, if t.track_focus { t.pid } else { None }) {
                        Ok(()) => {
                            klog!("[capture] recording {} ({:?}, {}, focus tracking {})", t.label, t.source, rec.backend, t.track_focus);
                            if new_session && t.pid.is_some() {
                                if let Some(exe) = &t.exe {
                                    st.games.lock().unwrap().touch(exe);
                                }
                                drop(rec);
                                overlay(
                                    app,
                                    "recording",
                                    "Recording {label}",
                                    "Press {key} to save the last {secs}s",
                                    &[("label", t.label.clone()), ("key", hotkey_label(app)), ("secs", settings.replay_seconds.to_string())],
                                    t.hmonitor,
                                );
                            }
                        }
                        Err(e) => {
                            klog!("[capture] couldn't start recording {}: {e}", t.label);
                            rec.last_error = Some(e.to_string());
                        }
                    }
                }
            }
        }
    }
    *st.target.lock().unwrap() = desired;
    drop(last_attempt);
    emit_status(app);
}

fn spawn_director(app: AppHandle) {
    std::thread::spawn(move || loop {
        director_tick(&app);
        std::thread::sleep(Duration::from_secs(1));
    });
}

// ---------------------------------------------------------------- saving

/// One clip being built in the background.
struct SaveJob {
    id: u64,
    snapshot: recorder::Snapshot,
    settings: Settings,
    out: PathBuf,
}

/// Builds clips one after another off the hotkey path, so pressing the hotkey never waits on
/// FFmpeg and several presses in a row all get saved.
fn save_worker(app: &AppHandle) -> &'static std::sync::mpsc::Sender<SaveJob> {
    static TX: std::sync::OnceLock<std::sync::mpsc::Sender<SaveJob>> = std::sync::OnceLock::new();
    TX.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<SaveJob>();
        let app = app.clone();
        std::thread::Builder::new()
            .name("klipno-save".into())
            .spawn(move || {
                while let Ok(job) = rx.recv() {
                    let res = tools(&app).and_then(|t| job.snapshot.finish(&job.settings, &t, &job.out).map_err(err));
                    match res {
                        Ok(saved) => {
                            klog!("[clip] saved {} ({:.1}s hidden)", saved.path.display(), saved.hidden_secs);
                            run_cleanup(&app);
                            let _ = app.emit("clip-saved", ClipDone { id: job.id, path: Some(saved.path), error: None, hidden_secs: saved.hidden_secs });
                        }
                        Err(e) => {
                            klog!("[clip] failed: {e}");
                            overlay(&app, "error", "Couldn't save clip", &e, &[], None);
                            let _ = app.emit("clip-error", ClipDone { id: job.id, path: None, error: Some(e), hidden_secs: 0.0 });
                        }
                    }
                }
            })
            .expect("save worker");
        tx
    })
}

/// Sent when the hotkey is pressed (instantly) ...
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ClipStarted {
    id: u64,
    label: String,
    secs: u32,
}

/// ... and when that clip is finished (or failed).
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ClipDone {
    id: u64,
    path: Option<PathBuf>,
    error: Option<String>,
    /// Seconds covered by the "Game not in focus" card.
    hidden_secs: f64,
}

/// The clips cleanup would remove with these limits (0 = off), out of Klipno's own clips.
fn cleanup_targets(app: &AppHandle, limit_gb: f64, max_age_days: u32) -> Vec<clips::Clip> {
    let max_bytes = (limit_gb > 0.0).then(|| (limit_gb * 1024.0 * 1024.0 * 1024.0) as u64);
    let max_age = (max_age_days > 0).then(|| max_age_days as u64 * 86_400_000);
    if max_bytes.is_none() && max_age.is_none() {
        return Vec::new();
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    // Linked folders belong to other apps: their clips neither count nor get removed.
    let own: Vec<clips::Clip> = list_clips_marked(app).into_iter().filter(|c| !c.linked).collect();
    let doomed: std::collections::HashSet<PathBuf> = clips::plan_cleanup(&own, max_bytes, max_age, now).into_iter().collect();
    own.into_iter().filter(|c| doomed.contains(&c.path)).collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CleanupPreview {
    /// Clips (and their bytes) that would go to the Recycle Bin right away with these limits.
    count: usize,
    bytes: u64,
    /// Free space on the clips folder's drive.
    free: Option<u64>,
}

/// What saving these cleanup limits would do now, so Settings can say it before anything is removed.
#[tauri::command]
async fn cleanup_preview(app: AppHandle, auto_cleanup: bool, storage_limit_gb: f64, max_clip_age_days: u32) -> CleanupPreview {
    let doomed = if auto_cleanup { cleanup_targets(&app, storage_limit_gb, max_clip_age_days) } else { Vec::new() };
    let dir = state(&app).settings.lock().unwrap().clips_dir.clone();
    CleanupPreview { count: doomed.len(), bytes: doomed.iter().map(|c| c.size).sum(), free: clips::free_space(&dir) }
}

/// With auto cleanup on: moves the oldest clips to the Recycle Bin to respect the limits.
fn run_cleanup(app: &AppHandle) {
    if !state(app).settings.lock().unwrap().auto_cleanup {
        return;
    }
    // Imported clips are old: cleanup would take them first while they're still arriving.
    if IMPORT_RUNNING.load(Ordering::SeqCst) {
        klog!("[storage] cleanup skipped: an import is running");
        return;
    }
    let s = state(app).settings.lock().unwrap().clone();
    let doomed: Vec<PathBuf> = cleanup_targets(app, s.storage_limit_gb, s.max_clip_age_days).into_iter().map(|c| c.path).collect();
    if doomed.is_empty() {
        return;
    }
    match trash::delete_all(&doomed) {
        Ok(()) => klog!("[storage] moved {} old clip(s) to the Recycle Bin", doomed.len()),
        Err(e) => klog!("[storage] cleanup failed: {e}"),
    }
    let _ = app.emit("library-changed", ());
}

/// Plays the configured clip sound (if enabled).
fn play_clip_sound(settings: &Settings) {
    if !settings.play_sound_on_save {
        return;
    }
    match sounds::resolve(&settings.clip_sound, &settings.clip_sound_path) {
        Ok(samples) => sounds::play(samples, settings.clip_sound_volume),
        Err(_) => sounds::play(sounds::builtin("chime"), settings.clip_sound_volume),
    }
}

/// The hotkey path: feedback first (sound + notification, instantly), then grab the buffer
/// (milliseconds) and hand the slow part to the save worker.
fn trigger_save(app: &AppHandle) {
    let pressed_at = std::time::SystemTime::now();
    let app = app.clone();
    std::thread::spawn(move || {
        let st = state(&app);
        {
            let mut last = st.last_press.lock().unwrap();
            if last.is_some_and(|t| t.elapsed() < Duration::from_millis(600)) {
                return;
            }
            *last = Some(Instant::now());
        }
        let settings = st.settings.lock().unwrap().clone();
        let target = st.target.lock().unwrap().clone();
        let monitor = target.as_ref().and_then(|t| t.hmonitor);

        // Without auto cleanup, a full clips folder stops clipping until the user makes room.
        if !settings.auto_cleanup && settings.storage_limit_gb > 0.0 {
            let used: u64 = clips::list(&settings.clips_dir).iter().map(|c| c.size).sum();
            let limit = (settings.storage_limit_gb * 1024.0 * 1024.0 * 1024.0) as u64;
            if used >= limit {
                let body = "Your clips reached the {limit} GB limit. Remove some in the Library, or raise the limit in Settings → Storage.";
                overlay(&app, "error", "Clips folder is full", body, &[("limit", settings.storage_limit_gb.to_string())], None);
                let _ = app.emit("clip-error", ClipDone { id: 0, path: None, error: Some(body.replace("{limit}", &settings.storage_limit_gb.to_string())), hidden_secs: 0.0 });
                return;
            }
        }
        let rec = st.recorder.lock().unwrap();
        if !rec.is_running_now() {
            drop(rec);
            let body = match settings.capture_mode.as_str() {
                "games" => "No game detected. Switch to Desktop mode to clip anything on screen.",
                "off" => "Recording is off. Turn it on from Klipno's top bar.",
                _ => "The replay buffer isn't running.",
            };
            overlay(&app, "error", "Not recording", body, &[], None);
            let _ = app.emit("clip-error", ClipDone { id: 0, path: None, error: Some(body.into()), hidden_secs: 0.0 });
            return;
        }
        // Instant feedback: sound, on-screen notification (on whichever screen you're using:
        // the game's if you're in it, otherwise where your focus is) and an in-app toast.
        play_clip_sound(&settings);
        let secs = rec.buffered_secs(&settings).round() as u32;
        let label = target.as_ref().map(|t| t.label.clone()).unwrap_or_else(|| "Desktop".into());
        let in_game = target.as_ref().and_then(|t| t.pid).is_some_and(|pid| winutil::foreground_pid() == Some(pid));
        overlay(&app, "saved", "Clip saved", "{label} · last {secs}s", &[("label", label.clone()), ("secs", secs.to_string())], if in_game { monitor } else { None });
        static NEXT_JOB: AtomicU64 = AtomicU64::new(1);
        let id = NEXT_JOB.fetch_add(1, Ordering::Relaxed);
        let _ = app.emit("clip-started", ClipStarted { id, label: label.clone(), secs });

        let snapshot = rec.snapshot(&settings, pressed_at);
        drop(rec);
        let snapshot = match snapshot {
            Ok(s) => s,
            Err(e) => {
                overlay(&app, "error", "Couldn't save clip", &e.to_string(), &[], None);
                let _ = app.emit("clip-error", ClipDone { id, path: None, error: Some(e.to_string()), hidden_secs: 0.0 });
                return;
            }
        };
        let app_name = match &target {
            Some(t) if t.pid.is_some() => t.label.clone(),
            _ => winutil::foreground_app_name().unwrap_or_else(|| "Desktop".into()),
        };
        let stamp = chrono::DateTime::<chrono::Local>::from(pressed_at).format("%Y-%m-%d %H-%M-%S");
        let dir = if settings.organize_by_app { settings.clips_dir.join(&app_name) } else { settings.clips_dir.clone() };
        let out = clips::unique_path(&dir, &format!("{app_name} {stamp}"), "mp4");
        let _ = save_worker(&app).send(SaveJob { id, snapshot, settings, out });
    });
}

#[tauri::command]
fn take_screenshot(app: AppHandle) {
    start_screenshot(app, None, false);
}

fn screenshot_delay(settings: &Settings, mode: &str) -> u32 {
    if settings.screenshot_delay_scope == "both" || settings.screenshot_delay_scope == mode {
        settings.screenshot_delay.min(60)
    } else {
        0
    }
}

fn wait_for_screenshot(app: &AppHandle, settings: &Settings, mode: &str, monitor: Option<isize>) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_ESCAPE};
    let seconds = screenshot_delay(settings, mode);
    if seconds == 0 { return true; }
    let deadline = Instant::now() + Duration::from_secs(seconds.into());
    let mut shown = 0;
    let mut generation = None;
    let proceed = loop {
        if unsafe { GetAsyncKeyState(VK_ESCAPE as i32) } < 0 { break false; }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() { break true; }
        let n = remaining.as_secs_f64().ceil() as u32;
        if settings.screenshot_countdown && shown != n {
            shown = n;
            overlay(app, "countdown", "Screenshot in {n}s", "Esc to cancel", &[("n", n.to_string())], monitor);
            generation = Some(state(app).overlay_gen.load(Ordering::SeqCst));
        }
        std::thread::sleep(remaining.min(Duration::from_millis(16)));
    };
    if generation == Some(state(app).overlay_gen.load(Ordering::SeqCst)) {
        if let Some(w) = app.get_webview_window("overlay") {
            if let Ok(hwnd) = w.hwnd() { winutil::hide_window(hwnd.0 as isize); }
        }
    }
    proceed
}

fn start_screenshot(app: AppHandle, requested: Option<&'static str>, hotkey: bool) {
    static BUSY: AtomicBool = AtomicBool::new(false);
    if BUSY.swap(true, Ordering::AcqRel) { return; }
    let caller = app.clone();
    let worker = std::thread::Builder::new().name("klipno-screenshot".into()).spawn(move || {
        let started = Instant::now();
        let st = state(&app);
        let settings = st.settings.lock().unwrap().clone();
        let mode = requested.unwrap_or(&settings.screenshot_mode);
        crate::klog!("[screenshot] starting mode={mode} hotkey={hotkey} copy={}", settings.screenshot_copy);
        let focused = if hotkey { screenshots::hotkey_target(&st, &settings) } else { Ok(None) };
        let target = focused.as_ref().ok().and_then(|t| t.clone())
            .or_else(|| st.target.lock().unwrap().clone());
        let monitor = if settings.capture_mode == "desktop" {
            winutil::outputs().into_iter().find(|o| o.index == settings.monitor).map(|o| o.monitor)
        } else {
            target.as_ref().and_then(|t| t.hmonitor)
        };
        let result = (|| -> CmdResult<Option<PathBuf>> {
            let focused = focused.map_err(err)?;
            if !wait_for_screenshot(&app, &settings, mode, monitor) { return Ok(None); }
            let current = st.settings.lock().unwrap().clone();
            if current.capture_mode != settings.capture_mode || current.game_capture != settings.game_capture || current.monitor != settings.monitor || screenshots::directory(&current) != screenshots::directory(&settings) {
                return Ok(None);
            }
            if let Some(active) = &focused {
                if !screenshots::still_focused(active) { return Ok(None); }
                if active.exe.as_deref().is_some_and(|exe| st.games.lock().unwrap().get(exe).is_some_and(|g| !g.enabled)) { return Ok(None); }
            } else if settings.capture_mode == "games" && *st.target.lock().unwrap() != target {
                return Ok(None);
            }
            let png = screenshots::capture(&tools(&app)?.ffmpeg, &settings, target.as_ref()).map_err(err)?;
            if focused.as_ref().is_some_and(|active| !screenshots::still_focused(active)) { return Ok(None); }
            crate::klog!("[screenshot] captured {} bytes in {} ms", png.len(), started.elapsed().as_millis());
            let (png, crop) = if mode == "area" {
                let Some((frame, rect)) = area::select(&app, png, monitor, settings.remember_area)? else { return Ok(None) };
                (frame, Some(rect))
            } else {
                (png, None)
            };
            screenshots::save_capture(&settings, target.as_ref(), &png, crop).map(Some).map_err(err)
        })();
        match result {
            Ok(Some(path)) => {
                crate::klog!("[screenshot] saved mode={mode} in {} ms", started.elapsed().as_millis());
                if settings.screenshot_sound {
                    let samples = sounds::resolve(&settings.screenshot_sound_kind, &settings.screenshot_sound_path)
                        .unwrap_or_else(|_| sounds::builtin("shutter"));
                    sounds::play(samples, settings.screenshot_sound_volume);
                }
                let name = path.file_name().unwrap_or_default().to_string_lossy();
                let area = mode == "area";
                if area {
                    overlay(&app, "area", "Screenshot saved", &name, &[("path", path.to_string_lossy().into_owned())], monitor);
                } else {
                    overlay(&app, "saved", "Screenshot saved", &name, &[], monitor);
                }
                let _ = app.emit("screenshot-saved", (&path, area));
                if settings.screenshot_after != "save" {
                    show_main(&app);
                    let _ = app.emit_to("main", "open-screenshot", (&path, settings.screenshot_after == "edit"));
                }
                if settings.screenshot_copy {
                    if let Err(e) = screenshots::copy_images(std::slice::from_ref(&path)) {
                        let _ = app.emit("screenshot-copy-error", err(e));
                    }
                }
            }
            Ok(None) => crate::klog!("[screenshot] cancelled mode={mode}"),
            Err(message) => {
                crate::klog!("[screenshot] failed mode={mode}: {message}");
                overlay(&app, "error", "Couldn't save screenshot", &message, &[], monitor);
                let _ = app.emit("screenshot-error", message);
            }
        }
        crate::klog!("[screenshot] finished in {} ms", started.elapsed().as_millis());
        BUSY.store(false, Ordering::Release);
    });
    if let Err(e) = worker {
        BUSY.store(false, Ordering::Release);
        let message = format!("Couldn’t start screenshot worker: {e}");
        crate::klog!("[screenshot] {message}");
        let _ = caller.emit("screenshot-error", message);
    }
}

#[tauri::command]
async fn list_screenshots(app: AppHandle) -> CmdResult<Vec<screenshots::Screenshot>> {
    let dir = screenshots::directory(&state(&app).settings.lock().unwrap());
    screenshots::list(&dir).map_err(err)
}

#[tauri::command]
fn open_screenshots_folder(st: State<AppState>) -> CmdResult<()> {
    let dir = screenshots::directory(&st.settings.lock().unwrap());
    std::fs::create_dir_all(&dir).map_err(err)?;
    open_folder(dir)
}

fn apply_hotkeys(app: &AppHandle, settings: &Settings) -> CmdResult<()> {
    let gs = app.global_shortcut();
    gs.unregister_all().map_err(err)?;
    let hotkey = settings.hotkey.as_str();
    let res = if hotkey.trim().is_empty() {
        Ok(())
    } else {
        gs.on_shortcut(hotkey, |app, _, event| {
            if event.state == ShortcutState::Pressed {
                trigger_save(app);
            }
        }).map_err(|e| {
            if e.to_string().contains("already registered") {
                format!("{hotkey} is already used by another app (e.g. NVIDIA Instant Replay uses Alt+F10). Pick a different hotkey in Settings.")
            } else {
                format!("Couldn't register hotkey {hotkey}: {e}")
            }
        })
    };
    let mut res = res;
    for (shot, mode) in [
        (settings.screenshot_hotkey.trim(), Some("fullscreen")),
        (settings.area_hotkey.trim(), Some("area")),
        (settings.preferred_hotkey.trim(), None),
    ] {
        if shot.is_empty() { continue; }
        let registration = if gs.is_registered(shot) {
            Err(format!("Hotkey {shot} is already assigned in Klipno."))
        } else {
            gs.on_shortcut(shot, move |app, _, event| {
                if event.state == ShortcutState::Pressed {
                    start_screenshot(app.clone(), mode, true);
                }
            }).map_err(|e| format!("Couldn't register screenshot hotkey {shot}: {e}"))
        };
        res = res.and(registration);
    }
    if let Err(e) = &res {
        klog!("[hotkey] {e}");
    }
    *state(app).hotkey_error.lock().unwrap() = res.as_ref().err().cloned();
    res
}

fn allow_asset_dirs(app: &AppHandle, settings: &Settings) {
    let scope = app.asset_protocol_scope();
    let _ = std::fs::create_dir_all(&settings.clips_dir);
    let _ = scope.allow_directory(&settings.clips_dir, true);
    if !settings.screenshot_dir.as_os_str().is_empty() {
        let _ = scope.allow_directory(&settings.screenshot_dir, false);
    }
    let _ = scope.allow_directory(&state(app).cache_dir, true);
    // Edit library previews: imported music and media, and the user's sound folders.
    for dir in [music_dir(app), media_dir(app)].into_iter().flatten() {
        let _ = std::fs::create_dir_all(&dir);
        let _ = scope.allow_directory(&dir, true);
    }
    for dir in settings.sound_folders.iter().chain(&settings.linked_folders) {
        let _ = scope.allow_directory(dir, true);
    }
}

fn persist_settings(app: &AppHandle, new: Settings) -> CmdResult<Settings> {
    let new = new.sanitized();
    let st = state(app);
    let old = st.settings.lock().unwrap().clone();
    if new.clips_dir != old.clips_dir && IMPORT_RUNNING.load(Ordering::SeqCst) {
        return Err("The clips folder can't change while clips are being imported. Stop the import or let it finish first.".into());
    }
    let changed = new.hotkey != old.hotkey || new.screenshot_hotkey != old.screenshot_hotkey
        || new.area_hotkey != old.area_hotkey || new.preferred_hotkey != old.preferred_hotkey;
    let register = if changed { apply_hotkeys(app, &new) } else { Ok(()) };
    if let Err(e) = register.and_then(|_| new.save(&st.settings_path).map_err(err)) {
        if changed {
            let _ = apply_hotkeys(app, &old);
        }
        return Err(e);
    }
    *st.settings.lock().unwrap() = new.clone();
    // Mic processing applies live to the running capture.
    *st.recorder.lock().unwrap().mic_params.write().unwrap() = new.mic_params();
    if new.ffmpeg_path != old.ffmpeg_path {
        *st.tools.lock().unwrap() = None;
    }
    allow_asset_dirs(app, &new);
    if new.launch_at_startup != old.launch_at_startup {
        winutil::set_run_at_startup(new.launch_at_startup).map_err(err)?;
    }
    if new.auto_cleanup != old.auto_cleanup || new.storage_limit_gb != old.storage_limit_gb || new.max_clip_age_days != old.max_clip_age_days {
        run_cleanup(app);
    }
    let monitor_changed = new.capture_mode == "desktop" && new.monitor != old.monitor;
    if new.capture_signature() != old.capture_signature() || monitor_changed {
        st.restart.store(true, Ordering::SeqCst);
    }
    Ok(new)
}

// ---------------------------------------------------------------- commands

#[tauri::command]
fn get_settings(st: State<AppState>) -> Settings {
    st.settings.lock().unwrap().clone()
}

#[tauri::command]
async fn save_settings(app: AppHandle, settings: Settings) -> CmdResult<Settings> {
    let s = persist_settings(&app, settings)?;
    director_tick(&app);
    Ok(s)
}

#[tauri::command]
async fn set_capture_mode(app: AppHandle, mode: String) -> CmdResult<()> {
    let mut s = state(&app).settings.lock().unwrap().clone();
    s.capture_mode = mode;
    persist_settings(&app, s)?;
    director_tick(&app);
    Ok(())
}

/// Clip length from the Recording menu: changes just that setting (sanitized to 5-600 s).
#[tauri::command]
async fn set_replay_seconds(app: AppHandle, secs: u32) -> CmdResult<()> {
    let mut s = state(&app).settings.lock().unwrap().clone();
    s.replay_seconds = secs;
    persist_settings(&app, s)?;
    director_tick(&app);
    Ok(())
}

#[tauri::command]
fn set_screenshot_options(app: AppHandle, mode: String, delay: u32, scope: String) -> CmdResult<Settings> {
    let mut s = state(&app).settings.lock().unwrap().clone();
    s.screenshot_mode = mode;
    s.screenshot_delay = delay.min(60);
    s.screenshot_delay_scope = scope;
    persist_settings(&app, s)
}

/// Desktop-mode display from the Recording menu: changes just that setting.
#[tauri::command]
async fn set_monitor(app: AppHandle, index: u32) -> CmdResult<()> {
    let mut s = state(&app).settings.lock().unwrap().clone();
    s.monitor = index;
    persist_settings(&app, s)?;
    director_tick(&app);
    Ok(())
}

#[tauri::command]
fn get_status(app: AppHandle) -> Status {
    status(&app)
}

/// Same as pressing the hotkey; the result arrives as a "clip-saved" / "clip-error" event.
#[tauri::command]
fn save_clip(app: AppHandle) {
    trigger_save(&app);
}

#[tauri::command]
fn preview_sound(sound: String, path: String, volume: f32) -> CmdResult<()> {
    let samples = sounds::resolve(&sound, &path).map_err(err)?;
    sounds::play(samples, volume);
    Ok(())
}

/// Imported clip sounds live here, so they keep working if the original file moves.
fn sounds_dir(app: &AppHandle) -> CmdResult<PathBuf> {
    Ok(app.path().app_config_dir().map_err(err)?.join("sounds"))
}

#[derive(serde::Serialize)]
struct SoundFile {
    name: String,
    path: String,
}

#[tauri::command]
fn list_sounds(app: AppHandle) -> CmdResult<Vec<SoundFile>> {
    let mut v: Vec<SoundFile> = std::fs::read_dir(sounds_dir(&app)?)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("wav")))
        .map(|p| SoundFile { name: p.file_stem().unwrap_or_default().to_string_lossy().into(), path: p.to_string_lossy().into() })
        .collect();
    v.sort_by_key(|s| s.name.to_lowercase());
    Ok(v)
}

/// Loudness outline of an audio file for the trimmer: `PEAKS_PER_SEC` peak values (0..1) per second.
#[derive(serde::Serialize)]
struct SoundPeaks {
    duration: f64,
    peaks: Vec<f32>,
}
const PEAKS_PER_SEC: usize = 100;
const PEAK_RATE: usize = 8000;

#[tauri::command]
async fn sound_peaks(app: AppHandle, path: PathBuf) -> CmdResult<SoundPeaks> {
    // shortcut: only the first 10 minutes are drawn; enough for picking a clip sound.
    let out = ffmpeg::command(&tools(&app)?.ffmpeg)
        .args(["-v", "error", "-i"])
        .arg(&path)
        .args(["-vn", "-t", "600", "-ac", "1", "-ar", &PEAK_RATE.to_string(), "-f", "f32le", "-"])
        .output()
        .map_err(err)?;
    if !out.status.success() || out.stdout.is_empty() {
        return Err("Can't read that file as audio".into());
    }
    let samples: Vec<f32> = out.stdout.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
    Ok(SoundPeaks {
        duration: samples.len() as f64 / PEAK_RATE as f64,
        peaks: samples.chunks(PEAK_RATE / PEAKS_PER_SEC).map(|c| c.iter().fold(0.0f32, |m, x| m.max(x.abs())).min(1.0)).collect(),
    })
}

/// Lets the UI play a file the user just picked, to trim it before adding.
#[tauri::command]
fn allow_sound_preview(app: AppHandle, path: PathBuf) -> CmdResult<()> {
    app.asset_protocol_scope().allow_file(&path).map_err(err)
}

/// Adds `length` seconds from `start` of any audio file FFmpeg can read (MP3, OGG, FLAC, M4A,
/// WAV, …) to the sound library, stored as a mono WAV so playback stays instant.
#[tauri::command]
async fn import_sound(app: AppHandle, path: PathBuf, start: f64, length: f64) -> CmdResult<SoundFile> {
    let start = if start.is_finite() { start.max(0.0) } else { 0.0 };
    let length = if length.is_finite() { length.clamp(0.1, sounds::MAX_SECS as f64) } else { 3.0 };
    // Short fades so a cut in the middle of a sound never clicks.
    let fades = format!("afade=t=in:d=0.005,afade=t=out:st={:.3}:d=0.03", (length - 0.03).max(0.0));
    let dir = sounds_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(err)?;
    let stem = clips::sanitize_name(&path.file_stem().unwrap_or_default().to_string_lossy());
    let out = clips::unique_path(&dir, if stem.is_empty() { "Sound" } else { &stem }, "wav");
    let st = ffmpeg::command(&tools(&app)?.ffmpeg)
        .args(["-v", "error", "-y", "-ss", &format!("{start:.3}"), "-i"])
        .arg(&path)
        .args(["-vn", "-t", &format!("{length:.3}"), "-af", &fades, "-ac", "1", "-ar", "48000", "-c:a", "pcm_s16le"])
        .arg(&out)
        .output()
        .map_err(err)?;
    // A failed or empty conversion never lands in the library.
    let problem = if !st.status.success() {
        let e = String::from_utf8_lossy(&st.stderr);
        Some(e.lines().last().unwrap_or("not an audio file").to_string())
    } else {
        sounds::load_wav(&out).err().map(|e| e.to_string())
    };
    if let Some(e) = problem {
        let _ = std::fs::remove_file(&out);
        return Err(format!("Can't use that file: {e}"));
    }
    Ok(SoundFile { name: out.file_stem().unwrap_or_default().to_string_lossy().into(), path: out.to_string_lossy().into() })
}

#[tauri::command]
fn remove_sound(app: AppHandle, path: PathBuf) -> CmdResult<()> {
    // Only ever delete our own copies.
    if path.parent() != Some(sounds_dir(&app)?.as_path()) {
        return Err("That sound isn't in Klipno's sound library".into());
    }
    recycle(&[path])
}

/// All clips, with favorites marked.
fn list_clips_marked(app: &AppHandle) -> Vec<clips::Clip> {
    let st = state(app);
    let (dir, linked) = {
        let s = st.settings.lock().unwrap();
        (s.clips_dir.clone(), s.linked_folders.clone())
    };
    let mut v = clips::list(&dir);
    let mut seen: std::collections::HashSet<PathBuf> = v.iter().map(|c| c.path.clone()).collect();
    for l in &linked {
        // A linked folder inside the library (or holding it) mustn't list clips twice.
        v.extend(clips::list_linked(l).into_iter().filter(|c| seen.insert(c.path.clone())));
    }
    v.sort_by(|a, b| b.modified.cmp(&a.modified));
    st.favorites.lock().unwrap().mark(&mut v);
    v
}

#[tauri::command]
async fn list_clips(app: AppHandle) -> CmdResult<Vec<clips::Clip>> {
    Ok(list_clips_marked(&app))
}

#[tauri::command]
fn set_favorite(st: State<AppState>, path: PathBuf, on: bool) {
    st.favorites.lock().unwrap().set(&path, on);
}

/// Durations (seconds, 0 if unreadable) for the stats page; probes are cached per file.
#[tauri::command]
async fn clip_durations(app: AppHandle, paths: Vec<PathBuf>) -> CmdResult<Vec<f64>> {
    let t = tools(&app)?;
    let cache = state(&app).cache_dir.join("thumbs");
    tauri::async_runtime::spawn_blocking(move || paths.iter().map(|p| clips::info(&t, &cache, p).map(|i| i.duration).unwrap_or(0.0)).collect())
        .await
        .map_err(err)
}

/// Each clip's key/mouse activity tag (see `activity`), None for clips recorded without it.
#[tauri::command]
async fn clip_inputs(app: AppHandle, paths: Vec<PathBuf>) -> CmdResult<Vec<Option<String>>> {
    let t = tools(&app)?;
    tauri::async_runtime::spawn_blocking(move || paths.iter().map(|p| activity::read(&t, p)).collect()).await.map_err(err)
}

/// The user's own montage music (copies, so they keep working if the originals move).
fn music_dir(app: &AppHandle) -> CmdResult<PathBuf> {
    Ok(app.path().app_config_dir().map_err(err)?.join("music"))
}

/// Built-in generated music was removed: delete its renders from the cache.
fn remove_old_music_cache(app: &AppHandle) {
    let _ = std::fs::remove_dir_all(state(app).cache_dir.join("music"));
}


const AUDIO_EXTS: [&str; 7] = ["mp3", "ogg", "opus", "wav", "flac", "m4a", "aac"];
const MEDIA_EXTS: [&str; 10] = ["png", "jpg", "jpeg", "webp", "bmp", "gif", "mp4", "mov", "webm", "mkv"];

fn has_ext(p: &std::path::Path, exts: &[&str]) -> bool {
    p.extension().is_some_and(|e| exts.contains(&e.to_string_lossy().to_lowercase().as_str()))
}

/// Files under `dir` (up to 3 levels deep) with one of `exts`.
fn scan(dir: &std::path::Path, exts: &[&str], depth: u32, out: &mut Vec<PathBuf>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        if p.is_dir() {
            if depth < 3 && !e.file_name().to_string_lossy().starts_with('.') {
                scan(&p, exts, depth + 1, out);
            }
        } else if has_ext(&p, exts) {
            out.push(p);
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LibraryFile {
    name: String,
    path: String,
    /// Which folder it came from ("Imported" for files copied into Klipno).
    folder: String,
}

/// Music and sounds: files imported into Klipno plus everything in the user's sound folders.
#[tauri::command]
async fn sound_library(app: AppHandle) -> CmdResult<Vec<LibraryFile>> {
    let imported = music_dir(&app)?;
    let folders = state(&app).settings.lock().unwrap().sound_folders.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut v = Vec::new();
        let mut add = |dir: &std::path::Path, label: String| {
            let mut files = Vec::new();
            scan(dir, &AUDIO_EXTS, 0, &mut files);
            files.sort_by_key(|p| p.file_name().unwrap_or_default().to_string_lossy().to_lowercase());
            v.extend(files.into_iter().map(|p| LibraryFile { name: p.file_stem().unwrap_or_default().to_string_lossy().into(), path: p.display().to_string(), folder: label.clone() }));
        };
        add(&imported, "Imported".into());
        for f in &folders {
            add(f, f.file_name().map_or_else(|| f.display().to_string(), |n| n.to_string_lossy().into_owned()));
        }
        v
    })
    .await
    .map_err(err)
}

/// Adds a folder to the Sounds library (it's scanned, never modified).
#[tauri::command]
fn add_sound_folder(app: AppHandle, path: PathBuf) -> CmdResult<()> {
    if !path.is_dir() {
        return Err("That folder doesn't exist".into());
    }
    let mut s = state(&app).settings.lock().unwrap().clone();
    if !s.sound_folders.contains(&path) {
        s.sound_folders.push(path.clone());
        persist_settings(&app, s)?;
    }
    let _ = app.asset_protocol_scope().allow_directory(&path, true);
    Ok(())
}

#[tauri::command]
fn remove_sound_folder(app: AppHandle, path: PathBuf) -> CmdResult<()> {
    let mut s = state(&app).settings.lock().unwrap().clone();
    s.sound_folders.retain(|f| f != &path);
    persist_settings(&app, s)?;
    Ok(())
}

/// Shows another app's clip folder in the Library where it is (nothing is copied or moved).
#[tauri::command]
fn link_folder(app: AppHandle, path: PathBuf) -> CmdResult<()> {
    if !path.is_dir() {
        return Err("That folder doesn't exist".into());
    }
    let mut s = state(&app).settings.lock().unwrap().clone();
    if !s.linked_folders.contains(&path) {
        s.linked_folders.push(path);
        persist_settings(&app, s)?;
    }
    let _ = app.emit("library-changed", ());
    Ok(())
}

/// Images and videos the user imported for edits (copies, like the sound library).
fn media_dir(app: &AppHandle) -> CmdResult<PathBuf> {
    Ok(app.path().app_config_dir().map_err(err)?.join("media"))
}

#[tauri::command]
fn list_media(app: AppHandle) -> CmdResult<Vec<LibraryFile>> {
    let mut files = Vec::new();
    scan(&media_dir(&app)?, &MEDIA_EXTS, 2, &mut files);
    files.sort_by_key(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok());
    files.reverse();
    Ok(files.into_iter().map(|p| LibraryFile { name: p.file_stem().unwrap_or_default().to_string_lossy().into(), path: p.display().to_string(), folder: "Media".into() }).collect())
}

#[tauri::command]
async fn import_media(app: AppHandle, paths: Vec<PathBuf>) -> CmdResult<()> {
    let dir = media_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        for p in paths {
            if !has_ext(&p, &MEDIA_EXTS) {
                return Err(format!("{} isn't an image or video Klipno can use", p.display()));
            }
            let stem = clips::sanitize_name(&p.file_stem().unwrap_or_default().to_string_lossy());
            let ext = p.extension().unwrap_or_default().to_string_lossy().to_lowercase();
            let out = clips::unique_path(&dir, if stem.is_empty() { "Media" } else { &stem }, &ext);
            std::fs::copy(&p, &out).map_err(err)?;
        }
        Ok(())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
fn remove_media(app: AppHandle, path: PathBuf) -> CmdResult<()> {
    if !path.starts_with(media_dir(&app)?) {
        return Err("That file isn't in Klipno's media library".into());
    }
    recycle(&[path])
}

/// Adds a song to the montage music library after checking FFmpeg can read its audio.
#[tauri::command]
async fn import_music(app: AppHandle, path: PathBuf) -> CmdResult<PathBuf> {
    let t = tools(&app)?;
    let dir = music_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        if montage::decode_mono(&t, &path, 1000).len() < 5000 {
            return Err("Can't use that file: it has no readable audio (or is under 5 seconds)".to_string());
        }
        std::fs::create_dir_all(&dir).map_err(err)?;
        let stem = clips::sanitize_name(&path.file_stem().unwrap_or_default().to_string_lossy());
        let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_else(|| "mp3".into());
        let out = clips::unique_path(&dir, if stem.is_empty() { "Song" } else { &stem }, &ext);
        std::fs::copy(&path, &out).map_err(err)?;
        Ok(out)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
fn remove_music(app: AppHandle, path: PathBuf) -> CmdResult<()> {
    // Only ever delete our own copies.
    if !path.starts_with(music_dir(&app)?) {
        return Err("That song isn't in Klipno's music library".into());
    }
    recycle(&[path])
}

/// Deletes a sound from one of the user's sound folders (to the Recycle Bin). Only files inside
/// a folder they added; the editor asks first.
#[tauri::command]
fn delete_sound_file(app: AppHandle, path: PathBuf) -> CmdResult<()> {
    let folders = state(&app).settings.lock().unwrap().sound_folders.clone();
    if !folders.iter().any(|f| path.starts_with(f)) || !has_ext(&path, &AUDIO_EXTS) {
        return Err("That file isn't in one of your sound folders".into());
    }
    recycle(&[path])
}

/// Which of these files still exist (the editor marks the rest as missing).
#[tauri::command]
fn files_exist(paths: Vec<PathBuf>) -> Vec<bool> {
    paths.iter().map(|p| p.is_file()).collect()
}

#[derive(Clone, Serialize)]
struct MontageProgress {
    pct: f64,
    label: String,
}

/// Resolves a music id (a music-library song) to its file.
fn resolve_music(app: &AppHandle, id: &str) -> CmdResult<Option<(PathBuf, Option<f64>)>> {
    if id.is_empty() {
        return Ok(None);
    }
    let _ = app;
    let p = PathBuf::from(id);
    if !p.is_file() || !has_ext(&p, &AUDIO_EXTS) {
        return Err("That song isn't there anymore".into());
    }
    Ok(Some((p, None)))
}

/// Throttled `edit-progress` events ({ pct, label }).
fn progress_emitter(app: &AppHandle) -> impl Fn(f64, &str) + Send + 'static {
    let app = app.clone();
    let last = Mutex::new(Instant::now() - Duration::from_secs(1));
    move |p, label| {
        let mut l = last.lock().unwrap();
        if p >= 1.0 || l.elapsed() > Duration::from_millis(100) {
            *l = Instant::now();
            let _ = app.emit("edit-progress", MontageProgress { pct: p, label: label.into() });
        }
    }
}

/// Builds an edit project: the best moment of each clip, cut on the music's beat.
#[tauri::command]
async fn auto_montage(app: AppHandle, request: montage::AutoRequest) -> CmdResult<montage::Sequence> {
    let t = tools(&app)?;
    let music = resolve_music(&app, &request.music)?;
    let progress = progress_emitter(&app);
    tauri::async_runtime::spawn_blocking(move || montage::auto(&t, &request, music, progress)).await.map_err(err)?.map_err(err)
}

/// Renders an edit project into the clips folder's "Montages" folder.
#[tauri::command]
async fn export_project(app: AppHandle, project: montage::Project, name: String, options: Option<montage::ExportOptions>) -> CmdResult<PathBuf> {
    if let Some(missing) = project.video.iter().filter(|v| v.text.is_none()).chain(&project.audio).map(|a| &a.file).find(|p| !p.is_file()) {
        return Err(format!("Something on the timeline no longer exists: {}", missing.display()));
    }
    let t = tools(&app)?;
    let s = state(&app).settings.lock().unwrap().clone();
    let backend = ffmpeg::resolve_backend(&s.encoder, &t);
    let options = options.unwrap_or_default();
    // The export dialog's codec wins over the recording codec from Settings.
    let pick = if options.codec.is_empty() { s.codec.clone() } else { options.codec.clone() };
    let codec = if pick == "av1" || pick == "hevc" { pick } else { "h264".into() };
    let dir = s.clips_dir.join("Montages");
    std::fs::create_dir_all(&dir).map_err(err)?;
    let stem = clips::sanitize_name(&name);
    let out = clips::unique_path(&dir, if stem.is_empty() { "Edit" } else { &stem }, "mp4");
    let out2 = out.clone();
    let progress = progress_emitter(&app);
    tauri::async_runtime::spawn_blocking(move || montage::render_with(&t, &backend, &codec, &project, &out2, &options, progress)).await.map_err(err)?.map_err(err)?;
    let _ = app.emit("library-changed", ());
    Ok(out)
}

/// Saved edits live next to the settings, one JSON file each.
fn projects_dir(app: &AppHandle) -> PathBuf {
    state(app).settings_path.parent().map(|d| d.join("projects")).unwrap_or_else(|| PathBuf::from("projects"))
}

/// A saved edit's file, from its name (only characters safe in a file name; never a path).
fn project_file(app: &AppHandle, name: &str) -> CmdResult<PathBuf> {
    let clean = clips::sanitize_name(name);
    if clean.is_empty() {
        return Err("Give the edit a name first".into());
    }
    Ok(projects_dir(app).join(format!("{clean}.klipedit")))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SavedProject {
    name: String,
    /// Milliseconds since the Unix epoch.
    modified: u64,
}

#[tauri::command]
fn list_projects(app: AppHandle) -> Vec<SavedProject> {
    let mut out: Vec<SavedProject> = std::fs::read_dir(projects_dir(&app))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "klipedit"))
        .map(|e| SavedProject {
            name: e.path().file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default(),
            modified: e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64),
        })
        .collect();
    out.sort_by(|a, b| b.modified.cmp(&a.modified));
    out
}

/// Saves an edit (written to a temp file first, so a crash never leaves half a project).
/// Returns the name it was saved under.
#[tauri::command]
fn save_project(app: AppHandle, name: String, data: String) -> CmdResult<String> {
    let path = project_file(&app, &name)?;
    std::fs::create_dir_all(path.parent().unwrap()).map_err(err)?;
    let tmp = path.with_extension("klipedit.tmp");
    std::fs::write(&tmp, data).map_err(err)?;
    std::fs::rename(&tmp, &path).map_err(err)?;
    Ok(path.file_stem().unwrap().to_string_lossy().into_owned())
}

#[tauri::command]
fn load_project(app: AppHandle, name: String) -> CmdResult<String> {
    std::fs::read_to_string(project_file(&app, &name)?).map_err(|e| format!("Couldn't open {name}: {e}"))
}

/// Deletes a saved edit (to the Recycle Bin).
#[tauri::command]
fn delete_project(app: AppHandle, name: String) -> CmdResult<()> {
    recycle(&[project_file(&app, &name)?])
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportScan {
    count: usize,
    bytes: u64,
    folders: Vec<String>,
    /// Space the library's drive needs to copy them, and what it has (None if unknown).
    /// A move on the same drive needs none.
    need_copy: u64,
    need_move: u64,
    free: Option<u64>,
}

/// Kept free on the library's drive during an import, so recording and saving clips still work.
const IMPORT_HEADROOM: u64 = 2 << 30;
/// Set by `cancel_import`; the running import stops safely at the next chance.
static IMPORT_CANCEL: AtomicBool = AtomicBool::new(false);
/// An import is running (only one at a time). It runs in the background while Klipno is used.
static IMPORT_RUNNING: AtomicBool = AtomicBool::new(false);
/// The running import's [done, total], for a window that (re)loads mid-import.
static IMPORT_PROGRESS: Mutex<Option<(usize, usize)>> = Mutex::new(None);

/// The running import's progress, if any.
#[tauri::command]
fn import_status() -> Option<(usize, usize)> {
    *IMPORT_PROGRESS.lock().unwrap()
}

/// Before Klipno exits: stops a running import safely and waits for it (its current copy is
/// discarded, the original stays), so quitting or updating never leaves a broken clip.
fn stop_import_and_wait() {
    if !IMPORT_RUNNING.load(Ordering::SeqCst) {
        return;
    }
    klog!("[import] stopping for exit");
    IMPORT_CANCEL.store(true, Ordering::SeqCst);
    let deadline = Instant::now() + Duration::from_secs(15);
    while IMPORT_RUNNING.load(Ordering::SeqCst) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Stops the running import. The clip being copied is discarded (its original stays put);
/// clips already imported stay.
#[tauri::command]
fn cancel_import() {
    IMPORT_CANCEL.store(true, Ordering::Relaxed);
}

/// What importing `source` would bring in (nothing is changed).
#[tauri::command]
async fn import_scan(app: AppHandle, source: PathBuf) -> CmdResult<ImportScan> {
    let lib = state(&app).settings.lock().unwrap().clips_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let plan = clips::import_plan(&source, &lib);
        let mut folders: Vec<String> = plan.iter().map(|p| p.1.clone()).collect();
        folders.sort();
        folders.dedup();
        ImportScan {
            count: plan.len(),
            bytes: plan.iter().map(|p| p.2).sum(),
            folders,
            need_copy: clips::import_needs(&plan, &lib, true),
            need_move: clips::import_needs(&plan, &lib, false),
            free: clips::free_space(&lib).map(|f| f.saturating_sub(IMPORT_HEADROOM)),
        }
    })
    .await
    .map_err(err)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ImportResult {
    imported: usize,
    failed: Vec<String>,
    /// Clips not imported because it stopped early (they're untouched where they were).
    left: usize,
    /// "cancelled" | "space" when it stopped early.
    stopped: Option<&'static str>,
}

/// Moves or copies another app's clips into the library. Progress: "import-progress" [done, total].
#[tauri::command]
async fn import_clips(app: AppHandle, source: PathBuf, copy: bool) -> CmdResult<ImportResult> {
    if IMPORT_RUNNING.swap(true, Ordering::SeqCst) {
        return Err("An import is already running.".into());
    }
    /// Marks the import finished however the work ends (even on a panic).
    struct Running;
    impl Drop for Running {
        fn drop(&mut self) {
            *IMPORT_PROGRESS.lock().unwrap() = None;
            IMPORT_RUNNING.store(false, Ordering::SeqCst);
        }
    }
    let running = Running;
    let lib = state(&app).settings.lock().unwrap().clips_dir.clone();
    let app2 = app.clone();
    IMPORT_CANCEL.store(false, Ordering::Relaxed);
    let res = tauri::async_runtime::spawn_blocking(move || -> Result<ImportResult, String> {
        let _running = running;
        let _ = std::fs::create_dir_all(&lib);
        clips::remove_unfinished_imports(&lib);
        let plan = clips::import_plan(&source, &lib);
        let room = |need: u64| clips::free_space(&lib).is_none_or(|f| f >= need.saturating_add(IMPORT_HEADROOM));
        let need = clips::import_needs(&plan, &lib, copy);
        if !room(need) {
            return Err(format!("Not enough free space: the import needs {:.1} GB, plus {} GB kept free for recording.", need as f64 / 1e9, IMPORT_HEADROOM >> 30));
        }
        let mut res = ImportResult { imported: 0, failed: Vec::new(), left: 0, stopped: None };
        let mut shown = Instant::now();
        for (k, (file, folder, size)) in plan.iter().enumerate() {
            *IMPORT_PROGRESS.lock().unwrap() = Some((k, plan.len()));
            let _ = app2.emit("import-progress", (k, plan.len()));
            // Imported clips show up in the Library as they arrive (at most once a second).
            if shown.elapsed() > Duration::from_secs(1) {
                shown = Instant::now();
                let _ = app2.emit("library-changed", ());
            }
            // Re-checked per clip: something else (recording, another app) may be filling the drive.
            let needs = if copy || !clips::same_drive(file, &lib) { *size } else { 0 };
            if IMPORT_CANCEL.load(Ordering::Relaxed) || !room(needs) {
                res.stopped = Some(if IMPORT_CANCEL.load(Ordering::Relaxed) { "cancelled" } else { "space" });
                res.left = plan.len() - k;
                break;
            }
            match clips::import_one(file, &lib, folder, copy, &IMPORT_CANCEL) {
                Ok(_) => res.imported += 1,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {
                    res.stopped = Some("cancelled");
                    res.left = plan.len() - k;
                    break;
                }
                Err(e) => res.failed.push(format!("{}: {e}", file.display())),
            }
        }
        klog!("[import] {} from {} ({} failed, {} left, stopped: {:?})", res.imported, source.display(), res.failed.len(), res.left, res.stopped);
        Ok(res)
    })
    .await
    .map_err(err)??;
    let _ = app.emit("library-changed", ());
    let _ = app.emit("import-finished", &res);
    Ok(res)
}

/// Where other clipping apps keep clips by default, for the ones that exist on this PC.
#[tauri::command]
fn import_sources() -> Vec<(String, PathBuf)> {
    let videos = std::env::var_os("USERPROFILE").map(PathBuf::from).unwrap_or_default().join("Videos");
    [
        ("Medal", videos.join("Medal")),
        ("Medal", PathBuf::from(r"C:\Medal")),
        ("Outplayed", videos.join("Overwolf").join("Outplayed")),
        ("AMD ReLive", videos.join("Radeon ReLive")),
        ("Xbox Game Bar", videos.join("Captures")),
        ("OBS / NVIDIA (Videos folder)", videos.clone()),
    ]
    .into_iter()
    .filter(|(_, p)| p.is_dir())
    .map(|(l, p)| (l.to_string(), p))
    .collect()
}

#[tauri::command]
async fn clip_meta(app: AppHandle, path: PathBuf) -> CmdResult<clips::ClipMeta> {
    let t = tools(&app)?;
    let cache = state(&app).cache_dir.join("thumbs");
    tauri::async_runtime::spawn_blocking(move || clips::meta(&t, &cache, &path)).await.map_err(err)?.map_err(err)
}

/// Is there a newer Klipno on GitHub?
#[tauri::command]
async fn check_update(app: AppHandle) -> CmdResult<updates::Update> {
    let current = app.package_info().version.to_string();
    tauri::async_runtime::spawn_blocking(move || updates::check(&current)).await.map_err(err)?.map_err(err)
}

/// Downloads and checks the new version, starts its installer (which updates Klipno and opens
/// it again), and closes Klipno.
#[tauri::command]
async fn install_update(app: AppHandle, setup_url: String, checksum_url: String) -> CmdResult<()> {
    if IMPORT_RUNNING.load(Ordering::SeqCst) {
        return Err("Clips are being imported. Stop the import or let it finish, then update.".into());
    }
    tauri::async_runtime::spawn_blocking(move || updates::install(&setup_url, &checksum_url)).await.map_err(err)?.map_err(err)?;
    klog!("[update] installer started; closing");
    app.exit(0);
    Ok(())
}

/// Installed fonts for text clips.
#[tauri::command]
async fn list_fonts() -> Vec<fonts::FontFile> {
    tauri::async_runtime::spawn_blocking(fonts::list).await.unwrap_or_default()
}

/// Audio levels for the editor's meters (see `clips::audio_peaks`).
#[tauri::command]
async fn audio_peaks(app: AppHandle, path: PathBuf) -> CmdResult<Vec<f32>> {
    let t = tools(&app)?;
    let cache = state(&app).cache_dir.join("thumbs");
    tauri::async_runtime::spawn_blocking(move || clips::audio_peaks(&t, &cache, &path)).await.map_err(err)?.map_err(err)
}

#[tauri::command]
async fn timeline_assets(app: AppHandle, path: PathBuf) -> CmdResult<clips::TimelineAssets> {
    let t = tools(&app)?;
    let cache = state(&app).cache_dir.join("thumbs");
    tauri::async_runtime::spawn_blocking(move || clips::timeline_assets(&t, &cache, &path)).await.map_err(err)?.map_err(err)
}

/// Moves files to the Recycle Bin and makes sure they're gone. Windows silently skips a file
/// another program still has open (a video playing in a preview, a player, an editor), and the
/// Recycle Bin call can report success anyway; so it checks, retries briefly (a preview may just
/// be letting go), and otherwise says which files are still open.
fn recycle(paths: &[PathBuf]) -> CmdResult<()> {
    for attempt in 0..4 {
        let left: Vec<&PathBuf> = paths.iter().filter(|p| p.exists()).collect();
        if left.is_empty() {
            return Ok(());
        }
        if attempt == 3 {
            let names: Vec<String> = left.iter().take(3).map(|p| p.file_name().unwrap_or_default().to_string_lossy().into_owned()).collect();
            return Err(format!(
                "{} {} still open in another program (or playing somewhere), so Windows won't move {} to the Recycle Bin. Close {} and try again: {}",
                left.len(),
                if left.len() == 1 { "file is" } else { "files are" },
                if left.len() == 1 { "it" } else { "them" },
                if left.len() == 1 { "it" } else { "them" },
                names.join(", ")
            ));
        }
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(400));
        }
        // An error here is usually the same lock; the check above decides.
        let _ = trash::delete_all(&left);
    }
    Ok(())
}

/// Moves clips to the Recycle Bin.
#[tauri::command]
async fn delete_clips(paths: Vec<PathBuf>) -> CmdResult<()> {
    if paths.is_empty() {
        return Ok(());
    }
    tauri::async_runtime::spawn_blocking(move || recycle(&paths)).await.map_err(err)?
}

#[tauri::command]
async fn rename_clip(app: AppHandle, path: PathBuf, name: String) -> CmdResult<PathBuf> {
    let new = clips::rename(&path, &name).map_err(err)?;
    state(&app).favorites.lock().unwrap().moved(&path, &new);
    Ok(new)
}

#[tauri::command]
fn show_in_folder(path: PathBuf) -> CmdResult<()> {
    use std::os::windows::process::CommandExt;
    // Explorer only understands `/select,"C:\path with spaces\file.mp4"`: the path quoted, the
    // switch not. A normal `.arg()` would quote the whole thing, and Explorer would then ignore
    // /select and just open a default window. It also wants backslashes.
    let target = path.to_string_lossy().replace('/', "\\");
    if !std::path::Path::new(&target).exists() {
        return Err("That clip no longer exists".into());
    }
    std::process::Command::new("explorer").raw_arg(format!("/select,\"{target}\"")).spawn().map_err(err)?;
    Ok(())
}

#[tauri::command]
fn open_clips_folder(st: State<AppState>) -> CmdResult<()> {
    let dir = st.settings.lock().unwrap().clips_dir.clone();
    let _ = std::fs::create_dir_all(&dir);
    std::process::Command::new("explorer").arg(dir).spawn().map_err(err)?;
    Ok(())
}

#[tauri::command]
async fn export_clip(app: AppHandle, mut request: editor::ExportRequest) -> CmdResult<PathBuf> {
    let t = tools(&app)?;
    {
        // A clip in a linked folder belongs to another app: edits made here go into Klipno's own
        // folder (same game folder), and its file is never replaced.
        let s = state(&app).settings.lock().unwrap().clone();
        if !request.input.starts_with(&s.clips_dir) {
            if let Some(game) = s.linked_folders.iter().find_map(|l| clips::linked_game_folder(l, &request.input)) {
                if request.replace_original {
                    return Err("This clip is in another app's folder, so Klipno won't overwrite it. Save it as a copy instead.".into());
                }
                request.out_dir = Some(if s.organize_by_app { s.clips_dir.join(clips::sanitize_name(&game)) } else { s.clips_dir.clone() });
            }
        }
    }
    let (backend, codec) = {
        let s = state(&app).settings.lock().unwrap().clone();
        (ffmpeg::resolve_backend(&s.encoder, &t), if s.codec == "av1" || s.codec == "hevc" { s.codec } else { "h264".into() })
    };
    let app2 = app.clone();
    let out = tauri::async_runtime::spawn_blocking(move || {
        let last = Mutex::new(Instant::now() - Duration::from_secs(1));
        editor::export(&t, &backend, &codec, &request, |p| {
            let mut l = last.lock().unwrap();
            if p >= 1.0 || l.elapsed() > Duration::from_millis(100) {
                *l = Instant::now();
                let _ = app2.emit("export-progress", p);
            }
        })
    })
    .await
    .map_err(err)?
    .map_err(err)?;
    let _ = app.emit("library-changed", &out);
    Ok(out)
}

#[tauri::command]
fn list_monitors() -> Vec<winutil::Output> {
    winutil::outputs()
}

#[tauri::command]
async fn list_mics() -> Vec<String> {
    audio::list_inputs()
}

#[tauri::command]
fn list_games(st: State<AppState>) -> Vec<games::Game> {
    let mut g = st.games.lock().unwrap().games.clone();
    g.sort_by(|a, b| b.last_seen.cmp(&a.last_seen));
    g
}

#[derive(serde::Serialize)]
struct RunningApp {
    exe: String,
    path: String,
    title: String,
}

/// Apps with a window right now, for "Add game": one entry per program, Klipno and the shell left out.
#[tauri::command]
fn running_apps() -> Vec<RunningApp> {
    let me = std::process::id();
    let mut apps: Vec<RunningApp> = winutil::windowed_apps()
        .into_iter()
        .filter(|(pid, ..)| *pid != me)
        .map(|(_, path, title)| RunningApp {
            exe: std::path::Path::new(&path).file_name().unwrap_or_default().to_string_lossy().to_lowercase(),
            path,
            title,
        })
        .filter(|a| !matches!(a.exe.as_str(), "explorer.exe" | "textinputhost.exe" | "shellexperiencehost.exe" | "searchhost.exe" | "startmenuexperiencehost.exe"))
        .collect();
    let mut seen = std::collections::HashSet::new();
    apps.retain(|a| seen.insert(a.exe.clone()));
    apps.sort_by_key(|a| a.title.to_lowercase());
    apps
}

#[tauri::command]
fn add_game(st: State<AppState>, path: PathBuf) -> CmdResult<games::Game> {
    st.games.lock().unwrap().add_manual(&path).ok_or_else(|| "Not a valid program".to_string())
}

#[tauri::command]
fn update_game(app: AppHandle, exe: String, enabled: Option<bool>, name: Option<String>) {
    state(&app).games.lock().unwrap().update(&exe, enabled, name);
    director_tick(&app);
}

#[tauri::command]
fn remove_game(app: AppHandle, exe: String) {
    state(&app).games.lock().unwrap().remove(&exe);
    director_tick(&app);
}

#[tauri::command]
async fn mic_test_start(app: AppHandle, device: String, params: micfx::MicParams, mode: String, keys: Vec<String>) -> CmdResult<()> {
    let st = state(&app);
    if let Some(mut old) = st.mic_test.lock().unwrap().take() {
        old.stop();
    }
    let app2 = app.clone();
    let binds = mictest::Binds { mode, keys };
    let test = mictest::MicTest::start(device, params, binds, move |levels| {
        let _ = app2.emit_to("main", "mic-level", levels);
    })
    .map_err(err)?;
    *st.mic_test.lock().unwrap() = Some(test);
    Ok(())
}

#[tauri::command]
fn mic_test_update(st: State<AppState>, params: micfx::MicParams) {
    if let Some(t) = st.mic_test.lock().unwrap().as_ref() {
        t.update(params);
    }
}

/// The push-to-talk / toggle mode and keys on screen, for the running test.
#[tauri::command]
fn mic_test_binds(st: State<AppState>, mode: String, keys: Vec<String>) {
    if let Some(t) = st.mic_test.lock().unwrap().as_ref() {
        t.set_binds(mictest::Binds { mode, keys });
    }
}

#[tauri::command]
async fn mic_test_stop(app: AppHandle) {
    let test = state(&app).mic_test.lock().unwrap().take();
    if let Some(mut t) = test {
        t.stop();
    }
}


/// Starts recording a test take (any length, up to 5 minutes).
#[tauri::command]
fn mic_test_record_start(app: AppHandle) -> CmdResult<()> {
    let st = state(&app);
    let test = st.mic_test.lock().unwrap();
    test.as_ref().ok_or("Start the microphone test first")?.capture_handle().start();
    Ok(())
}

/// Stops the test take; returns its length in seconds.
#[tauri::command]
fn mic_test_record_stop(app: AppHandle) -> CmdResult<f32> {
    let st = state(&app);
    let test = st.mic_test.lock().unwrap();
    test.as_ref().ok_or("The microphone test isn't running")?.capture_handle().stop().map_err(err)
}

/// The last take through the processing chain with these settings, as a WAV to play.
#[tauri::command]
async fn mic_test_render(app: AppHandle, params: micfx::MicParams) -> CmdResult<PathBuf> {
    let dir = state(&app).cache_dir.join("mictest");
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<PathBuf> {
        let samples = mictest::render(params)?;
        std::fs::create_dir_all(&dir)?;
        // Old renders are removed; unique names keep the webview from replaying a cached file.
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for e in rd.flatten() {
                let _ = std::fs::remove_file(e.path());
            }
        }
        let out = dir.join(format!("take_{}.wav", chrono::Local::now().format("%H%M%S%3f")));
        mictest::write_wav(&out, &samples)?;
        Ok(out)
    })
    .await
    .map_err(err)?
    .map_err(err)
}

/// Opens a folder in Explorer (to check it before importing). Folders only: never runs a file.
#[tauri::command]
fn open_folder(path: PathBuf) -> CmdResult<()> {
    if !path.is_dir() {
        return Err("That folder doesn't exist".into());
    }
    std::process::Command::new("explorer").arg(path).spawn().map_err(err)?;
    Ok(())
}

#[tauri::command]
fn open_logs_folder() -> CmdResult<()> {
    let dir = log::dir().ok_or("Logging isn't available")?;
    std::process::Command::new("explorer").arg(dir).spawn().map_err(err)?;
    Ok(())
}

#[tauri::command]
async fn list_outputs() -> Vec<String> {
    audio::list_outputs()
}

#[tauri::command]
fn open_saved_screenshot(app: AppHandle, path: PathBuf, edit: bool) -> CmdResult<()> {
    show_main(&app);
    app.emit_to("main", "open-screenshot", (&path, edit)).map_err(err)?;
    if let Some(w) = app.get_webview_window("overlay") {
        let st = state(&app);
        let mut shot = st.overlay_shot.lock().unwrap();
        if shot.as_ref() == Some(&path) {
            *shot = None;
            if let Ok(hwnd) = w.hwnd() {
                winutil::hide_window(hwnd.0 as isize);
            }
        }
    }
    Ok(())
}

/// Lets Settings preview the on-screen notification.
#[tauri::command]
fn test_overlay(app: AppHandle) {
    overlay(&app, "recording", "Recording {label}", "Press {key} to save a clip", &[("label", "Example Game".into()), ("key", hotkey_label(&app))], None);
}

// ---------------------------------------------------------------- app

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn set_mode_from_tray(app: &AppHandle, mode: &str) {
    let mut s = state(app).settings.lock().unwrap().clone();
    s.capture_mode = mode.into();
    let _ = persist_settings(app, s);
    let app = app.clone();
    std::thread::spawn(move || director_tick(&app));
}

/// Tray labels in order: save, games, desktop, off, open, quit.
fn tray_labels(lang: &str) -> [&'static str; 6] {
    match lang {
        "es" => ["Guardar clip", "Grabar juegos automáticamente", "Grabar escritorio", "Detener grabación", "Abrir Klipno", "Salir"],
        "ja" => ["クリップを保存", "ゲームを自動で録画", "デスクトップを録画", "録画を停止", "Klipno を開く", "終了"],
        "ko" => ["클립 저장", "게임 자동 녹화", "데스크톱 녹화", "녹화 중지", "Klipno 열기", "종료"],
        "th" => ["บันทึกคลิป", "บันทึกเกมอัตโนมัติ", "บันทึกเดสก์ท็อป", "หยุดบันทึก", "เปิด Klipno", "ออก"],
        _ => ["Save clip", "Record games automatically", "Record desktop", "Stop recording", "Open Klipno", "Quit"],
    }
}

fn tray_menu(app: &AppHandle, lang: &str) -> tauri::Result<Menu<tauri::Wry>> {
    let [save, games, desktop, off, open, quit] = tray_labels(lang);
    let save = MenuItem::with_id(app, "save", save, true, None::<&str>)?;
    let games = MenuItem::with_id(app, "mode_games", games, true, None::<&str>)?;
    let desktop = MenuItem::with_id(app, "mode_desktop", desktop, true, None::<&str>)?;
    let off = MenuItem::with_id(app, "mode_off", off, true, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", open, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", quit, true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    Menu::with_items(app, &[&save, &sep, &games, &desktop, &off, &sep2, &open, &quit])
}

/// The UI resolves the language (including "follow Windows") and tells the tray.
#[tauri::command]
fn set_tray_language(app: AppHandle, lang: String) -> Result<(), String> {
    let tray = app.tray_by_id("main").ok_or("no tray")?;
    tray.set_menu(Some(tray_menu(&app, &lang).map_err(|e| e.to_string())?)).map_err(|e| e.to_string())
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let menu = tray_menu(app, "en")?;
    TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().cloned().expect("app icon"))
        .tooltip("Klipno")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| match ev.id().as_ref() {
            "save" => trigger_save(app),
            "mode_games" => set_mode_from_tray(app, "games"),
            "mode_desktop" => set_mode_from_tray(app, "desktop"),
            "mode_off" => set_mode_from_tray(app, "off"),
            "open" => show_main(app),
            "quit" => {
                state(app).recorder.lock().unwrap().stop();
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // FFmpeg recorders must never outlive Klipno.
    if !winutil::kill_children_on_exit() {
        klog!("[klipno] couldn't set up child-process cleanup");
    }
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            let handle = app.handle().clone();
            if let Ok(dir) = app.path().app_log_dir() {
                log::init(dir);
            }
            klog!("[klipno] {} {} starting", app.package_info().name, app.package_info().version);
            let config_dir = app.path().app_config_dir()?;
            let cache_dir = app.path().app_cache_dir()?;
            let settings_path = config_dir.join("settings.json");
            let settings = Settings::load(&settings_path);
            if !settings_path.exists() {
                let _ = settings.save(&settings_path);
            }
            app.manage(AppState {
                recorder: Mutex::new(Recorder::new(cache_dir.join("buffer"))),
                games: Mutex::new(GameList::load(config_dir.join("games.json"))),
            favorites: Mutex::new(clips::Favorites::load(config_dir.join("favorites.json"))),
                settings: Mutex::new(settings.clone()),
                settings_path,
                cache_dir,
                tools: Mutex::new(None),
                tools_error: Mutex::new(None),
                target: Mutex::new(None),
                director: Mutex::new(None),
                restart: AtomicBool::new(false),
                last_press: Mutex::new(None),
                hotkey_error: Mutex::new(None),
                overlay_gen: AtomicU64::new(0),
                overlay_shot: Mutex::new(None),
                mic_test: Mutex::new(None),
                window_fallback: Mutex::new(Default::default()),
            });
            *state(&handle).recorder.lock().unwrap().mic_params.write().unwrap() = settings.mic_params();
            allow_asset_dirs(&handle, &settings);
            if let Err(e) = apply_hotkeys(&handle, &settings) {
                klog!("{e}");
            }
            build_tray(&handle)?;
            create_overlay(&handle)?;
            micbind::spawn(handle.clone());
            activity::spawn(handle.clone());
            sounds::warm_up();
            remove_old_music_cache(&handle);

            // Refresh the startup entry (the exe may have moved after an update/reinstall).
            if settings.launch_at_startup {
                let _ = winutil::set_run_at_startup(true);
            }
            if !std::env::args().any(|a| a == "--minimized") && !settings.start_minimized {
                show_main(&handle);
            }

            // Probing encoders takes a moment; do it off the UI thread.
            let h2 = handle.clone();
            std::thread::spawn(move || {
                match tools(&h2) {
                    Ok(t) => klog!("[klipno] {} · encoders: {:?}", t.version, t.backends),
                    Err(e) => klog!("[klipno] {e}"),
                }
                run_cleanup(&h2);
                spawn_director(h2);
            });
            Ok(())
        })
        .on_window_event(|window, ev| {
            if window.label() != "main" {
                return;
            }
            if let WindowEvent::CloseRequested { api, .. } = ev {
                let app = window.app_handle();
                if state(app).settings.lock().unwrap().close_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                } else {
                    state(app).recorder.lock().unwrap().stop();
                    app.exit(0);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_projects,
            audio_peaks,
            list_fonts,
            check_update,
            install_update,
            delete_sound_file,
            files_exist,
            save_project,
            load_project,
            delete_project,
            import_scan,
            import_clips,
            cancel_import,
            import_status,
            cleanup_preview,
            link_folder,
            open_folder,
            import_sources,
            get_settings,
            save_settings,
            set_capture_mode,
            set_replay_seconds,
            set_screenshot_options,
            set_monitor,
            get_status,
            save_clip,
            take_screenshot,
            area::area_frame,
            area::area_ready,
            area::area_heartbeat,
            area::area_finish,
            screenshots::copy_screenshots,
            screenshots::delete_screenshots,
            screenshots::favorite_screenshots,
            screenshots::rename_screenshot,
            screenshots::save_screenshot_edit,
            list_screenshots,
            open_screenshots_folder,
            list_sounds,
            running_apps,
            allow_sound_preview,
            sound_peaks,
            import_sound,
            remove_sound,
            list_clips,
            set_favorite,
            clip_durations,
            clip_inputs,
            auto_montage,
            export_project,
            sound_library,
            add_sound_folder,
            remove_sound_folder,
            list_media,
            import_media,
            remove_media,
            import_music,
            remove_music,
            clip_meta,
            timeline_assets,
            delete_clips,
            rename_clip,
            show_in_folder,
            open_clips_folder,
            export_clip,
            list_monitors,
            list_mics,
            list_games,
            add_game,
            update_game,
            remove_game,
            test_overlay,
            open_saved_screenshot,
            set_tray_language,
            mic_test_start,
            mic_test_update,
        mic_test_binds,
            mic_test_stop,
            mic_test_record_start,
            mic_test_record_stop,
            mic_test_render,
            preview_sound,
            open_logs_folder,
            list_outputs,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Klipno");

    app.run(|app, ev| {
        if let RunEvent::Exit = ev {
            stop_import_and_wait();
            if let Some(st) = app.try_state::<AppState>() {
                st.recorder.lock().unwrap().stop();
            }
        }
    });
}

#[cfg(test)]
mod screenshot_delay_tests {
    use super::{screenshot_delay, Settings};

    #[test]
    fn delay_respects_scope_and_limit() {
        let mut settings = Settings::default();
        assert_eq!(screenshot_delay(&settings, "area"), 0);
        settings.screenshot_delay = 5;
        for (scope, fullscreen, area) in [("both", 5, 5), ("area", 0, 5), ("fullscreen", 5, 0)] {
            settings.screenshot_delay_scope = scope.into();
            assert_eq!(screenshot_delay(&settings, "fullscreen"), fullscreen);
            assert_eq!(screenshot_delay(&settings, "area"), area);
        }
        settings.screenshot_delay = 61;
        assert_eq!(screenshot_delay(&settings, "fullscreen"), 60);
    }
}

#[cfg(test)]
mod recycle_tests {
    use super::recycle;

    /// A file another program holds open (no sharing, like a playing video) isn't silently
    /// "deleted": `recycle` reports it; once it's closed, it goes. Moves two tiny temp files to
    /// the real Recycle Bin, so it's not run by default.
    /// Run with: cargo test recycle_probe -- --ignored
    #[test]
    #[ignore]
    #[cfg(windows)]
    fn recycle_probe() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = std::env::temp_dir().join(format!("klipno_recycle_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (locked, free) = (dir.join("locked.mp4"), dir.join("free.mp4"));
        std::fs::write(&locked, b"x").unwrap();
        std::fs::write(&free, b"y").unwrap();
        let handle = std::fs::OpenOptions::new().read(true).share_mode(0).open(&locked).unwrap();
        let e = recycle(&[locked.clone(), free.clone()]).unwrap_err();
        assert!(e.contains("locked.mp4") && e.contains("still open"), "{e}");
        assert!(!free.exists(), "the other file still went");
        drop(handle);
        recycle(&[locked.clone()]).unwrap();
        assert!(!locked.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
