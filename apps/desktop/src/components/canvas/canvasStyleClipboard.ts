import type { CanvasBlockDto } from '../../generated/core';
import { parseFramePayload, parseShapePayload, patchJson } from './blockSchemas';
import { parseTextPayload } from './textPayload';

type Style = Record<string, unknown>;

/** The looks of a block, without its content. Null for blocks that have none to copy. */
function styleOf(block: CanvasBlockDto): Style | null {
  if (block.block_type === 'text') {
    const {
      bg,
      fontFamily,
      fontSize,
      textAlign,
      verticalAlign,
      borderStyle,
      borderColor,
      borderWidth,
      cornerStyle,
    } = parseTextPayload(block.payload_json);
    return {
      bg,
      fontFamily,
      fontSize,
      textAlign,
      verticalAlign,
      borderStyle,
      borderColor,
      borderWidth,
      cornerStyle,
    };
  }
  if (block.block_type === 'shape') {
    const { color, filled, strokeStyle, strokeWidth, cornerStyle } = parseShapePayload(
      block.payload_json,
    );
    return { color, filled, strokeStyle, strokeWidth, cornerStyle };
  }
  if (block.block_type === 'frame') {
    const { color, filled, strokeStyle, strokeWidth, cornerStyle } = parseFramePayload(
      block.payload_json,
    );
    return { color, filled, strokeStyle, strokeWidth, cornerStyle };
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
