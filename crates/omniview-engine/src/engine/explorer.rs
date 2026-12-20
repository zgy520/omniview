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
    AppError, CancelToken, DirChild, DirChildAttrs, KnownLocation, ResourceKind, ResourceUri,
    VfsAccessor, VolumeInfo,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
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

const ITEM_OVERHEAD_BYTES: u64 = 128;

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
    pub status: ExplorerSnapshotStatus,
    pub items: Vec<ExplorerItem>,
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
}

struct Snapshot {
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
    last_used_seq: u64,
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
        Arc::new(Self {
            state: Mutex::new((0, 0)),
            cvar: Condvar::new(),
        })
    }

    pub(super) fn acquire(
        gate: &Arc<Self>,
        cancel: &CancelToken,
    ) -> Result<ExplorerIoPermit, AppError> {
        let mut state = gate.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.0 < EXPLORER_IO_CONCURRENCY {
            state.0 += 1;
            return Ok(ExplorerIoPermit {
                gate: Arc::clone(gate),
            });
        }
        if state.1 >= EXPLORER_IO_QUEUE {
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
            if state.0 < EXPLORER_IO_CONCURRENCY {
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
    ITEM_OVERHEAD_BYTES
        + item.name.len() as u64
        + item.uri.as_ref().map_or(0, |uri| uri.len() as u64)
}

impl OmniViewEngine {
    pub fn explorer_locations(&self) -> Result<ExplorerLocations, AppError> {
        Ok(ExplorerLocations {
            locations: self.host.known_locations(),
            volumes: self.host.volumes(),
        })
    }

    fn scan_snapshot(
        &self,
        dir_uri: &ResourceUri,
        max_examined: usize,
        locale: &str,
        cancel: &CancelToken,
    ) -> Result<(Vec<ExplorerItem>, ExplorerSnapshotStatus, u64, u64, u64), AppError> {
        let _permit = ExplorerIoGate::acquire(&self.explorer_io, cancel)?;
        // Collect children first (names owned), resolve identity URIs in
        // bounded batches, then sort. Temporaries stay proportional to the
        // retained snapshot, itself capped per directory below.
        struct Raw {
            name: String,
            kind: ResourceKind,
            is_link: bool,
            size_bytes: Option<u64>,
            modified_at: Option<i64>,
            attrs: DirChildAttrs,
        }
        let mut raw: Vec<Raw> = Vec::new();
        let mut bytes: u64 = 0;
        let mut over_budget = false;
        let outcome = self
            .vfs
            .scan_dir(dir_uri, max_examined, cancel, &mut |child| {
                if over_budget {
                    return;
                }
                bytes += ITEM_OVERHEAD_BYTES + child.name.len() as u64 * 2;
                if bytes > EXPLORER_SNAPSHOT_PER_DIR_BYTES {
                    over_budget = true;
                    return;
                }
                raw.push(Raw {
                    name: child.name.to_string(),
                    kind: child.kind,
                    is_link: child.is_link,
                    size_bytes: child.size_bytes,
                    modified_at: child.modified_at,
                    attrs: child.attrs,
                });
            })?;
        let mut items: Vec<ExplorerItem> = Vec::with_capacity(raw.len());
        for chunk in raw.chunks(1024) {
            let children: Vec<DirChild<'_>> = chunk
                .iter()
                .map(|r| DirChild {
                    name: &r.name,
                    kind: r.kind,
                    is_link: r.is_link,
                    size_bytes: r.size_bytes,
                    modified_at: r.modified_at,
                    attrs: r.attrs,
                })
                .collect();
            let uris = self.vfs.child_uris(dir_uri, &children)?;
            for (r, uri) in chunk.iter().zip(uris) {
                items.push(ExplorerItem {
                    name: r.name.clone(),
                    uri: uri.map(|u| u.as_str().to_string()),
                    kind: r.kind,
                    is_link: r.is_link,
                    size_bytes: r.size_bytes,
                    modified_at: r.modified_at,
                    attrs: r.attrs,
                });
            }
        }
        // Folders first, then locale collation, position key (name) as the
        // stable tie-breaker.
        let collator = self.collation.collator(locale);
        let mut keyed: Vec<(u8, Vec<u8>, usize)> = Vec::with_capacity(items.len());
        for (idx, item) in items.iter().enumerate() {
            let mut key = Vec::new();
            if !collator.collator.sort_key(&item.name, &mut key) {
                key = item.name.as_bytes().to_vec();
            }
            keyed.push((u8::from(item.kind != ResourceKind::Directory), key, idx));
        }
        keyed.sort_by(|a, b| {
            a.0.cmp(&b.0)
                .then_with(|| a.1.cmp(&b.1))
                .then_with(|| items[a.2].name.cmp(&items[b.2].name))
        });
        let sorted: Vec<ExplorerItem> = keyed
            .into_iter()
            .map(|(_, _, idx)| items[idx].clone())
            .collect();
        let bytes_estimate = sorted.iter().map(item_bytes).sum();
        let status = if outcome.truncated || over_budget {
            ExplorerSnapshotStatus::Truncated
        } else if outcome.skipped > 0 {
            ExplorerSnapshotStatus::Partial
        } else {
            ExplorerSnapshotStatus::Complete
        };
        Ok((
            sorted,
            status,
            outcome.examined,
            outcome.skipped,
            bytes_estimate,
        ))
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
        let (items, status, examined, skipped, bytes_estimate) =
            self.scan_snapshot(&dir_uri, max_examined, &locale, &cancel)?;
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
        let snapshot = Snapshot {
            uri: dir_uri,
            view_id: args.view_id,
            generation: args.generation,
            locale,
            items,
            status,
            examined,
            skipped,
            max_examined,
            bytes_estimate,
            last_used_seq: seq,
        };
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
        let snapshot = state
            .snapshots
            .get_mut(&args.snapshot_id)
            .ok_or_else(|| AppError::internal("explorer_snapshot_expired"))?;
        snapshot.last_used_seq = seq;
        let limit = args.limit.clamp(1, EXPLORER_MAX_WINDOW);
        let start = args.offset.min(snapshot.items.len());
        let end = (start + limit).min(snapshot.items.len());
        Ok(ExplorerSnapshotWindow {
            snapshot_id: args.snapshot_id,
            offset: start as u64,
            total_known: snapshot.items.len() as u64,
            status: snapshot.status,
            items: snapshot.items[start..end].to_vec(),
        })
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
        let (dir_uri, view_id, generation, locale, previous_max) = {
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
            )
        };
        let max_examined = args
            .max_examined
            .unwrap_or_else(|| previous_max.saturating_mul(4))
            .clamp(previous_max + 1, EXPLORER_MAX_EXAMINED);
        let cancel = TaskCancelRegistry::register(&self.tasks, args.request_id);
        let (items, status, examined, skipped, bytes_estimate) =
            self.scan_snapshot(&dir_uri, max_examined, &locale, &cancel)?;
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        state.use_seq += 1;
        let seq = state.use_seq;
        if let Some(old) = state.snapshots.remove(&args.snapshot_id) {
            state.total_bytes -= old.bytes_estimate;
        }
        let snapshot = Snapshot {
            uri: dir_uri,
            view_id,
            generation,
            locale,
            items,
            status,
            examined,
            skipped,
            max_examined,
            bytes_estimate,
            last_used_seq: seq,
        };
        let id = state.insert(snapshot);
        Ok(state.snapshots[&id].meta(id))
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
