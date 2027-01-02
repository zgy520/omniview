import { OPEN_LOG_END_KEY } from './text/utils/logTime';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient, nextEngineRequestId } from '../services/engineClient';
import { getViewerState, useAppStore } from '../store/appStore';
import type {
  DocOpenResponse,
  FilterCombineMode,
  MarkdownWidthMode,
  TabViewState,
  TextDocumentInfo,
  TextLineSlice,
  TextViewMode,
} from '../types/engine';
import {
  extractCodeOutlineWithMeta,
  extractPlainTextOutlineWithMeta,
} from './text/utils/codeOutline';
import type { CsvDelimiter } from './text/utils/csv';
import type { LogFixedPrefix } from '../types/text';
import { parseLogFixedPrefix } from './text/utils/logFixedPrefix';
import type { HighlightRule } from './text/utils/logHighlight';
import { groupStackTraces } from './text/utils/stackTraceFold';
import { restoreSourceSelection, type SourceSelection } from './text/utils/textSelectionStats';
import { resolveSyntaxLanguage, type SyntaxLanguage } from './text/utils/syntaxHighlight';
import { resolveTextAdaptiveCapabilities } from './text/utils/textDocumentProfile';
import {
  computeVirtualScrollMetrics,
  groupSupportedEncodings,
  parsePersistedTextViewState,
} from './text/utils/textViewerHelpers';
import { useReadingProgress } from '../utils/readingProgress';
import { formatResourceUriLocation } from '../utils/resourceUri';
import {
  DISMISS_PRIORITY,
  registerDismissible,
} from '../utils/shortcut';
import type { CodeOutlineStatus } from './text/CodeOutlinePanel';
import { TextDiffView, type DiffTarget } from './text/TextDiffView';
import { subscribeTextDiff, takeTextDiff } from './explorer/compare';
import { useCsvWindow } from './text/useCsvWindow';
import { useSourceSelection } from './text/useSourceSelection';
import { LogBookmarksPanel } from './text/LogBookmarksPanel';
import { LogHistogramPanel } from './text/LogHistogramPanel';
import { MD_READER_MAX_HITS } from './text/utils/readerSearch';
import { SearchResultsDrawer } from './text/SearchResultsDrawer';
import { TextHighlightBar } from './text/TextHighlightBar';
import { isRichTextViewMode, TextRichViewStage } from './text/TextRichViewStage';
import { TextSearchFilterBar } from './text/TextSearchFilterBar';
import { TextViewerControls, type TextViewerControlsProps } from './text/TextViewerControls';
import { useTextBookmarksExport } from './text/useTextBookmarksExport';
import { StructuredBookmarks } from './text/structuredBookmarks';
import { TextExcerpt } from './text/textExcerpt';
import { TextSourceStage } from './text/TextSourceStage';
import { TextViewerStatusBanners, TextViewerTopBanners } from './text/TextViewerBanners';
import { TextViewerModals } from './text/TextViewerModals';
import { useTextLineInteractions } from './text/useTextLineInteractions';
import { sourceViewport, useTextDocumentLoader } from './text/useTextDocumentLoader';
import { useTextShellBindings } from './text/useTextShellBindings';
import { useViewerHostMode } from '../viewers/ViewerHostModeContext';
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
  createRafCoalescer,
  mapRowToScrollTop,
  type RafCoalescer,
} from './text/utils/scrollModel';
import { recordViewerFirstContentPaint } from '../utils/perfTrace';

const MAX_VIRTUAL_PX = 4_000_000;
const DEFAULT_VISIBLE_ROWS = 45;
const OVERSCAN_ROWS = 15;
const MAX_COLS = 8192;
const MAX_SEARCH_HITS = 10_000;
const DEFAULT_FONT_SIZE = 14;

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
  const jumpToBookmarkRef = useRef<(line: number) => void>(() => {});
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
    jumpToBookmark: (line: number) => jumpToBookmarkRef.current(line),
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
    filteredViewportStart: searchFilter.filteredViewportStart ?? null,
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
  const {
    jumpToBookmark,
    sendExcerpt,
    sendRichExcerpt,
    loadCsvPrefix,
    persistCurrentState,
  } = useTextDocumentLoader({
    tab,
    compressed,
    innerName,
    textExt,
    isTsv,
    maxVirtualPx: MAX_VIRTUAL_PX,
    defaultVisibleRows: DEFAULT_VISIBLE_ROWS,
    overscanRows: OVERSCAN_ROWS,
    maxCols: MAX_COLS,
    excerptReadLines: 500,
    defaultFontSize: DEFAULT_FONT_SIZE,
    info,
    setInfo,
    viewMode,
    setViewMode,
    viewportHeight,
    openLogEnd,
    progress,
    richViews,
    drawerCacheEpoch: searchFilter.drawerCacheEpoch,
    retriggerRestoredSearch: searchFilter.retriggerRestoredSearch,
    clearFilterViewState: searchFilter.clearFilterViewState,
    setSearchMode: searchFilter.setSearchMode,
    restoreSearchForDocSwitch: searchFilter.restoreSearchForDocSwitch,
    resetTailForDocSwitch: tail.resetTailForDocSwitch,
    resetTimelineForDocSwitch: timeline.resetTimelineForDocSwitch,
    resetBookmarksForDocSwitch: bookmarkSuite.resetBookmarksForDocSwitch,
    captureBookmarkRoundTrip,
    jumpToLine,
    setCsvPrefix,
    setSourceViewport,
    setStartLine,
    setWrap,
    setLogFixedPrefix,
    setShowWhitespace,
    setFontSize,
    setSelectedWord,
    setForceLogMode,
    setContextMenu,
    setInspectedLine,
    setGotoOpen,
    setGotoError,
    setFoldAllStacks,
    setCollapsedStackHeads,
    setExpandedStackHeads,
    setFocusedLine,
    setToolsMenuOpen,
    encodingRevision,
    viewportCoalescerRef,
    viewportSeqRef,
    initializedRef,
    needsScrollSyncRef,
    activeDocIdRef,
    initialDetectedEncodingRef,
    pendingRestoreLineRef,
    pendingRevealRef,
    pendingLogEnd,
    pendingRestoredSearchRef,
    sourceWindowCacheRef,
    latestStateRef,
    t,
  });
  jumpToBookmarkRef.current = jumpToBookmark;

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
  const hasInfo = info !== null;
  const isIndexingComplete = info?.indexing_complete ?? true;

  const {
    openLineMenu,
    scrollByLines,
    handleScroll,
    handleLoadMoreLine,
    handleToggleStackHead,
  } = useTextLineInteractions({
    docId: tab.doc_id,
    defaultFontSize: DEFAULT_FONT_SIZE,
    maxCols: MAX_COLS,
    viewMode,
    recordView,
    hasInfo,
    lines,
    wrap,
    fontSize,
    viewportHeight,
    reverseWindow,
    activeRowCount,
    visibleRows,
    activeStartRow,
    startLine,
    maxScrollTop,
    maxStartLine,
    filterStartIndex: searchFilter.filterStartIndex,
    isFilterActive: searchFilter.isFilterActive,
    hasLogWindow: Boolean(searchFilter.logWindow),
    tailEnabled: tail.tailEnabled,
    foldAllStacks,
    logToolbar,
    logFixedPrefixMode: logFixedPrefix.mode,
    switchingEncoding,
    hasDiffTarget: Boolean(diffTarget),
    progress,
    scrollRef,
    initializedRef,
    needsScrollSyncRef,
    activeDocIdRef,
    sourceContentIdentityRef,
    expandedLinesRef,
    wheelStateRef,
    wheelPixelAccumRef,
    smallWrapOverflowRef,
    wrapEnterFromBelowRef,
    pendingRestoreLineRef,
    scrollCommitRef,
    scrollCoalescerRef,
    dragHintTimerRef,
    scrollbarPointerDownRef,
    lastScrollTopRef,
    observedScrollTopRef,
    applyProgramScrollTop,
    setViewportHeight,
    setViewportWidth,
    setWrapSubline,
    setStartLine,
    setCsvStart: csv.setStart,
    setFilterStartIndex: searchFilter.setFilterStartIndex,
    setTailPaused: tail.setTailPaused,
    setDragTargetLine,
    setExpandedLines,
    setCollapsedStackHeads,
    setExpandedStackHeads,
    setContextMenu,
    adjustFontSize,
  });

  const sourceSelectable = viewMode === 'source' && !!info && !sourceLocating && !diffTarget &&
    !searchFilter.isFilterActive && !switchingEncoding;
  // A growing log keeps its selection: appended bytes do not move the ones before them.
  const { error: sourceCopyError, actions: sourceActions } = useSourceSelection(scrollRef, tab.doc_id, info,
    sourceSelectable ? `${sourceWindowEpochRef.current}|${info.is_markdown ? info.file_size : ''}` : null, scrollByLines);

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

  const textViewId = useAppStore(
    (s) => s.viewBindings[tab.doc_id]?.viewId ?? `document:${tab.doc_id}`,
  );

  const fileContextActions = useTextShellBindings({
    tab,
    textViewId,
    defaultFontSize: DEFAULT_FONT_SIZE,
    info,
    setInfo,
    viewMode,
    wrap,
    setWrap,
    setShowWhitespace,
    adjustFontSize,
    resetFontSize,
    fontSizeRef,
    progress,
    startLine,
    totalLines,
    lines,
    focusedLine,
    logToolbar,
    showTail: adaptiveCaps.showTail,
    showTimeline: adaptiveCaps.showTimeline,
    mdWidthMode: richViews.mdWidthMode,
    setMdWidthMode: richViews.setMdWidthMode,
    mdPrintRef: richViews.mdPrintRef,
    searchOpen: searchFilter.searchOpen,
    setSearchOpen: searchFilter.setSearchOpen,
    searchInputRef: searchFilter.searchInputRef,
    closeSearchBarAndReset: searchFilter.closeSearchBarAndReset,
    resultsDrawerOpen: searchFilter.resultsDrawerOpen,
    setResultsDrawerOpen: searchFilter.setResultsDrawerOpen,
    isFilterActive: searchFilter.isFilterActive,
    filteredLines: searchFilter.filteredLines,
    enqueueSearchHitBatch: searchFilter.enqueueSearchHitBatch,
    handleSearchCompleted: searchFilter.handleSearchCompleted,
    tailEnabled: tail.tailEnabled,
    toggleTail,
    handleToggleTail: tail.handleToggleTail,
    setHistogramOpen: timeline.setHistogramOpen,
    bookmarkAvailable: bookmarkSuite.available,
    bookmarkCount: bookmarkSuite.bookmarks.length,
    handleToggleBookmark: bookmarkSuite.handleToggleBookmark,
    handleStepBookmark: bookmarkSuite.handleStepBookmark,
    exportOpen: bookmarkSuite.exportOpen,
    gotoOpen,
    setGotoOpen,
    setGotoError,
    setDiffPickerOpen,
    setPropertiesOpen,
    openTextPrintModal,
    toolsMenuOpen,
    setToolsMenuOpen,
    toolsMenuWrapRef,
    contextMenu,
    setContextMenu,
    contextMenuRef,
    inspectedLine,
    setInspectedLine,
    sourceActions,
    scrollByLines,
    scrollToTailEnd,
    pendingLogEnd,
    latestStateRef,
    needsScrollSyncRef,
    handleF3StepRef,
    altLActionRef,
    closeSearchBarRef,
    wheelStateRef,
    onReloadTab,
    onRevealUri,
    onOpenWithDefaultApp,
    onRequestEdit,
    t,
  });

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
      bookmarkSuite.loadBookmarks();
    }
    const handledByRichView = await richViews.reloadRichViewsOnEncodingChange(docId, updated);
    if (handledByRichView || activeDocIdRef.current !== docId || encodingRevision.current !== revision) return;
    void loadCsvPrefix(updated, revision);
    // The viewport effect refreshes after the new encoding epoch commits.
  }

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

      <TextViewerTopBanners
        docId={tab.doc_id}
        trace={searchFilter.trace}
        filterSummary={searchFilter.filterSummary}
        searchError={searchFilter.searchError}
        filteredLines={searchFilter.filteredLines}
        focusedLineNumber={focusedLine?.line_number ?? null}
        searchMode={searchFilter.searchMode}
        logWindow={searchFilter.logWindow}
        resultsStale={searchFilter.resultsStale}
        isFilterActive={searchFilter.isFilterActive}
        bookmarkReturnVisible={bookmarkReturnVisible}
        onResumeTrace={searchFilter.handleSelectFilterMode}
        onReturnFromTrace={() => {
          if (restoreRoundTrip('trace')) return;
          const origin = searchFilter.trace?.sourceLine;
          searchFilter.closeSearchBarAndReset();
          if (origin !== undefined) jumpToLine(origin);
        }}
        onClearLogWindow={() => handleLogWindow(null)}
        onReturnToFilter={() => {
          if (!restoreRoundTrip('bookmark')) setBookmarkReturnVisible(false);
        }}
        onDismissBookmarkReturn={() => {
          if (roundTripRef.current?.kind === 'bookmark') roundTripRef.current = null;
          setBookmarkReturnVisible(false);
        }}
      />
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

      <TextViewerStatusBanners
        sourceLocating={sourceLocating}
        hasPreview={Boolean(preview?.length)}
        startLine={startLine}
        incompleteGzip={incompleteGzip}
        sourceCopyError={sourceCopyError}
        tailNotice={tail.tailNotice}
        onDismissTailNotice={() => tail.setTailNotice(null)}
      />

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
            viewId={textViewId}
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
          <TextSourceStage
            docId={tab.doc_id}
            title={tab.metadata.title}
            uri={tab.uri}
            tocSide={tocSide}
            viewMode={viewMode}
            info={info}
            encoding={info?.encoding ?? ''}
            csvDelimiter={csvDelimiter}
            csv={csv}
            scrollRef={scrollRef}
            needsScrollSyncRef={needsScrollSyncRef}
            scrollbarPointerDownRef={scrollbarPointerDownRef}
            pendingWordSelection={pendingWordSelection}
            pendingLogEnd={pendingLogEnd}
            outlineToggleRef={outlineToggleRef}
            outlinePanelRef={outlinePanelRef}
            showCodeOutlineBtn={showCodeOutlineBtn}
            codeOutlineOpen={richViews.codeOutlineOpen}
            outlineVariant={outlineVariant}
            codeOutlineItems={codeOutline?.items ?? []}
            codeOutlineTruncated={codeOutline?.truncated ?? false}
            codeOutlineStatus={codeOutlineStatus}
            onToggleCodeOutline={richViews.handleToggleCodeOutline}
            onCloseCodeOutline={closeCodeOutline}
            showLineNumbers={showLineNumbers}
            wrap={wrap}
            logFixedPrefix={logFixedPrefix}
            showWhitespace={showWhitespace}
            fontSize={fontSize}
            lineHeight={lineHeight}
            viewportHeight={viewportHeight}
            viewportWidth={viewportWidth}
            needsVirtualScroll={needsVirtualScroll}
            totalVirtualHeight={totalVirtualHeight}
            activeStartRow={activeStartRow}
            startLine={startLine}
            visibleRows={visibleRows}
            totalLines={totalLines}
            sourceLocating={sourceLocating}
            preview={preview}
            wrapSubline={wrapSubline}
            displayRows={displayRows}
            isFilterActive={searchFilter.isFilterActive}
            filterSummary={searchFilter.filterSummary}
            activeHitLine={searchFilter.activeHitLine}
            activeHit={searchFilter.activeHit ?? null}
            searchHitLines={searchHitLines}
            focusedLine={focusedLine}
            setFocusedLine={setFocusedLine}
            adaptiveCaps={adaptiveCaps}
            syntaxLang={syntaxLang}
            selectedWord={selectedWord}
            setSelectedWord={setSelectedWord}
            searchOpen={searchFilter.searchOpen}
            searchQuery={searchFilter.searchQuery}
            includeChips={searchFilter.includeChips}
            caseSensitive={searchFilter.caseSensitive}
            useRegex={searchFilter.useRegex}
            effectiveHighlightRules={effectiveHighlightRules}
            expandedContexts={searchFilter.expandedContexts}
            resultsStale={searchFilter.resultsStale}
            expandedLines={expandedLines}
            bookmarks={bookmarkSuite.bookmarks}
            bookmarksAvailable={bookmarkSuite.available}
            dragTargetLine={dragTargetLine}
            tailEnabled={tail.tailEnabled}
            tailPaused={tail.tailPaused}
            pendingTailLines={tail.pendingTailLines}
            pendingErrors={tail.pendingErrors}
            countIncomplete={tail.countIncomplete}
            minimap={timeline.minimap}
            drawerCacheEpoch={searchFilter.drawerCacheEpoch}
            inspectedLine={inspectedLine}
            inspectorRow={inspectorRow}
            onScroll={handleScroll}
            onJumpToLine={jumpToLine}
            onInspectLine={openInspector}
            onLoadMoreLine={stableLoadMoreLine}
            onOpenContextMenu={openLineMenu}
            onToggleBookmark={bookmarkSuite.available ? bookmarkSuite.handleToggleBookmark : undefined}
            onToggleStackHead={handleToggleStackHead}
            onToggleContext={stableToggleContext}
            onMoreContext={stableMoreContext}
            onJumpFromFilteredToSource={searchFilter.handleJumpFromFilteredToSource}
            onClearAllFilters={searchFilter.handleClearAllFilters}
            onCancelWindowAnchor={searchFilter.cancelWindowAnchor}
            onResumeTail={tail.handleResumeTail}
            onMinimapJumpRatio={timeline.handleMinimapJumpRatio}
            onCloseInspector={() => setInspectedLine(null)}
            onCaptureTraceRoundTrip={() => captureRoundTrip('trace')}
            onToggleTailForTrace={() => {
              if (tail.tailEnabled) tail.handleToggleTail();
            }}
            onStartTrace={searchFilter.startTrace}
            onQuickFilter={searchFilter.handleQuickFilter}
            onHighlightField={searchFilter.handleAddHighlightRule}
          />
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

      <TextViewerModals
        tab={tab}
        info={info}
        totalLines={totalLines}
        isIndexingComplete={isIndexingComplete}
        lines={lines}
        contextMenu={contextMenu}
        contextMenuRef={contextMenuRef}
        logToolbar={logToolbar}
        wrap={wrap}
        showLineNumbers={showLineNumbers}
        isFilterActive={searchFilter.isFilterActive}
        sourceSelectable={sourceSelectable}
        incompleteGzip={incompleteGzip}
        bookmarks={bookmarkSuite.bookmarks}
        bookmarksAvailable={bookmarkSuite.available}
        filteredMatchedLines={searchFilter.filterSummary?.matched_lines}
        filteredScopePartial={Boolean(
          searchFilter.filterSummary?.scanning ||
            searchFilter.filterSummary?.partial ||
            searchFilter.filterSummary?.truncated,
        )}
        filteredStale={searchFilter.searchMode === 'filter' && searchFilter.resultsStale}
        filterPreviewVersion={bookmarkSuite.filterPreviewVersion}
        bookmarkPreviewVersion={bookmarkSuite.bookmarkPreviewVersion}
        bookmarksNeedReview={bookmarkSuite.needsReviewCount}
        exportOpen={bookmarkSuite.exportOpen}
        exportStatusMsg={bookmarkSuite.exportStatusMsg}
        diffPickerOpen={diffPickerOpen}
        diffTabTargets={diffTabTargets}
        gotoOpen={gotoOpen}
        gotoError={gotoError}
        propertiesOpen={propertiesOpen}
        printOpen={printOpen}
        printSelectedText={printSelectedText}
        fileContextActions={fileContextActions}
        onToggleLineNumbers={
          searchFilter.isFilterActive ? undefined : () => setShowLineNumbers((v) => !v)
        }
        onToggleWrap={() => {
          progress.accept();
          setWrap((w) => !w);
        }}
        onFindText={handleFindText}
        onToggleBookmark={bookmarkSuite.handleToggleBookmark}
        onSelectAll={sourceActions.selectAll}
        onCopySelection={sourceActions.copy}
        onHighlightSelection={searchFilter.handleAddHighlightRule}
        onQuickFilter={searchFilter.handleQuickFilter}
        onInspectLine={openInspector}
        onSendExcerpt={sendExcerpt}
        onCloseContextMenu={() => setContextMenu(null)}
        onPickDiffTab={(target) => {
          setDiffPickerOpen(false);
          setDiffTarget(target);
        }}
        onPickDiffFile={() => void pickDiffFile()}
        onCloseDiffPicker={() => setDiffPickerOpen(false)}
        onSubmitGoTo={(q) => void handleGoToSubmit(q)}
        onCloseGoTo={() => {
          setGotoOpen(false);
          setGotoError(null);
        }}
        onPreviewExcerpt={bookmarkSuite.handlePreviewExcerpt}
        onCopyExcerpt={bookmarkSuite.handleCopyExcerpt}
        onSaveExcerpt={bookmarkSuite.handleSaveExcerpt}
        onCloseExport={() => bookmarkSuite.setExportOpen(false)}
        onCloseProperties={() => setPropertiesOpen(false)}
        onClosePrint={() => setPrintOpen(false)}
      />
    </div>
  );
}
