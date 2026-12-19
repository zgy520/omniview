use serde::Serialize;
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

#[derive(Debug, Default)]
struct WindowEntry {
    focused_doc_id: Option<u64>,
    visible_doc_ids: Vec<u64>,
    last_active_seq: u64,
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
    accepted_tokens: BTreeSet<String>,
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
            accepted_tokens: BTreeSet::new(),
            write_seqs: HashMap::new(),
        };
        reg.register_window(MAIN_WINDOW_ID);
        reg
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
        let entry = self.windows.entry(window_id.to_string()).or_default();
        entry.last_active_seq = seq;
    }

    pub fn last_active_window(&self) -> Option<String> {
        self.windows
            .iter()
            .max_by_key(|(_, entry)| entry.last_active_seq)
            .map(|(id, _)| id.clone())
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn is_last_window(&self) -> bool {
        self.windows.len() <= 1
    }

    pub fn claim_tab(&mut self, window_id: &str, tab_key: &str) -> u64 {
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
        if self.accepted_tokens.contains(token) {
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
        self.accepted_tokens.insert(token.to_string());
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
        if epoch < current_epoch {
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
        self.register_window(window_id);
        if let Some(entry) = self.windows.get_mut(window_id) {
            entry.focused_doc_id = focused_doc_id;
            entry.visible_doc_ids = visible_doc_ids;
        }
        self.aggregated_demand()
    }

    /// Reclaims a closed or crashed window, returning aggregated demand of surviving windows.
    pub fn unregister_window(&mut self, window_id: &str) -> AggregatedDemand {
        self.windows.remove(window_id);
        self.tab_owners.retain(|_, owner| owner != window_id);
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
            .windows
            .values()
            .max_by_key(|entry| entry.last_active_seq)
            .and_then(|entry| entry.focused_doc_id);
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
        let union = reg.aggregated_demand();
        assert_eq!(union.visible_doc_ids, vec![10, 42]);

        let after_close = reg.unregister_window(&accepted.target_window_id);
        assert_eq!(after_close.visible_doc_ids, vec![10]);
        assert!(reg.is_last_window());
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
