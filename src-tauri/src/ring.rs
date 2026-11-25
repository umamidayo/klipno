//! The replay ring buffer, on disk or in memory.
//!
//! * **Disk**: FFmpeg's segment muxer writes 2-second MPEG-TS files and overwrites the oldest
//!   (`segment_wrap`).
//! * **Memory**: FFmpeg writes one MPEG-TS stream to a pipe; a reader thread slices it into
//!   ~1 s chunks that each start on a keyframe (video) and carry a copy of the stream headers
//!   (PAT/PMT), so any run of consecutive chunks is a playable stream. Old chunks are dropped.
//!   Nothing touches the disk until a clip is saved.

use anyhow::{anyhow, Result};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

pub const SEGMENT_SECS: u32 = 2;
const PKT: usize = 188;
/// Program Association Table, FFmpeg's default PMT PID and the SDT PID.
const PSI_PIDS: [u16; 3] = [0x0000, 0x1000, 0x0011];
const CHUNK_SECS: f64 = 0.9;

#[derive(Clone)]
pub enum Ring {
    Disk(PathBuf),
    Memory(Arc<Mutex<MemRing>>),
}

struct Chunk {
    start: Instant,
    data: Vec<u8>,
}

pub struct MemRing {
    chunks: VecDeque<Chunk>,
    current: Option<Chunk>,
    psi: HashMap<u16, Vec<u8>>,
    keep: Duration,
    /// Video chunks must start on a keyframe; audio can split at any PES start.
    video: bool,
}

impl MemRing {
    pub fn new(keep_secs: f64, video: bool) -> Arc<Mutex<Self>> {
        Arc::new(Mutex::new(Self {
            chunks: VecDeque::new(),
            current: None,
            psi: HashMap::new(),
            keep: Duration::from_secs_f64(keep_secs),
            video,
        }))
    }

    fn push_packet(&mut self, p: &[u8], now: Instant) {
        let pid = (((p[1] & 0x1f) as u16) << 8) | p[2] as u16;
        if PSI_PIDS.contains(&pid) {
            self.psi.insert(pid, p.to_vec());
            if let Some(c) = self.current.as_mut() {
                c.data.extend_from_slice(p);
            }
            return;
        }
        let pusi = p[1] & 0x40 != 0;
        let afc = (p[3] >> 4) & 3;
        let random_access = afc & 2 != 0 && p[4] > 0 && p[5] & 0x40 != 0;
        let boundary = pusi && (!self.video || random_access);
        let due = self.current.as_ref().is_none_or(|c| now.duration_since(c.start).as_secs_f64() >= CHUNK_SECS);
        if boundary && due {
            if let Some(c) = self.current.take() {
                self.chunks.push_back(c);
            }
            let mut data = Vec::with_capacity(512 * 1024);
            for pid in PSI_PIDS {
                if let Some(pkt) = self.psi.get(&pid) {
                    data.extend_from_slice(pkt);
                }
            }
            data.extend_from_slice(p);
            self.current = Some(Chunk { start: now, data });
            while self.chunks.front().is_some_and(|c| now.duration_since(c.start) > self.keep) {
                self.chunks.pop_front();
            }
        } else if let Some(c) = self.current.as_mut() {
            c.data.extend_from_slice(p);
        }
        // Before the first boundary (e.g. waiting for a keyframe) packets are dropped.
    }

    pub fn bytes(&self) -> u64 {
        self.chunks.iter().chain(self.current.iter()).map(|c| c.data.len() as u64).sum()
    }
}

/// Reads an MPEG-TS stream (FFmpeg's stdout) into `ring` until EOF.
pub fn spawn_reader(mut src: impl Read + Send + 'static, ring: Arc<Mutex<MemRing>>) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut pending: Vec<u8> = Vec::with_capacity(PKT * 1024);
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = match src.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            pending.extend_from_slice(&buf[..n]);
            // Resync if needed: every packet starts with 0x47.
            let skip = pending.iter().position(|&b| b == 0x47).unwrap_or(pending.len());
            if skip > 0 {
                pending.drain(..skip);
            }
            let whole = pending.len() / PKT * PKT;
            if whole == 0 {
                continue;
            }
            let now = Instant::now();
            let mut r = ring.lock().unwrap();
            for p in pending[..whole].chunks_exact(PKT) {
                if p[0] == 0x47 {
                    r.push_packet(p, now);
                }
            }
            drop(r);
            pending.drain(..whole);
        }
    })
}

impl Ring {
    /// Writes (roughly) the newest `secs` seconds of the ring to `dest` as one MPEG-TS file.
    /// The live end is trimmed to whole PES packets. Returns the number of bytes written.
    pub fn join(&self, secs: f64, dest: &Path) -> Result<usize> {
        let mut f = std::io::BufWriter::new(std::fs::File::create(dest)?);
        let mut written = 0;
        match self {
            Ring::Disk(dir) => {
                let count = (secs / SEGMENT_SECS as f64).ceil() as usize + 1;
                let mut segs: Vec<(SystemTime, PathBuf)> = std::fs::read_dir(dir)?
                    .flatten()
                    .filter(|e| e.file_name().to_string_lossy().ends_with(".ts"))
                    .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
                    .collect();
                segs.sort();
                let take = &segs[segs.len().saturating_sub(count)..];
                for (i, (_, p)) in take.iter().enumerate() {
                    // FFmpeg opens files with full sharing, so reading the live segment is fine.
                    let data = std::fs::read(p)?;
                    let n = if i == take.len() - 1 { complete_ts_len(&data) } else { data.len() };
                    f.write_all(&data[..n])?;
                    written += n;
                }
            }
            Ring::Memory(ring) => {
                let r = ring.lock().unwrap();
                let since = Instant::now().checked_sub(Duration::from_secs_f64(secs + 1.0));
                let fresh = |c: &&Chunk| since.is_none_or(|s| c.start >= s);
                for c in r.chunks.iter().filter(fresh) {
                    f.write_all(&c.data)?;
                    written += c.data.len();
                }
                if let Some(c) = r.current.as_ref() {
                    let n = complete_ts_len(&c.data);
                    f.write_all(&c.data[..n])?;
                    written += n;
                }
            }
        }
        f.flush()?;
        if written == 0 {
            return Err(anyhow!("the buffer is empty"));
        }
        Ok(written)
    }

    /// Total bytes currently held (used to detect a capture that produces nothing).
    pub fn bytes(&self) -> u64 {
        match self {
            Ring::Disk(dir) => std::fs::read_dir(dir)
                .map(|rd| {
                    rd.flatten()
                        .filter(|e| e.file_name().to_string_lossy().ends_with(".ts"))
                        .filter_map(|e| e.metadata().ok())
                        .map(|m| m.len())
                        .sum()
                })
                .unwrap_or(0),
            Ring::Memory(r) => r.lock().unwrap().bytes(),
        }
    }
}

/// Length of the prefix of an MPEG-TS buffer that contains only complete PES packets.
/// Cuts at the earliest "last PES start" across elementary streams, so whichever frame
/// was still being written when we read it is dropped.
pub fn complete_ts_len(data: &[u8]) -> usize {
    let n = data.len() / PKT * PKT;
    let mut last_start: HashMap<u16, usize> = HashMap::new();
    for off in (0..n).step_by(PKT) {
        let p = &data[off..off + PKT];
        if p[0] != 0x47 || p[1] & 0x40 == 0 {
            continue; // not synced, or no payload_unit_start_indicator
        }
        let pid = (((p[1] & 0x1f) as u16) << 8) | p[2] as u16;
        let afc = (p[3] >> 4) & 3;
        let mut start = 4;
        if afc & 2 != 0 {
            start += 1 + p[4] as usize;
        }
        if afc & 1 == 0 || start + 3 > PKT {
            continue;
        }
        if p[start..start + 3] == [0, 0, 1] {
            last_start.insert(pid, off);
        }
    }
    last_start.values().copied().min().unwrap_or(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packet(pid: u16, pusi: bool, rai: bool) -> Vec<u8> {
        let mut p = vec![0xffu8; PKT];
        p[0] = 0x47;
        p[1] = ((pid >> 8) as u8 & 0x1f) | if pusi { 0x40 } else { 0 };
        p[2] = pid as u8;
        if rai {
            p[3] = 0x30; // adaptation field + payload
            p[4] = 1;
            p[5] = 0x40;
            p[6..9].copy_from_slice(&[0, 0, 1]);
        } else {
            p[3] = 0x10;
            if pusi {
                p[4..7].copy_from_slice(&[0, 0, 1]);
            }
        }
        p
    }

    #[test]
    fn memory_chunks_start_on_keyframes_with_headers() {
        let ring = MemRing::new(10.0, true);
        let t = Instant::now();
        let mut r = ring.lock().unwrap();
        r.push_packet(&packet(0, true, false), t); // PAT
        r.push_packet(&packet(0x1000, true, false), t); // PMT
        r.push_packet(&packet(0x100, true, false), t); // P-frame before any keyframe: dropped
        r.push_packet(&packet(0x100, true, true), t); // keyframe -> chunk 1
        r.push_packet(&packet(0x100, false, false), t);
        r.push_packet(&packet(0x100, true, true), t + Duration::from_millis(500)); // too soon: same chunk
        r.push_packet(&packet(0x100, true, true), t + Duration::from_secs(1)); // -> chunk 2
        assert_eq!(r.chunks.len(), 1);
        let c1 = &r.chunks[0].data;
        assert_eq!(c1.len(), PKT * 5, "PAT+PMT + 3 video packets");
        assert_eq!(&c1[1..3], &[0x40, 0x00], "chunk starts with the PAT");
        let c2 = &r.current.as_ref().unwrap().data;
        assert_eq!(c2.len(), PKT * 3, "chunk 2 also carries PAT+PMT");
    }

    #[test]
    fn memory_ring_drops_old_chunks() {
        let ring = MemRing::new(2.0, false);
        let t = Instant::now();
        let mut r = ring.lock().unwrap();
        for i in 0..10 {
            r.push_packet(&packet(0x101, true, false), t + Duration::from_secs(i));
        }
        assert!(r.chunks.len() <= 3, "kept {} chunks", r.chunks.len());
    }
}
