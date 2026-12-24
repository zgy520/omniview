import type { LogFixedPrefix } from '../../../types/text';
import { splitTimestampPrefix, type MultiHighlightSegment } from './logHighlight';

export const DEFAULT_LOG_FIXED_PREFIX: LogFixedPrefix = { mode: 'off', field: 'service' };
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const MAX_PREFIX = 512;
const LEVEL_WORD = 'FATAL|CRITICAL|CRIT|PANIC|ERROR|ERR|WARN|WARNING|INFO|NOTICE|DEBUG|TRACE';
const LEVEL = new RegExp(`^\\s*(?:\\[(?:${LEVEL_WORD})\\]|(?:${LEVEL_WORD})|(?:level|severity|lvl)=(?:${LEVEL_WORD}))(?=\\s|:|$):?`, 'i');
const FIELD = /^\s+([A-Za-z_][A-Za-z0-9_.-]*)=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"']+)(?=\s|$)/;

/** Validate view state without trusting persisted values as CSS or a regular expression. */
export function parseLogFixedPrefix(value: unknown): LogFixedPrefix {
  if (!value || typeof value !== 'object') return DEFAULT_LOG_FIXED_PREFIX;
  const { mode, field } = value as Record<string, unknown>;
  if (mode !== 'off' && mode !== 'line' && mode !== 'time' && mode !== 'level' && mode !== 'field') {
    return DEFAULT_LOG_FIXED_PREFIX;
  }
  return { mode, field: typeof field === 'string' ? field.slice(0, 64) : DEFAULT_LOG_FIXED_PREFIX.field };
}

function estimatedCells(text: string): number {
  let count = 0;
  for (const ch of text) {
    count += ch === '\t' ? 8 : ch.codePointAt(0)! > 127 ? 2 : 1;
  }
  return count;
}

function crossesHighlight(segments: MultiHighlightSegment[] | null, end: number): boolean {
  let offset = 0;
  for (const seg of segments ?? []) {
    const next = offset + seg.text.length;
    if (offset < end && end < next) return seg.kind !== 'none';
    if (offset >= end) break;
    offset = next;
  }
  return false;
}

/**
 * Locate a continuous, exact prefix, never generated metadata. Only inspect
 * the head of a rendered row; a clipped head, unknown timestamp, incomplete
 * token or absent field always degrades to a smaller fixed prefix.
 * Width is a conservative monospace bound (incl. tabs / wide characters).
 */
export function fixedPrefixEnd(
  text: string,
  options: LogFixedPrefix,
  maxCells: number,
  clippedStart: boolean,
  truncated: boolean,
  segments: MultiHighlightSegment[] | null = null,
): number {
  if (clippedStart || maxCells <= 0 || options.mode === 'off' || options.mode === 'line') return 0;
  const head = text.slice(0, MAX_PREFIX);
  const incompleteHead = truncated || head.length < text.length;
  const { timestamp } = splitTimestampPrefix(head);
  if (!timestamp || (timestamp.startsWith('[') && !timestamp.endsWith(']')) || (head.length === timestamp.length && incompleteHead) ||
      (head[timestamp.length] && !/[\s\[]/.test(head[timestamp.length]))) return 0;
  const timeEnd = timestamp.length;
  const candidates = [timeEnd];
  const complete = (end: number) => end < head.length || !incompleteHead;

  if (options.mode === 'level' || options.mode === 'field') {
    const level = LEVEL.exec(head.slice(timeEnd));
    // Do not interpret bracket-shaped or partial free text as a level.
    const levelEnd = level && complete(timeEnd + level[0].length) ? timeEnd + level[0].length : timeEnd;
    if (levelEnd > timeEnd) candidates.push(levelEnd);
    if (options.mode === 'field' && FIELD_RE.test(options.field)) {
      let end = levelEnd;
      // Walk only adjacent key=value tokens; never jump over free message text.
      for (let i = 0; i < 32 && end < head.length; i++) {
        const match = FIELD.exec(head.slice(end));
        if (!match || !complete(end + match[0].length)) break;
        end += match[0].length;
        if (match[1] === options.field) {
          candidates.push(end);
          break;
        }
      }
    }
  }

  // An indivisible hit spanning the boundary remains one DOM mark and keeps
  // its search index. Fall back farther left instead of duplicating/splitting it.
  return candidates.reverse().find((end) =>
    estimatedCells(head.slice(0, end)) <= maxCells && !crossesHighlight(segments, end)) ?? 0;
}

export function splitPrefixSegments(segments: MultiHighlightSegment[], end: number) {
  const prefix: MultiHighlightSegment[] = [];
  const suffix: MultiHighlightSegment[] = [];
  let offset = 0;
  for (const seg of segments) {
    const next = offset + seg.text.length;
    if (next <= end) prefix.push(seg);
    else if (offset >= end) suffix.push(seg);
    else {
      // fixedPrefixEnd already excludes boundaries inside marks.
      prefix.push({ ...seg, text: seg.text.slice(0, end - offset) });
      suffix.push({ ...seg, text: seg.text.slice(end - offset) });
    }
    offset = next;
  }
  return { prefix, suffix };
}

/** Pure source-only copy for a selection in fixed log rows. Sticky layout
 * never synthesizes a second copy of any prefix. Range text across the split
 * uses the exact original UTF-16 offsets (not visual columns). */
export function readFixedLogCopy(root: HTMLElement): string | null {
  const selection = root.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const pieces: string[] = [];
  for (const row of root.querySelectorAll<HTMLElement>('[data-source-content], [data-log-copy-content]')) {
    if (!range.intersectsNode(row)) continue;
    const clipped = root.ownerDocument.createRange();
    clipped.selectNodeContents(row);
    if (range.compareBoundaryPoints(Range.START_TO_START, clipped) > 0) {
      clipped.setStart(range.startContainer, range.startOffset);
    }
    if (range.compareBoundaryPoints(Range.END_TO_END, clipped) < 0) {
      clipped.setEnd(range.endContainer, range.endOffset);
    }
    pieces.push(clipped.toString());
  }
  return pieces.length ? pieces.join('\n') : null;
}
