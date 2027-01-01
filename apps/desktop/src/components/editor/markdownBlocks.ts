import type { Text, Transaction } from '@codemirror/state';
import { tableCells } from './markdownTable';

/**
 * Locates fenced code and GFM tables, and tells after an edit which lines have to be looked at
 * again. Both stay cheap per keystroke, whatever the length of the document.
 */

export interface TextSpan {
  from: number;
  to: number;
}

export interface TableBlock extends TextSpan {
  headers: string[];
  rows: string[][];
}

const RE_TABLE_SEP = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const RE_FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** Edits reaching further than this are not worth tracking. */
const MAX_TRACKED_CHARS = 20_000;

/** Fenced code from its opening to its closing line; one left open ends at infinity. */
export function findFences(doc: Text): TextSpan[] {
  const fences: TextSpan[] = [];
  let mark: string | null = null;
  let openedAt = 0;
  let pos = 0;
  for (const text of doc.iterLines()) {
    const match = RE_FENCE.exec(text);
    if (match) {
      if (mark === null) {
        // Backticks after an opening backtick fence make it inline code instead.
        if (match[1]![0] !== '`' || !match[2]!.includes('`')) {
          mark = match[1]!;
          openedAt = pos;
        }
      } else if (match[1]!.startsWith(mark) && match[2]!.trim() === '') {
        fences.push({ from: openedAt, to: pos + text.length });
        mark = null;
      }
    }
    pos += text.length + 1;
  }
  if (mark !== null) fences.push({ from: openedAt, to: Infinity });
  return fences;
}

export function isFenced(fences: readonly TextSpan[], pos: number): boolean {
  let low = 0;
  let high = fences.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (fences[mid]!.to < pos) low = mid + 1;
    else high = mid;
  }
  return low < fences.length && fences[low]!.from <= pos;
}

/** Tables that lie within the given lines (1-based, inclusive). */
export function findTables(
  doc: Text,
  fences: readonly TextSpan[],
  firstLine = 1,
  lastLine = doc.lines,
): TableBlock[] {
  const tables: TableBlock[] = [];
  const lines = [...doc.iterLines(firstLine, lastLine + 1)];
  let pos = doc.line(firstLine).from;
  const isRow = (index: number, at: number) =>
    index < lines.length && lines[index]!.includes('|') && !isFenced(fences, at);

  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i]!;
    const from = pos;
    pos += text.length + 1;
    if (!isRow(i, from) || !isRow(i + 1, pos) || !RE_TABLE_SEP.test(lines[i + 1]!)) continue;
    const headers = tableCells(text).map((cell) => cell.text);
    if (headers.length < 2) continue;

    i += 1;
    pos += lines[i]!.length + 1;
    const rows: string[][] = [];
    while (isRow(i + 1, pos)) {
      i += 1;
      const cells = tableCells(lines[i]!);
      rows.push(headers.map((_, col) => cells[col]?.text ?? ''));
      pos += lines[i]!.length + 1;
    }
    tables.push({ from, to: pos - 1, headers, rows });
  }
  return tables;
}

function touchesFence(doc: Text, from: number, to: number): boolean {
  const first = doc.lineAt(from).number;
  const last = doc.lineAt(to).number;
  for (const text of doc.iterLines(first, last + 1)) {
    if (RE_FENCE.test(text)) return true;
  }
  return false;
}

export interface BlockChange {
  /** The same fences at their new positions. */
  fences: TextSpan[];
  /** Lines of the new document that may have gained, lost or changed a table. */
  firstLine: number;
  lastLine: number;
}

/** What an edit means for known fences and tables, or `null` when everything must be redone. */
export function trackBlocks(tr: Transaction, fences: readonly TextSpan[]): BlockChange | null {
  const before = { from: Infinity, to: 0 };
  const after = { from: Infinity, to: 0 };
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    before.from = Math.min(before.from, fromA);
    before.to = Math.max(before.to, toA);
    after.from = Math.min(after.from, fromB);
    after.to = Math.max(after.to, toB);
  });
  if (
    before.to - before.from > MAX_TRACKED_CHARS ||
    after.to - after.from > MAX_TRACKED_CHARS ||
    touchesFence(tr.startState.doc, before.from, before.to) ||
    touchesFence(tr.newDoc, after.from, after.to)
  ) {
    return null;
  }

  const doc = tr.newDoc;
  let firstLine = doc.lineAt(after.from).number;
  let lastLine = doc.lineAt(after.to).number;
  // Every line of a table has a pipe, so none reaches past a line without one.
  while (firstLine > 1 && doc.line(firstLine - 1).text.includes('|')) firstLine -= 1;
  while (lastLine < doc.lines && doc.line(lastLine + 1).text.includes('|')) lastLine += 1;

  return {
    fences: fences.map(({ from, to }) => ({
      from: tr.changes.mapPos(from, 1),
      to: to === Infinity ? to : tr.changes.mapPos(to, -1),
    })),
    firstLine,
    lastLine,
  };
}
