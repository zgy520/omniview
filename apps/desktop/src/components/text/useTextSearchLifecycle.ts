import {
  useCallback,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import type { TextSearchCompleted } from '../../generated/text';
import type { AnchorCoordinate } from '../../types/core';
import type {
  FilterCombineMode,
  TextFilterSummary,
  TextLineSlice,
  TextViewMode,
} from '../../types/text';
import type { HighlightRule } from './utils/logHighlight';
import type { TraceSelection } from './utils/logStructured';
import type { LogWindow } from './utils/logTime';
import type { FilterChipItem } from './utils/textViewerHelpers';
import type { TextTimeRange } from './useTextTimeline';
import type {
  ExpandedContexts,
  RestoreSearchStateParams,
  RunSearchOrFilterOptions,
  SearchRoundTripSnapshot,
  TextSearchFilterActions,
} from './useTextSearchFilter';

interface UseTextSearchLifecycleOptions {
  docId: number;
  startLine: number;
  viewMode: TextViewMode;
  setViewMode: Dispatch<SetStateAction<TextViewMode>>;
  focusedLine: TextLineSlice | null;
  setFocusedLine: Dispatch<SetStateAction<TextLineSlice | null>>;
  searchOpen: boolean;
  setSearchOpen: Dispatch<SetStateAction<boolean>>;
  searchMode: 'find' | 'filter';
  setSearchMode: Dispatch<SetStateAction<'find' | 'filter'>>;
  searchQuery: string;
  setSearchQuery: Dispatch<SetStateAction<string>>;
  excludeQuery: string;
  setExcludeQuery: Dispatch<SetStateAction<string>>;
  includeChips: FilterChipItem[];
  setIncludeChips: Dispatch<SetStateAction<FilterChipItem[]>>;
  excludeChips: FilterChipItem[];
  setExcludeChips: Dispatch<SetStateAction<FilterChipItem[]>>;
  includeMode: FilterCombineMode;
  setIncludeMode: Dispatch<SetStateAction<FilterCombineMode>>;
  caseSensitive: boolean;
  setCaseSensitive: Dispatch<SetStateAction<boolean>>;
  useRegex: boolean;
  setUseRegex: Dispatch<SetStateAction<boolean>>;
  selectedLevels: string[];
  setSelectedLevels: Dispatch<SetStateAction<string[]>>;
  includeStackTraces: boolean;
  setIncludeStackTraces: Dispatch<SetStateAction<boolean>>;
  resultsDrawerOpen: boolean;
  setResultsDrawerOpen: Dispatch<SetStateAction<boolean>>;
  filterStartIndex: number;
  setFilterStartIndex: Dispatch<SetStateAction<number>>;
  filterSummary: TextFilterSummary | null;
  setFilterSummary: Dispatch<SetStateAction<TextFilterSummary | null>>;
  setFilteredLines: Dispatch<SetStateAction<TextLineSlice[]>>;
  setFilteredViewportStart: Dispatch<SetStateAction<number>>;
  highlightRules: HighlightRule[];
  setHighlightRules: Dispatch<SetStateAction<HighlightRule[]>>;
  setNewHighlightInput: Dispatch<SetStateAction<string>>;
  expandedContexts: ExpandedContexts;
  trace: TraceSelection | null;
  setTrace: Dispatch<SetStateAction<TraceSelection | null>>;
  setSearchHits: Dispatch<SetStateAction<AnchorCoordinate[]>>;
  setActiveHitIdx: Dispatch<SetStateAction<number>>;
  setSearchScanning: Dispatch<SetStateAction<boolean>>;
  setSearchOutcome: Dispatch<SetStateAction<TextSearchCompleted | null>>;
  setSearchError: Dispatch<SetStateAction<string | null>>;
  setHistoryOpen: Dispatch<SetStateAction<boolean>>;
  setHistoryCycleIdx: Dispatch<SetStateAction<number>>;
  setFilterUpdating: Dispatch<SetStateAction<boolean>>;
  searchInputRef: RefObject<HTMLInputElement | null>;
  needsScrollSyncRef: MutableRefObject<boolean>;
  actionsRef: MutableRefObject<TextSearchFilterActions>;
  anchorNowRef: MutableRefObject<() => number>;
  sourceReturnRef: MutableRefObject<{
    docId: number;
    request: number;
    query: string;
    exclude: string;
    lineNum: number;
  } | null>;
  activeSearchIdRef: MutableRefObject<number>;
  activeFilterIdRef: MutableRefObject<number>;
  filterReadyRef: MutableRefObject<boolean>;
  pendingHitBatchRef: MutableRefObject<AnchorCoordinate[]>;
  flushedFirstBatchRef: MutableRefObject<boolean>;
  hitFlushTimerRef: MutableRefObject<number | null>;
  searchDebounceRef: MutableRefObject<number | null>;
  historyCommitTimerRef: MutableRefObject<number | null>;
  revealAnchorHitRef: MutableRefObject<boolean>;
  pendingFilterAnchorRef: MutableRefObject<{
    request: number;
    anchorLine: number;
    order: 'ascending' | 'descending';
    startIndex: number;
  } | null>;
  findRevealedRef: MutableRefObject<boolean>;
  searchHitsRef: MutableRefObject<AnchorCoordinate[]>;
  findContentRef: MutableRefObject<string | null>;
  windowRef: MutableRefObject<LogWindow | null>;
  filterChipSeqRef: MutableRefObject<number>;
  runSearchOrFilterRef: MutableRefObject<(opts: RunSearchOrFilterOptions) => Promise<void>>;
  runSearchOrFilter: (opts: RunSearchOrFilterOptions) => Promise<void>;
  scheduleDebouncedSearch: (opts: RunSearchOrFilterOptions) => void;
  cancelPendingSearchTimers: () => void;
  clearFilterViewState: () => void;
  resetBackendFilterIfActive: (wasActive: boolean) => void;
  invalidateContexts: () => void;
  restoreContexts: (contexts: ExpandedContexts) => void;
  loadFilteredViewport: (start: number, action: number) => Promise<void>;
  jumpFilterToAnchor: (line: number) => Promise<void>;
  stepSearchHit: (delta: number) => void;
  commitHistoryEntry: (entry: {
    mode: 'find' | 'filter';
    query: string;
    exclude: string;
    includeTerms?: FilterChipItem[];
    excludeTerms?: FilterChipItem[];
    combineMode?: FilterCombineMode;
    caseSens: boolean;
    regex: boolean;
    levels: string[];
  }) => void;
  handleCycleHistory: (delta: number) => void;
  handleCommitFilterChip: (kind: 'include' | 'exclude', rawTerm: string) => void;
  handleRemoveFilterChip: (kind: 'include' | 'exclude', chipId: string) => void;
}

export function useTextSearchLifecycle({
  docId,
  startLine,
  viewMode,
  setViewMode,
  focusedLine,
  setFocusedLine,
  searchOpen,
  setSearchOpen,
  searchMode,
  setSearchMode,
  searchQuery,
  setSearchQuery,
  excludeQuery,
  setExcludeQuery,
  includeChips,
  setIncludeChips,
  excludeChips,
  setExcludeChips,
  includeMode,
  setIncludeMode,
  caseSensitive,
  setCaseSensitive,
  useRegex,
  setUseRegex,
  selectedLevels,
  setSelectedLevels,
  includeStackTraces,
  setIncludeStackTraces,
  resultsDrawerOpen,
  setResultsDrawerOpen,
  filterStartIndex,
  setFilterStartIndex,
  filterSummary,
  setFilterSummary,
  setFilteredLines,
  setFilteredViewportStart,
  highlightRules,
  setHighlightRules,
  setNewHighlightInput,
  expandedContexts,
  trace,
  setTrace,
  setSearchHits,
  setActiveHitIdx,
  setSearchScanning,
  setSearchOutcome,
  setSearchError,
  setHistoryOpen,
  setHistoryCycleIdx,
  setFilterUpdating,
  searchInputRef,
  needsScrollSyncRef,
  actionsRef,
  anchorNowRef,
  sourceReturnRef,
  activeSearchIdRef,
  activeFilterIdRef,
  filterReadyRef,
  pendingHitBatchRef,
  flushedFirstBatchRef,
  hitFlushTimerRef,
  searchDebounceRef,
  historyCommitTimerRef,
  revealAnchorHitRef,
  pendingFilterAnchorRef,
  findRevealedRef,
  searchHitsRef,
  findContentRef,
  windowRef,
  filterChipSeqRef,
  runSearchOrFilterRef,
  runSearchOrFilter,
  scheduleDebouncedSearch,
  cancelPendingSearchTimers,
  clearFilterViewState,
  resetBackendFilterIfActive,
  invalidateContexts,
  restoreContexts,
  loadFilteredViewport,
  jumpFilterToAnchor,
  stepSearchHit,
  commitHistoryEntry,
  handleCycleHistory,
  handleCommitFilterChip,
  handleRemoveFilterChip,
}: UseTextSearchLifecycleOptions) {
  const handleSelectFindMode = useCallback(() => {
    cancelPendingSearchTimers();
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
    anchorNowRef,
    cancelPendingSearchTimers,
    caseSensitive,
    clearFilterViewState,
    excludeQuery,
    needsScrollSyncRef,
    runSearchOrFilter,
    searchQuery,
    selectedLevels,
    setSearchMode,
    useRegex,
  ]);

  const handleSelectFilterMode = useCallback(() => {
    cancelPendingSearchTimers();
    setSearchMode('filter');
    const saved = sourceReturnRef.current;
    sourceReturnRef.current = null;
    if (
      saved?.docId === docId &&
      saved.request === activeFilterIdRef.current &&
      saved.query === searchQuery &&
      saved.exclude === excludeQuery &&
      filterSummary?.active
    ) {
      needsScrollSyncRef.current = true;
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
    activeFilterIdRef,
    cancelPendingSearchTimers,
    caseSensitive,
    docId,
    excludeQuery,
    filterStartIndex,
    filterSummary,
    jumpFilterToAnchor,
    loadFilteredViewport,
    needsScrollSyncRef,
    runSearchOrFilter,
    searchQuery,
    selectedLevels,
    setFilterStartIndex,
    setSearchMode,
    setViewMode,
    sourceReturnRef,
    startLine,
    useRegex,
    viewMode,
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
      setHistoryCycleIdx,
      setSearchQuery,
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
      searchDebounceRef,
      searchMode,
      searchQuery,
      selectedLevels,
      setHistoryOpen,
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
    searchInputRef,
    searchMode,
    selectedLevels,
    setHistoryCycleIdx,
    setSearchQuery,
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
    setCaseSensitive,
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
    setUseRegex,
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
      setExcludeQuery,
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
    setExcludeQuery,
    useRegex,
  ]);

  const handleStopSearchScan = useCallback(() => {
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
  }, [
    activeSearchIdRef,
    flushedFirstBatchRef,
    hitFlushTimerRef,
    pendingHitBatchRef,
    revealAnchorHitRef,
    setSearchScanning,
  ]);

  const restoreSearchForDocSwitch = useCallback(
    (params: RestoreSearchStateParams) => {
      pendingFilterAnchorRef.current = null;
      findRevealedRef.current = false;
      revealAnchorHitRef.current = false;
      searchHitsRef.current = [];
      setTrace(null);
      findContentRef.current = null;
      windowRef.current = null;
      sourceReturnRef.current = null;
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
    },
    [
      activeFilterIdRef,
      activeSearchIdRef,
      filterChipSeqRef,
      filterReadyRef,
      findContentRef,
      findRevealedRef,
      flushedFirstBatchRef,
      historyCommitTimerRef,
      hitFlushTimerRef,
      invalidateContexts,
      pendingFilterAnchorRef,
      pendingHitBatchRef,
      revealAnchorHitRef,
      searchDebounceRef,
      searchHitsRef,
      setActiveHitIdx,
      setCaseSensitive,
      setExcludeChips,
      setExcludeQuery,
      setFilterStartIndex,
      setFilterSummary,
      setFilterUpdating,
      setFilteredLines,
      setFilteredViewportStart,
      setHighlightRules,
      setHistoryCycleIdx,
      setHistoryOpen,
      setIncludeChips,
      setIncludeMode,
      setIncludeStackTraces,
      setNewHighlightInput,
      setResultsDrawerOpen,
      setSearchError,
      setSearchHits,
      setSearchMode,
      setSearchOpen,
      setSearchOutcome,
      setSearchQuery,
      setSearchScanning,
      setSelectedLevels,
      setTrace,
      setUseRegex,
      sourceReturnRef,
      windowRef,
    ],
  );

  const retriggerRestoredSearch = useCallback(
    (params: RestoreSearchStateParams, anchorLine?: number, restoredContexts?: ExpandedContexts) => {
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
    },
    [runSearchOrFilterRef],
  );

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
      expandedContexts: Object.fromEntries(
        Object.entries(expandedContexts).map(([line, ctx]) => [
          line,
          {
            lines: [...ctx.lines],
            status: ctx.status === 'loading' ? (ctx.lines.length ? 'ready' : 'error') : ctx.status,
          },
        ]),
      ),
      focusedLine: focusedLine ? { ...focusedLine } : null,
    }),
    [
      caseSensitive,
      excludeChips,
      excludeQuery,
      expandedContexts,
      filterStartIndex,
      focusedLine,
      highlightRules,
      includeChips,
      includeMode,
      includeStackTraces,
      resultsDrawerOpen,
      searchMode,
      searchOpen,
      searchQuery,
      selectedLevels,
      trace,
      useRegex,
      windowRef,
    ],
  );

  const restoreSearchSnapshot = useCallback(
    (snapshot: SearchRoundTripSnapshot, anchorLine: number) => {
      cancelPendingSearchTimers();
      const { params } = snapshot;
      restoreSearchForDocSwitch(params);
      restoreContexts(snapshot.expandedContexts);
      setFocusedLine(snapshot.focusedLine);
      if (snapshot.trace && !snapshot.logWindow) {
        setSearchOpen(false);
        setSearchMode('filter');
        setViewMode('source');
        void runSearchOrFilterRef.current({
          trace: snapshot.trace,
          mode: 'filter',
          query: '',
          exclude: '',
          caseSens: true,
          regex: false,
          levels: [],
          includeTerms: [],
          excludeTerms: [],
          combineMode: 'all',
          timeRange: null,
          keepStacks: params.includeStackTraces,
          anchorLine,
          commitHistoryMode: 'none',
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
          initialFilterStartIndex: params.filterStartIndex,
          commitHistoryMode: 'none',
          restoredContexts: snapshot.expandedContexts,
        });
        return;
      }
      const hasCriteria = Boolean(
        params.searchQuery.trim() ||
          params.excludeQuery.trim() ||
          params.includeChips.some((c) => c.enabled && c.term.trim().length > 0) ||
          params.excludeChips.some((c) => c.enabled && c.term.trim().length > 0) ||
          params.selectedLevels.length > 0 ||
          params.timeRange !== null,
      );
      if (!hasCriteria) {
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
      cancelPendingSearchTimers,
      filterSummary?.active,
      needsScrollSyncRef,
      resetBackendFilterIfActive,
      restoreContexts,
      restoreSearchForDocSwitch,
      retriggerRestoredSearch,
      runSearchOrFilterRef,
      setFilterSummary,
      setFilteredLines,
      setFilteredViewportStart,
      setFocusedLine,
      setSearchMode,
      setSearchOpen,
      setViewMode,
      windowRef,
    ],
  );

  return {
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
    handleStopSearchScan,
    restoreSearchForDocSwitch,
    retriggerRestoredSearch,
    captureSearchSnapshot,
    restoreSearchSnapshot,
  };
}
