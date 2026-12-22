import type { TextLineSlice } from '../../../types/engine';

/**
 * LOG-10 (scroll smoothness): one fetched window serves many scroll steps.
 *
 * The viewport used to refetch the whole window on every startLine change,
 * re-serializing ~98% overlapping rows per scrolled line. Instead the
 * caller fetches a window several times taller than the visible fetch
 * height, keeps it here, and slices locally while the requested start
 * stays inside it. Near the trailing edge the caller prefetches the next
 * window and merges it, so continuous scrolling costs single-digit IPC
 * calls per hundred lines.
 *
 * Validity is epoch-based: the caller folds every content identity signal
 * it knows (document, encoding, rotation/encoding epoch, total/matched
 * counts) into `epoch`. Any epoch change discards the window — a stale
 * window is never served after append/rotation/encoding/filter changes.
 */
export interface WindowCacheEntry {
  epoch: string;
  /** Row index (source line or filtered index) of `lines[0]`. */
  start: number;
  lines: TextLineSlice[];
  /** Total rows the backend reported for this window. */
  total: number;
}

export class WindowCache {
  private entry: WindowCacheEntry | null = null;
  private capacity = 0;

  clear(): void {
    this.entry = null;
  }

  store(entry: WindowCacheEntry): void {
    this.entry = entry;
    this.capacity = entry.lines.length;
  }

  /**
   * Merge a prefetched window that starts at or before the current window's
   * end (overlap allowed). Returns false when the merge is not contiguous
   * or the epoch moved on; the caller then just replaces on next fetch.
   *
   * Retain at most two fetches so forward scrolling cannot pin the file.
   */
  extend(epoch: string, start: number, lines: TextLineSlice[], total: number): boolean {
    const cur = this.entry;
    if (!cur || cur.epoch !== epoch) return false;
    const curEnd = cur.start + cur.lines.length;
    if (start > curEnd) return false;
    const skip = Math.max(0, curEnd - start);
    if (skip >= lines.length) {
      cur.total = Math.max(cur.total, total);
      return true;
    }
    this.capacity = Math.max(this.capacity, lines.length);
    const drop = Math.max(0, cur.lines.length + lines.length - skip - 2 * this.capacity);
    cur.start += drop;
    cur.lines = cur.lines.slice(drop).concat(lines.slice(skip));
    cur.total = Math.max(cur.total, total);
    return true;
  }

  /**
   * Local slice for `[start, start + count)` when fully covered by the
   * cached window (or covered up to the known total at EOF). Null means
   * the caller must fetch.
   */
  slice(epoch: string, start: number, count: number, currentTotal: number): TextLineSlice[] | null {
    const cur = this.entry;
    if (!cur || cur.epoch !== epoch || cur.total !== currentTotal) return null;
    if (start < cur.start) return null;
    const offset = start - cur.start;
    if (offset > cur.lines.length) return null;
    const available = cur.lines.length - offset;
    const coveredToEof = cur.start + cur.lines.length >= cur.total;
    if (available < count && !coveredToEof) return null;
    return cur.lines.slice(offset, offset + count);
  }

  /**
   * Rows remaining below `start` in the cached window, or null when the
   * cache cannot serve `start` at all. Includes the viewport itself.
   */
  remainingBelow(epoch: string, start: number, currentTotal: number): number | null {
    const cur = this.entry;
    if (!cur || cur.epoch !== epoch || cur.total !== currentTotal || start < cur.start) return null;
    const offset = start - cur.start;
    if (offset > cur.lines.length) return null;
    return cur.lines.length - offset;
  }

  coversEof(epoch: string): boolean {
    const cur = this.entry;
    return Boolean(cur && cur.epoch === epoch && cur.start + cur.lines.length >= cur.total);
  }

  // Start before the last fully covered viewport, not after slice() misses.
  nearEdge(epoch: string, start: number, count: number, total: number): number | null {
    const remaining = this.remainingBelow(epoch, start, total);
    return remaining !== null && remaining >= count && remaining - count <= 8
      ? this.prefetchStart(epoch)
      : null;
  }

  /** Next row index to prefetch from, or null when nothing to extend. */
  prefetchStart(epoch: string): number | null {
    const cur = this.entry;
    if (!cur || cur.epoch !== epoch) return null;
    const end = cur.start + cur.lines.length;
    return end < cur.total ? end : null;
  }
}

/**
 * Rows fetched per window: the visible fetch height plus enough runway
 * that a hundred single-line scroll steps stay inside one or two windows.
 */
export function windowFetchRows(fetchRows: number): number {
  return fetchRows + 200;
}
