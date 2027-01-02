import {
  useCallback,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import type { FilterCombineMode, TextLineSlice, TextViewMode } from '../../types/text';
import type { ReadingProgress } from '../../utils/readingProgress';
import type { HighlightRule, HighlightSlot } from './utils/logHighlight';
import type { FilterChipItem } from './utils/textViewerHelpers';
import type { PendingRevealTarget, RunSearchOrFilterOptions, TextSearchFilterActions } from './useTextSearchFilter';

interface UseTextSearchHighlightAndChipsOptions {
  progress: ReadingProgress;
  docId: number;
  startLine: number;
  focusedLine: TextLineSlice | null;
  setFocusedLine: Dispatch<SetStateAction<TextLineSlice | null>>;
  viewMode: TextViewMode;
  setViewMode: Dispatch<SetStateAction<TextViewMode>>;
  searchMode: 'find' | 'filter';
  setSearchMode: Dispatch<SetStateAction<'find' | 'filter'>>;
  setSearchOpen: Dispatch<SetStateAction<boolean>>;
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
  useRegex: boolean;
  setUseRegex: Dispatch<SetStateAction<boolean>>;
  selectedLevels: string[];
  highlightRules: HighlightRule[];
  setHighlightRules: Dispatch<SetStateAction<HighlightRule[]>>;
  isFilterActive: boolean;
  setResultsDrawerOpen: Dispatch<SetStateAction<boolean>>;
  findNextIdRef: MutableRefObject<number>;
  pendingRevealRef: MutableRefObject<PendingRevealTarget | null>;
  needsScrollSyncRef: MutableRefObject<boolean>;
  actionsRef: MutableRefObject<TextSearchFilterActions>;
  cancelPendingSearchTimers: () => void;
  clearFilterViewState: () => void;
  upsertChipList: (existing: FilterChipItem[], termsToAdd: string[], fields?: string[]) => FilterChipItem[];
  runSearchOrFilter: (opts: RunSearchOrFilterOptions) => Promise<void>;
}

export function useTextSearchHighlightAndChips({
  progress,
  docId,
  startLine,
  focusedLine,
  setFocusedLine,
  viewMode,
  setViewMode,
  searchMode,
  setSearchMode,
  setSearchOpen,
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
  useRegex,
  setUseRegex,
  selectedLevels,
  highlightRules,
  setHighlightRules,
  isFilterActive,
  setResultsDrawerOpen,
  findNextIdRef,
  pendingRevealRef,
  needsScrollSyncRef,
  actionsRef,
  cancelPendingSearchTimers,
  clearFilterViewState,
  upsertChipList,
  runSearchOrFilter,
}: UseTextSearchHighlightAndChipsOptions) {
  const handleAddHighlightRule = useCallback(
    (rawPattern: string) => {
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
    },
    [setHighlightRules],
  );

  const handleToggleHighlightRule = useCallback(
    (id: string) => {
      setHighlightRules((prev) =>
        prev.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r)),
      );
    },
    [setHighlightRules],
  );

  const handleRemoveHighlightRule = useCallback(
    (id: string) => {
      setHighlightRules((prev) => prev.filter((r) => r.id !== id));
    },
    [setHighlightRules],
  );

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
      findNextIdRef,
      focusedLine?.line_number,
      pendingRevealRef,
      progress,
      setFocusedLine,
      setHighlightRules,
      setSearchMode,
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
      setExcludeChips,
      setExcludeQuery,
      setIncludeChips,
      setSearchQuery,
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
      setExcludeChips,
      setIncludeChips,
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
      setExcludeChips,
      setIncludeChips,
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
    setIncludeMode,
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
    setIncludeChips,
    setIncludeMode,
    setSearchMode,
    setSearchOpen,
    setSearchQuery,
    setUseRegex,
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
        const seeds = searchQuery.trim() ? [searchQuery, term] : [term];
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
        const seeds = excludeQuery.trim() ? [excludeQuery, term] : [term];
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
      setExcludeChips,
      setExcludeQuery,
      setIncludeChips,
      setSearchMode,
      setSearchOpen,
      setSearchQuery,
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
    setResultsDrawerOpen,
    setSearchMode,
    useRegex,
  ]);

  return {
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
  };
}
