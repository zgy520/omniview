import type { CanvasBlockDto } from '../../generated/core';
import { isFrame, rectContains } from './canvasFrames';

/**
 * The order in which a page is read, for copying and searching. Markdown export has the same
 * rule in Rust (`omniview-notes/src/reading_order.rs`); both are held to
 * `tests/fixtures/canvas_reading_order.json`, which states it.
 */
export function readingOrder(blocks: readonly CanvasBlockDto[]): CanvasBlockDto[] {
  // Innermost first. The order is total, so frames of equal size cannot contain each other.
  const frames = blocks
    .filter(isFrame)
    .sort((a, b) => a.w * a.h - b.w * b.h || (a.id < b.id ? 1 : -1));
  const rank = new Map(frames.map((frame, i) => [frame.id, i]));
  const inside = new Map<string | null, CanvasBlockDto[]>();
  for (const block of blocks) {
    const own = rank.get(block.id) ?? -1;
    const parent = frames.find((frame, i) => i > own && rectContains(frame, block))?.id ?? null;
    const siblings = inside.get(parent);
    if (siblings) siblings.push(block);
    else inside.set(parent, [block]);
  }

  const out: CanvasBlockDto[] = [];
  const pending = byRows(inside.get(null) ?? []).reverse();
  for (let block = pending.pop(); block; block = pending.pop()) {
    out.push(block);
    const contents = inside.get(block.id);
    if (contents) pending.push(...byRows(contents).reverse());
  }
  return out;
}

function byRows(blocks: CanvasBlockDto[]): CanvasBlockDto[] {
  const layer = (a: CanvasBlockDto, b: CanvasBlockDto) =>
    a.z_index - b.z_index || (a.id < b.id ? -1 : 1);
  blocks.sort((a, b) => a.y - b.y || a.x - b.x || layer(a, b));
  const out: CanvasBlockDto[] = [];
  while (out.length < blocks.length) {
    const first = blocks[out.length]!;
    let end = out.length + 1;
    while (end < blocks.length && blocks[end]!.y - first.y <= Math.min(first.h, blocks[end]!.h) / 2) {
      end += 1;
    }
    out.push(
      ...blocks.slice(out.length, end).sort((a, b) => a.x - b.x || a.y - b.y || layer(a, b)),
    );
  }
  return out;
}
