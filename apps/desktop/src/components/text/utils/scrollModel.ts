// LOG-23 scroll model: pure mapping/coalescing/sub-line helpers for the
// virtual scroller. Kept side-effect free so the drag mapping, rAF
// coalescing, and wrap sub-line walk are unit-testable without layout.

/**
 * Map a scrollbar position to a start row. The virtual spacer is capped
 * (MAX_VIRTUAL_PX), so for tens of millions of rows one pixel covers
 * several rows; the mapping stays monotonic with both ends reachable,
 * including when maxScrollTop comes from the LOG-22 estimated range.
 */
export function mapScrollTopToRow(
  scrollTop: number,
  maxScrollTop: number,
  maxStartLine: number,
): number {
  if (maxStartLine <= 0 || maxScrollTop <= 0) return 0;
  const ratio = Math.min(1, Math.max(0, scrollTop / maxScrollTop));
  return Math.round(ratio * maxStartLine);
}

/** Inverse of mapScrollTopToRow: scrollbar position for a start row. */
export function mapRowToScrollTop(
  row: number,
  maxScrollTop: number,
  maxStartLine: number,
): number {
  if (maxStartLine <= 0 || maxScrollTop <= 0) return 0;
  const ratio = Math.min(1, Math.max(0, row / maxStartLine));
  return ratio * maxScrollTop;
}

export interface RafCoalescer<T> {
  /** Record the latest value; schedule one frame commit if none pending. */
  push: (value: T) => void;
  /** Drop any pending value without committing. */
  cancel: () => void;
}

/**
 * Coalesce a burst of scroll events into one commit per animation frame,
 * always carrying the latest value (LOG-23 slice 2). The scheduler is
 * injected so tests can drive frames manually.
 */
export function createRafCoalescer<T>(
  schedule: (cb: () => void) => number,
  commit: (value: T) => void,
): RafCoalescer<T> {
  let pending: { value: T } | null = null;
  let frameScheduled = false;
  return {
    push(value: T) {
      pending = { value };
      if (frameScheduled) return;
      frameScheduled = true;
      schedule(() => {
        frameScheduled = false;
        const current = pending;
        pending = null;
        if (current) commit(current.value);
      });
    },
    cancel() {
      pending = null;
    },
  };
}

export interface WrapSublineStep {
  /** Sub-line pixel offset within the current row after the step. */
  offsetPx: number;
  /** -1/0/+1: whether the step leaves the row upward, stays, or downward. */
  rowDelta: -1 | 0 | 1;
}

/**
 * Advance the wrap sub-line offset within a row taller than the viewport
 * (LOG-23 slice 1). The offset range is [0, rowHeight - viewportHeight]
 * so the last screen aligns the row bottom with the viewport bottom;
 * stepping past either end reports a row delta instead of an offset.
 * Rows that fit the viewport never engage: any step is a row delta.
 */
export function advanceWrapSubline(params: {
  offsetPx: number;
  deltaPx: number;
  rowHeightPx: number;
  viewportHeightPx: number;
}): WrapSublineStep {
  const maxOffset = params.rowHeightPx - params.viewportHeightPx;
  if (maxOffset <= 0) {
    if (params.deltaPx === 0) return { offsetPx: 0, rowDelta: 0 };
    return { offsetPx: 0, rowDelta: params.deltaPx < 0 ? -1 : 1 };
  }
  // Clamp a stale offset (row shrank after font/wrap/content changes) before
  // stepping, so scrolling up from an over-sized offset cannot flip to +1.
  const start = Math.min(Math.max(0, params.offsetPx), maxOffset);
  if (params.deltaPx === 0) return { offsetPx: start, rowDelta: 0 };
  const next = start + params.deltaPx;
  if (next > maxOffset) {
    // Land on the bottom-aligned screen first unless already there.
    if (start < maxOffset) return { offsetPx: maxOffset, rowDelta: 0 };
    return { offsetPx: 0, rowDelta: 1 };
  }
  if (next < 0) {
    if (start > 0) return { offsetPx: 0, rowDelta: 0 };
    return { offsetPx: 0, rowDelta: -1 };
  }
  return { offsetPx: next, rowDelta: 0 };
}
