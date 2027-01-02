import { contributeContextMenuItems } from '../../utils/contextMenuContributions';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import {
  isZoomInShortcut,
  isZoomOutShortcut,
  isZoomResetShortcut,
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
import type {
  OfficeDocumentInfo,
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
import { paintSpreadsheetGrid } from './paintSpreadsheetCanvas';
import { useSpreadsheetDataCache, type SheetMetaSnapshot } from './useSpreadsheetDataCache';
import { useSpreadsheetSearch } from './useSpreadsheetSearch';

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
const MAX_EXCERPT_ROWS = 50;
const MAX_EXCERPT_COLS = 20;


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
  const [sheetMeta, setSheetMeta] = useState<SheetMetaSnapshot | null>(null);
  const [copyNotice, setCopyNotice] = useState<'copied' | 'failed' | 'truncated' | null>(null);
  const [rangeError, setRangeError] = useState<boolean>(false);
  const [rangeRetryNonce, setRangeRetryNonce] = useState<number>(0);
  const rangeSeqRef = useRef<number>(0);
  const copySeqRef = useRef<number>(0);
  const copyNoticeTimerRef = useRef<number | null>(null);
  const inFlightRef = useRef<Map<string, Promise<SheetRangeResponse>>>(new Map());
  const sheetKeyRef = useRef<string>('');
  const unmountedRef = useRef<boolean>(false);
  const infoRefreshedSheetRef = useRef<number>(initialSheetIndex);
  const [paintTick, setPaintTick] = useState<number>(0);

  // XLS-02 / XLS-03: non-mutating column sort & autofilter view projection.
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<SortDirection>('none');
  const [colFilterTexts, setColFilterTexts] = useState<Record<number, string>>({});
  const [sheetPrintOpen, setSheetPrintOpen] = useState<boolean>(false);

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

  const { fetchChunk, lookupCell } = useSpreadsheetDataCache({
    docId,
    sheetIndex,
    sheetKey,
    requiredChunksKey,
    rangeRetryNonce,
    deferredFormulas,
    projectedRows,
    chunkCacheRef,
    restoreClampedRef,
    rangeSeqRef,
    inFlightRef,
    sheetKeyRef,
    unmountedRef,
    infoRefreshedSheetRef,
    requiredChunksRef,
    onInfoChangeRef,
    setSelection,
    setRowStart,
    setColStart,
    setSheetMeta,
    setNativeColWidths,
    setNativeRowHeights,
    setHiddenCols,
    setHiddenRows,
    setPaintTick,
    setRangeError,
  });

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

  const {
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
    searchStaleReason,
    searchTotalAtLeast,
    searchCompleted,
    searchError,
    activeHitIdx,
    searchedQueryRef,
    searchedScopeRef,
    cancelActiveSearch,
    clearSearchResults,
    clearPendingJump,
    closeSearchBar,
    applySheetSwitch,
    runSearch,
    jumpHit,
  } = useSpreadsheetSearch({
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
  });

  // Register Find capability (CAP-01) & Zoom actions for the shell common menu bar
  const sheetViewId = useAppStore(
    (s) => s.viewBindings[docId]?.viewId ?? `document:${docId}`,
  );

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
      paintSpreadsheetGrid({
        docId,
        canvas,
        container: containerRef.current,
        viewportSize,
        headerH,
        rowGutter,
        zoom,
        visCols,
        visRows,
        activeMergeList,
        normSel,
        selectedRow,
        selectedCol,
        freezeRows,
        freezeCols,
        activeHit: searchHits[activeHitIdx],
        sheetMetaPresent: sheetMeta !== null,
        textWidthCache: textWidthCacheRef.current,
        physicalRow,
        getColWidth,
        getRowHeight,
        lookupCell,
      });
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
    docId,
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
    physicalRow,
    sheetMeta,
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
      clearPendingJump();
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
    [applySheetSwitch, cancelActiveSearch, clearPendingJump, clearSearchResults],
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
