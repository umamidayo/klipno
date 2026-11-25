//! Microphone test: a live level meter and short A/B recordings (original vs processed),
//! using exactly the same processing chain as the recorder.

use crate::audio::{self, SAMPLE_RATE};
use crate::micfx::{Levels, MicParams, MicProcessor, SharedParams};
use anyhow::{anyhow, Result};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, RwLock};
use std::thread::JoinHandle;
use std::time::Duration;

struct Capture {
    want: usize,
    raw: Vec<f32>,
    processed: Vec<f32>,
    done: mpsc::Sender<(Vec<f32>, Vec<f32>)>,
}

pub struct MicTest {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    params: SharedParams,
    capture: Arc<Mutex<Option<Capture>>>,
}

impl MicTest {
    pub fn start(device: String, params: MicParams, on_level: impl Fn(Levels) + Send + 'static) -> Result<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let shared: SharedParams = Arc::new(RwLock::new(params));
        let capture: Arc<Mutex<Option<Capture>>> = Arc::new(Mutex::new(None));
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();

        let (stop2, shared2, capture2) = (stop.clone(), shared.clone(), capture.clone());
        let thread = std::thread::Builder::new().name("klipno-mictest".into()).spawn(move || {
            let mut processor = MicProcessor::new(shared2);
            let meter = processor.meter.clone();
            let (mut mono, mut out, mut raw) = (Vec::new(), Vec::new(), Vec::new());
            let handler = move |st: &[f32]| {
                mono.clear();
                mono.extend(st.chunks_exact(2).map(|c| (c[0] + c[1]) * 0.5));
                out.clear();
                raw.clear();
                processor.process(&mono, &mut out, Some(&mut raw));
                let mut cap = capture2.lock().unwrap();
                if let Some(c) = cap.as_mut() {
                    c.raw.extend_from_slice(&raw);
                    c.processed.extend_from_slice(&out);
                    if c.processed.len() >= c.want {
                        let c = cap.take().unwrap();
                        let _ = c.done.send((c.raw, c.processed));
                    }
                }
            };
            let host = cpal::default_host();
            let stream = match audio::find_input(&host, &device).and_then(|d| audio::open(&d, false, handler, Arc::new(AtomicBool::new(false)))) {
                Ok(s) => s,
                Err(e) => {
                    let _ = ready_tx.send(Err(e.to_string()));
                    return;
                }
            };
            let _ = ready_tx.send(Ok(()));
            while !stop2.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(33));
                on_level(meter.take());
            }
            drop(stream);
        })?;

        match ready_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(())) => Ok(Self { stop, thread: Some(thread), params: shared, capture }),
            Ok(Err(e)) => Err(anyhow!("Couldn't open the microphone: {e}")),
            Err(_) => Err(anyhow!("The microphone took too long to open")),
        }
    }

    pub fn update(&self, p: MicParams) {
        *self.params.write().unwrap() = p;
    }

    /// A handle that can record without holding on to the `MicTest` itself.
    pub fn capture_handle(&self) -> CaptureHandle {
        CaptureHandle(self.capture.clone())
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for MicTest {
    fn drop(&mut self) {
        self.stop();
    }
}

pub struct CaptureHandle(Arc<Mutex<Option<Capture>>>);

impl CaptureHandle {
    /// Records `secs` seconds; returns (original, processed) mono 48 kHz samples.
    pub fn record(&self, secs: f32) -> Result<(Vec<f32>, Vec<f32>)> {
        let (tx, rx) = mpsc::channel();
        let want = (secs * SAMPLE_RATE as f32) as usize;
        *self.0.lock().unwrap() = Some(Capture { want, raw: Vec::with_capacity(want), processed: Vec::with_capacity(want), done: tx });
        rx.recv_timeout(Duration::from_secs_f32(secs + 3.0)).map_err(|_| anyhow!("No audio arrived from the microphone"))
    }
}

/// Writes mono 48 kHz 16-bit PCM WAV.
pub fn write_wav(path: &Path, samples: &[f32]) -> Result<()> {
    let data_len = (samples.len() * 2) as u32;
    let mut f = std::io::BufWriter::new(std::fs::File::create(path)?);
    f.write_all(b"RIFF")?;
    f.write_all(&(36 + data_len).to_le_bytes())?;
    f.write_all(b"WAVEfmt ")?;
    f.write_all(&16u32.to_le_bytes())?; // fmt chunk size
    f.write_all(&1u16.to_le_bytes())?; // PCM
    f.write_all(&1u16.to_le_bytes())?; // mono
    f.write_all(&SAMPLE_RATE.to_le_bytes())?;
    f.write_all(&(SAMPLE_RATE * 2).to_le_bytes())?; // byte rate
    f.write_all(&2u16.to_le_bytes())?; // block align
    f.write_all(&16u16.to_le_bytes())?; // bits per sample
    f.write_all(b"data")?;
    f.write_all(&data_len.to_le_bytes())?;
    for s in samples {
        f.write_all(&((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes())?;
    }
    f.flush()?;
    Ok(())
}
