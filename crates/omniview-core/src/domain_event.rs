use crate::uri::ResourceUri;
use serde::{Deserialize, Serialize};

/// Kind of filesystem resource mutation published across decoupled contexts (ADR-023).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ResourceMutationKind {
    Created,
    Renamed,
    Moved,
    Copied,
    Deleted,
}

/// Internal process-level domain events for decoupled cross-context subscribers
/// (e.g. Phase 3 FTS5 indexer, Sync OpLog writer, Phase 4 AI chunk/vector indexer).
/// Distinct from `EngineEvent` (which is the UI-facing notification channel).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DomainEvent {
    DocumentOpened {
        doc_id: u64,
        file_id: String,
        uri: ResourceUri,
        viewer_kind: String,
    },
    DocumentClosed {
        doc_id: u64,
        file_id: String,
    },
    DocumentHashComputed {
        file_id: String,
        canonical_key: String,
        merged_from: Option<String>,
    },
    ReadingStateSaved {
        file_id: String,
        device_id: String,
    },
    BookmarkMutated {
        file_id: String,
        bookmark_id: Option<String>,
        action: String,
    },
    PreferenceUpdated {
        key: String,
    },
    ResourceMutated {
        op_id: u64,
        mutation: ResourceMutationKind,
        uri: ResourceUri,
        target_uri: Option<ResourceUri>,
        is_dir: bool,
        trashed: bool,
    },
    DocumentContentSaved {
        uri: ResourceUri,
        draft_id: String,
        size_bytes: u64,
    },
}

/// Subscriber port for internal bounded contexts reacting to microkernel domain events.
pub trait DomainEventSubscriber: Send + Sync {
    fn on_event(&self, event: &DomainEvent);
}
