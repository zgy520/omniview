import { useCallback, useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { engineClient } from '../../services/engineClient';
import type { OfficeDocumentInfo, SheetRangeResponse } from '../../types/engine';
import {
  CHUNK_COLS,
  CHUNK_ROWS,
  SpreadsheetChunkCache,
  type CellSelectionRange,
  type ChunkCoord,
} from './spreadsheetCache';

export interface SheetMetaSnapshot {
  totalRows: number;
  totalCols: number;
  freezeRows: number;
  freezeCols: number;
}

interface UseSpreadsheetDataCacheOptions {
  docId: number;
  sheetIndex: number;
  sheetKey: string;
  requiredChunksKey: string;
  rangeRetryNonce: number;
  deferredFormulas: boolean;
  projectedRows: { id: number; rowMap: number[] } | null;
  chunkCacheRef: MutableRefObject<SpreadsheetChunkCache>;
  restoreClampedRef: MutableRefObject<boolean>;
  rangeSeqRef: MutableRefObject<number>;
  inFlightRef: MutableRefObject<Map<string, Promise<SheetRangeResponse>>>;
  sheetKeyRef: MutableRefObject<string>;
  unmountedRef: MutableRefObject<boolean>;
  infoRefreshedSheetRef: MutableRefObject<number>;
  requiredChunksRef: MutableRefObject<ChunkCoord[]>;
  onInfoChangeRef: MutableRefObject<((info: OfficeDocumentInfo) => void) | undefined>;
  setSelection: Dispatch<SetStateAction<CellSelectionRange>>;
  setRowStart: Dispatch<SetStateAction<number>>;
  setColStart: Dispatch<SetStateAction<number>>;
  setSheetMeta: Dispatch<SetStateAction<SheetMetaSnapshot | null>>;
  setNativeColWidths: Dispatch<SetStateAction<Record<number, number>>>;
  setNativeRowHeights: Dispatch<SetStateAction<Record<number, number>>>;
  setHiddenCols: Dispatch<SetStateAction<Set<number>>>;
  setHiddenRows: Dispatch<SetStateAction<Set<number>>>;
  setPaintTick: Dispatch<SetStateAction<number>>;
  setRangeError: Dispatch<SetStateAction<boolean>>;
}

export function useSpreadsheetDataCache({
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
}: UseSpreadsheetDataCacheOptions) {
  const ingestChunk = useCallback(
    (cr: number, cc: number, res: SheetRangeResponse, expectedSheetKey: string) => {
      chunkCacheRef.current.putChunk(cr, cc, res);
      if (!restoreClampedRef.current) {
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
    [
      chunkCacheRef,
      docId,
      infoRefreshedSheetRef,
      onInfoChangeRef,
      restoreClampedRef,
      setColStart,
      setHiddenCols,
      setHiddenRows,
      setNativeColWidths,
      setNativeRowHeights,
      setPaintTick,
      setRowStart,
      setSelection,
      setSheetMeta,
      sheetIndex,
      sheetKeyRef,
      unmountedRef,
    ],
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
            window: {
              sheet_index: sheetIndex,
              row_start: cr * CHUNK_ROWS,
              row_count: CHUNK_ROWS,
              col_start: cc * CHUNK_COLS,
              col_count: CHUNK_COLS,
              include_formulas: !deferredFormulas,
            },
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
    [chunkCacheRef, deferredFormulas, docId, inFlightRef, ingestChunk, projectedRows, sheetIndex, sheetKey, sheetKeyRef, unmountedRef],
  );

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
  }, [chunkCacheRef, docId, fetchChunk, rangeRetryNonce, rangeSeqRef, requiredChunksKey, requiredChunksRef, setRangeError, sheetIndex, unmountedRef]);

  const lookupCell = useCallback(
    (r: number, c: number) => chunkCacheRef.current.lookupCell(r, c),
    [chunkCacheRef],
  );

  return { ingestChunk, fetchChunk, lookupCell };
}
