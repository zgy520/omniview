import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import {
  blockedSourceReasonFromError,
  subscribeResourceStatus,
  subscribeSourceChangedBlocked,
  type BlockedSourceReason,
} from '../../services/externalChangeRegistry';
import type { OfficeDocumentInfo } from '../../types/engine';
import type { ReadingProgress } from '../../utils/readingProgress';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { colIndexToLetters } from './officeHelpers';
import type { CellSelectionRange } from './spreadsheetCache';
import type { SheetMetaSnapshot } from './useSpreadsheetDataCache';

export type SheetSearchScope = 'current' | 'all_visible';

export interface WorkbookSearchHit {
  docId: number;
  sheetIndex: number;
  sheetName: string;
  row: number;
  col: number;
  value: string;
  address: string;
}

export interface SheetJumpTarget {
  sheetIndex: number;
  row: number;
  col: number;
  seq: number;
}

const MAX_WORKBOOK_HITS = 500;

interface UseSpreadsheetSearchOptions {
  docId: number;
  info: OfficeDocumentInfo;
  sheetIndex: number;
  sheetMeta: SheetMetaSnapshot | null;
  jump?: SheetJumpTarget | null;
  progress?: ReadingProgress;
  rangeError: boolean;
  freezeRows: number;
  freezeCols: number;
  selectedRow: number;
  selectedCol: number;
  rowStart: number;
  colStart: number;
  hiddenCols: Set<number>;
  hiddenRows: Set<number>;
  searchInputRef: RefObject<HTMLInputElement | null>;
  scrollerRef: RefObject<HTMLDivElement | null>;
  restoreClampedRef: MutableRefObject<boolean>;
  initialScrollSyncedRef: MutableRefObject<boolean>;
  f3StepRef: MutableRefObject<(delta: -1 | 1) => void>;
  physicalRow: (row: number) => number;
  viewRow: (row: number) => number;
  setSheetMeta: Dispatch<SetStateAction<SheetMetaSnapshot | null>>;
  setRangeError: Dispatch<SetStateAction<boolean>>;
  setSheetIndex: Dispatch<SetStateAction<number>>;
  setFreezeOverride: Dispatch<SetStateAction<boolean | null>>;
  setRowStart: Dispatch<SetStateAction<number>>;
  setColStart: Dispatch<SetStateAction<number>>;
  setNativeColWidths: Dispatch<SetStateAction<Record<number, number>>>;
  setNativeRowHeights: Dispatch<SetStateAction<Record<number, number>>>;
  setHiddenCols: Dispatch<SetStateAction<Set<number>>>;
  setHiddenRows: Dispatch<SetStateAction<Set<number>>>;
  setSelection: Dispatch<SetStateAction<CellSelectionRange>>;
  setHiddenHit: Dispatch<SetStateAction<boolean>>;
  onStateChange: (
    patch: {
      sheetIndex?: number;
      selectedRow?: number;
      selectedCol?: number;
      scrollRowStart?: number;
      scrollColStart?: number;
      freezeHeader?: boolean;
    },
    action?: number,
  ) => void;
}

export function useSpreadsheetSearch({
  docId,
  info,
  sheetIndex,
  sheetMeta,
  jump,
  progress,
  rangeError,
  freezeRows,
  freezeCols,
  selectedRow,
  selectedCol,
  rowStart,
  colStart,
  hiddenCols,
  hiddenRows,
  searchInputRef,
  scrollerRef,
  restoreClampedRef,
  initialScrollSyncedRef,
  f3StepRef,
  physicalRow,
  viewRow,
  setSheetMeta,
  setRangeError,
  setSheetIndex,
  setFreezeOverride,
  setRowStart,
  setColStart,
  setNativeColWidths,
  setNativeRowHeights,
  setHiddenCols,
  setHiddenRows,
  setSelection,
  setHiddenHit,
  onStateChange,
}: UseSpreadsheetSearchOptions) {
  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [searchScope, setSearchScope] = useState<SheetSearchScope>('current');
  const searchScopeRef = useRef<SheetSearchScope>('current');
  searchScopeRef.current = searchScope;
  const [searchHits, setSearchHits] = useState<WorkbookSearchHit[]>([]);
  const [searchTotalHits, setSearchTotalHits] = useState<number>(0);
  const [searchTruncated, setSearchTruncated] = useState<boolean>(false);
  const [searchSearching, setSearchSearching] = useState<boolean>(false);
  const [searchProgress, setSearchProgress] = useState<{ done: number; total: number } | null>(null);
  const [searchFailedSheets, setSearchFailedSheets] = useState<string[]>([]);
  const [searchStale, setSearchStale] = useState<boolean>(false);
  const [searchStaleReason, setSearchStaleReason] = useState<BlockedSourceReason | null>(null);
  const [searchTotalAtLeast, setSearchTotalAtLeast] = useState<boolean>(false);
  const [searchCompleted, setSearchCompleted] = useState<boolean>(false);
  const [searchError, setSearchError] = useState<boolean>(false);
  const [activeHitIdx, setActiveHitIdx] = useState<number>(0);
  const searchSeqRef = useRef<number>(0);
  const activeSearchReqIdRef = useRef<number | null>(null);
  const searchedQueryRef = useRef<string>('');
  const searchedScopeRef = useRef<SheetSearchScope>('current');
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;
  const pendingSearchJumpRef = useRef<{
    targetSheet: number;
    origin: {
      sheetIndex: number;
      row: number;
      col: number;
      scrollRowStart: number;
      scrollColStart: number;
    };
  } | null>(null);

  const cancelActiveSearch = useCallback(() => {
    searchSeqRef.current += 1;
    const reqId = activeSearchReqIdRef.current;
    activeSearchReqIdRef.current = null;
    if (reqId !== null) {
      void engineClient.requestCancel(reqId).catch(() => {});
    }
    setSearchSearching(false);
    setSearchProgress(null);
  }, []);

  const clearSearchResults = useCallback(() => {
    searchedQueryRef.current = '';
    setSearchHits([]);
    setSearchTotalHits(0);
    setSearchTruncated(false);
    setSearchError(false);
    setSearchFailedSheets([]);
    setSearchCompleted(false);
    setSearchStale(false);
    setSearchStaleReason(null);
    setSearchTotalAtLeast(false);
    setActiveHitIdx(0);
  }, []);

  const closeSearchBar = useCallback(() => {
    cancelActiveSearch();
    setSearchOpen(false);
  }, [cancelActiveSearch]);

  useEffect(() => {
    if (!searchOpen) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      closeSearchBar();
      return true;
    });
  }, [searchOpen, closeSearchBar]);

  useEffect(() => {
    const invalidate = (reason: BlockedSourceReason | null) => {
      cancelActiveSearch();
      setSearchHits([]);
      setSearchTotalHits(0);
      setSearchTruncated(false);
      setSearchTotalAtLeast(false);
      setSearchCompleted(false);
      setSearchStale(true);
      setSearchStaleReason(reason);
    };
    const offBlocked = subscribeSourceChangedBlocked((blockedDocId, reason) => {
      if (blockedDocId === docId) invalidate(reason);
    });
    const offStatus = subscribeResourceStatus((status) => {
      if (status.doc_id !== docId) return;
      if (status.availability === 'missing' || status.read_access === 'missing') {
        invalidate('missing');
      } else if (status.availability === 'access_denied' || status.read_access === 'access_denied') {
        invalidate('access_denied');
      } else if (
        status.availability === 'temporarily_unavailable' ||
        status.read_access === 'temporarily_unavailable'
      ) {
        invalidate('sharing_violation');
      } else if (
        status.change === 'modified' ||
        status.change === 'replaced' ||
        status.change === 'indeterminate'
      ) {
        invalidate('source_changed');
      }
    });
    return () => {
      offBlocked();
      offStatus();
    };
  }, [docId, cancelActiveSearch]);

  useEffect(() => {
    return () => {
      cancelActiveSearch();
    };
  }, [docId, cancelActiveSearch]);

  const applySheetSwitch = useCallback(
    (
      nextSheetIndex: number,
      target: {
        row: number;
        col: number;
        scrollRowStart: number;
        scrollColStart: number;
        action?: number;
      },
    ) => {
      restoreClampedRef.current = false;
      setSheetMeta(null);
      setRangeError(false);
      setSheetIndex(nextSheetIndex);
      setFreezeOverride(null);
      setRowStart(target.scrollRowStart);
      setColStart(target.scrollColStart);
      setNativeColWidths({});
      setNativeRowHeights({});
      setHiddenCols(new Set());
      setHiddenRows(new Set());
      setSelection({
        startRow: target.row,
        startCol: target.col,
        endRow: target.row,
        endCol: target.col,
      });
      if (target.scrollRowStart === 0 && target.scrollColStart === 0 && scrollerRef.current) {
        scrollerRef.current.scrollTop = 0;
        scrollerRef.current.scrollLeft = 0;
      } else {
        initialScrollSyncedRef.current = false;
      }
      const nextState = {
        sheetIndex: nextSheetIndex,
        selectedRow: target.row,
        selectedCol: target.col,
        scrollRowStart: target.scrollRowStart,
        scrollColStart: target.scrollColStart,
      };
      if (target.action !== undefined) {
        onStateChange(nextState, target.action);
      } else {
        onStateChange(nextState);
      }
    },
    [
      initialScrollSyncedRef,
      onStateChange,
      restoreClampedRef,
      scrollerRef,
      setColStart,
      setFreezeOverride,
      setHiddenCols,
      setHiddenRows,
      setNativeColWidths,
      setNativeRowHeights,
      setRangeError,
      setRowStart,
      setSelection,
      setSheetIndex,
      setSheetMeta,
    ],
  );

  const showSearchHit = useCallback(
    (hit: Pick<WorkbookSearchHit, 'docId' | 'sheetIndex' | 'row' | 'col'>, action?: number) => {
      if (hit.docId !== docId) return;
      if (action !== undefined && progress && progress.current() >= action) return;
      const scrollRowStart = Math.max(0, hit.row - Math.max(2, freezeRows));
      const scrollColStart = Math.max(0, hit.col - Math.max(1, freezeCols));
      if (hit.sheetIndex !== sheetIndex) {
        pendingSearchJumpRef.current = {
          targetSheet: hit.sheetIndex,
          origin: {
            sheetIndex,
            row: physicalRow(selectedRow),
            col: selectedCol,
            scrollRowStart: physicalRow(rowStart),
            scrollColStart: colStart,
          },
        };
        setHiddenHit(false);
        applySheetSwitch(hit.sheetIndex, {
          row: hit.row,
          col: hit.col,
          scrollRowStart,
          scrollColStart,
          action,
        });
        return;
      }
      const row = viewRow(hit.row);
      const hidden = row < 0 || hiddenRows.has(hit.row) || hiddenCols.has(hit.col);
      setHiddenHit(hidden);
      if (hidden) return;
      setSelection({ startRow: row, startCol: hit.col, endRow: row, endCol: hit.col });
      setRowStart(Math.max(0, row - Math.max(2, freezeRows)));
      setColStart(scrollColStart);
      initialScrollSyncedRef.current = false;
      onStateChange(
        { selectedRow: hit.row, selectedCol: hit.col, scrollRowStart, scrollColStart },
        action,
      );
    },
    [
      applySheetSwitch,
      colStart,
      docId,
      freezeCols,
      freezeRows,
      hiddenCols,
      hiddenRows,
      initialScrollSyncedRef,
      onStateChange,
      physicalRow,
      progress,
      rowStart,
      selectedCol,
      selectedRow,
      setColStart,
      setHiddenHit,
      setRowStart,
      setSelection,
      sheetIndex,
      viewRow,
    ],
  );

  const showJumpRef = useRef((_jump: SheetJumpTarget) => {});
  showJumpRef.current = ({ sheetIndex: target, row, col }) => {
    const size = target === sheetIndex ? sheetMeta : null;
    showSearchHit({
      docId,
      sheetIndex: target,
      row: size && size.totalRows > 0 ? Math.min(row, size.totalRows - 1) : row,
      col: size && size.totalCols > 0 ? Math.min(col, size.totalCols - 1) : col,
    });
  };
  useEffect(() => {
    if (jump) showJumpRef.current(jump);
  }, [jump]);

  useEffect(() => {
    const pending = pendingSearchJumpRef.current;
    if (!pending || pending.targetSheet !== sheetIndex) return;
    if (rangeError) {
      pendingSearchJumpRef.current = null;
      setSearchError(true);
      applySheetSwitch(pending.origin.sheetIndex, {
        row: pending.origin.row,
        col: pending.origin.col,
        scrollRowStart: pending.origin.scrollRowStart,
        scrollColStart: pending.origin.scrollColStart,
      });
    } else if (sheetMeta) {
      pendingSearchJumpRef.current = null;
      if (hiddenRows.has(selectedRow) || hiddenCols.has(selectedCol)) {
        setHiddenHit(true);
      }
    }
  }, [applySheetSwitch, hiddenCols, hiddenRows, rangeError, selectedCol, selectedRow, setHiddenHit, sheetIndex, sheetMeta]);

  const runSearch = useCallback(
    async (queryText: string, scopeOverride?: SheetSearchScope) => {
      const q = queryText.trim();
      const scope = scopeOverride ?? searchScopeRef.current;
      cancelActiveSearch();
      const seq = searchSeqRef.current;
      if (!q) {
        clearSearchResults();
        return;
      }

      setSearchError(false);
      setSearchFailedSheets([]);
      setSearchStale(false);
      setSearchStaleReason(null);
      setSearchTotalAtLeast(false);
      setSearchCompleted(false);
      setSearchTruncated(false);
      setSearchHits([]);
      setSearchTotalHits(0);
      setActiveHitIdx(0);

      const targets =
        scope === 'all_visible'
          ? info.sheets.filter((sh) => !sh.hidden)
          : info.sheets.filter((sh) => sh.index === sheetIndex);

      if (targets.length === 0) {
        searchedQueryRef.current = q;
        searchedScopeRef.current = scope;
        setSearchCompleted(true);
        setSearchError(true);
        return;
      }

      setSearchSearching(true);
      setSearchProgress({ done: 0, total: targets.length });
      const action = progress?.reserve();
      const collected: WorkbookSearchHit[] = [];
      const failedSheets: string[] = [];
      let totalHits = 0;
      let truncated = false;
      let autoJumped = false;

      for (let i = 0; i < targets.length; i += 1) {
        if (searchSeqRef.current !== seq) return;
        const sh = targets[i];
        const remaining = MAX_WORKBOOK_HITS - collected.length;
        if (remaining <= 0) {
          truncated = true;
          setSearchTruncated(true);
          setSearchTotalAtLeast(true);
          break;
        }
        const reqId = nextEngineRequestId();
        activeSearchReqIdRef.current = reqId;
        try {
          const res = await engineClient.officeSearchSheet(
            docId,
            sh.index,
            q,
            false,
            remaining,
            reqId,
          );
          if (activeSearchReqIdRef.current === reqId) {
            activeSearchReqIdRef.current = null;
          }
          if (searchSeqRef.current !== seq) return;
          totalHits += res.total_hits;
          if (res.truncated) truncated = true;
          const mapped: WorkbookSearchHit[] = res.hits.map((hit) => ({
            docId,
            sheetIndex: sh.index,
            sheetName: sh.name,
            row: hit.row,
            col: hit.col,
            value: hit.value,
            address: `${colIndexToLetters(hit.col)}${hit.row + 1}`,
          }));
          if (mapped.length > 0) {
            collected.push(...mapped);
            setSearchHits([...collected]);
            if (!autoJumped) {
              autoJumped = true;
              setActiveHitIdx(0);
              showSearchHit(collected[0], action);
            }
          }
          setSearchTotalHits(totalHits);
          setSearchTruncated(truncated);
          setSearchProgress({ done: i + 1, total: targets.length });
        } catch (err) {
          if (activeSearchReqIdRef.current === reqId) {
            activeSearchReqIdRef.current = null;
          }
          if (searchSeqRef.current !== seq) return;
          const blockedReason = blockedSourceReasonFromError(err);
          if (blockedReason) {
            setSearchHits([]);
            setSearchTotalHits(0);
            setSearchTruncated(false);
            setSearchTotalAtLeast(false);
            setSearchSearching(false);
            setSearchProgress(null);
            setSearchStale(true);
            setSearchStaleReason(blockedReason);
            setSearchCompleted(false);
            return;
          }
          failedSheets.push(sh.name);
          setSearchFailedSheets([...failedSheets]);
          setSearchProgress({ done: i + 1, total: targets.length });
        }
      }

      if (searchSeqRef.current !== seq) return;
      searchedQueryRef.current = q;
      searchedScopeRef.current = scope;
      setSearchSearching(false);
      setSearchProgress(null);
      setSearchCompleted(true);
      setSearchError(failedSheets.length > 0 && collected.length === 0);
      if (failedSheets.length > 0) {
        setSearchTotalAtLeast(true);
      }
    },
    [cancelActiveSearch, clearSearchResults, docId, info.sheets, progress, sheetIndex, showSearchHit],
  );

  const jumpHit = useCallback(
    (nextIdx: number) => {
      if (searchHits.length === 0 || searchStale) return;
      const wrapped = ((nextIdx % searchHits.length) + searchHits.length) % searchHits.length;
      setActiveHitIdx(wrapped);
      showSearchHit(searchHits[wrapped]);
    },
    [searchHits, searchStale, showSearchHit],
  );

  f3StepRef.current = (delta) => {
    if (searchQuery.trim()) {
      if (!searchOpen) {
        setSearchOpen(true);
      }
      if (
        !searchStale &&
        searchHits.length > 0 &&
        searchedQueryRef.current === searchQuery.trim() &&
        searchedScopeRef.current === searchScopeRef.current
      ) {
        jumpHit(activeHitIdx + delta);
      } else {
        void runSearch(searchQuery);
      }
      return;
    }
    setSearchOpen(true);
    window.setTimeout(() => searchInputRef.current?.focus(), 0);
  };

  return {
    searchOpen,
    setSearchOpen,
    searchOpenRef,
    searchQuery,
    setSearchQuery,
    searchScope,
    setSearchScope,
    searchScopeRef,
    searchHits,
    searchTotalHits,
    searchTruncated,
    searchSearching,
    searchProgress,
    searchFailedSheets,
    searchStale,
    setSearchStale,
    searchStaleReason,
    searchTotalAtLeast,
    searchCompleted,
    searchError,
    activeHitIdx,
    searchedQueryRef,
    searchedScopeRef,
    cancelActiveSearch,
    clearSearchResults,
    clearPendingJump: () => {
      pendingSearchJumpRef.current = null;
    },
    closeSearchBar,
    applySheetSwitch,
    showSearchHit,
    runSearch,
    jumpHit,
  };
}
