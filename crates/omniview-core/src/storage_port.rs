use crate::{AnchorCoordinate, AppError, ResourceUri};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PreferenceScope {
    DeviceLocal,
    GlobalSync,
}

impl PreferenceScope {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::DeviceLocal => "device_local",
            Self::GlobalSync => "global_sync",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenedFileRecord {
    pub file_id: String,
    pub canonical_key: Option<String>,
    pub last_anchor: Option<AnchorCoordinate>,
    pub zoom_scale: f64,
    pub view_state: Option<serde_json::Value>,
    /// The hashed content this open replaced at the address, while it is still unknown
    /// whether the new content merely continues it (ADR-022).
    #[serde(default)]
    pub replaced: Option<ReplacedContent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplacedContent {
    pub size_bytes: u64,
    pub blake3_hex: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct RecentFileSummary {
    pub file_id: String,
    pub display_name: String,
    pub local_uri: String,
    pub mime_or_ext: String,
    pub file_size: Option<u64>,
    pub last_opened_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BookmarkRecord {
    pub id: String,
    pub file_id: String,
    pub device_id: String,
    pub title: String,
    pub anchor: AnchorCoordinate,
    pub hlc_ts: String,
    pub created_at: i64,
    /// Carried over from earlier content at the same address; position unconfirmed.
    #[serde(default)]
    pub needs_review: bool,
}

/// Ordered only within one device. Neither component is a wall-clock timestamp.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ReadingOrder {
    pub write_epoch: u64,
    pub action_seq: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BookmarkIntent {
    Add {
        anchor: AnchorCoordinate,
        title: String,
    },
    Toggle {
        anchor: AnchorCoordinate,
        title: String,
    },
    Remove {
        id: String,
    },
    Clear,
    /// The user checked a carried bookmark and accepts its position.
    Confirm {
        id: String,
    },
    /// Deletes every bookmark that still needs review, nothing else.
    ClearUnreviewed,
    Update {
        id: String,
        expected_title: String,
        expected_anchor: AnchorCoordinate,
        title: String,
        anchor: AnchorCoordinate,
    },
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BookmarkOutcome {
    Added { id: String },
    Exists { id: String },
    Updated { id: String },
    Removed { id: String },
    Absent,
    Cleared { count: usize },
}

impl ReadingOrder {
    pub fn validate(self) -> Result<(), AppError> {
        let safe = 1..=((1_u64 << 53) - 1);
        if !safe.contains(&self.write_epoch) || !safe.contains(&self.action_seq) {
            return Err(AppError::internal("invalid_reading_order"));
        }
        Ok(())
    }
}

/// A single user decision. The preference and its associated erasure commit together.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HistoryChange {
    ClearAll,
    SetRecording { enabled: bool },
    SetRestore { enabled: bool },
}

/// Hexagonal storage port decoupling `omniview-engine` from concrete SQLite/storage adapters.
pub trait StoragePort: Send + Sync {
    /// `prefix_hash` returns the BLAKE3 of the first n bytes when the content is at hand;
    /// it is only asked when the address held other content before.
    #[allow(clippy::too_many_arguments)]
    fn upsert_opened_file(
        &self,
        device_id: &str,
        allow_binding: bool,
        uri: &ResourceUri,
        fast_fingerprint: &str,
        full_blake3_hex: Option<&str>,
        prefix_hash: &dyn Fn(u64) -> Option<String>,
        file_size: Option<u64>,
        mime_or_ext: &str,
        display_name: &str,
        hlc_ts: &str,
    ) -> Result<OpenedFileRecord, AppError>;

    fn update_full_hash(
        &self,
        file_id: &str,
        blake3_hex: &str,
        hlc_ts: &str,
    ) -> Result<(String, String), AppError>;

    /// `appended_after` is the size of the replaced content once its bytes are proven to
    /// be an unchanged prefix of the new content.
    #[allow(clippy::too_many_arguments)]
    fn reconcile_opened_file_hash(
        &self,
        device_id: &str,
        owns_binding: bool,
        uri: &ResourceUri,
        file_id: &str,
        fast_fingerprint: &str,
        file_size: Option<u64>,
        mime_or_ext: &str,
        display_name: &str,
        blake3_hex: &str,
        appended_after: Option<u64>,
        hlc_ts: &str,
    ) -> Result<(String, String), AppError>;

    fn begin_reading_epoch(&self, device_id: &str) -> Result<u64, AppError>;

    /// Returns the effective identity only if a new snapshot was committed.
    #[allow(clippy::too_many_arguments)]
    fn save_reading_state(
        &self,
        file_id: &str,
        device_id: &str,
        order: ReadingOrder,
        anchor: Option<&AnchorCoordinate>,
        zoom_scale: f64,
        view_state: Option<&serde_json::Value>,
        hlc_ts: &str,
    ) -> Result<Option<String>, AppError>;

    fn get_reading_state(
        &self,
        file_id: &str,
        device_id: &str,
    ) -> Result<Option<(AnchorCoordinate, f64)>, AppError>;

    fn get_reading_view_state(
        &self,
        file_id: &str,
        device_id: &str,
    ) -> Result<Option<serde_json::Value>, AppError>;

    fn list_recent_files(
        &self,
        device_id: &str,
        limit: usize,
    ) -> Result<Vec<RecentFileSummary>, AppError>;

    fn remove_recent_file(&self, device_id: &str, uri: &str) -> Result<(), AppError>;

    fn clear_recent_files(&self, device_id: &str) -> Result<(), AppError>;

    fn apply_history_change(
        &self,
        device_id: &str,
        change: HistoryChange,
        hlc_ts: &str,
    ) -> Result<(), AppError>;

    fn save_workspace(
        &self,
        device_id: &str,
        snapshot: &serde_json::Value,
        hlc_ts: &str,
    ) -> Result<bool, AppError>;

    fn list_bookmarks(&self, file_id: &str) -> Result<Vec<BookmarkRecord>, AppError>;

    fn apply_bookmark_intent(
        &self,
        file_id: &str,
        device_id: &str,
        intent: &BookmarkIntent,
        hlc_ts: &str,
    ) -> Result<BookmarkOutcome, AppError>;

    fn upsert_bookmark(
        &self,
        file_id: &str,
        device_id: &str,
        bookmark_id: Option<&str>,
        title: &str,
        anchor: &AnchorCoordinate,
        hlc_ts: &str,
    ) -> Result<BookmarkRecord, AppError>;

    fn soft_delete_bookmark(
        &self,
        file_id: &str,
        bookmark_id: &str,
        hlc_ts: &str,
    ) -> Result<bool, AppError>;

    fn soft_delete_all_bookmarks(&self, file_id: &str, hlc_ts: &str) -> Result<usize, AppError>;

    fn set_preference(
        &self,
        key: &str,
        scope: PreferenceScope,
        device_id: &str,
        value: &serde_json::Value,
        hlc_ts: &str,
    ) -> Result<(), AppError>;

    fn get_preference(
        &self,
        key: &str,
        device_id: &str,
    ) -> Result<Option<(String, serde_json::Value)>, AppError>;

    /// Relocates device-local URI bindings (single file or directory prefix)
    /// without altering `file_id`, bookmarks, or reading progress (ADR-023).
    fn relocate_device_bindings(
        &self,
        _device_id: &str,
        _from_uri: &ResourceUri,
        _to_uri: &ResourceUri,
        _is_dir: bool,
        _hlc_ts: &str,
    ) -> Result<usize, AppError> {
        Ok(0)
    }
}
