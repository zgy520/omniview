import {
  invokeDesktopBinaryCommand,
  invokeDesktopCommand,
  invokeDocumentAction,
  invokeProviderAction,
  listenDesktopEvent,
} from '../../services/contractClient';
import { invokeCoreCommand } from '../../services/coreContractClient';
import type { DesktopPdfCommandMap, PdfAttachmentArgs, PdfPrintDocumentArgs, PdfPrintResult } from '../../generated/desktop/pdf';
import type {
  DesktopSnapshotBinaryCommandMap,
  DesktopSnapshotCommandMap,
  GlobalHotkeyStatus,
  ScrollProgress,
  SnapshotCaptureMeta,
  SnapshotMonitorMeta,
  SnapshotNudgeCursorArgs,
  SnapshotPinMenuLabels,
  SnapshotPinPlacement,
  SnapshotScrollFinishArgs,
  SnapshotScrollNoticeArgs,
  SnapshotScrollPreviewArgs,
  SnapshotScrollRunArgs,
  SnapshotScrollStartArgs,
  SnapshotSetHotkeyArgs,
  SnapshotWindowMeta,
} from '../../generated/desktop/snapshot';
import type {
  DesktopSystemCommandMap,
  OpenExternalUrlArgs,
  RevealInFileManagerArgs,
  TrayLabels,
  TraySetLabelsArgs,
} from '../../generated/desktop/system';
import type { TextSaveExcerptArgs, TextSaveExcerptResponse } from '../../generated/desktop/text';
import type {
  AdSlotConfig,
  AnchorCoordinate,
  AppError,
  DocBookmarkItem,
  DocOpenResponse,
  EntitlementStatus,
  ErrorCode,
  JsonValue,
  PluginStatus,
  RecentFileSummary,
} from '../../generated/core';
import type { AppErrorPayload } from '../../types/core';
import { isAppError, normalizeAppError } from '../../utils/appError';
import type {
  ImageDocumentInfo,
  ImageExifMetadata,
  ImageSiblingItem,
  ImageSiblingWindow,
} from '../../generated/image';
import type { OfficeDocumentInfo, PptxSlideContent, SheetMeta, SheetRangeResponse } from '../../generated/office';
import type {
  EpubBookInfo,
  EpubChapterMeta,
  EpubChapterRoot,
  EpubResolvedLocation,
  EpubRootElement,
  EpubSearchResponse,
  EpubSpineItem,
} from '../../generated/epub';
import type {
  PdfContentBox,
  PdfDocumentAnnotationItem,
  PdfDocumentInfo,
  PdfOutlineItem,
  PdfPageAnnotation,
  PdfPageLink,
  PdfSearchProgress,
  PdfSearchResponse,
  PdfTextSpan,
} from '../../generated/pdf';
import type { TailPollKind, TextDocumentInfo, TextLineSlice, TextTailPollResponse, TextViewportResponse } from '../../generated/text';

/** Compiled by tsc, never executed. A loosened contract makes @ts-expect-error fail. */
export function checkContractTypes(doc: DocOpenResponse): void {
  const viewport: Promise<TextViewportResponse> = invokeDocumentAction(1, 'text.read_viewport', {
    start_line: 0, line_count: 80, col_start: 0, max_cols: 240,
  });
  // @ts-expect-error the action name is a generated closed set
  invokeDocumentAction(1, 'text.readViewPort', {});
  // @ts-expect-error payload keys are the actual snake_case Rust wire names
  invokeDocumentAction(1, 'text.read_viewport', { startLine: 0, lineCount: 80 });
  // @ts-expect-error integer request fields cannot be strings
  invokeDocumentAction(1, 'text.read_viewport', { start_line: '0', line_count: 80, col_start: 0, max_cols: 240 });
  // @ts-expect-error the caller cannot choose an unrelated return type
  const wrong: Promise<string> = viewport;
  // @ts-expect-error zoom_scale is always serialized, not an optional UI hint
  const missingZoom: DocOpenResponse = { ...doc, zoom_scale: undefined };
  // @ts-expect-error view_state is explicitly nullable, not omitted from responses
  const missingState: DocOpenResponse = { ...doc, view_state: undefined };
  void wrong; void missingZoom; void missingState;
}

export function checkTextBaseContractTypes(info: TextDocumentInfo): void {
  const getInfo: Promise<TextDocumentInfo> = invokeDocumentAction(1, 'text.get_info', null);
  const encoding: Promise<TextDocumentInfo> = invokeDocumentAction(1, 'text.set_encoding', { encoding_name: 'UTF-8' });
  const context: Promise<TextLineSlice[]> = invokeDocumentAction(1, 'text.read_context_lines', {
    center_line: 0, before: 5, after: 5, col_start: 0, max_cols: 240,
  });
  const lines: Promise<TextLineSlice[]> = invokeDocumentAction(1, 'text.read_lines', { line_numbers: [0], col_start: 0, max_cols: 320 });
  const full: Promise<TextLineSlice | null> = invokeDocumentAction(1, 'text.read_full_line', { line_number: 0, max_bytes: 524288 });
  const tail: Promise<TextTailPollResponse> = invokeDocumentAction(1, 'text.poll_tail', null);
  const find: Promise<number | null> = invokeDocumentAction(1, 'text.find_next', { query: 'x', from_line: 0, backward: false, case_sensitive: false });
  const kinds: Record<TailPollKind, true> = { unchanged: true, appended: true, truncated: true, rotated: true };
  // @ts-expect-error canonical no-argument requests use null
  invokeDocumentAction(1, 'text.get_info', {});
  // @ts-expect-error set_encoding uses a Rust-owned field name
  invokeDocumentAction(1, 'text.set_encoding', { encodingName: 'UTF-8' });
  // @ts-expect-error context before/after are required fields
  invokeDocumentAction(1, 'text.read_context_lines', { center_line: 0, col_start: 0, max_cols: 240 });
  // @ts-expect-error selected line numbers must be numeric
  invokeDocumentAction(1, 'text.read_lines', { line_numbers: ['0'], col_start: 0, max_cols: 320 });
  // @ts-expect-error full-line reads may legitimately return null
  const fullNonNull: Promise<TextLineSlice> = full;
  // @ts-expect-error no match is null, not zero or a guaranteed line number
  const findNonNull: Promise<number> = find;
  // @ts-expect-error detected_encoding is always present in the actual response
  const optionalDetected: TextDocumentInfo = { ...info, detected_encoding: undefined };
  void getInfo; void encoding; void context; void lines; void tail; void kinds;
  void fullNonNull; void findNonNull; void optionalDetected;
}

export function checkInsightsContractTypes(): void {
  const search: Promise<null> = invokeDocumentAction(1, 'text.search', {});
  invokeDocumentAction(1, 'text.filter_apply', { query: { include: 'x', exclude: '', levels: [], case_sensitive: false, use_regex: false } });
  invokeDocumentAction(1, 'text.get_time_histogram', { bucket_count: 8, start_ts_ms: null });
  invokeDocumentAction(1, 'text.json_inspect_children', { start_byte: 0, end_byte: 0, preview_chars: null });
  invokeDocumentAction(1, 'text.build_excerpt', { source: 'bookmarks', max_lines: 10, options: { format: 'markdown' } });
  // @ts-expect-error default booleans may be omitted, but explicit null is not accepted by serde
  invokeDocumentAction(1, 'text.search', { use_regex: null });
  // @ts-expect-error filter include/exclude and flags are required
  invokeDocumentAction(1, 'text.filter_apply', { query: { include: 'x' } });
  // @ts-expect-error preview budget is numeric
  invokeDocumentAction(1, 'text.json_inspect_children', { start_byte: 0, end_byte: 0, preview_chars: '16' });
  // @ts-expect-error excerpt formats are generated enum variants
  invokeDocumentAction(1, 'text.build_excerpt', { source: 'bookmarks', max_lines: 10, options: { format: 'html' } });
  // @ts-expect-error search acknowledges null; results are delivered in events
  const hits: Promise<TextLineSlice[]> = search;
  void hits;
}

export function checkDesktopContractTypes(response: TextSaveExcerptResponse): void {
  const args: TextSaveExcerptArgs = { docId: 1, source: 'bookmarks', bookmarkLines: [0], sanitize: true, maxLines: 10000, defaultName: 'sample.log' };
  const result: Promise<TextSaveExcerptResponse> = invokeDesktopCommand('text_save_excerpt_file', args);
  invokeDesktopCommand('text_save_excerpt_file', { ...args, options: null });
  // @ts-expect-error command names are generated, not arbitrary strings
  invokeDesktopCommand('textSaveExcerptFile', args);
  // @ts-expect-error required shell arguments cannot be omitted even when the client has a default
  invokeDesktopCommand('text_save_excerpt_file', { docId: 1, source: 'bookmarks' });
  // @ts-expect-error shell field names remain camelCase
  invokeDesktopCommand('text_save_excerpt_file', { ...args, bookmark_lines: [0] });
  // @ts-expect-error null is not a valid boolean
  invokeDesktopCommand('text_save_excerpt_file', { ...args, sanitize: null });
  // @ts-expect-error callers cannot substitute an unrelated result type
  const wrongResult: Promise<boolean> = result;
  // @ts-expect-error response stats are always serialized, including cancellation
  const missingCount: TextSaveExcerptResponse = { ...response, line_count: undefined };
  void wrongResult; void missingCount;
}

export function checkDesktopPdfContractTypes(printResult: PdfPrintResult): void {
  const attArgs: PdfAttachmentArgs = { docId: 1, index: 0 };
  const printArgs: PdfPrintDocumentArgs = { docId: 1, currentPage: 2 };
  const saved: Promise<boolean> = invokeDesktopCommand('pdf_save_attachment', attArgs);
  const openedUri: Promise<string> = invokeDesktopCommand('pdf_open_attachment', attArgs);
  const printed: Promise<PdfPrintResult> = invokeDesktopCommand('pdf_print_document', printArgs);
  const _mapCheck: keyof DesktopPdfCommandMap = 'pdf_print_document';
  const nonNullUri: Promise<string> = openedUri;
  // @ts-expect-error open_attachment returns a URI string, not a boolean
  const wrongOpen: Promise<boolean> = openedUri;
  // @ts-expect-error shell arguments keep camelCase
  invokeDesktopCommand('pdf_save_attachment', { doc_id: 1, index: 0 });
  // @ts-expect-error shell arguments keep camelCase
  invokeDesktopCommand('pdf_print_document', { docId: 1, current_page: 0 });
  // @ts-expect-error restricted is always serialized in PdfPrintResult
  const missingRestricted: PdfPrintResult = { ...printResult, restricted: undefined };
  void saved; void printed; void _mapCheck; void nonNullUri; void wrongOpen; void missingRestricted;
}

export function checkDocumentContractTypes(anchor: AnchorCoordinate, recent: RecentFileSummary, bookmark: DocBookmarkItem): void {
  invokeCoreCommand('doc_open', { uri: 'file:///test', history: { recentEpoch: 1, restoreEpoch: 1 } });
  // @ts-expect-error identity can only be queried by a live session id
  invokeCoreCommand('doc_get_identity', { uri: 'file:///test' });
  // @ts-expect-error the session may not have a verified identity yet
  const alwaysVerified: Promise<{ canonical_key: string }> = invokeCoreCommand('doc_get_identity', { docId: 1 });
  void alwaysVerified;
  // @ts-expect-error opens cannot silently acquire the latest history generation
  invokeCoreCommand('doc_open', { uri: 'file:///test' });
  // @ts-expect-error the recording toggle requires an explicit decision
  invokeCoreCommand('history_apply', { expectedRecentEpoch: 1, expectedRestoreEpoch: 1, change: { kind: 'set_recording' } });
  // @ts-expect-error a snapshot needs an ordering number
  invokeCoreCommand('workspace_save', { restoreEpoch: 1, snapshot: {} });
  const closed: Promise<null> = invokeCoreCommand('doc_close', { docId: 1 });
  const items: Promise<RecentFileSummary[]> = invokeCoreCommand('doc_list_recent', {});
  invokeCoreCommand('doc_list_recent', { limit: null });
  const order = { writeEpoch: 1, actionSeq: 1 };
  invokeCoreCommand('doc_save_reading_state', { docId: 1, order, zoomScale: 1 });
  invokeCoreCommand('doc_save_reading_state', { docId: 1, order, anchor: null, zoomScale: 1, viewState: [null, true] });
  // @ts-expect-error the caller must pin an action before saving
  invokeCoreCommand('doc_save_reading_state', { docId: 1, zoomScale: 1 });
  const added: Promise<DocBookmarkItem> = invokeCoreCommand('doc_upsert_bookmark', { docId: 1, title: 'x', anchor });
  const deleted: Promise<boolean> = invokeCoreCommand('doc_delete_bookmark', { docId: 1, bookmarkId: 'x' });
  const count: Promise<number> = invokeCoreCommand('doc_clear_bookmarks', { docId: 1 });
  const cancelled: Promise<null> = invokeCoreCommand('request_cancel', { requestId: 1 });
  // @ts-expect-error command names are a closed generated set
  invokeCoreCommand('docClose', { docId: 1 });
  // @ts-expect-error commands use camelCase fields
  invokeCoreCommand('doc_close', { doc_id: 1 });
  // @ts-expect-error zoomScale is required at the wire boundary
  invokeCoreCommand('doc_save_reading_state', { docId: 1, order, anchor });
  // @ts-expect-error bookmark anchors are required and non-null
  invokeCoreCommand('doc_upsert_bookmark', { docId: 1, title: 'x', anchor: null });
  // @ts-expect-error request IDs are numeric
  invokeCoreCommand('request_cancel', { requestId: '1' });
  // @ts-expect-error functions are not wire JSON
  invokeCoreCommand('doc_save_reading_state', { docId: 1, order, zoomScale: 1, viewState: { fn: () => 1 } });
  // @ts-expect-error deletion is a boolean, not a count
  const wrongCount: Promise<number> = deleted;
  // @ts-expect-error file_size is nullable but always serialized
  const missingSize: RecentFileSummary = { ...recent, file_size: undefined };
  // @ts-expect-error bookmark preview is nullable but always serialized
  const missingPreview: DocBookmarkItem = { ...bookmark, preview: undefined };
  void closed; void items; void added; void count; void cancelled; void wrongCount; void missingSize; void missingPreview;
}

export function checkPdfBaseContractTypes(
  info: PdfDocumentInfo,
  outlineItem: PdfOutlineItem,
  span: PdfTextSpan,
  link: PdfPageLink,
): void {
  const docInfo: Promise<PdfDocumentInfo> = invokeDocumentAction(1, 'pdf.get_info', null);
  const unlocked: Promise<PdfDocumentInfo> = invokeDocumentAction(1, 'pdf.unlock', { password: 'secret' });
  const prefetched: Promise<null> = invokeDocumentAction(1, 'pdf.prefetch_pages', { page_indices: [0, 1], scale: 1.5 });
  invokeDocumentAction(1, 'pdf.prefetch_pages', { page_indices: [0], scale: 1, rotation_deg: 90 });
  const text: Promise<PdfTextSpan[]> = invokeDocumentAction(1, 'pdf.get_page_text', { page_index: 0 });
  const box: Promise<PdfContentBox> = invokeDocumentAction(1, 'pdf.get_page_content_box', { page_index: 0 });
  const links: Promise<PdfPageLink[]> = invokeDocumentAction(1, 'pdf.get_page_links', { page_index: 0 });
  const annots: Promise<PdfPageAnnotation[]> = invokeDocumentAction(1, 'pdf.get_page_annotations', { page_index: 0 });
  const allAnnots: Promise<PdfDocumentAnnotationItem[]> = invokeDocumentAction(1, 'pdf.list_all_annotations', null, 9);
  const omittedLabelLink: PdfPageLink = {
    x: 0, y: 0, w: 1, h: 1, target: { target_kind: 'external_uri', uri: 'https://example.com' },
  };
  const explicitNullLabelLink: PdfPageLink = { ...link, label: null };
  // @ts-expect-error no-argument PDF actions use null
  invokeDocumentAction(1, 'pdf.get_info', {});
  // @ts-expect-error no-argument PDF actions use null
  invokeDocumentAction(1, 'pdf.list_all_annotations', {});
  // @ts-expect-error password must be a string
  invokeDocumentAction(1, 'pdf.unlock', { password: null });
  // @ts-expect-error rotation_deg may be omitted, but serde rejects explicit null
  invokeDocumentAction(1, 'pdf.prefetch_pages', { page_indices: [0], scale: 1, rotation_deg: null });
  // @ts-expect-error page_index uses Rust snake_case naming
  invokeDocumentAction(1, 'pdf.get_page_text', { pageIndex: 0 });
  // @ts-expect-error password_required is always serialized in PdfDocumentInfo
  const missingPwReq: PdfDocumentInfo = { ...info, password_required: undefined };
  // @ts-expect-error metadata is always serialized in PdfDocumentInfo
  const missingMeta: PdfDocumentInfo = { ...info, metadata: undefined };
  // @ts-expect-error attachments is always serialized in PdfDocumentInfo
  const missingAttachments: PdfDocumentInfo = { ...info, attachments: undefined };
  // @ts-expect-error target_y is nullable but always serialized on PdfOutlineItem
  const missingTargetY: PdfOutlineItem = { ...outlineItem, target_y: undefined };
  // @ts-expect-error angle_deg is always serialized on PdfTextSpan
  const missingAngle: PdfTextSpan = { ...span, angle_deg: undefined };
  void docInfo; void unlocked; void prefetched; void text; void box; void links; void annots; void allAnnots;
  void omittedLabelLink; void explicitNullLabelLink;
  void missingPwReq; void missingMeta; void missingAttachments; void missingTargetY; void missingAngle;
}

export function checkPdfSearchContractTypes(
  searchResp: PdfSearchResponse,
  progress: PdfSearchProgress,
): void {
  const legacy: Promise<null> = invokeDocumentAction(1, 'pdf.search', { query: 'term' }, 10);
  invokeDocumentAction(1, 'pdf.search', { query: 'term', case_sensitive: true }, 11);
  const detailed: Promise<PdfSearchResponse> = invokeDocumentAction(
    1,
    'pdf.search_detailed',
    { query: 'term' },
    12,
  );
  invokeDocumentAction(
    1,
    'pdf.search_detailed',
    { query: 'term', case_sensitive: true, whole_word: true },
    13,
  );
  // @ts-expect-error default bools may be omitted, but explicit null is rejected by serde
  invokeDocumentAction(1, 'pdf.search', { query: 'term', case_sensitive: null });
  // @ts-expect-error default bools may be omitted, but explicit null is rejected by serde
  invokeDocumentAction(1, 'pdf.search_detailed', { query: 'term', whole_word: null });
  // @ts-expect-error pdf.search_detailed uses snake_case field names
  invokeDocumentAction(1, 'pdf.search_detailed', { query: 'term', wholeWord: true });
  // @ts-expect-error scanned_no_text is always serialized in PdfSearchResponse
  const missingScanned: PdfSearchResponse = { ...searchResp, scanned_no_text: undefined };
  // @ts-expect-error done is always serialized in PdfSearchProgress
  const missingDone: PdfSearchProgress = { ...progress, done: undefined };
  // @ts-expect-error pdf.search returns null; matches arrive via SearchHitBatch events
  const wrongLegacy: Promise<PdfSearchResponse> = legacy;
  void detailed; void missingScanned; void missingDone; void wrongLegacy;
}

export function checkImageAndProviderContractTypes(
  info: ImageDocumentInfo,
  exif: ImageExifMetadata,
  sibling: ImageSiblingItem,
): void {
  const imageInfo: Promise<ImageDocumentInfo> = invokeDocumentAction(1, 'image.get_info', null);
  const siblings: Promise<ImageSiblingItem[]> = invokeDocumentAction(1, 'image.list_siblings', null);
  const prefetched: Promise<null> = invokeProviderAction('image', 'image.prefetch', {
    uris: ['file:///D:/images/a.png'],
  });
  // @ts-expect-error no-argument image actions require null payload
  invokeDocumentAction(1, 'image.get_info', {});
  // @ts-expect-error no-argument image actions require null payload
  invokeDocumentAction(1, 'image.list_siblings', {});
  // @ts-expect-error image.prefetch is a provider action, not a doc_invoke session action
  invokeDocumentAction(1, 'image.prefetch', { uris: ['file:///D:/images/a.png'] });
  // @ts-expect-error provider kind is a generated closed set
  invokeProviderAction('pdf', 'image.prefetch', { uris: [] });
  // @ts-expect-error image.prefetch requires an array of string URIs
  invokeProviderAction('image', 'image.prefetch', { uris: [123] });
  // @ts-expect-error image.prefetch does not accept missing uris
  invokeProviderAction('image', 'image.prefetch', {});
  // @ts-expect-error has_alpha is always serialized in ImageDocumentInfo
  const missingAlpha: ImageDocumentInfo = { ...info, has_alpha: undefined };
  // @ts-expect-error color_profile is nullable but always serialized in ImageDocumentInfo
  const missingProfile: ImageDocumentInfo = { ...info, color_profile: undefined };
  // @ts-expect-error bit_depth is nullable but always serialized in ImageDocumentInfo
  const missingBitDepth: ImageDocumentInfo = { ...info, bit_depth: undefined };
  // @ts-expect-error lens_model is nullable but always serialized in ImageExifMetadata
  const missingLens: ImageExifMetadata = { ...exif, lens_model: undefined };
  // @ts-expect-error gps_coords is nullable but always serialized in ImageExifMetadata
  const missingGps: ImageExifMetadata = { ...exif, gps_coords: undefined };
  // @ts-expect-error size_bytes is nullable but always serialized in ImageSiblingItem
  const missingSize: ImageSiblingItem = { ...sibling, size_bytes: undefined };
  // @ts-expect-error modified_at is nullable but always serialized in ImageSiblingItem
  const missingModified: ImageSiblingItem = { ...sibling, modified_at: undefined };

  const window: Promise<ImageSiblingWindow> = invokeDocumentAction(1, 'image.sibling_window', {
    sort: 'mtime_desc',
    locale: 'zh-CN',
    center: 59_999,
    radius: 200,
    held: { version: 7, start: 59_799, count: 201 },
    refresh: false,
  });
  // Only the radius is required: the order, the language, the position, the window held and
  // the forced look may all be left out.
  void invokeDocumentAction(1, 'image.sibling_window', { radius: 200 });
  // @ts-expect-error image.sibling_window takes arguments
  invokeDocumentAction(1, 'image.sibling_window', null);
  // @ts-expect-error radius is required
  invokeDocumentAction(1, 'image.sibling_window', { sort: 'name', refresh: false });
  // @ts-expect-error the orders are a closed set
  invokeDocumentAction(1, 'image.sibling_window', { sort: 'date', radius: 1 });
  // @ts-expect-error a field with a default is left out, never null
  invokeDocumentAction(1, 'image.sibling_window', { sort: null, radius: 1 });
  // @ts-expect-error a window held is named by its version, start and count
  invokeDocumentAction(1, 'image.sibling_window', { radius: 1, held: { version: 7 } });
  void window.then((answer) => {
    const position: number | null = answer.current;
    const kind: 'platform' | 'fallback' = answer.collation;
    // @ts-expect-error current is nullable: an image by content only has no place in the order
    const always: number = answer.current;
    // @ts-expect-error scan_truncated is always serialized in ImageSiblingWindow
    const missingTruncated: ImageSiblingWindow = { ...answer, scan_truncated: undefined };
    void position; void kind; void always; void missingTruncated;
  });
  void imageInfo; void siblings; void prefetched;
  void missingAlpha; void missingProfile; void missingBitDepth;
  void missingLens; void missingGps; void missingSize; void missingModified;
}

export function checkOfficeContractTypes(
  info: OfficeDocumentInfo,
  sheet: SheetMeta,
  range: SheetRangeResponse,
  slide: PptxSlideContent,
): void {
  const docInfo: Promise<OfficeDocumentInfo> = invokeDocumentAction(1, 'office.get_info', null);
  const sheetRange: Promise<SheetRangeResponse> = invokeDocumentAction(1, 'office.sheet_range', {
    sheet_index: 0,
    row_start: 0,
    row_count: 50,
    col_start: 0,
    col_count: 20,
  });
  const slideContent: Promise<PptxSlideContent> = invokeDocumentAction(1, 'office.get_slide', {
    slide_index: 0,
  });
  // @ts-expect-error no-argument office action requires null payload
  invokeDocumentAction(1, 'office.get_info', {});
  // @ts-expect-error office.sheet_range uses Rust snake_case fields
  invokeDocumentAction(1, 'office.sheet_range', { sheetIndex: 0, rowStart: 0, rowCount: 10, colStart: 0, colCount: 5 });
  // @ts-expect-error office.get_slide uses Rust snake_case field
  invokeDocumentAction(1, 'office.get_slide', { slideIndex: 0 });
  // @ts-expect-error docx_html is nullable but always serialized in OfficeDocumentInfo
  const missingDocxHtml: OfficeDocumentInfo = { ...info, docx_html: undefined };
  // @ts-expect-error sheets is always serialized in OfficeDocumentInfo
  const missingSheets: OfficeDocumentInfo = { ...info, sheets: undefined };
  // @ts-expect-error row_count is always serialized in SheetMeta
  const missingRowCount: SheetMeta = { ...sheet, row_count: undefined };
  // @ts-expect-error rows is always serialized in SheetRangeResponse
  const missingRows: SheetRangeResponse = { ...range, rows: undefined };
  // @ts-expect-error html is always serialized in PptxSlideContent
  const missingSlideHtml: PptxSlideContent = { ...slide, html: undefined };
  void docInfo; void sheetRange; void slideContent;
  void missingDocxHtml; void missingSheets; void missingRowCount; void missingRows; void missingSlideHtml;
}

export function checkEpubContractTypes(
  book: EpubBookInfo,
  spine: EpubSpineItem,
  chapter: EpubChapterMeta,
  root: EpubChapterRoot,
  loc: EpubResolvedLocation,
  search: EpubSearchResponse,
): void {
  const bookInfo: Promise<EpubBookInfo> = invokeDocumentAction(1, 'epub.get_book_info', null);
  const chapterMeta: Promise<EpubChapterMeta> = invokeDocumentAction(1, 'epub.read_chapter', {
    spine_index: 0,
  });
  const resolved: Promise<EpubResolvedLocation> = invokeDocumentAction(1, 'epub.resolve_cfi', {
    cfi: 'epubcfi(/6/2)',
  });
  const searched: Promise<EpubSearchResponse> = invokeDocumentAction(1, 'epub.search', {
    query: 'needle',
  });
  invokeDocumentAction(1, 'epub.search', {
    query: 'needle',
    case_sensitive: true,
    whole_word: true,
    use_regex: false,
    max_hits: null,
    spine_index: null,
  });
  const sparseRootEl: EpubRootElement = {};
  // @ts-expect-error EpubRootElement omits unset fields instead of serializing null
  const nullRootClass: EpubRootElement = { class: null };
  // @ts-expect-error epub.get_book_info requires null payload
  invokeDocumentAction(1, 'epub.get_book_info', {});
  // @ts-expect-error epub.read_chapter uses Rust snake_case field
  invokeDocumentAction(1, 'epub.read_chapter', { spineIndex: 0 });
  // @ts-expect-error default bools on epub.search reject explicit null
  invokeDocumentAction(1, 'epub.search', { query: 'needle', case_sensitive: null });
  // @ts-expect-error cover_href is nullable but always serialized in EpubBookInfo
  const missingCover: EpubBookInfo = { ...book, cover_href: undefined };
  // @ts-expect-error linear is always serialized in EpubSpineItem
  const missingSpineLinear: EpubSpineItem = { ...spine, linear: undefined };
  // @ts-expect-error html is always serialized on EpubChapterRoot
  const missingRootHtml: EpubChapterRoot = { ...root, html: undefined };
  // @ts-expect-error fixed_viewport is always serialized in EpubChapterMeta
  const missingViewport: EpubChapterMeta = { ...chapter, fixed_viewport: undefined };
  // @ts-expect-error EpubChapterMeta excludes body html (fetched via protocol)
  const metaHasHtml: EpubChapterMeta = { ...chapter, html: '<p/>' };
  // @ts-expect-error char_offset is nullable but always serialized in EpubResolvedLocation
  const missingCharOffset: EpubResolvedLocation = { ...loc, char_offset: undefined };
  const resolvedStale: boolean = loc.stale;
  const resolvedMigrated: string | null = loc.migrated_cfi;
  // @ts-expect-error stale is always serialized on EpubResolvedLocation
  const missingStaleFlag: EpubResolvedLocation = { ...loc, stale: undefined };
  // @ts-expect-error regex_invalid is always serialized in EpubSearchResponse
  const missingRegexFlag: EpubSearchResponse = { ...search, regex_invalid: undefined };
  void bookInfo; void chapterMeta; void resolved; void searched; void sparseRootEl;
  void nullRootClass; void missingCover; void missingSpineLinear; void missingRootHtml;
  void missingViewport; void metaHasHtml; void missingCharOffset; void resolvedStale;
  void resolvedMigrated; void missingStaleFlag; void missingRegexFlag;
}

export function checkSystemAndEntitlementContractTypes(
  entitlement: EntitlementStatus,
  adSlot: AdSlotConfig,
): void {
  const prefVal: Promise<JsonValue | null> = invokeCoreCommand('prefs_get', { key: 'theme' });
  const prefWritten: Promise<null> = invokeCoreCommand('prefs_set', { key: 'theme', value: 'dark' });
  const entStatus: Promise<EntitlementStatus> = invokeCoreCommand('entitlement_status');
  const entApplied: Promise<EntitlementStatus> = invokeCoreCommand('entitlement_apply_token', {
    tokenJson: '{}',
  });
  const entCleared: Promise<EntitlementStatus> = invokeCoreCommand('entitlement_clear_token');
  const adConfig: Promise<AdSlotConfig> = invokeCoreCommand('ad_slot_config');
  // @ts-expect-error zero-argument core commands reject extraneous arguments
  invokeCoreCommand('entitlement_status', {});
  // @ts-expect-error zero-argument core commands reject null arguments
  invokeCoreCommand('ad_slot_config', null);
  // @ts-expect-error entitlement_apply_token uses camelCase tokenJson field
  invokeCoreCommand('entitlement_apply_token', { token_json: '{}' });
  // @ts-expect-error prefs_set requires explicit value key (JsonValue allows null, not omitted)
  invokeCoreCommand('prefs_set', { key: 'theme' });
  // @ts-expect-error prefs_get cannot narrow wire JSON to arbitrary caller generics
  const unsafePref: Promise<number | null> = prefVal;
  // @ts-expect-error EntitlementTier is a closed generated union
  const badTier: EntitlementStatus = { ...entitlement, tier: 'enterprise' };
  // @ts-expect-error payload_ready is always serialized in AdSlotConfig
  const missingPayloadReady: AdSlotConfig = { ...adSlot, payload_ready: undefined };
  void prefWritten; void entStatus; void entApplied; void entCleared; void adConfig;
  void unsafePref; void badTier; void missingPayloadReady;
}

export function checkPluginContractTypes(status: PluginStatus): void {
  const st: Promise<PluginStatus> = invokeCoreCommand('plugin_status', {
    pluginId: 'omniview.viewer.pdfium',
  });
  const installedOmitted: Promise<PluginStatus> = invokeCoreCommand('plugin_install', {
    pluginId: 'omniview.viewer.pdfium',
  });
  const installedNull: Promise<PluginStatus> = invokeCoreCommand('plugin_install', {
    pluginId: 'omniview.viewer.pdfium',
    localSourceUri: null,
  });
  const installedUri: Promise<PluginStatus> = invokeCoreCommand('plugin_install', {
    pluginId: 'omniview.viewer.pdfium',
    localSourceUri: 'file:///D:/plugins/pdfium.dll',
  });
  // @ts-expect-error plugin_status uses camelCase pluginId field
  invokeCoreCommand('plugin_status', { plugin_id: 'omniview.viewer.pdfium' });
  // @ts-expect-error plugin_install uses camelCase localSourceUri field
  invokeCoreCommand('plugin_install', { pluginId: 'x', local_source_uri: null });
  // @ts-expect-error version is nullable but always serialized in PluginStatus
  const missingVersion: PluginStatus = { ...status, version: undefined };
  // @ts-expect-error abi_version is nullable but always serialized in PluginStatus
  const missingAbi: PluginStatus = { ...status, abi_version: undefined };
  // @ts-expect-error sha256 is nullable but always serialized in PluginStatus
  const missingSha: PluginStatus = { ...status, sha256: undefined };
  // @ts-expect-error PluginPolicy is a closed generated union
  const badPolicy: PluginStatus = { ...status, policy: 'remote_eval' };
  void st; void installedOmitted; void installedNull; void installedUri;
  void missingVersion; void missingAbi; void missingSha; void badPolicy;
}

export function checkDesktopSystemContractTypes(labels: TrayLabels): void {
  const _mapCheck: keyof DesktopSystemCommandMap = 'tray_set_labels';
  const picked: Promise<string | null> = invokeDesktopCommand('pick_file_uri');
  const pickedMany: Promise<string[]> = invokeDesktopCommand('pick_file_uris');
  const launchUri: Promise<string | null> = invokeDesktopCommand('take_launch_file_uri');
  const openedExt: Promise<null> = invokeDesktopCommand('open_external_url', {
    url: 'https://omniview.dev',
  });
  const revealed: Promise<null> = invokeDesktopCommand('reveal_in_file_manager', {
    uri: 'file:///C:/doc.pdf',
  });
  const minimized: Promise<null> = invokeDesktopCommand('window_minimize');
  const maximized: Promise<boolean> = invokeDesktopCommand('window_toggle_maximize');
  const closed: Promise<null> = invokeDesktopCommand('window_close');
  const hidden: Promise<boolean> = invokeDesktopCommand('window_hide_to_tray');
  const setLabels: Promise<null> = invokeDesktopCommand('tray_set_labels', { labels });
  const extArgs: OpenExternalUrlArgs = { url: 'mailto:hi@omniview.dev' };
  const revArgs: RevealInFileManagerArgs = { uri: 'file:///C:/doc.pdf' };
  const trayArgs: TraySetLabelsArgs = { labels };

  void listenDesktopEvent('omniview://open-external-uri', (uri) => {
    const _u: string = uri;
    void _u;
  });
  void listenDesktopEvent('omniview://drag-state', (dragging) => {
    const _d: boolean = dragging;
    void _d;
  });
  void listenDesktopEvent('omniview://close-requested', (payload) => {
    const _n: null = payload;
    void _n;
  });
  void listenDesktopEvent('omniview://quit-requested', (payload) => {
    const _n: null = payload;
    void _n;
  });

  // @ts-expect-error zero-argument desktop commands reject arguments
  invokeDesktopCommand('pick_file_uri', {});
  // @ts-expect-error zero-argument desktop commands reject null
  invokeDesktopCommand('window_hide_to_tray', null);
  // @ts-expect-error open_external_url requires url field
  invokeDesktopCommand('open_external_url', {});
  // @ts-expect-error reveal_in_file_manager uri cannot be null
  invokeDesktopCommand('reveal_in_file_manager', { uri: null });
  // @ts-expect-error TrayLabels fields are all required
  invokeDesktopCommand('tray_set_labels', { labels: { tooltip: 'OmniView' } });
  // @ts-expect-error desktop event channels are a closed generated union
  void listenDesktopEvent('omniview://unknown-event', () => {});
  // @ts-expect-error drag-state payload is boolean, not string
  void listenDesktopEvent('omniview://drag-state', (dragging: string) => {
    void dragging;
  });
  // @ts-expect-error close-requested emits null, not a string payload
  void listenDesktopEvent('omniview://close-requested', (payload: string) => {
    void payload;
  });

  void _mapCheck; void picked; void pickedMany; void launchUri;
  void openedExt; void revealed; void minimized; void maximized;
  void closed; void hidden; void setLabels; void extArgs; void revArgs; void trayArgs;
}

export function checkDesktopSnapshotContractTypes(
  hotkey: GlobalHotkeyStatus,
  progress: ScrollProgress,
): void {
  const _mapCheck: keyof DesktopSnapshotCommandMap = 'snapshot_scroll_start';
  const trig: Promise<null> = invokeDesktopCommand('trigger_system_snapshot');
  const shown: Promise<null> = invokeDesktopCommand('show_snapshot_overlay');
  const closed: Promise<null> = invokeDesktopCommand('close_snapshot_overlay');
  const nudged: Promise<null> = invokeDesktopCommand('snapshot_nudge_cursor', { dx: -1, dy: 4 });
  const status: Promise<GlobalHotkeyStatus> = invokeDesktopCommand('snapshot_hotkey_status');
  const updated: Promise<GlobalHotkeyStatus> = invokeDesktopCommand('snapshot_set_hotkey', {
    shortcut: 'Ctrl+Shift+S',
  });
  const started: Promise<ScrollProgress> = invokeDesktopCommand('snapshot_scroll_start', {
    rect: [-1920, 0, -1000, 800],
  });
  const startedNullControls: Promise<ScrollProgress> = invokeDesktopCommand(
    'snapshot_scroll_start',
    { rect: [0, 0, 500, 400], controls: null },
  );
  const noticed: Promise<null> = invokeDesktopCommand('snapshot_scroll_notice', {});
  const noticedRect: Promise<null> = invokeDesktopCommand('snapshot_scroll_notice', {
    rect: [10, 20, 100, 60],
  });
  const ran: Promise<ScrollProgress> = invokeDesktopCommand('snapshot_scroll_run', {
    running: true,
  });
  const finished: Promise<boolean> = invokeDesktopCommand('snapshot_scroll_finish', {
    action: 'copy',
  });

  const nudgeArgs: SnapshotNudgeCursorArgs = { dx: 1, dy: -1 };
  const hotkeyArgs: SnapshotSetHotkeyArgs = { shortcut: 'off' };
  const startArgs: SnapshotScrollStartArgs = { rect: [0, 0, 100, 100], controls: null };
  const noticeArgs: SnapshotScrollNoticeArgs = { rect: null };
  const runArgs: SnapshotScrollRunArgs = { running: false };
  const finishArgs: SnapshotScrollFinishArgs = { action: 'save' };

  void listenDesktopEvent('omniview://screen-snapshot-ready', (seq) => {
    const _s: number = seq;
    void _s;
  });
  void listenDesktopEvent('omniview://snapshot-scroll-progress', (evt) => {
    const _p: ScrollProgress = evt;
    void _p;
  });

  // @ts-expect-error zero-argument snapshot commands reject arguments
  invokeDesktopCommand('trigger_system_snapshot', {});
  // @ts-expect-error zero-argument snapshot commands reject null
  invokeDesktopCommand('snapshot_hotkey_status', null);
  // @ts-expect-error rect must be a 4-number physical tuple
  invokeDesktopCommand('snapshot_scroll_start', { rect: [0, 0, 100] });
  // @ts-expect-error running flag is boolean, not nullable
  invokeDesktopCommand('snapshot_scroll_run', { running: null });
  // @ts-expect-error ScrollPhase is a closed snake_case union
  const badPhase: ScrollProgress = { ...progress, state: 'idle' };
  // @ts-expect-error conflict is required in GlobalHotkeyStatus
  const missingConflict: GlobalHotkeyStatus = { ...hotkey, conflict: undefined };
  // @ts-expect-error screen-snapshot-ready emits a sequence number, not a string
  void listenDesktopEvent('omniview://screen-snapshot-ready', (seq: string) => {
    void seq;
  });
  // @ts-expect-error snapshot-scroll-progress emits ScrollProgress, not a boolean
  void listenDesktopEvent('omniview://snapshot-scroll-progress', (p: boolean) => {
    void p;
  });

  void _mapCheck; void trig; void shown; void closed; void nudged;
  void status; void updated; void started; void startedNullControls;
  void noticed; void noticedRect; void ran; void finished;
  void nudgeArgs; void hotkeyArgs; void startArgs; void noticeArgs;
  void runArgs; void finishArgs; void badPhase; void missingConflict;
}

export function checkDesktopSnapshotBinaryContractTypes(
  meta: SnapshotCaptureMeta,
  monitor: SnapshotMonitorMeta,
  win: SnapshotWindowMeta,
  placement: SnapshotPinPlacement,
  labels: SnapshotPinMenuLabels,
): void {
  const _binMapCheck: keyof DesktopSnapshotBinaryCommandMap = 'pin_snapshot';
  const pending: Promise<ArrayBuffer | Uint8Array | number[]> = invokeDesktopBinaryCommand(
    'take_pending_screen_snapshot',
  );
  const preview: Promise<ArrayBuffer | Uint8Array | number[]> = invokeDesktopBinaryCommand(
    'snapshot_scroll_preview',
    { maxWidth: 480, maxHeight: 960 },
  );
  const copied: Promise<null> = invokeDesktopBinaryCommand(
    'copy_snapshot_to_clipboard',
    new Uint8Array(8),
  );
  const saved: Promise<boolean> = invokeDesktopBinaryCommand('save_snapshot_png', [137, 80, 78, 71]);
  const pinned: Promise<null> = invokeDesktopBinaryCommand('pin_snapshot', new Uint8Array(12));
  const previewArgs: SnapshotScrollPreviewArgs = { maxWidth: 320, maxHeight: 640 };

  // @ts-expect-error zero-argument binary command rejects arguments
  invokeDesktopBinaryCommand('take_pending_screen_snapshot', {});
  // @ts-expect-error scroll preview requires camelCase maxWidth/maxHeight
  invokeDesktopBinaryCommand('snapshot_scroll_preview', { max_width: 320, max_height: 640 });
  // @ts-expect-error clipboard copy requires raw byte payload, not JSON object
  invokeDesktopBinaryCommand('copy_snapshot_to_clipboard', { width: 1, height: 1 });
  // @ts-expect-error save_snapshot_png rejects non-binary string payload
  invokeDesktopBinaryCommand('save_snapshot_png', 'base64');
  // @ts-expect-error pin_snapshot rejects plain JSON object
  invokeDesktopBinaryCommand('pin_snapshot', { placement });
  // @ts-expect-error binary commands belong to invokeDesktopBinaryCommand, not JSON invokeDesktopCommand
  invokeDesktopCommand('save_snapshot_png', new Uint8Array(4));
  // @ts-expect-error SnapshotMonitorMeta rect is a 4-number physical tuple
  const badMon: SnapshotMonitorMeta = { ...monitor, rect: [0, 0, 100] };
  // @ts-expect-error SnapshotWindowMeta r is required
  const badWin: SnapshotWindowMeta = { ...win, r: undefined };
  // @ts-expect-error SnapshotCaptureMeta origin is required 2-number tuple
  const badMeta: SnapshotCaptureMeta = { ...meta, origin: [0] };
  // @ts-expect-error SnapshotPinMenuLabels uses camelCase saveAs
  const badLabels: SnapshotPinMenuLabels = { ...labels, save_as: 'Save' };
  // @ts-expect-error SnapshotPinPlacement labels are required
  const badPlacement: SnapshotPinPlacement = { ...placement, labels: undefined };

  void _binMapCheck; void pending; void preview; void copied; void saved; void pinned;
  void previewArgs; void badMon; void badWin; void badMeta; void badLabels; void badPlacement;
}

export function checkErrorContractTypes(err: AppError, uiErr: AppErrorPayload): void {
  const checked: ErrorCode = err.code;
  const uiCode: ErrorCode = uiErr.code;
  const raw: unknown = err;
  if (isAppError(raw)) {
    const narrowed: AppError = raw;
    void narrowed;
  }
  const normalized: AppErrorPayload = normalizeAppError(raw);

  // @ts-expect-error ErrorCode is a closed generated union
  const badCode: ErrorCode = 'UNKNOWN_ERROR_CODE';
  // @ts-expect-error AppErrorPayload.code is narrowed to generated ErrorCode
  const badUiPayload: AppErrorPayload = { code: 'NOT_A_CODE', params: {}, recoverable: true };

  void checked; void uiCode; void normalized; void badCode; void badUiPayload;
}
