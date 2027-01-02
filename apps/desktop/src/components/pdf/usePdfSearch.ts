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
import { useDocumentFind } from '../../features/find/useDocumentFind';
import type { FindRunContext } from '../../features/find/findSession';
import {
  notifyFindCapabilityChanged,
  type FindCapability,
} from '../../viewers/findCapability';
import type { PdfSearchMatch, PdfSearchProgress } from '../../types/pdf';

export interface UsePdfSearchParams {
  progress: import('../../utils/readingProgress').ReadingProgress;
  docId: number;
  viewId?: string | null;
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
  viewId,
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
  const [highlightsMuted, setHighlightsMuted] = useState<boolean>(false);
  const [searchScannedNoText, setSearchScannedNoText] = useState<boolean>(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const activeSearchIdRef = useRef<number>(0);
  const lastSearchIdRef = useRef<number>(0);
  const activeRunCtxRef = useRef<FindRunContext<PdfSearchMatch> | null>(null);
  const lastExecutedSearchRef = useRef<{
    query: string;
    caseSensitive: boolean;
    wholeWord: boolean;
  } | null>(null);
  const restoredSearchTriggeredRef = useRef<boolean>(false);
  const lastNonEmptyQueryRef = useRef<string>('');
  const capabilityRef = useRef<FindCapability>({
    open: () => {},
    toggle: () => {},
    close: () => {},
    step: () => {},
    isOpen: () => false,
  });

  const stableCapability = useMemo<FindCapability>(
    () => ({
      open: () => capabilityRef.current.open(),
      toggle: () => capabilityRef.current.toggle(),
      close: () => capabilityRef.current.close(),
      step: (delta) => capabilityRef.current.step?.(delta),
      isOpen: () => capabilityRef.current.isOpen?.() ?? false,
    }),
    [],
  );

  const { session: findSession, snapshot: findSnap } = useDocumentFind<PdfSearchMatch>({
    docId,
    viewId,
    capability: viewId ? stableCapability : null,
  });

  const searching = findSnap.status === 'scanning';
  const searchProgress = findSnap.progress;
  const searchMatches = findSnap.hits;
  const searchTruncated = findSnap.truncated;
  const activeMatchIdx = findSnap.activeIndex;
  const activeMatchIdxRef = useRef<number>(activeMatchIdx);
  activeMatchIdxRef.current = activeMatchIdx;
  if (searchQuery.trim()) {
    lastNonEmptyQueryRef.current = searchQuery.trim();
  }

  useEffect(() => {
    notifyFindCapabilityChanged();
  }, [searchOpen]);

  useEffect(() => {
    activeSearchIdRef.current = 0;
    lastSearchIdRef.current = 0;
    activeRunCtxRef.current = null;
    setSearchScannedNoText(false);
    setHighlightsMuted(false);
    lastExecutedSearchRef.current = null;
    lastNonEmptyQueryRef.current = '';
    restoredSearchTriggeredRef.current = false;
  }, [docId]);

  const handleSearchProgressEvent = useCallback(
    (evtDocId: number, requestId: number, prog: PdfSearchProgress) => {
      const runCtx = activeRunCtxRef.current;
      if (
        evtDocId !== docId ||
        requestId !== activeSearchIdRef.current ||
        !runCtx ||
        !runCtx.isCurrent()
      ) {
        return;
      }
      runCtx.setProgress({ scanned: prog.scanned_pages, total: prog.total_pages });
      if (prog.matches.length > 0 || prog.truncated) {
        runCtx.appendHits(prog.matches, { truncated: prog.truncated ? true : undefined });
      }
    },
    [docId],
  );

  const focusSearchMatch = useCallback(
    (matches: PdfSearchMatch[], idx: number, fromUser = true, action?: number) => {
      const target = matches[idx];
      if (!target) return;
      findSession.select(idx, fromUser);
      setHighlightsMuted(false);
      const firstRect = target.rects[0];
      const transformed = firstRect
        ? transformRectForRotation(firstRect, rotationRef.current)
        : null;
      navigateWithHistory(target.page_index, transformed?.y, false, transformed?.x, true, action);
    },
    [findSession, rotationRef, navigateWithHistory],
  );

  const closeSearchAndReset = useCallback(() => {
    const prevId = activeSearchIdRef.current || lastSearchIdRef.current;
    activeSearchIdRef.current = 0;
    lastSearchIdRef.current = 0;
    activeRunCtxRef.current = null;
    findSession.reset();
    if (prevId > 0) {
      void engineClient.requestCancel(prevId);
    }
    setSearchOpen(false);
    setSearchQuery('');
    setSearchScannedNoText(false);
    setHighlightsMuted(false);
    lastExecutedSearchRef.current = null;
  }, [findSession]);

  const executeDetailedSearch = useCallback(
    (
      q: string,
      caseSensitive: boolean,
      wholeWord: boolean,
      autoJump = true,
      action = progress.reserve(),
      debounceMs = 0,
    ) => {
      const trimmed = q.trim();
      setSearchScannedNoText(false);
      setHighlightsMuted(false);
      if (!trimmed) {
        activeSearchIdRef.current = 0;
        activeRunCtxRef.current = null;
        lastExecutedSearchRef.current = null;
        findSession.reset();
        return;
      }
      findSession.run(
        async (ctx) => {
          const nextId = nextReqId();
          activeSearchIdRef.current = nextId;
          lastSearchIdRef.current = nextId;
          activeRunCtxRef.current = ctx;
          ctx.onCancel(() => {
            if (activeSearchIdRef.current === nextId) {
              activeSearchIdRef.current = 0;
              activeRunCtxRef.current = null;
            }
            void engineClient.requestCancel(nextId);
          });
          try {
            const res = await engineClient.pdfSearchDetailed(
              docId,
              trimmed,
              caseSensitive,
              wholeWord,
              nextId,
            );
            if (!ctx.isCurrent()) return;
            lastExecutedSearchRef.current = { query: trimmed, caseSensitive, wholeWord };
            setSearchScannedNoText(Boolean(res.scanned_no_text));
            const prevSnap = findSession.getSnapshot();
            ctx.setHits(res.matches, { truncated: res.truncated, totalHits: res.matches.length });
            // Finish before jumping so late progress events can never append duplicate hits.
            ctx.finish({ truncated: res.truncated, totalHits: res.matches.length });
            if (activeSearchIdRef.current === nextId) {
              activeSearchIdRef.current = 0;
              activeRunCtxRef.current = null;
            }
            const shouldAutoSelectFirst =
              !prevSnap.userSelected || prevSnap.activeIndex >= res.matches.length;
            if (shouldAutoSelectFirst) {
              if (autoJump && res.matches.length > 0 && progress.current() < action) {
                focusSearchMatch(res.matches, 0, false, action);
              }
            }
          } catch {
            // Cancelled or failed search settles cleanly without surfacing transient aborts.
            if (ctx.isCurrent()) {
              ctx.finish({ error: true });
            }
            if (activeSearchIdRef.current === nextId) {
              activeSearchIdRef.current = 0;
              activeRunCtxRef.current = null;
            }
          }
        },
        { debounceMs },
      );
    },
    [docId, findSession, nextReqId, focusSearchMatch, progress],
  );

  // Re-run persisted search query once when restoring a tab with an active query
  useEffect(() => {
    if (!isDocReady || restoredSearchTriggeredRef.current) return;
    restoredSearchTriggeredRef.current = true;
    if (searchOpen && searchQuery.trim()) {
      executeDetailedSearch(searchQuery, searchCaseSensitive, searchWholeWord, false, 0, 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDocReady]);

  const scheduleSearch = useCallback(
    (q: string, caseSensitive: boolean, wholeWord: boolean, immediate = false) => {
      if (immediate || !q.trim()) {
        executeDetailedSearch(q, caseSensitive, wholeWord, true, progress.reserve(), 0);
        return;
      }
      executeDetailedSearch(q, caseSensitive, wholeWord, true, progress.reserve(), 180);
    },
    [executeDetailedSearch, progress],
  );

  const stopSearch = useCallback(() => {
    activeSearchIdRef.current = 0;
    activeRunCtxRef.current = null;
    findSession.cancel();
  }, [findSession]);

  const stepSearchHit = useCallback(
    (delta: number) => {
      const normalizedDelta: -1 | 1 = delta < 0 ? -1 : 1;
      if (findSession.getSnapshot().hits.length === 0) return;
      if (Math.abs(delta) === 1) {
        const stepped = findSession.step(normalizedDelta);
        if (!stepped) return;
        focusSearchMatch(findSession.getSnapshot().hits, stepped.index);
        return;
      }
      const len = findSession.getSnapshot().hits.length;
      const nextIdx = (activeMatchIdx + delta + len) % len;
      focusSearchMatch(findSession.getSnapshot().hits, nextIdx);
    },
    [findSession, activeMatchIdx, focusSearchMatch],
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

  capabilityRef.current = {
    open: openSearchAndFocus,
    toggle: toggleSearch,
    close: closeSearchAndReset,
    step: handleF3Step,
    isOpen: () => searchOpen,
  };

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
