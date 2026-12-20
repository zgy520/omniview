//! Resource explorer directory snapshots (EXP-01).
//!
//! The engine holds compact directory snapshots; the frontend only ever
//! pulls bounded windows of items over IPC, so a 100k-item directory never
//! crosses into the JS heap whole. Directory I/O runs on the caller's
//! blocking thread behind an independent bounded gate (the bulkhead): it
//! never occupies the document `WorkScheduler` pool, so a hung slow disk
//! cannot starve document opening (ADR-010 principle 01).
//!
//! Budgets (Gate 1 §4.2, fixed as constants here): all snapshots together
//! share 48 MiB, one directory at most 32 MiB, sort/transfer temporaries
//! are bounded by the window size (well under the 16 MiB temporary cap).
//! Byte accounting is an estimate from retained names/URIs plus a fixed
//! per-item overhead; eviction drops least-recently-used snapshots first
//! and never the one just opened.

use super::{OmniViewEngine, TaskCancelRegistry};
use omniview_core::{
    AppError, AssetPayload, CancelToken, DirChild, DirChildAttrs, KnownLocation, ResourceKind,
    ResourceUri, VfsAccessor, VolumeInfo,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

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

const ITEM_OVERHEAD_BYTES: u64 = 96;
/// Directories at or below this size are sorted before the first frame;
/// larger ones first show enumeration order labelled temporary (EXP-03).
pub const EXPLORER_SORT_FIRST_FRAME_MAX: usize = 5_000;
/// Selection budget finalized in EXP-03 (mirrored by the frontend model):
/// at most this many position keys, and at most this many key bytes.
pub const EXPLORER_SELECTION_MAX_ITEMS: usize = 10_000;
pub const EXPLORER_SELECTION_MAX_KEY_BYTES: u64 = 2 * 1024 * 1024;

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

impl ExplorerFilterKind {
    fn matches(self, item: &ExplorerItem) -> bool {
        let ext = extension_of(&item.name).to_ascii_lowercase();
        match self {
            ExplorerFilterKind::All => true,
            ExplorerFilterKind::Folders => item.kind == ResourceKind::Directory,
            ExplorerFilterKind::Documents => matches!(
                ext.as_str(),
                "txt" | "md" | "markdown" | "log" | "csv" | "json" | "xml" | "epub" | "rtf"
            ),
            ExplorerFilterKind::Images => matches!(
                ext.as_str(),
                "png"
                    | "jpg"
                    | "jpeg"
                    | "webp"
                    | "gif"
                    | "bmp"
                    | "ico"
                    | "tif"
                    | "tiff"
                    | "svg"
                    | "avif"
            ),
            ExplorerFilterKind::Pdf => ext == "pdf",
            ExplorerFilterKind::Office => matches!(
                ext.as_str(),
                "docx"
                    | "xlsx"
                    | "xlsm"
                    | "xlsb"
                    | "xls"
                    | "ods"
                    | "pptx"
                    | "doc"
                    | "ppt"
                    | "odt"
                    | "odp"
            ),
        }
    }
}

/// One query token: `*.pdf` / `.pdf` extension, `*`/`?` glob over the
/// whole name, otherwise a case-insensitive substring. Tokens combine
/// with AND (space-separated intersection, design §3.2).
fn token_matches(token: &str, lower_name: &str, item: &ExplorerItem) -> bool {
    if let Some(ext) = token.strip_prefix("*.").or_else(|| token.strip_prefix('.')) {
        if !ext.is_empty() && !ext.contains(['*', '?']) {
            return extension_of(&item.name).eq_ignore_ascii_case(ext);
        }
    }
    if token.contains(['*', '?']) {
        return glob_matches(&token.to_lowercase(), lower_name);
    }
    lower_name.contains(&token.to_lowercase())
}

fn glob_matches(pattern: &str, text: &str) -> bool {
    // Iterative wildcard match over chars; bounded by name length.
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti, mut star, mut mark) = (0usize, 0usize, None::<usize>, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ti;
            pi += 1;
        } else if let Some(star_idx) = star {
            pi = star_idx + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Splits a filter query into tokens, honoring double-quoted literal
/// tokens (EXP-07: an invalid condition can be kept as a literal search
/// by quoting it, spaces included).
fn filter_tokens(query: &str) -> Vec<(String, bool)> {
    // (token, was_quoted): a quoted token is always a literal name
    // search, even when it looks like a condition.
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    let mut in_quotes = false;
    for ch in query.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                quoted = true;
            }
            c if c.is_whitespace() && !in_quotes => {
                if !current.is_empty() {
                    tokens.push((std::mem::take(&mut current), quoted));
                    quoted = false;
                }
            }
            c => current.push(c),
        }
    }
    if !current.is_empty() {
        tokens.push((current, quoted));
    }
    tokens
}

fn parse_size_condition(value: &str) -> Option<(u8, u64)> {
    // size:>10mb, size:<=2kb, size:=0, size:5mb (equals). Units are
    // binary (kb = 1024). Returns (op, bytes): 0 eq, 1 gt, 2 ge, 3 lt, 4 le.
    let (op, rest) = if let Some(r) = value.strip_prefix(">=") {
        (2, r)
    } else if let Some(r) = value.strip_prefix("<=") {
        (4, r)
    } else if let Some(r) = value.strip_prefix('>') {
        (1, r)
    } else if let Some(r) = value.strip_prefix('<') {
        (3, r)
    } else if let Some(r) = value.strip_prefix('=') {
        (0, r)
    } else {
        (0, value)
    };
    let rest = rest.trim().to_ascii_lowercase();
    let (number, multiplier) = if let Some(n) = rest.strip_suffix("gb") {
        (n, 1024u64.pow(3))
    } else if let Some(n) = rest.strip_suffix("mb") {
        (n, 1024u64.pow(2))
    } else if let Some(n) = rest.strip_suffix("kb") {
        (n, 1024)
    } else if let Some(n) = rest.strip_suffix('b') {
        (n, 1)
    } else {
        (rest.as_str(), 1)
    };
    let amount: f64 = number.trim().parse().ok()?;
    if !amount.is_finite() || amount < 0.0 {
        return None;
    }
    Some((op, (amount * multiplier as f64) as u64))
}

/// One advanced condition token (EXP-07): `type:image|document|pdf|
/// office|folder`, `size:>10mb`, `ext:pdf`, `hidden:yes|no`. Returns
/// None when the token is not a *valid* condition — the caller then
/// treats it as a literal name token, so an invalid condition never
/// silently widens or empties the result set; the UI offers correction
/// or explicit literal quoting.
/// Parses `modified:` values: optional operator + YYYY-MM-DD, returning
/// (op, UTC day-start epoch millis). Civil-date conversion is the
/// standard days-from-civil algorithm (no date dependency).
fn parse_date_condition(value: &str) -> Option<(u8, i64)> {
    let (op, rest) = if let Some(r) = value.strip_prefix(">=") {
        (2, r)
    } else if let Some(r) = value.strip_prefix("<=") {
        (4, r)
    } else if let Some(r) = value.strip_prefix('>') {
        (1, r)
    } else if let Some(r) = value.strip_prefix('<') {
        (3, r)
    } else if let Some(r) = value.strip_prefix('=') {
        (0, r)
    } else {
        (0, value)
    };
    let mut parts = rest.trim().split('-');
    let year: i64 = parts.next()?.parse().ok()?;
    let month: i64 = parts.next()?.parse().ok()?;
    let day: i64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some((op, days * 86_400_000))
}

fn condition_matches(token: &str, item: &ExplorerItem) -> Option<bool> {
    let (key, value) = token.split_once(':')?;
    let value = value.trim().to_ascii_lowercase();
    match key.to_ascii_lowercase().as_str() {
        "type" => {
            let kind = match value.as_str() {
                "folder" | "folders" | "directory" => ExplorerFilterKind::Folders,
                "document" | "documents" | "doc" => ExplorerFilterKind::Documents,
                "image" | "images" | "picture" | "pictures" => ExplorerFilterKind::Images,
                "pdf" => ExplorerFilterKind::Pdf,
                "office" => ExplorerFilterKind::Office,
                _ => return None,
            };
            Some(kind.matches(item))
        }
        "ext" => {
            if value.is_empty() || value.contains(['*', '?', '.']) {
                return None;
            }
            Some(extension_of(&item.name).eq_ignore_ascii_case(&value))
        }
        "size" => {
            let (op, bytes) = parse_size_condition(&value)?;
            // Unknown size never masquerades as zero (design §3.2).
            let size = item.size_bytes?;
            Some(match op {
                0 => size == bytes,
                1 => size > bytes,
                2 => size >= bytes,
                3 => size < bytes,
                _ => size <= bytes,
            })
        }
        "modified" | "date" => {
            // modified:>2026-01-01 (UTC day start). Unknown modified
            // time is pending, never epoch zero (design §3.2): the
            // item does not match and is not counted as old.
            let (op, day_start) = parse_date_condition(&value)?;
            let modified = item.modified_at?;
            Some(match op {
                0 => modified >= day_start && modified < day_start + 86_400_000,
                1 => modified > day_start + 86_400_000 - 1,
                2 => modified >= day_start,
                3 => modified < day_start,
                _ => modified < day_start + 86_400_000,
            })
        }
        "hidden" => match value.as_str() {
            "yes" | "true" | "only" => Some(item.attrs.hidden),
            "no" | "false" => Some(!item.attrs.hidden),
            _ => None,
        },
        _ => None,
    }
}

fn filter_matches(
    query: &str,
    kind: ExplorerFilterKind,
    show_hidden: bool,
    item: &ExplorerItem,
) -> bool {
    if !show_hidden && item.attrs.hidden {
        return false;
    }
    if !kind.matches(item) {
        return false;
    }
    let tokens = filter_tokens(query);
    if tokens.is_empty() {
        return true;
    }
    let lower_name = item.name.to_lowercase();
    tokens.iter().all(|(token, quoted)| {
        if *quoted {
            return lower_name.contains(&token.to_lowercase());
        }
        condition_matches(token, item).unwrap_or_else(|| token_matches(token, &lower_name, item))
    })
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
    /// Request generation; stale generations are the caller's to discard,
    /// the engine echoes it in the meta through `snapshot_id` binding.
    pub generation: u64,
    pub request_id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub max_examined: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub locale: Option<String>,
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
    /// Index in the current view order, `None` when the position key is
    /// not in the view (filtered out or gone) — never a neighbour.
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

/// EXP-17 recursive filename search. Explicit opt-in only: the caller
/// starts a bounded job and pulls incremental steps; stopping is just
/// cancelling (or not stepping). Directory links are never followed, so
/// link cycles cannot form; visited canonical URIs guard hard cycles.
pub const EXPLORER_SEARCH_MAX_DIRS: u64 = 20_000;
pub const EXPLORER_SEARCH_MAX_EXAMINED: u64 = 500_000;
pub const EXPLORER_SEARCH_MAX_MATCHES: usize = 10_000;
const EXPLORER_SEARCH_DIRS_PER_STEP: usize = 64;
const EXPLORER_SEARCH_PER_DIR_EXAMINED: usize = 50_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExplorerSearchStartArgs {
    pub root_uri: String,
    pub query: String,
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

struct SearchJob {
    tokens: Vec<String>,
    queue: VecDeque<ResourceUri>,
    visited: HashSet<String>,
    dirs_scanned: u64,
    examined: u64,
    matched: u64,
    skipped: u64,
    unreadable: u64,
    truncated: bool,
}

struct Snapshot {
    uri: ResourceUri,
    view_id: String,
    generation: u64,
    locale: String,
    items: Vec<ExplorerItem>,
    /// View order: indices into `items` after sort (and later filter).
    order: Vec<u32>,
    sort_key: ExplorerSortKey,
    sort_desc: bool,
    sort_state: ExplorerSortState,
    filter_query: String,
    filter_kind: ExplorerFilterKind,
    show_hidden: bool,
    status: ExplorerSnapshotStatus,
    examined: u64,
    skipped: u64,
    max_examined: usize,
    bytes_estimate: u64,
    last_used_seq: u64,
    /// Directory mtime at scan time, for change revalidation (EXP-06).
    dir_modified_at: Option<i64>,
}

impl Snapshot {
    fn meta(&self, snapshot_id: u64) -> ExplorerSnapshotMeta {
        ExplorerSnapshotMeta {
            snapshot_id,
            uri: self.uri.as_str().to_string(),
            status: self.status,
            total_known: self.items.len() as u64,
            examined: self.examined,
            skipped: self.skipped,
            can_continue: self.status == ExplorerSnapshotStatus::Truncated
                && self.max_examined < EXPLORER_MAX_EXAMINED,
            bytes_estimate: self.bytes_estimate,
            view_total: self.order.len() as u64,
            sort_state: self.sort_state,
            sort_key: self.sort_key,
            sort_desc: self.sort_desc,
        }
    }
}

/// Bounded admission gate for directory I/O (the bulkhead). At most
/// `EXPLORER_IO_CONCURRENCY` scans run at once and at most
/// `EXPLORER_IO_QUEUE` wait; a hung scan holds only its own slot, counted
/// here, and never a document worker.
pub(super) struct ExplorerIoGate {
    state: Mutex<(usize, usize)>, // (running, waiting)
    cvar: Condvar,
    capacity: usize,
    queue: usize,
}

pub(super) struct ExplorerIoPermit {
    gate: Arc<ExplorerIoGate>,
}

impl Drop for ExplorerIoPermit {
    fn drop(&mut self) {
        let mut state = self.gate.state.lock().unwrap_or_else(|p| p.into_inner());
        state.0 = state.0.saturating_sub(1);
        self.gate.cvar.notify_all();
    }
}

impl ExplorerIoGate {
    pub(super) fn new() -> Arc<Self> {
        Self::with_capacity(EXPLORER_IO_CONCURRENCY, EXPLORER_IO_QUEUE)
    }

    pub(super) fn with_capacity(capacity: usize, queue: usize) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new((0, 0)),
            cvar: Condvar::new(),
            capacity,
            queue,
        })
    }

    pub(super) fn acquire(
        gate: &Arc<Self>,
        cancel: &CancelToken,
    ) -> Result<ExplorerIoPermit, AppError> {
        let mut state = gate.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.0 < gate.capacity {
            state.0 += 1;
            return Ok(ExplorerIoPermit {
                gate: Arc::clone(gate),
            });
        }
        if state.1 >= gate.queue {
            return Err(AppError::internal("explorer_io_busy"));
        }
        state.1 += 1;
        loop {
            if cancel.is_cancelled() {
                state.1 -= 1;
                return Err(AppError::internal("directory scan cancelled"));
            }
            let (next, _) = gate
                .cvar
                .wait_timeout(state, Duration::from_millis(10))
                .unwrap_or_else(|p| p.into_inner());
            state = next;
            if state.0 < gate.capacity {
                state.1 -= 1;
                state.0 += 1;
                return Ok(ExplorerIoPermit {
                    gate: Arc::clone(gate),
                });
            }
        }
    }

    #[cfg(test)]
    pub(super) fn counts(&self) -> (usize, usize) {
        *self.state.lock().unwrap_or_else(|p| p.into_inner())
    }
}

#[derive(Default)]
pub(super) struct ExplorerState {
    snapshots: HashMap<u64, Snapshot>,
    next_id: u64,
    use_seq: u64,
    total_bytes: u64,
    searches: HashMap<u64, SearchJob>,
    cancelled_searches: HashSet<u64>,
    next_search_id: u64,
}

impl ExplorerState {
    fn insert(&mut self, snapshot: Snapshot) -> u64 {
        self.next_id += 1;
        let id = self.next_id;
        self.total_bytes += snapshot.bytes_estimate;
        self.snapshots.insert(id, snapshot);
        // Evict least-recently-used snapshots (never the new one) until the
        // shared budget holds.
        while self.total_bytes > EXPLORER_SNAPSHOT_BUDGET_BYTES {
            let victim = self
                .snapshots
                .iter()
                .filter(|(candidate, _)| **candidate != id)
                .min_by_key(|(_, snap)| snap.last_used_seq)
                .map(|(candidate, snap)| (*candidate, snap.bytes_estimate));
            let Some((victim_id, bytes)) = victim else {
                break;
            };
            self.snapshots.remove(&victim_id);
            self.total_bytes -= bytes;
        }
        id
    }
}

/// Canonical directory URI: `file:`/`disk:` use the core normalization;
/// other registered VFS schemes only gain the trailing slash.
fn canonical_dir_uri(raw: &str) -> Result<ResourceUri, AppError> {
    let uri = ResourceUri::parse(raw)?;
    match uri.canonical_directory() {
        Ok(canonical) => Ok(canonical),
        Err(_) if uri.as_str().ends_with('/') => Ok(uri),
        Err(_) => ResourceUri::parse(&format!("{}/", uri.as_str())),
    }
}

fn item_bytes(item: &ExplorerItem) -> u64 {
    // Retained name + fixed fields + one u32 view-order index. URIs are
    // resolved lazily per item and never retained for the whole snapshot.
    ITEM_OVERHEAD_BYTES + item.name.len() as u64 + 4
}

fn extension_of(name: &str) -> &str {
    match name.rfind('.') {
        Some(idx) if idx > 0 => &name[idx + 1..],
        _ => "",
    }
}

/// Computes the view order: folders first, then the sort key (name via
/// host collation natural order), position key (raw name) as the final
/// tie-break so equal keys never swap across re-sorts.
fn compute_order(
    items: &[ExplorerItem],
    collator: &dyn omniview_core::TextCollator,
    sort_key: ExplorerSortKey,
    sort_desc: bool,
) -> Vec<u32> {
    compute_view_order(
        items,
        collator,
        sort_key,
        sort_desc,
        "",
        ExplorerFilterKind::All,
        true,
    )
}

/// Sort + filter view order (EXP-07a): filtering runs engine-side over
/// the snapshot index, so a 10k-item directory filters in milliseconds
/// and only the bounded window crosses IPC.
fn compute_view_order(
    items: &[ExplorerItem],
    collator: &dyn omniview_core::TextCollator,
    sort_key: ExplorerSortKey,
    sort_desc: bool,
    filter_query: &str,
    filter_kind: ExplorerFilterKind,
    show_hidden: bool,
) -> Vec<u32> {
    let mut keys: Vec<Vec<u8>> = Vec::with_capacity(items.len());
    for item in items {
        let mut key = Vec::new();
        if !collator.sort_key(&item.name, &mut key) {
            key = item.name.as_bytes().to_vec();
        }
        keys.push(key);
    }
    let mut order: Vec<u32> = (0..items.len() as u32)
        .filter(|&idx| filter_matches(filter_query, filter_kind, show_hidden, &items[idx as usize]))
        .collect();
    order.sort_by(|&a, &b| {
        let (ia, ib) = (&items[a as usize], &items[b as usize]);
        let folder_a = u8::from(ia.kind != ResourceKind::Directory);
        let folder_b = u8::from(ib.kind != ResourceKind::Directory);
        let primary = match sort_key {
            ExplorerSortKey::Name => keys[a as usize].cmp(&keys[b as usize]),
            ExplorerSortKey::Modified => ia
                .modified_at
                .unwrap_or(i64::MIN)
                .cmp(&ib.modified_at.unwrap_or(i64::MIN)),
            ExplorerSortKey::Size => ia.size_bytes.unwrap_or(0).cmp(&ib.size_bytes.unwrap_or(0)),
            ExplorerSortKey::Kind => extension_of(&ia.name)
                .to_ascii_lowercase()
                .cmp(&extension_of(&ib.name).to_ascii_lowercase()),
        };
        let primary = if sort_desc {
            primary.reverse()
        } else {
            primary
        };
        folder_a
            .cmp(&folder_b)
            .then(primary)
            .then_with(|| keys[a as usize].cmp(&keys[b as usize]))
            .then_with(|| ia.name.cmp(&ib.name))
    });
    order
}

/// Applies sort/filter requests to a snapshot's view order. With
/// `apply_sort` false a large directory stays in (filtered) enumeration
/// order labelled temporary; the next request stabilizes it.
#[allow(clippy::too_many_arguments)]
fn refresh_snapshot_view(
    snapshot: &mut Snapshot,
    collator: &dyn omniview_core::TextCollator,
    sort_key: Option<ExplorerSortKey>,
    sort_desc: Option<bool>,
    filter_query: Option<String>,
    filter_kind: Option<ExplorerFilterKind>,
    show_hidden: Option<bool>,
    apply_sort: bool,
) {
    let want_key = sort_key.unwrap_or(snapshot.sort_key);
    let want_desc = sort_desc.unwrap_or(snapshot.sort_desc);
    let want_query = filter_query.unwrap_or_else(|| snapshot.filter_query.clone());
    let want_kind = filter_kind.unwrap_or(snapshot.filter_kind);
    let want_hidden = show_hidden.unwrap_or(snapshot.show_hidden);
    let filter_changed = want_query != snapshot.filter_query
        || want_kind != snapshot.filter_kind
        || want_hidden != snapshot.show_hidden;
    let sort_changed = want_key != snapshot.sort_key || want_desc != snapshot.sort_desc;
    if apply_sort
        && (snapshot.sort_state == ExplorerSortState::Temporary || sort_changed || filter_changed)
    {
        snapshot.order = compute_view_order(
            &snapshot.items,
            collator,
            want_key,
            want_desc,
            &want_query,
            want_kind,
            want_hidden,
        );
        snapshot.sort_state = ExplorerSortState::Stable;
    } else if !apply_sort && filter_changed {
        snapshot.order = (0..snapshot.items.len() as u32)
            .filter(|&idx| {
                filter_matches(
                    &want_query,
                    want_kind,
                    want_hidden,
                    &snapshot.items[idx as usize],
                )
            })
            .collect();
    }
    snapshot.sort_key = want_key;
    snapshot.sort_desc = want_desc;
    snapshot.filter_query = want_query;
    snapshot.filter_kind = want_kind;
    snapshot.show_hidden = want_hidden;
}

/// EXP-13 thumbnail route: `/explorer-thumb/{snapshot_id}/{view_index}`.
/// Opaque and snapshot-constrained — no doc_id, no file URI in the URL,
/// so a thumbnail can only ever name an item of a live directory
/// snapshot. Cloud placeholders / offline / unknown-reparse items are
/// never read (no recall); decode failure is an error the UI turns into
/// a format icon. Images prefer the EXIF embedded JPEG; small images
/// serve their bounded original bytes. PDF first-page rendering needs
/// the pdfium host port (viewer-pdf owns it, engine must not depend on
/// a viewer), so PDF returns unsupported here and the UI falls back to
/// the format icon — on Linux without pdfium that is the graceful path.
pub fn parse_explorer_thumb_route(path: &str) -> Option<(u64, usize)> {
    let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    if parts.len() != 3 || parts[0] != "explorer-thumb" {
        return None;
    }
    Some((parts[1].parse().ok()?, parts[2].parse().ok()?))
}

const THUMB_MAX_ORIGINAL_BYTES: u64 = 4 * 1024 * 1024;
const THUMB_EXIF_SCAN_BYTES: usize = 1024 * 1024;

fn thumb_mime(ext: &str) -> Option<&'static str> {
    match ext {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

/// Bounded EXIF embedded-thumbnail extraction (JPEG APP1 -> TIFF IFD1
/// tags 0x0201/0x0202). Zero-dependency, all offsets checked; any
/// malformation returns None and the caller falls back.
pub fn extract_exif_thumbnail(jpeg: &[u8]) -> Option<Vec<u8>> {
    if jpeg.len() < 4 || jpeg[0] != 0xFF || jpeg[1] != 0xD8 {
        return None;
    }
    let mut pos = 2usize;
    let exif: &[u8] = loop {
        if pos + 4 > jpeg.len() || jpeg[pos] != 0xFF {
            return None;
        }
        let marker = jpeg[pos + 1];
        if marker == 0xDA || marker == 0xD9 {
            return None;
        }
        let seg_len = u16::from_be_bytes([jpeg[pos + 2], jpeg[pos + 3]]) as usize;
        if seg_len < 2 || pos + 2 + seg_len > jpeg.len() {
            return None;
        }
        let seg = &jpeg[pos + 4..pos + 2 + seg_len];
        if marker == 0xE1 && seg.starts_with(b"Exif\0\0") {
            break &seg[6..];
        }
        pos += 2 + seg_len;
    };
    if exif.len() < 8 {
        return None;
    }
    let little = match &exif[0..2] {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let u16_at = |off: usize| -> Option<u16> {
        let b = exif.get(off..off + 2)?;
        Some(if little {
            u16::from_le_bytes([b[0], b[1]])
        } else {
            u16::from_be_bytes([b[0], b[1]])
        })
    };
    let u32_at = |off: usize| -> Option<u32> {
        let b = exif.get(off..off + 4)?;
        Some(if little {
            u32::from_le_bytes([b[0], b[1], b[2], b[3]])
        } else {
            u32::from_be_bytes([b[0], b[1], b[2], b[3]])
        })
    };
    if u16_at(2)? != 42 {
        return None;
    }
    // Walk IFD0 -> IFD1 (thumbnail directory).
    let mut ifd = u32_at(4)? as usize;
    for _ in 0..2 {
        let count = u16_at(ifd)? as usize;
        let entries = ifd + 2;
        let mut thumb_off: Option<usize> = None;
        let mut thumb_len: Option<usize> = None;
        for i in 0..count {
            let e = entries + i * 12;
            let tag = u16_at(e)?;
            let value = u32_at(e + 8)? as usize;
            match tag {
                0x0201 => thumb_off = Some(value),
                0x0202 => thumb_len = Some(value),
                _ => {}
            }
        }
        if let (Some(off), Some(len)) = (thumb_off, thumb_len) {
            if len == 0 || len > THUMB_MAX_ORIGINAL_BYTES as usize {
                return None;
            }
            let bytes = exif.get(off..off + len)?;
            if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
                return Some(bytes.to_vec());
            }
            return None;
        }
        ifd = u32_at(entries + count * 12)? as usize;
        if ifd == 0 {
            return None;
        }
    }
    None
}

impl OmniViewEngine {
    pub fn explorer_locations(&self) -> Result<ExplorerLocations, AppError> {
        Ok(ExplorerLocations {
            locations: self.host.known_locations(),
            volumes: self.host.volumes(),
            volume_generation: self.host.volume_change_generation(),
        })
    }

    fn scan_snapshot(
        &self,
        dir_uri: &ResourceUri,
        max_examined: usize,
        cancel: &CancelToken,
    ) -> Result<(Vec<ExplorerItem>, ExplorerSnapshotStatus, u64, u64, u64), AppError> {
        let _permit = ExplorerIoGate::acquire(&self.explorer_io, cancel)?;
        // Items are retained in enumeration order without URIs; the view
        // order index and lazy per-item URI resolution keep a 100k-item
        // snapshot inside the per-directory budget (EXP-03).
        let mut items: Vec<ExplorerItem> = Vec::new();
        let mut bytes: u64 = 0;
        let mut over_budget = false;
        let outcome = self
            .vfs
            .scan_dir(dir_uri, max_examined, cancel, &mut |child| {
                if over_budget {
                    return;
                }
                bytes += ITEM_OVERHEAD_BYTES + child.name.len() as u64 + 4;
                if bytes > EXPLORER_SNAPSHOT_PER_DIR_BYTES {
                    over_budget = true;
                    return;
                }
                items.push(ExplorerItem {
                    name: child.name.to_string(),
                    uri: None,
                    kind: child.kind,
                    is_link: child.is_link,
                    size_bytes: child.size_bytes,
                    modified_at: child.modified_at,
                    attrs: child.attrs,
                });
            })?;
        let bytes_estimate = items.iter().map(item_bytes).sum();
        let status = if outcome.truncated || over_budget {
            ExplorerSnapshotStatus::Truncated
        } else if outcome.skipped > 0 {
            ExplorerSnapshotStatus::Partial
        } else {
            ExplorerSnapshotStatus::Complete
        };
        Ok((
            items,
            status,
            outcome.examined,
            outcome.skipped,
            bytes_estimate,
        ))
    }

    /// Builds a snapshot, sorting before the first frame when small and
    /// leaving large directories in labelled temporary order (EXP-03).
    #[allow(clippy::too_many_arguments)]
    fn build_snapshot(
        &self,
        uri: ResourceUri,
        view_id: String,
        generation: u64,
        locale: String,
        items: Vec<ExplorerItem>,
        status: ExplorerSnapshotStatus,
        examined: u64,
        skipped: u64,
        max_examined: usize,
        bytes_estimate: u64,
        seq: u64,
        dir_modified_at: Option<i64>,
    ) -> Snapshot {
        let (order, sort_state) = if items.len() <= EXPLORER_SORT_FIRST_FRAME_MAX {
            let collator = self.collation.collator(&locale);
            (
                compute_order(
                    &items,
                    collator.collator.as_ref(),
                    ExplorerSortKey::Name,
                    false,
                ),
                ExplorerSortState::Stable,
            )
        } else {
            (
                (0..items.len() as u32).collect(),
                ExplorerSortState::Temporary,
            )
        };
        Snapshot {
            uri,
            view_id,
            generation,
            locale,
            items,
            order,
            sort_key: ExplorerSortKey::Name,
            sort_desc: false,
            sort_state,
            filter_query: String::new(),
            filter_kind: ExplorerFilterKind::All,
            show_hidden: true,
            status,
            examined,
            skipped,
            max_examined,
            bytes_estimate,
            last_used_seq: seq,
            dir_modified_at,
        }
    }

    fn dir_modified_at(&self, dir_uri: &ResourceUri) -> Option<i64> {
        self.vfs.stat(dir_uri).ok().and_then(|e| e.modified_at)
    }

    pub fn explorer_snapshot_open_args(
        &self,
        args: ExplorerSnapshotOpenArgs,
    ) -> Result<ExplorerSnapshotMeta, AppError> {
        let dir_uri = canonical_dir_uri(&args.uri)?;
        let max_examined = args
            .max_examined
            .unwrap_or(EXPLORER_DEFAULT_MAX_EXAMINED)
            .clamp(1, EXPLORER_MAX_EXAMINED);
        let locale = args.locale.clone().unwrap_or_else(|| "en".to_string());
        let cancel = TaskCancelRegistry::register(&self.tasks, args.request_id);
        let dir_modified_at = self.dir_modified_at(&dir_uri);
        let (items, status, examined, skipped, bytes_estimate) =
            self.scan_snapshot(&dir_uri, max_examined, &cancel)?;
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        state.use_seq += 1;
        let seq = state.use_seq;
        // A view re-opening a directory replaces its previous snapshot for
        // that view+generation lineage instead of accumulating.
        let stale: Vec<u64> = state
            .snapshots
            .iter()
            .filter(|(_, snap)| snap.view_id == args.view_id)
            .map(|(id, _)| *id)
            .collect();
        for id in stale {
            if let Some(old) = state.snapshots.remove(&id) {
                state.total_bytes -= old.bytes_estimate;
            }
        }
        let snapshot = self.build_snapshot(
            dir_uri,
            args.view_id,
            args.generation,
            locale,
            items,
            status,
            examined,
            skipped,
            max_examined,
            bytes_estimate,
            seq,
            dir_modified_at,
        );
        let id = state.insert(snapshot);
        Ok(state.snapshots[&id].meta(id))
    }

    pub fn explorer_snapshot_window_args(
        &self,
        args: ExplorerSnapshotWindowArgs,
    ) -> Result<ExplorerSnapshotWindow, AppError> {
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        state.use_seq += 1;
        let seq = state.use_seq;
        // Split the borrow: sort needs &self collation, snapshot is in state.
        let snapshot = state
            .snapshots
            .get_mut(&args.snapshot_id)
            .ok_or_else(|| AppError::internal("explorer_snapshot_expired"))?;
        snapshot.last_used_seq = seq;
        let collator = self.collation.collator(&snapshot.locale);
        refresh_snapshot_view(
            snapshot,
            collator.collator.as_ref(),
            args.sort_key,
            args.sort_desc,
            args.filter_query,
            args.filter_kind,
            args.show_hidden,
            args.apply_sort.unwrap_or(true),
        );
        let limit = args.limit.clamp(1, EXPLORER_MAX_WINDOW);
        let start = args.offset.min(snapshot.order.len());
        let end = (start + limit).min(snapshot.order.len());
        let items = snapshot.order[start..end]
            .iter()
            .map(|&idx| snapshot.items[idx as usize].clone())
            .collect();
        Ok(ExplorerSnapshotWindow {
            snapshot_id: args.snapshot_id,
            offset: start as u64,
            total_known: snapshot.items.len() as u64,
            view_total: snapshot.order.len() as u64,
            status: snapshot.status,
            sort_state: snapshot.sort_state,
            items,
        })
    }

    /// Lazily resolves one item's identity URI by position key; the whole
    /// snapshot never carries URIs (EXP-03).
    pub fn explorer_snapshot_resolve_args(
        &self,
        args: ExplorerSnapshotResolveArgs,
    ) -> Result<ExplorerLookupResult, AppError> {
        let (dir_uri, item) = {
            let state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
            let snapshot = state
                .snapshots
                .get(&args.snapshot_id)
                .ok_or_else(|| AppError::internal("explorer_snapshot_expired"))?;
            let item = snapshot
                .items
                .iter()
                .find(|item| item.name == args.name)
                .cloned();
            (snapshot.uri.clone(), item)
        };
        let Some(mut item) = item else {
            return Ok(ExplorerLookupResult {
                found: false,
                item: None,
            });
        };
        let child = DirChild {
            name: &item.name,
            kind: item.kind,
            is_link: item.is_link,
            size_bytes: item.size_bytes,
            modified_at: item.modified_at,
            attrs: item.attrs,
        };
        let uris = self.vfs.child_uris(&dir_uri, &[child])?;
        item.uri = uris
            .into_iter()
            .next()
            .flatten()
            .map(|uri| uri.as_str().to_string());
        Ok(ExplorerLookupResult {
            found: true,
            item: Some(item),
        })
    }

    /// Finds a position key in the current view order so selection and
    /// viewport restore by identity across re-sorts, never by row number.
    pub fn explorer_snapshot_locate_args(
        &self,
        args: ExplorerSnapshotLocateArgs,
    ) -> Result<ExplorerLocateResult, AppError> {
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        let snapshot = state
            .snapshots
            .get_mut(&args.snapshot_id)
            .ok_or_else(|| AppError::internal("explorer_snapshot_expired"))?;
        let collator = self.collation.collator(&snapshot.locale);
        refresh_snapshot_view(
            snapshot,
            collator.collator.as_ref(),
            args.sort_key,
            args.sort_desc,
            args.filter_query,
            args.filter_kind,
            args.show_hidden,
            true,
        );
        let index = snapshot
            .order
            .iter()
            .position(|&idx| snapshot.items[idx as usize].name == args.name)
            .map(|pos| pos as u64);
        Ok(ExplorerLocateResult {
            index,
            view_total: snapshot.order.len() as u64,
            sort_state: snapshot.sort_state,
        })
    }

    /// Revalidates a cached snapshot against current authorization
    /// (EXP-06a): external revocation and volume removal have no signal,
    /// so they are discovered here — stat the directory again and check
    /// it is still the same canonical directory. Never reads contents.
    pub fn explorer_snapshot_revalidate_args(
        &self,
        args: ExplorerSnapshotRevalidateArgs,
    ) -> Result<ExplorerRevalidateResult, AppError> {
        let snapshot_info = {
            let state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
            state
                .snapshots
                .get(&args.snapshot_id)
                .map(|snap| (snap.uri.clone(), snap.dir_modified_at))
        };
        let (valid, changed) = match snapshot_info {
            Some((uri, stored_mtime)) => match self.vfs.stat(&uri) {
                Ok(entry) => {
                    let valid = entry.kind == ResourceKind::Directory
                        && canonical_dir_uri(entry.uri.as_str())
                            .map(|canonical| canonical.as_str() == uri.as_str())
                            .unwrap_or(false);
                    let changed = valid
                        && matches!(
                            (stored_mtime, entry.modified_at),
                            (Some(a), Some(b)) if a != b
                        );
                    (valid, changed)
                }
                Err(_) => (false, false),
            },
            None => (false, false),
        };
        Ok(ExplorerRevalidateResult {
            valid,
            volume_generation: self.host.volume_change_generation(),
            changed,
        })
    }

    /// Memory-pressure reclaim for directory snapshots (EXP-03):
    /// critical drops all, moderate evicts LRU down to half the budget.
    pub fn explorer_trim(&self, critical: bool) {
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        let target = if critical {
            0
        } else {
            EXPLORER_SNAPSHOT_BUDGET_BYTES / 2
        };
        while state.total_bytes > target {
            let victim = state
                .snapshots
                .iter()
                .min_by_key(|(_, snap)| snap.last_used_seq)
                .map(|(id, snap)| (*id, snap.bytes_estimate));
            let Some((victim_id, bytes)) = victim else {
                break;
            };
            state.snapshots.remove(&victim_id);
            state.total_bytes -= bytes;
        }
    }

    #[cfg(test)]
    pub(crate) fn explorer_snapshot_bytes(&self) -> (usize, u64) {
        let state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        (state.snapshots.len(), state.total_bytes)
    }

    pub fn explorer_snapshot_close_args(
        &self,
        args: ExplorerSnapshotCloseArgs,
    ) -> Result<(), AppError> {
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(old) = state.snapshots.remove(&args.snapshot_id) {
            state.total_bytes -= old.bytes_estimate;
        }
        Ok(())
    }

    /// Continue a truncated snapshot with a larger examined budget. There
    /// is no reliable enumeration cursor, so this re-scans with the larger
    /// budget (documented semantics); hits already shown keep their
    /// position keys, and the status stays `Truncated` until a scan
    /// actually completes — it never claims "not found" early.
    pub fn explorer_snapshot_continue_args(
        &self,
        args: ExplorerSnapshotContinueArgs,
    ) -> Result<ExplorerSnapshotMeta, AppError> {
        let (
            dir_uri,
            view_id,
            generation,
            locale,
            previous_max,
            prev_sort,
            prev_desc,
            prev_query,
            prev_kind,
            prev_hidden,
        ) = {
            let state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
            let snap = state
                .snapshots
                .get(&args.snapshot_id)
                .ok_or_else(|| AppError::internal("explorer_snapshot_expired"))?;
            (
                snap.uri.clone(),
                snap.view_id.clone(),
                snap.generation,
                snap.locale.clone(),
                snap.max_examined,
                snap.sort_key,
                snap.sort_desc,
                snap.filter_query.clone(),
                snap.filter_kind,
                snap.show_hidden,
            )
        };
        let max_examined = args
            .max_examined
            .unwrap_or_else(|| previous_max.saturating_mul(4))
            .clamp(previous_max + 1, EXPLORER_MAX_EXAMINED);
        let cancel = TaskCancelRegistry::register(&self.tasks, args.request_id);
        let dir_modified_at = self.dir_modified_at(&dir_uri);
        let (items, status, examined, skipped, bytes_estimate) =
            self.scan_snapshot(&dir_uri, max_examined, &cancel)?;
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        state.use_seq += 1;
        let seq = state.use_seq;
        if let Some(old) = state.snapshots.remove(&args.snapshot_id) {
            state.total_bytes -= old.bytes_estimate;
        }
        let mut snapshot = self.build_snapshot(
            dir_uri,
            view_id,
            generation,
            locale,
            items,
            status,
            examined,
            skipped,
            max_examined,
            bytes_estimate,
            seq,
            dir_modified_at,
        );
        // The filter/sort survives into later scan batches (EXP-07a):
        // hits from the continued scan are filtered the same way.
        snapshot.sort_key = prev_sort;
        snapshot.sort_desc = prev_desc;
        snapshot.filter_query = prev_query;
        snapshot.filter_kind = prev_kind;
        snapshot.show_hidden = prev_hidden;
        if snapshot.sort_state == ExplorerSortState::Stable {
            let collator = self.collation.collator(&snapshot.locale);
            snapshot.order = compute_view_order(
                &snapshot.items,
                collator.collator.as_ref(),
                prev_sort,
                prev_desc,
                &snapshot.filter_query.clone(),
                prev_kind,
                prev_hidden,
            );
        } else {
            snapshot.order = (0..snapshot.items.len() as u32)
                .filter(|&idx| {
                    filter_matches(
                        &snapshot.filter_query,
                        prev_kind,
                        prev_hidden,
                        &snapshot.items[idx as usize],
                    )
                })
                .collect();
        }
        let id = state.insert(snapshot);
        Ok(state.snapshots[&id].meta(id))
    }

    /// EXP-13: thumbnail bytes for one snapshot view item. See
    /// [`parse_explorer_thumb_route`] for the route contract.
    pub fn read_explorer_thumbnail(
        &self,
        snapshot_id: u64,
        view_index: usize,
    ) -> Result<AssetPayload, AppError> {
        let (dir_uri, item) = {
            let state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
            let snapshot = state
                .snapshots
                .get(&snapshot_id)
                .ok_or_else(|| AppError::internal("explorer snapshot expired"))?;
            let idx = snapshot
                .order
                .get(view_index)
                .ok_or_else(|| AppError::internal("explorer thumbnail out of range"))?;
            (snapshot.uri.clone(), snapshot.items[*idx as usize].clone())
        };
        if item.kind != ResourceKind::File
            || item.attrs.cloud_placeholder
            || item.attrs.offline
            || item.attrs.unknown
        {
            return Err(AppError::unsupported_format());
        }
        let ext = extension_of(&item.name).to_ascii_lowercase();
        let mime = thumb_mime(&ext).ok_or_else(AppError::unsupported_format)?;
        let entry = self
            .vfs
            .lookup_child(&dir_uri, &item.name)?
            .ok_or_else(AppError::unsupported_format)?;
        if entry.attrs.cloud_placeholder || entry.attrs.offline || entry.attrs.unknown {
            return Err(AppError::unsupported_format());
        }
        // Same I/O bulkhead as directory scans: thumbnails never occupy
        // document workers, and a hung disk holds only its own slot.
        let cancel = CancelToken::new();
        let _permit = ExplorerIoGate::acquire(&self.explorer_io, &cancel)?;
        let handle = self.vfs.open_read(&entry.uri)?;
        let size = handle.size_bytes().or(item.size_bytes);
        let mut reader = handle.open_reader()?;
        if ext == "jpg" || ext == "jpeg" {
            let mut head = vec![0u8; THUMB_EXIF_SCAN_BYTES];
            let mut read = 0usize;
            while read < head.len() {
                match reader.read(&mut head[read..]) {
                    Ok(0) => break,
                    Ok(n) => read += n,
                    Err(_) => return Err(AppError::unsupported_format()),
                }
            }
            head.truncate(read);
            if let Some(thumb) = extract_exif_thumbnail(&head) {
                return Ok(AssetPayload::from_vec(thumb, "image/jpeg"));
            }
            if size.is_some_and(|s| s <= THUMB_MAX_ORIGINAL_BYTES) {
                let mut bytes = head;
                reader
                    .read_to_end(&mut bytes)
                    .map_err(|_| AppError::unsupported_format())?;
                if bytes.len() as u64 <= THUMB_MAX_ORIGINAL_BYTES {
                    return Ok(AssetPayload::from_vec(bytes, mime));
                }
            }
            return Err(AppError::unsupported_format());
        }
        if size.is_some_and(|s| s > THUMB_MAX_ORIGINAL_BYTES) {
            return Err(AppError::unsupported_format());
        }
        let mut bytes = Vec::new();
        reader
            .take(THUMB_MAX_ORIGINAL_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| AppError::unsupported_format())?;
        if bytes.is_empty() || bytes.len() as u64 > THUMB_MAX_ORIGINAL_BYTES {
            return Err(AppError::unsupported_format());
        }
        Ok(AssetPayload::from_vec(bytes, mime))
    }

    pub fn explorer_search_start_args(
        &self,
        args: ExplorerSearchStartArgs,
    ) -> Result<ExplorerSearchStartResult, AppError> {
        let root = canonical_dir_uri(&args.root_uri)?;
        let tokens: Vec<String> = args
            .query
            .split_whitespace()
            .map(|token| token.to_lowercase())
            .collect();
        if tokens.is_empty() {
            return Err(AppError::internal("explorer_search_empty_query"));
        }
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        if state.searches.len() >= 4 {
            return Err(AppError::internal("explorer_search_busy"));
        }
        state.next_search_id += 1;
        let search_id = state.next_search_id;
        let mut visited = HashSet::new();
        visited.insert(root.as_str().to_string());
        state.searches.insert(
            search_id,
            SearchJob {
                tokens,
                queue: VecDeque::from([root.clone()]),
                visited,
                dirs_scanned: 0,
                examined: 0,
                matched: 0,
                skipped: 0,
                unreadable: 0,
                truncated: false,
            },
        );
        Ok(ExplorerSearchStartResult {
            search_id,
            root_uri: root.as_str().to_string(),
        })
    }

    pub fn explorer_search_cancel_args(
        &self,
        args: ExplorerSearchCancelArgs,
    ) -> Result<(), AppError> {
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        state.searches.remove(&args.search_id);
        state.cancelled_searches.insert(args.search_id);
        Ok(())
    }

    pub fn explorer_search_step_args(
        &self,
        args: ExplorerSearchStepArgs,
    ) -> Result<ExplorerSearchStepResult, AppError> {
        // Take the job out so scanning never holds the snapshot lock;
        // cancellation lands in `cancelled_searches` meanwhile.
        let mut job = {
            let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
            if state.cancelled_searches.remove(&args.search_id) {
                return Ok(ExplorerSearchStepResult {
                    search_id: args.search_id,
                    hits: Vec::new(),
                    dirs_scanned: 0,
                    examined: 0,
                    matched: 0,
                    skipped: 0,
                    done: true,
                    complete: false,
                    cancelled: true,
                });
            }
            state
                .searches
                .remove(&args.search_id)
                .ok_or_else(|| AppError::internal("explorer_search_expired"))?
        };
        let cancel = CancelToken::new();
        let _permit = ExplorerIoGate::acquire(&self.explorer_search_io, &cancel)?;
        let mut hits: Vec<ExplorerSearchHit> = Vec::new();
        let mut cancelled = false;
        let mut scanned_this_step = 0usize;
        while scanned_this_step < EXPLORER_SEARCH_DIRS_PER_STEP {
            if job.queue.is_empty()
                || job.dirs_scanned >= EXPLORER_SEARCH_MAX_DIRS
                || job.examined >= EXPLORER_SEARCH_MAX_EXAMINED
                || job.matched as usize >= EXPLORER_SEARCH_MAX_MATCHES
            {
                if !job.queue.is_empty() {
                    job.truncated = true;
                }
                break;
            }
            {
                let state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
                if state.cancelled_searches.contains(&args.search_id) {
                    cancelled = true;
                    break;
                }
            }
            let Some(dir_uri) = job.queue.pop_front() else {
                break;
            };
            scanned_this_step += 1;
            job.dirs_scanned += 1;
            let mut children: Vec<ExplorerItem> = Vec::new();
            let outcome = self.vfs.scan_dir(
                &dir_uri,
                EXPLORER_SEARCH_PER_DIR_EXAMINED,
                &cancel,
                &mut |child| {
                    children.push(ExplorerItem {
                        name: child.name.to_string(),
                        uri: None,
                        kind: child.kind,
                        is_link: child.is_link,
                        size_bytes: child.size_bytes,
                        modified_at: child.modified_at,
                        attrs: child.attrs,
                    });
                },
            );
            let outcome = match outcome {
                Ok(outcome) => outcome,
                Err(_) => {
                    job.skipped += 1;
                    job.unreadable += 1;
                    continue;
                }
            };
            job.examined += outcome.examined;
            job.skipped += outcome.skipped;
            if outcome.truncated {
                job.truncated = true;
            }
            // Resolve child URIs in one bounded batch for matches and
            // subdirectories we may descend into.
            let dir_children: Vec<DirChild<'_>> = children
                .iter()
                .map(|item| DirChild {
                    name: item.name.as_str(),
                    kind: item.kind,
                    is_link: item.is_link,
                    size_bytes: item.size_bytes,
                    modified_at: item.modified_at,
                    attrs: item.attrs,
                })
                .collect();
            let uris = self
                .vfs
                .child_uris(&dir_uri, &dir_children)
                .unwrap_or_default();
            for (item, child_uri) in children.into_iter().zip(uris) {
                let lower = item.name.to_lowercase();
                if job.tokens.iter().all(|token| lower.contains(token))
                    && (job.matched as usize) < EXPLORER_SEARCH_MAX_MATCHES
                {
                    job.matched += 1;
                    hits.push(ExplorerSearchHit {
                        dir_uri: dir_uri.as_str().to_string(),
                        item: ExplorerItem {
                            uri: child_uri.as_ref().map(|uri| uri.as_str().to_string()),
                            ..item.clone()
                        },
                    });
                }
                if item.kind == ResourceKind::Directory {
                    if item.is_link || item.attrs.reparse {
                        // Never follow directory links: no link cycles.
                        job.skipped += 1;
                    } else if let Some(child_uri) = child_uri {
                        let canonical = canonical_dir_uri(child_uri.as_str()).unwrap_or(child_uri);
                        if job.visited.insert(canonical.as_str().to_string()) {
                            job.queue.push_back(canonical);
                        } else {
                            job.skipped += 1;
                        }
                    }
                }
            }
        }
        let done = cancelled
            || job.queue.is_empty()
            || job.truncated && scanned_this_step == 0
            || job.dirs_scanned >= EXPLORER_SEARCH_MAX_DIRS
            || job.examined >= EXPLORER_SEARCH_MAX_EXAMINED
            || job.matched as usize >= EXPLORER_SEARCH_MAX_MATCHES;
        let complete = done && !cancelled && !job.truncated && job.unreadable == 0;
        let result = ExplorerSearchStepResult {
            search_id: args.search_id,
            hits,
            dirs_scanned: job.dirs_scanned,
            examined: job.examined,
            matched: job.matched,
            skipped: job.skipped,
            done,
            complete,
            cancelled,
        };
        if !done {
            let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
            if state.cancelled_searches.contains(&args.search_id) {
                // Cancelled while scanning: drop the job.
            } else {
                state.searches.insert(args.search_id, job);
            }
        }
        Ok(result)
    }

    pub fn explorer_lookup_args(
        &self,
        args: ExplorerLookupArgs,
    ) -> Result<ExplorerLookupResult, AppError> {
        let dir_uri = canonical_dir_uri(&args.uri)?;
        let found = self.vfs.lookup_child(&dir_uri, &args.name)?;
        Ok(match found {
            Some(entry) => ExplorerLookupResult {
                found: true,
                item: Some(ExplorerItem {
                    name: entry.name,
                    uri: Some(entry.uri.as_str().to_string()),
                    kind: entry.kind,
                    is_link: entry.is_link,
                    size_bytes: entry.size_bytes,
                    modified_at: entry.modified_at,
                    attrs: entry.attrs,
                }),
            },
            None => ExplorerLookupResult {
                found: false,
                item: None,
            },
        })
    }
}

#[cfg(test)]
#[path = "explorer_tests.rs"]
mod explorer_tests;
