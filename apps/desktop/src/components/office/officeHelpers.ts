import type { TFunction } from 'i18next';
import type { MutableRefObject } from 'react';
import { buildOfficeMediaAssetUrl } from '../../services/engineClient';
import type { OfficeDocumentInfo, OfficeTabViewState } from '../../types/engine';

const REASON_KEYS: Readonly<Record<string, string>> = {
  charts: 'office_viewer.reason_charts',
  comments: 'office_viewer.reason_comments',
  tracked_changes: 'office_viewer.reason_tracked_changes',
  conditional_formatting: 'office_viewer.reason_conditional_formatting',
  pivot_tables: 'office_viewer.reason_pivot_tables',
  text_boxes: 'office_viewer.reason_text_boxes',
  math: 'office_viewer.reason_math',
  smartart: 'office_viewer.reason_smartart',
  ole_objects: 'office_viewer.reason_ole_objects',
  large_media: 'office_viewer.reason_large_media',
  styles_truncated: 'office_viewer.reason_styles_truncated',
};

/** What an Office view quotes, and where that is. Positions left out are the current ones. */
export interface OfficeExcerpt {
  text: string;
  at?: Partial<Pick<OfficeTabViewState, 'sheetIndex' | 'selectedRow' | 'selectedCol' | 'paragraphIndex' | 'slideIndex'>>;
}
/** Set by the view on screen, so that the shared command can quote its content. */
export type OfficeExcerptRef = MutableRefObject<(() => OfficeExcerpt | null | Promise<OfficeExcerpt | null>) | null>;

/** Text of an element with its line breaks, without the blank lines a layout leaves behind. */
export function readableText(el: HTMLElement | null | undefined): string {
  return (el?.innerText ?? el?.textContent ?? '').replace(/[ \t]+\n/g, '\n').replace(/\n{2,}/g, '\n').trim();
}

export function formatOfficeComplexNotice(
  info: Pick<OfficeDocumentInfo, 'complex_element_reasons'>,
  t: TFunction<'common'>,
): string {
  const codes = info.complex_element_reasons ?? [];
  const labels = codes
    .map((code) => REASON_KEYS[code])
    .filter((key): key is string => Boolean(key))
    .map((key) => t(key));
  if (labels.length === 0) {
    return t('office_viewer.complex_notice');
  }
  return t('office_viewer.complex_notice_with_reasons', {
    reasons: labels.join(', '),
  });
}

export function colIndexToLetters(col: number): string {
  let n = col + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function lettersToColIndex(letters: string): number | null {
  const clean = letters.trim().toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(clean)) return null;
  let col = 0;
  for (let i = 0; i < clean.length; i += 1) {
    col = col * 26 + (clean.charCodeAt(i) - 64);
  }
  return col - 1;
}

export interface ParsedA1Selection {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

function parseSingleA1Token(token: string): { row: number; col: number } | null {
  const match = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(token.trim());
  if (!match) return null;
  const col = lettersToColIndex(match[1]);
  const rowNum = Number(match[2]);
  if (col === null || !Number.isInteger(rowNum) || rowNum < 1) return null;
  return { row: rowNum - 1, col };
}

export function parseA1Reference(
  raw: string,
  totalRows: number,
  totalCols: number,
): ParsedA1Selection | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(':');
  if (parts.length > 2) return null;
  const a = parseSingleA1Token(parts[0]);
  if (!a) return null;
  const b = parts.length === 2 ? parseSingleA1Token(parts[1]) : a;
  if (!b) return null;

  const maxRow = Math.max(0, totalRows - 1);
  const maxCol = Math.max(0, totalCols - 1);
  const clampRow = (r: number) => (totalRows > 0 ? Math.min(maxRow, Math.max(0, r)) : Math.max(0, r));
  const clampCol = (c: number) => (totalCols > 0 ? Math.min(maxCol, Math.max(0, c)) : Math.max(0, c));
  return {
    startRow: clampRow(a.row),
    startCol: clampCol(a.col),
    endRow: clampRow(b.row),
    endCol: clampCol(b.col),
  };
}

export function findNextVisibleIndex(
  start: number,
  delta: -1 | 1,
  limit: number,
  hidden: ReadonlySet<number>,
): number {
  if (limit <= 0) return 0;
  let cur = start + delta;
  while (cur >= 0 && cur < limit) {
    if (!hidden.has(cur)) return cur;
    cur += delta;
  }
  return Math.max(0, Math.min(limit - 1, start));
}

export interface LocalDataEdgeResult {
  row: number;
  col: number;
  /** True when the scan touched an unloaded chunk or hit the local scan cap and needs backend resolution. */
  uncertain: boolean;
}

export function findLocalDataEdgeCell(
  isNonEmpty: (r: number, c: number) => boolean | null,
  row: number,
  col: number,
  dr: -1 | 0 | 1,
  dc: -1 | 0 | 1,
  totalRows: number,
  totalCols: number,
  hiddenRows: ReadonlySet<number>,
  hiddenCols: ReadonlySet<number>,
): LocalDataEdgeResult {
  const maxR = Math.max(0, totalRows - 1);
  const maxC = Math.max(0, totalCols - 1);
  const stepOne = (r: number, c: number): { row: number; col: number } | null => {
    let nr = r + dr;
    let nc = c + dc;
    while (nr >= 0 && nr <= maxR && nc >= 0 && nc <= maxC) {
      if (!hiddenRows.has(nr) && !hiddenCols.has(nc)) {
        return { row: nr, col: nc };
      }
      nr += dr;
      nc += dc;
    }
    return null;
  };

  const firstStep = stepOne(row, col);
  if (!firstStep) return { row, col, uncertain: false };

  const curState = isNonEmpty(row, col);
  const nextState = isNonEmpty(firstStep.row, firstStep.col);
  if (curState === null || nextState === null) {
    return { row: firstStep.row, col: firstStep.col, uncertain: true };
  }
  const MAX_SCAN_STEPS = 20_000;

  // Excel Ctrl+Arrow rule:
  // 1) If current and adjacent visible cell are both filled, stop at the last contiguous filled cell.
  if (curState && nextState) {
    let last = firstStep;
    for (let i = 0; i < MAX_SCAN_STEPS; i += 1) {
      const probe = stepOne(last.row, last.col);
      if (!probe) return { row: last.row, col: last.col, uncertain: false };
      const filled = isNonEmpty(probe.row, probe.col);
      if (filled === null) {
        return { row: last.row, col: last.col, uncertain: true };
      }
      if (!filled) {
        return { row: last.row, col: last.col, uncertain: false };
      }
      last = probe;
    }
    return { row: last.row, col: last.col, uncertain: true };
  }

  // 2) Otherwise scan forward until the next filled cell (or sheet edge).
  let cursor = firstStep;
  for (let i = 0; i < MAX_SCAN_STEPS; i += 1) {
    const filled = isNonEmpty(cursor.row, cursor.col);
    if (filled === null) {
      return { row: cursor.row, col: cursor.col, uncertain: true };
    }
    if (filled) return { row: cursor.row, col: cursor.col, uncertain: false };
    const probe = stepOne(cursor.row, cursor.col);
    if (!probe) return { row: cursor.row, col: cursor.col, uncertain: false };
    cursor = probe;
  }
  return { row: cursor.row, col: cursor.col, uncertain: true };
}

export function findDataEdgeCell(
  isNonEmpty: (r: number, c: number) => boolean | null,
  row: number,
  col: number,
  dr: -1 | 0 | 1,
  dc: -1 | 0 | 1,
  totalRows: number,
  totalCols: number,
  hiddenRows: ReadonlySet<number>,
  hiddenCols: ReadonlySet<number>,
): { row: number; col: number } {
  const { row: r, col: c } = findLocalDataEdgeCell(
    isNonEmpty,
    row,
    col,
    dr,
    dc,
    totalRows,
    totalCols,
    hiddenRows,
    hiddenCols,
  );
  return { row: r, col: c };
}

export function wrapCanvasTextLines(
  text: string,
  maxWidth: number,
  measureWidth: (segment: string) => number,
  maxLines = 12,
): string[] {
  if (!text) return [];
  const cap = Math.max(1, maxLines);
  const paragraphs = text.split(/\r?\n/);
  if (maxWidth <= 8) return paragraphs.slice(0, cap);

  const lines: string[] = [];
  for (const para of paragraphs) {
    if (lines.length >= cap) break;
    if (!para) {
      lines.push('');
      continue;
    }
    if (measureWidth(para) <= maxWidth) {
      lines.push(para);
      continue;
    }

    let current = '';
    const chars = Array.from(para);
    let idx = 0;
    while (idx < chars.length && lines.length < cap) {
      const ch = chars[idx];
      const candidate = current + ch;
      if (current.length > 0 && measureWidth(candidate) > maxWidth) {
        // Prefer breaking at the last space within the current line for Latin text.
        const lastSpace = current.lastIndexOf(' ');
        if (lastSpace > 0 && lastSpace >= Math.floor(current.length * 0.4)) {
          lines.push(current.slice(0, lastSpace));
          current = current.slice(lastSpace + 1).trimStart() + ch;
        } else {
          lines.push(current);
          current = ch === ' ' ? '' : ch;
        }
      } else {
        current = candidate;
      }
      idx += 1;
    }
    if (current && lines.length < cap) {
      lines.push(current);
    }
  }
  return lines;
}

export function rewriteOfficeMediaHtml(rawHtml: string, docId: number): string {
  return rawHtml.replace(/data-ov-media="([A-Za-z0-9_.-]+)"/g, (_match, mediaId: string) => {
    const url = buildOfficeMediaAssetUrl(docId, mediaId);
    return `src="${url}"`;
  });
}

export function readCssVar(el: HTMLElement | null, name: string, fallback: string): string {
  if (!el || typeof getComputedStyle === 'undefined') return fallback;
  const val = getComputedStyle(el).getPropertyValue(name).trim();
  return val || fallback;
}

export function parsePersistedOfficeState(
  raw: Record<string, unknown> | null | undefined,
): OfficeTabViewState | null {
  if (!raw || typeof raw !== 'object') return null;
  const nonNegInt = (v: unknown, def: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : def;
  const optNonNegInt = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
  return {
    sheetIndex: nonNegInt(raw.sheetIndex, 0),
    selectedRow: nonNegInt(raw.selectedRow, 0),
    selectedCol: nonNegInt(raw.selectedCol, 0),
    scrollRowStart: optNonNegInt(raw.scrollRowStart),
    scrollColStart: optNonNegInt(raw.scrollColStart),
    freezeHeader: typeof raw.freezeHeader === 'boolean' ? raw.freezeHeader : true,
    slideIndex: nonNegInt(raw.slideIndex, 0),
    outlineOpen: typeof raw.outlineOpen === 'boolean' ? raw.outlineOpen : true,
    paragraphIndex: nonNegInt(raw.paragraphIndex, 0),
    docxScrollTop: optNonNegInt(raw.docxScrollTop),
    docxWidthMode:
      raw.docxWidthMode === 'standard' ||
      raw.docxWidthMode === 'wide' ||
      raw.docxWidthMode === 'full'
        ? raw.docxWidthMode
        : undefined,
    docxZoom:
      typeof raw.docxZoom === 'number' && Number.isFinite(raw.docxZoom) && raw.docxZoom >= 0.7 && raw.docxZoom <= 2.0
        ? raw.docxZoom
        : undefined,
  };
}
