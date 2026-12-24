export const TAB_DRAG_THRESHOLD_PX = 5;
export const TAB_EDGE_SCROLL_ZONE_PX = 36;
export const TAB_EDGE_SCROLL_MAX_STEP_PX = 12;

export interface TabRect {
  left: number;
  right: number;
}

export interface TabDropTarget {
  insertSlot: number;
  targetIndex: number;
  indicatorOffsetPx: number;
}

/**
 * Computes the target insertion slot, final 0-based tab index, and relative indicator offset
 * for dragging a tab across the strip. Returns `null` when the pointer maps back to the tab's
 * current position (no-op reorder) or when inputs are out of bounds.
 */
export function computeTabDropTarget(params: {
  rects: readonly TabRect[];
  fromIndex: number;
  clientX: number;
  stripLeft: number;
  stripRight: number;
  isRtl?: boolean;
  indicatorWidthPx?: number;
}): TabDropTarget | null {
  const {
    rects,
    fromIndex,
    clientX,
    stripLeft,
    stripRight,
    isRtl = false,
    indicatorWidthPx = 2,
  } = params;

  if (rects.length <= 1 || fromIndex < 0 || fromIndex >= rects.length) {
    return null;
  }

  let insertSlot = rects.length;
  for (let i = 0; i < rects.length; i += 1) {
    const mid = (rects[i].left + rects[i].right) / 2;
    if (isRtl ? clientX > mid : clientX < mid) {
      insertSlot = i;
      break;
    }
  }

  if (insertSlot === fromIndex || insertSlot === fromIndex + 1) {
    return null;
  }

  const targetIndex = insertSlot > fromIndex ? insertSlot - 1 : insertSlot;

  let gapX: number;
  if (!isRtl) {
    if (insertSlot === 0) {
      gapX = rects[0].left;
    } else if (insertSlot === rects.length) {
      gapX = rects[rects.length - 1].right;
    } else {
      gapX = (rects[insertSlot - 1].right + rects[insertSlot].left) / 2;
    }
  } else if (insertSlot === 0) {
    gapX = rects[0].right;
  } else if (insertSlot === rects.length) {
    gapX = rects[rects.length - 1].left;
  } else {
    gapX = (rects[insertSlot - 1].left + rects[insertSlot].right) / 2;
  }

  const rawOffset = isRtl ? stripRight - gapX : gapX - stripLeft;
  const maxOffset = Math.max(0, stripRight - stripLeft - indicatorWidthPx);
  const indicatorOffsetPx = Math.max(
    0,
    Math.min(maxOffset, rawOffset - indicatorWidthPx / 2),
  );

  return {
    insertSlot,
    targetIndex,
    indicatorOffsetPx,
  };
}

/**
 * Computes horizontal scroll delta per animation frame when dragging near the left or right edge
 * of an overflowing tab strip.
 */
export function computeEdgeScrollDelta(
  clientX: number,
  stripLeft: number,
  stripRight: number,
  edgeZonePx = TAB_EDGE_SCROLL_ZONE_PX,
  maxStepPx = TAB_EDGE_SCROLL_MAX_STEP_PX,
): number {
  if (stripRight - stripLeft <= edgeZonePx * 2) {
    return 0;
  }
  if (clientX < stripLeft + edgeZonePx) {
    const ratio = Math.min(1, Math.max(0, (stripLeft + edgeZonePx - clientX) / edgeZonePx));
    return -Math.max(1, Math.round(ratio * maxStepPx));
  }
  if (clientX > stripRight - edgeZonePx) {
    const ratio = Math.min(1, Math.max(0, (clientX - (stripRight - edgeZonePx)) / edgeZonePx));
    return Math.max(1, Math.round(ratio * maxStepPx));
  }
  return 0;
}
