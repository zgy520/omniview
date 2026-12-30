import type { JsonAstNode } from './jsonAst';
import { isHighSurrogate, isLowSurrogate, utf8ByteLength } from '../../../utils/utf8';

export { utf8ByteLength };

/**
 * Inline display rule shared by the JSON trees and the JSON / CSV tables:
 * a value is shown in full on its single row as long as it is at most `limit` characters
 * (the row scrolls horizontally when it is wider than the window); longer values are cut
 * after `limit` characters and flagged so the UI can add an ellipsis and a size badge.
 */
export const INLINE_LIMIT_OPTIONS = [500, 2000, 8000] as const;
export type InlineLimit = (typeof INLINE_LIMIT_OPTIONS)[number];
export const DEFAULT_INLINE_LIMIT: InlineLimit = 2000;
/**
 * Views that render every loaded row at once (the streaming tree for large files, the JSON
 * array table) never show more than this many characters per value, whatever limit is chosen:
 * their layout cost grows with rows x characters, unlike the virtualized views.
 */
export const NON_VIRTUALIZED_INLINE_LIMIT_MAX = 2000;

export function isInlineLimit(value: unknown): value is InlineLimit {
  return INLINE_LIMIT_OPTIONS.some((option) => option === value);
}

/** The limit a view actually applies: the chosen one, bounded by the view's own cap. */
export function effectiveInlineLimit(chosen: number, viewMax?: number): number {
  return viewMax === undefined ? chosen : Math.min(chosen, viewMax);
}

export interface InlineCut {
  text: string;
  truncated: boolean;
}

/** Cuts `value` to at most `limit` UTF-16 units without splitting a surrogate pair. */
export function cutInline(value: string, limit: number): InlineCut {
  const max = Math.max(0, Math.floor(limit));
  if (value.length <= max) return { text: value, truncated: false };
  let end = max;
  if (
    end > 0 &&
    isHighSurrogate(value.charCodeAt(end - 1)) &&
    isLowSurrogate(value.charCodeAt(end))
  ) {
    end -= 1;
  }
  return { text: value.slice(0, end), truncated: true };
}

/**
 * JSON string literal for a (possibly cut) string value. A truncated value keeps its opening
 * quote but gets no closing quote, so the row cannot be mistaken for the complete string.
 */
export function stringLiteralDisplay(cut: InlineCut): string {
  const literal = JSON.stringify(cut.text);
  return cut.truncated ? literal.slice(0, -1) : literal;
}

/**
 * Length in UTF-16 units of one string unit inside a `JSON.stringify` literal.
 * `pairedLow` tells whether `code` is a high surrogate followed by a low surrogate.
 */
function escapedUnitLength(code: number, pairedLow: boolean): number {
  if (code === 0x22 || code === 0x5c) return 2;
  if (code < 0x20) {
    return code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d
      ? 2
      : 6;
  }
  if (isHighSurrogate(code)) return pairedLow ? 2 : 6;
  if (isLowSurrogate(code)) return 6;
  return 1;
}

/**
 * Longest prefix of `value` whose JSON literal *without the closing quote* fits `budget`
 * characters. Works on the unescaped value so a cut never lands inside an escape sequence.
 */
function jsonLiteralPrefix(value: string, budget: number): string {
  if (budget <= 0) return '';
  let used = 1;
  let end = 0;
  while (end < value.length) {
    const code = value.charCodeAt(end);
    const paired = isHighSurrogate(code) && isLowSurrogate(value.charCodeAt(end + 1));
    const cost = escapedUnitLength(code, paired);
    if (used + cost > budget) break;
    used += cost;
    end += paired ? 2 : 1;
  }
  return JSON.stringify(value.slice(0, end)).slice(0, -1);
}

/**
 * Compact (minified) JSON text of `node`, built only up to `limit` characters so previewing a
 * multi-megabyte container costs O(limit). When not truncated the text equals
 * `stringifyAst(node, { indent: 0 })`; when truncated it is a prefix of it.
 */
export function compactAstPreview(node: JsonAstNode, limit: number): InlineCut {
  const parts: string[] = [];
  let remaining = Math.max(0, Math.floor(limit));
  let truncated = false;

  const emit = (piece: string): boolean => {
    if (truncated) return false;
    if (piece.length <= remaining) {
      parts.push(piece);
      remaining -= piece.length;
      return true;
    }
    parts.push(cutInline(piece, remaining).text);
    remaining = 0;
    truncated = true;
    return false;
  };

  const emitString = (value: string): boolean => {
    if (truncated) return false;
    if (value.length + 2 <= remaining) {
      const literal = JSON.stringify(value);
      if (literal.length <= remaining) {
        parts.push(literal);
        remaining -= literal.length;
        return true;
      }
    }
    parts.push(jsonLiteralPrefix(value, remaining));
    remaining = 0;
    truncated = true;
    return false;
  };

  const visit = (n: JsonAstNode): boolean => {
    switch (n.kind) {
      case 'null':
        return emit('null');
      case 'boolean':
        return emit(n.boolValue ? 'true' : 'false');
      case 'number':
        return emit(n.rawNumber ?? '0');
      case 'string':
        return emitString(n.stringValue ?? '');
      case 'array': {
        if (!emit('[')) return false;
        const items = n.items ?? [];
        for (let i = 0; i < items.length; i += 1) {
          if (i > 0 && !emit(',')) return false;
          if (!visit(items[i])) return false;
        }
        return emit(']');
      }
      case 'object': {
        if (!emit('{')) return false;
        const entries = n.entries ?? [];
        for (let i = 0; i < entries.length; i += 1) {
          if (i > 0 && !emit(',')) return false;
          if (!emitString(entries[i].key)) return false;
          if (!emit(':')) return false;
          if (!visit(entries[i].value)) return false;
        }
        return emit('}');
      }
    }
  };

  visit(node);
  return { text: parts.join(''), truncated };
}

/** UTF-8 byte length of `JSON.stringify(value)`. */
export function jsonStringLiteralByteLength(value: string): number {
  let bytes = 2;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const paired = isHighSurrogate(code) && isLowSurrogate(value.charCodeAt(i + 1));
    const escaped = escapedUnitLength(code, paired);
    if (paired) {
      bytes += 4;
      i += 1;
    } else if (escaped > 1 || code < 0x80) {
      // Escape sequences are pure ASCII; so is an unescaped unit below 0x80.
      bytes += escaped;
    } else {
      bytes += code < 0x800 ? 2 : 3;
    }
  }
  return bytes;
}

const serializedByteLengthCache = new WeakMap<JsonAstNode, number>();

/**
 * UTF-8 byte length of the node's compact serialization (`stringifyAst(node, { indent: 0 })`).
 * The parsed tree does not retain source offsets, so this is the size the value would occupy
 * in a minified file, not necessarily the bytes it occupies in the opened one.
 */
export function astSerializedByteLength(node: JsonAstNode): number {
  const cached = serializedByteLengthCache.get(node);
  if (cached !== undefined) return cached;
  let bytes: number;
  switch (node.kind) {
    case 'null':
      bytes = 4;
      break;
    case 'boolean':
      bytes = node.boolValue ? 4 : 5;
      break;
    case 'number':
      bytes = utf8ByteLength(node.rawNumber ?? '0');
      break;
    case 'string':
      bytes = jsonStringLiteralByteLength(node.stringValue ?? '');
      break;
    case 'array': {
      const items = node.items ?? [];
      bytes = 2 + Math.max(0, items.length - 1);
      for (const item of items) bytes += astSerializedByteLength(item);
      break;
    }
    case 'object': {
      const entries = node.entries ?? [];
      bytes = 2 + Math.max(0, entries.length - 1);
      for (const entry of entries) {
        bytes += jsonStringLiteralByteLength(entry.key) + 1 + astSerializedByteLength(entry.value);
      }
      break;
    }
  }
  serializedByteLengthCache.set(node, bytes);
  return bytes;
}

const BYTE_UNITS = ['KB', 'MB', 'GB', 'TB'] as const;
const numberFormatCache = new Map<string, Intl.NumberFormat>();

function cachedNumberFormat(locale: string, maximumFractionDigits: number): Intl.NumberFormat {
  const cacheKey = `${locale}|${maximumFractionDigits}`;
  let fmt = numberFormatCache.get(cacheKey);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, { maximumFractionDigits });
    numberFormatCache.set(cacheKey, fmt);
  }
  return fmt;
}

/** Human-readable byte size with locale-aware digits (e.g. `18.4 KB`). */
export function formatByteSize(bytes: number, locale: string): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) {
    return `${cachedNumberFormat(locale, 0).format(Math.round(safe))} B`;
  }
  let value = safe / 1024;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${cachedNumberFormat(locale, value < 100 ? 1 : 0).format(value)} ${BYTE_UNITS[unit]}`;
}
