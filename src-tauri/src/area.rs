//! In-memory screenshot selection. Only the capture worker waits for the UI.
use crate::winutil;
use std::sync::{Arc, Mutex, atomic::{AtomicU64, Ordering}, mpsc};
use std::time::{Duration, Instant};
use tauri::{AppHandle, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

type Rect = [u32; 4];
type Selection = Result<Option<Rect>, String>;

enum Event {
    Ready,
    Heartbeat,
    Done(Selection),
}

fn wait_for_selection(
    rx: &mpsc::Receiver<Event>,
    timeout: Duration,
    cancelled: impl Fn() -> bool,
) -> Selection {
    let started = Instant::now();
    let mut last_seen = started;
    loop {
        if cancelled() { return Ok(None); }
        if started.elapsed() >= Duration::from_secs(600) {
            return Err("Area selection timed out".into());
        }
        let remaining = timeout.saturating_sub(last_seen.elapsed());
        if remaining.is_zero() {
            return Err("Area selector stopped responding".into());
        }
        match rx.recv_timeout(remaining.min(Duration::from_millis(50))) {
            Ok(Event::Done(result)) => return result,
            Ok(Event::Heartbeat) => last_seen = Instant::now(),
            Ok(Event::Ready) | Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(None),
        }
    }
}

struct Pending {
    label: String,
    png: Arc<Vec<u8>>,
    size: (u32, u32),
    previous: Option<Rect>,
    tx: mpsc::Sender<Event>,
}

static NEXT: AtomicU64 = AtomicU64::new(1);
static PENDING: Mutex<Option<Pending>> = Mutex::new(None);
static LAST: Mutex<Option<((u32, u32), Rect)>> = Mutex::new(None);

fn with_pending<T>(window: &WebviewWindow, f: impl FnOnce(&Pending) -> T) -> Result<T, String> {
    let guard = PENDING.lock().unwrap();
    let pending = guard.as_ref().filter(|p| p.label == window.label())
        .ok_or_else(|| "No active selection for this window".to_string())?;
    Ok(f(pending))
}

#[tauri::command]
pub async fn area_frame(window: WebviewWindow) -> Result<tauri::ipc::Response, String> {
    let png = with_pending(&window, |p| Arc::clone(&p.png))?;
    Ok(tauri::ipc::Response::new(png.as_ref().clone()))
}

#[tauri::command]
pub fn area_ready(window: WebviewWindow) -> Result<Option<Rect>, String> {
    with_pending(&window, |p| {
        let _ = p.tx.send(Event::Ready);
        p.previous
    })
}

#[tauri::command]
pub fn area_heartbeat(window: WebviewWindow) -> Result<(), String> {
    with_pending(&window, |p| {
        let _ = p.tx.send(Event::Heartbeat);
    })
}

fn valid([x, y, w, h]: Rect, (width, height): (u32, u32)) -> bool {
    w > 0 && h > 0 && x < width && y < height && w <= width - x && h <= height - y
}

#[tauri::command]
pub fn area_finish(window: WebviewWindow, rect: Option<Rect>, failed: bool) -> Result<(), String> {
    with_pending(&window, |p| {
        let result = if failed {
            Err("Couldn’t load screenshot".into())
        } else if rect.is_some_and(|r| !valid(r, p.size)) {
            Err("Invalid screenshot area".into())
        } else {
            Ok(rect)
        };
        let _ = p.tx.send(Event::Done(result));
    })
}

#[cfg(test)]
mod tests {
    use super::{valid, wait_for_selection, Event};
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn stalled_selector_returns_an_error() {
        let (_tx, rx) = mpsc::channel();
        let result = wait_for_selection(&rx, Duration::from_millis(10), || false);
        assert_eq!(result.unwrap_err(), "Area selector stopped responding");
    }

    #[test]
    fn native_escape_cancels_without_webview_input() {
        let (_tx, rx) = mpsc::channel();
        assert_eq!(wait_for_selection(&rx, Duration::from_secs(1), || true), Ok(None));
    }

    #[test]
    fn disconnected_selector_cancels_cleanly() {
        let (tx, rx) = mpsc::channel();
        drop(tx);
        assert_eq!(wait_for_selection(&rx, Duration::from_secs(1), || false), Ok(None));
    }

    #[test]
    fn repeated_selections_accept_heartbeats_and_independent_results() {
        for i in 0..100 {
            let (tx, rx) = mpsc::channel();
            let rect = (i % 2 == 0).then_some([i, 0, 100, 80]);
            tx.send(Event::Heartbeat).unwrap();
            tx.send(Event::Ready).unwrap();
            tx.send(Event::Done(Ok(rect))).unwrap();
            assert_eq!(wait_for_selection(&rx, Duration::from_secs(1), || false), Ok(rect));
        }
    }

    #[test]
    fn accepts_edge_pixels_and_rejects_invalid_selections() {
        let size = (1920, 1080);
        assert!(valid([0, 0, 1920, 1080], size));
        assert!(valid([1919, 1079, 1, 1], size));
        for rect in [[0, 0, 0, 10], [0, 0, 1, 0], [1919, 0, 2, 1], [0, 1080, 1, 1], [1, 1, u32::MAX, 2]] {
            assert!(!valid(rect, size));
        }
    }
}

pub fn select(
    app: &AppHandle,
    png: Vec<u8>,
    monitor: Option<isize>,
    remember: bool,
) -> Result<Option<(Vec<u8>, [u32; 4])>, String> {
    let size = image::ImageReader::with_format(std::io::Cursor::new(&png), image::ImageFormat::Png)
        .into_dimensions().map_err(|_| "Couldn’t load screenshot".to_string())?;
    let monitor = monitor.unwrap_or_else(|| {
        let hwnd = unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
        winutil::monitor_of(hwnd as isize)
    });
    let bounds = winutil::monitor_rect(monitor).ok_or("Screenshot monitor unavailable")?;
    // A unique label keeps late calls from a closing webview out of the next session.
    let label = format!("area-selector-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    let (tx, rx) = mpsc::channel();
    let png = Arc::new(png);
    {
        let mut pending = PENDING.lock().unwrap();
        if pending.is_some() {
            return Err("An area selection is already open".into());
        }
        let mut last = LAST.lock().unwrap();
        if !remember { *last = None; }
        let previous = (*last).filter(|(s, _)| *s == size).map(|(_, r)| r);
        *pending = Some(Pending { label: label.clone(), png: Arc::clone(&png), size, previous, tx: tx.clone() });
    }

    // Keep all fallible setup inside this block so every exit clears the frame.
    let mut created = None;
    let result = (|| -> Selection {
        let window = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
            .title("Klipno")
            .visible(false)
            .decorations(false)
            .shadow(false)
            .resizable(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .disable_drag_drop_handler()
            .build().map_err(|e| e.to_string())?;
        let window = created.insert(window);
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed) {
                let _ = tx.send(Event::Done(Ok(None)));
            }
        });
        // Move before sizing so a monitor DPI transition cannot scale the final size.
        window.set_position(PhysicalPosition::new(bounds.left, bounds.top)).map_err(|e| e.to_string())?;
        window.set_size(PhysicalSize::new((bounds.right - bounds.left) as u32, (bounds.bottom - bounds.top) as u32))
            .map_err(|e| e.to_string())?;
        match rx.recv_timeout(Duration::from_secs(30)) {
            Ok(Event::Ready) => {}
            Ok(Event::Done(result)) => return result,
            Ok(Event::Heartbeat) | Err(_) => return Err("Couldn’t load screenshot".into()),
        }
        window.show().map_err(|e| e.to_string())?;
        window.set_focus().map_err(|e| e.to_string())?;
        crate::klog!("[screenshot] area selector ready, {}x{}", size.0, size.1);
        wait_for_selection(&rx, Duration::from_secs(15), || {
            use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_ESCAPE};
            unsafe { GetAsyncKeyState(VK_ESCAPE as i32) < 0 }
        })
    })();
    PENDING.lock().unwrap().take();
    if let Some(window) = created {
        let _ = window.hide();
        if let Err(e) = window.destroy() {
            crate::klog!("[screenshot] selector teardown failed: {e}");
        }
    }
    if remember {
        if let Ok(Some(rect)) = &result {
            *LAST.lock().unwrap() = Some((size, *rect));
        }
    }
    Ok(result?.map(|rect| (Arc::unwrap_or_clone(png), rect)))
}
