// LOG-11: one shared position anchor for every log round trip.
//
// The anchor is the current first visible *source* line (in filter mode the
// source line of the first filtered row). Find/filter/context/trace/window/
// histogram switches convert through it instead of resetting to index 0, so
// the reader lands on the same line (or the nearest match) after the switch.

export interface AnchorInputs {
  isFilterActive: boolean;
  /** Source line of the first filtered row, when a filtered window is shown. */
  filteredFirstLine: number | null | undefined;
  /** First visible source line in the unfiltered view. */
  startLine: number;
}

export function currentAnchorLine(inputs: AnchorInputs): number {
  if (inputs.isFilterActive && inputs.filteredFirstLine != null) {
    return Math.max(0, inputs.filteredFirstLine);
  }
  return Math.max(0, inputs.startLine);
}

/**
 * Index of the first hit at or after `anchorLine` in an ascending hit-line
 * list; the last hit when every hit is before the anchor. -1 when empty.
 */
export function nearestHitIndex(hitLines: readonly number[], anchorLine: number): number {
  if (hitLines.length === 0) return -1;
  let lo = 0;
  let hi = hitLines.length - 1;
  let answer = hitLines.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (hitLines[mid] >= anchorLine) {
      answer = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return answer;
}

export type FilterOrder = 'ascending' | 'descending';

/**
 * Binary-search a filtered result set for the row nearest the anchor.
 * `lineAt(index)` resolves the source line of one filtered row (one small
 * IPC read); `isCurrent()` aborts when a newer filter superseded this one.
 * Returns null when aborted or the result set is empty.
 *
 * Ascending results land on the first row at/after the anchor (or the last
 * row). Descending (newest-first) results land on the first row at/before
 * the anchor (or the last row), i.e. the newest row not past the anchor.
 */
export async function nearestFilterIndex(
  matchedLines: number,
  anchorLine: number,
  order: FilterOrder,
  lineAt: (index: number) => Promise<number | null>,
  isCurrent: () => boolean,
): Promise<number | null> {
  if (matchedLines <= 0) return null;
  if (anchorLine <= 0 && order === 'ascending') return 0;
  let lo = 0;
  let hi = matchedLines - 1;
  let answer = matchedLines - 1;
  while (lo <= hi) {
    if (!isCurrent()) return null;
    const mid = (lo + hi) >> 1;
    const line = await lineAt(mid);
    if (line === null || !isCurrent()) return null;
    const atOrPast = order === 'ascending' ? line >= anchorLine : line <= anchorLine;
    if (atOrPast) {
      answer = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return answer;
}
