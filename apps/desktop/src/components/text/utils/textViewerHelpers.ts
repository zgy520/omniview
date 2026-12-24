import type { LogBookmarkItem } from '../../../components/text/LogBookmarksPanel';
import type { TabViewState, TextViewMode } from '../../../types/text';
import type { DocBookmarkItem } from '../../../types/engine';
import type { HighlightRule, HighlightSlot } from './logHighlight';
import { extractJsTimestampMs } from './logTime';
import { parseLogFixedPrefix } from './logFixedPrefix';
import { parseReaderAnchor } from './markdownPosition';

export interface FilterChipItem {
  id: string;
  term: string;
  field?: boolean;
  enabled: boolean;
}

export interface EncodingGroup {
  labelKey: string;
  options: string[];
}

export function mapDocBookmarksToUi(items: DocBookmarkItem[]): LogBookmarkItem[] {
  const mapped: LogBookmarkItem[] = [];
  for (const item of items) {
    if (item.anchor.kind !== 'text_byte_range') continue;
    const lineNumber = item.anchor.line_hint ?? 0;
    const previewText = item.preview ?? '';
    mapped.push({
      id: item.id,
      lineNumber,
      byteOffset: item.anchor.start_byte,
      totalLineBytes: Math.max(0, item.anchor.end_byte - item.anchor.start_byte),
      preview: previewText.slice(0, 120),
      tsMs: extractJsTimestampMs(previewText),
      ...(item.title.length > 0 ? { note: item.title } : {}),
      stale: item.stale || item.anchor.line_hint == null,
      needsReview: item.needs_review,
    });
  }
  return mapped.sort((a, b) => a.lineNumber - b.lineNumber || (a.byteOffset ?? 0) - (b.byteOffset ?? 0));
}

export function parseChipArray(raw: unknown): FilterChipItem[] {
  if (!Array.isArray(raw)) return [];
  const out: FilterChipItem[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.term !== 'string' || rec.term.trim().length === 0) continue;
    out.push({
      id: typeof rec.id === 'string' && rec.id.length > 0 ? rec.id : `restored-chip-${i}`,
      term: rec.term,
      ...(rec.field === true ? { field: true } : {}),
      enabled: typeof rec.enabled === 'boolean' ? rec.enabled : true,
    });
    if (out.length >= 24) break;
  }
  return out;
}

export function parseHighlightArray(raw: unknown): HighlightRule[] {
  if (!Array.isArray(raw)) return [];
  const out: HighlightRule[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.pattern !== 'string' || rec.pattern.trim().length === 0) continue;
    const slotNum = typeof rec.slot === 'number' ? Math.floor(rec.slot) : i;
    const slot: HighlightSlot =
      slotNum === 0 || slotNum === 1 || slotNum === 2 || slotNum === 3 || slotNum === 4
        ? slotNum
        : 0;
    out.push({
      id: typeof rec.id === 'string' && rec.id.length > 0 ? rec.id : `restored-hl-${i}`,
      pattern: rec.pattern,
      slot,
      enabled: typeof rec.enabled === 'boolean' ? rec.enabled : true,
      caseSensitive: typeof rec.caseSensitive === 'boolean' ? rec.caseSensitive : false,
    });
    if (out.length >= 5) break;
  }
  return out;
}

export function parseTimeRange(raw: unknown): { startMs: number; endMs: number } | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.startMs === 'number' &&
    Number.isFinite(rec.startMs) &&
    typeof rec.endMs === 'number' &&
    Number.isFinite(rec.endMs)
  ) {
    return { startMs: rec.startMs, endMs: rec.endMs };
  }
  return null;
}

export function parseNumArray(raw: unknown, maxLen = 200): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const v of raw) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      out.push(Math.floor(v));
      if (out.length >= maxLen) break;
    }
  }
  return out;
}

export function parsePersistedTextViewState(
  raw: Record<string, unknown> | null | undefined,
): TabViewState | null {
  if (!raw || typeof raw !== 'object') return null;
  const startLine =
    typeof raw.startLine === 'number' && Number.isFinite(raw.startLine)
      ? Math.max(0, Math.floor(raw.startLine))
      : 0;
  const colStart =
    typeof raw.colStart === 'number' && Number.isFinite(raw.colStart)
      ? Math.max(0, Math.floor(raw.colStart))
      : 0;
  const wrap = typeof raw.wrap === 'boolean' ? raw.wrap : false;
  const fontSize =
    typeof raw.fontSize === 'number' && Number.isFinite(raw.fontSize)
      ? Math.min(26, Math.max(11, Math.round(raw.fontSize)))
      : 14;
  const viewMode: TextViewMode =
    raw.viewMode === 'source' ||
    raw.viewMode === 'markdown' ||
    raw.viewMode === 'csv_table' ||
    raw.viewMode === 'json_tree' ||
    raw.viewMode === 'ignore_rules' ||
    raw.viewMode === 'config_view' ||
    raw.viewMode === 'xml_tree' ||
    raw.viewMode === 'prose_reader'
      ? raw.viewMode
      : 'source';

  const zoomRaw = Array.isArray(raw.histogramZoomStack) ? raw.histogramZoomStack : [];
  const histogramZoomStack = zoomRaw
    .map((item) => parseTimeRange(item))
    .filter((item): item is { startMs: number; endMs: number } => item !== null)
    .slice(0, 12);

  const selectedLevels = Array.isArray(raw.selectedLevels)
    ? raw.selectedLevels.filter((v): v is string => typeof v === 'string').slice(0, 8)
    : [];

  return {
    startLine,
    colStart,
    wrap,
    logFixedPrefix: parseLogFixedPrefix(raw.logFixedPrefix),
    fontSize,
    viewMode,
    encodingOverride: typeof raw.encodingOverride === 'string' ? raw.encodingOverride : null,
    foldAllStacks: typeof raw.foldAllStacks === 'boolean' ? raw.foldAllStacks : false,
    collapsedStackHeads: parseNumArray(raw.collapsedStackHeads),
    expandedStackHeads: parseNumArray(raw.expandedStackHeads),
    highlightRules: parseHighlightArray(raw.highlightRules),
    searchOpen: typeof raw.searchOpen === 'boolean' ? raw.searchOpen : false,
    searchMode: raw.searchMode === 'filter' || raw.searchMode === 'find' ? raw.searchMode : 'find',
    searchQuery: typeof raw.searchQuery === 'string' ? raw.searchQuery : '',
    excludeQuery: typeof raw.excludeQuery === 'string' ? raw.excludeQuery : '',
    includeChips: parseChipArray(raw.includeChips),
    excludeChips: parseChipArray(raw.excludeChips),
    includeMode: raw.includeMode === 'any' || raw.includeMode === 'all' ? raw.includeMode : 'all',
    selectedLevels,
    includeStackTraces:
      typeof raw.includeStackTraces === 'boolean' ? raw.includeStackTraces : true,
    caseSensitive: typeof raw.caseSensitive === 'boolean' ? raw.caseSensitive : false,
    useRegex: typeof raw.useRegex === 'boolean' ? raw.useRegex : false,
    selectedTimeRange: parseTimeRange(raw.selectedTimeRange),
    histogramZoomStack,
    histogramOpen: typeof raw.histogramOpen === 'boolean' ? raw.histogramOpen : false,
    bookmarksOpen: typeof raw.bookmarksOpen === 'boolean' ? raw.bookmarksOpen : undefined,
    resultsDrawerOpen:
      typeof raw.resultsDrawerOpen === 'boolean' ? raw.resultsDrawerOpen : false,
    filterStartIndex:
      typeof raw.filterStartIndex === 'number' && Number.isFinite(raw.filterStartIndex)
        ? Math.max(0, Math.floor(raw.filterStartIndex))
        : 0,
    focusedLineNumber:
      typeof raw.focusedLineNumber === 'number' && Number.isFinite(raw.focusedLineNumber)
        ? Math.max(0, Math.floor(raw.focusedLineNumber))
        : null,
    tailEnabled: typeof raw.tailEnabled === 'boolean' ? raw.tailEnabled : false,
    forceLogMode: typeof raw.forceLogMode === 'boolean' ? raw.forceLogMode : false,
    mdTocOpen: typeof raw.mdTocOpen === 'boolean' ? raw.mdTocOpen : undefined,
    codeOutlineOpen: typeof raw.codeOutlineOpen === 'boolean' ? raw.codeOutlineOpen : undefined,
    mdWidthMode:
      raw.mdWidthMode === 'full' || raw.mdWidthMode === 'wide'
        ? 'full'
        : raw.mdWidthMode === 'standard'
          ? 'standard'
          : undefined,
    mdChunkedMode: typeof raw.mdChunkedMode === 'boolean' ? raw.mdChunkedMode : undefined,
    mdReaderAnchor: parseReaderAnchor(raw.mdReaderAnchor),
  };
}

interface EncodingRegionDef {
  labelKey: string;
  encodings: string[];
}

const ENCODING_REGIONS: EncodingRegionDef[] = [
  { labelKey: 'encoding_group_unicode', encodings: ['UTF-8', 'UTF-16LE', 'UTF-16BE'] },
  {
    labelKey: 'encoding_group_east_asian',
    encodings: ['GB18030', 'GBK', 'Big5', 'Shift_JIS', 'EUC-JP', 'ISO-2022-JP', 'EUC-KR'],
  },
  {
    labelKey: 'encoding_group_western_eu',
    encodings: ['windows-1252', 'ISO-8859-15', 'macintosh'],
  },
  {
    labelKey: 'encoding_group_central_baltic_eu',
    encodings: ['windows-1250', 'ISO-8859-2', 'windows-1257', 'ISO-8859-13'],
  },
  {
    labelKey: 'encoding_group_cyrillic',
    encodings: ['windows-1251', 'KOI8-R', 'KOI8-U', 'ISO-8859-5', 'IBM866'],
  },
  {
    labelKey: 'encoding_group_greek_turkish',
    encodings: ['windows-1253', 'ISO-8859-7', 'windows-1254'],
  },
  {
    labelKey: 'encoding_group_middle_east',
    encodings: ['windows-1256', 'ISO-8859-6', 'windows-1255', 'ISO-8859-8'],
  },
  {
    labelKey: 'encoding_group_southeast_asian',
    encodings: ['windows-874', 'windows-1258'],
  },
];

export function groupSupportedEncodings(
  supported: string[],
  activeEncoding: string,
): EncodingGroup[] {
  const pool = [...supported];
  if (activeEncoding && !pool.some((e) => e.toLowerCase() === activeEncoding.toLowerCase())) {
    pool.unshift(activeEncoding);
  }
  const byLower = new Map<string, string>();
  for (const item of pool) {
    const key = item.toLowerCase();
    if (!byLower.has(key)) byLower.set(key, item);
  }

  const groups: EncodingGroup[] = [];
  for (const region of ENCODING_REGIONS) {
    const matched: string[] = [];
    for (const candidate of region.encodings) {
      const key = candidate.toLowerCase();
      const hit = byLower.get(key);
      if (hit) {
        matched.push(hit);
        byLower.delete(key);
      }
    }
    if (matched.length > 0) {
      groups.push({ labelKey: region.labelKey, options: matched });
    }
  }
  if (byLower.size > 0) {
    groups.push({ labelKey: 'encoding_group_other', options: Array.from(byLower.values()) });
  }
  return groups;
}

export interface VirtualScrollMetrics {
  /** Complete single-height rows that strictly fit inside viewportHeight (Math.floor, >= 1). */
  fittingRows: number;
  /** Number of rows to fetch from backend per viewport read (at least 20 + overscan). */
  fetchRows: number;
  /** Whether virtual scroll clamping is active (activeRowCount > fittingRows). */
  needsVirtualScroll: boolean;
  /** Extra bottom breathing rows so the last lines are never clipped by wrap, horizontal scrollbar, or rounding. */
  bottomCushionRows: number;
  /** Maximum top startLine reachable via scrollbar, wheel, PgDn, or Tail. */
  maxStartLine: number;
  /** Virtual spacer height in px (capped at maxVirtualPx). */
  totalVirtualHeight: number;
  /** Maximum scrollTop in px (>= 1). */
  maxScrollTop: number;
}

export function computeVirtualScrollMetrics(params: {
  activeRowCount: number;
  viewportHeight: number;
  lineHeight: number;
  wrap: boolean;
  overscanRows: number;
  maxVirtualPx: number;
  /** Expanded context has variable-height inline rows. Permit the last
   * match to reach the top so its drawer/footer cannot be clipped. */
  lastRowAtTop?: boolean;
}): VirtualScrollMetrics {
  const safeLineHeight = Math.max(1, params.lineHeight);
  const safeViewportHeight = Math.max(safeLineHeight, params.viewportHeight);
  const fittingRows = Math.max(1, Math.floor(safeViewportHeight / safeLineHeight));
  const fetchRows = Math.max(20, fittingRows) + params.overscanRows;
  const needsVirtualScroll = params.activeRowCount > fittingRows;

  // Reserve bottom breathing room:
  // - wrap=false: 3 rows cushion absorbs horizontal scrollbar (~16px) & sub-pixel rounding cleanly
  // - wrap=true: allow scrolling until the last 2 logical lines reach the top of the viewport,
  //   ensuring even heavily wrapped trailing TOML/XML/JSON lines are 100% reachable
  const bottomCushionRows = needsVirtualScroll
    ? params.lastRowAtTop
      ? Math.max(0, fittingRows - 1)
      : params.wrap
      ? Math.max(1, fittingRows - 2)
      : Math.min(3, Math.max(1, fittingRows - 1))
    : 0;

  const visibleAtBottom = Math.max(1, fittingRows - bottomCushionRows);
  const maxStartLine = needsVirtualScroll
    ? Math.max(0, params.activeRowCount - visibleAtBottom)
    : 0;

  const totalVirtualHeight = needsVirtualScroll
    ? Math.min(
        Math.max(
          (params.activeRowCount + bottomCushionRows) * safeLineHeight,
          safeViewportHeight + safeLineHeight,
        ),
        params.maxVirtualPx,
      )
    : Math.max(params.activeRowCount * safeLineHeight, safeViewportHeight);

  const maxScrollTop = Math.max(1, totalVirtualHeight - safeViewportHeight);

  return {
    fittingRows,
    fetchRows,
    needsVirtualScroll,
    bottomCushionRows,
    maxStartLine,
    totalVirtualHeight,
    maxScrollTop,
  };
}
