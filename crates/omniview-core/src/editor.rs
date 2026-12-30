use crate::document::{LiveResourceStat, ResourceHandle, VfsEntry};
use crate::domain_event::ResourceMutationKind;
use crate::error::AppError;
use crate::uri::ResourceUri;
use serde::{Deserialize, Serialize};

/// Hard safety cap for in-memory lightweight text editing (16 MiB).
pub const MAX_LIGHTWEIGHT_EDIT_BYTES: u64 = 16 * 1024 * 1024;
/// Command name for listing pending crash-recovery drafts.
pub const EDITOR_LIST_RECOVERIES_COMMAND: &str = "editor_list_recoveries";
/// Command name for diffing an active editor buffer against its disk file.
pub const EDITOR_DIFF_WITH_DISK_COMMAND: &str = "editor_diff_with_disk";

/// Supported text encodings for round-trip fidelity in lightweight editing (ADR-024).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum EditorEncoding {
    #[default]
    Utf8,
    Utf8Bom,
    Gb18030,
    Utf16Le,
    Utf16Be,
}

/// Supported line-ending conventions preserved across edits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum EditorLineEnding {
    #[default]
    Lf,
    Crlf,
    Cr,
}

/// Lossless IPC snapshot of [`LiveResourceStat`] (`u128` timestamps encoded as decimal strings).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EditorStatSnapshot {
    pub size_bytes: u64,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub modified_unix_nanos: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub created_unix_nanos: Option<String>,
}

impl From<&LiveResourceStat> for EditorStatSnapshot {
    fn from(stat: &LiveResourceStat) -> Self {
        Self {
            size_bytes: stat.size_bytes,
            modified_unix_nanos: stat.modified_unix_nanos.map(|v| v.to_string()),
            created_unix_nanos: stat.created_unix_nanos.map(|v| v.to_string()),
        }
    }
}

impl EditorStatSnapshot {
    pub fn to_live_stat(&self) -> LiveResourceStat {
        LiveResourceStat {
            size_bytes: self.size_bytes,
            modified_unix_nanos: self
                .modified_unix_nanos
                .as_deref()
                .and_then(|s| s.parse::<u128>().ok()),
            created_unix_nanos: self
                .created_unix_nanos
                .as_deref()
                .and_then(|s| s.parse::<u128>().ok()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EditorOpenFileArgs {
    pub uri: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub preferred_encoding: Option<EditorEncoding>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub initial_line: Option<u64>,
}

impl EditorOpenFileArgs {
    pub const COMMAND: &'static str = "editor_open_file";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EditorCreateDraftArgs {
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub title: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub initial_text: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub encoding: Option<EditorEncoding>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub line_ending: Option<EditorLineEnding>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub uri: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub recovery_draft_id: Option<String>,
}

impl EditorCreateDraftArgs {
    pub const COMMAND: &'static str = "editor_create_draft";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EditorSessionSnapshot {
    pub draft_id: String,
    pub uri: Option<String>,
    pub title: String,
    pub content: String,
    pub encoding: EditorEncoding,
    pub line_ending: EditorLineEnding,
    pub baseline: Option<EditorStatSnapshot>,
    pub initial_line: Option<u64>,
    pub size_bytes: u64,
    #[serde(default)]
    pub mixed_line_endings: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EditorSaveArgs {
    pub draft_id: String,
    pub content: String,
    pub encoding: EditorEncoding,
    pub line_ending: EditorLineEnding,
    #[serde(default)]
    pub force_overwrite: bool,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub normalize_line_endings: Option<bool>,
}

impl EditorSaveArgs {
    pub const COMMAND: &'static str = "editor_save";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EditorSaveAsArgs {
    pub draft_id: String,
    pub target_uri: String,
    pub content: String,
    pub encoding: EditorEncoding,
    pub line_ending: EditorLineEnding,
    #[serde(default)]
    pub force_overwrite: bool,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub normalize_line_endings: Option<bool>,
}

impl EditorSaveAsArgs {
    pub const COMMAND: &'static str = "editor_save_as";
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum EditorDiffRowKind {
    Equal,
    Delete,
    Insert,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EditorDiffRow {
    pub kind: EditorDiffRowKind,
    pub left_line: Option<u32>,
    pub right_line: Option<u32>,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum EditorSaveStatus {
    Saved,
    Conflict,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EditorSaveResult {
    pub status: EditorSaveStatus,
    pub uri: String,
    pub title: String,
    pub size_bytes: u64,
    pub baseline: Option<EditorStatSnapshot>,
    pub conflict_diff: Vec<EditorDiffRow>,
    pub conflict_truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EditorDiffWithDiskArgs {
    pub draft_id: String,
    pub content: String,
    pub encoding: EditorEncoding,
    pub line_ending: EditorLineEnding,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub normalize_line_endings: Option<bool>,
}

impl EditorDiffWithDiskArgs {
    pub const COMMAND: &'static str = EDITOR_DIFF_WITH_DISK_COMMAND;
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EditorDiffWithDiskResult {
    pub has_changes: bool,
    pub disk_missing: bool,
    pub rows: Vec<EditorDiffRow>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EditorRecoveryWriteArgs {
    pub draft_id: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub uri: Option<String>,
    pub title: String,
    pub content: String,
    pub encoding: EditorEncoding,
    pub line_ending: EditorLineEnding,
}

impl EditorRecoveryWriteArgs {
    pub const COMMAND: &'static str = "editor_write_recovery";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EditorRecoveryItem {
    pub draft_id: String,
    pub title: String,
    pub updated_at_ms: u64,
    #[serde(default)]
    pub preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EditorDiscardRecoveryArgs {
    pub draft_id: String,
}

impl EditorDiscardRecoveryArgs {
    pub const COMMAND: &'static str = "editor_discard_recovery";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EditorCloseDraftArgs {
    pub draft_id: String,
}

impl EditorCloseDraftArgs {
    pub const COMMAND: &'static str = "editor_close_draft";
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum EditorConfigKind {
    Json,
    Xml,
    Toml,
    Ini,
    Yaml,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum EditorDiagnosticSeverity {
    Error,
    Warning,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EditorDiagnostic {
    pub line: u32,
    pub column: u32,
    pub severity: EditorDiagnosticSeverity,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EditorValidateConfigArgs {
    pub kind: EditorConfigKind,
    pub content: String,
}

impl EditorValidateConfigArgs {
    pub const COMMAND: &'static str = "editor_validate_config";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EditorValidateConfigResult {
    pub valid: bool,
    pub diagnostics: Vec<EditorDiagnostic>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EditorFormatJsonArgs {
    pub content: String,
    #[serde(default)]
    pub minify: bool,
}

impl EditorFormatJsonArgs {
    pub const COMMAND: &'static str = "editor_format_json";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EditorFormatJsonResult {
    pub formatted: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EditorRenderMarkdownArgs {
    pub content: String,
}

impl EditorRenderMarkdownArgs {
    pub const COMMAND: &'static str = "editor_render_markdown_preview";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EditorRenderMarkdownResult {
    pub html: String,
    pub block_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EditorSavePastedImageResult {
    pub uri: String,
    pub relative_path: String,
    pub size_bytes: u64,
}

/// Minimal headless filesystem port injected into `omniview-editor-text` so the
/// editor crate stays strictly decoupled from `omniview-vfs` and platform I/O.
pub trait EditorFsPort: Send + Sync {
    /// Publish complete contents only if the destination is absent, or return write_conflict.
    fn create_atomic(&self, uri: &ResourceUri, bytes: &[u8]) -> Result<LiveResourceStat, AppError>;

    fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError>;
    fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError>;
    fn write_atomic(
        &self,
        uri: &ResourceUri,
        bytes: &[u8],
        expected_stat: Option<&LiveResourceStat>,
    ) -> Result<LiveResourceStat, AppError>;
    fn list_dir(&self, dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError>;
    fn ensure_dir(&self, parent_uri: &ResourceUri, name: &str) -> Result<ResourceUri, AppError>;
    fn delete_file(&self, uri: &ResourceUri) -> Result<(), AppError>;
}

/// Headless lightweight text editor domain port wired into `OmniViewEngine`
/// by the composition root (`omniview-wiring`).
pub trait TextEditorPort: Send + Sync {
    fn open_file(&self, args: EditorOpenFileArgs) -> Result<EditorSessionSnapshot, AppError>;
    fn create_draft(&self, args: EditorCreateDraftArgs) -> Result<EditorSessionSnapshot, AppError>;
    fn save(&self, args: EditorSaveArgs) -> Result<EditorSaveResult, AppError>;
    fn save_as(&self, args: EditorSaveAsArgs) -> Result<EditorSaveResult, AppError>;
    fn diff_with_disk(
        &self,
        _args: EditorDiffWithDiskArgs,
    ) -> Result<EditorDiffWithDiskResult, AppError> {
        Err(AppError::unsupported_operation(
            EDITOR_DIFF_WITH_DISK_COMMAND,
        ))
    }
    fn write_recovery(&self, args: EditorRecoveryWriteArgs) -> Result<(), AppError>;
    fn list_recoveries(&self) -> Result<Vec<EditorRecoveryItem>, AppError>;
    fn discard_recovery(&self, draft_id: &str) -> Result<(), AppError>;
    fn close_draft(&self, draft_id: &str) -> Result<(), AppError>;
    fn on_resource_mutated(
        &self,
        kind: ResourceMutationKind,
        old_uri: &ResourceUri,
        target_uri: Option<&ResourceUri>,
        is_dir: bool,
    );
    fn validate_config(
        &self,
        args: EditorValidateConfigArgs,
    ) -> Result<EditorValidateConfigResult, AppError>;
    fn format_json(&self, args: EditorFormatJsonArgs) -> Result<EditorFormatJsonResult, AppError>;
    fn render_markdown_preview(
        &self,
        args: EditorRenderMarkdownArgs,
    ) -> Result<EditorRenderMarkdownResult, AppError>;
    fn save_pasted_image(
        &self,
        doc_uri: &str,
        bytes: &[u8],
    ) -> Result<EditorSavePastedImageResult, AppError>;
}
