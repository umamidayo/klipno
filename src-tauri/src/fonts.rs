//! Installed fonts for text clips: family and style names read from each file's `name` table
//! (only the few bytes needed, so listing a few hundred fonts is quick).

use serde::Serialize;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct FontFile {
    pub family: String,
    pub style: String,
    pub file: PathBuf,
}

/// Every installed font (system-wide and the user's own), sorted by family; read once per run.
pub fn list() -> Vec<FontFile> {
    static FONTS: OnceLock<Vec<FontFile>> = OnceLock::new();
    FONTS
        .get_or_init(|| {
            let mut dirs = vec![std::env::var_os("WINDIR").map_or_else(|| PathBuf::from(r"C:\Windows"), PathBuf::from).join("Fonts")];
            if let Some(local) = std::env::var_os("LOCALAPPDATA") {
                dirs.push(PathBuf::from(local).join(r"Microsoft\Windows\Fonts"));
            }
            let mut out: Vec<FontFile> = dirs
                .iter()
                .flat_map(|d| std::fs::read_dir(d).into_iter().flatten().flatten())
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|x| matches!(x.to_string_lossy().to_lowercase().as_str(), "ttf" | "otf" | "ttc")))
                .filter_map(|p| names(&p).map(|(family, style)| FontFile { family, style, file: p }))
                .filter(|f| !f.family.is_empty() && !f.family.starts_with('.'))
                .collect();
            out.sort_by(|a, b| a.family.to_lowercase().cmp(&b.family.to_lowercase()).then(a.style.cmp(&b.style)));
            out.dedup_by(|a, b| a.family == b.family && a.style == b.style);
            out
        })
        .clone()
}

fn u16_at(b: &[u8], i: usize) -> Option<u16> {
    Some(u16::from_be_bytes([*b.get(i)?, *b.get(i + 1)?]))
}
fn u32_at(b: &[u8], i: usize) -> Option<u32> {
    Some(u32::from_be_bytes([*b.get(i)?, *b.get(i + 1)?, *b.get(i + 2)?, *b.get(i + 3)?]))
}
fn read_at(f: &mut File, at: u64, n: usize) -> Option<Vec<u8>> {
    let mut buf = vec![0; n];
    f.seek(SeekFrom::Start(at)).ok()?;
    f.read_exact(&mut buf).ok()?;
    Some(buf)
}

/// (family, style) of a font file (the first font of a collection).
pub fn names(path: &Path) -> Option<(String, String)> {
    let mut f = File::open(path).ok()?;
    let head = read_at(&mut f, 0, 16)?;
    let base = if &head[0..4] == b"ttcf" { u32_at(&head, 12)? as u64 } else { 0 };
    let dir = read_at(&mut f, base, 12)?;
    let tables = u16_at(&dir, 4)? as usize;
    let records = read_at(&mut f, base + 12, tables * 16)?;
    let (offset, length) = (0..tables).find_map(|t| (&records[t * 16..t * 16 + 4] == b"name").then(|| (u32_at(&records, t * 16 + 8), u32_at(&records, t * 16 + 12))))?;
    let table = read_at(&mut f, offset? as u64, (length? as usize).min(1 << 20))?;
    let count = u16_at(&table, 2)? as usize;
    let strings = u16_at(&table, 4)? as usize;
    // Best name for an id: Windows English (UTF-16), then any Windows, then Mac Roman.
    let get = |id: u16| -> Option<String> {
        let mut best: Option<(u8, String)> = None;
        for r in 0..count {
            let at = 6 + r * 12;
            let (platform, encoding, language, name_id) = (u16_at(&table, at)?, u16_at(&table, at + 2)?, u16_at(&table, at + 4)?, u16_at(&table, at + 6)?);
            if name_id != id {
                continue;
            }
            let (len, off) = (u16_at(&table, at + 8)? as usize, u16_at(&table, at + 10)? as usize);
            let raw = table.get(strings + off..strings + off + len)?;
            let (rank, text) = match (platform, encoding) {
                (3, 1 | 10) => (if language == 0x409 { 3 } else { 2 }, String::from_utf16_lossy(&raw.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect::<Vec<_>>())),
                (1, 0) => (1, raw.iter().map(|&c| c as char).collect()),
                _ => continue,
            };
            if best.as_ref().is_none_or(|b| rank > b.0) {
                best = Some((rank, text));
            }
        }
        best.map(|b| b.1.trim().to_string()).filter(|s| !s.is_empty())
    };
    // Typographic names (16/17) group weights under one family, like Windows' font picker.
    let family = get(16).or_else(|| get(1))?;
    let style = get(17).or_else(|| get(2)).unwrap_or_else(|| "Regular".into());
    Some((family, style))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_installed_font_names() {
        let windir = std::env::var_os("WINDIR").map_or_else(|| PathBuf::from(r"C:\Windows"), PathBuf::from);
        let arial = windir.join(r"Fonts\arial.ttf");
        if !arial.is_file() {
            return; // Not on Windows.
        }
        assert_eq!(names(&arial), Some(("Arial".into(), "Regular".into())));
        assert_eq!(names(&windir.join(r"Fonts\arialbd.ttf")), Some(("Arial".into(), "Bold".into())));
        let all = list();
        assert!(all.len() > 20, "{}", all.len());
        assert!(all.iter().any(|f| f.family == "Segoe UI"));
    }
}
