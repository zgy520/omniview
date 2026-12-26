use crate::anchor::AnchorCoordinate;
use crate::domain_event::ResourceMutationKind;
use crate::uri::ResourceUri;
use serde::{Deserialize, Serialize};
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};

struct CancelInner {
    cancelled: AtomicBool,
    parent: Option<CancelToken>,
    on_drop: Option<Box<dyn Fn() + Send + Sync>>,
}

impl Drop for CancelInner {
    fn drop(&mut self) {
        if let Some(cb) = &self.on_drop {
            cb();
        }
    }
}

/// Zero-dependency cancellation token with optional RAII cleanup hook when the last clone drops.
#[derive(Clone)]
pub struct CancelToken(Arc<CancelInner>);

/// Weak handle used by registries to signal cancellation without keeping the token alive.
#[derive(Clone)]
pub struct CancelHandle(Weak<CancelInner>);

impl CancelHandle {
    pub fn cancel(&self) {
        if let Some(inner) = self.0.upgrade() {
            inner.cancelled.store(true, Ordering::Relaxed);
        }
    }

    pub fn is_alive(&self) -> bool {
        self.0.strong_count() > 0
    }
}

impl fmt::Debug for CancelToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CancelToken")
            .field("cancelled", &self.is_cancelled())
            .finish()
    }
}

impl Default for CancelToken {
    fn default() -> Self {
        Self::new()
    }
}

impl CancelToken {
    pub fn new() -> Self {
        Self(Arc::new(CancelInner {
            cancelled: AtomicBool::new(false),
            parent: None,
            on_drop: None,
        }))
    }

    /// Cancelled together with `self`; cancelling the child alone leaves `self` running.
    pub fn child(&self) -> Self {
        Self(Arc::new(CancelInner {
            cancelled: AtomicBool::new(false),
            parent: Some(self.clone()),
            on_drop: None,
        }))
    }

    /// Creates a `(CancelToken, CancelHandle)` pair whose `on_drop` runs automatically
    /// when the last strong `CancelToken` clone (sync scope or background thread) is dropped.
    pub fn with_cleanup<F>(on_drop: F) -> (Self, CancelHandle)
    where
        F: Fn() + Send + Sync + 'static,
    {
        let inner = Arc::new(CancelInner {
            cancelled: AtomicBool::new(false),
            parent: None,
            on_drop: Some(Box::new(on_drop)),
        });
        let handle = CancelHandle(Arc::downgrade(&inner));
        (Self(inner), handle)
    }

    pub fn cancel(&self) {
        self.0.cancelled.store(true, Ordering::Relaxed);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.cancelled.load(Ordering::Relaxed)
            || self.0.parent.as_ref().is_some_and(Self::is_cancelled)
    }
}

/// Asynchronous engine events pushed to any host shell via `EventSink`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum EngineEvent {
    BookmarksChanged {
        file_id: String,
    },
    SearchHitBatch {
        request_id: u64,
        doc_id: u64,
        anchors: Vec<AnchorCoordinate>,
    },
    PluginDownloadProgress {
        plugin_id: String,
        received_bytes: u64,
        total_bytes: Option<u64>,
    },
    HashComputed {
        doc_id: u64,
        file_id: String,
        canonical_key: String,
        /// Previous identity when background hashing merged/split this document
        /// into a different `file_id`; the shell must refresh bookmarks/anchor.
        #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
        #[serde(default)]
        previous_file_id: Option<String>,
    },
    SyncHandoffReceived {
        file_id: String,
        source_device: String,
    },
    PluginCrashed {
        plugin_id: String,
        doc_id: u64,
    },
    DocumentExternalModified {
        doc_id: u64,
        // ResourceUri serializes through String; keep its parser and representation unchanged.
        #[cfg_attr(feature = "ipc-contract", ts(type = "string"))]
        uri: ResourceUri,
    },
    /// Emitted after an in-app editor save writes a resource so dual-open read views stay fresh.
    DocumentContentSaved {
        #[cfg_attr(feature = "ipc-contract", ts(type = "string"))]
        uri: ResourceUri,
        size_bytes: u64,
    },
    /// Structural resource mutation emitted after an in-app write completes (ADR-023).
    ResourceMutated {
        op_id: u64,
        kind: ResourceMutationKind,
        #[cfg_attr(feature = "ipc-contract", ts(type = "string"))]
        uri: ResourceUri,
        #[cfg_attr(feature = "ipc-contract", ts(type = "string | null"))]
        target_uri: Option<ResourceUri>,
        is_dir: bool,
        trashed: bool,
    },
    /// Throttled progress notification for batch/cross-volume file transfers (P2-03).
    FileOpProgress {
        request_id: u64,
        bytes_copied: u64,
        total_bytes: Option<u64>,
        items_done: u64,
        total_items: Option<u64>,
    },
    /// Emitted whenever a notes canvas page mutates so all windows/views refresh cleanly.
    NotesPageChanged {
        page_id: String,
        #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
        #[serde(default)]
        source_view_id: Option<String>,
    },
    /// Emitted whenever the notebook/section/page hierarchy mutates across windows.
    NotesTreeChanged {
        reason: String,
    },
    /// Generic format/plugin event envelope preventing format-specific variants from leaking into `omniview-core`.
    ViewerEvent {
        doc_id: u64,
        viewer_kind: String,
        topic: String,
        request_id: Option<u64>,
        payload: serde_json::Value,
    },
}

impl EngineEvent {
    pub fn viewer_event(
        doc_id: u64,
        viewer_kind: impl Into<String>,
        topic: impl Into<String>,
        request_id: Option<u64>,
        payload: serde_json::Value,
    ) -> Self {
        Self::ViewerEvent {
            doc_id,
            viewer_kind: viewer_kind.into(),
            topic: topic.into(),
            request_id,
            payload,
        }
    }
}

pub trait EventSink: Send + Sync {
    fn emit(&self, event: EngineEvent);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancel_token_propagates_across_clones() {
        let token = CancelToken::new();
        let worker_copy = token.clone();
        assert!(!worker_copy.is_cancelled());
        token.cancel();
        assert!(worker_copy.is_cancelled());
    }

    #[test]
    fn child_token_follows_its_parent_but_not_the_reverse() {
        let request = CancelToken::new();
        let (own_limit, other) = (request.child(), request.child());
        own_limit.cancel();
        assert!(own_limit.is_cancelled());
        assert!(!request.is_cancelled() && !other.is_cancelled());
        request.cancel();
        assert!(other.is_cancelled());
    }
}
