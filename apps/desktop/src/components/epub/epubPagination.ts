import {
  EPUB_TYPOGRAPHY_VERSION,
  type EpubFontFamily,
  type EpubFontWeight,
  type EpubFootnoteDisplay,
  type EpubLayoutMode,
  type EpubMeasureWidth,
  type EpubNavLocation,
  type EpubParagraphIndent,
  type EpubParagraphSpacing,
  type EpubStyleMode,
  type EpubTabViewState,
  type EpubTextAlign,
  type EpubTocItem,
  type EpubVerticalDirection,
  type EpubVerticalStepMode,
  type EpubWritingMode,
  type EpubWritingModeSource,
} from '../../types/epub';
import { ownerDocumentOf } from './epubDom';
import { computeLinearBookProgress } from './epubProgress';

export const DEFAULT_EPUB_FONT_SIZE = 17;
export const LINE_HEIGHTS = [1.45, 1.75, 2.05] as const;
export const MARGIN_VALUES = [20, 40, 68] as const;
/** Continuous typography ranges (EPUB-06): line height and page margin step finely. */
export const LINE_HEIGHT_MIN = 1.3;
export const LINE_HEIGHT_MAX = 2.4;
export const LINE_HEIGHT_STEP = 0.05;
export const MARGIN_MIN_PX = 12;
export const MARGIN_MAX_PX = 96;
export const MARGIN_STEP_PX = 4;
export const LETTER_SPACINGS = [0, 0.03, 0.06] as const;
export const WORD_SPACINGS = [0, 0.08, 0.16] as const;

export function clampLineHeight(raw: number): number {
  if (!Number.isFinite(raw)) return 1.75;
  const snapped = Math.round(raw / LINE_HEIGHT_STEP) * LINE_HEIGHT_STEP;
  return Math.min(LINE_HEIGHT_MAX, Math.max(LINE_HEIGHT_MIN, Math.round(snapped * 100) / 100));
}

export function clampMarginPx(raw: number): number {
  if (!Number.isFinite(raw)) return 40;
  const snapped = Math.round(raw / MARGIN_STEP_PX) * MARGIN_STEP_PX;
  return Math.min(MARGIN_MAX_PX, Math.max(MARGIN_MIN_PX, snapped));
}

function snapSpacing(raw: unknown, allowed: readonly number[]): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  let best = allowed[0];
  for (const v of allowed) if (Math.abs(v - raw) < Math.abs(best - raw)) best = v;
  return best;
}

/** Legacy margin tier nearest to a continuous margin, for old readers of the snapshot. */
export function marginLevelForPx(px: number): number {
  let best = 1;
  MARGIN_VALUES.forEach((v, i) => {
    if (Math.abs(v - px) < Math.abs(MARGIN_VALUES[best] - px)) best = i;
  });
  return best;
}

export interface EpubReaderTextSettings {
  fontStack?: string;
  footnoteDisplay?: EpubFootnoteDisplay;
  textAlign: EpubTextAlign;
  hyphens: boolean;
  measureWidth: EpubMeasureWidth;
  paragraphSpacing: EpubParagraphSpacing;
  fontWeight: EpubFontWeight;
  showRuby?: boolean;
  letterSpacing?: number;
  wordSpacing?: number;
  paragraphIndent?: EpubParagraphIndent;
}

/**
 * The `data-ov-*` reader-setting attributes every reflowable article carries (main stage,
 * continuous stage, split pane, footnote pop-up), so typography cannot drift between them.
 */
export function epubReaderTextAttrs(
  s: EpubReaderTextSettings,
): Record<`data-${string}`, string | undefined> {
  return {
    'data-ov-reflow': '',
    'data-ov-font': s.fontStack ? 'override' : undefined,
    'data-ov-footnotes': s.footnoteDisplay,
    'data-ov-align': s.textAlign,
    'data-ov-hyphens': s.hyphens ? 'auto' : 'manual',
    'data-ov-measure': s.measureWidth,
    'data-ov-spacing': s.paragraphSpacing,
    'data-ov-weight': s.fontWeight,
    'data-ov-ruby': s.showRuby === false ? 'hidden' : undefined,
    'data-ov-letter': s.letterSpacing ? 'custom' : undefined,
    'data-ov-word': s.wordSpacing ? 'custom' : undefined,
    'data-ov-indent':
      s.paragraphIndent && s.paragraphIndent !== 'publisher' ? s.paragraphIndent : undefined,
  };
}
export const COLUMN_GAP = 48;

export interface VerticalLineAnchor {
  blockIndex: number;
  charOffset: number;
  intraBlockRatio: number;
}

export function cfiEscape(raw: string): string {
  return raw.replace(/[\^[\](),;=]/g, (ch) => `^${ch}`);
}

export function formatEpubCfi(
  spineIndex: number,
  blockIndex: number,
  charOffset?: number | null,
): string {
  const step = (spineIndex + 1) * 2;
  // `[;ov=1]` marks the legacy block-index口径 so it is never mistaken for
  // a standard element-step CFI.
  if (typeof charOffset === 'number' && charOffset > 0) {
    return `epubcfi(/6/${step}!/4/${blockIndex}:${charOffset}[;ov=1])`;
  }
  return `epubcfi(/6/${step}!/4/${blockIndex}[;ov=1])`;
}

export function isSkippedEpubTextElement(el: Element): boolean {
  const tag = el.tagName.toUpperCase();
  return (
    tag === 'RT' ||
    tag === 'RP' ||
    tag === 'ANNOTATION' ||
    tag === 'SCRIPT' ||
    tag === 'STYLE' ||
    tag === 'BUTTON' ||
    el.classList.contains('ov-epub-code-toolbar') ||
    el.classList.contains('ov-epub-code-lines') ||
    el.classList.contains('ov-epub-code-gutter')
  );
}

function hasSkippedAncestorWithin(node: Node, root: Element): boolean {
  let cur: Element | null = node.nodeType === 1 ? (node as Element) : node.parentElement;
  while (cur && cur !== root) {
    if (isSkippedEpubTextElement(cur)) return true;
    cur = cur.parentElement;
  }
  return false;
}

/**
 * Formats a standard EPUB CFI 1.1 using only Rust-issued metadata:
 * `data-ov-cfi-path` (raw block path) and `data-ov-cfi-slots` (raw
 * intra-block text slots). The shell never counts steps in the sanitized
 * DOM, where unwrapped/dropped elements shift every step; without slot
 * metadata it falls back to the legacy block CFI.
 */
function splitCfiSlotsRaw(raw: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inBracket = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '^') {
      i += 1;
      continue;
    }
    if (ch === '[' && !inBracket) {
      inBracket = true;
    } else if (ch === ']' && inBracket) {
      inBracket = false;
    } else if (ch === ',' && !inBracket) {
      parts.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(raw.slice(start));
  return parts;
}

function parseCfiSlots(
  raw: string | null,
): Array<{ relPath: string; u16Len: number }> | null {
  if (raw === null) return null;
  if (raw.trim() === '') return [];
  const slots: Array<{ relPath: string; u16Len: number }> = [];
  for (const part of splitCfiSlotsRaw(raw)) {
    const match =
      /^(\/[0-9]+(?:\[(?:[^\]^]|\^.)*\])?(?:\/[0-9]+(?:\[(?:[^\]^]|\^.)*\])?)*):([0-9]+)$/.exec(
        part.trim(),
      );
    if (!match) return null;
    slots.push({ relPath: match[1], u16Len: Number(match[2]) });
  }
  return slots;
}

export function formatStandardEpubCfi(
  spineIndex: number,
  spineIdref: string | null | undefined,
  article: HTMLElement | null,
  blockIndex: number,
  charOffset?: number | null,
): string {
  const blockEl = article?.querySelector<HTMLElement>(`[data-ov-block="${blockIndex}"]`) ?? null;
  const blockCfiPath = blockEl?.getAttribute('data-ov-cfi-path')?.trim() || null;
  if (!blockEl || !blockCfiPath) {
    return formatEpubCfi(spineIndex, blockIndex, charOffset);
  }

  const spineStep = (spineIndex + 1) * 2;
  const spineId = spineIdref?.trim();
  const spineSeg = `/6/${spineStep}${spineId ? `[${cfiEscape(spineId)}]` : ''}`;
  const slots = parseCfiSlots(blockEl.getAttribute('data-ov-cfi-slots'));
  if (slots === null) {
    // No Rust slot table (oversized/unmatched block): a positive offset
    // cannot be expressed as a standard CFI without counting sanitized
    // DOM steps, so keep the legacy block+offset form.
    if (typeof charOffset === 'number' && charOffset > 0) {
      return formatEpubCfi(spineIndex, blockIndex, charOffset);
    }
  }
  if (!slots || slots.length === 0) {
    const needsV2Tag =
      !spineId &&
      !/[\^]?[\[\]]/.test(blockCfiPath) &&
      blockCfiPath.startsWith('/4/') &&
      !blockCfiPath.slice(3).includes('/');
    return `epubcfi(${spineSeg}!${blockCfiPath}${needsV2Tag ? '[;ov=2]' : ''})`;
  }

  const targetOffset =
    typeof charOffset === 'number' && Number.isFinite(charOffset) && charOffset > 0
      ? Math.floor(charOffset)
      : 0;
  let cumU16 = 0;
  let chosenRel = slots[0].relPath;
  let inNodeOffset = 0;
  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i];
    const isLast = i + 1 === slots.length;
    if (targetOffset < cumU16 + slot.u16Len || (isLast && targetOffset <= cumU16 + slot.u16Len)) {
      chosenRel = slot.relPath;
      inNodeOffset = Math.min(slot.u16Len, Math.max(0, targetOffset - cumU16));
      break;
    }
    cumU16 += slot.u16Len;
    if (isLast) {
      chosenRel = slot.relPath;
      inNodeOffset = slot.u16Len;
    }
  }
  return `epubcfi(${spineSeg}!${blockCfiPath}${chosenRel}:${inNodeOffset})`;
}

const MAX_NAV_STACK_PERSIST = 40;

export function parsePersistedNavStack(raw: unknown): EpubNavLocation[] {
  if (!Array.isArray(raw)) return [];
  const out: EpubNavLocation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const spineIndex =
      typeof obj.spineIndex === 'number' && Number.isFinite(obj.spineIndex)
        ? Math.max(0, Math.floor(obj.spineIndex))
        : null;
    if (spineIndex === null) continue;
    const blockIndex =
      typeof obj.blockIndex === 'number' && Number.isFinite(obj.blockIndex)
        ? Math.max(0, Math.floor(obj.blockIndex))
        : 0;
    const charOffset =
      typeof obj.charOffset === 'number' && Number.isFinite(obj.charOffset)
        ? Math.max(0, Math.floor(obj.charOffset))
        : 0;
    const pageIndex =
      typeof obj.pageIndex === 'number' && Number.isFinite(obj.pageIndex)
        ? Math.max(0, Math.floor(obj.pageIndex))
        : 0;
    const fragment = typeof obj.fragment === 'string' && obj.fragment.length > 0 ? obj.fragment : null;
    out.push({ spineIndex, blockIndex, charOffset, pageIndex, fragment });
  }
  return out.length > MAX_NAV_STACK_PERSIST
    ? out.slice(out.length - MAX_NAV_STACK_PERSIST)
    : out;
}

export function parsePersistedEpubState(
  raw: Record<string, unknown> | null | undefined,
): EpubTabViewState | null {
  if (!raw || typeof raw !== 'object') return null;
  const spineIndex =
    typeof raw.spineIndex === 'number' && Number.isFinite(raw.spineIndex)
      ? Math.max(0, Math.floor(raw.spineIndex))
      : 0;
  const blockIndex =
    typeof raw.blockIndex === 'number' && Number.isFinite(raw.blockIndex)
      ? Math.max(0, Math.floor(raw.blockIndex))
      : 0;
  const layout: EpubLayoutMode =
    raw.layout === 'scroll' || raw.layout === 'single' || raw.layout === 'spread'
      ? raw.layout
      : 'scroll';
  const writingMode: EpubWritingMode =
    raw.writingMode === 'horizontal' || raw.writingMode === 'vertical'
      ? raw.writingMode
      : 'horizontal';
  const verticalStepMode: EpubVerticalStepMode =
    raw.verticalStepMode === 'line' || raw.verticalStepMode === 'page'
      ? raw.verticalStepMode
      : 'page';
  const fontSize =
    typeof raw.fontSize === 'number' && Number.isFinite(raw.fontSize)
      ? Math.min(30, Math.max(12, Math.round(raw.fontSize)))
      : DEFAULT_EPUB_FONT_SIZE;
  const lineHeight =
    typeof raw.lineHeight === 'number' && Number.isFinite(raw.lineHeight)
      ? clampLineHeight(raw.lineHeight)
      : 1.75;
  const legacyMarginLevel =
    typeof raw.marginLevel === 'number' && Number.isFinite(raw.marginLevel)
      ? Math.min(2, Math.max(0, Math.floor(raw.marginLevel)))
      : 1;
  const marginPx =
    typeof raw.marginPx === 'number' && Number.isFinite(raw.marginPx)
      ? clampMarginPx(raw.marginPx)
      : MARGIN_VALUES[legacyMarginLevel];
  const marginLevel = marginLevelForPx(marginPx);
  const letterSpacing = snapSpacing(raw.letterSpacing, LETTER_SPACINGS);
  const wordSpacing = snapSpacing(raw.wordSpacing, WORD_SPACINGS);
  const paragraphIndent: EpubParagraphIndent =
    raw.paragraphIndent === 'none' || raw.paragraphIndent === 'indent'
      ? raw.paragraphIndent
      : 'publisher';
  const typographyVersion =
    typeof raw.typographyVersion === 'number' && Number.isFinite(raw.typographyVersion)
      ? raw.typographyVersion
      : 1;
  const storedFamily: EpubFontFamily | null = parseEpubFontFamily(raw.fontFamily);
  // Before version 2 `serif` was the default every book started with, not a reader's choice.
  const fontFamily: EpubFontFamily =
    storedFamily === null ||
    (storedFamily === 'serif' && typographyVersion < EPUB_TYPOGRAPHY_VERSION)
      ? 'publisher'
      : storedFamily;
  const styleMode: EpubStyleMode =
    raw.styleMode === 'clean' || raw.styleMode === 'publisher' ? raw.styleMode : 'publisher';
  const textAlign: EpubTextAlign =
    raw.textAlign === 'justify' || raw.textAlign === 'start' || raw.textAlign === 'auto'
      ? raw.textAlign
      : 'auto';
  const hyphens = typeof raw.hyphens === 'boolean' ? raw.hyphens : false;
  const orphanTighten = typeof raw.orphanTighten === 'boolean' ? raw.orphanTighten : true;
  const measureWidth: EpubMeasureWidth =
    raw.measureWidth === 'narrow' || raw.measureWidth === 'wide' || raw.measureWidth === 'normal'
      ? raw.measureWidth
      : 'normal';
  const paragraphSpacing: EpubParagraphSpacing =
    raw.paragraphSpacing === 'compact' || raw.paragraphSpacing === 'relaxed'
      ? raw.paragraphSpacing
      : 'normal';
  const fontWeight: EpubFontWeight = raw.fontWeight === 'medium' ? 'medium' : 'normal';
  const codeLineNumbers = typeof raw.codeLineNumbers === 'boolean' ? raw.codeLineNumbers : false;
  const footnoteDisplay: EpubFootnoteDisplay = raw.footnoteDisplay === 'inline' ? 'inline' : 'popup';
  const showRuby = typeof raw.showRuby === 'boolean' ? raw.showRuby : true;
  const splitSpineIndex =
    typeof raw.splitSpineIndex === 'number' && Number.isFinite(raw.splitSpineIndex)
      ? Math.max(0, Math.floor(raw.splitSpineIndex))
      : null;
  const tocOpen = typeof raw.tocOpen === 'boolean' ? raw.tocOpen : false;
  const charOffset =
    typeof raw.charOffset === 'number' && Number.isFinite(raw.charOffset)
      ? Math.max(0, Math.floor(raw.charOffset))
      : undefined;
  const pageIndex =
    typeof raw.pageIndex === 'number' && Number.isFinite(raw.pageIndex)
      ? Math.max(0, Math.floor(raw.pageIndex))
      : 0;
  const writingModeSource: EpubWritingModeSource | undefined =
    raw.writingModeSource === 'auto' || raw.writingModeSource === 'user'
      ? raw.writingModeSource
      : undefined;
  const navBackStack = parsePersistedNavStack(raw.navBackStack);
  const navForwardStack = parsePersistedNavStack(raw.navForwardStack);
  const fxlZoom: 'fit' | number | undefined =
    raw.fxlZoom === 'fit'
      ? 'fit'
      : typeof raw.fxlZoom === 'number' && Number.isFinite(raw.fxlZoom)
        ? Math.min(2.5, Math.max(0.5, raw.fxlZoom))
        : undefined;
  const fxlSpreadEnabled =
    typeof raw.fxlSpreadEnabled === 'boolean' ? raw.fxlSpreadEnabled : undefined;
  const continuousChapters =
    typeof raw.continuousChapters === 'boolean' ? raw.continuousChapters : undefined;
  return {
    spineIndex,
    blockIndex,
    ...(charOffset !== undefined ? { charOffset } : {}),
    layout,
    writingMode,
    ...(writingModeSource ? { writingModeSource } : {}),
    verticalStepMode,
    fontSize,
    lineHeight,
    marginLevel,
    marginPx,
    letterSpacing,
    wordSpacing,
    paragraphIndent,
    fontFamily,
    styleMode,
    textAlign,
    hyphens,
    orphanTighten,
    measureWidth,
    paragraphSpacing,
    fontWeight,
    codeLineNumbers,
    footnoteDisplay,
    showRuby,
    typographyVersion: EPUB_TYPOGRAPHY_VERSION,
    splitSpineIndex,
    tocOpen,
    pageIndex,
    ...(fxlZoom !== undefined ? { fxlZoom } : {}),
    ...(fxlSpreadEnabled !== undefined ? { fxlSpreadEnabled } : {}),
    ...(continuousChapters !== undefined ? { continuousChapters } : {}),
    ...(navBackStack.length > 0 ? { navBackStack } : {}),
    ...(navForwardStack.length > 0 ? { navForwardStack } : {}),
  };
}

/**
 * Captures the first visible `[data-ov-block]` index in `stage` synchronously from current DOM
 * geometry so mode/direction switches never depend on laggy React state or get clobbered by
 * subsequent programmatic scroll resets.
 */
export function captureVisibleBlockIndex(
  stage: HTMLElement,
  article: HTMLElement,
  writingMode: EpubWritingMode,
  isPaginated: boolean,
  fallbackBlockIndex: number,
  verticalDirection: EpubVerticalDirection = 'rl',
): number {
  const blocks = article.querySelectorAll<HTMLElement>('[data-ov-block]');
  const len = blocks.length;
  if (len === 0) return fallbackBlockIndex;
  const stageRect = stage.getBoundingClientRect();
  if (stageRect.width <= 0 && stageRect.height <= 0) return fallbackBlockIndex;
  const isVerticalRtl = writingMode === 'vertical' && verticalDirection === 'rl';

  const isVisible = (rect: DOMRect): boolean => {
    if (rect.width <= 0 && rect.height <= 0) return false;
    if (writingMode === 'vertical') {
      return rect.right >= stageRect.left + 2 && rect.left <= stageRect.right - 2;
    }
    if (isPaginated) {
      return (
        rect.right > stageRect.left + 2 &&
        rect.left < stageRect.right - 2 &&
        rect.bottom > stageRect.top + 2
      );
    }
    return rect.bottom >= stageRect.top + 4;
  };

  let scanStart = 0;
  if (len >= 64) {
    // Binary search for the first block that has NOT completely scrolled past the leading edge,
    // reducing 7,000+ block chapters from O(N) layout queries to O(log N).
    let lo = 0;
    let hi = len - 1;
    let candidate = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const rect = blocks[mid].getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) {
        lo = mid + 1;
        continue;
      }
      const pastOrInView = isVerticalRtl
        ? rect.left <= stageRect.right - 2
        : isPaginated || writingMode === 'vertical'
          ? rect.right > stageRect.left + 2
          : rect.bottom >= stageRect.top + 4;
      if (pastOrInView) {
        candidate = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    scanStart = Math.max(0, candidate - 8);
  }

  let fallbackSpanningBlock: number | null = null;
  for (let i = scanStart; i < len; i += 1) {
    const el = blocks[i];
    const rect = el.getBoundingClientRect();
    if (isVisible(rect)) {
      const parsed = Number(el.getAttribute('data-ov-block'));
      const blockNum = Number.isNaN(parsed) ? fallbackBlockIndex : parsed;
      if (isPaginated && writingMode === 'horizontal') {
        const rects = typeof el.getClientRects === 'function' ? Array.from(el.getClientRects()) : [];
        const startsInView =
          rects.length > 0
            ? rects.some(
                (cr) =>
                  (cr.width > 0 || cr.height > 0) &&
                  cr.left >= stageRect.left - 8 &&
                  cr.left < stageRect.right - 2 &&
                  cr.bottom > stageRect.top + 2,
              ) && rects[0].left >= stageRect.left - 8
            : rect.left >= stageRect.left - 8;
        if (!startsInView) {
          if (fallbackSpanningBlock === null) fallbackSpanningBlock = blockNum;
          continue;
        }
      }
      return blockNum;
    }
  }
  return fallbackSpanningBlock ?? fallbackBlockIndex;
}

/**
 * Computes the column-container height for paginated EPUB reading: leaves a small integer-aligned
 * vertical safety band (`paddingBlock` inside `article` handles ascender/descender clearance)
 * while respecting minimum reader dimensions.
 */
export function computePaginatedColumnHeight(
  stageHeightPx: number,
  fontSizePx: number,
  lineHeightRatio: number,
): number {
  const safeH = Math.max(240, Math.floor(stageHeightPx));
  const linePx = Math.max(16, fontSizePx * lineHeightRatio);
  const verticalPad = 8; // 4px top + 4px bottom inside article
  const usable = Math.max(linePx, safeH - verticalPad);
  const fullLines = Math.floor(usable / linePx);
  if (fullLines < 4) {
    return safeH;
  }
  const quantized = Math.floor(fullLines * linePx) + verticalPad;
  // Never shrink by more than one line height; keep within [240, safeH].
  return Math.max(240, Math.min(safeH, quantized));
}

export function resolvePageScrollLeft(
  targetPage: number,
  pageStride: number,
  writingMode: EpubWritingMode,
  verticalDirection: EpubVerticalDirection = 'rl',
): number {
  const offset = Math.max(0, targetPage) * pageStride;
  return writingMode === 'vertical' && verticalDirection === 'rl' ? -offset : offset;
}

export function resolvePageFromScrollLeft(
  scrollLeft: number,
  pageStride: number,
  totalPages: number,
): number {
  if (pageStride <= 0 || totalPages <= 1) return 0;
  const absOffset = Math.abs(scrollLeft);
  return Math.max(0, Math.min(totalPages - 1, Math.round(absOffset / pageStride)));
}

export function computeBookProgressPercent(
  spine: ReadonlyArray<{ byte_len?: number; linear?: boolean }>,
  spineIndex: number,
  intraChapterRatio: number,
): number {
  return computeLinearBookProgress(spine, spineIndex, intraChapterRatio).percent;
}

export function computeMeasureMaxWidth(measureWidth: EpubMeasureWidth): string | undefined {
  switch (measureWidth) {
    case 'narrow':
      return '56ch';
    case 'normal':
      return '68ch';
    case 'wide':
    default:
      return undefined;
  }
}

export interface EpubTocTreeNode {
  index: number;
  item: EpubTocItem;
  children: EpubTocTreeNode[];
}

export function buildEpubTocTree(items: ReadonlyArray<EpubTocItem>): EpubTocTreeNode[] {
  const roots: EpubTocTreeNode[] = [];
  const stack: EpubTocTreeNode[] = [];
  items.forEach((item, index) => {
    const node: EpubTocTreeNode = { index, item, children: [] };
    while (stack.length > 0 && stack[stack.length - 1].item.level >= item.level) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1].children.push(node);
    }
    stack.push(node);
  });
  return roots;
}

export interface EpubSystemFontOption {
  name: string;
  fallback: 'serif' | 'sans-serif' | 'monospace';
}

export const EPUB_SYSTEM_READING_FONT_CANDIDATES: readonly EpubSystemFontOption[] = [
  { name: 'Georgia', fallback: 'serif' },
  { name: 'Cambria', fallback: 'serif' },
  { name: 'Palatino Linotype', fallback: 'serif' },
  { name: 'Times New Roman', fallback: 'serif' },
  { name: 'Segoe UI', fallback: 'sans-serif' },
  { name: 'Calibri', fallback: 'sans-serif' },
  { name: 'Inter', fallback: 'sans-serif' },
  { name: 'Microsoft YaHei', fallback: 'sans-serif' },
  { name: 'SimSun', fallback: 'serif' },
  { name: 'FangSong', fallback: 'serif' },
  { name: 'KaiTi', fallback: 'serif' },
  { name: 'Noto Serif CJK SC', fallback: 'serif' },
  { name: 'Noto Sans CJK SC', fallback: 'sans-serif' },
  { name: 'PingFang SC', fallback: 'sans-serif' },
  { name: 'Hiragino Sans', fallback: 'sans-serif' },
  { name: 'Yu Mincho', fallback: 'serif' },
  { name: 'Malgun Gothic', fallback: 'sans-serif' },
  { name: 'Cascadia Code', fallback: 'monospace' },
  { name: 'Consolas', fallback: 'monospace' },
];

const SAFE_FONT_NAME_RE = /^[\p{L}\p{N} ._-]{1,64}$/u;

export function sanitizeSystemFontName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_FONT_NAME_RE.test(trimmed)) return null;
  return trimmed;
}

export function parseEpubFontFamily(raw: unknown): EpubFontFamily | null {
  if (typeof raw !== 'string') return null;
  if (
    raw === 'publisher' ||
    raw === 'serif' ||
    raw === 'sans' ||
    raw === 'system_sans' ||
    raw === 'mono'
  ) {
    return raw;
  }
  if (raw.startsWith('system:')) {
    const safe = sanitizeSystemFontName(raw.slice('system:'.length));
    return safe ? (`system:${safe}` as EpubFontFamily) : null;
  }
  return null;
}

let cachedSystemReadingFonts: EpubSystemFontOption[] | null = null;

/**
 * Probes which curated reading fonts are actually installed on the local OS using Canvas 2D
 * text-width comparison (zero permission prompts, zero external dependencies). Returns an empty
 * list when Canvas 2D is unavailable (e.g. jsdom unit tests).
 */
export function detectAvailableSystemReadingFonts(): EpubSystemFontOption[] {
  if (cachedSystemReadingFonts !== null) return cachedSystemReadingFonts;
  if (typeof document === 'undefined') return [];
  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      cachedSystemReadingFonts = [];
      return cachedSystemReadingFonts;
    }
    const sample = 'mmmmmmmmmmlliWW中文字体0123456789';
    const baseFamilies = ['monospace', 'serif', 'sans-serif'] as const;
    const baseWidths = baseFamilies.map((base) => {
      ctx.font = `48px ${base}`;
      return ctx.measureText(sample).width;
    });
    const detected: EpubSystemFontOption[] = [];
    for (const candidate of EPUB_SYSTEM_READING_FONT_CANDIDATES) {
      const differs = baseFamilies.some((base, i) => {
        ctx.font = `48px "${candidate.name}", ${base}`;
        return Math.abs(ctx.measureText(sample).width - baseWidths[i]) > 0.5;
      });
      if (differs) {
        detected.push(candidate);
      }
    }
    cachedSystemReadingFonts = detected;
    return detected;
  } catch {
    cachedSystemReadingFonts = [];
    return cachedSystemReadingFonts;
  }
}

/**
 * Reader font stack for the chosen family, or `undefined` to leave the article unstyled so the
 * publisher's own `body` font (or the reader's layered default) applies.
 *
 * Only Latin families are named for built-in presets; CJK and other scripts fall through to the
 * generic family, which the WebView resolves per content language (`lang` on the article).
 * Explicit `system:<FontName>` selections are validated against a strict character allowlist.
 */
export function computeFontStack(fontFamily: EpubFontFamily): string | undefined {
  if (fontFamily.startsWith('system:')) {
    const safe = sanitizeSystemFontName(fontFamily.slice('system:'.length));
    if (!safe) return undefined;
    const match = EPUB_SYSTEM_READING_FONT_CANDIDATES.find((c) => c.name === safe);
    const fallback = match?.fallback ?? 'serif';
    return `"${safe}", ${fallback}`;
  }
  switch (fontFamily) {
    case 'publisher':
      return undefined;
    case 'sans':
      return 'Arial, "Helvetica Neue", sans-serif';
    case 'system_sans':
      return 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    case 'mono':
      return '"Cascadia Code", "JetBrains Mono", Consolas, "Courier New", monospace';
    case 'serif':
    default:
      return 'Georgia, serif';
  }
}

function clamp01(val: number): number {
  return Math.min(1, Math.max(0, val));
}

function sumElementVisibleUtf16(el: Element): number {
  if (isSkippedEpubTextElement(el)) return 0;
  let total = 0;
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3) {
      total += (child.nodeValue ?? '').length;
    } else if (child.nodeType === 1) {
      total += sumElementVisibleUtf16(child as Element);
    }
  }
  return total;
}

/**
 * Computes the unified 0-based UTF-16 code-unit offset of `(container, offset)` inside `blockEl`,
 * excluding `<rt>`, `<rp>`, `<annotation>`, `<script>`, `<style>`, and injected reader controls.
 */
export function computeCharOffsetInBlock(blockEl: Element, container: Node, offset: number): number {
  if (!blockEl.contains(container) && container !== blockEl) {
    return 0;
  }
  let acc = 0;

  const visit = (node: Node): number | null => {
    if (node === container) {
      if (node.nodeType === 3) {
        const len = (node.nodeValue ?? '').length;
        return acc + Math.min(len, Math.max(0, offset));
      }
      const maxChild = Math.min(node.childNodes.length, Math.max(0, offset));
      for (let i = 0; i < maxChild; i += 1) {
        const child = node.childNodes[i];
        if (child.nodeType === 3) {
          acc += (child.nodeValue ?? '').length;
        } else if (child.nodeType === 1) {
          acc += sumElementVisibleUtf16(child as Element);
        }
      }
      return acc;
    }

    if (node.nodeType === 3) {
      acc += (node.nodeValue ?? '').length;
      return null;
    }

    if (node.nodeType === 1) {
      const el = node as Element;
      if (el !== blockEl && isSkippedEpubTextElement(el)) {
        if (el.contains(container)) {
          return acc;
        }
        return null;
      }
      for (const child of Array.from(el.childNodes)) {
        const found = visit(child);
        if (found !== null) return found;
      }
    }
    return null;
  };

  return visit(blockEl) ?? acc;
}

/** Caret at a client point of `ownerDoc` (the chapter's own document). */
function resolvePointCaretRange(ownerDoc: Document, x: number, y: number): Range | null {
  const doc = ownerDoc as Document & {
    caretRangeFromPoint?: (px: number, py: number) => Range | null;
    caretPositionFromPoint?: (
      px: number,
      py: number,
    ) => { offsetNode: Node; offset: number } | null;
  };
  if (typeof doc.caretRangeFromPoint === 'function') {
    return doc.caretRangeFromPoint(x, y);
  }
  if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(x, y);
    if (!pos) return null;
    try {
      const r = ownerDoc.createRange();
      r.setStart(pos.offsetNode, pos.offset);
      r.collapse(true);
      return r;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Captures the exact vertical reading line near the right edge of `stage` as a
 * content-relative `(blockIndex, charOffset, intraBlockRatio)` anchor so switching
 * between page-by-page and line-by-line vertical reading never loses the current line.
 */
export function captureVerticalLineAnchor(
  stage: HTMLElement,
  article: HTMLElement,
  fallbackBlockIndex: number,
  verticalDirection: EpubVerticalDirection = 'rl',
): VerticalLineAnchor {
  const stageRect = stage.getBoundingClientRect();
  if (stageRect.width <= 0 || stageRect.height <= 0) {
    return { blockIndex: fallbackBlockIndex, charOffset: 0, intraBlockRatio: 0 };
  }

  const probeXs =
    verticalDirection === 'lr'
      ? [stageRect.left + 20, stageRect.left + 36, stageRect.left + 56]
      : [stageRect.right - 20, stageRect.right - 36, stageRect.right - 56];
  const probeYs = [
    stageRect.top + 36,
    stageRect.top + stageRect.height * 0.25,
    stageRect.top + stageRect.height * 0.5,
  ];
  for (const x of probeXs) {
    if (x < stageRect.left) continue;
    for (const y of probeYs) {
      if (y > stageRect.bottom) continue;
      const range = resolvePointCaretRange(ownerDocumentOf(article), x, y);
      if (!range) continue;
      const startEl =
        range.startContainer.nodeType === 1
          ? (range.startContainer as Element)
          : range.startContainer.parentElement;
      const blockEl = startEl?.closest('[data-ov-block]');
      if (!blockEl || !article.contains(blockEl)) continue;
      const parsed = Number(blockEl.getAttribute('data-ov-block'));
      const blockIndex = Number.isNaN(parsed) ? fallbackBlockIndex : parsed;
      const charOffset = computeCharOffsetInBlock(blockEl, range.startContainer, range.startOffset);
      const blockRect = blockEl.getBoundingClientRect();
      const intraBlockRatio =
        blockRect.width > 0
          ? clamp01((blockRect.right - stageRect.right) / blockRect.width)
          : 0;
      return { blockIndex, charOffset, intraBlockRatio };
    }
  }

  const blocks = Array.from(article.querySelectorAll<HTMLElement>('[data-ov-block]'));
  const measured = blocks
    .map((el) => ({ el, rect: el.getBoundingClientRect() }))
    .filter(({ rect }) => (rect.width > 0 || rect.height > 0) && rect.right >= stageRect.left && rect.left <= stageRect.right);

  // Prefer the block actually straddling the right reading edge; otherwise pick the rightmost visible block.
  const target =
    measured.find(({ rect }) => rect.right >= stageRect.right) ??
    measured.sort((a, b) => b.rect.right - a.rect.right)[0];

  if (target) {
    const parsed = Number(target.el.getAttribute('data-ov-block'));
    const blockIndex = Number.isNaN(parsed) ? fallbackBlockIndex : parsed;
    const passed = Math.max(0, target.rect.right - stageRect.right);
    const intraBlockRatio = target.rect.width > 0 ? clamp01(passed / target.rect.width) : 0;
    const textLen = (target.el.textContent ?? '').length;
    const charOffset = Math.round(intraBlockRatio * textLen);
    return { blockIndex, charOffset, intraBlockRatio };
  }

  return { blockIndex: fallbackBlockIndex, charOffset: 0, intraBlockRatio: 0 };
}

function adjustUtf16UnitOffset(text: string, idx: number): number {
  if (idx <= 0) return 0;
  if (idx >= text.length) return text.length;
  const code = text.charCodeAt(idx);
  // If landing on a low surrogate (trailing unit of surrogate pair), step back to the high surrogate.
  if (code >= 0xdc00 && code <= 0xdfff && idx > 0) {
    const prev = text.charCodeAt(idx - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      return idx - 1;
    }
  }
  return idx;
}

export function locateCharRangeInBlock(blockEl: HTMLElement, targetCharOffset: number): Range | null {
  const doc = ownerDocumentOf(blockEl);
  const walker = doc.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
  let remaining = Math.max(0, Math.floor(targetCharOffset));
  let lastNode: Text | null = null;
  let cur: Node | null;
  while ((cur = walker.nextNode())) {
    if (hasSkippedAncestorWithin(cur, blockEl)) {
      continue;
    }
    const textNode = cur as Text;
    const val = textNode.nodeValue ?? '';
    const len = val.length;
    if (len === 0) continue;
    lastNode = textNode;
    if (remaining < len) {
      try {
        const start = adjustUtf16UnitOffset(val, remaining);
        const startCode = val.charCodeAt(start);
        const charStep =
          startCode >= 0xd800 && startCode <= 0xdbff && start + 1 < len ? 2 : 1;
        const r = doc.createRange();
        r.setStart(textNode, start);
        r.setEnd(textNode, Math.min(len, start + charStep));
        return r;
      } catch {
        return null;
      }
    }
    remaining -= len;
  }
  if (lastNode && (lastNode.nodeValue?.length ?? 0) > 0) {
    try {
      const val = lastNode.nodeValue!;
      const len = val.length;
      const start = adjustUtf16UnitOffset(val, len - 1);
      const r = doc.createRange();
      r.setStart(lastNode, Math.max(0, start));
      r.setEnd(lastNode, len);
      return r;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Captures the first visible `(blockIndex, charOffset)` near the leading reading edge of `stage`.
 */
export function captureVisibleAnchor(
  stage: HTMLElement,
  article: HTMLElement,
  writingMode: EpubWritingMode,
  isPaginated: boolean,
  fallbackBlockIndex: number,
  fallbackCharOffset = 0,
  verticalDirection: EpubVerticalDirection = 'rl',
): { blockIndex: number; charOffset: number } {
  const stageRect = stage.getBoundingClientRect();
  const hasStageRect = stageRect.width > 0 && stageRect.height > 0;
  const isVerticalRtl = writingMode === 'vertical' && verticalDirection === 'rl';
  if (hasStageRect) {
    const probes: Array<[number, number]> = isVerticalRtl
      ? [
          [stageRect.right - 20, stageRect.top + 36],
          [stageRect.right - 36, stageRect.top + stageRect.height * 0.25],
          [stageRect.right - 56, stageRect.top + stageRect.height * 0.5],
        ]
      : [
          [stageRect.left + 16, stageRect.top + 16],
          [stageRect.left + 32, stageRect.top + 28],
          [stageRect.left + 56, stageRect.top + 48],
        ];
    for (const [x, y] of probes) {
      if (x < stageRect.left || x > stageRect.right || y < stageRect.top || y > stageRect.bottom) {
        continue;
      }
      const range = resolvePointCaretRange(ownerDocumentOf(article), x, y);
      if (!range) continue;
      const startEl =
        range.startContainer.nodeType === 1
          ? (range.startContainer as Element)
          : range.startContainer.parentElement;
      const blockEl = startEl?.closest('[data-ov-block]');
      if (!blockEl || !article.contains(blockEl)) continue;
      const parsed = Number(blockEl.getAttribute('data-ov-block'));
      const blockIndex = Number.isNaN(parsed) ? fallbackBlockIndex : parsed;
      const charOffset = computeCharOffsetInBlock(blockEl, range.startContainer, range.startOffset);
      return { blockIndex, charOffset };
    }
  }

  const blockIndex = captureVisibleBlockIndex(
    stage,
    article,
    writingMode,
    isPaginated,
    fallbackBlockIndex,
    verticalDirection,
  );
  if (!hasStageRect) {
    return {
      blockIndex,
      charOffset: blockIndex === fallbackBlockIndex ? fallbackCharOffset : 0,
    };
  }
  const blockEl = article.querySelector<HTMLElement>(`[data-ov-block="${blockIndex}"]`);
  if (!blockEl) {
    return { blockIndex, charOffset: 0 };
  }
  const rect = blockEl.getBoundingClientRect();
  const spansLeadingEdge = isVerticalRtl
    ? rect.right > stageRect.right + 4
    : isPaginated || writingMode === 'vertical'
      ? rect.left < stageRect.left - 8
      : rect.top < stageRect.top - 4;
  if (!spansLeadingEdge) {
    return { blockIndex, charOffset: 0 };
  }

  const totalLen = sumElementVisibleUtf16(blockEl);
  if (totalLen <= 0) {
    return { blockIndex, charOffset: 0 };
  }

  let lo = 0;
  let hi = totalLen - 1;
  let best = 0;
  let probeMeasured = false;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = locateCharRangeInBlock(blockEl, mid);
    if (!range || typeof range.getBoundingClientRect !== 'function') break;
    const r = range.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) break;
    probeMeasured = true;
    const inOrAfterEdge = isVerticalRtl
      ? r.right <= stageRect.right - 2
      : isPaginated || writingMode === 'vertical'
        ? r.right > stageRect.left + 2
        : r.bottom >= stageRect.top + 4;
    if (inOrAfterEdge) {
      best = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (probeMeasured) {
    return { blockIndex, charOffset: best };
  }
  return {
    blockIndex,
    charOffset: blockIndex === fallbackBlockIndex ? fallbackCharOffset : 0,
  };
}

/**
 * Resolves the positive horizontal pixel distance from the leading start edge of `article`
 * to the vertical line identified by `anchor`.
 */
export function resolveVerticalAnchorDistance(
  article: HTMLElement,
  anchor: VerticalLineAnchor,
  verticalDirection: EpubVerticalDirection = 'rl',
): number | null {
  const blockEl = article.querySelector<HTMLElement>(`[data-ov-block="${anchor.blockIndex}"]`);
  if (!blockEl) return null;
  const articleRect = article.getBoundingClientRect();
  const blockRect = blockEl.getBoundingClientRect();
  if (articleRect.width <= 0 && blockRect.width <= 0) return null;

  const charRange = locateCharRangeInBlock(blockEl, anchor.charOffset);
  if (charRange && typeof charRange.getBoundingClientRect === 'function') {
    const charRect = charRange.getBoundingClientRect();
    if (charRect.width > 0 || charRect.height > 0) {
      return verticalDirection === 'lr'
        ? Math.max(0, charRect.left - articleRect.left)
        : Math.max(0, articleRect.right - charRect.right);
    }
  }

  if (verticalDirection === 'lr') {
    const blockStartFromLeft = Math.max(0, blockRect.left - articleRect.left);
    return Math.max(0, blockStartFromLeft + anchor.intraBlockRatio * blockRect.width);
  }
  const blockStartFromRight = Math.max(0, articleRect.right - blockRect.right);
  return Math.max(0, blockStartFromRight + anchor.intraBlockRatio * blockRect.width);
}
