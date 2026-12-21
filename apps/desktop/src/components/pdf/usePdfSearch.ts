import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import type { PdfSurfaceHighlightRect } from './PdfPageSurface';
import { transformRectForRotation, type PdfRotation } from './pdfGeometry';
import { engineClient } from '../../services/engineClient';
import type { PdfSearchMatch, PdfSearchProgress } from '../../types/pdf';

export interface UsePdfSearchParams {
  progress: import('../../utils/readingProgress').ReadingProgress;
  docId: number;
  isDocReady: boolean;
  initialSearchOpen: boolean;
  initialSearchQuery: string;
  rotationRef: MutableRefObject<PdfRotation>;
  nextReqId: () => number;
  navigateWithHistory: (
    targetPage: number,
    targetNormY?: number | null,
    flashLanding?: boolean,
    targetNormX?: number | null,
    alreadyRotated?: boolean,
    action?: number,
  ) => void;
}

export function usePdfSearch({
  progress,
  docId,
  isDocReady,
  initialSearchOpen,
  initialSearchQuery,
  rotationRef,
  nextReqId,
  navigateWithHistory,
}: UsePdfSearchParams) {
  const [searchOpen, setSearchOpen] = useState<boolean>(initialSearchOpen);
  const [searchQuery, setSearchQuery] = useState<string>(initialSearchQuery);
  const [searchCaseSensitive, setSearchCaseSensitive] = useState<boolean>(false);
  const [searchWholeWord, setSearchWholeWord] = useState<boolean>(false);
  const [searching, setSearching] = useState<boolean>(false);
  const [searchProgress, setSearchProgress] = useState<{ scanned: number; total: number } | null>(
    null,
  );
  const [highlightsMuted, setHighlightsMuted] = useState<boolean>(false);
  const [searchMatches, setSearchMatches] = useState<PdfSearchMatch[]>([]);
  const [searchTruncated, setSearchTruncated] = useState<boolean>(false);
  const [searchScannedNoText, setSearchScannedNoText] = useState<boolean>(false);
  const [activeMatchIdx, setActiveMatchIdx] = useState<number>(0);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const activeSearchIdRef = useRef<number>(0);
  const settledSearchIdRef = useRef<number>(0);
  const searchDebounceRef = useRef<number | null>(null);
  const lastExecutedSearchRef = useRef<{
    query: string;
    caseSensitive: boolean;
    wholeWord: boolean;
  } | null>(null);
  const restoredSearchTriggeredRef = useRef<boolean>(false);
  const userSelectedMatchRef = useRef<boolean>(false);
  const activeMatchIdxRef = useRef<number>(0);
  const lastNonEmptyQueryRef = useRef<string>('');
  activeMatchIdxRef.current = activeMatchIdx;
  if (searchQuery.trim()) {
    lastNonEmptyQueryRef.current = searchQuery.trim();
  }

  useEffect(() => {
    return () => {
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const prevId = activeSearchIdRef.current;
    if (prevId > 0) {
      activeSearchIdRef.current = nextReqId();
      void engineClient.requestCancel(prevId);
    }
    setSearching(false);
    setSearchMatches([]);
    setSearchTruncated(false);
    setSearchScannedNoText(false);
    setSearchProgress(null);
    setHighlightsMuted(false);
    setActiveMatchIdx(0);
    userSelectedMatchRef.current = false;
    lastExecutedSearchRef.current = null;
    lastNonEmptyQueryRef.current = '';
    restoredSearchTriggeredRef.current = false;
  }, [docId, nextReqId]);

  const handleSearchProgressEvent = useCallback(
    (evtDocId: number, requestId: number, progress: PdfSearchProgress) => {
      if (evtDocId !== docId || requestId !== activeSearchIdRef.current || requestId === settledSearchIdRef.current) return;
      setSearchProgress({ scanned: progress.scanned_pages, total: progress.total_pages });
      if (progress.matches.length > 0) {
        setSearchMatches((prev) => [...prev, ...progress.matches]);
      }
      if (progress.truncated) {
        setSearchTruncated(true);
      }
    },
    [docId],
  );

  const focusSearchMatch = useCallback(
    (matches: PdfSearchMatch[], idx: number, fromUser = true, action?: number) => {
      const target = matches[idx];
      if (!target) return;
      if (fromUser) {
        userSelectedMatchRef.current = true;
      }
      setHighlightsMuted(false);
      setActiveMatchIdx(idx);
      const firstRect = target.rects[0];
      const transformed = firstRect
        ? transformRectForRotation(firstRect, rotationRef.current)
        : null;
      navigateWithHistory(target.page_index, transformed?.y, false, transformed?.x, true, action);
    },
    [rotationRef, navigateWithHistory],
  );

  const closeSearchAndReset = useCallback(() => {
    const prevId = activeSearchIdRef.current;
    activeSearchIdRef.current = nextReqId();
    if (prevId > 0) {
      void engineClient.requestCancel(prevId);
    }
    setSearchOpen(false);
    setSearchQuery('');
    setSearchMatches([]);
    setSearchTruncated(false);
    setSearchScannedNoText(false);
    setSearchProgress(null);
    setHighlightsMuted(false);
    setSearching(false);
    setActiveMatchIdx(0);
    lastExecutedSearchRef.current = null;
  }, [nextReqId]);

  const executeDetailedSearch = useCallback(
    async (q: string, caseSensitive: boolean, wholeWord: boolean, autoJump = true, action = progress.reserve()) => {
      if (activeSearchIdRef.current > 0) {
        await engineClient.requestCancel(activeSearchIdRef.current);
      }
      const nextId = nextReqId();
      activeSearchIdRef.current = nextId;
      const trimmed = q.trim();
      userSelectedMatchRef.current = false;
      setSearchMatches([]);
      setSearchTruncated(false);
      setSearchScannedNoText(false);
      setSearchProgress(null);
      setHighlightsMuted(false);
      setActiveMatchIdx(0);
      if (!trimmed) {
        lastExecutedSearchRef.current = null;
        setSearching(false);
        return;
      }
      setSearching(true);
      try {
        const res = await engineClient.pdfSearchDetailed(
          docId,
          trimmed,
          caseSensitive,
          wholeWord,
          nextId,
        );
        if (activeSearchIdRef.current !== nextId) return;
        lastExecutedSearchRef.current = { query: trimmed, caseSensitive, wholeWord };
        setSearchMatches(res.matches);
        setSearchTruncated(res.truncated);
        setSearchScannedNoText(Boolean(res.scanned_no_text));
        const shouldAutoSelectFirst =
          !userSelectedMatchRef.current || activeMatchIdxRef.current >= res.matches.length;
        if (shouldAutoSelectFirst) {
          setActiveMatchIdx(0);
          if (autoJump && res.matches.length > 0 && progress.current() < action) {
            focusSearchMatch(res.matches, 0, false, action);
          }
        }
      } catch {
        // Cancelled or failed search ignored cleanly
      } finally {
        if (activeSearchIdRef.current === nextId) {
          // The final response contains every hit. Progress can arrive on the event
          // channel after the response and would otherwise append those hits twice.
          settledSearchIdRef.current = nextId;
          setSearching(false);
          setSearchProgress(null);
        }
      }
    },
    [docId, nextReqId, focusSearchMatch, progress],
  );

  // Re-run persisted search query once when restoring a tab with an active query
  useEffect(() => {
    if (!isDocReady || restoredSearchTriggeredRef.current) return;
    restoredSearchTriggeredRef.current = true;
    if (searchOpen && searchQuery.trim()) {
      void executeDetailedSearch(searchQuery, searchCaseSensitive, searchWholeWord, false, 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDocReady]);

  const scheduleSearch = useCallback(
    (q: string, caseSensitive: boolean, wholeWord: boolean, immediate = false) => {
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
      if (immediate || !q.trim()) {
        void executeDetailedSearch(q, caseSensitive, wholeWord);
        return;
      }
      const action = progress.reserve();
      searchDebounceRef.current = window.setTimeout(() => {
        searchDebounceRef.current = null;
        void executeDetailedSearch(q, caseSensitive, wholeWord, true, action);
      }, 180);
    },
    [executeDetailedSearch, progress],
  );

  const stopSearch = useCallback(() => {
    const prevId = activeSearchIdRef.current;
    activeSearchIdRef.current = nextReqId();
    if (prevId > 0) {
      void engineClient.requestCancel(prevId);
    }
    setSearching(false);
    setSearchProgress(null);
  }, [nextReqId]);

  const stepSearchHit = useCallback(
    (delta: number) => {
      if (searchMatches.length === 0) return;
      const nextIdx = (activeMatchIdx + delta + searchMatches.length) % searchMatches.length;
      focusSearchMatch(searchMatches, nextIdx);
    },
    [searchMatches, activeMatchIdx, focusSearchMatch],
  );

  const openSearchAndFocus = useCallback(() => {
    setSearchOpen(true);
    window.setTimeout(() => searchInputRef.current?.focus(), 0);
  }, []);

  const handleF3Step = useCallback(
    (delta: -1 | 1) => {
      if (searchOpen) {
        if (searchMatches.length > 0) {
          stepSearchHit(delta);
        } else if (searchQuery.trim()) {
          void executeDetailedSearch(searchQuery, searchCaseSensitive, searchWholeWord);
        } else {
          openSearchAndFocus();
        }
        return;
      }
      const historyQuery = searchQuery.trim() || lastNonEmptyQueryRef.current;
      if (historyQuery) {
        setSearchOpen(true);
        setSearchQuery(historyQuery);
        void executeDetailedSearch(historyQuery, searchCaseSensitive, searchWholeWord);
        return;
      }
      openSearchAndFocus();
    },
    [
      searchOpen,
      searchMatches.length,
      searchQuery,
      searchCaseSensitive,
      searchWholeWord,
      stepSearchHit,
      executeDetailedSearch,
      openSearchAndFocus,
    ],
  );

  const handleSearchEnter = useCallback(
    (shiftKey = false) => {
      const trimmed = searchQuery.trim();
      if (!trimmed) return;
      const last = lastExecutedSearchRef.current;
      const matchesUpToDate =
        last !== null &&
        last.query === trimmed &&
        last.caseSensitive === searchCaseSensitive &&
        last.wholeWord === searchWholeWord;
      if ((matchesUpToDate || searching) && searchMatches.length > 0) {
        stepSearchHit(shiftKey ? -1 : 1);
      } else {
        scheduleSearch(searchQuery, searchCaseSensitive, searchWholeWord, true);
      }
    },
    [
      searchQuery,
      searchCaseSensitive,
      searchWholeWord,
      searching,
      searchMatches.length,
      stepSearchHit,
      scheduleSearch,
    ],
  );

  const handleQueryChange = useCallback(
    (q: string) => {
      setSearchQuery(q);
      scheduleSearch(q, searchCaseSensitive, searchWholeWord);
    },
    [scheduleSearch, searchCaseSensitive, searchWholeWord],
  );

  const toggleCaseSensitive = useCallback(() => {
    const next = !searchCaseSensitive;
    setSearchCaseSensitive(next);
    if (searchQuery.trim()) {
      scheduleSearch(searchQuery, next, searchWholeWord, true);
    }
  }, [searchCaseSensitive, searchQuery, searchWholeWord, scheduleSearch]);

  const toggleWholeWord = useCallback(() => {
    const next = !searchWholeWord;
    setSearchWholeWord(next);
    if (searchQuery.trim()) {
      scheduleSearch(searchQuery, searchCaseSensitive, next, true);
    }
  }, [searchWholeWord, searchQuery, searchCaseSensitive, scheduleSearch]);

  const toggleSearch = useCallback(() => {
    if (searchOpen) {
      closeSearchAndReset();
    } else {
      openSearchAndFocus();
    }
  }, [searchOpen, closeSearchAndReset, openSearchAndFocus]);

  const searchFromSelection = useCallback(
    (cleanText: string) => {
      setSearchOpen(true);
      setSearchQuery(cleanText);
      scheduleSearch(cleanText, searchCaseSensitive, searchWholeWord, true);
      window.setTimeout(() => searchInputRef.current?.focus(), 0);
    },
    [scheduleSearch, searchCaseSensitive, searchWholeWord],
  );

  const toggleMuteHighlights = useCallback(() => {
    setHighlightsMuted((m) => !m);
  }, []);

  const highlightsByPage = useMemo(() => {
    const map = new Map<number, PdfSurfaceHighlightRect[]>();
    for (let i = 0; i < searchMatches.length; i += 1) {
      const m = searchMatches[i];
      const active = i === activeMatchIdx;
      let list = map.get(m.page_index);
      if (!list) {
        list = [];
        map.set(m.page_index, list);
      }
      for (const rect of m.rects) {
        list.push({ rect, active });
      }
    }
    return map;
  }, [searchMatches, activeMatchIdx]);

  return {
    searchInputRef,
    searchOpen,
    searchQuery,
    searchCaseSensitive,
    searchWholeWord,
    searching,
    searchProgress,
    highlightsMuted,
    searchMatches,
    searchTruncated,
    searchScannedNoText,
    activeMatchIdx,
    highlightsByPage,
    focusSearchMatch,
    closeSearchAndReset,
    stopSearch,
    stepSearchHit,
    handleF3Step,
    handleSearchEnter,
    handleQueryChange,
    toggleCaseSensitive,
    toggleWholeWord,
    openSearchAndFocus,
    toggleSearch,
    searchFromSelection,
    toggleMuteHighlights,
    handleSearchProgressEvent,
  };
}
