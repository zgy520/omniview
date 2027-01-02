use super::{explorer, OmniViewEngine, TaskCancelRegistry};
use crate::logger::LogLevel;
use omniview_core::{
    AppError, ConflictPolicy, DomainEvent, EngineEvent, FileOpOutcome, ResourceHandle,
    ResourceKind, ResourceMutationKind, ResourceUri, TrashOutcome, VfsFileOps, VfsWriter,
};
use serde::{Deserialize, Serialize};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Maximum initial template payload accepted by `fs_create_file`.
pub const MAX_INITIAL_FILE_BYTES: usize = 256 * 1024;
/// Maximum items accepted in a single `fs_delete` batch (mirrors Explorer selection cap).
pub const MAX_DELETE_BATCH: usize = 10_000;
/// Maximum items accepted in a single `fs_transfer` batch.
pub const MAX_TRANSFER_BATCH: usize = 10_000;
/// Maximum archive entries allowed during ZIP compress/extract (zip-bomb protection).
pub const MAX_ARCHIVE_ENTRIES: usize = 50_000;
/// Maximum total uncompressed bytes allowed during ZIP compress/extract (2 GiB).
pub const MAX_ARCHIVE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(50);
/// Maximum pending binding relocations retained in memory during transient DB failures.
const MAX_PENDING_BINDING_RELOCATIONS: usize = 256;

#[derive(Debug, Clone)]
pub(super) struct PendingBindingRelocation {
    from_uri: ResourceUri,
    to_uri: ResourceUri,
    is_dir: bool,
    hlc_ts: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum FsArchiveStatus {
    Completed,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FsCompressZipArgs {
    pub uris: Vec<String>,
    pub dest_zip_uri: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub request_id: Option<u64>,
}

impl FsCompressZipArgs {
    pub const COMMAND: &'static str = "fs_compress_zip";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FsCompressZipResult {
    pub status: FsArchiveStatus,
    pub zip_uri: String,
    pub files_added: u32,
    pub bytes_written: u64,
    pub op_id: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FsExtractZipArgs {
    pub zip_uri: String,
    pub dest_dir_uri: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub request_id: Option<u64>,
}

impl FsExtractZipArgs {
    pub const COMMAND: &'static str = "fs_extract_zip";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FsExtractZipResult {
    pub status: FsArchiveStatus,
    pub dest_dir_uri: String,
    pub files_extracted: u32,
    pub bytes_written: u64,
    pub skipped: u32,
    pub op_id: Option<u64>,
}

fn set_zip_temp_hidden_on_windows(path: &std::path::Path, hidden: bool) {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        extern "system" {
            fn SetFileAttributesW(lp_file_name: *const u16, dw_file_attributes: u32) -> i32;
        }
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x0000_0002;
        const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
        let attrs = if hidden {
            FILE_ATTRIBUTE_HIDDEN
        } else {
            FILE_ATTRIBUTE_NORMAL
        };
        let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        wide.push(0);
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
            SetFileAttributesW(wide.as_ptr(), attrs)
        }));
    }
    #[cfg(not(windows))]
    {
        let _ = (path, hidden);
    }
}

fn validate_safe_zip_rel_path(raw: &str) -> Option<std::path::PathBuf> {
    let normalized = raw.replace('\\', "/");
    if normalized.is_empty() || normalized.starts_with('/') || normalized.contains('\0') {
        return None;
    }
    let trimmed = normalized.trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let mut out = std::path::PathBuf::new();
    for seg in trimmed.split('/') {
        if omniview_core::validate_entry_name(seg).is_err() {
            return None;
        }
        out.push(seg);
    }
    Some(out)
}

fn copy_reader_to_writer_cancellable<R: std::io::Read, W: std::io::Write>(
    reader: &mut R,
    writer: &mut W,
    cancel: &omniview_core::CancelToken,
    max_total_bytes: u64,
    cumulative_bytes: &mut u64,
    on_chunk: &mut dyn FnMut(u64),
) -> Result<bool, AppError> {
    let mut buf = [0u8; 64 * 1024];
    loop {
        if cancel.is_cancelled() {
            return Ok(false);
        }
        let n = reader
            .read(&mut buf)
            .map_err(|e| AppError::internal(format!("archive read: {}", e.kind())))?;
        if n == 0 {
            return Ok(true);
        }
        let next = cumulative_bytes.saturating_add(n as u64);
        if next > max_total_bytes {
            return Err(AppError::internal("archive_size_limit_exceeded"));
        }
        writer
            .write_all(&buf[..n])
            .map_err(|e| AppError::internal(format!("archive write: {}", e.kind())))?;
        *cumulative_bytes = next;
        on_chunk(*cumulative_bytes);
    }
}

fn collect_zip_sources(
    base_path: &std::path::Path,
    archive_rel: &str,
    out: &mut Vec<(std::path::PathBuf, String, bool)>,
    cancel: &omniview_core::CancelToken,
) -> Result<bool, AppError> {
    if cancel.is_cancelled() {
        return Ok(false);
    }
    let meta = std::fs::symlink_metadata(base_path)
        .map_err(|e| AppError::internal(format!("archive stat: {}", e.kind())))?;
    // Never follow symlinks or directory junctions (cycle/escape protection).
    if meta.file_type().is_symlink() {
        return Ok(true);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Ok(true);
        }
    }
    if out.len() >= MAX_ARCHIVE_ENTRIES {
        return Err(AppError::internal("archive_entry_limit_exceeded"));
    }
    if meta.is_file() {
        out.push((base_path.to_path_buf(), archive_rel.to_string(), false));
        return Ok(true);
    }
    if meta.is_dir() {
        let dir_rel = if archive_rel.ends_with('/') {
            archive_rel.to_string()
        } else {
            format!("{archive_rel}/")
        };
        out.push((base_path.to_path_buf(), dir_rel.clone(), true));
        let entries = std::fs::read_dir(base_path)
            .map_err(|e| AppError::internal(format!("archive read_dir: {}", e.kind())))?;
        for entry in entries {
            if cancel.is_cancelled() {
                return Ok(false);
            }
            let entry = entry
                .map_err(|e| AppError::internal(format!("archive dir entry: {}", e.kind())))?;
            let child_name = entry.file_name().to_string_lossy().into_owned();
            let child_rel = format!("{dir_rel}{child_name}");
            if !collect_zip_sources(&entry.path(), &child_rel, out, cancel)? {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FsCreateFileArgs {
    pub parent_uri: String,
    pub name: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub initial_text: Option<String>,
}

impl FsCreateFileArgs {
    pub const COMMAND: &'static str = "fs_create_file";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FsCreateDirArgs {
    pub parent_uri: String,
    pub name: String,
}

impl FsCreateDirArgs {
    pub const COMMAND: &'static str = "fs_create_dir";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FsRenameArgs {
    pub uri: String,
    pub new_name: String,
}

impl FsRenameArgs {
    pub const COMMAND: &'static str = "fs_rename";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FsDeleteArgs {
    pub uris: Vec<String>,
    pub permanent: bool,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub request_id: Option<u64>,
}

impl FsDeleteArgs {
    pub const COMMAND: &'static str = "fs_delete";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FsEntryResult {
    pub uri: String,
    pub name: String,
    pub kind: ResourceKind,
    pub op_id: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FsDeleteFailure {
    pub uri: String,
    pub error: AppError,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum FsDeleteStatus {
    Completed,
    TrashUnsupported,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FsDeleteResult {
    pub status: FsDeleteStatus,
    pub deleted: Vec<String>,
    pub failed: Vec<FsDeleteFailure>,
    pub trashed: bool,
    pub op_ids: Vec<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum FsTransferMode {
    Move,
    Copy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum FsTransferConflictPolicy {
    Ask,
    Skip,
    AutoRename,
    Overwrite,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FsTransferArgs {
    pub uris: Vec<String>,
    pub dest_dir_uri: String,
    pub mode: FsTransferMode,
    pub policy: FsTransferConflictPolicy,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub request_id: Option<u64>,
}

impl FsTransferArgs {
    pub const COMMAND: &'static str = "fs_transfer";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FsTransferItemResult {
    pub src_uri: String,
    pub dest_uri: String,
    pub name: String,
    pub kind: ResourceKind,
    pub op_id: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FsTransferConflict {
    pub src_uri: String,
    pub dest_uri: String,
    pub name: String,
    pub src_is_dir: bool,
    pub dest_is_dir: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FsTransferFailure {
    pub uri: String,
    pub error: AppError,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum FsTransferStatus {
    Completed,
    ConflictsDetected,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FsTransferResult {
    pub status: FsTransferStatus,
    pub completed: Vec<FsTransferItemResult>,
    pub skipped: Vec<String>,
    pub conflicts: Vec<FsTransferConflict>,
    pub failed: Vec<FsTransferFailure>,
    pub op_ids: Vec<u64>,
}

fn same_dir_uri(a: &str, b: &str) -> bool {
    omniview_core::uri_matches_target(a, b, true) && omniview_core::uri_matches_target(b, a, true)
}

/// Computes the relocated URI for `current` when `old_uri` is renamed or moved
/// to `new_uri`. Returns `None` when `current` is unaffected.
pub(super) fn relocate_uri_for_mutation(
    current: &ResourceUri,
    old_uri: &ResourceUri,
    new_uri: &ResourceUri,
    is_dir: bool,
) -> Option<ResourceUri> {
    omniview_core::relocate_uri(current, old_uri, new_uri, is_dir)
}

impl OmniViewEngine {
    /// Returns the atomic content writer for `uri`, or `unsupported_operation`
    /// when the backing VFS provider is read-only.
    pub fn vfs_writer(&self, uri: &ResourceUri) -> Result<&dyn VfsWriter, AppError> {
        self.vfs.writer_for(uri)
    }

    /// Returns the structural file-management port for `uri`, or
    /// `unsupported_operation` when the backing VFS provider is read-only.
    pub fn vfs_file_ops(&self, uri: &ResourceUri) -> Result<&dyn VfsFileOps, AppError> {
        self.vfs.file_ops_for(uri)
    }

    /// Moves local resources into the OS Recycle Bin / Trash through the shell
    /// host. Hosts without native trash support return `TrashOutcome::Unsupported`.
    pub fn trash_delete(&self, uris: &[ResourceUri]) -> Result<TrashOutcome, AppError> {
        self.host.trash_delete(uris)
    }

    fn drain_pending_binding_relocations_locked(&self) -> usize {
        let mut drained = 0usize;
        loop {
            let next = self
                .pending_binding_relocations
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .pop_front();
            let Some(item) = next else {
                break;
            };
            match self.storage.relocate_device_bindings(
                self.host.device_id(),
                &item.from_uri,
                &item.to_uri,
                item.is_dir,
                &item.hlc_ts,
            ) {
                Ok(_) => drained += 1,
                Err(err) => {
                    self.pending_binding_relocations
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .push_front(item);
                    self.logger.log(
                        LogLevel::Warn,
                        "resource_binding_relocate_failed",
                        Some(&err.code),
                        None,
                        None,
                        None,
                    );
                    break;
                }
            }
        }
        drained
    }

    fn enqueue_binding_relocation(&self, item: PendingBindingRelocation) {
        let mut queue = self
            .pending_binding_relocations
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if queue.len() >= MAX_PENDING_BINDING_RELOCATIONS {
            queue.pop_front();
            drop(queue);
            self.logger.log(
                LogLevel::Warn,
                "resource_binding_relocate_queue_full",
                None,
                None,
                None,
                None,
            );
            self.pending_binding_relocations
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push_back(item);
            return;
        }
        queue.push_back(item);
    }

    /// Replays any queued rename/move binding updates in strict FIFO order.
    /// Fast no-op when the queue is empty.
    pub(super) fn flush_pending_binding_relocations(&self) -> usize {
        if self
            .pending_binding_relocations
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_empty()
        {
            return 0;
        }
        let _guard = self
            .binding_relocate_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        self.drain_pending_binding_relocations_locked()
    }

    /// Records a completed in-app resource mutation (ADR-023):
    /// 1. Allocates a monotonic `op_id`.
    /// 2. For `Renamed`/`Moved`, relocates device-local bindings inside storage (queuing
    ///    transient failures for strict FIFO replay so rename chains `A -> B -> C` stay intact).
    /// 3. Publishes `DomainEvent::ResourceMutated` to `DomainEventBus`.
    /// 4. Emits `EngineEvent::ResourceMutated` to `EventSink`.
    ///
    /// The change on disk has already happened, so nothing here can fail it: a storage error is
    /// logged and queued, and open sessions, subscribers and the UI still learn the new address.
    pub fn record_resource_mutation(
        &self,
        kind: ResourceMutationKind,
        uri: ResourceUri,
        target_uri: Option<ResourceUri>,
        is_dir: bool,
        trashed: bool,
    ) -> u64 {
        let op_id = self.next_mutation_op_id.fetch_add(1, Ordering::Relaxed);
        if matches!(
            kind,
            ResourceMutationKind::Renamed | ResourceMutationKind::Moved
        ) {
            if let Some(dest) = target_uri.as_ref() {
                let hlc_ts = self.clock.now().to_canonical();
                {
                    let _guard = self
                        .binding_relocate_lock
                        .lock()
                        .unwrap_or_else(|p| p.into_inner());
                    self.drain_pending_binding_relocations_locked();
                    let queue_empty = self
                        .pending_binding_relocations
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .is_empty();
                    if queue_empty {
                        if let Err(err) = self.storage.relocate_device_bindings(
                            self.host.device_id(),
                            &uri,
                            dest,
                            is_dir,
                            &hlc_ts,
                        ) {
                            self.logger.log(
                                LogLevel::Warn,
                                "resource_binding_relocate_failed",
                                Some(&err.code),
                                None,
                                None,
                                None,
                            );
                            self.enqueue_binding_relocation(PendingBindingRelocation {
                                from_uri: uri.clone(),
                                to_uri: dest.clone(),
                                is_dir,
                                hlc_ts,
                            });
                        }
                    } else {
                        self.enqueue_binding_relocation(PendingBindingRelocation {
                            from_uri: uri.clone(),
                            to_uri: dest.clone(),
                            is_dir,
                            hlc_ts,
                        });
                    }
                }
                self.rebind_open_sessions(&uri, dest, is_dir);
            }
        } else {
            let _ = self.flush_pending_binding_relocations();
        }
        self.event_bus.publish(&DomainEvent::ResourceMutated {
            op_id,
            mutation: kind,
            uri: uri.clone(),
            target_uri: target_uri.clone(),
            is_dir,
            trashed,
        });
        self.sink.emit(EngineEvent::ResourceMutated {
            op_id,
            kind,
            uri,
            target_uri,
            is_dir,
            trashed,
        });
        op_id
    }

    /// Writes raw binary bytes (e.g. Snapshot Studio PNG) into a directory URI
    /// atomically via `VfsWriter::create_atomic` and emits `ResourceMutated(Created)`.
    /// Auto-renames (`stem (2).ext`, ...) when a file with the same name already exists.
    pub fn save_binary_to_dir_uri(
        &self,
        dir_uri_raw: &str,
        file_name_raw: &str,
        bytes: &[u8],
    ) -> Result<ResourceUri, AppError> {
        let dir_uri = ResourceUri::parse(dir_uri_raw)?.canonical_directory()?;
        let safe_name = file_name_raw.trim();
        omniview_core::validate_entry_name(safe_name)?;
        let (stem, ext) = match safe_name.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() && !e.is_empty() => (s, Some(e)),
            _ => (safe_name, None),
        };
        let writer = self.vfs.writer_for(&dir_uri)?;
        let mut created = None;
        for n in 1..=9999u32 {
            let candidate = match (n, ext) {
                (1, _) => safe_name.to_owned(),
                (_, Some(e)) => format!("{stem} ({n}).{e}"),
                (_, None) => format!("{stem} ({n})"),
            };
            let escaped = candidate
                .replace('%', "%25")
                .replace('#', "%23")
                .replace('?', "%3F");
            let uri = dir_uri.resolve_relative(&escaped)?;
            if self.vfs.stat(&uri).is_ok() {
                continue;
            }
            match writer.create_atomic(&uri, bytes) {
                Ok(_) => {
                    created = Some(uri);
                    break;
                }
                Err(err) if err.params["reason"] == "write_conflict" => continue,
                Err(err) => return Err(err),
            }
        }
        let target_uri = created.ok_or_else(|| AppError::internal("snapshot_name_exhausted"))?;
        let _ = self.record_resource_mutation(
            ResourceMutationKind::Created,
            target_uri.clone(),
            None,
            false,
            false,
        );
        Ok(target_uri)
    }

    /// Hot-rebinds live open sessions' `uri` and `baseline.handle` when their
    /// backing file or an ancestor directory is renamed or moved inside the app.
    /// Releases `self.sessions` before calling `vfs.open_read` to avoid holding
    /// the session mutex during filesystem I/O.
    fn rebind_open_sessions(&self, old_uri: &ResourceUri, new_uri: &ResourceUri, is_dir: bool) {
        let targets: Vec<(u64, ResourceUri)> = {
            let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let mut updated = Vec::new();
            for (doc_id, open) in sessions.iter_mut() {
                if let Some(relocated) =
                    relocate_uri_for_mutation(&open.uri, old_uri, new_uri, is_dir)
                {
                    open.uri = relocated.clone();
                    updated.push((*doc_id, relocated));
                }
            }
            updated
        };
        if targets.is_empty() {
            return;
        }
        let mut reopened: Vec<(u64, ResourceUri, Arc<dyn ResourceHandle>)> =
            Vec::with_capacity(targets.len());
        for (doc_id, new_session_uri) in targets {
            if let Ok(handle) = self.vfs.open_read(&new_session_uri) {
                reopened.push((doc_id, new_session_uri, Arc::from(handle)));
            }
        }
        if reopened.is_empty() {
            return;
        }
        let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        for (doc_id, new_session_uri, new_handle) in reopened {
            if let Some(open) = sessions.get_mut(&doc_id) {
                if open.uri == new_session_uri {
                    open.baseline.handle = new_handle;
                }
            }
        }
    }

    /// Creates a new file inside `parent_uri` without overwriting existing entries (P2-02).
    pub fn fs_create_file_args(&self, args: FsCreateFileArgs) -> Result<FsEntryResult, AppError> {
        let parent = ResourceUri::parse(&args.parent_uri)?;
        let bytes = args.initial_text.as_deref().unwrap_or("").as_bytes();
        if bytes.len() > MAX_INITIAL_FILE_BYTES {
            return Err(AppError::internal("initial_text_too_large"));
        }
        let is_remote = self.host.is_remote_location(&parent);
        let cancel = omniview_core::CancelToken::new();
        let _permit = explorer::ExplorerIoGate::acquire(&self.fs_io, is_remote, &cancel)?;
        let entry = self
            .vfs_file_ops(&parent)?
            .create_file(&parent, &args.name, bytes)?;
        let op_id = self.record_resource_mutation(
            ResourceMutationKind::Created,
            entry.uri.clone(),
            None,
            false,
            false,
        );
        Ok(FsEntryResult {
            uri: entry.uri.as_str().to_string(),
            name: entry.name,
            kind: entry.kind,
            op_id,
        })
    }

    /// Creates a new directory inside `parent_uri` (P2-02).
    pub fn fs_create_dir_args(&self, args: FsCreateDirArgs) -> Result<FsEntryResult, AppError> {
        let parent = ResourceUri::parse(&args.parent_uri)?;
        let is_remote = self.host.is_remote_location(&parent);
        let cancel = omniview_core::CancelToken::new();
        let _permit = explorer::ExplorerIoGate::acquire(&self.fs_io, is_remote, &cancel)?;
        let entry = self
            .vfs_file_ops(&parent)?
            .create_dir(&parent, &args.name)?;
        let op_id = self.record_resource_mutation(
            ResourceMutationKind::Created,
            entry.uri.clone(),
            None,
            true,
            false,
        );
        Ok(FsEntryResult {
            uri: entry.uri.as_str().to_string(),
            name: entry.name,
            kind: entry.kind,
            op_id,
        })
    }

    /// Renames a file or directory within its parent folder and relocates bindings (P2-02).
    pub fn fs_rename_args(&self, args: FsRenameArgs) -> Result<FsEntryResult, AppError> {
        let src = ResourceUri::parse(&args.uri)?;
        let is_remote = self.host.is_remote_location(&src);
        let cancel = omniview_core::CancelToken::new();
        let _permit = explorer::ExplorerIoGate::acquire(&self.fs_io, is_remote, &cancel)?;
        let is_dir = self
            .vfs
            .stat(&src)
            .map(|e| e.kind == ResourceKind::Directory)
            .unwrap_or(false);
        let entry = self.vfs_file_ops(&src)?.rename(&src, &args.new_name)?;
        let op_id = self.record_resource_mutation(
            ResourceMutationKind::Renamed,
            src,
            Some(entry.uri.clone()),
            is_dir,
            false,
        );
        Ok(FsEntryResult {
            uri: entry.uri.as_str().to_string(),
            name: entry.name,
            kind: entry.kind,
            op_id,
        })
    }

    /// Deletes files or directories via OS Recycle Bin (`permanent = false`) or
    /// permanently (`permanent = true`). Never silently downgrades unsupported
    /// Recycle Bin requests into permanent deletion (P2-02 / ADR-023).
    pub fn fs_delete_args(&self, args: FsDeleteArgs) -> Result<FsDeleteResult, AppError> {
        let cancel = TaskCancelRegistry::register(&self.tasks, args.request_id.unwrap_or(0));
        self.fs_delete_with_cancel(args, &cancel)
    }

    pub(crate) fn fs_delete_with_cancel(
        &self,
        args: FsDeleteArgs,
        cancel: &omniview_core::CancelToken,
    ) -> Result<FsDeleteResult, AppError> {
        if args.uris.is_empty() {
            return Err(AppError::internal("empty_delete_batch"));
        }
        if args.uris.len() > MAX_DELETE_BATCH {
            return Err(AppError::internal("delete_batch_too_large"));
        }
        let mut parsed = Vec::with_capacity(args.uris.len());
        let mut dir_flags = Vec::with_capacity(args.uris.len());
        for raw in &args.uris {
            let uri = ResourceUri::parse(raw)?;
            let is_dir = self
                .vfs
                .stat(&uri)
                .map(|e| e.kind == ResourceKind::Directory)
                .unwrap_or(false);
            parsed.push(uri);
            dir_flags.push(is_dir);
        }

        let is_remote = parsed.iter().any(|u| self.host.is_remote_location(u));
        if cancel.is_cancelled() {
            return Ok(FsDeleteResult {
                status: FsDeleteStatus::Cancelled,
                deleted: Vec::new(),
                failed: Vec::new(),
                trashed: false,
                op_ids: Vec::new(),
            });
        }
        let _permit = match explorer::ExplorerIoGate::acquire(&self.fs_io, is_remote, cancel) {
            Ok(p) => p,
            Err(_) if cancel.is_cancelled() => {
                return Ok(FsDeleteResult {
                    status: FsDeleteStatus::Cancelled,
                    deleted: Vec::new(),
                    failed: Vec::new(),
                    trashed: false,
                    op_ids: Vec::new(),
                });
            }
            Err(e) => return Err(e),
        };
        if !args.permanent {
            if cancel.is_cancelled() {
                return Ok(FsDeleteResult {
                    status: FsDeleteStatus::Cancelled,
                    deleted: Vec::new(),
                    failed: Vec::new(),
                    trashed: false,
                    op_ids: Vec::new(),
                });
            }
            match self.trash_delete(&parsed)? {
                TrashOutcome::Unsupported => {
                    return Ok(FsDeleteResult {
                        status: FsDeleteStatus::TrashUnsupported,
                        deleted: Vec::new(),
                        failed: Vec::new(),
                        trashed: false,
                        op_ids: Vec::new(),
                    });
                }
                TrashOutcome::Trashed => {
                    let mut deleted = Vec::with_capacity(parsed.len());
                    let mut op_ids = Vec::with_capacity(parsed.len());
                    for (uri, is_dir) in parsed.into_iter().zip(dir_flags) {
                        let op_id = self.record_resource_mutation(
                            ResourceMutationKind::Deleted,
                            uri.clone(),
                            None,
                            is_dir,
                            true,
                        );
                        deleted.push(uri.as_str().to_string());
                        op_ids.push(op_id);
                    }
                    return Ok(FsDeleteResult {
                        status: FsDeleteStatus::Completed,
                        deleted,
                        failed: Vec::new(),
                        trashed: true,
                        op_ids,
                    });
                }
                TrashOutcome::PartiallyTrashed { .. } => {
                    let mut deleted = Vec::new();
                    let mut failed = Vec::new();
                    let mut op_ids = Vec::new();
                    for (uri, is_dir) in parsed.into_iter().zip(dir_flags) {
                        if self.vfs.stat(&uri).is_err() {
                            let op_id = self.record_resource_mutation(
                                ResourceMutationKind::Deleted,
                                uri.clone(),
                                None,
                                is_dir,
                                true,
                            );
                            deleted.push(uri.as_str().to_string());
                            op_ids.push(op_id);
                        } else {
                            failed.push(FsDeleteFailure {
                                uri: uri.as_str().to_string(),
                                error: AppError::permission_denied(uri.as_str()),
                            });
                        }
                    }
                    return Ok(FsDeleteResult {
                        status: FsDeleteStatus::Completed,
                        deleted,
                        failed,
                        trashed: true,
                        op_ids,
                    });
                }
            }
        }

        if cancel.is_cancelled() {
            return Ok(FsDeleteResult {
                status: FsDeleteStatus::Cancelled,
                deleted: Vec::new(),
                failed: Vec::new(),
                trashed: false,
                op_ids: Vec::new(),
            });
        }
        let mut deleted = Vec::new();
        let mut failed = Vec::new();
        let mut op_ids = Vec::new();
        let mut status = FsDeleteStatus::Completed;
        for (uri, is_dir) in parsed.into_iter().zip(dir_flags) {
            if cancel.is_cancelled() {
                status = FsDeleteStatus::Cancelled;
                break;
            }
            let ops = match self.vfs_file_ops(&uri) {
                Ok(ops) => ops,
                Err(error) => {
                    failed.push(FsDeleteFailure {
                        uri: uri.as_str().to_string(),
                        error,
                    });
                    continue;
                }
            };
            match ops.delete_permanent(&uri, cancel) {
                Ok(()) => {
                    let op_id = self.record_resource_mutation(
                        ResourceMutationKind::Deleted,
                        uri.clone(),
                        None,
                        is_dir,
                        false,
                    );
                    deleted.push(uri.as_str().to_string());
                    op_ids.push(op_id);
                }
                Err(error) => {
                    if error.params.get("reason").and_then(|v| v.as_str()) == Some("cancelled") {
                        status = FsDeleteStatus::Cancelled;
                        break;
                    }
                    failed.push(FsDeleteFailure {
                        uri: uri.as_str().to_string(),
                        error,
                    });
                }
            }
        }
        Ok(FsDeleteResult {
            status,
            deleted,
            failed,
            trashed: false,
            op_ids,
        })
    }

    /// Moves or copies a batch of files/directories into `dest_dir_uri` (P2-03 / ADR-023).
    /// When `policy == Ask`, pre-scans for destination conflicts and returns
    /// `ConflictsDetected` without mutating any files.
    pub fn fs_transfer_args(&self, args: FsTransferArgs) -> Result<FsTransferResult, AppError> {
        let cancel = TaskCancelRegistry::register(&self.tasks, args.request_id.unwrap_or(0));
        self.fs_transfer_with_cancel(args, &cancel)
    }

    pub(crate) fn fs_transfer_with_cancel(
        &self,
        args: FsTransferArgs,
        cancel: &omniview_core::CancelToken,
    ) -> Result<FsTransferResult, AppError> {
        if args.uris.is_empty() {
            return Err(AppError::internal("empty_transfer_batch"));
        }
        if args.uris.len() > MAX_TRANSFER_BATCH {
            return Err(AppError::internal("transfer_batch_too_large"));
        }
        let dest_dir = ResourceUri::parse(&args.dest_dir_uri)?.canonical_directory()?;
        let dest_stat = self.vfs.stat(&dest_dir)?;
        if dest_stat.kind != ResourceKind::Directory {
            return Err(AppError::invalid_uri(dest_dir.as_str()));
        }

        struct PreparedItem {
            uri: ResourceUri,
            name: String,
            is_dir: bool,
            same_parent: bool,
        }

        let mut prepared = Vec::with_capacity(args.uris.len());
        let mut failed = Vec::new();
        for raw in &args.uris {
            let src = match ResourceUri::parse(raw) {
                Ok(u) => u,
                Err(error) => {
                    failed.push(FsTransferFailure {
                        uri: raw.clone(),
                        error,
                    });
                    continue;
                }
            };
            match self.vfs.stat(&src) {
                Ok(entry) => {
                    let is_dir = entry.kind == ResourceKind::Directory;
                    let same_parent = src
                        .parent_directory()
                        .is_some_and(|p| same_dir_uri(p.as_str(), dest_dir.as_str()));
                    prepared.push(PreparedItem {
                        uri: src,
                        name: entry.name,
                        is_dir,
                        same_parent,
                    });
                }
                Err(error) => {
                    failed.push(FsTransferFailure {
                        uri: src.as_str().to_string(),
                        error,
                    });
                }
            }
        }

        if args.policy == FsTransferConflictPolicy::Ask {
            let mut conflicts = Vec::new();
            for item in &prepared {
                if item.same_parent {
                    // Move into same parent is a no-op; copy into same parent auto-renames.
                    continue;
                }
                if let Ok(Some(existing)) = self.vfs.lookup_child(&dest_dir, &item.name) {
                    conflicts.push(FsTransferConflict {
                        src_uri: item.uri.as_str().to_string(),
                        dest_uri: existing.uri.as_str().to_string(),
                        name: item.name.clone(),
                        src_is_dir: item.is_dir,
                        dest_is_dir: existing.kind == ResourceKind::Directory,
                    });
                }
            }
            if !conflicts.is_empty() {
                return Ok(FsTransferResult {
                    status: FsTransferStatus::ConflictsDetected,
                    completed: Vec::new(),
                    skipped: Vec::new(),
                    conflicts,
                    failed,
                    op_ids: Vec::new(),
                });
            }
        }

        let req_id = args.request_id.unwrap_or(0);
        if cancel.is_cancelled() {
            return Ok(FsTransferResult {
                status: FsTransferStatus::Cancelled,
                completed: Vec::new(),
                skipped: Vec::new(),
                conflicts: Vec::new(),
                failed: Vec::new(),
                op_ids: Vec::new(),
            });
        }
        let is_remote = self.host.is_remote_location(&dest_dir)
            || prepared
                .iter()
                .any(|item| self.host.is_remote_location(&item.uri));
        let _permit = match explorer::ExplorerIoGate::acquire(&self.fs_io, is_remote, cancel) {
            Ok(p) => p,
            Err(_) if cancel.is_cancelled() => {
                return Ok(FsTransferResult {
                    status: FsTransferStatus::Cancelled,
                    completed: Vec::new(),
                    skipped: Vec::new(),
                    conflicts: Vec::new(),
                    failed: Vec::new(),
                    op_ids: Vec::new(),
                });
            }
            Err(e) => return Err(e),
        };
        let total_items = prepared.len() as u64;
        let mut items_done = 0u64;
        let mut cumulative_bytes = 0u64;
        let last_emit = std::cell::Cell::new(Instant::now() - PROGRESS_EMIT_INTERVAL);

        let mut completed = Vec::new();
        let mut skipped = Vec::new();
        let mut op_ids = Vec::new();
        let mut status = FsTransferStatus::Completed;
        let total_known_bytes: Option<u64> = prepared.iter().try_fold(0u64, |acc, item| {
            if item.is_dir {
                return None;
            }
            self.vfs
                .stat(&item.uri)
                .ok()
                .and_then(|e| e.size_bytes)
                .map(|sz| acc.saturating_add(sz))
        });

        let mutation_kind = match args.mode {
            FsTransferMode::Move => ResourceMutationKind::Moved,
            FsTransferMode::Copy => ResourceMutationKind::Copied,
        };

        for item in prepared {
            if cancel.is_cancelled() {
                status = FsTransferStatus::Cancelled;
                break;
            }
            if args.mode == FsTransferMode::Move && item.same_parent {
                skipped.push(item.uri.as_str().to_string());
                items_done += 1;
                if req_id > 0 {
                    self.sink.emit(EngineEvent::FileOpProgress {
                        request_id: req_id,
                        bytes_copied: cumulative_bytes,
                        total_bytes: total_known_bytes,
                        items_done,
                        total_items: Some(total_items),
                    });
                }
                continue;
            }
            let effective_policy = if args.mode == FsTransferMode::Copy
                && item.same_parent
                && args.policy != FsTransferConflictPolicy::Skip
            {
                ConflictPolicy::AutoRename
            } else {
                match args.policy {
                    FsTransferConflictPolicy::AutoRename => ConflictPolicy::AutoRename,
                    FsTransferConflictPolicy::Overwrite => ConflictPolicy::Overwrite,
                    FsTransferConflictPolicy::Skip | FsTransferConflictPolicy::Ask => {
                        ConflictPolicy::Skip
                    }
                }
            };

            let item_bytes = std::cell::Cell::new(0u64);
            let on_progress = |p: omniview_core::FileOpProgress| {
                item_bytes.set(p.bytes_copied);
                if req_id > 0 && last_emit.get().elapsed() >= PROGRESS_EMIT_INTERVAL {
                    last_emit.set(Instant::now());
                    self.sink.emit(EngineEvent::FileOpProgress {
                        request_id: req_id,
                        bytes_copied: cumulative_bytes + p.bytes_copied,
                        total_bytes: total_known_bytes,
                        items_done,
                        total_items: Some(total_items),
                    });
                }
            };

            let same_scheme = item.uri.scheme().eq_ignore_ascii_case(dest_dir.scheme());
            let outcome = if same_scheme {
                let ops = match self.vfs_file_ops(&dest_dir) {
                    Ok(ops) => ops,
                    Err(error) => {
                        failed.push(FsTransferFailure {
                            uri: item.uri.as_str().to_string(),
                            error,
                        });
                        items_done += 1;
                        continue;
                    }
                };
                match args.mode {
                    FsTransferMode::Move => {
                        ops.move_entry(&item.uri, &dest_dir, effective_policy, cancel, &on_progress)
                    }
                    FsTransferMode::Copy => {
                        ops.copy_entry(&item.uri, &dest_dir, effective_policy, cancel, &on_progress)
                    }
                }
            } else {
                match args.mode {
                    FsTransferMode::Move => self.vfs.move_entry_cross_scheme(
                        &item.uri,
                        &dest_dir,
                        effective_policy,
                        cancel,
                        &on_progress,
                    ),
                    FsTransferMode::Copy => self.vfs.copy_entry_cross_scheme(
                        &item.uri,
                        &dest_dir,
                        effective_policy,
                        cancel,
                        &on_progress,
                    ),
                }
            };
            cumulative_bytes += item_bytes.get();
            match outcome {
                Ok(FileOpOutcome::Completed(entry)) => {
                    let op_id = self.record_resource_mutation(
                        mutation_kind,
                        item.uri.clone(),
                        Some(entry.uri.clone()),
                        item.is_dir,
                        false,
                    );
                    completed.push(FsTransferItemResult {
                        src_uri: item.uri.as_str().to_string(),
                        dest_uri: entry.uri.as_str().to_string(),
                        name: entry.name,
                        kind: entry.kind,
                        op_id,
                    });
                    op_ids.push(op_id);
                }
                Ok(FileOpOutcome::Skipped) => {
                    skipped.push(item.uri.as_str().to_string());
                }
                Err(error) => {
                    if error.params.get("reason").and_then(|v| v.as_str()) == Some("cancelled") {
                        status = FsTransferStatus::Cancelled;
                        break;
                    }
                    failed.push(FsTransferFailure {
                        uri: item.uri.as_str().to_string(),
                        error,
                    });
                }
            }
            items_done += 1;
            if req_id > 0 {
                last_emit.set(Instant::now());
                self.sink.emit(EngineEvent::FileOpProgress {
                    request_id: req_id,
                    bytes_copied: cumulative_bytes,
                    total_bytes: total_known_bytes,
                    items_done,
                    total_items: Some(total_items),
                });
            }
        }

        Ok(FsTransferResult {
            status,
            completed,
            skipped,
            conflicts: Vec::new(),
            failed,
            op_ids,
        })
    }

    pub fn fs_compress_zip_args(
        &self,
        args: FsCompressZipArgs,
    ) -> Result<FsCompressZipResult, AppError> {
        let cancel = TaskCancelRegistry::register(&self.tasks, args.request_id.unwrap_or(0));
        self.fs_compress_zip_with_cancel(args, &cancel)
    }

    pub(crate) fn fs_compress_zip_with_cancel(
        &self,
        args: FsCompressZipArgs,
        cancel: &omniview_core::CancelToken,
    ) -> Result<FsCompressZipResult, AppError> {
        if args.uris.is_empty() {
            return Err(AppError::internal("empty_archive_sources"));
        }
        let dest_uri = ResourceUri::parse(&args.dest_zip_uri)?;
        let dest_path = omniview_vfs::uri_to_local_path(&dest_uri)?;
        if dest_path.exists() {
            return Err(AppError::already_exists(dest_uri.as_str()));
        }
        let parent_dir = dest_path
            .parent()
            .ok_or_else(|| AppError::invalid_uri(dest_uri.as_str()))?;
        if !parent_dir.is_dir() {
            return Err(AppError::file_not_found(dest_uri.as_str()));
        }

        let mut src_items = Vec::with_capacity(args.uris.len());
        for raw in &args.uris {
            let src_uri = ResourceUri::parse(raw)?;
            let src_path = omniview_vfs::uri_to_local_path(&src_uri)?;
            let name = src_path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .ok_or_else(|| AppError::invalid_uri(raw))?;
            src_items.push((src_uri, src_path, name));
        }

        let is_remote = self.host.is_remote_location(&dest_uri)
            || src_items
                .iter()
                .any(|(u, _, _)| self.host.is_remote_location(u));
        let _permit = match explorer::ExplorerIoGate::acquire(&self.fs_io, is_remote, cancel) {
            Ok(p) => p,
            Err(_) if cancel.is_cancelled() => {
                return Ok(FsCompressZipResult {
                    status: FsArchiveStatus::Cancelled,
                    zip_uri: dest_uri.as_str().to_string(),
                    files_added: 0,
                    bytes_written: 0,
                    op_id: None,
                });
            }
            Err(e) => return Err(e),
        };

        let mut walked: Vec<(std::path::PathBuf, String, bool)> = Vec::new();
        for (_u, path, name) in &src_items {
            if !collect_zip_sources(path, name, &mut walked, cancel)? {
                return Ok(FsCompressZipResult {
                    status: FsArchiveStatus::Cancelled,
                    zip_uri: dest_uri.as_str().to_string(),
                    files_added: 0,
                    bytes_written: 0,
                    op_id: None,
                });
            }
        }

        let tmp_name = format!(".omniview-zip-tmp-{}", uuid::Uuid::new_v4());
        let tmp_path = parent_dir.join(tmp_name);
        let req_id = args.request_id.unwrap_or(0);
        let total_items = walked.len() as u64;
        let last_emit = std::cell::Cell::new(Instant::now() - PROGRESS_EMIT_INTERVAL);

        let write_result: Result<(FsArchiveStatus, u32, u64), AppError> = (|| {
            let file = std::fs::File::create(&tmp_path)
                .map_err(|e| AppError::internal(format!("zip create tmp: {}", e.kind())))?;
            set_zip_temp_hidden_on_windows(&tmp_path, true);
            let mut writer = zip::ZipWriter::new(file);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            let mut files_added = 0u32;
            let mut cumulative_bytes = 0u64;

            for (idx, (path, rel_name, is_dir)) in walked.iter().enumerate() {
                let items_done = idx as u64;
                if cancel.is_cancelled() {
                    return Ok((FsArchiveStatus::Cancelled, files_added, cumulative_bytes));
                }
                if *is_dir {
                    writer
                        .add_directory(rel_name, options)
                        .map_err(|e| AppError::internal(format!("zip add_dir: {e}")))?;
                } else {
                    writer
                        .start_file(rel_name, options)
                        .map_err(|e| AppError::internal(format!("zip start_file: {e}")))?;
                    let mut src = std::fs::File::open(path)
                        .map_err(|e| AppError::internal(format!("zip open src: {}", e.kind())))?;
                    let finished = copy_reader_to_writer_cancellable(
                        &mut src,
                        &mut writer,
                        cancel,
                        MAX_ARCHIVE_BYTES,
                        &mut cumulative_bytes,
                        &mut |bytes_copied| {
                            if req_id > 0 && last_emit.get().elapsed() >= PROGRESS_EMIT_INTERVAL {
                                last_emit.set(Instant::now());
                                self.sink.emit(EngineEvent::FileOpProgress {
                                    request_id: req_id,
                                    bytes_copied,
                                    total_bytes: None,
                                    items_done,
                                    total_items: Some(total_items),
                                });
                            }
                        },
                    )?;
                    if !finished {
                        return Ok((FsArchiveStatus::Cancelled, files_added, cumulative_bytes));
                    }
                    files_added += 1;
                }
                let items_done = items_done + 1;
                if req_id > 0 && last_emit.get().elapsed() >= PROGRESS_EMIT_INTERVAL {
                    last_emit.set(Instant::now());
                    self.sink.emit(EngineEvent::FileOpProgress {
                        request_id: req_id,
                        bytes_copied: cumulative_bytes,
                        total_bytes: None,
                        items_done,
                        total_items: Some(total_items),
                    });
                }
            }

            let finished_file = writer
                .finish()
                .map_err(|e| AppError::internal(format!("zip finish: {e}")))?;
            let final_size = finished_file
                .metadata()
                .map(|m| m.len())
                .unwrap_or(cumulative_bytes);
            drop(finished_file);
            Ok((FsArchiveStatus::Completed, files_added, final_size))
        })();

        match write_result {
            Ok((FsArchiveStatus::Completed, files_added, bytes_written)) => {
                if dest_path.exists() {
                    let _ = std::fs::remove_file(&tmp_path);
                    return Err(AppError::already_exists(dest_uri.as_str()));
                }
                set_zip_temp_hidden_on_windows(&tmp_path, false);
                if let Err(e) = std::fs::rename(&tmp_path, &dest_path) {
                    let _ = std::fs::remove_file(&tmp_path);
                    return Err(AppError::internal(format!("zip rename: {}", e.kind())));
                }
                let op_id = self.record_resource_mutation(
                    ResourceMutationKind::Created,
                    dest_uri.clone(),
                    None,
                    false,
                    false,
                );
                Ok(FsCompressZipResult {
                    status: FsArchiveStatus::Completed,
                    zip_uri: dest_uri.as_str().to_string(),
                    files_added,
                    bytes_written,
                    op_id: Some(op_id),
                })
            }
            Ok((FsArchiveStatus::Cancelled, files_added, bytes_written)) => {
                let _ = std::fs::remove_file(&tmp_path);
                Ok(FsCompressZipResult {
                    status: FsArchiveStatus::Cancelled,
                    zip_uri: dest_uri.as_str().to_string(),
                    files_added,
                    bytes_written,
                    op_id: None,
                })
            }
            Err(err) => {
                let _ = std::fs::remove_file(&tmp_path);
                Err(err)
            }
        }
    }

    pub fn fs_extract_zip_args(
        &self,
        args: FsExtractZipArgs,
    ) -> Result<FsExtractZipResult, AppError> {
        let cancel = TaskCancelRegistry::register(&self.tasks, args.request_id.unwrap_or(0));
        self.fs_extract_zip_with_cancel(args, &cancel)
    }

    pub(crate) fn fs_extract_zip_with_cancel(
        &self,
        args: FsExtractZipArgs,
        cancel: &omniview_core::CancelToken,
    ) -> Result<FsExtractZipResult, AppError> {
        let zip_uri = ResourceUri::parse(&args.zip_uri)?;
        let zip_path = omniview_vfs::uri_to_local_path(&zip_uri)?;
        if !zip_path.is_file() {
            return Err(AppError::file_not_found(zip_uri.as_str()));
        }
        let dest_dir_uri = ResourceUri::parse(&args.dest_dir_uri)?.canonical_directory()?;
        let dest_dir_path = omniview_vfs::uri_to_local_path(&dest_dir_uri)?;

        let is_remote =
            self.host.is_remote_location(&zip_uri) || self.host.is_remote_location(&dest_dir_uri);
        let _permit = match explorer::ExplorerIoGate::acquire(&self.fs_io, is_remote, cancel) {
            Ok(p) => p,
            Err(_) if cancel.is_cancelled() => {
                return Ok(FsExtractZipResult {
                    status: FsArchiveStatus::Cancelled,
                    dest_dir_uri: dest_dir_uri.as_str().to_string(),
                    files_extracted: 0,
                    bytes_written: 0,
                    skipped: 0,
                    op_id: None,
                });
            }
            Err(e) => return Err(e),
        };

        std::fs::create_dir_all(&dest_dir_path)
            .map_err(|e| AppError::internal(format!("extract create_dir_all: {}", e.kind())))?;
        let canon_dest = std::fs::canonicalize(&dest_dir_path)
            .map_err(|e| AppError::internal(format!("extract canonicalize: {}", e.kind())))?;

        let file = std::fs::File::open(&zip_path)
            .map_err(|e| AppError::internal(format!("extract open zip: {}", e.kind())))?;
        let mut archive = zip::ZipArchive::new(file)
            .map_err(|e| AppError::internal(format!("invalid_zip_archive: {e}")))?;

        if archive.len() > MAX_ARCHIVE_ENTRIES {
            return Err(AppError::internal("archive_entry_limit_exceeded"));
        }

        let req_id = args.request_id.unwrap_or(0);
        let total_items = archive.len() as u64;
        let last_emit = std::cell::Cell::new(Instant::now() - PROGRESS_EMIT_INTERVAL);
        let mut files_extracted = 0u32;
        let mut skipped = 0u32;
        let mut cumulative_bytes = 0u64;
        let mut status = FsArchiveStatus::Completed;

        for idx in 0..archive.len() {
            if cancel.is_cancelled() {
                status = FsArchiveStatus::Cancelled;
                break;
            }
            let mut entry = archive
                .by_index(idx)
                .map_err(|e| AppError::internal(format!("zip entry error: {e}")))?;

            // Skip Unix symlink entries to prevent symlink escape attacks.
            if let Some(mode) = entry.unix_mode() {
                if (mode & 0o170000) == 0o120000 {
                    skipped += 1;
                    continue;
                }
            }

            let raw_name = entry.name().to_string();
            let Some(safe_rel) = validate_safe_zip_rel_path(&raw_name) else {
                skipped += 1;
                continue;
            };
            let out_path = canon_dest.join(&safe_rel);
            if !out_path.starts_with(&canon_dest) {
                skipped += 1;
                continue;
            }

            if entry.is_dir() || raw_name.ends_with('/') {
                std::fs::create_dir_all(&out_path)
                    .map_err(|e| AppError::internal(format!("extract mkdir: {}", e.kind())))?;
            } else {
                if let Some(parent) = out_path.parent() {
                    if !parent.starts_with(&canon_dest) {
                        skipped += 1;
                        continue;
                    }
                    std::fs::create_dir_all(parent).map_err(|e| {
                        AppError::internal(format!("extract parent mkdir: {}", e.kind()))
                    })?;
                }
                // An archive never replaces what is already there: a taken name gets " (2)".
                let created =
                    omniview_vfs::create_file_streamed(&out_path, &dest_dir_uri, |out_file| {
                        copy_reader_to_writer_cancellable(
                            &mut entry,
                            out_file,
                            cancel,
                            MAX_ARCHIVE_BYTES,
                            &mut cumulative_bytes,
                            &mut |bytes_copied| {
                                if req_id > 0 && last_emit.get().elapsed() >= PROGRESS_EMIT_INTERVAL
                                {
                                    last_emit.set(Instant::now());
                                    self.sink.emit(EngineEvent::FileOpProgress {
                                        request_id: req_id,
                                        bytes_copied,
                                        total_bytes: None,
                                        items_done: idx as u64,
                                        total_items: Some(total_items),
                                    });
                                }
                            },
                        )
                    })?;
                if created.is_none() {
                    status = FsArchiveStatus::Cancelled;
                    break;
                }
                files_extracted += 1;
            }

            if req_id > 0 && last_emit.get().elapsed() >= PROGRESS_EMIT_INTERVAL {
                last_emit.set(Instant::now());
                self.sink.emit(EngineEvent::FileOpProgress {
                    request_id: req_id,
                    bytes_copied: cumulative_bytes,
                    total_bytes: None,
                    items_done: (idx + 1) as u64,
                    total_items: Some(total_items),
                });
            }
        }

        let op_id = if status == FsArchiveStatus::Completed {
            Some(self.record_resource_mutation(
                ResourceMutationKind::Created,
                dest_dir_uri.clone(),
                None,
                true,
                false,
            ))
        } else {
            None
        };

        Ok(FsExtractZipResult {
            status,
            dest_dir_uri: dest_dir_uri.as_str().to_string(),
            files_extracted,
            bytes_written: cumulative_bytes,
            skipped,
            op_id,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::kernel_tests_support::{MockProvider, NullSink};
    use crate::engine::OmniViewEngine;
    use omniview_core::{DomainEventSubscriber, EventSink};
    use std::sync::{Arc, Mutex};

    struct CapturingSink(Arc<Mutex<Vec<EngineEvent>>>);
    impl EventSink for CapturingSink {
        fn emit(&self, event: EngineEvent) {
            self.0.lock().unwrap().push(event);
        }
    }

    struct CapturingSubscriber(Arc<Mutex<Vec<DomainEvent>>>);
    impl DomainEventSubscriber for CapturingSubscriber {
        fn on_event(&self, event: &DomainEvent) {
            self.0.lock().unwrap().push(event.clone());
        }
    }

    struct TestHost {
        dir: std::path::PathBuf,
        trash_outcome: TrashOutcome,
    }
    impl TestHost {
        fn new(dir: std::path::PathBuf) -> Self {
            Self {
                dir,
                trash_outcome: TrashOutcome::Unsupported,
            }
        }
        fn with_trash(dir: std::path::PathBuf, trash_outcome: TrashOutcome) -> Self {
            Self { dir, trash_outcome }
        }
    }
    impl omniview_core::PlatformHost for TestHost {
        fn platform_kind(&self) -> omniview_core::PlatformKind {
            omniview_core::PlatformKind::Windows
        }
        fn form_factor(&self) -> omniview_core::FormFactor {
            omniview_core::FormFactor::Desktop
        }
        fn plugin_policy(&self) -> omniview_core::PluginPolicy {
            omniview_core::PluginPolicy::DynamicDownload
        }
        fn device_id(&self) -> &str {
            "dev-fs-ops"
        }
        fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError> {
            omniview_vfs::uri_from_local_path(&self.dir)
        }
        fn cache_dir_uri(&self) -> Result<ResourceUri, AppError> {
            omniview_vfs::uri_from_local_path(&self.dir)
        }
        fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError> {
            omniview_vfs::uri_from_local_path(&self.dir)
        }
        fn log_dir_uri(&self) -> Result<ResourceUri, AppError> {
            omniview_vfs::uri_from_local_path(&self.dir)
        }
        fn system_locale(&self) -> Option<String> {
            None
        }
        fn secure_store_get(&self, _key: &str) -> Result<Option<String>, AppError> {
            Ok(None)
        }
        fn secure_store_set(&self, _key: &str, _value: &str) -> Result<(), AppError> {
            Ok(())
        }
        fn register_platform_vfs_providers(&self) -> Vec<Box<dyn omniview_core::VfsProvider>> {
            Vec::new()
        }
        fn trash_delete(&self, _uris: &[ResourceUri]) -> Result<TrashOutcome, AppError> {
            Ok(self.trash_outcome)
        }
    }

    #[test]
    fn a_rename_on_disk_is_announced_even_when_bindings_cannot_be_updated() {
        let dir =
            std::env::temp_dir().join(format!("omniview_engine_fs_ops_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ui_events = Arc::new(Mutex::new(Vec::new()));
        let domain_events = Arc::new(Mutex::new(Vec::new()));
        let storage = Arc::new(crate::engine::kernel_tests_support::InMemoryStorage::new());
        let engine = OmniViewEngine::builder(
            Arc::new(TestHost::new(dir.clone())),
            Arc::new(CapturingSink(Arc::clone(&ui_events))),
        )
        .unwrap()
        .with_storage(storage.clone())
        .subscribe_domain_events(Arc::new(CapturingSubscriber(Arc::clone(&domain_events))))
        .register_provider(Arc::new(MockProvider))
        .build();
        std::fs::write(dir.join("old.mock"), b"x").unwrap();
        let old_uri = omniview_vfs::uri_from_local_path(&dir.join("old.mock")).unwrap();
        let doc = engine.doc_open(old_uri.as_str()).unwrap();

        storage
            .refuse_relocation
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let renamed = engine
            .fs_rename_args(FsRenameArgs {
                uri: old_uri.as_str().to_string(),
                new_name: "new.mock".into(),
            })
            .expect("the file was renamed, so the operation succeeded");

        assert!(dir.join("new.mock").exists());
        let open_uri = engine.sessions.lock().unwrap()[&doc.doc_id].uri.clone();
        assert_eq!(open_uri.as_str(), renamed.uri, "the open tab must follow");
        let announced = domain_events
            .lock()
            .unwrap()
            .iter()
            .filter(|event| matches!(event, DomainEvent::ResourceMutated { .. }))
            .count();
        assert_eq!(announced, 1);
        assert!(ui_events.lock().unwrap().iter().any(|event| matches!(
            event,
            EngineEvent::ResourceMutated { target_uri: Some(target), .. } if target.as_str() == renamed.uri
        )));
        drop(engine);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn record_resource_mutation_assigns_monotonic_ids_relocates_and_broadcasts() {
        let dir =
            std::env::temp_dir().join(format!("omniview_engine_fs_ops_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ui_events = Arc::new(Mutex::new(Vec::new()));
        let domain_events = Arc::new(Mutex::new(Vec::new()));
        let sink: Arc<dyn EventSink> = Arc::new(CapturingSink(Arc::clone(&ui_events)));
        let host: Arc<dyn omniview_core::PlatformHost> = Arc::new(TestHost::new(dir.clone()));
        let storage = Arc::new(crate::engine::kernel_tests_support::InMemoryStorage::new());

        let old_uri = ResourceUri::parse("file:///D:/work/old.txt").unwrap();
        let new_uri = ResourceUri::parse("file:///D:/work/new.txt").unwrap();
        storage.seed_recent("dev-fs-ops", &old_uri, "old.txt");

        let engine = OmniViewEngine::builder(host, sink)
            .unwrap()
            .with_storage(storage.clone())
            .subscribe_domain_events(Arc::new(CapturingSubscriber(Arc::clone(&domain_events))))
            .register_provider(Arc::new(MockProvider))
            .build();

        let op1 = engine.record_resource_mutation(
            ResourceMutationKind::Renamed,
            old_uri.clone(),
            Some(new_uri.clone()),
            false,
            false,
        );
        let op2 = engine.record_resource_mutation(
            ResourceMutationKind::Deleted,
            new_uri.clone(),
            None,
            false,
            true,
        );
        assert_eq!(op1, 1);
        assert_eq!(op2, 2);

        // Storage binding relocated before notification.
        assert_eq!(storage.recent_uris(), vec![new_uri.as_str().to_string()]);

        let dom = domain_events.lock().unwrap();
        assert_eq!(dom.len(), 2);
        assert!(matches!(
            &dom[0],
            DomainEvent::ResourceMutated {
                op_id: 1,
                mutation: ResourceMutationKind::Renamed,
                target_uri: Some(t),
                trashed: false,
                ..
            } if t == &new_uri
        ));
        assert!(matches!(
            &dom[1],
            DomainEvent::ResourceMutated {
                op_id: 2,
                mutation: ResourceMutationKind::Deleted,
                target_uri: None,
                trashed: true,
                ..
            }
        ));

        let ui = ui_events.lock().unwrap();
        assert_eq!(ui.len(), 2);
        assert!(matches!(
            &ui[0],
            EngineEvent::ResourceMutated {
                op_id: 1,
                kind: ResourceMutationKind::Renamed,
                ..
            }
        ));
        assert!(matches!(
            &ui[1],
            EngineEvent::ResourceMutated {
                op_id: 2,
                kind: ResourceMutationKind::Deleted,
                trashed: true,
                ..
            }
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_binding_relocations_replay_in_fifo_order_and_stay_bounded() {
        let dir = std::env::temp_dir().join(format!(
            "omniview_engine_reloc_queue_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = Arc::new(crate::engine::kernel_tests_support::InMemoryStorage::new());
        let uri_a = ResourceUri::parse("file:///D:/work/a.txt").unwrap();
        let uri_b = ResourceUri::parse("file:///D:/work/b.txt").unwrap();
        let uri_c = ResourceUri::parse("file:///D:/work/c.txt").unwrap();
        storage.seed_recent("dev-fs-ops", &uri_a, "a.txt");

        let engine =
            OmniViewEngine::builder(Arc::new(TestHost::new(dir.clone())), Arc::new(NullSink))
                .unwrap()
                .with_storage(storage.clone())
                .build();

        // Fail both A -> B and B -> C transiently.
        storage
            .refuse_relocation
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let _ = engine.record_resource_mutation(
            ResourceMutationKind::Renamed,
            uri_a.clone(),
            Some(uri_b.clone()),
            false,
            false,
        );
        let _ = engine.record_resource_mutation(
            ResourceMutationKind::Renamed,
            uri_b.clone(),
            Some(uri_c.clone()),
            false,
            false,
        );
        assert_eq!(storage.recent_uris(), vec![uri_a.as_str().to_string()]);
        assert_eq!(engine.pending_binding_relocations.lock().unwrap().len(), 2);

        // Once DB recovers, a subsequent read replays A -> B then B -> C in strict FIFO order.
        storage
            .refuse_relocation
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let recent = engine.doc_list_recent(10).unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].local_uri, uri_c.as_str());
        assert!(engine
            .pending_binding_relocations
            .lock()
            .unwrap()
            .is_empty());

        // Queue stays bounded under sustained failure.
        storage
            .refuse_relocation
            .store(true, std::sync::atomic::Ordering::SeqCst);
        for i in 0..(MAX_PENDING_BINDING_RELOCATIONS + 20) {
            let from = ResourceUri::parse(&format!("file:///D:/work/f{i}.txt")).unwrap();
            let to = ResourceUri::parse(&format!("file:///D:/work/g{i}.txt")).unwrap();
            let _ = engine.record_resource_mutation(
                ResourceMutationKind::Renamed,
                from,
                Some(to),
                false,
                false,
            );
        }
        assert_eq!(
            engine.pending_binding_relocations.lock().unwrap().len(),
            MAX_PENDING_BINDING_RELOCATIONS
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fs_create_rename_and_delete_commands_emit_mutations_and_protect_unsupported_trash() {
        let dir =
            std::env::temp_dir().join(format!("omniview_engine_p202_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ui_events = Arc::new(Mutex::new(Vec::new()));
        let storage = Arc::new(crate::engine::kernel_tests_support::InMemoryStorage::new());
        let engine = OmniViewEngine::builder(
            Arc::new(TestHost::new(dir.clone())),
            Arc::new(CapturingSink(Arc::clone(&ui_events))),
        )
        .unwrap()
        .with_storage(storage.clone())
        .build();

        let parent_uri = omniview_vfs::uri_from_local_path(&dir).unwrap();
        let created_dir = engine
            .fs_create_dir_args(FsCreateDirArgs {
                parent_uri: parent_uri.as_str().to_string(),
                name: "docs".to_string(),
            })
            .unwrap();
        assert_eq!(created_dir.kind, ResourceKind::Directory);

        let created_file = engine
            .fs_create_file_args(FsCreateFileArgs {
                parent_uri: created_dir.uri.clone(),
                name: "note.md".to_string(),
                initial_text: Some("# Title\n".to_string()),
            })
            .unwrap();
        assert_eq!(created_file.name, "note.md");
        // Duplicate and reserved names must fail cleanly.
        assert_eq!(
            engine
                .fs_create_file_args(FsCreateFileArgs {
                    parent_uri: created_dir.uri.clone(),
                    name: "note.md".to_string(),
                    initial_text: None,
                })
                .unwrap_err()
                .params["reason"],
            "already_exists"
        );
        assert_eq!(
            engine
                .fs_create_file_args(FsCreateFileArgs {
                    parent_uri: created_dir.uri.clone(),
                    name: "CON.txt".to_string(),
                    initial_text: None,
                })
                .unwrap_err()
                .params["reason"],
            "invalid_name"
        );

        let old_uri = ResourceUri::parse(&created_file.uri).unwrap();
        storage.seed_recent("dev-fs-ops", &old_uri, "note.md");
        let renamed = engine
            .fs_rename_args(FsRenameArgs {
                uri: created_file.uri.clone(),
                new_name: "guide.md".to_string(),
            })
            .unwrap();
        assert_eq!(renamed.name, "guide.md");
        assert_eq!(storage.recent_uris(), vec![renamed.uri.clone()]);

        // Unsupported Recycle Bin must NEVER delete permanently.
        let trash_res = engine
            .fs_delete_args(FsDeleteArgs {
                uris: vec![renamed.uri.clone()],
                permanent: false,
                request_id: None,
            })
            .unwrap();
        assert_eq!(trash_res.status, FsDeleteStatus::TrashUnsupported);
        assert!(dir.join("docs").join("guide.md").exists());

        // Permanent delete reports partial failures cleanly.
        let missing_uri = format!("{}missing.txt", created_dir.uri);
        let perm_res = engine
            .fs_delete_args(FsDeleteArgs {
                uris: vec![renamed.uri.clone(), missing_uri],
                permanent: true,
                request_id: None,
            })
            .unwrap();
        assert_eq!(perm_res.status, FsDeleteStatus::Completed);
        assert!(!perm_res.trashed);
        assert_eq!(perm_res.deleted, vec![renamed.uri]);
        assert_eq!(perm_res.failed.len(), 1);
        assert!(!dir.join("docs").join("guide.md").exists());

        // Pre-cancelled delete performs zero removals.
        let keep_file = engine
            .fs_create_file_args(FsCreateFileArgs {
                parent_uri: created_dir.uri,
                name: "keep.txt".to_string(),
                initial_text: None,
            })
            .unwrap();
        engine.request_cancel(77);
        let cancelled = engine
            .fs_delete_args(FsDeleteArgs {
                uris: vec![keep_file.uri],
                permanent: true,
                request_id: Some(77),
            })
            .unwrap();
        assert_eq!(cancelled.status, FsDeleteStatus::Cancelled);
        assert!(dir.join("docs").join("keep.txt").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fs_delete_trashed_emits_deleted_with_trashed_flag() {
        let dir =
            std::env::temp_dir().join(format!("omniview_engine_trash_ok_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("sample.txt");
        std::fs::write(&file, b"abc").unwrap();
        let uri = omniview_vfs::uri_from_local_path(&file).unwrap();
        let ui_events = Arc::new(Mutex::new(Vec::new()));
        let engine = OmniViewEngine::builder(
            Arc::new(TestHost::with_trash(dir.clone(), TrashOutcome::Trashed)),
            Arc::new(CapturingSink(Arc::clone(&ui_events))),
        )
        .unwrap()
        .build();

        let res = engine
            .fs_delete_args(FsDeleteArgs {
                uris: vec![uri.as_str().to_string()],
                permanent: false,
                request_id: None,
            })
            .unwrap();
        assert_eq!(res.status, FsDeleteStatus::Completed);
        assert!(res.trashed);
        assert_eq!(res.deleted.len(), 1);
        assert_eq!(res.op_ids.len(), 1);
        let ui = ui_events.lock().unwrap();
        assert!(matches!(
            ui.last(),
            Some(EngineEvent::ResourceMutated {
                kind: ResourceMutationKind::Deleted,
                trashed: true,
                ..
            })
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ephemeral_memory_uri_rejects_write_ports() {
        let dir =
            std::env::temp_dir().join(format!("omniview_engine_mem_ro_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let engine =
            OmniViewEngine::builder(Arc::new(TestHost::new(dir.clone())), Arc::new(NullSink))
                .unwrap()
                .build();
        let mem = ResourceUri::parse("memory://ephemeral/x.txt").unwrap();
        assert!(engine.vfs_writer(&mem).is_err());
        assert!(engine.vfs_file_ops(&mem).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fs_transfer_copy_move_conflicts_cycle_partial_and_cancel() {
        let dir =
            std::env::temp_dir().join(format!("omniview_engine_p203_{}", uuid::Uuid::new_v4()));
        let src_dir = dir.join("src");
        let dst_dir = dir.join("dst");
        let nested_dir = src_dir.join("nested");
        std::fs::create_dir_all(&nested_dir).unwrap();
        std::fs::create_dir_all(&dst_dir).unwrap();
        let a = src_dir.join("a.txt");
        let b = src_dir.join("b.txt");
        std::fs::write(&a, b"alpha").unwrap();
        std::fs::write(&b, b"beta").unwrap();
        std::fs::write(dst_dir.join("a.txt"), b"existing").unwrap();

        let ui_events = Arc::new(Mutex::new(Vec::new()));
        let storage = Arc::new(crate::engine::kernel_tests_support::InMemoryStorage::new());
        let engine = OmniViewEngine::builder(
            Arc::new(TestHost::new(dir.clone())),
            Arc::new(CapturingSink(Arc::clone(&ui_events))),
        )
        .unwrap()
        .with_storage(storage.clone())
        .build();

        let src_dir_uri = omniview_vfs::uri_from_local_path(&src_dir).unwrap();
        let dst_dir_uri = omniview_vfs::uri_from_local_path(&dst_dir).unwrap();
        let nested_uri = omniview_vfs::uri_from_local_path(&nested_dir).unwrap();
        let a_uri = omniview_vfs::uri_from_local_path(&a).unwrap();
        let b_uri = omniview_vfs::uri_from_local_path(&b).unwrap();

        // Same-directory copy auto-renames without overwriting itself.
        let same_copy = engine
            .fs_transfer_args(FsTransferArgs {
                uris: vec![a_uri.as_str().to_string()],
                dest_dir_uri: src_dir_uri.as_str().to_string(),
                mode: FsTransferMode::Copy,
                policy: FsTransferConflictPolicy::Ask,
                request_id: Some(10),
            })
            .unwrap();
        assert_eq!(same_copy.status, FsTransferStatus::Completed);
        assert_eq!(same_copy.completed.len(), 1);
        assert_eq!(same_copy.completed[0].name, "a (2).txt");
        assert!(src_dir.join("a (2).txt").exists());

        // Same-directory move is a safe no-op (`skipped`).
        let same_move = engine
            .fs_transfer_args(FsTransferArgs {
                uris: vec![a_uri.as_str().to_string()],
                dest_dir_uri: src_dir_uri.as_str().to_string(),
                mode: FsTransferMode::Move,
                policy: FsTransferConflictPolicy::Ask,
                request_id: None,
            })
            .unwrap();
        assert_eq!(same_move.status, FsTransferStatus::Completed);
        assert_eq!(same_move.skipped.len(), 1);
        assert!(same_move.completed.is_empty());

        // `Ask` detects conflict without mutating destination or moving `b.txt`.
        let ask = engine
            .fs_transfer_args(FsTransferArgs {
                uris: vec![a_uri.as_str().to_string(), b_uri.as_str().to_string()],
                dest_dir_uri: dst_dir_uri.as_str().to_string(),
                mode: FsTransferMode::Move,
                policy: FsTransferConflictPolicy::Ask,
                request_id: None,
            })
            .unwrap();
        assert_eq!(ask.status, FsTransferStatus::ConflictsDetected);
        assert_eq!(ask.conflicts.len(), 1);
        assert_eq!(ask.conflicts[0].name, "a.txt");
        assert!(b.exists());
        assert_eq!(std::fs::read(dst_dir.join("a.txt")).unwrap(), b"existing");

        // `Skip` leaves existing `a.txt` untouched and copies `b.txt`.
        let skip_res = engine
            .fs_transfer_args(FsTransferArgs {
                uris: vec![a_uri.as_str().to_string(), b_uri.as_str().to_string()],
                dest_dir_uri: dst_dir_uri.as_str().to_string(),
                mode: FsTransferMode::Copy,
                policy: FsTransferConflictPolicy::Skip,
                request_id: None,
            })
            .unwrap();
        assert_eq!(skip_res.status, FsTransferStatus::Completed);
        assert_eq!(skip_res.skipped, vec![a_uri.as_str().to_string()]);
        assert_eq!(skip_res.completed.len(), 1);
        assert_eq!(std::fs::read(dst_dir.join("a.txt")).unwrap(), b"existing");
        assert_eq!(std::fs::read(dst_dir.join("b.txt")).unwrap(), b"beta");

        // `AutoRename` creates `a (2).txt` in `dst`.
        let rename_copy = engine
            .fs_transfer_args(FsTransferArgs {
                uris: vec![a_uri.as_str().to_string()],
                dest_dir_uri: dst_dir_uri.as_str().to_string(),
                mode: FsTransferMode::Copy,
                policy: FsTransferConflictPolicy::AutoRename,
                request_id: None,
            })
            .unwrap();
        assert_eq!(rename_copy.completed[0].name, "a (2).txt");

        // `Overwrite` moves `a.txt` and relocates its device binding.
        storage.seed_recent("dev-fs-ops", &a_uri, "a.txt");
        let overwrite_move = engine
            .fs_transfer_args(FsTransferArgs {
                uris: vec![a_uri.as_str().to_string()],
                dest_dir_uri: dst_dir_uri.as_str().to_string(),
                mode: FsTransferMode::Move,
                policy: FsTransferConflictPolicy::Overwrite,
                request_id: Some(11),
            })
            .unwrap();
        assert_eq!(overwrite_move.status, FsTransferStatus::Completed);
        assert!(!a.exists());
        assert_eq!(std::fs::read(dst_dir.join("a.txt")).unwrap(), b"alpha");
        assert_eq!(
            storage.recent_uris(),
            vec![overwrite_move.completed[0].dest_uri.clone()]
        );

        // Moving a directory into its own descendant fails with `cycle_detected`.
        let cycle = engine
            .fs_transfer_args(FsTransferArgs {
                uris: vec![src_dir_uri.as_str().to_string()],
                dest_dir_uri: nested_uri.as_str().to_string(),
                mode: FsTransferMode::Move,
                policy: FsTransferConflictPolicy::Skip,
                request_id: None,
            })
            .unwrap();
        assert_eq!(cycle.status, FsTransferStatus::Completed);
        assert!(cycle.completed.is_empty());
        assert_eq!(cycle.failed.len(), 1);
        assert_eq!(cycle.failed[0].error.params["reason"], "cycle_detected");

        // Partial failure reports missing item while transferring valid item.
        let missing_uri = format!("{}does-not-exist.txt", src_dir_uri.as_str());
        let partial = engine
            .fs_transfer_args(FsTransferArgs {
                uris: vec![b_uri.as_str().to_string(), missing_uri],
                dest_dir_uri: dst_dir_uri.as_str().to_string(),
                mode: FsTransferMode::Copy,
                policy: FsTransferConflictPolicy::AutoRename,
                request_id: None,
            })
            .unwrap();
        assert_eq!(partial.status, FsTransferStatus::Completed);
        assert_eq!(partial.completed.len(), 1);
        assert_eq!(partial.failed.len(), 1);

        // Pre-cancelled transfer does nothing.
        engine.request_cancel(88);
        let cancelled = engine
            .fs_transfer_args(FsTransferArgs {
                uris: vec![b_uri.as_str().to_string()],
                dest_dir_uri: nested_uri.as_str().to_string(),
                mode: FsTransferMode::Move,
                policy: FsTransferConflictPolicy::Skip,
                request_id: Some(88),
            })
            .unwrap();
        assert_eq!(cancelled.status, FsTransferStatus::Cancelled);
        assert!(b.exists());

        // Progress events were emitted for request_id 11.
        let ui = ui_events.lock().unwrap();
        assert!(ui.iter().any(|e| matches!(
            e,
            EngineEvent::FileOpProgress {
                request_id: 11,
                items_done: 1,
                total_items: Some(1),
                ..
            }
        )));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn live_session_uri_and_baseline_rebind_on_rename_and_ancestor_dir_move() {
        let dir =
            std::env::temp_dir().join(format!("omniview_engine_rebind_{}", uuid::Uuid::new_v4()));
        let folder = dir.join("folder");
        let dest = dir.join("dest");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::create_dir_all(&dest).unwrap();
        let file = folder.join("note.mock");
        std::fs::write(&file, b"hello world").unwrap();

        let storage = Arc::new(crate::engine::kernel_tests_support::InMemoryStorage::new());
        let engine =
            OmniViewEngine::builder(Arc::new(TestHost::new(dir.clone())), Arc::new(NullSink))
                .unwrap()
                .with_storage(storage)
                .register_provider(Arc::new(MockProvider))
                .build();

        let file_uri = omniview_vfs::uri_from_local_path(&file).unwrap();
        let opened = engine.doc_open(file_uri.as_str()).unwrap();

        // Direct rename updates session URI and baseline handle.
        let renamed = engine
            .fs_rename_args(FsRenameArgs {
                uri: file_uri.as_str().to_string(),
                new_name: "renamed.mock".to_string(),
            })
            .unwrap();
        {
            let sessions = engine.sessions.lock().unwrap();
            let s = sessions.get(&opened.doc_id).unwrap();
            assert_eq!(s.uri.as_str(), renamed.uri);
            assert_eq!(s.baseline.handle.uri().as_str(), renamed.uri);
        }

        // Moving the ancestor directory updates the descendant session URI and handle.
        let folder_uri = omniview_vfs::uri_from_local_path(&folder).unwrap();
        let dest_uri = omniview_vfs::uri_from_local_path(&dest).unwrap();
        let moved = engine
            .fs_transfer_args(FsTransferArgs {
                uris: vec![folder_uri.as_str().to_string()],
                dest_dir_uri: dest_uri.as_str().to_string(),
                mode: FsTransferMode::Move,
                policy: FsTransferConflictPolicy::Skip,
                request_id: None,
            })
            .unwrap();
        assert_eq!(moved.completed.len(), 1);
        let expected_uri =
            omniview_vfs::uri_from_local_path(&dest.join("folder").join("renamed.mock")).unwrap();
        {
            let sessions = engine.sessions.lock().unwrap();
            let s = sessions.get(&opened.doc_id).unwrap();
            assert_eq!(s.uri.as_str(), expected_uri.as_str());
            assert_eq!(s.baseline.handle.uri().as_str(), expected_uri.as_str());
        }

        let status = engine
            .doc_get_resource_status_args(crate::engine::ipc::DocGetResourceStatusArgs {
                doc_id: opened.doc_id,
                request_id: 99,
            })
            .unwrap();
        assert_eq!(
            status.availability,
            omniview_core::ResourceAvailability::Available
        );
        assert_eq!(
            status.change,
            omniview_core::ResourceChange::NoChangeObserved
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fs_transfer_copies_across_memory_and_file_schemes_and_releases_bulkhead() {
        let dir =
            std::env::temp_dir().join(format!("omniview_fs_cross_scheme_{}", uuid::Uuid::new_v4()));
        let dest = dir.join("dest");
        std::fs::create_dir_all(&dest).unwrap();

        let ui_events = Arc::new(Mutex::new(Vec::<EngineEvent>::new()));
        let host: Arc<dyn omniview_core::PlatformHost> = Arc::new(TestHost::new(dir.clone()));
        let engine = OmniViewEngine::builder(host, Arc::new(CapturingSink(Arc::clone(&ui_events))))
            .unwrap()
            .build();

        let mem_uri = engine
            .memory_vfs
            .insert("cs2", "memo.txt", b"hello cross scheme".to_vec(), false)
            .unwrap();
        let dest_uri = omniview_vfs::uri_from_local_path(&dest).unwrap();

        let res = engine
            .fs_transfer_args(FsTransferArgs {
                uris: vec![mem_uri.as_str().to_string()],
                dest_dir_uri: dest_uri.as_str().to_string(),
                mode: FsTransferMode::Copy,
                policy: FsTransferConflictPolicy::Skip,
                request_id: None,
            })
            .unwrap();
        assert_eq!(res.status, FsTransferStatus::Completed);
        assert_eq!(res.completed.len(), 1);
        assert_eq!(
            std::fs::read(dest.join("memo.txt")).unwrap(),
            b"hello cross scheme"
        );
        assert_eq!(engine.fs_io.counts(), (0, 0));
        assert!(ui_events.lock().unwrap().iter().any(|e| matches!(
            e,
            EngineEvent::ResourceMutated {
                kind: ResourceMutationKind::Copied,
                ..
            }
        )));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_binary_to_dir_uri_auto_renames_on_collision() {
        let dir =
            std::env::temp_dir().join(format!("omniview_snap_autorename_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let host: Arc<dyn omniview_core::PlatformHost> = Arc::new(TestHost::new(dir.clone()));
        let ui_events = Arc::new(Mutex::new(Vec::<EngineEvent>::new()));
        let engine = OmniViewEngine::builder(host, Arc::new(CapturingSink(Arc::clone(&ui_events))))
            .unwrap()
            .build();
        let dir_uri = omniview_vfs::uri_from_local_path(&dir).unwrap();

        let u1 = engine
            .save_binary_to_dir_uri(dir_uri.as_str(), "snap.png", b"png-1")
            .unwrap();
        let u2 = engine
            .save_binary_to_dir_uri(dir_uri.as_str(), "snap.png", b"png-2")
            .unwrap();
        let u3 = engine
            .save_binary_to_dir_uri(dir_uri.as_str(), "snap.png", b"png-3")
            .unwrap();

        assert!(u1.as_str().ends_with("/snap.png"));
        assert!(u2.as_str().ends_with("/snap%20(2).png") || u2.as_str().ends_with("/snap (2).png"));
        assert!(u3.as_str().ends_with("/snap%20(3).png") || u3.as_str().ends_with("/snap (3).png"));
        assert_eq!(std::fs::read(dir.join("snap.png")).unwrap(), b"png-1");
        assert_eq!(std::fs::read(dir.join("snap (2).png")).unwrap(), b"png-2");
        assert_eq!(std::fs::read(dir.join("snap (3).png")).unwrap(), b"png-3");
        engine
            .save_binary_to_dir_uri(dir_uri.as_str(), "100%20#1.png", b"png-4")
            .unwrap();
        assert_eq!(std::fs::read(dir.join("100%20#1.png")).unwrap(), b"png-4");

        let start = std::sync::Barrier::new(2);
        let publish = |bytes: &[u8]| {
            start.wait();
            engine
                .save_binary_to_dir_uri(dir_uri.as_str(), "race.png", bytes)
                .unwrap()
        };
        std::thread::scope(|scope| {
            let other = scope.spawn(|| publish(b"left"));
            let right = publish(b"right");
            let left = other.join().unwrap();
            assert_ne!(left, right);
            for (uri, bytes) in [(left, b"left".as_slice()), (right, b"right".as_slice())] {
                assert_eq!(
                    std::fs::read(dir.join(uri.last_segment().unwrap())).unwrap(),
                    bytes
                );
            }
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fs_compress_and_extract_zip_roundtrip_and_zip_slip_guard() {
        use std::io::Write;

        let dir = std::env::temp_dir().join(format!("omniview_zip_p224_{}", uuid::Uuid::new_v4()));
        let src_dir = dir.join("src");
        let nested = src_dir.join("sub");
        let out_dir = dir.join("out");
        std::fs::create_dir_all(&nested).unwrap();
        let file_a = src_dir.join("hello.txt");
        let file_b = nested.join("deep.md");
        std::fs::write(&file_a, b"hello archive").unwrap();
        std::fs::write(&file_b, b"# Nested").unwrap();

        let host: Arc<dyn omniview_core::PlatformHost> = Arc::new(TestHost::new(dir.clone()));
        let ui_events = Arc::new(Mutex::new(Vec::<EngineEvent>::new()));
        let engine = OmniViewEngine::builder(host, Arc::new(CapturingSink(Arc::clone(&ui_events))))
            .unwrap()
            .build();

        let src_uri = omniview_vfs::uri_from_local_path(&src_dir).unwrap();
        let zip_path = dir.join("bundle.zip");
        let zip_uri = omniview_vfs::uri_from_local_path(&zip_path).unwrap();

        let comp = engine
            .fs_compress_zip_args(FsCompressZipArgs {
                uris: vec![src_uri.as_str().to_string()],
                dest_zip_uri: zip_uri.as_str().to_string(),
                request_id: None,
            })
            .unwrap();
        assert_eq!(comp.status, FsArchiveStatus::Completed);
        assert_eq!(comp.files_added, 2);
        assert!(zip_path.is_file());

        let out_uri = omniview_vfs::uri_from_local_path(&out_dir).unwrap();
        let ext = engine
            .fs_extract_zip_args(FsExtractZipArgs {
                zip_uri: zip_uri.as_str().to_string(),
                dest_dir_uri: out_uri.as_str().to_string(),
                request_id: None,
            })
            .unwrap();
        assert_eq!(ext.status, FsArchiveStatus::Completed);
        assert_eq!(ext.files_extracted, 2);
        assert_eq!(ext.skipped, 0);
        assert_eq!(
            std::fs::read(out_dir.join("src").join("hello.txt")).unwrap(),
            b"hello archive"
        );
        assert_eq!(
            std::fs::read(out_dir.join("src").join("sub").join("deep.md")).unwrap(),
            b"# Nested"
        );

        // Extracting over edited files keeps them and adds numbered copies.
        let edited = out_dir.join("src").join("hello.txt");
        std::fs::write(&edited, b"my edits").unwrap();
        let again = engine
            .fs_extract_zip_args(FsExtractZipArgs {
                zip_uri: zip_uri.as_str().to_string(),
                dest_dir_uri: out_uri.as_str().to_string(),
                request_id: None,
            })
            .unwrap();
        assert_eq!(again.files_extracted, 2);
        assert_eq!(std::fs::read(&edited).unwrap(), b"my edits");
        assert_eq!(
            std::fs::read(out_dir.join("src").join("hello (2).txt")).unwrap(),
            b"hello archive"
        );

        // Craft a malicious archive containing Zip-Slip & absolute entries.
        let evil_zip = dir.join("evil.zip");
        {
            let f = std::fs::File::create(&evil_zip).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("../escape.txt", opts).unwrap();
            zw.write_all(b"escaped").unwrap();
            zw.start_file("/abs/evil.txt", opts).unwrap();
            zw.write_all(b"abs").unwrap();
            zw.start_file("safe.txt", opts).unwrap();
            zw.write_all(b"ok").unwrap();
            zw.finish().unwrap();
        }
        let evil_out = dir.join("evil_out");
        let evil_res = engine
            .fs_extract_zip_args(FsExtractZipArgs {
                zip_uri: omniview_vfs::uri_from_local_path(&evil_zip)
                    .unwrap()
                    .as_str()
                    .to_string(),
                dest_dir_uri: omniview_vfs::uri_from_local_path(&evil_out)
                    .unwrap()
                    .as_str()
                    .to_string(),
                request_id: None,
            })
            .unwrap();
        assert_eq!(evil_res.status, FsArchiveStatus::Completed);
        assert_eq!(evil_res.files_extracted, 1);
        assert_eq!(evil_res.skipped, 2);
        assert!(!dir.join("escape.txt").exists());
        assert_eq!(std::fs::read(evil_out.join("safe.txt")).unwrap(), b"ok");

        // Pre-cancelled compress leaves no temp/target file behind.
        let cancel_zip = dir.join("cancelled.zip");
        let cancelled = omniview_core::CancelToken::new();
        cancelled.cancel();
        let cancel_res = engine
            .fs_compress_zip_with_cancel(
                FsCompressZipArgs {
                    uris: vec![src_uri.as_str().to_string()],
                    dest_zip_uri: omniview_vfs::uri_from_local_path(&cancel_zip)
                        .unwrap()
                        .as_str()
                        .to_string(),
                    request_id: None,
                },
                &cancelled,
            )
            .unwrap();
        assert_eq!(cancel_res.status, FsArchiveStatus::Cancelled);
        assert!(!cancel_zip.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
