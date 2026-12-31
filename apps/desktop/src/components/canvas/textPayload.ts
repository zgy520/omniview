import {
  isHexColor,
  readCanvasColor,
  readCornerStyle,
  readStrokeWidth,
  readTextBorderStyle,
  safeJsonParse,
  type CornerStyle,
  type StrokeWidthPreset,
  type TextAlignKind,
  type TextBorderStyle,
  type TextCardBg,
  type TextColorValue,
  type TextFontFamily,
  type TextVerticalAlignKind,
} from './blockSchemas';
import { childrenOf, isEmptyDoc, isSupportedDoc, textToDoc, type DocNode, type NoteDoc } from './noteDoc';

/** Look of the whole block, set from the toolbar. */
export interface TextBlockStyle {
  bg: TextCardBg;
  fontFamily: TextFontFamily;
  fontSize: number;
  textAlign: TextAlignKind;
  verticalAlign: TextVerticalAlignKind;
}

export interface TextBlockPayload extends TextBlockStyle {
  doc: NoteDoc;
  /** Made by a later version: shown as far as it is understood, never rewritten. */
  readOnly: boolean;
  borderStyle: TextBorderStyle;
  borderStyleExplicit: boolean;
  borderColor: TextColorValue;
  borderWidth: StrokeWidthPreset;
  cornerStyle: CornerStyle;
}

export const DEFAULT_TEXT_STYLE: TextBlockStyle = {
  bg: 'default', fontFamily: 'sans', fontSize: 14, textAlign: 'left', verticalAlign: 'top',
};

/** Several places read the same long note on every key press. */
const PARSED_ABOVE_CHARS = 4096;
const MAX_PARSED = 8;
const parsed: { raw: string; payload: TextBlockPayload }[] = [];

export function rememberTextPayload(raw: string, payload: TextBlockPayload): void {
  if (raw.length < PARSED_ABOVE_CHARS) return;
  parsed.unshift({ raw, payload });
  parsed.length = Math.min(parsed.length, MAX_PARSED);
}

function readDoc(obj: Record<string, unknown>): Pick<TextBlockPayload, 'doc' | 'readOnly'> {
  if (obj.doc === undefined) {
    // From before ADR-028. Its text is shown as it was stored.
    return { doc: textToDoc(typeof obj.text === 'string' ? obj.text : ''), readOnly: false };
  }
  if (isSupportedDoc(obj.doc)) return { doc: obj.doc, readOnly: false };
  const content = obj.doc && typeof obj.doc === 'object' ? childrenOf(obj.doc as DocNode) : [];
  return {
    doc: { type: 'doc', content: content.filter((node) => Boolean(node) && typeof node === 'object') },
    readOnly: true,
  };
}

export function readTextPayload(obj: Record<string, unknown>): TextBlockPayload {
  const { bg, fontFamily, fontSize, textAlign, verticalAlign } = obj;
  return {
    ...readDoc(obj),
    bg:
      bg === 'yellow' || bg === 'blue' || bg === 'green' || bg === 'rose'
        ? bg
        : isHexColor(bg) ? bg.toLowerCase() as `#${string}` : 'default',
    fontFamily: fontFamily === 'serif' || fontFamily === 'kai' || fontFamily === 'mono' ? fontFamily : 'sans',
    fontSize:
      typeof fontSize === 'number' && Number.isFinite(fontSize)
        ? Math.max(12, Math.min(28, Math.round(fontSize)))
        : 14,
    textAlign: textAlign === 'center' || textAlign === 'right' || textAlign === 'justify' ? textAlign : 'left',
    verticalAlign: verticalAlign === 'middle' || verticalAlign === 'bottom' ? verticalAlign : 'top',
    borderStyle: readTextBorderStyle(obj.borderStyle),
    borderStyleExplicit:
      obj.borderStyle === 'none' ||
      obj.borderStyle === 'solid' ||
      obj.borderStyle === 'dashed' ||
      obj.borderStyle === 'dotted',
    borderColor: readCanvasColor(obj.borderColor),
    borderWidth: readStrokeWidth(obj.borderWidth),
    cornerStyle: readCornerStyle(obj.cornerStyle),
  };
}

/** Connected text blocks default to a solid card border unless the user explicitly turned borders off. */
export function effectiveTextBorderStyle(
  payload: Pick<TextBlockPayload, 'borderStyle' | 'borderStyleExplicit'>,
  connected: boolean,
): TextBorderStyle {
  if (payload.borderStyleExplicit) return payload.borderStyle;
  return connected ? 'solid' : payload.borderStyle;
}

/** The result is shared: do not change it. */
export function parseTextPayload(raw: string): TextBlockPayload {
  const hit = raw.length < PARSED_ABOVE_CHARS ? undefined : parsed.find((entry) => entry.raw === raw);
  if (hit) return hit.payload;
  const payload = readTextPayload(safeJsonParse<Record<string, unknown>>(raw, {}));
  rememberTextPayload(raw, payload);
  return payload;
}

/** A note nobody has written in or colored: leaving it removes it. */
export function isBlankNote(raw: string): boolean {
  const { doc, bg, readOnly } = parseTextPayload(raw);
  return !readOnly && bg === 'default' && isEmptyDoc(doc);
}

export const newTextPayload = (doc: NoteDoc = { type: 'doc', content: [] }) => ({ doc, bg: 'default' });

/** Replaces the document and drops the text of the former format. */
export function withDoc(raw: string, doc: NoteDoc): string {
  const { text: _former, ...rest } = safeJsonParse<Record<string, unknown>>(raw, {});
  return JSON.stringify({ ...rest, doc });
}
