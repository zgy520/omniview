import { EditorSelection, type EditorState, type SelectionRange } from '@codemirror/state';
import { indentLess, indentMore } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';

export type MarkdownBlockStyle = 'body' | 'h1' | 'h2' | 'h3';
export type MarkdownListKind = 'bullet' | 'ordered' | 'task';

export interface ActiveMarkdownFormat {
  blockStyle: MarkdownBlockStyle;
  listKind: MarkdownListKind | null;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
}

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

/** Inserts an explicit `[label](url)` link at the main selection (used by the Link dialog). */
export function insertMarkdownLinkWithValues(
  view: EditorView,
  rawText: string,
  rawUrl: string,
): boolean {
  const url = rawUrl.trim();
  if (!url) return false;
  const label = rawText.trim() || url;
  const main = view.state.selection.main;
  const insert = `[${label}](${url})`;
  view.dispatch({
    changes: { from: main.from, to: main.to, insert },
    selection: EditorSelection.cursor(main.from + insert.length),
    userEvent: 'input.format',
    scrollIntoView: true,
  });
  return true;
}

function hasInlineWrap(state: EditorState, range: SelectionRange, marker: string): boolean {
  const { doc } = state;
  const ch = marker[0]!;
  const selected = doc.sliceString(range.from, range.to);
  const inside = Math.min(markerRun(selected, ch), markerRun(selected, ch, true));
  if (inside * 2 < selected.length && runHolds(inside, marker)) return true;
  const around = Math.min(
    markerRun(doc.sliceString(Math.max(0, range.from - 3), range.from), ch, true),
    markerRun(doc.sliceString(range.to, Math.min(doc.length, range.to + 3)), ch),
  );
  return runHolds(around, marker);
}

function targetLineNumbers(state: EditorState): number[] {
  const { doc } = state;
  const lines = new Set<number>();
  for (const range of state.selection.ranges) {
    const startLine = doc.lineAt(range.from).number;
    const effectiveTo =
      range.to > range.from && doc.lineAt(range.to).from === range.to ? range.to - 1 : range.to;
    const endLine = doc.lineAt(effectiveTo).number;
    for (let n = startLine; n <= endLine; n += 1) lines.add(n);
  }
  return Array.from(lines).sort((a, b) => a - b);
}

const RE_HEADING_PREFIX = /^([ \t]*)#{1,6}[ \t]+/;
const RE_TASK_PREFIX = /^([ \t]*)[-*+][ \t]+\[[ xX]\][ \t]+/;
const RE_BULLET_PREFIX = /^([ \t]*)[-*+][ \t]+(?!\[[ xX]\][ \t])/;
const RE_ORDERED_PREFIX = /^([ \t]*)\d+[.)][ \t]+/;
const RE_ANY_LIST_PREFIX = /^([ \t]*)(?:[-*+][ \t]+\[[ xX]\][ \t]+|[-*+][ \t]+|\d+[.)][ \t]+)/;

/** Detects active paragraph, list, and inline Markdown markers at the main selection. */
export function detectActiveMarkdownFormat(state: EditorState): ActiveMarkdownFormat {
  const main = state.selection.main;
  const lineText = state.doc.lineAt(main.head).text;

  let blockStyle: MarkdownBlockStyle = 'body';
  const headingMatch = /^[ \t]*(#{1,6})[ \t]+/.exec(lineText);
  if (headingMatch) {
    const level = headingMatch[1]!.length;
    if (level === 1) blockStyle = 'h1';
    else if (level === 2) blockStyle = 'h2';
    else if (level === 3) blockStyle = 'h3';
  }

  let listKind: MarkdownListKind | null = null;
  if (RE_TASK_PREFIX.test(lineText)) listKind = 'task';
  else if (RE_BULLET_PREFIX.test(lineText)) listKind = 'bullet';
  else if (RE_ORDERED_PREFIX.test(lineText)) listKind = 'ordered';

  // Also detect cursor positioned directly inside a simple word wrapped by ** / * / ~~ / `
  const lineObj = state.doc.lineAt(main.head);
  const relCol = main.head - lineObj.from;
  const checkAroundInline = (marker: string): boolean => {
    if (hasInlineWrap(state, main, marker)) return true;
    if (!main.empty) return false;
    const before = lineText.slice(0, relCol);
    const after = lineText.slice(relCol);
    if (marker === '*') {
      const prevSingle = /(?:^|[^*])\*[^*\s][^*]*$/.test(before);
      const nextSingle = /^[^*]*[^*\s]\*(?:[^*]|$)/.test(after);
      return prevSingle && nextSingle;
    }
    const esc = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const openRe = new RegExp(`${esc}[^${marker[0]}]+$`);
    const closeRe = new RegExp(`^[^${marker[0]}]+${esc}`);
    return openRe.test(before) && closeRe.test(after);
  };

  return {
    blockStyle,
    listKind,
    bold: checkAroundInline('**'),
    italic: checkAroundInline('*'),
    strike: checkAroundInline('~~'),
    code: checkAroundInline('`'),
  };
}

/** Sets paragraph style (H1 Title, H2 Subtitle, H3 Heading, or Body) for selected lines. */
export function setMarkdownBlockStyle(view: EditorView, style: MarkdownBlockStyle): boolean {
  const { state } = view;
  const { doc } = state;
  const lineNums = targetLineNumbers(state);
  const prefix = style === 'h1' ? '# ' : style === 'h2' ? '## ' : style === 'h3' ? '### ' : '';

  const changes: { from: number; to: number; insert: string }[] = [];
  for (const n of lineNums) {
    const line = doc.line(n);
    const stripped = line.text.replace(RE_HEADING_PREFIX, '$1');
    const leadMatch = /^([ \t]*)/.exec(stripped);
    const indent = leadMatch ? leadMatch[1]! : '';
    const body = stripped.slice(indent.length);
    const next = prefix ? `${indent}${prefix}${body}` : stripped;
    if (next !== line.text) {
      changes.push({ from: line.from, to: line.to, insert: next });
    }
  }
  if (changes.length === 0) return false;
  view.dispatch({ changes, userEvent: 'input.format', scrollIntoView: true });
  return true;
}

/** Toggles bullet, ordered, or task list prefixes across selected lines as one undoable step. */
export function toggleMarkdownList(view: EditorView, kind: MarkdownListKind): boolean {
  const { state } = view;
  const { doc } = state;
  const lineNums = targetLineNumbers(state);
  const matchRe =
    kind === 'task' ? RE_TASK_PREFIX : kind === 'ordered' ? RE_ORDERED_PREFIX : RE_BULLET_PREFIX;

  const nonEmpty = lineNums.filter((n) => doc.line(n).text.trim().length > 0);
  const checkSet = nonEmpty.length > 0 ? nonEmpty : lineNums;
  const allMatch = checkSet.every((n) => matchRe.test(doc.line(n).text));

  const changes: { from: number; to: number; insert: string }[] = [];
  let seq = 1;
  for (const n of lineNums) {
    const line = doc.line(n);
    if (nonEmpty.length > 0 && line.text.trim().length === 0) continue;
    let next: string;
    if (allMatch) {
      next = line.text.replace(matchRe, '$1');
    } else {
      const withoutList = line.text.replace(RE_ANY_LIST_PREFIX, '$1');
      const leadMatch = /^([ \t]*)/.exec(withoutList);
      const indent = leadMatch ? leadMatch[1]! : '';
      const rest = withoutList.slice(indent.length);
      const marker =
        kind === 'task' ? '- [ ] ' : kind === 'ordered' ? `${seq}. ` : '- ';
      seq += 1;
      next = `${indent}${marker}${rest}`;
    }
    if (next !== line.text) {
      changes.push({ from: line.from, to: line.to, insert: next });
    }
  }
  if (changes.length === 0) return false;
  const singleEmptyLine = lineNums.length === 1 && doc.line(lineNums[0]!).text.trim().length === 0 && !allMatch;
  if (singleEmptyLine) {
    const ch = changes[0]!;
    view.dispatch({
      changes,
      selection: EditorSelection.cursor(ch.from + ch.insert.length),
      userEvent: 'input.format',
      scrollIntoView: true,
    });
  } else {
    view.dispatch({ changes, userEvent: 'input.format', scrollIntoView: true });
  }
  return true;
}

export function indentEditorLines(view: EditorView): boolean {
  return indentMore(view);
}

export function outdentEditorLines(view: EditorView): boolean {
  return indentLess(view);
}

/**
 * Inserts a GFM Markdown table of `cols` columns and `dataRows` body rows (+ header & separator)
 * with empty cells (displayed with placeholders in Formatted View so users can type immediately).
 */
export function insertMarkdownTable(
  view: EditorView,
  cols: number,
  dataRows: number,
): boolean {
  const c = Math.max(2, Math.min(6, Math.round(cols)));
  const r = Math.max(1, Math.min(6, Math.round(dataRows)));
  const emptyRow = `| ${Array.from({ length: c }, () => '').join(' | ')} |`;
  const sepRow = `| ${Array.from({ length: c }, () => '---').join(' | ')} |`;

  const tableLines = [
    emptyRow,
    sepRow,
    ...Array.from({ length: r }, () => emptyRow),
  ];
  const tableBlock = tableLines.join('\n');

  const { state } = view;
  const main = state.selection.main;
  const beforeChar = main.from > 0 ? state.doc.sliceString(main.from - 1, main.from) : '';
  const beforeTwo = main.from > 1 ? state.doc.sliceString(main.from - 2, main.from) : '';
  const afterChar = main.to < state.doc.length ? state.doc.sliceString(main.to, main.to + 1) : '';
  const leadPad =
    main.from === 0 ? '' : beforeTwo === '\n\n' ? '' : beforeChar === '\n' ? '\n' : '\n\n';
  const trailPad = main.to === state.doc.length || afterChar === '\n' ? '\n' : '\n\n';
  const insert = `${leadPad}${tableBlock}${trailPad}`;
  const firstHeaderStart = main.from + leadPad.length + 2; // right after "| "

  view.dispatch({
    changes: { from: main.from, to: main.to, insert },
    selection: EditorSelection.cursor(firstHeaderStart),
    userEvent: 'input.format',
    scrollIntoView: true,
  });
  return true;
}

function stripInlineMarkdown(text: string): string {
  let out = text;
  // Convert inline links [label](url) -> label
  out = out.replace(/\[([^\]]+)\]\([^)\s]+(?:\s+"[^"]*")?\)/g, '$1');
  // Strip paired inline markers (bold+italic, bold, strike, italic, inline code)
  out = out.replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1');
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  out = out.replace(/__([^_\n]+)__/g, '$1');
  out = out.replace(/~~([^~\n]+)~~/g, '$1');
  out = out.replace(/\*([^*\n]+)\*/g, '$1');
  out = out.replace(/(^|[\s([{"'])_([^_\n]+)_(?=$|[\s)\]}"'.,!?;:])/g, '$1$2');
  out = out.replace(/`([^`\n]+)`/g, '$1');
  return out;
}

/** Removes common Markdown block prefixes and inline emphasis markers from the target lines. */
export function clearMarkdownFormatting(view: EditorView): boolean {
  const { state } = view;
  const { doc } = state;
  const lineNums = targetLineNumbers(state);
  const changes: { from: number; to: number; insert: string }[] = [];
  for (const n of lineNums) {
    const line = doc.line(n);
    let next = line.text;
    next = next.replace(/^([ \t]*)(?:>[ \t]?)+/, '$1');
    next = next.replace(RE_HEADING_PREFIX, '$1');
    next = next.replace(RE_ANY_LIST_PREFIX, '$1');
    next = stripInlineMarkdown(next);
    if (next !== line.text) {
      changes.push({ from: line.from, to: line.to, insert: next });
    }
  }
  if (changes.length === 0) return false;
  view.dispatch({ changes, userEvent: 'input.format', scrollIntoView: true });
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
