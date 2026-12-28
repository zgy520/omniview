import { EditorSelection, type SelectionRange } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

export interface MarkdownHeadingItem {
  line: number;
  level: number;
  text: string;
}

/** Keeps the direction in which a range was selected. */
function rangeLike(range: SelectionRange, from: number, to: number): SelectionRange {
  return range.head < range.anchor ? EditorSelection.range(to, from) : EditorSelection.range(from, to);
}

/** Length of the run of `ch` that starts at the beginning (or end) of `text`. */
function markerRun(text: string, ch: string, fromEnd = false): number {
  let n = 0;
  while (n < text.length && text[fromEnd ? text.length - 1 - n : n] === ch) n += 1;
  return n;
}

/** Whether runs of this length hold `marker`: `**` is bold and not italic, `***` is both. */
function runHolds(run: number, marker: string): boolean {
  return marker === '*' ? run === 1 || run >= 3 : run >= marker.length;
}

/**
 * Wraps or unwraps every selection (or inserts paired markers around each empty caret)
 * for lightweight Markdown formatting (`**`, `*`, `` ` ``). One transaction, so one undo.
 * With several selections, those already formatted are only unwrapped when all are.
 */
export function toggleMarkdownWrap(view: EditorView, marker: string): boolean {
  const { state } = view;
  const { doc } = state;
  const mLen = marker.length;
  const ch = marker[0]!;

  const wrapping = ({ from, to }: SelectionRange): 'inside' | 'around' | null => {
    const selected = doc.sliceString(from, to);
    const inside = Math.min(markerRun(selected, ch), markerRun(selected, ch, true));
    if (inside * 2 < selected.length && runHolds(inside, marker)) return 'inside';
    // Three characters on each side tell `*`, `**` and `***` apart.
    const around = Math.min(
      markerRun(doc.sliceString(Math.max(0, from - 3), from), ch, true),
      markerRun(doc.sliceString(to, Math.min(doc.length, to + 3)), ch),
    );
    return runHolds(around, marker) ? 'around' : null;
  };
  const unwrap = state.selection.ranges.every((range) => wrapping(range) !== null);

  view.dispatch(
    state.changeByRange((range) => {
      const { from, to } = range;
      const current = wrapping(range);
      if (unwrap && current === 'inside') {
        return {
          changes: [{ from, to: from + mLen }, { from: to - mLen, to }],
          range: rangeLike(range, from, to - 2 * mLen),
        };
      }
      if (unwrap) {
        return {
          changes: [{ from: from - mLen, to: from }, { from: to, to: to + mLen }],
          range: rangeLike(range, from - mLen, to - mLen),
        };
      }
      if (current) return { range };
      return {
        changes: [{ from, insert: marker }, { from: to, insert: marker }],
        range: rangeLike(range, from + mLen, to + mLen),
      };
    }),
    { scrollIntoView: true },
  );
  return true;
}

/**
 * Turns every selection into a Markdown inline link `[text](url)` and selects each
 * `url` (or places the caret inside `[]` where nothing was selected).
 */
export function insertMarkdownLink(view: EditorView): boolean {
  view.dispatch(
    view.state.changeByRange(({ from, to }) => {
      const urlStart = to + 3;
      return {
        changes: [{ from, insert: '[' }, { from: to, insert: '](url)' }],
        range: from === to ? EditorSelection.cursor(from + 1) : EditorSelection.range(urlStart, urlStart + 3),
      };
    }),
    { scrollIntoView: true },
  );
  return true;
}

/**
 * Extracts ATX Markdown headings (`#`–`######`) with 1-based line numbers while skipping
 * fenced code blocks (```` ``` ```` and `~~~`), following CommonMark: a fence or heading
 * is indented by at most three spaces, and only `#`s after a space close a heading.
 */
export function extractMarkdownHeadings(content: string): MarkdownHeadingItem[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const out: MarkdownHeadingItem[] = [];
  let fence: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
    if (fence !== null) {
      if (fenceMatch?.[1]!.startsWith(fence) && fenceMatch[2]!.trim() === '') fence = null;
      continue;
    }
    // Backticks after an opening backtick fence make it inline code instead.
    if (fenceMatch && !(fenceMatch[1]![0] === '`' && fenceMatch[2]!.includes('`'))) {
      fence = fenceMatch[1]!;
      continue;
    }

    const headingMatch = /^ {0,3}(#{1,6})(?=[ \t])(.*)$/.exec(raw);
    if (!headingMatch) continue;
    const text = headingMatch[2]!.trimEnd().replace(/[ \t]#+$/, '').trim();
    if (text) out.push({ line: i + 1, level: headingMatch[1]!.length, text });
  }
  return out;
}
