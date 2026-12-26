import { memo, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { LogBookmarkItem } from './LogBookmarksPanel';
import type { CsvDelimiter } from './utils/csv';
import type { TextFilterSummary, TextLineSlice } from '../../types/engine';
import type { LogFixedPrefix } from '../../types/text';
import { DEFAULT_LOG_FIXED_PREFIX, fixedPrefixEnd, splitPrefixSegments } from './utils/logFixedPrefix';
import type { TextLineEnding } from '../../generated/text';
import {
  findMatchingBracketInLines,
  type BracketPairMatch,
  type BracketPosition,
} from './utils/bracketMatch';
import {
  detectUiLogLevel,
  highlightTextSegmentsMulti,
  type HighlightRule,
  type MultiHighlightSegment,
} from './utils/logHighlight';
import type { FoldableLineRow } from './utils/stackTraceFold';
import {
  syntaxTokenStyle,
  tokenizeSyntaxLine,
  type SyntaxLanguage,
} from './utils/syntaxHighlight';
import type { TextAdaptiveCapabilities } from './utils/textDocumentProfile';
import type { FilterChipItem } from './utils/textViewerHelpers';
import { CONTEXT_MAX_LINES, CONTEXT_MAX_OPEN, type ExpandedContext, type ExpandedContexts } from './useTextSearchFilter';

export interface TextLineContextMenuPayload {
  x: number;
  y: number;
  selectedText: string;
  line: TextLineSlice;
}

export interface TextLineViewportProps {
  displayRows: FoldableLineRow[];
  isFilterActive: boolean;
  filterSummary: TextFilterSummary | null;
  activeHitLine: number | null | undefined;
  activeHit?: {
    lineNumber: number;
    startByte: number;
    endByte: number;
    occurrenceIndex: number;
  } | null;
  focusedLineNumber: number | null;
  adaptiveCaps: TextAdaptiveCapabilities;
  syntaxLang: SyntaxLanguage | null;
  selectedWord?: string;
  csvDelimiter?: CsvDelimiter;
  searchOpen: boolean;
  searchQuery: string;
  includeChips: FilterChipItem[];
  caseSensitive: boolean;
  useRegex: boolean;
  highlightRules: HighlightRule[];
  expandedContexts: ExpandedContexts;
  contextTotalLines?: number;
  contextIndexingComplete?: boolean;
  contextMaxHeight?: number;
  contextMaxWidth?: number;
  contextControlsDisabled?: boolean;
  expandedLines?: Record<
    number,
    {
      text: string;
      truncated: boolean;
      nextColStart: number;
      capped?: boolean;
      clippedStart?: boolean;
      byteOffset?: number;
      highlightRange?: [number, number] | null;
      fromSearchReveal?: boolean;
    }
  >;
  bookmarks: LogBookmarkItem[];
  wrap: boolean;
  logFixedPrefix?: LogFixedPrefix;
  viewportWidth?: number;
  fontSize?: number;
  showWhitespace?: boolean;
  lineEnding?: TextLineEnding;
  onFocusLine: (line: TextLineSlice) => void;
  onInspectLine: (line: TextLineSlice) => void;
  onLoadMoreLine?: (line: TextLineSlice) => void;
  onOpenContextMenu: (payload: TextLineContextMenuPayload) => void;
  onToggleBookmark?: (line: TextLineSlice) => void;
  onToggleStackHead: (headLine: number, currentlyCollapsed: boolean) => void;
  onToggleContext: (lineNum: number) => void;
  onMoreContext?: (lineNum: number) => void;
  onJumpFromFilteredToSource: (lineNum: number) => void;
  onClearAllFilters: () => void;
}

const RAINBOW_CSV_COLORS = [
  'var(--ov-fg)',
  'var(--ov-syn-type)',
  'var(--ov-syn-string)',
  'var(--ov-syn-keyword)',
  'var(--ov-syn-number)',
  'var(--ov-syn-attr)',
];

const MAX_WHITESPACE_DECORATE_CHARS = 4096;

/**
 * Wraps spaces and tabs in CSS pseudo-element marker spans (`::before`) without
 * inserting replacement characters into DOM textContent, preserving exact copy,
 * search highlights, and byte coordinates.
 */
function renderWhitespaceText(text: string, keyPrefix: string, enabled: boolean) {
  if (!enabled || !text || text.length > MAX_WHITESPACE_DECORATE_CHARS) return text;
  if (!/[ \t]/.test(text)) return text;
  const parts: Array<string | { ch: ' ' | '\t'; idx: number }> = [];
  let buf = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t') {
      if (buf) {
        parts.push(buf);
        buf = '';
      }
      parts.push({ ch, idx: i });
    } else {
      buf += ch;
    }
  }
  if (buf) parts.push(buf);
  return parts.map((p, idx) =>
    typeof p === 'string' ? (
      p
    ) : (
      <span
        key={`${keyPrefix}-ws-${p.idx}-${idx}`}
        className={p.ch === '\t' ? 'ov-ws-tab' : 'ov-ws-space'}
        data-ws={p.ch === '\t' ? 'tab' : 'space'}
      >
        {p.ch}
      </span>
    ),
  );
}

function lineEndingBadgeLabel(lineEnding: TextLineEnding | undefined): string | null {
  switch (lineEnding) {
    case 'lf':
      return 'LF';
    case 'crlf':
      return 'CRLF';
    case 'cr':
      return 'CR';
    case 'mixed':
      return 'EOL';
    default:
      return null;
  }
}

function renderRainbowCsvLine(
  line: string,
  delimiter: string,
  keyPrefix: string,
  showWhitespace = false,
) {
  if (!line || line.length > 2048) return renderWhitespaceText(line, keyPrefix, showWhitespace);
  const parts: Array<{ text: string; col: number; isDelim?: boolean }> = [];
  let inQuotes = false;
  let col = 0;
  let start = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === delimiter && !inQuotes) {
      if (i > start) parts.push({ text: line.slice(start, i), col });
      parts.push({ text: ch, col, isDelim: true });
      col += 1;
      start = i + 1;
    }
  }
  if (start < line.length) {
    parts.push({ text: line.slice(start), col });
  }
  if (parts.length <= 1) return renderWhitespaceText(line, keyPrefix, showWhitespace);
  return parts.map((p, idx) =>
    p.isDelim ? (
      <span key={`${keyPrefix}-d-${idx}`} className="opacity-45">
        {renderWhitespaceText(p.text, `${keyPrefix}-dt-${idx}`, showWhitespace)}
      </span>
    ) : (
      <span
        key={`${keyPrefix}-c-${idx}`}
        data-csv-col={p.col % RAINBOW_CSV_COLORS.length}
        style={{ color: RAINBOW_CSV_COLORS[p.col % RAINBOW_CSV_COLORS.length] }}
      >
        {renderWhitespaceText(p.text, `${keyPrefix}-ct-${idx}`, showWhitespace)}
      </span>
    ),
  );
}

const BRACKET_LANGS = new Set<SyntaxLanguage>([
  'json',
  'js',
  'rust',
  'go',
  'cfamily',
  'python',
  'css',
]);

interface BracketRenderContext {
  lineNumber: number;
  baseOffset: number;
  matched: BracketPairMatch | null;
  onHover: (pos: BracketPosition | null) => void;
}

function renderWithWordOccurrences(
  text: string,
  word: string | undefined,
  lang: SyntaxLanguage | null,
  keyPrefix: string,
  bracketCtx?: BracketRenderContext,
  showWhitespace = false,
) {
  if (!word || word.length < 2 || !text || text.length > 2048) {
    return renderSyntaxTokens(text, lang, keyPrefix, bracketCtx, showWhitespace);
  }
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, 'g');
  const pieces: Array<{ text: string; hit: boolean; offset: number }> = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) pieces.push({ text: text.slice(last, m.index), hit: false, offset: last });
    pieces.push({ text: m[0], hit: true, offset: m.index });
    last = m.index + m[0].length;
  }
  if (pieces.length === 0) {
    return renderSyntaxTokens(text, lang, keyPrefix, bracketCtx, showWhitespace);
  }
  if (last < text.length) pieces.push({ text: text.slice(last), hit: false, offset: last });
  return pieces.map((p, idx) => {
    const subCtx = bracketCtx
      ? { ...bracketCtx, baseOffset: bracketCtx.baseOffset + p.offset }
      : undefined;
    return p.hit ? (
      <span
        key={`${keyPrefix}-w-${idx}`}
        data-testid="word-occurrence-hit"
        className="ov-word-occ rounded-xs"
      >
        {renderSyntaxTokens(p.text, lang, `${keyPrefix}-wi-${idx}`, subCtx, showWhitespace)}
      </span>
    ) : (
      <span key={`${keyPrefix}-p-${idx}`}>
        {renderSyntaxTokens(p.text, lang, `${keyPrefix}-pi-${idx}`, subCtx, showWhitespace)}
      </span>
    );
  });
}

function renderIndentGuidesPrefix(line: string, keyPrefix: string, showWhitespace = false) {
  let i = 0;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (i < 2) return null;
  const lead = line.slice(0, i);
  const rest = line.slice(i);
  const chunks: string[] = [];
  let pos = 0;
  while (pos < lead.length) {
    if (lead[pos] === '\t') {
      chunks.push('\t');
      pos += 1;
    } else {
      const next = Math.min(lead.length, pos + 2);
      chunks.push(lead.slice(pos, next));
      pos = next;
    }
  }
  return {
    leadNode: chunks.map((ch, idx) => (
      <span
        key={`${keyPrefix}-ig-${idx}`}
        data-indent-guide={idx}
        className={idx > 0 || ch === '\t' ? 'ov-indent-guide' : undefined}
      >
        {renderWhitespaceText(ch, `${keyPrefix}-igws-${idx}`, showWhitespace)}
      </span>
    )),
    leadLen: i,
    rest,
  };
}

function renderPlainWithBrackets(
  tokText: string,
  tokStartOffset: number,
  keyPrefix: string,
  bracketCtx: BracketRenderContext,
  showWhitespace = false,
) {
  if (!/[{}[\]]/.test(tokText)) return renderWhitespaceText(tokText, keyPrefix, showWhitespace);
  const parts: Array<string | { ch: string; absOffset: number }> = [];
  let buf = '';
  for (let c = 0; c < tokText.length; c += 1) {
    const ch = tokText[c];
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']') {
      if (buf) {
        parts.push(buf);
        buf = '';
      }
      parts.push({ ch, absOffset: tokStartOffset + c });
    } else {
      buf += ch;
    }
  }
  if (buf) parts.push(buf);
  return parts.map((p, idx) => {
    if (typeof p === 'string') {
      return (
        <span key={`${keyPrefix}-t-${idx}`}>
          {renderWhitespaceText(p, `${keyPrefix}-tws-${idx}`, showWhitespace)}
        </span>
      );
    }
    const m = bracketCtx.matched;
    const isMatched =
      m !== null &&
      ((m.open.lineNumber === bracketCtx.lineNumber && m.open.charIndex === p.absOffset) ||
        (m.close.lineNumber === bracketCtx.lineNumber && m.close.charIndex === p.absOffset));
    return (
      <span
        key={`${keyPrefix}-b-${idx}`}
        data-testid={isMatched ? 'source-bracket-match' : undefined}
        data-bracket-pos={`${bracketCtx.lineNumber}:${p.absOffset}`}
        onMouseEnter={() =>
          bracketCtx.onHover({ lineNumber: bracketCtx.lineNumber, charIndex: p.absOffset })
        }
        onMouseLeave={() => bracketCtx.onHover(null)}
        className={isMatched ? 'ov-bracket-match' : undefined}
      >
        {p.ch}
      </span>
    );
  });
}

function renderSyntaxTokens(
  text: string,
  lang: SyntaxLanguage | null,
  keyPrefix: string,
  bracketCtx?: BracketRenderContext,
  showWhitespace = false,
) {
  if (!text) return text;
  if (!lang) return renderWhitespaceText(text, keyPrefix, showWhitespace);
  const tokens = tokenizeSyntaxLine(text, lang);
  const enableBrackets = Boolean(bracketCtx && BRACKET_LANGS.has(lang));
  if (!enableBrackets && tokens.length === 1 && tokens[0].kind === 'plain') {
    return renderWhitespaceText(text, keyPrefix, showWhitespace);
  }
  let offset = 0;
  return tokens.map((tok, idx) => {
    const tokStart = (bracketCtx?.baseOffset ?? 0) + offset;
    offset += tok.text.length;
    const st = syntaxTokenStyle(tok.kind);
    if (enableBrackets && bracketCtx && tok.kind === 'plain' && /[{}[\]]/.test(tok.text)) {
      return (
        <span key={`${keyPrefix}-${idx}`}>
          {renderPlainWithBrackets(
            tok.text,
            tokStart,
            `${keyPrefix}-${idx}`,
            bracketCtx,
            showWhitespace,
          )}
        </span>
      );
    }
    return st ? (
      <span key={`${keyPrefix}-${idx}`} data-syn={tok.kind} style={st}>
        {renderWhitespaceText(tok.text, `${keyPrefix}-s-${idx}`, showWhitespace)}
      </span>
    ) : (
      <span key={`${keyPrefix}-${idx}`}>
        {renderWhitespaceText(tok.text, `${keyPrefix}-p-${idx}`, showWhitespace)}
      </span>
    );
  });
}

export function TextLineViewport({
  displayRows,
  isFilterActive,
  filterSummary,
  activeHitLine,
  activeHit = null,
  focusedLineNumber,
  adaptiveCaps,
  syntaxLang,
  selectedWord,
  csvDelimiter,
  searchOpen,
  searchQuery,
  includeChips,
  caseSensitive,
  useRegex,
  highlightRules,
  expandedContexts,
  contextTotalLines = 0,
  contextIndexingComplete = false,
  contextMaxHeight = 160,
  contextMaxWidth,
  contextControlsDisabled = false,
  expandedLines,
  bookmarks,
  wrap,
  logFixedPrefix = DEFAULT_LOG_FIXED_PREFIX,
  viewportWidth = 0,
  fontSize = 14,
  showWhitespace = false,
  lineEnding,
  onFocusLine,
  onInspectLine,
  onLoadMoreLine,
  onOpenContextMenu,
  onToggleBookmark,
  onToggleStackHead,
  onToggleContext,
  onMoreContext,
  onJumpFromFilteredToSource,
  onClearAllFilters,
}: TextLineViewportProps) {
  const { t } = useTranslation('common');
  const [hoveredBracket, setHoveredBracket] = useState<BracketPosition | null>(null);
  const contextSlotsFull = Object.keys(expandedContexts).length >= CONTEXT_MAX_OPEN;

  const visibleLinesForBracket = useMemo(
    () =>
      syntaxLang && BRACKET_LANGS.has(syntaxLang)
        ? displayRows.map((r) => ({ lineNumber: r.line.line_number, text: r.line.text }))
        : [],
    [displayRows, syntaxLang],
  );

  const matchedBrackets = useMemo(() => {
    if (!hoveredBracket || visibleLinesForBracket.length === 0) return null;
    return findMatchingBracketInLines(
      visibleLinesForBracket,
      hoveredBracket.lineNumber,
      hoveredBracket.charIndex,
    );
  }, [hoveredBracket, visibleLinesForBracket]);

  const activeHighlightTerms = useMemo(
    () =>
      !searchOpen
        ? ''
        : [
            ...includeChips
              .filter((c) => c.enabled && c.term.trim().length > 0)
              .map((c) => c.term),
            ...(searchQuery.trim().length > 0 ? [searchQuery] : []),
          ],
    [searchOpen, includeChips, searchQuery],
  );
  const fixedGutter = adaptiveCaps.isLogProfile && logFixedPrefix.mode !== 'off' && viewportWidth >= 160;
  const gutterWidth = isFilterActive ? 96 : 80;
  const fixedCells = fixedGutter && !wrap
    ? Math.max(0, Math.floor((Math.min(viewportWidth * 0.48, viewportWidth - 120) - gutterWidth - 16) / (fontSize * 0.75)))
    : 0;
  const bookmarkedLines = useMemo(
    () => new Set(bookmarks.map((b) => b.lineNumber)),
    [bookmarks],
  );

  if (
    isFilterActive &&
    !filterSummary?.scanning &&
    (filterSummary?.matched_lines ?? 0) === 0 &&
    displayRows.length === 0
  ) {
    return (
      <div
        data-testid="filter-empty-state"
        className="flex flex-col items-center justify-center gap-2 py-12 font-sans text-xs text-[var(--ov-muted)]"
      >
        <span>{t(filterSummary?.partial ? 'text_viewer.filter_long_line_partial' : 'text_viewer.filter_no_matches')}</span>
        <button
          type="button"
          data-testid="filter-empty-clear-btn"
          onClick={onClearAllFilters}
          className="ov-btn-ghost border border-[var(--ov-border)] px-3 text-[var(--ov-fg)]"
        >
          {t('text_viewer.filter_clear_all')}
        </button>
      </div>
    );
  }

  return (
    <>
      {displayRows.map((row) => {
        const { line } = row;
        const expandedLine = expandedLines?.[line.line_number];
        const activeTarget =
          activeHit && activeHit.lineNumber === line.line_number
            ? expandedLine?.highlightRange
              ? { range: expandedLine.highlightRange }
              : { occurrenceIndex: activeHit.occurrenceIndex }
            : null;
        return (
          <TextLineRow
            key={line.line_number}
            row={row}
            isFilterActive={isFilterActive}
            isHit={!isFilterActive && activeHitLine === line.line_number}
            isFocused={focusedLineNumber === line.line_number}
            showLogRowTinting={adaptiveCaps.showLogRowTinting}
            syntaxLang={syntaxLang}
            selectedWord={selectedWord}
            csvDelimiter={csvDelimiter}
            activeHighlightTerms={activeHighlightTerms}
            caseSensitive={caseSensitive}
            useRegex={useRegex}
            highlightRules={highlightRules}
            activeTarget={activeTarget}
            expandedLine={expandedLine}
            expandedCtx={isFilterActive ? expandedContexts[line.line_number] : undefined}
            contextSlotsFull={contextSlotsFull}
            contextTotalLines={contextTotalLines}
            contextIndexingComplete={contextIndexingComplete}
            contextMaxHeight={contextMaxHeight}
            contextMaxWidth={contextMaxWidth}
            contextControlsDisabled={contextControlsDisabled}
            isBookmarked={bookmarkedLines.has(line.line_number)}
            wrap={wrap}
            fixedGutter={fixedGutter}
            fixedCells={fixedCells}
            logFixedPrefix={logFixedPrefix}
            showWhitespace={showWhitespace}
            lineEnding={lineEnding}
            matchedBrackets={matchedBrackets}
            onHoverBracket={setHoveredBracket}
            onFocusLine={onFocusLine}
            onInspectLine={onInspectLine}
            onLoadMoreLine={onLoadMoreLine}
            onOpenContextMenu={onOpenContextMenu}
            onToggleBookmark={onToggleBookmark}
            onToggleStackHead={onToggleStackHead}
            onToggleContext={onToggleContext}
            onMoreContext={onMoreContext}
            onJumpFromFilteredToSource={onJumpFromFilteredToSource}
          />
        );
      })}
    </>
  );
}

interface TextLineRowProps {
  row: FoldableLineRow;
  isFilterActive: boolean;
  isHit: boolean;
  isFocused: boolean;
  showLogRowTinting: boolean;
  syntaxLang: SyntaxLanguage | null;
  selectedWord?: string;
  csvDelimiter?: CsvDelimiter;
  activeHighlightTerms: string | string[];
  caseSensitive: boolean;
  useRegex: boolean;
  highlightRules: HighlightRule[];
  activeTarget: { range: [number, number] } | { occurrenceIndex: number } | null;
  expandedLine?: {
    text: string;
    truncated: boolean;
    nextColStart: number;
    capped?: boolean;
    clippedStart?: boolean;
    byteOffset?: number;
    highlightRange?: [number, number] | null;
    fromSearchReveal?: boolean;
  };
  expandedCtx?: ExpandedContext;
  contextSlotsFull: boolean;
  contextTotalLines: number;
  contextIndexingComplete: boolean;
  contextMaxHeight: number;
  contextMaxWidth?: number;
  contextControlsDisabled: boolean;
  isBookmarked: boolean;
  wrap: boolean;
  fixedGutter: boolean;
  fixedCells: number;
  logFixedPrefix: LogFixedPrefix;
  showWhitespace: boolean;
  lineEnding?: TextLineEnding;
  matchedBrackets: BracketPairMatch | null;
  onHoverBracket: (pos: BracketPosition | null) => void;
  onFocusLine: (line: TextLineSlice) => void;
  onInspectLine: (line: TextLineSlice) => void;
  onLoadMoreLine?: (line: TextLineSlice) => void;
  onOpenContextMenu: (payload: TextLineContextMenuPayload) => void;
  onToggleBookmark?: (line: TextLineSlice) => void;
  onToggleStackHead: (headLine: number, currentlyCollapsed: boolean) => void;
  onToggleContext: (lineNum: number) => void;
  onMoreContext?: (lineNum: number) => void;
  onJumpFromFilteredToSource: (lineNum: number) => void;
}

/**
 * One rendered log line, memoized (LOG-10): with the window cache the line
 * objects keep identity across scroll steps, so rows that stay on screen
 * skip level detection, highlight segmentation and syntax tokenizing.
 * Every visual input is a prop, so highlight/bookmark/focus/selection
 * changes still re-render exactly the affected rows. `row` identity is
 * compared by its fields because grouping rebuilds row wrappers per slice.
 */
const TextLineRow = memo(
  function TextLineRow({
    row,
    isFilterActive,
    isHit,
    isFocused,
    showLogRowTinting,
    syntaxLang,
    selectedWord,
    csvDelimiter,
    activeHighlightTerms,
    caseSensitive,
    useRegex,
    highlightRules,
    activeTarget,
    expandedLine,
    expandedCtx,
    contextSlotsFull,
    contextTotalLines,
    contextIndexingComplete,
    contextMaxHeight,
    contextMaxWidth,
    contextControlsDisabled,
    isBookmarked,
    wrap,
    fixedGutter,
    fixedCells,
    logFixedPrefix,
    showWhitespace,
    lineEnding,
    matchedBrackets,
    onHoverBracket,
    onFocusLine,
    onInspectLine,
    onLoadMoreLine,
    onOpenContextMenu,
    onToggleBookmark,
    onToggleStackHead,
    onToggleContext,
    onMoreContext,
    onJumpFromFilteredToSource,
  }: TextLineRowProps) {
    const { t, i18n } = useTranslation('common');
    const { line } = row;
    const contextLastLine = expandedCtx?.lines.at(-1)?.line_number;
    const contextAtEnd = contextIndexingComplete && contextLastLine !== undefined && contextLastLine + 1 >= contextTotalLines;
    const contextAtLimit = (expandedCtx?.lines.length ?? 0) >= CONTEXT_MAX_LINES;
    const contextOpenBlocked = !expandedCtx && (contextControlsDisabled || contextSlotsFull);
    const contextToggleLabel = expandedCtx ? t('text_viewer.collapse_context')
      : contextSlotsFull ? t('text_viewer.context_open_limit', { count: CONTEXT_MAX_OPEN }) : t('text_viewer.expand_context');
    const level = showLogRowTinting ? detectUiLogLevel(line.text) : null;
    const diffKind =
      syntaxLang === 'diff'
        ? line.text.startsWith('@@') || line.text.startsWith('diff --git ')
          ? 'header'
          : line.text.startsWith('+') && !line.text.startsWith('+++ ')
            ? 'add'
            : line.text.startsWith('-') && !line.text.startsWith('--- ')
              ? 'del'
              : null
        : null;
    const rowBg = isHit
      ? 'bg-[var(--ov-accent-soft)]'
      : diffKind === 'add'
        ? 'bg-emerald-500/10'
        : diffKind === 'del'
          ? 'bg-rose-500/10'
          : diffKind === 'header'
            ? 'bg-[var(--ov-surface)] font-medium'
            : level === 'error'
              ? 'bg-[var(--ov-log-error-bg)]'
              : level === 'warn'
                ? 'bg-[var(--ov-log-warn-bg)]'
                : isFocused
                  ? 'bg-[var(--ov-accent-soft)]'
                  : 'hover:bg-[var(--ov-surface)]';
    const focusRing = isFocused ? 'ring-1 ring-inset ring-[var(--ov-fg)]/35' : '';
    const textTone =
      level === 'error'
        ? 'text-[var(--ov-log-error)]'
        : level === 'warn'
          ? 'text-[var(--ov-log-warn)]'
          : level === 'info'
            ? 'text-[var(--ov-fg)]'
            : level === 'debug'
              ? 'text-[var(--ov-log-debug)]'
              : '';
    const gutterAccent =
      level === 'error'
        ? 'border-s-2 border-s-[var(--ov-log-error)]'
        : level === 'warn'
          ? 'border-s-2 border-s-[var(--ov-log-warn)]'
          : level === 'info'
            ? 'border-s-2 border-s-[var(--ov-log-info)]'
            : level === 'debug'
              ? 'border-s-2 border-s-[var(--ov-log-debug)]'
              : '';
    const effectiveText = expandedLine ? expandedLine.text : line.text;
    const effectiveTruncated = expandedLine ? expandedLine.truncated : line.truncated;
    const clippedStart = expandedLine?.clippedStart ?? line.clipped_start;
    const segments = highlightTextSegmentsMulti(
      effectiveText,
      activeHighlightTerms,
      caseSensitive,
      useRegex,
      highlightRules,
      activeTarget,
    );

    const bodyPrefixEnd = !wrap && fixedGutter && !csvDelimiter
      ? fixedPrefixEnd(effectiveText, logFixedPrefix, fixedCells, Boolean(clippedStart), effectiveTruncated, segments)
      : 0;
    const parts = bodyPrefixEnd > 0
      ? splitPrefixSegments(segments ?? [{ text: effectiveText, kind: 'none' }], bodyPrefixEnd)
      : null;
    // The fixed segments are real source nodes, not overlays or generated
    // metadata. Fill short rows to the same scrolling layer width so their
    // sticky prefix remains within the containing block at the far right.
    const fixedTint = isHit || isFocused ? 'var(--ov-accent-soft)'
      : level === 'error' ? 'var(--ov-log-error-bg)'
      : level === 'warn' ? 'var(--ov-log-warn-bg)' : null;
    const fixedBackground = {
      backgroundColor: 'var(--ov-bg)',
      ...(fixedTint ? { backgroundImage: `linear-gradient(${fixedTint}, ${fixedTint})` } : {}),
    };
    // Keep the level border and source padding inside their sticky boxes.
    // Otherwise the first horizontal pixels scroll those spacers away.
    const gutterStyle = fixedGutter ? {
      ...fixedBackground,
      position: 'sticky' as const,
      insetInlineStart: 0,
      zIndex: 3,
    } : undefined;
    const bodyPrefixStyle = {
      ...fixedBackground,
      position: 'sticky' as const,
      // The gutter owns the full width before the real source prefix.
      insetInlineStart: isFilterActive ? '6rem' : '5rem',
      zIndex: 2,
    };
    const renderSegments = (parts: MultiHighlightSegment[]) => parts.map((seg, idx) =>
                  seg.kind === 'search' ? (
                    <mark
                      key={idx}
                      data-search-hit-idx={seg.searchIndex}
                      data-active-hit={seg.active ? 'true' : undefined}
                      style={
                        seg.active
                          ? {
                              backgroundColor: 'var(--ov-hl-0-bg)',
                              color: 'var(--ov-hl-0-fg)',
                              outline: '1.5px solid var(--ov-log-info)',
                            }
                          : { backgroundColor: 'var(--ov-hit-bg)' }
                      }
                      className="rounded-xs text-inherit"
                    >
                      {renderWhitespaceText(seg.text, `m-${idx}`, showWhitespace)}
                    </mark>
                  ) : seg.kind === 'rule' && seg.slot !== undefined ? (
                    <mark
                      key={idx}
                      data-highlight-slot={seg.slot}
                      style={{
                        backgroundColor: `var(--ov-hl-${seg.slot}-bg)`,
                        color: `var(--ov-hl-${seg.slot}-fg)`,
                      }}
                      className="rounded-xs px-0.5"
                    >
                      {renderWhitespaceText(seg.text, `r-${idx}`, showWhitespace)}
                    </mark>
                  ) : (
                    <span key={idx}>
                      {renderWithWordOccurrences(
                        seg.text,
                        selectedWord,
                        syntaxLang,
                        `s-${idx}`,
                        undefined,
                        showWhitespace,
                      )}
                    </span>
                  ),
                );

    return (
      <div key={line.line_number} className="flex flex-col">
        <div
          data-testid={`log-line-${line.line_number}`}
          data-source-byte={expandedLine?.byteOffset ?? line.byte_offset}
          onClick={() => onFocusLine(line)}
          onDoubleClick={() => {
            if (row.isStackHead && row.collapsed) {
              onToggleStackHead(line.line_number, true);
              return;
            }
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            onFocusLine(line);
            const selection = window.getSelection();
            const viewport = e.currentTarget.closest('[data-testid="text-virtual-scroller"]');
            const inRow = !selection?.rangeCount || (selection.getRangeAt(0).intersectsNode(e.currentTarget) &&
              (!viewport || (viewport.contains(selection.anchorNode) && viewport.contains(selection.focusNode))));
            const sel = inRow ? selection?.toString() ?? '' : '';
            onOpenContextMenu({
              x: e.clientX,
              y: e.clientY,
              selectedText: sel,
              line: { ...line, text: effectiveText, truncated: effectiveTruncated, clipped_start: clippedStart },
            });
          }}
          className={`group flex items-stretch ${fixedGutter ? '' : gutterAccent} ${rowBg} ${focusRing}`}
        >
          {isFilterActive ? (
            <div data-log-fixed-gutter={fixedGutter ? true : undefined} style={gutterStyle}
              className={`flex w-24 shrink-0 select-none items-center justify-end gap-1 border-e border-e-[var(--ov-border-subtle)] pe-1.5 ${fixedGutter ? gutterAccent : ''}`}>
              <button
                type="button"
                data-testid={`bookmark-toggle-${line.line_number}`}
                disabled={!onToggleBookmark}
                title={t('text_viewer.bookmark_toggle_line')}
                aria-label={t('text_viewer.bookmark_toggle_line')}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleBookmark?.(line);
                }}
                className={`rounded px-0.5 text-[10px] transition-opacity ${
                  isBookmarked
                    ? 'text-[var(--ov-log-warn)] opacity-100'
                    : 'text-[var(--ov-muted)] opacity-0 hover:opacity-100 focus-visible:opacity-100 group-focus-within:opacity-75 group-hover:opacity-75'
                }`}
              >
                {isBookmarked ? '★' : '☆'}
              </button>
              {row.isStackHead && (
                <button
                  type="button"
                  data-testid={`stack-fold-toggle-${line.line_number}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleStackHead(line.line_number, row.collapsed);
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                  className="rounded px-1 font-mono text-[10px] text-[var(--ov-muted)] hover:bg-[var(--ov-accent-soft)] hover:text-[var(--ov-fg)]"
                >
                  {row.collapsed ? `+${row.hiddenStackLines}` : '▾'}
                </button>
              )}
              <button
                type="button"
                data-testid={`context-toggle-${line.line_number}`}
                title={contextToggleLabel}
                aria-label={contextToggleLabel}
                aria-expanded={!!expandedCtx}
                disabled={contextOpenBlocked}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleContext(line.line_number);
                }}
                className="rounded px-1 text-[10px] text-[var(--ov-muted)] hover:bg-[var(--ov-accent-soft)] hover:text-[var(--ov-fg)]"
              >
                {expandedCtx ? '−' : '±'}
              </button>
              <button
                type="button"
                data-testid={`jump-source-${line.line_number}`}
                title={t('text_viewer.jump_to_line', { line: line.line_number + 1 })}
                onClick={(e) => {
                  e.stopPropagation();
                  onJumpFromFilteredToSource(line.line_number);
                }}
                className="ov-num text-end text-xs text-[var(--ov-muted)] hover:text-[var(--ov-fg)] hover:underline"
              >
                {line.line_number + 1}
              </button>
            </div>
          ) : (
            <div data-log-fixed-gutter={fixedGutter ? true : undefined} style={gutterStyle}
              className={`flex w-20 shrink-0 select-none items-center justify-end gap-0.5 border-e border-e-[var(--ov-border-subtle)] bg-transparent pe-2 ${fixedGutter ? gutterAccent : ''}`}>
              <button
                type="button"
                disabled={!onToggleBookmark}
                data-testid={`bookmark-toggle-${line.line_number}`}
                title={t('text_viewer.bookmark_toggle_line')}
                aria-label={t('text_viewer.bookmark_toggle_line')}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleBookmark?.(line);
                }}
                className={`rounded px-0.5 text-[10px] transition-opacity ${
                  isBookmarked
                    ? 'text-[var(--ov-log-warn)] opacity-100'
                    : 'text-[var(--ov-muted)] opacity-0 hover:opacity-100 focus-visible:opacity-100 group-focus-within:opacity-75 group-hover:opacity-75'
                }`}
              >
                {isBookmarked ? '★' : '☆'}
              </button>
              {row.isStackHead && (
                <button
                  type="button"
                  data-testid={`stack-fold-toggle-${line.line_number}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleStackHead(line.line_number, row.collapsed);
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                  className="rounded px-1 font-mono text-[10px] text-[var(--ov-muted)] hover:bg-[var(--ov-accent-soft)] hover:text-[var(--ov-fg)]"
                >
                  {row.collapsed ? `+${row.hiddenStackLines}` : '▾'}
                </button>
              )}
              <span data-source-number className="ov-num text-end text-xs text-[var(--ov-muted)]/60">
                {line.line_number + 1}
              </span>
            </div>
          )}
          <span
            className={`pe-4 ${parts ? '' : 'ps-3'} ${textTone} ${
              wrap ? 'min-w-0 flex-1 whitespace-pre-wrap break-all' : fixedGutter ? 'grow min-w-0 whitespace-pre' : 'whitespace-pre'
            }`}
          >
            {clippedStart && (
              <span
                data-testid={`line-clipped-start-${line.line_number}`}
                className="me-1 select-none font-mono text-[11px] text-[var(--ov-muted)]"
              >
                …
              </span>
            )}
            <span
              key={`${isFilterActive}:${clippedStart ? 'fragment' : 'prefix'}`}
              data-source-content={line.line_number}
              data-clipped-start={clippedStart || undefined}
              data-truncated={effectiveTruncated || undefined}
              data-gap-after={row.collapsed || !!expandedCtx || undefined}
            >
              {parts ? (
                <>
                  <span data-log-fixed-prefix={true} className="inline-block ps-3 border-e border-[var(--ov-border)]"
                    style={bodyPrefixStyle}>
                    {renderSegments(parts.prefix)}
                  </span>
                  {renderSegments(parts.suffix)}
                </>
              ) : segments
              ? renderSegments(segments)
              : csvDelimiter
                ? renderRainbowCsvLine(
                    effectiveText,
                    csvDelimiter,
                    `csv-${line.line_number}`,
                    showWhitespace,
                  )
                : (() => {
                    const showGuides =
                      syntaxLang !== null &&
                      syntaxLang !== 'markdown' &&
                      syntaxLang !== 'diff' &&
                      syntaxLang !== 'ignore';
                    const guided = showGuides
                      ? renderIndentGuidesPrefix(
                          effectiveText,
                          `l-${line.line_number}`,
                          showWhitespace,
                        )
                      : null;
                    const bracketCtx: BracketRenderContext | undefined =
                      syntaxLang && BRACKET_LANGS.has(syntaxLang)
                        ? {
                            lineNumber: line.line_number,
                            baseOffset: 0,
                            matched: matchedBrackets,
                            onHover: onHoverBracket,
                          }
                        : undefined;
                    if (guided) {
                      return (
                        <>
                          {guided.leadNode}
                          {renderWithWordOccurrences(
                            guided.rest,
                            selectedWord,
                            syntaxLang,
                            `l-${line.line_number}`,
                            bracketCtx
                              ? { ...bracketCtx, baseOffset: guided.leadLen }
                              : undefined,
                            showWhitespace,
                          )}
                        </>
                      );
                    }
                    return renderWithWordOccurrences(
                      effectiveText,
                      selectedWord,
                      syntaxLang,
                      `l-${line.line_number}`,
                      bracketCtx,
                      showWhitespace,
                    );
                  })()}
            </span>
            {showWhitespace && !effectiveTruncated && lineEndingBadgeLabel(lineEnding) && (
              <span
                aria-hidden="true"
                data-testid="ws-eol-marker"
                className="ov-ws-eol font-mono"
              >
                {lineEndingBadgeLabel(lineEnding)}
              </span>
            )}
            {effectiveTruncated && (
              <>
                <button
                  type="button"
                  data-testid={`line-truncated-ellipsis-${line.line_number}`}
                  title={t('text_viewer.line_truncated', {
                    bytes: new Intl.NumberFormat(i18n.language).format(line.total_line_bytes),
                    col: 1,
                  })}
                  onClick={(e) => {
                    e.stopPropagation();
                    onInspectLine(line);
                  }}
                  className="ms-1 inline-block cursor-pointer rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-1.5 font-mono text-[10px] text-[var(--ov-muted)] hover:border-[var(--ov-border)] hover:text-[var(--ov-fg)]"
                >
                  … {t('text_viewer.line_truncated_badge')}
                </button>
                {expandedLine?.capped ? (
                  <span
                    data-testid={`line-col-cap-${line.line_number}`}
                    className="ms-1 inline-block rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-1.5 font-mono text-[10px] text-[var(--ov-log-warn)]"
                  >
                    {t('text_viewer.line_col_cap_hint')}
                  </span>
                ) : (
                  onLoadMoreLine &&
                  !clippedStart && (
                    <button
                      type="button"
                      data-testid={`line-load-more-${line.line_number}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onLoadMoreLine(line);
                      }}
                      className="ms-1 inline-block cursor-pointer rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-1.5 font-mono text-[10px] text-[var(--ov-muted)] hover:border-[var(--ov-border)] hover:text-[var(--ov-fg)]"
                    >
                      {t('text_viewer.load_more_line')}
                    </button>
                  )
                )}
              </>
            )}
            {row.collapsed && row.hiddenStackLines > 0 && (
              <button
                type="button"
                data-testid={`stack-folded-badge-${line.line_number}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleStackHead(line.line_number, true);
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onToggleStackHead(line.line_number, true);
                }}
                className="ms-2 inline-block cursor-pointer rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 py-0 font-mono text-[10px] text-[var(--ov-muted)] hover:bg-[var(--ov-accent-soft)] hover:text-[var(--ov-fg)]"
              >
                {t('text_viewer.stack_folded_count', { count: row.hiddenStackLines })}
              </button>
            )}
          </span>
        </div>

        {expandedCtx && (
          <div
            data-testid={`context-drawer-${line.line_number}`}
            aria-busy={expandedCtx.status === 'loading'}
            className="border-y border-[var(--ov-border)] bg-[var(--ov-surface)] py-1 text-xs"
          >
            {expandedCtx.lines.length > 0 && (
              <div
                data-context-scroll=""
                data-testid={`context-rows-${line.line_number}`}
                tabIndex={0}
                className="overflow-auto outline-none overscroll-y-contain"
                style={{ maxBlockSize: contextMaxHeight }}
                onKeyDown={(e) => {
                  if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey &&
                    ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) {
                    e.stopPropagation();
                  }
                }}
              >
                {expandedCtx.lines.map((ctxLine) => {
                  const contextEnd = !wrap && fixedGutter
                    ? fixedPrefixEnd(ctxLine.text, logFixedPrefix, fixedCells, Boolean(ctxLine.clipped_start), ctxLine.truncated)
                    : 0;
                  return (
                    <div
                      key={ctxLine.line_number}
                      data-context-line={ctxLine.line_number}
                      className={`flex items-stretch ${ctxLine.line_number === line.line_number
                        ? 'bg-[var(--ov-accent-soft)] font-medium' : ''}`}
                    >
                      <span data-log-fixed-gutter={fixedGutter ? true : undefined}
                        style={gutterStyle}
                        className={`ov-num inline-block ${fixedGutter ? 'w-24' : 'w-20'} shrink-0 select-none border-e border-[var(--ov-border-subtle)] pe-2 text-end text-[11px] text-[var(--ov-muted)]`}>
                        {ctxLine.line_number + 1}
                      </span>
                      <span className={`pe-4 ${contextEnd > 0 ? '' : 'ps-3'} ${wrap ? 'min-w-0 flex-1 whitespace-pre-wrap break-all'
                        : fixedGutter ? 'grow min-w-0 whitespace-pre' : 'whitespace-pre'}`}>
                        <span data-log-copy-content={true}>
                          {contextEnd > 0 ? <>
                            <span data-log-fixed-prefix={true} className="inline-block ps-3 border-e border-[var(--ov-border)]" style={bodyPrefixStyle}>{ctxLine.text.slice(0, contextEnd)}</span>
                            {ctxLine.text.slice(contextEnd)}
                          </> : ctxLine.text}
                        </span>
                        {ctxLine.truncated && (
                          <span className="ms-1 select-none text-[var(--ov-muted)]">
                            … {t('text_viewer.line_truncated_badge')}
                          </span>
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="sticky start-0 flex flex-wrap justify-start gap-2 px-3 pt-1"
              style={{ maxInlineSize: contextMaxWidth }}>
              {expandedCtx.status === 'loading' ? (
                <span role="status" className="text-[var(--ov-muted)]">{t('text_viewer.context_loading')}</span>
              ) : contextAtEnd ? (
                <span role="status" data-testid={`context-end-${line.line_number}`} className="text-[var(--ov-muted)]">{t('text_viewer.context_end')}</span>
              ) : contextAtLimit ? (
                <>
                  <span className="text-[var(--ov-muted)]">{t('text_viewer.context_line_limit', { count: CONTEXT_MAX_LINES })}</span>
                  <button type="button" disabled={contextControlsDisabled} className="ov-btn-ghost text-[11px]"
                    onClick={() => onJumpFromFilteredToSource(contextLastLine! + 1)}>
                    {t('text_viewer.context_continue_source')}
                  </button>
                </>
              ) : (
                <>
                  {(expandedCtx.status === 'error' || expandedCtx.status === 'busy') && (
                    <span role="alert" className="text-[var(--ov-log-warn)]">{t(expandedCtx.status === 'busy' ? 'text_viewer.context_busy' : 'text_viewer.context_failed')}</span>
                  )}
                  <button
                    type="button"
                    data-testid={`context-more-${line.line_number}`}
                    disabled={contextControlsDisabled || !onMoreContext}
                    onClick={() => onMoreContext?.(line.line_number)}
                    className="ov-btn-ghost text-[11px]"
                  >
                    {t(expandedCtx.status === 'ready' ? 'text_viewer.expand_more_context' : 'text_viewer.context_retry')}
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    );
  },
  (prev, next) =>
    prev.row.line === next.row.line &&
    prev.row.isStackHead === next.row.isStackHead &&
    prev.row.collapsed === next.row.collapsed &&
    prev.row.hiddenStackLines === next.row.hiddenStackLines &&
    prev.isFilterActive === next.isFilterActive &&
    prev.isHit === next.isHit &&
    prev.isFocused === next.isFocused &&
    prev.showLogRowTinting === next.showLogRowTinting &&
    prev.syntaxLang === next.syntaxLang &&
    prev.selectedWord === next.selectedWord &&
    prev.csvDelimiter === next.csvDelimiter &&
    prev.activeHighlightTerms === next.activeHighlightTerms &&
    prev.caseSensitive === next.caseSensitive &&
    prev.useRegex === next.useRegex &&
    prev.highlightRules === next.highlightRules &&
    prev.activeTarget === next.activeTarget &&
    prev.expandedLine === next.expandedLine &&
    prev.expandedCtx === next.expandedCtx &&
    (!next.isFilterActive || (
      prev.contextSlotsFull === next.contextSlotsFull &&
      prev.contextControlsDisabled === next.contextControlsDisabled &&
      (!next.expandedCtx || (
        prev.contextTotalLines === next.contextTotalLines &&
        prev.contextIndexingComplete === next.contextIndexingComplete &&
        prev.contextMaxHeight === next.contextMaxHeight &&
        prev.contextMaxWidth === next.contextMaxWidth
      ))
    )) &&
    prev.isBookmarked === next.isBookmarked &&
    prev.wrap === next.wrap &&
    prev.fixedGutter === next.fixedGutter &&
    prev.fixedCells === next.fixedCells &&
    prev.logFixedPrefix === next.logFixedPrefix &&
    prev.showWhitespace === next.showWhitespace &&
    prev.lineEnding === next.lineEnding &&
    prev.matchedBrackets === next.matchedBrackets &&
    prev.onHoverBracket === next.onHoverBracket &&
    prev.onFocusLine === next.onFocusLine &&
    prev.onInspectLine === next.onInspectLine &&
    prev.onLoadMoreLine === next.onLoadMoreLine &&
    prev.onOpenContextMenu === next.onOpenContextMenu &&
    prev.onToggleBookmark === next.onToggleBookmark &&
    prev.onToggleStackHead === next.onToggleStackHead &&
    prev.onToggleContext === next.onToggleContext &&
    prev.onMoreContext === next.onMoreContext &&
    prev.onJumpFromFilteredToSource === next.onJumpFromFilteredToSource,
);
