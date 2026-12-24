//! Resource explorer directory snapshots (EXP-01..20).
//!
//! Split into focused submodules:
//! - `dto`: IPC request/response structs and budget constants
//! - `filter`: compiled single-pass filter matcher
//! - `sort`: flat collation arena and zero-alloc comparators
//! - `snapshot`: fine-grained `Arc<Mutex<Snapshot>>` storage & window APIs
//! - `thumbnail`: bounded 64 KiB EXIF thumbnail extraction & opaque route
//! - `search`: bounded recursive filename search with selective URI resolution

mod dto;
mod filter;
mod search;
mod snapshot;
mod sort;
mod thumbnail;

pub use dto::*;
pub use thumbnail::{extract_exif_thumbnail, parse_explorer_thumb_route};

#[cfg(test)]
pub(super) use filter::{condition_matches, filter_matches, CompiledFilter};

use super::OmniViewEngine;
use omniview_core::{AppError, CancelToken, ResourceUri};
use search::SearchJob;
use snapshot::Snapshot;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

/// Bounded admission gate for directory I/O (the bulkhead). A location that may
/// stall never takes the last slot, and it waits in a queue of its own (EXP-65).
pub(super) struct ExplorerIoGate {
    state: Mutex<[ExplorerIoLane; 2]>, // [local, remote]
    cvar: Condvar,
    capacity: usize,
    queue: usize,
}

#[derive(Default)]
struct ExplorerIoLane {
    running: usize,
    waiting: usize,
}

pub(super) struct ExplorerIoPermit {
    gate: Arc<ExplorerIoGate>,
    remote: bool,
}

impl Drop for ExplorerIoPermit {
    fn drop(&mut self) {
        let mut state = self.gate.state.lock().unwrap_or_else(|p| p.into_inner());
        state[usize::from(self.remote)].running -= 1;
        self.gate.cvar.notify_all();
    }
}

impl ExplorerIoGate {
    pub(super) fn new() -> Arc<Self> {
        Self::with_capacity(EXPLORER_IO_CONCURRENCY, EXPLORER_IO_QUEUE)
    }

    pub(super) fn with_capacity(capacity: usize, queue: usize) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::default(),
            cvar: Condvar::new(),
            capacity,
            queue,
        })
    }

    fn has_room(&self, state: &[ExplorerIoLane; 2], remote: bool) -> bool {
        state[0].running + state[1].running < self.capacity
            && (!remote || state[1].running < self.capacity.saturating_sub(1).max(1))
    }

    pub(super) fn acquire(
        gate: &Arc<Self>,
        remote: bool,
        cancel: &CancelToken,
    ) -> Result<ExplorerIoPermit, AppError> {
        let lane = usize::from(remote);
        let mut state = gate.state.lock().unwrap_or_else(|p| p.into_inner());
        if !gate.has_room(&state, remote) && state[lane].waiting >= gate.queue {
            return Err(AppError::internal("explorer_io_busy"));
        }
        state[lane].waiting += 1;
        let admitted = loop {
            if cancel.is_cancelled() {
                break false;
            }
            if gate.has_room(&state, remote) {
                break true;
            }
            state = gate
                .cvar
                .wait_timeout(state, Duration::from_millis(10))
                .unwrap_or_else(|p| p.into_inner())
                .0;
        };
        state[lane].waiting -= 1;
        if !admitted {
            return Err(AppError::internal("directory scan cancelled"));
        }
        state[lane].running += 1;
        Ok(ExplorerIoPermit {
            gate: Arc::clone(gate),
            remote,
        })
    }

    #[cfg(test)]
    pub(super) fn counts(&self) -> (usize, usize) {
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        (
            state[0].running + state[1].running,
            state[0].waiting + state[1].waiting,
        )
    }
}

#[derive(Default)]
pub(super) struct ExplorerState {
    snapshots: HashMap<u64, Arc<Mutex<Snapshot>>>,
    view_ids: HashMap<u64, (String, u64)>,
    // Only in-flight opens. The ticket also disambiguates equal generations.
    pending_opens: HashMap<String, (u64, u64)>,
    pub(super) byte_sizes: HashMap<u64, u64>,
    pub(super) last_used: HashMap<u64, u64>,
    next_id: u64,
    pub(super) use_seq: u64,
    pub(super) total_bytes: u64,
    searches: HashMap<u64, SearchJob>,
    pub(super) search_cancels: HashMap<u64, CancelToken>,
    pub(super) cancelled_searches: HashSet<u64>,
    pub(super) next_search_id: u64,
}

impl ExplorerState {
    pub(super) fn remove_snapshot(&mut self, id: u64) {
        if self.snapshots.remove(&id).is_some() {
            self.view_ids.remove(&id);
            self.last_used.remove(&id);
            if let Some(bytes) = self.byte_sizes.remove(&id) {
                self.total_bytes = self.total_bytes.saturating_sub(bytes);
            }
        }
    }

    fn insert(&mut self, mut snapshot: Snapshot, seq: u64) -> u64 {
        self.next_id += 1;
        let id = self.next_id;
        let bytes = snapshot.bytes_estimate;
        let view_id = snapshot.view_id.clone();
        snapshot.last_used_seq = seq;
        self.total_bytes += bytes;
        self.view_ids.insert(id, (view_id, snapshot.generation));
        self.byte_sizes.insert(id, bytes);
        self.last_used.insert(id, seq);
        self.snapshots.insert(id, Arc::new(Mutex::new(snapshot)));
        // Evict least-recently-used snapshots (never the new one) until the
        // shared budget holds.
        while self.total_bytes > EXPLORER_SNAPSHOT_BUDGET_BYTES {
            let victim = self
                .last_used
                .iter()
                .filter(|(candidate, _)| **candidate != id)
                .min_by_key(|(_, used)| **used)
                .map(|(candidate, _)| *candidate);
            let Some(victim_id) = victim else {
                break;
            };
            self.remove_snapshot(victim_id);
        }
        id
    }
}

/// Canonical directory URI: `file:`/`disk:` use the core normalization;
/// other registered VFS schemes only gain the trailing slash.
pub(super) fn canonical_dir_uri(raw: &str) -> Result<ResourceUri, AppError> {
    let uri = ResourceUri::parse(raw)?;
    match uri.canonical_directory() {
        Ok(canonical) => Ok(canonical),
        Err(_) if uri.as_str().ends_with('/') => Ok(uri),
        Err(_) => ResourceUri::parse(&format!("{}/", uri.as_str())),
    }
}

impl OmniViewEngine {
    pub fn explorer_locations(&self) -> Result<ExplorerLocations, AppError> {
        Ok(ExplorerLocations {
            locations: self.host.known_locations(),
            volumes: self.host.volumes(),
            volume_generation: self.host.volume_change_generation(),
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
                .last_used
                .iter()
                .min_by_key(|(_, used)| **used)
                .map(|(id, _)| *id);
            let Some(victim_id) = victim else {
                break;
            };
            state.remove_snapshot(victim_id);
        }
    }

    #[cfg(test)]
    pub(crate) fn explorer_snapshot_bytes(&self) -> (usize, u64) {
        let state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        (state.snapshots.len(), state.total_bytes)
    }
}

#[cfg(test)]
#[path = "../explorer_tests.rs"]
mod explorer_tests;
