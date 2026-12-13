use crate::manifest::{PluginManifest, CURRENT_ABI_VERSION};
use flate2::read::GzDecoder;
use omniview_core::AppError;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

pub const MAX_PLUGIN_ENTRY_BYTES: u64 = 128 * 1024 * 1024;
/// Caps for plugin archives: total decompressed bytes and entry count, so a
/// small .tgz cannot expand without bound (zip-bomb style).
pub const MAX_PLUGIN_ARCHIVE_TOTAL_BYTES: u64 = 256 * 1024 * 1024;
pub const MAX_PLUGIN_ARCHIVE_ENTRIES: usize = 1_024;
const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
const MAX_TAR_LONGNAME_BYTES: u64 = 4 * 1024;

pub(crate) fn is_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
}

static TEMP_SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Creates a fresh, unpredictable temp file next to `out_path` with
/// `create_new`, so a pre-planted symlink at a guessed path is never followed.
fn create_temp_sibling(out_path: &Path) -> Result<(PathBuf, File), AppError> {
    let parent = out_path.parent().unwrap_or_else(|| Path::new("."));
    for _ in 0..16 {
        let seq = TEMP_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let candidate = parent.join(format!(
            ".omniview-tmp-{}-{nanos}-{seq}",
            std::process::id()
        ));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => return Ok((candidate, file)),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(AppError::internal(format!("create plugin tmp: {e}"))),
        }
    }
    Err(AppError::internal("create plugin tmp: name collision"))
}

pub fn sha256_file(path: &Path) -> Result<String, AppError> {
    sha256_file_bounded(path, MAX_PLUGIN_ENTRY_BYTES)
}

/// Hashes a file, refusing anything larger than `max_bytes` (checked before
/// and during the read, so a growing file cannot bypass the cap).
pub fn sha256_file_bounded(path: &Path, max_bytes: u64) -> Result<String, AppError> {
    if is_symlink(path) {
        return Err(AppError::corrupted_document("plugin entry is a symlink"));
    }
    let meta = fs::metadata(path).map_err(|e| AppError::internal(format!("stat sha256: {e}")))?;
    if !meta.is_file() || meta.len() > max_bytes {
        return Err(AppError::corrupted_document(
            "plugin entry exceeds size cap",
        ));
    }
    let mut file = File::open(path).map_err(|e| AppError::internal(format!("open sha256: {e}")))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| AppError::internal(format!("read sha256: {e}")))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > max_bytes {
            return Err(AppError::corrupted_document(
                "plugin entry exceeds size cap",
            ));
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

pub fn verify_plugin_dir(
    plugin_dir: &Path,
    expected_id: &str,
) -> Result<(PluginManifest, PathBuf), AppError> {
    let (manifest, entry_path) = read_plugin_manifest(plugin_dir, expected_id)?;
    let actual_sha = sha256_file(&entry_path)?;
    if !actual_sha.eq_ignore_ascii_case(manifest.sha256.trim()) {
        return Err(AppError::plugin_verification_failed(expected_id));
    }
    Ok((manifest, entry_path))
}

/// Parses and structurally validates a plugin manifest and entry path
/// without hashing the entry; callers compare a (possibly cached) hash
/// against both the manifest and their trusted pin.
pub fn read_plugin_manifest(
    plugin_dir: &Path,
    expected_id: &str,
) -> Result<(PluginManifest, PathBuf), AppError> {
    if is_symlink(plugin_dir) {
        return Err(AppError::plugin_verification_failed(expected_id));
    }
    let manifest_path = plugin_dir.join("manifest.json");
    if is_symlink(&manifest_path) {
        return Err(AppError::plugin_verification_failed(expected_id));
    }
    let manifest_meta =
        fs::metadata(&manifest_path).map_err(|_| AppError::plugin_not_installed(expected_id))?;
    if !manifest_meta.is_file() || manifest_meta.len() > MAX_MANIFEST_BYTES {
        return Err(AppError::plugin_verification_failed(expected_id));
    }
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|_| AppError::plugin_not_installed(expected_id))?;
    let manifest: PluginManifest = serde_json::from_str(&raw)
        .map_err(|_| AppError::plugin_verification_failed(expected_id))?;

    if manifest.id != expected_id
        || manifest.abi_version != CURRENT_ABI_VERSION
        || manifest.version.is_empty()
        || manifest.version.len() > 64
        || manifest.platform.is_empty()
        || manifest.platform.len() > 64
        || manifest.min_app_version.len() > 64
        || manifest.sha256.len() != 64
        || !manifest.sha256.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(AppError::plugin_verification_failed(expected_id));
    }

    // Reject path traversal in entry name
    if manifest.entry.is_empty()
        || manifest.entry.len() > 128
        || manifest.entry.contains('/')
        || manifest.entry.contains('\\')
        || manifest.entry.contains("..")
        || manifest.entry.contains(':')
    {
        return Err(AppError::plugin_verification_failed(expected_id));
    }

    let entry_path = plugin_dir.join(&manifest.entry);
    // The entry must be a regular file inside the plugin dir, not a symlink
    // to elsewhere (which could be swapped after verification).
    if is_symlink(&entry_path) || !entry_path.is_file() {
        return Err(AppError::plugin_verification_failed(expected_id));
    }
    let canon_dir = fs::canonicalize(plugin_dir)
        .map_err(|_| AppError::plugin_verification_failed(expected_id))?;
    let canon_entry = fs::canonicalize(&entry_path)
        .map_err(|_| AppError::plugin_verification_failed(expected_id))?;
    if canon_entry.parent() != Some(canon_dir.as_path()) {
        return Err(AppError::plugin_verification_failed(expected_id));
    }

    Ok((manifest, entry_path))
}

/// Minimal pure-Rust POSIX ustar `.tgz` extractor extracting a single target binary safely.
pub fn extract_entry_from_tgz(
    tgz_path: &Path,
    target_filename: &str,
    out_path: &Path,
) -> Result<(), AppError> {
    if is_symlink(tgz_path) {
        return Err(AppError::corrupted_document("plugin archive is a symlink"));
    }
    let archive_meta =
        fs::metadata(tgz_path).map_err(|e| AppError::internal(format!("stat tgz: {e}")))?;
    if !archive_meta.is_file() || archive_meta.len() > MAX_PLUGIN_ARCHIVE_TOTAL_BYTES {
        return Err(AppError::corrupted_document(
            "plugin archive exceeds size cap",
        ));
    }
    let file = File::open(tgz_path).map_err(|e| AppError::internal(format!("open tgz: {e}")))?;
    let mut gz = GzDecoder::new(file);
    let mut header = [0u8; 512];
    let mut long_name_override: Option<String> = None;
    let mut entry_count: usize = 0;
    let mut total_decompressed: u64 = 0;

    loop {
        if !read_exact_or_eof(&mut gz, &mut header)? {
            break;
        }
        if header.iter().all(|&b| b == 0) {
            break;
        }

        let name_raw = parse_tar_cstr(&header[0..100]);
        let prefix_raw = parse_tar_cstr(&header[345..500]);
        let typeflag = header[156];
        let size = parse_tar_size(&header[124..136])
            .ok_or_else(|| AppError::corrupted_document("invalid tar entry size"))?;
        if size > MAX_PLUGIN_ENTRY_BYTES {
            return Err(AppError::corrupted_document("tar entry exceeds 128MB cap"));
        }
        entry_count += 1;
        if entry_count > MAX_PLUGIN_ARCHIVE_ENTRIES {
            return Err(AppError::corrupted_document("tar entry count exceeds cap"));
        }
        total_decompressed = total_decompressed.saturating_add(size);
        if total_decompressed > MAX_PLUGIN_ARCHIVE_TOTAL_BYTES {
            return Err(AppError::corrupted_document(
                "tar decompressed total exceeds cap",
            ));
        }

        let padded = size.div_ceil(512) * 512;
        let padding_len = padded - size;

        if typeflag == b'L' {
            if size > MAX_TAR_LONGNAME_BYTES {
                return Err(AppError::corrupted_document("tar longname exceeds cap"));
            }
            let mut name_buf = vec![0u8; size as usize];
            gz.read_exact(&mut name_buf)
                .map_err(|e| AppError::corrupted_document(format!("read tar longname: {e}")))?;
            skip_exact(&mut gz, padding_len)?;
            let name = String::from_utf8(name_buf)
                .map_err(|_| AppError::corrupted_document("tar longname is not utf8"))?;
            long_name_override = Some(name.trim_end_matches('\0').to_string());
            continue;
        }

        let full_name = if let Some(over) = long_name_override.take() {
            over
        } else if prefix_raw.is_empty() {
            name_raw
        } else {
            format!("{prefix_raw}/{name_raw}")
        };

        let is_match = (typeflag == b'0' || typeflag == 0)
            && !full_name.contains("..")
            && full_name
                .rsplit('/')
                .next()
                .map(|leaf| leaf.eq_ignore_ascii_case(target_filename))
                .unwrap_or(false);

        if is_match {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| AppError::internal(format!("mkdir plugin out: {e}")))?;
            }
            let (tmp_path, mut out_file) = create_temp_sibling(out_path)?;
            let write_result = (|| -> Result<(), AppError> {
                let mut remaining = size;
                let mut buf = [0u8; 64 * 1024];
                while remaining > 0 {
                    let take = (remaining as usize).min(buf.len());
                    gz.read_exact(&mut buf[..take])
                        .map_err(|e| AppError::corrupted_document(format!("extract tgz: {e}")))?;
                    out_file
                        .write_all(&buf[..take])
                        .map_err(|e| AppError::internal(format!("write plugin tmp: {e}")))?;
                    remaining -= take as u64;
                }
                out_file
                    .flush()
                    .map_err(|e| AppError::internal(format!("flush plugin tmp: {e}")))?;
                out_file
                    .sync_all()
                    .map_err(|e| AppError::internal(format!("sync plugin tmp: {e}")))?;
                Ok(())
            })();
            drop(out_file);
            if let Err(err) = write_result {
                let _ = fs::remove_file(&tmp_path);
                return Err(err);
            }
            // Remove a pre-existing entry (including a planted symlink, which
            // remove_file unlinks rather than follows) before publishing.
            if fs::symlink_metadata(out_path).is_ok() {
                let _ = fs::remove_file(out_path);
            }
            if let Err(err) = fs::rename(&tmp_path, out_path) {
                let _ = fs::remove_file(&tmp_path);
                return Err(AppError::internal(format!("rename plugin entry: {err}")));
            }
            return Ok(());
        }

        skip_exact(&mut gz, padded)?;
    }

    Err(AppError::corrupted_document(format!(
        "target entry {target_filename} not found in archive"
    )))
}

fn read_exact_or_eof<R: Read>(reader: &mut R, buf: &mut [u8]) -> Result<bool, AppError> {
    let mut read = 0usize;
    while read < buf.len() {
        match reader.read(&mut buf[read..]) {
            Ok(0) if read == 0 => return Ok(false),
            Ok(0) => return Err(AppError::corrupted_document("truncated tar header")),
            Ok(n) => read += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(AppError::corrupted_document(format!("read tar: {e}"))),
        }
    }
    Ok(true)
}

fn skip_exact<R: Read>(reader: &mut R, mut bytes: u64) -> Result<(), AppError> {
    let mut scratch = [0u8; 16 * 1024];
    while bytes > 0 {
        let to_read = (bytes as usize).min(scratch.len());
        let n = reader
            .read(&mut scratch[..to_read])
            .map_err(|e| AppError::corrupted_document(format!("skip tar: {e}")))?;
        if n == 0 {
            return Err(AppError::corrupted_document("unexpected EOF in tar stream"));
        }
        bytes -= n as u64;
    }
    Ok(())
}

fn parse_tar_cstr(slice: &[u8]) -> String {
    let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
    String::from_utf8_lossy(&slice[..end]).trim().to_string()
}

fn parse_tar_size(slice: &[u8]) -> Option<u64> {
    if slice.first().copied() == Some(0x80) {
        // GNU/POSIX base-256 extension
        let mut val = 0u64;
        for &b in &slice[1..] {
            val = (val << 8) | u64::from(b);
        }
        return Some(val);
    }
    let s = parse_tar_cstr(slice);
    if s.is_empty() {
        return Some(0);
    }
    u64::from_str_radix(s.trim(), 8).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;
    use std::time::UNIX_EPOCH;

    fn tar_header(name: &str, size: u64, typeflag: u8) -> [u8; 512] {
        let mut h = [0u8; 512];
        let nb = name.as_bytes();
        h[..nb.len().min(100)].copy_from_slice(&nb[..nb.len().min(100)]);
        h[100..107].copy_from_slice(b"000755\0");
        let sz = format!("{size:011o}\0");
        h[124..136].copy_from_slice(sz.as_bytes());
        h[156] = typeflag;
        h[257..263].copy_from_slice(b"ustar\0");
        h
    }

    fn write_tgz(path: &Path, entries: &[(String, Vec<u8>, u8)]) {
        let file = File::create(path).unwrap();
        let mut gz = GzEncoder::new(file, Compression::default());
        for (name, payload, typeflag) in entries {
            gz.write_all(&tar_header(name, payload.len() as u64, *typeflag))
                .unwrap();
            gz.write_all(payload).unwrap();
            let pad = (512 - payload.len() % 512) % 512;
            gz.write_all(&vec![0u8; pad]).unwrap();
        }
        gz.write_all(&[0u8; 1024]).unwrap();
        gz.finish().unwrap();
    }

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "omniview_verify_{label}_{}",
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn tgz_entry_count_and_longname_are_capped() {
        let dir = temp_dir("caps");
        // Too many entries.
        let many: Vec<(String, Vec<u8>, u8)> = (0..=MAX_PLUGIN_ARCHIVE_ENTRIES)
            .map(|i| (format!("f{i}.txt"), Vec::new(), b'0'))
            .collect();
        let tgz = dir.join("many.tgz");
        write_tgz(&tgz, &many);
        assert!(extract_entry_from_tgz(&tgz, "target.dll", &dir.join("target.dll")).is_err());

        // Oversized longname allocation is refused before allocating.
        let tgz = dir.join("longname.tgz");
        write_tgz(
            &tgz,
            &[(
                "././@LongLink".to_string(),
                vec![b'a'; (MAX_TAR_LONGNAME_BYTES + 1) as usize],
                b'L',
            )],
        );
        assert!(extract_entry_from_tgz(&tgz, "target.dll", &dir.join("target.dll")).is_err());

        // Normal extraction still works and leaves no temp files behind.
        let tgz = dir.join("ok.tgz");
        write_tgz(
            &tgz,
            &[("bin/target.dll".to_string(), b"MZ-ok".to_vec(), b'0')],
        );
        let out = dir.join("target.dll");
        extract_entry_from_tgz(&tgz, "target.dll", &out).unwrap();
        assert_eq!(fs::read(&out).unwrap(), b"MZ-ok");
        assert!(fs::read_dir(&dir).unwrap().flatten().all(|e| !e
            .file_name()
            .to_string_lossy()
            .starts_with(".omniview-tmp-")));
        let _ = fs::remove_dir_all(&dir);
    }
}
