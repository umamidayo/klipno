use super::{directory, Settings, Target};
use anyhow::{ensure, bail, Context, Result};
use image::{DynamicImage, ImageFormat};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use tempfile::NamedTempFile;

// Serialize file changes with the read-modify-write cycle of the directory index.
static STORE: Mutex<()> = Mutex::new(());

pub(super) fn lock() -> MutexGuard<'static, ()> {
    STORE.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub(super) struct Details {
    pub(super) game: String,
    pub(super) favorite: bool,
}

type Index = BTreeMap<String, Details>;
const INDEX: &str = ".klipno-screenshots.json";

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true; // Includes junctions and other reparse points.
        }
    }
    meta.is_symlink()
}

pub(super) fn check_directory(dir: &Path) -> Result<()> {
    ensure!(dir.is_absolute(), "Expected an absolute screenshot directory");
    ensure!(!dir.components().any(|c| matches!(c, Component::ParentDir)), "Directory traversal is not allowed");
    for ancestor in dir.ancestors().collect::<Vec<_>>().into_iter().rev() {
        match fs::symlink_metadata(ancestor) {
            Ok(meta) => ensure!(meta.is_dir() && !linked(&meta), "Invalid screenshot directory: {}", ancestor.display()),
            Err(e) if e.kind() == ErrorKind::NotFound => break,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

fn regular_file(path: &Path, meta: &fs::Metadata) -> Result<()> {
    ensure!(meta.is_file() && !linked(meta), "Expected a regular file");
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle};
        let file = fs::File::open(path)?;
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        // SAFETY: file owns the live handle and the output is read only on success.
        let count = unsafe {
            if GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) == 0 {
                return Err(std::io::Error::last_os_error().into());
            }
            info.assume_init().nNumberOfLinks
        };
        ensure!(count == 1, "Hard links are not allowed");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(meta.nlink() == 1, "Hard links are not allowed: {}", path.display());
    }
    Ok(())
}

fn valid_name(name: &str) -> Result<()> {
    ensure!(!name.trim().is_empty() && !name.ends_with([' ', '.']) &&
        !name.chars().any(|c| c.is_control() || "<>:\"/\\|?*".contains(c)), "Invalid screenshot name");
    let base = name.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
    let device = base.strip_prefix("COM").or_else(|| base.strip_prefix("LPT"));
    ensure!(!matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$") &&
        !device.is_some_and(|s| s.chars().count() == 1 && "0123456789¹²³".contains(s)), "Reserved screenshot name");
    Ok(())
}

fn filename(path: &Path) -> Result<&str> {
    path.file_name().and_then(|n| n.to_str()).context("Invalid screenshot filename")
}

fn format(ext: &str) -> Result<ImageFormat> {
    match ext.to_ascii_lowercase().as_str() {
        "png" => Ok(ImageFormat::Png),
        "jpg" | "jpeg" => Ok(ImageFormat::Jpeg),
        "webp" => Ok(ImageFormat::WebP),
        _ => bail!("Unsupported screenshot format"),
    }
}

fn extension(path: &Path) -> Result<&str> {
    path.extension().and_then(|s| s.to_str()).context("Missing screenshot extension")
}

pub(super) fn check_image(dir: &Path, path: &Path) -> Result<fs::Metadata> {
    let name = filename(path)?;
    valid_name(name)?;
    ensure!(dir.join(name).as_os_str() == path.as_os_str(), "Expected a file directly in the screenshot directory");
    format(extension(path)?)?;
    let meta = fs::symlink_metadata(path)?;
    regular_file(path, &meta)?;
    Ok(meta)
}

pub(super) fn validate(dir: &Path, paths: &[PathBuf]) -> Result<()> {
    ensure!(!paths.is_empty(), "No screenshots selected");
    let mut seen = HashSet::new();
    for path in paths {
        check_image(dir, path)?;
        ensure!(seen.insert(fs::canonicalize(path)?), "Duplicate screenshot");
    }
    Ok(())
}

pub(super) fn read_metadata(dir: &Path) -> Result<Index> {
    let path = dir.join(INDEX);
    match fs::symlink_metadata(&path) {
        Ok(meta) => regular_file(&path, &meta)?,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Index::new()),
        Err(e) => return Err(e.into()),
    }
    Ok(serde_json::from_reader(fs::File::open(path)?).context("Invalid screenshot metadata")?)
}

fn write_metadata(dir: &Path, index: &Index) -> Result<()> {
    let mut tmp = NamedTempFile::new_in(dir)?;
    serde_json::to_writer(tmp.as_file_mut(), index)?;
    tmp.as_file().sync_all()?;
    tmp.persist(dir.join(INDEX))?;
    Ok(())
}

fn transform(png: &[u8], area: Option<[u32; 4]>, height: u32) -> Result<DynamicImage> {
    let mut img = image::load_from_memory_with_format(png, ImageFormat::Png)?;
    if let Some([x, y, w, h]) = area {
        ensure!(w > 0 && h > 0 && x.checked_add(w).is_some_and(|r| r <= img.width()) &&
            y.checked_add(h).is_some_and(|b| b <= img.height()), "Invalid screenshot crop");
        img = img.crop_imm(x, y, w, h);
    }
    if height > 0 && height < img.height() {
        let old = u64::from(img.height());
        let width = ((u64::from(img.width()) * u64::from(height) + old / 2) / old).max(1);
        img = img.resize_exact(width as u32, height, image::imageops::FilterType::Lanczos3);
    }
    Ok(img)
}

fn encode(dir: &Path, img: DynamicImage, fmt: ImageFormat) -> Result<NamedTempFile> {
    let mut tmp = NamedTempFile::new_in(dir)?;
    let output = tmp.as_file_mut();
    match fmt {
        ImageFormat::Jpeg => image::codecs::jpeg::JpegEncoder::new_with_quality(output, 95)
            .encode_image(&img.into_rgb8())?,
        ImageFormat::WebP => DynamicImage::ImageRgba8(img.into_rgba8()).write_to(output, fmt)?,
        ImageFormat::Png => {
            use image::codecs::png::{CompressionType, FilterType, PngEncoder};
            use image::ImageEncoder;
            use std::io::{BufWriter, Write};
            let mut writer = BufWriter::with_capacity(128 * 1024, output);
            PngEncoder::new_with_quality(&mut writer, CompressionType::Fast, FilterType::Sub)
                .write_image(img.as_bytes(), img.width(), img.height(), img.color().into())?;
            writer.flush()?;
        }
        _ => img.write_to(output, fmt)?,
    }
    tmp.as_file().sync_all()?;
    Ok(tmp)
}

fn publish(dir: &Path, stem: &str, ext: &str, mut tmp: NamedTempFile, details: Details) -> Result<PathBuf> {
    let mut index = read_metadata(dir)?;
    for i in 0..10000 {
        let name = if i == 0 { format!("{stem}.{ext}") } else { format!("{stem} ({i}).{ext}") };
        let path = dir.join(&name);
        match tmp.persist_noclobber(&path) {
            Ok(file) => drop(file),
            Err(e) if e.error.kind() == ErrorKind::AlreadyExists => {
                tmp = e.file;
                continue;
            }
            Err(e) => return Err(e.into()),
        }
        index.insert(name, details);
        if let Err(e) = write_metadata(dir, &index) {
            fs::remove_file(&path).context("Could not roll back screenshot after metadata failure")?;
            return Err(e);
        }
        return Ok(path);
    }
    bail!("Could not find a free screenshot filename")
}

pub fn save_capture(settings: &Settings, target: Option<&Target>, png: &[u8], area: Option<[u32; 4]>) -> Result<PathBuf> {
    let dir = directory(settings);
    let fmt = format(&settings.screenshot_format)?;
    let ext = match fmt { ImageFormat::Jpeg => "jpg", ImageFormat::WebP => "webp", _ => "png" };
    let stamp = chrono::Local::now().format("Screenshot %Y-%m-%d %H-%M-%S%.3f").to_string();
    check_directory(&dir)?;
    fs::create_dir_all(&dir)?;
    check_directory(&dir)?;
    // FFmpeg already produced a PNG. Keep it intact when no pixels need changing.
    let tmp = if fmt == ImageFormat::Png && area.is_none() && settings.screenshot_height == 0 {
        use std::io::Write;
        image::ImageReader::with_format(std::io::Cursor::new(png), ImageFormat::Png).into_dimensions()?;
        ensure!(png.ends_with(b"\x00\x00\x00\x00IEND\xaeB\x60\x82"), "Incomplete screenshot PNG");
        let mut tmp = NamedTempFile::new_in(&dir)?;
        tmp.as_file_mut().write_all(png)?;
        tmp.as_file().sync_all()?;
        tmp
    } else {
        encode(&dir, transform(png, area, settings.screenshot_height)?, fmt)?
    };
    let details = Details {
        game: target.map_or_else(|| "Desktop".to_owned(), |t| t.label.clone()),
        favorite: false,
    };
    let _guard = lock();
    publish(&dir, &stamp, ext, tmp, details)
}

pub(super) fn favorite(dir: &Path, paths: &[PathBuf], on: bool) -> Result<()> {
    validate(dir, paths)?;
    let mut index = read_metadata(dir)?;
    for path in paths {
        index.entry(filename(path)?.to_owned()).or_default().favorite = on;
    }
    write_metadata(dir, &index)
}

pub(super) fn delete(dir: &Path, paths: &[PathBuf]) -> Result<()> {
    validate(dir, paths)?;
    let mut index = read_metadata(dir)?;
    let result = crate::recycle(paths).map_err(anyhow::Error::msg);
    // A batch can be partially recycled before the shell reports an error.
    let mut changed = false;
    for path in paths {
        if !path.try_exists()? {
            changed |= index.remove(filename(path)?).is_some();
        }
    }
    if changed {
        write_metadata(dir, &index)?;
    }
    result?;
    Ok(())
}

// MoveFileEx without MOVEFILE_REPLACE_EXISTING fails if another process wins the name.
#[cfg(windows)]
fn move_unique(from: &Path, to: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let (src, dst) = (wide(from), wide(to));
    // SAFETY: both terminated buffers live through the synchronous API call.
    if unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), 0) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

#[cfg(not(windows))]
fn move_unique(from: &Path, to: &Path) -> Result<()> {
    fs::hard_link(from, to)?;
    if let Err(e) = fs::remove_file(from) {
        fs::remove_file(to)?;
        return Err(e.into());
    }
    Ok(())
}

pub(super) fn rename(dir: &Path, path: &Path, name: &str) -> Result<PathBuf> {
    check_image(dir, path)?;
    valid_name(name)?;
    let dest = dir.join(format!("{name}.{}", extension(path)?));
    if dest == path {
        return Ok(dest);
    }
    let mut index = read_metadata(dir)?;
    let details = index.remove(filename(path)?).unwrap_or_default();
    index.insert(filename(&dest)?.to_owned(), details);
    move_unique(path, &dest)?;
    if let Err(e) = write_metadata(dir, &index) {
        move_unique(&dest, path).context("Failed to roll back screenshot rename")?;
        return Err(e);
    }
    Ok(dest)
}

pub(super) fn edit(dir: &Path, path: &Path, data: &[u8], overwrite: bool) -> Result<PathBuf> {
    check_image(dir, path)?;
    let ext = extension(path)?;
    let tmp = encode(dir, transform(data, None, 0)?, format(ext)?)?;
    if overwrite {
        check_image(dir, path)?;
        tmp.persist(path)?;
        return Ok(path.to_owned());
    }
    let details = read_metadata(dir)?.remove(filename(path)?).unwrap_or_default();
    let stem = path.file_stem().and_then(|s| s.to_str()).context("Invalid filename")?;
    publish(dir, &format!("{stem} - Copy"), ext, tmp, details)
}

pub fn copy_images(paths: &[PathBuf]) -> Result<()> {
    let dir = paths.first().and_then(|p| p.parent()).context("No screenshots selected")?;
    check_directory(dir)?;
    validate(dir, paths)?;
    if let [path] = paths {
        let image = image::open(path)?.into_rgba8();
        arboard::Clipboard::new()?.set_image(arboard::ImageData {
            width: image.width() as usize,
            height: image.height() as usize,
            bytes: image.into_raw().into(),
        })?;
    } else {
        arboard::Clipboard::new()?.set().file_list(paths)?;
    }
    Ok(())
}
