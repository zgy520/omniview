/**
 * Frontend coordinate projection (`physical_row <-> view_row`), stable column sort,
 * and multi-condition non-mutating autofilter for SpreadsheetCanvasView (`XLS-02` / `XLS-03`, ADR-015).
 */

export type SortDirection = 'none' | 'asc' | 'desc';

export interface ColumnFilter {
  allowedValues?: ReadonlySet<string>;
  contains?: string;
  nonEmptyOnly?: boolean;
  emptyOnly?: boolean;
}

export interface SheetViewTransformState {
  sortCol: number | null;
  sortDir: SortDirection;
  filters: Record<number, ColumnFilter>;
  freezeRows: number;
}

export interface ProjectedSheetRows {
  /** Maps `view_row` -> `physical_row`. */
  rowMap: number[];
  /** Maps `physical_row` -> `view_row` (missing when filtered out / hidden). */
  physicalToView: Map<number, number>;
  blockedByMerge: boolean;
}

export interface MergeRangeLike {
  start_row: number;
  end_row: number;
}

function isFilterActive(f: ColumnFilter | undefined): boolean {
  if (!f) return false;
  return Boolean(
    f.allowedValues !== undefined ||
      (f.contains && f.contains.length > 0) ||
      f.nonEmptyOnly ||
      f.emptyOnly,
  );
}

export function matchesColumnFilter(value: string, filter: ColumnFilter): boolean {
  const isEmpty = value.trim().length === 0;
  if (filter.emptyOnly && !isEmpty) return false;
  if (filter.nonEmptyOnly && isEmpty) return false;
  if (filter.allowedValues !== undefined && !filter.allowedValues.has(value)) return false;
  if (filter.contains && filter.contains.length > 0) {
    if (!value.toLowerCase().includes(filter.contains.toLowerCase())) return false;
  }
  return true;
}

function parseNumberLike(s: string): number | null {
  const cleaned = s.replaceAll(',', '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseBoolLike(s: string): boolean | null {
  const lower = s.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  return null;
}

export function compareCellValues(a: string, b: string, desc: boolean): number {
  const ta = a.trim();
  const tb = b.trim();
  if (!ta && !tb) return 0;
  if (!ta) return 1; // empty pinned to bottom regardless of direction
  if (!tb) return -1;

  const na = parseNumberLike(ta);
  const nb = parseNumberLike(tb);
  let cmp: number;
  if (na !== null && nb !== null) {
    cmp = na - nb;
  } else if (na !== null) {
    cmp = -1;
  } else if (nb !== null) {
    cmp = 1;
  } else {
    const ba = parseBoolLike(ta);
    const bb = parseBoolLike(tb);
    if (ba !== null && bb !== null) {
      cmp = Number(ba) - Number(bb);
    } else if (ba !== null) {
      cmp = -1;
    } else if (bb !== null) {
      cmp = 1;
    } else {
      cmp = ta.toLowerCase().localeCompare(tb.toLowerCase()) || ta.localeCompare(tb);
    }
  }
  return desc ? -cmp : cmp;
}

export function projectSheetRows(
  totalRows: number,
  state: SheetViewTransformState,
  hiddenRows: ReadonlySet<number>,
  merges: readonly MergeRangeLike[],
  getCell: (physicalRow: number, col: number) => string,
): ProjectedSheetRows {
  const freezeRows = Math.min(Math.max(0, state.freezeRows), totalRows);
  const sorting = state.sortCol !== null && state.sortDir !== 'none';
  if (sorting && merges.some((m) => m.end_row > m.start_row && m.end_row >= freezeRows)) {
    const rowMap = Array.from({ length: totalRows }, (_, i) => i);
    const physicalToView = new Map<number, number>(rowMap.map((r, i) => [r, i]));
    return { rowMap, physicalToView, blockedByMerge: true };
  }

  const activeFilterEntries = Object.entries(state.filters)
    .map(([c, f]) => [Number(c), f] as const)
    .filter(([, f]) => isFilterActive(f));

  const rowMap: number[] = [];
  for (let r = 0; r < freezeRows; r++) {
    if (!hiddenRows.has(r)) rowMap.push(r);
  }
  const dataRows: number[] = [];
  for (let r = freezeRows; r < totalRows; r++) {
    if (hiddenRows.has(r)) continue;
    let keep = true;
    for (const [col, filter] of activeFilterEntries) {
      if (!matchesColumnFilter(getCell(r, col), filter)) {
        keep = false;
        break;
      }
    }
    if (keep) dataRows.push(r);
  }

  if (sorting && state.sortCol !== null) {
    const sortCol = state.sortCol;
    const desc = state.sortDir === 'desc';
    // Decorate with original index to guarantee stability across engines.
    const decorated = dataRows.map((physRow, idx) => ({
      physRow,
      idx,
      val: getCell(physRow, sortCol),
    }));
    decorated.sort((a, b) => compareCellValues(a.val, b.val, desc) || a.idx - b.idx);
    for (const item of decorated) rowMap.push(item.physRow);
  } else {
    for (const row of dataRows) rowMap.push(row);
  }

  const physicalToView = new Map<number, number>();
  for (let v = 0; v < rowMap.length; v++) {
    physicalToView.set(rowMap[v], v);
  }
  return { rowMap, physicalToView, blockedByMerge: false };
}

export function resetSheetViewTransform(freezeRows: number): SheetViewTransformState {
  return { sortCol: null, sortDir: 'none', filters: {}, freezeRows };
}
