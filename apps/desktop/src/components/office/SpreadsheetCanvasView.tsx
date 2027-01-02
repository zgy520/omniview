import { contributeContextMenuItems } from '../../utils/contextMenuContributions';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import {
  blockedSourceReasonFromError,
  subscribeResourceStatus,
  subscribeSourceChangedBlocked,
  type BlockedSourceReason,
} from '../../services/externalChangeRegistry';
import {
  DISMISS_PRIORITY,
  isZoomInShortcut,
  isZoomOutShortcut,
  isZoomResetShortcut,
  registerDismissible,
  registerDocumentKeyHandler,
} from '../../utils/shortcut';
import { registerPropertiesCapability } from '../../viewers/propertiesCapability';
import { emitZoomFeedback, registerZoomFitCapability } from '../../viewers/zoomFitCapability';
import { useAppStore } from '../../store/appStore';
import {
  notifyFindCapabilityChanged,
  registerFindCapability,
} from '../../viewers/findCapability';
import { registerPrintCapability } from '../../viewers/printCapability';
import {
  registerViewerCommandProvider,
  type ViewerPaletteCommand,
} from '../../utils/commandRegistry';
import { recordViewerFirstContentPaint } from '../../utils/perfTrace';
import type {
  OfficeDocumentInfo,
  SheetMergeRange,
  SheetRangeResponse,
} from '../../types/engine';
import { IconClose, IconCopy, IconSearch } from '../Icons';
import { ViewerStatusItems } from '../ShellSlots';
import { ViewerDocumentBar } from '../ViewerDocumentBar';
import {
  colIndexToLetters,
  findLocalDataEdgeCell,
  findNextVisibleIndex,
  formatOfficeComplexNotice,
  parseA1Reference,
  readCssVar,
  wrapCanvasTextLines,
  type OfficeExcerpt,
  type OfficeExcerptRef,
} from './officeHelpers';
import { emitNotesToast } from '../../services/notesBridge';
import {
  CHUNK_COLS,
  CHUNK_ROWS,
  SpreadsheetChunkCache,
  computeRequiredSpreadsheetChunks,
  computeSelectionStats,
  enumerateRangeChunks,
  normalizeSelection,
  readCellFromRange,
  serializeSelectionTsv,
  type CellSelectionRange,
  type ChunkCoord,
  type NormalizedSelection,
} from './spreadsheetCache';
import type { SortDirection } from './spreadsheetViewTransform';
import { SheetPrintModal } from './SheetPrintModal';

const DEFAULT_ROW_H = 26;
const HEADER_H = 26;
const ROW_GUTTER = 58;
const DEFAULT_COL_W = 140;
const MIN_COL_W = 48;
const MAX_COL_W = 480;
const MAX_VIRTUAL_PX = 1_400_000;
const MIN_SHEET_ZOOM = 0.5;
const MAX_SHEET_ZOOM = 2.0;
const SHEET_ZOOM_STEP = 0.1;
const MAX_WORKBOOK_HITS = 500;
const MAX_EXCERPT_ROWS = 50;
const MAX_EXCERPT_COLS = 20;

type SheetSearchScope = 'current' | 'all_visible';

interface WorkbookSearchHit {
  docId: number;
  sheetIndex: number;
  sheetName: string;
  row: number;
  col: number;
  value: string;
  address: string;
}


function clampSheetZoom(z: number): number {
  return Math.max(MIN_SHEET_ZOOM, Math.min(MAX_SHEET_ZOOM, Math.round(z * 100) / 100));
}

/** A cell to show, in file coordinates. A new `seq` repeats the request. */
export interface SheetJump {
  sheetIndex: number;
  row: number;
  col: number;
  seq: number;
}

export interface SpreadsheetCanvasViewProps {
  jump?: SheetJump | null;
  progress?: import('../../utils/readingProgress').ReadingProgress;
  docId: number;
  info: OfficeDocumentInfo;
  initialSheetIndex: number;
  initialRow: number;
  initialCol: number;
  initialScrollRowStart?: number;
  initialScrollColStart?: number;
  initialFreezeHeader: boolean;
  initialZoom?: number;
  onZoomChange?: (zoom: number) => void;
  onOpenProperties?: () => void;
  onInfoChange?: (info: OfficeDocumentInfo) => void;
  onStateChange: (patch: {
    sheetIndex?: number;
    selectedRow?: number;
    selectedCol?: number;
    scrollRowStart?: number;
    scrollColStart?: number;
    freezeHeader?: boolean;
  }, action?: number) => void;
  excerptRef?: OfficeExcerptRef;
  onExcerpt?: (excerpt: OfficeExcerpt) => void;
}

export function SpreadsheetCanvasView({
  jump,
  progress,
  docId,
  info,
  initialSheetIndex,
  initialRow,
  initialCol,
  initialScrollRowStart,
  initialScrollColStart,
  initialFreezeHeader,
  initialZoom = 1,
  onZoomChange,
  onOpenProperties,
  onInfoChange,
  onStateChange,
  excerptRef,
  onExcerpt,
}: SpreadsheetCanvasViewProps) {
  const { t, i18n } = useTranslation('common');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const chunkCacheRef = useRef<SpreadsheetChunkCache>(new SpreadsheetChunkCache());
  const textWidthCacheRef = useRef<Map<string, number>>(new Map());
  const rafRef = useRef<number | null>(null);

  const [sheetIndex, setSheetIndex] = useState<number>(
    Math.min(Math.max(0, initialSheetIndex), Math.max(0, info.sheets.length - 1)),
  );
  const [freezeOverride, setFreezeOverride] = useState<boolean | null>(null);
  const [selection, setSelection] = useState<CellSelectionRange>({
    startRow: Math.max(0, initialRow),
    startCol: Math.max(0, initialCol),
    endRow: Math.max(0, initialRow),
    endCol: Math.max(0, initialCol),
  });
  const [colWidths, setColWidths] = useState<Record<number, number>>({});
  const [nativeColWidths, setNativeColWidths] = useState<Record<number, number>>({});
  const [nativeRowHeights, setNativeRowHeights] = useState<Record<number, number>>({});
  const [hiddenCols, setHiddenCols] = useState<Set<number>>(() => new Set());
  const [hiddenRows, setHiddenRows] = useState<Set<number>>(() => new Set());
  const [zoom, setZoom] = useState(() => clampSheetZoom(initialZoom));
  const zoomRef = useRef<number>(1);
  zoomRef.current = zoom;
  const [nameBoxEditing, setNameBoxEditing] = useState<boolean>(false);
  const [nameBoxInput, setNameBoxInput] = useState<string>('');
  const nameBoxInputRef = useRef<HTMLInputElement | null>(null);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 860, h: 520 });
  const [rowStart, setRowStart] = useState<number>(
    Math.max(0, initialScrollRowStart ?? initialRow),
  );
  const [colStart, setColStart] = useState<number>(Math.max(0, initialScrollColStart ?? 0));
  const initialScrollSyncedRef = useRef<boolean>(false);
  const restoreClampedRef = useRef<boolean>(false);
  const restoredScroll = useRef<{ top: number; left: number } | null>(null);
  const [sheetMeta, setSheetMeta] = useState<{
    totalRows: number;
    totalCols: number;
    freezeRows: number;
    freezeCols: number;
  } | null>(null);
  const [copyNotice, setCopyNotice] = useState<'copied' | 'failed' | 'truncated' | null>(null);
  const [rangeError, setRangeError] = useState<boolean>(false);
  const [rangeRetryNonce, setRangeRetryNonce] = useState<number>(0);
  const [searchError, setSearchError] = useState<boolean>(false);
  const rangeSeqRef = useRef<number>(0);
  const copySeqRef = useRef<number>(0);
  const copyNoticeTimerRef = useRef<number | null>(null);
  const inFlightRef = useRef<Map<string, Promise<SheetRangeResponse>>>(new Map());
  const sheetKeyRef = useRef<string>('');
  const unmountedRef = useRef<boolean>(false);
  const searchSeqRef = useRef<number>(0);
  const activeSearchReqIdRef = useRef<number | null>(null);
  const searchedQueryRef = useRef<string>('');
  const searchedScopeRef = useRef<SheetSearchScope>('current');
  const infoRefreshedSheetRef = useRef<number>(initialSheetIndex);
  const [paintTick, setPaintTick] = useState<number>(0);

  // XLS-02 / XLS-03: non-mutating column sort & autofilter view projection.
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<SortDirection>('none');
  const [colFilterTexts, setColFilterTexts] = useState<Record<number, string>>({});
  const [sheetPrintOpen, setSheetPrintOpen] = useState<boolean>(false);

  // Search state
  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [searchScope, setSearchScope] = useState<SheetSearchScope>('current');
  const searchScopeRef = useRef<SheetSearchScope>('current');
  searchScopeRef.current = searchScope;
  const [searchHits, setSearchHits] = useState<WorkbookSearchHit[]>([]);
  const [searchTotalHits, setSearchTotalHits] = useState<number>(0);
  const [searchTruncated, setSearchTruncated] = useState<boolean>(false);
  const [searchSearching, setSearchSearching] = useState<boolean>(false);
  const [searchProgress, setSearchProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [searchFailedSheets, setSearchFailedSheets] = useState<string[]>([]);
  const [searchStale, setSearchStale] = useState<boolean>(false);
  const [searchStaleReason, setSearchStaleReason] = useState<BlockedSourceReason | null>(null);
  const [searchTotalAtLeast, setSearchTotalAtLeast] = useState<boolean>(false);
  const pendingSearchJumpRef = useRef<{
    targetSheet: number;
    origin: { sheetIndex: number; row: number; col: number; scrollRowStart: number; scrollColStart: number };
  } | null>(null);
  const [searchCompleted, setSearchCompleted] = useState<boolean>(false);
  const [activeHitIdx, setActiveHitIdx] = useState<number>(0);

  const dragResizeRef = useRef<{ col: number; startX: number; startW: number } | null>(null);
  const dragSelectRef = useRef<boolean>(false);

  const selectedRow = selection.startRow;
  const selectedCol = selection.startCol;
  const deferredFormulas = info.format_ext === 'xlsx' || info.format_ext === 'xlsm';
  const normSel = useMemo(() => normalizeSelection(selection), [selection]);

  const [projection, setProjection] = useState<{
    sheet: number; id: number; rowMap: number[]; blockedByMerge: boolean;
  } | null>(null);
  const [projectionError, setProjectionError] = useState(false);
  const [hiddenHit, setHiddenHit] = useState(false);
  const projectedRows = projection?.sheet === sheetIndex ? projection : null;
  const physicalRow = useCallback((row: number) => projectedRows?.rowMap[row] ?? row, [projectedRows]);
  const viewRow = useCallback((row: number) => projectedRows ? projectedRows.rowMap.indexOf(row) : row, [projectedRows]);
  const sheetKey = [docId, sheetIndex, projectedRows?.id ?? 0].join(':');
  const switchedSheet = chunkCacheRef.current.reset(docId, sheetIndex);
  if (switchedSheet || sheetKeyRef.current !== sheetKey) {
    chunkCacheRef.current.clear();
    sheetKeyRef.current = sheetKey;
    inFlightRef.current.clear();
    copySeqRef.current += 1;
    if (switchedSheet && projection) setProjection(null);
    if (switchedSheet && (sortCol !== null || sortDir !== 'none')) {
      setSortCol(null);
      setSortDir('none');
    }
    if (switchedSheet && Object.keys(colFilterTexts).length > 0) {
      setColFilterTexts({});
    }
  }

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      inFlightRef.current.clear();
      searchSeqRef.current += 1;
      const activeReq = activeSearchReqIdRef.current;
      activeSearchReqIdRef.current = null;
      if (activeReq !== null) {
        void engineClient.requestCancel(activeReq).catch(() => {});
      }
      if (copyNoticeTimerRef.current !== null) {
        window.clearTimeout(copyNoticeTimerRef.current);
        copyNoticeTimerRef.current = null;
      }
    };
  }, []);

  const headerH = Math.max(16, Math.round(HEADER_H * zoom));
  const rowGutter = Math.max(36, Math.round(ROW_GUTTER * zoom));
  const defaultRowH = Math.max(14, Math.round(DEFAULT_ROW_H * zoom));
  const defaultColW = Math.max(48, Math.round(DEFAULT_COL_W * zoom));

  const getColWidth = useCallback(
    (colIdx: number) => {
      if (hiddenCols.has(colIdx)) return 0;
      const base = colWidths[colIdx] ?? nativeColWidths[colIdx] ?? DEFAULT_COL_W;
      return Math.max(16, Math.round(base * zoom));
    },
    [colWidths, nativeColWidths, hiddenCols, zoom],
  );

  const getRowHeight = useCallback(
    (rowIdx: number) => {
      if (hiddenRows.has(rowIdx)) return 0;
      const base = nativeRowHeights[rowIdx] ?? DEFAULT_ROW_H;
      return Math.max(12, Math.round(base * zoom));
    },
    [nativeRowHeights, hiddenRows, zoom],
  );

  const sourceFreezeRows =
    freezeOverride === false
      ? 0
      : freezeOverride === true
        ? Math.max(1, sheetMeta?.freezeRows ?? 1)
        : sheetMeta && sheetMeta.freezeRows > 0
          ? sheetMeta.freezeRows
          : initialFreezeHeader
            ? 1
            : 0;
  const freezeRows = useMemo(() => {
    if (!projectedRows) return sourceFreezeRows;
    let count = 0;
    while (count < projectedRows.rowMap.length && projectedRows.rowMap[count] < sourceFreezeRows) count++;
    return count;
  }, [sourceFreezeRows, projectedRows]);
  const freezeCols = freezeOverride === false ? 0 : (sheetMeta?.freezeCols ?? 0);
  const freezeActive = freezeRows > 0 || freezeCols > 0;
  const sourceRows = sheetMeta?.totalRows ?? info.sheets[sheetIndex]?.row_count ?? 0;
  const totalRows = projectedRows?.rowMap.length ?? sourceRows;
  const totalCols = sheetMeta?.totalCols ?? info.sheets[sheetIndex]?.col_count ?? 0;

  // Measure outer stage container
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      const nextW = el.clientWidth;
      const nextH = el.clientHeight;
      if (nextW > 0 && nextH > 0) {
        setViewportSize((prev) =>
          prev.w === nextW && prev.h === nextH ? prev : { w: nextW, h: nextH },
        );
      }
    };
    update();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  const visibleRowCapacity = Math.max(12, Math.ceil((viewportSize.h - headerH) / defaultRowH) + 6);

  // Visible columns & rows descriptors (supports frozen cols + frozen rows, skips 0px hidden tracks)
  const visCols = useMemo(() => {
    const out: { col: number; x: number; w: number; frozen: boolean }[] = [];
    let curX = rowGutter;
    const maxCols = Math.max(totalCols, colStart + 16);
    for (let c = 0; c < Math.min(freezeCols, maxCols) && curX < viewportSize.w; c += 1) {
      const cw = getColWidth(c);
      if (cw <= 0) continue;
      out.push({ col: c, x: curX, w: cw, frozen: true });
      curX += cw;
    }
    for (let c = Math.max(colStart, freezeCols); c < maxCols && curX < viewportSize.w; c += 1) {
      const cw = getColWidth(c);
      if (cw <= 0) continue;
      out.push({ col: c, x: curX, w: cw, frozen: false });
      curX += cw;
    }
    return out;
  }, [colStart, freezeCols, totalCols, viewportSize.w, rowGutter, getColWidth]);

  const hasActiveTransform = useMemo(
    () =>
      (sortCol !== null && sortDir !== 'none') ||
      Object.values(colFilterTexts).some((v) => v.trim().length > 0),
    [sortCol, sortDir, colFilterTexts],
  );

  // All cached windows and selections use view coordinates. Convert to file
  // coordinates only at formula, search, address and persistence boundaries.
  const projectionRef = useRef(projectedRows);
  projectionRef.current = projectedRows;
  useEffect(() => {
    setProjectionError(false);
    setHiddenHit(false);
    const apply = (next: typeof projectedRows) => {
      const previous = projectionRef.current;
      setProjection(next);
      setSelection((old) => {
        const physical = previous?.rowMap[old.startRow] ?? old.startRow;
        const row = next ? Math.max(0, next.rowMap.indexOf(physical)) : physical;
        return { ...old, startRow: row, endRow: row };
      });
      setHiddenRows(new Set());
      setNativeRowHeights({});
      setRowStart(0);
      if (scrollerRef.current) scrollerRef.current.scrollTop = 0;
    };
    if (!hasActiveTransform) {
      if (projectionRef.current) apply(null);
      return;
    }
    if (!sourceRows) return;
    let live = true;
    const requestId = nextEngineRequestId();
    const timer = window.setTimeout(() => {
      void engineClient.officeProjectSheet(docId, {
        sheet_index: sheetIndex, freeze_rows: sourceFreezeRows,
        sort_col: sortDir === 'none' ? null : sortCol, descending: sortDir === 'desc',
        filters: Object.entries(colFilterTexts).filter(([, v]) => v.trim())
          .map(([col, v]) => [Number(col), v.trim()] as [number, string]),
      }, requestId).then((result) => {
        if (live) apply({ sheet: sheetIndex, id: requestId, rowMap: result.row_map, blockedByMerge: result.blocked_by_merge });
      }).catch(() => { if (live) setProjectionError(true); });
    }, 100);
    return () => {
      live = false;
      window.clearTimeout(timer);
      void engineClient.requestCancel(requestId).catch(() => {});
    };
  }, [docId, sheetIndex, hasActiveTransform, sortCol, sortDir, colFilterTexts, sourceFreezeRows, sourceRows, rangeRetryNonce]);

  const visRows = useMemo(() => {
    const out: { row: number; y: number; h: number; frozen: boolean }[] = [];
    let curY = headerH;
    if (projectedRows && totalRows === 0) return out;
    for (let r = 0; r < Math.min(freezeRows, totalRows || freezeRows) && curY < viewportSize.h; r += 1) {
      const rh = getRowHeight(r);
      if (rh <= 0) continue;
      out.push({ row: r, y: curY, h: rh, frozen: true });
      curY += rh;
    }
    const bodyStart = Math.max(rowStart, freezeRows);
    for (let r = bodyStart; (totalRows === 0 || r < totalRows) && curY < viewportSize.h; r += 1) {
      const rh = getRowHeight(r);
      if (rh <= 0) continue;
      out.push({ row: r, y: curY, h: rh, frozen: false });
      curY += rh;
    }
    return out;
  }, [projectedRows, rowStart, freezeRows, totalRows, viewportSize.h, headerH, getRowHeight]);

  const visibleRowsForFetch = Math.max(
    visibleRowCapacity,
    visRows.filter((r) => !r.frozen).length + 2,
  );
  const visibleColsForFetch = Math.max(8, visCols.filter((c) => !c.frozen).length + 2);

  const requiredChunks = useMemo(
    () =>
      computeRequiredSpreadsheetChunks({
        rowStart,
        colStart,
        visibleRows: visibleRowsForFetch,
        visibleCols: visibleColsForFetch,
        totalRows,
        totalCols,
        freezeRows,
        freezeCols,
        selectedRow,
        selectedCol,
        selection: normSel,
      }),
    [
      rowStart,
      colStart,
      visibleRowsForFetch,
      visibleColsForFetch,
      totalRows,
      totalCols,
      freezeRows,
      freezeCols,
      selectedRow,
      selectedCol,
      normSel,
    ],
  );
  const requiredChunksKey = useMemo(
    () => requiredChunks.map((c) => `${c.cr}:${c.cc}`).join(','),
    [requiredChunks],
  );
  const requiredChunksRef = useRef<ChunkCoord[]>(requiredChunks);
  requiredChunksRef.current = requiredChunks;

  const onInfoChangeRef = useRef(onInfoChange);
  onInfoChangeRef.current = onInfoChange;

  const ingestChunk = useCallback(
    (cr: number, cc: number, res: SheetRangeResponse, expectedSheetKey: string) => {
      chunkCacheRef.current.putChunk(cr, cc, res);
      if (!restoreClampedRef.current) {
        // External reload may shrink the sheet: clamp restored coordinates
        // once totals are known instead of stranding selection/scroll past end.
        restoreClampedRef.current = true;
        const maxRow = Math.max(0, res.total_rows - 1);
        const maxCol = Math.max(0, res.total_cols - 1);
        setSelection((prev) => ({
          startRow: Math.min(prev.startRow, maxRow),
          startCol: Math.min(prev.startCol, maxCol),
          endRow: Math.min(prev.endRow, maxRow),
          endCol: Math.min(prev.endCol, maxCol),
        }));
        setRowStart((prev) => Math.min(prev, maxRow));
        setColStart((prev) => Math.min(prev, maxCol));
      }
      setSheetMeta((prev) => {
        if (
          prev &&
          prev.totalRows === res.total_rows &&
          prev.totalCols === res.total_cols &&
          prev.freezeRows === res.freeze_rows &&
          prev.freezeCols === res.freeze_cols
        ) {
          return prev;
        }
        return {
          totalRows: res.total_rows,
          totalCols: res.total_cols,
          freezeRows: res.freeze_rows,
          freezeCols: res.freeze_cols,
        };
      });
      if (res.col_widths && res.col_widths.length > 0) {
        setNativeColWidths((prev) => {
          let changed = false;
          const next = { ...prev };
          for (let i = 0; i < res.col_widths.length; i += 1) {
            const w = res.col_widths[i];
            if (w > 0 && next[res.col_start + i] !== w) {
              next[res.col_start + i] = w;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      if (res.row_heights && res.row_heights.length > 0) {
        setNativeRowHeights((prev) => {
          let changed = false;
          const next = { ...prev };
          for (let i = 0; i < res.row_heights.length; i += 1) {
            const h = res.row_heights[i];
            if (h > 0 && next[res.row_start + i] !== h) {
              next[res.row_start + i] = h;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      if (res.hidden_cols && res.hidden_cols.length > 0) {
        setHiddenCols((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const c of res.hidden_cols!) {
            if (!next.has(c)) {
              next.add(c);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      if (res.hidden_rows && res.hidden_rows.length > 0) {
        setHiddenRows((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const r of res.hidden_rows!) {
            if (!next.has(r)) {
              next.add(r);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      setPaintTick((t0) => t0 + 1);
      // Non-first sheets can add complexity reasons (e.g. conditional
      // formatting) once loaded; refresh info once per sheet switch.
      if (onInfoChangeRef.current && infoRefreshedSheetRef.current !== sheetIndex) {
        infoRefreshedSheetRef.current = sheetIndex;
        void engineClient
          .officeGetInfo(docId)
          .then((nextInfo) => {
            if (!unmountedRef.current && sheetKeyRef.current === expectedSheetKey) {
              onInfoChangeRef.current?.(nextInfo);
            }
          })
          .catch(() => {
            if (sheetKeyRef.current === expectedSheetKey) {
              infoRefreshedSheetRef.current = -1;
            }
          });
      }
    },
    [docId, sheetIndex],
  );

  const fetchChunk = useCallback(
    (cr: number, cc: number): Promise<SheetRangeResponse> => {
      const cached = chunkCacheRef.current.getChunk(cr, cc);
      if (cached) {
        return Promise.resolve(cached);
      }
      const expectedSheetKey = sheetKey;
      const k = `${expectedSheetKey}:${cr}:${cc}`;
      const existing = inFlightRef.current.get(k);
      if (existing) {
        return existing;
      }
      const request = projectedRows
        ? engineClient.officeProjectedRange(docId, {
            window: { sheet_index: sheetIndex, row_start: cr * CHUNK_ROWS, row_count: CHUNK_ROWS,
              col_start: cc * CHUNK_COLS, col_count: CHUNK_COLS, include_formulas: !deferredFormulas },
            physical_rows: projectedRows.rowMap.slice(cr * CHUNK_ROWS, (cr + 1) * CHUNK_ROWS),
          })
        : engineClient.officeSheetRange(
          docId,
          sheetIndex,
          cr * CHUNK_ROWS,
          CHUNK_ROWS,
          cc * CHUNK_COLS,
          CHUNK_COLS,
          deferredFormulas ? false : undefined,
        );
      const req = request
        .then((res) => {
          if (inFlightRef.current.get(k) === req) {
            inFlightRef.current.delete(k);
          }
          if (!unmountedRef.current && sheetKeyRef.current === expectedSheetKey) {
            ingestChunk(cr, cc, res, expectedSheetKey);
          }
          return res;
        })
        .catch((err) => {
          if (inFlightRef.current.get(k) === req) {
            inFlightRef.current.delete(k);
          }
          throw err;
        });
      inFlightRef.current.set(k, req);
      return req;
    },
    [docId, sheetIndex, ingestChunk, deferredFormulas, projectedRows, sheetKey],
  );

  // Fetch missing fixed chunks covering the active viewport, frozen panes,
  // and current selection. Sequence-guarded & deduplicated across identical chunks.
  useEffect(() => {
    const seq = ++rangeSeqRef.current;
    const needed = requiredChunksRef.current;
    const missing: ChunkCoord[] = [];
    for (const coord of needed) {
      if (!chunkCacheRef.current.getChunk(coord.cr, coord.cc)) {
        missing.push(coord);
      }
    }
    if (missing.length === 0) {
      setRangeError(false);
      return undefined;
    }
    void Promise.allSettled(missing.map(({ cr, cc }) => fetchChunk(cr, cc))).then((results) => {
      if (rangeSeqRef.current !== seq || unmountedRef.current) return;
      const anyRejected = results.some((r) => r.status === 'rejected');
      setRangeError(anyRejected);
    });
    return () => {
      rangeSeqRef.current += 1;
    };
  }, [docId, sheetIndex, requiredChunksKey, rangeRetryNonce, fetchChunk]);

  const lookupCell = useCallback(
    (r: number, c: number) => chunkCacheRef.current.lookupCell(r, c),
    [],
  );

  const selectedCellInfo = useMemo(
    () => lookupCell(selectedRow, selectedCol),
    [lookupCell, selectedRow, selectedCol, paintTick],
  );

  // Formula responses are single cells, never value chunks. Keep the identity on the
  // result so even the render before effect cleanup cannot show the previous selection.
  const selectionKey = `${sheetKey}:${selectedRow}:${selectedCol}`;
  const knownFormula = chunkCacheRef.current.formulaAt(selectedRow, selectedCol);
  const [formulaResult, setFormulaResult] = useState<{ key: string; text: string | null; failed?: boolean } | null>(null);
  const [formulaRetry, setFormulaRetry] = useState(0);
  useEffect(() => {
    if (!deferredFormulas || !selectedCellInfo.loaded || knownFormula !== undefined) return;
    let live = true;
    let pendingId: number | undefined;
    // Let the value paint first and coalesce arrow-key repeats before scanning a cold sheet.
    const timer = window.setTimeout(() => {
      pendingId = nextEngineRequestId();
      void engineClient.officeCellFormula(docId, sheetIndex, physicalRow(selectedRow), selectedCol, pendingId)
        .then((text) => {
          pendingId = undefined;
          if (!live || sheetKeyRef.current !== sheetKey) return;
          chunkCacheRef.current.rememberFormula(selectedRow, selectedCol, text);
          setFormulaResult({ key: selectionKey, text });
        })
        .catch(() => {
          pendingId = undefined;
          if (live) setFormulaResult({ key: selectionKey, text: null, failed: true });
        });
    }, 40);
    return () => {
      live = false;
      window.clearTimeout(timer);
      if (pendingId !== undefined) void engineClient.requestCancel(pendingId).catch(() => {});
    };
  }, [deferredFormulas, docId, sheetIndex, sheetKey, selectedRow, selectedCol, selectionKey, selectedCellInfo.loaded, formulaRetry, knownFormula]);
  const currentFormula = deferredFormulas
    ? (knownFormula !== undefined ? knownFormula : formulaResult?.key === selectionKey ? formulaResult.text : null)
    : selectedCellInfo.formula;

  const selectionLoaded = useMemo(
    () => chunkCacheRef.current.isRangeLoaded(normSel, totalRows, totalCols),
    [normSel, totalRows, totalCols, paintTick],
  );

  const selectionStats = useMemo(
    () =>
      selectionLoaded
        ? computeSelectionStats(normSel, (r, c) => lookupCell(r, c).text)
        : { cellCount: 0, numericCount: 0, sum: 0, avg: 0 },
    [selectionLoaded, normSel, lookupCell, paintTick],
  );

  // Whole-axis commands must never silently copy a partial row or column.
  const maxCopyRows = 2001;
  const maxCopyCols = 201;
  const copySelection = useCallback((range: NormalizedSelection = normSel) => {
    const showNotice = (notice: 'copied' | 'failed' | 'truncated') => {
      setCopyNotice(notice);
      if (copyNoticeTimerRef.current !== null) {
        window.clearTimeout(copyNoticeTimerRef.current);
      }
      copyNoticeTimerRef.current = window.setTimeout(() => {
        copyNoticeTimerRef.current = null;
        setCopyNotice(null);
      }, 2400);
    };
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      showNotice('failed');
      return;
    }

    if (projectedRows && totalRows === 0) return;
    const rowCap = Math.min(range.r1, range.r0 + maxCopyRows - 1);
    const colCap = Math.min(range.c1, range.c0 + maxCopyCols - 1);
    const truncated = range.r1 > rowCap || range.c1 > colCap;
    const boundedSel: NormalizedSelection = {
      r0: range.r0,
      c0: range.c0,
      r1: rowCap,
      c1: colCap,
    };
    const needed = enumerateRangeChunks(boundedSel, totalRows, totalCols);
    const localChunks = new Map<string, SheetRangeResponse>();
    const missing: ChunkCoord[] = [];
    for (const { cr, cc } of needed) {
      const hit = chunkCacheRef.current.getChunk(cr, cc);
      if (hit) {
        localChunks.set(`${cr}:${cc}`, hit);
      } else {
        missing.push({ cr, cc });
      }
    }

    const serializeAndWrite = (chunksMap: Map<string, SheetRangeResponse>) => {
      const getText = (r: number, c: number): string => {
        const cr = Math.floor(r / CHUNK_ROWS);
        const cc = Math.floor(c / CHUNK_COLS);
        const chunk = chunksMap.get(`${cr}:${cc}`);
        return chunk ? readCellFromRange(chunk, r, c).text : '';
      };
      const payload =
        boundedSel.r0 === boundedSel.r1 && boundedSel.c0 === boundedSel.c1
          ? getText(boundedSel.r0, boundedSel.c0)
          : serializeSelectionTsv(boundedSel, getText);
      void navigator.clipboard
        .writeText(payload)
        .then(() => {
          if (!unmountedRef.current) showNotice(truncated ? 'truncated' : 'copied');
        })
        .catch(() => {
          if (!unmountedRef.current) showNotice('failed');
        });
    };

    if (missing.length === 0) {
      serializeAndWrite(localChunks);
      return;
    }

    const copySeq = ++copySeqRef.current;
    const expectedSheetKey = sheetKeyRef.current;
    void (async () => {
      let nextIdx = 0;
      const workerCount = Math.min(4, missing.length);
      try {
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (nextIdx < missing.length) {
              const current = missing[nextIdx];
              nextIdx += 1;
              if (!current) return;
              const res = await fetchChunk(current.cr, current.cc);
              localChunks.set(`${current.cr}:${current.cc}`, res);
            }
          }),
        );
      } catch {
        if (
          copySeqRef.current === copySeq &&
          sheetKeyRef.current === expectedSheetKey &&
          !unmountedRef.current
        ) {
          showNotice('failed');
        }
        return;
      }
      if (
        copySeqRef.current !== copySeq ||
        sheetKeyRef.current !== expectedSheetKey ||
        unmountedRef.current
      ) {
        return;
      }
      serializeAndWrite(localChunks);
    })();
  }, [normSel, totalRows, totalCols, fetchChunk]);

  /** The cells of a range under their address, loading what is not on screen. Null once the sheet changed. */
  const quoteRange = async (range: NormalizedSelection): Promise<OfficeExcerpt | null> => {
    const key = sheetKeyRef.current;
    const at = { sheetIndex, selectedRow: physicalRow(range.r0), selectedCol: range.c0 };
    const part: NormalizedSelection = {
      r0: range.r0, c0: range.c0,
      r1: Math.min(range.r1, range.r0 + MAX_EXCERPT_ROWS - 1, Math.max(range.r0, totalRows - 1)),
      c1: Math.min(range.c1, range.c0 + MAX_EXCERPT_COLS - 1, Math.max(range.c0, totalCols - 1)),
    };
    const chunks = new Map<string, SheetRangeResponse>();
    await Promise.all(enumerateRangeChunks(part, totalRows, totalCols).map(async ({ cr, cc }) => {
      chunks.set(`${cr}:${cc}`, chunkCacheRef.current.getChunk(cr, cc) ?? await fetchChunk(cr, cc));
    }));
    if (unmountedRef.current || sheetKeyRef.current !== key) return null;
    const single = part.r0 === part.r1 && part.c0 === part.c1;
    const read = (r: number, c: number) => {
      const chunk = chunks.get(`${Math.floor(r / CHUNK_ROWS)}:${Math.floor(c / CHUNK_COLS)}`);
      return chunk ? readCellFromRange(chunk, r, c).text : '';
    };
    const cells = single ? read(part.r0, part.c0) : serializeSelectionTsv(part, read);
    if (!cells.trim()) return { text: '', at };
    const address = (r: number, c: number) => `${colIndexToLetters(c)}${r + 1}`;
    const start = address(at.selectedRow, part.c0);
    // Sorted or filtered rows are not neighbours in the file, so only their first cell is named.
    const end = single || projectedRows ? '' : `:${address(physicalRow(part.r1), part.c1)}`;
    const cut = range.r1 > part.r1 || range.c1 > part.c1 ? '\n…' : '';
    return { text: `${info.sheets[sheetIndex]?.name ?? ''}!${start}${end}\n${cells}${cut}`, at };
  };
  const quoteSelectionRef = useRef(() => quoteRange(normSel));
  quoteSelectionRef.current = () => quoteRange(normSel);
  useEffect(() => {
    if (!excerptRef) return;
    excerptRef.current = () => quoteSelectionRef.current();
    return () => { excerptRef.current = null; };
  }, [excerptRef]);

  const moveSelection = useCallback(
    (nextR: number, nextC: number, extend: boolean, action?: number) => {
      if (action !== undefined && progress && progress.current() >= action) return;
      const r = Math.max(0, Math.min(Math.max(0, totalRows - 1), nextR));
      const c = Math.max(0, Math.min(Math.max(0, totalCols - 1), nextC));
      setSelection((prev) =>
        extend
          ? { startRow: prev.startRow, startCol: prev.startCol, endRow: r, endCol: c }
          : { startRow: r, startCol: c, endRow: r, endCol: c },
      );
      let scrollRowStart = rowStart;
      let scrollColStart = colStart;
      if (r < rowStart + freezeRows && r >= freezeRows) {
        scrollRowStart = Math.max(0, r - freezeRows);
      } else if (r >= rowStart + visibleRowCapacity - 4) {
        scrollRowStart = Math.max(0, r - visibleRowCapacity + 6);
      }
      if (c < colStart + freezeCols && c >= freezeCols) {
        scrollColStart = Math.max(0, c - freezeCols);
      } else {
        const nonFrozenCols = visCols.filter((vc) => !vc.frozen);
        const lastVisCol = nonFrozenCols[nonFrozenCols.length - 1]?.col;
        if (lastVisCol !== undefined && c >= lastVisCol) {
          scrollColStart = Math.max(freezeCols, c - Math.max(1, nonFrozenCols.length - 2));
        }
      }
      setRowStart(scrollRowStart);
      setColStart(scrollColStart);
      onStateChange({
        ...(!extend ? { selectedRow: physicalRow(r), selectedCol: c } : {}), scrollRowStart: physicalRow(scrollRowStart), scrollColStart,
      }, action);
    },
    [
      totalRows,
      totalCols,
      physicalRow,
      rowStart,
      colStart,
      freezeRows,
      freezeCols,
      visibleRowCapacity,
      visCols,
      onStateChange,
      progress,
    ],
  );

  const f3StepRef = useRef<(delta: -1 | 1) => void>(() => {});

  const applySheetZoom = useCallback((nextZoomRaw: number, notify = true) => {
    const next = clampSheetZoom(nextZoomRaw);
    if (zoomRef.current !== next) onZoomChange?.(next);
    zoomRef.current = next;
    setZoom(next);
    if (notify) {
      emitZoomFeedback(`${Math.round(next * 100)}%`);
    }
  }, [onZoomChange]);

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

  // Global Esc (focus outside the input) must cancel like the input Esc.
  useEffect(() => {
    if (!searchOpen) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      closeSearchBar();
      return true;
    });
  }, [searchOpen, closeSearchBar]);

  // Invalidate cached hits when the underlying workbook source changes.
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
      } else if (
        status.availability === 'access_denied' ||
        status.read_access === 'access_denied'
      ) {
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

  // Cancel any in-flight search if docId switches.
  useEffect(() => {
    return () => {
      cancelActiveSearch();
    };
  }, [docId, cancelActiveSearch]);

  // Register Find capability (CAP-01) & Zoom actions for the shell common menu bar
  const sheetViewId = useAppStore(
    (s) => s.viewBindings[docId]?.viewId ?? `document:${docId}`,
  );
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;

  useEffect(() => {
    notifyFindCapabilityChanged();
  }, [searchOpen]);

  useLayoutEffect(() => {
    return registerFindCapability(sheetViewId, {
      open: () => {
        setSearchOpen(true);
        window.setTimeout(() => searchInputRef.current?.focus(), 0);
      },
      close: () => {
        setSearchOpen(false);
        cancelActiveSearch();
      },
      toggle: () => {
        setSearchOpen((prev) => {
          const next = !prev;
          if (next) {
            window.setTimeout(() => searchInputRef.current?.focus(), 0);
          } else {
            cancelActiveSearch();
          }
          return next;
        });
      },
      step: (delta) => f3StepRef.current(delta),
      isOpen: () => searchOpenRef.current,
    });
  }, [sheetViewId, cancelActiveSearch]);

  useLayoutEffect(() => {
    return registerPrintCapability(sheetViewId, {
      print: () => setSheetPrintOpen(true),
    });
  }, [sheetViewId]);

  useLayoutEffect(() => {
    return registerZoomFitCapability(sheetViewId, {
      zoomIn: () => applySheetZoom(zoomRef.current + SHEET_ZOOM_STEP, false),
      zoomOut: () => applySheetZoom(zoomRef.current - SHEET_ZOOM_STEP, false),
      resetZoom: () => applySheetZoom(1, false),
      getZoomLabel: () => `${Math.round(zoomRef.current * 100)}%`,
    });
  }, [sheetViewId, applySheetZoom]);

  useLayoutEffect(() => {
    if (!onOpenProperties) return;
    return registerPropertiesCapability(sheetViewId, {
      openProperties: onOpenProperties,
      propertiesLabelKey: 'menu.document_properties',
    });
  }, [sheetViewId, onOpenProperties]);

  const isCellNonEmpty = useCallback((r: number, c: number): boolean | null => {
    const chunk = chunkCacheRef.current.getChunk(
      Math.floor(r / CHUNK_ROWS),
      Math.floor(c / CHUNK_COLS),
    );
    if (!chunk) return null;
    const cell = readCellFromRange(chunk, r, c);
    return cell.text.trim().length > 0;
  }, []);

  const moveSelectionRef = useRef(moveSelection);
  moveSelectionRef.current = moveSelection;
  const edgeJumpSeqRef = useRef(0);
  const edgeJumpReqIdRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      edgeJumpSeqRef.current += 1;
      if (edgeJumpReqIdRef.current !== null) {
        const reqId = edgeJumpReqIdRef.current;
        edgeJumpReqIdRef.current = null;
        void engineClient.requestCancel(reqId).catch(() => {});
      }
    };
  }, [sheetKey]);

  const jumpDataEdge = useCallback(
    (curR: number, curC: number, dr: -1 | 0 | 1, dc: -1 | 0 | 1, extend: boolean) => {
      const local = findLocalDataEdgeCell(
        isCellNonEmpty,
        curR,
        curC,
        dr,
        dc,
        totalRows,
        totalCols,
        hiddenRows,
        hiddenCols,
      );
      if (!local.uncertain || projectedRows) {
        edgeJumpSeqRef.current += 1;
        moveSelectionRef.current(local.row, local.col, extend);
        return;
      }
      const seq = ++edgeJumpSeqRef.current;
      const action = progress?.reserve();
      if (edgeJumpReqIdRef.current !== null) {
        void engineClient.requestCancel(edgeJumpReqIdRef.current).catch(() => {});
      }
      const reqId = nextEngineRequestId();
      edgeJumpReqIdRef.current = reqId;
      const targetSheetKey = sheetKey;
      void engineClient
        .officeSheetDataEdge(docId, sheetIndex, curR, curC, dr, dc, reqId)
        .then((edge) => {
          if (edgeJumpReqIdRef.current === reqId) edgeJumpReqIdRef.current = null;
          if (unmountedRef.current || edgeJumpSeqRef.current !== seq || sheetKeyRef.current !== targetSheetKey) {
            return;
          }
          moveSelectionRef.current(edge.row, edge.col, extend, action);
        })
        .catch(() => {
          if (edgeJumpReqIdRef.current === reqId) edgeJumpReqIdRef.current = null;
          if (unmountedRef.current || edgeJumpSeqRef.current !== seq || sheetKeyRef.current !== targetSheetKey) {
            return;
          }
          moveSelectionRef.current(local.row, local.col, extend, action);
        });
    },
    [docId, sheetIndex, sheetKey, isCellNonEmpty, totalRows, totalCols, hiddenRows, hiddenCols, progress],
  );

  // Keyboard navigation + Ctrl+C + Ctrl+F + F3/Shift+F3 + Ctrl++/-/0 zoom + Ctrl+Arrow data edge
  useEffect(() => {
    return registerDocumentKeyHandler(docId, (e, ctx) => {
      if (ctx.mod && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setSearchOpen(true);
        window.setTimeout(() => searchInputRef.current?.focus(), 0);
        return true;
      }
      if (e.key === 'F3' && !ctx.mod && !e.altKey) {
        e.preventDefault();
        f3StepRef.current(e.shiftKey ? -1 : 1);
        return true;
      }
      if (ctx.isEditable) return false;

      if (isZoomInShortcut(e)) {
        e.preventDefault();
        applySheetZoom(zoomRef.current + SHEET_ZOOM_STEP);
        return true;
      }
      if (isZoomOutShortcut(e)) {
        e.preventDefault();
        applySheetZoom(zoomRef.current - SHEET_ZOOM_STEP);
        return true;
      }
      if (isZoomResetShortcut(e)) {
        e.preventDefault();
        applySheetZoom(1);
        return true;
      }

      if (ctx.mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'c') {
        copySelection();
        return true;
      }
      const curR = selection.endRow;
      const curC = selection.endCol;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (ctx.mod) {
          jumpDataEdge(curR, curC, 1, 0, e.shiftKey);
        } else {
          moveSelection(findNextVisibleIndex(curR, 1, totalRows, hiddenRows), curC, e.shiftKey);
        }
        return true;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (ctx.mod) {
          jumpDataEdge(curR, curC, -1, 0, e.shiftKey);
        } else {
          moveSelection(findNextVisibleIndex(curR, -1, totalRows, hiddenRows), curC, e.shiftKey);
        }
        return true;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (ctx.mod) {
          jumpDataEdge(curR, curC, 0, 1, e.shiftKey);
        } else {
          moveSelection(curR, findNextVisibleIndex(curC, 1, totalCols, hiddenCols), e.shiftKey);
        }
        return true;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (ctx.mod) {
          jumpDataEdge(curR, curC, 0, -1, e.shiftKey);
        } else {
          moveSelection(curR, findNextVisibleIndex(curC, -1, totalCols, hiddenCols), e.shiftKey);
        }
        return true;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        moveSelection(
          curR,
          findNextVisibleIndex(curC, e.shiftKey ? -1 : 1, totalCols, hiddenCols),
          false,
        );
        return true;
      }
      if (e.key === 'PageDown') {
        e.preventDefault();
        moveSelection(curR + Math.max(1, visibleRowCapacity - 4), curC, e.shiftKey);
        return true;
      }
      if (e.key === 'PageUp') {
        e.preventDefault();
        moveSelection(curR - Math.max(1, visibleRowCapacity - 4), curC, e.shiftKey);
        return true;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        moveSelection(ctx.mod ? 0 : curR, 0, e.shiftKey);
        return true;
      }
      if (e.key === 'End') {
        e.preventDefault();
        moveSelection(ctx.mod ? totalRows - 1 : curR, Math.max(0, totalCols - 1), e.shiftKey);
        return true;
      }
      return false;
    });
  }, [
    applySheetZoom,
    copySelection,
    jumpDataEdge,
    moveSelection,
    selection.endRow,
    selection.endCol,
    totalRows,
    totalCols,
    visibleRowCapacity,
    hiddenRows,
    hiddenCols,
  ]);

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
        // Ensure scroll sync effect repositions the DOM scroller after the new sheet bounds load.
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
    [onStateChange],
  );

  const showSearchHit = useCallback(
    (hit: Pick<WorkbookSearchHit, 'docId' | 'sheetIndex' | 'row' | 'col'>, action?: number) => {
      if (hit.docId !== docId) return;
      if (action !== undefined && progress && progress.current() >= action) return;
      const scrollRowStart = Math.max(0, hit.row - Math.max(2, freezeRows));
      const scrollColStart = Math.max(0, hit.col - Math.max(1, freezeCols));
      if (hit.sheetIndex !== sheetIndex) {
        // Remember the origin so a failed target-sheet load can roll back
        // instead of stranding the user on a broken sheet.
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
      // Re-sync the DOM scrollbar to the jump target; otherwise the next
      // native scroll recomputes from the old position and jumps back.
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
      onStateChange,
      physicalRow,
      progress,
      rowStart,
      selectedCol,
      selectedRow,
      sheetIndex,
      viewRow,
    ],
  );

  // A cell quoted on the canvas is shown like a search hit: other sheets, hidden and filtered
  // rows included. The sheet can have shrunk since. One that is still loading clamps by itself.
  const showJumpRef = useRef((_jump: SheetJump) => {});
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

  // Cross-sheet search jump rollback / completion.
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
  }, [applySheetSwitch, hiddenCols, hiddenRows, rangeError, selectedCol, selectedRow, sheetIndex, sheetMeta]);

  // Execute search via Rust engine (serial & progressive across visible sheets).
  // Sequence- and requestId-guarded so stale replies never overwrite newer results.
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
          // Unscanned sheets remain: the total is only a lower bound.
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
      if (failedSheets.length > 0 && collected.length === 0) {
        setSearchError(true);
      } else {
        setSearchError(false);
      }
      if (failedSheets.length > 0) {
        // Failed sheets may hold more hits: total is a lower bound.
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

  // Mouse column resize + drag-selection listeners
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const drag = dragResizeRef.current;
      if (drag) {
        const deltaUnscaled = (e.clientX - drag.startX) / Math.max(MIN_SHEET_ZOOM, zoomRef.current);
        const nextW = Math.max(MIN_COL_W, Math.min(MAX_COL_W, Math.round(drag.startW + deltaUnscaled)));
        setColWidths((prev) => ({ ...prev, [drag.col]: nextW }));
        return;
      }
      if (dragSelectRef.current && scrollerRef.current) {
        const rect = scrollerRef.current.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        if (x > rowGutter && y > headerH) {
          const hit = hitTestGrid(x, y);
          if (hit) {
            setSelection((prev) => ({ ...prev, endRow: hit.row, endCol: hit.col }));
          }
        }
      }
    };
    const onUp = () => {
      dragResizeRef.current = null;
      dragSelectRef.current = false;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  });

  const activeMergeList = useMemo(
    () => chunkCacheRef.current.collectMerges(),
    [docId, sheetIndex, paintTick],
  );

  const hitTestGrid = useCallback(
    (clickX: number, clickY: number): { row: number; col: number } | null => {
      const rSlot = visRows.find((r) => clickY >= r.y && clickY < r.y + r.h);
      const cSlot = visCols.find((c) => clickX >= c.x && clickX < c.x + c.w);
      if (!rSlot || !cSlot) return null;
      return { row: rSlot.row, col: cSlot.col };
    },
    [visRows, visCols],
  );

  // Coalesced requestAnimationFrame Canvas 2D paint
  useEffect(() => {
    const paint = () => {
      rafRef.current = null;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      const w = Math.max(300, viewportSize.w);
      const h = Math.max(200, viewportSize.h);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const bg = readCssVar(containerRef.current, '--ov-bg', '#ffffff');
      const surface = readCssVar(containerRef.current, '--ov-surface', '#f4f5f7');
      const fg = readCssVar(containerRef.current, '--ov-fg', '#111827');
      const muted = readCssVar(containerRef.current, '--ov-muted', '#6b7280');
      const border = readCssVar(containerRef.current, '--ov-border', '#e5e7eb');
      const accent = readCssVar(containerRef.current, '--ov-accent', '#2563eb');

      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      // Column header strip
      ctx.fillStyle = surface;
      ctx.fillRect(0, 0, w, headerH);
      const headerFontPx = Math.max(8, Math.round(12 * zoom));
      ctx.font = `600 ${headerFontPx}px system-ui, -apple-system, "Segoe UI", sans-serif`;
      ctx.textBaseline = 'middle';
      ctx.fillStyle = muted;
      ctx.textAlign = 'center';
      for (const vc of visCols) {
        ctx.fillText(colIndexToLetters(vc.col), vc.x + vc.w / 2, headerH / 2);
      }

      // Row number gutter
      for (const vr of visRows) {
        ctx.fillStyle = surface;
        ctx.fillRect(0, vr.y, rowGutter, vr.h);
        ctx.fillStyle = muted;
        ctx.textAlign = 'center';
        ctx.fillText(String(physicalRow(vr.row) + 1), rowGutter / 2, vr.y + vr.h / 2);
      }

      // Batched gridlines
      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, headerH);
      ctx.lineTo(w, headerH);
      ctx.moveTo(rowGutter, 0);
      ctx.lineTo(rowGutter, h);
      for (const vc of visCols) {
        ctx.moveTo(vc.x + vc.w, 0);
        ctx.lineTo(vc.x + vc.w, h);
      }
      for (const vr of visRows) {
        ctx.moveTo(0, vr.y + vr.h);
        ctx.lineTo(w, vr.y + vr.h);
      }
      ctx.stroke();

      // Merge lookup bounded by visible cells, not merge count x cells.
      const mergeStartByCell = new Map<string, SheetMergeRange>();
      const mergeCoveredCells = new Set<string>();
      const visRowSet = new Set(visRows.map((r) => r.row));
      const visColSet = new Set(visCols.map((c) => c.col));
      for (const m of activeMergeList) {
        if (visRowSet.has(m.start_row) && visColSet.has(m.start_col)) {
          mergeStartByCell.set(`${m.start_row}:${m.start_col}`, m);
        }
        for (const vr of visRows) {
          if (vr.row < m.start_row || vr.row > m.end_row) continue;
          for (const vc of visCols) {
            if (vc.col < m.start_col || vc.col > m.end_col) continue;
            if (vr.row !== m.start_row || vc.col !== m.start_col) {
              mergeCoveredCells.add(`${vr.row}:${vc.col}`);
            }
          }
        }
      }

      const measureText = (font: string, txt: string): number => {
        const key = `${font}|${txt.length}|${txt.slice(0, 24)}`;
        const cached = textWidthCacheRef.current.get(key);
        if (cached !== undefined) return cached;
        if (textWidthCacheRef.current.size > 4000) textWidthCacheRef.current.clear();
        const width = ctx.measureText(txt).width;
        textWidthCacheRef.current.set(key, width);
        return width;
      };

      const activeHit = searchHits[activeHitIdx];

      // Paint cells & merged spans
      for (const vr of visRows) {
        for (const vc of visCols) {
          if (mergeCoveredCells.has(`${vr.row}:${vc.col}`)) {
            continue;
          }
          const merge = mergeStartByCell.get(`${vr.row}:${vc.col}`);

          let cellW = vc.w;
          let cellH = vr.h;
          if (merge) {
            // Span accumulation stops at the viewport edge: a merge
            // spanning to XFD must not iterate every column/row.
            cellW = 0;
            for (
              let mc = merge.start_col;
              mc <= merge.end_col && cellW <= viewportSize.w;
              mc += 1
            ) {
              cellW += getColWidth(mc);
            }
            cellH = 0;
            for (
              let mr = merge.start_row;
              mr <= merge.end_row && cellH <= viewportSize.h;
              mr += 1
            ) {
              cellH += getRowHeight(mr);
            }
          }

          const { text, cellType, style } = lookupCell(vr.row, vc.col);
          const bgColor = style?.bg_color ?? (vr.frozen ? surface : null);
          if (bgColor) {
            ctx.fillStyle = bgColor;
            ctx.fillRect(vc.x + 1, vr.y + 1, Math.max(0, cellW - 2), Math.max(0, cellH - 2));
          } else if (merge) {
            ctx.fillStyle = bg;
            ctx.fillRect(vc.x + 1, vr.y + 1, Math.max(0, cellW - 2), Math.max(0, cellH - 2));
          }

          // Selection range highlight
          const inSelection =
            vr.row >= normSel.r0 &&
            vr.row <= normSel.r1 &&
            vc.col >= normSel.c0 &&
            vc.col <= normSel.c1;
          if (inSelection) {
            ctx.fillStyle = 'rgba(37, 99, 235, 0.14)';
            ctx.fillRect(vc.x, vr.y, cellW, cellH);
          }
          if (activeHit && activeHit.row === physicalRow(vr.row) && activeHit.col === vc.col) {
            ctx.fillStyle = 'rgba(250, 204, 21, 0.35)';
            ctx.fillRect(vc.x, vr.y, cellW, cellH);
          }
          if (vr.row === selectedRow && vc.col === selectedCol) {
            ctx.strokeStyle = accent;
            ctx.lineWidth = 2;
            ctx.strokeRect(vc.x + 1, vr.y + 1, Math.max(0, cellW - 2), Math.max(0, cellH - 2));
            ctx.lineWidth = 1;
          }

          // Cell explicit borders
          if (style && style.border_mask > 0) {
            ctx.strokeStyle = muted;
            ctx.beginPath();
            if (style.border_mask & 1) {
              ctx.moveTo(vc.x, vr.y);
              ctx.lineTo(vc.x + cellW, vr.y);
            }
            if (style.border_mask & 2) {
              ctx.moveTo(vc.x + cellW, vr.y);
              ctx.lineTo(vc.x + cellW, vr.y + cellH);
            }
            if (style.border_mask & 4) {
              ctx.moveTo(vc.x, vr.y + cellH);
              ctx.lineTo(vc.x + cellW, vr.y + cellH);
            }
            if (style.border_mask & 8) {
              ctx.moveTo(vc.x, vr.y);
              ctx.lineTo(vc.x, vr.y + cellH);
            }
            ctx.stroke();
          }

          if (text) {
            const baseFontPx = style?.font_size ? Math.min(18, Math.max(10, style.font_size)) : 12;
            const fontPx = Math.max(8, Math.round(baseFontPx * zoom));
            const fontSpec = `${style?.italic ? 'italic ' : ''}${style?.bold ? '600 ' : ''}${fontPx}px system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif`;
            ctx.font = fontSpec;
            ctx.fillStyle = style?.color ?? fg;

            const align =
              style?.align ?? (cellType === 2 ? 'right' : cellType === 3 ? 'center' : 'left');
            const padX = Math.max(4, Math.round(8 * zoom));
            const availW = Math.max(0, cellW - padX * 2);
            ctx.textAlign = align === 'right' ? 'right' : align === 'center' ? 'center' : 'left';
            const textX =
              align === 'right'
                ? vc.x + cellW - padX
                : align === 'center'
                  ? vc.x + cellW / 2
                  : vc.x + padX;

            const shouldWrap = Boolean(style?.wrap) || text.includes('\n');
            if (shouldWrap && availW > 8) {
              const lineH = Math.max(10, Math.round(fontPx * 1.3));
              const maxLines = Math.max(1, Math.floor(Math.max(lineH, cellH - 4) / lineH));
              const wrappedLines = wrapCanvasTextLines(
                text,
                availW,
                (seg) => measureText(fontSpec, seg),
                maxLines,
              );
              ctx.save();
              ctx.beginPath();
              ctx.rect(vc.x + 3, vr.y + 1, Math.max(0, cellW - 6), Math.max(0, cellH - 2));
              ctx.clip();
              const blockH = wrappedLines.length * lineH;
              const startY =
                blockH < cellH - 4
                  ? vr.y + (cellH - blockH) / 2 + lineH / 2
                  : vr.y + 2 + lineH / 2;
              for (let li = 0; li < wrappedLines.length; li += 1) {
                ctx.fillText(wrappedLines[li], textX, startY + li * lineH);
              }
              ctx.restore();
            } else {
              const fits = measureText(fontSpec, text) <= availW;
              if (!fits) {
                ctx.save();
                ctx.beginPath();
                ctx.rect(vc.x + 4, vr.y, Math.max(0, cellW - 8), cellH);
                ctx.clip();
              }
              ctx.fillText(text, textX, vr.y + cellH / 2);
              if (!fits) {
                ctx.restore();
              }
            }
          }
        }
      }

      // Frozen pane divider accent lines
      if (freezeRows > 0) {
        const divY = visRows.filter((r) => r.frozen).reduce((acc, r) => acc + r.h, headerH);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(0, divY);
        ctx.lineTo(w, divY);
        ctx.stroke();
      }
      if (freezeCols > 0) {
        const divX = visCols.filter((c) => c.frozen).reduce((acc, c) => acc + c.w, rowGutter);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(divX, 0);
        ctx.lineTo(divX, h);
        ctx.stroke();
      }
      if (sheetMeta !== null) {
        recordViewerFirstContentPaint(docId);
      }
    };

    if (typeof requestAnimationFrame !== 'undefined') {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(paint);
      return () => {
        if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      };
    }
    paint();
    return undefined;
  }, [
    viewportSize,
    visCols,
    visRows,
    activeMergeList,
    lookupCell,
    normSel,
    selectedRow,
    selectedCol,
    freezeRows,
    freezeCols,
    getColWidth,
    getRowHeight,
    headerH,
    rowGutter,
    zoom,
    searchHits,
    activeHitIdx,
    paintTick,
  ]);

  const virtualHeight = Math.min(
    Math.max(headerH + defaultRowH, totalRows * defaultRowH + headerH),
    MAX_VIRTUAL_PX,
  );

  // Column geometry without scanning every column: default width for all
  // columns plus deltas for the (sparse) customized/native-width/hidden columns.
  // A far-column sheet (XFD = 16384 cols) stays O(custom widths), and
  // scroll-to-column is a binary search over prefix sums.
  const colGeometry = useMemo(() => {
    const deltas = new Map<number, number>();
    for (const [k, w] of Object.entries(nativeColWidths)) {
      const col = Number(k);
      if (col < totalCols) deltas.set(col, Math.max(16, Math.round(w * zoom)) - defaultColW);
    }
    for (const [k, w] of Object.entries(colWidths)) {
      const col = Number(k);
      if (col < totalCols) deltas.set(col, Math.max(16, Math.round(w * zoom)) - defaultColW);
    }
    for (const col of hiddenCols) {
      if (col < totalCols) deltas.set(col, -defaultColW);
    }
    const cols = [...deltas.keys()].sort((a, b) => a - b);
    const prefix: number[] = [];
    let acc = 0;
    for (const col of cols) {
      acc += deltas.get(col) ?? 0;
      prefix.push(acc);
    }
    const widthUpTo = (col: number): number => {
      // Width of columns [0, col).
      let lo = 0;
      let hi = cols.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cols[mid] < col) lo = mid + 1;
        else hi = mid;
      }
      return col * defaultColW + (lo > 0 ? prefix[lo - 1] : 0);
    };
    const colAtOffset = (offset: number): number => {
      let lo = 0;
      let hi = Math.max(0, totalCols - 1);
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (widthUpTo(mid) <= offset) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };
    return { widthUpTo, colAtOffset };
  }, [colWidths, nativeColWidths, hiddenCols, totalCols, defaultColW, zoom]);

  const virtualWidth = rowGutter + colGeometry.widthUpTo(totalCols);

  // Sync DOM scrollbar position to the restored `rowStart`/`colStart` once dimensions are known.
  useEffect(() => {
    if (initialScrollSyncedRef.current) return;
    const el = scrollerRef.current;
    if (!el || totalRows <= 0) return;
    initialScrollSyncedRef.current = true;
    const clampedRow = Math.max(0, Math.min(rowStart, Math.max(0, totalRows - 1)));
    const clampedCol = Math.max(0, Math.min(colStart, Math.max(0, totalCols - 1)));
    if (clampedRow !== rowStart) setRowStart(clampedRow);
    if (clampedCol !== colStart) setColStart(clampedCol);
    if (clampedRow > 0 && virtualHeight > el.clientHeight) {
      const maxScrollTop = Math.max(1, virtualHeight - el.clientHeight);
      const maxRowStart = Math.max(1, totalRows - Math.max(1, visibleRowCapacity - 4));
      el.scrollTop = Math.min(maxScrollTop, Math.round((clampedRow / maxRowStart) * maxScrollTop));
    }
    if (clampedCol > 0) {
      el.scrollLeft = colGeometry.widthUpTo(clampedCol);
    }
    restoredScroll.current = { top: el.scrollTop, left: el.scrollLeft };
  }, [totalRows, totalCols, virtualHeight, visibleRowCapacity, rowStart, colStart, colGeometry]);

  function autoFitColumn(colIdx: number) {
    let maxLen = 6;
    for (const vr of visRows) {
      const txt = lookupCell(vr.row, colIdx).text;
      if (txt.length > maxLen) maxLen = txt.length;
    }
    const targetW = Math.max(MIN_COL_W, Math.min(MAX_COL_W, Math.round(maxLen * 8.2 + 24)));
    setColWidths((prev) => ({ ...prev, [colIdx]: targetW }));
  }

  function sortColumn(col: number, direction: SortDirection) {
    setSortCol(col);
    setSortDir(direction);
  }

  function openCellMenu(e: React.MouseEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const keyboard = !e.clientX && !e.clientY;
    if (!keyboard && (x <= rowGutter || y <= headerH)) return;
    const hit = keyboard ? { row: selectedRow, col: selectedCol } : hitTestGrid(x, y);
    if (!hit || hit.row >= totalRows || hit.col >= totalCols) return;
    const { row, col } = hit;
    const inside = row >= normSel.r0 && row <= normSel.r1 && col >= normSel.c0 && col <= normSel.c1;
    const range = inside ? normSel : { r0: row, r1: row, c0: col, c1: col };
    if (!inside) {
      setSelection({ startRow: row, startCol: col, endRow: row, endCol: col });
      onStateChange({ selectedRow: physicalRow(row), selectedCol: col });
    }
    const cell = lookupCell(row, col);
    const copyGroup = { id: 'copy-range', label: t('menu.copy_axis') };
    const multiple = range.r0 !== range.r1 || range.c0 !== range.c1;
    contributeContextMenuItems([
      { id: 'cell-copy', label: t(multiple ? 'text_viewer.md_ctx_copy' : 'office_viewer.copy_cell'), run: () => copySelection(range) },
      ...(onExcerpt ? [{ id: 'excerpt-canvas', label: t('notes.excerpt_to_canvas'),
        run: () => void quoteRange(range).then((quoted) => { if (quoted) onExcerpt(quoted); })
          .catch(() => emitNotesToast({ kind: 'error', messageKey: 'notes.excerpt_failed' })) }] : []),
      ...(totalCols <= maxCopyCols ? [{ id: 'row-copy', group: copyGroup, label: t('menu.copy_row'),
        run: () => copySelection({ r0: row, r1: row, c0: 0, c1: totalCols - 1 }) }] : []),
      ...(totalRows <= maxCopyRows ? [{ id: 'column-copy', group: copyGroup, label: t('menu.copy_column'),
        run: () => copySelection({ r0: 0, r1: totalRows - 1, c0: col, c1: col }) }] : []),
      { id: 'sort-asc', label: t('office_viewer.sort_asc'), run: () => sortColumn(col, 'asc') },
      { id: 'sort-desc', label: t('office_viewer.sort_desc'), run: () => sortColumn(col, 'desc') },
      ...(cell.loaded && cell.text.trim() ? [{ id: 'filter-value', label: t('menu.filter_value'),
        run: () => setColFilterTexts(prev => ({ ...prev, [col]: cell.text })) }] : []),
    ]);
  }

  function handleGridMouseDown(e: React.MouseEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    const el = scrollerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const clickY = e.clientY - rect.top;

    if (clickX >= el.clientWidth || clickY >= el.clientHeight) {
      return;
    }

    // Column width drag handle near header border
    if (clickY <= headerH && clickX > rowGutter) {
      for (const vc of visCols) {
        if (Math.abs(clickX - (vc.x + vc.w)) <= 6) {
          if (e.detail >= 2) {
            autoFitColumn(vc.col);
            return;
          }
          const unscaledW = colWidths[vc.col] ?? nativeColWidths[vc.col] ?? DEFAULT_COL_W;
          dragResizeRef.current = { col: vc.col, startX: e.clientX, startW: unscaledW };
          return;
        }
      }
      return;
    }

    if (clickY <= headerH || clickX <= rowGutter) return;

    const hit = hitTestGrid(clickX, clickY);
    if (hit && hit.row < totalRows && hit.col < totalCols) {
      dragSelectRef.current = true;
      setSelection((prev) =>
        e.shiftKey
          ? { startRow: prev.startRow, startCol: prev.startCol, endRow: hit.row, endCol: hit.col }
          : { startRow: hit.row, startCol: hit.col, endRow: hit.row, endCol: hit.col },
      );
      if (!e.shiftKey) {
        onStateChange({ selectedRow: physicalRow(hit.row), selectedCol: hit.col });
      }
    }
  }

  function handleScroll(e: React.UIEvent<HTMLDivElement>) {
    const el = e.currentTarget;
    const restored = restoredScroll.current;
    restoredScroll.current = null;
    if (restored && el.scrollTop === restored.top && el.scrollLeft === restored.left) return;
    let nextRow = 0;
    if (virtualHeight <= el.clientHeight) {
      setRowStart((prev) => (prev === 0 ? prev : 0));
    } else {
      const maxScrollTop = Math.max(1, virtualHeight - el.clientHeight);
      const maxRowStart = Math.max(0, totalRows - Math.max(1, visibleRowCapacity - 4));
      const ratio = el.scrollTop / maxScrollTop;
      nextRow = Math.min(maxRowStart, Math.max(0, Math.round(ratio * maxRowStart)));
      setRowStart((prev) => (prev === nextRow ? prev : nextRow));
    }

    const nextCol = totalCols > 0 ? colGeometry.colAtOffset(el.scrollLeft) : 0;
    setColStart((prev) => (prev === nextCol ? prev : nextCol));
    onStateChange({ scrollRowStart: physicalRow(nextRow), scrollColStart: nextCol });
  }

  function handleGridWheel(e: React.WheelEvent<HTMLDivElement>) {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const delta = e.deltaY < 0 ? SHEET_ZOOM_STEP : -SHEET_ZOOM_STEP;
      applySheetZoom(zoomRef.current + delta);
    }
  }

  function openNameBox() {
    setNameBoxInput(cellRefLabel);
    setNameBoxEditing(true);
    window.setTimeout(() => {
      nameBoxInputRef.current?.focus();
      nameBoxInputRef.current?.select();
    }, 0);
  }

  function commitNameBox() {
    const parsed = parseA1Reference(nameBoxInput, sourceRows, totalCols);
    setNameBoxEditing(false);
    if (!parsed) return;
    const startRow = viewRow(parsed.startRow);
    const endRow = viewRow(parsed.endRow);
    setHiddenHit(startRow < 0 || endRow < 0);
    if (startRow < 0 || endRow < 0) return;
    setSelection({ ...parsed, startRow, endRow });
    const nextRowStart = Math.max(0, startRow - Math.max(freezeRows, 2));
    const nextColStart = Math.max(0, parsed.startCol - Math.max(freezeCols, 1));
    setRowStart(nextRowStart);
    setColStart(nextColStart);
    onStateChange({
      selectedRow: parsed.startRow,
      selectedCol: parsed.startCol,
      scrollRowStart: physicalRow(nextRowStart),
      scrollColStart: nextColStart,
    });
  }

  const switchSheet = useCallback(
    (nextSheetIndex: number) => {
      pendingSearchJumpRef.current = null;
      // Preserve workbook-scoped results across manual tab switches; clear only current-sheet results.
      if (searchScopeRef.current === 'current') {
        cancelActiveSearch();
        clearSearchResults();
      }
      applySheetSwitch(nextSheetIndex, {
        row: 0,
        col: 0,
        scrollRowStart: 0,
        scrollColStart: 0,
      });
    },
    [applySheetSwitch, cancelActiveSearch, clearSearchResults],
  );

  const sheetCmdRef = useRef({
    freezeActive,
    sheetIndex,
    sheets: info.sheets,
    openNameBox,
    copySelection,
    switchSheet,
    onStateChange,
    t,
  });
  sheetCmdRef.current = {
    freezeActive,
    sheetIndex,
    sheets: info.sheets,
    openNameBox,
    copySelection,
    switchSheet,
    onStateChange,
    t,
  };

  useEffect(() => {
    return registerViewerCommandProvider(docId, () => {
      const cur = sheetCmdRef.current;
      const cmds: ViewerPaletteCommand[] = [
        {
          id: 'sheet-freeze-header',
          label: `${cur.t('office_viewer.freeze_header')}${cur.freezeActive ? ' ✓' : ''}`,
          keywords: 'freeze header row spreadsheet',
          run: () => {
            const next = !cur.freezeActive;
            setFreezeOverride(next);
            cur.onStateChange({ freezeHeader: next });
          },
        },
        {
          id: 'sheet-copy-cell',
          label: cur.t('office_viewer.copy_cell'),
          shortcut: 'Ctrl+C',
          keywords: 'copy cell selection tsv spreadsheet',
          run: () => void cur.copySelection(),
        },
        {
          id: 'sheet-goto-cell',
          label: cur.t('text_viewer.goto_toggle'),
          keywords: 'goto cell name box jump a1',
          run: () => cur.openNameBox(),
        },
      ];
      if (cur.sheets.length > 1) {
        for (const sh of cur.sheets) {
          cmds.push({
            id: `sheet-tab-${sh.index}`,
            label: `${sh.name}${sh.index === cur.sheetIndex ? ' ✓' : ''}`,
            keywords: `sheet tab switch ${sh.name}`,
            run: () => cur.switchSheet(sh.index),
          });
        }
      }
      return cmds;
    });
  }, [docId]);

  const fmtRows = new Intl.NumberFormat(i18n.language).format(totalRows);
  const fmtCols = new Intl.NumberFormat(i18n.language).format(totalCols);
  const cellRefLabel = `${colIndexToLetters(selectedCol)}${physicalRow(selectedRow) + 1}`;
  const isMultiSelected = normSel.r0 !== normSel.r1 || normSel.c0 !== normSel.c1;

  return (
    <div ref={containerRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Unified Single-Row Spreadsheet Document Bar (Find + Name Box + Formula Preview + Freeze/Copy) */}
      <ViewerDocumentBar
        docId={docId}
        className="ov-sheet-tools"
        leading={
          <>
            {nameBoxEditing ? (
              <input
                ref={nameBoxInputRef}
                type="text"
                data-testid="office-name-box-input"
                aria-label={cellRefLabel}
                value={nameBoxInput}
                onChange={(e) => setNameBoxInput(e.target.value)}
                onBlur={() => setNameBoxEditing(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitNameBox();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setNameBoxEditing(false);
                  }
                }}
                className="ov-input ov-num w-20 shrink-0 rounded px-1.5 py-0.5 font-mono text-[11px] font-medium"
              />
            ) : (
              <button
                type="button"
                data-testid="office-cell-ref"
                onClick={openNameBox}
                className="ov-num shrink-0 cursor-text rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-0.5 font-mono text-[11px] font-medium hover:border-[var(--ov-accent)]"
              >
                {cellRefLabel}
              </button>
            )}
            {currentFormula && (
              <span
                data-testid="office-cell-formula"
                title={currentFormula}
                className="min-w-0 max-w-xs truncate rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-accent-soft)] px-2 py-0.5 font-mono text-[11px] text-[var(--ov-fg)]"
              >
                {currentFormula}
              </span>
            )}
            {deferredFormulas && formulaResult?.key === selectionKey && formulaResult.failed && (
              <button type="button" title={t('office_viewer.load_failed')} className="ov-btn-ghost"
                onClick={() => { setFormulaResult(null); setFormulaRetry((n) => n + 1); }}>
                {t('office_viewer.retry')}
              </button>
            )}
            {copyNotice && (
              <span data-testid="office-copy-notice" className="min-w-0 truncate text-[11px] text-[var(--ov-muted)]">
                {copyNotice === 'copied'
                  ? t('office_viewer.copied')
                  : copyNotice === 'truncated'
                    ? t('office_viewer.copy_truncated')
                    : t('office_viewer.copy_failed')}
              </span>
            )}
            <div
              data-testid="office-cell-value"
              data-loaded={selectedCellInfo.loaded ? 'true' : 'false'}
              className="min-w-0 flex-1 truncate rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] px-2 py-0.5 font-mono text-[11px]"
            >
              {selectedCellInfo.loaded ? selectedCellInfo.text || t('office_viewer.cell_empty') : '\u00A0'}
            </div>
          </>
        }
      >
        <button
          type="button"
          onClick={() => {
            const next = !freezeActive;
            setFreezeOverride(next);
            onStateChange({ freezeHeader: next });
          }}
          className={`ov-btn-ghost ${freezeActive ? 'ov-btn-ghost-active' : ''}`}
        >
          {t('office_viewer.freeze_header')}
        </button>
        <button
          type="button"
          data-testid="office-sort-asc-btn"
          aria-pressed={sortCol === selectedCol && sortDir === 'asc'}
          onClick={() => sortColumn(selectedCol, 'asc')}
          className={`ov-btn-ghost shrink-0 ${sortCol === selectedCol && sortDir === 'asc' ? 'ov-btn-ghost-active' : ''}`}
        >
          {t('office_viewer.sort_asc')}
        </button>
        <button
          type="button"
          data-testid="office-sort-desc-btn"
          aria-pressed={sortCol === selectedCol && sortDir === 'desc'}
          onClick={() => sortColumn(selectedCol, 'desc')}
          className={`ov-btn-ghost shrink-0 ${sortCol === selectedCol && sortDir === 'desc' ? 'ov-btn-ghost-active' : ''}`}
        >
          {t('office_viewer.sort_desc')}
        </button>
        <input
          type="text"
          data-testid="office-filter-input"
          aria-label={t('office_viewer.filter_placeholder')}
          placeholder={t('office_viewer.filter_placeholder')}
          value={colFilterTexts[selectedCol] ?? ''}
          onChange={(e) => {
            const val = e.target.value;
            setColFilterTexts((prev) => {
              const next = { ...prev };
              if (val.length === 0) {
                delete next[selectedCol];
              } else {
                next[selectedCol] = val;
              }
              return next;
            });
          }}
          className="ov-input w-28 rounded px-1.5 py-0.5 text-[11px]"
        />
        {hasActiveTransform && (
          <>
            {projectedRows && !projectedRows.blockedByMerge && (
              <span
                data-testid="office-filter-visible-count"
                className="ov-num shrink-0 text-[11px] text-[var(--ov-muted)]"
              >
                {t('office_viewer.filter_visible_count', {
                  visible: projectedRows.rowMap.length,
                  total: sourceRows,
                })}
              </span>
            )}
            <button
              type="button"
              data-testid="office-sort-reset-btn"
              onClick={() => {
                setSortCol(null);
                setSortDir('none');
                setColFilterTexts({});
              }}
              className="ov-btn-ghost shrink-0"
            >
              {t('office_viewer.sort_reset')}
            </button>
          </>
        )}
        {hiddenHit && <span role="status">{t('office_viewer.filtered_hit')}</span>}
        {projectedRows?.blockedByMerge && (
          <span
            data-testid="office-sort-blocked-merge"
            role="alert"
            className="shrink-0 text-[11px] text-[var(--ov-danger)]"
          >
            {t('office_viewer.sort_blocked_merge')}
          </span>
        )}
        <button
          type="button"
          data-testid="xlsx-copy-cell-btn"
          aria-label={copyNotice === 'copied' ? t('office_viewer.copied') : t('office_viewer.copy_cell')}
          onClick={() => copySelection()}
          className="ov-btn-ghost ov-md-tool"
        >
          <IconCopy size={13} />
        </button>
      </ViewerDocumentBar>

      {searchOpen && (
        <div className="ov-searchbar flex-col items-stretch gap-0 p-0 text-xs">
          <div
            data-testid="office-search-bar"
            className="flex min-w-0 flex-wrap items-center gap-1.5 px-3 py-1.5"
          >
            <IconSearch size={13} className="shrink-0 text-[var(--ov-muted)]" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => {
                const nextQuery = e.target.value;
                cancelActiveSearch();
                clearSearchResults();
                setSearchQuery(nextQuery);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  if (
                    !searchStale &&
                    searchHits.length > 0 &&
                    searchedQueryRef.current === searchQuery.trim() &&
                    searchedScopeRef.current === searchScopeRef.current &&
                    searchQuery.trim() !== ''
                  ) {
                    jumpHit(e.shiftKey ? activeHitIdx - 1 : activeHitIdx + 1);
                  } else {
                    void runSearch(searchQuery);
                  }
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  closeSearchBar();
                }
              }}
              placeholder={t('text_viewer.search_placeholder')}
              className="ov-input min-w-0 flex-1 rounded px-2 py-1 text-xs"
            />
            <div
              role="group"
              data-testid="office-search-scope"
              className="flex shrink-0 items-center rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] p-0.5 text-[11px]"
            >
              <button
                type="button"
                data-testid="office-search-scope-current"
                aria-pressed={searchScope === 'current'}
                onClick={() => {
                  if (searchScope === 'current') return;
                  setSearchScope('current');
                  searchScopeRef.current = 'current';
                  cancelActiveSearch();
                  clearSearchResults();
                  if (searchQuery.trim()) void runSearch(searchQuery, 'current');
                }}
                className={`cursor-pointer rounded px-1.5 py-0.5 ${
                  searchScope === 'current'
                    ? 'bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-fg)]'
                    : 'text-[var(--ov-muted)] hover:text-[var(--ov-fg)]'
                }`}
              >
                {t('office_viewer.search_scope_current')}
              </button>
              <button
                type="button"
                data-testid="office-search-scope-all"
                aria-pressed={searchScope === 'all_visible'}
                onClick={() => {
                  if (searchScope === 'all_visible') return;
                  setSearchScope('all_visible');
                  searchScopeRef.current = 'all_visible';
                  cancelActiveSearch();
                  clearSearchResults();
                  if (searchQuery.trim()) void runSearch(searchQuery, 'all_visible');
                }}
                className={`cursor-pointer rounded px-1.5 py-0.5 ${
                  searchScope === 'all_visible'
                    ? 'bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-fg)]'
                    : 'text-[var(--ov-muted)] hover:text-[var(--ov-fg)]'
                }`}
              >
                {t('office_viewer.search_scope_all_visible')}
              </button>
            </div>
            <button
              type="button"
              onClick={() => void runSearch(searchQuery)}
              className="ov-btn-ghost shrink-0"
            >
              {t('text_viewer.search_toggle')}
            </button>
            <span className="ov-num shrink-0 text-[11px] text-[var(--ov-muted)]">
              {searchHits.length > 0 ? `${activeHitIdx + 1} / ${searchHits.length}` : '0'}
            </span>
            {searchSearching && searchProgress && (
              <span
                data-testid="office-search-progress"
                className="ov-num shrink-0 text-[11px] text-[var(--ov-muted)]"
              >
                {t('office_viewer.search_progress', {
                  done: searchProgress.done,
                  total: searchProgress.total,
                })}
              </span>
            )}
            {searchCompleted &&
              !searchSearching &&
              !searchStale &&
              !searchError &&
              searchFailedSheets.length === 0 &&
              searchHits.length === 0 &&
              searchedQueryRef.current !== '' && (
                <span
                  data-testid="office-search-empty"
                  className="shrink-0 text-[11px] text-[var(--ov-muted)]"
                >
                  {t('office_viewer.search_no_results')}
                </span>
              )}
            {searchTruncated && searchHits.length > 0 && (
              <span
                data-testid="office-search-truncated"
                className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-600"
              >
                {t(
                  searchTotalAtLeast
                    ? 'office_viewer.search_truncated_at_least'
                    : 'office_viewer.search_truncated',
                  {
                    shown: searchHits.length,
                    total: searchTotalHits,
                  },
                )}
              </span>
            )}
            {searchFailedSheets.length > 0 && !searchError && (
              <span
                data-testid="office-search-partial-failure"
                className="min-w-0 max-w-xs truncate rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-300"
                title={searchFailedSheets.join(', ')}
              >
                {t('office_viewer.search_partial_failure', {
                  count: searchFailedSheets.length,
                })}
              </span>
            )}
            {searchStale && (
              <span
                data-testid="office-search-stale"
                className="shrink-0 text-[11px] text-amber-700 dark:text-amber-300"
              >
                {searchStaleReason === 'missing'
                  ? `${t('external_change.missing')} ${t('office_viewer.search_results_cleared')}`
                  : searchStaleReason === 'access_denied'
                    ? `${t('external_change.access_denied')} ${t('office_viewer.search_results_cleared')}`
                    : searchStaleReason === 'sharing_violation'
                      ? `${t('external_change.temporarily_unavailable')} ${t('office_viewer.search_results_cleared')}`
                      : t('office_viewer.search_stale')}
              </span>
            )}
            {searchError && (
              <span data-testid="office-search-error" className="shrink-0 text-[11px] text-red-600">
                {t('office_viewer.search_failed')}
              </span>
            )}
            <button
              type="button"
              disabled={searchHits.length === 0 || searchStale}
              onClick={() => jumpHit(activeHitIdx - 1)}
              className="ov-btn-ghost shrink-0 disabled:opacity-40"
            >
              {t('text_viewer.search_prev')}
            </button>
            <button
              type="button"
              disabled={searchHits.length === 0 || searchStale}
              onClick={() => jumpHit(activeHitIdx + 1)}
              className="ov-btn-ghost shrink-0 disabled:opacity-40"
            >
              {t('text_viewer.search_next')}
            </button>
            <button
              type="button"
              aria-label={t('text_viewer.search_close')}
              onClick={closeSearchBar}
              className="ov-btn-ghost shrink-0"
            >
              <IconClose size={12} />
            </button>
          </div>
          {searchScope === 'all_visible' && searchHits.length > 0 && !searchStale && (
            <div
              role="listbox"
              data-testid="office-search-results"
              className="flex max-h-40 min-w-0 shrink-0 flex-col overflow-y-auto border-t border-[var(--ov-border-subtle)] bg-[var(--ov-bg)]"
            >
              {searchHits.map((hit, idx) => (
                <button
                  key={`${hit.sheetIndex}:${hit.row}:${hit.col}`}
                  type="button"
                  role="option"
                  aria-selected={idx === activeHitIdx}
                  data-testid="office-search-result-item"
                  onClick={() => jumpHit(idx)}
                  className={`flex w-full min-w-0 shrink-0 cursor-pointer items-center gap-2 border-b border-[var(--ov-border-subtle)]/50 px-3 py-1 text-start text-xs hover:bg-[var(--ov-surface-hover)] ${
                    idx === activeHitIdx ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''
                  }`}
                >
                  <span className="max-w-[45%] min-w-0 shrink-0 truncate font-mono text-[11px] font-medium text-[var(--ov-accent)]">
                    {`${hit.sheetName}!${hit.address}`}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[var(--ov-fg)]">{hit.value}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Spreadsheet Bottom Status Items */}
      <ViewerStatusItems>
        {info.has_complex_elements && (
          <span
            data-testid="office-complex-notice"
            title={formatOfficeComplexNotice(info, t)}
            className="block max-w-[420px] break-words text-[11px]"
          >
            {formatOfficeComplexNotice(info, t)}
          </span>
        )}
        {isMultiSelected && selectionLoaded && selectionStats.numericCount > 0 && (
          <span data-testid="office-selection-stats" className="ov-num font-mono text-[11px]">
            {t('office_viewer.selection_stats', {
              count: selectionStats.cellCount,
              sum: new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 4 }).format(
                selectionStats.sum,
              ),
              avg: new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 4 }).format(
                selectionStats.avg,
              ),
            })}
          </span>
        )}
        <span className="ov-num font-mono text-[11px]">
          {t('office_viewer.meta_dims', { rows: fmtRows, cols: fmtCols })}
        </span>
      </ViewerStatusItems>

      {(rangeError || projectionError) && (
        <div
          data-testid="office-range-error"
          className="flex shrink-0 items-center gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-3 py-1.5 text-xs"
        >
          <span className="min-w-0 flex-1 truncate">{t('office_viewer.load_failed')}</span>
          <button
            type="button"
            data-testid="office-range-retry"
            className="ov-btn-ghost shrink-0"
            onClick={() => setRangeRetryNonce((n) => n + 1)}
          >
            {t('office_viewer.retry')}
          </button>
        </div>
      )}

      {/* Decoupled Canvas Layer + Virtual Scrollbar Overlay */}
      <div ref={stageRef} className="relative min-h-0 flex-1 overflow-hidden">
        <canvas
          ref={canvasRef}
          data-testid="office-sheet-canvas"
          className="pointer-events-none absolute inset-0 block"
          style={{ width: `${viewportSize.w}px`, height: `${viewportSize.h}px` }}
        />
        <div
          ref={scrollerRef}
          onScroll={handleScroll}
          onWheel={handleGridWheel}
          onContextMenu={openCellMenu}
          onMouseDown={handleGridMouseDown}
          data-testid="office-sheet-scroller"
          className="absolute inset-0 cursor-cell overflow-auto bg-transparent"
        >
          <div style={{ width: `${virtualWidth}px`, height: `${virtualHeight}px` }} />
        </div>
      </div>

      {/* Multi-Sheet Bottom Tabs */}
      <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-t border-[var(--ov-border)] bg-[var(--ov-chrome)] px-2 py-1 text-xs">
        {info.sheets.map((sh) => (
          <button
            key={sh.index}
            type="button"
            onClick={() => switchSheet(sh.index)}
            className={`shrink-0 rounded-md px-2.5 py-0.5 transition-colors ${
              sheetIndex === sh.index
                ? 'border border-[var(--ov-border)] bg-[var(--ov-bg)] font-medium text-[var(--ov-fg)] shadow-2xs'
                : 'border border-transparent text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]'
            }`}
          >
            {sh.name}
          </button>
        ))}
      </div>

      <SheetPrintModal
        open={sheetPrintOpen}
        docId={docId}
        sheetIndex={sheetIndex}
        sheetName={info.sheets[sheetIndex]?.name ?? ''}
        totalRows={sheetMeta?.totalRows ?? info.sheets[sheetIndex]?.row_count ?? 0}
        totalCols={sheetMeta?.totalCols ?? info.sheets[sheetIndex]?.col_count ?? 0}
        selection={normSel}
        onClose={() => setSheetPrintOpen(false)}
      />
    </div>
  );
}
