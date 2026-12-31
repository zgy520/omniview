pub mod anchor;
pub mod collation;
pub mod document;
pub mod domain_event;
pub mod domain_service;
pub mod editor;
pub mod error;
pub mod event;
pub mod hlc;
pub mod host;
pub mod note_doc;
pub mod notes;
pub mod plugin_port;
pub mod resource_status;
pub mod scheduler;
pub mod storage_port;
pub mod uri;

pub use anchor::AnchorCoordinate;
pub use collation::{
    CollationKind, CollationService, FallbackCollator, ResolvedCollator, TextCollator,
};
pub use document::{
    is_plain_child_name, validate_entry_name, AdSlotConfig, AssetHeadPayload, AssetPayload,
    AssetProvider, AssetRangeOutcome, AssetRangePayload, BookmarkPreview, ByteRangeSpec,
    ConflictPolicy, DirChild, DirChildAttrs, DirScan, DocumentCapabilities, DocumentMetadata,
    DocumentProvider, DocumentSession, EditableDocument, EntitlementStatus, EntitlementTier,
    ExportableDocument, FileOpOutcome, FileOpProgress, InvokeContext, LiveResourceStat,
    MemoryPressure, OpenRequest, OutlineNode, PluginResolver, ProviderInvokeContext, ReadSeek,
    ResourceHandle, ResourceKind, TextChunk, VfsAccessor, VfsEntry, VfsFileOps, VfsProvider,
    VfsWriter,
};
pub use domain_event::{DomainEvent, DomainEventSubscriber, ResourceMutationKind};
pub use domain_service::{DomainInvokeContext, DomainService};
pub use editor::{
    EditorCloseDraftArgs, EditorConfigKind, EditorCreateDraftArgs, EditorDiagnostic,
    EditorDiagnosticSeverity, EditorDiffRow, EditorDiffRowKind, EditorDiffWithDiskArgs,
    EditorDiffWithDiskResult, EditorDiscardRecoveryArgs, EditorEncoding, EditorFormatJsonArgs,
    EditorFormatJsonResult, EditorFsPort, EditorLineEnding, EditorOpenFileArgs, EditorRecoveryItem,
    EditorRecoveryWriteArgs, EditorRenderMarkdownArgs, EditorRenderMarkdownResult, EditorSaveArgs,
    EditorSaveAsArgs, EditorSavePastedImageResult, EditorSaveResult, EditorSaveStatus,
    EditorSessionSnapshot, EditorStatSnapshot, EditorValidateConfigArgs,
    EditorValidateConfigResult, TextEditorPort, EDITOR_DIFF_WITH_DISK_COMMAND,
    EDITOR_LIST_RECOVERIES_COMMAND, MAX_LIGHTWEIGHT_EDIT_BYTES,
};
pub use error::{AppError, ErrorCode};
pub use event::{CancelHandle, CancelToken, EngineEvent, EventSink};
pub use hlc::{HlcClock, HlcTimestamp};
pub use host::{
    new_device_id, FormFactor, KnownLocation, KnownLocationKind, PlatformHost, PlatformKind,
    PluginPolicy, RenderPixelBuffer, TrashOutcome, VolumeInfo,
};
pub use note_doc::{
    note_attachment_ids, note_inline_text, note_links, note_text, remap_note_attachments,
};
pub use notes::{
    CanvasAttachmentDto, CanvasBlockDto, CanvasEdgeDto, CanvasViewport, ErasedTrash,
    NotePageSnapshot, NotePageSummary, NoteSectionSummary, NotebookSummary, NotesAppendBlockResult,
    NotesAppendDocRefArgs, NotesAttachmentMode, NotesCasPort, NotesCheckSourcesArgs,
    NotesCreateNotebookArgs, NotesCreatePageArgs, NotesCreateSectionArgs, NotesDeleteNotebookArgs,
    NotesDeletePageArgs, NotesDeleteSectionArgs, NotesDeleteVersions, NotesDuplicatePageArgs,
    NotesEmptyTrashResult, NotesEnsureDefaultPageArgs, NotesExportMarkdownArgs,
    NotesExportOvnoteArgs, NotesExportResult, NotesExportScope, NotesImportOvnoteArgs,
    NotesImportResult, NotesIngestAttachmentResult, NotesIngestFileUriArgs,
    NotesListReferencesArgs, NotesLoadPageArgs, NotesMovePageArgs, NotesMoveSectionArgs, NotesPort,
    NotesProbeFileResult, NotesProbeFileUriArgs, NotesReference, NotesRegisterLinkedAttachmentArgs,
    NotesRelinkResult, NotesRelinkScope, NotesRelinkSourceArgs, NotesRenameNotebookArgs,
    NotesRenamePageArgs, NotesRenameSectionArgs, NotesReorderPagesArgs, NotesReorderSectionsArgs,
    NotesRestoreNotebookArgs, NotesRestorePageArgs, NotesRestoreSectionArgs,
    NotesSavePagePatchArgs, NotesSearchHit, NotesSearchNotebookArgs, NotesSourceState,
    NotesStoragePort, NotesTrashItem, NotesTrashItemKind, NotesTrashSnapshot, NotesTreeSnapshot,
    RelinkedSource, MAX_CANVAS_MANAGED_ATTACHMENT_BYTES, MAX_CANVAS_PAYLOAD_BYTES,
    MAX_NOTE_TITLE_CHARS, NOTES_APPEND_DOC_REF_COMMAND, NOTES_CHECK_SOURCES_COMMAND,
    NOTES_CREATE_NOTEBOOK_COMMAND, NOTES_CREATE_PAGE_COMMAND, NOTES_CREATE_SECTION_COMMAND,
    NOTES_DELETE_NOTEBOOK_COMMAND, NOTES_DELETE_PAGE_COMMAND, NOTES_DELETE_SECTION_COMMAND,
    NOTES_DUPLICATE_PAGE_COMMAND, NOTES_EMPTY_TRASH_COMMAND, NOTES_ENSURE_DEFAULT_PAGE_COMMAND,
    NOTES_EXPORT_MARKDOWN_DIR_COMMAND, NOTES_EXPORT_OVNOTE_COMMAND, NOTES_IMPORT_OVNOTE_COMMAND,
    NOTES_INGEST_FILE_URI_COMMAND, NOTES_LIST_REFERENCES_COMMAND, NOTES_LIST_TRASH_COMMAND,
    NOTES_LIST_TREE_COMMAND, NOTES_LOAD_PAGE_COMMAND, NOTES_MOVE_PAGE_COMMAND,
    NOTES_MOVE_SECTION_COMMAND, NOTES_PROBE_FILE_URI_COMMAND,
    NOTES_REGISTER_LINKED_ATTACHMENT_COMMAND, NOTES_RELINK_SOURCE_COMMAND,
    NOTES_RENAME_NOTEBOOK_COMMAND, NOTES_RENAME_PAGE_COMMAND, NOTES_RENAME_SECTION_COMMAND,
    NOTES_REORDER_PAGES_COMMAND, NOTES_REORDER_SECTIONS_COMMAND, NOTES_RESTORE_NOTEBOOK_COMMAND,
    NOTES_RESTORE_PAGE_COMMAND, NOTES_RESTORE_SECTION_COMMAND, NOTES_SAVE_PAGE_PATCH_COMMAND,
    NOTES_SEARCH_NOTEBOOK_COMMAND,
};
pub use plugin_port::{IsolationMode, PluginHostPort, PluginStatus};
pub use resource_status::{
    blocked_source_reason, exposed_asset_error, is_blocked_source_error, nanos_to_safe_unix_ms,
    observation_is_live, observation_is_unsupported_snapshot, observations_have_strong_binding,
    to_safe_size, verify_observation_matches_baseline, ObjectIdentity, ObservationScope,
    ObservedHandle, ResourceAvailability, ResourceChange, ResourceObservation, ResourceStatus,
    ResourceStatusCapabilities, SourceRevision, BLOCKED_SOURCE_REASONS, JS_MAX_SAFE_INTEGER,
};
pub use scheduler::{SubmitError, WorkBudgetStats, WorkPriority, WorkScheduler, MAX_QUEUED_JOBS};
pub use storage_port::{
    BookmarkIntent, BookmarkOutcome, BookmarkRecord, HistoryChange, OpenedFileRecord,
    PreferenceScope, ReadingOrder, RecentFileSummary, ReplacedContent, StoragePort,
};
pub use uri::{
    normalize_uri_for_compare, relocate_uri, relocate_uri_str, uri_matches_target, ResourceUri,
};
