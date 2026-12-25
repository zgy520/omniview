import type { TraceSelection } from './utils/logStructured';
import type { LogWindow } from './utils/logTime';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import {
  appErrorI18nKey,
  normalizeAppError,
  sanitizeErrorParamsForDisplay,
} from '../../utils/appError';
import type { AnchorCoordinate } from '../../types/core';
import type {
  FilterCombineMode,
  TextDocumentInfo,
  TextFilterQuery,
  TextFilterSummary,
  TextLineSlice,
  TextViewMode,
} from '../../types/text';
import type { HighlightRule, HighlightSlot } from './utils/logHighlight';
import { isValidReaderRegex } from './utils/readerSearch';
import {
  clearUnpinnedHistory,
  loadSearchHistory,
  recordSearchHistory,
  removeHistoryItem,
  saveSearchHistory,
  togglePinHistoryItem,
  type SearchHistoryItem,
  type SearchPreset,
} from './utils/searchHistory';
import type { FilterChipItem } from './utils/textViewerHelpers';
import type { LatestTaskCoalescer } from './utils/viewportCoalescer';
import { WindowCache, windowFetchRows } from './utils/windowCache';
import {
  currentAnchorLine,
  nearestFilterIndex,
  nearestHitIndex,
} from './utils/positionAnchor';
import type { GroupedSearchHitRow } from './SearchResultsDrawer';
import type { TextSearchCompleted } from '../../generated/text';
import type { TextTimeRange } from './useTextTimeline';

export interface RunSearchOrFilterOptions {
  trace?: TraceSelection;
  readingAction?: number;
  mode: 'find' | 'filter';
  query: string;
  exclude: string;
  includeTerms?: FilterChipItem[];
  excludeTerms?: FilterChipItem[];
  combineMode?: FilterCombineMode;
  caseSens: boolean;
  regex: boolean;
  levels: string[];
  keepStacks?: boolean;
  timeRange?: TextTimeRange | null;
  initialFilterStartIndex?: number;
  /** LOG-11: source-line anchor to land on; defaults to the current first line. */
  anchorLine?: number;
  /** LOG-11: reveal the hit nearest the anchor as soon as it streams in. */
  revealAnchorHit?: boolean;
  commitHistoryMode?: 'none' | 'dwell' | 'immediate';
  /** LOG-21: expanded contexts from a round-trip snapshot. The filter
   * branch re-applies them instead of invalidating, so returning from a
   * trace / log window / bookmark jump keeps the expanded scene. */
  restoredContexts?: ExpandedContexts;
  /** LOG-49 internal: bounded re-apply after rotation invalidated coordinates. */
  recoveryAttempt?: number;
  recoveredAfterRotation?: boolean;
}

// Context is a view-local, bounded read cache, never a filter result.
export const CONTEXT_PAGE_LINES = 20;
export const CONTEXT_MAX_LINES = 211;
export const CONTEXT_MAX_OPEN = 8;
const CONTEXT_MAX_INFLIGHT = 4;
export interface ExpandedContext {
  lines: TextLineSlice[];
  status: 'loading' | 'ready' | 'error' | 'busy';
}
export type ExpandedContexts = Record<number, ExpandedContext>;

export interface CommittedSearchSnapshot {
  mode: 'find' | 'filter';
  query: string;
  exclude: string;
  caseSens: boolean;
  regex: boolean;
  levels: string[];
  includeTerms: string[];
  excludeTerms: string[];
  combineMode: FilterCombineMode;
}

export interface TextSearchFilterActions {
  jumpToLine: (lineNum: number, action?: number) => void;
  clearTimelineSelection: () => void;
  getSelectedTimeRange: () => TextTimeRange | null;
  getMarkdownHitCount: () => number;
  stepMarkdownHit: (delta: number) => void;
}

export interface RestoreSearchStateParams {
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
  resultsDrawerOpen: boolean;
  filterStartIndex: number;
  highlightRules: HighlightRule[];
  timeRange: TextTimeRange | null;
}

export interface SearchRoundTripSnapshot {
  params: RestoreSearchStateParams;
  trace: TraceSelection | null;
  logWindow: LogWindow | null;
  /** LOG-21: scene state beyond the search conditions themselves. */
  expandedContexts: ExpandedContexts;
  focusedLine: TextLineSlice | null;
}

export interface ActiveSearchHitTarget {
  lineNumber: number;
  startByte: number;
  endByte: number;
  occurrenceIndex: number;
}

export interface PendingRevealTarget {
  lineNumber: number;
  slot?: HighlightSlot;
  occurrenceIndex?: number;
  startByte?: number;
  endByte?: number;
}

export interface UseTextSearchFilterParams {
  progress: import('../../utils/readingProgress').ReadingProgress;
  docId: number;
  fileSize: number;
  totalLines: number;
  indexingComplete: boolean;
  maxCols: number;
  overscanRows: number;
  viewMode: TextViewMode;
  setViewMode: Dispatch<SetStateAction<TextViewMode>>;
  setInfo: Dispatch<SetStateAction<TextDocumentInfo | null>>;
  startLine: number;
  focusedLine: TextLineSlice | null;
  setFocusedLine: Dispatch<SetStateAction<TextLineSlice | null>>;
  viewportSeqRef: MutableRefObject<number>;
  viewportCoalescer: LatestTaskCoalescer;
  needsScrollSyncRef: MutableRefObject<boolean>;
  visibleRowsRef: MutableRefObject<number>;
  fetchRowsRef: MutableRefObject<number>;
  pendingRevealRef: MutableRefObject<PendingRevealTarget | null>;
  actionsRef: MutableRefObject<TextSearchFilterActions>;
  t: (key: string, params?: Record<string, unknown>) => string;
}

export function useTextSearchFilter({
  progress,
  docId,
  fileSize,
  totalLines,
  indexingComplete,
  maxCols,
  overscanRows,
  viewMode,
  setViewMode,
  setInfo,
  startLine,
  focusedLine,
  setFocusedLine,
  viewportSeqRef,
  viewportCoalescer,
  needsScrollSyncRef,
  visibleRowsRef,
  fetchRowsRef,
  pendingRevealRef,
  actionsRef,
  t,
}: UseTextSearchFilterParams) {
  const activeSearchIdRef = useRef<number>(0);
  const activeFilterIdRef = useRef<number>(0);
  const sourceReturnRef = useRef<{ docId: number; request: number; query: string; exclude: string; lineNum: number } | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchBarContainerRef = useRef<HTMLDivElement>(null);
  const searchDebounceRef = useRef<number | null>(null);
  const historyCommitTimerRef = useRef<number | null>(null);
  const pendingHitBatchRef = useRef<AnchorCoordinate[]>([]);
  const flushedFirstBatchRef = useRef<boolean>(false);
  const hitFlushTimerRef = useRef<number | null>(null);
  const filterChipSeqRef = useRef<number>(1);
  const appliedViewportStartRef = useRef<number | null>(null);
  // LOG-11 position anchor state. The anchor is captured when a switch or
  // condition change starts, before any async work can move the viewport.
  const pendingFilterAnchorRef = useRef<{
    request: number;
    anchorLine: number;
    order: 'ascending' | 'descending';
    startIndex: number;
  } | null>(null);
  const findAnchorRef = useRef<number>(0);
  const findRevealedRef = useRef<boolean>(false);
  const revealAnchorHitRef = useRef<boolean>(false);
  const searchHitsRef = useRef<AnchorCoordinate[]>([]);
  // LOG-12: context expansion generation. Bumped whenever expanded contexts
  // are cleared (condition change / clear / restore), so a slow context
  // fetch cannot reappear under a different result set. Per-line tokens
  // make a second toggle while fetching act as collapse.
  const contextGenerationRef = useRef<number>(0);
  const pendingContextRef = useRef<Map<number, object>>(new Map());
  // The context IPC has no cancellation token. Bound still-running reads
  // even when their publication token was invalidated by collapse/clear.
  const activeContextReadsRef = useRef(0);
  const expandedContextsRef = useRef<ExpandedContexts>({});
  const replaceContexts = useCallback((contexts: ExpandedContexts) => {
    expandedContextsRef.current = contexts;
    setExpandedContexts(contexts);
  }, []);
  const invalidateContexts = useCallback(() => {
    contextGenerationRef.current += 1;
    pendingContextRef.current.clear();
    replaceContexts({});
  }, [replaceContexts]);
  // LOG-21: same generation bump as invalidateContexts (in-flight context
  // fetches from the previous result set are dropped), but the snapshot's
  // expanded contexts survive the restore's own filter re-apply.
  const restoreContexts = useCallback((contexts: ExpandedContexts) => {
    contextGenerationRef.current += 1;
    pendingContextRef.current.clear();
    // In-flight requests do not survive a round trip; cached rows do.
    replaceContexts(Object.fromEntries(
      Object.entries(contexts).map(([line, ctx]) => [line, {
        lines: [...ctx.lines],
        status: ctx.status === 'loading' ? (ctx.lines.length ? 'ready' : 'error') : ctx.status,
      }]),
    ));
  }, [replaceContexts]);
  const revealHitRef = useRef<(index: number) => void>(() => {});

  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [searchMode, setSearchMode] = useState<'find' | 'filter'>('find');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [excludeQuery, setExcludeQuery] = useState<string>('');
  const [caseSensitive, setCaseSensitive] = useState<boolean>(false);
  const [useRegex, setUseRegex] = useState<boolean>(false);
  const [trace, setTrace] = useState<TraceSelection | null>(null);
  const windowRef = useRef<LogWindow | null>(null);
  const [selectedLevels, setSelectedLevels] = useState<string[]>([]);
  const [includeStackTraces, setIncludeStackTraces] = useState<boolean>(true);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchNotice, setSearchNotice] = useState<string | null>(null);
  const [searchHits, setSearchHits] = useState<AnchorCoordinate[]>([]);
  const [activeHitIdx, setActiveHitIdx] = useState<number>(0);
  const [searchScanning, setSearchScanning] = useState<boolean>(false);
  const [searchOutcome, setSearchOutcome] = useState<TextSearchCompleted | null>(null);
  const findNextIdRef = useRef<number>(0);
  const [resultsDrawerOpen, setResultsDrawerOpen] = useState<boolean>(false);
  // A find whose engine search was skipped in the reader view (see runSearchOrFilter).
  const engineFindDeferredRef = useRef(false);
  const [drawerCacheEpoch, setDrawerCacheEpoch] = useState<number>(0);
  const [searchHistory, setSearchHistory] = useState<SearchHistoryItem[]>(() =>
    loadSearchHistory(),
  );
  const [historyOpen, setHistoryOpen] = useState<boolean>(false);
  const [historyCycleIdx, setHistoryCycleIdx] = useState<number>(-1);

  const [includeChips, setIncludeChips] = useState<FilterChipItem[]>([]);
  const [excludeChips, setExcludeChips] = useState<FilterChipItem[]>([]);
  const [includeMode, setIncludeMode] = useState<FilterCombineMode>('all');
  const [filterStartIndex, setFilterStartIndex] = useState<number>(0);
  const [filteredLines, setFilteredLines] = useState<TextLineSlice[]>([]);
  // LOG-23 review: first filtered row index of the currently rendered window;
  // the DOM may still show the previous window while a scroll fetch is pending.
  const [filteredViewportStart, setFilteredViewportStart] = useState<number>(-1);
  const [filterSummary, setFilterSummary] = useState<TextFilterSummary | null>(null);
  // LOG-36: only the current applied filter may serve rows/status. The
  // previous snapshot remains visible (marked stale) while apply/viewport wait.
  const filterReadyRef = useRef(true);
  const runSearchOrFilterRef = useRef<(opts: RunSearchOrFilterOptions) => Promise<void>>(async () => {});
  const [filterUpdating, setFilterUpdating] = useState(false);
  // A recent window can be temporarily empty while the engine rebuilds it.
  // Keep the last committed viewport until we can replace rows and index together.
  const windowRefresh = useRef<{
    request: number; index: number; anchor: number | null;
  } | null>(null);
  const [evictedRequest, setEvictedRequest] = useState<number | null>(null);
  // LOG-15: snapshot of the conditions that produced the visible results.
  // While the inputs differ (debounce window), counts/highlights are stale
  // and must be labelled as the previous round, not the current query.
  const [committedSearch, setCommittedSearch] = useState<CommittedSearchSnapshot | null>(null);
  const [expandedContexts, setExpandedContexts] = useState<ExpandedContexts>({});
  const contextTotalsRef = useRef({ totalLines, indexingComplete });
  contextTotalsRef.current = { totalLines, indexingComplete };

  // Rotation/re-decoding and document switches invalidate physical positions.
  useLayoutEffect(() => {
    invalidateContexts();
    return () => {
      contextGenerationRef.current += 1;
      pendingContextRef.current.clear();
    };
  }, [docId, drawerCacheEpoch, invalidateContexts]);


  const [highlightRules, setHighlightRules] = useState<HighlightRule[]>([]);
  const [newHighlightInput, setNewHighlightInput] = useState<string>('');

  const isFilterActive = searchMode === 'filter' && Boolean(filterSummary?.active);
  const isFilterScanning = isFilterActive && Boolean(filterSummary?.scanning);

  function beginWindowRefresh(paused: boolean) {
    if (!filterReadyRef.current || !windowRef.current || !isFilterActive || !filteredLines.length) return false;
    windowRefresh.current = {
      request: activeFilterIdRef.current,
      index: paused ? filterStartIndex : 0,
      anchor: paused && filteredViewportStart === filterStartIndex ? filteredLines[0].line_number : null,
    };
    viewportSeqRef.current++;
    return true;
  }

  const cancelWindowAnchor = useCallback(() => {
    windowRefresh.current = null;
    setEvictedRequest(null);
  }, []);

  const latestFilteredStateRef = useRef({
    filteredLinesLen: 0,
    filterStartIndex: 0,
  });
  latestFilteredStateRef.current = {
    filteredLinesLen: filteredLines.length,
    filterStartIndex,
  };

  // The chunked Markdown reader's whole-document search runs in the engine;
  // its invalid-pattern rejection is presented through the same search error
  // as every other search path instead of a silent zero-hit count.
  const reportReaderSearchInvalid = useCallback(
    (invalid: boolean) => {
      if (invalid) {
        setSearchError(t('text_viewer.invalid_regex'));
      } else {
        setSearchError((prev) => (prev === t('text_viewer.invalid_regex') ? null : prev));
      }
    },
    [t],
  );

  // LOG-15: only a real INVALID_REGEX detail is reported as a bad pattern;
  // other engine failures keep their own localized reason instead of
  // masquerading as a regex error.
  const describeSearchError = useCallback(
    (err: unknown, traceFailed: boolean): string => {
      if (traceFailed) return t('text_viewer.trace_failed');
      const normalized = normalizeAppError(err);
      if (normalized.params.detail === 'INVALID_REGEX') {
        return t('text_viewer.invalid_regex');
      }
      return t(
        appErrorI18nKey(normalized),
        sanitizeErrorParamsForDisplay(normalized.params) as Record<string, unknown>,
      );
    },
    [t],
  );

  // LOG-10: filtered window cache, same epoch discipline as the source
  // viewport. Filter identity + rotation/encoding epoch form the epoch;
  // matched_lines is checked against the window's reported total so
  // progressive scanning and Tail appends always refetch.
  const filteredWindowCacheRef = useRef<WindowCache | null>(null);
  if (!filteredWindowCacheRef.current) filteredWindowCacheRef.current = new WindowCache();
  const lastFilteredStartRef = useRef<number>(0);
  const contentEpochRef = useRef('');
  contentEpochRef.current = `${docId}|${drawerCacheEpoch}|${fileSize}`;
  const findContentRef = useRef<string | null>(null);
  const lastContentRef = useRef<string | null>(null);
  const contentRevisionRef = useRef('');
  contentRevisionRef.current = `${docId}|${drawerCacheEpoch}`;
  // A find is a snapshot, unlike the engine's incremental live filter. Keep
  // its count visibly stale after a source change and reject all old events.
  useLayoutEffect(() => {
    const previous = lastContentRef.current;
    const current = contentEpochRef.current;
    lastContentRef.current = current;
    if (previous === null || previous === current) return;
    appliedViewportStartRef.current = null;
    invalidateContexts();
    sourceReturnRef.current = null;
    pendingRevealRef.current = null;
    pendingFilterAnchorRef.current = null;
    if (findNextIdRef.current > 0) void engineClient.requestCancel(findNextIdRef.current).catch(() => {});
    findNextIdRef.current = 0;
    if (findContentRef.current === previous) {
      const oldRequest = activeSearchIdRef.current;
      activeSearchIdRef.current = nextEngineRequestId();
      if (oldRequest > 0) void engineClient.requestCancel(oldRequest).catch(() => {});
      pendingHitBatchRef.current = [];
      if (hitFlushTimerRef.current !== null) {
        window.clearTimeout(hitFlushTimerRef.current);
        hitFlushTimerRef.current = null;
      }
      revealAnchorHitRef.current = false;
      setSearchScanning(false);
    }
    // Same-size replacements also change the physical epoch. Never retain
    // rendered rows or a pending filter apply from an older source.
    if (previous.slice(0, previous.lastIndexOf('|')) !== contentRevisionRef.current) {
      cancelWindowAnchor();
      setFilteredLines([]);
      setFilteredViewportStart(-1);
    }
  }, [docId, drawerCacheEpoch, fileSize, invalidateContexts, pendingRevealRef, cancelWindowAnchor]);
  const findContentStale = findContentRef.current !== null && findContentRef.current !== contentEpochRef.current;
  const matchedLinesRef = useRef<number>(0);
  matchedLinesRef.current = filterSummary?.matched_lines ?? 0;

  const loadFilteredViewport = useCallback(
    (idx: number, col: number) => {
      if (!filterReadyRef.current) return Promise.resolve();
      const refresh = windowRefresh.current;
      if (refresh && refresh.request === activeFilterIdRef.current) {
        if (refresh.index === idx) return Promise.resolve();
        // A new navigation supersedes a pending re-anchor.
        cancelWindowAnchor();
      }
      const targetDocId = docId;
      const rowsToFetch = fetchRowsRef.current;
      const filterRequest = activeFilterIdRef.current;
      const cache = filteredWindowCacheRef.current!;
      const content = contentEpochRef.current;
      const epoch = `${content}|${filterRequest}`;
      const current = () =>
        filterReadyRef.current && filterRequest === activeFilterIdRef.current && content === contentEpochRef.current;
      const scrollingUp = idx < lastFilteredStartRef.current;
      lastFilteredStartRef.current = idx;
      if (col === 0 && filterRequest > 0) {
        const cached = cache.slice(epoch, idx, rowsToFetch, matchedLinesRef.current);
        if (cached) {
          viewportSeqRef.current += 1;
          setFilteredLines(cached);
          setFilteredViewportStart(idx);
          const next = cache.nearEdge(epoch, idx, rowsToFetch, matchedLinesRef.current);
          if (!scrollingUp && next !== null && !viewportCoalescer.isInFlight()) {
            void viewportCoalescer.schedule(async () => {
              const resp = await engineClient.textReadFilteredViewport(
                targetDocId, next, windowFetchRows(rowsToFetch), 0, maxCols,
              );
              if (current()) cache.extend(epoch, next, resp.lines, resp.total_matched);
            });
          }
          return Promise.resolve();
        }
      }
      const windowRows = windowFetchRows(rowsToFetch);
      const windowStart =
        col === 0 && scrollingUp ? Math.max(0, idx - (windowRows - rowsToFetch)) : idx;
      return viewportCoalescer.schedule(async (seq) => {
        if (!current()) return;
        const ready = col === 0 && filterRequest > 0 &&
          cache.slice(epoch, idx, rowsToFetch, matchedLinesRef.current);
        if (ready) {
          setFilteredLines(ready);
          setFilteredViewportStart(idx);
          return;
        }
        const resp = await engineClient.textReadFilteredViewport(
          targetDocId,
          windowStart,
          col === 0 ? windowRows : rowsToFetch,
          col,
          maxCols,
        );
        if (seq !== viewportSeqRef.current || !current()) return;
        if (col === 0 && filterRequest > 0) {
          cache.store({
            epoch,
            start: windowStart,
            lines: resp.lines,
            total: resp.total_matched,
          });
          setFilteredLines(resp.lines.slice(idx - windowStart, idx - windowStart + rowsToFetch));
          setFilteredViewportStart(idx);
        } else {
          setFilteredLines(resp.lines.slice(0, rowsToFetch));
          setFilteredViewportStart(idx);
        }
        setFilterSummary((prev) => {
          if (!prev) return prev;
          const scanning = prev.scanning || Boolean(resp.scanning);
          const partial = resp.partial ?? prev.partial;
          if (
            prev.matched_lines === resp.total_matched &&
            prev.scanning === scanning &&
            prev.partial === partial
          ) {
            return prev;
          }
          return { ...prev, matched_lines: resp.total_matched, scanning, partial };
        });
        // LOG-16: stale filtered-viewport snapshots must not regress a
        // total that indexing completion / a tail poll already advanced.
        setInfo((prev) =>
          prev && resp.total_lines > prev.total_lines
            ? { ...prev, total_lines: resp.total_lines }
            : prev,
        );
      });
    },
    [docId, fetchRowsRef, maxCols, setInfo, viewportCoalescer, viewportSeqRef, cancelWindowAnchor],
  );


  // LOG-11: the shared anchor — current first visible source line. In filter
  // mode that is the first filtered row's source line, never the row index.
  const anchorNow = useCallback(
    () =>
      currentAnchorLine({
        isFilterActive,
        filteredFirstLine: filteredLines[0]?.line_number,
        startLine,
      }),
    [filteredLines, isFilterActive, startLine],
  );
  const anchorNowRef = useRef(anchorNow);
  anchorNowRef.current = anchorNow;

  // Resolve an anchor to a filtered row index via binary search over 1-row
  // viewport reads. The WindowCache epoch already changes with the filter
  // request id, so these probes can never serve a stale window.
  const resolveFilterAnchorIndex = useCallback(
    async (
      request: number,
      matchedLines: number,
      anchorLine: number,
      order: 'ascending' | 'descending',
      stillValid?: () => boolean,
    ): Promise<number | null> => {
      if (matchedLines <= 0) return 0;
      if (anchorLine <= 0 && order === 'ascending') return 0;
      return nearestFilterIndex(
        matchedLines,
        anchorLine,
        order,
        async (index) => {
          try {
            const resp = await engineClient.textReadFilteredViewport(docId, index, 1, 0, maxCols);
            return resp.lines[0]?.line_number ?? null;
          } catch {
            return null;
          }
        },
        () => request === activeFilterIdRef.current && (stillValid?.() ?? true),
      );
    },
    [docId, maxCols],
  );

  // Jump the active filter view to the row nearest a source line (histogram
  // bucket click, returning from source inspection). No condition change.
  const jumpFilterToAnchor = useCallback(
    async (anchorLine: number, exact = false) => {
      const request = activeFilterIdRef.current;
      const matched = matchedLinesRef.current;
      if (!filterReadyRef.current || request <= 0 || matched <= 0) return;
      const order = windowRef.current ? 'descending' : 'ascending';
      const index = await resolveFilterAnchorIndex(request, matched, anchorLine, order);
      if (index === null || request !== activeFilterIdRef.current || !filterReadyRef.current) return;
      if (exact) {
        try {
          const row = await engineClient.textReadFilteredViewport(docId, index, 1, 0, maxCols);
          if (request !== activeFilterIdRef.current || !filterReadyRef.current) return;
          if (row.lines[0]?.line_number !== anchorLine) {
            setSearchError(t('text_viewer.histogram_anchor_unavailable'));
            return;
          }
          setSearchError(null);
          setFocusedLine(row.lines[0]);
        } catch {
          if (request === activeFilterIdRef.current) setSearchError(t('text_viewer.histogram_anchor_unavailable'));
          return;
        }
      }
      needsScrollSyncRef.current = true;
      setFilterStartIndex(index);
      void loadFilteredViewport(index, 0);
    },
    [docId, maxCols, t, setFocusedLine, loadFilteredViewport, needsScrollSyncRef, resolveFilterAnchorIndex],
  );

  // LOG-11: reveal the hit nearest the anchor once streaming hits reach it
  // (or at completion, when every hit is before the anchor). Without this a
  // mode switch reset the index to 0 without jumping, and the first Enter
  // stepped 0 -> 1, skipping the first hit while the count showed 1/N.
  const maybeRevealAnchorHit = useCallback((force = false) => {
    if (!revealAnchorHitRef.current || findRevealedRef.current) return;
    const hits = searchHitsRef.current;
    if (hits.length === 0) return;
    const lines: number[] = [];
    const indexes: number[] = [];
    hits.forEach((hit, i) => {
      if (hit.kind === 'text_byte_range' && hit.line_hint != null) {
        lines.push(hit.line_hint);
        indexes.push(i);
      }
    });
    if (lines.length === 0) return;
    if (!force && lines[lines.length - 1] < findAnchorRef.current) return;
    const nearest = nearestHitIndex(lines, findAnchorRef.current);
    if (nearest < 0) return;
    findRevealedRef.current = true;
    revealHitRef.current(indexes[nearest]);
  }, []);

  const flushPendingHitBatch = useCallback(() => {
    if (hitFlushTimerRef.current !== null) {
      window.clearTimeout(hitFlushTimerRef.current);
      hitFlushTimerRef.current = null;
    }
    if (pendingHitBatchRef.current.length === 0) return;
    const chunk = pendingHitBatchRef.current;
    pendingHitBatchRef.current = [];
    searchHitsRef.current = [...searchHitsRef.current, ...chunk];
    setSearchHits(searchHitsRef.current);
    maybeRevealAnchorHit();
  }, [maybeRevealAnchorHit]);

  const enqueueSearchHitBatch = useCallback(
    (requestId: number, anchors: AnchorCoordinate[]) => {
      if (requestId !== activeSearchIdRef.current) return;
      pendingHitBatchRef.current.push(...anchors);
      if (!flushedFirstBatchRef.current) {
        flushedFirstBatchRef.current = true;
        flushPendingHitBatch();
        return;
      }
      if (hitFlushTimerRef.current === null) {
        hitFlushTimerRef.current = window.setTimeout(() => {
          flushPendingHitBatch();
        }, 50);
      }
    },
    [flushPendingHitBatch],
  );

  const handleSearchCompleted = useCallback(
    (requestId: number, payload: TextSearchCompleted) => {
      if (requestId !== activeSearchIdRef.current) return;
      setSearchOutcome(payload);
      if (payload.completed) {
        flushPendingHitBatch();
        maybeRevealAnchorHit(true);
        setSearchScanning(false);
      } else {
        setSearchScanning(true);
      }
    },
    [flushPendingHitBatch, maybeRevealAnchorHit],
  );

  useEffect(() => {
    return () => {
      if (hitFlushTimerRef.current !== null) {
        window.clearTimeout(hitFlushTimerRef.current);
      }
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current);
      }
      if (historyCommitTimerRef.current !== null) {
        window.clearTimeout(historyCommitTimerRef.current);
      }
    };
  }, []);

  // LOG-51: on a pure append the reverse result index moves, but a paused
  // reader's source row must not. Probe near the old index before binary search.
  const refreshRecentWindow = useCallback(async (
    refresh: NonNullable<typeof windowRefresh.current>,
    next: TextFilterSummary,
    current: () => boolean,
  ) => {
    const { request, anchor } = refresh;
    if (next.scanning && (anchor !== null || next.matched_lines <= refresh.index)) return;
    const valid = () => current() && refresh === windowRefresh.current &&
      latestFilteredStateRef.current.filterStartIndex === refresh.index;
    let index = Math.min(refresh.index, Math.max(0, next.matched_lines - 1));
    const count = fetchRowsRef.current;
    let rows: TextLineSlice[] = [];
    if (next.matched_lines) {
      const page = await engineClient.textReadFilteredViewport(docId, index, count + 16, 0, maxCols);
      if (!valid() || page.total_matched !== next.matched_lines || !page.lines.length ||
          (anchor !== null && page.scanning)) return;
      const offset = anchor === null ? 0 : page.lines.findIndex(row => row.line_number === anchor);
      if (offset >= 0 && (anchor === null || page.lines.length - offset >= count ||
          index + page.lines.length === next.matched_lines)) {
        index += offset;
        rows = page.lines.slice(offset, offset + count);
      } else if (anchor !== null) {
        const found = await resolveFilterAnchorIndex(request, next.matched_lines, anchor, 'descending', valid);
        if (!valid() || found === null) return;
        index = found;
        const target = await engineClient.textReadFilteredViewport(docId, index, count, 0, maxCols);
        if (!valid() || target.scanning || target.total_matched !== next.matched_lines || !target.lines.length) return;
        rows = target.lines;
      }
    }
    if (!valid()) return;
    if (anchor !== null && rows[0]?.line_number !== anchor && !next.partial && !next.truncated) {
      setEvictedRequest(request);
    }
    windowRefresh.current = null;
    if (index !== refresh.index) appliedViewportStartRef.current = index;
    if (index !== refresh.index || matchedLinesRef.current !== next.matched_lines) {
      needsScrollSyncRef.current = true;
    }
    setFilterStartIndex(index);
    setFilteredViewportStart(index);
    setFilteredLines(rows);
    setFilterSummary(next);
  }, [docId, fetchRowsRef, maxCols, needsScrollSyncRef, resolveFilterAnchorIndex]);

  // Poll progressive background filter scan and pull first screen if Stage 1 had sparse matches
  useEffect(() => {
    if (!isFilterScanning || filterUpdating) return;
    let cancelled = false;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (inFlight || !filterReadyRef.current) return;
      inFlight = true;
      const request = activeFilterIdRef.current;
      const content = contentEpochRef.current;
      void engineClient
        .textFilterStatus(docId)
        .then((next) => {
          const current = () => !cancelled && filterReadyRef.current && request === activeFilterIdRef.current &&
            content === contentEpochRef.current;
          if (!current() || !next.active) return;
          const refresh = windowRefresh.current;
          if (refresh?.request === request) return refreshRecentWindow(refresh, next, current);
          matchedLinesRef.current = next.matched_lines;
          setFilterSummary(next);
          // LOG-11: the anchor could not be resolved inside the partial
          // first-stage results; once scanning completes, land on it if the
          // reader has not scrolled away in the meantime.
          const pendingAnchor = pendingFilterAnchorRef.current;
          if (pendingAnchor && pendingAnchor.request === request && !next.scanning) {
            pendingFilterAnchorRef.current = null;
            if (latestFilteredStateRef.current.filterStartIndex === pendingAnchor.startIndex) {
              void resolveFilterAnchorIndex(
                request,
                next.matched_lines,
                pendingAnchor.anchorLine,
                pendingAnchor.order,
              ).then((index) => {
                if (index === null || request !== activeFilterIdRef.current ||
                    content !== contentEpochRef.current) return;
                if (latestFilteredStateRef.current.filterStartIndex !== pendingAnchor.startIndex) return;
                needsScrollSyncRef.current = true;
                setFilterStartIndex(index);
                void loadFilteredViewport(index, 0);
              });
            }
          }
          const { filteredLinesLen, filterStartIndex: curStart } = latestFilteredStateRef.current;
          if (
            filteredLinesLen < visibleRowsRef.current + overscanRows &&
            next.matched_lines > curStart + filteredLinesLen
          ) {
            void loadFilteredViewport(curStart, 0);
          }
        })
        .catch(() => {
          if (!cancelled && request === activeFilterIdRef.current && content === contentEpochRef.current) {
            setFilterSummary((prev) => prev && { ...prev, partial: true });
          }
        })
        .finally(() => { inFlight = false; });
    }, 150);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isFilterScanning, filterUpdating, docId, loadFilteredViewport, needsScrollSyncRef, overscanRows,
    resolveFilterAnchorIndex, visibleRowsRef, refreshRecentWindow]);

  const cancelPendingSearchTimers = useCallback(() => {
    if (searchDebounceRef.current !== null) {
      window.clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    if (historyCommitTimerRef.current !== null) {
      window.clearTimeout(historyCommitTimerRef.current);
      historyCommitTimerRef.current = null;
    }
  }, []);

  const commitHistoryEntry = useCallback(
    (
      entry: {
        mode: 'find' | 'filter';
        query: string;
        exclude: string;
        includeTerms?: FilterChipItem[];
        excludeTerms?: FilterChipItem[];
        combineMode?: FilterCombineMode;
        caseSens: boolean;
        regex: boolean;
        levels: string[];
      },
      forcePinned?: boolean,
    ) => {
      const incTerms = (entry.includeTerms ?? [])
        .filter((c) => c.enabled && c.term.trim().length > 0)
        .map((c) => c.term.trim());
      const excTerms = (entry.excludeTerms ?? [])
        .filter((c) => c.enabled && c.term.trim().length > 0)
        .map((c) => c.term.trim());
      const fieldTerms = [...(entry.includeTerms ?? []), ...(entry.excludeTerms ?? [])]
        .filter((c) => c.enabled && c.field).map((c) => c.term);
      setSearchHistory((prev) => {
        const next = recordSearchHistory(prev, {
          query: entry.query,
          fieldTerms,
          exclude: entry.exclude,
          ...(incTerms.length > 0 ? { includeTerms: incTerms } : {}),
          ...(excTerms.length > 0 ? { excludeTerms: excTerms } : {}),
          ...(entry.combineMode === 'any' ? { includeMode: 'any' } : {}),
          mode: entry.mode,
          caseSensitive: entry.caseSens,
          useRegex: entry.regex,
          levels: entry.levels,
          ...(forcePinned !== undefined ? { forcePinned } : {}),
        });
        saveSearchHistory(next);
        return next;
      });
    },
    [],
  );

  const scheduleHistoryCommit = useCallback(
    (entry: {
      mode: 'find' | 'filter';
      query: string;
      exclude: string;
      includeTerms?: FilterChipItem[];
      excludeTerms?: FilterChipItem[];
      combineMode?: FilterCombineMode;
      caseSens: boolean;
      regex: boolean;
      levels: string[];
    }) => {
      if (historyCommitTimerRef.current !== null) {
        window.clearTimeout(historyCommitTimerRef.current);
        historyCommitTimerRef.current = null;
      }
      const hasChips =
        (entry.includeTerms ?? []).some((c) => c.enabled && c.term.trim().length > 0) ||
        (entry.excludeTerms ?? []).some((c) => c.enabled && c.term.trim().length > 0);
      if (!entry.query.trim() && !entry.exclude.trim() && entry.levels.length === 0 && !hasChips) {
        return;
      }
      historyCommitTimerRef.current = window.setTimeout(() => {
        historyCommitTimerRef.current = null;
        commitHistoryEntry(entry);
      }, 1200);
    },
    [commitHistoryEntry],
  );

  const resetBackendFilterIfActive = useCallback(
    (wasActive: boolean) => {
      sourceReturnRef.current = null;
      if (activeFilterIdRef.current > 0) {
        void engineClient.requestCancel(activeFilterIdRef.current);
      }
      const nextFilterId = nextEngineRequestId();
      activeFilterIdRef.current = nextFilterId;
      const needsReset = wasActive || !filterReadyRef.current;
      filterReadyRef.current = true;
      setFilterUpdating(false);
      if (needsReset) {
        void engineClient
          .textFilterApply(
            docId,
            {
              include: '',
              exclude: '',
              case_sensitive: false,
              use_regex: false,
              levels: [],
            },
            nextFilterId,
          )
          .catch(() => {});
      }
    },
    [docId],
  );

  const clearFilterViewState = useCallback(() => {
    pendingFilterAnchorRef.current = null;
    setTrace(null);
    windowRef.current = null;
    resetBackendFilterIfActive(Boolean(filterSummary?.active));
    setFilterSummary(null);
    setFilteredLines([]);
    setFilteredViewportStart(-1);
    invalidateContexts();
    needsScrollSyncRef.current = true;
  }, [filterSummary?.active, invalidateContexts, needsScrollSyncRef, resetBackendFilterIfActive]);

  const handleClearAllFilters = useCallback(() => {
    // LOG-16: clear-all keeps the LOG-11 anchor — capture the first
    // visible source line before the filtered rows are dropped, and land
    // back on it in the source view instead of returning to the top.
    const anchorLine = filterSummary?.active ? filteredLines[0]?.line_number : undefined;
    setTrace(null);
    windowRef.current = null;
    cancelPendingSearchTimers();
    // LOG-12: always rotate, even from the initial 0, so a late batch
    // carrying the old id can never match again.
    if (activeSearchIdRef.current > 0) {
      void engineClient.requestCancel(activeSearchIdRef.current);
    }
    activeSearchIdRef.current = nextEngineRequestId();
    pendingHitBatchRef.current = [];
    flushedFirstBatchRef.current = false;
    pendingFilterAnchorRef.current = null;
    findRevealedRef.current = false;
    revealAnchorHitRef.current = false;
    searchHitsRef.current = [];
    if (hitFlushTimerRef.current !== null) {
      window.clearTimeout(hitFlushTimerRef.current);
      hitFlushTimerRef.current = null;
    }
    resetBackendFilterIfActive(Boolean(filterSummary?.active));
    setSearchScanning(false);
    setSearchOutcome(null);
    setSearchHits([]);
    setActiveHitIdx(0);
    setSearchQuery('');
    setExcludeQuery('');
    setIncludeChips([]);
    setExcludeChips([]);
    setIncludeMode('all');
    setSelectedLevels([]);
    actionsRef.current.clearTimelineSelection();
    setFilterSummary(null);
    findContentRef.current = null;
    setCommittedSearch(null);
    setFilteredLines([]);
    setFilteredViewportStart(-1);
    invalidateContexts();
    setSearchError(null);
    setHistoryCycleIdx(-1);
    needsScrollSyncRef.current = true;
    if (anchorLine != null && anchorLine !== startLine) {
      actionsRef.current.jumpToLine(anchorLine);
    }
  }, [
    actionsRef,
    cancelPendingSearchTimers,
    filterSummary?.active,
    filteredLines,
    invalidateContexts,
    needsScrollSyncRef,
    resetBackendFilterIfActive,
    startLine,
  ]);

  const closeSearchBarAndReset = useCallback(() => {
    handleClearAllFilters();
    setSearchOpen(false);
    setHistoryOpen(false);
    setResultsDrawerOpen(false);
    setSearchMode('find');
  }, [handleClearAllFilters]);

  const runSearchOrFilter = useCallback(
    async (opts: RunSearchOrFilterOptions) => {
      // LOG-11: capture the anchor before anything can move the viewport.
      const anchorLine = opts.anchorLine ?? anchorNowRef.current();
      setCommittedSearch({
        mode: opts.mode,
        query: opts.query,
        exclude: opts.exclude,
        caseSens: opts.caseSens,
        regex: opts.regex,
        levels: [...opts.levels],
        includeTerms: (opts.includeTerms ?? includeChips)
          .filter((c) => c.enabled && c.term.trim().length > 0)
          .map((c) => c.term.trim()),
        excludeTerms: (opts.excludeTerms ?? excludeChips)
          .filter((c) => c.enabled && c.term.trim().length > 0)
          .map((c) => c.term.trim()),
        combineMode: opts.combineMode ?? includeMode,
      });
      setTrace(opts.trace ?? null);
      const action = opts.readingAction ?? progress.reserve();
      if (sourceReturnRef.current) {
        sourceReturnRef.current = null;
        if (opts.mode === 'find') clearFilterViewState();
      }
      setSearchError(null);
      if (!opts.recoveredAfterRotation) setSearchNotice(null);
      if (opts.mode === 'find') {
        // LOG-12: reserve the id before awaiting cancellation, mirroring the
        // filter branch. Previously a slower cancel acknowledgement let an
        // older query allocate a larger id afterwards and win over the
        // newer conditions.
        findContentRef.current = contentEpochRef.current;
        const previousSearch = activeSearchIdRef.current;
        const nextId = nextEngineRequestId();
        activeSearchIdRef.current = nextId;
        pendingHitBatchRef.current = [];
        flushedFirstBatchRef.current = false;
        if (hitFlushTimerRef.current !== null) {
          window.clearTimeout(hitFlushTimerRef.current);
          hitFlushTimerRef.current = null;
        }
        setSearchHits([]);
        searchHitsRef.current = [];
        setSearchOutcome(null);
        setActiveHitIdx(0);
        findAnchorRef.current = anchorLine;
        findRevealedRef.current = false;
        revealAnchorHitRef.current = Boolean(opts.revealAnchorHit);
        if (previousSearch > 0) {
          await engineClient.requestCancel(previousSearch).catch(() => {});
        }
        if (nextId !== activeSearchIdRef.current) return;
        const activeIncludeTerms = (opts.includeTerms ?? includeChips)
          .filter((c) => c.enabled && c.term.trim().length > 0)
          .map((c) => c.term.trim());
        const activeExcludeTerms = (opts.excludeTerms ?? excludeChips)
          .filter((c) => c.enabled && c.term.trim().length > 0)
          .map((c) => c.term.trim());
        const effectiveCombineMode = opts.combineMode ?? includeMode;
        if (!opts.query.trim() && activeIncludeTerms.length === 0) {
          engineFindDeferredRef.current = false;
          setSearchScanning(false);
          // LOG-21 (P1-11): switching to find with an empty query has no
          // hit to reveal, but the reader still sits on the filter anchor
          // — land the source view on it instead of wherever startLine
          // was left before filtering.
          if (opts.revealAnchorHit && anchorLine !== startLine) {
            actionsRef.current.jumpToLine(anchorLine);
          }
          return;
        }
        // The reader counts and highlights hits in its own page. The engine's line hits only
        // feed the results drawer and the source view, so they are fetched once one of those
        // shows them (see the effect below), not on every keystroke.
        if (viewMode === 'markdown' && !resultsDrawerOpen) {
          engineFindDeferredRef.current = true;
          setSearchScanning(false);
          if (opts.regex && !isValidReaderRegex(opts.query)) {
            setSearchError(t('text_viewer.invalid_regex'));
            return;
          }
          if (opts.commitHistoryMode === 'immediate') {
            commitHistoryEntry(opts);
          } else if (opts.commitHistoryMode === 'dwell') {
            scheduleHistoryCommit(opts);
          }
          return;
        }
        engineFindDeferredRef.current = false;
        setSearchScanning(true);
        try {
          const hasMultiOptions =
            activeIncludeTerms.length > 0 ||
            activeExcludeTerms.length > 0 ||
            effectiveCombineMode === 'any';
          if (hasMultiOptions) {
            await engineClient.textSearch(
              docId,
              opts.query,
              opts.caseSens,
              nextId,
              opts.regex,
              opts.exclude,
              {
                includeTerms: activeIncludeTerms,
                excludeTerms: activeExcludeTerms,
                includeMode: effectiveCombineMode,
              },
            );
          } else {
            await engineClient.textSearch(
              docId,
              opts.query,
              opts.caseSens,
              nextId,
              opts.regex,
              opts.exclude,
            );
          }
          if (nextId === activeSearchIdRef.current) {
            if (action) progress.accept(action);
            // The ack only means the job started; scanning ends on the
            // search_completed event (truncated/partial/scanned totals).
            if (opts.commitHistoryMode === 'immediate') {
              commitHistoryEntry(opts);
            } else if (opts.commitHistoryMode === 'dwell') {
              scheduleHistoryCommit(opts);
            }
          }
        } catch (err) {
          if (nextId === activeSearchIdRef.current) {
            flushPendingHitBatch();
            setSearchScanning(false);
            setSearchError(describeSearchError(err, false));
          }
        }
        return;
      }

      findContentRef.current = null;
      // Reserve before awaiting cancellation. A slower acknowledgement must
      // not allow an older set of conditions to replace the latest request.
      const previousSearch = activeSearchIdRef.current;
      const previousFilter = activeFilterIdRef.current;
      activeSearchIdRef.current = nextEngineRequestId();
      const nextFilterId = nextEngineRequestId();
      const applyContent = contentEpochRef.current;
      const applyRevision = contentRevisionRef.current;
      let recoveryScheduled = false;
      const isApplyCurrent = () => {
        if (nextFilterId !== activeFilterIdRef.current) return false;
        // An append does not change the active filter's query ownership.
        // Rotation/truncation does; the old source coordinates are invalid.
        if (applyRevision === contentRevisionRef.current) return true;
        // LOG-49: drop the old coordinates but keep the filter intent —
        // re-apply the same conditions against the new content (bounded),
        // instead of leaving the unfiltered file under a stale marker.
        if ((opts.recoveryAttempt ?? 0) < 3 && !recoveryScheduled) {
          recoveryScheduled = true;
          window.setTimeout(() => {
            if (nextFilterId !== activeFilterIdRef.current) return;
            void runSearchOrFilterRef.current({
              ...opts,
              anchorLine: 0,
              initialFilterStartIndex: undefined,
              restoredContexts: undefined,
              recoveryAttempt: (opts.recoveryAttempt ?? 0) + 1,
              recoveredAfterRotation: true,
            });
          }, 0);
        } else {
          setFilterUpdating(false);
          setSearchError(t('text_viewer.results_stale'));
        }
        return false;
      };
      activeFilterIdRef.current = nextFilterId;
      appliedViewportStartRef.current = null;
      windowRefresh.current = null;
      filterReadyRef.current = false;
      setFilterUpdating(true);
      pendingFilterAnchorRef.current = null;
      flushedFirstBatchRef.current = false;
      setSearchScanning(false);
      setSearchOutcome(null);
      if (previousSearch > 0) await engineClient.requestCancel(previousSearch).catch(() => {});
      if (previousFilter > 0) await engineClient.requestCancel(previousFilter).catch(() => {});
      if (!isApplyCurrent()) return;
      // LOG-21: a round-trip restore re-applies its expanded contexts
      // instead of clearing them with the condition change.
      if (opts.restoredContexts && applyContent === contentEpochRef.current) restoreContexts(opts.restoredContexts);
      else invalidateContexts();
      const effectiveRange =
        opts.timeRange !== undefined ? opts.timeRange : actionsRef.current.getSelectedTimeRange();
      const effectiveKeepStacks = opts.keepStacks ?? includeStackTraces;
      const activeIncludeTerms = (opts.includeTerms ?? includeChips)
        .filter((c) => c.enabled && c.term.trim().length > 0)
        .map((c) => c.term.trim());
      const activeExcludeTerms = (opts.excludeTerms ?? excludeChips)
        .filter((c) => c.enabled && c.term.trim().length > 0)
        .map((c) => c.term.trim());
      const effectiveCombineMode = opts.combineMode ?? includeMode;
      const fieldTerms = [...(opts.includeTerms ?? includeChips), ...(opts.excludeTerms ?? excludeChips)]
        .filter((c) => c.enabled && c.field).map((c) => c.term);
      const scope = windowRef.current;
      const filterPayload: TextFilterQuery = {
        ...(opts.trace ? { correlation: [opts.trace.key, opts.trace.value] as [string, string] } : {}),
        // LOG-21: reverse (log window) attaches stacks under the same
        // includeStackTraces switch as forward filtering — no forced off.
        ...(scope ? { newest_first: true } : {}),
        ...(scope?.level ? { last_only: true } : {}),
        ...(scope?.lines ? { recent_lines: scope.lines } : {}),
        ...(scope?.minutes || scope?.durationMs
          ? { recent_ms: scope.durationMs ?? scope.minutes! * 60_000 } : {}),
        ...(scope?.matches ? { last_matches: scope.matches } : {}),
        ...(scope?.startMs !== undefined && scope?.endMs !== undefined
          ? { window_start_ts_ms: scope.startMs, window_end_ts_ms: scope.endMs } : {}),
        ...(fieldTerms.length ? { field_terms: fieldTerms } : {}),
        include: opts.query,
        exclude: opts.exclude,
        ...(activeIncludeTerms.length > 0 ? { include_terms: activeIncludeTerms } : {}),
        ...(activeExcludeTerms.length > 0 ? { exclude_terms: activeExcludeTerms } : {}),
        ...(effectiveCombineMode === 'any' ? { include_mode: 'any' } : {}),
        case_sensitive: opts.caseSens,
        use_regex: opts.regex,
        levels: opts.levels,
        ...(!effectiveKeepStacks ? { include_stack_traces: false } : {}),
        ...(effectiveRange
          ? {
              start_ts_ms: effectiveRange.startMs,
              end_ts_ms: effectiveRange.endMs,
            }
          : {}),
      };
      try {
        const summary = await engineClient.textFilterApply(docId, filterPayload, nextFilterId);
        if (!isApplyCurrent()) return;
        // LOG-11: an explicit start index wins (restore); otherwise land on
        // the row nearest the anchor instead of resetting to the top.
        const order = scope ? 'descending' : 'ascending';
        let targetFilterStart: number;
        if (opts.initialFilterStartIndex !== undefined) {
          targetFilterStart =
            summary.matched_lines > 0
              ? Math.min(
                  Math.max(0, opts.initialFilterStartIndex),
                  Math.max(0, summary.matched_lines - 1),
                )
              : 0;
          pendingFilterAnchorRef.current = null;
        } else if (summary.matched_lines > 0 && anchorLine > 0) {
          const resolved = await resolveFilterAnchorIndex(
            nextFilterId,
            summary.matched_lines,
            anchorLine,
            order,
          );
          if (!isApplyCurrent()) return;
          targetFilterStart = resolved ?? 0;
          // Partial first-stage results may not reach the anchor yet; the
          // scan poll re-resolves once scanning completes.
          pendingFilterAnchorRef.current = summary.scanning
            ? { request: nextFilterId, anchorLine, order, startIndex: targetFilterStart }
            : null;
        } else {
          targetFilterStart = 0;
          pendingFilterAnchorRef.current = summary.scanning && anchorLine > 0
            ? { request: nextFilterId, anchorLine, order, startIndex: 0 }
            : null;
        }
        if (summary.active) {
          ++viewportSeqRef.current;
          const vp = await engineClient.textReadFilteredViewport(
            docId,
            targetFilterStart,
            visibleRowsRef.current + overscanRows,
            0,
            maxCols,
          );
          if (!isApplyCurrent()) return;
          if (action) progress.accept(action);
          // The engine may have extended/reconciled the live query while the
          // first page was in flight. Do not publish stale rows under the new
          // source version; allow the normal current-content viewport/status
          // readers to converge without repeatedly applying the full query.
          if (applyContent === contentEpochRef.current) {
            // Finishing an apply also triggers the viewport effect at an unchanged index.
            appliedViewportStartRef.current = targetFilterStart;
            setFilteredLines(vp.lines);
            setFilteredViewportStart(targetFilterStart);
          } else {
            setFilteredLines([]);
            setFilteredViewportStart(-1);
            if (scope) targetFilterStart = 0;
          }
          if (opts.commitHistoryMode === 'immediate') {
            commitHistoryEntry(opts);
          } else if (opts.commitHistoryMode === 'dwell') {
            scheduleHistoryCommit(opts);
          }
        } else {
          if (action) progress.accept(action);
          setFilteredLines([]);
          setFilteredViewportStart(-1);
        }
        // Publish the new rows, summary and anchor together.
        filterReadyRef.current = true;
        setFilterSummary(applyContent !== contentEpochRef.current && summary.active
          ? { ...summary, scanning: true } : summary);
        setFilterStartIndex(targetFilterStart);
        needsScrollSyncRef.current = true;
        setFilterUpdating(false);
        if (opts.recoveredAfterRotation) {
          setSearchNotice(t('text_viewer.filter_recovered_after_rotation'));
        }
      } catch (err) {
        if (activeFilterIdRef.current === nextFilterId && !isApplyCurrent()) {
          // Rotation raced the apply; recovery is already scheduled.
        } else if (activeFilterIdRef.current === nextFilterId) {
          setFilterUpdating(false);
          setSearchError(describeSearchError(err, Boolean(opts.trace)));
        }
      }
    },
    [
      actionsRef,
      clearFilterViewState,
      commitHistoryEntry,
      invalidateContexts,
      docId,
      excludeChips,
      flushPendingHitBatch,
      includeChips,
      includeMode,
      includeStackTraces,
      maxCols,
      progress,
      needsScrollSyncRef,
      overscanRows,
      resolveFilterAnchorIndex,
      restoreContexts,
      resultsDrawerOpen,
      scheduleHistoryCommit,
      describeSearchError,
      startLine,
      t,
      viewMode,
      visibleRowsRef,
    ],
  );
  function startTrace(selection: TraceSelection) {
    cancelPendingSearchTimers();
    windowRef.current = null;
    setSearchOpen(false);
    setResultsDrawerOpen(false);
    setSearchMode('filter');
    setViewMode('source');
    setFilterSummary(null);
    setFilteredLines([]);
    setFilteredViewportStart(-1);
    setFilterStartIndex(0);
    setSearchQuery('');
    setExcludeQuery('');
    setCaseSensitive(true);
    setUseRegex(false);
    setIncludeMode('all');
    setSelectedLevels([]);
    setIncludeChips([]);
    setExcludeChips([]);
    actionsRef.current.clearTimelineSelection();
    void runSearchOrFilter({
      trace: selection, mode: 'filter', query: '', exclude: '', caseSens: true, regex: false,
      anchorLine: selection.sourceLine,
      levels: [], includeTerms: [], excludeTerms: [], combineMode: 'all', timeRange: null,
      // LOG-21: trace attaches stacks under the user's switch, like filter.
      keepStacks: includeStackTraces, commitHistoryMode: 'none',
    });
  }

  function applyLogWindow(scope: LogWindow | null, restoreBase?: SearchRoundTripSnapshot) {
    cancelPendingSearchTimers();
    const fullFile = scope?.scope === 'file';
    const base = restoreBase?.params;
    const query = fullFile ? '' : base?.searchQuery ?? searchQuery;
    const excluded = fullFile ? '' : base?.excludeQuery ?? excludeQuery;
    const includes = fullFile ? [] : base?.includeChips ?? includeChips;
    const excludes = fullFile ? [] : base?.excludeChips ?? excludeChips;
    const levels = scope?.level ? [scope.level] : fullFile ? [] : base?.selectedLevels ?? selectedLevels;
    const mode = fullFile ? 'all' : base?.includeMode ?? includeMode;
    const caseSens = fullFile ? false : base?.caseSensitive ?? caseSensitive;
    const regex = fullFile ? false : base?.useRegex ?? useRegex;
    const activeTrace = fullFile ? undefined : restoreBase ? restoreBase.trace ?? undefined : trace ?? undefined;
    setSelectedLevels(levels);
    if (fullFile || base) {
      setSearchQuery(query);
      setExcludeQuery(excluded);
      setIncludeChips(includes);
      setExcludeChips(excludes);
      setIncludeMode(mode);
      setCaseSensitive(caseSens);
      setUseRegex(regex);
      if (base) setIncludeStackTraces(base.includeStackTraces);
      if (fullFile) actionsRef.current.clearTimelineSelection();
    }
    windowRef.current = scope;
    setSearchOpen(true);
    setSearchMode('filter');
    setViewMode('source');
    setFilterStartIndex(0);
    needsScrollSyncRef.current = true;
    void runSearchOrFilter({
      mode: 'filter', query, exclude: excluded,
      caseSens, regex, levels,
      includeTerms: includes, excludeTerms: excludes,
      combineMode: mode,
      keepStacks: base?.includeStackTraces ?? includeStackTraces,
      ...(activeTrace ? { trace: activeTrace } : {}),
      ...(scope ? { initialFilterStartIndex: 0 } : {}),
      ...(fullFile ? { timeRange: null } : base ? { timeRange: base.timeRange } : {}),
      commitHistoryMode: 'none',
    });
  }

  runSearchOrFilterRef.current = runSearchOrFilter;

  // A find deferred in the reader (see runSearchOrFilter) runs once the results drawer opens or
  // the view switches to one that shows the engine's hits.
  useEffect(() => {
    if (!engineFindDeferredRef.current || searchMode !== 'find') return;
    if (viewMode === 'markdown' && !resultsDrawerOpen) return;
    void runSearchOrFilterRef.current({
      readingAction: 0,
      mode: 'find',
      query: searchQuery,
      exclude: excludeQuery,
      caseSens: caseSensitive,
      regex: useRegex,
      levels: selectedLevels,
    });
    // Changes of the query search on their own; only the view and the drawer matter here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode, resultsDrawerOpen, searchMode]);

  const scheduleDebouncedSearch = useCallback(
    (opts: {
      mode: 'find' | 'filter';
      query: string;
      exclude: string;
      caseSens: boolean;
      regex: boolean;
      levels: string[];
    }) => {
      cancelPendingSearchTimers();
      const readingAction = progress.reserve();
      searchDebounceRef.current = window.setTimeout(() => {
        searchDebounceRef.current = null;
        void runSearchOrFilterRef.current({
          ...opts,
          readingAction,
          commitHistoryMode: 'dwell',
        });
      }, 180);
    },
    [cancelPendingSearchTimers, progress],
  );

  const upsertChipList = useCallback(
    (existing: FilterChipItem[], termsToAdd: string[], fields: string[] = []): FilterChipItem[] => {
      const next = existing.map((c) => ({ ...c }));
      for (const raw of termsToAdd) {
        const clean = raw.trim();
        if (!clean) continue;
        const found = next.find((c) => c.term === clean);
        if (found) {
          found.enabled = true;
          if (fields.includes(clean)) found.field = true;
        } else {
          next.push({
            id: `fc-${filterChipSeqRef.current++}`,
            term: clean,
            ...(fields.includes(clean) ? { field: true } : {}),
            enabled: true,
          });
        }
      }
      return next;
    },
    [],
  );

  const jumpAndRevealSearchLine = useCallback(
    (
      lineNum: number,
      target?: { occurrenceIndex?: number; startByte?: number; endByte?: number },
    ) => {
      if (viewMode !== 'source') {
        needsScrollSyncRef.current = true;
      }
      setViewMode('source');
      pendingRevealRef.current = {
        lineNumber: lineNum,
        ...(target?.occurrenceIndex !== undefined ? { occurrenceIndex: target.occurrenceIndex } : {}),
        ...(target?.startByte !== undefined ? { startByte: target.startByte } : {}),
        ...(target?.endByte !== undefined ? { endByte: target.endByte } : {}),
      };
      setFocusedLine({
        line_number: lineNum,
        byte_offset: target?.startByte ?? 0,
        text: '',
        truncated: false,
        total_line_bytes: 0,
      });
      actionsRef.current.jumpToLine(lineNum);
    },
    [actionsRef, needsScrollSyncRef, pendingRevealRef, setFocusedLine, setViewMode, viewMode],
  );

  revealHitRef.current = (index: number) => {
    const hit = searchHitsRef.current[index];
    if (!hit || hit.kind !== 'text_byte_range' || hit.line_hint == null) return;
    setActiveHitIdx(index);
    let occ = 0;
    for (let i = 0; i < index; i += 1) {
      const prev = searchHitsRef.current[i];
      if (prev.kind === 'text_byte_range' && prev.line_hint === hit.line_hint) occ += 1;
    }
    jumpAndRevealSearchLine(hit.line_hint, {
      occurrenceIndex: occ,
      startByte: hit.start_byte,
      endByte: hit.end_byte,
    });
  };

  const stepSearchHit = useCallback(
    (delta: number) => {
      if (viewMode === 'markdown' && searchMode === 'find') {
        if (actionsRef.current.getMarkdownHitCount() === 0) return;
        actionsRef.current.stepMarkdownHit(delta);
        return;
      }
      if (findContentRef.current !== null && findContentRef.current !== contentEpochRef.current) {
        // Enter / next / previous is the explicit refresh action; do not
        // start an expensive full scan on every live append.
        void runSearchOrFilterRef.current({
          mode: 'find', query: searchQuery, exclude: excludeQuery,
          caseSens: caseSensitive, regex: useRegex, levels: selectedLevels,
          revealAnchorHit: true, commitHistoryMode: 'none',
        });
        return;
      }
      if (searchHits.length === 0) return;
      if (!findRevealedRef.current) {
        // First step lands on the hit nearest the anchor instead of
        // skipping past it (previously 0 -> 1 with the count showing 1/N).
        const lines: number[] = [];
        const indexes: number[] = [];
        searchHits.forEach((hit, i) => {
          if (hit.kind === 'text_byte_range' && hit.line_hint != null) {
            lines.push(hit.line_hint);
            indexes.push(i);
          }
        });
        if (lines.length > 0) {
          let nearest = nearestHitIndex(lines, findAnchorRef.current);
          if (delta < 0 && lines[nearest] > findAnchorRef.current) {
            nearest = (nearest - 1 + lines.length) % lines.length;
          }
          findRevealedRef.current = true;
          revealHitRef.current(indexes[nearest]);
          return;
        }
      }
      const nextIdx = (activeHitIdx + delta + searchHits.length) % searchHits.length;
      setActiveHitIdx(nextIdx);
      const hit = searchHits[nextIdx];
      if (hit.kind === 'text_byte_range' && hit.line_hint != null) {
        let occ = 0;
        for (let i = 0; i < nextIdx; i += 1) {
          const prev = searchHits[i];
          if (prev.kind === 'text_byte_range' && prev.line_hint === hit.line_hint) {
            occ += 1;
          }
        }
        jumpAndRevealSearchLine(hit.line_hint, {
          occurrenceIndex: occ,
          startByte: hit.start_byte,
          endByte: hit.end_byte,
        });
      }
    },
    [actionsRef, activeHitIdx, jumpAndRevealSearchLine, searchHits, searchMode, searchQuery, excludeQuery, caseSensitive, useRegex, selectedLevels, viewMode],
  );

  const handleApplyPreset = useCallback(
    (preset: SearchPreset) => {
      cancelPendingSearchTimers();
      setSearchOpen(true);
      setSearchMode('filter');
      setSearchQuery(preset.query);
      setExcludeQuery(preset.exclude);
      setIncludeChips([]);
      setExcludeChips([]);
      setIncludeMode('all');
      setCaseSensitive(preset.caseSensitive);
      setUseRegex(preset.useRegex);
      setSelectedLevels(preset.levels);
      setHistoryOpen(false);
      searchInputRef.current?.focus();
      setHistoryCycleIdx(-1);
      if (viewMode !== 'source') {
        needsScrollSyncRef.current = true;
        setViewMode('source');
      }
      void runSearchOrFilter({
        mode: 'filter',
        query: preset.query,
        exclude: preset.exclude,
        includeTerms: [],
        excludeTerms: [],
        combineMode: 'all',
        caseSens: preset.caseSensitive,
        regex: preset.useRegex,
        levels: preset.levels,
        commitHistoryMode: 'immediate',
      });
    },
    [cancelPendingSearchTimers, needsScrollSyncRef, runSearchOrFilter, setViewMode, viewMode],
  );

  const handleApplyHistoryItem = useCallback(
    (item: SearchHistoryItem) => {
      cancelPendingSearchTimers();
      const restoredInc = upsertChipList([], item.includeTerms ?? [], item.fieldTerms);
      const restoredExc = upsertChipList([], item.excludeTerms ?? [], item.fieldTerms);
      const restoredCombine: FilterCombineMode = item.includeMode === 'any' ? 'any' : 'all';
      setSearchOpen(true);
      setSearchMode(item.mode);
      setSearchQuery(item.query);
      setExcludeQuery(item.exclude);
      setIncludeChips(restoredInc);
      setExcludeChips(restoredExc);
      setIncludeMode(restoredCombine);
      setCaseSensitive(item.caseSensitive);
      setUseRegex(item.useRegex);
      setSelectedLevels(item.levels);
      setHistoryOpen(false);
      searchInputRef.current?.focus();
      if (item.mode === 'filter' && viewMode !== 'source') {
        needsScrollSyncRef.current = true;
        setViewMode('source');
      }
      void runSearchOrFilter({
        mode: item.mode,
        query: item.query,
        exclude: item.exclude,
        includeTerms: restoredInc,
        excludeTerms: restoredExc,
        combineMode: restoredCombine,
        caseSens: item.caseSensitive,
        regex: item.useRegex,
        levels: item.levels,
        commitHistoryMode: 'immediate',
      });
    },
    [
      cancelPendingSearchTimers,
      needsScrollSyncRef,
      runSearchOrFilter,
      setViewMode,
      upsertChipList,
      viewMode,
    ],
  );

  const handleCycleHistory = useCallback(
    (delta: number) => {
      if (searchHistory.length === 0) return;
      const nextIdx =
        historyCycleIdx < 0
          ? delta > 0
            ? 0
            : searchHistory.length - 1
          : (historyCycleIdx + delta + searchHistory.length) % searchHistory.length;
      setHistoryCycleIdx(nextIdx);
      const chosen = searchHistory[nextIdx];
      const restoredInc = upsertChipList([], chosen.includeTerms ?? [], chosen.fieldTerms);
      const restoredExc = upsertChipList([], chosen.excludeTerms ?? [], chosen.fieldTerms);
      const restoredCombine: FilterCombineMode = chosen.includeMode === 'any' ? 'any' : 'all';
      cancelPendingSearchTimers();
      setSearchMode(chosen.mode);
      setSearchQuery(chosen.query);
      setExcludeQuery(chosen.exclude);
      setIncludeChips(restoredInc);
      setExcludeChips(restoredExc);
      setIncludeMode(restoredCombine);
      setCaseSensitive(chosen.caseSensitive);
      setUseRegex(chosen.useRegex);
      setSelectedLevels(chosen.levels);
      if (chosen.mode === 'filter' && viewMode !== 'source') {
        needsScrollSyncRef.current = true;
        setViewMode('source');
      }
      void runSearchOrFilter({
        mode: chosen.mode,
        query: chosen.query,
        exclude: chosen.exclude,
        includeTerms: restoredInc,
        excludeTerms: restoredExc,
        combineMode: restoredCombine,
        caseSens: chosen.caseSensitive,
        regex: chosen.useRegex,
        levels: chosen.levels,
        commitHistoryMode: 'none',
      });
    },
    [
      cancelPendingSearchTimers,
      historyCycleIdx,
      needsScrollSyncRef,
      runSearchOrFilter,
      searchHistory,
      setViewMode,
      upsertChipList,
      viewMode,
    ],
  );

  const handleToggleLevel = useCallback(
    (levelKey: string) => {
      cancelPendingSearchTimers();
      const nextLevels = selectedLevels.includes(levelKey)
        ? selectedLevels.filter((l) => l !== levelKey)
        : [...selectedLevels, levelKey];
      if (windowRef.current?.level) windowRef.current = { key: 'newest', scope: windowRef.current.scope };
      setSelectedLevels(nextLevels);
      setSearchMode('filter');
      if (viewMode !== 'source') {
        needsScrollSyncRef.current = true;
        setViewMode('source');
      }
      void runSearchOrFilter({
        mode: 'filter',
        query: searchQuery,
        exclude: excludeQuery,
        caseSens: caseSensitive,
        regex: useRegex,
        levels: nextLevels,
      });
    },
    [
      cancelPendingSearchTimers,
      caseSensitive,
      excludeQuery,
      needsScrollSyncRef,
      runSearchOrFilter,
      searchQuery,
      selectedLevels,
      setViewMode,
      useRegex,
      viewMode,
    ],
  );

  const handleToggleIncludeStacks = useCallback(() => {
    cancelPendingSearchTimers();
    const next = !includeStackTraces;
    setIncludeStackTraces(next);
    if (searchMode === 'filter') {
      void runSearchOrFilter({
        mode: 'filter',
        query: searchQuery,
        exclude: excludeQuery,
        caseSens: caseSensitive,
        regex: useRegex,
        levels: selectedLevels,
        keepStacks: next,
      });
    }
  }, [
    cancelPendingSearchTimers,
    caseSensitive,
    excludeQuery,
    includeStackTraces,
    runSearchOrFilter,
    searchMode,
    searchQuery,
    selectedLevels,
    useRegex,
  ]);

  const handleContextRead = useCallback(
    async (lineNum: number, mode: 'toggle' | 'more') => {
      const existing = expandedContextsRef.current[lineNum];
      // A second click on the ± button always closes, including while the
      // initial/next page is resolving. Losing the per-line token cancels
      // publication without needing a separate context IPC.
      if (mode === 'toggle' && existing) {
        pendingContextRef.current.delete(lineNum);
        const next = { ...expandedContextsRef.current };
        delete next[lineNum];
        replaceContexts(next);
        return;
      }
      if (!filterReadyRef.current || pendingContextRef.current.has(lineNum)) return;
      if (!existing && Object.keys(expandedContextsRef.current).length >= CONTEXT_MAX_OPEN) return;
      const previous = existing?.lines ?? [];
      const remaining = Math.min(CONTEXT_PAGE_LINES, CONTEXT_MAX_LINES - previous.length);
      const append = previous.length > 0;
      const last = previous.at(-1)?.line_number;
      const nextLine = append ? last! + 1 : lineNum;
      const totals = contextTotalsRef.current;
      if (append && (remaining <= 0 || (totals.indexingComplete && nextLine >= totals.totalLines))) return;
      if (activeContextReadsRef.current >= CONTEXT_MAX_INFLIGHT) {
        replaceContexts({
          ...expandedContextsRef.current,
          [lineNum]: { lines: previous, status: 'busy' },
        });
        return;
      }
      activeContextReadsRef.current += 1;
      const before = append ? 0 : 5;
      const after = append ? remaining - 1 : 5;
      const lower = Math.max(0, nextLine - before);
      const upper = nextLine + after;
      const generation = contextGenerationRef.current;
      const filterRequest = activeFilterIdRef.current;
      const revision = contentEpochRef.current;
      const token = {};
      pendingContextRef.current.set(lineNum, token);
      const current = () =>
        generation === contextGenerationRef.current &&
        filterRequest === activeFilterIdRef.current &&
        revision === contentEpochRef.current &&
        pendingContextRef.current.get(lineNum) === token;
      replaceContexts({
        ...expandedContextsRef.current,
        [lineNum]: { lines: previous, status: 'loading' },
      });
      try {
        const response = await engineClient.textReadContextLines(
          docId, nextLine, before, after, 0, maxCols,
        );
        if (!current()) return;
        // The native helper saturates its start at zero; strictly trim
        // to the requested original-line interval. Always keep original
        // order, regardless of newest-first ordering in the filter.
        const rows = Array.from(new Map(
          response.filter((row) => row.line_number >= lower && row.line_number <= upper)
            .map((row) => [row.line_number, row]),
        ).values()).sort((a, b) => a.line_number - b.line_number);
        // A short prefix while indexing is fine, but never skip a gap or
        // advance after a failed read. Retrying starts at the same next row.
        if (!rows.length || rows[0].line_number !== lower ||
            (!append && !rows.some((row) => row.line_number === lineNum)) ||
            rows.some((row, idx) => idx > 0 && row.line_number !== rows[idx - 1].line_number + 1)) {
          throw new Error('context range unavailable');
        }
        replaceContexts({
          ...expandedContextsRef.current,
          [lineNum]: { lines: [...previous, ...rows], status: 'ready' },
        });
      } catch {
        if (current()) {
          replaceContexts({
            ...expandedContextsRef.current,
            [lineNum]: { lines: previous, status: 'error' },
          });
        }
      } finally {
        activeContextReadsRef.current -= 1;
        if (pendingContextRef.current.get(lineNum) === token) pendingContextRef.current.delete(lineNum);
      }
    },
    [docId, maxCols, replaceContexts],
  );

  const handleToggleContext = useCallback(
    (lineNum: number) => handleContextRead(lineNum, 'toggle'),
    [handleContextRead],
  );
  const handleMoreContext = useCallback(
    (lineNum: number) => handleContextRead(lineNum, 'more'),
    [handleContextRead],
  );

  const handleJumpFromFilteredToSource = useCallback(
    (lineNum: number) => {
      cancelPendingSearchTimers();
      // Keep this session's result index, scroll position and open context
      // while inspecting a source line. A new search invalidates the return.
      sourceReturnRef.current = {
        docId, request: activeFilterIdRef.current, query: searchQuery, exclude: excludeQuery,
        lineNum,
      };
      setSearchMode('find');
      setViewMode('source');
      needsScrollSyncRef.current = true;
      actionsRef.current.jumpToLine(lineNum);
    },
    [actionsRef, cancelPendingSearchTimers, docId, excludeQuery, needsScrollSyncRef, searchQuery, setViewMode],
  );

  const handleAddHighlightRule = useCallback((rawPattern: string) => {
    const trimmed = rawPattern.trim();
    if (!trimmed) return;
    setHighlightRules((prev) => {
      if (prev.some((r) => r.pattern === trimmed)) {
        return prev.map((r) => (r.pattern === trimmed ? { ...r, enabled: true } : r));
      }
      if (prev.length >= 5) return prev;
      const used = new Set(prev.map((r) => r.slot));
      const freeSlot = ([0, 1, 2, 3, 4] as HighlightSlot[]).find((s) => !used.has(s)) ?? 0;
      return [
        ...prev,
        {
          id: `${freeSlot}-${Date.now()}`,
          pattern: trimmed,
          slot: freeSlot,
          enabled: true,
          caseSensitive: false,
        },
      ];
    });
  }, []);

  const handleToggleHighlightRule = useCallback((id: string) => {
    setHighlightRules((prev) =>
      prev.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r)),
    );
  }, []);

  const handleRemoveHighlightRule = useCallback((id: string) => {
    setHighlightRules((prev) => prev.filter((r) => r.id !== id));
  }, []);

  const handleJumpHighlightRule = useCallback(
    async (rule: HighlightRule, backward: boolean) => {
      if (!rule.pattern) return;
      if (!rule.enabled) {
        setHighlightRules((prev) =>
          prev.map((r) => (r.id === rule.id ? { ...r, enabled: true } : r)),
        );
      }
      const fromLine = focusedLine?.line_number ?? startLine;
      if (findNextIdRef.current > 0) {
        void engineClient.requestCancel(findNextIdRef.current);
      }
      const findNextId = nextEngineRequestId();
      const action = progress.reserve();
      findNextIdRef.current = findNextId;
      const targetLine = await engineClient
        .textFindNext(docId, rule.pattern, fromLine, backward, rule.caseSensitive, findNextId)
        .catch(() => null);
      if (findNextId !== findNextIdRef.current || progress.current() > action) return;
      if (targetLine === null) return;
      pendingRevealRef.current = { lineNumber: targetLine, slot: rule.slot };
      clearFilterViewState();
      setSearchMode('find');
      setViewMode('source');
      setFocusedLine({
        line_number: targetLine,
        byte_offset: 0,
        text: rule.pattern,
        truncated: false,
        total_line_bytes: rule.pattern.length,
      });
      actionsRef.current.jumpToLine(targetLine, action);
    },
    [
      actionsRef,
      clearFilterViewState,
      docId,
      progress,
      focusedLine?.line_number,
      pendingRevealRef,
      setFocusedLine,
      setViewMode,
      startLine,
    ],
  );

  const handleCommitFilterChip = useCallback(
    (kind: 'include' | 'exclude', rawTerm: string) => {
      const clean = rawTerm.trim();
      if (!clean) return;
      cancelPendingSearchTimers();
      if (searchMode === 'filter' && viewMode !== 'source') {
        needsScrollSyncRef.current = true;
        setViewMode('source');
      }
      if (kind === 'include') {
        const nextInclude = upsertChipList(includeChips, [clean]);
        setIncludeChips(nextInclude);
        setSearchQuery('');
        void runSearchOrFilter({
          mode: searchMode,
          query: '',
          exclude: excludeQuery,
          includeTerms: nextInclude,
          caseSens: caseSensitive,
          regex: useRegex,
          levels: selectedLevels,
        });
      } else {
        const nextExclude = upsertChipList(excludeChips, [clean]);
        setExcludeChips(nextExclude);
        setExcludeQuery('');
        void runSearchOrFilter({
          mode: searchMode,
          query: searchQuery,
          exclude: '',
          excludeTerms: nextExclude,
          caseSens: caseSensitive,
          regex: useRegex,
          levels: selectedLevels,
        });
      }
    },
    [
      cancelPendingSearchTimers,
      caseSensitive,
      excludeChips,
      excludeQuery,
      includeChips,
      needsScrollSyncRef,
      runSearchOrFilter,
      searchMode,
      searchQuery,
      selectedLevels,
      setViewMode,
      upsertChipList,
      useRegex,
      viewMode,
    ],
  );

  const handleToggleFilterChip = useCallback(
    (kind: 'include' | 'exclude', chipId: string) => {
      cancelPendingSearchTimers();
      if (kind === 'include') {
        const nextInclude = includeChips.map((c) =>
          c.id === chipId ? { ...c, enabled: !c.enabled } : c,
        );
        setIncludeChips(nextInclude);
        void runSearchOrFilter({
          mode: searchMode,
          query: searchQuery,
          exclude: excludeQuery,
          includeTerms: nextInclude,
          caseSens: caseSensitive,
          regex: useRegex,
          levels: selectedLevels,
        });
      } else {
        const nextExclude = excludeChips.map((c) =>
          c.id === chipId ? { ...c, enabled: !c.enabled } : c,
        );
        setExcludeChips(nextExclude);
        void runSearchOrFilter({
          mode: searchMode,
          query: searchQuery,
          exclude: excludeQuery,
          excludeTerms: nextExclude,
          caseSens: caseSensitive,
          regex: useRegex,
          levels: selectedLevels,
        });
      }
    },
    [
      cancelPendingSearchTimers,
      caseSensitive,
      excludeChips,
      excludeQuery,
      includeChips,
      runSearchOrFilter,
      searchMode,
      searchQuery,
      selectedLevels,
      useRegex,
    ],
  );

  const handleRemoveFilterChip = useCallback(
    (kind: 'include' | 'exclude', chipId: string) => {
      cancelPendingSearchTimers();
      if (kind === 'include') {
        const nextInclude = includeChips.filter((c) => c.id !== chipId);
        setIncludeChips(nextInclude);
        void runSearchOrFilter({
          mode: searchMode,
          query: searchQuery,
          exclude: excludeQuery,
          includeTerms: nextInclude,
          caseSens: caseSensitive,
          regex: useRegex,
          levels: selectedLevels,
        });
      } else {
        const nextExclude = excludeChips.filter((c) => c.id !== chipId);
        setExcludeChips(nextExclude);
        void runSearchOrFilter({
          mode: searchMode,
          query: searchQuery,
          exclude: excludeQuery,
          excludeTerms: nextExclude,
          caseSens: caseSensitive,
          regex: useRegex,
          levels: selectedLevels,
        });
      }
    },
    [
      cancelPendingSearchTimers,
      caseSensitive,
      excludeChips,
      excludeQuery,
      includeChips,
      runSearchOrFilter,
      searchMode,
      searchQuery,
      selectedLevels,
      useRegex,
    ],
  );

  const handleToggleIncludeMode = useCallback(() => {
    cancelPendingSearchTimers();
    const nextMode: FilterCombineMode = includeMode === 'all' ? 'any' : 'all';
    setIncludeMode(nextMode);
    void runSearchOrFilter({
      mode: searchMode,
      query: searchQuery,
      exclude: excludeQuery,
      combineMode: nextMode,
      caseSens: caseSensitive,
      regex: useRegex,
      levels: selectedLevels,
    });
  }, [
    cancelPendingSearchTimers,
    caseSensitive,
    excludeQuery,
    includeMode,
    runSearchOrFilter,
    searchMode,
    searchQuery,
    selectedLevels,
    useRegex,
  ]);

  const handleFilterAllHighlights = useCallback(() => {
    cancelPendingSearchTimers();
    const enabled = highlightRules.filter((r) => r.enabled && r.pattern.trim().length > 0);
    if (enabled.length === 0) return;
    const nextChips = upsertChipList(
      [],
      enabled.map((r) => r.pattern),
    );
    setSearchOpen(true);
    setSearchMode('filter');
    setUseRegex(false);
    setIncludeMode('any');
    setIncludeChips(nextChips);
    setSearchQuery('');
    if (viewMode !== 'source') {
      needsScrollSyncRef.current = true;
      setViewMode('source');
    }
    void runSearchOrFilter({
      mode: 'filter',
      query: '',
      exclude: excludeQuery,
      includeTerms: nextChips,
      combineMode: 'any',
      caseSens: caseSensitive,
      regex: false,
      levels: selectedLevels,
    });
  }, [
    cancelPendingSearchTimers,
    caseSensitive,
    excludeQuery,
    highlightRules,
    needsScrollSyncRef,
    runSearchOrFilter,
    selectedLevels,
    setViewMode,
    upsertChipList,
    viewMode,
  ]);

  const handleQuickFilter = useCallback(
    (kind: 'include' | 'exclude', token: string, structured = false) => {
      cancelPendingSearchTimers();
      const clean = token.trim();
      if (!clean) return;
      setSearchOpen(true);
      setSearchMode('filter');
      const term = useRegex && !structured ? clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : clean;
      const fields = structured ? [term] : [];
      if (viewMode !== 'source') {
        needsScrollSyncRef.current = true;
        setViewMode('source');
      }
      if (kind === 'include') {
        const seeds =
          searchQuery.trim() ? [searchQuery, term] : [term];
        const nextInclude = upsertChipList(includeChips, seeds, fields);
        setIncludeChips(nextInclude);
        setSearchQuery('');
        void runSearchOrFilter({
          mode: 'filter',
          query: '',
          exclude: excludeQuery,
          includeTerms: nextInclude,
          caseSens: caseSensitive,
          regex: useRegex,
          levels: selectedLevels,
        });
      } else {
        const seeds =
          excludeQuery.trim() ? [excludeQuery, term] : [term];
        const nextExclude = upsertChipList(excludeChips, seeds, fields);
        setExcludeChips(nextExclude);
        setExcludeQuery('');
        void runSearchOrFilter({
          mode: 'filter',
          query: searchQuery,
          exclude: '',
          excludeTerms: nextExclude,
          caseSens: caseSensitive,
          regex: useRegex,
          levels: selectedLevels,
        });
      }
    },
    [
      cancelPendingSearchTimers,
      caseSensitive,
      excludeChips,
      excludeQuery,
      includeChips,
      needsScrollSyncRef,
      runSearchOrFilter,
      searchQuery,
      selectedLevels,
      setViewMode,
      upsertChipList,
      useRegex,
      viewMode,
    ],
  );

  const handleAltLAction = useCallback(() => {
    const wasFilter = searchMode === 'filter' || isFilterActive;
    if (wasFilter) {
      cancelPendingSearchTimers();
      clearFilterViewState();
      setSearchMode('find');
      setResultsDrawerOpen(true);
      void runSearchOrFilter({
        mode: 'find',
        query: searchQuery,
        exclude: excludeQuery,
        caseSens: caseSensitive,
        regex: useRegex,
        levels: selectedLevels,
        revealAnchorHit: true,
      });
    } else {
      setResultsDrawerOpen((open) => !open);
    }
  }, [
    cancelPendingSearchTimers,
    caseSensitive,
    clearFilterViewState,
    excludeQuery,
    isFilterActive,
    runSearchOrFilter,
    searchMode,
    searchQuery,
    selectedLevels,
    useRegex,
  ]);

  const handleSelectFindMode = useCallback(() => {
    cancelPendingSearchTimers();
    // Capture the anchor before clearing the filter view: the first
    // filtered row's source line is where the reader currently is.
    const anchorLine = anchorNowRef.current();
    clearFilterViewState();
    setSearchMode('find');
    needsScrollSyncRef.current = true;
    void runSearchOrFilter({
      mode: 'find',
      query: searchQuery,
      exclude: excludeQuery,
      caseSens: caseSensitive,
      regex: useRegex,
      levels: selectedLevels,
      anchorLine,
      revealAnchorHit: true,
    });
  }, [
    cancelPendingSearchTimers,
    caseSensitive,
    clearFilterViewState,
    excludeQuery,
    needsScrollSyncRef,
    runSearchOrFilter,
    searchQuery,
    selectedLevels,
    useRegex,
  ]);

  const handleSelectFilterMode = useCallback(() => {
    cancelPendingSearchTimers();
    setSearchMode('filter');
    const saved = sourceReturnRef.current;
    sourceReturnRef.current = null;
    if (saved?.docId === docId && saved.request === activeFilterIdRef.current &&
        saved.query === searchQuery && saved.exclude === excludeQuery && filterSummary?.active) {
      needsScrollSyncRef.current = true;
      // LOG-11: if the reader scrolled while inspecting the source, return
      // to the filtered row nearest the new position, not the stale index.
      if (startLine !== saved.lineNum) {
        void jumpFilterToAnchor(startLine);
      } else {
        setFilterStartIndex((idx) => Math.min(idx, Math.max(0, filterSummary.matched_lines - 1)));
        void loadFilteredViewport(
          Math.min(filterStartIndex, Math.max(0, filterSummary.matched_lines - 1)),
          0,
        );
      }
      return;
    }
    if (viewMode !== 'source' && viewMode !== 'csv_table') {
      needsScrollSyncRef.current = true;
      setViewMode('source');
    }
    void runSearchOrFilter({
      mode: 'filter',
      query: searchQuery,
      exclude: excludeQuery,
      caseSens: caseSensitive,
      regex: useRegex,
      levels: selectedLevels,
    });
  }, [
    cancelPendingSearchTimers,
    caseSensitive,
    excludeQuery,
    needsScrollSyncRef,
    runSearchOrFilter,
    searchQuery,
    selectedLevels,
    setViewMode,
    useRegex,
    viewMode,
    docId,
    filterSummary,
    filterStartIndex,
    jumpFilterToAnchor,
    loadFilteredViewport,
    startLine,
  ]);

  const handleSearchQueryChange = useCallback(
    (q: string) => {
      setSearchQuery(q);
      setHistoryCycleIdx(-1);
      if (!q) {
        cancelPendingSearchTimers();
        void runSearchOrFilter({
          mode: searchMode,
          query: '',
          exclude: excludeQuery,
          caseSens: caseSensitive,
          regex: useRegex,
          levels: selectedLevels,
        });
      } else {
        scheduleDebouncedSearch({
          mode: searchMode,
          query: q,
          exclude: excludeQuery,
          caseSens: caseSensitive,
          regex: useRegex,
          levels: selectedLevels,
        });
      }
    },
    [
      cancelPendingSearchTimers,
      caseSensitive,
      excludeQuery,
      runSearchOrFilter,
      scheduleDebouncedSearch,
      searchMode,
      selectedLevels,
      useRegex,
    ],
  );

  const handleSearchInputKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLInputElement>) => {
      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        handleCycleHistory(e.key === 'ArrowUp' ? 1 : -1);
        return;
      }
      if (e.key === 'ArrowDown' && !searchQuery.trim()) {
        e.preventDefault();
        setHistoryOpen(true);
        return;
      }
      if (e.key === 'Backspace' && !searchQuery && includeChips.length > 0) {
        e.preventDefault();
        const last = includeChips[includeChips.length - 1];
        handleRemoveFilterChip('include', last.id);
        return;
      }
      if (e.key === 'Enter') {
        if (
          searchQuery.trim().length > 0 &&
          (searchMode === 'filter' || e.ctrlKey || e.metaKey)
        ) {
          e.preventDefault();
          handleCommitFilterChip('include', searchQuery);
          return;
        }
        if (searchDebounceRef.current !== null) {
          cancelPendingSearchTimers();
          void runSearchOrFilter({
            mode: searchMode,
            query: searchQuery,
            exclude: excludeQuery,
            caseSens: caseSensitive,
            regex: useRegex,
            levels: selectedLevels,
            revealAnchorHit: searchMode === 'find',
            commitHistoryMode: 'immediate',
          });
          if (
            viewMode === 'markdown' &&
            searchMode === 'find' &&
            actionsRef.current.getMarkdownHitCount() > 0
          ) {
            stepSearchHit(e.shiftKey ? -1 : 1);
          }
          return;
        }
        commitHistoryEntry({
          mode: searchMode,
          query: searchQuery,
          exclude: excludeQuery,
          caseSens: caseSensitive,
          regex: useRegex,
          levels: selectedLevels,
        });
        if (searchMode === 'find') {
          stepSearchHit(e.shiftKey ? -1 : 1);
        } else {
          void runSearchOrFilter({
            mode: 'filter',
            query: searchQuery,
            exclude: excludeQuery,
            caseSens: caseSensitive,
            regex: useRegex,
            levels: selectedLevels,
            commitHistoryMode: 'immediate',
          });
        }
      }
    },
    [
      actionsRef,
      cancelPendingSearchTimers,
      caseSensitive,
      commitHistoryEntry,
      excludeQuery,
      handleCommitFilterChip,
      handleCycleHistory,
      handleRemoveFilterChip,
      includeChips,
      runSearchOrFilter,
      searchMode,
      searchQuery,
      selectedLevels,
      stepSearchHit,
      useRegex,
      viewMode,
    ],
  );

  const handleClearSearchQuery = useCallback(() => {
    cancelPendingSearchTimers();
    setSearchQuery('');
    setHistoryCycleIdx(-1);
    void runSearchOrFilter({
      mode: searchMode,
      query: '',
      exclude: excludeQuery,
      caseSens: caseSensitive,
      regex: useRegex,
      levels: selectedLevels,
    });
    searchInputRef.current?.focus();
  }, [
    cancelPendingSearchTimers,
    caseSensitive,
    excludeQuery,
    runSearchOrFilter,
    searchMode,
    selectedLevels,
    useRegex,
  ]);

  const handleToggleCaseSensitive = useCallback(() => {
    cancelPendingSearchTimers();
    const next = !caseSensitive;
    setCaseSensitive(next);
    void runSearchOrFilter({
      mode: searchMode,
      query: searchQuery,
      exclude: excludeQuery,
      caseSens: next,
      regex: useRegex,
      levels: selectedLevels,
    });
  }, [
    cancelPendingSearchTimers,
    caseSensitive,
    excludeQuery,
    runSearchOrFilter,
    searchMode,
    searchQuery,
    selectedLevels,
    useRegex,
  ]);

  const handleToggleUseRegex = useCallback(() => {
    cancelPendingSearchTimers();
    const next = !useRegex;
    setUseRegex(next);
    void runSearchOrFilter({
      mode: searchMode,
      query: searchQuery,
      exclude: excludeQuery,
      caseSens: caseSensitive,
      regex: next,
      levels: selectedLevels,
    });
  }, [
    cancelPendingSearchTimers,
    caseSensitive,
    excludeQuery,
    runSearchOrFilter,
    searchMode,
    searchQuery,
    selectedLevels,
    useRegex,
  ]);

  const handleExcludeQueryChange = useCallback(
    (ex: string) => {
      setExcludeQuery(ex);
      if (!ex) {
        cancelPendingSearchTimers();
        void runSearchOrFilter({
          mode: searchMode,
          query: searchQuery,
          exclude: '',
          caseSens: caseSensitive,
          regex: useRegex,
          levels: selectedLevels,
        });
      } else {
        scheduleDebouncedSearch({
          mode: searchMode,
          query: searchQuery,
          exclude: ex,
          caseSens: caseSensitive,
          regex: useRegex,
          levels: selectedLevels,
        });
      }
    },
    [
      cancelPendingSearchTimers,
      caseSensitive,
      runSearchOrFilter,
      scheduleDebouncedSearch,
      searchMode,
      searchQuery,
      selectedLevels,
      useRegex,
    ],
  );

  const handleExcludeInputKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Backspace' && !excludeQuery && excludeChips.length > 0) {
        e.preventDefault();
        const last = excludeChips[excludeChips.length - 1];
        handleRemoveFilterChip('exclude', last.id);
        return;
      }
      if (e.key === 'Enter') {
        if (excludeQuery.trim().length > 0) {
          e.preventDefault();
          handleCommitFilterChip('exclude', excludeQuery);
          return;
        }
        cancelPendingSearchTimers();
        void runSearchOrFilter({
          mode: searchMode,
          query: searchQuery,
          exclude: excludeQuery,
          caseSens: caseSensitive,
          regex: useRegex,
          levels: selectedLevels,
          commitHistoryMode: 'immediate',
        });
      }
    },
    [
      cancelPendingSearchTimers,
      caseSensitive,
      excludeChips,
      excludeQuery,
      handleCommitFilterChip,
      handleRemoveFilterChip,
      runSearchOrFilter,
      searchMode,
      searchQuery,
      selectedLevels,
      useRegex,
    ],
  );

  const handleClearExcludeQuery = useCallback(() => {
    cancelPendingSearchTimers();
    setExcludeQuery('');
    void runSearchOrFilter({
      mode: searchMode,
      query: searchQuery,
      exclude: '',
      caseSens: caseSensitive,
      regex: useRegex,
      levels: selectedLevels,
    });
  }, [
    cancelPendingSearchTimers,
    caseSensitive,
    runSearchOrFilter,
    searchMode,
    searchQuery,
    selectedLevels,
    useRegex,
  ]);

  const handleToggleHistoryPin = useCallback((id: string) => {
    setSearchHistory((prev) => {
      const next = togglePinHistoryItem(prev, id);
      saveSearchHistory(next);
      return next;
    });
  }, []);

  const handleRemoveHistoryItem = useCallback((id: string) => {
    setSearchHistory((prev) => {
      const next = removeHistoryItem(prev, id);
      saveSearchHistory(next);
      return next;
    });
  }, []);

  const handleSaveCurrentHistory = useCallback(() => {
    commitHistoryEntry(
      {
        mode: searchMode,
        query: searchQuery,
        exclude: excludeQuery,
        includeTerms: includeChips,
        excludeTerms: excludeChips,
        combineMode: includeMode,
        caseSens: caseSensitive,
        regex: useRegex,
        levels: selectedLevels,
      },
      true,
    );
  }, [
    caseSensitive,
    commitHistoryEntry,
    excludeChips,
    excludeQuery,
    includeChips,
    includeMode,
    searchMode,
    searchQuery,
    selectedLevels,
    useRegex,
  ]);

  const handleClearRecentHistory = useCallback(() => {
    setSearchHistory((prev) => {
      const next = clearUnpinnedHistory(prev);
      saveSearchHistory(next);
      return next;
    });
  }, []);

  const handleStopSearchScan = useCallback(() => {
    // LOG-12: rotate the id and drop unflushed batches. Previously the same
    // id stayed active, so batches already in flight were still accepted
    // after stopping and could flip scanning back on.
    const stoppedId = activeSearchIdRef.current;
    activeSearchIdRef.current = nextEngineRequestId();
    pendingHitBatchRef.current = [];
    flushedFirstBatchRef.current = false;
    if (hitFlushTimerRef.current !== null) {
      window.clearTimeout(hitFlushTimerRef.current);
      hitFlushTimerRef.current = null;
    }
    revealAnchorHitRef.current = false;
    setSearchScanning(false);
    if (stoppedId > 0) {
      void engineClient.requestCancel(stoppedId);
    }
  }, []);

  const restoreSearchForDocSwitch = useCallback((params: RestoreSearchStateParams) => {
    pendingFilterAnchorRef.current = null;
    findRevealedRef.current = false;
    revealAnchorHitRef.current = false;
    searchHitsRef.current = [];
    setTrace(null);
    findContentRef.current = null;
    windowRef.current = null;
    sourceReturnRef.current = null;
    // LOG-12: rotate both ids (previously only the filter id was cleared,
    // to 0) and cancel the old jobs, so late batches/status from the
    // previous document or round trip cannot refill the restored state.
    if (activeSearchIdRef.current > 0) {
      void engineClient.requestCancel(activeSearchIdRef.current);
    }
    if (activeFilterIdRef.current > 0) {
      void engineClient.requestCancel(activeFilterIdRef.current);
    }
    activeSearchIdRef.current = nextEngineRequestId();
    activeFilterIdRef.current = nextEngineRequestId();
    filterReadyRef.current = true;
    setFilterUpdating(false);
    pendingHitBatchRef.current = [];
    flushedFirstBatchRef.current = false;
    filterChipSeqRef.current = Math.max(
      filterChipSeqRef.current,
      params.includeChips.length + params.excludeChips.length + 1,
    );
    setSearchOpen(params.searchOpen);
    setSearchMode(params.searchMode);
    setSearchQuery(params.searchQuery);
    setExcludeQuery(params.excludeQuery);
    setCaseSensitive(params.caseSensitive);
    setUseRegex(params.useRegex);
    setSelectedLevels(params.selectedLevels);
    setIncludeStackTraces(params.includeStackTraces);
    setSearchHits([]);
    setActiveHitIdx(0);
    setSearchScanning(false);
    setSearchOutcome(null);
    setResultsDrawerOpen(params.resultsDrawerOpen && params.searchMode === 'find');
    setHistoryOpen(false);
    setHistoryCycleIdx(-1);
    pendingHitBatchRef.current = [];
    if (hitFlushTimerRef.current !== null) {
      window.clearTimeout(hitFlushTimerRef.current);
      hitFlushTimerRef.current = null;
    }
    if (searchDebounceRef.current !== null) {
      window.clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    if (historyCommitTimerRef.current !== null) {
      window.clearTimeout(historyCommitTimerRef.current);
      historyCommitTimerRef.current = null;
    }
    setFilterSummary(null);
    setFilteredLines([]);
    setFilteredViewportStart(-1);
    setFilterStartIndex(params.filterStartIndex);
    setIncludeChips(params.includeChips);
    setExcludeChips(params.excludeChips);
    setIncludeMode(params.includeMode);
    invalidateContexts();
    setSearchError(null);
    setHighlightRules(params.highlightRules);
    setNewHighlightInput('');
  }, [invalidateContexts]);

  const retriggerRestoredSearch = useCallback((
    params: RestoreSearchStateParams,
    anchorLine?: number,
    restoredContexts?: ExpandedContexts,
  ) => {
    const hasActiveFilterCriteria = Boolean(
      params.searchQuery.trim() ||
        params.excludeQuery.trim() ||
        params.includeChips.some((c) => c.enabled && c.term.trim().length > 0) ||
        params.excludeChips.some((c) => c.enabled && c.term.trim().length > 0) ||
        params.selectedLevels.length > 0 ||
        params.timeRange !== null,
    );
    if (params.searchMode === 'filter' && hasActiveFilterCriteria) {
      void runSearchOrFilterRef.current({
        readingAction: 0,
        mode: 'filter',
        query: params.searchQuery,
        exclude: params.excludeQuery,
        includeTerms: params.includeChips,
        excludeTerms: params.excludeChips,
        combineMode: params.includeMode,
        caseSens: params.caseSensitive,
        regex: params.useRegex,
        levels: params.selectedLevels,
        keepStacks: params.includeStackTraces,
        timeRange: params.timeRange,
        ...(restoredContexts ? { restoredContexts } : {}),
        ...(anchorLine !== undefined
          ? { anchorLine }
          : { initialFilterStartIndex: params.filterStartIndex }),
        commitHistoryMode: 'none',
      });
    } else if (
      params.searchMode === 'find' &&
      params.searchOpen &&
      (params.searchQuery.trim().length > 0 ||
        params.includeChips.some((c) => c.enabled && c.term.trim().length > 0))
    ) {
      void runSearchOrFilterRef.current({
        readingAction: 0,
        mode: 'find',
        query: params.searchQuery,
        exclude: params.excludeQuery,
        includeTerms: params.includeChips,
        excludeTerms: params.excludeChips,
        combineMode: params.includeMode,
        caseSens: params.caseSensitive,
        regex: params.useRegex,
        levels: params.selectedLevels,
        ...(anchorLine !== undefined ? { anchorLine, revealAnchorHit: true } : {}),
        commitHistoryMode: 'none',
      });
    }
  }, []);

  // LOG-11 round trips (trace / log window): capture the full search state
  // so returning restores the original filter/find instead of resetting it.
  const captureSearchSnapshot = useCallback(
    (timeRange: TextTimeRange | null): SearchRoundTripSnapshot => ({
      params: {
        searchOpen,
        searchMode,
        searchQuery,
        excludeQuery,
        includeChips: includeChips.map((c) => ({ ...c })),
        excludeChips: excludeChips.map((c) => ({ ...c })),
        includeMode,
        selectedLevels: [...selectedLevels],
        includeStackTraces,
        caseSensitive,
        useRegex,
        resultsDrawerOpen,
        filterStartIndex,
        highlightRules,
        timeRange,
      },
      trace,
      logWindow: windowRef.current,
      // LOG-21: copy, so later expand/collapse cannot mutate the snapshot.
      expandedContexts: Object.fromEntries(
        Object.entries(expandedContexts).map(([line, ctx]) => [
          line,
          { lines: [...ctx.lines], status: ctx.status === 'loading' ? (ctx.lines.length ? 'ready' : 'error') : ctx.status },
        ]),
      ),
      focusedLine: focusedLine ? { ...focusedLine } : null,
    }),
    [
      caseSensitive, excludeChips, excludeQuery, expandedContexts, filterStartIndex,
      focusedLine, highlightRules, includeChips, includeMode, includeStackTraces,
      resultsDrawerOpen, searchMode, searchOpen, searchQuery, selectedLevels, trace,
      useRegex,
    ],
  );

  const restoreSearchSnapshot = useCallback(
    (snapshot: SearchRoundTripSnapshot, anchorLine: number) => {
      cancelPendingSearchTimers();
      const { params } = snapshot;
      restoreSearchForDocSwitch(params);
      // LOG-21: restore the scene (expanded contexts + focus) the trip
      // started from. restoreSearchForDocSwitch just invalidated contexts,
      // so set them now; the filter re-apply below also receives them as
      // restoredContexts so its own invalidation re-applies, not clears.
      restoreContexts(snapshot.expandedContexts);
      setFocusedLine(snapshot.focusedLine);
      if (snapshot.trace && !snapshot.logWindow) {
        setSearchOpen(false);
        setSearchMode('filter');
        setViewMode('source');
        void runSearchOrFilterRef.current({
          trace: snapshot.trace, mode: 'filter', query: '', exclude: '',
          caseSens: true, regex: false, levels: [], includeTerms: [],
          excludeTerms: [], combineMode: 'all', timeRange: null,
          keepStacks: params.includeStackTraces, anchorLine, commitHistoryMode: 'none',
          restoredContexts: snapshot.expandedContexts,
        });
        return;
      }
      if (snapshot.logWindow) {
        windowRef.current = snapshot.logWindow;
        setSearchOpen(true);
        setSearchMode('filter');
        setViewMode('source');
        void runSearchOrFilterRef.current({
          ...(snapshot.trace ? { trace: snapshot.trace } : {}),
          mode: 'filter', query: params.searchQuery, exclude: params.excludeQuery,
          includeTerms: params.includeChips, excludeTerms: params.excludeChips,
          combineMode: params.includeMode, caseSens: params.caseSensitive,
          regex: params.useRegex, levels: params.selectedLevels,
          keepStacks: params.includeStackTraces,
          timeRange: params.timeRange,
          initialFilterStartIndex: params.filterStartIndex,
          commitHistoryMode: 'none',
          restoredContexts: snapshot.expandedContexts,
        });
        return;
      }
      const hasCriteria = Boolean(
        params.searchQuery.trim() || params.excludeQuery.trim() ||
        params.includeChips.some((c) => c.enabled && c.term.trim().length > 0) ||
        params.excludeChips.some((c) => c.enabled && c.term.trim().length > 0) ||
        params.selectedLevels.length > 0 || params.timeRange !== null,
      );
      if (!hasCriteria) {
        // Plain source view: make sure no backend filter survives the trip.
        resetBackendFilterIfActive(Boolean(filterSummary?.active));
        setFilterSummary(null);
        setFilteredLines([]);
        setFilteredViewportStart(-1);
        needsScrollSyncRef.current = true;
        return;
      }
      retriggerRestoredSearch(params, anchorLine, snapshot.expandedContexts);
    },
    [
      cancelPendingSearchTimers, filterSummary?.active, needsScrollSyncRef,
      resetBackendFilterIfActive, restoreSearchForDocSwitch, restoreContexts, retriggerRestoredSearch,
      setFocusedLine, setViewMode,
    ],
  );

  const activeHit = useMemo<ActiveSearchHitTarget | null>(() => {
    if (findContentStale) return null;
    const hit = searchHits[activeHitIdx];
    if (!hit || hit.kind !== 'text_byte_range' || hit.line_hint == null) return null;
    let occurrenceIndex = 0;
    for (let i = 0; i < activeHitIdx; i += 1) {
      const prev = searchHits[i];
      if (prev.kind === 'text_byte_range' && prev.line_hint === hit.line_hint) {
        occurrenceIndex += 1;
      }
    }
    return {
      lineNumber: hit.line_hint,
      startByte: hit.start_byte,
      endByte: hit.end_byte,
      occurrenceIndex,
    };
  }, [searchHits, activeHitIdx, findContentStale]);

  const activeHitLine = activeHit?.lineNumber;

  const groupedSearchHits = useMemo<GroupedSearchHitRow[]>(() => {
    if (searchHits.length === 0) return [];
    const grouped: GroupedSearchHitRow[] = [];
    const lineSlot = new Map<number, number>();
    for (let i = 0; i < searchHits.length; i++) {
      const hit = searchHits[i];
      if (hit.kind !== 'text_byte_range' || hit.line_hint == null) continue;
      const lineNo = hit.line_hint;
      const existing = lineSlot.get(lineNo);
      if (existing === undefined) {
        lineSlot.set(lineNo, grouped.length);
        grouped.push({ lineNumber: lineNo, hitCount: 1, firstHitIndex: i,
          firstHitStartByte: hit.start_byte, firstHitEndByte: hit.end_byte });
      } else {
        grouped[existing].hitCount += 1;
      }
    }
    return grouped;
  }, [searchHits]);

  const enabledTerms = (chips: FilterChipItem[]) =>
    chips.filter((c) => c.enabled && c.term.trim().length > 0).map((c) => c.term.trim());
  const sameList = (a: string[], b: string[]) =>
    a.length === b.length && a.every((v, i) => v === b[i]);
  // Includes draft edits during debounce, before a replacement request exists.
  const exportFilterSnapshot = useMemo(() => Symbol(), [
    searchMode, searchQuery, excludeQuery, caseSensitive, useRegex, includeMode,
    includeChips, excludeChips, selectedLevels, includeStackTraces, trace, windowRef.current,
    filterSummary?.matched_lines, filterSummary?.scanned_lines, filterSummary?.scanning, filterUpdating, docId, drawerCacheEpoch, fileSize,
  ]);
  const windowRefreshing = isFilterActive && windowRefresh.current?.request === activeFilterIdRef.current;
  const resultsStale = Boolean(
    (searchMode === 'find' && findContentStale) ||
    (searchMode === 'filter' && (!filterReadyRef.current || filterUpdating || windowRefreshing)) ||
    committedSearch &&
      (committedSearch.mode !== searchMode ||
        committedSearch.query !== searchQuery ||
        committedSearch.exclude !== excludeQuery ||
        committedSearch.caseSens !== caseSensitive ||
        committedSearch.regex !== useRegex ||
        committedSearch.combineMode !== includeMode ||
        !sameList(committedSearch.includeTerms, enabledTerms(includeChips)) ||
        !sameList(committedSearch.excludeTerms, enabledTerms(excludeChips)) ||
        (searchMode === 'filter' && !sameList(committedSearch.levels, selectedLevels))),
  );

  return {
    activeFilterIdRef,
    beginWindowRefresh,
    windowRefreshing,
    cancelWindowAnchor,
    exportFilterSnapshot,
    committedSearch,
    resultsStale,
    filterUpdating,
    trace,
    startTrace,
    logWindow: windowRef.current,
    applyLogWindow,
    searchInputRef,
    searchBarContainerRef,
    appliedViewportStartRef,
    searchOpen,
    setSearchOpen,
    searchMode,
    setSearchMode,
    searchQuery,
    excludeQuery,
    caseSensitive,
    useRegex,
    selectedLevels,
    setSelectedLevels,
    includeStackTraces,
    searchError,
    searchNotice: evictedRequest === activeFilterIdRef.current ? t('text_viewer.tail_anchor_evicted') : searchNotice,
    setSearchError,
    reportReaderSearchInvalid,
    searchHits,
    activeHitIdx,
    setActiveHitIdx,
    searchScanning,
    searchOutcome,
    resultsDrawerOpen,
    setResultsDrawerOpen,
    drawerCacheEpoch,
    setDrawerCacheEpoch,
    searchHistory,
    historyOpen,
    setHistoryOpen,
    includeChips,
    excludeChips,
    includeMode,
    filterStartIndex,
    setFilterStartIndex,
    filteredLines,
    filteredViewportStart,
    filterSummary,
    setFilterSummary,
    expandedContexts,
    isFilterActive,
    highlightRules,
    setHighlightRules,
    newHighlightInput,
    setNewHighlightInput,
    activeHit,
    activeHitLine,
    groupedSearchHits,
    loadFilteredViewport,
    anchorNow,
    jumpFilterToAnchor,
    enqueueSearchHitBatch,
    handleSearchCompleted,
    cancelPendingSearchTimers,
    clearFilterViewState,
    handleClearAllFilters,
    closeSearchBarAndReset,
    runSearchOrFilter,
    jumpAndRevealSearchLine,
    markFindRevealed: () => {
      findRevealedRef.current = true;
    },
    stepSearchHit,
    handleApplyPreset,
    handleApplyHistoryItem,
    handleToggleLevel,
    handleToggleIncludeStacks,
    handleToggleContext,
    handleMoreContext,
    handleJumpFromFilteredToSource,
    handleAddHighlightRule,
    handleToggleHighlightRule,
    handleRemoveHighlightRule,
    handleJumpHighlightRule,
    handleCommitFilterChip,
    handleToggleFilterChip,
    handleRemoveFilterChip,
    handleToggleIncludeMode,
    handleFilterAllHighlights,
    handleQuickFilter,
    handleAltLAction,
    handleSelectFindMode,
    handleSelectFilterMode,
    handleSearchQueryChange,
    handleSearchInputKeyDown,
    handleClearSearchQuery,
    handleToggleCaseSensitive,
    handleToggleUseRegex,
    handleExcludeQueryChange,
    handleExcludeInputKeyDown,
    handleClearExcludeQuery,
    handleToggleHistoryPin,
    handleRemoveHistoryItem,
    handleSaveCurrentHistory,
    handleClearRecentHistory,
    handleStopSearchScan,
    restoreSearchForDocSwitch,
    retriggerRestoredSearch,
    captureSearchSnapshot,
    restoreSearchSnapshot,
  };
}
