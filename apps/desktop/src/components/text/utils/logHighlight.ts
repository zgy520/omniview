export type LogLineLevel = 'error' | 'warn' | 'info' | 'debug' | 'other';

const ERROR_TOKEN_RE = /\b(?:FATAL|CRITICAL|CRIT|PANIC|ERROR|ERR)\b/i;
const WARN_TOKEN_RE = /\b(?:WARN|WARNING)\b/i;
const INFO_TOKEN_RE = /\b(?:INFO|NOTICE)\b/i;
const DEBUG_TOKEN_RE = /\b(?:DEBUG|TRACE)\b/i;
const TS_PREFIX_RE =
  /^(\[?\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?\]?|\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)/;

export function detectUiLogLevel(line: string): LogLineLevel {
  const head = line.length > 512 ? line.slice(0, 512) : line;
  if (ERROR_TOKEN_RE.test(head)) return 'error';
  if (WARN_TOKEN_RE.test(head)) return 'warn';
  if (INFO_TOKEN_RE.test(head)) return 'info';
  if (DEBUG_TOKEN_RE.test(head)) return 'debug';
  return 'other';
}

export function splitTimestampPrefix(line: string): { timestamp: string; rest: string } {
  const m = TS_PREFIX_RE.exec(line);
  if (!m) {
    return { timestamp: '', rest: line };
  }
  const ts = m[1];
  return { timestamp: ts, rest: line.slice(ts.length) };
}

export interface HighlightSegment {
  text: string;
  hit: boolean;
}

export type HighlightSlot = 0 | 1 | 2 | 3 | 4;

export interface HighlightRule {
  id: string;
  pattern: string;
  slot: HighlightSlot;
  enabled: boolean;
  caseSensitive: boolean;
}

export interface MultiHighlightSegment {
  text: string;
  kind: 'none' | 'search' | 'rule';
  slot?: HighlightSlot;
  /** True when this segment is the currently selected active search match. */
  active?: boolean;
  /** 0-based ordinal among `'search'` hits on the same line (for precise horizontal reveal). */
  searchIndex?: number;
}

export interface ActiveHighlightTarget {
  /** Exact UTF-16 `[start, end]` range inside `text` (from Rust `around_byte` reveal). */
  range?: [number, number] | null;
  /** 0-based ordinal of the active hit among all search hits on this line. */
  occurrenceIndex?: number | null;
}

interface MatchSpan {
  start: number;
  end: number;
  kind: 'search' | 'rule';
  slot?: HighlightSlot;
  priority: number;
  forceActive?: boolean;
}

const MAX_HITS_PER_PATTERN = 2000;
const MAX_SPANS_PER_LINE = 2000;
const ASCII_ONLY_RE = /^[\x00-\x7F]*$/;

/** Mirrors Rust `matcher::fold_char` so frontend highlighting matches engine hits 1:1. */
function foldChar(ch: string): string {
  switch (ch) {
    case 'ß':
    case 'ẞ':
      return 'ss';
    case 'ς':
    case 'Σ':
      return 'σ';
    case '\uFB00':
      return 'ff';
    case '\uFB01':
      return 'fi';
    case '\uFB02':
      return 'fl';
    case '\uFB03':
      return 'ffi';
    case '\uFB04':
      return 'ffl';
    case '\uFB05':
    case '\uFB06':
      return 'st';
    default:
      return ch.toLowerCase();
  }
}

function foldPattern(pattern: string): string {
  if (ASCII_ONLY_RE.test(pattern)) return pattern.toLowerCase();
  let out = '';
  for (const ch of pattern) {
    out += foldChar(ch);
  }
  return out;
}

interface FoldedText {
  folded: string;
  /** Parallel arrays of `(foldedStart, origStart)` per original code point, plus sentinel. */
  foldedOffsets: number[];
  origOffsets: number[];
  originalLen: number;
}

function buildFoldedText(text: string): FoldedText {
  let folded = '';
  const foldedOffsets: number[] = [];
  const origOffsets: number[] = [];
  let origPos = 0;
  for (const ch of text) {
    foldedOffsets.push(folded.length);
    origOffsets.push(origPos);
    folded += foldChar(ch);
    origPos += ch.length;
  }
  foldedOffsets.push(folded.length);
  origOffsets.push(text.length);
  return { folded, foldedOffsets, origOffsets, originalLen: text.length };
}

function mapFoldedOffset(ft: FoldedText, foldedPos: number, isEnd: boolean): number {
  if (foldedPos >= ft.folded.length) return ft.originalLen;
  let lo = 0;
  let hi = ft.foldedOffsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = ft.foldedOffsets[mid];
    if (v === foldedPos) return ft.origOffsets[mid];
    if (v < foldedPos) lo = mid + 1;
    else hi = mid - 1;
  }
  const idx = Math.max(0, lo - 1);
  return isEnd ? ft.origOffsets[Math.min(idx + 1, ft.origOffsets.length - 1)] : ft.origOffsets[idx];
}

function collectLiteralMatches(
  text: string,
  pattern: string,
  caseSensitive: boolean,
  kind: 'search' | 'rule',
  priority: number,
  foldedCache: FoldedText | null,
  slot?: HighlightSlot,
): MatchSpan[] {
  if (!pattern || !text) return [];
  const spans: MatchSpan[] = [];
  if (caseSensitive) {
    let cursor = 0;
    let hits = 0;
    while (cursor < text.length && hits < MAX_HITS_PER_PATTERN) {
      const idx = text.indexOf(pattern, cursor);
      if (idx < 0) break;
      spans.push({ start: idx, end: idx + pattern.length, kind, slot, priority });
      cursor = idx + Math.max(1, pattern.length);
      hits += 1;
    }
    return spans;
  }

  const needle = foldPattern(pattern);
  if (!needle) return [];

  if (foldedCache === null) {
    // Fast path: `text` is pure ASCII (1:1 UTF-16 offsets)
    const hay = text.toLowerCase();
    let cursor = 0;
    let hits = 0;
    while (cursor < hay.length && hits < MAX_HITS_PER_PATTERN) {
      const idx = hay.indexOf(needle, cursor);
      if (idx < 0) break;
      spans.push({ start: idx, end: idx + needle.length, kind, slot, priority });
      cursor = idx + Math.max(1, needle.length);
      hits += 1;
    }
    return spans;
  }

  let cursor = 0;
  let hits = 0;
  while (cursor < foldedCache.folded.length && hits < MAX_HITS_PER_PATTERN) {
    const idx = foldedCache.folded.indexOf(needle, cursor);
    if (idx < 0) break;
    const endFolded = idx + needle.length;
    const start = mapFoldedOffset(foldedCache, idx, false);
    const end = mapFoldedOffset(foldedCache, endFolded, true);
    if (end > start) {
      spans.push({ start, end, kind, slot, priority });
      hits += 1;
    }
    cursor = Math.max(endFolded, idx + 1);
  }
  return spans;
}

function collectRegexMatches(
  text: string,
  pattern: string,
  caseSensitive: boolean,
  priority: number,
): MatchSpan[] {
  if (!pattern || !text) return [];
  try {
    const re = new RegExp(pattern, caseSensitive ? 'gu' : 'giu');
    const spans: MatchSpan[] = [];
    let count = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null && count < MAX_HITS_PER_PATTERN) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      spans.push({
        start: m.index,
        end: m.index + m[0].length,
        kind: 'search',
        priority,
      });
      count += 1;
    }
    return spans;
  } catch {
    try {
      const re = new RegExp(pattern, caseSensitive ? 'g' : 'gi');
      const spans: MatchSpan[] = [];
      let count = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null && count < MAX_HITS_PER_PATTERN) {
        if (m[0].length === 0) {
          re.lastIndex += 1;
          continue;
        }
        spans.push({
          start: m.index,
          end: m.index + m[0].length,
          kind: 'search',
          priority,
        });
        count += 1;
      }
      return spans;
    } catch {
      return [];
    }
  }
}

export function highlightTextSegmentsMulti(
  text: string,
  searchQuery: string | string[],
  caseSensitive: boolean,
  useRegex: boolean,
  rules: HighlightRule[],
  activeTarget?: ActiveHighlightTarget | null,
): MultiHighlightSegment[] | null {
  if (!text) return null;
  const searchQueries = (Array.isArray(searchQuery) ? searchQuery : [searchQuery]).filter(
    (q) => q.length > 0,
  );
  const activeRules = rules.filter((r) => r.enabled && r.pattern.length > 0);
  const explicitRange =
    activeTarget?.range &&
    activeTarget.range[1] > activeTarget.range[0] &&
    activeTarget.range[0] >= 0 &&
    activeTarget.range[1] <= text.length
      ? activeTarget.range
      : null;

  if (searchQueries.length === 0 && activeRules.length === 0 && !explicitRange) return null;

  const needsFold =
    !ASCII_ONLY_RE.test(text) &&
    ((!useRegex && !caseSensitive && searchQueries.length > 0) ||
      activeRules.some((r) => !r.caseSensitive));
  const foldedCache = needsFold ? buildFoldedText(text) : null;

  const candidates: MatchSpan[] = [];
  if (explicitRange) {
    candidates.push({
      start: explicitRange[0],
      end: explicitRange[1],
      kind: 'search',
      priority: -1,
      forceActive: true,
    });
  }
  for (const query of searchQueries) {
    const searchSpans = useRegex
      ? collectRegexMatches(text, query, caseSensitive, 0)
      : collectLiteralMatches(text, query, caseSensitive, 'search', 0, foldedCache);
    candidates.push(...searchSpans);
  }
  for (let i = 0; i < activeRules.length; i++) {
    const rule = activeRules[i];
    candidates.push(
      ...collectLiteralMatches(
        text,
        rule.pattern,
        rule.caseSensitive,
        'rule',
        i + 1,
        foldedCache,
        rule.slot,
      ),
    );
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => a.start - b.start || a.priority - b.priority || b.end - a.end);

  const chosen: MatchSpan[] = [];
  let tail = 0;
  for (const span of candidates) {
    if (span.start < tail || span.end <= span.start) continue;
    chosen.push(span);
    tail = span.end;
    if (chosen.length >= MAX_SPANS_PER_LINE) break;
  }
  if (chosen.length === 0) return null;

  const out: MultiHighlightSegment[] = [];
  let cursor = 0;
  let searchOrdinal = 0;
  const targetOcc = explicitRange ? null : (activeTarget?.occurrenceIndex ?? null);
  for (const span of chosen) {
    if (span.start > cursor) {
      out.push({ text: text.slice(cursor, span.start), kind: 'none' });
    }
    const isSearch = span.kind === 'search';
    const currentIdx = isSearch ? searchOrdinal : undefined;
    const isActive =
      isSearch &&
      (Boolean(span.forceActive) || (targetOcc !== null && currentIdx === targetOcc));
    if (isSearch) searchOrdinal += 1;
    out.push({
      text: text.slice(span.start, span.end),
      kind: span.kind,
      slot: span.slot,
      ...(isSearch ? { searchIndex: currentIdx } : {}),
      ...(isActive ? { active: true } : {}),
    });
    cursor = span.end;
  }
  if (cursor < text.length) {
    out.push({ text: text.slice(cursor), kind: 'none' });
  }
  return out;
}

export function highlightTextSegments(
  text: string,
  query: string,
  caseSensitive: boolean,
  useRegex: boolean,
): HighlightSegment[] {
  if (!query || !text) {
    return [{ text, hit: false }];
  }
  const multi = highlightTextSegmentsMulti(text, query, caseSensitive, useRegex, []);
  if (!multi) return [{ text, hit: false }];
  return multi.map((seg) => ({ text: seg.text, hit: seg.kind === 'search' }));
}
