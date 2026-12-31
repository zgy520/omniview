use omniview_core::{AppError, ResourceUri};
use omniview_engine::WorkspaceSaveArgs;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};

pub const MAIN_WINDOW_ID: &str = "main";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PendingHandoff {
    pub token: String,
    pub tab_key: String,
    pub doc_id: u64,
    pub source_window_id: String,
    pub target_window_id: String,
    pub epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct AggregatedDemand {
    pub focused_doc_id: Option<u64>,
    pub visible_doc_ids: Vec<u64>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Workspace {
    open_uris: Vec<ResourceUri>,
    active_uri: Option<ResourceUri>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pinned_uris: Vec<ResourceUri>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    directory_tabs: Vec<DirectoryTab>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct DirectoryTab {
    uri: ResourceUri,
    index: u32,
    pinned: bool,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, Hash)]
pub(crate) enum ExplorerResource {
    Snapshot(u64),
    Search(u64),
}

#[derive(Debug, Default)]
struct WindowEntry {
    workspace: Option<Workspace>,
    local_seq: u64,
    accepted_token: Option<String>,
    focused_doc_id: Option<u64>,
    visible_doc_ids: Vec<u64>,
    last_active_seq: u64,
}

/// Merges per-window URI lists keeping, per URI, the maximum occurrence
/// count from any single list. Keep the main window's order, including
/// non-adjacent copies, so directory slots still point between the same tabs.
fn merge_max_counts<'a>(lists: impl Iterator<Item = &'a [ResourceUri]>) -> Vec<ResourceUri> {
    let mut merged = Vec::new();
    let mut max_counts: HashMap<&ResourceUri, usize> = HashMap::new();
    for list in lists {
        let mut counts: HashMap<&ResourceUri, usize> = HashMap::new();
        for uri in list {
            let count = counts.entry(uri).or_default();
            *count += 1;
            let max = max_counts.entry(uri).or_default();
            if *count > *max {
                merged.push(uri.clone());
                *max = *count;
            }
        }
    }
    merged
}

/// Desktop-shell unique-ownership coordinator for multi-window & tab detach (ADR-016).
/// Pure state machine with zero Tauri/UI dependencies so every invariant is unit-testable.
#[derive(Debug)]
pub struct WindowRegistry {
    next_window_seq: u64,
    next_handoff_seq: u64,
    next_active_seq: u64,
    windows: HashMap<String, WindowEntry>,
    tab_owners: HashMap<String, String>,
    tab_epochs: HashMap<String, u64>,
    pending_handoffs: HashMap<String, PendingHandoff>,
    docs: HashMap<u64, String>,
    drafts: HashMap<String, String>,
    pending_recoveries: BTreeSet<String>,
    explorer: HashMap<ExplorerResource, String>,
    workspace_seq: u64,
    restore_epoch: u64,
    write_seqs: HashMap<(String, String), u64>,
}

impl Default for WindowRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl WindowRegistry {
    pub fn new() -> Self {
        let mut reg = Self {
            next_window_seq: 1,
            next_handoff_seq: 1,
            next_active_seq: 1,
            windows: HashMap::new(),
            tab_owners: HashMap::new(),
            tab_epochs: HashMap::new(),
            pending_handoffs: HashMap::new(),
            docs: HashMap::new(),
            drafts: HashMap::new(),
            pending_recoveries: BTreeSet::new(),
            explorer: HashMap::new(),
            workspace_seq: 0,
            restore_epoch: 0,
            write_seqs: HashMap::new(),
        };
        reg.register_window(MAIN_WINDOW_ID);
        reg
    }

    // Only the desktop knows about windows. The engine still sees one ordered URI snapshot.
    pub fn save_window(
        &mut self,
        id: &str,
        args: WorkspaceSaveArgs,
    ) -> Result<Option<WorkspaceSaveArgs>, AppError> {
        let snapshot: Workspace = serde_json::from_value(args.snapshot)
            .map_err(|_| AppError::internal("invalid_workspace_snapshot"))?;
        if args.restore_epoch < self.restore_epoch || !self.windows.contains_key(id) {
            return Ok(None);
        }
        if !(1..=omniview_core::JS_MAX_SAFE_INTEGER).contains(&args.seq)
            || !(1..=omniview_core::JS_MAX_SAFE_INTEGER).contains(&args.restore_epoch)
        {
            return Err(AppError::internal("invalid_workspace_order"));
        }
        if args.restore_epoch > self.restore_epoch {
            self.restore_epoch = args.restore_epoch;
            for entry in self.windows.values_mut() {
                entry.workspace = None;
                entry.local_seq = 0;
            }
        }
        let entry = self.windows.get_mut(id).expect("checked window");
        if args.seq <= entry.local_seq {
            return Ok(None);
        }
        entry.local_seq = args.seq;
        entry.workspace = Some(snapshot);
        self.workspace_seq = self.workspace_seq.max(args.seq - 1);
        self.merged_workspace()
    }

    pub fn merged_workspace(&mut self) -> Result<Option<WorkspaceSaveArgs>, AppError> {
        let mut entries: Vec<_> = self
            .windows
            .iter()
            .filter(|(_, e)| e.workspace.is_some())
            .collect();
        if entries.is_empty() {
            return Ok(None);
        }
        entries.sort_by_key(|(id, _)| (id.as_str() != MAIN_WINDOW_ID, id.as_str()));
        let mut merged = Workspace::default();
        let mut latest = 0;
        // WS-04: a repeated URI is a separate instance. The merged snapshot
        // keeps, per URI, the largest instance count any single window had:
        // one window with two copies restores two, while two windows with
        // one copy each still restore one (the same file shown twice across
        // windows is not a dual-open pair). Pinned copies merge the same
        // way, capped at the merged open count for that URI.
        merged.open_uris = merge_max_counts(
            entries
                .iter()
                .filter_map(|(_, e)| e.workspace.as_ref().map(|w| w.open_uris.as_slice())),
        );
        let open_counts: HashMap<&ResourceUri, usize> = {
            let mut counts = HashMap::new();
            for uri in &merged.open_uris {
                *counts.entry(uri).or_insert(0) += 1;
            }
            counts
        };
        let mut pinned_counts: HashMap<ResourceUri, usize> = HashMap::new();
        merged.pinned_uris = merge_max_counts(
            entries
                .iter()
                .filter_map(|(_, e)| e.workspace.as_ref().map(|w| w.pinned_uris.as_slice())),
        )
        .into_iter()
        .filter(|uri| {
            let kept = pinned_counts.entry(uri.clone()).or_insert(0);
            if *kept < open_counts.get(uri).copied().unwrap_or(0) {
                *kept += 1;
                true
            } else {
                false
            }
        })
        .collect();
        // Directory slots are local to each window. Preserve the main window's
        // slots and append additional folders from detached windows.
        let mut folder_slots = HashMap::<(&ResourceUri, usize), usize>::new();
        for (window_index, (_, entry)) in entries.into_iter().enumerate() {
            let Some(w) = &entry.workspace else { continue };
            let mut counts = HashMap::<&ResourceUri, usize>::new();
            for tab in &w.directory_tabs {
                let count = counts.entry(&tab.uri).or_default();
                *count += 1;
                let key = (&tab.uri, *count);
                if let Some(&slot) = folder_slots.get(&key) {
                    merged.directory_tabs[slot].pinned |= tab.pinned;
                    continue;
                }
                folder_slots.insert(key, merged.directory_tabs.len());
                let mut saved = tab.clone();
                if window_index > 0 {
                    saved.index = (merged.open_uris.len() + merged.directory_tabs.len()) as u32;
                }
                merged.directory_tabs.push(saved);
            }
            if entry.last_active_seq > latest && w.active_uri.is_some() {
                latest = entry.last_active_seq;
                merged.active_uri.clone_from(&w.active_uri);
            }
        }
        self.workspace_seq += 1;
        Ok(Some(WorkspaceSaveArgs {
            restore_epoch: self.restore_epoch,
            seq: self.workspace_seq,
            snapshot: serde_json::to_value(merged)
                .map_err(|_| AppError::internal("invalid_workspace_snapshot"))?,
        }))
    }

    pub fn track_doc(&mut self, id: &str, doc: u64) -> bool {
        if !self.windows.contains_key(id) {
            return false;
        }
        self.docs.insert(doc, id.to_owned());
        true
    }

    pub fn owns_doc(&self, id: &str, doc: u64) -> bool {
        self.docs.get(&doc).is_some_and(|owner| owner == id)
    }

    pub fn release_doc(&mut self, id: &str, doc: u64) -> bool {
        if !self.owns_doc(id, doc) {
            return false;
        }
        self.docs.remove(&doc);
        true
    }

    pub fn docs_for_window(&self, id: &str) -> Vec<u64> {
        self.docs
            .iter()
            .filter_map(|(&doc, owner)| (owner == id).then_some(doc))
            .collect()
    }

    pub fn track_draft(&mut self, window_id: &str, draft_id: &str) -> bool {
        if !self.windows.contains_key(window_id) || self.drafts.contains_key(draft_id) {
            return false;
        }
        self.drafts
            .insert(draft_id.to_owned(), window_id.to_owned());
        true
    }

    pub fn owns_draft(&self, window_id: &str, draft_id: &str) -> bool {
        self.drafts
            .get(draft_id)
            .is_some_and(|owner| owner == window_id)
    }

    // Reserve an id across the worker hop without holding the registry lock
    // during disk I/O. Only the owning editor may discard its own live WAL.
    pub fn begin_recovery(&mut self, window: &str, id: &str, discard: bool) -> bool {
        self.is_registered(window)
            && (!self.drafts.contains_key(id) || (discard && self.owns_draft(window, id)))
            && self.pending_recoveries.insert(id.to_owned())
    }

    pub fn finish_recovery(&mut self, id: &str) {
        self.pending_recoveries.remove(id);
    }

    pub fn release_draft(&mut self, window_id: &str, draft_id: &str) -> bool {
        if self.owns_draft(window_id, draft_id) {
            self.drafts.remove(draft_id);
            return true;
        }
        false
    }

    pub fn take_drafts_for_window(&mut self, window_id: &str) -> Vec<String> {
        let mut out = Vec::new();
        self.drafts.retain(|draft_id, owner| {
            if owner == window_id {
                out.push(draft_id.clone());
                return false;
            }
            true
        });
        out
    }

    pub fn is_registered(&self, window_id: &str) -> bool {
        self.windows.contains_key(window_id)
    }

    pub fn pending(&self, token: &str) -> Option<&PendingHandoff> {
        self.pending_handoffs.get(token)
    }

    pub(crate) fn owns_explorer(&self, window: &str, resource: ExplorerResource) -> bool {
        self.explorer
            .get(&resource)
            .is_some_and(|owner| owner == window)
    }

    // Continue replaces the old snapshot only if close did not win the race.
    pub(crate) fn track_explorer(
        &mut self,
        window: &str,
        previous: Option<ExplorerResource>,
        resource: ExplorerResource,
    ) -> bool {
        if !self.windows.contains_key(window) || self.explorer.contains_key(&resource) {
            return false;
        }
        if let Some(old) = previous {
            if !self.release_explorer(window, old) {
                return false;
            }
        }
        self.explorer.insert(resource, window.to_owned());
        true
    }

    pub(crate) fn release_explorer(&mut self, window: &str, resource: ExplorerResource) -> bool {
        self.owns_explorer(window, resource) && self.explorer.remove(&resource).is_some()
    }

    pub(crate) fn take_explorer(&mut self, window: &str) -> Vec<ExplorerResource> {
        let mut resources = Vec::new();
        self.explorer.retain(|resource, owner| {
            if owner == window {
                resources.push(*resource);
                return false;
            }
            true
        });
        resources
    }

    pub fn register_window(&mut self, window_id: &str) {
        self.next_active_seq = self.next_active_seq.wrapping_add(1);
        let seq = self.next_active_seq;
        self.windows
            .entry(window_id.to_string())
            .or_insert_with(|| WindowEntry {
                last_active_seq: seq,
                ..Default::default()
            });
    }

    pub fn mark_active(&mut self, window_id: &str) {
        self.next_active_seq = self.next_active_seq.wrapping_add(1);
        let seq = self.next_active_seq;
        if let Some(entry) = self.windows.get_mut(window_id) {
            entry.last_active_seq = seq;
        }
    }

    pub fn last_active_window(&self) -> Option<String> {
        self.windows
            .iter()
            .filter(|(id, _)| {
                !self
                    .pending_handoffs
                    .values()
                    .any(|h| h.target_window_id == **id)
            })
            .max_by_key(|(_, entry)| entry.last_active_seq)
            .map(|(id, _)| id.clone())
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn is_last_window(&self) -> bool {
        self.windows.len() <= 1
    }

    pub fn claim_tab(&mut self, window_id: &str, tab_key: &str) -> u64 {
        if self
            .tab_owner(tab_key)
            .is_some_and(|owner| owner != window_id)
            || self.pending_handoffs.values().any(|h| h.tab_key == tab_key)
        {
            return 0;
        }
        self.register_window(window_id);
        let epoch = self.tab_epochs.entry(tab_key.to_string()).or_insert(0);
        *epoch = epoch.wrapping_add(1);
        let next_epoch = *epoch;
        self.tab_owners
            .insert(tab_key.to_string(), window_id.to_string());
        next_epoch
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn tab_owner(&self, tab_key: &str) -> Option<&str> {
        self.tab_owners.get(tab_key).map(String::as_str)
    }

    /// Phase 1 of ADR-016 atomic tab detach: allocates target window ID & handoff token.
    /// Source keeps ownership until `accept_handoff` confirms target mount.
    pub fn begin_detach(
        &mut self,
        source_window_id: &str,
        tab_key: &str,
        doc_id: u64,
    ) -> Result<PendingHandoff, &'static str> {
        if !self.windows.contains_key(source_window_id) {
            return Err("source_window_not_found");
        }
        if self
            .pending_handoffs
            .values()
            .any(|h| h.tab_key == tab_key || h.doc_id == doc_id)
        {
            return Err("handoff_in_progress");
        }
        if self.next_window_seq >= (1 << 21) {
            return Err("window_limit");
        }
        if let Some(owner) = self.tab_owners.get(tab_key) {
            if owner != source_window_id {
                return Err("tab_owned_by_other_window");
            }
        } else {
            self.claim_tab(source_window_id, tab_key);
        }
        let win_seq = self.next_window_seq;
        self.next_window_seq = self.next_window_seq.wrapping_add(1);
        let target_window_id = format!("win-{win_seq}");
        let handoff_seq = self.next_handoff_seq;
        self.next_handoff_seq = self.next_handoff_seq.wrapping_add(1);
        let token = format!("handoff-{handoff_seq}-{win_seq}");
        let next_epoch = self.tab_epochs.get(tab_key).copied().unwrap_or(1) + 1;

        self.register_window(&target_window_id);
        let handoff = PendingHandoff {
            token: token.clone(),
            tab_key: tab_key.to_string(),
            doc_id,
            source_window_id: source_window_id.to_string(),
            target_window_id,
            epoch: next_epoch,
        };
        self.pending_handoffs.insert(token, handoff.clone());
        Ok(handoff)
    }

    /// Phase 2 of ADR-016 atomic tab detach: commits transfer exclusively once.
    pub fn accept_handoff(
        &mut self,
        token: &str,
        target_window_id: &str,
    ) -> Result<PendingHandoff, &'static str> {
        if self
            .windows
            .get(target_window_id)
            .and_then(|e| e.accepted_token.as_deref())
            == Some(token)
        {
            return Err("handoff_already_accepted");
        }
        let Some(handoff) = self.pending_handoffs.remove(token) else {
            return Err("handoff_not_found");
        };
        if handoff.target_window_id != target_window_id {
            self.pending_handoffs.insert(token.to_string(), handoff);
            return Err("handoff_target_mismatch");
        }
        self.tab_owners
            .insert(handoff.tab_key.clone(), handoff.target_window_id.clone());
        self.tab_epochs
            .insert(handoff.tab_key.clone(), handoff.epoch);
        if let Some(entry) = self.windows.get_mut(target_window_id) {
            entry.accepted_token = Some(token.to_string());
        }
        self.track_doc(target_window_id, handoff.doc_id);
        self.mark_active(target_window_id);
        Ok(handoff)
    }

    /// Rolls back an unconfirmed handoff (target crash / timeout), keeping source ownership.
    pub fn rollback_handoff(&mut self, token: &str) -> Option<PendingHandoff> {
        let handoff = self.pending_handoffs.remove(token)?;
        let _ = self.windows.remove(&handoff.target_window_id);
        Some(handoff)
    }

    /// Rejects stale, duplicate, or wrong-window writes after tab ownership moves or closes.
    pub fn check_write_guard(
        &mut self,
        window_id: &str,
        tab_key: &str,
        epoch: u64,
        seq: u64,
    ) -> bool {
        let Some(owner) = self.tab_owners.get(tab_key) else {
            return false;
        };
        if owner != window_id {
            return false;
        }
        let current_epoch = self.tab_epochs.get(tab_key).copied().unwrap_or(0);
        if epoch != current_epoch {
            return false;
        }
        let key = (window_id.to_string(), tab_key.to_string());
        if let Some(last_seq) = self.write_seqs.get(&key) {
            if seq <= *last_seq {
                return false;
            }
        }
        self.write_seqs.insert(key, seq);
        true
    }

    pub fn update_window_demand(
        &mut self,
        window_id: &str,
        focused_doc_id: Option<u64>,
        visible_doc_ids: Vec<u64>,
    ) -> AggregatedDemand {
        if let Some(entry) = self.windows.get_mut(window_id) {
            entry.focused_doc_id = focused_doc_id;
            entry.visible_doc_ids = visible_doc_ids;
        }
        self.aggregated_demand()
    }

    /// Reclaims a closed or crashed window, returning aggregated demand of surviving windows.
    pub fn unregister_window(&mut self, window_id: &str) -> AggregatedDemand {
        self.windows.remove(window_id);
        self.docs.retain(|_, owner| owner != window_id);
        self.tab_owners.retain(|_, owner| owner != window_id);
        self.tab_epochs
            .retain(|key, _| self.tab_owners.contains_key(key));
        self.pending_handoffs
            .retain(|_, h| h.target_window_id != window_id && h.source_window_id != window_id);
        self.write_seqs.retain(|(wid, _), _| wid != window_id);
        self.aggregated_demand()
    }

    pub fn aggregated_demand(&self) -> AggregatedDemand {
        let mut union = BTreeSet::new();
        for entry in self.windows.values() {
            for doc_id in &entry.visible_doc_ids {
                union.insert(*doc_id);
            }
        }
        let focused_doc_id = self
            .last_active_window()
            .and_then(|id| self.windows.get(&id)?.focused_doc_id);
        AggregatedDemand {
            focused_doc_id,
            visible_doc_ids: union.into_iter().collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn another_window_cannot_claim_close_or_discard_a_live_draft() {
        let mut reg = WindowRegistry::new();
        reg.register_window("win-1");
        assert!(reg.track_draft("main", "a"));
        assert!(!reg.track_draft("win-1", "a"));
        assert!(!reg.begin_recovery("win-1", "a", true));
        assert!(!reg.release_draft("win-1", "a"));
        assert!(reg.owns_draft("main", "a"));
        assert!(reg.release_draft("main", "a"));
        assert!(reg.begin_recovery("win-1", "a", false));
        assert!(!reg.begin_recovery("main", "a", true));
        assert!(!reg.begin_recovery("main", "a", false));
        reg.finish_recovery("a");
        assert!(reg.begin_recovery("main", "a", true));
        assert!(!reg.begin_recovery("win-1", "a", false));
        reg.finish_recovery("a");
        assert!(!reg.begin_recovery("missing", "a", true));
    }

    #[test]
    fn explorer_resources_are_window_scoped_even_during_continue_and_close() {
        use ExplorerResource::{Search, Snapshot};
        let mut reg = WindowRegistry::new();
        reg.register_window("win-1");
        assert!(reg.track_explorer("main", None, Snapshot(1)));
        assert!(reg.track_explorer("win-1", None, Search(1)));
        assert!(!reg.owns_explorer("win-1", Snapshot(1)));
        assert!(!reg.release_explorer("main", Search(1)));
        assert!(!reg.track_explorer("win-1", Some(Snapshot(1)), Snapshot(2)));
        assert!(reg.track_explorer("main", Some(Snapshot(1)), Snapshot(2)));
        assert!(!reg.owns_explorer("main", Snapshot(1)));
        assert!(reg.release_explorer("main", Snapshot(2)));
        assert!(!reg.track_explorer("main", Some(Snapshot(2)), Snapshot(3)));
        assert!(reg.track_explorer("main", None, Search(2)));
        assert_eq!(reg.take_explorer("main"), vec![Search(2)]);
        reg.unregister_window("main");
        assert!(!reg.track_explorer("main", None, Snapshot(4)));
        assert!(reg.owns_explorer("win-1", Search(1)));
        assert!(reg.take_explorer("main").is_empty());
    }

    #[test]
    fn enforces_unique_ownership_two_phase_handoff_and_late_write_guard() {
        let mut reg = WindowRegistry::new();
        assert!(reg.is_last_window());
        let epoch0 = reg.claim_tab(MAIN_WINDOW_ID, "view-1");
        assert!(reg.check_write_guard(MAIN_WINDOW_ID, "view-1", epoch0, 1));
        assert!(!reg.check_write_guard(MAIN_WINDOW_ID, "view-1", epoch0, 1)); // duplicate seq

        // Phase 1: source retains ownership until target confirms.
        let handoff = reg
            .begin_detach(MAIN_WINDOW_ID, "view-1", 42)
            .expect("begin detach");
        assert_eq!(reg.tab_owner("view-1"), Some(MAIN_WINDOW_ID));
        assert!(!reg.is_last_window());

        reg.mark_active(&handoff.target_window_id);
        assert_eq!(reg.last_active_window().as_deref(), Some(MAIN_WINDOW_ID));
        // Wrong target rejected.
        assert_eq!(
            reg.accept_handoff(&handoff.token, "win-wrong"),
            Err("handoff_target_mismatch")
        );

        // Phase 2: target confirms transfer atomically.
        let accepted = reg
            .accept_handoff(&handoff.token, &handoff.target_window_id)
            .expect("accept handoff");
        assert_eq!(
            reg.tab_owner("view-1"),
            Some(accepted.target_window_id.as_str())
        );

        // Duplicate accept rejected.
        assert_eq!(
            reg.accept_handoff(&handoff.token, &handoff.target_window_id),
            Err("handoff_already_accepted")
        );

        // Late write from old window is rejected; write from new owner succeeds.
        assert!(!reg.check_write_guard(MAIN_WINDOW_ID, "view-1", epoch0, 99));
        assert!(reg.check_write_guard(&accepted.target_window_id, "view-1", accepted.epoch, 1));

        // Single-instance routes to most recently active window.
        assert_eq!(
            reg.last_active_window().as_deref(),
            Some(accepted.target_window_id.as_str())
        );

        // Unregistering target reclaims its demand and leaves main intact.
        reg.update_window_demand(MAIN_WINDOW_ID, Some(10), vec![10]);
        reg.update_window_demand(&accepted.target_window_id, Some(42), vec![42]);
        assert!(!reg.release_doc("main", 42));
        assert_eq!(reg.docs_for_window(&accepted.target_window_id), vec![42]);
        let union = reg.aggregated_demand();
        assert_eq!(union.visible_doc_ids, vec![10, 42]);

        let after_close = reg.unregister_window(&accepted.target_window_id);
        assert_eq!(after_close.visible_doc_ids, vec![10]);
        assert!(!reg.owns_doc(&accepted.target_window_id, 42));
        assert_eq!(
            reg.update_window_demand(&accepted.target_window_id, Some(42), vec![42]),
            after_close
        );
        assert!(reg.is_last_window());
    }

    #[test]
    fn equal_sequences_merge_without_losing_tabs_or_resurrecting_cleared_history() {
        let mut reg = WindowRegistry::new();
        reg.register_window("win-1");
        let save = |seq, restore_epoch, uri| WorkspaceSaveArgs {
            seq,
            restore_epoch,
            snapshot: serde_json::json!({"open_uris":[uri],"active_uri":uri,"pinned_uris":[uri]}),
        };
        let a = "file:///D:/a.txt";
        let b = "file:///D:/b.txt";
        reg.save_window("win-1", save(2, 1, b)).unwrap().unwrap();
        let merged = reg.save_window("main", save(2, 1, a)).unwrap().unwrap();
        assert_eq!(merged.seq, 3);
        assert_eq!(merged.snapshot["open_uris"], serde_json::json!([a, b]));
        assert_eq!(merged.snapshot["pinned_uris"], serde_json::json!([a, b]));
        assert_eq!(merged.snapshot["active_uri"], b);
        assert!(reg.save_window("main", save(1, 1, b)).unwrap().is_none());
        let fresh = reg.save_window("main", save(3, 2, a)).unwrap().unwrap();
        assert_eq!(fresh.snapshot["open_uris"], serde_json::json!([a]));
        assert!(reg.save_window("win-1", save(999, 1, b)).unwrap().is_none());
    }

    #[test]
    fn merged_workspace_keeps_max_duplicate_count_per_uri() {
        let a = "file:///D:/a.txt";
        let b = "file:///D:/b.txt";
        let save = |open: &[&str], pinned: &[&str]| WorkspaceSaveArgs {
            seq: 1,
            restore_epoch: 1,
            snapshot: serde_json::json!({
                "open_uris": open,
                "active_uri": open.first(),
                "pinned_uris": pinned,
            }),
        };

        // One window dual-opened the file: both instances survive the merge.
        let mut reg = WindowRegistry::new();
        let merged = reg
            .save_window("main", save(&[a, a, b], &[a, a]))
            .unwrap()
            .unwrap();
        assert_eq!(merged.snapshot["open_uris"], serde_json::json!([a, a, b]));
        assert_eq!(merged.snapshot["pinned_uris"], serde_json::json!([a, a]));

        // The same file open once in each of two windows is one instance.
        let mut reg = WindowRegistry::new();
        reg.register_window("win-1");
        reg.save_window("win-1", save(&[a], &[a])).unwrap().unwrap();
        let merged = reg.save_window("main", save(&[a], &[a])).unwrap().unwrap();
        assert_eq!(merged.snapshot["open_uris"], serde_json::json!([a]));
        assert_eq!(merged.snapshot["pinned_uris"], serde_json::json!([a]));

        // Counts merge by maximum per URI (2+1 -> 2), pinned likewise.
        let mut reg = WindowRegistry::new();
        reg.register_window("win-1");
        reg.save_window("win-1", save(&[a, b, b], &[b, b]))
            .unwrap()
            .unwrap();
        let merged = reg
            .save_window("main", save(&[a, a, b], &[a, a]))
            .unwrap()
            .unwrap();
        assert_eq!(
            merged.snapshot["open_uris"],
            serde_json::json!([a, a, b, b])
        );
        assert_eq!(
            merged.snapshot["pinned_uris"],
            serde_json::json!([a, a, b, b])
        );
    }

    #[test]
    fn a_tab_cannot_be_transferred_to_two_windows_at_once() {
        let mut reg = WindowRegistry::new();
        reg.begin_detach("main", "v", 42).unwrap();
        assert!(reg.begin_detach("main", "v", 42).is_err());
    }

    #[test]
    fn rolls_back_failed_handoff_without_losing_source_ownership() {
        let mut reg = WindowRegistry::new();
        reg.claim_tab(MAIN_WINDOW_ID, "view-2");
        let handoff = reg.begin_detach(MAIN_WINDOW_ID, "view-2", 99).unwrap();
        let rolled = reg.rollback_handoff(&handoff.token);
        assert!(rolled.is_some());
        assert_eq!(reg.tab_owner("view-2"), Some(MAIN_WINDOW_ID));
        assert!(reg.is_last_window());
    }
}
