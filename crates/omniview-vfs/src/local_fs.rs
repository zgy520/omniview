use omniview_core::{
    AppError, LiveResourceStat, ReadSeek, ResourceHandle, ResourceKind, ResourceUri, VfsEntry,
    VfsProvider,
};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use url::Url;

/// Maximum entries returned by one `list_dir` call.
pub const MAX_LIST_DIR_ENTRIES: usize = 2_000;

/// Canonicalizes an existing path (resolving symlinks/junctions and `.`/`..`),
/// stripping the Windows verbatim `\\?\` prefix so the result round-trips
/// through `file://` URIs. Preserves the underlying `io::Error` (e.g.
/// `PermissionDenied` vs `NotFound`).
fn canonicalize_existing(path: &Path) -> io::Result<PathBuf> {
    fs::canonicalize(path).map(strip_verbatim_prefix)
}

#[cfg(windows)]
fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path
}

#[cfg(not(windows))]
fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    path
}

/// Lexically normalizes `.` and redundant separators without touching the
/// filesystem (for paths that do not exist yet).
fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        out.push(".");
    }
    out
}

/// Converts an OS filesystem path to a canonical `file://` `ResourceUri`.
/// Existing paths are canonicalized first, so symlink/junction aliases of the
/// same file map to one identity URI. This adapter is the ONLY boundary
/// allowed to touch OS `PathBuf` <-> `file://` conversion.
pub fn uri_from_local_path(path: &Path) -> Result<ResourceUri, AppError> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| AppError::internal(format!("cwd: {e}")))?
            .join(path)
    };
    let resolved = canonicalize_existing(&abs).unwrap_or_else(|_| normalize_lexical(&abs));

    let url = if resolved.is_dir() {
        Url::from_directory_path(&resolved)
    } else {
        Url::from_file_path(&resolved)
    }
    .map_err(|()| AppError::invalid_uri(&resolved.to_string_lossy()))?;

    ResourceUri::parse(url.as_str())
}

/// Converts a `file://` `ResourceUri` back to a local `PathBuf`.
///
/// Rejects any decoded path that still contains a `..` component. Valid URIs never carry `..`
/// segments, but percent-encoded separators inside one segment (`..%5C..%5Cx`) only turn into
/// real separators during decoding, so the check must run on the decoded path.
pub fn uri_to_local_path(uri: &ResourceUri) -> Result<PathBuf, AppError> {
    if uri.scheme() != "file" {
        return Err(AppError::unsupported_scheme(uri.scheme()));
    }
    let parsed = Url::parse(uri.as_str()).map_err(|_| AppError::invalid_uri(uri.as_str()))?;
    let path = parsed
        .to_file_path()
        .map_err(|()| AppError::invalid_uri(uri.as_str()))?;
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(AppError::invalid_uri(uri.as_str()));
    }
    #[cfg(windows)]
    {
        // Reject NTFS alternate-data-stream colons and reserved device names
        // in any component past the drive prefix.
        for component in path.components() {
            if let std::path::Component::Normal(name) = component {
                let text = name.to_string_lossy();
                if text.contains(':') {
                    return Err(AppError::invalid_uri(uri.as_str()));
                }
                let stem = text.split('.').next().unwrap_or("").to_ascii_uppercase();
                if matches!(
                    stem.as_str(),
                    "CON"
                        | "PRN"
                        | "AUX"
                        | "NUL"
                        | "COM1"
                        | "COM2"
                        | "COM3"
                        | "COM4"
                        | "COM5"
                        | "COM6"
                        | "COM7"
                        | "COM8"
                        | "COM9"
                        | "LPT1"
                        | "LPT2"
                        | "LPT3"
                        | "LPT4"
                        | "LPT5"
                        | "LPT6"
                        | "LPT7"
                        | "LPT8"
                        | "LPT9"
                ) {
                    return Err(AppError::invalid_uri(uri.as_str()));
                }
            }
        }
    }
    Ok(normalize_lexical(&path))
}

fn open_shared_readonly_file(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_SHARE_READ (1) | FILE_SHARE_WRITE (2) | FILE_SHARE_DELETE (4)
        opts.share_mode(0x0000_0001 | 0x0000_0002 | 0x0000_0004);
    }
    opts.open(path)
}

fn map_io_err(uri: &ResourceUri, err: io::Error) -> AppError {
    match err.kind() {
        io::ErrorKind::NotFound => AppError::file_not_found(uri.as_str()),
        io::ErrorKind::PermissionDenied => AppError::permission_denied(uri.as_str()),
        _ => AppError::internal(format!("io error: {}", err.kind())),
    }
}

pub struct LocalFileHandle {
    uri: ResourceUri,
    path: PathBuf,
    size_bytes: Option<u64>,
}

impl ResourceHandle for LocalFileHandle {
    fn uri(&self) -> &ResourceUri {
        &self.uri
    }

    fn try_local_path(&self) -> Option<&Path> {
        Some(&self.path)
    }

    fn size_bytes(&self) -> Option<u64> {
        self.size_bytes
    }

    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
        let file = open_shared_readonly_file(&self.path).map_err(|e| map_io_err(&self.uri, e))?;
        Ok(Box::new(file))
    }

    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        let file = open_shared_readonly_file(&self.path).map_err(|e| map_io_err(&self.uri, e))?;
        Ok(Box::new(file))
    }

    fn live_stat(&self) -> Result<Option<LiveResourceStat>, AppError> {
        let meta = fs::metadata(&self.path).map_err(|e| map_io_err(&self.uri, e))?;
        let modified_unix_nanos = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos());
        let created_unix_nanos = meta
            .created()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos());
        Ok(Some(LiveResourceStat {
            size_bytes: meta.len(),
            modified_unix_nanos,
            created_unix_nanos,
        }))
    }
}

#[derive(Debug, Default)]
pub struct LocalFsProvider;

impl VfsProvider for LocalFsProvider {
    fn scheme(&self) -> &'static str {
        "file"
    }

    fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
        let requested = uri_to_local_path(uri)?;
        // Canonical identity: symlink/junction aliases resolve to one URI.
        let path = canonicalize_existing(&requested).map_err(|e| map_io_err(uri, e))?;
        let meta = fs::metadata(&path).map_err(|e| map_io_err(uri, e))?;
        let kind = if meta.is_dir() {
            ResourceKind::Directory
        } else {
            ResourceKind::File
        };
        let canonical_uri = uri_from_local_path(&path)?;
        let parent_uri = path.parent().and_then(|p| uri_from_local_path(p).ok());
        // Display name keeps the name the user asked for; identity is canonical.
        let name = requested
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| {
                path.file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| path.to_string_lossy().into_owned())
            });
        let modified_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64);

        Ok(VfsEntry {
            uri: canonical_uri,
            parent_uri,
            name,
            kind,
            size_bytes: if meta.is_file() {
                Some(meta.len())
            } else {
                None
            },
            modified_at,
        })
    }

    fn list_dir(&self, dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError> {
        let requested = uri_to_local_path(dir_uri)?;
        let dir_path = canonicalize_existing(&requested).map_err(|e| map_io_err(dir_uri, e))?;
        if !dir_path.is_dir() {
            return Err(AppError::invalid_uri(dir_uri.as_str()));
        }
        let parent_uri = uri_from_local_path(&dir_path).ok();
        let entries = fs::read_dir(&dir_path).map_err(|e| map_io_err(dir_uri, e))?;
        let mut out = Vec::new();
        for entry_res in entries {
            if out.len() >= MAX_LIST_DIR_ENTRIES {
                break;
            }
            let entry = entry_res.map_err(|e| map_io_err(dir_uri, e))?;
            // DirEntry metadata avoids a second path lookup; broken links
            // and unreadable entries are skipped, not fatal.
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let child_path = entry.path();
            let Ok(child_uri) = uri_from_local_path(&child_path) else {
                continue;
            };
            let kind = if meta.is_dir() {
                ResourceKind::Directory
            } else {
                ResourceKind::File
            };
            let modified_at = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64);
            out.push(VfsEntry {
                uri: child_uri,
                parent_uri: parent_uri.clone(),
                name: entry.file_name().to_string_lossy().into_owned(),
                kind,
                size_bytes: if meta.is_file() {
                    Some(meta.len())
                } else {
                    None
                },
                modified_at,
            });
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
        let requested = uri_to_local_path(uri)?;
        let path = canonicalize_existing(&requested).map_err(|e| map_io_err(uri, e))?;
        let meta = fs::metadata(&path).map_err(|e| map_io_err(uri, e))?;
        if !meta.is_file() {
            return Err(AppError::invalid_uri(uri.as_str()));
        }
        Ok(Box::new(LocalFileHandle {
            uri: uri_from_local_path(&path)?,
            path,
            size_bytes: Some(meta.len()),
        }))
    }

    fn open_read_within(
        &self,
        base_dir_uri: &ResourceUri,
        uri: &ResourceUri,
    ) -> Result<Box<dyn ResourceHandle>, AppError> {
        let base_requested = uri_to_local_path(base_dir_uri)?;
        let base =
            canonicalize_existing(&base_requested).map_err(|e| map_io_err(base_dir_uri, e))?;
        if !base.is_dir() {
            return Err(AppError::invalid_uri(base_dir_uri.as_str()));
        }
        let requested = uri_to_local_path(uri)?;
        let target = canonicalize_existing(&requested).map_err(|e| map_io_err(uri, e))?;
        // Boundary check on canonical paths: a symlink/junction inside the
        // base directory that points outside is an escape, not a resource.
        if !target.starts_with(&base) {
            return Err(AppError::invalid_uri(uri.as_str()));
        }
        let meta = fs::metadata(&target).map_err(|e| map_io_err(uri, e))?;
        if !meta.is_file() {
            return Err(AppError::invalid_uri(uri.as_str()));
        }
        Ok(Box::new(LocalFileHandle {
            uri: uri_from_local_path(&target)?,
            path: target,
            size_bytes: Some(meta.len()),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Seek, SeekFrom, Write};

    #[test]
    fn round_trips_paths_with_spaces_and_cjk() {
        let base = std::env::temp_dir().join("omniview_vfs_test dir_中文");
        let _ = fs::create_dir_all(&base);
        let file_path = base.join("测试 file.txt");
        fs::write(&file_path, b"hello omniview").expect("write temp file");

        let uri = uri_from_local_path(&file_path).expect("convert to uri");
        assert_eq!(uri.scheme(), "file");
        let back = uri_to_local_path(&uri).expect("convert back to path");
        let expected_path = canonicalize_existing(&file_path).expect("canonical temp path");
        assert_eq!(back, expected_path);

        let provider = LocalFsProvider;
        let entry = provider.stat(&uri).expect("stat file");
        assert_eq!(entry.size_bytes, Some(14));

        let handle = provider.open_read(&uri).expect("open read handle");
        let mut reader = handle.open_seekable_reader().expect("seekable reader");
        reader.seek(SeekFrom::Start(6)).expect("seek");
        let mut buf = String::new();
        reader.read_to_string(&mut buf).expect("read");
        assert_eq!(buf, "omniview");

        // Verify shared read mode allows external write while handle is open
        let mut ext = OpenOptions::new()
            .append(true)
            .open(&file_path)
            .expect("external append must succeed without sharing violation");
        ext.write_all(b"!").expect("append");
        drop(reader);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn rejects_encoded_separators_that_decode_into_parent_dirs() {
        #[cfg(windows)]
        let bad = [
            "file:///D:/docs/a%2F..%2F..%2Fsecret.png",
            "file:///D:/docs/..%5C..%5Csecret.png",
            "file:///D:/docs/..%5c..%5csecret.png",
        ];
        #[cfg(not(windows))]
        let bad = ["file:///tmp/docs/a%2F..%2F..%2Fsecret.png"];

        for raw in bad {
            // Root cause: `to_file_path` decodes each segment, turning `%2F`/`%5C` into separators.
            let decoded = Url::parse(raw)
                .expect("url")
                .to_file_path()
                .expect("url crate decodes the path");
            assert!(decoded
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir)));

            let uri = ResourceUri::parse(raw).expect("single encoded segment parses as a uri");
            let err = uri_to_local_path(&uri).expect_err("decoded parent dir must be rejected");
            assert_eq!(
                err.code,
                omniview_core::ErrorCode::InvalidResourceUri,
                "input: {raw}"
            );
        }

        #[cfg(windows)]
        let ok = "file:///D:/docs/100%25%20done.png";
        #[cfg(not(windows))]
        let ok = "file:///tmp/docs/100%25%20done.png";
        let path = uri_to_local_path(&ResourceUri::parse(ok).expect("valid uri"))
            .expect("plain percent escapes still convert");
        assert!(path.ends_with("100% done.png"));
    }

    #[test]
    fn open_read_within_requires_directory_base() {
        let dir = std::env::temp_dir().join(format!(
            "omniview_vfs_base_dir_{}",
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("note.txt");
        fs::write(&file, b"hello").unwrap();
        let file_uri = uri_from_local_path(&file).unwrap();
        let dir_uri = uri_from_local_path(&dir).unwrap();

        let provider = LocalFsProvider;
        let err = match provider.open_read_within(&file_uri, &file_uri) {
            Ok(_) => panic!("file base must be rejected"),
            Err(e) => e,
        };
        assert_eq!(err.code, omniview_core::ErrorCode::InvalidResourceUri);
        assert!(provider.open_read_within(&dir_uri, &file_uri).is_ok());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_aliases_share_identity_and_cannot_escape_base_dir() {
        let base = std::env::temp_dir().join(format!(
            "omniview_vfs_link_{}",
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let docs = base.join("docs");
        let outside = base.join("outside");
        fs::create_dir_all(&docs).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let real = docs.join("real.txt");
        fs::write(&real, b"real").unwrap();
        let secret = outside.join("secret.txt");
        fs::write(&secret, b"secret").unwrap();
        std::os::unix::fs::symlink(&real, docs.join("alias.txt")).unwrap();
        std::os::unix::fs::symlink(&secret, docs.join("escape.txt")).unwrap();

        let provider = LocalFsProvider;
        let real_uri = uri_from_local_path(&real).unwrap();
        let alias_uri = uri_from_local_path(&docs.join("alias.txt")).unwrap();
        assert_eq!(real_uri, alias_uri, "aliases share one identity URI");
        assert_eq!(provider.stat(&alias_uri).unwrap().uri, real_uri);

        let docs_uri = uri_from_local_path(&docs).unwrap();
        let escape_uri = ResourceUri::parse(&format!(
            "{}/escape.txt",
            docs_uri.as_str().trim_end_matches('/')
        ))
        .unwrap();
        // Direct open of a user-chosen symlink works; document-relative
        // open within docs/ must refuse the escape.
        assert!(provider.open_read(&escape_uri).is_ok());
        let err = match provider.open_read_within(&docs_uri, &escape_uri) {
            Ok(_) => panic!("symlink escape must be rejected"),
            Err(e) => e,
        };
        assert_eq!(err.code, omniview_core::ErrorCode::InvalidResourceUri);
        assert!(provider.open_read_within(&docs_uri, &real_uri).is_ok());

        // list_dir is bounded and sorted.
        let listed = provider.list_dir(&docs_uri).unwrap();
        assert_eq!(listed.len(), 3);
        assert!(listed.windows(2).all(|w| w[0].name <= w[1].name));

        let _ = fs::remove_dir_all(&base);
    }
}
