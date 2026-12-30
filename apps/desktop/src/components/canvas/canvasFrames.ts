import type { CanvasBlockDto } from '../../generated/core';
import type { WorldRect } from './spatialIndex';

export const FRAME_BLOCK_TYPE = 'frame';

/** Keeps frames under every other block, and under the connectors, whatever their z_index. */
const FRAME_LAYER_OFFSET = 1_000_000;

export function isFrame(block: Pick<CanvasBlockDto, 'block_type'>): boolean {
  return block.block_type === FRAME_BLOCK_TYPE;
}

export function stackOrder(block: Pick<CanvasBlockDto, 'block_type' | 'z_index'>): number {
  return isFrame(block) ? block.z_index - FRAME_LAYER_OFFSET : block.z_index;
}

export function rectContains(outer: WorldRect, inner: WorldRect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w &&
    inner.y + inner.h <= outer.y + outer.h
  );
}

export function pointInRect(wx: number, wy: number, rect: WorldRect): boolean {
  return wx >= rect.x && wx <= rect.x + rect.w && wy >= rect.y && wy <= rect.y + rect.h;
}

/** Returns the innermost (smallest area) frame containing (wx, wy), or null. */
export function enclosingFrameAt(
  wx: number,
  wy: number,
  blocks: readonly CanvasBlockDto[],
): CanvasBlockDto | null {
  let best: CanvasBlockDto | null = null;
  let bestArea = Infinity;
  for (const b of blocks) {
    if (!isFrame(b) || !pointInRect(wx, wy, b)) continue;
    const area = b.w * b.h;
    if (area < bestArea) {
      best = b;
      bestArea = area;
    }
  }
  return best;
}

/** Smallest rectangle around the given ones, or null when there are none. */
export function boundsOf(rects: readonly WorldRect[]): WorldRect | null {
  if (rects.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/**
 * Adds what lies inside each given frame. Membership is where a block is, not a stored link,
 * so two windows can never disagree about it. An inner frame lies inside its outer frame along
 * with its own contents, so one pass covers nesting.
 */
export function withFrameContents(
  ids: ReadonlySet<string>,
  blocks: readonly CanvasBlockDto[],
): Set<string> {
  const out = new Set(ids);
  const frames = blocks.filter((b) => ids.has(b.id) && isFrame(b));
  if (frames.length === 0) return out;
  for (const block of blocks) {
    if (!out.has(block.id) && frames.some((f) => rectContains(f, block))) out.add(block.id);
  }
  return out;
}
