import {
  useCallback,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import { engineClient } from '../../services/engineClient';
import type { FilterCombineMode, TextFilterSummary, TextViewMode } from '../../types/text';
import {
  clearUnpinnedHistory,
  recordSearchHistory,
  removeHistoryItem,
  saveSearchHistory,
  togglePinHistoryItem,
  type SearchHistoryItem,
  type SearchPreset,
} from './utils/searchHistory';
import type { FilterChipItem } from './utils/textViewerHelpers';
import {
  CONTEXT_MAX_LINES,
  CONTEXT_MAX_OPEN,
  CONTEXT_PAGE_LINES,
  type ExpandedContexts,
  type RunSearchOrFilterOptions,
  type TextSearchFilterActions,
} from './useTextSearchFilter';

const CONTEXT_MAX_INFLIGHT = 4;

interface UseTextFilterContextActionsOptions {
  docId: number;
  maxCols: number;
  viewMode: TextViewMode;
  setViewMode: Dispatch<SetStateAction<TextViewMode>>;
  searchQuery: string;
  excludeQuery: string;
  searchHistory: SearchHistoryItem[];
  historyCycleIdx: number;
  searchMode: 'find' | 'filter';
  includeChips: FilterChipItem[];
  excludeChips: FilterChipItem[];
  includeMode: FilterCombineMode;
  caseSensitive: boolean;
  useRegex: boolean;
  selectedLevels: string[];
  searchInputRef: RefObject<HTMLInputElement | null>;
  needsScrollSyncRef: MutableRefObject<boolean>;
  actionsRef: MutableRefObject<TextSearchFilterActions>;
  historyCommitTimerRef: MutableRefObject<number | null>;
  activeFilterIdRef: MutableRefObject<number>;
  filterReadyRef: MutableRefObject<boolean>;
  contextGenerationRef: MutableRefObject<number>;
  pendingContextRef: MutableRefObject<Map<number, object>>;
  activeContextReadsRef: MutableRefObject<number>;
  expandedContextsRef: MutableRefObject<ExpandedContexts>;
  contentEpochRef: MutableRefObject<string>;
  contextTotalsRef: MutableRefObject<{ totalLines: number; indexingComplete: boolean }>;
  sourceReturnRef: MutableRefObject<{
    docId: number;
    request: number;
    query: string;
    exclude: string;
    lineNum: number;
  } | null>;
  runSearchOrFilterRef: MutableRefObject<(opts: RunSearchOrFilterOptions) => Promise<void>>;
  replaceContexts: (contexts: ExpandedContexts) => void;
  cancelPendingSearchTimers: () => void;
  upsertChipList: (existing: FilterChipItem[], termsToAdd: string[], fields?: string[]) => FilterChipItem[];
  setSearchHistory: Dispatch<SetStateAction<SearchHistoryItem[]>>;
  setSearchOpen: Dispatch<SetStateAction<boolean>>;
  setSearchMode: Dispatch<SetStateAction<'find' | 'filter'>>;
  setSearchQuery: Dispatch<SetStateAction<string>>;
  setExcludeQuery: Dispatch<SetStateAction<string>>;
  setIncludeChips: Dispatch<SetStateAction<FilterChipItem[]>>;
  setExcludeChips: Dispatch<SetStateAction<FilterChipItem[]>>;
  setIncludeMode: Dispatch<SetStateAction<FilterCombineMode>>;
  setCaseSensitive: Dispatch<SetStateAction<boolean>>;
  setUseRegex: Dispatch<SetStateAction<boolean>>;
  setSelectedLevels: Dispatch<SetStateAction<string[]>>;
  setHistoryOpen: Dispatch<SetStateAction<boolean>>;
  setHistoryCycleIdx: Dispatch<SetStateAction<number>>;
  filterSummary?: TextFilterSummary | null;
}

export function useTextFilterContextActions({
  docId,
  maxCols,
  viewMode,
  setViewMode,
  searchQuery,
  excludeQuery,
  searchHistory,
  historyCycleIdx,
  searchMode,
  includeChips,
  excludeChips,
  includeMode,
  caseSensitive,
  useRegex,
  selectedLevels,
  searchInputRef,
  needsScrollSyncRef,
  actionsRef,
  historyCommitTimerRef,
  activeFilterIdRef,
  filterReadyRef,
  contextGenerationRef,
  pendingContextRef,
  activeContextReadsRef,
  expandedContextsRef,
  contentEpochRef,
  contextTotalsRef,
  sourceReturnRef,
  runSearchOrFilterRef,
  replaceContexts,
  cancelPendingSearchTimers,
  upsertChipList,
  setSearchHistory,
  setSearchOpen,
  setSearchMode,
  setSearchQuery,
  setExcludeQuery,
  setIncludeChips,
  setExcludeChips,
  setIncludeMode,
  setCaseSensitive,
  setUseRegex,
  setSelectedLevels,
  setHistoryOpen,
  setHistoryCycleIdx,
}: UseTextFilterContextActionsOptions) {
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
        .filter((c) => c.enabled && c.field)
        .map((c) => c.term);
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
    [setSearchHistory],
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
    [commitHistoryEntry, historyCommitTimerRef],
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
      void runSearchOrFilterRef.current({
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
    [
      cancelPendingSearchTimers,
      needsScrollSyncRef,
      runSearchOrFilterRef,
      searchInputRef,
      setCaseSensitive,
      setExcludeChips,
      setExcludeQuery,
      setHistoryCycleIdx,
      setHistoryOpen,
      setIncludeChips,
      setIncludeMode,
      setSearchMode,
      setSearchOpen,
      setSearchQuery,
      setSelectedLevels,
      setUseRegex,
      setViewMode,
      viewMode,
    ],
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
      void runSearchOrFilterRef.current({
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
      runSearchOrFilterRef,
      searchInputRef,
      setCaseSensitive,
      setExcludeChips,
      setExcludeQuery,
      setHistoryOpen,
      setIncludeChips,
      setIncludeMode,
      setSearchMode,
      setSearchOpen,
      setSearchQuery,
      setSelectedLevels,
      setUseRegex,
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
      void runSearchOrFilterRef.current({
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
      runSearchOrFilterRef,
      searchHistory,
      setCaseSensitive,
      setExcludeChips,
      setExcludeQuery,
      setHistoryCycleIdx,
      setIncludeChips,
      setIncludeMode,
      setSearchMode,
      setSearchQuery,
      setSelectedLevels,
      setUseRegex,
      setViewMode,
      upsertChipList,
      viewMode,
    ],
  );

  const handleToggleHistoryPin = useCallback(
    (id: string) => {
      setSearchHistory((prev) => {
        const next = togglePinHistoryItem(prev, id);
        saveSearchHistory(next);
        return next;
      });
    },
    [setSearchHistory],
  );

  const handleRemoveHistoryItem = useCallback(
    (id: string) => {
      setSearchHistory((prev) => {
        const next = removeHistoryItem(prev, id);
        saveSearchHistory(next);
        return next;
      });
    },
    [setSearchHistory],
  );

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
  }, [setSearchHistory]);

  const handleContextRead = useCallback(
    async (lineNum: number, mode: 'toggle' | 'more') => {
      const existing = expandedContextsRef.current[lineNum];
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
          docId,
          nextLine,
          before,
          after,
          0,
          maxCols,
        );
        if (!current()) return;
        const rows = Array.from(
          new Map(
            response
              .filter((row) => row.line_number >= lower && row.line_number <= upper)
              .map((row) => [row.line_number, row]),
          ).values(),
        ).sort((a, b) => a.line_number - b.line_number);
        if (
          !rows.length ||
          rows[0].line_number !== lower ||
          (!append && !rows.some((row) => row.line_number === lineNum)) ||
          rows.some((row, idx) => idx > 0 && row.line_number !== rows[idx - 1].line_number + 1)
        ) {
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
    [
      activeContextReadsRef,
      activeFilterIdRef,
      contentEpochRef,
      contextGenerationRef,
      contextTotalsRef,
      docId,
      expandedContextsRef,
      filterReadyRef,
      maxCols,
      pendingContextRef,
      replaceContexts,
    ],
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
      sourceReturnRef.current = {
        docId,
        request: activeFilterIdRef.current,
        query: searchQuery,
        exclude: excludeQuery,
        lineNum,
      };
      setSearchMode('find');
      setViewMode('source');
      needsScrollSyncRef.current = true;
      actionsRef.current.jumpToLine(lineNum);
    },
    [
      actionsRef,
      activeFilterIdRef,
      cancelPendingSearchTimers,
      docId,
      excludeQuery,
      needsScrollSyncRef,
      searchQuery,
      setSearchMode,
      setViewMode,
      sourceReturnRef,
    ],
  );

  return {
    commitHistoryEntry,
    scheduleHistoryCommit,
    handleApplyPreset,
    handleApplyHistoryItem,
    handleCycleHistory,
    handleToggleHistoryPin,
    handleRemoveHistoryItem,
    handleSaveCurrentHistory,
    handleClearRecentHistory,
    handleToggleContext,
    handleMoreContext,
    handleJumpFromFilteredToSource,
  };
}
