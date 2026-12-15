import type {
  SheetCellStyle,
  SheetFormulaCell,
  SheetMergeRange,
  SheetRangeResponse,
} from '../../types/office';

export const CHUNK_ROWS = 64;
export const CHUNK_COLS = 24;
const DEFAULT_MAX_CHUNKS = 32;

export interface CellSelectionRange {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

export interface NormalizedSelection {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}

export interface SpreadsheetCellValue {
  text: string;
  cellType: number;
  style?: SheetCellStyle;
  formula?: string;
}

export interface SpreadsheetCellLookup extends SpreadsheetCellValue {
  loaded: boolean;
}

export interface ChunkCoord {
  cr: number;
  cc: number;
}

export interface RequiredChunksInput {
  rowStart: number;
  colStart: number;
  visibleRows: number;
  visibleCols: number;
  totalRows: number;
  totalCols: number;
  freezeRows: number;
  freezeCols: number;
  selectedRow: number;
  selectedCol: number;
  selection?: NormalizedSelection;
  maxSelectionChunks?: number;
}

export function normalizeSelection(sel: CellSelectionRange): NormalizedSelection {
  return {
    r0: Math.min(sel.startRow, sel.endRow),
    c0: Math.min(sel.startCol, sel.endCol),
    r1: Math.max(sel.startRow, sel.endRow),
    c1: Math.max(sel.startCol, sel.endCol),
  };
}

export function serializeSelectionTsv(
  sel: NormalizedSelection,
  getCellText: (r: number, c: number) => string,
): string {
  const rowCap = Math.min(sel.r1, sel.r0 + 2000);
  const colCap = Math.min(sel.c1, sel.c0 + 200);
  const lines: string[] = [];
  for (let r = sel.r0; r <= rowCap; r += 1) {
    const cols: string[] = [];
    for (let c = sel.c0; c <= colCap; c += 1) {
      const raw = getCellText(r, c);
      if (raw.includes('\t') || raw.includes('\n') || raw.includes('"')) {
        cols.push(`"${raw.replaceAll('"', '""')}"`);
      } else {
        cols.push(raw);
      }
    }
    lines.push(cols.join('\t'));
  }
  return lines.join('\n');
}

export interface SelectionStats {
  cellCount: number;
  numericCount: number;
  sum: number;
  avg: number;
}

export function computeSelectionStats(
  sel: NormalizedSelection,
  getCellText: (r: number, c: number) => string,
): SelectionStats {
  const totalCells = (sel.r1 - sel.r0 + 1) * (sel.c1 - sel.c0 + 1);
  if (totalCells <= 1 || totalCells > 5000) {
    return { cellCount: totalCells, numericCount: 0, sum: 0, avg: 0 };
  }
  let nonEmptyCount = 0;
  let numericCount = 0;
  let sum = 0;
  for (let r = sel.r0; r <= sel.r1; r += 1) {
    for (let c = sel.c0; c <= sel.c1; c += 1) {
      const raw = getCellText(r, c).trim();
      if (!raw) continue;
      nonEmptyCount += 1;
      const cleaned = raw.replaceAll(',', '').replace(/^[$¥€£]/, '').replace(/%$/, '');
      if (cleaned !== '' && Number.isFinite(Number(cleaned))) {
        const num = Number(cleaned);
        numericCount += 1;
        sum += raw.endsWith('%') ? num / 100 : num;
      }
    }
  }
  return {
    cellCount: nonEmptyCount,
    numericCount,
    sum,
    avg: numericCount > 0 ? sum / numericCount : 0,
  };
}

export function readCellFromRange(
  chunk: SheetRangeResponse,
  row: number,
  col: number,
): SpreadsheetCellValue {
  const lr = row - chunk.row_start;
  const lc = col - chunk.col_start;
  if (lr < 0 || lr >= chunk.rows.length || lc < 0 || lc >= (chunk.rows[lr]?.length ?? 0)) {
    return { text: '', cellType: 0 };
  }
  const text = chunk.rows[lr]?.[lc] ?? '';
  const cellType = chunk.cell_types?.[lr]?.[lc] ?? (text ? 1 : 0);
  const styleIdx = chunk.cell_styles?.[lr]?.[lc] ?? 0;
  const style = chunk.styles?.[styleIdx];
  const formula = chunk.formulas?.find((f: SheetFormulaCell) => f.row === row && f.col === col)?.formula;
  return { text, cellType, style, formula };
}

export function enumerateRangeChunks(
  sel: NormalizedSelection,
  totalRows?: number,
  totalCols?: number,
): ChunkCoord[] {
  const maxR = totalRows && totalRows > 0 ? Math.min(sel.r1, totalRows - 1) : sel.r1;
  const maxC = totalCols && totalCols > 0 ? Math.min(sel.c1, totalCols - 1) : sel.c1;
  const r0 = Math.max(0, Math.min(sel.r0, maxR));
  const c0 = Math.max(0, Math.min(sel.c0, maxC));
  const cr0 = Math.floor(r0 / CHUNK_ROWS);
  const cr1 = Math.floor(Math.max(r0, maxR) / CHUNK_ROWS);
  const cc0 = Math.floor(c0 / CHUNK_COLS);
  const cc1 = Math.floor(Math.max(c0, maxC) / CHUNK_COLS);
  const coords: ChunkCoord[] = [];
  for (let cr = cr0; cr <= cr1; cr += 1) {
    for (let cc = cc0; cc <= cc1; cc += 1) {
      coords.push({ cr, cc });
    }
  }
  return coords;
}

export function computeRequiredSpreadsheetChunks(input: RequiredChunksInput): ChunkCoord[] {
  const maxRowIdx =
    input.totalRows > 0
      ? input.totalRows - 1
      : Math.max(0, input.rowStart + Math.max(1, input.visibleRows) - 1, input.selectedRow);
  const maxColIdx =
    input.totalCols > 0
      ? input.totalCols - 1
      : Math.max(0, input.colStart + Math.max(1, input.visibleCols) - 1, input.selectedCol);

  const rStart = Math.max(0, Math.min(input.rowStart, maxRowIdx));
  const rEnd = Math.max(rStart, Math.min(input.rowStart + Math.max(1, input.visibleRows) - 1, maxRowIdx));
  const cStart = Math.max(0, Math.min(input.colStart, maxColIdx));
  const cEnd = Math.max(cStart, Math.min(input.colStart + Math.max(1, input.visibleCols) - 1, maxColIdx));

  const rowChunks = new Set<number>();
  for (let cr = Math.floor(rStart / CHUNK_ROWS); cr <= Math.floor(rEnd / CHUNK_ROWS); cr += 1) {
    rowChunks.add(cr);
  }
  if (input.freezeRows > 0) {
    const fRowEnd = Math.min(input.freezeRows - 1, maxRowIdx);
    for (let cr = 0; cr <= Math.floor(fRowEnd / CHUNK_ROWS); cr += 1) {
      rowChunks.add(cr);
    }
  }

  const colChunks = new Set<number>();
  for (let cc = Math.floor(cStart / CHUNK_COLS); cc <= Math.floor(cEnd / CHUNK_COLS); cc += 1) {
    colChunks.add(cc);
  }
  if (input.freezeCols > 0) {
    const fColEnd = Math.min(input.freezeCols - 1, maxColIdx);
    for (let cc = 0; cc <= Math.floor(fColEnd / CHUNK_COLS); cc += 1) {
      colChunks.add(cc);
    }
  }

  const dedup = new Map<string, ChunkCoord>();
  const addCoord = (cr: number, cc: number) => {
    const k = `${cr}:${cc}`;
    if (!dedup.has(k)) {
      dedup.set(k, { cr, cc });
    }
  };

  for (const cr of rowChunks) {
    for (const cc of colChunks) {
      addCoord(cr, cc);
    }
  }

  const selR = Math.max(0, Math.min(input.selectedRow, maxRowIdx));
  const selC = Math.max(0, Math.min(input.selectedCol, maxColIdx));
  addCoord(Math.floor(selR / CHUNK_ROWS), Math.floor(selC / CHUNK_COLS));

  if (
    input.selection &&
    (input.selection.r0 !== input.selection.r1 || input.selection.c0 !== input.selection.c1)
  ) {
    const sR0 = Math.max(0, Math.min(input.selection.r0, maxRowIdx));
    const sR1 = Math.max(sR0, Math.min(input.selection.r1, maxRowIdx));
    const sC0 = Math.max(0, Math.min(input.selection.c0, maxColIdx));
    const sC1 = Math.max(sC0, Math.min(input.selection.c1, maxColIdx));
    const totalSelCells = (sR1 - sR0 + 1) * (sC1 - sC0 + 1);
    const selCr0 = Math.floor(sR0 / CHUNK_ROWS);
    const selCr1 = Math.floor(sR1 / CHUNK_ROWS);
    const selCc0 = Math.floor(sC0 / CHUNK_COLS);
    const selCc1 = Math.floor(sC1 / CHUNK_COLS);
    const selChunkCount = (selCr1 - selCr0 + 1) * (selCc1 - selCc0 + 1);
    if (totalSelCells <= 5000 && selChunkCount <= (input.maxSelectionChunks ?? 8)) {
      for (let cr = selCr0; cr <= selCr1; cr += 1) {
        for (let cc = selCc0; cc <= selCc1; cc += 1) {
          addCoord(cr, cc);
        }
      }
    }
  }

  return [...dedup.values()].sort((a, b) => (a.cr !== b.cr ? a.cr - b.cr : a.cc - b.cc));
}

export class SpreadsheetChunkCache {
  private chunks = new Map<string, SheetRangeResponse>();
  // A missing entry is unknown; null is a confirmed non-formula cell. Keep recent
  // selections only, independently of value chunks (a 1×1 reply isn't a whole chunk).
  private selectedFormulas = new Map<string, string | null>();
  private keyPrefix = '';
  private readonly maxChunks: number;

  constructor(maxChunks: number = DEFAULT_MAX_CHUNKS) {
    this.maxChunks = Math.max(1, maxChunks);
  }

  reset(docId: number, sheetIndex: number): boolean {
    const nextPrefix = `${docId}:${sheetIndex}:`;
    if (nextPrefix !== this.keyPrefix) {
      this.clear();
      this.keyPrefix = nextPrefix;
      return true;
    }
    return false;
  }

  clear(): void {
    this.chunks.clear();
    this.selectedFormulas.clear();
  }

  formulaAt(row: number, col: number): string | null | undefined {
    return this.selectedFormulas.get(`${row}:${col}`);
  }

  rememberFormula(row: number, col: number, text: string | null): void {
    if (text && text.length > 4096) return; // Still display long formulas, without retaining them.
    const key = `${row}:${col}`;
    this.selectedFormulas.delete(key);
    this.selectedFormulas.set(key, text);
    if (this.selectedFormulas.size > 32) {
      const oldest = this.selectedFormulas.keys().next().value;
      if (oldest !== undefined) this.selectedFormulas.delete(oldest);
    }
  }

  private chunkKey(chunkR: number, chunkC: number): string {
    return `${this.keyPrefix}${chunkR}:${chunkC}`;
  }

  hasChunk(chunkR: number, chunkC: number): boolean {
    return this.chunks.has(this.chunkKey(chunkR, chunkC));
  }

  getChunk(chunkR: number, chunkC: number): SheetRangeResponse | undefined {
    const key = this.chunkKey(chunkR, chunkC);
    const hit = this.chunks.get(key);
    if (hit) {
      this.chunks.delete(key);
      this.chunks.set(key, hit);
    }
    return hit;
  }

  putChunk(chunkR: number, chunkC: number, res: SheetRangeResponse): void {
    const key = this.chunkKey(chunkR, chunkC);
    if (this.chunks.has(key)) {
      this.chunks.delete(key);
    } else if (this.chunks.size >= this.maxChunks) {
      const oldest = this.chunks.keys().next().value;
      if (oldest !== undefined) this.chunks.delete(oldest);
    }
    this.chunks.set(key, res);
  }

  put(res: SheetRangeResponse): void {
    const cr = Math.floor(res.row_start / CHUNK_ROWS);
    const cc = Math.floor(res.col_start / CHUNK_COLS);
    this.putChunk(cr, cc, res);
  }

  getChunkForCell(row: number, col: number): SheetRangeResponse | undefined {
    const cr = Math.floor(row / CHUNK_ROWS);
    const cc = Math.floor(col / CHUNK_COLS);
    return this.getChunk(cr, cc);
  }

  lookupCell(row: number, col: number): SpreadsheetCellLookup {
    const chunk = this.getChunkForCell(row, col);
    if (!chunk) return { loaded: false, text: '', cellType: 0 };
    return { loaded: true, ...readCellFromRange(chunk, row, col) };
  }

  getCell(row: number, col: number): SpreadsheetCellValue {
    const { text, cellType, style, formula } = this.lookupCell(row, col);
    return { text, cellType, style, formula };
  }

  isRangeLoaded(sel: NormalizedSelection, totalRows?: number, totalCols?: number): boolean {
    return enumerateRangeChunks(sel, totalRows, totalCols).every(({ cr, cc }) =>
      this.hasChunk(cr, cc),
    );
  }

  collectMerges(): SheetMergeRange[] {
    const seen = new Set<string>();
    const out: SheetMergeRange[] = [];
    for (const chunk of this.chunks.values()) {
      for (const m of chunk.merges ?? []) {
        const k = `${m.start_row}:${m.start_col}:${m.end_row}:${m.end_col}`;
        if (!seen.has(k)) {
          seen.add(k);
          out.push(m);
        }
      }
    }
    return out;
  }
}
