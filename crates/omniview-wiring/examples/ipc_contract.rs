//! Development-only TS export and JSON-lines bridge for IPC contract regression tests.
//! No Tauri dependency: the test transport calls the same argument adapters as the desktop shell.
use insights::extension::{
    BuildExcerptArgs, FilterApplyArgs, JsonInspectChildrenArgs, JsonReadNodeArgs, JsonSearchArgs,
    JumpTimestampArgs, MinimapArgs, ReadFilteredViewportArgs, TimeHistogramArgs,
    FILTER_STATUS_ACTION,
};
use omniview_core::{
    AdSlotConfig, AnchorCoordinate, AppError, CancelToken, DocumentCapabilities, DocumentMetadata,
    EngineEvent, EntitlementStatus, EntitlementTier, ErrorCode, EventSink, FormFactor,
    PlatformHost, PlatformKind, PluginPolicy, PluginStatus, RecentFileSummary,
    ResourceAvailability, ResourceChange, ResourceStatus, ResourceStatusCapabilities, ResourceUri,
    VfsProvider,
};
use omniview_engine::{
    CanvasAttachmentDto, CanvasBlockDto, CanvasEdgeDto, CanvasViewport, DocApplyBookmarkIntentArgs,
    DocBookmarkItem, DocClearBookmarksArgs, DocCloseArgs, DocDeleteBookmarkArgs,
    DocGetIdentityArgs, DocGetResourceStatusArgs, DocIdentity, DocInvokeArgs, DocListBookmarksArgs,
    DocListRecentArgs, DocOpenArgs, DocOpenResponse, DocRemoveRecentArgs, DocSaveReadingStateArgs,
    DocSetActiveArgs, DocUpsertBookmarkArgs, DomainInvokeArgs, EditorCloseDraftArgs,
    EditorConfigKind, EditorCreateDraftArgs, EditorDiagnostic, EditorDiagnosticSeverity,
    EditorDiffRow, EditorDiffRowKind, EditorDiffWithDiskArgs, EditorDiffWithDiskResult,
    EditorDiscardRecoveryArgs, EditorEncoding, EditorFormatJsonArgs, EditorFormatJsonResult,
    EditorLineEnding, EditorOpenFileArgs, EditorRecoveryItem, EditorRecoveryWriteArgs,
    EditorRenderMarkdownArgs, EditorRenderMarkdownResult, EditorSaveArgs, EditorSaveAsArgs,
    EditorSavePastedImageResult, EditorSaveResult, EditorSaveStatus, EditorSessionSnapshot,
    EditorStatSnapshot, EditorValidateConfigArgs, EditorValidateConfigResult,
    EntitlementApplyTokenArgs, ExplorerFilterKind, ExplorerItem, ExplorerLocateResult,
    ExplorerLocations, ExplorerLookupArgs, ExplorerLookupResult, ExplorerRevalidateResult,
    ExplorerSearchCancelArgs, ExplorerSearchHit, ExplorerSearchStartArgs,
    ExplorerSearchStartResult, ExplorerSearchStepArgs, ExplorerSearchStepResult,
    ExplorerSnapshotCloseArgs, ExplorerSnapshotContinueArgs, ExplorerSnapshotLocateArgs,
    ExplorerSnapshotMeta, ExplorerSnapshotOpenArgs, ExplorerSnapshotResolveArgs,
    ExplorerSnapshotRevalidateArgs, ExplorerSnapshotStatus, ExplorerSnapshotWindow,
    ExplorerSnapshotWindowArgs, ExplorerSortKey, ExplorerSortState, FsArchiveStatus,
    FsCompressZipArgs, FsCompressZipResult, FsCreateDirArgs, FsCreateFileArgs, FsDeleteArgs,
    FsDeleteFailure, FsDeleteResult, FsDeleteStatus, FsEntryResult, FsExtractZipArgs,
    FsExtractZipResult, FsRenameArgs, FsTransferArgs, FsTransferConflict, FsTransferConflictPolicy,
    FsTransferFailure, FsTransferItemResult, FsTransferMode, FsTransferResult, FsTransferStatus,
    HistoryApplyArgs, HistoryState, NotePageSnapshot, NotePageSummary, NoteSectionSummary,
    NotebookSummary, NotesAppendBlockResult, NotesAppendDocRefArgs, NotesAttachmentMode,
    NotesCheckSourcesArgs, NotesCreateNotebookArgs, NotesCreatePageArgs, NotesCreateSectionArgs,
    NotesDeleteNotebookArgs, NotesDeletePageArgs, NotesDeleteSectionArgs, NotesDeleteVersions,
    NotesDuplicatePageArgs, NotesEmptyTrashResult, NotesEnsureDefaultPageArgs,
    NotesExportMarkdownArgs, NotesExportOvnoteArgs, NotesExportResult, NotesExportScope,
    NotesImportOvnoteArgs, NotesImportResult, NotesIngestAttachmentResult, NotesIngestFileUriArgs,
    NotesListReferencesArgs, NotesLoadPageArgs, NotesMovePageArgs, NotesMoveSectionArgs,
    NotesProbeFileResult, NotesProbeFileUriArgs, NotesReference, NotesRegisterLinkedAttachmentArgs,
    NotesRelinkResult, NotesRelinkScope, NotesRelinkSourceArgs, NotesRenameNotebookArgs,
    NotesRenamePageArgs, NotesRenameSectionArgs, NotesReorderPagesArgs, NotesReorderSectionsArgs,
    NotesRestoreNotebookArgs, NotesRestorePageArgs, NotesRestoreSectionArgs,
    NotesSavePagePatchArgs, NotesSearchHit, NotesSearchNotebookArgs, NotesTrashItem,
    NotesTrashItemKind, NotesTrashSnapshot, NotesTreeSnapshot, OmniViewEngine, OpenHistory,
    PluginInstallArgs, PluginStatusArgs, PrefsGetArgs, PrefsSetArgs, ProviderInvokeArgs,
    RequestCancelArgs, WorkspaceSaveArgs, AD_SLOT_CONFIG_COMMAND, DOC_BEGIN_READING_EPOCH_COMMAND,
    DOC_CLEAR_RECENT_COMMAND, EDITOR_LIST_RECOVERIES_COMMAND, ENTITLEMENT_CLEAR_TOKEN_COMMAND,
    ENTITLEMENT_STATUS_COMMAND, EXPLORER_LOCATIONS_COMMAND, HISTORY_GET_COMMAND,
    NOTES_APPEND_DOC_REF_COMMAND, NOTES_CHECK_SOURCES_COMMAND, NOTES_CREATE_NOTEBOOK_COMMAND,
    NOTES_CREATE_PAGE_COMMAND, NOTES_CREATE_SECTION_COMMAND, NOTES_DELETE_NOTEBOOK_COMMAND,
    NOTES_DELETE_PAGE_COMMAND, NOTES_DELETE_SECTION_COMMAND, NOTES_DUPLICATE_PAGE_COMMAND,
    NOTES_EMPTY_TRASH_COMMAND, NOTES_ENSURE_DEFAULT_PAGE_COMMAND,
    NOTES_EXPORT_MARKDOWN_DIR_COMMAND, NOTES_EXPORT_OVNOTE_COMMAND, NOTES_IMPORT_OVNOTE_COMMAND,
    NOTES_INGEST_FILE_URI_COMMAND, NOTES_LIST_REFERENCES_COMMAND, NOTES_LIST_TRASH_COMMAND,
    NOTES_LIST_TREE_COMMAND, NOTES_LOAD_PAGE_COMMAND, NOTES_MOVE_PAGE_COMMAND,
    NOTES_MOVE_SECTION_COMMAND, NOTES_PROBE_FILE_URI_COMMAND,
    NOTES_REGISTER_LINKED_ATTACHMENT_COMMAND, NOTES_RELINK_SOURCE_COMMAND,
    NOTES_RENAME_NOTEBOOK_COMMAND, NOTES_RENAME_PAGE_COMMAND, NOTES_RENAME_SECTION_COMMAND,
    NOTES_REORDER_PAGES_COMMAND, NOTES_REORDER_SECTIONS_COMMAND, NOTES_RESTORE_NOTEBOOK_COMMAND,
    NOTES_RESTORE_PAGE_COMMAND, NOTES_RESTORE_SECTION_COMMAND, NOTES_SAVE_PAGE_PATCH_COMMAND,
    NOTES_SEARCH_NOTEBOOK_COMMAND, PDFIUM_PLUGIN_ID,
};
use omniview_ext_text_insights as insights;
use omniview_viewer_epub::{
    EpubBookInfo, EpubChapterMeta, EpubChapterRoot, EpubMediaOverlaySegment,
    EpubMediaOverlayTimeline, EpubResolvedLocation, EpubRootElement, EpubSearchHit,
    EpubSearchResponse, EpubSpineItem, EpubTocItem, EpubViewerSession, ReadChapterArgs,
    ResolveCfiArgs, SearchArgs, GET_BOOK_INFO_ACTION as EPUB_GET_BOOK_INFO_ACTION,
    GET_MEDIA_OVERLAY_ACTION as EPUB_GET_MEDIA_OVERLAY_ACTION,
};
use omniview_viewer_image::{
    ImageDocumentInfo, ImageExifMetadata, ImagePrefetchArgs, ImageSiblingItem, ImageSiblingSort,
    ImageSiblingWindow, ImageSiblingWindowArgs, ImageSiblingWindowKey, ImageViewerProvider,
    ImageViewerSession, GET_INFO_ACTION as IMAGE_GET_INFO_ACTION,
    LIST_SIBLINGS_ACTION as IMAGE_LIST_SIBLINGS_ACTION,
};
use omniview_viewer_office::{
    DocxBlockDescriptor, DocxChunkRenderResult, DocxOutlineItem, DocxPageLayout,
    DocxRenderChunkArgs, GetSlideArgs, OfficeDocumentInfo, OfficeKind, OfficeViewerSession,
    PptxScanTitlesArgs, PptxSearchArgs, PptxSearchHit, PptxSearchResponse, PptxSlideContent,
    PptxSlideSummary, PptxTitleScanResponse, ProjectSheetArgs, ProjectedRangeArgs, SheetCellStyle,
    SheetDataEdgeArgs, SheetDataEdgeResponse, SheetFormulaCell, SheetMergeRange, SheetMeta,
    SheetProjection, SheetRangeArgs, SheetRangeResponse, SheetSearchArgs, SheetSearchHit,
    SheetSearchResponse, DOCX_BLOCKS_ACTION, GET_INFO_ACTION as OFFICE_GET_INFO_ACTION,
};
use omniview_viewer_pdf::{
    PageIndexArgs, PdfAttachmentItem, PdfContentBox, PdfDocumentAnnotationItem, PdfDocumentDetails,
    PdfDocumentInfo, PdfDocumentMetadata, PdfInitialInfo, PdfLinkTarget, PdfOutlineItem,
    PdfPageAnnotation, PdfPageLink, PdfPageMetric, PdfSearchArgs, PdfSearchDetailedArgs,
    PdfSearchMatch, PdfSearchMatchRect, PdfSearchProgress, PdfSearchResponse, PdfSignatureInfo,
    PdfSignatureItem, PdfTextSpan, PdfViewerSession, PrefetchPagesArgs, UnlockArgs,
    GET_DOCUMENT_DETAILS_ACTION as PDF_GET_DOCUMENT_DETAILS_ACTION,
    GET_INFO_ACTION as PDF_GET_INFO_ACTION, GET_INITIAL_INFO_ACTION as PDF_GET_INITIAL_INFO_ACTION,
    GET_SIGNATURES_ACTION, LIST_ALL_ANNOTATIONS_ACTION,
};
use omniview_viewer_text::{
    FilterCombineMode, FindNextArgs, MdAnchorTarget, MdBlockDescriptor, MdChunkRenderResult,
    MdDocumentIndexResponse, MdHeadingIndex, MdIndexArgs, MdRenderChunkArgs, MdSearchArgs,
    MdSearchHit, MdSearchResponse, ReadContextLinesArgs, ReadFullLineArgs, ReadLinesArgs,
    ReadViewportArgs, SetEncodingArgs, TailPollKind, TextDocumentInfo, TextIndexCompleted,
    TextLineSlice, TextSearchArgs, TextSearchCompleted, TextSessionBridge, TextTailPollResponse,
    TextViewerSession, TextViewportResponse, GET_INFO_ACTION, POLL_TAIL_ACTION,
};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::error::Error;
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use ts_rs::{Config, TS};

const HEADER: &str = "// Generated by omniview-wiring ipc_contract. DO NOT EDIT.\n\n";

fn declaration<T: TS>(cfg: &Config) -> String {
    let decl = T::decl(cfg)
        .lines()
        .map(str::trim_end)
        .collect::<Vec<_>>()
        .join("\n");
    format!("export {decl}\n\n")
}

fn action_entry<P: TS, R: TS>(cfg: &Config, name: &str) -> String {
    format!(
        "  {name:?}: {{ request: {}; response: {} }};\n",
        P::name(cfg),
        R::name(cfg)
    )
}

/// The real production adapter determines both sides of the generated action entry.
fn request_action<P: TS, R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(&TextViewerSession, P) -> Result<R, AppError>,
) -> String {
    action_entry::<P, R>(cfg, name)
}

fn pdf_action<P: TS, R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(&PdfViewerSession, P) -> Result<R, AppError>,
) -> String {
    action_entry::<P, R>(cfg, name)
}

fn pdf_action_arc<P: TS, R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(Arc<PdfViewerSession>, P) -> Result<R, AppError>,
) -> String {
    action_entry::<P, R>(cfg, name)
}

fn pdf_action_ctx<P: TS, R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(&PdfViewerSession, P, &omniview_core::InvokeContext<'_>) -> Result<R, AppError>,
) -> String {
    action_entry::<P, R>(cfg, name)
}

fn pdf_action_arc_ctx<P: TS, R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(
        Arc<PdfViewerSession>,
        P,
        &omniview_core::InvokeContext<'_>,
    ) -> Result<R, AppError>,
) -> String {
    action_entry::<P, R>(cfg, name)
}

fn image_action_ctx<P: TS, R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(&ImageViewerSession, P, &omniview_core::InvokeContext<'_>) -> Result<R, AppError>,
) -> String {
    action_entry::<P, R>(cfg, name)
}

fn image_provider_action<P: TS, R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(&ImageViewerProvider, P) -> Result<R, AppError>,
) -> String {
    action_entry::<P, R>(cfg, name)
}

fn office_action<P: TS, R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(&OfficeViewerSession, P) -> Result<R, AppError>,
) -> String {
    action_entry::<P, R>(cfg, name)
}

fn office_action_ctx<P: TS, R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(&OfficeViewerSession, P, &omniview_core::InvokeContext<'_>) -> Result<R, AppError>,
) -> String {
    action_entry::<P, R>(cfg, name)
}

fn epub_action<P: TS, R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(&EpubViewerSession, P) -> Result<R, AppError>,
) -> String {
    action_entry::<P, R>(cfg, name)
}

fn epub_action_ctx<P: TS, R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(&EpubViewerSession, P, &omniview_core::InvokeContext<'_>) -> Result<R, AppError>,
) -> String {
    action_entry::<P, R>(cfg, name)
}

fn insights_action<P: TS, R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(
        &insights::TextInsightsSession,
        &dyn TextSessionBridge,
        P,
        &omniview_core::CancelToken,
    ) -> Result<R, AppError>,
) -> String {
    action_entry::<P, R>(cfg, name)
}

fn core_command<P: TS, R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(&OmniViewEngine, P) -> Result<R, AppError>,
) -> String {
    action_entry::<P, R>(cfg, name)
}

fn core_notification<P: TS, R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(&OmniViewEngine, P) -> R,
) -> String {
    action_entry::<P, R>(cfg, name)
}

fn core_noarg<R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(&OmniViewEngine) -> Result<R, AppError>,
) -> String {
    format!(
        "  {name:?}: {{ request: undefined; response: {} }};\n",
        R::name(cfg)
    )
}

fn core_noarg_infallible<R: TS>(
    cfg: &Config,
    name: &str,
    _handler: fn(&OmniViewEngine) -> R,
) -> String {
    format!(
        "  {name:?}: {{ request: undefined; response: {} }};\n",
        R::name(cfg)
    )
}

fn samples() -> Value {
    let anchors = vec![
        AnchorCoordinate::TextByteRange {
            start_byte: 0,
            end_byte: 9_007_199_254_740_991,
            line_hint: None,
        },
        AnchorCoordinate::TextByteRange {
            start_byte: 0,
            end_byte: 4,
            line_hint: Some(1),
        },
        AnchorCoordinate::PdfPageRect {
            page_index: 0,
            x: 0.0,
            y: 0.5,
            w: 1.0,
            h: 0.5,
        },
        AnchorCoordinate::EpubCfi {
            spine_index: 1,
            cfi: "epubcfi(/6/2)".into(),
        },
        AnchorCoordinate::SpreadsheetCell {
            sheet: "表格".into(),
            row: 2,
            col: 3,
        },
        AnchorCoordinate::OfficeParagraph {
            section_id: "s1".into(),
            paragraph_index: 4,
        },
        AnchorCoordinate::MediaTimestamp {
            start_ms: 100,
            end_ms: None,
        },
        AnchorCoordinate::MediaTimestamp {
            start_ms: 100,
            end_ms: Some(200),
        },
        AnchorCoordinate::WebSelection {
            css_selector: "p".into(),
            text_quote: "引用".into(),
            url_fragment: None,
        },
        AnchorCoordinate::WebSelection {
            css_selector: "p".into(),
            text_quote: "引用".into(),
            url_fragment: Some("#p".into()),
        },
        AnchorCoordinate::Custom {
            format: "test".into(),
            payload: json!([null, true, 42, "text", {"nested": [1, 2]}]),
        },
    ];
    let mut doc = DocOpenResponse {
        doc_id: 1,
        file_id: "contract-file".into(),
        uri: "file:///contract/example.txt".into(),
        viewer_kind: "text".into(),
        capabilities: DocumentCapabilities {
            read: true,
            ..Default::default()
        },
        metadata: DocumentMetadata {
            title: "示例.txt".into(),
            mime_or_ext: "txt".into(),
            size_bytes: None,
        },
        fast_fingerprint: "fixture".into(),
        canonical_key: None,
        identity_verified: false,
        last_anchor: None,
        zoom_scale: 1.0,
        view_state: None,
        open_ms: 0,
    };
    let empty = serde_json::to_value(&doc).unwrap();
    doc.canonical_key = Some("blake3:fixture".into());
    doc.identity_verified = true;
    doc.last_anchor = Some(anchors[1].clone());
    doc.view_state = Some(json!({"viewMode": "source", "nullable": null}));
    doc.metadata.size_bytes = Some(9_007_199_254_740_991);
    let viewport = TextViewportResponse {
        start_line: 0,
        total_lines: 1,
        indexing_complete: true,
        locating: false,
        approximate: false,
        estimated_total_lines: None,
        lines: vec![TextLineSlice {
            line_number: 0,
            byte_offset: 0,
            text: "中文🙂".into(),
            truncated: false,
            total_line_bytes: 10,
            line_bytes_exact: true,
            clipped_start: false,
            highlight_range: None,
        }],
    };
    let info = TextDocumentInfo {
        encoding: "UTF-8".into(),
        detected_encoding: "UTF-8".into(),
        supported_encodings: vec!["UTF-8".into()],
        total_lines: 1,
        indexing_complete: true,
        is_markdown: false,
        is_csv: false,
        file_size: 10,
        indexed_bytes: 10,
        line_ending: omniview_viewer_text::TextLineEnding::Lf,
        gzip: None,
        estimated_total_lines: None,
    };
    let tail_states: Vec<_> = [
        TailPollKind::Unchanged,
        TailPollKind::Appended,
        TailPollKind::Truncated,
        TailPollKind::Rotated,
    ]
    .into_iter()
    .enumerate()
    .map(|(i, kind)| TextTailPollResponse {
        kind,
        total_lines: 1,
        added_lines: u64::from(i != 0),
        file_size: 10,
        filtered_total_lines: if i == 0 { None } else { Some(0) },
        indexing_complete: true,
    })
    .collect();
    let pdf_info = PdfDocumentInfo {
        plugin_installed: true,
        password_required: false,
        page_count: 1,
        title: "示例.pdf".into(),
        pages: vec![PdfPageMetric {
            page_index: 0,
            width_pt: 612.0,
            height_pt: 792.0,
            label: Some("i".into()),
        }],
        outline: vec![
            PdfOutlineItem {
                title: "封面".into(),
                level: 0,
                page_index: None,
                target_y: None,
            },
            PdfOutlineItem {
                title: "第一章".into(),
                level: 1,
                page_index: Some(0),
                target_y: Some(0.25),
            },
        ],
        metadata: PdfDocumentMetadata {
            title: Some("示例".into()),
            author: None,
            subject: None,
            keywords: None,
            creator: None,
            producer: None,
            creation_date: None,
            mod_date: None,
            pdf_version: Some("1.4".into()),
            permissions: 0,
            encrypted: false,
        },
        attachments: vec![PdfAttachmentItem {
            index: 0,
            name: "note.txt".into(),
            size_bytes: 5,
            modified_date: None,
        }],
    };
    let pdf_links = vec![
        PdfPageLink {
            x: 0.1,
            y: 0.1,
            w: 0.2,
            h: 0.05,
            target: PdfLinkTarget::InternalPage {
                page_index: 0,
                target_y: Some(0.5),
            },
            label: None,
        },
        PdfPageLink {
            x: 0.4,
            y: 0.1,
            w: 0.3,
            h: 0.05,
            target: PdfLinkTarget::ExternalUri {
                uri: "https://example.com".into(),
            },
            label: Some("外链".into()),
        },
    ];
    let pdf_annotations = vec![PdfDocumentAnnotationItem {
        page_index: 0,
        annot_index: 0,
        x: 0.1,
        y: 0.2,
        w: 0.1,
        h: 0.05,
        kind: "note".into(),
        contents: "批注".into(),
        author: Some("QA".into()),
        modified_date: None,
    }];
    let pdf_content_box = PdfContentBox::full();
    let pdf_text_spans = vec![PdfTextSpan {
        text: "Hello".into(),
        x: 0.1,
        y: 0.1,
        w: 0.2,
        h: 0.03,
        angle_deg: 0,
    }];
    let pdf_search_match = PdfSearchMatch {
        page_index: 0,
        rects: vec![PdfSearchMatchRect {
            x: 0.1,
            y: 0.2,
            w: 0.3,
            h: 0.04,
        }],
        snippet_before: "See ".into(),
        snippet_match: "Theorem".into(),
        snippet_after: " 1".into(),
    };
    let pdf_search_response = PdfSearchResponse {
        total_matches: 1,
        truncated: false,
        matches: vec![pdf_search_match.clone()],
        scanned_no_text: false,
    };
    let pdf_search_progress = PdfSearchProgress {
        scanned_pages: 1,
        total_pages: 3,
        matches: vec![pdf_search_match],
        truncated: false,
        done: false,
    };
    let image_info = ImageDocumentInfo {
        width: 16,
        height: 8,
        format: "jpeg".into(),
        color_space: "Luma8".into(),
        color_profile: None,
        bit_depth: Some(8),
        has_alpha: false,
        file_size: 337,
        is_animated: false,
        is_svg: false,
        is_tiled: false,
        tile_size: 0,
        tile_cols: 0,
        tile_rows: 0,
        preview_width: 16,
        preview_height: 8,
        page_count: 1,
        is_raw_preview: false,
        is_psd_preview: false,
        original_width: None,
        original_height: None,
        exif: ImageExifMetadata {
            orientation: 6,
            camera_make: Some("OmniCam".into()),
            camera_model: Some("OV-1".into()),
            lens_model: None,
            date_time: Some("2026:12:01 12:00:00".into()),
            exposure_time: Some("1/125 s".into()),
            f_number: Some("f/2.8".into()),
            iso: Some("200".into()),
            focal_length: Some("35 mm".into()),
            gps_coords: None,
        },
    };
    let image_siblings = vec![
        ImageSiblingItem {
            uri: "file:///contract/images/alpha.png".into(),
            display_name: "alpha.png".into(),
            size_bytes: Some(75),
            modified_at: Some(1_700_000_000),
        },
        ImageSiblingItem {
            uri: "file:///contract/images/stream.svg".into(),
            display_name: "stream.svg".into(),
            size_bytes: None,
            modified_at: None,
        },
    ];
    // The second of 60,000 images, with one neighbour on each side.
    let image_sibling_window = ImageSiblingWindow {
        version: 7,
        start: 0,
        count: 3,
        total: 60_000,
        current: Some(1),
        unchanged: false,
        items: ["alpha.png", "beta.png", "gamma.png"]
            .iter()
            .map(|name| ImageSiblingItem {
                uri: format!("file:///contract/images/{name}"),
                display_name: (*name).into(),
                size_bytes: Some(75),
                modified_at: Some(1_700_000_000),
            })
            .collect(),
        scan_truncated: false,
        collation: omniview_core::CollationKind::Platform,
    };
    let office_infos = vec![
        OfficeDocumentInfo {
            kind: OfficeKind::Spreadsheet,
            title: "workbook.xlsx".into(),
            format_ext: "xlsx".into(),
            has_complex_elements: false,
            complex_element_reasons: Vec::new(),
            sheets: vec![SheetMeta {
                index: 0,
                name: "Summary".into(),
                row_count: 3,
                col_count: 2,
                hidden: false,
            }],
            docx_outline: Vec::new(),
            docx_page_layout: None,
            slide_count: 0,
            slides: Vec::new(),
            aspect_ratio: 16.0 / 9.0,
            canvas_width: 960.0,
            canvas_height: 540.0,
        },
        OfficeDocumentInfo {
            kind: OfficeKind::Docx,
            title: "report.docx".into(),
            format_ext: "docx".into(),
            has_complex_elements: true,
            complex_element_reasons: vec!["charts".into(), "comments".into()],
            sheets: Vec::new(),
            docx_outline: vec![DocxOutlineItem {
                title: "概览".into(),
                level: 1,
                paragraph_index: 0,
            }],
            docx_page_layout: Some(DocxPageLayout {
                width_px: 794.0,
                height_px: 1123.0,
                margin_top_px: 96.0,
                margin_right_px: 96.0,
                margin_bottom_px: 96.0,
                margin_left_px: 96.0,
                landscape: false,
            }),
            slide_count: 0,
            slides: Vec::new(),
            aspect_ratio: 16.0 / 9.0,
            canvas_width: 960.0,
            canvas_height: 540.0,
        },
        OfficeDocumentInfo {
            kind: OfficeKind::Pptx,
            title: "deck.pptx".into(),
            format_ext: "pptx".into(),
            has_complex_elements: false,
            complex_element_reasons: Vec::new(),
            sheets: Vec::new(),
            docx_outline: Vec::new(),
            docx_page_layout: None,
            slide_count: 1,
            slides: vec![PptxSlideSummary {
                slide_index: 0,
                title: "Cover".into(),
            }],
            aspect_ratio: 16.0 / 9.0,
            canvas_width: 960.0,
            canvas_height: 540.0,
        },
        OfficeDocumentInfo {
            kind: OfficeKind::LegacyUnsupported,
            title: "old.doc".into(),
            format_ext: "doc".into(),
            has_complex_elements: true,
            complex_element_reasons: Vec::new(),
            sheets: Vec::new(),
            docx_outline: Vec::new(),
            docx_page_layout: None,
            slide_count: 0,
            slides: Vec::new(),
            aspect_ratio: 16.0 / 9.0,
            canvas_width: 960.0,
            canvas_height: 540.0,
        },
    ];
    let office_sheet_range = SheetRangeResponse {
        sheet_index: 0,
        sheet_name: "Summary".into(),
        total_rows: 3,
        total_cols: 2,
        row_start: 0,
        col_start: 0,
        rows: vec![
            vec!["Item".into(), "Value".into()],
            vec!["总额".into(), "".into()],
        ],
        cell_types: vec![vec![1, 1], vec![1, 0]],
        cell_styles: vec![vec![0, 0], vec![0, 0]],
        styles: vec![SheetCellStyle::default()],
        formulas: Vec::new(),
        merges: Vec::new(),
        col_widths: vec![0, 0],
        row_heights: vec![0, 0],
        hidden_cols: Vec::new(),
        hidden_rows: Vec::new(),
        freeze_rows: 0,
        freeze_cols: 0,
    };
    let office_slide = PptxSlideContent {
        slide_index: 0,
        title: "Cover".into(),
        html: "<h2>Cover</h2><p>Slide body</p>".into(),
        aspect_ratio: 16.0 / 9.0,
        canvas_width: 960.0,
        canvas_height: 540.0,
        notes: None,
    };
    let epub_info = EpubBookInfo {
        title: "Sample Book".into(),
        author: "OmniView".into(),
        language: "zh-CN".into(),
        publisher: "OmniPress".into(),
        description: "Summary".into(),
        unique_identifier: "urn:uuid:sample-book".into(),
        cover_href: Some("OEBPS/cover.png".into()),
        page_progression: "ltr".into(),
        rendition_layout: "reflowable".into(),
        rendition_spread: "auto".into(),
        rendition_orientation: "auto".into(),
        total_spine_bytes: 512,
        spine_count: 2,
        spine: vec![
            EpubSpineItem {
                index: 0,
                id: "ch0".into(),
                href: "OEBPS/ch0.xhtml".into(),
                media_type: "application/xhtml+xml".into(),
                linear: true,
                properties: String::new(),
                byte_len: 256,
                has_media_overlay: false,
            },
            EpubSpineItem {
                index: 1,
                id: "notes".into(),
                href: "OEBPS/notes.xhtml".into(),
                media_type: "application/xhtml+xml".into(),
                linear: false,
                properties: String::new(),
                byte_len: 256,
                has_media_overlay: false,
            },
        ],
        toc: vec![EpubTocItem {
            title: "第一章".into(),
            level: 0,
            spine_index: 0,
            fragment: Some("sec1".into()),
            href: "OEBPS/ch0.xhtml#sec1".into(),
        }],
        landmarks: Vec::new(),
        page_list: Vec::new(),
        contributors: vec!["Translator (trl)".into()],
        collections: vec!["Series #1".into()],
        access_modes: vec!["textual".into()],
        accessibility_features: vec!["alternativeText".into()],
        accessibility_hazards: vec!["noFlashingHazard".into()],
        accessibility_summary: "Described.".into(),
        accessibility_conformance: "EPUB Accessibility 1.1".into(),
        list_of_illustrations: Vec::new(),
        list_of_tables: Vec::new(),
        epub_version: "3.0".into(),
        pub_date: "2026-01-01".into(),
        rights: String::new(),
        subjects: vec!["Fiction".into()],
        writing_mode_hint: Some("horizontal-tb".into()),
        direction_hint: None,
    };
    let epub_chapter_meta = EpubChapterMeta {
        spine_index: 0,
        title: "第一章".into(),
        href: "OEBPS/ch0.xhtml".into(),
        is_fixed_layout: false,
        linear: true,
        fixed_viewport: Some([1200, 1600]),
        root: EpubChapterRoot {
            html: EpubRootElement {
                class: Some("calibre".into()),
                lang: Some("zh-CN".into()),
                dir: None,
                style: None,
            },
            body: EpubRootElement::default(),
        },
        prev_index: None,
        next_index: Some(1),
    };
    let epub_resolved = EpubResolvedLocation {
        spine_index: 0,
        block_index: 2,
        char_offset: Some(4),
        fragment: None,
        stale: false,
        migrated_cfi: None,
    };
    let epub_search = EpubSearchResponse {
        hits: vec![EpubSearchHit {
            spine_index: 0,
            chapter_title: "第一章".into(),
            block_index: 1,
            occurrence_in_block: 0,
            char_offset: 3,
            snippet: "Hello 中文🙂".into(),
            match_text: "中文".into(),
            cfi: "epubcfi(/6/2!/4/2/1:3)".into(),
        }],
        truncated: false,
        total_hits: 1,
        scanned_chapters: 2,
        cancelled: false,
        regex_invalid: false,
    };
    json!({
        "documents": [empty, serde_json::to_value(doc).unwrap()],
        "anchors": anchors,
        "viewport": viewport,
        "textInfo": info,
        "tailStates": tail_states,
        "pdfInfo": pdf_info,
        "pdfLinks": pdf_links,
        "pdfAnnotations": pdf_annotations,
        "pdfContentBox": pdf_content_box,
        "pdfTextSpans": pdf_text_spans,
        "pdfSearchResponse": pdf_search_response,
        "pdfSearchProgress": pdf_search_progress.clone(),
        "pdfSearchProgressEvent": EngineEvent::viewer_event(
            4,
            "pdf",
            PdfSearchProgress::TOPIC,
            Some(8),
            serde_json::to_value(pdf_search_progress).unwrap(),
        ),
        "imageInfo": image_info,
        "imageSiblings": image_siblings,
        "imageSiblingWindow": image_sibling_window,
        "officeInfos": office_infos,
        "officeSheetRange": office_sheet_range,
        "officeSlide": office_slide,
        "epubInfo": epub_info,
        "epubChapterMeta": epub_chapter_meta,
        "epubResolvedLocation": epub_resolved,
        "epubSearch": epub_search,
        "entitlementStatuses": [
            EntitlementStatus { tier: EntitlementTier::Free, offline_grace_active: false },
            EntitlementStatus { tier: EntitlementTier::Pro, offline_grace_active: false },
            EntitlementStatus { tier: EntitlementTier::ProAiAddon, offline_grace_active: true },
        ],
        "adSlotConfig": AdSlotConfig {
            enabled: false,
            delay_ms: 1500,
            consent_required: true,
            payload_ready: false,
        },
        "pluginStatuses": [
            PluginStatus {
                plugin_id: PDFIUM_PLUGIN_ID.into(),
                installed: true,
                version: Some("chromium/8193".into()),
                abi_version: Some(1),
                policy: PluginPolicy::DynamicDownload,
                entry_ready: true,
                sha256: Some("c77f05e64e9f096bf2f1259cb0223510463c895232e4aa4eca210a4f5c972341".into()),
            },
            PluginStatus {
                plugin_id: "omniview.viewer.uninstalled".into(),
                installed: false,
                version: None,
                abi_version: None,
                policy: PluginPolicy::StaticBundled,
                entry_ready: false,
                sha256: None,
            },
        ],
        "recentFiles": [
            RecentFileSummary { file_id: "known".into(), display_name: "中文.txt".into(), local_uri: "file:///contract/known.txt".into(), mime_or_ext: "txt".into(), file_size: Some(0), last_opened_at: 1_700_000_000 },
            RecentFileSummary { file_id: "unknown-size".into(), display_name: "stream.txt".into(), local_uri: "file:///contract/stream.txt".into(), mime_or_ext: "txt".into(), file_size: None, last_opened_at: 1_700_000_001 },
        ],
        "bookmarks": [
            DocBookmarkItem { id: "valid".into(), title: "书签".into(), anchor: anchors[1].clone(), preview: Some("中文🙂".into()), stale: false, needs_review: false, created_at: 1_700_000_000 },
            DocBookmarkItem { id: "stale".into(), title: "stale".into(), anchor: anchors[0].clone(), preview: None, stale: true, needs_review: true, created_at: 1_700_000_001 },
        ],
        "events": [
            EngineEvent::SearchHitBatch { doc_id: 3, request_id: 7, anchors: vec![anchors[1].clone()] },
            EngineEvent::viewer_event(3, "text", TextIndexCompleted::TOPIC, None, serde_json::to_value(TextIndexCompleted { total_lines: 5 }).unwrap()),
            EngineEvent::viewer_event(3, "text", TextSearchCompleted::TOPIC, Some(7), serde_json::to_value(TextSearchCompleted { total_hits: 2, scanned_lines: 10, truncated: false, partial: true, cancelled: false, completed: true, failed: false }).unwrap()),
            EngineEvent::DocumentExternalModified { doc_id: 3, uri: ResourceUri::parse("file:///contract/example.txt").unwrap() },
        ],
        "error": AppError::invalid_uri("invalid"),
        // JSON numbers beyond the JS safe integer range are deliberately not claimed lossless.
        "oversizedU64Json": serde_json::to_string(&9_007_199_254_740_993u64).unwrap(),
    })
}

fn outputs() -> BTreeMap<&'static str, String> {
    // Explicit, deterministic configuration: do not depend on TS_RS_* environment variables.
    let cfg = Config::new().with_large_int("number");
    // Compile-time witnesses tie the action map to the production adapters' result types.
    let _: fn(&OmniViewEngine, DocOpenArgs) -> Result<DocOpenResponse, AppError> =
        OmniViewEngine::doc_open_args;
    let _: fn(
        Arc<TextViewerSession>,
        TextSearchArgs,
        &omniview_core::InvokeContext<'_>,
    ) -> Result<(), AppError> = TextViewerSession::search_args;
    let _: fn(&TextViewerSession) -> TextDocumentInfo = TextViewerSession::info;
    let _: fn(&TextViewerSession) -> Result<TextTailPollResponse, AppError> =
        TextViewerSession::poll_tail;
    let _: fn(&PdfViewerSession) -> Result<PdfDocumentInfo, AppError> =
        PdfViewerSession::get_info_resolved;
    let _: fn(&OfficeViewerSession) -> OfficeDocumentInfo = OfficeViewerSession::info;
    let _: fn(&EpubViewerSession) -> EpubBookInfo = EpubViewerSession::book_info;
    let _: fn(
        &EpubViewerSession,
        &CancelToken,
    ) -> Result<std::sync::Arc<EpubMediaOverlayTimeline>, AppError> =
        EpubViewerSession::get_media_overlay;
    let _: fn(&PdfViewerSession, &CancelToken) -> Result<Vec<PdfDocumentAnnotationItem>, AppError> =
        PdfViewerSession::list_all_annotations;
    let _: fn(&PdfViewerSession, &CancelToken) -> Result<PdfSignatureInfo, AppError> =
        PdfViewerSession::get_signatures;
    let _: fn(&OmniViewEngine, ProviderInvokeArgs) -> Result<Value, AppError> =
        OmniViewEngine::provider_invoke_args;
    let _: fn(&OmniViewEngine, DomainInvokeArgs) -> Result<Value, AppError> =
        OmniViewEngine::domain_invoke_args;
    let _: fn(&ImageViewerSession) -> ImageDocumentInfo = ImageViewerSession::info;
    let _: fn(&ImageViewerSession, &ResourceUri) -> Result<Vec<ImageSiblingItem>, AppError> =
        ImageViewerSession::list_siblings;
    let core_types = [
        declaration::<Value>(&cfg),
        declaration::<AnchorCoordinate>(&cfg),
        declaration::<DocumentCapabilities>(&cfg),
        declaration::<DocumentMetadata>(&cfg),
        declaration::<ErrorCode>(&cfg),
        declaration::<AppError>(&cfg),
        declaration::<omniview_core::HistoryChange>(&cfg),
        declaration::<HistoryState>(&cfg),
        declaration::<HistoryApplyArgs>(&cfg),
        declaration::<OpenHistory>(&cfg),
        declaration::<WorkspaceSaveArgs>(&cfg),
        declaration::<DocOpenArgs>(&cfg),
        declaration::<DocInvokeArgs>(&cfg),
        declaration::<ProviderInvokeArgs>(&cfg),
        declaration::<DomainInvokeArgs>(&cfg),
        declaration::<DocOpenResponse>(&cfg),
        declaration::<DocGetIdentityArgs>(&cfg),
        declaration::<DocGetResourceStatusArgs>(&cfg),
        declaration::<DocIdentity>(&cfg),
        declaration::<ResourceAvailability>(&cfg),
        declaration::<ResourceChange>(&cfg),
        declaration::<ResourceStatusCapabilities>(&cfg),
        declaration::<ResourceStatus>(&cfg),
        declaration::<EngineEvent>(&cfg),
        declaration::<RecentFileSummary>(&cfg),
        declaration::<DocBookmarkItem>(&cfg),
        declaration::<EntitlementTier>(&cfg),
        declaration::<EntitlementStatus>(&cfg),
        declaration::<AdSlotConfig>(&cfg),
        declaration::<PluginPolicy>(&cfg),
        declaration::<PluginStatus>(&cfg),
        declaration::<omniview_core::CollationKind>(&cfg),
        declaration::<DocSetActiveArgs>(&cfg),
        declaration::<DocCloseArgs>(&cfg),
        declaration::<omniview_core::ReadingOrder>(&cfg),
        declaration::<DocSaveReadingStateArgs>(&cfg),
        declaration::<DocListRecentArgs>(&cfg),
        declaration::<DocRemoveRecentArgs>(&cfg),
        declaration::<DocListBookmarksArgs>(&cfg),
        declaration::<DocUpsertBookmarkArgs>(&cfg),
        declaration::<omniview_core::BookmarkIntent>(&cfg),
        declaration::<omniview_core::BookmarkOutcome>(&cfg),
        declaration::<DocApplyBookmarkIntentArgs>(&cfg),
        declaration::<DocDeleteBookmarkArgs>(&cfg),
        declaration::<DocClearBookmarksArgs>(&cfg),
        declaration::<RequestCancelArgs>(&cfg),
        declaration::<PrefsGetArgs>(&cfg),
        declaration::<PrefsSetArgs>(&cfg),
        declaration::<EntitlementApplyTokenArgs>(&cfg),
        declaration::<PluginStatusArgs>(&cfg),
        declaration::<PluginInstallArgs>(&cfg),
        declaration::<omniview_core::ResourceKind>(&cfg),
        declaration::<omniview_core::ResourceMutationKind>(&cfg),
        declaration::<omniview_core::DirChildAttrs>(&cfg),
        declaration::<omniview_core::KnownLocationKind>(&cfg),
        declaration::<omniview_core::KnownLocation>(&cfg),
        declaration::<omniview_core::VolumeInfo>(&cfg),
        declaration::<ExplorerItem>(&cfg),
        declaration::<ExplorerSnapshotStatus>(&cfg),
        declaration::<ExplorerSnapshotMeta>(&cfg),
        declaration::<ExplorerSnapshotOpenArgs>(&cfg),
        declaration::<ExplorerSnapshotWindowArgs>(&cfg),
        declaration::<ExplorerSnapshotWindow>(&cfg),
        declaration::<ExplorerSnapshotCloseArgs>(&cfg),
        declaration::<ExplorerSnapshotContinueArgs>(&cfg),
        declaration::<ExplorerLookupArgs>(&cfg),
        declaration::<ExplorerLookupResult>(&cfg),
        declaration::<ExplorerLocations>(&cfg),
        declaration::<ExplorerSortKey>(&cfg),
        declaration::<ExplorerFilterKind>(&cfg),
        declaration::<ExplorerSortState>(&cfg),
        declaration::<ExplorerSnapshotResolveArgs>(&cfg),
        declaration::<ExplorerSnapshotLocateArgs>(&cfg),
        declaration::<ExplorerLocateResult>(&cfg),
        declaration::<ExplorerSnapshotRevalidateArgs>(&cfg),
        declaration::<ExplorerRevalidateResult>(&cfg),
        declaration::<ExplorerSearchStartArgs>(&cfg),
        declaration::<ExplorerSearchStartResult>(&cfg),
        declaration::<ExplorerSearchStepArgs>(&cfg),
        declaration::<ExplorerSearchCancelArgs>(&cfg),
        declaration::<ExplorerSearchHit>(&cfg),
        declaration::<ExplorerSearchStepResult>(&cfg),
        declaration::<FsCreateFileArgs>(&cfg),
        declaration::<FsCreateDirArgs>(&cfg),
        declaration::<FsRenameArgs>(&cfg),
        declaration::<FsDeleteArgs>(&cfg),
        declaration::<FsEntryResult>(&cfg),
        declaration::<FsDeleteFailure>(&cfg),
        declaration::<FsDeleteStatus>(&cfg),
        declaration::<FsDeleteResult>(&cfg),
        declaration::<FsTransferMode>(&cfg),
        declaration::<FsTransferConflictPolicy>(&cfg),
        declaration::<FsTransferArgs>(&cfg),
        declaration::<FsArchiveStatus>(&cfg),
        declaration::<FsCompressZipArgs>(&cfg),
        declaration::<FsCompressZipResult>(&cfg),
        declaration::<FsExtractZipArgs>(&cfg),
        declaration::<FsExtractZipResult>(&cfg),
        declaration::<FsTransferItemResult>(&cfg),
        declaration::<FsTransferConflict>(&cfg),
        declaration::<FsTransferFailure>(&cfg),
        declaration::<FsTransferStatus>(&cfg),
        declaration::<FsTransferResult>(&cfg),
        declaration::<EditorEncoding>(&cfg),
        declaration::<EditorLineEnding>(&cfg),
        declaration::<EditorStatSnapshot>(&cfg),
        declaration::<EditorOpenFileArgs>(&cfg),
        declaration::<EditorCreateDraftArgs>(&cfg),
        declaration::<EditorSessionSnapshot>(&cfg),
        declaration::<EditorSaveArgs>(&cfg),
        declaration::<EditorSaveAsArgs>(&cfg),
        declaration::<EditorDiffWithDiskArgs>(&cfg),
        declaration::<EditorDiffWithDiskResult>(&cfg),
        declaration::<EditorDiffRowKind>(&cfg),
        declaration::<EditorDiffRow>(&cfg),
        declaration::<EditorSaveStatus>(&cfg),
        declaration::<EditorSaveResult>(&cfg),
        declaration::<EditorRecoveryWriteArgs>(&cfg),
        declaration::<EditorRecoveryItem>(&cfg),
        declaration::<EditorDiscardRecoveryArgs>(&cfg),
        declaration::<EditorCloseDraftArgs>(&cfg),
        declaration::<EditorConfigKind>(&cfg),
        declaration::<EditorDiagnosticSeverity>(&cfg),
        declaration::<EditorDiagnostic>(&cfg),
        declaration::<EditorValidateConfigArgs>(&cfg),
        declaration::<EditorValidateConfigResult>(&cfg),
        declaration::<EditorFormatJsonArgs>(&cfg),
        declaration::<EditorFormatJsonResult>(&cfg),
        declaration::<EditorRenderMarkdownArgs>(&cfg),
        declaration::<EditorRenderMarkdownResult>(&cfg),
        declaration::<EditorSavePastedImageResult>(&cfg),
        declaration::<NotesAttachmentMode>(&cfg),
        declaration::<CanvasViewport>(&cfg),
        declaration::<NotebookSummary>(&cfg),
        declaration::<NoteSectionSummary>(&cfg),
        declaration::<NotePageSummary>(&cfg),
        declaration::<NotesTreeSnapshot>(&cfg),
        declaration::<CanvasBlockDto>(&cfg),
        declaration::<CanvasEdgeDto>(&cfg),
        declaration::<CanvasAttachmentDto>(&cfg),
        declaration::<NotePageSnapshot>(&cfg),
        declaration::<NotesEnsureDefaultPageArgs>(&cfg),
        declaration::<NotesCreateNotebookArgs>(&cfg),
        declaration::<NotesRenameNotebookArgs>(&cfg),
        declaration::<NotesDeleteNotebookArgs>(&cfg),
        declaration::<NotesCreateSectionArgs>(&cfg),
        declaration::<NotesRenameSectionArgs>(&cfg),
        declaration::<NotesDeleteSectionArgs>(&cfg),
        declaration::<NotesCreatePageArgs>(&cfg),
        declaration::<NotesRenamePageArgs>(&cfg),
        declaration::<NotesDeletePageArgs>(&cfg),
        declaration::<NotesReorderSectionsArgs>(&cfg),
        declaration::<NotesMoveSectionArgs>(&cfg),
        declaration::<NotesReorderPagesArgs>(&cfg),
        declaration::<NotesMovePageArgs>(&cfg),
        declaration::<NotesDuplicatePageArgs>(&cfg),
        declaration::<NotesRestoreNotebookArgs>(&cfg),
        declaration::<NotesRestoreSectionArgs>(&cfg),
        declaration::<NotesRestorePageArgs>(&cfg),
        declaration::<NotesTrashItemKind>(&cfg),
        declaration::<NotesTrashItem>(&cfg),
        declaration::<NotesTrashSnapshot>(&cfg),
        declaration::<NotesEmptyTrashResult>(&cfg),
        declaration::<NotesSearchNotebookArgs>(&cfg),
        declaration::<NotesSearchHit>(&cfg),
        declaration::<NotesListReferencesArgs>(&cfg),
        declaration::<NotesReference>(&cfg),
        declaration::<NotesCheckSourcesArgs>(&cfg),
        declaration::<NotesRelinkScope>(&cfg),
        declaration::<NotesRelinkSourceArgs>(&cfg),
        declaration::<NotesRelinkResult>(&cfg),
        declaration::<NotesLoadPageArgs>(&cfg),
        declaration::<NotesDeleteVersions>(&cfg),
        declaration::<NotesSavePagePatchArgs>(&cfg),
        declaration::<NotesAppendDocRefArgs>(&cfg),
        declaration::<NotesAppendBlockResult>(&cfg),
        declaration::<NotesRegisterLinkedAttachmentArgs>(&cfg),
        declaration::<NotesIngestAttachmentResult>(&cfg),
        declaration::<NotesProbeFileUriArgs>(&cfg),
        declaration::<NotesProbeFileResult>(&cfg),
        declaration::<NotesIngestFileUriArgs>(&cfg),
        declaration::<NotesExportScope>(&cfg),
        declaration::<NotesExportOvnoteArgs>(&cfg),
        declaration::<NotesImportOvnoteArgs>(&cfg),
        declaration::<NotesExportMarkdownArgs>(&cfg),
        declaration::<NotesExportResult>(&cfg),
        declaration::<NotesImportResult>(&cfg),
    ]
    .concat();
    let core_commands = [
        core_noarg(&cfg, HISTORY_GET_COMMAND, OmniViewEngine::history_get),
        core_command(
            &cfg,
            HistoryApplyArgs::COMMAND,
            OmniViewEngine::history_apply,
        ),
        core_command(
            &cfg,
            WorkspaceSaveArgs::COMMAND,
            OmniViewEngine::workspace_save,
        ),
        core_command(&cfg, DocOpenArgs::COMMAND, OmniViewEngine::doc_open_args),
        core_command(
            &cfg,
            DocGetIdentityArgs::COMMAND,
            OmniViewEngine::doc_get_identity_args,
        ),
        core_command(
            &cfg,
            DocGetResourceStatusArgs::COMMAND,
            OmniViewEngine::doc_get_resource_status_args,
        ),
        core_notification(
            &cfg,
            DocSetActiveArgs::COMMAND,
            OmniViewEngine::doc_set_active_args,
        ),
        core_command(&cfg, DocCloseArgs::COMMAND, OmniViewEngine::doc_close_args),
        core_noarg(
            &cfg,
            DOC_BEGIN_READING_EPOCH_COMMAND,
            OmniViewEngine::doc_begin_reading_epoch,
        ),
        core_command(
            &cfg,
            DocSaveReadingStateArgs::COMMAND,
            OmniViewEngine::doc_save_reading_state_args,
        ),
        core_command(
            &cfg,
            DocListRecentArgs::COMMAND,
            OmniViewEngine::doc_list_recent_args,
        ),
        core_command(
            &cfg,
            DocRemoveRecentArgs::COMMAND,
            OmniViewEngine::doc_remove_recent_args,
        ),
        core_noarg(
            &cfg,
            DOC_CLEAR_RECENT_COMMAND,
            OmniViewEngine::doc_clear_recent,
        ),
        core_command(
            &cfg,
            DocListBookmarksArgs::COMMAND,
            OmniViewEngine::doc_list_bookmarks_args,
        ),
        core_command(
            &cfg,
            DocApplyBookmarkIntentArgs::COMMAND,
            OmniViewEngine::doc_apply_bookmark_intent_args,
        ),
        core_command(
            &cfg,
            DocUpsertBookmarkArgs::COMMAND,
            OmniViewEngine::doc_upsert_bookmark_args,
        ),
        core_command(
            &cfg,
            DocDeleteBookmarkArgs::COMMAND,
            OmniViewEngine::doc_delete_bookmark_args,
        ),
        core_command(
            &cfg,
            DocClearBookmarksArgs::COMMAND,
            OmniViewEngine::doc_clear_bookmarks_args,
        ),
        core_notification(
            &cfg,
            RequestCancelArgs::COMMAND,
            OmniViewEngine::request_cancel_args,
        ),
        core_command(
            &cfg,
            DomainInvokeArgs::COMMAND,
            OmniViewEngine::domain_invoke_args,
        ),
        core_command(&cfg, PrefsGetArgs::COMMAND, OmniViewEngine::prefs_get_args),
        core_command(&cfg, PrefsSetArgs::COMMAND, OmniViewEngine::prefs_set_args),
        core_noarg_infallible(
            &cfg,
            ENTITLEMENT_STATUS_COMMAND,
            OmniViewEngine::entitlement_status,
        ),
        core_command(
            &cfg,
            EntitlementApplyTokenArgs::COMMAND,
            OmniViewEngine::entitlement_apply_token_args,
        ),
        core_noarg(
            &cfg,
            ENTITLEMENT_CLEAR_TOKEN_COMMAND,
            OmniViewEngine::entitlement_clear_token,
        ),
        core_noarg_infallible(&cfg, AD_SLOT_CONFIG_COMMAND, OmniViewEngine::ad_slot_config),
        core_notification(
            &cfg,
            PluginStatusArgs::COMMAND,
            OmniViewEngine::plugin_status_args,
        ),
        core_command(
            &cfg,
            PluginInstallArgs::COMMAND,
            OmniViewEngine::plugin_install_args,
        ),
        core_noarg(
            &cfg,
            EXPLORER_LOCATIONS_COMMAND,
            OmniViewEngine::explorer_locations,
        ),
        core_command(
            &cfg,
            ExplorerSnapshotOpenArgs::COMMAND,
            OmniViewEngine::explorer_snapshot_open_args,
        ),
        core_command(
            &cfg,
            ExplorerSnapshotWindowArgs::COMMAND,
            OmniViewEngine::explorer_snapshot_window_args,
        ),
        core_command(
            &cfg,
            ExplorerSnapshotCloseArgs::COMMAND,
            OmniViewEngine::explorer_snapshot_close_args,
        ),
        core_command(
            &cfg,
            ExplorerSnapshotContinueArgs::COMMAND,
            OmniViewEngine::explorer_snapshot_continue_args,
        ),
        core_command(
            &cfg,
            ExplorerLookupArgs::COMMAND,
            OmniViewEngine::explorer_lookup_args,
        ),
        core_command(
            &cfg,
            ExplorerSnapshotResolveArgs::COMMAND,
            OmniViewEngine::explorer_snapshot_resolve_args,
        ),
        core_command(
            &cfg,
            ExplorerSnapshotLocateArgs::COMMAND,
            OmniViewEngine::explorer_snapshot_locate_args,
        ),
        core_command(
            &cfg,
            ExplorerSnapshotRevalidateArgs::COMMAND,
            OmniViewEngine::explorer_snapshot_revalidate_args,
        ),
        core_command(
            &cfg,
            ExplorerSearchStartArgs::COMMAND,
            OmniViewEngine::explorer_search_start_args,
        ),
        core_command(
            &cfg,
            ExplorerSearchStepArgs::COMMAND,
            OmniViewEngine::explorer_search_step_args,
        ),
        core_command(
            &cfg,
            ExplorerSearchCancelArgs::COMMAND,
            OmniViewEngine::explorer_search_cancel_args,
        ),
        core_command(
            &cfg,
            FsCreateFileArgs::COMMAND,
            OmniViewEngine::fs_create_file_args,
        ),
        core_command(
            &cfg,
            FsCreateDirArgs::COMMAND,
            OmniViewEngine::fs_create_dir_args,
        ),
        core_command(&cfg, FsRenameArgs::COMMAND, OmniViewEngine::fs_rename_args),
        core_command(&cfg, FsDeleteArgs::COMMAND, OmniViewEngine::fs_delete_args),
        core_command(
            &cfg,
            FsTransferArgs::COMMAND,
            OmniViewEngine::fs_transfer_args,
        ),
        core_command(
            &cfg,
            FsCompressZipArgs::COMMAND,
            OmniViewEngine::fs_compress_zip_args,
        ),
        core_command(
            &cfg,
            FsExtractZipArgs::COMMAND,
            OmniViewEngine::fs_extract_zip_args,
        ),
        core_command(
            &cfg,
            EditorOpenFileArgs::COMMAND,
            OmniViewEngine::editor_open_file_args,
        ),
        core_command(
            &cfg,
            EditorCreateDraftArgs::COMMAND,
            OmniViewEngine::editor_create_draft_args,
        ),
        core_command(
            &cfg,
            EditorSaveArgs::COMMAND,
            OmniViewEngine::editor_save_args,
        ),
        core_command(
            &cfg,
            EditorSaveAsArgs::COMMAND,
            OmniViewEngine::editor_save_as_args,
        ),
        core_command(
            &cfg,
            EditorDiffWithDiskArgs::COMMAND,
            OmniViewEngine::editor_diff_with_disk_args,
        ),
        core_command(
            &cfg,
            EditorRecoveryWriteArgs::COMMAND,
            OmniViewEngine::editor_write_recovery_args,
        ),
        core_noarg(
            &cfg,
            EDITOR_LIST_RECOVERIES_COMMAND,
            OmniViewEngine::editor_list_recoveries,
        ),
        core_command(
            &cfg,
            EditorDiscardRecoveryArgs::COMMAND,
            OmniViewEngine::editor_discard_recovery_args,
        ),
        core_command(
            &cfg,
            EditorCloseDraftArgs::COMMAND,
            OmniViewEngine::editor_close_draft_args,
        ),
        core_command(
            &cfg,
            EditorValidateConfigArgs::COMMAND,
            OmniViewEngine::editor_validate_config_args,
        ),
        core_command(
            &cfg,
            EditorFormatJsonArgs::COMMAND,
            OmniViewEngine::editor_format_json_args,
        ),
        core_command(
            &cfg,
            EditorRenderMarkdownArgs::COMMAND,
            OmniViewEngine::editor_render_markdown_preview_args,
        ),
        core_noarg(
            &cfg,
            NOTES_LIST_TREE_COMMAND,
            OmniViewEngine::notes_list_tree,
        ),
        core_command(
            &cfg,
            NOTES_ENSURE_DEFAULT_PAGE_COMMAND,
            OmniViewEngine::notes_ensure_default_page_args,
        ),
        core_command(
            &cfg,
            NOTES_CREATE_NOTEBOOK_COMMAND,
            OmniViewEngine::notes_create_notebook_args,
        ),
        core_command(
            &cfg,
            NOTES_RENAME_NOTEBOOK_COMMAND,
            OmniViewEngine::notes_rename_notebook_args,
        ),
        core_command(
            &cfg,
            NOTES_DELETE_NOTEBOOK_COMMAND,
            OmniViewEngine::notes_delete_notebook_args,
        ),
        core_command(
            &cfg,
            NOTES_CREATE_SECTION_COMMAND,
            OmniViewEngine::notes_create_section_args,
        ),
        core_command(
            &cfg,
            NOTES_RENAME_SECTION_COMMAND,
            OmniViewEngine::notes_rename_section_args,
        ),
        core_command(
            &cfg,
            NOTES_DELETE_SECTION_COMMAND,
            OmniViewEngine::notes_delete_section_args,
        ),
        core_command(
            &cfg,
            NOTES_CREATE_PAGE_COMMAND,
            OmniViewEngine::notes_create_page_args,
        ),
        core_command(
            &cfg,
            NOTES_RENAME_PAGE_COMMAND,
            OmniViewEngine::notes_rename_page_args,
        ),
        core_command(
            &cfg,
            NOTES_DELETE_PAGE_COMMAND,
            OmniViewEngine::notes_delete_page_args,
        ),
        core_command(
            &cfg,
            NOTES_REORDER_SECTIONS_COMMAND,
            OmniViewEngine::notes_reorder_sections_args,
        ),
        core_command(
            &cfg,
            NOTES_MOVE_SECTION_COMMAND,
            OmniViewEngine::notes_move_section_args,
        ),
        core_command(
            &cfg,
            NOTES_REORDER_PAGES_COMMAND,
            OmniViewEngine::notes_reorder_pages_args,
        ),
        core_command(
            &cfg,
            NOTES_MOVE_PAGE_COMMAND,
            OmniViewEngine::notes_move_page_args,
        ),
        core_command(
            &cfg,
            NOTES_DUPLICATE_PAGE_COMMAND,
            OmniViewEngine::notes_duplicate_page_args,
        ),
        core_noarg(
            &cfg,
            NOTES_LIST_TRASH_COMMAND,
            OmniViewEngine::notes_list_trash,
        ),
        core_noarg(
            &cfg,
            NOTES_EMPTY_TRASH_COMMAND,
            OmniViewEngine::notes_empty_trash,
        ),
        core_command(
            &cfg,
            NOTES_RESTORE_NOTEBOOK_COMMAND,
            OmniViewEngine::notes_restore_notebook_args,
        ),
        core_command(
            &cfg,
            NOTES_RESTORE_SECTION_COMMAND,
            OmniViewEngine::notes_restore_section_args,
        ),
        core_command(
            &cfg,
            NOTES_RESTORE_PAGE_COMMAND,
            OmniViewEngine::notes_restore_page_args,
        ),
        core_command(
            &cfg,
            NOTES_SEARCH_NOTEBOOK_COMMAND,
            OmniViewEngine::notes_search_notebook_args,
        ),
        core_command(
            &cfg,
            NOTES_LIST_REFERENCES_COMMAND,
            OmniViewEngine::notes_list_references_args,
        ),
        core_command(
            &cfg,
            NOTES_CHECK_SOURCES_COMMAND,
            OmniViewEngine::notes_check_sources_args,
        ),
        core_command(
            &cfg,
            NOTES_RELINK_SOURCE_COMMAND,
            OmniViewEngine::notes_relink_source_args,
        ),
        core_command(
            &cfg,
            NOTES_LOAD_PAGE_COMMAND,
            OmniViewEngine::notes_load_page_args,
        ),
        core_command(
            &cfg,
            NOTES_SAVE_PAGE_PATCH_COMMAND,
            OmniViewEngine::notes_save_page_patch_args,
        ),
        core_command(
            &cfg,
            NOTES_APPEND_DOC_REF_COMMAND,
            OmniViewEngine::notes_append_doc_ref_args,
        ),
        core_command(
            &cfg,
            NOTES_REGISTER_LINKED_ATTACHMENT_COMMAND,
            OmniViewEngine::notes_register_linked_attachment_args,
        ),
        core_command(
            &cfg,
            NOTES_PROBE_FILE_URI_COMMAND,
            OmniViewEngine::notes_probe_file_uri_args,
        ),
        core_command(
            &cfg,
            NOTES_INGEST_FILE_URI_COMMAND,
            OmniViewEngine::notes_ingest_file_uri_args,
        ),
        core_command(
            &cfg,
            NOTES_EXPORT_OVNOTE_COMMAND,
            OmniViewEngine::notes_export_ovnote_args,
        ),
        core_command(
            &cfg,
            NOTES_IMPORT_OVNOTE_COMMAND,
            OmniViewEngine::notes_import_ovnote_args,
        ),
        core_command(
            &cfg,
            NOTES_EXPORT_MARKDOWN_DIR_COMMAND,
            OmniViewEngine::notes_export_markdown_dir_args,
        ),
    ]
    .concat();
    let command_names = [
        ("historyGet", HISTORY_GET_COMMAND),
        ("historyApply", HistoryApplyArgs::COMMAND),
        ("workspaceSave", WorkspaceSaveArgs::COMMAND),
        ("docOpen", DocOpenArgs::COMMAND),
        ("docGetIdentity", DocGetIdentityArgs::COMMAND),
        ("docGetResourceStatus", DocGetResourceStatusArgs::COMMAND),
        ("docInvoke", DocInvokeArgs::COMMAND),
        ("providerInvoke", ProviderInvokeArgs::COMMAND),
        ("domainInvoke", DomainInvokeArgs::COMMAND),
        ("docSetActive", DocSetActiveArgs::COMMAND),
        ("docClose", DocCloseArgs::COMMAND),
        ("docBeginReadingEpoch", DOC_BEGIN_READING_EPOCH_COMMAND),
        ("docSaveReadingState", DocSaveReadingStateArgs::COMMAND),
        ("docListRecent", DocListRecentArgs::COMMAND),
        ("docRemoveRecent", DocRemoveRecentArgs::COMMAND),
        ("docClearRecent", DOC_CLEAR_RECENT_COMMAND),
        ("docListBookmarks", DocListBookmarksArgs::COMMAND),
        ("docUpsertBookmark", DocUpsertBookmarkArgs::COMMAND),
        (
            "docApplyBookmarkIntent",
            DocApplyBookmarkIntentArgs::COMMAND,
        ),
        ("docDeleteBookmark", DocDeleteBookmarkArgs::COMMAND),
        ("docClearBookmarks", DocClearBookmarksArgs::COMMAND),
        ("requestCancel", RequestCancelArgs::COMMAND),
        ("prefsGet", PrefsGetArgs::COMMAND),
        ("prefsSet", PrefsSetArgs::COMMAND),
        ("entitlementStatus", ENTITLEMENT_STATUS_COMMAND),
        ("entitlementApplyToken", EntitlementApplyTokenArgs::COMMAND),
        ("entitlementClearToken", ENTITLEMENT_CLEAR_TOKEN_COMMAND),
        ("adSlotConfig", AD_SLOT_CONFIG_COMMAND),
        ("pluginStatus", PluginStatusArgs::COMMAND),
        ("pluginInstall", PluginInstallArgs::COMMAND),
        ("explorerLocations", EXPLORER_LOCATIONS_COMMAND),
        ("explorerSnapshotOpen", ExplorerSnapshotOpenArgs::COMMAND),
        (
            "explorerSnapshotWindow",
            ExplorerSnapshotWindowArgs::COMMAND,
        ),
        ("explorerSnapshotClose", ExplorerSnapshotCloseArgs::COMMAND),
        (
            "explorerSnapshotContinue",
            ExplorerSnapshotContinueArgs::COMMAND,
        ),
        ("explorerLookup", ExplorerLookupArgs::COMMAND),
        (
            "explorerSnapshotResolve",
            ExplorerSnapshotResolveArgs::COMMAND,
        ),
        (
            "explorerSnapshotLocate",
            ExplorerSnapshotLocateArgs::COMMAND,
        ),
        (
            "explorerSnapshotRevalidate",
            ExplorerSnapshotRevalidateArgs::COMMAND,
        ),
        ("explorerSearchStart", ExplorerSearchStartArgs::COMMAND),
        ("explorerSearchStep", ExplorerSearchStepArgs::COMMAND),
        ("explorerSearchCancel", ExplorerSearchCancelArgs::COMMAND),
        ("fsCreateFile", FsCreateFileArgs::COMMAND),
        ("fsCreateDir", FsCreateDirArgs::COMMAND),
        ("fsRename", FsRenameArgs::COMMAND),
        ("fsDelete", FsDeleteArgs::COMMAND),
        ("fsTransfer", FsTransferArgs::COMMAND),
        ("fsCompressZip", FsCompressZipArgs::COMMAND),
        ("fsExtractZip", FsExtractZipArgs::COMMAND),
        ("editorOpenFile", EditorOpenFileArgs::COMMAND),
        ("editorCreateDraft", EditorCreateDraftArgs::COMMAND),
        ("editorSave", EditorSaveArgs::COMMAND),
        ("editorSaveAs", EditorSaveAsArgs::COMMAND),
        ("editorDiffWithDisk", EditorDiffWithDiskArgs::COMMAND),
        ("editorWriteRecovery", EditorRecoveryWriteArgs::COMMAND),
        ("editorListRecoveries", EDITOR_LIST_RECOVERIES_COMMAND),
        ("editorDiscardRecovery", EditorDiscardRecoveryArgs::COMMAND),
        ("editorCloseDraft", EditorCloseDraftArgs::COMMAND),
        ("editorValidateConfig", EditorValidateConfigArgs::COMMAND),
        ("editorFormatJson", EditorFormatJsonArgs::COMMAND),
        (
            "editorRenderMarkdownPreview",
            EditorRenderMarkdownArgs::COMMAND,
        ),
        ("notesListTree", NOTES_LIST_TREE_COMMAND),
        ("notesEnsureDefaultPage", NOTES_ENSURE_DEFAULT_PAGE_COMMAND),
        ("notesCreateNotebook", NOTES_CREATE_NOTEBOOK_COMMAND),
        ("notesRenameNotebook", NOTES_RENAME_NOTEBOOK_COMMAND),
        ("notesDeleteNotebook", NOTES_DELETE_NOTEBOOK_COMMAND),
        ("notesCreateSection", NOTES_CREATE_SECTION_COMMAND),
        ("notesRenameSection", NOTES_RENAME_SECTION_COMMAND),
        ("notesDeleteSection", NOTES_DELETE_SECTION_COMMAND),
        ("notesCreatePage", NOTES_CREATE_PAGE_COMMAND),
        ("notesRenamePage", NOTES_RENAME_PAGE_COMMAND),
        ("notesDeletePage", NOTES_DELETE_PAGE_COMMAND),
        ("notesReorderSections", NOTES_REORDER_SECTIONS_COMMAND),
        ("notesMoveSection", NOTES_MOVE_SECTION_COMMAND),
        ("notesReorderPages", NOTES_REORDER_PAGES_COMMAND),
        ("notesMovePage", NOTES_MOVE_PAGE_COMMAND),
        ("notesDuplicatePage", NOTES_DUPLICATE_PAGE_COMMAND),
        ("notesListTrash", NOTES_LIST_TRASH_COMMAND),
        ("notesEmptyTrash", NOTES_EMPTY_TRASH_COMMAND),
        ("notesRestoreNotebook", NOTES_RESTORE_NOTEBOOK_COMMAND),
        ("notesRestoreSection", NOTES_RESTORE_SECTION_COMMAND),
        ("notesRestorePage", NOTES_RESTORE_PAGE_COMMAND),
        ("notesSearchNotebook", NOTES_SEARCH_NOTEBOOK_COMMAND),
        ("notesListReferences", NOTES_LIST_REFERENCES_COMMAND),
        ("notesCheckSources", NOTES_CHECK_SOURCES_COMMAND),
        ("notesRelinkSource", NOTES_RELINK_SOURCE_COMMAND),
        ("notesLoadPage", NOTES_LOAD_PAGE_COMMAND),
        ("notesSavePagePatch", NOTES_SAVE_PAGE_PATCH_COMMAND),
        ("notesAppendDocRef", NOTES_APPEND_DOC_REF_COMMAND),
        (
            "notesRegisterLinkedAttachment",
            NOTES_REGISTER_LINKED_ATTACHMENT_COMMAND,
        ),
        ("notesProbeFileUri", NOTES_PROBE_FILE_URI_COMMAND),
        ("notesIngestFileUri", NOTES_INGEST_FILE_URI_COMMAND),
        ("notesExportOvnote", NOTES_EXPORT_OVNOTE_COMMAND),
        ("notesImportOvnote", NOTES_IMPORT_OVNOTE_COMMAND),
        ("notesExportMarkdownDir", NOTES_EXPORT_MARKDOWN_DIR_COMMAND),
    ]
    .map(|(key, command)| format!("  {key}: {command:?},\n"))
    .concat();
    let core = format!("{HEADER}{core_types}export type CoreCommandMap = {{\n{core_commands}}};\nexport const CORE_COMMANDS = {{\n{command_names}}} as const;\n");
    use omniview_viewer_text::csv::{
        CsvColumnStats, CsvNumberFormat, CsvRow, CsvSortDirection, CsvSortStatus, CsvStatsStatus,
        CsvWindowArgs, CsvWindowBody, CsvWindowMeta,
    };
    use omniview_viewer_text::diff::{
        DiffInlineSpan, DiffRow, DiffRowInline, DiffRowKind, DiffStatus, DiffWindowArgs,
        DiffWindowBody, DiffWindowMeta,
    };
    let text_types = [
        declaration::<CsvSortDirection>(&cfg),
        declaration::<CsvSortStatus>(&cfg),
        declaration::<CsvStatsStatus>(&cfg),
        declaration::<CsvNumberFormat>(&cfg),
        declaration::<CsvColumnStats>(&cfg),
        declaration::<CsvRow>(&cfg),
        declaration::<CsvWindowBody>(&cfg),
        declaration::<CsvWindowArgs>(&cfg),
        declaration::<CsvWindowMeta>(&cfg),
        declaration::<DiffStatus>(&cfg),
        declaration::<DiffRowKind>(&cfg),
        declaration::<DiffInlineSpan>(&cfg),
        declaration::<DiffRowInline>(&cfg),
        declaration::<DiffRow>(&cfg),
        declaration::<DiffWindowBody>(&cfg),
        declaration::<DiffWindowArgs>(&cfg),
        declaration::<DiffWindowMeta>(&cfg),
        declaration::<ReadViewportArgs>(&cfg),
        declaration::<omniview_viewer_text::TextLineEnding>(&cfg),
        declaration::<omniview_viewer_text::GzipStatus>(&cfg),
        declaration::<TextLineSlice>(&cfg),
        declaration::<TextViewportResponse>(&cfg),
        declaration::<TextDocumentInfo>(&cfg),
        declaration::<TailPollKind>(&cfg),
        declaration::<TextTailPollResponse>(&cfg),
        declaration::<SetEncodingArgs>(&cfg),
        declaration::<ReadContextLinesArgs>(&cfg),
        declaration::<ReadLinesArgs>(&cfg),
        declaration::<ReadFullLineArgs>(&cfg),
        declaration::<FindNextArgs>(&cfg),
        declaration::<FilterCombineMode>(&cfg),
        declaration::<TextSearchArgs>(&cfg),
        declaration::<MdAnchorTarget>(&cfg),
        declaration::<MdBlockDescriptor>(&cfg),
        declaration::<MdHeadingIndex>(&cfg),
        declaration::<MdDocumentIndexResponse>(&cfg),
        declaration::<MdChunkRenderResult>(&cfg),
        declaration::<MdIndexArgs>(&cfg),
        declaration::<MdRenderChunkArgs>(&cfg),
        declaration::<MdSearchArgs>(&cfg),
        declaration::<MdSearchHit>(&cfg),
        declaration::<MdSearchResponse>(&cfg),
        declaration::<TextIndexCompleted>(&cfg),
        declaration::<TextSearchCompleted>(&cfg),
    ]
    .concat();
    let text_actions = [
        action_entry::<CsvWindowArgs, CsvWindowMeta>(&cfg, CsvWindowArgs::ACTION),
        action_entry::<DiffWindowArgs, DiffWindowMeta>(&cfg, DiffWindowArgs::ACTION),
        action_entry::<TextSearchArgs, ()>(&cfg, TextSearchArgs::ACTION),
        action_entry::<(), TextDocumentInfo>(&cfg, GET_INFO_ACTION),
        request_action(
            &cfg,
            ReadViewportArgs::ACTION,
            TextViewerSession::read_viewport_args,
        ),
        request_action(
            &cfg,
            SetEncodingArgs::ACTION,
            TextViewerSession::set_encoding_args,
        ),
        request_action(
            &cfg,
            ReadContextLinesArgs::ACTION,
            TextViewerSession::read_context_lines_args,
        ),
        request_action(
            &cfg,
            ReadLinesArgs::ACTION,
            TextViewerSession::read_lines_args,
        ),
        request_action(
            &cfg,
            ReadFullLineArgs::ACTION,
            TextViewerSession::read_full_line_args,
        ),
        action_entry::<(), TextTailPollResponse>(&cfg, POLL_TAIL_ACTION),
        request_action(
            &cfg,
            FindNextArgs::ACTION,
            TextViewerSession::find_next_args,
        ),
        action_entry::<MdIndexArgs, MdDocumentIndexResponse>(&cfg, MdIndexArgs::ACTION),
        action_entry::<MdRenderChunkArgs, MdChunkRenderResult>(&cfg, MdRenderChunkArgs::ACTION),
        action_entry::<MdSearchArgs, MdSearchResponse>(&cfg, MdSearchArgs::ACTION),
    ]
    .concat();
    let text = format!("{HEADER}import type {{ CollationKind }} from './core';\n\n{text_types}export type TextActionMap = {{\n{text_actions}}};\nexport const TEXT_EVENT_TOPICS = {{ indexCompleted: {:?}, searchCompleted: {:?} }} as const;\n", TextIndexCompleted::TOPIC, TextSearchCompleted::TOPIC);
    let insight_types = [
        declaration::<insights::LogLevelCounts>(&cfg),
        declaration::<insights::TextFilterQuery>(&cfg),
        declaration::<insights::TextFilterSummary>(&cfg),
        declaration::<insights::TextFilteredViewportResponse>(&cfg),
        declaration::<insights::TextTimestampJumpResponse>(&cfg),
        declaration::<insights::MinimapBucket>(&cfg),
        declaration::<insights::TextMinimapResponse>(&cfg),
        declaration::<insights::TimeHistogramBucket>(&cfg),
        declaration::<insights::TextTimeHistogramResponse>(&cfg),
        declaration::<insights::TextExcerptSource>(&cfg),
        declaration::<insights::TextExcerptFormat>(&cfg),
        declaration::<insights::ExcerptBookmarkMeta>(&cfg),
        declaration::<insights::TextExcerptOptions>(&cfg),
        declaration::<insights::TextExportExcerptResponse>(&cfg),
        declaration::<insights::JsonLazyKind>(&cfg),
        declaration::<insights::JsonLazyChild>(&cfg),
        declaration::<insights::TextJsonChildrenResponse>(&cfg),
        declaration::<insights::TextJsonNodeSliceResponse>(&cfg),
        declaration::<insights::JsonSearchMatchIn>(&cfg),
        declaration::<insights::JsonSearchPathSegment>(&cfg),
        declaration::<insights::JsonSearchHit>(&cfg),
        declaration::<insights::TextJsonSearchResponse>(&cfg),
        declaration::<FilterApplyArgs>(&cfg),
        declaration::<ReadFilteredViewportArgs>(&cfg),
        declaration::<JsonInspectChildrenArgs>(&cfg),
        declaration::<JsonReadNodeArgs>(&cfg),
        declaration::<JsonSearchArgs>(&cfg),
        declaration::<JumpTimestampArgs>(&cfg),
        declaration::<MinimapArgs>(&cfg),
        declaration::<TimeHistogramArgs>(&cfg),
        declaration::<BuildExcerptArgs>(&cfg),
    ]
    .concat();
    let insight_actions = [
        insights_action(
            &cfg,
            FilterApplyArgs::ACTION,
            |s, b, a: FilterApplyArgs, c| {
                s.start_filter_progressive(b, a.query, c)
                    .map(|(summary, _)| summary)
            },
        ),
        insights_action(&cfg, FILTER_STATUS_ACTION, |s, b, (): (), _| {
            Ok(s.filter_status(b))
        }),
        insights_action(
            &cfg,
            ReadFilteredViewportArgs::ACTION,
            |s, b, a: ReadFilteredViewportArgs, _| {
                s.read_filtered_viewport(b, a.start_index, a.line_count, a.col_start, a.max_cols)
            },
        ),
        insights_action(
            &cfg,
            JsonInspectChildrenArgs::ACTION,
            |s, b, a: JsonInspectChildrenArgs, _| {
                s.inspect_json_children(
                    b,
                    a.start_byte,
                    a.end_byte,
                    a.offset,
                    a.limit,
                    a.preview_chars,
                )
            },
        ),
        insights_action(
            &cfg,
            JsonReadNodeArgs::ACTION,
            |s, b, a: JsonReadNodeArgs, _| {
                s.read_json_node(b, a.start_byte, a.end_byte, a.max_bytes)
            },
        ),
        insights_action(
            &cfg,
            JsonSearchArgs::ACTION,
            |s, b, a: JsonSearchArgs, c| s.search_json(b, &a.query, a.case_sensitive, a.limit, c),
        ),
        insights_action(
            &cfg,
            JumpTimestampArgs::ACTION,
            |s, b, a: JumpTimestampArgs, _| s.jump_to_timestamp(b, &a.query),
        ),
        insights_action(&cfg, MinimapArgs::ACTION, |s, b, a: MinimapArgs, c| {
            s.compute_minimap(b, a.bucket_count, c)
        }),
        insights_action(
            &cfg,
            TimeHistogramArgs::ACTION,
            |s, b, a: TimeHistogramArgs, c| {
                s.compute_time_histogram_with_options(
                    b,
                    a.bucket_count,
                    a.start_ts_ms,
                    a.end_ts_ms,
                    a.use_active_filter,
                    c,
                )
            },
        ),
        insights_action(
            &cfg,
            BuildExcerptArgs::ACTION,
            |s, b, a: BuildExcerptArgs, _| {
                s.build_excerpt_with_options(
                    b,
                    a.source,
                    &a.bookmark_lines,
                    a.sanitize,
                    a.max_lines,
                    &a.options,
                )
            },
        ),
    ]
    .concat();
    let insight_file = format!("{HEADER}import type {{ FilterCombineMode, TextLineSlice }} from './text';\n\n{insight_types}export type TextInsightsActionMap = {{\n{insight_actions}}};\n");
    let pdf_types = [
        declaration::<PdfPageMetric>(&cfg),
        declaration::<PdfOutlineItem>(&cfg),
        declaration::<PdfDocumentMetadata>(&cfg),
        declaration::<PdfAttachmentItem>(&cfg),
        declaration::<PdfDocumentInfo>(&cfg),
        declaration::<PdfInitialInfo>(&cfg),
        declaration::<PdfDocumentDetails>(&cfg),
        declaration::<PdfLinkTarget>(&cfg),
        declaration::<PdfPageLink>(&cfg),
        declaration::<PdfPageAnnotation>(&cfg),
        declaration::<PdfDocumentAnnotationItem>(&cfg),
        declaration::<PdfContentBox>(&cfg),
        declaration::<PdfTextSpan>(&cfg),
        declaration::<PdfSearchMatchRect>(&cfg),
        declaration::<PdfSearchMatch>(&cfg),
        declaration::<PdfSearchResponse>(&cfg),
        declaration::<PdfSearchProgress>(&cfg),
        declaration::<UnlockArgs>(&cfg),
        declaration::<PrefetchPagesArgs>(&cfg),
        declaration::<PageIndexArgs>(&cfg),
        declaration::<PdfSearchArgs>(&cfg),
        declaration::<PdfSearchDetailedArgs>(&cfg),
        declaration::<PdfSignatureItem>(&cfg),
        declaration::<PdfSignatureInfo>(&cfg),
    ]
    .concat();
    let pdf_actions = [
        action_entry::<(), PdfDocumentInfo>(&cfg, PDF_GET_INFO_ACTION),
        action_entry::<(), PdfInitialInfo>(&cfg, PDF_GET_INITIAL_INFO_ACTION),
        action_entry::<(), PdfDocumentDetails>(&cfg, PDF_GET_DOCUMENT_DETAILS_ACTION),
        pdf_action(&cfg, UnlockArgs::ACTION, PdfViewerSession::unlock_args),
        pdf_action_arc(
            &cfg,
            PrefetchPagesArgs::ACTION,
            PdfViewerSession::prefetch_pages_args,
        ),
        pdf_action(
            &cfg,
            PageIndexArgs::GET_PAGE_TEXT_ACTION,
            PdfViewerSession::get_page_text_args,
        ),
        pdf_action(
            &cfg,
            PageIndexArgs::GET_PAGE_CONTENT_BOX_ACTION,
            PdfViewerSession::get_page_content_box_args,
        ),
        pdf_action(
            &cfg,
            PageIndexArgs::GET_PAGE_LINKS_ACTION,
            PdfViewerSession::get_page_links_args,
        ),
        pdf_action(
            &cfg,
            PageIndexArgs::GET_PAGE_ANNOTATIONS_ACTION,
            PdfViewerSession::get_page_annotations_args,
        ),
        action_entry::<(), Vec<PdfDocumentAnnotationItem>>(&cfg, LIST_ALL_ANNOTATIONS_ACTION),
        action_entry::<(), PdfSignatureInfo>(&cfg, GET_SIGNATURES_ACTION),
        pdf_action_arc_ctx(&cfg, PdfSearchArgs::ACTION, PdfViewerSession::search_args),
        pdf_action_ctx(
            &cfg,
            PdfSearchDetailedArgs::ACTION,
            PdfViewerSession::search_detailed_args,
        ),
    ]
    .concat();
    let pdf = format!("{HEADER}{pdf_types}export type PdfActionMap = {{\n{pdf_actions}}};\nexport const PDF_EVENT_TOPICS = {{ searchProgress: {:?} }} as const;\n", PdfSearchProgress::TOPIC);
    let image_types = [
        declaration::<ImageExifMetadata>(&cfg),
        declaration::<ImageDocumentInfo>(&cfg),
        declaration::<ImageSiblingItem>(&cfg),
        declaration::<ImageSiblingSort>(&cfg),
        declaration::<ImageSiblingWindowKey>(&cfg),
        declaration::<ImageSiblingWindowArgs>(&cfg),
        declaration::<ImageSiblingWindow>(&cfg),
        declaration::<ImagePrefetchArgs>(&cfg),
    ]
    .concat();
    let image_actions = [
        action_entry::<(), ImageDocumentInfo>(&cfg, IMAGE_GET_INFO_ACTION),
        action_entry::<(), Vec<ImageSiblingItem>>(&cfg, IMAGE_LIST_SIBLINGS_ACTION),
        image_action_ctx(
            &cfg,
            ImageSiblingWindowArgs::ACTION,
            ImageViewerSession::sibling_window,
        ),
    ]
    .concat();
    let image_provider_actions = [image_provider_action(
        &cfg,
        ImagePrefetchArgs::ACTION,
        ImageViewerProvider::prefetch_args,
    )]
    .concat();
    let image = format!(
        "{HEADER}import type {{ CollationKind }} from './core';\n\n{image_types}export type ImageActionMap = {{\n{image_actions}}};\nexport type ImageProviderActionMap = {{\n{image_provider_actions}}};\n"
    );
    let office_types = [
        declaration::<OfficeKind>(&cfg),
        declaration::<SheetMeta>(&cfg),
        declaration::<SheetCellStyle>(&cfg),
        declaration::<SheetMergeRange>(&cfg),
        declaration::<SheetFormulaCell>(&cfg),
        declaration::<SheetRangeResponse>(&cfg),
        declaration::<SheetSearchHit>(&cfg),
        declaration::<SheetSearchResponse>(&cfg),
        declaration::<SheetDataEdgeResponse>(&cfg),
        declaration::<DocxOutlineItem>(&cfg),
        declaration::<DocxBlockDescriptor>(&cfg),
        declaration::<DocxChunkRenderResult>(&cfg),
        declaration::<DocxRenderChunkArgs>(&cfg),
        declaration::<DocxPageLayout>(&cfg),
        declaration::<PptxSlideSummary>(&cfg),
        declaration::<PptxTitleScanResponse>(&cfg),
        declaration::<PptxSlideContent>(&cfg),
        declaration::<PptxSearchHit>(&cfg),
        declaration::<PptxSearchResponse>(&cfg),
        declaration::<OfficeDocumentInfo>(&cfg),
        declaration::<ProjectSheetArgs>(&cfg),
        declaration::<ProjectedRangeArgs>(&cfg),
        declaration::<SheetProjection>(&cfg),
        declaration::<SheetRangeArgs>(&cfg),
        declaration::<GetSlideArgs>(&cfg),
        declaration::<SheetSearchArgs>(&cfg),
        declaration::<PptxSearchArgs>(&cfg),
        declaration::<PptxScanTitlesArgs>(&cfg),
        declaration::<SheetDataEdgeArgs>(&cfg),
    ]
    .concat();
    let office_actions = [
        action_entry::<(), OfficeDocumentInfo>(&cfg, OFFICE_GET_INFO_ACTION),
        action_entry::<(), Vec<DocxBlockDescriptor>>(&cfg, DOCX_BLOCKS_ACTION),
        action_entry::<DocxRenderChunkArgs, DocxChunkRenderResult>(
            &cfg,
            DocxRenderChunkArgs::ACTION,
        ),
        office_action_ctx(
            &cfg,
            ProjectSheetArgs::ACTION,
            OfficeViewerSession::project_sheet_args,
        ),
        office_action_ctx(
            &cfg,
            ProjectedRangeArgs::ACTION,
            OfficeViewerSession::projected_range_args,
        ),
        office_action_ctx(
            &cfg,
            SheetRangeArgs::ACTION,
            OfficeViewerSession::read_sheet_range_args,
        ),
        office_action(
            &cfg,
            GetSlideArgs::ACTION,
            OfficeViewerSession::get_slide_args,
        ),
        office_action_ctx(
            &cfg,
            SheetSearchArgs::ACTION,
            OfficeViewerSession::search_sheet_args,
        ),
        office_action_ctx(
            &cfg,
            PptxSearchArgs::ACTION,
            OfficeViewerSession::search_pptx_args,
        ),
        office_action_ctx(
            &cfg,
            PptxScanTitlesArgs::ACTION,
            OfficeViewerSession::scan_pptx_titles_args,
        ),
        office_action_ctx(
            &cfg,
            SheetDataEdgeArgs::ACTION,
            OfficeViewerSession::find_sheet_data_edge_args,
        ),
    ]
    .concat();
    let office =
        format!("{HEADER}{office_types}export type OfficeActionMap = {{\n{office_actions}}};\n");
    let epub_types = [
        declaration::<EpubSpineItem>(&cfg),
        declaration::<EpubTocItem>(&cfg),
        declaration::<EpubBookInfo>(&cfg),
        declaration::<EpubRootElement>(&cfg),
        declaration::<EpubChapterRoot>(&cfg),
        declaration::<EpubChapterMeta>(&cfg),
        declaration::<EpubResolvedLocation>(&cfg),
        declaration::<EpubSearchHit>(&cfg),
        declaration::<EpubSearchResponse>(&cfg),
        declaration::<ReadChapterArgs>(&cfg),
        declaration::<ResolveCfiArgs>(&cfg),
        declaration::<SearchArgs>(&cfg),
        declaration::<EpubMediaOverlaySegment>(&cfg),
        declaration::<EpubMediaOverlayTimeline>(&cfg),
    ]
    .concat();
    let epub_actions = [
        action_entry::<(), EpubBookInfo>(&cfg, EPUB_GET_BOOK_INFO_ACTION),
        action_entry::<(), EpubMediaOverlayTimeline>(&cfg, EPUB_GET_MEDIA_OVERLAY_ACTION),
        epub_action(
            &cfg,
            ReadChapterArgs::ACTION,
            EpubViewerSession::read_chapter_meta_args,
        ),
        epub_action(
            &cfg,
            ResolveCfiArgs::ACTION,
            EpubViewerSession::resolve_cfi_args,
        ),
        epub_action_ctx(&cfg, SearchArgs::ACTION, EpubViewerSession::search_args),
    ]
    .concat();
    let epub = format!("{HEADER}{epub_types}export type EpubActionMap = {{\n{epub_actions}}};\n");
    let fixtures = format!("{HEADER}import type {{ AdSlotConfig, DocOpenResponse, AnchorCoordinate, AppError, EngineEvent, EntitlementStatus, PluginStatus, RecentFileSummary, DocBookmarkItem }} from './core';\nimport type {{ TextViewportResponse, TextDocumentInfo, TextTailPollResponse }} from './text';\nimport type {{ PdfContentBox, PdfDocumentAnnotationItem, PdfDocumentInfo, PdfPageLink, PdfSearchProgress, PdfSearchResponse, PdfTextSpan }} from './pdf';\nimport type {{ ImageDocumentInfo, ImageSiblingItem, ImageSiblingWindow }} from './image';\nimport type {{ OfficeDocumentInfo, PptxSlideContent, SheetRangeResponse }} from './office';\nimport type {{ EpubBookInfo, EpubChapterMeta, EpubResolvedLocation, EpubSearchResponse }} from './epub';\n\nexport const samples = {} satisfies {{\n  documents: DocOpenResponse[];\n  anchors: AnchorCoordinate[];\n  viewport: TextViewportResponse;\n  textInfo: TextDocumentInfo;\n  tailStates: TextTailPollResponse[];\n  pdfInfo: PdfDocumentInfo;\n  pdfLinks: PdfPageLink[];\n  pdfAnnotations: PdfDocumentAnnotationItem[];\n  pdfContentBox: PdfContentBox;\n  pdfTextSpans: PdfTextSpan[];\n  pdfSearchResponse: PdfSearchResponse;\n  pdfSearchProgress: PdfSearchProgress;\n  pdfSearchProgressEvent: EngineEvent;\n  imageInfo: ImageDocumentInfo;\n  imageSiblings: ImageSiblingItem[];\n  imageSiblingWindow: ImageSiblingWindow;\n  officeInfos: OfficeDocumentInfo[];\n  officeSheetRange: SheetRangeResponse;\n  officeSlide: PptxSlideContent;\n  epubInfo: EpubBookInfo;\n  epubChapterMeta: EpubChapterMeta;\n  epubResolvedLocation: EpubResolvedLocation;\n  epubSearch: EpubSearchResponse;\n  entitlementStatuses: EntitlementStatus[];\n  adSlotConfig: AdSlotConfig;\n  pluginStatuses: PluginStatus[];\n  events: EngineEvent[];\n  recentFiles: RecentFileSummary[];\n  bookmarks: DocBookmarkItem[];\n  error: AppError;\n  oversizedU64Json: string;\n}};\n", serde_json::to_string_pretty(&samples()).unwrap());
    BTreeMap::from([
        ("core.ts", core),
        ("text.ts", text),
        ("insights.ts", insight_file),
        ("pdf.ts", pdf),
        ("image.ts", image),
        ("office.ts", office),
        ("epub.ts", epub),
        ("fixtures.ts", fixtures),
    ])
}

fn export(check: bool) -> Result<(), Box<dyn Error>> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/desktop/src/generated");
    export_at(check, &root)
}

fn export_at(check: bool, root: &Path) -> Result<(), Box<dyn Error>> {
    let files = outputs();
    let mut stale = Vec::new();
    for (name, text) in &files {
        let path = root.join(name);
        if check {
            if fs::read_to_string(&path)
                .ok()
                .map(|s| s.replace("\r\n", "\n"))
                .as_deref()
                != Some(text.as_str())
            {
                stale.push(name.to_string());
            }
        } else {
            fs::create_dir_all(root)?;
            fs::write(path, text)?;
        }
    }
    if check && root.is_dir() {
        for file in fs::read_dir(root)? {
            let name = file?.file_name().to_string_lossy().into_owned();
            if name.ends_with(".ts") && !files.contains_key(name.as_str()) {
                stale.push(name);
            }
        }
    }
    if !stale.is_empty() {
        return Err(format!(
            "IPC generated files differ: {}. Run pnpm ipc:generate.",
            stale.join(", ")
        )
        .into());
    }
    println!(
        "IPC type generation {} ({} files).",
        if check { "verified" } else { "updated" },
        files.len()
    );
    Ok(())
}

struct Sandbox(PathBuf);
impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Host {
    root: PathBuf,
    secrets: Mutex<HashMap<String, String>>,
}
impl PlatformHost for Host {
    fn platform_kind(&self) -> PlatformKind {
        PlatformKind::Other("ipc-contract".into())
    }
    fn form_factor(&self) -> FormFactor {
        FormFactor::Desktop
    }
    fn plugin_policy(&self) -> PluginPolicy {
        PluginPolicy::DynamicDownload
    }
    fn device_id(&self) -> &str {
        "ipc-contract"
    }
    fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError> {
        omniview_vfs::uri_from_local_path(&self.root.join("data"))
    }
    fn cache_dir_uri(&self) -> Result<ResourceUri, AppError> {
        omniview_vfs::uri_from_local_path(&self.root.join("cache"))
    }
    fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError> {
        omniview_vfs::uri_from_local_path(&self.root.join("plugins"))
    }
    fn log_dir_uri(&self) -> Result<ResourceUri, AppError> {
        omniview_vfs::uri_from_local_path(&self.root.join("logs"))
    }
    fn system_locale(&self) -> Option<String> {
        None
    }
    fn secure_store_get(&self, key: &str) -> Result<Option<String>, AppError> {
        Ok(self.secrets.lock().unwrap().get(key).cloned())
    }
    fn secure_store_set(&self, key: &str, value: &str) -> Result<(), AppError> {
        self.secrets
            .lock()
            .unwrap()
            .insert(key.into(), value.into());
        Ok(())
    }
    fn register_platform_vfs_providers(&self) -> Vec<Box<dyn VfsProvider>> {
        Vec::new()
    }
    fn bundled_resource_dir_uri(&self) -> Result<Option<ResourceUri>, AppError> {
        let Some(dir) = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
            .map(|root| root.join("apps/desktop/src-tauri/resources"))
            .filter(|dir| dir.is_dir())
        else {
            return Ok(None);
        };
        Ok(Some(omniview_vfs::uri_from_local_path(&dir)?))
    }
}
#[derive(Default)]
struct Sink(Mutex<Vec<EngineEvent>>);
impl EventSink for Sink {
    fn emit(&self, event: EngineEvent) {
        self.0.lock().unwrap().push(event);
    }
}

fn dispatch(
    engine: &OmniViewEngine,
    request: &Value,
    fixture_root: &Path,
    sink: &Sink,
    task_probe: &mut Option<CancelToken>,
) -> Result<Value, AppError> {
    let args = request.get("args").cloned().unwrap_or(Value::Null);
    let invalid = |e| AppError::internal(format!("ipc_contract_args: {e}"));
    match request["command"].as_str().unwrap_or_default() {
        // A deterministic registered task lets the client cancel a live token without timing a search.
        "contract.task_probe_start" => {
            let args: RequestCancelArgs = serde_json::from_value(args).map_err(invalid)?;
            *task_probe = Some(engine.register_cancellable_task(args.request_id));
            Ok(Value::Null)
        }
        "contract.task_probe_status" => Ok(json!({
            "cancelled": task_probe.as_ref().map(CancelToken::is_cancelled),
            "active_requests": engine.active_cancellable_task_count(),
        })),
        "contract.task_probe_release" => {
            drop(task_probe.take());
            Ok(Value::Null)
        }
        "contract.take_events" => {
            // Read activity first: if zero, a subsequent drain contains all completed search batches.
            let active_requests = engine.active_cancellable_task_count();
            Ok(
                json!({"active_requests": active_requests, "events": std::mem::take(&mut *sink.0.lock().unwrap())}),
            )
        }
        // Browser QA needs real decoder inputs, not the lossy text/size probes below. Only
        // the runner chooses the destination; the JS harness consumes and unlinks it once.
        "contract.stage_asset" => {
            let path = args["path"]
                .as_str()
                .ok_or_else(|| AppError::internal("missing path"))?;
            let query = args["query"].as_str();
            let asset = if args["epub"] == true {
                engine.read_epub_asset_path(path, query)
            } else {
                engine.read_asset_uri(path, query)
            }
            .ok_or_else(|| AppError::internal("unmatched asset"))??;
            let name = uuid::Uuid::new_v4().to_string();
            fs::write(fixture_root.join("cache").join(&name), asset.bytes)
                .map_err(|_| AppError::internal("stage asset"))?;
            Ok(json!({"name": name, "mime": asset.mime}))
        }
        "contract.paste_text" => {
            let text = args["text"]
                .as_str()
                .filter(|text| text.len() <= 8192)
                .ok_or_else(|| AppError::internal("invalid paste sample"))?;
            let name = args["name"].as_str().unwrap_or("clipboard.txt");
            serde_json::to_value(engine.doc_open_ephemeral(
                name,
                text.as_bytes().to_vec(),
                false,
            )?)
            .map_err(invalid)
        }
        "contract.read_doc_asset" => {
            let doc_id = args["docId"]
                .as_u64()
                .ok_or_else(|| AppError::internal("missing docId"))?;
            let sub_path = args["subPath"]
                .as_str()
                .ok_or_else(|| AppError::internal("missing subPath"))?;
            let query = args["query"].as_str();
            let request_id = args["requestId"].as_u64().unwrap_or(0);
            let payload = engine.read_doc_asset(doc_id, sub_path, query, request_id)?;
            Ok(json!({
                "mime": payload.mime,
                "text": String::from_utf8_lossy(&payload.bytes),
                "byteLen": payload.bytes.len(),
            }))
        }
        "contract.read_asset_uri" => {
            fn png_dimensions(bytes: &[u8]) -> Option<[u32; 2]> {
                if bytes.len() >= 24
                    && &bytes[0..8] == b"\x89PNG\r\n\x1a\n"
                    && &bytes[12..16] == b"IHDR"
                {
                    let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
                    let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
                    Some([w, h])
                } else {
                    None
                }
            }
            let path = args["path"]
                .as_str()
                .ok_or_else(|| AppError::internal("missing path"))?;
            let query = args["query"].as_str();
            match engine.read_asset_uri(path, query) {
                None => Ok(json!({ "matched": false })),
                Some(Ok(asset)) => Ok(json!({
                    "matched": true,
                    "ok": true,
                    "mime": asset.mime,
                    "byteLen": asset.bytes.len(),
                    "text": String::from_utf8_lossy(&asset.bytes),
                    "magicHex": asset.bytes.iter().take(4).map(|b| format!("{b:02x}")).collect::<String>(),
                    "pngSize": png_dimensions(&asset.bytes),
                })),
                Some(Err(err)) => Ok(json!({
                    "matched": true,
                    "ok": false,
                    "error": err,
                })),
            }
        }
        "contract.read_epub_asset_path" => {
            let path = args["path"]
                .as_str()
                .ok_or_else(|| AppError::internal("missing path"))?;
            let query = args["query"].as_str();
            match engine.read_epub_asset_path(path, query) {
                None => Ok(json!({ "matched": false })),
                Some(Ok(asset)) => Ok(json!({
                    "matched": true,
                    "ok": true,
                    "mime": asset.mime,
                    "byteLen": asset.bytes.len(),
                    "text": String::from_utf8_lossy(&asset.bytes),
                    "magicHex": asset.bytes.iter().take(4).map(|b| format!("{b:02x}")).collect::<String>(),
                })),
                Some(Err(err)) => Ok(json!({
                    "matched": true,
                    "ok": false,
                    "error": err,
                })),
            }
        }
        "contract.emit_plugin_events" => {
            sink.emit(EngineEvent::PluginDownloadProgress {
                plugin_id: PDFIUM_PLUGIN_ID.into(),
                received_bytes: 512,
                total_bytes: Some(1024),
            });
            sink.emit(EngineEvent::PluginCrashed {
                plugin_id: PDFIUM_PLUGIN_ID.into(),
                doc_id: 9,
            });
            Ok(Value::Null)
        }
        RequestCancelArgs::COMMAND => {
            engine.request_cancel_args(serde_json::from_value(args).map_err(invalid)?);
            Ok(Value::Null)
        }
        // Test-only external edits of one fixed sandbox fixture. Never accepts an OS path/URI.
        // Length changes and byte continuity make Tail detection deterministic without sleeps.
        "contract.mutate_tail" => {
            let path = fixture_root.join("tail.txt");
            let io_error = |e| AppError::internal(format!("ipc_contract_fixture: {e}"));
            match args["operation"].as_str().unwrap_or_default() {
                "append" => fs::OpenOptions::new()
                    .append(true)
                    .open(path)
                    .map_err(io_error)?
                    .write_all(b"\nnext")
                    .map_err(io_error)?,
                "truncate" => fs::write(path, b"z").map_err(io_error)?,
                "replace" => fs::write(path, b"replacement\nrotated").map_err(io_error)?,
                _ => return Err(AppError::internal("ipc_contract_fixture_operation")),
            }
            Ok(Value::Null)
        }
        HISTORY_GET_COMMAND => serde_json::to_value(engine.history_get()?).map_err(invalid),
        HistoryApplyArgs::COMMAND => serde_json::to_value(
            engine.history_apply(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        WorkspaceSaveArgs::COMMAND => Ok(Value::Bool(
            engine.workspace_save(serde_json::from_value(args).map_err(invalid)?)?,
        )),
        DocGetIdentityArgs::COMMAND => serde_json::to_value(
            engine.doc_get_identity_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        DocGetResourceStatusArgs::COMMAND => serde_json::to_value(
            engine.doc_get_resource_status_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        DocOpenArgs::COMMAND => {
            let args: DocOpenArgs = serde_json::from_value(args).map_err(invalid)?;
            serde_json::to_value(engine.doc_open_args(args)?).map_err(invalid)
        }
        DocInvokeArgs::COMMAND => {
            engine.doc_invoke_args(serde_json::from_value(args).map_err(invalid)?)
        }
        ProviderInvokeArgs::COMMAND => {
            engine.provider_invoke_args(serde_json::from_value(args).map_err(invalid)?)
        }
        DomainInvokeArgs::COMMAND => {
            engine.domain_invoke_args(serde_json::from_value(args).map_err(invalid)?)
        }
        DocSetActiveArgs::COMMAND => {
            engine.doc_set_active_args(serde_json::from_value(args).map_err(invalid)?);
            Ok(Value::Null)
        }
        DocCloseArgs::COMMAND => {
            engine.doc_close_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        DOC_BEGIN_READING_EPOCH_COMMAND => Ok(serde_json::json!(engine.doc_begin_reading_epoch()?)),
        DocSaveReadingStateArgs::COMMAND => {
            engine.doc_save_reading_state_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        DocListRecentArgs::COMMAND => serde_json::to_value(
            engine.doc_list_recent_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        DocRemoveRecentArgs::COMMAND => {
            engine.doc_remove_recent_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        DOC_CLEAR_RECENT_COMMAND => {
            engine.doc_clear_recent()?;
            Ok(Value::Null)
        }
        DocListBookmarksArgs::COMMAND => serde_json::to_value(
            engine.doc_list_bookmarks_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        DocApplyBookmarkIntentArgs::COMMAND => serde_json::to_value(
            engine
                .doc_apply_bookmark_intent_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        DocUpsertBookmarkArgs::COMMAND => serde_json::to_value(
            engine.doc_upsert_bookmark_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        DocDeleteBookmarkArgs::COMMAND => serde_json::to_value(
            engine.doc_delete_bookmark_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        DocClearBookmarksArgs::COMMAND => serde_json::to_value(
            engine.doc_clear_bookmarks_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        PrefsGetArgs::COMMAND => {
            let parsed: PrefsGetArgs = serde_json::from_value(args).map_err(invalid)?;
            serde_json::to_value(engine.prefs_get_args(parsed)?).map_err(invalid)
        }
        PrefsSetArgs::COMMAND => {
            let parsed: PrefsSetArgs = serde_json::from_value(args).map_err(invalid)?;
            engine.prefs_set_args(parsed)?;
            Ok(Value::Null)
        }
        ENTITLEMENT_STATUS_COMMAND => {
            serde_json::to_value(engine.entitlement_status()).map_err(invalid)
        }
        EntitlementApplyTokenArgs::COMMAND => {
            let parsed: EntitlementApplyTokenArgs =
                serde_json::from_value(args).map_err(invalid)?;
            serde_json::to_value(engine.entitlement_apply_token_args(parsed)?).map_err(invalid)
        }
        ENTITLEMENT_CLEAR_TOKEN_COMMAND => {
            serde_json::to_value(engine.entitlement_clear_token()?).map_err(invalid)
        }
        AD_SLOT_CONFIG_COMMAND => serde_json::to_value(engine.ad_slot_config()).map_err(invalid),
        PluginStatusArgs::COMMAND => serde_json::to_value(
            engine.plugin_status_args(serde_json::from_value(args).map_err(invalid)?),
        )
        .map_err(invalid),
        PluginInstallArgs::COMMAND => serde_json::to_value(
            engine.plugin_install_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        EXPLORER_LOCATIONS_COMMAND => {
            serde_json::to_value(engine.explorer_locations()?).map_err(invalid)
        }
        ExplorerSnapshotOpenArgs::COMMAND => serde_json::to_value(
            engine.explorer_snapshot_open_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        ExplorerSnapshotWindowArgs::COMMAND => serde_json::to_value(
            engine.explorer_snapshot_window_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        ExplorerSnapshotCloseArgs::COMMAND => {
            engine.explorer_snapshot_close_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        ExplorerSnapshotContinueArgs::COMMAND => serde_json::to_value(
            engine
                .explorer_snapshot_continue_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        ExplorerLookupArgs::COMMAND => serde_json::to_value(
            engine.explorer_lookup_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        ExplorerSnapshotResolveArgs::COMMAND => serde_json::to_value(
            engine
                .explorer_snapshot_resolve_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        ExplorerSnapshotLocateArgs::COMMAND => serde_json::to_value(
            engine.explorer_snapshot_locate_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        ExplorerSnapshotRevalidateArgs::COMMAND => {
            serde_json::to_value(engine.explorer_snapshot_revalidate_args(
                serde_json::from_value(args).map_err(invalid)?,
            )?)
            .map_err(invalid)
        }
        ExplorerSearchStartArgs::COMMAND => serde_json::to_value(
            engine.explorer_search_start_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        ExplorerSearchStepArgs::COMMAND => serde_json::to_value(
            engine.explorer_search_step_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        ExplorerSearchCancelArgs::COMMAND => {
            engine.explorer_search_cancel_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        FsCreateFileArgs::COMMAND => serde_json::to_value(
            engine.fs_create_file_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        FsCreateDirArgs::COMMAND => serde_json::to_value(
            engine.fs_create_dir_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        FsRenameArgs::COMMAND => serde_json::to_value(
            engine.fs_rename_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        FsDeleteArgs::COMMAND => serde_json::to_value(
            engine.fs_delete_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        FsTransferArgs::COMMAND => serde_json::to_value(
            engine.fs_transfer_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        FsCompressZipArgs::COMMAND => serde_json::to_value(
            engine.fs_compress_zip_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        FsExtractZipArgs::COMMAND => serde_json::to_value(
            engine.fs_extract_zip_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        EditorOpenFileArgs::COMMAND => serde_json::to_value(
            engine.editor_open_file_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        EditorCreateDraftArgs::COMMAND => serde_json::to_value(
            engine.editor_create_draft_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        EditorSaveArgs::COMMAND => serde_json::to_value(
            engine.editor_save_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        EditorSaveAsArgs::COMMAND => serde_json::to_value(
            engine.editor_save_as_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        EditorDiffWithDiskArgs::COMMAND => serde_json::to_value(
            engine.editor_diff_with_disk_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        EditorRecoveryWriteArgs::COMMAND => serde_json::to_value(
            engine.editor_write_recovery_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        EDITOR_LIST_RECOVERIES_COMMAND => {
            serde_json::to_value(engine.editor_list_recoveries()?).map_err(invalid)
        }
        EditorDiscardRecoveryArgs::COMMAND => serde_json::to_value(
            engine.editor_discard_recovery_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        EditorCloseDraftArgs::COMMAND => serde_json::to_value(
            engine.editor_close_draft_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        EditorValidateConfigArgs::COMMAND => serde_json::to_value(
            engine.editor_validate_config_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        EditorFormatJsonArgs::COMMAND => serde_json::to_value(
            engine.editor_format_json_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        EditorRenderMarkdownArgs::COMMAND => {
            serde_json::to_value(engine.editor_render_markdown_preview_args(
                serde_json::from_value(args).map_err(invalid)?,
            )?)
            .map_err(invalid)
        }
        NOTES_LIST_TREE_COMMAND => serde_json::to_value(engine.notes_list_tree()?).map_err(invalid),
        NOTES_ENSURE_DEFAULT_PAGE_COMMAND => serde_json::to_value(
            engine
                .notes_ensure_default_page_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_CREATE_NOTEBOOK_COMMAND => serde_json::to_value(
            engine.notes_create_notebook_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_RENAME_NOTEBOOK_COMMAND => serde_json::to_value(
            engine.notes_rename_notebook_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_DELETE_NOTEBOOK_COMMAND => {
            engine.notes_delete_notebook_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        NOTES_CREATE_SECTION_COMMAND => serde_json::to_value(
            engine.notes_create_section_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_RENAME_SECTION_COMMAND => serde_json::to_value(
            engine.notes_rename_section_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_DELETE_SECTION_COMMAND => {
            engine.notes_delete_section_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        NOTES_CREATE_PAGE_COMMAND => serde_json::to_value(
            engine.notes_create_page_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_RENAME_PAGE_COMMAND => serde_json::to_value(
            engine.notes_rename_page_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_DELETE_PAGE_COMMAND => {
            engine.notes_delete_page_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        NOTES_REORDER_SECTIONS_COMMAND => {
            engine.notes_reorder_sections_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        NOTES_MOVE_SECTION_COMMAND => serde_json::to_value(
            engine.notes_move_section_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_REORDER_PAGES_COMMAND => {
            engine.notes_reorder_pages_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        NOTES_MOVE_PAGE_COMMAND => serde_json::to_value(
            engine.notes_move_page_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_DUPLICATE_PAGE_COMMAND => serde_json::to_value(
            engine.notes_duplicate_page_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_EMPTY_TRASH_COMMAND => {
            serde_json::to_value(engine.notes_empty_trash()?).map_err(invalid)
        }
        NOTES_LIST_TRASH_COMMAND => {
            serde_json::to_value(engine.notes_list_trash()?).map_err(invalid)
        }
        NOTES_RESTORE_NOTEBOOK_COMMAND => {
            engine.notes_restore_notebook_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        NOTES_RESTORE_SECTION_COMMAND => {
            engine.notes_restore_section_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        NOTES_RESTORE_PAGE_COMMAND => {
            engine.notes_restore_page_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        NOTES_SEARCH_NOTEBOOK_COMMAND => serde_json::to_value(
            engine.notes_search_notebook_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_LIST_REFERENCES_COMMAND => serde_json::to_value(
            engine.notes_list_references_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_CHECK_SOURCES_COMMAND => {
            engine.notes_check_sources_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        NOTES_RELINK_SOURCE_COMMAND => serde_json::to_value(
            engine.notes_relink_source_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_LOAD_PAGE_COMMAND => serde_json::to_value(
            engine.notes_load_page_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_SAVE_PAGE_PATCH_COMMAND => {
            engine.notes_save_page_patch_args(serde_json::from_value(args).map_err(invalid)?)?;
            Ok(Value::Null)
        }
        NOTES_APPEND_DOC_REF_COMMAND => serde_json::to_value(
            engine.notes_append_doc_ref_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_REGISTER_LINKED_ATTACHMENT_COMMAND => {
            serde_json::to_value(engine.notes_register_linked_attachment_args(
                serde_json::from_value(args).map_err(invalid)?,
            )?)
            .map_err(invalid)
        }
        NOTES_PROBE_FILE_URI_COMMAND => serde_json::to_value(
            engine.notes_probe_file_uri_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_INGEST_FILE_URI_COMMAND => serde_json::to_value(
            engine.notes_ingest_file_uri_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_EXPORT_OVNOTE_COMMAND => serde_json::to_value(
            engine.notes_export_ovnote_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_IMPORT_OVNOTE_COMMAND => serde_json::to_value(
            engine.notes_import_ovnote_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        NOTES_EXPORT_MARKDOWN_DIR_COMMAND => serde_json::to_value(
            engine
                .notes_export_markdown_dir_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        _ => Err(AppError::unsupported_action("contract", "unknown-command")),
    }
}

fn crc32_ieee(bytes: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in bytes {
        crc ^= b as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

fn build_stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for &(name, data) in entries {
        let name_bytes = name.as_bytes();
        let crc = crc32_ieee(data);
        let size = data.len() as u32;
        let offset = out.len() as u32;

        // Local file header
        out.extend_from_slice(&0x0403_4B50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0u16.to_le_bytes()); // flags
        out.extend_from_slice(&0u16.to_le_bytes()); // compression 0 = stored
        out.extend_from_slice(&0u16.to_le_bytes()); // mod time
        out.extend_from_slice(&0u16.to_le_bytes()); // mod date
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(data);

        // Central directory header
        central.extend_from_slice(&0x0201_4B50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name_bytes);
    }
    let cd_offset = out.len() as u32;
    let cd_size = central.len() as u32;
    out.extend_from_slice(&central);

    // End of central directory record
    let count = entries.len() as u16;
    out.extend_from_slice(&0x0605_4B50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

fn build_contract_epub_rich() -> Vec<u8> {
    let mimetype = b"application/epub+zip";
    let container = br#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#;
    let opf = r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0" unique-identifier="uid">
  <metadata>
    <dc:identifier id="uid">urn:uuid:omniview-contract-epub</dc:identifier>
    <dc:title>Contract EPUB Book</dc:title>
    <dc:creator>OmniView QA</dc:creator>
    <dc:language>zh-CN</dc:language>
    <dc:publisher>OmniPress</dc:publisher>
    <dc:description>M6 Contract EPUB</dc:description>
    <dc:subject>Testing</dc:subject>
    <meta property="rendition:spread">both</meta>
    <meta name="cover" content="cover-img"/>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch0" href="ch0.xhtml" media-type="application/xhtml+xml"/>
    <item id="notes" href="notes.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="css" href="style.css" media-type="text/css"/>
    <item id="cover-img" href="cover.png" media-type="image/png" properties="cover-image"/>
  </manifest>
  <spine page-progression-direction="ltr">
    <itemref idref="ch0"/>
    <itemref idref="notes" linear="no"/>
    <itemref idref="ch1"/>
  </spine>
</package>"#.as_bytes();
    let nav = r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <nav epub:type="toc">
      <ol>
        <li><a href="ch0.xhtml#sec1">第一章</a></li>
        <li><a href="ch1.xhtml">Chapter Two</a></li>
      </ol>
    </nav>
    <nav epub:type="landmarks">
      <ol>
        <li><a epub:type="bodymatter" href="ch0.xhtml">正文</a></li>
      </ol>
    </nav>
    <nav epub:type="page-list">
      <ol>
        <li><a href="ch0.xhtml#p1">1</a></li>
      </ol>
    </nav>
  </body>
</html>"#
        .as_bytes();
    let ch0 = r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" class="book-root" lang="zh-CN" dir="ltr">
  <head><link rel="stylesheet" href="style.css"/></head>
  <body class="body-main">
    <h1 id="sec1">第一章</h1>
    <p id="p1">Hello needle and 中文🙂 world! Searchable term here.</p>
    <img src="cover.png" alt="Cover"/>
  </body>
</html>"#
        .as_bytes();
    let notes = br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body><p>Hidden footnote popup</p></body>
</html>"#;
    let ch1 = br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body>
    <h2>Chapter Two</h2>
    <p>Another needle match in chapter two. AlphaWord only here.</p>
  </body>
</html>"#;
    let css = b"p { text-indent: 1em; color: #222; }";
    build_stored_zip(&[
        ("mimetype", mimetype),
        ("META-INF/container.xml", container),
        ("OEBPS/content.opf", opf),
        ("OEBPS/nav.xhtml", nav),
        ("OEBPS/ch0.xhtml", ch0),
        ("OEBPS/notes.xhtml", notes),
        ("OEBPS/ch1.xhtml", ch1),
        ("OEBPS/style.css", css),
        ("OEBPS/cover.png", IMAGE_PNG_BYTES),
    ])
}

fn build_contract_epub_fixed() -> Vec<u8> {
    let mimetype = b"application/epub+zip";
    let container = br#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#;
    let opf = br#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0" unique-identifier="uid">
  <metadata>
    <dc:identifier id="uid">urn:uuid:omniview-fixed-epub</dc:identifier>
    <dc:title>Fixed EPUB</dc:title>
    <dc:language>ja</dc:language>
    <meta property="rendition:layout">pre-paginated</meta>
  </metadata>
  <manifest>
    <item id="p0" href="page0.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine page-progression-direction="rtl">
    <itemref idref="p0"/>
  </spine>
</package>"#;
    let page0 = br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><meta name="viewport" content="width=1200, height=1600"/></head>
  <body><p>Fixed page</p></body>
</html>"#;
    build_stored_zip(&[
        ("mimetype", mimetype),
        ("META-INF/container.xml", container),
        ("OEBPS/content.opf", opf),
        ("OEBPS/page0.xhtml", page0),
    ])
}

fn build_contract_xlsx() -> Vec<u8> {
    let ct = br#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#;
    let root_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#;
    let workbook = br#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Summary" sheetId="1" r:id="rId1"/>
    <sheet name="Metrics" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>"#;
    let wb_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"#;
    let styles = br#"<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="0"/>
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
  <borders count="1"><border/></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
  </cellXfs>
</styleSheet>"#;
    // Row 1: A1="Item", B1="Value", C1="Flag", D1="Date"
    // Row 2: A2="财务概览", B2 formula 10+20 -> cached 30, C2 bool true, D2 serial 45658 (2025-01-01)
    // Row 3: A3=3.5, B3 omitted (sparse empty), C3 omitted, D3 error #DIV/0!
    let sheet1 = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Item</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Value</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Flag</t></is></c>
      <c r="D1" t="inlineStr"><is><t>Date</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>财务概览</t></is></c>
      <c r="B2"><f>10+20</f><v>30</v></c>
      <c r="C2" t="b"><v>1</v></c>
      <c r="D2" s="1"><v>45658</v></c>
    </row>
    <row r="3">
      <c r="A3"><v>3.5</v></c>
      <c r="D3" t="e"><v>#DIV/0!</v></c>
    </row>
  </sheetData>
</worksheet>"#
        .as_bytes();
    let sheet2 = br#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>KPI</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Score</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>Throughput</t></is></c>
      <c r="B2"><v>180</v></c>
    </row>
  </sheetData>
</worksheet>"#;
    build_stored_zip(&[
        ("[Content_Types].xml", ct),
        ("_rels/.rels", root_rels),
        ("xl/workbook.xml", workbook),
        ("xl/_rels/workbook.xml.rels", wb_rels),
        ("xl/styles.xml", styles),
        ("xl/worksheets/sheet1.xml", sheet1),
        ("xl/worksheets/sheet2.xml", sheet2),
    ])
}

fn build_contract_docx() -> Vec<u8> {
    let ct = br#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"#;
    let root_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"#;
    let doc_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/dot.png"/>
  <Relationship Id="rIdExt1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/docs" TargetMode="External"/>
</Relationships>"#;
    let doc_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
            xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Overview</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>Details</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Safe text </w:t></w:r>
      <w:hyperlink r:id="rIdExt1"><w:r><w:t>Docs</w:t></w:r></w:hyperlink>
    </w:p>
    <w:p>
      <w:r><w:drawing><a:blip r:embed="rIdImg1"/></w:drawing></w:r>
    </w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>Cell 1</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>"#;
    build_stored_zip(&[
        ("[Content_Types].xml", ct),
        ("_rels/.rels", root_rels),
        ("word/_rels/document.xml.rels", doc_rels),
        ("word/document.xml", doc_xml),
        ("word/media/dot.png", IMAGE_PNG_BYTES),
    ])
}

fn build_contract_pptx() -> Vec<u8> {
    let ct = br#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
</Types>"#;
    let root_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>"#;
    let pres_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId1"/>
    <p:sldId id="257" r:id="rId2"/>
  </p:sldIdLst>
  <p:sldSz cx="9144000" cy="5143500"/>
</p:presentation>"#;
    let pres_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>"#;
    let slide1_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdSlideImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/slide.png"/>
</Relationships>"#;
    let slide1 = br#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:txBody><a:p><a:r><a:t>Architecture Deck</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:nvPr/></p:nvSpPr>
        <p:txBody><a:p><a:r><a:t>Slide one summary</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:pic>
        <p:blipFill><a:blip r:embed="rIdSlideImg1"/></p:blipFill>
      </p:pic>
    </p:spTree>
  </p:cSld>
</p:sld>"#;
    let slide2 = br#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:nvPr/></p:nvSpPr>
        <p:txBody><a:p><a:r><a:t>Second slide body</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:oleObj/>
    </p:spTree>
  </p:cSld>
</p:sld>"#;
    build_stored_zip(&[
        ("[Content_Types].xml", ct),
        ("_rels/.rels", root_rels),
        ("ppt/presentation.xml", pres_xml),
        ("ppt/_rels/presentation.xml.rels", pres_rels),
        ("ppt/slides/_rels/slide1.xml.rels", slide1_rels),
        ("ppt/slides/slide1.xml", slide1),
        ("ppt/slides/slide2.xml", slide2),
        ("ppt/media/slide.png", IMAGE_PNG_BYTES),
        ("ppt/embeddings/oleObject1.bin", b""),
    ])
}

fn assemble_pdf(objects: &[Vec<u8>], extra_trailer: &str) -> Vec<u8> {
    let mut out = Vec::from(&b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"[..]);
    let mut offsets = vec![0usize; objects.len() + 1];
    for (idx, body) in objects.iter().enumerate() {
        let id = idx + 1;
        offsets[id] = out.len();
        out.extend_from_slice(format!("{id} 0 obj\n").as_bytes());
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref_pos = out.len();
    out.extend_from_slice(
        format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes(),
    );
    for &off in &offsets[1..] {
        out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R{extra_trailer} >>\nstartxref\n{xref_pos}\n%%EOF\n",
            objects.len() + 1
        )
        .as_bytes(),
    );
    out
}

fn build_rich_pdf() -> Vec<u8> {
    let page0_stream = b"BT /F1 14 Tf 64 700 Td (Page One Link) Tj ET\n";
    let page1_stream =
        b"0 0 0 rg 120 200 200 200 re f\nBT /F1 14 Tf 140 500 Td (Rotated Page Two) Tj ET\n";
    let objects: Vec<Vec<u8>> = vec![
        b"<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R /PageLabels << /Nums [0 << /S /r >> 2 << /S /D >>] >> /Names << /EmbeddedFiles 15 0 R >> >>".to_vec(),
        b"<< /Type /Pages /Count 3 /Kids [5 0 R 7 0 R 9 0 R] >>".to_vec(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
        b"<< /Type /Outlines /Count 2 /First 13 0 R /Last 14 0 R >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 6 0 R /Annots [10 0 R 11 0 R 12 0 R] >>".to_vec(),
        [
            format!("<< /Length {} >>\nstream\n", page0_stream.len()).as_bytes(),
            page0_stream,
            b"\nendstream",
        ]
        .concat(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate 90 /Resources << /Font << /F1 3 0 R >> >> /Contents 8 0 R >>".to_vec(),
        [
            format!("<< /Length {} >>\nstream\n", page1_stream.len()).as_bytes(),
            page1_stream,
            b"\nendstream",
        ]
        .concat(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> >>".to_vec(),
        b"<< /Type /Annot /Subtype /Link /Rect [64 690 220 715] /Border [0 0 0] /Dest [7 0 R /XYZ 0 600 0] >>".to_vec(),
        b"<< /Type /Annot /Subtype /Link /Rect [240 690 420 715] /Border [0 0 0] /A << /S /URI /URI (https://example.com/omniview) >> >>".to_vec(),
        b"<< /Type /Annot /Subtype /Text /Rect [100 600 124 624] /T (Alice) /Contents (Check proof) /M (D:20260501120000Z) >>".to_vec(),
        b"<< /Title (No Destination) /Parent 4 0 R /Next 14 0 R >>".to_vec(),
        b"<< /Title (Page 2 Target) /Parent 4 0 R /Prev 13 0 R /Dest [7 0 R /XYZ 0 400 0] >>".to_vec(),
        b"<< /Names [(note.txt) 16 0 R] >>".to_vec(),
        b"<< /Type /Filespec /F (note.txt) /UF (note.txt) /EF << /F 17 0 R >> >>".to_vec(),
        b"<< /Type /EmbeddedFile /Length 5 >>\nstream\nhello\nendstream".to_vec(),
        b"<< /Title (Contract Rich PDF) /Author (OmniView QA) /Subject (M1 Contract) /Creator (OmniView) >>".to_vec(),
    ];
    assemble_pdf(&objects, " /Info 18 0 R")
}

fn build_search_stream_pdf() -> Vec<u8> {
    let mut objs: Vec<Vec<u8>> = Vec::new();
    objs.push(b"<< /Type /Catalog /Pages 2 0 R >>".to_vec());
    let kids: Vec<String> = (0..18).map(|i| format!("{} 0 R", 4 + i * 2)).collect();
    objs.push(format!("<< /Type /Pages /Kids [{}] /Count 18 >>", kids.join(" ")).into_bytes());
    objs.push(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec());
    for i in 0..18 {
        let content_id = 5 + i * 2;
        objs.push(
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {content_id} 0 R >>"
            )
            .into_bytes(),
        );
        let txt = match i {
            0 => "BT /F1 14 Tf 70 700 Td (AlphaNeedle AlphaNeedleWhole alphaNeedle page 1) Tj ET\n"
                .to_string(),
            2 | 17 => format!(
                "BT /F1 14 Tf 70 700 Td (StreamNeedle page {}) Tj ET\n",
                i + 1
            ),
            _ => format!("BT /F1 14 Tf 70 700 Td (Filler page {}) Tj ET\n", i + 1),
        };
        objs.push(format!("<< /Length {} >>\nstream\n{txt}endstream", txt.len()).into_bytes());
    }
    assemble_pdf(&objs, "")
}

fn build_scanned_pdf() -> Vec<u8> {
    let stream = b"0.2 0.3 0.4 rg 50 50 100 100 re f\n";
    let objects: Vec<Vec<u8>> = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Count 1 /Kids [3 0 R] >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>".to_vec(),
        [
            format!("<< /Length {} >>\nstream\n", stream.len()).as_bytes(),
            stream,
            b"\nendstream",
        ]
        .concat(),
    ];
    assemble_pdf(&objects, "")
}

// Deterministic PDF 1.4 RC4-40 encrypted fixture (user password: "omniview").
const ENCRYPTED_RC4_PDF: &[u8] = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 /Kids [4 0 R] >>\nendobj\n3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>\nendobj\n5 0 obj\n<< /Length 79 >>\nstream\n\n\xff\xa0\x9d\x13\xc04*\x99n6\x1b\xd0\\\x81\xc3k\xbe\x03I\x1b\x9bb\xb1<t}\xec5\xef\x1c\x12\xa5\xa7T\xa6\xfb\xa3\x95\xd4>\tJ\xf3\xa9\xf1\x001\x16\\\x87a\xecx\xf8\x1f\x02\\s-a\xb5`!;\x99\xdb\xce\xaeA\x90\x8dV\xac\xae\xcb\xc8\xf1!\nendstream\nendobj\n6 0 obj\n<< /Filter /Standard /V 1 /R 2 /O <8EF6025F47B0015E22883F1804485B0E722B7FB2D870D1B8E03EC0A4F01E2151> /U <3E7AB9357F2E70F3DC705121486FCD88F8D6AAEE1938EC86D0E2EFC9B0A222AD> /P -4 >>\nendobj\nxref\n0 7\n0000000000 65535 f \n0000000015 00000 n \n0000000064 00000 n \n0000000121 00000 n \n0000000191 00000 n \n0000000317 00000 n \n0000000446 00000 n \ntrailer\n<< /Size 7 /Root 1 0 R /Encrypt 6 0 R /ID [<31DE3CBB7191B955547362DE70752F82> <31DE3CBB7191B955547362DE70752F82>] >>\nstartxref\n641\n%%EOF\n";

// Compact deterministic image fixtures (2x2 RGBA PNG, 16x8 EXIF JPEG, 4x4 animated GIF).
const IMAGE_PNG_BYTES: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x02\x00\x00\x00\x02\x08\x06\x00\x00\x00r\xb6\r$\x00\x00\x00\x12IDATx\x9cc\xf8\xcf\xc0\xd0\xc0\xf0\x1f\x0c!\x0c\x00<_\x06\xfbC\x98B>\x00\x00\x00\x00IEND\xaeB`\x82";
const IMAGE_EXIF_JPG_BYTES: &[u8] = b"\xff\xd8\xff\xe1\x00\xc2Exif\x00\x00II*\x00\x08\x00\x00\x00\x05\x00\x0f\x01\x02\x00\x08\x00\x00\x00J\x00\x00\x00\x10\x01\x02\x00\x05\x00\x00\x00R\x00\x00\x00\x12\x01\x03\x00\x01\x00\x00\x00\x06\x00\x00\x002\x01\x02\x00\x14\x00\x00\x00X\x00\x00\x00i\x87\x04\x00\x01\x00\x00\x00l\x00\x00\x00\x00\x00\x00\x00OmniCam\x00OV-1\x00\x002026:12:01 12:00:00\x00\x04\x00\x9a\x82\x05\x00\x01\x00\x00\x00\xa2\x00\x00\x00\x9d\x82\x05\x00\x01\x00\x00\x00\xaa\x00\x00\x00'\x88\x03\x00\x01\x00\x00\x00\xc8\x00\x00\x00\n\x92\x05\x00\x01\x00\x00\x00\xb2\x00\x00\x00\x00\x00\x00\x00\x01\x00\x00\x00}\x00\x00\x00\x1c\x00\x00\x00\n\x00\x00\x00#\x00\x00\x00\x01\x00\x00\x00\xff\xdb\x00C\x00\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\x10\xff\xc0\x00\x0b\x08\x00\x08\x00\x10\x01\x01\x11\x00\xff\xc4\x00\x14\x00\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\xff\xc4\x00\x14\x10\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\xff\xda\x00\x08\x01\x01\x00\x00?\x00\x00\xff\xd9";
const IMAGE_GIF_BYTES: &[u8] = b"GIF89a\x04\x00\x04\x00\x91\x00\x00%c\xeb\xf5\x9e\x0b\x10\xb9\x81\xff\xff\xff!\xff\x0bNETSCAPE2.0\x03\x01\x00\x00\x00!\xf9\x04\x04#\x00\x00\x00,\x00\x00\x00\x00\x04\x00\x04\x00\x00\x02\n\x04\x08\x10 @\x80\x00\x01\x02\x05\x00!\xf9\x04\x04#\x00\x00\x00,\x00\x00\x00\x00\x04\x00\x04\x00\x00\x02\nL\x980a\xc2\x84\t\x13&\x05\x00;";
const IMAGE_SVG_BYTES: &[u8] = b"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"32\" height=\"16\"><rect width=\"32\" height=\"16\" fill=\"blue\"/></svg>";

fn serve() -> Result<(), Box<dyn Error>> {
    let sandbox =
        Sandbox(std::env::temp_dir().join(format!("omniview-ipc-{}", uuid::Uuid::new_v4())));
    fs::create_dir_all(&sandbox.0)?;
    for dir in ["data", "cache", "plugins", "logs"] {
        fs::create_dir(sandbox.0.join(dir))?;
    }
    let mut fixtures = serde_json::Map::new();
    for (name, contents) in [
        ("unicode", "alpha\n中文🙂\nend".into()),
        ("empty", String::new()),
        ("csv", format!("id,note\r\n{}42,\"first\r\nsecond \"\"quoted\"\" second\"\r\n43,last", "0,ordinary\n".repeat(498))),
        ("tail", "before\nline".into()),
        ("diffLeft", "甲\r\n乙\r\n丙\r\n".into()),
        ("diffRight", "甲\n乙改\n丙\n丁\n".into()),
        (
            "matches",
            "zero match\nplain\nMATCH again\nfinal match".into(),
        ),
        ("full", "x".repeat(600_000)),
        ("logs", "2026-12-11T10:00:00Z INFO start\n2026-12-11T10:00:01Z ERROR password=abc12345 failed\n    at worker.go:1\n2026-12-11T10:00:02Z WARN retry\n2026-12-11T10:00:03Z ERROR failed again\n2026-12-11T10:00:04Z INFO end".into()),
        ("progressive", format!("2026-12-11T10:00:00Z ERROR {}\n", "x".repeat(220)).repeat(20_000)),
        ("json", serde_json::to_string(&json!({"name": "中文", "long": "x".repeat(300), "rows": [1, true, null]}))?),
        ("jsonl", "{\"id\":1}\n{\"id\":2}".into()),
        (
            "long",
            format!("{}\n{}", "x".repeat(5000), "line\n".repeat(510)),
        ),
    ] {
        let ext = match name { "csv" => "csv", "json" => "json", "jsonl" => "jsonl", "logs" | "progressive" => "log", _ => "txt" };
        let path = sandbox.0.join(format!("{name}.{ext}"));
        fs::write(&path, contents)?;
        fixtures.insert(
            name.into(),
            json!(omniview_vfs::uri_from_local_path(&path)?),
        );
    }
    // A verified two-byte sequence (中), an odd ASCII shift and an astral GB18030
    // character (U+10000). No platform codec or new test dependency needed.
    let path = sandbox.0.join("gb-reveal.txt");
    let unit = [0xd6, 0xd0, 0x90, 0x30, 0x81, 0x30];
    let mut raw = unit.repeat(4000);
    raw.push(b'x');
    raw.extend_from_slice(&unit.repeat(100));
    raw.extend_from_slice(b"HIT");
    raw.extend_from_slice(&unit.repeat(1000));
    fs::write(&path, raw)?;
    fixtures.insert(
        "gbReveal".into(),
        json!(omniview_vfs::uri_from_local_path(&path)?),
    );
    let host = Arc::new(Host {
        root: sandbox.0.clone(),
        secrets: Mutex::new(HashMap::new()),
    });
    // Distinct small resources exercise the default recent-file limit without large fixtures.
    for i in 0..14 {
        let name = format!("recent-{i}");
        let path = sandbox.0.join(format!("{name}.txt"));
        fs::write(&path, format!("recent fixture {i}"))?;
        fixtures.insert(name, json!(omniview_vfs::uri_from_local_path(&path)?));
    }
    for (name, bytes) in [
        ("pdfRich", build_rich_pdf()),
        ("pdfEncrypted", ENCRYPTED_RC4_PDF.to_vec()),
        ("pdfSearchStream", build_search_stream_pdf()),
        ("pdfScanned", build_scanned_pdf()),
    ] {
        let path = sandbox.0.join(format!("{name}.pdf"));
        fs::write(&path, bytes)?;
        fixtures.insert(
            name.into(),
            json!(omniview_vfs::uri_from_local_path(&path)?),
        );
    }
    let img_dir = sandbox.0.join("images");
    fs::create_dir(&img_dir)?;
    fs::write(img_dir.join("ignore.txt"), b"not an image")?;
    for (fixture_name, filename, bytes) in [
        ("imagePng", "alpha.png", IMAGE_PNG_BYTES),
        ("imageExifJpg", "photo.jpg", IMAGE_EXIF_JPG_BYTES),
        ("imageGif", "anim.gif", IMAGE_GIF_BYTES),
        ("imageSvg", "vector.svg", IMAGE_SVG_BYTES),
    ] {
        let path = img_dir.join(filename);
        fs::write(&path, bytes)?;
        fixtures.insert(
            fixture_name.into(),
            json!(omniview_vfs::uri_from_local_path(&path)?),
        );
    }
    let office_dir = sandbox.0.join("offices");
    fs::create_dir(&office_dir)?;
    let ole2_legacy: Vec<u8> = vec![
        0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1, 0, 0, 0, 0, 0, 0, 0, 0,
    ];
    for (fixture_name, filename, bytes) in [
        ("officeXlsx", "workbook_sample.xlsx", build_contract_xlsx()),
        ("officeDocx", "document_sample.docx", build_contract_docx()),
        ("officePptx", "slides_sample.pptx", build_contract_pptx()),
        ("officeLegacyDoc", "legacy_sample.doc", ole2_legacy),
        (
            "officeCorruptedXlsx",
            "corrupted.xlsx",
            b"not-a-zip".to_vec(),
        ),
    ] {
        let path = office_dir.join(filename);
        fs::write(&path, bytes)?;
        fixtures.insert(
            fixture_name.into(),
            json!(omniview_vfs::uri_from_local_path(&path)?),
        );
    }
    let epub_dir = sandbox.0.join("epubs");
    fs::create_dir(&epub_dir)?;
    for (fixture_name, filename, bytes) in [
        ("epubRich", "rich_sample.epub", build_contract_epub_rich()),
        (
            "epubFixedLayout",
            "fixed_sample.epub",
            build_contract_epub_fixed(),
        ),
    ] {
        let path = epub_dir.join(filename);
        fs::write(&path, bytes)?;
        fixtures.insert(
            fixture_name.into(),
            json!(omniview_vfs::uri_from_local_path(&path)?),
        );
    }
    let md_dir = sandbox.0.join("md");
    let md_sub_dir = md_dir.join("sub");
    fs::create_dir_all(&md_sub_dir)?;
    fs::write(md_dir.join("parent.png"), IMAGE_PNG_BYTES)?;
    fs::write(md_dir.join("100%.png"), IMAGE_PNG_BYTES)?;
    let md_doc_path = md_sub_dir.join("doc.md");
    fs::write(
        &md_doc_path,
        "# Title\n\n<script>alert(1)</script>\n\n![parent](../parent.png)\n![pct](../100%.png)\n",
    )?;
    fixtures.insert(
        "markdownDoc".into(),
        json!(omniview_vfs::uri_from_local_path(&md_doc_path)?),
    );
    // Deterministically signed with RFC 8032 test vector #1 key matching DEFAULT_PUBLIC_KEY_HEX.
    fixtures.insert(
        "entitlementProToken".into(),
        json!(r#"{"sub": "contract-qa", "tier": "pro", "issued_at": 1700000000, "expires_at": 4102444800, "grace_until": 4105036800, "features": ["batch_export"], "signature": "9c42d1bac011a2802bf8fb1f10e11b8e665dfbbc6f38ff57bb62c0348dbc208b637adc8363cc442087908634711563f68231f81d0ff9992560fdd39924b7a106"}"#),
    );
    fixtures.insert(
        "entitlementGraceToken".into(),
        json!(r#"{"sub": "contract-qa", "tier": "pro_ai_addon", "issued_at": 1700000000, "expires_at": 1700000001, "grace_until": 1701209601, "features": ["ai_summary"], "signature": "940faae6068bce744b5b7ae9cc22dd15240efd714c56d6c4f38dab93314fb4820bc07dc7fbb3520d7a3f9ae3811fb5e42f4aa6310e9040341ada714b198c7301"}"#),
    );
    let bad_plugin_path = sandbox.0.join("corrupted-plugin.dll");
    fs::write(&bad_plugin_path, b"not-a-verified-plugin-binary")?;
    fixtures.insert(
        "pluginBadSourceUri".into(),
        json!(omniview_vfs::uri_from_local_path(&bad_plugin_path)?),
    );
    if let Some(res_dir) = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .map(|root| root.join("apps/desktop/src-tauri/resources/pdfium.dll"))
        .filter(|p| p.is_file())
    {
        fixtures.insert(
            "pdfiumDllUri".into(),
            json!(omniview_vfs::uri_from_local_path(&res_dir)?),
        );
    }
    // Contract-runner test verifying key (matches RFC 8032 test vector #1 fixtures above).
    // Production builds do NOT embed or trust this key.
    const CONTRACT_TEST_ENTITLEMENT_PUBLIC_KEY_HEX: &str =
        "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
    let sink = Arc::new(Sink::default());
    let mut engine = Some(
        omniview_wiring::create_desktop_engine_builder(host.clone(), sink.clone())?
            .with_entitlement_verifying_key_hex(CONTRACT_TEST_ENTITLEMENT_PUBLIC_KEY_HEX)?
            .build(),
    );
    let mut task_probe = None;
    let stdout = io::stdout();
    let mut out = stdout.lock();
    writeln!(out, "{}", json!({"ready": true, "fixtures": fixtures}))?;
    out.flush()?;
    for line in io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line?)?;
        let result = if request["command"] == "contract.restart_engine" {
            // Drop and rebuild the engine against the same sandbox SQLite database, not a mock.
            drop(task_probe.take());
            drop(engine.take());
            sink.0.lock().unwrap().clear();
            engine = Some(
                omniview_wiring::create_desktop_engine_builder(host.clone(), sink.clone())?
                    .with_entitlement_verifying_key_hex(CONTRACT_TEST_ENTITLEMENT_PUBLIC_KEY_HEX)?
                    .build(),
            );
            Ok(Value::Null)
        } else {
            dispatch(
                engine.as_ref().unwrap(),
                &request,
                &sandbox.0,
                &sink,
                &mut task_probe,
            )
        };
        let response = match result {
            Ok(value) => json!({"id": request["id"], "ok": true, "value": value}),
            Err(error) => json!({"id": request["id"], "ok": false, "error": error}),
        };
        writeln!(out, "{response}")?;
        out.flush()?;
    }
    drop(engine);
    drop(sandbox);
    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    match std::env::args().nth(1).as_deref() {
        Some("--write") => export(false),
        Some("--check") => export(true),
        Some("--serve") => serve(),
        _ => Err("usage: ipc_contract --write | --check | --serve".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn check_detects_missing_changed_and_obsolete_outputs_without_writing() {
        let sandbox = Sandbox(
            std::env::temp_dir().join(format!("omniview-ipc-export-{}", uuid::Uuid::new_v4())),
        );
        assert!(export_at(true, &sandbox.0).is_err());
        assert!(!sandbox.0.exists());
        export_at(false, &sandbox.0).unwrap();
        export_at(true, &sandbox.0).unwrap();
        let path = sandbox.0.join("text.ts");
        let original = fs::read_to_string(&path).unwrap();
        let stale = original.replace("start_line: number", "start_line: string");
        assert_ne!(stale, original);
        fs::write(&path, &stale).unwrap();
        assert!(export_at(true, &sandbox.0).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), stale);
        fs::write(&path, original.replace('\n', "\r\n")).unwrap();
        export_at(true, &sandbox.0).unwrap();
        fs::write(sandbox.0.join("obsolete.ts"), "old").unwrap();
        assert!(export_at(true, &sandbox.0).is_err());
        assert!(sandbox.0.join("obsolete.ts").exists());
    }

    #[test]
    fn request_defaults_are_tested_as_input_not_assumed_from_output_bindings() {
        let req: ReadViewportArgs =
            serde_json::from_value(json!({"start_line": 0, "line_count": 2})).unwrap();
        assert_eq!(req.col_start, 0);
        assert_eq!(req.max_cols, 4096);
        let context: ReadContextLinesArgs =
            serde_json::from_value(json!({"center_line": 1, "before": 2, "after": 3})).unwrap();
        assert_eq!((context.col_start, context.max_cols), (0, 4096));
        let lines: ReadLinesArgs = serde_json::from_value(json!({"line_numbers": [1, 2]})).unwrap();
        assert_eq!((lines.col_start, lines.max_cols), (0, 4096));
        let full: ReadFullLineArgs = serde_json::from_value(json!({"line_number": 0})).unwrap();
        assert_eq!(full.max_bytes, 512 * 1024);
        let find: FindNextArgs =
            serde_json::from_value(json!({"query": "x", "from_line": 0})).unwrap();
        assert!(!find.backward);
        assert!(!find.case_sensitive);
        let invoke: DocInvokeArgs =
            serde_json::from_value(json!({"docId": 1, "action": ReadViewportArgs::ACTION}))
                .unwrap();
        assert!(invoke.payload.is_none());
        assert!(invoke.request_id.is_none());
        assert!(serde_json::from_value::<DocOpenArgs>(json!({"URI": "file:///test.txt"})).is_err());
    }

    #[test]
    fn insights_input_defaults_and_conditional_json_fields_match_serde() {
        let search: TextSearchArgs = serde_json::from_value(json!({})).unwrap();
        assert!(
            search.query.is_empty()
                && search.include_terms.is_empty()
                && search.exclude_terms.is_empty()
        );
        assert_eq!(search.include_mode, FilterCombineMode::All);
        assert!(!search.case_sensitive && !search.use_regex);
        let filter: FilterApplyArgs = serde_json::from_value(json!({"query": {
            "include": "x", "exclude": "", "levels": [], "case_sensitive": false, "use_regex": false
        }}))
        .unwrap();
        assert!(filter.query.include_stack_traces);
        assert!(filter.query.start_ts_ms.is_none());
        let histogram: TimeHistogramArgs =
            serde_json::from_value(json!({"bucket_count": 8})).unwrap();
        assert!(histogram.start_ts_ms.is_none() && histogram.end_ts_ms.is_none());
        assert!(!histogram.use_active_filter);
        let excerpt: BuildExcerptArgs =
            serde_json::from_value(json!({"source": "bookmarks", "max_lines": 10})).unwrap();
        assert_eq!(excerpt.options, insights::TextExcerptOptions::default());
        assert!(!excerpt.sanitize && excerpt.bookmark_lines.is_empty());
        let inspect: JsonInspectChildrenArgs =
            serde_json::from_value(json!({"start_byte": 0, "end_byte": 0})).unwrap();
        assert_eq!(
            (inspect.offset, inspect.limit, inspect.preview_chars),
            (0, 200, None)
        );
        let mut child = insights::JsonLazyChild {
            key: None,
            index: 0,
            kind: insights::JsonLazyKind::Null,
            start_byte: 0,
            end_byte: 4,
            preview: "null".into(),
            preview_truncated: None,
        };
        assert!(serde_json::to_value(&child)
            .unwrap()
            .get("preview_truncated")
            .is_none());
        child.preview_truncated = Some(false);
        assert_eq!(
            serde_json::to_value(&child).unwrap()["preview_truncated"],
            false
        );
        assert!(serde_json::from_value::<TextSearchArgs>(json!({"use_regex": null})).is_err());
    }

    #[test]
    fn pdf_input_defaults_and_nullable_fields_match_serde() {
        let prefetch: PrefetchPagesArgs =
            serde_json::from_value(json!({"page_indices": [0, 2], "scale": 1.5})).unwrap();
        assert_eq!(prefetch.rotation_deg, 0);
        assert!(!prefetch.lossless);
        let prefetch_lossless: PrefetchPagesArgs =
            serde_json::from_value(json!({"page_indices": [1], "scale": 2.0, "lossless": true}))
                .unwrap();
        assert!(prefetch_lossless.lossless);
        assert!(serde_json::from_value::<PrefetchPagesArgs>(
            json!({"page_indices": [0], "scale": 1.0, "rotation_deg": null})
        )
        .is_err());
        let mut link = PdfPageLink {
            x: 0.1,
            y: 0.2,
            w: 0.3,
            h: 0.05,
            target: PdfLinkTarget::ExternalUri {
                uri: "https://example.com".into(),
            },
            label: None,
        };
        assert!(serde_json::to_value(&link).unwrap().get("label").is_none());
        link.label = Some("link".into());
        assert_eq!(serde_json::to_value(&link).unwrap()["label"], "link");
        let item = PdfOutlineItem {
            title: "No dest".into(),
            level: 0,
            page_index: None,
            target_y: None,
        };
        let item_json = serde_json::to_value(&item).unwrap();
        assert_eq!(item_json["page_index"], Value::Null);
        assert_eq!(item_json["target_y"], Value::Null);
        let search: PdfSearchArgs = serde_json::from_value(json!({"query": "needle"})).unwrap();
        assert!(!search.case_sensitive);
        assert!(serde_json::from_value::<PdfSearchArgs>(
            json!({"query": "x", "case_sensitive": null})
        )
        .is_err());
        let detailed: PdfSearchDetailedArgs =
            serde_json::from_value(json!({"query": "needle"})).unwrap();
        assert!(!detailed.case_sensitive && !detailed.whole_word);
        assert!(serde_json::from_value::<PdfSearchDetailedArgs>(
            json!({"query": "x", "whole_word": null})
        )
        .is_err());
    }

    #[test]
    fn provider_invoke_and_image_contracts_match_serde() {
        let omitted: ProviderInvokeArgs = serde_json::from_value(
            json!({"viewerKind": "image", "action": ImagePrefetchArgs::ACTION}),
        )
        .unwrap();
        assert!(omitted.payload.is_none());
        assert!(omitted.request_id.is_none());
        let null_opts: ProviderInvokeArgs = serde_json::from_value(json!({
            "viewerKind": "image",
            "action": ImagePrefetchArgs::ACTION,
            "payload": null,
            "requestId": null
        }))
        .unwrap();
        assert!(null_opts.payload.is_none() && null_opts.request_id.is_none());
        assert!(serde_json::from_value::<ProviderInvokeArgs>(json!({
            "viewer_kind": "image",
            "action": ImagePrefetchArgs::ACTION
        }))
        .is_err());
        let prefetch: ImagePrefetchArgs =
            serde_json::from_value(json!({"uris": ["file:///a.png"]})).unwrap();
        assert_eq!(prefetch.uris, vec!["file:///a.png"]);
        assert!(serde_json::from_value::<ImagePrefetchArgs>(json!({"uris": null})).is_err());

        let least: ImageSiblingWindowArgs = serde_json::from_value(json!({"radius": 200})).unwrap();
        assert_eq!(least.sort, ImageSiblingSort::Name);
        assert!(least.locale.is_none() && least.center.is_none() && least.held.is_none());
        assert!(!least.refresh);
        let most: ImageSiblingWindowArgs = serde_json::from_value(json!({
            "sort": "mtime_desc",
            "locale": "zh-CN",
            "center": 59_999,
            "radius": 200,
            "held": {"version": 7, "start": 59_799, "count": 201},
            "refresh": true
        }))
        .unwrap();
        assert_eq!(most.sort, ImageSiblingSort::MtimeDesc);
        assert_eq!(most.locale.as_deref(), Some("zh-CN"));
        assert_eq!(
            (most.center, most.radius, most.refresh),
            (Some(59_999), 200, true)
        );
        assert_eq!(
            most.held,
            Some(ImageSiblingWindowKey {
                version: 7,
                start: 59_799,
                count: 201
            })
        );
        for malformed in [
            json!({}),
            json!({"radius": -1}),
            json!({"radius": 1, "sort": "date"}),
            json!({"radius": 1, "held": {"version": 7}}),
            // Fields with a default may be left out, not sent as null.
            json!({"radius": 1, "sort": null}),
            json!({"radius": 1, "refresh": null}),
        ] {
            assert!(serde_json::from_value::<ImageSiblingWindowArgs>(malformed).is_err());
        }
        // Optional fields may be left out or null.
        let nulls: ImageSiblingWindowArgs = serde_json::from_value(
            json!({"radius": 1, "locale": null, "center": null, "held": null}),
        )
        .unwrap();
        assert!(nulls.locale.is_none() && nulls.center.is_none() && nulls.held.is_none());
        let window = &samples()["imageSiblingWindow"];
        assert_eq!(window["current"], 1);
        assert_eq!(window["collation"], "platform");
        assert_eq!(window["items"][2]["display_name"], "gamma.png");
        let _: ImageSiblingWindow = serde_json::from_value(window.clone()).unwrap();
    }

    #[test]
    fn office_contracts_match_serde() {
        let range_args: SheetRangeArgs = serde_json::from_value(json!({
            "sheet_index": 1,
            "row_start": 0,
            "row_count": 25,
            "col_start": 0,
            "col_count": 10
        }))
        .unwrap();
        assert_eq!(range_args.sheet_index, 1);
        assert!(range_args.include_formulas);
        assert!(serde_json::from_value::<SheetRangeArgs>(json!({"sheet_index": 0})).is_err());
        assert!(serde_json::from_value::<SheetRangeArgs>(json!({
            "sheet_index": 0,
            "row_start": 0,
            "row_count": null,
            "col_start": 0,
            "col_count": 10
        }))
        .is_err());

        let slide_args: GetSlideArgs = serde_json::from_value(json!({"slide_index": 2})).unwrap();
        assert_eq!(slide_args.slide_index, 2);
        assert!(serde_json::from_value::<GetSlideArgs>(json!({})).is_err());
        assert!(serde_json::from_value::<GetSlideArgs>(json!({"slide_index": null})).is_err());

        let info = OfficeDocumentInfo {
            kind: OfficeKind::LegacyUnsupported,
            title: "old.doc".into(),
            format_ext: "doc".into(),
            has_complex_elements: true,
            complex_element_reasons: Vec::new(),
            sheets: Vec::new(),
            docx_outline: Vec::new(),
            docx_page_layout: None,
            slide_count: 0,
            slides: Vec::new(),
            aspect_ratio: 16.0 / 9.0,
            canvas_width: 960.0,
            canvas_height: 540.0,
        };
        let info_json = serde_json::to_value(&info).unwrap();
        assert_eq!(info_json["kind"], "legacy_unsupported");
        assert!(info_json.get("docx_html").is_none());

        let ss_args: SheetSearchArgs =
            serde_json::from_value(json!({ "sheet_index": 0, "query": "total" })).unwrap();
        assert!(!ss_args.case_sensitive);
        assert!(ss_args.max_hits.is_none());

        let ps_args: PptxSearchArgs =
            serde_json::from_value(json!({ "query": "deck", "case_sensitive": true })).unwrap();
        assert!(ps_args.case_sensitive);

        let edge_args: SheetDataEdgeArgs = serde_json::from_value(json!({
            "sheet_index": 0,
            "row": 5,
            "col": 2,
            "dr": 1,
            "dc": 0
        }))
        .unwrap();
        assert_eq!(
            (edge_args.row, edge_args.col, edge_args.dr, edge_args.dc),
            (5, 2, 1, 0)
        );
        assert!(serde_json::from_value::<SheetDataEdgeArgs>(json!({"sheet_index": 0})).is_err());
    }

    #[test]
    fn epub_contracts_match_serde() {
        let read_args: ReadChapterArgs = serde_json::from_value(json!({"spine_index": 2})).unwrap();
        assert_eq!(read_args.spine_index, 2);
        assert!(serde_json::from_value::<ReadChapterArgs>(json!({})).is_err());

        let cfi_args: ResolveCfiArgs =
            serde_json::from_value(json!({"cfi": "epubcfi(/6/2!/4/2)"})).unwrap();
        assert_eq!(cfi_args.cfi, "epubcfi(/6/2!/4/2)");
        assert!(serde_json::from_value::<ResolveCfiArgs>(json!({"cfi": null})).is_err());

        let search_default: SearchArgs = serde_json::from_value(json!({"query": "term"})).unwrap();
        assert!(!search_default.case_sensitive);
        assert!(!search_default.whole_word);
        assert!(!search_default.use_regex);
        assert!(search_default.max_hits.is_none());
        assert!(search_default.spine_index.is_none());
        assert!(serde_json::from_value::<SearchArgs>(json!({
            "query": "term",
            "case_sensitive": null
        }))
        .is_err());
        let search_nulls: SearchArgs = serde_json::from_value(json!({
            "query": "term",
            "max_hits": null,
            "spine_index": null
        }))
        .unwrap();
        assert!(search_nulls.max_hits.is_none() && search_nulls.spine_index.is_none());

        let root_el = EpubRootElement::default();
        assert_eq!(serde_json::to_value(&root_el).unwrap(), json!({}));

        let loc = EpubResolvedLocation {
            spine_index: 1,
            block_index: 3,
            char_offset: None,
            fragment: None,
            stale: false,
            migrated_cfi: Some("epubcfi(/6/4[ch2]!/4/8/1:0)".to_string()),
        };
        let loc_json = serde_json::to_value(&loc).unwrap();
        assert_eq!(loc_json["char_offset"], Value::Null);
        assert_eq!(loc_json["fragment"], Value::Null);
        assert_eq!(loc_json["stale"], false);
        assert_eq!(loc_json["migrated_cfi"], "epubcfi(/6/4[ch2]!/4/8/1:0)");
    }

    #[test]
    fn system_and_entitlement_contracts_match_serde() {
        let get_args: PrefsGetArgs = serde_json::from_value(json!({"key": "theme"})).unwrap();
        assert_eq!(get_args.key, "theme");
        assert!(serde_json::from_value::<PrefsGetArgs>(json!({})).is_err());

        let set_args: PrefsSetArgs =
            serde_json::from_value(json!({"key": "k", "value": null})).unwrap();
        assert_eq!(set_args.value, Value::Null);
        assert!(serde_json::from_value::<PrefsSetArgs>(json!({"key": "k"})).is_err());

        let tok_args: EntitlementApplyTokenArgs =
            serde_json::from_value(json!({"tokenJson": "{}"})).unwrap();
        assert_eq!(tok_args.token_json, "{}");
        assert!(
            serde_json::from_value::<EntitlementApplyTokenArgs>(json!({"token_json": "{}"}))
                .is_err()
        );

        let ent = EntitlementStatus {
            tier: EntitlementTier::ProAiAddon,
            offline_grace_active: true,
        };
        assert_eq!(serde_json::to_value(&ent).unwrap()["tier"], "pro_ai_addon");
    }

    #[test]
    fn plugin_contracts_match_serde() {
        let st_args: PluginStatusArgs =
            serde_json::from_value(json!({"pluginId": PDFIUM_PLUGIN_ID})).unwrap();
        assert_eq!(st_args.plugin_id, PDFIUM_PLUGIN_ID);
        assert!(serde_json::from_value::<PluginStatusArgs>(json!({"plugin_id": "x"})).is_err());

        let omitted: PluginInstallArgs =
            serde_json::from_value(json!({"pluginId": PDFIUM_PLUGIN_ID})).unwrap();
        assert!(omitted.local_source_uri.is_none());
        let explicit_null: PluginInstallArgs = serde_json::from_value(json!({
            "pluginId": PDFIUM_PLUGIN_ID,
            "localSourceUri": null
        }))
        .unwrap();
        assert!(explicit_null.local_source_uri.is_none());

        let st = PluginStatus {
            plugin_id: PDFIUM_PLUGIN_ID.into(),
            installed: false,
            version: None,
            abi_version: None,
            policy: PluginPolicy::HostNativeBridge,
            entry_ready: false,
            sha256: None,
        };
        let st_json = serde_json::to_value(&st).unwrap();
        assert_eq!(st_json["policy"], "host_native_bridge");
        assert_eq!(st_json["version"], Value::Null);
        assert_eq!(st_json["abi_version"], Value::Null);
        assert_eq!(st_json["sha256"], Value::Null);
    }
}
