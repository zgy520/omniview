import type { ThemeId } from '../../store/appStore';
import type { PdfPaperToneMode } from '../../types/pdf';
import type { PdfContentBox } from '../../types/engine';
import type { AnchorCoordinate } from '../../types/core';
import { inverseTransformRectForRotation, normalizeRotation } from './pdfGeometry';

export interface PdfPaperVisualStyle {
  backgroundColor: string;
  imageFilter: string;
  mixBlendMode: 'normal' | 'multiply';
  isDarkSurface: boolean;
}

/**
 * Resolves GPU-composited PDF paper tinting / smart dark inversion
 * aligned with OmniView's 4 reading themes (O'Reilly CSS: The Definitive Guide Ch.21).
 */
export function resolvePdfPaperVisual(
  paperTone: PdfPaperToneMode,
  theme: ThemeId,
): PdfPaperVisualStyle {
  if (paperTone === 'dark_soft') {
    return {
      backgroundColor: '#191b21',
      imageFilter: 'invert(0.88) hue-rotate(180deg) contrast(0.95) brightness(0.96)',
      mixBlendMode: 'normal',
      isDarkSurface: true,
    };
  }

  if (paperTone === 'theme') {
    if (theme === 'paper') {
      return {
        backgroundColor: '#faf5e8',
        imageFilter: 'contrast(0.97)',
        mixBlendMode: 'multiply',
        isDarkSurface: false,
      };
    }
    if (theme === 'sepia') {
      return {
        backgroundColor: '#f1e3c6',
        imageFilter: 'contrast(0.95) sepia(0.08)',
        mixBlendMode: 'multiply',
        isDarkSurface: false,
      };
    }
    if (theme === 'dark') {
      return {
        backgroundColor: '#191b21',
        imageFilter: 'invert(0.88) hue-rotate(180deg) contrast(0.95) brightness(0.96)',
        mixBlendMode: 'normal',
        isDarkSurface: true,
      };
    }
  }

  return {
    backgroundColor: '#ffffff',
    imageFilter: 'none',
    mixBlendMode: 'normal',
    isDarkSurface: false,
  };
}

/** Builds spread page-index rows for book/magazine layouts (with optional solo cover page). */
export function buildSpreadRows(pageCount: number, coverPage: boolean): number[][] {
  if (pageCount <= 0) return [];
  const rows: number[][] = [];
  let start = 0;
  if (coverPage) {
    rows.push([0]);
    start = 1;
  }
  for (let i = start; i < pageCount; i += 2) {
    if (i + 1 < pageCount) {
      rows.push([i, i + 1]);
    } else {
      rows.push([i]);
    }
  }
  return rows;
}

/** Finds the spread row index containing `pageIndex`. */
export function findSpreadRowIndex(
  rows: number[][],
  pageIndex: number,
): number {
  if (rows.length === 0) return 0;
  for (let r = 0; r < rows.length; r += 1) {
    if (rows[r].includes(pageIndex)) return r;
  }
  return Math.max(0, Math.min(rows.length - 1, pageIndex));
}

/** Units are page indices in single-page layouts, spread-row indices in paired layouts. */
export function neighborPrefetchPages(
  unit: number, direction: 1 | -1, pageCount: number, spreads?: number[][],
): number[] {
  const pages: number[] = [];
  for (const offset of [direction, -direction, 2 * direction]) {
    const neighbor = unit + offset;
    if (neighbor < 0 || neighbor >= (spreads?.length ?? pageCount)) continue;
    if (!spreads) {
      pages.push(neighbor);
      continue;
    }
    for (const page of spreads[neighbor]) {
      pages.push(page);
      if (pages.length === 4) return pages;
    }
  }
  return pages;
}

/**
 * Unifies two facing pages' trimmed content boxes in two-page spread modes so left and right
 * pages share identical top/bottom vertical alignment and matching width (no jagged step).
 */
export function unifySpreadPairContentBoxes(
  left: PdfContentBox | null | undefined,
  right: PdfContentBox | null | undefined,
): [PdfContentBox | null, PdfContentBox | null] {
  if (!left && !right) return [null, null];
  if (left && !right) return [left, left];
  if (!left && right) return [right, right];

  const a = left!;
  const b = right!;

  // Share the exact union vertical band [minY, maxBottom] so headers & footers align horizontally
  const y0 = Math.min(a.y, b.y);
  const y1 = Math.min(1, Math.max(a.y + a.h, b.y + b.h));
  const unifiedH = Math.max(0.25, y1 - y0);

  // Share uniform width while centering each page around its own horizontal content center
  const unifiedW = Math.min(1, Math.max(a.w, b.w));
  const recenterX = (box: PdfContentBox) => {
    const cx = box.x + box.w * 0.5;
    return Math.max(0, Math.min(1 - unifiedW, cx - unifiedW * 0.5));
  };

  return [
    { x: recenterX(a), y: y0, w: unifiedW, h: unifiedH },
    { x: recenterX(b), y: y0, w: unifiedW, h: unifiedH },
  ];
}

const CJK_CHAR_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]/;
const LIST_ITEM_START_RE = /^(?:[-•*·–—]|\d+[.)]|\([a-zA-Z0-9]+\))\s+/;

/**
 * Unwraps hard PDF line breaks and hyphenations intelligently while preserving
 * real paragraphs and bullet lists (benchmarked against Zotero / academic PDF readers).
 */
export function smartJoinPdfSelection(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';

  const paragraphs = normalized.split(/\n[ \t]*\n+/);
  const joinedParagraphs = paragraphs.map((para) => {
    const lines = para
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter((line) => line.length > 0);

    if (lines.length === 0) return '';
    let acc = lines[0];

    for (let i = 1; i < lines.length; i += 1) {
      const next = lines[i];
      // Preserve explicit list items on their own line
      if (LIST_ITEM_START_RE.test(next)) {
        acc = `${acc}\n${next}`;
        continue;
      }

      // Join English hyphenated word splits across lines (e.g. "architec-\nture" -> "architecture")
      if (/[A-Za-z]-$/.test(acc) && /^[a-z]/.test(next)) {
        acc = `${acc.slice(0, -1)}${next}`;
        continue;
      }

      const lastChar = acc[acc.length - 1] ?? '';
      const firstChar = next[0] ?? '';

      // Avoid inserting extraneous ASCII spaces between CJK characters
      if (CJK_CHAR_RE.test(lastChar) || CJK_CHAR_RE.test(firstChar)) {
        acc = `${acc}${next}`;
        continue;
      }

      acc = `${acc} ${next}`;
    }

    return acc;
  });

  return joinedParagraphs.filter((p) => p.length > 0).join('\n\n');
}

let measureCtx: CanvasRenderingContext2D | null | undefined;
const measureCache = new Map<string, number>();
const MAX_MEASURE_CACHE = 4096;

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (measureCtx !== undefined) return measureCtx;
  if (typeof document === 'undefined') {
    measureCtx = null;
    return null;
  }
  try {
    const canvas = document.createElement('canvas');
    measureCtx = canvas.getContext('2d');
  } catch {
    measureCtx = null;
  }
  return measureCtx;
}

/**
 * Computes horizontal `scaleX` factor so transparent PDF text spans align closely
 * with rasterized PDF glyphs for accurate drag selection.
 */
export function measureSpanScaleX(
  text: string,
  fontSizePx: number,
  targetWidthPx: number,
): number {
  if (!text || fontSizePx <= 0 || targetWidthPx <= 0) return 1;
  const ctx = getMeasureContext();
  if (!ctx) return 1;

  const roundedFont = Math.round(fontSizePx * 2) / 2;
  const key = `${roundedFont}|${text}`;
  let measured = measureCache.get(key);
  if (measured === undefined) {
    ctx.font = `${roundedFont}px sans-serif`;
    measured = ctx.measureText(text).width;
    if (measureCache.size >= MAX_MEASURE_CACHE) {
      let evictCount = Math.floor(MAX_MEASURE_CACHE / 2);
      for (const oldKey of measureCache.keys()) {
        if (evictCount <= 0) break;
        measureCache.delete(oldKey);
        evictCount -= 1;
      }
    }
    measureCache.set(key, measured);
  }
  if (!Number.isFinite(measured) || measured <= 1) return 1;
  const rawScale = targetWidthPx / measured;
  return Number(Math.min(4.0, Math.max(0.25, rawScale)).toFixed(3));
}

/** The selected part of every `data-pdf-span` element the selection touches, in page order. */
function selectedSpans(selection: Selection | null, root: ParentNode | null) {
  const out: { el: HTMLElement; range: Range }[] = [];
  if (!selection || selection.rangeCount === 0 || !root) return out;
  const spanNodes = Array.from(root.querySelectorAll<HTMLElement>('[data-pdf-span="1"]'));
  for (let rIdx = 0; rIdx < selection.rangeCount; rIdx += 1) {
    const range = selection.getRangeAt(rIdx);
    if (range.collapsed) continue;

    for (const el of spanNodes) {
      if (!range.intersectsNode(el)) continue;

      const sub = document.createRange();
      sub.selectNodeContents(el);
      try {
        if (range.compareBoundaryPoints(Range.START_TO_START, sub) > 0) {
          sub.setStart(range.startContainer, range.startOffset);
        }
        if (range.compareBoundaryPoints(Range.END_TO_END, sub) < 0) {
          sub.setEnd(range.endContainer, range.endOffset);
        }
      } catch {
        continue;
      }
      if (sub.toString().length > 0) out.push({ el, range: sub });
    }
  }
  return out;
}

/**
 * Where a selection starts: the box around its part on the first selected page, in unrotated
 * page coordinates. The whole page when nothing can be measured.
 */
export function pdfSelectionAnchor(
  selection: Selection | null,
  root: ParentNode | null,
  fallbackPage: number,
): Extract<AnchorCoordinate, { kind: 'pdf_page_rect' }> {
  const spans = selectedSpans(selection, root);
  const pageOf = (el: HTMLElement) => Number(el.dataset.pdfPage ?? fallbackPage);
  const page_index = spans.length > 0 ? Math.min(...spans.map(({ el }) => pageOf(el))) : fallbackPage;
  const whole = { kind: 'pdf_page_rect' as const, page_index, x: 0, y: 0, w: 1, h: 1 };
  const onPage = spans.filter(({ el }) => pageOf(el) === page_index);
  // The text layer covers the full page, also when its margins are trimmed off screen.
  const layer = onPage[0]?.el.parentElement;
  const page = layer?.getBoundingClientRect();
  if (!layer || !page || page.width <= 0 || page.height <= 0) return whole;
  let [left, top, right, bottom] = [1, 1, 0, 0];
  for (const { range } of onPage) {
    const box = range.getBoundingClientRect?.();
    if (!box || box.width <= 0 || box.height <= 0) continue;
    left = Math.min(left, (box.left - page.left) / page.width);
    top = Math.min(top, (box.top - page.top) / page.height);
    right = Math.max(right, (box.right - page.left) / page.width);
    bottom = Math.max(bottom, (box.bottom - page.top) / page.height);
  }
  left = Math.max(0, left);
  top = Math.max(0, top);
  const w = Math.min(1, right) - left;
  const h = Math.min(1, bottom) - top;
  if (w <= 0 || h <= 0) return whole;
  const rotation = normalizeRotation(
    Number(layer.closest<HTMLElement>('[data-rotation]')?.dataset.rotation ?? 0),
  );
  return { ...whole, ...inverseTransformRectForRotation({ x: left, y: top, w, h }, rotation) };
}

/**
 * Extracts multi-line text from a browser DOM Selection spanning `data-pdf-span` elements
 * inside a PDF viewer container, reconstructing accurate `\n` line breaks and `\n\n`
 * paragraph/page breaks from each span's PDF page coordinates.
 * Returns `null` if the selection does not intersect any PDF text span.
 */
export function extractPdfSelectionText(
  selection: Selection | null,
  root: ParentNode | null,
): string | null {
  const pieces = selectedSpans(selection, root).map(({ el, range }) => {
    const page = Number(el.dataset.pdfPage ?? '0');
    const angle = Number(el.dataset.pdfAngle ?? '0');
    const x = Number(el.dataset.pdfX ?? '0');
    const y = Number(el.dataset.pdfY ?? '0');
    const h = Number(el.dataset.pdfH ?? '0.015');
    return {
      text: range.toString(),
      page: Number.isFinite(page) ? page : 0,
      angle: Number.isFinite(angle) ? angle : 0,
      x: Number.isFinite(x) ? x : 0,
      y: Number.isFinite(y) ? y : 0,
      h: Number.isFinite(h) && h > 0 ? h : 0.015,
    };
  });

  if (pieces.length === 0) return null;

  let out = pieces[0].text;
  for (let i = 1; i < pieces.length; i += 1) {
    const prev = pieces[i - 1];
    const curr = pieces[i];
    const refH = Math.max(prev.h, curr.h, 0.008);

    if (curr.page !== prev.page) {
      out += `\n\n${curr.text}`;
      continue;
    }

    const sideways = curr.angle === 90 || curr.angle === 270;
    const sameLine = sideways
      ? Math.abs(curr.x - prev.x) <= refH * 0.55
      : Math.abs(curr.y - prev.y) <= refH * 0.55;
    if (sameLine) {
      const prevLastChar = prev.text[prev.text.length - 1] ?? '';
      const currFirstChar = curr.text[0] ?? '';
      const hasCjkBoundary = CJK_CHAR_RE.test(prevLastChar) || CJK_CHAR_RE.test(currFirstChar);
      const needsSpace =
        !hasCjkBoundary &&
        prev.text.length > 0 &&
        curr.text.length > 0 &&
        !/\s$/.test(prev.text) &&
        !/^\s/.test(curr.text);
      out += needsSpace ? ` ${curr.text}` : curr.text;
    } else {
      const lineGap = sideways
        ? Math.abs(curr.x - prev.x) - prev.h
        : curr.y - (prev.y + prev.h);
      const isParagraphBreak = lineGap > refH * 0.65;
      out += isParagraphBreak ? `\n\n${curr.text}` : `\n${curr.text}`;
    }
  }

  return out;
}
