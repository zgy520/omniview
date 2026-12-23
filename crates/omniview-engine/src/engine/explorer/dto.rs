//! IPC data transfer objects for the resource explorer (EXP-01..20).

use omniview_core::{DirChildAttrs, KnownLocation, ResourceKind, VolumeInfo};
use serde::{Deserialize, Serialize};

/// Shared snapshot budget for the whole application (all windows).
pub const EXPLORER_SNAPSHOT_BUDGET_BYTES: u64 = 48 * 1024 * 1024;
/// Per-directory snapshot cap.
pub const EXPLORER_SNAPSHOT_PER_DIR_BYTES: u64 = 32 * 1024 * 1024;
/// Temporary sort/transfer budget; enforced by window and batch caps.
pub const EXPLORER_TEMP_BUDGET_BYTES: u64 = 16 * 1024 * 1024;
/// Default examined-children budget for one snapshot scan.
pub const EXPLORER_DEFAULT_MAX_EXAMINED: usize = 200_000;
/// Hard cap for a continued scan.
pub const EXPLORER_MAX_EXAMINED: usize = 1_000_000;
/// Maximum items in one IPC window.
pub const EXPLORER_MAX_WINDOW: usize = 2_000;
/// Concurrent directory scans admitted by the I/O bulkhead.
pub const EXPLORER_IO_CONCURRENCY: usize = 2;
/// Scans allowed to wait for the bulkhead; beyond this, fail fast.
pub const EXPLORER_IO_QUEUE: usize = 4;

pub(crate) const ITEM_OVERHEAD_BYTES: u64 = 96;
/// Directories at or below this size are sorted before the first frame;
/// larger ones first show enumeration order labelled temporary (EXP-03).
pub const EXPLORER_SORT_FIRST_FRAME_MAX: usize = 5_000;
/// Selection budget finalized in EXP-03 (mirrored by the frontend model):
/// at most this many position keys, and at most this many key bytes.
pub const EXPLORER_SELECTION_MAX_ITEMS: usize = 10_000;
pub const EXPLORER_SELECTION_MAX_KEY_BYTES: u64 = 2 * 1024 * 1024;

/// EXP-17 recursive filename search budgets.
pub const EXPLORER_SEARCH_MAX_DIRS: u64 = 20_000;
pub const EXPLORER_SEARCH_MAX_EXAMINED: u64 = 500_000;
pub const EXPLORER_SEARCH_MAX_MATCHES: usize = 10_000;
pub(crate) const EXPLORER_SEARCH_DIRS_PER_STEP: usize = 64;
pub(crate) const EXPLORER_SEARCH_PER_DIR_EXAMINED: usize = 50_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ExplorerSortKey {
    #[default]
    Name,
    Modified,
    Size,
    Kind,
}

/// Type-button filter (EXP-07a). Extension sets are format families, not
/// language data; names still match through the query tokens.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ExplorerFilterKind {
    #[default]
    All,
    Folders,
    Documents,
    Images,
    Pdf,
    Office,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ExplorerSortState {
    /// Order is the requested sort (host collation, folders first,
    /// position key tie-break).
    Stable,
    /// Large directory still in enumeration order; the UI must label it
    /// as sorting and restore selection by position key afterwards.
    Temporary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ExplorerSnapshotStatus {
    /// Scan finished, nothing skipped or truncated.
    Complete,
    /// Scan finished but some children were skipped (partial failure).
    Partial,
    /// Scan stopped at the examined budget; more children may exist.
    /// Never reported as an empty/complete directory.
    Truncated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ExplorerItem {
    pub name: String,
    /// Identity URI (link target for links); `None` when the source cannot
    /// name the child. Never a bare OS path.
    pub uri: Option<String>,
    pub kind: ResourceKind,
    pub is_link: bool,
    pub size_bytes: Option<u64>,
    pub modified_at: Option<i64>,
    pub attrs: DirChildAttrs,
    /// Stable index within the owning snapshot's item array (never changes on
    /// sort/filter); used for opaque thumbnail routing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub item_index: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ExplorerSnapshotMeta {
    pub snapshot_id: u64,
    /// Canonical directory URI the snapshot belongs to.
    pub uri: String,
    pub status: ExplorerSnapshotStatus,
    pub total_known: u64,
    pub examined: u64,
    pub skipped: u64,
    /// True when a continued scan with a larger budget may find more.
    pub can_continue: bool,
    pub bytes_estimate: u64,
    /// Items in the current view (after sort/filter); equals
    /// `total_known` until filtering (EXP-07a) narrows it.
    pub view_total: u64,
    pub sort_state: ExplorerSortState,
    pub sort_key: ExplorerSortKey,
    pub sort_desc: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExplorerSnapshotOpenArgs {
    pub uri: String,
    /// Stable view identity of the requesting directory view.
    pub view_id: String,
    /// Monotonic per view. Older opens cannot supersede a newer pending or live snapshot.
    pub generation: u64,
    pub request_id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub max_examined: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub locale: Option<String>,
    /// Skip non-directory entries during enumeration (tree/sibling listings).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub folders_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub sort_key: Option<ExplorerSortKey>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub sort_desc: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub filter_query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub filter_kind: Option<ExplorerFilterKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub show_hidden: Option<bool>,
}
impl ExplorerSnapshotOpenArgs {
    pub const COMMAND: &'static str = "explorer_snapshot_open";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExplorerSnapshotWindowArgs {
    pub snapshot_id: u64,
    pub offset: usize,
    pub limit: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub sort_key: Option<ExplorerSortKey>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub sort_desc: Option<bool>,
    /// False keeps a large directory in temporary enumeration order for
    /// the first frame; the next window request with true stabilizes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub apply_sort: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub filter_query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub filter_kind: Option<ExplorerFilterKind>,
    /// EXP-07 hidden-file visibility by real attributes; absent = show.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub show_hidden: Option<bool>,
}
impl ExplorerSnapshotWindowArgs {
    pub const COMMAND: &'static str = "explorer_snapshot_window";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ExplorerSnapshotWindow {
    pub snapshot_id: u64,
    pub offset: u64,
    pub total_known: u64,
    pub view_total: u64,
    pub status: ExplorerSnapshotStatus,
    pub sort_state: ExplorerSortState,
    pub items: Vec<ExplorerItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExplorerSnapshotResolveArgs {
    pub snapshot_id: u64,
    /// Position key (plain child name) to resolve lazily to its URI.
    pub name: String,
}
impl ExplorerSnapshotResolveArgs {
    pub const COMMAND: &'static str = "explorer_snapshot_resolve";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExplorerSnapshotLocateArgs {
    pub snapshot_id: u64,
    pub name: String,
    /// Literal prefix in the published order. A matching name is the cycle anchor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub sort_key: Option<ExplorerSortKey>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub sort_desc: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub filter_query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub filter_kind: Option<ExplorerFilterKind>,
    /// EXP-07 hidden-file visibility by real attributes; absent = show.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub show_hidden: Option<bool>,
}
impl ExplorerSnapshotLocateArgs {
    pub const COMMAND: &'static str = "explorer_snapshot_locate";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ExplorerLocateResult {
    /// Index in the current view order, or None if no exact key or prefix matches.
    pub index: Option<u64>,
    pub view_total: u64,
    pub sort_state: ExplorerSortState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExplorerSnapshotCloseArgs {
    pub snapshot_id: u64,
}
impl ExplorerSnapshotCloseArgs {
    pub const COMMAND: &'static str = "explorer_snapshot_close";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExplorerSnapshotContinueArgs {
    pub snapshot_id: u64,
    pub request_id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub max_examined: Option<usize>,
}
impl ExplorerSnapshotContinueArgs {
    pub const COMMAND: &'static str = "explorer_snapshot_continue";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExplorerLookupArgs {
    pub uri: String,
    pub name: String,
}
impl ExplorerLookupArgs {
    pub const COMMAND: &'static str = "explorer_lookup";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ExplorerLookupResult {
    pub found: bool,
    pub item: Option<ExplorerItem>,
}

pub const EXPLORER_LOCATIONS_COMMAND: &str = "explorer_locations";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ExplorerLocations {
    pub locations: Vec<KnownLocation>,
    pub volumes: Vec<VolumeInfo>,
    /// Authorization signal generation (EXP-06a): changes when volumes
    /// are added/removed; cached directory names must be revalidated
    /// (skeleton first) when it differs from the cached generation.
    pub volume_generation: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExplorerSnapshotRevalidateArgs {
    pub snapshot_id: u64,
}
impl ExplorerSnapshotRevalidateArgs {
    pub const COMMAND: &'static str = "explorer_snapshot_revalidate";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ExplorerRevalidateResult {
    /// The directory still exists, is a directory, and is readable
    /// enough to stat under current authorization.
    pub valid: bool,
    pub volume_generation: u64,
    /// Directory mtime moved since the snapshot was taken (EXP-06):
    /// the cached list is stale and should be rescanned in place,
    /// preserving the view scene. Only reported when both mtimes are
    /// known and differ — unknown mtime never forces a rescan loop.
    pub changed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExplorerSearchStartArgs {
    pub root_uri: String,
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub filter_kind: Option<ExplorerFilterKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub show_hidden: Option<bool>,
}
impl ExplorerSearchStartArgs {
    pub const COMMAND: &'static str = "explorer_search_start";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ExplorerSearchStartResult {
    pub search_id: u64,
    pub root_uri: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExplorerSearchStepArgs {
    pub search_id: u64,
}
impl ExplorerSearchStepArgs {
    pub const COMMAND: &'static str = "explorer_search_step";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExplorerSearchCancelArgs {
    pub search_id: u64,
}
impl ExplorerSearchCancelArgs {
    pub const COMMAND: &'static str = "explorer_search_cancel";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ExplorerSearchHit {
    /// Canonical URI of the containing directory.
    pub dir_uri: String,
    pub item: ExplorerItem,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ExplorerSearchStepResult {
    pub search_id: u64,
    /// Only the hits found in this step (incremental display).
    pub hits: Vec<ExplorerSearchHit>,
    pub dirs_scanned: u64,
    pub examined: u64,
    pub matched: u64,
    /// Directory links not followed plus unreadable directories.
    pub skipped: u64,
    pub done: bool,
    /// True only when the whole scope was searched within budgets and
    /// without unreadable directories.
    pub complete: bool,
    pub cancelled: bool,
}
