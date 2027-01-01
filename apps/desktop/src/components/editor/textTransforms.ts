import { EditorSelection, type EditorState, type Text } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

export interface EditorSelectionStats {
  hasSelection: boolean;
  chars: number;
  /** `null` when selection exceeds the fast-count threshold so huge selections never block UI. */
  words: number | null;
  lines: number;
  cursorCount: number;
}

const MAX_WORD_SCAN_CHARS = 500_000;
// Counts each CJK ideograph / Kana / Hangul syllable as 1 word, and contiguous Latin/numeric tokens as 1 word.
const WORD_TOKEN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[\p{L}\p{N}]+(?:['’_-][\p{L}\p{N}]+)*/gu;

function countWordsInSlice(text: string): number {
  let count = 0;
  WORD_TOKEN_RE.lastIndex = 0;
  while (WORD_TOKEN_RE.exec(text) !== null) {
    count += 1;
  }
  return count;
}

/**
 * Computes live selection statistics (characters, words, spanned lines, cursor count)
 * with a strict scan budget so selecting megabytes of text never stalls input frames.
 */
export function computeSelectionStats(state: EditorState): EditorSelectionStats {
  const ranges = state.selection.ranges;
  const cursorCount = ranges.length;
  let chars = 0;
  let lines = 0;
  let hasSelection = false;
  let lastCountedEndLine = -1;

  for (const r of ranges) {
    if (r.empty) continue;
    hasSelection = true;
    chars += r.to - r.from;
    const startLine = state.doc.lineAt(r.from).number;
    // Exclude trailing line when selection stops cleanly at column 0 of the next line.
    const effectiveTo = r.to > r.from && state.doc.lineAt(r.to).from === r.to ? r.to - 1 : r.to;
    const endLine = state.doc.lineAt(effectiveTo).number;
    const overlapStart = Math.max(startLine, lastCountedEndLine + 1);
    if (endLine >= overlapStart) {
      lines += endLine - overlapStart + 1;
      lastCountedEndLine = endLine;
    }
  }

  if (!hasSelection) {
    return { hasSelection: false, chars: 0, words: 0, lines: 0, cursorCount };
  }

  let words: number | null = 0;
  if (chars <= MAX_WORD_SCAN_CHARS) {
    let totalWords = 0;
    for (const r of ranges) {
      if (r.empty) continue;
      totalWords += countWordsInSlice(state.doc.sliceString(r.from, r.to));
    }
    words = totalWords;
  } else {
    words = null;
  }

  return { hasSelection, chars, words, lines, cursorCount };
}

interface LineBlockSpan {
  from: number;
  to: number;
  lines: string[];
}

/**
 * Resolves the target line block: selected lines when there is a non-empty main selection,
 * or the entire document when selection is empty.
 */
function resolveTargetLineBlock(doc: Text, state: EditorState): LineBlockSpan {
  const main = state.selection.main;
  if (main.empty) {
    const lines: string[] = [];
    for (let n = 1; n <= doc.lines; n += 1) {
      lines.push(doc.line(n).text);
    }
    return { from: 0, to: doc.length, lines };
  }
  const startLine = doc.lineAt(main.from);
  const effectiveTo =
    main.to > main.from && doc.lineAt(main.to).from === main.to ? main.to - 1 : main.to;
  const endLine = doc.lineAt(effectiveTo);
  const lines: string[] = [];
  for (let n = startLine.number; n <= endLine.number; n += 1) {
    lines.push(doc.line(n).text);
  }
  return { from: startLine.from, to: endLine.to, lines };
}

function applyLineBlockTransform(
  view: EditorView,
  transform: (lines: string[]) => string[],
): boolean {
  const { state } = view;
  const span = resolveTargetLineBlock(state.doc, state);
  const nextLines = transform(span.lines);
  const nextText = nextLines.join('\n');
  const prevText = state.doc.sliceString(span.from, span.to);
  if (nextText === prevText) return false;
  const hasSelection = !state.selection.main.empty;
  view.dispatch({
    changes: { from: span.from, to: span.to, insert: nextText },
    selection: hasSelection
      ? EditorSelection.range(span.from, span.from + nextText.length)
      : EditorSelection.cursor(Math.min(state.selection.main.head, span.from + nextText.length)),
    userEvent: 'input.transform',
    scrollIntoView: true,
  });
  return true;
}

/** Sorts lines in the active selection (or whole document) as a single undoable step. */
export function sortLines(
  view: EditorView,
  order: 'asc' | 'desc' | 'numeric',
  locale: string,
): boolean {
  return applyLineBlockTransform(view, (lines) => {
    const copy = [...lines];
    if (order === 'numeric') {
      const parseNum = (s: string): number => {
        const m = /^\s*[-+]?(?:\d+\.?\d*|\.\d+)/.exec(s);
        return m ? Number(m[0]) : Number.NaN;
      };
      const collator = new Intl.Collator(locale || undefined, { numeric: true });
      copy.sort((a, b) => {
        const na = parseNum(a);
        const nb = parseNum(b);
        const aOk = Number.isFinite(na);
        const bOk = Number.isFinite(nb);
        if (aOk && bOk && na !== nb) return na - nb;
        if (aOk !== bOk) return aOk ? -1 : 1;
        return collator.compare(a, b);
      });
      return copy;
    }
    const collator = new Intl.Collator(locale || undefined);
    copy.sort((a, b) => (order === 'asc' ? collator.compare(a, b) : collator.compare(b, a)));
    return copy;
  });
}

/** Removes duplicate lines while preserving the first occurrence order. */
export function deduplicateLines(view: EditorView): boolean {
  return applyLineBlockTransform(view, (lines) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const line of lines) {
      if (!seen.has(line)) {
        seen.add(line);
        out.push(line);
      }
    }
    return out;
  });
}

/** Removes blank or whitespace-only lines from the target range. */
export function removeEmptyLines(view: EditorView): boolean {
  return applyLineBlockTransform(view, (lines) => lines.filter((line) => line.trim().length > 0));
}

/** Strips trailing spaces and tabs from each line in the target range. */
export function trimTrailingWhitespace(view: EditorView): boolean {
  return applyLineBlockTransform(view, (lines) => lines.map((line) => line.replace(/[ \t]+$/, '')));
}

/** Converts leading indentation between tabs and spaces in the target range. */
export function convertIndentation(
  view: EditorView,
  target: 'spaces' | 'tabs',
  tabSize: number,
): boolean {
  const unit = ' '.repeat(Math.max(1, tabSize));
  return applyLineBlockTransform(view, (lines) =>
    lines.map((line) => {
      const m = /^[ \t]+/.exec(line);
      if (!m) return line;
      const lead = m[0];
      const rest = line.slice(lead.length);
      if (target === 'spaces') {
        return lead.replaceAll('\t', unit) + rest;
      }
      // Expand to spaces first, then collapse full tabSize multiples to tabs.
      const expanded = lead.replaceAll('\t', unit);
      const tabCount = Math.floor(expanded.length / tabSize);
      const remSpaces = expanded.length % tabSize;
      return '\t'.repeat(tabCount) + ' '.repeat(remSpaces) + rest;
    }),
  );
}

function toTitleCase(input: string, locale: string): string {
  const loc = locale || undefined;
  return input.replace(/(\p{L})(\p{L}*)/gu, (_m, head: string, tail: string) => {
    return head.toLocaleUpperCase(loc) + tail.toLocaleLowerCase(loc);
  });
}

/**
 * Converts text case across all non-empty selections (or the whole document when nothing is selected)
 * as a single undoable transaction.
 */
export function convertCase(
  view: EditorView,
  mode: 'upper' | 'lower' | 'title',
  locale: string,
): boolean {
  const { state } = view;
  const loc = locale || undefined;
  const transformStr = (text: string): string => {
    if (mode === 'upper') return text.toLocaleUpperCase(loc);
    if (mode === 'lower') return text.toLocaleLowerCase(loc);
    return toTitleCase(text, locale);
  };
  const hasAnySelection = state.selection.ranges.some((r) => !r.empty);
  if (!hasAnySelection) {
    const raw = state.doc.toString();
    const next = transformStr(raw);
    if (next === raw) return false;
    view.dispatch({
      changes: { from: 0, to: state.doc.length, insert: next },
      userEvent: 'input.transform',
    });
    return true;
  }
  let changed = false;
  const tr = state.changeByRange((range) => {
    if (range.empty) return { range };
    const raw = state.doc.sliceString(range.from, range.to);
    const next = transformStr(raw);
    if (next !== raw) changed = true;
    return {
      changes: { from: range.from, to: range.to, insert: next },
      range: EditorSelection.range(range.from, range.from + next.length),
    };
  });
  if (!changed) return false;
  view.dispatch(tr, { userEvent: 'input.transform', scrollIntoView: true });
  return true;
}

/**
 * Joins the current line with the next line (when selection is empty / single-line),
 * or joins all lines spanned by each selection into a single line separated by spaces (`Ctrl+J`).
 */
export function joinLines(view: EditorView): boolean {
  const { state } = view;
  const { doc } = state;
  const changes: { from: number; to: number; insert: string }[] = [];
  const nextRanges: { anchor: number; head: number }[] = [];
  const handledLines = new Set<number>();

  for (const range of state.selection.ranges) {
    const startLine = doc.lineAt(range.from);
    let endLine = doc.lineAt(range.to);
    if (!range.empty && endLine.number > startLine.number && endLine.from === range.to) {
      endLine = doc.line(endLine.number - 1);
    }
    if (startLine.number === endLine.number) {
      if (startLine.number >= doc.lines) {
        nextRanges.push({ anchor: range.anchor, head: range.head });
        continue;
      }
      endLine = doc.line(startLine.number + 1);
    }
    if (handledLines.has(startLine.number)) continue;
    for (let n = startLine.number; n <= endLine.number; n += 1) handledLines.add(n);

    const parts: string[] = [startLine.text.replace(/[ \t]+$/, '')];
    for (let n = startLine.number + 1; n <= endLine.number; n += 1) {
      const trimmed = doc.line(n).text.trim();
      if (trimmed.length > 0) parts.push(trimmed);
    }
    const joined = parts.join(' ');
    changes.push({ from: startLine.from, to: endLine.to, insert: joined });
    nextRanges.push({ anchor: startLine.from + joined.length, head: startLine.from + joined.length });
  }

  if (changes.length === 0) return false;
  const tr = state.update({
    changes,
    userEvent: 'input.transform',
    scrollIntoView: true,
  });
  view.dispatch(tr);
  return true;
}

export interface InspectedCodePoint {
  char: string;
  codePointHex: string;
  utf8Hex: string;
}

/**
 * Returns Unicode code point & UTF-8 byte sequence info when the editor has a single
 * selection spanning exactly one Unicode scalar value (including astral surrogate pairs).
 */
export function inspectSelectedCodePoint(state: EditorState): InspectedCodePoint | null {
  if (state.selection.ranges.length !== 1) return null;
  const main = state.selection.main;
  const len = main.to - main.from;
  if (len <= 0 || len > 2) return null;
  const slice = state.doc.sliceString(main.from, main.to);
  const chars = Array.from(slice);
  if (chars.length !== 1) return null;
  const cp = slice.codePointAt(0);
  if (cp === undefined) return null;
  const codePointHex = `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
  const bytes = new TextEncoder().encode(slice);
  const utf8Hex = Array.from(bytes)
    .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
    .join(' ');
  return { char: slice, codePointHex, utf8Hex };
}

/** Inserts a locale-formatted date/time string at the current selection(s). */
export function insertFormattedTimestamp(
  view: EditorView,
  locale: string,
  now: Date = new Date(),
): boolean {
  let formatted: string;
  try {
    formatted = new Intl.DateTimeFormat(locale || undefined, {
      dateStyle: 'medium',
      timeStyle: 'medium',
    }).format(now);
  } catch {
    formatted = now.toISOString();
  }
  view.dispatch({
    ...view.state.replaceSelection(formatted),
    userEvent: 'input.transform',
    scrollIntoView: true,
  });
  return true;
}

/**
 * Opt-in save hygiene (trailing whitespace & final newline) as separate small changes, so that
 * carets, scroll position and folds outside them stay put. Spaces right before a position in
 * `keepBefore` are left alone: an automatic save must not eat the one just typed.
 */
export function saveHygieneChanges(
  doc: Text,
  opts: { trimTrailingWhitespace: boolean; ensureFinalNewline: boolean },
  keepBefore: readonly number[] = [],
): { from: number; to?: number; insert?: string }[] {
  const changes: { from: number; to?: number; insert?: string }[] = [];
  let lineFrom = 0;
  let lastKept = 0;
  let removed = 0;
  for (const text of doc.iterLines()) {
    let kept = text.length;
    if (opts.trimTrailingWhitespace) {
      while (kept > 0 && (text[kept - 1] === ' ' || text[kept - 1] === '\t')) kept -= 1;
      const from = lineFrom + kept;
      const to = lineFrom + text.length;
      if (keepBefore.some((pos) => pos > from && pos <= to)) kept = text.length;
      else if (to > from) {
        changes.push({ from, to });
        removed += to - from;
      }
    }
    lastKept = kept;
    lineFrom += text.length + 1;
  }
  if (opts.ensureFinalNewline && lastKept > 0 && doc.length > removed) {
    changes.push({ from: doc.length, insert: '\n' });
  }
  return changes;
}
