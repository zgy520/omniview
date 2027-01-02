import { excerptWindow, lineByteRange, locateExcerpt } from '../utils/textAnchor';
import { appendDocRefToCanvas, emitNotesToast, excerptSource } from '../services/notesBridge';
import {
  consumePendingViewerJump, subscribeViewerJump, textLineAnchor, textPosition, type ViewerJump,
} from '../utils/viewerJumpBus';
import { OPEN_LOG_END_KEY, logWindowLabel, formatWindowTimestamp, formatClockTimestamp, isClockRecentRange } from './text/utils/logTime';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { decodeTextIndexCompleted, decodeTextSearchCompleted } from '../services/textClient';
import { engineClient, nextEngineRequestId } from '../services/engineClient';
import { getViewerState, useAppStore } from '../store/appStore';
import type {
  AnchorCoordinate,
  DocOpenResponse,
  FilterCombineMode,
  MarkdownWidthMode,
  TabViewState,
  TextDocumentInfo,
  TextLineSlice,
  TextViewportResponse,
  TextViewMode,
} from '../types/engine';
import {
  extractCodeOutlineWithMeta,
  extractPlainTextOutlineWithMeta,
} from './text/utils/codeOutline';
import { CSV_SAMPLE_COLS, CSV_SAMPLE_LINES, detectCsvDelimiter, type CsvDelimiter } from './text/utils/csv';
import { isIgnoreFile as detectIgnoreFile } from './text/utils/ignoreRules';
import type { LogFixedPrefix } from '../types/text';
import { parseLogFixedPrefix, readFixedLogCopy } from './text/utils/logFixedPrefix';
import type { HighlightRule } from './text/utils/logHighlight';
import { printMarkdownArticle } from './text/utils/markdownPrint';
import { groupStackTraces } from './text/utils/stackTraceFold';
import { readSourceSelection, restoreSourceSelection, type SourceSelection } from './text/utils/textSelectionStats';
import { resolveSyntaxLanguage, type SyntaxLanguage } from './text/utils/syntaxHighlight';
import { resolveTextAdaptiveCapabilities } from './text/utils/textDocumentProfile';
import {
  computeVirtualScrollMetrics,
  groupSupportedEncodings,
  parsePersistedTextViewState,
} from './text/utils/textViewerHelpers';
import { registerViewerFlusher } from '../utils/viewerFlush';
import { useReadingProgress } from '../utils/readingProgress';
import { isClosedDocumentError } from '../utils/closedDocumentError';
import { formatResourceUriLocation } from '../utils/resourceUri';
import { clearPendingFragment, peekPendingFragment } from '../utils/pendingFragments';
import {
  DISMISS_PRIORITY,
  isZoomInShortcut,
  isZoomOutShortcut,
  isZoomResetShortcut,
  registerDismissible,
  isPropertiesShortcut,
  registerDocumentKeyHandler,
} from '../utils/shortcut';
import { emitZoomFeedback, registerViewportFitController } from '../utils/viewportFitRegistry';
import {
  notifyFindCapabilityChanged,
  registerFindCapability,
} from '../viewers/findCapability';
import { registerPrintCapability } from '../viewers/printCapability';
import { useCtrlWheelZoom } from '../hooks/useCtrlWheelZoom';
import {
  registerViewerCommandProvider,
  type ViewerPaletteCommand,
} from '../utils/commandRegistry';
import { IconChevronLeft, IconChevronRight, IconClose } from './Icons';
import { CodeOutlinePanel, type CodeOutlineStatus } from './text/CodeOutlinePanel';
import type { ViewerFileContextActions } from './FileContextMenuActions';
import { CsvTableView } from './text/CsvTableView';
import { TextDiffPicker, TextDiffView, type DiffTarget } from './text/TextDiffView';
import { subscribeTextDiff, takeTextDiff } from './explorer/compare';
import { useCsvWindow } from './text/useCsvWindow';
import { useSourceSelection } from './text/useSourceSelection';
import { MAX_SOURCE_COPY_BYTES } from './text/utils/sourceCopy';
import { DocumentPropertiesModal } from './DocumentPropertiesModal';
import { ExportExcerptDialog } from './text/ExportExcerptDialog';
import { TextPrintModal } from './text/TextPrintModal';
import { GoToDialog } from './text/GoToDialog';
import { LogBookmarksPanel } from './text/LogBookmarksPanel';
import { LogHistogramPanel } from './text/LogHistogramPanel';
import { LogInspectorDrawer, LogTraceBar } from './text/LogInspectorDrawer';
import { LogMinimapRuler } from './text/LogMinimapRuler';
import { MD_READER_MAX_HITS } from './text/utils/readerSearch';
import { SearchResultsDrawer } from './text/SearchResultsDrawer';
import { TextContextMenu } from './text/TextContextMenu';
import { TextHighlightBar } from './text/TextHighlightBar';
import { TextLineViewport } from './text/TextLineViewport';
import { isRichTextViewMode, TextRichViewStage } from './text/TextRichViewStage';
import { TextSearchFilterBar } from './text/TextSearchFilterBar';
import { TextViewerControls, type TextViewerControlsProps } from './text/TextViewerControls';
import { useTextBookmarksExport } from './text/useTextBookmarksExport';
import { sourceLocator, StructuredBookmarks } from './text/structuredBookmarks';
import { MAX_EXCERPT_CHARS, TextExcerpt, type SendTextExcerpt } from './text/textExcerpt';
import { bookmarkCommands, bookmarkShortcut } from '../viewers/bookmarkCapability';
import { useViewerHostMode } from '../viewers/ViewerHostModeContext';
import { subscribeViewerEvents } from '../services/viewerEvents';
import { useTextRichViews } from './text/useTextRichViews';
import {
  useTextSearchFilter,
  type PendingRevealTarget,
  type RestoreSearchStateParams,
  type TextSearchFilterActions,
} from './text/useTextSearchFilter';
import { useTextTail, type TextTailActions } from './text/useTextTail';
import { useTextTimeline, type TextTimelineActions } from './text/useTextTimeline';
import {
  createLatestTaskCoalescer,
  type LatestTaskCoalescer,
} from './text/utils/viewportCoalescer';
import { WindowCache, windowFetchRows } from './text/utils/windowCache';
import {
  advanceWrapSubline,
  createRafCoalescer,
  mapRowToScrollTop,
  mapScrollTopToRow,
  type RafCoalescer,
} from './text/utils/scrollModel';
import { recordViewerFirstContentPaint } from '../utils/perfTrace';

const MAX_VIRTUAL_PX = 4_000_000;
const DEFAULT_VISIBLE_ROWS = 45;
const OVERSCAN_ROWS = 15;
const MAX_COLS = 8192;
const EXCERPT_READ_LINES = 500;
const MAX_SEARCH_HITS = 10_000;
const DEFAULT_FONT_SIZE = 14;

// Keep estimates outside every consumer of physical source coordinates.
// A non-null, empty preview is the low-confidence locating placeholder.
function sourceViewport(rows: TextLineSlice[], response?: TextViewportResponse) {
  if (response?.locating || response?.approximate) {
    return { lines: [], preview: rows.map(row => row.text) };
  }
  return { lines: rows, preview: null };
}

interface TextViewerProps {
  tab: DocOpenResponse;
  /** Opens another resource in a tab (Markdown links), optionally jumping to a fragment. */
  onOpenUri?: (uri: string, options?: { fragment?: string | null }) => void;
  /** Shows a local folder in the system file manager (Markdown links to directories). */
  onRevealUri?: (uri: string) => void;
  /** Reloads the tab document from disk. */
  onReloadTab?: (docId: number) => void;
  /** Closes the tab document. */
  onCloseTab?: (docId: number) => void;
  /** Opens the resource with the OS default application. */
  onOpenWithDefaultApp?: (uri: string) => void;
  /** Enters lightweight edit mode (only provided for eligible text documents). */
  onRequestEdit?: (ctx: { line?: number; encoding?: string }) => void;
}

export function TextViewer({
  tab,
  onOpenUri,
  onRevealUri,
  onReloadTab,
  onOpenWithDefaultApp,
  onRequestEdit,
}: TextViewerProps) {
  const { t, i18n } = useTranslation('common');
  const tocSide = useAppStore((s) => s.tocSide);
  const fileId = useAppStore(s => s.tabs.find(d => d.doc_id === tab.doc_id)?.file_id ?? tab.file_id);
  const verified = useAppStore(s => s.tabs.find(d => d.doc_id === tab.doc_id)?.identity_verified ?? tab.identity_verified);
  const viewId = useAppStore(s => s.viewBindings[tab.doc_id]?.viewId ?? `document:${tab.doc_id}`);
  const hostMode = useViewerHostMode();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const initializedRef = useRef<boolean>(false);
  const pendingRestoredSearchRef = useRef<{ docId: number; params: RestoreSearchStateParams; anchorLine?: number } | null>(null);
  const viewportSeqRef = useRef<number>(0);
  const viewportCoalescerRef = useRef<LatestTaskCoalescer | null>(null);
  if (!viewportCoalescerRef.current) {
    viewportCoalescerRef.current = createLatestTaskCoalescer(viewportSeqRef);
  }
  const needsScrollSyncRef = useRef<boolean>(true);
  // LOG-10: fetched source window reused across scroll steps (see windowCache).
  const sourceWindowCacheRef = useRef<WindowCache | null>(null);
  if (!sourceWindowCacheRef.current) sourceWindowCacheRef.current = new WindowCache();
  const sourceWindowEpochRef = useRef<string>('');
  const sourceContentIdentityRef = useRef('');
  const bookmarkProjectionRef = useRef('');
  const lastViewportStartRef = useRef<number>(0);
  const visibleRowsRef = useRef<number>(DEFAULT_VISIBLE_ROWS);
  const fetchRowsRef = useRef<number>(DEFAULT_VISIBLE_ROWS + OVERSCAN_ROWS);
  const initialDetectedEncodingRef = useRef<string | null>(null);
  const lastScrollTopRef = useRef<number>(0);
  const observedScrollTopRef = useRef<number>(0);
  // LOG-23: rAF-coalesced native scroll commits + drag target hint timer.
  const dragHintTimerRef = useRef<number | null>(null);
  const scrollCommitRef = useRef<(scrollTop: number) => void>(() => {});
  const scrollCoalescerRef = useRef<RafCoalescer<number> | null>(null);
  if (!scrollCoalescerRef.current) {
    scrollCoalescerRef.current = createRafCoalescer<number>(
      (cb) => window.requestAnimationFrame(cb),
      (scrollTop) => scrollCommitRef.current(scrollTop),
    );
  }
  const applyProgramScrollTop = useCallback((el: HTMLElement, top: number) => {
    // Cancel any coalesced drag position before writing a programmatic scroll;
    // otherwise the pending frame would overwrite the jump one frame later.
    scrollCoalescerRef.current?.cancel();
    el.scrollTop = top;
    const appliedTop = el.scrollTop;
    lastScrollTopRef.current = appliedTop;
    observedScrollTopRef.current = appliedTop;
  }, []);
  const pendingRevealRef = useRef<PendingRevealTarget | null>(null);
  // Restored target line still beyond the scanned prefix of a large file being indexed.
  const pendingRestoreLineRef = useRef<number | null>(null);
  const activeDocIdRef = useRef<number>(tab.doc_id);
  activeDocIdRef.current = tab.doc_id;

  const savedView =
    getViewerState<TabViewState>(tab.doc_id) ??
    parsePersistedTextViewState(tab.view_state);
  const initialLine =
    savedView?.startLine ??
    (tab.last_anchor?.kind === 'text_byte_range' && tab.last_anchor.line_hint != null
      ? Math.max(0, tab.last_anchor.line_hint)
      : 0);

  const progress = useReadingProgress(tab.doc_id);
  const [openLogEnd, setOpenLogEnd] = useState(() => {
    try { return localStorage.getItem(OPEN_LOG_END_KEY) === '1'; } catch { return false; }
  });
  const pendingLogEnd = useRef<number | null>(null);
  const [info, setInfo] = useState<TextDocumentInfo | null>(null);
  const [propertiesOpen, setPropertiesOpen] = useState<boolean>(false);
  const [printOpen, setPrintOpen] = useState<boolean>(false);
  const [printSelectedText, setPrintSelectedText] = useState<string>('');
  const lastSelectionRef = useRef<string>('');

  useEffect(() => {
    const onSelectionChange = () => {
      const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
      const root = scrollRef.current;
      if (!sel || !root) return;
      const text = sel.toString();
      if (text.trim().length > 0 && sel.anchorNode && root.contains(sel.anchorNode)) {
        lastSelectionRef.current = text;
      } else if (
        text.length === 0 &&
        document.activeElement &&
        root.contains(document.activeElement)
      ) {
        lastSelectionRef.current = '';
      }
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, []);

  const openTextPrintModal = useCallback(() => {
    const live = typeof window !== 'undefined' ? window.getSelection?.()?.toString() ?? '' : '';
    setPrintSelectedText(live.trim().length > 0 ? live : lastSelectionRef.current);
    setPrintOpen(true);
  }, []);
  const [csvPrefix, setCsvPrefix] = useState<{
    docId: number; encoding: string; delimiter: CsvDelimiter;
  } | null>(null);
  const encodingRevision = useRef(0);
  const compressed = tab.metadata.mime_or_ext.toLowerCase() === 'gz';
  const innerName = compressed ? tab.metadata.title.replace(/\.gz$/i, '') : tab.metadata.title;
  const textExt = compressed ? /\.([^.]+)$/.exec(innerName)?.[1] ?? 'txt' : tab.metadata.mime_or_ext;
  const isTsv = textExt.toLowerCase() === 'tsv';
  const incompleteGzip = info?.gzip && info.gzip !== 'complete' ? info.gzip : null;
  const currentPrefix = csvPrefix?.docId === tab.doc_id && csvPrefix.encoding === info?.encoding ? csvPrefix : null;
  const csvDelimiter = isTsv ? '\t' : currentPrefix?.delimiter ?? ',';
  const [{ lines, preview }, setSourceViewport] = useState(() => sourceViewport([]));
  const [startLine, setStartLine] = useState<number>(initialLine);
  // LOG-23: wrap sub-line offset within the current start row, only while
  // that row is taller than the viewport. Keyed by row so external jumps
  // (anchor restore, goto, filter) naturally drop the offset.
  const [wrapSubline, setWrapSubline] = useState<{ row: number; offsetPx: number } | null>(null);
  // LOG-23 review: scrolling up from below into a tall row lands on its bottom
  // screen (then walks upward) instead of snapping to the row top.
  const wrapEnterFromBelowRef = useRef<number | null>(null);
  // Small wrapped files (rows <= viewport) normally don't scroll, but once a
  // tall wrapped row is found the remaining rows must stay keyboard/wheel
  // navigable (including returning to that row from below).
  const smallWrapOverflowRef = useRef<boolean>(false);
  // LOG-23: scrollbar-drag target line hint, cleared shortly after settling.
  const [dragTargetLine, setDragTargetLine] = useState<number | null>(null);
  const scrollbarPointerDownRef = useRef(false);
  const [showLineNumbers, setShowLineNumbers] = useState(true);
  const [wrap, setWrap] = useState<boolean>(savedView?.wrap ?? false);
  const [logFixedPrefix, setLogFixedPrefix] = useState<LogFixedPrefix>(() => parseLogFixedPrefix(savedView?.logFixedPrefix));
  const [showWhitespace, setShowWhitespace] = useState<boolean>(savedView?.showWhitespace ?? false);
  const [fontSize, setFontSize] = useState<number>(savedView?.fontSize ?? DEFAULT_FONT_SIZE);
  const fontSizeRef = useRef<number>(fontSize);
  fontSizeRef.current = fontSize;
  const adjustFontSize = useCallback((step: -1 | 1) => {
    const next = Math.max(11, Math.min(26, fontSizeRef.current + step));
    if (next !== fontSizeRef.current) progress.accept();
    fontSizeRef.current = next;
    setFontSize(next);
    return next;
  }, [progress]);
  const resetFontSize = useCallback(() => {
    if (fontSizeRef.current !== DEFAULT_FONT_SIZE) progress.accept();
    fontSizeRef.current = DEFAULT_FONT_SIZE;
    setFontSize(DEFAULT_FONT_SIZE);
    return DEFAULT_FONT_SIZE;
  }, [progress]);
  const [viewMode, setViewMode] = useState<TextViewMode>(savedView?.viewMode ?? 'source');
  const focusSourceOnSwitch = useRef(false);
  useLayoutEffect(() => {
    if (viewMode === 'source' && focusSourceOnSwitch.current) scrollRef.current?.focus({ preventScroll: true });
    focusSourceOnSwitch.current = false;
  }, [viewMode]);
  const [selectedWord, setSelectedWord] = useState<string>('');
  const pendingWordSelection = useRef<SourceSelection | null>(null);
  useLayoutEffect(() => {
    if (pendingWordSelection.current) {
      restoreSourceSelection(pendingWordSelection.current);
      pendingWordSelection.current = null;
    }
  }, [selectedWord]);
  const [viewportHeight, setViewportHeight] = useState<number>(600);
  const [viewportWidth, setViewportWidth] = useState<number>(0);
  const [focusedLine, setFocusedLine] = useState<TextLineSlice | null>(null);
  const [toolsMenuOpen, setToolsMenuOpen] = useState<boolean>(false);
  const [forceLogMode, setForceLogMode] = useState<boolean>(savedView?.forceLogMode ?? false);
  const toolsMenuWrapRef = useRef<HTMLDivElement | null>(null);

  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    selectedText: string;
    selection?: SourceSelection | null;
    line: TextLineSlice;
  } | null>(null);
  const [inspectedLine, setInspectedLine] = useState<TextLineSlice | null>(null);
  const openInspector = useCallback((line: TextLineSlice) => {
    setFocusedLine(line);
    setInspectedLine(line);
  }, []);
  const [expandedLines, setExpandedLines] = useState<
    Record<
      number,
      {
        text: string;
        truncated: boolean;
        nextColStart: number;
        capped?: boolean;
        clippedStart?: boolean;
        byteOffset?: number;
        highlightRange?: [number, number] | null;
        fromSearchReveal?: boolean;
      }
    >
  >({});
  const expandedLinesRef = useRef(expandedLines);
  expandedLinesRef.current = expandedLines;
  const [switchingEncoding, setSwitchingEncoding] = useState(false);
  const [gotoOpen, setGotoOpen] = useState<boolean>(false);
  const [diffTarget, setDiffTarget] = useState<DiffTarget | null>(null);
  const [diffPickerOpen, setDiffPickerOpen] = useState<boolean>(false);
  const allTabs = useAppStore((s) => s.tabs);
  const diffTabTargets: DiffTarget[] = allTabs
    .filter((candidate) => candidate.doc_id !== tab.doc_id && candidate.viewer_kind === 'text')
    .map((candidate) => ({ uri: candidate.uri, title: candidate.metadata.title }));
  // Compare state belongs to this document instance only.
  useEffect(() => {
    setDiffTarget(null);
    setDiffPickerOpen(false);
  }, [tab.doc_id]);
  // EXP-15: explorer compare request for this document as the left side.
  useEffect(() => {
    const consume = () => {
      const pending = takeTextDiff(tab.uri);
      if (pending) {
        setDiffTarget({ uri: pending.rightUri, title: pending.rightTitle });
      }
    };
    consume();
    return subscribeTextDiff(consume);
  }, [tab.uri]);
  const pickDiffFile = useCallback(async () => {
    const uri = await engineClient.pickFileUri().catch(() => null);
    if (!uri) return;
    setDiffPickerOpen(false);
    setDiffTarget({ uri, title: formatResourceUriLocation(uri).fileName || uri });
  }, []);
  const [gotoError, setGotoError] = useState<string | null>(null);
  const [foldAllStacks, setFoldAllStacks] = useState<boolean>(false);
  const [collapsedStackHeads, setCollapsedStackHeads] = useState<Set<number>>(new Set());
  const [expandedStackHeads, setExpandedStackHeads] = useState<Set<number>>(new Set());
  // Mirrors the source view's last scrollable start line (computed further below).
  const maxStartLineRef = useRef<number>(Number.MAX_SAFE_INTEGER);
  const clampSourceLine = useCallback(
    (line: number) => Math.max(0, Math.min(line, maxStartLineRef.current)),
    [],
  );

  const richViews = useTextRichViews({
    docId: tab.doc_id,
    mimeOrExt: textExt,
    title: innerName,
    maxCols: MAX_COLS,
    initialMdTocOpen: savedView?.mdTocOpen,
    initialCodeOutlineOpen: savedView?.codeOutlineOpen,
    initialMdWidthMode: savedView?.mdWidthMode,
    initialMdChunkedMode: savedView?.mdChunkedMode,
    initialMdReaderAnchor: savedView?.mdReaderAnchor,
    viewMode,
    setViewMode,
    info,
    lines,
    startLine,
    setStartLine,
    clampSourceLine,
    onContentChanged: (resp) =>
      setInfo((prev) =>
        prev ? { ...prev, total_lines: resp.total_lines, file_size: resp.file_size } : prev,
      ),
    activeDocIdRef,
    needsScrollSyncRef,
  });

  const searchActionsRef = useRef<TextSearchFilterActions>({
    jumpToLine: () => {},
    clearTimelineSelection: () => {},
    getSelectedTimeRange: () => null,
    getMarkdownHitCount: () => 0,
    stepMarkdownHit: () => {},
  });

  const searchFilter = useTextSearchFilter({
    progress,
    docId: tab.doc_id,
    fileSize: info?.file_size ?? 0,
    totalLines: info?.total_lines ?? 0,
    indexingComplete: info?.indexing_complete ?? false,
    maxCols: MAX_COLS,
    overscanRows: OVERSCAN_ROWS,
    viewMode,
    setViewMode,
    setInfo,
    startLine,
    focusedLine,
    setFocusedLine,
    viewportSeqRef,
    viewportCoalescer: viewportCoalescerRef.current,
    needsScrollSyncRef,
    visibleRowsRef,
    fetchRowsRef,
    pendingRevealRef,
    actionsRef: searchActionsRef,
    t,
  });

  const lineHeight = Math.round(fontSize * 1.6);
  const totalLines = info?.total_lines ?? 0;
  // LOG-22: while indexing, the scrollbar range uses the sampled
  // estimated total (labelled estimated in the status bar) instead of
  // the growing known lower bound, so the range does not drift and the
  // viewport line does not jump when the exact total lands.
  const estimatedTotalLines =
    info && !info.indexing_complete ? (info.estimated_total_lines ?? null) : null;
  const effectiveTotalLines = Math.max(totalLines, estimatedTotalLines ?? 0);
  // Any identity change (document, encoding, rotation/truncation epoch)
  // invalidates the cached source window. LOG-19: file_size is NOT part
  // of the epoch — a tail append must not discard the window a paused
  // reader is looking at; WindowCache tolerates total growth and only
  // refetches when the requested rows are not actually cached.
  sourceWindowEpochRef.current =
    `${tab.doc_id}|${info?.encoding ?? ''}|${searchFilter.drawerCacheEpoch}`;
  sourceContentIdentityRef.current = JSON.stringify([sourceWindowEpochRef.current, info?.file_size]);
  bookmarkProjectionRef.current = JSON.stringify([info?.encoding, searchFilter.drawerCacheEpoch, info?.file_size, richViews.markdownRevision]);

  // External reload may shrink the file: clamp restored line coordinates
  // once indexing is complete instead of showing an empty viewport past EOF.
  useEffect(() => {
    if (!info?.indexing_complete) return;
    const maxLine = Math.max(0, info.total_lines - 1);
    if (startLine > maxLine) setStartLine(maxLine);
    if (focusedLine && focusedLine.line_number > maxLine) setFocusedLine(null);
  }, [info?.indexing_complete, info?.total_lines, startLine, focusedLine]);

  useEffect(() => {
    if (!info) return;
    if (lines.length === 0 && info.total_lines > 0) return;
    const rafId = window.requestAnimationFrame(() => {
      recordViewerFirstContentPaint(tab.doc_id);
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [tab.doc_id, info, lines.length]);
  const recordView = viewMode === 'csv_table';
  const csv = useCsvWindow(tab.doc_id, recordView && !!currentPrefix, info?.encoding, csvDelimiter,
    startLine, Math.min(128, Math.max(20, Math.ceil(viewportHeight / lineHeight)) + OVERSCAN_ROWS),
    `${info?.file_size}:${searchFilter.drawerCacheEpoch}`,
    { locale: i18n.language, onSortedToTop: () => { needsScrollSyncRef.current = true; },
      onBookmarkLocated: () => { needsScrollSyncRef.current = true; } });
  const csvTop = csv.page?.rows[0];
  const activeRowCount = recordView ? csv.page?.matched_records ?? 0 : searchFilter.isFilterActive
    ? (searchFilter.filterSummary?.matched_lines ?? 0)
    : effectiveTotalLines;
  const activeStartRow = recordView ? csv.page?.start ?? csv.start ?? 0 : searchFilter.isFilterActive
    ? searchFilter.filterStartIndex
    : startLine;
  const contextOpen = searchFilter.isFilterActive && Object.keys(searchFilter.expandedContexts).length > 0;
  const reverseWindow = searchFilter.isFilterActive && Boolean(searchFilter.logWindow);
  const scrollMetrics = computeVirtualScrollMetrics({
    activeRowCount,
    viewportHeight,
    lineHeight,
    wrap,
    overscanRows: OVERSCAN_ROWS,
    maxVirtualPx: MAX_VIRTUAL_PX,
    lastRowAtTop: contextOpen || reverseWindow,
  });
  const visibleRows = scrollMetrics.fittingRows;
  const fetchRows = scrollMetrics.fetchRows;
  const needsVirtualScroll = scrollMetrics.needsVirtualScroll;
  visibleRowsRef.current = visibleRows;
  fetchRowsRef.current = fetchRows;
  const totalVirtualHeight = scrollMetrics.totalVirtualHeight;
  const maxScrollTop = scrollMetrics.maxScrollTop;
  const maxStartLine = scrollMetrics.maxStartLine;
  maxStartLineRef.current = maxStartLine;
  // LOG-23: the DOM may still show the previous window while a scroll fetch is
  // pending; only measure a wrapped row after the rendered first line matches
  // the current start row (groupStackTraces always starts with its first line).
  const firstRenderedLineNumber = searchFilter.isFilterActive
    ? searchFilter.filteredLines[0]?.line_number ?? null
    : lines[0]?.line_number ?? null;

  const timelineActionsRef = useRef<TextTimelineActions>({
    clearFilterViewState: () => {},
    cancelPendingSearchTimers: () => {},
    jumpToLine: () => {},
    jumpFilterToAnchor: () => {},
    applyTimeRangeFilter: () => {},
    openFilterWithTimeRange: () => {},
  });

  const timeline = useTextTimeline({
    docId: tab.doc_id,
    contentEpoch: searchFilter.drawerCacheEpoch,
    info,
    totalLines,
    viewMode,
    setViewMode,
    setSearchMode: searchFilter.setSearchMode,
    needsScrollSyncRef,
    isFilterActive: searchFilter.isFilterActive,
    filterUpdating: searchFilter.filterUpdating || (searchFilter.searchMode === 'filter' && searchFilter.resultsStale),
    filterFailed: searchFilter.searchMode === 'filter' && searchFilter.resultsStale && Boolean(searchFilter.searchError),
    traceIdentity: searchFilter.trace ? JSON.stringify(searchFilter.trace) : undefined,
    recentScope: searchFilter.logWindow ? JSON.stringify(searchFilter.logWindow) : undefined,
    filterSummary: searchFilter.filterSummary,
    searchQuery: searchFilter.searchQuery,
    excludeQuery: searchFilter.excludeQuery,
    includeChips: searchFilter.includeChips,
    excludeChips: searchFilter.excludeChips,
    includeMode: searchFilter.includeMode,
    selectedLevels: searchFilter.selectedLevels,
    caseSensitive: searchFilter.caseSensitive,
    useRegex: searchFilter.useRegex,
    actionsRef: timelineActionsRef,
  });

  const tailActionsRef = useRef<TextTailActions>({
    scrollToTailEnd: () => {},
    loadViewport: async () => {},
    loadFilteredViewport: async () => {},
  });
  const tail = useTextTail({
    docId: tab.doc_id,
    viewMode,
    activeRowCount,
    totalLines,
    visibleRows,
    isFilterActive: searchFilter.isFilterActive,
    newestFirst: Boolean(searchFilter.logWindow && searchFilter.isFilterActive),
    filterSummary: searchFilter.filterSummary,
    needsScrollSyncRef,
    setViewMode,
    setInfo,
    setFilterSummary: searchFilter.setFilterSummary,
    beginWindowRefresh: searchFilter.beginWindowRefresh,
    setDrawerCacheEpoch: searchFilter.setDrawerCacheEpoch,
    actionsRef: tailActionsRef,
    t,
  });

  const [bookmarkReturnVisible, setBookmarkReturnVisible] = useState<boolean>(false);

  function toggleTail() {
    // LOG-51: never cancel a pending recent-window refresh here. It owns the
    // atomic summary+rows update; cancelling it let the status poll publish
    // the new match count over stale rows (and dropped the eviction notice)
    // when Tail was switched off mid-refresh. Explicit navigation and the
    // resume button still supersede the anchor.
    if (!tail.tailEnabled && searchFilter.trace && !searchFilter.logWindow) {
      roundTripRef.current = null;
      setBookmarkReturnVisible(false);
      searchFilter.closeSearchBarAndReset();
    }
    tail.handleToggleTail();
  }

  // LOG-11: trace / log-window round trips save the search state, anchor,
  // inspector drawer and Tail paused/following state, and restore them all
  // on return instead of resetting to the top with Tail off.
  // LOG-21: a bookmark jump that clears an active filter saves the same
  // snapshot (kind 'bookmark') and offers a return-to-filter entry.
  const roundTripRef = useRef<{
    kind: 'trace' | 'window' | 'bookmark';
    snapshot: ReturnType<typeof searchFilter.captureSearchSnapshot>;
    anchorLine: number;
    tailEnabled: boolean;
    tailPaused: boolean;
    inspectedLine: TextLineSlice | null;
    timeRange: { startMs: number; endMs: number } | null;
  } | null>(null);
  const roundTripContentRef = useRef({ docId: tab.doc_id, epoch: searchFilter.drawerCacheEpoch, size: info?.file_size });
  useLayoutEffect(() => {
    const previous = roundTripContentRef.current;
    roundTripContentRef.current = { docId: tab.doc_id, epoch: searchFilter.drawerCacheEpoch, size: info?.file_size };
    const saved = roundTripRef.current;
    if (previous.docId !== tab.doc_id) {
      roundTripRef.current = null;
      setBookmarkReturnVisible(false);
      return;
    }
    if (!saved || (previous.epoch === searchFilter.drawerCacheEpoch && previous.size === info?.file_size)) return;
    // A live recent window still owns the original query. On a source
    // revision discard materialized text and inspector selection, not the
    // user's filter intent. A replacement invalidates the saved coordinate;
    // an append preserves physical line positions (including the former EOF).
    if (saved.kind === 'bookmark' && previous.epoch !== searchFilter.drawerCacheEpoch) {
      roundTripRef.current = null;
      setBookmarkReturnVisible(false);
      return;
    }
    roundTripRef.current = {
      ...saved,
      anchorLine: previous.epoch === searchFilter.drawerCacheEpoch ? saved.anchorLine : 0,
      inspectedLine: null,
      snapshot: { ...saved.snapshot, expandedContexts: {}, focusedLine: null },
    };
  }, [tab.doc_id, searchFilter.drawerCacheEpoch, info?.file_size]);
  // The last physical row can change even on append (unterminated line).
  // Never allow cached inspector fields, context menu or expanded source
  // text to be copied/reused after the underlying bytes change.
  const previousInspectionDocRef = useRef<{ docId: number; size: number | undefined }>({docId: tab.doc_id, size: undefined});
  useLayoutEffect(() => {
    const previous = previousInspectionDocRef.current;
    previousInspectionDocRef.current = {docId: tab.doc_id, size: info?.file_size};
    // Initial/replacement document setup explicitly restores its own focus.
    if (previous.docId !== tab.doc_id || previous.size === undefined) return;
    setInspectedLine(null);
    setFocusedLine(null);
    setContextMenu(null);
    setExpandedLines({});
  }, [tab.doc_id, searchFilter.drawerCacheEpoch, info?.file_size]);

  useLayoutEffect(() => {
    // Replace the old physical viewport before exposing the new file.
    setSourceViewport(sourceViewport([]));
  }, [searchFilter.drawerCacheEpoch]);

  function captureRoundTrip(kind: 'trace' | 'window' | 'bookmark') {
    // A trace / window trip supersedes any pending bookmark return.
    if (kind !== 'bookmark') setBookmarkReturnVisible(false);
    roundTripRef.current = {
      kind,
      snapshot: searchFilter.captureSearchSnapshot(timeline.selectedTimeRange),
      anchorLine: searchFilter.anchorNow(),
      tailEnabled: tail.tailEnabled,
      tailPaused: tail.tailPaused,
      inspectedLine,
      timeRange: timeline.selectedTimeRange,
    };
  }

  function restoreRoundTrip(kind: 'trace' | 'window' | 'bookmark'): boolean {
    const saved = roundTripRef.current;
    if (!saved || saved.kind !== kind) return false;
    roundTripRef.current = null;
    if (kind === 'bookmark') setBookmarkReturnVisible(false);
    searchFilter.restoreSearchSnapshot(saved.snapshot, saved.anchorLine);
    if (saved.timeRange) timeline.setSelectedTimeRange(saved.timeRange);
    else timeline.clearTimelineSelection();
    setInspectedLine(saved.inspectedLine);
    tail.restoreTailState(saved.tailEnabled, saved.tailPaused);
    // A bookmark snapshot is only captured with an active filter, whose
    // restore already re-anchors; the plain-source jump is for trips that
    // started from an unfiltered view.
    if (
      kind !== 'bookmark' &&
      !saved.snapshot.params.searchOpen && !saved.snapshot.trace && !saved.snapshot.logWindow
    ) {
      jumpToLine(saved.anchorLine);
    }
    return true;
  }

  // LOG-21: called before a bookmark jump clears the filter view. Only an
  // active filter is worth returning to; a jump from the source view (or a
  // second bookmark step after the first already cleared the filter) keeps
  // the original snapshot untouched.
  function captureBookmarkRoundTrip() {
    if (!searchFilter.isFilterActive) return;
    captureRoundTrip('bookmark');
    setBookmarkReturnVisible(true);
  }

  function handleLogWindow(scope: Parameters<typeof searchFilter.applyLogWindow>[0]) {
    if (scope) {
      const chosenScope = scope.scope ?? (scope.level || !searchFilter.isFilterActive ? 'file' : 'current');
      const original = roundTripRef.current?.kind === 'window' ? roundTripRef.current : null;
      const restoreBase = chosenScope === 'current' && searchFilter.logWindow?.scope === 'file' ? original?.snapshot : undefined;
      const currentLevels = restoreBase?.params.selectedLevels ?? searchFilter.selectedLevels;
      if (chosenScope === 'current' && scope.level && currentLevels.length && !currentLevels.includes(scope.level)) {
        searchFilter.setSearchError(t('text_viewer.histogram_level_conflict'));
        return;
      }
      // Switching between windows keeps the initial pre-window snapshot.
      if (!searchFilter.logWindow) captureRoundTrip('window');
      // A recent window is a query, not a replacement for the live-follow mode.
      // Keep the prior paused/following state; the new window opens newest first.
      if (restoreBase) {
        if (restoreBase.params.timeRange) timeline.setSelectedTimeRange(restoreBase.params.timeRange);
        else timeline.clearTimelineSelection();
      }
      searchFilter.applyLogWindow({ ...scope, scope: chosenScope }, restoreBase);
      return;
    }
    if (!restoreRoundTrip('window')) searchFilter.applyLogWindow(null);
  }

  const mdBookmarkLineRef = useRef<(() => number | null) | null>(null);
  const sourceLocating = viewMode === 'source' && !searchFilter.isFilterActive &&
    (preview !== null || (!!info && !info.indexing_complete && startLine >= totalLines));
  const bookmarkSuite = useTextBookmarksExport({
    onPanelOpen: progress.accept,
    encoding: info?.encoding ?? '', totalLines: info?.indexing_complete ? totalLines : 0, fileSize: info?.file_size ?? 0,
    onStructuredJump: line => {
      progress.accept();
      pendingRestoreLineRef.current = null;
      if (!recordView) setStartLine(line);
    },
    viewId, fileId, verified, persistent: !!info && hostMode !== 'preview' && !fileId.startsWith('mem-') && !tab.uri.startsWith('memory:'),
    ready: !!info && !sourceLocating && !switchingEncoding && !diffTarget && (viewMode !== 'markdown' || !!richViews.markdownHtml),
    sourceSlice: () => {
      const rows = searchFilter.isFilterActive ? searchFilter.filteredLines : lines;
      return rows.find(l => l.line_number === focusedLine?.line_number) ?? rows[0];
    },
    docId: tab.doc_id,
    contentEpochRef: bookmarkProjectionRef,
    filterRequestRef: searchFilter.activeFilterIdRef,
    filterSnapshot: searchFilter.exportFilterSnapshot,
    filteredStale: searchFilter.searchMode === 'filter' && searchFilter.resultsStale,
    title: tab.metadata.title,
    activeDocIdRef,
    viewMode,
    markdownRevision: richViews.markdownRevision,
    currentBookmarkLine: () => viewMode === 'markdown'
      ? mdBookmarkLineRef.current?.() ?? (richViews.readerProbeRef.current?.() ?? richViews.mdReaderAnchorRef.current)?.topLine ?? startLine
      : focusedLine?.line_number ?? startLine,
    jumpToBookmark,
    setFocusedLine,
    t,
  });

  const currentEncodingOverride =
    info && initialDetectedEncodingRef.current && info.encoding !== initialDetectedEncodingRef.current
      ? info.encoding
      : null;

  const latestStateRef = useRef({
    sourceLocating,
    startLine,
    wrap,
    logFixedPrefix,
    showWhitespace,
    fontSize,
    viewMode,
    firstLine: lines[0] ?? null,
    encodingOverride: null as string | null,
    foldAllStacks: false,
    collapsedStackHeads: [] as number[],
    expandedStackHeads: [] as number[],
    highlightRules: [] as HighlightRule[],
    searchOpen: false,
    searchMode: 'find' as 'find' | 'filter',
    searchQuery: '',
    excludeQuery: '',
    includeChips: [] as Array<{ id: string; term: string; enabled: boolean }>,
    excludeChips: [] as Array<{ id: string; term: string; enabled: boolean }>,
    includeMode: 'all' as FilterCombineMode,
    selectedLevels: [] as string[],
    includeStackTraces: true,
    caseSensitive: false,
    useRegex: false,
    selectedTimeRange: null as { startMs: number; endMs: number } | null,
    histogramZoomStack: [] as Array<{ startMs: number; endMs: number }>,
    histogramOpen: false,
    bookmarksOpen: false,
    resultsDrawerOpen: false,
    filterStartIndex: 0,
    focusedLineNumber: null as number | null,
    tailEnabled: false,
    forceLogMode: false,
    mdTocOpen: false,
    codeOutlineOpen: false,
    mdWidthMode: 'standard' as MarkdownWidthMode,
    mdChunkedMode: false,
  });
  // A filtered row index is not a source coordinate. Save the actual first match.
  const firstMatch = viewMode === 'source' && searchFilter.isFilterActive
    ? searchFilter.filteredLines[0] : undefined;
  latestStateRef.current = {
    sourceLocating,
    startLine: recordView ? csvTop?.line ?? startLine : firstMatch?.line_number ?? startLine,
    wrap,
    logFixedPrefix,
    showWhitespace,
    fontSize,
    viewMode,
    firstLine: recordView && csvTop ? { line_number: csvTop.line, byte_offset: csvTop.byte_offset,
      text: '', truncated: false, total_line_bytes: 0 } : firstMatch ?? lines[0] ?? null,
    encodingOverride: currentEncodingOverride,
    foldAllStacks,
    collapsedStackHeads: Array.from(collapsedStackHeads).slice(0, 200),
    expandedStackHeads: Array.from(expandedStackHeads).slice(0, 200),
    highlightRules: searchFilter.highlightRules,
    searchOpen: searchFilter.searchOpen,
    searchMode: searchFilter.searchMode,
    searchQuery: searchFilter.searchQuery,
    excludeQuery: searchFilter.excludeQuery,
    includeChips: searchFilter.includeChips,
    excludeChips: searchFilter.excludeChips,
    includeMode: searchFilter.includeMode,
    selectedLevels: searchFilter.selectedLevels,
    includeStackTraces: searchFilter.includeStackTraces,
    caseSensitive: searchFilter.caseSensitive,
    useRegex: searchFilter.useRegex,
    selectedTimeRange: timeline.selectedTimeRange,
    histogramZoomStack: timeline.histogramZoomStack,
    histogramOpen: timeline.histogramOpen,
    bookmarksOpen: bookmarkSuite.bookmarksOpen,
    resultsDrawerOpen: searchFilter.resultsDrawerOpen,
    filterStartIndex: searchFilter.filterStartIndex,
    focusedLineNumber: focusedLine?.line_number ?? null,
    tailEnabled: tail.tailEnabled,
    forceLogMode,
    mdTocOpen: richViews.mdTocOpen,
    codeOutlineOpen: richViews.codeOutlineOpen,
    mdWidthMode: richViews.mdWidthMode,
    mdChunkedMode: richViews.mdChunkedMode,
  };

  const wheelPixelAccumRef = useRef<number>(0);
  // LOG-23: any external position/metrics change drops the wrap sub-line
  // offset instead of resurrecting it when the same row is shown again.
  // Entering a tall row from below is the one scroll-driven exception: wait
  // for the new window to render, then align to its bottom screen.
  useEffect(() => {
    smallWrapOverflowRef.current = false;
  }, [wrap, tab.doc_id, fontSize, viewportHeight, searchFilter.isFilterActive, viewMode]);

  useLayoutEffect(() => {
    if (wrapEnterFromBelowRef.current !== null) {
      if (wrapEnterFromBelowRef.current !== activeStartRow) {
        wrapEnterFromBelowRef.current = null;
      } else if (wrap && !recordView) {
        const rowWindowReady = searchFilter.isFilterActive
          ? searchFilter.filteredViewportStart === activeStartRow
          : firstRenderedLineNumber === activeStartRow;
        if (!rowWindowReady) return;
        const rowEl = firstRenderedLineNumber === null
          ? null
          : scrollRef.current?.querySelector<HTMLElement>(
              `[data-testid="log-line-${firstRenderedLineNumber}"]`,
            );
        const rowHeight = rowEl?.offsetHeight ?? 0;
        wrapEnterFromBelowRef.current = null;
        if (rowHeight > viewportHeight) {
          setWrapSubline({ row: activeStartRow, offsetPx: rowHeight - viewportHeight });
          return;
        }
      } else {
        wrapEnterFromBelowRef.current = null;
      }
    }
    setWrapSubline(null);
  }, [
    activeStartRow, wrap, tab.doc_id, viewMode, fontSize, searchFilter.isFilterActive,
    searchFilter.filteredViewportStart, firstRenderedLineNumber, viewportHeight, recordView,
  ]);

  const wheelStateRef = useRef({
    activeRowCount,
    visibleRows,
    activeStartRow,
    maxStartLine,
    maxScrollTop,
    lineHeight,
    isFilterActive: searchFilter.isFilterActive,
    filteredViewportStart: searchFilter.filteredViewportStart,
    tailEnabled: tail.tailEnabled,
    newestFirst: searchFilter.isFilterActive && Boolean(searchFilter.logWindow),
    wrap,
    viewportHeight,
    firstRenderedLineNumber,
    wrapSublineOffsetPx:
      wrapSubline && wrapSubline.row === activeStartRow ? wrapSubline.offsetPx : 0,
  });
  wheelStateRef.current = {
    activeRowCount,
    visibleRows,
    activeStartRow,
    maxStartLine,
    maxScrollTop,
    lineHeight,
    isFilterActive: searchFilter.isFilterActive,
    filteredViewportStart: searchFilter.filteredViewportStart,
    tailEnabled: tail.tailEnabled,
    newestFirst: searchFilter.isFilterActive && Boolean(searchFilter.logWindow),
    wrap,
    viewportHeight,
    firstRenderedLineNumber,
    wrapSublineOffsetPx:
      wrapSubline && wrapSubline.row === activeStartRow ? wrapSubline.offsetPx : 0,
  };

  const closeSearchBarRef = useRef<() => void>(() => {});
  closeSearchBarRef.current = searchFilter.closeSearchBarAndReset;
  const altLActionRef = useRef<() => void>(() => {});
  altLActionRef.current = searchFilter.handleAltLAction;
  const lastSearchQueryRef = useRef<string>('');
  if (searchFilter.searchQuery.trim()) {
    lastSearchQueryRef.current = searchFilter.searchQuery.trim();
  }
  useEffect(() => {
    lastSearchQueryRef.current = '';
  }, [tab.doc_id]);
  const handleF3StepRef = useRef<(delta: -1 | 1) => void>(() => {});
  handleF3StepRef.current = (delta) => {
    if (searchFilter.searchOpen) {
      if (
        searchFilter.searchQuery.trim() ||
        searchFilter.searchHits.length > 0 ||
        richViews.mdReaderHitCount > 0
      ) {
        searchFilter.stepSearchHit(delta);
      } else {
        searchFilter.searchInputRef.current?.focus();
      }
      return;
    }
    const historyQuery = searchFilter.searchQuery.trim() || lastSearchQueryRef.current;
    if (historyQuery) {
      searchFilter.setSearchOpen(true);
      searchFilter.handleSearchQueryChange(historyQuery);
      if (viewMode !== 'markdown') {
        searchFilter.cancelPendingSearchTimers();
        void searchFilter.runSearchOrFilter({
          mode: 'find',
          query: historyQuery,
          exclude: searchFilter.excludeQuery,
          caseSens: searchFilter.caseSensitive,
          regex: searchFilter.useRegex,
          levels: searchFilter.selectedLevels,
        });
      } else {
        window.setTimeout(() => searchFilter.stepSearchHit(delta), 0);
      }
      return;
    }
    searchFilter.setSearchOpen(true);
    window.setTimeout(() => searchFilter.searchInputRef.current?.focus(), 0);
  };

  const loadViewport = useCallback(
    (line: number, col: number) => {
      const docId = tab.doc_id;
      const rowsToFetch = fetchRows;
      const cache = sourceWindowCacheRef.current!;
      const epoch = sourceWindowEpochRef.current;
      const sourceContent = sourceContentIdentityRef.current;
      const scrollingUp = line < lastViewportStartRef.current;
      lastViewportStartRef.current = line;
      if (col === 0) {
        const cached = cache.slice(epoch, line, rowsToFetch, totalLines, info?.file_size);
        if (cached) {
          // A local hit supersedes both the running and queued viewport reads.
          viewportSeqRef.current += 1;
          setSourceViewport(sourceViewport(cached));
          const next = cache.nearEdge(epoch, line, rowsToFetch, totalLines, info?.file_size);
          const coalescer = viewportCoalescerRef.current!;
          if (!scrollingUp && next !== null && !coalescer.isInFlight()) {
            void coalescer.schedule(async () => {
              const resp = await engineClient.textReadViewport(
                docId, next, windowFetchRows(rowsToFetch), 0, MAX_COLS,
              );
              if (sourceContentIdentityRef.current === sourceContent && !resp.locating && !resp.approximate) {
                cache.extend(epoch, next, resp.lines, resp.total_lines, info?.file_size);
              }
            });
          }
          return Promise.resolve();
        }
      }
      const windowRows = windowFetchRows(rowsToFetch);
      // Fetch with runway in the scroll direction: downward from the
      // target, upward ending just past it.
      const windowStart =
        col === 0 && scrollingUp && line < totalLines ? Math.max(0, line - (windowRows - rowsToFetch)) : line;
      return viewportCoalescerRef.current!.schedule(async (seq) => {
        if (sourceContentIdentityRef.current !== sourceContent) return;
        const ready = col === 0 && cache.slice(epoch, line, rowsToFetch, totalLines, info?.file_size);
        if (ready) {
          setSourceViewport(sourceViewport(ready));
          return;
        }
        const resp = await engineClient.textReadViewport(
          docId,
          windowStart,
          col === 0 ? windowRows : rowsToFetch,
          col,
          MAX_COLS,
        );
        if (seq !== viewportSeqRef.current || sourceContentIdentityRef.current !== sourceContent) return;
        const viewport = sourceViewport(resp.lines.slice(line - windowStart, line - windowStart + rowsToFetch), resp);
        if (col === 0 && viewport.preview === null) {
          cache.store({
            epoch,
            start: windowStart,
            lines: resp.lines,
            total: resp.total_lines,
            fileSize: info?.file_size,
          });
        }
        setSourceViewport(viewport);
        // LOG-16: a viewport read dispatched before background indexing
        // completed (or before an append landed) carries a stale total.
        // It must never regress the newer total/indexing state that
        // index_completed or a tail poll already published — the spacer
        // height and scrollbar would visibly jump backwards. Legitimate
        // shrink (rotation/truncation) arrives via the tail poll's own
        // setInfo plus an epoch bump, not through this path.
        setInfo((prev) => {
          if (!prev) return prev;
          const total = Math.max(prev.total_lines, resp.total_lines);
          const indexingComplete = prev.indexing_complete || resp.indexing_complete;
          const estimated = indexingComplete
            ? undefined
            : (resp.estimated_total_lines ?? prev.estimated_total_lines);
          if (
            prev.total_lines === total &&
            prev.indexing_complete === indexingComplete &&
            prev.estimated_total_lines === estimated
          ) {
            return prev;
          }
          return {
            ...prev,
            total_lines: total,
            indexing_complete: indexingComplete,
            estimated_total_lines: estimated,
          };
        });
      });
    },
    [tab.doc_id, fetchRows, totalLines, info?.file_size],
  );

  const jumpToLine = useCallback(
    (lineNum: number, action = progress.reserve()) => {
      if (!progress.accept(action)) return;
      const effectiveTotal =
        info && !info.indexing_complete
          ? Math.max(effectiveTotalLines, lineNum + 1)
          : totalLines;
      const targetMetrics = computeVirtualScrollMetrics({
        activeRowCount: effectiveTotal,
        viewportHeight,
        lineHeight,
        wrap,
        overscanRows: OVERSCAN_ROWS,
        maxVirtualPx: MAX_VIRTUAL_PX,
      });
      const targetMax = targetMetrics.maxStartLine;
      const targetMaxScroll = targetMetrics.maxScrollTop;
      const clamped =
        info && !info.indexing_complete
          ? Math.max(0, lineNum)
          : Math.max(0, Math.min(lineNum, Math.max(0, totalLines - 1)));
      pendingRestoreLineRef.current = null;
      pendingLogEnd.current = null;
      setWrapSubline(null);
      setStartLine(clamped);
      const el = scrollRef.current;
      if (el && targetMax > 0) {
        applyProgramScrollTop(
          el,
          mapRowToScrollTop(Math.min(clamped, targetMax), targetMaxScroll, targetMax),
        );
      }
    },
    [info, totalLines, effectiveTotalLines, lineHeight, viewportHeight, wrap, progress, applyProgramScrollTop],
  );

  const scrollToTailEnd = useCallback(
    (rowCount: number) => {
      if (recordView) {
        // A physical line count is not a CSV record number. Resolve the final
        // record through the new content revision when the tail poll completes.
        csv.setStart(Number.MAX_SAFE_INTEGER);
        needsScrollSyncRef.current = true;
        return;
      }
      const targetMetrics = computeVirtualScrollMetrics({
        activeRowCount: rowCount,
        viewportHeight,
        lineHeight,
        wrap,
        overscanRows: OVERSCAN_ROWS,
        maxVirtualPx: MAX_VIRTUAL_PX,
        lastRowAtTop: contextOpen,
      });
      const newestFirst = searchFilter.isFilterActive && Boolean(searchFilter.logWindow);
      const targetMax = newestFirst ? 0 : targetMetrics.maxStartLine;
      const targetMaxScroll = newestFirst ? 0 : targetMetrics.maxScrollTop;
      setWrapSubline(null);
      if (searchFilter.isFilterActive) {
        searchFilter.setFilterStartIndex(targetMax);
      } else {
        setStartLine(targetMax);
      }
      const el = scrollRef.current;
      if (el) {
        applyProgramScrollTop(el, targetMax > 0 ? targetMaxScroll : 0);
      }
    },
    [recordView, csv.setStart, searchFilter.isFilterActive, searchFilter.logWindow, searchFilter.setFilterStartIndex, lineHeight, viewportHeight, wrap, contextOpen, applyProgramScrollTop],
  );

  searchActionsRef.current = {
    jumpToLine,
    clearTimelineSelection: timeline.clearTimelineSelection,
    getSelectedTimeRange: () => timeline.selectedTimeRange,
    getMarkdownHitCount: () => richViews.mdReaderHitCount,
    stepMarkdownHit: (delta: number) => {
      const count = richViews.mdReaderHitCount;
      if (count > 0) {
        richViews.setMdReaderHitIdx((prev) => (prev + delta + count) % count);
      }
    },
  };

  timelineActionsRef.current = {
    clearFilterViewState: searchFilter.clearFilterViewState,
    cancelPendingSearchTimers: searchFilter.cancelPendingSearchTimers,
    jumpToLine: (lineNum) => {
      setFocusedLine({ line_number: lineNum, byte_offset: 0, text: '', truncated: false, total_line_bytes: 0 });
      jumpToLine(lineNum);
    },
    jumpFilterToAnchor: (lineNum) => void searchFilter.jumpFilterToAnchor(lineNum, true),
    applyTimeRangeFilter: (range) => {
      if (searchFilter.searchMode === 'filter') {
        void searchFilter.runSearchOrFilter({
          mode: 'filter',
          query: searchFilter.searchQuery,
          exclude: searchFilter.excludeQuery,
          caseSens: searchFilter.caseSensitive,
          regex: searchFilter.useRegex,
          levels: searchFilter.selectedLevels,
          ...(searchFilter.trace ? { trace: searchFilter.trace } : {}),
          timeRange: range,
        });
      }
    },
    openFilterWithTimeRange: (nextRange, focusMode) => {
      const requested = focusMode === 'error' ? ['error'] : focusMode === 'error_warn' ? ['error', 'warn'] : null;
      const levels = requested
        ? (searchFilter.selectedLevels.length
          ? searchFilter.selectedLevels.filter((level) => requested.includes(level))
          : requested)
        : searchFilter.selectedLevels;
      if (requested && levels.length === 0) {
        searchFilter.setSearchError(t('text_viewer.histogram_level_conflict'));
        return false;
      }
      searchFilter.setSelectedLevels(levels);
      searchFilter.setSearchOpen(true);
      searchFilter.setSearchMode('filter');
      if (viewMode !== 'source') {
        needsScrollSyncRef.current = true;
        setViewMode('source');
      }
      void searchFilter.runSearchOrFilter({
        mode: 'filter',
        query: searchFilter.searchQuery,
        exclude: searchFilter.excludeQuery,
        caseSens: searchFilter.caseSensitive,
        regex: searchFilter.useRegex,
        levels,
        ...(searchFilter.trace ? { trace: searchFilter.trace } : {}),
        timeRange: nextRange,
      });
    },
  };

  tailActionsRef.current = {
    scrollToTailEnd,
    loadViewport: recordView ? async () => {} : loadViewport,
    loadFilteredViewport: recordView ? async () => {} : searchFilter.loadFilteredViewport,
  };
  function jumpToBookmark(line: number) {
    if (viewMode === 'markdown') {
      progress.accept();
      setStartLine(line);
      richViews.enterReaderAt({ kind: 'line', line });
      return;
    }
    captureBookmarkRoundTrip();
    revealSourceLine(line);
  }

  function revealSourceLine(line: number) {
    searchFilter.clearFilterViewState();
    searchFilter.setSearchMode('find');
    needsScrollSyncRef.current = true;
    setViewMode('source');
    pendingRevealRef.current = { lineNumber: line };
    setFocusedLine({ line_number: line, byte_offset: 0, text: '', truncated: false, total_line_bytes: 0 });
    jumpToLine(line);
  }

  // Someone reading the rendered page is taken to the block there, not thrown into its source.
  function revealExcerptLine(line: number) {
    if (viewMode !== 'markdown') {
      revealSourceLine(line);
      return;
    }
    progress.accept();
    setStartLine(line);
    richViews.enterReaderAt({ kind: 'line', line });
  }

  // Shows the quoted line at once. Only if the quote is no longer there are the lines around it
  // searched, and any navigation in the meantime ends the search.
  async function revealJump(jump: ViewerJump) {
    const at = textPosition(jump.anchor);
    if (!at) return;
    revealExcerptLine(at.line);
    const { excerpt } = jump;
    if (!excerpt) { jump.onLocated?.(false); return; }
    const action = progress.current();
    const read = (start: number, count: number) =>
      engineClient.textReadViewport(tab.doc_id, start, count, 0, MAX_COLS);
    try {
      const here = await read(at.line, Math.min(EXCERPT_READ_LINES, excerpt.split('\n').length + 1));
      const exact = !here.locating && !here.approximate;
      const initial = locateExcerpt(here.lines, at.line, excerpt);
      let found = { line: at.line, certain: exact && initial.certain && initial.line === at.line };
      if (!found.certain && exact && (await jump.changed) !== false) {
        if (progress.current() !== action) return;
        const { first, last } = excerptWindow(at.line, here.total_lines);
        const rows: TextLineSlice[] = [];
        let next = first;
        while (next <= last) {
          if (progress.current() !== action) return;
          const part = await read(next, Math.min(EXCERPT_READ_LINES, last - next + 1));
          const tail = part.lines.at(-1);
          if (!tail || part.lines[0].line_number !== next || tail.line_number > last ||
            part.locating || part.approximate || part.total_lines !== here.total_lines) break;
          rows.push(...part.lines);
          next = tail.line_number + 1;
        }
        if (next > last && (here.indexing_complete || last < here.total_lines - 1)) {
          found = locateExcerpt(rows, at.line, excerpt);
        }
      }
      if (progress.current() !== action) return;
      if (found.line !== at.line) revealExcerptLineRef.current(found.line);
      jump.onLocated?.(found.certain);
    } catch {
      if (progress.current() === action) jump.onLocated?.(false);
    }
  }
  const revealExcerptLineRef = useRef(revealExcerptLine);
  revealExcerptLineRef.current = revealExcerptLine;
  const arrivingJumpRef = useRef<ViewerJump | null>(null);

  function sendExcerpt(excerpt: string, line: number | null, anchor: AnchorCoordinate | null) {
    // A failure has been reported by the bridge already.
    void appendDocRefToCanvas({
      title: tab.metadata.title,
      ...excerptSource(tab),
      sourceUri: tab.uri,
      viewerKind: 'text',
      excerpt,
      lineHint: line === null ? null : line + 1,
      anchor,
      defaults: {
        defaultNotebookTitle: t('notes.default_notebook'),
        defaultSectionTitle: t('notes.default_section'),
        defaultPageTitle: t('notes.default_page'),
      },
    }).catch(() => {});
  }

  // Rendered and structured views quote what they show. Positions come from the source, found
  // the same way as for bookmarks.
  const sendRichExcerptRef = useRef<SendTextExcerpt>(() => {});
  sendRichExcerptRef.current = (text, point) => {
    void (async () => {
      try {
        const excerpt = (typeof text === 'string' ? text : await text()).slice(0, MAX_EXCERPT_CHARS);
        if (!excerpt.trim()) return;
        const place = info && await sourceLocator(tab.doc_id, info.encoding, info.total_lines, info.file_size)
          .capturePoint(point).catch(() => null);
        const anchor = place?.anchor ?? (point.line >= 0 ? textLineAnchor(point.line) : null);
        sendExcerpt(excerpt, anchor && (textPosition(anchor)?.line ?? null), anchor);
      } catch {
        emitNotesToast({ kind: 'error', messageKey: 'notes.excerpt_failed' });
      }
    })();
  };
  const sendRichExcerpt = useCallback<SendTextExcerpt>((text, point) => sendRichExcerptRef.current(text, point), []);

  // Only the decoded prefix determines the dialect, never a filtered or scrolled window.
  async function loadCsvPrefix(docInfo: TextDocumentInfo, revision: number, viewport: TextLineSlice[] = []) {
    if (!docInfo.is_csv || revision !== encodingRevision.current) return;
    const docId = tab.doc_id;
    const count = Math.min(docInfo.total_lines, isTsv ? 1 : CSV_SAMPLE_LINES);
    const head = viewport.slice(0, count).filter((line) => line.line_number < count);
    const missing = Array.from({ length: count }, (_, i) => i)
      .filter((i) => !head.some((line) => line.line_number === i));
    let prefix = head;
    if (missing.length > 0) {
      // Keep the existing full-width header read. Additional sample rows use the smaller limit.
      const otherNumbers = missing.filter((i) => i !== 0);
      const [header, others] = await Promise.all([
        missing[0] === 0 ? engineClient.textReadLines(docId, [0], 0, MAX_COLS).catch(() => []) : [],
        otherNumbers.length
          ? engineClient.textReadLines(docId, otherNumbers, 0, CSV_SAMPLE_COLS).catch(() => [])
          : [],
      ]);
      prefix = [...header, ...head, ...others];
    }
    if (activeDocIdRef.current !== docId || revision !== encodingRevision.current) return;
    setCsvPrefix({
      docId, encoding: docInfo.encoding,
      delimiter: isTsv ? '\t' : detectCsvDelimiter(prefix),
    });
  }

  // Initial load on document change
  useEffect(() => {
    let cancelled = false;
    const revision = ++encodingRevision.current;
    setCsvPrefix(null);
    viewportCoalescerRef.current?.cancel();
    initializedRef.current = false;
    needsScrollSyncRef.current = true;
    const currentSavedView =
      getViewerState<TabViewState>(tab.doc_id) ??
      parsePersistedTextViewState(tab.view_state);
    const hasExplicitSavedViewMode =
      currentSavedView != null &&
      (getViewerState<TabViewState>(tab.doc_id) != null ||
        typeof tab.view_state?.viewMode === 'string');
    const restoredLine =
      currentSavedView?.startLine ??
      (tab.last_anchor?.kind === 'text_byte_range' && tab.last_anchor.line_hint != null
        ? Math.max(0, tab.last_anchor.line_hint)
        : 0);
    const restoredMode: TextViewMode = currentSavedView?.viewMode ?? 'source';
    // Spot requested by the Markdown link that opened (or switched to) this document.
    const pendingFragment = peekPendingFragment(tab.uri);
    const restoredWrap = currentSavedView?.wrap ?? false;
    const restoredFontSize = currentSavedView?.fontSize ?? DEFAULT_FONT_SIZE;
    const restoredEncodingOverride = currentSavedView?.encodingOverride ?? null;
    const restoredFoldAll = currentSavedView?.foldAllStacks ?? false;
    const restoredCollapsedHeads = currentSavedView?.collapsedStackHeads ?? [];
    const restoredExpandedHeads = currentSavedView?.expandedStackHeads ?? [];
    const restoredTimeRange = currentSavedView?.selectedTimeRange ?? null;
    const restoredZoomStack = currentSavedView?.histogramZoomStack ?? [];
    const restoredHistogramOpen = currentSavedView?.histogramOpen ?? false;
    const restoredBookmarksOpenPref = currentSavedView?.bookmarksOpen;
    const restoredFocusedLineNum = currentSavedView?.focusedLineNumber ?? null;
    const restoredTailEnabled = !compressed && Boolean(currentSavedView?.tailEnabled);
    const restoredForceLogMode = currentSavedView?.forceLogMode ?? false;
    const restoredMdTocOpen = currentSavedView?.mdTocOpen ?? false;
    const restoredCodeOutlineOpen = currentSavedView?.codeOutlineOpen ?? false;
    const restoredMdWidthMode: MarkdownWidthMode =
      currentSavedView?.mdWidthMode === 'full' || currentSavedView?.mdWidthMode === 'wide'
        ? 'full'
        : 'standard';

    const restoredSearch: RestoreSearchStateParams = {
      searchOpen: currentSavedView?.searchOpen ?? false,
      searchMode: currentSavedView?.searchMode ?? 'find',
      searchQuery: currentSavedView?.searchQuery ?? '',
      excludeQuery: currentSavedView?.excludeQuery ?? '',
      includeChips: (currentSavedView?.includeChips ?? []).map((c) => ({ ...c })),
      excludeChips: (currentSavedView?.excludeChips ?? []).map((c) => ({ ...c })),
      includeMode: currentSavedView?.includeMode ?? 'all',
      selectedLevels: currentSavedView?.selectedLevels ?? [],
      includeStackTraces: currentSavedView?.includeStackTraces ?? true,
      caseSensitive: currentSavedView?.caseSensitive ?? false,
      useRegex: currentSavedView?.useRegex ?? false,
      resultsDrawerOpen: currentSavedView?.resultsDrawerOpen ?? false,
      filterStartIndex: currentSavedView?.filterStartIndex ?? 0,
      highlightRules: currentSavedView?.highlightRules ?? [],
      timeRange: restoredTimeRange,
    };

    setStartLine(restoredLine);
    setWrap(restoredWrap);
    setLogFixedPrefix(parseLogFixedPrefix(currentSavedView?.logFixedPrefix));
    setShowWhitespace(Boolean(currentSavedView?.showWhitespace));
    setFontSize(restoredFontSize);
    setViewMode(restoredMode);
    setSelectedWord('');
    const restoredMdChunkedMode = currentSavedView?.mdChunkedMode ?? false;
    richViews.resetRichViewsForDocSwitch(
      restoredMdTocOpen,
      restoredMdWidthMode,
      currentSavedView?.mdReaderAnchor ?? null,
      restoredMdChunkedMode,
      restoredCodeOutlineOpen,
    );
    searchFilter.restoreSearchForDocSwitch(restoredSearch);
    tail.resetTailForDocSwitch(restoredTailEnabled);
    setForceLogMode(restoredForceLogMode);
    setContextMenu(null);
    setInspectedLine(null);
    setGotoOpen(false);
    setGotoError(null);
    setFoldAllStacks(restoredFoldAll);
    setCollapsedStackHeads(new Set(restoredCollapsedHeads));
    setExpandedStackHeads(new Set(restoredExpandedHeads));
    timeline.resetTimelineForDocSwitch(restoredHistogramOpen, restoredZoomStack, restoredTimeRange);
    bookmarkSuite.resetBookmarksForDocSwitch(restoredBookmarksOpenPref);
    setFocusedLine(null);
    setToolsMenuOpen(false);

    async function initDocInner() {
      const rawDocInfo = await engineClient.textGetInfo(tab.doc_id);
      if (cancelled) return;
      initialDetectedEncodingRef.current = rawDocInfo.detected_encoding ?? rawDocInfo.encoding;

      let docInfo = rawDocInfo;
      if (
        restoredEncodingOverride &&
        restoredEncodingOverride.length > 0 &&
        restoredEncodingOverride !== docInfo.encoding
      ) {
        try {
          docInfo = await engineClient.textSetEncoding(tab.doc_id, restoredEncodingOverride);
          if (cancelled) return;
        } catch {
          // Keep detected encoding if saved override is no longer applicable
        }
      }

      const isIgnoreTab = detectIgnoreFile(textExt, innerName);
      const baseMode: TextViewMode = !hasExplicitSavedViewMode
        ? docInfo.is_markdown
          ? 'markdown'
          : isIgnoreTab
            ? 'ignore_rules'
            : restoredMode
        : restoredMode;
      // A link to a heading of this file shows it in the rendered view.
      const effectiveMode: TextViewMode =
        pendingFragment && docInfo.is_markdown ? 'markdown' : baseMode;
      const opensReader = effectiveMode === 'markdown' && docInfo.is_markdown;
      // The rendered page is requested now, alongside the first source page.
      const markdownHtml = opensReader ? richViews.prefetchMarkdownHtml(tab.doc_id) : undefined;
      if (!opensReader) {
        // The open time is only measured up to the first rendered Markdown page.
        useAppStore.getState().consumeDocStartPerf(tab.doc_id);
      }

      pendingRestoreLineRef.current = null;
      const initMetrics = computeVirtualScrollMetrics({
        activeRowCount: docInfo.total_lines,
        viewportHeight,
        lineHeight: Math.round(restoredFontSize * 1.6),
        wrap: restoredWrap,
        overscanRows: OVERSCAN_ROWS,
        maxVirtualPx: MAX_VIRTUAL_PX,
      });
      // For a large file whose sparse index is still scanning, do not clamp `restoredLine`
      // against the initial 2000-line prefix: ask `textReadViewport` directly (which advances
      // a bounded index segment) and re-clamp against the updated `resp.total_lines`.
      const openAtEnd = openLogEnd && textExt.toLowerCase() === 'log' &&
        !pendingFragment && !restoredSearch.searchOpen && !restoredTailEnabled &&
        restoredFocusedLineNum === null && effectiveMode === 'source';
      const requestedStart = docInfo.indexing_complete
        ? openAtEnd ? initMetrics.maxStartLine : Math.min(restoredLine, initMetrics.maxStartLine)
        : Math.max(0, restoredLine);
      const seq = ++viewportSeqRef.current;
      const initialCount = Math.max(initMetrics.fetchRows, DEFAULT_VISIBLE_ROWS + OVERSCAN_ROWS);
      let resp = await engineClient.textReadViewport(
        tab.doc_id,
        requestedStart,
        initialCount,
        0,
        MAX_COLS,
      );
      if (cancelled || seq !== viewportSeqRef.current) return;

      const postMetrics = computeVirtualScrollMetrics({
        activeRowCount: resp.total_lines,
        viewportHeight,
        lineHeight: Math.round(restoredFontSize * 1.6),
        wrap: restoredWrap,
        overscanRows: OVERSCAN_ROWS,
        maxVirtualPx: MAX_VIRTUAL_PX,
      });
      let targetStart = Math.min(requestedStart, postMetrics.maxStartLine);
      if (resp.locating || resp.approximate) {
        targetStart = requestedStart;
      } else if (!resp.indexing_complete && requestedStart > postMetrics.maxStartLine) {
        // Still beyond the bounded advance segment: show the end of the indexed prefix
        // for now and finish restoring once background indexing catches up.
        pendingRestoreLineRef.current = requestedStart;
        if (resp.lines.length === 0) {
          resp = await engineClient.textReadViewport(
            tab.doc_id,
            targetStart,
            initialCount,
            0,
            MAX_COLS,
          );
          if (cancelled || seq !== viewportSeqRef.current) return;
        }
      } else if (resp.indexing_complete && resp.lines.length === 0 && targetStart < requestedStart) {
        resp = await engineClient.textReadViewport(
          tab.doc_id,
          targetStart,
          initialCount,
          0,
          MAX_COLS,
        );
        if (cancelled || seq !== viewportSeqRef.current) return;
      } else {
        targetStart = Math.min(requestedStart, postMetrics.maxStartLine);
      }

      const initialViewport = sourceViewport(resp.lines, resp);
      await richViews.hydrateRichViewsOnInit({
        docId: tab.doc_id,
        docInfo,
        effectiveMode,
        restoredMode,
        isIgnoreTab,
        restoredStartLine: restoredLine,
        pendingFragment,
        targetStart,
        respLines: initialViewport.lines,
        respTotalLines: resp.total_lines,
        respIndexingComplete: resp.indexing_complete,
        markdownHtml,
        isCancelled: () => cancelled,
      });
      if (cancelled) return;
      if (pendingFragment) clearPendingFragment(tab.uri);

      void loadCsvPrefix(docInfo, revision, initialViewport.lines);
      if (restoredFocusedLineNum !== null) {
        const matched = initialViewport.lines.find((l) => l.line_number === restoredFocusedLineNum);
        setFocusedLine(
          matched ?? {
            line_number: restoredFocusedLineNum,
            byte_offset: 0,
            text: '',
            truncated: false,
            total_line_bytes: 0,
          },
        );
      }
      pendingLogEnd.current = openAtEnd && !docInfo.indexing_complete ? tab.doc_id : null;
      initializedRef.current = true;
      setStartLine(targetStart);
      setInfo({
        ...docInfo,
        total_lines: resp.total_lines,
        indexing_complete: resp.indexing_complete,
      });
      setSourceViewport(initialViewport);
      // Seed the scroll window cache with the initial fetch.
      if (initialViewport.lines.length > 0) {
        sourceWindowCacheRef.current?.store({
          epoch: `${tab.doc_id}|${docInfo.encoding}|${searchFilter.drawerCacheEpoch}`,
          start: initialViewport.lines[0].line_number,
          lines: initialViewport.lines,
          total: resp.total_lines,
          fileSize: docInfo.file_size,
        });
      }

      pendingRestoredSearchRef.current = {docId: tab.doc_id, params: restoredSearch};
      arrivingJumpRef.current ??= consumePendingViewerJump(tab.uri, tab.doc_id);
    }

    async function initDoc() {
      try {
        await initDocInner();
      } catch (error) {
        // Closing a tab while its first info/viewport read is in flight makes the
        // engine reject the late call with `unknown doc_id {id}`; the binding is gone.
        if (cancelled || isClosedDocumentError(error, tab.doc_id)) return;
        console.error(error);
      }
    }

    void initDoc();
    return () => {
      cancelled = true;
      encodingRevision.current++;
      viewportCoalescerRef.current?.cancel();
    };
  }, [tab.doc_id]);

  // Excerpt cards. One that arrives while the file is still being read waits for its first
  // lines, or restoring the last position would override it.
  const showArrivingJump = () => {
    const jump = arrivingJumpRef.current;
    if (!jump || !info || !initializedRef.current) return;
    arrivingJumpRef.current = null;
    void revealJump(jump);
  };
  const showArrivingJumpRef = useRef(showArrivingJump);
  showArrivingJumpRef.current = showArrivingJump;
  useEffect(() => showArrivingJumpRef.current(), [tab.doc_id, info]);
  useEffect(() => subscribeViewerJump(tab.uri, (jump) => {
    arrivingJumpRef.current = jump;
    showArrivingJumpRef.current();
  }, tab.doc_id), [tab.doc_id, tab.uri]);

  // Start restored searches only after the initial document size/version
  // has committed, not against the previous (or empty) source identity.
  useEffect(() => {
    const saved = pendingRestoredSearchRef.current;
    if (!saved || saved.docId !== tab.doc_id || !info || !initializedRef.current) return;
    pendingRestoredSearchRef.current = null;
    searchFilter.retriggerRestoredSearch(saved.params, saved.anchorLine);
  }, [tab.doc_id, info, searchFilter.retriggerRestoredSearch]);

  const loadBookmarks = bookmarkSuite.loadBookmarks;

  const persistCurrentState = useCallback(async () => {
    if (!initializedRef.current) return;
    const action = progress.current();
    const docId = tab.doc_id;
    const snapshot = latestStateRef.current;
    // Do not freeze a provisional anchor for this action on debounce or close.
    if (snapshot.sourceLocating) return;
    const store = useAppStore.getState();
    // Probe the rendered reader for its live scroll position before falling back to the
    // debounced ref, so reloading within the 150 ms scroll debounce never drops the spot.
    const readerAnchor =
      (snapshot.viewMode === 'markdown' ? richViews.readerProbeRef.current?.() : null) ??
      richViews.mdReaderAnchorRef.current;
    const sharedStartLine =
      snapshot.viewMode === 'markdown' && readerAnchor
        ? readerAnchor.topLine
        : (pendingRestoreLineRef.current ?? snapshot.startLine);
    const fullViewState: TabViewState = {
      startLine: sharedStartLine,
      colStart: 0,
      wrap: snapshot.wrap,
      logFixedPrefix: snapshot.logFixedPrefix,
      showWhitespace: snapshot.showWhitespace,
      fontSize: snapshot.fontSize,
      viewMode: snapshot.viewMode,
      encodingOverride: snapshot.encodingOverride,
      foldAllStacks: snapshot.foldAllStacks,
      collapsedStackHeads: snapshot.collapsedStackHeads,
      expandedStackHeads: snapshot.expandedStackHeads,
      highlightRules: snapshot.highlightRules,
      searchOpen: snapshot.searchOpen,
      searchMode: snapshot.searchMode,
      searchQuery: snapshot.searchQuery,
      excludeQuery: snapshot.excludeQuery,
      includeChips: snapshot.includeChips,
      excludeChips: snapshot.excludeChips,
      includeMode: snapshot.includeMode,
      selectedLevels: snapshot.selectedLevels,
      includeStackTraces: snapshot.includeStackTraces,
      caseSensitive: snapshot.caseSensitive,
      useRegex: snapshot.useRegex,
      selectedTimeRange: snapshot.selectedTimeRange,
      histogramZoomStack: snapshot.histogramZoomStack,
      histogramOpen: snapshot.histogramOpen,
      bookmarksOpen: snapshot.bookmarksOpen,
      resultsDrawerOpen: snapshot.resultsDrawerOpen,
      filterStartIndex: snapshot.filterStartIndex,
      focusedLineNumber: snapshot.focusedLineNumber,
      tailEnabled: snapshot.tailEnabled,
      forceLogMode: snapshot.forceLogMode,
      mdTocOpen: snapshot.mdTocOpen,
      codeOutlineOpen: snapshot.codeOutlineOpen,
      mdWidthMode: snapshot.mdWidthMode,
      mdChunkedMode: snapshot.mdChunkedMode,
      mdReaderAnchor: readerAnchor ?? undefined,
    };
    const state = fullViewState as unknown as Record<string, unknown>;
    store.setViewerState(docId, state);
    store.updateTabViewState(
      docId,
      state,
      snapshot.fontSize / DEFAULT_FONT_SIZE,
    );
    let anchorLine = snapshot.firstLine;
    if (snapshot.viewMode !== 'csv_table' &&
        anchorLine?.line_number !== sharedStartLine && action) {
      // The source viewport does not follow the reader; look up the exact byte offset instead.
      const [exact] = await engineClient
        .textReadLines(docId, [sharedStartLine], 0, 1)
        .catch(() => [] as TextLineSlice[]);
      if (progress.current() !== action || useAppStore.getState().viewerStates[docId] !== state) return;
      anchorLine = exact ?? null;
    }
    const anchor: AnchorCoordinate | null = anchorLine
      ? {
          kind: 'text_byte_range',
          start_byte: anchorLine.byte_offset,
          end_byte: anchorLine.byte_offset,
          line_hint: anchorLine.line_number,
        }
      : null;
    if (anchor) {
      store.updateTabAnchor(docId, anchor);
    }
    await progress.save(action, {
      anchor, zoom: snapshot.fontSize / DEFAULT_FONT_SIZE, state,
    });
    // `richViews` is read through its stable ref only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.doc_id, progress]);

  // Register flusher & persist full view state + anchor when switching tabs or closing
  useEffect(() => {
    const unregister = registerViewerFlusher(tab.doc_id, async () => {
      // A pending scroll from a TOC/search jump can supersede the exact-line lookup
      // during Quit. Re-sample that binding instead of losing its only final save.
      // Keep the existing stale-action guard and bound retries even during smooth scroll.
      for (let attempt = 0; attempt < 3; attempt++) {
        const action = progress.current();
        await persistCurrentState();
        if (action === progress.current() || activeDocIdRef.current !== tab.doc_id) break;
      }
    });
    return () => {
      unregister();
      void persistCurrentState().catch(() => {});
    };
  }, [tab.doc_id, persistCurrentState, progress]);

  const adaptiveCaps = useMemo(
    () =>
      resolveTextAdaptiveCapabilities({
        compressed,
        mimeOrExt: textExt,
        title: innerName,
        info,
        minimap: timeline.minimap,
        filterSummary: searchFilter.filterSummary,
        selectedLevels: searchFilter.selectedLevels,
        forceLogMode,
        tailEnabled: tail.tailEnabled,
        foldAllStacks,
        includeStackTraces: searchFilter.includeStackTraces,
        histogramOpen: timeline.histogramOpen,
        hasSelectedTimeRange: Boolean(timeline.selectedTimeRange),
        hasSearchHits: searchFilter.searchHits.length > 0,
      }),
    [
      compressed,
      textExt,
      innerName,
      info,
      timeline.minimap,
      searchFilter.filterSummary,
      searchFilter.selectedLevels,
      forceLogMode,
      tail.tailEnabled,
      foldAllStacks,
      searchFilter.includeStackTraces,
      timeline.histogramOpen,
      timeline.selectedTimeRange,
      searchFilter.searchHits.length,
    ],
  );

  const logToolbar = adaptiveCaps.isLogProfile && viewMode === 'source';
  const openLineMenu = useCallback((payload: NonNullable<typeof contextMenu>) => {
    const original = logToolbar && logFixedPrefix.mode !== 'off' && scrollRef.current
      ? readFixedLogCopy(scrollRef.current) : null;
    setContextMenu({
      ...payload,
      selectedText: original && payload.selectedText ? original : payload.selectedText,
      selection: payload.selectedText && scrollRef.current ? readSourceSelection(scrollRef.current) : null,
    });
  }, [logToolbar, logFixedPrefix.mode]);
  const handleLogWheelZoom = useCallback((step: -1 | 1) => {
    const next = adjustFontSize(step);
    emitZoomFeedback(`${Math.round((next / DEFAULT_FONT_SIZE) * 100)}%`);
  }, [adjustFontSize]);
  // Like Markdown, consume only Ctrl+vertical wheel on the current document
  // viewport. The ordinary virtual-scroll listener remains unchanged.
  useCtrlWheelZoom(scrollRef, logToolbar ? handleLogWheelZoom : undefined,
    [tab.doc_id, logToolbar, handleLogWheelZoom, switchingEncoding, diffTarget]);

  // Register unified Find capability (CAP-01) & Viewport Fit, Zoom, Print actions
  const textViewId = useAppStore(
    (s) => s.viewBindings[tab.doc_id]?.viewId ?? `document:${tab.doc_id}`,
  );
  const searchOpenRef = useRef(searchFilter.searchOpen);
  searchOpenRef.current = searchFilter.searchOpen;

  useEffect(() => {
    notifyFindCapabilityChanged();
  }, [searchFilter.searchOpen]);

  const shellCtrlRef = useRef({
    setMdWidthMode: richViews.setMdWidthMode,
    mdWidthMode: richViews.mdWidthMode,
    wrap,
    adjustFontSize,
    resetFontSize,
    openFind: () => {},
    closeFind: () => {},
    toggleFind: () => {},
    openProperties: () => {},
    openPrint: () => {},
  });
  shellCtrlRef.current = {
    setMdWidthMode: richViews.setMdWidthMode,
    mdWidthMode: richViews.mdWidthMode,
    wrap,
    adjustFontSize,
    resetFontSize,
    openFind: () => {
      searchFilter.setSearchOpen(true);
      window.setTimeout(() => {
        const input = searchFilter.searchInputRef.current;
        input?.focus();
        input?.select();
      }, 0);
    },
    closeFind: () => searchFilter.closeSearchBarAndReset(),
    toggleFind: () => {
      if (searchFilter.searchOpen) {
        searchFilter.closeSearchBarAndReset();
      } else {
        searchFilter.setSearchOpen(true);
        window.setTimeout(() => {
          const input = searchFilter.searchInputRef.current;
          input?.focus();
          input?.select();
        }, 0);
      }
    },
    openProperties: () => setPropertiesOpen(true),
    openPrint: openTextPrintModal,
  };

  useLayoutEffect(() => {
    return registerFindCapability(textViewId, {
      open: () => shellCtrlRef.current.openFind(),
      close: () => shellCtrlRef.current.closeFind(),
      toggle: () => shellCtrlRef.current.toggleFind(),
      step: (delta) => handleF3StepRef.current(delta),
      isOpen: () => searchOpenRef.current,
    });
  }, [textViewId]);

  const isMarkdownDoc = Boolean(info?.is_markdown);
  const printActionRef = useRef<() => void>(() => {});
  printActionRef.current =
    isMarkdownDoc && viewMode === 'markdown'
      ? () => {
          if (richViews.mdPrintRef.current) richViews.mdPrintRef.current();
          else printMarkdownArticle(window, tab.doc_id);
        }
      : () => shellCtrlRef.current.openPrint();

  useLayoutEffect(() => {
    return registerPrintCapability(textViewId, {
      print: () => printActionRef.current(),
    });
  }, [textViewId]);

  useEffect(() => {
    const fitProps =
      viewMode === 'csv_table'
        ? {}
        : viewMode === 'markdown'
          ? {
              fitLabelKeys: { fit_width: 'text_viewer.md_width_full', actual_size: 'text_viewer.md_width_standard' },
              fitWidth: () => { progress.accept(); shellCtrlRef.current.setMdWidthMode('full'); },
              actualSize: () => { progress.accept(); shellCtrlRef.current.setMdWidthMode('standard'); },
              getActiveMode: () =>
                (shellCtrlRef.current.mdWidthMode === 'full' ? 'fit_width' : 'actual_size') as
                  | 'fit_width'
                  | 'actual_size',
            }
          : {
              fitLabelKeys: { fit_width: 'text_viewer.wrap_on', actual_size: 'text_viewer.wrap_off' },
              fitWidth: () => { progress.accept(); setWrap(true); },
              actualSize: () => { progress.accept(); setWrap(false); },
              getActiveMode: () =>
                (shellCtrlRef.current.wrap ? 'fit_width' : 'actual_size') as
                  | 'fit_width'
                  | 'actual_size',
            };
    return registerViewportFitController(tab.doc_id, {
      ...fitProps,
      zoomIn: () => shellCtrlRef.current.adjustFontSize(1),
      zoomOut: () => shellCtrlRef.current.adjustFontSize(-1),
      resetZoom: () => shellCtrlRef.current.resetFontSize(),
      getZoomLabel: () => `${Math.round((fontSizeRef.current / DEFAULT_FONT_SIZE) * 100)}%`,
      openProperties: () => shellCtrlRef.current.openProperties(),
      propertiesLabelKey: 'menu.document_properties',
      documentActionsInMenu: logToolbar,
    });
  }, [tab.doc_id, viewMode, richViews.mdWidthMode, wrap, isMarkdownDoc, logToolbar]);

  // Listen to background sparse index completion and streaming search hits
  useEffect(() => {
    const subscription = subscribeViewerEvents((evt) => {
        if (
          evt.event === 'viewer_event' &&
          evt.viewer_kind === 'text' &&
          evt.doc_id === tab.doc_id
        ) {
          const searchCompleted = decodeTextSearchCompleted(evt);
          if (searchCompleted) {
            searchFilter.handleSearchCompleted(searchCompleted.requestId, searchCompleted.payload);
            return;
          }
          const completed = decodeTextIndexCompleted(evt);
          if (!completed) return;
          const totalLines = completed.total_lines;
          if (latestStateRef.current.startLine > 0) {
            needsScrollSyncRef.current = true;
          }
          // LOG-16: never regress a total a tail poll already advanced
          // past this completion snapshot.
          setInfo((prev) =>
            prev
              ? {
                  ...prev,
                  total_lines: Math.max(prev.total_lines, totalLines),
                  indexing_complete: true,
                }
              : prev,
          );
        } else if (evt.event === 'search_hit_batch' && evt.doc_id === tab.doc_id) {
          searchFilter.enqueueSearchHitBatch(evt.request_id, evt.anchors);
        }
    });
    return subscription.dispose;
  }, [tab.doc_id, searchFilter.enqueueSearchHitBatch, searchFilter.handleSearchCompleted]);

  // Fallback polling while large-file background indexing is running in case completion event raced
  const hasInfo = info !== null;
  const isIndexingComplete = info?.indexing_complete ?? true;
  useEffect(() => {
    if (pendingLogEnd.current !== tab.doc_id || !hasInfo || !isIndexingComplete) return;
    pendingLogEnd.current = null;
    scrollToTailEnd(totalLines);
  }, [hasInfo, isIndexingComplete, scrollToTailEnd, tab.doc_id, totalLines]);
  useEffect(() => {
    if (!hasInfo || isIndexingComplete) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void engineClient.textGetInfo(tab.doc_id).then((next) => {
        if (cancelled) return;
        setInfo((prev) => {
          if (!prev) return prev;
          // LOG-16: an in-flight poll resolving after index_completed
          // must not regress total/indexing state (same stale-snapshot
          // race as the viewport path).
          const total = Math.max(prev.total_lines, next.total_lines);
          const indexingComplete = prev.indexing_complete || next.indexing_complete;
          if (prev.total_lines === total && prev.indexing_complete === indexingComplete) {
            return prev;
          }
          if (latestStateRef.current.startLine > 0) {
            needsScrollSyncRef.current = true;
          }
          return { ...next, total_lines: total, indexing_complete: indexingComplete };
        });
      });
    }, 400);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [tab.doc_id, isIndexingComplete, hasInfo]);

  const scrollByLines = useCallback(
    (deltaLines: number, boundaryJump = false) => {
      if (deltaLines === 0) return;
      const ws = wheelStateRef.current;
      // LOG-23 slice 1: a wrap row taller than the viewport is walked in
      // sub-line steps (one lineHeight per logical line) before the start
      // row advances, so its middle screens are reachable. The start row
      // (and therefore the LOG-11 anchor) does not move while offsetting.
      // Ctrl+Home/End (explicit boundaryJump) must leave the row immediately.
      const rowWindowReady = ws.isFilterActive
        ? ws.filteredViewportStart === ws.activeStartRow
        : ws.firstRenderedLineNumber === ws.activeStartRow;
      const wrapTallReady = ws.wrap && !recordView && rowWindowReady;
      const firstRowEl = wrapTallReady && ws.firstRenderedLineNumber !== null
        ? scrollRef.current?.querySelector<HTMLElement>(
            `[data-testid="log-line-${ws.firstRenderedLineNumber}"]`,
          )
        : null;
      const rowHeightPx = firstRowEl?.offsetHeight ?? 0;
      const tallRowActive =
        wrapTallReady && (rowHeightPx > ws.viewportHeight || ws.wrapSublineOffsetPx > 0);
      if (tallRowActive && ws.activeRowCount <= ws.visibleRows) {
        smallWrapOverflowRef.current = true;
      }
      // Small files (rows <= viewport) still need sub-line walking through a
      // tall wrapped row even though normal virtual scrolling is inactive.
      const smallWrapNav = ws.wrap && !recordView && ws.activeRowCount <= ws.visibleRows &&
        (tallRowActive || smallWrapOverflowRef.current);
      if (!tallRowActive && !smallWrapNav &&
          (ws.activeRowCount <= ws.visibleRows || ws.maxStartLine <= 0)) return;
      let clearSubline = false;
      if (tallRowActive && !boundaryJump) {
        const step = advanceWrapSubline({
          offsetPx: ws.wrapSublineOffsetPx,
          deltaPx: deltaLines * ws.lineHeight,
          rowHeightPx,
          viewportHeightPx: ws.viewportHeight,
        });
        if (step.rowDelta === 0) {
          if (ws.tailEnabled && (ws.newestFirst ? deltaLines > 0 : deltaLines < 0)) tail.setTailPaused(true);
          progress.accept();
          setWrapSubline({ row: ws.activeStartRow, offsetPx: step.offsetPx });
          return;
        }
        // Leaving the tall row: fall through with a single-row step so
        // the remainder of a large delta is not applied twice.
        deltaLines = step.rowDelta;
        clearSubline = true;
      } else if (ws.wrap && !recordView && (boundaryJump || ws.wrapSublineOffsetPx > 0)) {
        clearSubline = true;
      }
      if (boundaryJump) wrapEnterFromBelowRef.current = null;
      const maxStartRow = ws.maxStartLine > 0
        ? ws.maxStartLine
        : (ws.wrap && !recordView ? Math.max(0, ws.activeRowCount - 1) : 0);
      const nextRow = Math.max(0, Math.min(maxStartRow, ws.activeStartRow + deltaLines));
      if (ws.tailEnabled && (ws.newestFirst ? deltaLines > 0 : deltaLines < 0)) {
        tail.setTailPaused(true);
      }
      if (nextRow === ws.activeStartRow) {
        // Single tall row (or already at the boundary): keep the current
        // screen instead of snapping back to the row top; boundary jumps
        // still reset to the exact first/last line.
        if (clearSubline && boundaryJump) setWrapSubline(null);
        return;
      }
      if (clearSubline) setWrapSubline(null);
      wrapEnterFromBelowRef.current =
        ws.wrap && !recordView && !boundaryJump && deltaLines < 0 ? nextRow : null;
      progress.accept();
      pendingRestoreLineRef.current = null;
      ws.activeStartRow = nextRow;
      if (recordView) {
        csv.setStart(nextRow);
      } else if (ws.isFilterActive) {
        searchFilter.setFilterStartIndex(nextRow);
      } else {
        setStartLine(nextRow);
      }
      const el = scrollRef.current;
      if (el) {
        applyProgramScrollTop(
          el,
          mapRowToScrollTop(nextRow, ws.maxScrollTop, ws.maxStartLine),
        );
      }
    },
    [recordView, csv.setStart, searchFilter.setFilterStartIndex, tail.setTailPaused, progress, applyProgramScrollTop],
  );

  const sourceSelectable = viewMode === 'source' && !!info && !sourceLocating && !diffTarget &&
    !searchFilter.isFilterActive && !switchingEncoding;
  // A growing log keeps its selection: appended bytes do not move the ones before them.
  const { error: sourceCopyError, actions: sourceActions } = useSourceSelection(scrollRef, tab.doc_id, info,
    sourceSelectable ? `${sourceWindowEpochRef.current}|${info.is_markdown ? info.file_size : ''}` : null, scrollByLines);

  // Intercept vertical mouse wheel to scroll a predictable fixed number of lines regardless of file compression ratio.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || viewMode === 'markdown') return;
    const onWheel = (e: WheelEvent) => {
      if (
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        e.deltaY === 0 ||
        Math.abs(e.deltaY) <= Math.abs(e.deltaX)
      ) {
        return;
      }
      // Context drawers own their own bounded vertical scroll. Do not
      // interpret their pixel wheel as a jump between filter matches.
      const contextScroll = e.target instanceof Element
        ? e.target.closest<HTMLElement>('[data-context-scroll]') : null;
      if (contextScroll) {
        const atEdge = e.deltaY < 0 ? contextScroll.scrollTop <= 0
          : contextScroll.scrollTop + contextScroll.clientHeight >= contextScroll.scrollHeight - 1;
        if (atEdge) e.preventDefault();
        return;
      }
      const ws = wheelStateRef.current;
      if ((ws.activeRowCount <= ws.visibleRows || ws.maxStartLine <= 0) &&
          !(ws.wrap && !recordView)) {
        return;
      }
      e.preventDefault();

      let deltaLines = 0;
      if (e.deltaMode === 1) {
        deltaLines = Math.trunc(e.deltaY);
      } else if (e.deltaMode === 2) {
        deltaLines = Math.trunc(e.deltaY * ws.visibleRows);
      } else {
        if (wheelPixelAccumRef.current * e.deltaY < 0) {
          wheelPixelAccumRef.current = 0;
        }
        wheelPixelAccumRef.current += e.deltaY;
        const pxPerLine = Math.max(ws.lineHeight, 33);
        deltaLines = Math.trunc(wheelPixelAccumRef.current / pxPerLine);
        wheelPixelAccumRef.current -= deltaLines * pxPerLine;
      }
      scrollByLines(deltaLines);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [viewMode, scrollByLines]);

  // Track container size (including horizontal scrollbar height changes)
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const updateHeight = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
      if (el.clientWidth > 0) setViewportWidth(el.clientWidth);
    };
    updateHeight();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateHeight);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [viewMode]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (
      !el ||
      viewMode === 'markdown' ||
      viewMode === 'json_tree' ||
      viewMode === 'ignore_rules'
    ) {
      return;
    }
    if (el.clientHeight > 0 && el.clientHeight !== viewportHeight) {
      setViewportHeight(el.clientHeight);
    }
  }, [lines, wrap, fontSize, viewMode, viewportHeight]);

  // When background indexing advances far enough to cover a restored line of a large file,
  // complete the jump automatically unless the user has already scrolled elsewhere.
  useEffect(() => {
    const pending = pendingRestoreLineRef.current;
    if (pending === null || !initializedRef.current || !info || searchFilter.isFilterActive) {
      return;
    }
    if (!info.indexing_complete && pending > maxStartLine) {
      return;
    }
    pendingRestoreLineRef.current = null;
    const clamped = Math.max(0, Math.min(pending, maxStartLine));
    needsScrollSyncRef.current = true;
    setStartLine(clamped);
  }, [info, maxStartLine, searchFilter.isFilterActive]);

  // Reload viewport when startLine, filterStartIndex, or viewMode changes after initial load
  useEffect(() => {
    if (!initializedRef.current || !info || viewMode !== 'source') return;
    const appliedStart = searchFilter.appliedViewportStartRef.current;
    searchFilter.appliedViewportStartRef.current = null;
    if (searchFilter.isFilterActive) {
      if (appliedStart === searchFilter.filterStartIndex) return;
      void searchFilter.loadFilteredViewport(searchFilter.filterStartIndex, 0);
    } else {
      void loadViewport(startLine, 0);
    }
  }, [
    startLine,
    searchFilter.filterStartIndex,
    viewMode,
    searchFilter.isFilterActive,
    searchFilter.filterUpdating,
    info?.file_size,
    isIndexingComplete,
    searchFilter.drawerCacheEpoch,
    loadViewport,
    searchFilter.loadFilteredViewport,
  ]);

  // Debounced full view state + reading anchor save
  useEffect(() => {
    if (!initializedRef.current) return;
    const timer = window.setTimeout(() => {
      void persistCurrentState().catch(() => {});
    }, 500);
    return () => window.clearTimeout(timer);
  }, [
    tab.doc_id,
    persistCurrentState,
    csvTop?.line,
    firstMatch?.line_number,
    lines,
    startLine,
    wrap,
    logFixedPrefix,
    fontSize,
    viewMode,
    info?.encoding,
    foldAllStacks,
    collapsedStackHeads,
    expandedStackHeads,
    searchFilter.highlightRules,
    searchFilter.searchOpen,
    searchFilter.searchMode,
    searchFilter.searchQuery,
    searchFilter.excludeQuery,
    searchFilter.includeChips,
    searchFilter.excludeChips,
    searchFilter.includeMode,
    searchFilter.selectedLevels,
    searchFilter.includeStackTraces,
    searchFilter.caseSensitive,
    searchFilter.useRegex,
    timeline.selectedTimeRange,
    timeline.histogramZoomStack,
    timeline.histogramOpen,
    bookmarkSuite.bookmarksOpen,
    searchFilter.resultsDrawerOpen,
    searchFilter.filterStartIndex,
    focusedLine,
    tail.tailEnabled,
    forceLogMode,
    showWhitespace,
    richViews.mdTocOpen,
    richViews.codeOutlineOpen,
    richViews.mdWidthMode,
    richViews.mdChunkedMode,
    richViews.mdReaderAnchor,
  ]);

  const fileContextActions = useMemo<ViewerFileContextActions>(
    () => ({
      resourceUri: tab.uri,
      onReload: onReloadTab ? () => onReloadTab(tab.doc_id) : undefined,
      onRevealInFolder: () => {
        if (onRevealUri) {
          onRevealUri(tab.uri);
        } else {
          void engineClient.revealInFileManager(tab.uri);
        }
      },
      onOpenWithDefaultApp: () => {
        if (onOpenWithDefaultApp) {
          onOpenWithDefaultApp(tab.uri);
        } else {
          void engineClient.openWithDefaultApp(tab.uri);
        }
      },
      onCopyPath: () => {
        const fullPath = formatResourceUriLocation(tab.uri, tab.metadata.title).fullPath;
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(fullPath).catch(() => {});
        }
      },
      docId: tab.doc_id,
    }),
    [onOpenWithDefaultApp, onReloadTab, onRevealUri, tab.doc_id, tab.metadata.title, tab.uri],
  );

  // Layered Escape dismissibles for TextViewer overlays & bars
  useEffect(() => {
    if (!contextMenu) return;
    return registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => {
      setContextMenu(null);
      return true;
    });
  }, [contextMenu]);

  useEffect(() => {
    if (!inspectedLine) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setInspectedLine(null);
      return true;
    });
  }, [inspectedLine]);

  useEffect(() => {
    if (!searchFilter.resultsDrawerOpen && !searchFilter.searchOpen) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      if (searchFilter.resultsDrawerOpen) {
        searchFilter.setResultsDrawerOpen(false);
        return true;
      }
      if (searchFilter.searchOpen) {
        closeSearchBarRef.current();
        return true;
      }
      return false;
    });
  }, [searchFilter.resultsDrawerOpen, searchFilter.searchOpen, searchFilter.setResultsDrawerOpen]);

  const adaptiveCapsRef = useRef({ showTail: false, showTimeline: false });

  // Keyboard shortcuts: Ctrl+F, Ctrl+G, F2 / Shift+F2 bookmarks, Alt+Z/T/H, font zoom, source scrolling
  useEffect(() => {
    return registerDocumentKeyHandler(tab.doc_id, (e, ctx) => {
      if (isPropertiesShortcut(e, ctx)) {
        e.preventDefault();
        setPropertiesOpen((v) => !v);
        return true;
      }
      if (ctx.mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'p' && viewMode !== 'markdown') {
        e.preventDefault();
        shellCtrlRef.current.openPrint();
        return true;
      }
      if (ctx.mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'e' && !ctx.isEditable && !e.isComposing && onRequestEdit) {
        e.preventDefault();
        onRequestEdit({ line: startLine + 1, encoding: info?.encoding });
        return true;
      }
      if (ctx.mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a' && !ctx.isEditable &&
          viewMode === 'source' && sourceActions.selectAll()) {
        e.preventDefault();
        return true;
      }
      if (ctx.mod && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchFilter.setSearchOpen(true);
        window.setTimeout(() => {
          const input = searchFilter.searchInputRef.current;
          input?.focus();
          input?.select();
        }, 0);
        return true;
      }
      if (e.key === 'F3' && !ctx.mod && !e.altKey) {
        e.preventDefault();
        handleF3StepRef.current(e.shiftKey ? -1 : 1);
        return true;
      }
      if (e.altKey && e.key.toLowerCase() === 'l' && searchFilter.searchOpen) {
        e.preventDefault();
        altLActionRef.current();
        return true;
      }
      if (ctx.mod && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        setGotoError(null);
        setGotoOpen((open) => !open);
        return true;
      }
      const bookmarkAction = bookmarkShortcut(e, ctx.mod);
      if (bookmarkAction) {
        if (!bookmarkSuite.available || ctx.isEditable) return false;
        e.preventDefault();
        if (bookmarkAction !== 'toggle') {
          bookmarkSuite.handleStepBookmark(bookmarkAction === 'previous' ? -1 : 1);
        } else if (viewMode !== 'source') {
          bookmarkSuite.handleToggleBookmark();
        } else {
          const activeLines = searchFilter.isFilterActive ? searchFilter.filteredLines : lines;
          const visibleFocused = activeLines.find((item) => item.line_number === focusedLine?.line_number);
          const target = visibleFocused ?? activeLines[0] ?? null;
          if (target) {
            bookmarkSuite.handleToggleBookmark(target);
          }
        }
        return true;
      }
      if (
        !gotoOpen &&
        !bookmarkSuite.exportOpen &&
        !ctx.isEditable
      ) {
        const lower = e.key.toLowerCase();
        if (e.altKey && !ctx.mod && !e.shiftKey && lower === 'z' && viewMode === 'source') {
          e.preventDefault();
          progress.accept();
          setWrap((w) => !w);
          return true;
        }
        if (
          e.altKey &&
          !ctx.mod &&
          !e.shiftKey &&
          lower === 't' &&
          viewMode === 'source' &&
          adaptiveCapsRef.current.showTail
        ) {
          e.preventDefault();
          progress.accept();
          toggleTail();
          return true;
        }
        if (
          e.altKey &&
          !ctx.mod &&
          !e.shiftKey &&
          lower === 'h' &&
          viewMode !== 'markdown' &&
          adaptiveCapsRef.current.showTimeline
        ) {
          e.preventDefault();
          progress.accept();
          timeline.setHistogramOpen((open) => !open);
          return true;
        }
        if (isZoomInShortcut(e)) {
          e.preventDefault();
          const next = adjustFontSize(1);
          emitZoomFeedback(`${Math.round((next / DEFAULT_FONT_SIZE) * 100)}%`);
          return true;
        }
        if (isZoomOutShortcut(e)) {
          e.preventDefault();
          const next = adjustFontSize(-1);
          emitZoomFeedback(`${Math.round((next / DEFAULT_FONT_SIZE) * 100)}%`);
          return true;
        }
        if (isZoomResetShortcut(e)) {
          e.preventDefault();
          const next = resetFontSize();
          emitZoomFeedback(`${Math.round((next / DEFAULT_FONT_SIZE) * 100)}%`);
          return true;
        }
      }
      if (viewMode === 'source' && !gotoOpen && !bookmarkSuite.exportOpen && !contextMenu && !ctx.isEditable) {
        const ws = wheelStateRef.current;
        const noMod = !ctx.mod && !e.altKey && !e.shiftKey;
        if (noMod && e.key === 'ArrowDown') {
          e.preventDefault();
          scrollByLines(1);
          return true;
        }
        if (noMod && e.key === 'ArrowUp') {
          e.preventDefault();
          scrollByLines(-1);
          return true;
        }
        if (noMod && e.key === 'PageDown') {
          e.preventDefault();
          scrollByLines(Math.max(1, ws.visibleRows - 2));
          return true;
        }
        if (noMod && e.key === 'PageUp') {
          e.preventDefault();
          scrollByLines(-Math.max(1, ws.visibleRows - 2));
          return true;
        }
        if (ctx.mod && e.key === 'Home') {
          e.preventDefault();
          scrollByLines(-ws.activeRowCount, true);
          return true;
        }
        if (ctx.mod && e.key === 'End') {
          e.preventDefault();
          scrollByLines(ws.activeRowCount, true);
          return true;
        }
      }
      return false;
    });
  }, [
    tab.doc_id,
    searchFilter.searchOpen,
    searchFilter.isFilterActive,
    searchFilter.filteredLines,
    contextMenu,
    bookmarkSuite.exportOpen,
    bookmarkSuite.available,
    bookmarkSuite.bookmarks,
    startLine,
    gotoOpen,
    focusedLine,
    lines,
    viewMode,
    tail.handleToggleTail,
    timeline.setHistogramOpen,
    scrollByLines,
    adjustFontSize,
    resetFontSize,
  ]);

  // Dismiss Tools dropdown on outside mousedown or Escape
  useEffect(() => {
    if (!toolsMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && toolsMenuWrapRef.current?.contains(target)) {
        return;
      }
      setToolsMenuOpen(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setToolsMenuOpen(false);
      return true;
    });
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      unregisterDismiss();
    };
  }, [toolsMenuOpen]);

  // Dismiss quick context menu on global click or outside mousedown
  useEffect(() => {
    if (!contextMenu) return;
    const onDocClick = () => setContextMenu(null);
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && contextMenuRef.current?.contains(target)) {
        return;
      }
      setContextMenu(null);
    };
    window.addEventListener('click', onDocClick);
    window.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('click', onDocClick);
      window.removeEventListener('mousedown', onMouseDown);
    };
  }, [contextMenu]);

  // LOG-23 slice 2: scrollbar drags fire a burst of scroll events; only
  // record the latest position and commit once per animation frame, with
  // a target-line hint while dragging (1px can cover several rows at the
  // 4M virtual cap). Programmatic scrolls are filtered before coalescing.
  scrollCommitRef.current = (scrollTop: number) => {
    if (!info) return;
    if (activeRowCount <= visibleRows) {
      if (recordView) return;
      if (searchFilter.isFilterActive) searchFilter.setFilterStartIndex(0);
      else setStartLine(0);
      return;
    }
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = scrollTop;
    const nextRow = mapScrollTopToRow(scrollTop, maxScrollTop, maxStartLine);
    if (nextRow !== activeStartRow) progress.accept();
    const newestFirst = searchFilter.isFilterActive && Boolean(searchFilter.logWindow);
    if (tail.tailEnabled && (newestFirst
      ? scrollTop > prevTop || nextRow > 0
      : scrollTop < prevTop || nextRow + 1 < maxStartLine)) {
      tail.setTailPaused(true);
    }
    if (recordView) {
      if (nextRow !== activeStartRow) csv.setStart(nextRow);
    } else if (searchFilter.isFilterActive) {
      if (nextRow !== searchFilter.filterStartIndex) searchFilter.setFilterStartIndex(nextRow);
    } else if (nextRow !== startLine) {
      pendingRestoreLineRef.current = null;
      setStartLine(nextRow);
    }
    setDragTargetLine(nextRow + 1);
    if (dragHintTimerRef.current !== null) window.clearTimeout(dragHintTimerRef.current);
    if (!scrollbarPointerDownRef.current) {
      dragHintTimerRef.current = window.setTimeout(() => setDragTargetLine(null), 700);
    }
  };
  useEffect(() => {
    const clearDrag = () => {
      if (!scrollbarPointerDownRef.current) return;
      scrollbarPointerDownRef.current = false;
      if (dragHintTimerRef.current !== null) window.clearTimeout(dragHintTimerRef.current);
      dragHintTimerRef.current = window.setTimeout(() => setDragTargetLine(null), 700);
    };
    window.addEventListener('mouseup', clearDrag);
    window.addEventListener('blur', clearDrag);
    return () => {
      window.removeEventListener('mouseup', clearDrag);
      window.removeEventListener('blur', clearDrag);
      scrollCoalescerRef.current?.cancel();
      if (dragHintTimerRef.current !== null) window.clearTimeout(dragHintTimerRef.current);
    };
  }, []);

  function handleScroll() {
    if (!initializedRef.current || !info || needsScrollSyncRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    // When the last visible row is short, the horizontal bar can disappear.
    // Chromium clamps scrollTop before ResizeObserver reports the new height.
    // Never turn that clamp into a user drag against the old denominator.
    if (reverseWindow && el.clientHeight > 0 && el.clientHeight !== viewportHeight) {
      scrollCoalescerRef.current?.cancel();
      setViewportHeight(el.clientHeight);
      return;
    }
    // Native scroll events also fire when only scrollLeft changes. At the
    // virtual-height cap, round-tripping an unchanged Y through pixels
    // can lose the exact source row selected by a search or jump.
    const top = el.scrollTop;
    if (top === observedScrollTopRef.current) return;
    observedScrollTopRef.current = top;
    if (top === lastScrollTopRef.current) {
      // A vertical drag returned to the committed position before the rAF.
      scrollCoalescerRef.current?.cancel();
      return;
    }
    scrollCoalescerRef.current?.push(top);
  }

  useEffect(() => {
    setExpandedLines({});
    setSwitchingEncoding(false);
    setSourceViewport(sourceViewport([]));
    setDragTargetLine(null);
    wrapEnterFromBelowRef.current = null;
  }, [tab.doc_id]);

  // Depend on the actual target, not the identity of frequently refreshed viewport arrays.
  // A deep legacy-encoding jump can scan a prefix; replacing the target cancels that work.
  const hit = searchFilter.activeHit;
  const revealPool = searchFilter.isFilterActive ? searchFilter.filteredLines : lines;
  const revealLine = hit && viewMode === 'source' && !switchingEncoding
    ? revealPool.find((l) => l.line_number === hit.lineNumber) : undefined;
  const needsReveal = hit && revealLine?.truncated &&
    hit.endByte > revealLine.byte_offset + Math.min(revealLine.text.length, 4096);
  const revealLineNumber = needsReveal ? hit.lineNumber : null;
  const revealStart = needsReveal ? hit.startByte : null;
  const revealEnd = needsReveal ? hit.endByte : null;
  const revealOccurrence = needsReveal ? hit.occurrenceIndex : null;
  useEffect(() => {
    if (revealLineNumber === null || revealStart === null || revealEnd === null || revealOccurrence === null) {
      setExpandedLines((prev) => {
        let changed = false;
        const next: typeof prev = {};
        for (const [k, v] of Object.entries(prev)) {
          if (v.fromSearchReveal) {
            changed = true;
          } else {
            next[Number(k)] = v;
          }
        }
        return changed ? next : prev;
      });
      return;
    }
    const requestId = nextEngineRequestId();
    const revision = encodingRevision.current;
    const docId = tab.doc_id;
    let active = true;
    let settled = false;
    void engineClient
      .textReadFullLine(docId, revealLineNumber, 16 * 1024, {
        aroundByte: revealStart, aroundEndByte: revealEnd, requestId,
      })
      .then((slice) => {
        if (!slice || !active || encodingRevision.current !== revision || activeDocIdRef.current !== docId) return;
        setExpandedLines((prev) => {
          const next: typeof prev = {};
          for (const [k, v] of Object.entries(prev)) {
            if (!v.fromSearchReveal) {
              next[Number(k)] = v;
            }
          }
          next[revealLineNumber] = {
            text: slice.text,
            truncated: slice.truncated,
            nextColStart: Array.from(slice.text).length,
            clippedStart: Boolean(slice.clipped_start),
            byteOffset: slice.byte_offset,
            highlightRange: slice.highlight_range ?? null,
            fromSearchReveal: true,
          };
          return next;
        });
        pendingRevealRef.current = {
          lineNumber: revealLineNumber,
          occurrenceIndex: revealOccurrence,
          startByte: revealStart,
          endByte: revealEnd,
        };
      })
      .catch(() => {}) // cancelled, or the document changed while the window was being read
      .finally(() => { settled = true; });
    return () => {
      active = false;
      if (!settled) void engineClient.requestCancel(requestId).catch(() => {});
    };
  }, [tab.doc_id, info?.encoding, info?.file_size, searchFilter.drawerCacheEpoch,
    revealLineNumber, revealStart, revealEnd, revealOccurrence]);

  const handleLoadMoreLine = useCallback(
    async (line: TextLineSlice) => {
      const docId = tab.doc_id;
      const content = sourceContentIdentityRef.current;
      const existing = expandedLinesRef.current[line.line_number];
      const baseText = existing ? existing.text : line.text;
      const colStart = existing ? existing.nextColStart : Array.from(baseText).length;
      try {
        const chunks = await engineClient.textReadLines(docId, [line.line_number], colStart, MAX_COLS);
        if (activeDocIdRef.current !== docId || sourceContentIdentityRef.current !== content) return;
        const nextChunk = chunks.find((c) => c.line_number === line.line_number);
        if (!nextChunk) return;
        const combinedText = baseText + nextChunk.text;
        const nextOffset = colStart + Array.from(nextChunk.text).length;
        setExpandedLines((prev) => ({
          ...prev,
          [line.line_number]: {
            text: combinedText,
            truncated: nextChunk.truncated,
            nextColStart: nextOffset,
            // Empty chunk that still claims truncation = column cap reached.
            capped: nextChunk.text.length === 0 && nextChunk.truncated,
          },
        }));
      } catch {
        // Ignore transient read failures
      }
    },
    [tab.doc_id],
  );

  async function handleEncodingChange(nextEnc: string) {
    const action = progress.reserve();
    const docId = tab.doc_id;
    const revision = ++encodingRevision.current;
    setSwitchingEncoding(true);
    let updated: TextDocumentInfo;
    try {
      updated = await engineClient.textSetEncoding(docId, nextEnc);
    } finally {
      if (activeDocIdRef.current === docId && encodingRevision.current === revision) setSwitchingEncoding(false);
    }
    if (activeDocIdRef.current !== docId || encodingRevision.current !== revision) return;
    progress.accept(action);
    // Byte anchors are encoding-specific. An explicit encoding change should
    // automatically repeat the current Find against the committed new version
    // instead of keeping old byte anchors or leaving the result stale.
    const latest = latestStateRef.current;
    if (latest.searchOpen && latest.searchMode === 'find') {
      pendingRestoredSearchRef.current = {
        docId,
        params: { ...latest, timeRange: latest.selectedTimeRange },
        anchorLine: latest.focusedLineNumber ?? latest.startLine,
      };
    }
    setInfo(updated);
    setExpandedLines({});
    searchFilter.setDrawerCacheEpoch((e) => e + 1);
    if (bookmarkSuite.bookmarksRef.current.length > 0) {
      loadBookmarks();
    }
    const handledByRichView = await richViews.reloadRichViewsOnEncodingChange(docId, updated);
    if (handledByRichView || activeDocIdRef.current !== docId || encodingRevision.current !== revision) return;
    void loadCsvPrefix(updated, revision);
    // The viewport effect refreshes after the new encoding epoch commits.
  }

  const handleToggleStackHead = useCallback((headLine: number, currentlyCollapsed: boolean) => {
    progress.accept();
    if (foldAllStacks) {
      setExpandedStackHeads((prev) => {
        const next = new Set(prev);
        if (currentlyCollapsed) next.add(headLine);
        else next.delete(headLine);
        return next;
      });
    } else {
      setCollapsedStackHeads((prev) => {
        const next = new Set(prev);
        if (currentlyCollapsed) next.delete(headLine);
        else next.add(headLine);
        return next;
      });
    }
  }, [progress, foldAllStacks]);

  function handleToggleFoldAllStacks() {
    progress.accept();
    setFoldAllStacks((prev) => !prev);
    setCollapsedStackHeads(new Set());
    setExpandedStackHeads(new Set());
  }

  async function handleGoToSubmit(rawQuery: string) {
    const q = rawQuery.trim();
    if (!q || totalLines === 0) return;
    setGotoError(null);

    const action = progress.reserve();
    const jumpSource = (targetLine: number) => {
      if (progress.current() > action || activeDocIdRef.current !== tab.doc_id) return;
      const clamped =
        info && !info.indexing_complete
          ? Math.max(0, targetLine)
          : Math.max(0, Math.min(targetLine, Math.max(0, totalLines - 1)));
      searchFilter.clearFilterViewState();
      searchFilter.setSearchMode('find');
      if (viewMode !== 'source') {
        needsScrollSyncRef.current = true;
      }
      setViewMode('source');
      pendingRevealRef.current = { lineNumber: clamped };
      setFocusedLine({
        line_number: clamped,
        byte_offset: 0,
        text: '',
        truncated: false,
        total_line_bytes: 0,
      });
      jumpToLine(clamped, action);
      setGotoOpen(false);
    };

    if (/^\d+$/.test(q)) {
      jumpSource(Number(q) - 1);
      return;
    }

    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(q);
    if (pctMatch) {
      const pct = Math.max(0, Math.min(100, Number(pctMatch[1])));
      const target = Math.round((pct / 100) * Math.max(0, totalLines - 1));
      jumpSource(target);
      return;
    }

    try {
      const res = await engineClient.textJumpTimestamp(tab.doc_id, q);
      if (res.found) {
        jumpSource(res.line_number);
      } else {
        setGotoError(t('text_viewer.goto_not_found'));
      }
    } catch {
      setGotoError(t('text_viewer.goto_not_found'));
    }
  }

  const handleSwitchToSource = useCallback(() => {
    progress.accept();
    focusSourceOnSwitch.current = true;
    // Leaving the rendered Markdown view keeps its exact spot as the source position.
    richViews.syncPositionFromReader();
    needsScrollSyncRef.current = true;
    setViewMode('source');
  }, [richViews.syncPositionFromReader, progress]);

  /** Opens the find bar on `text` (e.g. "Find selection" in the reader's context menu). */
  const handleFindText = (text: string) => {
    searchFilter.setSearchOpen(true);
    searchFilter.setSearchMode('find');
    searchFilter.handleSearchQueryChange(text);
    window.setTimeout(() => searchFilter.searchInputRef.current?.focus(), 0);
  };

  const handleJumpRichViewToSourceLine = useCallback(
    (lineNum: number) => {
      needsScrollSyncRef.current = true;
      setViewMode('source');
      setFocusedLine({
        line_number: lineNum,
        byte_offset: 0,
        text: '',
        truncated: false,
        total_line_bytes: 0,
      });
      jumpToLine(lineNum);
    },
    [jumpToLine],
  );

  // Stable row callbacks so memoized log rows survive scroll re-renders.
  const stableLoadMoreLine = useCallback(
    (line: TextLineSlice) => void handleLoadMoreLine(line),
    [handleLoadMoreLine],
  );
  const toggleContextRef = useRef(searchFilter.handleToggleContext);
  toggleContextRef.current = searchFilter.handleToggleContext;
  const stableToggleContext = useCallback(
    (lineNum: number) => void toggleContextRef.current(lineNum),
    [],
  );
  const moreContextRef = useRef(searchFilter.handleMoreContext);
  moreContextRef.current = searchFilter.handleMoreContext;
  const stableMoreContext = useCallback((lineNum: number) => void moreContextRef.current(lineNum), []);
  const effectiveHighlightRules = useMemo(
    () =>
      searchFilter.trace
        ? [
            {
              id: 'trace',
              pattern: searchFilter.trace.value,
              enabled: true,
              caseSensitive: true,
              slot: 0 as const,
            },
            ...searchFilter.highlightRules,
          ]
        : searchFilter.highlightRules,
    [searchFilter.trace, searchFilter.highlightRules],
  );

  const setHistogramOpenRef = useRef(timeline.setHistogramOpen);
  setHistogramOpenRef.current = timeline.setHistogramOpen;
  const stableCloseHistogram = useCallback(() => setHistogramOpenRef.current(false), []);

  const displayLines = searchFilter.isFilterActive ? searchFilter.filteredLines : lines;
  const inspectorTarget = focusedLine?.line_number ?? inspectedLine?.line_number;
  const inspectorMatch = !sourceLocating && !switchingEncoding && !searchFilter.resultsStale
    ? displayLines.find((row) => row.line_number === inspectorTarget) : undefined;
  useEffect(() => {
    if (inspectedLine && inspectorMatch && inspectedLine !== inspectorMatch &&
      (inspectedLine.line_number !== inspectorMatch.line_number || inspectedLine.text !== inspectorMatch.text ||
        inspectedLine.truncated !== inspectorMatch.truncated || inspectedLine.total_line_bytes !== inspectorMatch.total_line_bytes)) {
      setInspectedLine(inspectorMatch);
    }
  }, [inspectedLine, inspectorMatch]);
  const inspectorRow = !sourceLocating && !switchingEncoding && !searchFilter.resultsStale
    ? (inspectorMatch ?? (inspectedLine?.line_number === inspectorTarget ? inspectedLine : null))
    : null;
  const displayRows = useMemo(
    () =>
      viewMode === 'source'
        ? groupStackTraces(
            displayLines,
            collapsedStackHeads,
            expandedStackHeads,
            foldAllStacks,
            focusedLine?.line_number ?? null,
          )
        : [],
    [
      viewMode,
      displayLines,
      collapsedStackHeads,
      expandedStackHeads,
      foldAllStacks,
      focusedLine?.line_number,
    ],
  );
  const formattedLineCount = useMemo(
    () => new Intl.NumberFormat(i18n.language).format(totalLines),
    [i18n.language, totalLines],
  );

  const clampedStartLine = Math.min(activeStartRow, maxStartLine);
  const currentTopPx =
    activeRowCount <= visibleRows || maxStartLine === 0
      ? 0
      : (clampedStartLine / maxStartLine) * maxScrollTop;

  // Synchronize container scrollTop with restored or mode-switched virtual offset before paint.
  useLayoutEffect(() => {
    if ((viewMode !== 'source' && !recordView) || !info || (recordView && !csv.page?.rows.length) || !needsScrollSyncRef.current)
      return;
    const el = scrollRef.current;
    if (!el) return;
    needsScrollSyncRef.current = false;
    applyProgramScrollTop(el, currentTopPx);
  }, [info, viewMode, currentTopPx, activeStartRow, activeRowCount, recordView, csv.page, applyProgramScrollTop]);

  // LOG-10: wrap/font/viewport-height changes (incl. histogram open/close
  // squeezing the viewport) change the scroll metrics denominator. Rewrite
  // scrollTop from the current start line under the new metrics, or the
  // next scroll event would compute its ratio against a stale offset and
  // jump to the wrong line.
  const scrollMetricsKey = `${wrap}|${lineHeight}|${viewportHeight}|${timeline.histogramOpen}|${contextOpen}|${reverseWindow}`;
  const prevScrollMetricsKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const prev = prevScrollMetricsKeyRef.current;
    prevScrollMetricsKeyRef.current = scrollMetricsKey;
    if (prev === null || prev === scrollMetricsKey) return;
    if (!initializedRef.current || (viewMode !== 'source' && !recordView) || !info) return;
    const el = scrollRef.current;
    if (!el) return;
    if (searchFilter.isFilterActive && activeStartRow > maxStartLine) {
      searchFilter.setFilterStartIndex(maxStartLine);
    }
    applyProgramScrollTop(el, currentTopPx);
    // currentTopPx is read at metrics-change time only; scroll-driven
    // changes must not retrigger this effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollMetricsKey]);

  // Horizontally scroll jumped highlight match into view once the target line renders.
  useLayoutEffect(() => {
    const target = pendingRevealRef.current;
    if (!target || viewMode !== 'source' || sourceLocating) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const rowEl = scroller.querySelector(
      `[data-testid="log-line-${target.lineNumber}"]`,
    ) as HTMLElement | null;
    if (!rowEl) return;
    pendingRevealRef.current = null;
    if (wrap) return;
    const markEl =
      (target.slot !== undefined
        ? (rowEl.querySelector(`[data-highlight-slot="${target.slot}"]`) as HTMLElement | null)
        : null) ??
      (rowEl.querySelector('[data-active-hit="true"]') as HTMLElement | null) ??
      (target.occurrenceIndex !== undefined
        ? (rowEl.querySelector(`[data-search-hit-idx="${target.occurrenceIndex}"]`) as HTMLElement | null)
        : null) ??
      (rowEl.querySelector('mark') as HTMLElement | null);
    if (!markEl) return;
    const scrollerRect = scroller.getBoundingClientRect();
    const markRect = markEl.getBoundingClientRect();
    if (scrollerRect.width > 0 && markRect.width > 0) {
      // A mark inside the fixed prefix is already visible. A mark on the
      // scrolling side must clear that row's actual frozen edge, not merely
      // the viewport's left edge.
      if (markEl.closest('[data-log-fixed-prefix]')) return;
      const fixed = rowEl.querySelector<HTMLElement>('[data-log-fixed-prefix]') ??
        rowEl.querySelector<HTMLElement>('[data-log-fixed-gutter]');
      const frozenRight = fixed?.getBoundingClientRect().right ?? scrollerRect.left + 80;
      const safeLeft = Math.max(scrollerRect.left, frozenRight);
      if (markRect.right > scrollerRect.right - 24 || markRect.left < safeLeft) {
        const targetLeft = Math.max(safeLeft + 4, scrollerRect.left + Math.max(96, scrollerRect.width * 0.25));
        const deltaX = markRect.left - targetLeft;
        scroller.scrollLeft = Math.max(0, scroller.scrollLeft + deltaX);
      }
    }
  }, [
    lines,
    searchFilter.filteredLines,
    searchFilter.isFilterActive,
    searchFilter.activeHit,
    expandedLines,
    viewMode,
    wrap,
  ]);

  const searchHitLines = useMemo(
    () =>
      searchFilter.searchOpen && searchFilter.groupedSearchHits.length > 0
        ? searchFilter.groupedSearchHits.map((g) => g.lineNumber)
        : [],
    [searchFilter.searchOpen, searchFilter.groupedSearchHits],
  );

  const encodingGroups = useMemo(
    () => (info ? groupSupportedEncodings(info.supported_encodings, info.encoding) : []),
    [info],
  );
  const detectedEncoding = info?.detected_encoding ?? initialDetectedEncodingRef.current;
  const encodingModified = Boolean(
    info &&
      detectedEncoding &&
      info.encoding.toLowerCase() !== detectedEncoding.toLowerCase(),
  );

  adaptiveCapsRef.current = {
    showTail: adaptiveCaps.showTail,
    showTimeline: adaptiveCaps.showTimeline,
  };

  const paletteCommandsRef = useRef<() => ViewerPaletteCommand[]>(() => []);
  paletteCommandsRef.current = () => {
    const cmds: ViewerPaletteCommand[] = bookmarkSuite.available ? Object.entries(bookmarkCommands).map(([key, cmd]) => ({
      ...cmd, label: t(cmd.label), run: () => key === 'toggle' ? bookmarkSuite.handleToggleBookmark() : bookmarkSuite.handleStepBookmark(key === 'next' ? 1 : -1),
    })) : [];
    if (onRequestEdit) {
      cmds.push({
        id: 'text-edit',
        label: t('editor.edit'),
        shortcut: 'Ctrl+E',
        keywords: 'edit modify write code',
        run: () => onRequestEdit({ line: startLine + 1, encoding: info?.encoding }),
      });
    }
    if (viewMode === 'source') {
      cmds.push({
        id: 'text-wrap',
        label: wrap ? t('text_viewer.wrap_on') : t('text_viewer.wrap_off'),
        shortcut: 'Alt+Z',
        keywords: 'wrap line word',
        run: () => { progress.accept(); setWrap((w) => !w); },
      });
      cmds.push({
        id: 'text-toggle-whitespace',
        label: t('text_viewer.whitespace_toggle'),
        keywords: 'whitespace invisible space tab eol crlf lf',
        run: () => { progress.accept(); setShowWhitespace((v) => !v); },
      });
      if (adaptiveCaps.showTail) {
        cmds.push({
          id: 'text-tail',
          label: tail.tailEnabled ? t('text_viewer.tail_following') : t('text_viewer.tail_toggle'),
          shortcut: 'Alt+T',
          keywords: 'tail follow log live',
          run: () => { progress.accept(); toggleTail(); },
        });
      }
      cmds.push({
        id: 'text-goto',
        label: t('text_viewer.goto_toggle'),
        shortcut: 'Ctrl+G',
        keywords: 'goto line jump',
        run: () => {
          setGotoError(null);
          setGotoOpen((open) => !open);
        },
      });
      cmds.push({
        id: 'text-diff',
        label: t('text_viewer.diff_open'),
        keywords: 'diff compare contrast',
        run: () => setDiffPickerOpen(true),
      });
    }
    if (viewMode !== 'markdown' && adaptiveCaps.showTimeline) {
      cmds.push({
        id: 'text-histogram',
        label: t('text_viewer.histogram_toggle'),
        shortcut: 'Alt+H',
        keywords: 'histogram timeline chart',
        run: () => { progress.accept(); timeline.setHistogramOpen((open) => !open); },
      });
    }
    return cmds;
  };

  useEffect(() => {
    return registerViewerCommandProvider(tab.doc_id, () => paletteCommandsRef.current());
  }, [tab.doc_id]);

  const syntaxLang = useMemo<SyntaxLanguage | null>(
    () =>
      adaptiveCaps.isLogProfile
        ? null
        : resolveSyntaxLanguage(textExt, innerName),
    [adaptiveCaps.isLogProfile, textExt, innerName],
  );

  const isProseEligible =
    adaptiveCaps.profile === 'plain' &&
    !info?.is_markdown &&
    !info?.is_csv &&
    !richViews.isJsonFile &&
    !richViews.isIgnoreDoc &&
    !richViews.configFormat &&
    !richViews.isXmlDoc;
  const showCodeOutlineBtn =
    (syntaxLang !== null &&
      syntaxLang !== 'markdown' &&
      syntaxLang !== 'json' &&
      syntaxLang !== 'ignore') ||
    isProseEligible;
  const outlineVariant = isProseEligible || !syntaxLang ? 'plain' : 'code';
  const codeOutline = useMemo(() => {
    if (!richViews.codeOutlineOpen || richViews.richRawText === null) return null;
    // Only the verified, budget-bounded full text feeds the outline (2 MiB / 50k
    // lines via the rich-text path); the visible viewport is never a stand-in,
    // and anything past the budget reports `too_large` instead of a partial scan.
    return outlineVariant === 'plain'
      ? extractPlainTextOutlineWithMeta(richViews.richRawText)
      : extractCodeOutlineWithMeta(richViews.richRawText, syntaxLang);
  }, [richViews.codeOutlineOpen, outlineVariant, syntaxLang, richViews.richRawText]);
  const codeOutlineStatus: CodeOutlineStatus = richViews.richTooLarge
    ? 'too_large'
    : codeOutline
      ? codeOutline.items.length > 0
        ? 'ready'
        : 'empty'
      : richViews.richLoading
        ? 'loading'
        : 'unavailable';

  const outlineToggleRef = useRef<HTMLButtonElement | null>(null);
  const outlinePanelRef = useRef<HTMLElement | null>(null);
  const closeCodeOutline = useCallback(() => {
    richViews.setCodeOutlineOpen(false);
    outlineToggleRef.current?.focus({ preventScroll: true });
    // richViews setters are stable; the object identity is not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [richViews.setCodeOutlineOpen]);
  // Single-layer Escape: the outline (BAR) closes before any MODE layer such as
  // zen/focus mode, but after the search bar that may sit above it.
  const outlineSearchOpen = searchFilter.searchOpen || searchFilter.resultsDrawerOpen;
  useEffect(() => {
    if (!richViews.codeOutlineOpen || viewMode !== 'source' || outlineSearchOpen) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      const st = useAppStore.getState();
      const focusedDocId =
        st.focusedPane === 'secondary' && st.secondaryDocId !== null
          ? st.secondaryDocId
          : st.activeDocId;
      if (st.secondaryDocId !== null && focusedDocId !== tab.doc_id) return false;
      closeCodeOutline();
      return true;
    });
  }, [richViews.codeOutlineOpen, viewMode, outlineSearchOpen, closeCodeOutline, tab.doc_id]);

  const isRichStageActive = isRichTextViewMode(viewMode, richViews.configFormat);
  // In the rendered Markdown view, find counts DOM highlights, which stop at their own cap.
  const isMarkdownReaderFind = viewMode === 'markdown' && searchFilter.searchMode === 'find';

  // LOG-10: toolbar callbacks delegate through a ref so their identity is
  // stable across scroll re-renders; the memoized toolbar then only
  // re-renders when a displayed value (incl. line position) changes.
  type ControlsHandlers = Pick<
    TextViewerControlsProps,
    | 'onToggleWrap' | 'onToggleWhitespace' | 'onToggleMarkdown' | 'onMdWidthChange'
    | 'onToggleCsvTable' | 'onToggleJsonTree' | 'onToggleIgnoreRules' | 'onToggleConfigView'
    | 'onToggleXmlTree' | 'onToggleProseReader' | 'onToggleBookmarks' | 'onToggleLogEnd'
    | 'onLogWindow' | 'onToggleTail' | 'onToggleToolsMenu' | 'onOpenGoTo'
    | 'onToggleFoldAllStacks' | 'onToggleHistogram' | 'onOpenExport' | 'onOpenDiff'
    | 'onToggleForceLogMode' | 'onEncodingChange'
  >;
  const controlsHandlersRef = useRef<ControlsHandlers | null>(null);
  controlsHandlersRef.current = {
    onToggleWrap: () => { progress.accept(); setWrap((w) => !w); },
    onToggleWhitespace: () => { progress.accept(); setShowWhitespace((v) => !v); },
    onToggleMarkdown: () => {
      const action = progress.reserve();
      void richViews.handleToggleMarkdown(() => {
        const accepted = progress.accept(action);
        if (accepted && viewMode === 'markdown') focusSourceOnSwitch.current = true;
        return accepted;
      });
    },
    onMdWidthChange: (mode) => { progress.accept(); richViews.setMdWidthMode(mode); },
    onToggleCsvTable: () => {
      progress.accept();
      if (viewMode === 'csv_table') {
        if (csvTop) setStartLine(csvTop.line);
        needsScrollSyncRef.current = true;
        setViewMode('source');
      } else {
        needsScrollSyncRef.current = true;
        setViewMode('csv_table');
      }
    },
    onToggleJsonTree: () => { progress.accept(); void richViews.handleToggleJsonTree(); },
    onToggleIgnoreRules: () => { progress.accept(); void richViews.handleToggleIgnoreRules(); },
    onToggleConfigView: () => { progress.accept(); void richViews.handleToggleRichMode('config_view'); },
    onToggleXmlTree: () => { progress.accept(); void richViews.handleToggleRichMode('xml_tree'); },
    onToggleProseReader: () => { progress.accept(); void richViews.handleToggleRichMode('prose_reader'); },
    onToggleBookmarks: () => { progress.accept(); bookmarkSuite.setBookmarksOpen((open) => !open); },
    onToggleLogEnd: () => {
      setOpenLogEnd(!openLogEnd);
      try { localStorage.setItem(OPEN_LOG_END_KEY, openLogEnd ? '0' : '1'); } catch { /* Session only */ }
      if (!openLogEnd && !searchFilter.isFilterActive) {
        if (isIndexingComplete) scrollToTailEnd(totalLines);
        else pendingLogEnd.current = tab.doc_id;
      }
    },
    onLogWindow: (scope) => {
      progress.accept();
      pendingLogEnd.current = null;
      handleLogWindow(scope);
    },
    onToggleTail: () => { progress.accept(); toggleTail(); },
    onToggleToolsMenu: () => setToolsMenuOpen((open) => !open),
    onOpenGoTo: () => {
      setToolsMenuOpen(false);
      setGotoError(null);
      setGotoOpen((open) => !open);
    },
    onToggleFoldAllStacks: () => {
      setToolsMenuOpen(false);
      handleToggleFoldAllStacks();
    },
    onToggleHistogram: () => {
      progress.accept();
      setToolsMenuOpen(false);
      timeline.setHistogramOpen((open) => !open);
    },
    onOpenExport: () => {
      setToolsMenuOpen(false);
      bookmarkSuite.setExportStatusMsg(null);
      bookmarkSuite.setExportOpen((open) => !open);
    },
    onOpenDiff: () => setDiffPickerOpen(true),
    onToggleForceLogMode: () => {
      setToolsMenuOpen(false);
      setForceLogMode((prev) => !prev);
    },
    onEncodingChange: (enc) => void handleEncodingChange(enc),
  };
  const controlsHandlers = useMemo<ControlsHandlers>(() => {
    const delegate = <K extends keyof ControlsHandlers>(key: K): ControlsHandlers[K] =>
      ((...args: unknown[]) =>
        (controlsHandlersRef.current?.[key] as ((...a: unknown[]) => unknown) | undefined)?.(
          ...args,
        )) as ControlsHandlers[K];
    return {
      onToggleWrap: delegate('onToggleWrap'),
      onToggleWhitespace: delegate('onToggleWhitespace'),
      onToggleMarkdown: delegate('onToggleMarkdown'),
      onMdWidthChange: delegate('onMdWidthChange'),
      onToggleCsvTable: delegate('onToggleCsvTable'),
      onToggleJsonTree: delegate('onToggleJsonTree'),
      onToggleIgnoreRules: delegate('onToggleIgnoreRules'),
      onToggleConfigView: delegate('onToggleConfigView'),
      onToggleXmlTree: delegate('onToggleXmlTree'),
      onToggleProseReader: delegate('onToggleProseReader'),
      onToggleBookmarks: delegate('onToggleBookmarks'),
      onToggleLogEnd: delegate('onToggleLogEnd'),
      onLogWindow: delegate('onLogWindow'),
      onToggleTail: delegate('onToggleTail'),
      onToggleToolsMenu: delegate('onToggleToolsMenu'),
      onOpenGoTo: delegate('onOpenGoTo'),
      onToggleFoldAllStacks: delegate('onToggleFoldAllStacks'),
      onToggleHistogram: delegate('onToggleHistogram'),
      onOpenExport: delegate('onOpenExport'),
      onOpenDiff: delegate('onOpenDiff'),
      onToggleForceLogMode: delegate('onToggleForceLogMode'),
      onEncodingChange: delegate('onEncodingChange'),
    };
  }, []);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* Document-Specific Toolbar & Status Bar Controls */}
      <TextViewerControls
        docId={tab.doc_id}
        sourceScroller={viewMode === 'source' && !switchingEncoding ? scrollRef : undefined}
        filtered={searchFilter.isFilterActive}
        info={info}
        wrap={wrap}
        logFixedPrefix={logFixedPrefix}
        onLogFixedPrefixChange={setLogFixedPrefix}
        showWhitespace={showWhitespace}
        viewMode={viewMode}
        mdWidthMode={richViews.mdWidthMode}
        isJsonFile={richViews.isJsonFile}
        isIgnoreFile={richViews.isIgnoreDoc}
        isConfigFile={Boolean(richViews.configFormat)}
        isXmlFile={richViews.isXmlDoc}
        isProseEligible={isProseEligible}
        bookmarksOpen={bookmarkSuite.bookmarksOpen}
        bookmarkCount={bookmarkSuite.bookmarks.length}
        tailEnabled={tail.tailEnabled}
        toolsMenuOpen={toolsMenuOpen}
        toolsMenuWrapRef={toolsMenuWrapRef}
        foldAllStacks={foldAllStacks}
        histogramOpen={timeline.histogramOpen}
        hasSelectedTimeRange={Boolean(timeline.selectedTimeRange)}
        forceLogMode={forceLogMode}
        gotoOpen={gotoOpen}
        exportOpen={bookmarkSuite.exportOpen}
        adaptiveCaps={adaptiveCaps}
        totalLines={totalLines}
        estimatedTotalLines={estimatedTotalLines}
        formattedLineCount={formattedLineCount}
        startLine={startLine}
        displayLineNumber={
          recordView ? (csvTop?.line ?? startLine) + 1 : searchFilter.isFilterActive
            ? searchFilter.filteredLines[0] ? searchFilter.filteredLines[0].line_number + 1 : null
            : logToolbar && !sourceLocating ? lines[0] ? lines[0].line_number + 1 : null : startLine + 1
        }
        positionApproximate={sourceLocating}
        encodingGroups={encodingGroups}
        encodingModified={encodingModified}
        detectedEncoding={detectedEncoding}
        openLogEnd={openLogEnd}
        onRequestEdit={
          onRequestEdit
            ? () => onRequestEdit({ line: startLine + 1, encoding: info?.encoding })
            : undefined
        }
        {...controlsHandlers}
      />

      {searchFilter.trace && (
        <LogTraceBar
          key={`${tab.doc_id}:${searchFilter.trace.sourceLine}:${searchFilter.trace.key}`}
          docId={tab.doc_id}
          selection={searchFilter.trace}
          summary={searchFilter.filterSummary}
          error={searchFilter.searchError}
          row={searchFilter.filteredLines.find((l) => l.line_number === focusedLine?.line_number)
            ?? searchFilter.filteredLines[0]}
          inSource={searchFilter.searchMode === 'find'}
          onResume={searchFilter.handleSelectFilterMode}
          onReturn={() => {
            if (restoreRoundTrip('trace')) return;
            const origin = searchFilter.trace?.sourceLine;
            searchFilter.closeSearchBarAndReset();
            if (origin !== undefined) jumpToLine(origin);
          }}
        />
      )}
      {searchFilter.logWindow && searchFilter.searchMode === 'filter' && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-1 text-xs">
          <button type="button" className="ov-btn-ghost min-w-0 truncate" data-testid="log-window-active"
            onClick={() => handleLogWindow(null)}>
            <span className="inline-flex items-center gap-1">{t(logWindowLabel(searchFilter.logWindow).key, logWindowLabel(searchFilter.logWindow).params)} <IconClose size={10} /></span>
          </button>
          <span>{t(searchFilter.logWindow.scope === 'file' ? 'text_viewer.recent_scope_file' : 'text_viewer.recent_scope_current')} · {t('text_viewer.reverse_hint')}</span>
          {!searchFilter.resultsStale && searchFilter.filterSummary?.resolved_recent_range && (
            <span className="min-w-0 break-words" data-testid="log-window-relative-range">
              {isClockRecentRange(searchFilter.filterSummary.resolved_recent_range, searchFilter.filterSummary.partial)
                ? t('text_viewer.recent_clock_uncertain', {
                    start: formatClockTimestamp(searchFilter.filterSummary.resolved_recent_range[0]),
                    end: formatClockTimestamp(searchFilter.filterSummary.resolved_recent_range[1]),
                  })
                : t('text_viewer.recent_interval', {
                    start: formatWindowTimestamp(searchFilter.filterSummary.resolved_recent_range[0], true),
                    end: formatWindowTimestamp(searchFilter.filterSummary.resolved_recent_range[1], true),
                  })}
            </span>
          )}
          {!searchFilter.resultsStale && (searchFilter.logWindow.durationMs || searchFilter.logWindow.minutes) &&
            searchFilter.filterSummary?.partial && !searchFilter.filterSummary.scanning &&
            !searchFilter.filterSummary.resolved_recent_range && (
              <span role="status">{t('text_viewer.recent_timestamp_unknown')}</span>
            )}
        </div>
      )}
      {bookmarkReturnVisible && !searchFilter.isFilterActive && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-1 text-xs">
          <button
            type="button"
            className="ov-btn-ghost min-w-0 truncate"
            data-testid="return-to-filter"
            onClick={() => {
              if (!restoreRoundTrip('bookmark')) setBookmarkReturnVisible(false);
            }}
          >
            {t('text_viewer.return_to_filter')}
          </button>
          <button
            type="button"
            className="ov-btn-ghost shrink-0"
            data-testid="return-to-filter-dismiss"
            onClick={() => {
              if (roundTripRef.current?.kind === 'bookmark') roundTripRef.current = null;
              setBookmarkReturnVisible(false);
            }}
          >
            <IconClose size={11} />
          </button>
        </div>
      )}
      {/* Streaming Search & Filter Bar + Multi-Term Chips */}
      <TextSearchFilterBar
        searchOpen={searchFilter.searchOpen}
        searchMode={searchFilter.searchMode}
        searchQuery={searchFilter.searchQuery}
        excludeQuery={searchFilter.excludeQuery}
        caseSensitive={searchFilter.caseSensitive}
        useRegex={searchFilter.useRegex}
        selectedLevels={searchFilter.selectedLevels}
        includeStackTraces={searchFilter.includeStackTraces}
        includeChips={searchFilter.includeChips}
        excludeChips={searchFilter.excludeChips}
        includeMode={searchFilter.includeMode}
        selectedTimeRange={timeline.selectedTimeRange}
        filterSummary={searchFilter.filterSummary}
        searchError={searchFilter.searchError}
        searchNotice={searchFilter.searchNotice}
        totalLines={totalLines}
        formattedLineCount={formattedLineCount}
        indexingIncomplete={Boolean(info && !info.indexing_complete)}
        sourcePartial={Boolean(incompleteGzip)}
        searchHitsCount={
          isMarkdownReaderFind ? richViews.mdReaderHitCount : searchFilter.searchHits.length
        }
        maxSearchHits={isMarkdownReaderFind ? MD_READER_MAX_HITS : MAX_SEARCH_HITS}
        hitsTruncatedHint={
          isMarkdownReaderFind
            ? t('text_viewer.md_search_hits_truncated_hint', { count: MD_READER_MAX_HITS })
            : undefined
        }
        activeHitIdx={
          isMarkdownReaderFind ? richViews.mdReaderHitIdx : searchFilter.activeHitIdx
        }
        searchScanning={isMarkdownReaderFind ? false : searchFilter.searchScanning}
        resultsStale={!isMarkdownReaderFind && searchFilter.resultsStale}
        filterUpdating={searchFilter.filterUpdating || searchFilter.windowRefreshing}
        searchPartial={Boolean(incompleteGzip || (!isMarkdownReaderFind && searchFilter.searchOutcome?.partial))}
        searchTruncated={!isMarkdownReaderFind && Boolean(searchFilter.searchOutcome?.truncated)}
        resultsDrawerOpen={searchFilter.resultsDrawerOpen}
        historyOpen={searchFilter.historyOpen}
        searchHistory={searchFilter.searchHistory}
        adaptiveCaps={adaptiveCaps}
        searchBarContainerRef={searchFilter.searchBarContainerRef}
        searchInputRef={searchFilter.searchInputRef}
        onSelectFindMode={searchFilter.handleSelectFindMode}
        onSelectFilterMode={searchFilter.handleSelectFilterMode}
        onSearchQueryChange={searchFilter.handleSearchQueryChange}
        onSearchInputKeyDown={searchFilter.handleSearchInputKeyDown}
        onClearSearchQuery={searchFilter.handleClearSearchQuery}
        onToggleHistoryOpen={() => searchFilter.setHistoryOpen((open) => !open)}
        onCloseHistory={() => searchFilter.setHistoryOpen(false)}
        onApplyPreset={searchFilter.handleApplyPreset}
        onApplyHistory={searchFilter.handleApplyHistoryItem}
        onToggleHistoryPin={searchFilter.handleToggleHistoryPin}
        onRemoveHistoryItem={searchFilter.handleRemoveHistoryItem}
        onSaveCurrentHistory={searchFilter.handleSaveCurrentHistory}
        onClearRecentHistory={searchFilter.handleClearRecentHistory}
        onCommitFilterChip={searchFilter.handleCommitFilterChip}
        onToggleFilterChip={searchFilter.handleToggleFilterChip}
        onRemoveFilterChip={searchFilter.handleRemoveFilterChip}
        onToggleIncludeMode={searchFilter.handleToggleIncludeMode}
        onToggleCaseSensitive={searchFilter.handleToggleCaseSensitive}
        onToggleUseRegex={searchFilter.handleToggleUseRegex}
        onExcludeQueryChange={searchFilter.handleExcludeQueryChange}
        onExcludeInputKeyDown={searchFilter.handleExcludeInputKeyDown}
        onClearExcludeQuery={searchFilter.handleClearExcludeQuery}
        onToggleLevel={searchFilter.handleToggleLevel}
        onToggleIncludeStacks={searchFilter.handleToggleIncludeStacks}
        onClearAllFilters={searchFilter.handleClearAllFilters}
        onStepSearchHit={searchFilter.stepSearchHit}
        onToggleResultsDrawer={() => searchFilter.setResultsDrawerOpen((open) => !open)}
        onCloseSearchBar={searchFilter.closeSearchBarAndReset}
      />

      {/* Highlight Keyword Chips Bar */}
      <TextHighlightBar
        highlightRules={searchFilter.highlightRules}
        newHighlightInput={searchFilter.newHighlightInput}
        onNewHighlightInputChange={searchFilter.setNewHighlightInput}
        onAddHighlightRule={searchFilter.handleAddHighlightRule}
        onToggleHighlightRule={searchFilter.handleToggleHighlightRule}
        onRemoveHighlightRule={searchFilter.handleRemoveHighlightRule}
        onJumpHighlightRule={(rule, backward) =>
          void searchFilter.handleJumpHighlightRule(rule, backward)
        }
        onFilterAllHighlights={searchFilter.handleFilterAllHighlights}
        onClearAllHighlights={() => searchFilter.setHighlightRules([])}
      />

      {/* Collapsible Time-Distribution & Error-Spike Incident Timeline */}
      {timeline.histogramOpen && viewMode !== 'markdown' && (
        <LogHistogramPanel
          histogram={timeline.histogram}
          loading={timeline.histogramLoading}
          error={timeline.histogramError}
          scanStartedAt={timeline.histogramScanStartedAt}
          recentPopulation={timeline.histogramRecentPopulation}
          snapshotJumpMaxLine={timeline.histogramSnapshotJumpMaxLine}
          onRetry={searchFilter.searchMode === 'filter' && searchFilter.resultsStale && searchFilter.searchError ? undefined : timeline.retryHistogram}
          selectedRange={timeline.selectedTimeRange}
          canZoomOut={timeline.histogramZoomStack.length > 0}
          currentViewportRatio={timeline.computeCurrentViewportRatio(
            displayLines,
            focusedLine,
            startLine,
          )}
          onSelectBucket={timeline.handleSelectHistogramBucket}
          onSelectRange={timeline.handleSelectHistogramRange}
          onJumpToBucket={timeline.handleJumpToHistogramBucket}
          onZoomIn={timeline.handleZoomInHistogram}
          onZoomOut={timeline.handleZoomOutHistogram}
          onResetZoom={timeline.handleResetHistogramZoom}
          onClearRange={timeline.handleClearHistogramRange}
          onClose={stableCloseHistogram}
        />
      )}

      {sourceLocating && (
        <div
          role="status"
          data-testid={preview?.length ? 'viewport-approximate' : 'viewport-locating'}
          className="min-w-0 shrink-0 wrap-anywhere border-b border-[var(--ov-border)] px-3 py-1 text-xs"
        >
          {t(
            preview?.length
              ? 'text_viewer.approximate_rows'
              : 'text_viewer.locating_line',
            { line: new Intl.NumberFormat(i18n.language).format(startLine + 1) },
          )}
        </div>
      )}
      {incompleteGzip && (
        <div role="status" data-testid="gzip-incomplete" className="min-w-0 shrink-0 wrap-anywhere border-b border-[var(--ov-border)] px-3 py-1 text-xs">
          {t('text_viewer.gzip_incomplete', { reason: incompleteGzip })}
        </div>
      )}
      {sourceCopyError && <div role="alert" data-testid="source-copy-error" className="min-w-0 shrink-0 wrap-anywhere px-3 py-1 text-xs">
        {sourceCopyError === 'too_large'
          ? t('text_viewer.copy_too_large', { limit: MAX_SOURCE_COPY_BYTES / (1024 * 1024) })
          : t('office_viewer.copy_failed')}
      </div>}
      {/* Tail Truncation / Rotation Notice */}
      {tail.tailNotice && (
        <div
          data-testid="tail-event-notice"
          className="flex items-center justify-between gap-2 border-b border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1 text-xs text-[var(--ov-fg)]"
        >
          <span>{tail.tailNotice}</span>
          <button
            type="button"
            onClick={() => tail.setTailNotice(null)}
            className="ov-btn-ghost text-[11px]"
          >
            <IconClose size={11} />
          </button>
        </div>
      )}

      {/* Main Content Area + Shared Bookmarks Panel */}
      <StructuredBookmarks.Provider value={bookmarkSuite.setSurface}>
      <TextExcerpt.Provider value={sendRichExcerpt}>
      <div
        data-testid="text-main-row"
        className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
      >
        {diffTarget ? (
          <TextDiffView
            key={`${tab.doc_id}:${info?.encoding ?? ''}`}
            docId={tab.doc_id}
            leftTitle={tab.metadata.title}
            rightUri={diffTarget.uri}
            rightTitle={diffTarget.title}
            onExit={() => setDiffTarget(null)}
          />
        ) : isRichStageActive ? (
          <TextRichViewStage
            viewMode={viewMode}
            docId={tab.doc_id}
            fileSize={info?.file_size ?? tab.metadata.size_bytes ?? 0}
            fontSize={fontSize}
            markdownHtml={richViews.markdownHtml}
            markdownRevision={richViews.markdownRevision}
            jsonContentRevision={searchFilter.drawerCacheEpoch}
            mdWidthMode={richViews.mdWidthMode}
            mdTocOpen={richViews.mdTocOpen}
            mdChunkedMode={richViews.mdChunkedMode}
            onMdChunkedModeChange={(next) => { progress.accept(); richViews.setMdChunkedMode(next); }}
            mdPrintRef={richViews.mdPrintRef}
            mdRestoreTarget={richViews.mdRestore?.target ?? null}
            mdRestoreKey={richViews.mdRestore?.key ?? 0}
            mdReaderProbeRef={richViews.readerProbeRef}
            mdBookmarkLineRef={mdBookmarkLineRef}
            onMdReaderAnchorChange={richViews.handleReaderAnchorChange}
            onMdReaderScroll={progress.accept}
            docUri={tab.uri}
            onOpenUri={onOpenUri}
            onRevealUri={onRevealUri}
            onFindText={handleFindText}
            mdReaderHitIdx={richViews.mdReaderHitIdx}
            findSearchQuery={
              searchFilter.searchOpen && searchFilter.searchMode === 'find'
                ? searchFilter.searchQuery
                : ''
            }
            caseSensitive={searchFilter.caseSensitive}
            useRegex={searchFilter.useRegex}
            jsonRawText={richViews.jsonRawText}
            jsonLoading={richViews.jsonLoading}
            jsonTooLarge={richViews.jsonTooLarge}
            ignoreRawText={richViews.ignoreRawText}
            ignoreLoading={richViews.ignoreLoading}
            ignoreTooLarge={richViews.ignoreTooLarge}
            configFormat={richViews.configFormat}
            richRawText={richViews.richRawText}
            richLoading={richViews.richLoading}
            richTooLarge={richViews.richTooLarge}
            onMdTocChange={(open) => { progress.accept(); richViews.setMdTocOpen(open); }}
            onAdjustFontSize={adjustFontSize}
            onMdReaderSearchCountChange={(count) => {
              richViews.setMdReaderHitCount(count);
              richViews.setMdReaderHitIdx(0);
            }}
            onMdReaderSearchInvalidChange={searchFilter.reportReaderSearchInvalid}
            onSwitchToSource={handleSwitchToSource}
            onJumpToSourceLine={handleJumpRichViewToSourceLine}
            fileActions={fileContextActions}
          />
        ) : (
          <div
            data-testid="text-source-row"
            data-side={tocSide}
            data-open={viewMode === 'source' && richViews.codeOutlineOpen}
            className="ov-md-stage relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
          >
            {showCodeOutlineBtn && viewMode === 'source' && (
              <button
                ref={outlineToggleRef}
                type="button"
                data-testid="code-outline-toggle-btn"
                className="ov-md-toc-handle"
                aria-expanded={richViews.codeOutlineOpen}
                aria-label={t(
                  outlineVariant === 'plain'
                    ? 'text_viewer.plain_outline_title'
                    : 'text_viewer.code_outline_title',
                )}
                title={t(
                  outlineVariant === 'plain'
                    ? 'text_viewer.plain_outline_title'
                    : 'text_viewer.code_outline_title',
                )}
                onClick={() => void richViews.handleToggleCodeOutline()}
              >
                {(tocSide === 'left') !== richViews.codeOutlineOpen ? (
                  <IconChevronRight />
                ) : (
                  <IconChevronLeft />
                )}
              </button>
            )}
            <div
              ref={scrollRef}
              tabIndex={-1}
              onScroll={handleScroll}
              onMouseDown={(event) => {
                if (event.button !== 0) return;
                const el = event.currentTarget;
                const trackWidth = el.offsetWidth - el.clientWidth;
                if (trackWidth <= 0) return;
                const rect = el.getBoundingClientRect();
                const isRtl = getComputedStyle(el).direction === 'rtl';
                const onVerticalTrack = isRtl
                  ? event.clientX <= rect.left + trackWidth
                  : event.clientX >= rect.left + el.clientWidth;
                if (onVerticalTrack) scrollbarPointerDownRef.current = true;
              }}
              onKeyDown={event => {
                if (event.target !== event.currentTarget || viewMode !== 'source' ||
                    !(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) return;
                const row = event.currentTarget.querySelector<HTMLElement>(`[data-testid="log-line-${focusedLine?.line_number}"]`)
                  ?? event.currentTarget.querySelector<HTMLElement>('[data-testid^="log-line-"]');
                if (!row) return;
                event.preventDefault();
                const rect = row.getBoundingClientRect();
                row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
                  clientX: rect.x + 16, clientY: rect.y + rect.height / 2 }));
              }}
              onCopy={(event) => {
                if (event.defaultPrevented || viewMode !== 'source' || !adaptiveCaps.isLogProfile ||
                    sourceLocating || logFixedPrefix.mode === 'off') return;
                const copied = readFixedLogCopy(event.currentTarget);
                if (copied === null) return;
                event.preventDefault();
                event.clipboardData.setData('text/plain', copied);
              }}
              onMouseUp={(event) => {
                if (viewMode !== 'source') return;
                const selection = readSourceSelection(event.currentTarget);
                const text = selection && selection.start.row === selection.end.row &&
                  selection.end.offset - selection.start.offset <= 2048
                  ? document.getSelection()?.toString().trim() ?? '' : '';
                const word = /^[A-Za-z_$][A-Za-z0-9_$]{1,63}$/.test(text) ? text : '';
                if (word !== selectedWord) {
                  pendingWordSelection.current = selection;
                  setSelectedWord(word);
                }
              }}
              data-testid="text-virtual-scroller"
              data-hide-numbers={!showLineNumbers || undefined}
              className="ov-text-mono relative min-h-0 flex-1 overflow-auto outline-none"
              style={{ fontSize: `${fontSize}px`, lineHeight: `${lineHeight}px` }}
            >
              <div
                style={{
                  ...(needsVirtualScroll
                    ? { height: `${totalVirtualHeight}px` }
                    : { minHeight: `${totalVirtualHeight}px` }),
                  minWidth: '100%',
                }}
              >
                <div
                  data-testid="text-viewport-layer"
                  style={{
                    position: 'sticky',
                    top: 0,
                    ...(needsVirtualScroll
                      ? { height: `${viewportHeight}px`, overflowY: 'clip' as const }
                      : undefined),
                    width: wrap ? '100%' : 'max-content',
                    minWidth: '100%',
                  }}
                >
                  {viewMode === 'csv_table' ? (
                    <CsvTableView key={`${tab.doc_id}:${info?.encoding}:${csvDelimiter}`}
                      bookmarkScroller={scrollRef}
                      locateBookmark={csv.locate}
                      records={csv.page ?? {header:null,rows:[]}}
                      headerMatches={csv.page?.header_matches}
                      partial={csv.failed || csv.page?.partial}
                      skippedOversizedRecords={csv.page?.skipped_oversized_records ?? 0}
                      totalLines={csv.page?.total_records ?? 0}
                      hasHeader={csv.hasHeader}
                      onHasHeaderChange={(next) => {needsScrollSyncRef.current=true;csv.changeHasHeader(next);}}
                      sortState={csv.sort}
                      onSortChange={(next) => {needsScrollSyncRef.current=true;csv.changeSort(next);}}
                      sortStatus={csv.page?.sort_status ?? 'none'}
                      collation={csv.page?.collation ?? null}
                      externalColStats={csv.page?.col_stats ?? null}
                      statsStatus={csv.page?.stats_status ?? 'none'}
                      onSelectStatsCol={csv.setStatsCol}
                      numberFormat={csv.numberFormat}
                      onNumberFormatChange={(next) => {
                        // Only a sorted table starts over; otherwise the rows stay where they are.
                        if (csv.sort) needsScrollSyncRef.current = true;
                        csv.changeNumberFormat(next);
                      }}
                      filterQuery={csv.filter}
                      onFilterQueryChange={(value) => {needsScrollSyncRef.current=true;csv.changeFilter(value);}}
                      filterPending={!csv.page?.complete}
                      externalMatchedLines={csv.page?.matched_records ?? 0}
                      viewportWidth={viewportWidth}
                    />
                  ) : sourceLocating ? (
                    <div className="min-w-0 select-none px-3" inert>
                      {preview?.map((text, i) => (
                        <div key={i} data-testid={`log-line-${startLine + i}`}
                          className={wrap ? 'whitespace-pre-wrap wrap-anywhere' : 'whitespace-pre'}
                          style={{ minBlockSize: lineHeight }}>{text}</div>
                      ))}
                    </div>
                  ) : (
                    <div
                      data-testid="text-viewport-offset"
                      data-offset-px={
                        wrap && wrapSubline && wrapSubline.row === activeStartRow
                          ? wrapSubline.offsetPx
                          : 0
                      }
                      style={
                        wrap && wrapSubline && wrapSubline.row === activeStartRow &&
                        wrapSubline.offsetPx > 0
                          ? { transform: `translateY(-${wrapSubline.offsetPx}px)` }
                          : undefined
                      }
                    >
                    <TextLineViewport
                      key={`${tab.doc_id}:${info?.encoding}`}
                      displayRows={displayRows}
                      isFilterActive={searchFilter.isFilterActive}
                      filterSummary={searchFilter.filterSummary}
                      activeHitLine={searchFilter.activeHitLine}
                      activeHit={searchFilter.activeHit}
                      focusedLineNumber={focusedLine?.line_number ?? null}
                      adaptiveCaps={adaptiveCaps}
                      syntaxLang={syntaxLang}
                      selectedWord={selectedWord}
                      csvDelimiter={info?.is_csv ? csvDelimiter : undefined}
                      searchOpen={searchFilter.searchOpen}
                      searchQuery={searchFilter.searchQuery}
                      includeChips={searchFilter.includeChips}
                      caseSensitive={searchFilter.caseSensitive}
                      useRegex={searchFilter.useRegex}
                      highlightRules={effectiveHighlightRules}
                      expandedContexts={searchFilter.expandedContexts}
                      contextTotalLines={totalLines}
                      contextIndexingComplete={info?.indexing_complete}
                      contextMaxHeight={Math.max(lineHeight, Math.floor(viewportHeight * 0.45))}
                      contextMaxWidth={viewportWidth > 0 ? viewportWidth : undefined}
                      contextControlsDisabled={searchFilter.resultsStale}
                      expandedLines={expandedLines}
                      bookmarks={bookmarkSuite.bookmarks}
                      wrap={wrap}
                      logFixedPrefix={logFixedPrefix}
                      viewportWidth={viewportWidth}
                      fontSize={fontSize}
                      showWhitespace={showWhitespace}
                      lineEnding={info?.line_ending}
                      onFocusLine={setFocusedLine}
                      onInspectLine={openInspector}
                      onLoadMoreLine={stableLoadMoreLine}
                      onOpenContextMenu={openLineMenu}
                      onToggleBookmark={bookmarkSuite.available ? bookmarkSuite.handleToggleBookmark : undefined}
                      onToggleStackHead={handleToggleStackHead}
                      onToggleContext={stableToggleContext}
                      onMoreContext={stableMoreContext}
                      onJumpFromFilteredToSource={searchFilter.handleJumpFromFilteredToSource}
                      onClearAllFilters={searchFilter.handleClearAllFilters}
                    />
                    </div>
                  )}
                </div>
              </div>

              {dragTargetLine !== null && (
                <div
                  data-testid="scroll-drag-target"
                  role="status"
                  className="ov-popover fixed end-6 top-24 z-30 rounded-full px-3 py-1 text-xs"
                >
                  <span className="ov-num font-mono">
                    {t('text_viewer.drag_target_line', { line: dragTargetLine })}
                  </span>
                </div>
              )}

              {/* Smart Tail Auto-Paused Floating Resume Banner */}
              {tail.tailEnabled && tail.tailPaused && (
                <div
                  data-testid="tail-paused-banner"
                  className="ov-popover fixed end-6 bottom-9 z-30 flex items-center gap-2 rounded-full px-3 py-1 text-xs"
                >
                  <span>{t('text_viewer.tail_paused')}</span>
                  {tail.pendingTailLines > 0 && (
                    <span className="ov-num font-mono text-[11px] font-semibold">
                      {t('text_viewer.tail_new_lines', { count: tail.pendingTailLines })} ·{' '}
                      {tail.countIncomplete && '≥'}{t('text_viewer.tail_errors', { count: tail.pendingErrors })}
                    </span>
                  )}
                  <button
                    type="button"
                    data-testid="tail-resume-btn"
                    onClick={() => { searchFilter.cancelWindowAnchor(); tail.handleResumeTail(); }}
                    className="rounded-full bg-[var(--ov-fg)] px-2 py-0.5 text-[11px] font-medium text-[var(--ov-bg)] hover:opacity-85"
                  >
                    {t('text_viewer.tail_resume')}
                  </button>
                </div>
              )}
            </div>

            {viewMode === 'source' &&
              !searchFilter.isFilterActive &&
              (adaptiveCaps.showLogMinimap || searchHitLines.length > 0) && (
                <LogMinimapRuler
                  minimap={timeline.minimap}
                  currentStartLine={startLine}
                  visibleRows={visibleRows}
                  totalLines={totalLines}
                  searchHitLines={searchHitLines}
                  activeHitLine={searchFilter.activeHitLine}
                  onJumpRatio={timeline.handleMinimapJumpRatio}
                />
              )}

            {viewMode === 'source' && richViews.codeOutlineOpen && (
              <CodeOutlinePanel
                panelRef={outlinePanelRef}
                variant={outlineVariant}
                items={codeOutline?.items ?? []}
                truncated={codeOutline?.truncated ?? false}
                status={codeOutlineStatus}
                activeLine={focusedLine?.line_number ?? startLine}
                onJumpLine={(lineNum) => {
                  setFocusedLine({
                    line_number: lineNum,
                    byte_offset: 0,
                    text: '',
                    truncated: false,
                    total_line_bytes: 0,
                  });
                  jumpToLine(lineNum);
                  // Narrow stage: the panel floats over the text, so a jump
                  // collapses it and hands focus back to the toggle handle.
                  if (
                    outlinePanelRef.current &&
                    window.getComputedStyle(outlinePanelRef.current).position === 'absolute'
                  ) {
                    closeCodeOutline();
                  }
                }}
                onClose={closeCodeOutline}
              />
            )}

            {inspectedLine && !inspectorRow && (
              <aside className="flex w-80 shrink-0 flex-col border-s border-[var(--ov-border)] bg-[var(--ov-chrome)] p-2 text-xs">
                <button type="button" className="ov-btn-ghost self-end" onClick={() => setInspectedLine(null)}
                  aria-label={t('text_viewer.inspector_close')}><IconClose size={12} /></button>
                <span role="status">{t('text_viewer.inspector_loading_full')}</span>
              </aside>
            )}
            {inspectedLine && inspectorRow && (
              <LogInspectorDrawer
                key={`${tab.doc_id}:${searchFilter.drawerCacheEpoch}:${inspectorRow.line_number}:${inspectorRow.byte_offset}`}
                docId={tab.doc_id}
                line={inspectorRow}
                sourceTitle={tab.metadata.title}
                sourceUri={tab.uri}
                onClose={() => setInspectedLine(null)}
                onTrace={(selection) => {
                  pendingLogEnd.current = null;
                  captureRoundTrip('trace');
                  if (tail.tailEnabled) tail.handleToggleTail();
                  setInspectedLine(null);
                  searchFilter.startTrace(selection);
                }}
                onIncludeField={(token, structured) => searchFilter.handleQuickFilter('include', token, structured)}
                onExcludeField={(token, structured) => searchFilter.handleQuickFilter('exclude', token, structured)}
                onHighlightField={searchFilter.handleAddHighlightRule}
              />
            )}
          </div>
        )}

        {bookmarkSuite.bookmarksOpen && (
          <LogBookmarksPanel
            bookmarks={bookmarkSuite.bookmarks}
            notice={bookmarkSuite.bookmarkNotice}
            canReveal={bookmarkSuite.available}
            onJump={bookmarkSuite.reveal}
            onStepBookmark={bookmarkSuite.handleStepBookmark}
            onUpdateNote={bookmarkSuite.handleUpdateBookmarkNote}
            onRemoveBookmark={bookmarkSuite.handleRemoveBookmark}
            onClearBookmarks={bookmarkSuite.handleClearBookmarks}
            review={bookmarkSuite.review}
            onOpenExport={() => {
              bookmarkSuite.setExportStatusMsg(null);
              bookmarkSuite.setExportOpen(true);
            }}
            onClose={() => { progress.accept(); bookmarkSuite.setBookmarksOpen(false); }}
          />
        )}
      </div>

      </TextExcerpt.Provider>
      </StructuredBookmarks.Provider>
      {/* Collapsible Streaming Search Results Drawer */}
      <SearchResultsDrawer
        open={searchFilter.resultsDrawerOpen && searchFilter.searchMode === 'find'}
        docId={tab.doc_id}
        sourceTitle={tab.metadata.title}
        sourceUri={tab.uri}
        logEvidence={adaptiveCaps.isLogProfile}
        cacheResetKey={`${searchFilter.drawerCacheEpoch}:${info?.file_size ?? 0}`}
        groupedHits={searchFilter.groupedSearchHits}
        totalRawHits={searchFilter.searchHits.length}
        hitsTruncated={
          searchFilter.searchOutcome?.truncated ??
          searchFilter.searchHits.length >= MAX_SEARCH_HITS
        }
        partial={Boolean(searchFilter.searchOutcome?.partial)}
        scannedLines={searchFilter.searchOutcome?.scanned_lines}
        activeLineNumber={searchFilter.activeHitLine ?? null}
        scanning={searchFilter.searchScanning}
        stale={searchFilter.resultsStale}
        query={
          searchFilter.committedSearch
            ? [
                ...searchFilter.committedSearch.includeTerms,
                ...(searchFilter.committedSearch.query.trim().length > 0
                  ? [searchFilter.committedSearch.query]
                  : []),
              ]
            : [
                ...searchFilter.includeChips
                  .filter((c) => c.enabled && c.term.trim().length > 0)
                  .map((c) => c.term),
                ...(searchFilter.searchQuery.trim().length > 0 ? [searchFilter.searchQuery] : []),
              ]
        }
        caseSensitive={searchFilter.committedSearch?.caseSens ?? searchFilter.caseSensitive}
        useRegex={searchFilter.committedSearch?.regex ?? searchFilter.useRegex}
        onJumpLine={(lineNumber, firstHitIndex) => {
          searchFilter.markFindRevealed();
          searchFilter.setActiveHitIdx(firstHitIndex);
          const hit = searchFilter.searchHits[firstHitIndex];
          searchFilter.jumpAndRevealSearchLine(
            lineNumber,
            hit && hit.kind === 'text_byte_range'
              ? { occurrenceIndex: 0, startByte: hit.start_byte, endByte: hit.end_byte }
              : { occurrenceIndex: 0 },
          );
        }}
        onFocusEditor={() => scrollRef.current?.focus()}
        onStopScan={searchFilter.handleStopSearchScan}
        onClose={() => searchFilter.setResultsDrawerOpen(false)}
      />

      {/* Selection / Line Right-Click Quick Context Menu */}
      <TextContextMenu
        key={contextMenu?.line.line_number}
        menu={contextMenu}
        menuRef={contextMenuRef}
        log={logToolbar}
        wrap={wrap}
        showNumbers={showLineNumbers}
        onToggleNumbers={searchFilter.isFilterActive ? undefined : () => setShowLineNumbers(v => !v)}
        onToggleWrap={() => { progress.accept(); setWrap(w => !w); }}
        onFind={handleFindText}
        onBookmark={bookmarkSuite.available ? bookmarkSuite.handleToggleBookmark : undefined}
        onSelectAll={sourceSelectable && totalLines > 0 && !incompleteGzip ? sourceActions.selectAll : undefined}
        onCopySelection={sourceActions.copy}
        onHighlightSelection={searchFilter.handleAddHighlightRule}
        onQuickFilter={searchFilter.handleQuickFilter}
        onInspectLine={openInspector}
        onExcerptToCanvas={(txt, line) => {
          const clean = txt.slice(0, 2000);
          if (!clean.trim()) return;
          const selection = contextMenu?.selection;
          const point = (end: NonNullable<typeof selection>['start']) => {
            const row = lines.find((r) => r.line_number === Number(end.row.dataset.sourceContent));
            if (!row || row.text !== end.row.textContent) return null;
            const bytes = lineByteRange(row, info?.encoding ?? '', end.offset, end.offset);
            return bytes && { line: row.line_number, byte: bytes.start_byte };
          };
          const start = selection && point(selection.start);
          const end = selection && point(selection.end);
          const at = line.text.indexOf(txt);
          const range = start && end && end.byte > start.byte
            ? { start_byte: start.byte, end_byte: end.byte }
            : lineByteRange(line, info?.encoding ?? '', at, at + txt.length);
          const line0 = start?.line ?? line.line_number;
          sendExcerpt(clean, line0,
            range ? { kind: 'text_byte_range', ...range, line_hint: line0 } : textLineAnchor(line0));
        }}
        fileActions={fileContextActions}
        onClose={() => setContextMenu(null)}
      />

      {diffPickerOpen && (
        <TextDiffPicker
          tabs={diffTabTargets}
          onPick={(target) => {
            setDiffPickerOpen(false);
            setDiffTarget(target);
          }}
          onPickFile={() => void pickDiffFile()}
          onClose={() => setDiffPickerOpen(false)}
        />
      )}

      <GoToDialog
        open={gotoOpen}
        error={gotoError}
        onSubmit={(q) => void handleGoToSubmit(q)}
        onClose={() => {
          setGotoOpen(false);
          setGotoError(null);
        }}
      />

      <ExportExcerptDialog
        open={bookmarkSuite.exportOpen}
        defaultSource={
          bookmarkSuite.bookmarks.length > 0 && !searchFilter.isFilterActive
            ? 'bookmarks'
            : 'filtered'
        }
        bookmarkCount={bookmarkSuite.bookmarks.length}
        bookmarkLines={bookmarkSuite.bookmarks.map((b) => b.lineNumber)}
        bookmarksStale={bookmarkSuite.bookmarks.some((b) => b.stale)}
        bookmarksNeedReview={bookmarkSuite.needsReviewCount}
        totalLines={totalLines}
        indexingComplete={isIndexingComplete}
        isFilterActive={searchFilter.isFilterActive}
        filteredLineCount={searchFilter.filterSummary?.matched_lines}
        filteredScopePartial={Boolean(searchFilter.filterSummary?.scanning || searchFilter.filterSummary?.partial || searchFilter.filterSummary?.truncated)}
        filterPreviewVersion={bookmarkSuite.filterPreviewVersion}
        bookmarkPreviewVersion={bookmarkSuite.bookmarkPreviewVersion}
        onPreview={bookmarkSuite.handlePreviewExcerpt}
        bookmarkSpanRange={
          bookmarkSuite.bookmarks.length >= 2
            ? `#${bookmarkSuite.bookmarks[0].lineNumber + 1} ~ #${bookmarkSuite.bookmarks[bookmarkSuite.bookmarks.length - 1].lineNumber + 1}`
            : null
        }
        bookmarkSpanLines={
          bookmarkSuite.bookmarks.length >= 2
            ? bookmarkSuite.bookmarks[bookmarkSuite.bookmarks.length - 1].lineNumber -
              bookmarkSuite.bookmarks[0].lineNumber +
              1
            : 0
        }
        statusMessage={bookmarkSuite.exportStatusMsg}
        filteredStale={searchFilter.searchMode === 'filter' && searchFilter.resultsStale}
        onCopy={(req) => void bookmarkSuite.handleCopyExcerpt(req)}
        onSave={(req) => void bookmarkSuite.handleSaveExcerpt(req)}
        onClose={() => bookmarkSuite.setExportOpen(false)}
      />

      <DocumentPropertiesModal
        open={propertiesOpen}
        tab={tab}
        encoding={info?.encoding ?? null}
        extraRows={
          info?.total_lines !== undefined
            ? [{ label: t('properties.extra_lines'), value: info.total_lines.toLocaleString() }]
            : []
        }
        onClose={() => setPropertiesOpen(false)}
      />

      <TextPrintModal
        open={printOpen}
        onClose={() => setPrintOpen(false)}
        docId={tab.doc_id}
        title={tab.metadata.title}
        totalLines={totalLines}
        selectedText={printSelectedText}
      />
    </div>
  );
}
