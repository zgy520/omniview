use crate::{
    AppError, AssetHeadPayload, AssetPayload, AssetRangeOutcome, ByteRangeSpec, ResourceUri,
};
use serde::{Deserialize, Serialize};

pub const MAX_NOTE_TITLE_CHARS: usize = 256;
pub const MAX_CANVAS_PAYLOAD_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_CANVAS_MANAGED_ATTACHMENT_BYTES: usize = 64 * 1024 * 1024;
pub const NOTES_LIST_TREE_COMMAND: &str = "notes_list_tree";
pub const NOTES_ENSURE_DEFAULT_PAGE_COMMAND: &str = "notes_ensure_default_page";
pub const NOTES_CREATE_NOTEBOOK_COMMAND: &str = "notes_create_notebook";
pub const NOTES_RENAME_NOTEBOOK_COMMAND: &str = "notes_rename_notebook";
pub const NOTES_DELETE_NOTEBOOK_COMMAND: &str = "notes_delete_notebook";
pub const NOTES_CREATE_SECTION_COMMAND: &str = "notes_create_section";
pub const NOTES_RENAME_SECTION_COMMAND: &str = "notes_rename_section";
pub const NOTES_DELETE_SECTION_COMMAND: &str = "notes_delete_section";
pub const NOTES_REORDER_SECTIONS_COMMAND: &str = "notes_reorder_sections";
pub const NOTES_MOVE_SECTION_COMMAND: &str = "notes_move_section";
pub const NOTES_CREATE_PAGE_COMMAND: &str = "notes_create_page";
pub const NOTES_RENAME_PAGE_COMMAND: &str = "notes_rename_page";
pub const NOTES_DELETE_PAGE_COMMAND: &str = "notes_delete_page";
pub const NOTES_REORDER_PAGES_COMMAND: &str = "notes_reorder_pages";
pub const NOTES_MOVE_PAGE_COMMAND: &str = "notes_move_page";
pub const NOTES_DUPLICATE_PAGE_COMMAND: &str = "notes_duplicate_page";
pub const NOTES_LIST_TRASH_COMMAND: &str = "notes_list_trash";
pub const NOTES_EMPTY_TRASH_COMMAND: &str = "notes_empty_trash";
pub const NOTES_RESTORE_NOTEBOOK_COMMAND: &str = "notes_restore_notebook";
pub const NOTES_RESTORE_SECTION_COMMAND: &str = "notes_restore_section";
pub const NOTES_RESTORE_PAGE_COMMAND: &str = "notes_restore_page";
pub const NOTES_SEARCH_NOTEBOOK_COMMAND: &str = "notes_search_notebook";
pub const NOTES_LIST_REFERENCES_COMMAND: &str = "notes_list_references";
pub const NOTES_CHECK_SOURCES_COMMAND: &str = "notes_check_sources";
pub const NOTES_RELINK_SOURCE_COMMAND: &str = "notes_relink_source";
pub const NOTES_LOAD_PAGE_COMMAND: &str = "notes_load_page";
pub const NOTES_SAVE_PAGE_PATCH_COMMAND: &str = "notes_save_page_patch";
pub const NOTES_APPEND_DOC_REF_COMMAND: &str = "notes_append_doc_ref";
pub const NOTES_REGISTER_LINKED_ATTACHMENT_COMMAND: &str = "notes_register_linked_attachment";
pub const NOTES_PROBE_FILE_URI_COMMAND: &str = "notes_probe_file_uri";
pub const NOTES_INGEST_FILE_URI_COMMAND: &str = "notes_ingest_file_uri";
pub const NOTES_EXPORT_OVNOTE_COMMAND: &str = "notes_export_ovnote";
pub const NOTES_IMPORT_OVNOTE_COMMAND: &str = "notes_import_ovnote";
pub const NOTES_EXPORT_MARKDOWN_DIR_COMMAND: &str = "notes_export_markdown_dir";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesImportOvnoteArgs {
    pub input_uri: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotesImportResult {
    pub notebook_id: String,
    pub first_page_id: Option<String>,
    pub pages_imported: u32,
    pub blocks_imported: u32,
    pub managed_assets_imported: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum NotesExportScope {
    Page,
    Notebook,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesExportOvnoteArgs {
    pub scope: NotesExportScope,
    pub target_id: String,
    pub output_uri: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesExportMarkdownArgs {
    pub scope: NotesExportScope,
    pub target_id: String,
    pub output_dir_uri: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotesExportResult {
    pub output_uri: String,
    pub pages_exported: u32,
    pub blocks_exported: u32,
    pub managed_assets_exported: u32,
    pub linked_assets_referenced: u32,
    /// Attachments the notes refer to that could not be included, such as a lost file.
    pub missing_assets: u32,
    pub bytes_written: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum NotesAttachmentMode {
    Managed,
    Linked,
}

impl NotesAttachmentMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Managed => "managed",
            Self::Linked => "linked",
        }
    }

    pub fn from_db(raw: &str) -> Result<Self, AppError> {
        match raw {
            "managed" => Ok(Self::Managed),
            "linked" => Ok(Self::Linked),
            _ => Err(AppError::internal(format!(
                "invalid notes attachment mode: {raw}"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct CanvasViewport {
    pub x: f64,
    pub y: f64,
    pub zoom: f64,
}

impl Default for CanvasViewport {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            zoom: 1.0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotebookSummary {
    pub id: String,
    pub title: String,
    pub sort_order: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NoteSectionSummary {
    pub id: String,
    pub notebook_id: String,
    pub title: String,
    pub sort_order: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotePageSummary {
    pub id: String,
    pub section_id: String,
    pub title: String,
    pub sort_order: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotesTreeSnapshot {
    pub notebooks: Vec<NotebookSummary>,
    pub sections: Vec<NoteSectionSummary>,
    pub pages: Vec<NotePageSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct CanvasBlockDto {
    pub id: String,
    pub page_id: String,
    pub block_type: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub z_index: i64,
    pub payload_json: String,
    #[serde(default)]
    pub attachment_ids: Vec<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub file_id: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub canonical_key: Option<String>,
    pub source_uri: Option<String>,
    pub anchor_json: Option<String>,
    #[serde(default)]
    pub source_missing: bool,
    pub fallback_text: Option<String>,
    pub schema_version: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct CanvasEdgeDto {
    pub id: String,
    pub page_id: String,
    pub from_block_id: String,
    pub to_block_id: String,
    pub from_port: String,
    pub to_port: String,
    pub style_json: String,
    pub label: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct CanvasAttachmentDto {
    pub id: String,
    pub blake3_hash: String,
    pub mime: String,
    pub size_bytes: i64,
    pub storage_mode: NotesAttachmentMode,
    pub local_uri: Option<String>,
    pub ref_count: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotePageSnapshot {
    pub page: NotePageSummary,
    pub viewport: CanvasViewport,
    pub blocks: Vec<CanvasBlockDto>,
    pub edges: Vec<CanvasEdgeDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesEnsureDefaultPageArgs {
    pub default_notebook_title: String,
    pub default_section_title: String,
    pub default_page_title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesCreateNotebookArgs {
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesRenameNotebookArgs {
    pub notebook_id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesDeleteNotebookArgs {
    pub notebook_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesCreateSectionArgs {
    pub notebook_id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesRenameSectionArgs {
    pub section_id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesDeleteSectionArgs {
    pub section_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesCreatePageArgs {
    pub section_id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesRenamePageArgs {
    pub page_id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesDeletePageArgs {
    pub page_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesReorderSectionsArgs {
    pub notebook_id: String,
    pub ordered_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesMoveSectionArgs {
    pub section_id: String,
    pub target_notebook_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesReorderPagesArgs {
    pub section_id: String,
    pub ordered_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesMovePageArgs {
    pub page_id: String,
    pub target_section_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesDuplicatePageArgs {
    pub page_id: String,
    pub new_title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesRestoreNotebookArgs {
    pub notebook_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesRestoreSectionArgs {
    pub section_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesRestorePageArgs {
    pub page_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum NotesTrashItemKind {
    Notebook,
    Section,
    Page,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotesTrashItem {
    pub kind: NotesTrashItemKind,
    pub id: String,
    pub title: String,
    pub parent_title: Option<String>,
    pub deleted_at_hlc: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotesTrashSnapshot {
    pub items: Vec<NotesTrashItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotesEmptyTrashResult {
    /// Notebooks, sections and pages erased, counting everything inside a deleted parent.
    pub items_erased: u32,
    pub files_removed: u32,
}

/// What storage reports after erasing the trash.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ErasedTrash {
    pub items: u32,
    /// Attachments only erased pages used, including any whose file an earlier attempt left.
    pub attachment_ids: std::collections::BTreeSet<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesSearchNotebookArgs {
    /// Every notebook when absent.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub notebook_id: Option<String>,
    pub query: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotesSearchHit {
    pub notebook_id: String,
    pub notebook_title: String,
    pub page_id: String,
    pub section_id: String,
    pub section_title: String,
    pub page_title: String,
    pub block_id: Option<String>,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesListReferencesArgs {
    pub uri: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub file_id: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub canonical_key: Option<String>,
}

/// A card that quotes or links a file, with where to find it (ADR-027).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotesReference {
    pub notebook_title: String,
    pub section_title: String,
    pub page_id: String,
    pub page_title: String,
    pub block_id: String,
    pub block_type: String,
    pub snippet: String,
    pub anchor_json: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesCheckSourcesArgs {
    pub page_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum NotesRelinkScope {
    Block,
    All,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesRelinkSourceArgs {
    pub old_uri: String,
    pub new_uri: String,
    pub scope: NotesRelinkScope,
    /// Required for the `block` scope.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub block_id: Option<String>,
    /// The user accepted a file whose content is not what was quoted.
    #[serde(default)]
    pub accept_different: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotesRelinkResult {
    /// The content differs from what was quoted. Nothing was changed.
    pub content_differs: bool,
    pub pages: u32,
    pub blocks: u32,
}

/// Whether a source can be read now. Only `Missing` is evidence that the file is gone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotesSourceState {
    Present,
    Missing,
    /// Offline drive or share, no permission, or a provider that cannot tell.
    Unknown,
}

/// What storage reports after pointing cards at another file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RelinkedSource {
    pub page_ids: Vec<String>,
    pub blocks: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesLoadPageArgs {
    pub page_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesDeleteVersions {
    pub blocks: std::collections::BTreeMap<String, i64>,
    pub edges: std::collections::BTreeMap<String, i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesSavePagePatchArgs {
    pub page_id: String,
    pub viewport: Option<CanvasViewport>,
    pub upsert_blocks: Vec<CanvasBlockDto>,
    pub delete_block_ids: Vec<String>,
    pub upsert_edges: Vec<CanvasEdgeDto>,
    pub delete_edge_ids: Vec<String>,
    /// Last observed updated_at for every deleted block and edge, including cascades.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub expected_deletes: Option<NotesDeleteVersions>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub source_view_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesAppendDocRefArgs {
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub page_id: Option<String>,
    pub default_notebook_title: String,
    pub default_section_title: String,
    pub default_page_title: String,
    pub title: String,
    pub source_uri: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub viewer_kind: Option<String>,
    pub excerpt: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub line_hint: Option<u64>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub file_id: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub canonical_key: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub anchor: Option<crate::AnchorCoordinate>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotesAppendBlockResult {
    pub page_id: String,
    pub block: CanvasBlockDto,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesRegisterLinkedAttachmentArgs {
    pub page_id: String,
    pub uri: String,
    pub mime: String,
    pub size_bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesProbeFileUriArgs {
    pub uri: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotesProbeFileResult {
    pub uri: String,
    pub title: String,
    pub mime: String,
    pub size_bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NotesIngestFileUriArgs {
    pub page_id: String,
    pub uri: String,
    pub mode: NotesAttachmentMode,
    pub mime: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct NotesIngestAttachmentResult {
    pub attachment: CanvasAttachmentDto,
    pub asset_url: String,
}

/// Sync-ready metadata persistence port implemented by `omniview-storage`.
/// All deletions MUST be HLC tombstones (`deleted_at_hlc = ?`), never physical `DELETE`.
pub trait NotesStoragePort: Send + Sync {
    fn list_tree(&self) -> Result<NotesTreeSnapshot, AppError>;
    fn page_exists(&self, page_id: &str) -> Result<bool, AppError>;
    fn create_notebook(
        &self,
        id: &str,
        title: &str,
        device_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NotebookSummary, AppError>;
    fn rename_notebook(
        &self,
        notebook_id: &str,
        title: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NotebookSummary, AppError>;
    fn soft_delete_notebook(
        &self,
        notebook_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<(), AppError>;
    fn create_section(
        &self,
        id: &str,
        notebook_id: &str,
        title: &str,
        device_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NoteSectionSummary, AppError>;
    fn rename_section(
        &self,
        section_id: &str,
        title: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NoteSectionSummary, AppError>;
    fn soft_delete_section(
        &self,
        section_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<(), AppError>;
    fn create_page(
        &self,
        id: &str,
        section_id: &str,
        title: &str,
        device_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NotePageSummary, AppError>;
    fn rename_page(
        &self,
        page_id: &str,
        title: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NotePageSummary, AppError>;
    fn soft_delete_page(&self, page_id: &str, hlc_ts: &str, now_ms: i64) -> Result<(), AppError>;
    fn reorder_sections(
        &self,
        _notebook_id: &str,
        _ordered_ids: &[String],
        _hlc_ts: &str,
        _now_ms: i64,
    ) -> Result<(), AppError> {
        Err(AppError::unsupported_operation("notes_reorder_sections"))
    }
    fn move_section(
        &self,
        _section_id: &str,
        _target_notebook_id: &str,
        _hlc_ts: &str,
        _now_ms: i64,
    ) -> Result<NoteSectionSummary, AppError> {
        Err(AppError::unsupported_operation("notes_move_section"))
    }
    fn reorder_pages(
        &self,
        _section_id: &str,
        _ordered_ids: &[String],
        _hlc_ts: &str,
        _now_ms: i64,
    ) -> Result<(), AppError> {
        Err(AppError::unsupported_operation("notes_reorder_pages"))
    }
    fn move_page(
        &self,
        _page_id: &str,
        _target_section_id: &str,
        _hlc_ts: &str,
        _now_ms: i64,
    ) -> Result<NotePageSummary, AppError> {
        Err(AppError::unsupported_operation("notes_move_page"))
    }
    fn duplicate_page(
        &self,
        _source_page_id: &str,
        _new_page_id: &str,
        _new_title: &str,
        _device_id: &str,
        _hlc_ts: &str,
        _now_ms: i64,
    ) -> Result<NotePageSnapshot, AppError> {
        Err(AppError::unsupported_operation("notes_duplicate_page"))
    }
    fn list_trash(&self) -> Result<NotesTrashSnapshot, AppError> {
        Ok(NotesTrashSnapshot { items: Vec::new() })
    }
    fn restore_notebook(
        &self,
        _notebook_id: &str,
        _hlc_ts: &str,
        _now_ms: i64,
    ) -> Result<Vec<(String, String)>, AppError> {
        Err(AppError::unsupported_operation("notes_restore_notebook"))
    }
    fn restore_section(
        &self,
        _section_id: &str,
        _hlc_ts: &str,
        _now_ms: i64,
    ) -> Result<Vec<(String, String)>, AppError> {
        Err(AppError::unsupported_operation("notes_restore_section"))
    }
    fn restore_page(
        &self,
        _page_id: &str,
        _hlc_ts: &str,
        _now_ms: i64,
    ) -> Result<Vec<(String, String)>, AppError> {
        Err(AppError::unsupported_operation("notes_restore_page"))
    }
    /// Irreversibly erases the content of everything in the trash. Tombstones stay, so that a
    /// device that was offline cannot bring the items back.
    fn empty_trash(&self, _hlc_ts: &str, _now_ms: i64) -> Result<ErasedTrash, AppError> {
        Err(AppError::unsupported_operation("notes_empty_trash"))
    }
    fn set_block_source_missing(
        &self,
        _block_id: &str,
        _device_id: &str,
        _missing: bool,
        _now_ms: i64,
    ) -> Result<(), AppError> {
        Ok(())
    }
    fn search_notebook(
        &self,
        _notebook_id: Option<&str>,
        _query: &str,
        _limit: usize,
    ) -> Result<Vec<NotesSearchHit>, AppError> {
        Ok(Vec::new())
    }
    /// Cards outside the trash that point to the address or to the same content.
    fn list_references(
        &self,
        _args: &NotesListReferencesArgs,
        _limit: usize,
    ) -> Result<Vec<NotesReference>, AppError> {
        Ok(Vec::new())
    }
    /// Known content keys of what the cards at `uri` quoted, limited to one card if given.
    fn quoted_content_keys(
        &self,
        _uri: &str,
        _block_id: Option<&str>,
    ) -> Result<Vec<String>, AppError> {
        Ok(Vec::new())
    }
    /// Points the cards at `old_uri`, or only the given one, to `new_uri`. Quotes, positions
    /// and the content key of what was quoted stay as they are. When `linked_meta` is given
    /// (`(mime, size_bytes, blake3_hash)`), relinked `linked` attachments refresh their metadata.
    #[allow(clippy::too_many_arguments)]
    fn relink_source(
        &self,
        _device_id: &str,
        _old_uri: &str,
        _new_uri: &str,
        _block_id: Option<&str>,
        _linked_meta: Option<(&str, i64, &str)>,
        _hlc_ts: &str,
        _now_ms: i64,
    ) -> Result<RelinkedSource, AppError> {
        Err(AppError::unsupported_operation("notes_relink_source"))
    }
    fn load_page(&self, page_id: &str, device_id: &str) -> Result<NotePageSnapshot, AppError>;
    fn apply_page_patch(
        &self,
        patch: &NotesSavePagePatchArgs,
        device_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<(), AppError>;
    fn get_attachment(&self, att_id: &str) -> Result<Option<CanvasAttachmentDto>, AppError>;
    fn page_references_attachment(&self, _page_id: &str, _att_id: &str) -> Result<bool, AppError> {
        Ok(true)
    }
    fn find_attachment_by_hash(
        &self,
        blake3_hash: &str,
        mode: NotesAttachmentMode,
    ) -> Result<Option<CanvasAttachmentDto>, AppError>;
    fn insert_attachment(
        &self,
        att: &CanvasAttachmentDto,
        device_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<(), AppError>;
    fn increment_attachment_ref(&self, att_id: &str, hlc_ts: &str) -> Result<i64, AppError>;
    /// Managed attachments still in use, including by pages that can be restored from the trash.
    fn list_live_managed_attachments(&self) -> Result<Vec<CanvasAttachmentDto>, AppError> {
        Ok(Vec::new())
    }
    /// Managed attachments nothing uses any more. Never contains one a trashed page still needs.
    fn list_orphan_managed_attachments(&self) -> Result<Vec<CanvasAttachmentDto>, AppError>;
    /// Marks managed attachments created before `created_before_ms` that were never linked to
    /// any block (e.g., abandoned pre-save drafts from a prior session) as soft-deleted so GC
    /// can reclaim their CAS files.
    fn reap_abandoned_managed_attachments(
        &self,
        _created_before_ms: i64,
        _hlc_ts: &str,
    ) -> Result<usize, AppError> {
        Ok(0)
    }
    fn relocate_uris(
        &self,
        device_id: &str,
        old_uri: &str,
        new_uri: &str,
        is_dir: bool,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<Vec<String>, AppError>;
    fn mark_uri_missing(
        &self,
        device_id: &str,
        uri: &str,
        is_dir: bool,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<Vec<String>, AppError>;
}

/// External Content-Addressed Storage (CAS) & local media streaming port injected from the kernel.
pub trait NotesCasPort: Send + Sync {
    /// Publish a new export without replacing an existing file. Conflicts return write_conflict.
    fn create_atomic(&self, uri: &ResourceUri, bytes: &[u8]) -> Result<(), AppError>;
    fn write_atomic(&self, uri: &ResourceUri, bytes: &[u8]) -> Result<(), AppError>;
    fn ensure_dir(&self, uri: &ResourceUri) -> Result<(), AppError>;
    fn exists(&self, uri: &ResourceUri) -> Result<bool, AppError>;
    fn stat_size(&self, uri: &ResourceUri) -> Result<u64, AppError>;
    fn read_full(&self, uri: &ResourceUri, max_bytes: usize) -> Result<Vec<u8>, AppError>;
    fn read_range(
        &self,
        uri: &ResourceUri,
        spec: ByteRangeSpec,
    ) -> Result<AssetRangeOutcome, AppError>;
    fn delete_file(&self, uri: &ResourceUri) -> Result<(), AppError>;
    /// One state per address, in order. May be slow for network addresses.
    fn source_states(&self, uris: &[ResourceUri]) -> Vec<NotesSourceState> {
        vec![NotesSourceState::Unknown; uris.len()]
    }
    /// Canonical address of an existing file. Fails for a folder.
    fn resolve_file(&self, _uri: &ResourceUri) -> Result<ResourceUri, AppError> {
        Err(AppError::unsupported_operation("notes_resolve_file"))
    }
    /// Content key (`blake3:<hex>`) of a file, read in chunks.
    fn content_key(&self, _uri: &ResourceUri) -> Result<String, AppError> {
        Err(AppError::unsupported_operation("notes_content_key"))
    }
}

/// Headless domain port implemented by `crates/omniview-notes` and wired in `omniview-wiring`.
pub trait NotesPort: Send + Sync {
    fn list_tree(&self) -> Result<NotesTreeSnapshot, AppError>;
    fn ensure_default_page(
        &self,
        args: NotesEnsureDefaultPageArgs,
    ) -> Result<NotePageSnapshot, AppError>;
    fn create_notebook(&self, args: NotesCreateNotebookArgs) -> Result<NotebookSummary, AppError>;
    fn rename_notebook(&self, args: NotesRenameNotebookArgs) -> Result<NotebookSummary, AppError>;
    fn delete_notebook(&self, args: NotesDeleteNotebookArgs) -> Result<(), AppError>;
    fn create_section(&self, args: NotesCreateSectionArgs) -> Result<NoteSectionSummary, AppError>;
    fn rename_section(&self, args: NotesRenameSectionArgs) -> Result<NoteSectionSummary, AppError>;
    fn delete_section(&self, args: NotesDeleteSectionArgs) -> Result<(), AppError>;
    fn create_page(&self, args: NotesCreatePageArgs) -> Result<NotePageSummary, AppError>;
    fn rename_page(&self, args: NotesRenamePageArgs) -> Result<NotePageSummary, AppError>;
    fn delete_page(&self, args: NotesDeletePageArgs) -> Result<(), AppError>;
    fn reorder_sections(&self, _args: NotesReorderSectionsArgs) -> Result<(), AppError> {
        Err(AppError::unsupported_operation("notes_reorder_sections"))
    }
    fn move_section(&self, _args: NotesMoveSectionArgs) -> Result<NoteSectionSummary, AppError> {
        Err(AppError::unsupported_operation("notes_move_section"))
    }
    fn reorder_pages(&self, _args: NotesReorderPagesArgs) -> Result<(), AppError> {
        Err(AppError::unsupported_operation("notes_reorder_pages"))
    }
    fn move_page(&self, _args: NotesMovePageArgs) -> Result<NotePageSummary, AppError> {
        Err(AppError::unsupported_operation("notes_move_page"))
    }
    fn duplicate_page(&self, _args: NotesDuplicatePageArgs) -> Result<NotePageSnapshot, AppError> {
        Err(AppError::unsupported_operation("notes_duplicate_page"))
    }
    fn list_trash(&self) -> Result<NotesTrashSnapshot, AppError> {
        Ok(NotesTrashSnapshot { items: Vec::new() })
    }
    fn restore_notebook(&self, _args: NotesRestoreNotebookArgs) -> Result<(), AppError> {
        Err(AppError::unsupported_operation("notes_restore_notebook"))
    }
    fn restore_section(&self, _args: NotesRestoreSectionArgs) -> Result<(), AppError> {
        Err(AppError::unsupported_operation("notes_restore_section"))
    }
    fn restore_page(&self, _args: NotesRestorePageArgs) -> Result<(), AppError> {
        Err(AppError::unsupported_operation("notes_restore_page"))
    }
    fn empty_trash(&self) -> Result<NotesEmptyTrashResult, AppError> {
        Err(AppError::unsupported_operation("notes_empty_trash"))
    }
    fn search_notebook(
        &self,
        _args: NotesSearchNotebookArgs,
    ) -> Result<Vec<NotesSearchHit>, AppError> {
        Ok(Vec::new())
    }
    fn list_references(
        &self,
        _args: NotesListReferencesArgs,
    ) -> Result<Vec<NotesReference>, AppError> {
        Ok(Vec::new())
    }
    /// Updates which cards of the page have lost their source on this device. Returns how many
    /// changed.
    fn check_sources(&self, _args: NotesCheckSourcesArgs) -> Result<u32, AppError> {
        Ok(0)
    }
    /// The second value lists the pages that changed.
    fn relink_source(
        &self,
        _args: NotesRelinkSourceArgs,
    ) -> Result<(NotesRelinkResult, Vec<String>), AppError> {
        Err(AppError::unsupported_operation("notes_relink_source"))
    }
    fn load_page(&self, args: NotesLoadPageArgs) -> Result<NotePageSnapshot, AppError>;
    fn save_page_patch(&self, args: NotesSavePagePatchArgs) -> Result<(), AppError>;
    fn append_doc_ref(
        &self,
        args: NotesAppendDocRefArgs,
    ) -> Result<NotesAppendBlockResult, AppError>;
    fn append_image_bytes(
        &self,
        page_id: Option<&str>,
        defaults: NotesEnsureDefaultPageArgs,
        mime: &str,
        bytes: &[u8],
        caption: Option<&str>,
    ) -> Result<NotesAppendBlockResult, AppError>;
    fn ingest_managed_attachment(
        &self,
        page_id: &str,
        mime: &str,
        bytes: &[u8],
    ) -> Result<NotesIngestAttachmentResult, AppError>;
    fn register_linked_attachment(
        &self,
        args: NotesRegisterLinkedAttachmentArgs,
    ) -> Result<NotesIngestAttachmentResult, AppError>;
    fn probe_file_uri(&self, args: NotesProbeFileUriArgs)
        -> Result<NotesProbeFileResult, AppError>;
    fn ingest_file_uri(
        &self,
        args: NotesIngestFileUriArgs,
    ) -> Result<NotesIngestAttachmentResult, AppError>;
    fn stat_attachment_asset(
        &self,
        page_id: &str,
        att_id: &str,
    ) -> Result<AssetHeadPayload, AppError>;
    fn read_attachment_asset(&self, page_id: &str, att_id: &str) -> Result<AssetPayload, AppError>;
    fn read_attachment_range(
        &self,
        page_id: &str,
        att_id: &str,
        spec: ByteRangeSpec,
    ) -> Result<AssetRangeOutcome, AppError>;
    fn gc_unreferenced_attachments(&self) -> Result<u64, AppError>;
    fn on_resource_mutated(
        &self,
        kind: crate::ResourceMutationKind,
        old_uri: &ResourceUri,
        target_uri: Option<&ResourceUri>,
        is_dir: bool,
    ) -> Vec<String>;
    fn export_ovnote(&self, args: NotesExportOvnoteArgs) -> Result<NotesExportResult, AppError>;
    fn import_ovnote(&self, _args: NotesImportOvnoteArgs) -> Result<NotesImportResult, AppError> {
        Err(AppError::unsupported_operation("notes_import_ovnote"))
    }
    fn export_markdown_dir(
        &self,
        args: NotesExportMarkdownArgs,
    ) -> Result<NotesExportResult, AppError>;
}
