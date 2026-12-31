import type { CSSProperties } from 'react';
import { isHexColor, TEXT_FONT_STACKS, type TextCardBgPreset } from '../blockSchemas';
import type { TextBlockStyle } from '../textPayload';

const BG_CLASSES: Record<TextCardBgPreset, string> = {
  default: 'bg-transparent',
  yellow: 'bg-[var(--ov-hl-0-bg)]/40',
  blue: 'bg-[var(--ov-hl-1-bg)]/40',
  green: 'bg-[var(--ov-hl-3-bg)]/40',
  rose: 'bg-[var(--ov-hl-2-bg)]/40',
};
const VERTICAL = { top: 'justify-start', middle: 'justify-center', bottom: 'justify-end' };

/** A note looks the same while it is read and while it is written. */
export function noteLook({ bg, fontFamily, fontSize, textAlign, verticalAlign }: TextBlockStyle) {
  return {
    className: `${VERTICAL[verticalAlign]} ${isHexColor(bg) ? '' : BG_CLASSES[bg]}`,
    // Same 40% tint as the preset backgrounds, leaving the foreground fully opaque.
    box: isHexColor(bg) ? { backgroundColor: `${bg}66` } : undefined,
    text: {
      fontFamily: TEXT_FONT_STACKS[fontFamily], fontSize: `${fontSize}px`, textAlign, '--ov-note-align': textAlign,
    } as CSSProperties,
  };
}
