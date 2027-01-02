import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { TFunction } from 'i18next';
import { appendDocRefToCanvas, emitNotesToast, excerptSource } from '../../services/notesBridge';
import { engineClient } from '../../services/engineClient';
import { getViewerState, useAppStore } from '../../store/appStore';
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
} from '../../types/engine';
import type { LogFixedPrefix } from '../../types/text';
import { isClosedDocumentError } from '../../utils/closedDocumentError';
import { clearPendingFragment, peekPendingFragment } from '../../utils/pendingFragments';
import type { ReadingProgress } from '../../utils/readingProgress';
import { registerViewerFlusher } from '../../utils/viewerFlush';
import {
  consumePendingViewerJump,
  subscribeViewerJump,
  textLineAnchor,
  textPosition,
  type ViewerJump,
} from '../../utils/viewerJumpBus';
import { excerptWindow, locateExcerpt } from '../../utils/textAnchor';
import { sourceLocator } from './structuredBookmarks';
import type { SendTextExcerpt } from './textExcerpt';
import { MAX_EXCERPT_CHARS } from './textExcerpt';
import type { useTextRichViews } from './useTextRichViews';
import type { PendingRevealTarget, RestoreSearchStateParams } from './useTextSearchFilter';
import type { TextContextMenuState } from './useTextLineInteractions';
import { CSV_SAMPLE_COLS, CSV_SAMPLE_LINES, detectCsvDelimiter, type CsvDelimiter } from './utils/csv';
import { isIgnoreFile as detectIgnoreFile } from './utils/ignoreRules';
import { parseLogFixedPrefix } from './utils/logFixedPrefix';
import type { HighlightRule } from './utils/logHighlight';
import {
  computeVirtualScrollMetrics,
  parsePersistedTextViewState,
  type FilterChipItem,
} from './utils/textViewerHelpers';
import type { LatestTaskCoalescer } from './utils/viewportCoalescer';
import type { WindowCache } from './utils/windowCache';

// Keep estimates outside every consumer of physical source coordinates.
// A non-null, empty preview is the low-confidence locating placeholder.
export function sourceViewport(
  rows: TextLineSlice[],
  response?: TextViewportResponse,
): { lines: TextLineSlice[]; preview: string[] | null } {
  if (response?.locating || response?.approximate) {
    return { lines: [], preview: rows.map((row) => row.text) };
  }
  return { lines: rows, preview: null };
}

export interface TextLatestPersistSnapshot {
  sourceLocating: boolean;
  startLine: number;
  firstLine: TextLineSlice | null;
  wrap: boolean;
  logFixedPrefix: LogFixedPrefix;
  showWhitespace: boolean;
  fontSize: number;
  viewMode: TextViewMode;
  encodingOverride: string | null;
  foldAllStacks: boolean;
  collapsedStackHeads: number[];
  expandedStackHeads: number[];
  highlightRules: HighlightRule[];
  searchOpen: boolean;
  searchMode: 'find' | 'filter';
  searchQuery: string;
  excludeQuery: string;
  includeChips: FilterChipItem[];
  excludeChips: FilterChipItem[];
  includeMode: FilterCombineMode;
  selectedLevels: string[];
  includeStackTraces: boolean;
  caseSensitive: boolean;
  useRegex: boolean;
  selectedTimeRange: { startMs: number; endMs: number } | null;
  histogramZoomStack: { startMs: number; endMs: number }[];
  histogramOpen: boolean;
  bookmarksOpen: boolean;
  resultsDrawerOpen: boolean;
  filterStartIndex: number;
  focusedLineNumber: number | null;
  tailEnabled: boolean;
  forceLogMode: boolean;
  mdTocOpen: boolean;
  codeOutlineOpen: boolean;
  mdWidthMode: MarkdownWidthMode;
  mdChunkedMode: boolean;
}

export interface UseTextDocumentLoaderOptions {
  tab: DocOpenResponse;
  compressed: boolean;
  innerName: string;
  textExt: string;
  isTsv: boolean;
  maxVirtualPx: number;
  defaultVisibleRows: number;
  overscanRows: number;
  maxCols: number;
  excerptReadLines: number;
  defaultFontSize: number;
  info: TextDocumentInfo | null;
  setInfo: Dispatch<SetStateAction<TextDocumentInfo | null>>;
  viewMode: TextViewMode;
  setViewMode: Dispatch<SetStateAction<TextViewMode>>;
  viewportHeight: number;
  openLogEnd: boolean;
  progress: ReadingProgress;
  richViews: ReturnType<typeof useTextRichViews>;
  drawerCacheEpoch: number;
  retriggerRestoredSearch: (params: RestoreSearchStateParams, anchorLine?: number) => void;
  clearFilterViewState: () => void;
  setSearchMode: Dispatch<SetStateAction<'find' | 'filter'>>;
  restoreSearchForDocSwitch: (params: RestoreSearchStateParams) => void;
  resetTailForDocSwitch: (enabled: boolean) => void;
  resetTimelineForDocSwitch: (
    open: boolean,
    zoomStack: { startMs: number; endMs: number }[],
    timeRange: { startMs: number; endMs: number } | null,
  ) => void;
  resetBookmarksForDocSwitch: (openPref?: boolean) => void;
  captureBookmarkRoundTrip: () => void;
  jumpToLine: (lineNum: number, action?: number) => void;
  setCsvPrefix: Dispatch<
    SetStateAction<{ docId: number; encoding: string; delimiter: CsvDelimiter } | null>
  >;
  setSourceViewport: Dispatch<
    SetStateAction<{ lines: TextLineSlice[]; preview: string[] | null }>
  >;
  setStartLine: Dispatch<SetStateAction<number>>;
  setWrap: Dispatch<SetStateAction<boolean>>;
  setLogFixedPrefix: Dispatch<SetStateAction<LogFixedPrefix>>;
  setShowWhitespace: Dispatch<SetStateAction<boolean>>;
  setFontSize: Dispatch<SetStateAction<number>>;
  setSelectedWord: Dispatch<SetStateAction<string>>;
  setForceLogMode: Dispatch<SetStateAction<boolean>>;
  setContextMenu: Dispatch<SetStateAction<TextContextMenuState | null>>;
  setInspectedLine: Dispatch<SetStateAction<TextLineSlice | null>>;
  setGotoOpen: Dispatch<SetStateAction<boolean>>;
  setGotoError: Dispatch<SetStateAction<string | null>>;
  setFoldAllStacks: Dispatch<SetStateAction<boolean>>;
  setCollapsedStackHeads: Dispatch<SetStateAction<Set<number>>>;
  setExpandedStackHeads: Dispatch<SetStateAction<Set<number>>>;
  setFocusedLine: Dispatch<SetStateAction<TextLineSlice | null>>;
  setToolsMenuOpen: Dispatch<SetStateAction<boolean>>;
  encodingRevision: MutableRefObject<number>;
  viewportCoalescerRef: MutableRefObject<LatestTaskCoalescer | null>;
  viewportSeqRef: MutableRefObject<number>;
  initializedRef: MutableRefObject<boolean>;
  needsScrollSyncRef: MutableRefObject<boolean>;
  activeDocIdRef: MutableRefObject<number>;
  initialDetectedEncodingRef: MutableRefObject<string | null>;
  pendingRestoreLineRef: MutableRefObject<number | null>;
  pendingRevealRef: MutableRefObject<PendingRevealTarget | null>;
  pendingLogEnd: MutableRefObject<number | null>;
  pendingRestoredSearchRef: MutableRefObject<{
    docId: number;
    params: RestoreSearchStateParams;
    anchorLine?: number;
  } | null>;
  sourceWindowCacheRef: MutableRefObject<WindowCache | null>;
  latestStateRef: MutableRefObject<TextLatestPersistSnapshot>;
  t: TFunction<'common'>;
}

export function useTextDocumentLoader({
  tab,
  compressed,
  innerName,
  textExt,
  isTsv,
  maxVirtualPx,
  defaultVisibleRows,
  overscanRows,
  maxCols,
  excerptReadLines,
  defaultFontSize,
  info,
  setInfo,
  viewMode,
  setViewMode,
  viewportHeight,
  openLogEnd,
  progress,
  richViews,
  drawerCacheEpoch,
  retriggerRestoredSearch,
  clearFilterViewState,
  setSearchMode,
  restoreSearchForDocSwitch,
  resetTailForDocSwitch,
  resetTimelineForDocSwitch,
  resetBookmarksForDocSwitch,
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
}: UseTextDocumentLoaderOptions) {
  function revealSourceLine(line: number) {
    clearFilterViewState();
    setSearchMode('find');
    needsScrollSyncRef.current = true;
    setViewMode('source');
    pendingRevealRef.current = { lineNumber: line };
    setFocusedLine({
      line_number: line,
      byte_offset: 0,
      text: '',
      truncated: false,
      total_line_bytes: 0,
    });
    jumpToLine(line);
  }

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
    if (!excerpt) {
      jump.onLocated?.(false);
      return;
    }
    const action = progress.current();
    const read = (start: number, count: number) =>
      engineClient.textReadViewport(tab.doc_id, start, count, 0, maxCols);
    try {
      const here = await read(at.line, Math.min(excerptReadLines, excerpt.split('\n').length + 1));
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
          const part = await read(next, Math.min(excerptReadLines, last - next + 1));
          const tailRow = part.lines.at(-1);
          if (
            !tailRow ||
            part.lines[0].line_number !== next ||
            tailRow.line_number > last ||
            part.locating ||
            part.approximate ||
            part.total_lines !== here.total_lines
          ) {
            break;
          }
          rows.push(...part.lines);
          next = tailRow.line_number + 1;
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

  const sendExcerpt = useCallback(
    (excerpt: string, line: number | null, anchor: AnchorCoordinate | null) => {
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
    },
    [t, tab],
  );

  // Rendered and structured views quote what they show. Positions come from the source, found
  // the same way as for bookmarks.
  const sendRichExcerptRef = useRef<SendTextExcerpt>(() => {});
  sendRichExcerptRef.current = (text, point) => {
    void (async () => {
      try {
        const excerpt = (typeof text === 'string' ? text : await text()).slice(0, MAX_EXCERPT_CHARS);
        if (!excerpt.trim()) return;
        const place =
          info &&
          (await sourceLocator(tab.doc_id, info.encoding, info.total_lines, info.file_size)
            .capturePoint(point)
            .catch(() => null));
        const anchor = place?.anchor ?? (point.line >= 0 ? textLineAnchor(point.line) : null);
        sendExcerpt(excerpt, anchor && (textPosition(anchor)?.line ?? null), anchor);
      } catch {
        emitNotesToast({ kind: 'error', messageKey: 'notes.excerpt_failed' });
      }
    })();
  };
  const sendRichExcerpt = useCallback<SendTextExcerpt>(
    (text, point) => sendRichExcerptRef.current(text, point),
    [],
  );

  // Only the decoded prefix determines the dialect, never a filtered or scrolled window.
  const loadCsvPrefix = useCallback(
    async (docInfo: TextDocumentInfo, revision: number, viewport: TextLineSlice[] = []) => {
      if (!docInfo.is_csv || revision !== encodingRevision.current) return;
      const docId = tab.doc_id;
      const count = Math.min(docInfo.total_lines, isTsv ? 1 : CSV_SAMPLE_LINES);
      const head = viewport.slice(0, count).filter((line) => line.line_number < count);
      const missing = Array.from({ length: count }, (_, i) => i).filter(
        (i) => !head.some((line) => line.line_number === i),
      );
      let prefix = head;
      if (missing.length > 0) {
        // Keep the existing full-width header read. Additional sample rows use the smaller limit.
        const otherNumbers = missing.filter((i) => i !== 0);
        const [header, others] = await Promise.all([
          missing[0] === 0
            ? engineClient.textReadLines(docId, [0], 0, maxCols).catch(() => [])
            : [],
          otherNumbers.length
            ? engineClient.textReadLines(docId, otherNumbers, 0, CSV_SAMPLE_COLS).catch(() => [])
            : [],
        ]);
        prefix = [...header, ...head, ...others];
      }
      if (activeDocIdRef.current !== docId || revision !== encodingRevision.current) return;
      setCsvPrefix({
        docId,
        encoding: docInfo.encoding,
        delimiter: isTsv ? '\t' : detectCsvDelimiter(prefix),
      });
    },
    [activeDocIdRef, encodingRevision, isTsv, maxCols, setCsvPrefix, tab.doc_id],
  );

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
    const restoredFontSize = currentSavedView?.fontSize ?? defaultFontSize;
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
    restoreSearchForDocSwitch(restoredSearch);
    resetTailForDocSwitch(restoredTailEnabled);
    setForceLogMode(restoredForceLogMode);
    setContextMenu(null);
    setInspectedLine(null);
    setGotoOpen(false);
    setGotoError(null);
    setFoldAllStacks(restoredFoldAll);
    setCollapsedStackHeads(new Set(restoredCollapsedHeads));
    setExpandedStackHeads(new Set(restoredExpandedHeads));
    resetTimelineForDocSwitch(restoredHistogramOpen, restoredZoomStack, restoredTimeRange);
    resetBookmarksForDocSwitch(restoredBookmarksOpenPref);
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
        overscanRows,
        maxVirtualPx,
      });
      const openAtEnd =
        openLogEnd &&
        textExt.toLowerCase() === 'log' &&
        !pendingFragment &&
        !restoredSearch.searchOpen &&
        !restoredTailEnabled &&
        restoredFocusedLineNum === null &&
        effectiveMode === 'source';
      const requestedStart = docInfo.indexing_complete
        ? openAtEnd
          ? initMetrics.maxStartLine
          : Math.min(restoredLine, initMetrics.maxStartLine)
        : Math.max(0, restoredLine);
      const seq = ++viewportSeqRef.current;
      const initialCount = Math.max(initMetrics.fetchRows, defaultVisibleRows + overscanRows);
      let resp = await engineClient.textReadViewport(
        tab.doc_id,
        requestedStart,
        initialCount,
        0,
        maxCols,
      );
      if (cancelled || seq !== viewportSeqRef.current) return;

      const postMetrics = computeVirtualScrollMetrics({
        activeRowCount: resp.total_lines,
        viewportHeight,
        lineHeight: Math.round(restoredFontSize * 1.6),
        wrap: restoredWrap,
        overscanRows,
        maxVirtualPx,
      });
      let targetStart = Math.min(requestedStart, postMetrics.maxStartLine);
      if (resp.locating || resp.approximate) {
        targetStart = requestedStart;
      } else if (!resp.indexing_complete && requestedStart > postMetrics.maxStartLine) {
        pendingRestoreLineRef.current = requestedStart;
        if (resp.lines.length === 0) {
          resp = await engineClient.textReadViewport(
            tab.doc_id,
            targetStart,
            initialCount,
            0,
            maxCols,
          );
          if (cancelled || seq !== viewportSeqRef.current) return;
        }
      } else if (resp.indexing_complete && resp.lines.length === 0 && targetStart < requestedStart) {
        resp = await engineClient.textReadViewport(
          tab.doc_id,
          targetStart,
          initialCount,
          0,
          maxCols,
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
          epoch: `${tab.doc_id}|${docInfo.encoding}|${drawerCacheEpoch}`,
          start: initialViewport.lines[0].line_number,
          lines: initialViewport.lines,
          total: resp.total_lines,
          fileSize: docInfo.file_size,
        });
      }

      pendingRestoredSearchRef.current = { docId: tab.doc_id, params: restoredSearch };
      arrivingJumpRef.current ??= consumePendingViewerJump(tab.uri, tab.doc_id);
    }

    async function initDoc() {
      try {
        await initDocInner();
      } catch (error) {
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
  useEffect(
    () =>
      subscribeViewerJump(
        tab.uri,
        (jump) => {
          arrivingJumpRef.current = jump;
          showArrivingJumpRef.current();
        },
        tab.doc_id,
      ),
    [tab.doc_id, tab.uri],
  );

  // Start restored searches only after the initial document size/version
  // has committed, not against the previous (or empty) source identity.
  useEffect(() => {
    const saved = pendingRestoredSearchRef.current;
    if (!saved || saved.docId !== tab.doc_id || !info || !initializedRef.current) return;
    pendingRestoredSearchRef.current = null;
    retriggerRestoredSearch(saved.params, saved.anchorLine);
  }, [tab.doc_id, info, retriggerRestoredSearch, initializedRef, pendingRestoredSearchRef]);

  const persistCurrentState = useCallback(async () => {
    if (!initializedRef.current) return;
    const action = progress.current();
    const docId = tab.doc_id;
    const snapshot = latestStateRef.current;
    // Do not freeze a provisional anchor for this action on debounce or close.
    if (snapshot.sourceLocating) return;
    const store = useAppStore.getState();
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
    store.updateTabViewState(docId, state, snapshot.fontSize / defaultFontSize);
    let anchorLine = snapshot.firstLine;
    if (
      snapshot.viewMode !== 'csv_table' &&
      anchorLine?.line_number !== sharedStartLine &&
      action
    ) {
      const [exact] = await engineClient
        .textReadLines(docId, [sharedStartLine], 0, 1)
        .catch(() => [] as TextLineSlice[]);
      if (progress.current() !== action || useAppStore.getState().viewerStates[docId] !== state)
        return;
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
      anchor,
      zoom: snapshot.fontSize / defaultFontSize,
      state,
    });
    // `richViews` is read through its stable ref only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.doc_id, progress]);

  // Register flusher & persist full view state + anchor when switching tabs or closing
  useEffect(() => {
    const unregister = registerViewerFlusher(tab.doc_id, async () => {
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
  }, [tab.doc_id, persistCurrentState, progress, activeDocIdRef]);

  return {
    jumpToBookmark,
    sendExcerpt,
    sendRichExcerpt,
    loadCsvPrefix,
    persistCurrentState,
  };
}
