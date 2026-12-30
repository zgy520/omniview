use omniview_core::{
    validate_entry_name, AppError, CancelToken, ConflictPolicy, DirChild, DirScan, FileOpOutcome,
    FileOpProgress, ResourceHandle, ResourceKind, ResourceUri, VfsAccessor, VfsEntry, VfsFileOps,
    VfsProvider, VfsWriter,
};
use std::collections::HashMap;
use std::io::Read;

/// Hard safety cap for cross-scheme file transfer through in-memory `VfsWriter::write_atomic` (128 MiB).
pub const MAX_CROSS_SCHEME_FILE_BYTES: u64 = 128 * 1024 * 1024;
const CROSS_SCHEME_CHUNK_BYTES: usize = 64 * 1024;
const MAX_AUTO_RENAME_ATTEMPTS: usize = 9_999;

fn split_name_ext(name: &str) -> (&str, &str) {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => (stem, ext),
        _ => (name, ""),
    }
}

/// Scheme-whitelisted VFS router dispatching `ResourceUri` to registered providers.
pub struct VfsRouter {
    providers: HashMap<String, Box<dyn VfsProvider>>,
}

impl VfsRouter {
    pub fn new() -> Self {
        Self {
            providers: HashMap::new(),
        }
    }

    pub fn register(&mut self, provider: Box<dyn VfsProvider>) {
        self.providers
            .insert(provider.scheme().to_ascii_lowercase(), provider);
    }

    fn provider_for(&self, uri: &ResourceUri) -> Result<&dyn VfsProvider, AppError> {
        let scheme = uri.scheme().to_ascii_lowercase();
        self.providers
            .get(&scheme)
            .map(|p| p.as_ref())
            .ok_or_else(|| AppError::unsupported_scheme(uri.scheme()))
    }

    pub fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
        self.provider_for(uri)?.stat(uri)
    }

    pub fn list_dir(&self, dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError> {
        self.provider_for(dir_uri)?.list_dir(dir_uri)
    }

    pub fn lookup_child(
        &self,
        dir_uri: &ResourceUri,
        name: &str,
    ) -> Result<Option<VfsEntry>, AppError> {
        self.provider_for(dir_uri)?.lookup_child(dir_uri, name)
    }

    pub fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
        self.provider_for(uri)?.open_read(uri)
    }

    pub fn open_read_within(
        &self,
        base_dir_uri: &ResourceUri,
        uri: &ResourceUri,
    ) -> Result<Box<dyn ResourceHandle>, AppError> {
        if base_dir_uri.scheme() != uri.scheme() {
            return Err(AppError::invalid_uri(uri.as_str()));
        }
        self.provider_for(uri)?.open_read_within(base_dir_uri, uri)
    }

    pub fn ensure_same_scheme(a: &ResourceUri, b: &ResourceUri) -> Result<(), AppError> {
        if !a.scheme().eq_ignore_ascii_case(b.scheme()) {
            return Err(AppError::unsupported_operation("cross_scheme_file_op"));
        }
        Ok(())
    }

    pub fn writer_for(&self, uri: &ResourceUri) -> Result<&dyn VfsWriter, AppError> {
        self.provider_for(uri)?
            .as_writer()
            .ok_or_else(|| AppError::unsupported_operation("vfs_write"))
    }

    pub fn file_ops_for(&self, uri: &ResourceUri) -> Result<&dyn VfsFileOps, AppError> {
        self.provider_for(uri)?
            .as_file_ops()
            .ok_or_else(|| AppError::unsupported_operation("vfs_file_ops"))
    }

    fn resolve_cross_scheme_dest(
        &self,
        dest_dir: &ResourceUri,
        file_name: &str,
        policy: ConflictPolicy,
    ) -> Result<Option<(ResourceUri, String)>, AppError> {
        validate_entry_name(file_name)?;
        let existing = self.lookup_child(dest_dir, file_name)?;
        if existing.is_none() {
            let dest_uri = dest_dir
                .canonical_directory()?
                .resolve_relative(file_name)?;
            return Ok(Some((dest_uri, file_name.to_string())));
        }
        match policy {
            ConflictPolicy::Skip => Ok(None),
            ConflictPolicy::Overwrite => {
                if let Some(ex) = existing {
                    if ex.kind == ResourceKind::Directory {
                        return Err(AppError::already_exists(
                            dest_dir
                                .canonical_directory()?
                                .resolve_relative(file_name)?
                                .as_str(),
                        ));
                    }
                }
                let dest_uri = dest_dir
                    .canonical_directory()?
                    .resolve_relative(file_name)?;
                Ok(Some((dest_uri, file_name.to_string())))
            }
            ConflictPolicy::AutoRename => {
                let (stem, ext) = split_name_ext(file_name);
                for n in 2..=MAX_AUTO_RENAME_ATTEMPTS + 1 {
                    let candidate = if ext.is_empty() {
                        format!("{stem} ({n})")
                    } else {
                        format!("{stem} ({n}).{ext}")
                    };
                    if validate_entry_name(&candidate).is_ok()
                        && self.lookup_child(dest_dir, &candidate)?.is_none()
                    {
                        let dest_uri = dest_dir
                            .canonical_directory()?
                            .resolve_relative(&candidate)?;
                        return Ok(Some((dest_uri, candidate)));
                    }
                }
                Err(AppError::internal("auto_rename_exhausted"))
            }
        }
    }

    /// Streams a single file across distinct VFS schemes (e.g. `memory://` -> `file://`)
    /// with cancellation, conflict handling, progress callbacks, and atomic destination write.
    /// Streams directly to a temp file when the destination is `file://` (zero 128 MiB buffer).
    pub fn copy_entry_cross_scheme(
        &self,
        src_uri: &ResourceUri,
        dest_dir_uri: &ResourceUri,
        policy: ConflictPolicy,
        cancel: &CancelToken,
        on_progress: &dyn Fn(FileOpProgress),
    ) -> Result<FileOpOutcome, AppError> {
        use std::io::Write;
        if cancel.is_cancelled() {
            return Err(AppError::operation_cancelled());
        }
        let src_entry = self.stat(src_uri)?;
        if src_entry.kind != ResourceKind::File {
            return Err(AppError::unsupported_operation("cross_scheme_dir_transfer"));
        }

        let Some((dest_uri, dest_name)) =
            self.resolve_cross_scheme_dest(dest_dir_uri, &src_entry.name, policy)?
        else {
            return Ok(FileOpOutcome::Skipped);
        };

        let handle = self.open_read(src_uri)?;
        let mut reader = handle.open_reader()?;
        let total = handle.size_bytes().or(src_entry.size_bytes);
        let mut chunk = [0u8; CROSS_SCHEME_CHUNK_BYTES];
        let mut bytes_written = 0u64;

        if dest_uri.scheme().eq_ignore_ascii_case("file") {
            let target_path = crate::local_fs::uri_to_local_path(&dest_uri)?;
            let parent = target_path
                .parent()
                .ok_or_else(|| AppError::invalid_uri(dest_uri.as_str()))?;
            let (tmp_path, mut writer) = crate::local_fs_write::create_unique_temp_file(parent)
                .map_err(|e| AppError::internal(format!("cross-scheme temp file: {}", e.kind())))?;
            let stream_res = (|| -> Result<(), AppError> {
                loop {
                    if cancel.is_cancelled() {
                        return Err(AppError::operation_cancelled());
                    }
                    let n = reader.read(&mut chunk).map_err(|e| {
                        AppError::internal(format!("cross-scheme read error: {}", e.kind()))
                    })?;
                    if n == 0 {
                        break;
                    }
                    writer.write_all(&chunk[..n]).map_err(|e| {
                        AppError::internal(format!("cross-scheme write error: {}", e.kind()))
                    })?;
                    bytes_written = bytes_written.saturating_add(n as u64);
                    on_progress(FileOpProgress {
                        bytes_copied: bytes_written,
                        total_bytes: total,
                        items_done: 0,
                        total_items: Some(1),
                    });
                }
                if cancel.is_cancelled() {
                    return Err(AppError::operation_cancelled());
                }
                writer.sync_all().map_err(|e| {
                    AppError::internal(format!("cross-scheme sync error: {}", e.kind()))
                })?;
                drop(writer);
                let inherit_from = target_path.exists().then_some(target_path.as_path());
                crate::local_fs_write::restore_attrs_before_rename_on_windows(
                    &tmp_path,
                    inherit_from,
                );
                std::fs::rename(&tmp_path, &target_path).map_err(|e| {
                    AppError::internal(format!("cross-scheme rename error: {}", e.kind()))
                })?;
                Ok(())
            })();
            if let Err(err) = stream_res {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(err);
            }
        } else {
            if let Some(sz) = src_entry.size_bytes {
                if sz > MAX_CROSS_SCHEME_FILE_BYTES {
                    return Err(AppError::internal("cross_scheme_file_too_large"));
                }
            }
            let writer = self.writer_for(&dest_uri)?;
            let mut buffer = Vec::with_capacity(
                total.unwrap_or(0).min(CROSS_SCHEME_CHUNK_BYTES as u64) as usize,
            );
            loop {
                if cancel.is_cancelled() {
                    return Err(AppError::operation_cancelled());
                }
                let n = reader.read(&mut chunk).map_err(|e| {
                    AppError::internal(format!("cross-scheme read error: {}", e.kind()))
                })?;
                if n == 0 {
                    break;
                }
                if buffer.len().saturating_add(n) as u64 > MAX_CROSS_SCHEME_FILE_BYTES {
                    return Err(AppError::internal("cross_scheme_file_too_large"));
                }
                buffer.extend_from_slice(&chunk[..n]);
                bytes_written = buffer.len() as u64;
                on_progress(FileOpProgress {
                    bytes_copied: bytes_written,
                    total_bytes: total,
                    items_done: 0,
                    total_items: Some(1),
                });
            }
            if cancel.is_cancelled() {
                return Err(AppError::operation_cancelled());
            }
            writer.write_atomic(&dest_uri, None, &buffer)?;
        }

        let entry = self.stat(&dest_uri).unwrap_or(VfsEntry {
            uri: dest_uri,
            parent_uri: Some(dest_dir_uri.canonical_directory()?),
            name: dest_name,
            kind: ResourceKind::File,
            size_bytes: Some(bytes_written),
            modified_at: src_entry.modified_at,
            attrs: Default::default(),
            is_link: false,
        });
        Ok(FileOpOutcome::Completed(entry))
    }

    /// Moves a single file across distinct VFS schemes: verifies source supports deletion
    /// before writing the destination, copies atomically, then deletes source only after write succeeds.
    pub fn move_entry_cross_scheme(
        &self,
        src_uri: &ResourceUri,
        dest_dir_uri: &ResourceUri,
        policy: ConflictPolicy,
        cancel: &CancelToken,
        on_progress: &dyn Fn(FileOpProgress),
    ) -> Result<FileOpOutcome, AppError> {
        let src_ops = self
            .provider_for(src_uri)?
            .as_file_ops()
            .ok_or_else(|| AppError::unsupported_operation("source_not_removable"))?;
        match self.copy_entry_cross_scheme(src_uri, dest_dir_uri, policy, cancel, on_progress)? {
            FileOpOutcome::Skipped => Ok(FileOpOutcome::Skipped),
            FileOpOutcome::Completed(entry) => {
                src_ops.delete_permanent(src_uri, cancel)?;
                Ok(FileOpOutcome::Completed(entry))
            }
        }
    }
}

impl Default for VfsRouter {
    fn default() -> Self {
        Self::new()
    }
}

impl VfsAccessor for VfsRouter {
    fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
        VfsRouter::stat(self, uri)
    }

    fn list_dir(&self, dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError> {
        VfsRouter::list_dir(self, dir_uri)
    }

    fn scan_dir(
        &self,
        dir_uri: &ResourceUri,
        max_children: usize,
        cancel: &CancelToken,
        visit: &mut dyn FnMut(DirChild<'_>),
    ) -> Result<DirScan, AppError> {
        self.provider_for(dir_uri)?
            .scan_dir(dir_uri, max_children, cancel, visit)
    }

    fn child_uris(
        &self,
        dir_uri: &ResourceUri,
        children: &[DirChild<'_>],
    ) -> Result<Vec<Option<ResourceUri>>, AppError> {
        self.provider_for(dir_uri)?.child_uris(dir_uri, children)
    }

    fn lookup_child(
        &self,
        dir_uri: &ResourceUri,
        name: &str,
    ) -> Result<Option<VfsEntry>, AppError> {
        VfsRouter::lookup_child(self, dir_uri, name)
    }

    fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
        VfsRouter::open_read(self, uri)
    }

    fn open_read_within(
        &self,
        base_dir_uri: &ResourceUri,
        uri: &ResourceUri,
    ) -> Result<Box<dyn ResourceHandle>, AppError> {
        VfsRouter::open_read_within(self, base_dir_uri, uri)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::LocalFsProvider;
    use omniview_core::ErrorCode;

    #[test]
    fn rejects_unregistered_uri_scheme() {
        let mut router = VfsRouter::new();
        router.register(Box::new(LocalFsProvider::default()));

        let unknown = ResourceUri::parse("ftp://example.com/a.txt").expect("valid uri syntax");
        let err = router
            .stat(&unknown)
            .expect_err("unsupported scheme must fail");
        assert_eq!(err.code, ErrorCode::UnsupportedUriScheme);
    }

    #[test]
    fn cross_scheme_copy_handles_conflicts_and_move_rejects_readonly_source() {
        use crate::{uri_from_local_path, MemoryVfsProvider};
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("omniview_cross_scheme_{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mem = MemoryVfsProvider::new();
        let src_uri = mem
            .insert("cs1", "sample.txt", b"cross-scheme payload".to_vec(), false)
            .unwrap();
        let mut router = VfsRouter::new();
        router.register(Box::new(LocalFsProvider::default()));
        router.register(Box::new(mem));
        let dest_dir = uri_from_local_path(&dir)
            .unwrap()
            .canonical_directory()
            .unwrap();
        let cancel = CancelToken::new();

        // First copy succeeds.
        let first = router
            .copy_entry_cross_scheme(&src_uri, &dest_dir, ConflictPolicy::Skip, &cancel, &|_| {})
            .unwrap();
        let copied_entry = match first {
            FileOpOutcome::Completed(e) => e,
            FileOpOutcome::Skipped => panic!("expected Completed"),
        };
        assert_eq!(copied_entry.name, "sample.txt");

        // Skip policy skips duplicate.
        let skipped = router
            .copy_entry_cross_scheme(&src_uri, &dest_dir, ConflictPolicy::Skip, &cancel, &|_| {})
            .unwrap();
        assert!(matches!(skipped, FileOpOutcome::Skipped));

        // AutoRename produces `sample (2).txt`.
        let renamed = router
            .copy_entry_cross_scheme(
                &src_uri,
                &dest_dir,
                ConflictPolicy::AutoRename,
                &cancel,
                &|_| {},
            )
            .unwrap();
        match renamed {
            FileOpOutcome::Completed(e) => assert_eq!(e.name, "sample (2).txt"),
            FileOpOutcome::Skipped => panic!("expected auto-renamed file"),
        }

        // Move from read-only memory:// fails BEFORE mutating destination.
        let err = router
            .move_entry_cross_scheme(
                &src_uri,
                &dest_dir,
                ConflictPolicy::Overwrite,
                &cancel,
                &|_| {},
            )
            .expect_err("read-only source must reject cross-scheme move");
        assert_eq!(err.params["op"], "source_not_removable");

        // Cancelled token aborts cleanly.
        let cancelled = CancelToken::new();
        cancelled.cancel();
        let err = router
            .copy_entry_cross_scheme(
                &src_uri,
                &dest_dir,
                ConflictPolicy::Overwrite,
                &cancelled,
                &|_| {},
            )
            .expect_err("cancelled copy must fail");
        assert_eq!(err.params["reason"], "cancelled");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
