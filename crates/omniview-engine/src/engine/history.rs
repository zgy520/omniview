use super::{ipc::*, OmniViewEngine};
use omniview_core::{AppError, DomainEvent, HistoryChange, ResourceUri};
use std::collections::HashMap;

const MAX_SAFE: u64 = (1 << 53) - 1;

// Persist only the current URI-based workspace projection. In particular the
// generic JSON transport must not turn into storage for arbitrary viewer data.
#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct WorkspaceSnapshot {
    open_uris: Vec<ResourceUri>,
    active_uri: Option<ResourceUri>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pinned_uris: Option<Vec<ResourceUri>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    directory_tabs: Vec<DirectoryTab>,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct DirectoryTab {
    uri: ResourceUri,
    index: u32,
    pinned: bool,
}

// Single-engine commit fence. Acquire only around storage work, never while
// reading a document, computing its digest, notifying listeners or awaiting IPC.
pub(super) struct HistoryGate {
    pub recent_epoch: u64,
    pub restore_epoch: u64,
    pub workspace_seq: u64,
    // At most one entry per currently open URI awaiting a background hash.
    pub pending: HashMap<ResourceUri, u64>,
}

impl Default for HistoryGate {
    fn default() -> Self {
        Self {
            recent_epoch: 1,
            restore_epoch: 1,
            workspace_seq: 0,
            pending: HashMap::new(),
        }
    }
}

fn next(value: u64) -> Result<u64, AppError> {
    if value >= MAX_SAFE {
        return Err(AppError::internal("history_epoch_exhausted"));
    }
    Ok(value + 1)
}

impl HistoryGate {
    pub fn release(&mut self, uri: &ResourceUri, doc_id: u64) -> bool {
        if self.pending.get(uri) != Some(&doc_id) {
            return false;
        }
        self.pending.remove(uri);
        true
    }
}

impl OmniViewEngine {
    pub(super) fn history_flag(&self, key: &str) -> Result<bool, AppError> {
        Ok(match self.prefs_get(key)? {
            None => true,
            Some(serde_json::Value::Bool(enabled)) => enabled,
            Some(serde_json::Value::String(text)) => text == "true",
            _ => false,
        })
    }

    fn history_state(&self, gate: &HistoryGate) -> Result<HistoryState, AppError> {
        Ok(HistoryState {
            recent_epoch: gate.recent_epoch,
            restore_epoch: gate.restore_epoch,
            workspace_seq: gate.workspace_seq,
            record_recent_files: self.history_flag("record_recent_files")?,
            restore_session: self.history_flag("restore_session")?,
        })
    }

    pub fn history_get(&self) -> Result<HistoryState, AppError> {
        self.history_state(&self.history.lock().unwrap_or_else(|p| p.into_inner()))
    }

    pub fn history_apply(&self, args: HistoryApplyArgs) -> Result<HistoryState, AppError> {
        let mut gate = self.history.lock().unwrap_or_else(|p| p.into_inner());
        if (args.expected_recent_epoch, args.expected_restore_epoch)
            != (gate.recent_epoch, gate.restore_epoch)
        {
            return Err(AppError::internal("stale_history_epoch"));
        }
        let mut state = self.history_state(&gate)?;
        let recording = !matches!(args.change, HistoryChange::SetRestore { .. });
        let restoring = !matches!(args.change, HistoryChange::SetRecording { .. });
        if recording {
            state.recent_epoch = next(state.recent_epoch)?;
        }
        if restoring {
            state.restore_epoch = next(state.restore_epoch)?;
            state.workspace_seq = 0;
        }
        let keys: &[&str] = match args.change {
            HistoryChange::ClearAll => &["workspace_session"],
            HistoryChange::SetRecording { enabled } => {
                state.record_recent_files = enabled;
                &["record_recent_files"]
            }
            HistoryChange::SetRestore { enabled } => {
                state.restore_session = enabled;
                if enabled {
                    &["restore_session"]
                } else {
                    &["restore_session", "workspace_session"]
                }
            }
        };
        self.storage.apply_history_change(
            self.host.device_id(),
            args.change,
            &self.clock.now().to_canonical(),
        )?;
        if recording {
            gate.pending.clear();
        }
        gate.recent_epoch = state.recent_epoch;
        gate.restore_epoch = state.restore_epoch;
        gate.workspace_seq = state.workspace_seq;
        drop(gate);
        for key in keys {
            self.event_bus.publish(&DomainEvent::PreferenceUpdated {
                key: key.to_string(),
            });
        }
        Ok(state)
    }

    /// For a host whose saved device identity is unavailable: the user's history
    /// settings cannot be read, and a missing setting would count as consent.
    pub fn history_stop(&self) -> Result<(), AppError> {
        for change in [
            HistoryChange::SetRecording { enabled: false },
            HistoryChange::SetRestore { enabled: false },
        ] {
            let state = self.history_get()?;
            self.history_apply(HistoryApplyArgs {
                expected_recent_epoch: state.recent_epoch,
                expected_restore_epoch: state.restore_epoch,
                change,
            })?;
        }
        Ok(())
    }

    pub fn workspace_save(&self, args: WorkspaceSaveArgs) -> Result<bool, AppError> {
        if !(1..=MAX_SAFE).contains(&args.seq) || !(1..=MAX_SAFE).contains(&args.restore_epoch) {
            return Err(AppError::internal("invalid_workspace_order"));
        }
        let snapshot: WorkspaceSnapshot = serde_json::from_value(args.snapshot)
            .map_err(|_| AppError::internal("invalid_workspace_snapshot"))?;
        for tab in &snapshot.directory_tabs {
            if tab.uri.canonical_directory().as_ref().ok() != Some(&tab.uri) {
                return Err(AppError::internal("invalid_workspace_snapshot"));
            }
        }
        let snapshot = serde_json::to_value(snapshot)
            .map_err(|_| AppError::internal("invalid_workspace_snapshot"))?;
        let mut gate = self.history.lock().unwrap_or_else(|p| p.into_inner());
        if args.restore_epoch != gate.restore_epoch || args.seq <= gate.workspace_seq {
            return Ok(false);
        }
        if !self.storage.save_workspace(
            self.host.device_id(),
            &snapshot,
            &self.clock.now().to_canonical(),
        )? {
            return Ok(false);
        }
        gate.workspace_seq = args.seq;
        drop(gate);
        self.event_bus.publish(&DomainEvent::PreferenceUpdated {
            key: "workspace_session".into(),
        });
        Ok(true)
    }

    pub fn doc_clear_recent(&self) -> Result<(), AppError> {
        let _ = self.flush_pending_binding_relocations();
        let mut gate = self.history.lock().unwrap_or_else(|p| p.into_inner());
        let new_epoch = next(gate.recent_epoch)?;
        self.storage.clear_recent_files(self.host.device_id())?;
        gate.pending.clear();
        gate.recent_epoch = new_epoch;
        Ok(())
    }
}
