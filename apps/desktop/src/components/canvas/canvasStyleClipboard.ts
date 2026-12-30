import type { CanvasBlockDto } from '../../generated/core';
import { parseFramePayload, parseShapePayload, parseTextPayload, patchJson } from './blockSchemas';

type Style = Record<string, unknown>;

/** The looks of a block, without its content. Null for blocks that have none to copy. */
function styleOf(block: CanvasBlockDto): Style | null {
  if (block.block_type === 'text') {
    const { bg, fontFamily, fontSize, textAlign, verticalAlign } = parseTextPayload(
      block.payload_json,
    );
    return { bg, fontFamily, fontSize, textAlign, verticalAlign };
  }
  if (block.block_type === 'shape') {
    const { color, filled } = parseShapePayload(block.payload_json);
    return { color, filled };
  }
  if (block.block_type === 'frame') {
    return { color: parseFramePayload(block.payload_json).color };
  }
  return null;
}

let copied: Style | null = null;

export function hasStyle(block: CanvasBlockDto): boolean {
  return styleOf(block) !== null;
}

export function copyStyle(block: CanvasBlockDto): void {
  copied = styleOf(block);
}

/** The payload of `block` with the copied looks it can take, or null when there are none. */
export function applyCopiedStyle(block: CanvasBlockDto): string | null {
  const own = styleOf(block);
  if (!copied || !own) return null;
  const shared = Object.entries(copied).filter(([key]) => key in own);
  return shared.length > 0 ? patchJson(block.payload_json, Object.fromEntries(shared)) : null;
}
