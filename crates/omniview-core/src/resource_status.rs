use crate::document::{LiveResourceStat, ReadSeek, ResourceHandle};
use crate::error::AppError;
use crate::event::CancelToken;
use crate::uri::ResourceUri;
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::Path;
use std::sync::Arc;

/// Largest integer represented exactly as an IEEE-754 double (`2^53 - 1`).
pub const JS_MAX_SAFE_INTEGER: u64 = (1_u64 << 53) - 1;

/// Availability of metadata observation or content read access.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ResourceAvailability {
    Available,
    Missing,
    AccessDenied,
    TemporarilyUnavailable,
    Unsupported,
    Unknown,
}

/// Difference conclusion relative to the session's adopted baseline.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ResourceChange {
    NoChangeObserved,
    Modified,
    Replaced,
    MetadataChanged,
    Indeterminate,
}

/// Capabilities declared by a resource source for status observation.
/// Describes support only, not whether evidence was captured in a given call.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ResourceStatusCapabilities {
    pub live_stat: bool,
    pub immutable_snapshot: bool,
    pub bounded_sampling: bool,
    pub object_identity: bool,
    pub source_revision: bool,
}

/// Read-only status observation returned across engine/IPC boundaries.
/// Never contains native handles, raw OS paths, object identifiers, or system error strings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ResourceStatus {
    pub doc_id: u64,
    pub content_generation: u64,
    pub availability: ResourceAvailability,
    pub read_access: ResourceAvailability,
    /// Observed byte count, or `null` when unknown or above JS safe integer precision.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number | null"))]
    pub size_bytes: Option<u64>,
    /// Observed UTC Unix milliseconds, or `null` when unknown or outside JS safe integer range.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number | null"))]
    pub modified_at: Option<i64>,
    /// Observed UTC Unix milliseconds, or `null` when unknown or outside JS safe integer range.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number | null"))]
    pub created_at: Option<i64>,
    pub capabilities: ResourceStatusCapabilities,
    pub change: ResourceChange,
    pub continuity_verified: bool,
}

/// What object a metadata/identity observation describes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ObservationScope {
    /// Fresh lookup at the canonical resource address.
    CurrentAddress,
    /// Facts taken directly from the opened file object/descriptor.
    OpenedObject,
    /// Self-contained immutable snapshot (no separate mutable disk target).
    ImmutableSnapshot,
    /// Cached value captured earlier (not a live observation).
    Cached,
}

/// Source-scoped identity of an underlying storage object (internal to Core/VFS/Engine).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObjectIdentity {
    pub scope: String,
    pub key: Vec<u8>,
}

impl ObjectIdentity {
    /// Returns `Some(true/false)` only when both identities share the same comparable scope.
    pub fn same_object(&self, other: &Self) -> Option<bool> {
        if self.scope != other.scope
            || self.scope.is_empty()
            || self.key.is_empty()
            || other.key.is_empty()
        {
            return None;
        }
        Some(self.key == other.key)
    }
}

/// Source-provided content revision proof (internal to Core/VFS/Engine).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceRevision {
    pub scope: String,
    pub token: Vec<u8>,
    /// True only when the source guarantees identical revision implies identical bytes.
    pub proves_bytes_unchanged: bool,
}

impl SourceRevision {
    /// Returns `Some(true/false)` only when both revisions share a scope and guarantee byte identity.
    pub fn same_content(&self, other: &Self) -> Option<bool> {
        if !self.proves_bytes_unchanged
            || !other.proves_bytes_unchanged
            || self.scope != other.scope
            || self.scope.is_empty()
            || self.token.is_empty()
            || other.token.is_empty()
        {
            return None;
        }
        Some(self.token == other.token)
    }
}

/// Internal structured observation produced by a VFS handle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResourceObservation {
    pub scope: ObservationScope,
    pub availability: ResourceAvailability,
    pub read_access: ResourceAvailability,
    pub size_bytes: Option<u64>,
    pub modified_unix_nanos: Option<u128>,
    pub created_unix_nanos: Option<u128>,
    pub object_identity: Option<ObjectIdentity>,
    pub source_revision: Option<SourceRevision>,
    pub capabilities: ResourceStatusCapabilities,
}

impl ResourceObservation {
    /// Conservative fallback when a handle only knows a cached size from open time.
    pub fn cached_only(size_bytes: Option<u64>) -> Self {
        Self {
            scope: ObservationScope::Cached,
            availability: ResourceAvailability::Unsupported,
            read_access: ResourceAvailability::Unknown,
            size_bytes,
            modified_unix_nanos: None,
            created_unix_nanos: None,
            object_identity: None,
            source_revision: None,
            capabilities: ResourceStatusCapabilities::default(),
        }
    }

    /// Observation representing an unavailable metadata lookup.
    pub fn unavailable(
        availability: ResourceAvailability,
        read_access: ResourceAvailability,
        capabilities: ResourceStatusCapabilities,
    ) -> Self {
        Self {
            scope: ObservationScope::CurrentAddress,
            availability,
            read_access,
            size_bytes: None,
            modified_unix_nanos: None,
            created_unix_nanos: None,
            object_identity: None,
            source_revision: None,
            capabilities,
        }
    }
}

/// Clamps an optional byte count to JS safe integer precision (`None` if unknown or too large).
pub fn to_safe_size(size_bytes: Option<u64>) -> Option<u64> {
    size_bytes.filter(|&n| n <= JS_MAX_SAFE_INTEGER)
}

/// Converts optional UTC Unix nanoseconds to safe-integer UTC Unix milliseconds.
pub fn nanos_to_safe_unix_ms(nanos: Option<u128>) -> Option<i64> {
    let ms = nanos? / 1_000_000;
    if ms > JS_MAX_SAFE_INTEGER as u128 {
        return None;
    }
    Some(ms as i64)
}

/// True when `obs` carries a live observation (not unavailable and not a cached-only fallback).
pub fn observation_is_live(obs: &ResourceObservation) -> bool {
    obs.availability == ResourceAvailability::Available && obs.scope != ObservationScope::Cached
}

/// True only when two observations carry comparable strong binding evidence:
/// the same underlying object identity, or the same source revision that
/// guarantees identical bytes. Equal size/time or equal edge samples are not
/// strong binding evidence.
pub fn observations_have_strong_binding(
    baseline: &ResourceObservation,
    current: &ResourceObservation,
) -> bool {
    let identity_matches = match (&baseline.object_identity, &current.object_identity) {
        (Some(a), Some(b)) => a.same_object(b) == Some(true),
        _ => false,
    };
    let revision_matches = match (&baseline.source_revision, &current.source_revision) {
        (Some(a), Some(b)) => a.same_content(b) == Some(true),
        _ => false,
    };
    identity_matches || revision_matches
}

/// True for the conservative default observation of a handle that makes no
/// live-source claim. Such handles are treated as independent snapshots by
/// continuous-read guards; a live source must provide strong binding evidence.
pub fn observation_is_unsupported_snapshot(obs: &ResourceObservation) -> bool {
    obs.scope == ObservationScope::Cached
        && obs.availability == ResourceAvailability::Unsupported
        && !obs.capabilities.live_stat
        && !obs.capabilities.immutable_snapshot
}

fn source_changed() -> AppError {
    AppError::resource_status_error("source_changed", true)
}

/// Structured reasons meaning an on-demand read was blocked because the
/// adopted source could not be verified as the same readable object. These
/// are the only resource-status reasons the asset protocol may expose to the
/// frontend; arbitrary error params must never cross that boundary.
pub const BLOCKED_SOURCE_REASONS: [&str; 4] = [
    "source_changed",
    "missing",
    "sharing_violation",
    "access_denied",
];

/// Returns the allow-listed blocked-source reason carried by `err`, if any.
pub fn blocked_source_reason(err: &AppError) -> Option<&'static str> {
    let reason = err.params.get("reason").and_then(|v| v.as_str())?;
    BLOCKED_SOURCE_REASONS
        .iter()
        .copied()
        .find(|candidate| *candidate == reason)
}

/// True when `err` is a blocked-source error (see [`BLOCKED_SOURCE_REASONS`]).
pub fn is_blocked_source_error(err: &AppError) -> bool {
    blocked_source_reason(err).is_some()
}

/// Allow-listed asset-protocol errors: `(reason, HTTP status)`. Blocked-source
/// reasons keep 409; PDF region-copy intent failures are distinguishable so
/// the viewer can show denied / over-budget / invalid instead of opaque 404.
/// Arbitrary error params must never cross this boundary.
pub fn exposed_asset_error(err: &AppError) -> Option<(&'static str, u16)> {
    let reason = err.params.get("reason").and_then(|v| v.as_str())?;
    if let Some(blocked) = BLOCKED_SOURCE_REASONS
        .iter()
        .copied()
        .find(|c| *c == reason)
    {
        return Some((blocked, 409));
    }
    match reason {
        "pdf_copy_restricted" => Some(("pdf_copy_restricted", 403)),
        "pdf_region_over_budget" => Some(("pdf_region_over_budget", 413)),
        "pdf_region_invalid_params" => Some(("pdf_region_invalid_params", 400)),
        _ => None,
    }
}

/// Verifies that `current` can safely continue the adopted `baseline`.
///
/// This is a continuous-read permission check, not merely a difference
/// report: weak evidence (same size/time, missing or incomparable identity /
/// revision, missing size, or a non-live baseline) fails closed. Independent
/// snapshots are handled by callers via
/// [`observation_is_unsupported_snapshot`] or a strong immutable revision.
pub fn verify_observation_matches_baseline(
    baseline: &ResourceObservation,
    current: &ResourceObservation,
) -> Result<(), AppError> {
    if !observation_is_live(baseline) || !observation_is_live(current) {
        return Err(source_changed());
    }
    if let (Some(base_id), Some(cur_id)) = (&baseline.object_identity, &current.object_identity) {
        if base_id.same_object(cur_id) == Some(false) {
            return Err(source_changed());
        }
    }
    if let (Some(base_rev), Some(cur_rev)) = (&baseline.source_revision, &current.source_revision) {
        if base_rev.same_content(cur_rev) == Some(false) {
            return Err(source_changed());
        }
    }
    if !observations_have_strong_binding(baseline, current) {
        return Err(source_changed());
    }
    match (baseline.size_bytes, current.size_bytes) {
        (Some(a), Some(b)) if a == b => {}
        _ => return Err(source_changed()),
    }
    let identity_binding = match (&baseline.object_identity, &current.object_identity) {
        (Some(a), Some(b)) => a.same_object(b) == Some(true),
        _ => false,
    };
    match (baseline.modified_unix_nanos, current.modified_unix_nanos) {
        (Some(a), Some(b)) if a == b => {}
        (None, None) if !identity_binding => {}
        _ => return Err(source_changed()),
    }
    match (baseline.created_unix_nanos, current.created_unix_nanos) {
        (Some(a), Some(b)) if a == b => {}
        (None, None) => {}
        _ => return Err(source_changed()),
    }
    Ok(())
}

enum ObservedBaseline {
    /// Handle makes no live-source claim; its readers are independent snapshots.
    Snapshot,
    Guarded(ResourceObservation),
    /// Baseline could not be captured as live, strongly bound evidence.
    Unverified,
}

/// Wraps a [`ResourceHandle`] and guards every subsequent reader reopen against the baseline
/// captured when the wrapper was created. Retains no open OS file handles.
///
/// A live source without comparable object identity or a byte-proving source
/// revision is not authorized for continuous reading: reopening fails closed
/// with `source_changed` instead of mixing possibly-new bytes into an old
/// session. Handles that only report a cached/unsupported observation are
/// independent snapshots and remain readable.
pub struct ObservedHandle {
    inner: Arc<dyn ResourceHandle>,
    baseline: ObservedBaseline,
}

impl ObservedHandle {
    pub fn wrap(inner: Arc<dyn ResourceHandle>) -> Arc<dyn ResourceHandle> {
        let baseline = match inner.observe_status(&CancelToken::new()) {
            Ok(obs) if observation_is_unsupported_snapshot(&obs) => ObservedBaseline::Snapshot,
            Ok(obs) if observation_is_live(&obs) => ObservedBaseline::Guarded(obs),
            _ => ObservedBaseline::Unverified,
        };
        Arc::new(Self { inner, baseline })
    }
}

impl ResourceHandle for ObservedHandle {
    fn uri(&self) -> &ResourceUri {
        self.inner.uri()
    }

    fn try_local_path(&self) -> Option<&Path> {
        self.inner.try_local_path()
    }

    fn size_bytes(&self) -> Option<u64> {
        self.inner.size_bytes()
    }

    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
        match &self.baseline {
            ObservedBaseline::Snapshot => self.inner.open_reader(),
            ObservedBaseline::Guarded(_) => {
                // Open first and verify facts from that opened object; a
                // check-then-reopen-by-address sequence would leave a
                // replacement window between the two operations.
                let (reader, _) = self.open_seekable_reader_observed(&CancelToken::new())?;
                Ok(reader)
            }
            ObservedBaseline::Unverified => Err(source_changed()),
        }
    }

    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        let (reader, obs) = self.open_seekable_reader_observed(&CancelToken::new())?;
        let _ = obs;
        Ok(reader)
    }

    fn live_stat(&self) -> Result<Option<LiveResourceStat>, AppError> {
        self.inner.live_stat()
    }

    fn status_capabilities(&self) -> ResourceStatusCapabilities {
        self.inner.status_capabilities()
    }

    fn observe_status(&self, cancel: &CancelToken) -> Result<ResourceObservation, AppError> {
        self.inner.observe_status(cancel)
    }

    fn open_seekable_reader_observed(
        &self,
        cancel: &CancelToken,
    ) -> Result<(Box<dyn ReadSeek + Send>, ResourceObservation), AppError> {
        match &self.baseline {
            ObservedBaseline::Snapshot => self.inner.open_seekable_reader_observed(cancel),
            ObservedBaseline::Guarded(base) => {
                let (reader, obs) = self.inner.open_seekable_reader_observed(cancel)?;
                verify_observation_matches_baseline(base, &obs)?;
                Ok((reader, obs))
            }
            ObservedBaseline::Unverified => Err(source_changed()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_numeric_conversions_drop_values_above_js_safe_range() {
        assert_eq!(to_safe_size(Some(0)), Some(0));
        assert_eq!(
            to_safe_size(Some(JS_MAX_SAFE_INTEGER)),
            Some(JS_MAX_SAFE_INTEGER)
        );
        assert_eq!(to_safe_size(Some(JS_MAX_SAFE_INTEGER + 1)), None);
        assert_eq!(to_safe_size(None), None);

        assert_eq!(
            nanos_to_safe_unix_ms(Some(1_700_000_000_123_999_999)),
            Some(1_700_000_000_123)
        );
        assert_eq!(
            nanos_to_safe_unix_ms(Some((JS_MAX_SAFE_INTEGER as u128 + 1) * 1_000_000)),
            None
        );
    }

    #[test]
    fn object_identity_and_revision_compare_only_within_matching_scopes() {
        let a = ObjectIdentity {
            scope: "vol-1".to_string(),
            key: vec![1, 2, 3],
        };
        let b = ObjectIdentity {
            scope: "vol-1".to_string(),
            key: vec![1, 2, 4],
        };
        let c = ObjectIdentity {
            scope: "vol-2".to_string(),
            key: vec![1, 2, 3],
        };
        assert_eq!(a.same_object(&a), Some(true));
        assert_eq!(a.same_object(&b), Some(false));
        assert_eq!(a.same_object(&c), None);

        let r_weak = SourceRevision {
            scope: "snap".to_string(),
            token: vec![9],
            proves_bytes_unchanged: false,
        };
        let r_strong_1 = SourceRevision {
            scope: "snap".to_string(),
            token: vec![9],
            proves_bytes_unchanged: true,
        };
        let r_strong_2 = SourceRevision {
            scope: "snap".to_string(),
            token: vec![10],
            proves_bytes_unchanged: true,
        };
        assert_eq!(r_weak.same_content(&r_strong_1), None);
        assert_eq!(r_strong_1.same_content(&r_strong_1), Some(true));
        assert_eq!(r_strong_1.same_content(&r_strong_2), Some(false));
    }

    #[test]
    fn observed_handle_allows_unchanged_and_rejects_same_size_replacement() {
        use std::io::Cursor;
        use std::sync::Mutex;

        struct FakeHandle {
            uri: ResourceUri,
            identity: Mutex<Vec<u8>>,
            bytes: Mutex<Vec<u8>>,
        }

        impl ResourceHandle for FakeHandle {
            fn uri(&self) -> &ResourceUri {
                &self.uri
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.bytes.lock().unwrap().len() as u64)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.bytes.lock().unwrap().clone())))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.bytes.lock().unwrap().clone())))
            }
            fn observe_status(
                &self,
                _cancel: &CancelToken,
            ) -> Result<ResourceObservation, AppError> {
                Ok(ResourceObservation {
                    scope: ObservationScope::OpenedObject,
                    availability: ResourceAvailability::Available,
                    read_access: ResourceAvailability::Unknown,
                    size_bytes: Some(self.bytes.lock().unwrap().len() as u64),
                    modified_unix_nanos: Some(1234),
                    created_unix_nanos: Some(1000),
                    object_identity: Some(ObjectIdentity {
                        scope: "win32_file_id".into(),
                        key: self.identity.lock().unwrap().clone(),
                    }),
                    source_revision: None,
                    capabilities: ResourceStatusCapabilities {
                        live_stat: true,
                        object_identity: true,
                        ..Default::default()
                    },
                })
            }
            fn open_seekable_reader_observed(
                &self,
                cancel: &CancelToken,
            ) -> Result<(Box<dyn ReadSeek + Send>, ResourceObservation), AppError> {
                let reader = self.open_seekable_reader()?;
                let obs = self.observe_status(cancel)?;
                Ok((reader, obs))
            }
        }

        let inner = Arc::new(FakeHandle {
            uri: ResourceUri::parse("file:///virtual/doc.pdf").unwrap(),
            identity: Mutex::new(vec![1, 2, 3]),
            bytes: Mutex::new(b"hello".to_vec()),
        });
        let guarded = ObservedHandle::wrap(inner.clone());
        assert!(guarded.open_reader().is_ok());
        assert!(guarded.open_seekable_reader().is_ok());

        // Same size and mtime, replaced object identity -> must fail closed.
        *inner.identity.lock().unwrap() = vec![4, 5, 6];
        *inner.bytes.lock().unwrap() = b"world".to_vec();
        assert_eq!(
            guarded.open_reader().err().unwrap().params["reason"],
            "source_changed"
        );
        assert_eq!(
            guarded.open_seekable_reader().err().unwrap().params["reason"],
            "source_changed"
        );
    }

    #[test]
    fn observed_handle_fails_closed_on_weak_or_failed_baseline_but_keeps_snapshots() {
        use std::io::Cursor;

        #[derive(Clone, Copy)]
        enum Mode {
            WeakLive,
            ObserveError,
            Missing,
            UnsupportedSnapshot,
        }

        struct ModeHandle {
            uri: ResourceUri,
            mode: Mode,
        }

        impl ResourceHandle for ModeHandle {
            fn uri(&self) -> &ResourceUri {
                &self.uri
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(5)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(b"hello".to_vec())))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(b"hello".to_vec())))
            }
            fn observe_status(
                &self,
                _cancel: &CancelToken,
            ) -> Result<ResourceObservation, AppError> {
                match self.mode {
                    Mode::ObserveError => Err(AppError::resource_status_error("io_error", true)),
                    Mode::UnsupportedSnapshot => Ok(ResourceObservation::cached_only(Some(5))),
                    Mode::WeakLive | Mode::Missing => Ok(ResourceObservation {
                        scope: ObservationScope::CurrentAddress,
                        availability: if matches!(self.mode, Mode::Missing) {
                            ResourceAvailability::Missing
                        } else {
                            ResourceAvailability::Available
                        },
                        read_access: ResourceAvailability::Unknown,
                        size_bytes: Some(5),
                        modified_unix_nanos: Some(1234),
                        created_unix_nanos: Some(1000),
                        object_identity: None,
                        source_revision: None,
                        capabilities: ResourceStatusCapabilities {
                            live_stat: true,
                            ..Default::default()
                        },
                    }),
                }
            }
        }

        for mode in [Mode::WeakLive, Mode::ObserveError, Mode::Missing] {
            let guarded = ObservedHandle::wrap(Arc::new(ModeHandle {
                uri: ResourceUri::parse("file:///virtual/doc.pdf").unwrap(),
                mode,
            }));
            assert_eq!(
                guarded.open_reader().err().unwrap().params["reason"],
                "source_changed"
            );
            assert_eq!(
                guarded.open_seekable_reader().err().unwrap().params["reason"],
                "source_changed"
            );
        }

        // A handle with no live-source claim is an independent snapshot and
        // remains readable; it must not be broken by the weak-evidence gate.
        let snapshot = ObservedHandle::wrap(Arc::new(ModeHandle {
            uri: ResourceUri::parse("memory://ephemeral/doc").unwrap(),
            mode: Mode::UnsupportedSnapshot,
        }));
        assert!(snapshot.open_reader().is_ok());
        assert!(snapshot.open_seekable_reader().is_ok());
    }
    #[test]
    fn blocked_source_reason_is_allow_listed() {
        for reason in BLOCKED_SOURCE_REASONS {
            let err = AppError::resource_status_error(reason, true);
            assert_eq!(blocked_source_reason(&err), Some(reason));
            assert!(is_blocked_source_error(&err));
        }
        for reason in ["io_error", "cancelled", "plugin_worker_crashed"] {
            let err = AppError::resource_status_error(reason, true);
            assert_eq!(blocked_source_reason(&err), None);
            assert!(!is_blocked_source_error(&err));
            assert_eq!(exposed_asset_error(&err), None);
        }
        for (reason, status) in [
            ("source_changed", 409),
            ("pdf_copy_restricted", 403),
            ("pdf_region_over_budget", 413),
            ("pdf_region_invalid_params", 400),
        ] {
            let err = AppError::resource_status_error(reason, true);
            assert_eq!(exposed_asset_error(&err), Some((reason, status)));
        }
    }
}
