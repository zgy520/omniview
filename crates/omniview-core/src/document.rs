use crate::anchor::AnchorCoordinate;
use crate::error::AppError;
use crate::event::{CancelToken, EventSink};
use crate::resource_status::{ResourceObservation, ResourceStatusCapabilities};
use crate::uri::ResourceUri;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Seek};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ResourceKind {
    File,
    Directory,
    Volume,
    WebPage,
}

/// Read-only filesystem attributes of a directory child (EXP-01). `unknown`
/// is set when the source cannot report attributes reliably; callers must
/// not treat an unknown cloud/reparse state as safe for automatic reads.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DirChildAttrs {
    pub hidden: bool,
    pub system: bool,
    pub reparse: bool,
    pub cloud_placeholder: bool,
    pub offline: bool,
    pub unknown: bool,
}

impl DirChildAttrs {
    /// True when automatic content reads must not happen (cloud placeholder,
    /// offline or unknown state). Metadata display stays allowed.
    pub fn blocks_auto_read(&self) -> bool {
        self.cloud_placeholder || self.offline || self.unknown
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VfsEntry {
    pub uri: ResourceUri,
    pub parent_uri: Option<ResourceUri>,
    pub name: String,
    pub kind: ResourceKind,
    pub size_bytes: Option<u64>,
    pub modified_at: Option<i64>,
    #[serde(default)]
    pub attrs: DirChildAttrs,
    #[serde(default)]
    pub is_link: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiveResourceStat {
    pub size_bytes: u64,
    pub modified_unix_nanos: Option<u128>,
    pub created_unix_nanos: Option<u128>,
}

pub trait ReadSeek: Read + Seek {}
impl<T: Read + Seek> ReadSeek for T {}

/// One child of a directory as a scan reports it: enough to filter and order the children,
/// without an identity URI for each of them.
#[derive(Debug, Clone, Copy)]
pub struct DirChild<'a> {
    pub name: &'a str,
    pub kind: ResourceKind,
    /// The child is a link: its identity is that of the resource it leads to, which only
    /// the source can work out.
    pub is_link: bool,
    pub size_bytes: Option<u64>,
    pub modified_at: Option<i64>,
    pub attrs: DirChildAttrs,
}

/// How a directory scan ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DirScan {
    /// The directory has more children than the scan was allowed to examine, so some were
    /// never visited.
    pub truncated: bool,
    /// Children examined but not visited (unreadable metadata, non-Unicode
    /// name, per-entry enumeration error). A scan with `skipped > 0` is a
    /// partial result: it must never be reported as a complete empty dir.
    pub skipped: u64,
    /// Total children examined (visited + skipped), bounded by the budget.
    pub examined: u64,
}

impl DirScan {
    pub fn complete(&self) -> bool {
        !self.truncated && self.skipped == 0
    }
}

/// A plain single child name: no separators, no `.`/`..`, no drive/stream
/// colon, no NUL. Exact-name lookup accepts only this shape so a lookup can
/// never escape its parent directory.
pub fn is_plain_child_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\\', ':', '\0'])
}

fn scan_cancelled() -> AppError {
    AppError::internal("directory scan cancelled")
}

/// `scan_dir` for a source that can only list: visits what `list` returns.
fn scan_listing(
    listing: Vec<VfsEntry>,
    max_children: usize,
    cancel: &CancelToken,
    visit: &mut dyn FnMut(DirChild<'_>),
) -> Result<DirScan, AppError> {
    for (examined, entry) in listing.iter().enumerate() {
        if examined == max_children {
            return Ok(DirScan {
                truncated: true,
                skipped: 0,
                examined: examined as u64,
            });
        }
        if examined % 256 == 0 && cancel.is_cancelled() {
            return Err(scan_cancelled());
        }
        visit(DirChild {
            name: &entry.name,
            kind: entry.kind,
            is_link: entry.is_link,
            size_bytes: entry.size_bytes,
            modified_at: entry.modified_at,
            attrs: entry.attrs,
        });
    }
    Ok(DirScan {
        truncated: false,
        skipped: 0,
        examined: listing.len() as u64,
    })
}

/// `child_uris` for a source that can only list: looks the names up in what `list` returns.
fn uris_from_listing(
    listing: Vec<VfsEntry>,
    children: &[DirChild<'_>],
) -> Vec<Option<ResourceUri>> {
    let by_name: HashMap<&str, &ResourceUri> = listing
        .iter()
        .map(|entry| (entry.name.as_str(), &entry.uri))
        .collect();
    children
        .iter()
        .map(|child| by_name.get(child.name).map(|uri| (*uri).clone()))
        .collect()
}

pub trait ResourceHandle: Send + Sync {
    fn uri(&self) -> &ResourceUri;
    /// Returns `Some` only when direct local memory-mapping is safe; `None` for remote/virtual streams.
    fn try_local_path(&self) -> Option<&Path>;
    fn size_bytes(&self) -> Option<u64>;
    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError>;
    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError>;
    fn live_stat(&self) -> Result<Option<LiveResourceStat>, AppError> {
        Ok(self.size_bytes().map(|size_bytes| LiveResourceStat {
            size_bytes,
            modified_unix_nanos: None,
            created_unix_nanos: None,
        }))
    }
    /// Observation capabilities supported by this resource handle.
    fn status_capabilities(&self) -> ResourceStatusCapabilities {
        ResourceStatusCapabilities::default()
    }
    /// Observes live resource metadata without reading content bytes.
    /// The conservative default returns only a cached size and never claims liveness.
    fn observe_status(&self, cancel: &CancelToken) -> Result<ResourceObservation, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::resource_status_error("cancelled", true));
        }
        Ok(ResourceObservation::cached_only(self.size_bytes()))
    }
    /// Opens a seekable reader together with observation facts taken from the same opened
    /// object, preventing address-replacement races between metadata and read bytes.
    fn open_seekable_reader_observed(
        &self,
        cancel: &CancelToken,
    ) -> Result<(Box<dyn ReadSeek + Send>, ResourceObservation), AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::resource_status_error("cancelled", true));
        }
        let reader = self.open_seekable_reader()?;
        let obs = self.observe_status(cancel)?;
        Ok((reader, obs))
    }
}

pub trait VfsProvider: Send + Sync {
    fn scheme(&self) -> &'static str;
    fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError>;
    fn list_dir(&self, dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError>;
    /// Visits the children of `dir_uri` in the order the source enumerates them, without
    /// sorting or keeping any: the caller decides what to retain, so a directory far larger
    /// than one listing may hold can still be gone through. Stops, reporting `truncated`,
    /// once `max_children` children have been examined. The default visits what `list_dir`
    /// returns, bounds included.
    fn scan_dir(
        &self,
        dir_uri: &ResourceUri,
        max_children: usize,
        cancel: &CancelToken,
        visit: &mut dyn FnMut(DirChild<'_>),
    ) -> Result<DirScan, AppError> {
        scan_listing(self.list_dir(dir_uri)?, max_children, cancel, visit)
    }
    /// The identity URIs of children of `dir_uri` as a scan reported them, in the order
    /// given: the URIs `stat` and `list_dir` report for them. They are worked out from what
    /// the scan said, without looking at each child again, so a child removed since the scan
    /// still gets the URI it had. `None` for a child the source cannot name. The default
    /// looks the names up in what `list_dir` returns.
    fn child_uris(
        &self,
        dir_uri: &ResourceUri,
        children: &[DirChild<'_>],
    ) -> Result<Vec<Option<ResourceUri>>, AppError> {
        Ok(uris_from_listing(self.list_dir(dir_uri)?, children))
    }
    /// Exact single-child lookup by plain name, constrained to `dir_uri`.
    /// Unlike a scan this is not subject to scan budgets, so a child beyond
    /// a truncated scan can still be located. `Ok(None)` means the child
    /// does not exist; errors mean existence could not be determined.
    fn lookup_child(
        &self,
        dir_uri: &ResourceUri,
        name: &str,
    ) -> Result<Option<VfsEntry>, AppError> {
        if !is_plain_child_name(name) {
            return Err(AppError::invalid_uri(name));
        }
        Ok(self
            .list_dir(dir_uri)?
            .into_iter()
            .find(|entry| entry.name == name))
    }
    fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError>;
    /// Opens `uri` only if its canonical location stays inside `base_dir_uri`
    /// (symlink/junction escape check for document-relative resources).
    /// Providers without a filesystem boundary fall back to `open_read`.
    fn open_read_within(
        &self,
        _base_dir_uri: &ResourceUri,
        uri: &ResourceUri,
    ) -> Result<Box<dyn ResourceHandle>, AppError> {
        self.open_read(uri)
    }
    /// Optional atomic write port for Phase 2+ editing (ISP: read-only VFS returns `None`).
    fn as_writer(&self) -> Option<&dyn VfsWriter> {
        None
    }
    /// Optional structural file-management write port (ISP: read-only VFS returns `None`).
    fn as_file_ops(&self) -> Option<&dyn VfsFileOps> {
        None
    }
}

/// Conflict resolution policy for structural move/copy operations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ConflictPolicy {
    Skip,
    AutoRename,
    Overwrite,
}

/// Progress snapshot reported during potentially long-running copy/move operations.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FileOpProgress {
    pub bytes_copied: u64,
    pub total_bytes: Option<u64>,
    pub items_done: u64,
    pub total_items: Option<u64>,
}

/// Outcome of a move/copy operation (distinguishes skipped conflicts from completed writes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileOpOutcome {
    Completed(VfsEntry),
    Skipped,
}

/// Validates a single plain file or directory name across desktop filesystems
/// (rejecting path separators, traversal names, illegal characters, control
/// characters, trailing dots/spaces, and Windows reserved device names).
pub fn validate_entry_name(name: &str) -> Result<(), AppError> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.ends_with([' ', '.'])
        || name.chars().any(|c| {
            c.is_control()
                || matches!(
                    c,
                    '/' | '\\' | '\0' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
                )
        })
    {
        return Err(AppError::invalid_name(name));
    }
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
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
        return Err(AppError::invalid_name(name));
    }
    Ok(())
}

/// Phase 2+ structural file-management port (ADR-023). Implementations must
/// reject cycles, preserve sources when cross-volume copies fail or cancel,
/// and never follow directory symlinks/junctions recursively on delete.
pub trait VfsFileOps: Send + Sync {
    fn create_file(
        &self,
        parent_uri: &ResourceUri,
        name: &str,
        initial_bytes: &[u8],
    ) -> Result<VfsEntry, AppError>;

    fn create_dir(&self, parent_uri: &ResourceUri, name: &str) -> Result<VfsEntry, AppError>;

    fn rename(&self, uri: &ResourceUri, new_name: &str) -> Result<VfsEntry, AppError>;

    fn move_entry(
        &self,
        src_uri: &ResourceUri,
        dest_dir_uri: &ResourceUri,
        policy: ConflictPolicy,
        cancel: &CancelToken,
        on_progress: &dyn Fn(FileOpProgress),
    ) -> Result<FileOpOutcome, AppError>;

    fn copy_entry(
        &self,
        src_uri: &ResourceUri,
        dest_dir_uri: &ResourceUri,
        policy: ConflictPolicy,
        cancel: &CancelToken,
        on_progress: &dyn Fn(FileOpProgress),
    ) -> Result<FileOpOutcome, AppError>;

    fn delete_permanent(&self, uri: &ResourceUri, cancel: &CancelToken) -> Result<(), AppError>;
}

/// Phase 2+ atomic write-back port enforcing temp-write + fsync + replace with optional conflict check.
pub trait VfsWriter: Send + Sync {
    /// Publish complete contents only if the destination is absent, or return write_conflict.
    fn create_atomic(&self, uri: &ResourceUri, bytes: &[u8]) -> Result<LiveResourceStat, AppError>;

    fn write_atomic(
        &self,
        uri: &ResourceUri,
        expected_stat: Option<LiveResourceStat>,
        bytes: &[u8],
    ) -> Result<LiveResourceStat, AppError>;
}

/// Core-owned read-only VFS port injected into providers needing auxiliary reads (e.g. Markdown images, image siblings).
pub trait VfsAccessor: Send + Sync {
    fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError>;
    fn list_dir(&self, dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError>;
    /// See [`VfsProvider::scan_dir`].
    fn scan_dir(
        &self,
        dir_uri: &ResourceUri,
        max_children: usize,
        cancel: &CancelToken,
        visit: &mut dyn FnMut(DirChild<'_>),
    ) -> Result<DirScan, AppError> {
        scan_listing(self.list_dir(dir_uri)?, max_children, cancel, visit)
    }
    /// See [`VfsProvider::child_uris`].
    fn child_uris(
        &self,
        dir_uri: &ResourceUri,
        children: &[DirChild<'_>],
    ) -> Result<Vec<Option<ResourceUri>>, AppError> {
        Ok(uris_from_listing(self.list_dir(dir_uri)?, children))
    }
    /// Exact single-child lookup by plain name, constrained to `dir_uri`.
    /// Unlike a scan this is not subject to scan budgets, so a child beyond
    /// a truncated scan can still be located. `Ok(None)` means the child
    /// does not exist; errors mean existence could not be determined.
    fn lookup_child(
        &self,
        dir_uri: &ResourceUri,
        name: &str,
    ) -> Result<Option<VfsEntry>, AppError> {
        if !is_plain_child_name(name) {
            return Err(AppError::invalid_uri(name));
        }
        Ok(self
            .list_dir(dir_uri)?
            .into_iter()
            .find(|entry| entry.name == name))
    }
    fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError>;
    fn open_read_within(
        &self,
        _base_dir_uri: &ResourceUri,
        uri: &ResourceUri,
    ) -> Result<Box<dyn ResourceHandle>, AppError> {
        self.open_read(uri)
    }
}

/// Core-owned plugin entry resolver port decoupling viewers from `omniview-plugin-host`.
pub trait PluginResolver: Send + Sync {
    fn resolve_verified_entry(&self, plugin_id: &str) -> Result<PathBuf, AppError>;
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DocumentCapabilities {
    pub read: bool,
    pub search: bool,
    pub outline: bool,
    pub text_extract: bool,
    pub edit: bool,
    pub export: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DocumentMetadata {
    pub title: String,
    pub mime_or_ext: String,
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutlineNode {
    pub title: String,
    pub level: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextChunk {
    pub text: String,
    pub byte_offset: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BookmarkPreview {
    pub preview: Option<String>,
    pub stale: bool,
}

/// Zero-stamp-coupling document open request; format-specific caches/resolvers live inside each provider.
pub struct OpenRequest<'a> {
    pub uri: &'a ResourceUri,
    pub display_name: &'a str,
    pub mime_or_ext: &'a str,
    pub handle: Arc<dyn ResourceHandle>,
}

/// Unified zero-copy binary asset payload shared by WebView protocols and native FFI shells.
#[derive(Debug, Clone)]
pub struct AssetPayload {
    pub bytes: Arc<[u8]>,
    pub mime: &'static str,
}

/// Metadata-only response for HTTP `HEAD` and bounded streaming decisions on large assets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AssetHeadPayload {
    pub mime: &'static str,
    pub total_bytes: u64,
}

impl AssetPayload {
    pub fn from_vec(bytes: Vec<u8>, mime: &'static str) -> Self {
        Self {
            bytes: Arc::from(bytes.into_boxed_slice()),
            mime,
        }
    }

    pub fn from_arc(bytes: Arc<[u8]>, mime: &'static str) -> Self {
        Self { bytes, mime }
    }
}

/// Context passed into session-level `invoke` and `AssetProvider::read_asset`.
pub struct InvokeContext<'a> {
    pub doc_id: u64,
    pub doc_uri: &'a ResourceUri,
    pub request_id: u64,
    pub cancel: CancelToken,
    pub sink: Arc<dyn EventSink>,
}

/// Context passed into provider-level `invoke_provider` (operations not bound to an open `doc_id`).
pub struct ProviderInvokeContext {
    pub request_id: u64,
    pub cancel: CancelToken,
    pub sink: Arc<dyn EventSink>,
}

/// Tiered memory pressure signals dispatched by the engine to sessions and providers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MemoryPressure {
    /// A single document moved out of the hot foreground window; drop heavy render/tile buffers
    /// while keeping lightweight metadata/indexes intact for fast tab return.
    BackgroundDoc,
    /// Global multi-tab pressure; reclaim non-active document caches.
    Moderate,
    /// App hidden to tray, last tab closed, or OS low-memory; clear all session and provider caches.
    Critical,
}

pub trait DocumentProvider: Send + Sync {
    fn id(&self) -> &'static str;
    fn viewer_kind(&self) -> &'static str;
    fn sniff_magic(&self, _header: &[u8], _ext: Option<&str>) -> Option<String> {
        None
    }
    fn match_extension(&self, _ext: &str) -> Option<String> {
        None
    }
    fn sniff_heuristic(&self, _header: &[u8], _ext: Option<&str>) -> Option<String> {
        None
    }
    fn open(&self, req: &OpenRequest<'_>) -> Result<Arc<dyn DocumentSession>, AppError>;
    /// Optional stateless thumbnail of a bounded encoded input. No document
    /// session or history entry; unsupported providers fall back to an icon.
    fn thumbnail(&self, _bytes: &[u8], _cancel: &CancelToken) -> Result<AssetPayload, AppError> {
        Err(AppError::unsupported_format())
    }
    fn invoke_provider(
        &self,
        action: &str,
        _payload: serde_json::Value,
        _ctx: &ProviderInvokeContext,
    ) -> Result<serde_json::Value, AppError> {
        Err(AppError::unsupported_action(self.viewer_kind(), action))
    }
    /// Best-effort cache/memory trim hook invoked under memory pressure or backgrounding.
    fn trim_memory(&self) {}
    /// Tiered memory pressure hook; defaults to clearing global provider caches only on `Critical`.
    fn trim_memory_level(&self, level: MemoryPressure) {
        if level == MemoryPressure::Critical {
            self.trim_memory();
        }
    }
}

/// A single HTTP byte-range request against an asset, before the asset's
/// total length is known to the caller.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ByteRangeSpec {
    /// `bytes=start-` or `bytes=start-end` (end inclusive).
    From { start: u64, end: Option<u64> },
    /// `bytes=-n`: the last `n` bytes.
    Suffix(u64),
}

/// One satisfied byte range: exactly the requested slice, never the whole
/// asset materialized just to be cut down by the shell.
#[derive(Debug, Clone)]
pub struct AssetRangePayload {
    pub bytes: Vec<u8>,
    pub mime: &'static str,
    /// Total asset length the range was taken from.
    pub total: u64,
    /// Inclusive slice bounds within the asset.
    pub start: u64,
    pub end: u64,
}

#[derive(Debug, Clone)]
pub enum AssetRangeOutcome {
    Satisfied(AssetRangePayload),
    /// The range cannot be satisfied; carries the total for `Content-Range: bytes */total`.
    Unsatisfiable {
        total: u64,
    },
}

/// Capability facet for serving binary assets (images, rendered PDF pages, Office media, EPUB resources).
pub trait AssetProvider: Send + Sync {
    fn read_asset(
        &self,
        sub_path: &str,
        query: Option<&str>,
        ctx: &InvokeContext<'_>,
    ) -> Result<AssetPayload, AppError>;

    /// Bounded byte-range read for large seekable assets (EPUB media).
    /// `None` means "not supported here": the shell falls back to
    /// [`AssetProvider::read_asset`] and slices. Implementations must not
    /// materialize materially more than the requested slice for assets
    /// above their cache budget, and must honour `ctx.cancel`.
    fn read_asset_range(
        &self,
        _sub_path: &str,
        _query: Option<&str>,
        _range: ByteRangeSpec,
        _ctx: &InvokeContext<'_>,
    ) -> Option<Result<AssetRangeOutcome, AppError>> {
        None
    }
}

pub trait DocumentSession: Send + Sync {
    fn viewer_kind(&self) -> &'static str;
    fn capabilities(&self) -> DocumentCapabilities;
    fn metadata(&self) -> Result<DocumentMetadata, AppError>;
    fn outline(&self) -> Result<Vec<OutlineNode>, AppError>;
    fn extract_text_stream(
        &self,
        sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
    ) -> Result<(), AppError>;
    /// Optional post-open hook for viewer-owned background tasks (e.g. sparse line indexing).
    fn on_opened(self: Arc<Self>, _doc_id: u64, _cancel: CancelToken, _sink: Arc<dyn EventSink>) {}
    /// Hydrates human-readable preview snippets and staleness flags for stored bookmarks.
    fn hydrate_bookmark_previews(
        &self,
        anchors: &[AnchorCoordinate],
    ) -> Result<Vec<BookmarkPreview>, AppError> {
        Ok(vec![BookmarkPreview::default(); anchors.len()])
    }
    /// Dual-track command dispatch (Track B): handles format-specific actions without engine downcasting.
    fn invoke(
        self: Arc<Self>,
        action: &str,
        _payload: serde_json::Value,
        _ctx: &InvokeContext<'_>,
    ) -> Result<serde_json::Value, AppError> {
        Err(AppError::unsupported_action(self.viewer_kind(), action))
    }
    fn as_asset_provider(&self) -> Option<&dyn AssetProvider> {
        None
    }
    fn as_editable(&self) -> Option<&dyn EditableDocument> {
        None
    }
    fn as_exportable(&self) -> Option<&dyn ExportableDocument> {
        None
    }
    /// Observation of a source version this session has already adopted in-place
    /// (for example a verified Tail append/rotation). The engine takes it once
    /// after an invoke and advances the resource baseline/generation; returning
    /// `None` leaves the baseline untouched.
    fn take_adopted_observation(&self) -> Option<crate::ResourceObservation> {
        None
    }
    /// Best-effort session cache trim hook invoked under memory pressure or backgrounding.
    fn trim_memory(&self) {}
    /// Tiered memory pressure hook; defaults to delegating to `trim_memory`.
    fn trim_memory_level(&self, _level: MemoryPressure) {
        self.trim_memory();
    }
}

/// Phase 2+ editing capability using `&self` + interior mutability so sessions work safely inside `Arc<dyn DocumentSession>`.
pub trait EditableDocument: DocumentSession {
    fn is_dirty(&self) -> bool;
    fn apply_patch(&self, patch_json: serde_json::Value) -> Result<serde_json::Value, AppError>;
    fn undo(&self) -> Result<bool, AppError>;
    fn redo(&self) -> Result<bool, AppError>;
    fn save(
        &self,
        writer: &dyn VfsWriter,
        target_uri: &ResourceUri,
    ) -> Result<LiveResourceStat, AppError>;
}

pub trait ExportableDocument: DocumentSession {
    fn supported_targets(&self) -> &'static [&'static str];
    fn export_to(
        &self,
        target_ext: &str,
        writer: &dyn VfsWriter,
        out_uri: &ResourceUri,
    ) -> Result<(), AppError>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum EntitlementTier {
    Free,
    Pro,
    ProAiAddon,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EntitlementStatus {
    pub tier: EntitlementTier,
    pub offline_grace_active: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct AdSlotConfig {
    pub enabled: bool,
    pub delay_ms: u64,
    pub consent_required: bool,
    pub payload_ready: bool,
}
