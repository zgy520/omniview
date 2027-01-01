import {
  EditorSelection,
  EditorState,
  type SelectionRange,
  type TransactionSpec,
} from '@codemirror/state';
import { indentLess, indentMore } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';

/** What a formatting command needs: the editor itself, or the field of a table cell. */
export interface EditTarget {
  readonly state: EditorState;
  dispatch(...specs: TransactionSpec[]): void;
}

export function tableCellState(input: HTMLInputElement): EditorState {
  return EditorState.create({
    doc: input.value,
    selection: { anchor: input.selectionStart ?? 0, head: input.selectionEnd ?? 0 },
  });
}

/** Runs a command on the text and selection of a table cell field instead of the editor. */
export function runInTableCell(input: HTMLInputElement, run: (target: EditTarget) => boolean): void {
  let state = tableCellState(input);
  const changed = run({
    get state() {
      return state;
    },
    dispatch: (...specs) => {
      state = state.update(...specs).state;
    },
  });
  input.focus();
  if (!changed) return;
  input.value = state.doc.toString();
  const { from, to } = state.selection.main;
  input.setSelectionRange(from, to);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

export type MarkdownBlockStyle = 'body' | 'h1' | 'h2' | 'h3';
export type MarkdownListKind = 'bullet' | 'ordered' | 'task';

export interface ActiveMarkdownLink {
  from: number;
  to: number;
  text: string;
  url: string;
}

export interface ActiveMarkdownFormat {
  blockStyle: MarkdownBlockStyle;
  listKind: MarkdownListKind | null;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  link?: ActiveMarkdownLink | null;
}

export interface MarkdownHeadingItem {
  line: number;
  level: number;
  text: string;
}

const UNSAFE_URL_SCHEME_RE = /^\s*(?:javascript|vbscript|data|file):/i;

/**
 * Validates that a user-entered link URL is non-empty and does not use an unsafe scheme.
 * Allows http(s)://, mailto:, #anchors, and relative paths.
 */
export function isSafeEditorLinkUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (UNSAFE_URL_SCHEME_RE.test(trimmed)) return false;
  if (/[\r\n]/.test(trimmed)) return false;
  // Reject bare protocol-only placeholders like "https://"
  if (/^https?:\/\/$/i.test(trimmed)) return false;
  return true;
}

export interface ParsedInlineLink {
  start: number;
  end: number;
  labelStart: number;
  labelEnd: number;
  label: string;
  url: string;
}

/**
 * Parses a Markdown inline link `[label](url)` starting at `startIdx` in `text`,
 * supporting balanced parentheses inside the URL (e.g. Wikipedia URLs) and optional title.
 */
export function parseBalancedMarkdownLinkAt(text: string, startIdx: number): ParsedInlineLink | null {
  if (text[startIdx] !== '[') return null;
  let i = startIdx + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '\n') return null;
    if (ch === ']') break;
    i += 1;
  }
  if (i >= text.length || text[i] !== ']' || text[i + 1] !== '(') return null;
  const labelStart = startIdx + 1;
  const labelEnd = i;
  const label = text.slice(labelStart, labelEnd);
  if (label.length === 0) return null;

  let j = i + 2;
  let depth = 0;
  let urlEnd = -1;
  let inTitle = false;
  let fullEnd = -1;
  while (j < text.length) {
    const ch = text[j]!;
    if (ch === '\n') return null;
    if (inTitle) {
      if (ch === '\\' && j + 1 < text.length) {
        j += 2;
        continue;
      }
      if (ch === '"') {
        inTitle = false;
      }
      j += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      j += 1;
      continue;
    }
    if (ch === ')') {
      if (depth === 0) {
        if (urlEnd === -1) urlEnd = j;
        fullEnd = j + 1;
        break;
      }
      depth -= 1;
      j += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (urlEnd === -1) urlEnd = j;
      let k = j;
      while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k += 1;
      if (text[k] === '"') {
        inTitle = true;
        j = k + 1;
        continue;
      }
      if (text[k] === ')') {
        fullEnd = k + 1;
        break;
      }
      return null;
    }
    j += 1;
  }
  if (fullEnd === -1 || urlEnd === -1) return null;
  const url = text.slice(i + 2, urlEnd).trim();
  if (!url) return null;
  return {
    start: startIdx,
    end: fullEnd,
    labelStart,
    labelEnd,
    label,
    url,
  };
}

/** Finds all valid Markdown inline links in a single line of text. */
export function findBalancedMarkdownLinks(text: string): ParsedInlineLink[] {
  const out: ParsedInlineLink[] = [];
  let idx = 0;
  while (idx < text.length) {
    const open = text.indexOf('[', idx);
    if (open === -1) break;
    // Skip Markdown image syntax `![alt](src)`
    if (open > 0 && text[open - 1] === '!') {
      idx = open + 1;
      continue;
    }
    const parsed = parseBalancedMarkdownLinkAt(text, open);
    if (parsed) {
      out.push(parsed);
      idx = parsed.end;
    } else {
      idx = open + 1;
    }
  }
  return out;
}

/** Finds the Markdown inline link containing the main selection head, if any. */
export function findMarkdownLinkAtSelection(state: EditorState): ActiveMarkdownLink | null {
  const main = state.selection.main;
  const line = state.doc.lineAt(main.head);
  const relFrom = main.from - line.from;
  const relTo = main.to - line.from;
  if (state.doc.lineAt(main.from).number !== line.number) return null;
  const links = findBalancedMarkdownLinks(line.text);
  for (const link of links) {
    if (relFrom >= link.start && relTo <= link.end) {
      return {
        from: line.from + link.start,
        to: line.from + link.end,
        text: link.label,
        url: link.url,
      };
    }
  }
  return null;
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
export function toggleMarkdownWrap(view: EditTarget, marker: string): boolean {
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

/** Inserts or replaces an explicit `[label](url)` link at the main selection (or existing link range). */
export function insertMarkdownLinkWithValues(
  view: EditTarget,
  rawText: string,
  rawUrl: string,
  existingRange?: { from: number; to: number } | null,
): boolean {
  const url = rawUrl.trim();
  if (!isSafeEditorLinkUrl(url)) return false;
  const label = rawText.trim() || url;
  const main = view.state.selection.main;
  const from = existingRange ? existingRange.from : main.from;
  const to = existingRange ? existingRange.to : main.to;
  const insert = `[${label}](${url})`;
  view.dispatch({
    changes: { from, to, insert },
    selection: EditorSelection.cursor(from + insert.length),
    userEvent: 'input.format',
    scrollIntoView: true,
  });
  return true;
}

/** Unwraps an existing `[label](url)` link range back into plain `label`. */
export function removeMarkdownLinkAt(
  view: EditTarget,
  range: { from: number; to: number },
): boolean {
  const raw = view.state.doc.sliceString(range.from, range.to);
  const parsed = parseBalancedMarkdownLinkAt(raw, 0);
  if (!parsed) return false;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert: parsed.label },
    selection: EditorSelection.cursor(range.from + parsed.label.length),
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

  // Also detect cursor positioned anywhere inside a formatted span including right before the closing marker.
  const lineObj = state.doc.lineAt(main.head);
  const relCol = main.head - lineObj.from;
  const checkAroundInline = (marker: string): boolean => {
    if (hasInlineWrap(state, main, marker)) return true;
    if (!main.empty) return false;
    const before = lineText.slice(0, relCol);
    const after = lineText.slice(relCol);
    if (marker === '*') {
      const prevSingle = /(?:^|[^*])\*[^*\s][^*]*$/.test(before) || /(?:^|[^*])\*$/.test(before);
      const nextSingle = /^[^*]*[^*\s]\*(?:[^*]|$)/.test(after) || /^\*(?:[^*]|$)/.test(after);
      return prevSingle && nextSingle && !(before.endsWith('*') && after.startsWith('*'));
    }
    const esc = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const ch = marker[0]!;
    // Check if the cursor lies inside a matched pair of `marker` (allowing 0 chars on one side, e.g. `**bold|**`).
    const spanRe = new RegExp(`${esc}([^${ch}\\n]+)${esc}`, 'g');
    let m: RegExpExecArray | null;
    while ((m = spanRe.exec(lineText)) !== null) {
      const innerStart = m.index + marker.length;
      const innerEnd = m.index + m[0].length - marker.length;
      if (relCol >= innerStart && relCol <= innerEnd) return true;
    }
    // Also detect empty caret directly between freshly inserted empty markers `**|**`.
    if (before.endsWith(marker) && after.startsWith(marker)) return true;
    return false;
  };

  return {
    blockStyle,
    listKind,
    bold: checkAroundInline('**'),
    italic: checkAroundInline('*'),
    strike: checkAroundInline('~~'),
    code: checkAroundInline('`'),
    link: findMarkdownLinkAtSelection(state),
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
 * and returns the document offset (`tableFrom`) where the table begins.
 */
export function insertMarkdownTableWithPos(
  view: EditorView,
  cols: number,
  dataRows: number,
): { ok: boolean; tableFrom: number } {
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
  const tableFrom = main.from + leadPad.length;
  const firstHeaderStart = tableFrom + 2; // right after "| "

  view.dispatch({
    changes: { from: main.from, to: main.to, insert },
    selection: EditorSelection.cursor(firstHeaderStart),
    userEvent: 'input.format',
    scrollIntoView: true,
  });
  return { ok: true, tableFrom };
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
  return insertMarkdownTableWithPos(view, cols, dataRows).ok;
}

function stripBalancedLinks(text: string): string {
  const links = findBalancedMarkdownLinks(text);
  if (links.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const link of links) {
    out += text.slice(cursor, link.start) + link.label;
    cursor = link.end;
  }
  out += text.slice(cursor);
  return out;
}

function stripInlineMarkdown(text: string): string {
  let out = stripBalancedLinks(text);
  // Strip paired inline markers (bold+italic, bold, strike, italic, inline code)
  out = out.replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1');
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  out = out.replace(/__([^_\n]+)__/g, '$1');
  out = out.replace(/~~([^~\n]+)~~/g, '$1');
  out = out.replace(/(?<!\*)\*(?!\s)([^*\n]*?[^\s*])\*(?!\*)/g, '$1');
  out = out.replace(/(?<!\*)\*([^\s*])\*(?!\*)/g, '$1');
  out = out.replace(/(^|[\s([{"'])_([^_\n]+)_(?=$|[\s)\]}"'.,!?;:])/g, '$1$2');
  out = out.replace(/`([^`\n]+)`/g, '$1');
  return out;
}

/** Markers inside a fenced code block are shown as typed, so they are ordinary text there. */
function isInFence(state: EditorState, lineNumber: number): boolean {
  let fence: string | null = null;
  let n = 1;
  for (const text of state.doc.iterLines(1, lineNumber + 1)) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (fence !== null) {
      if (match?.[1]!.startsWith(fence) && match[2]!.trim() === '') {
        if (n === lineNumber) return true;
        fence = null;
      }
    } else if (match && !(match[1]![0] === '`' && match[2]!.includes('`'))) {
      fence = match[1]!;
    }
    n += 1;
  }
  return fence !== null;
}

/** `Enter` at the visible start of a heading moves it down whole, marker included. */
export function insertLineAboveHeading(view: EditorView): boolean {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (!main.empty || ranges.length > 1) return false;
  const line = state.doc.lineAt(main.head);
  const prefix = RE_HEADING_PREFIX.exec(line.text);
  if (!prefix || line.length === prefix[0].length || main.head !== line.from + prefix[0].length) return false;
  if (isInFence(state, line.number)) return false;
  view.dispatch({
    changes: { from: line.from, insert: '\n' },
    userEvent: 'input.format',
    scrollIntoView: true,
  });
  return true;
}

/**
 * Continues bullet, ordered, or task lists on `Enter` in formatted view,
 * and exits the list cleanly when pressing `Enter` on an empty list item.
 */
export function handleFormattedEnter(view: EditorView): boolean {
  const { state } = view;
  const main = state.selection.main;
  if (!main.empty || state.selection.ranges.length > 1) return false;
  const line = state.doc.lineAt(main.head);
  const relCol = main.head - line.from;
  if (!RE_ANY_LIST_PREFIX.test(line.text) || isInFence(state, line.number)) return false;

  const taskMatch = /^([ \t]*)([-*+][ \t]+\[[ xX]\][ \t]+)(.*)$/.exec(line.text);
  if (taskMatch) {
    const prefixLen = taskMatch[1]!.length + taskMatch[2]!.length;
    if (relCol < prefixLen) return false;
    if (taskMatch[3]!.trim().length === 0) {
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: taskMatch[1]! },
        selection: EditorSelection.cursor(line.from + taskMatch[1]!.length),
        userEvent: 'input.format',
      });
      return true;
    }
    const nextPrefix = `\n${taskMatch[1]!}- [ ] `;
    view.dispatch({
      changes: { from: main.from, to: main.to, insert: nextPrefix },
      selection: EditorSelection.cursor(main.from + nextPrefix.length),
      userEvent: 'input.format',
      scrollIntoView: true,
    });
    return true;
  }

  const bulletMatch = /^([ \t]*)([-*+][ \t]+)(.*)$/.exec(line.text);
  if (bulletMatch) {
    const prefixLen = bulletMatch[1]!.length + bulletMatch[2]!.length;
    if (relCol < prefixLen) return false;
    if (bulletMatch[3]!.trim().length === 0) {
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: bulletMatch[1]! },
        selection: EditorSelection.cursor(line.from + bulletMatch[1]!.length),
        userEvent: 'input.format',
      });
      return true;
    }
    const nextPrefix = `\n${bulletMatch[1]!}${bulletMatch[2]!}`;
    view.dispatch({
      changes: { from: main.from, to: main.to, insert: nextPrefix },
      selection: EditorSelection.cursor(main.from + nextPrefix.length),
      userEvent: 'input.format',
      scrollIntoView: true,
    });
    return true;
  }

  const orderedMatch = /^([ \t]*)(\d+)([.)])([ \t]+)(.*)$/.exec(line.text);
  if (orderedMatch) {
    const prefixLen =
      orderedMatch[1]!.length +
      orderedMatch[2]!.length +
      orderedMatch[3]!.length +
      orderedMatch[4]!.length;
    if (relCol < prefixLen) return false;
    if (orderedMatch[5]!.trim().length === 0) {
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: orderedMatch[1]! },
        selection: EditorSelection.cursor(line.from + orderedMatch[1]!.length),
        userEvent: 'input.format',
      });
      return true;
    }
    const nextNum = Number.parseInt(orderedMatch[2]!, 10) + 1;
    const nextPrefix = `\n${orderedMatch[1]!}${nextNum}${orderedMatch[3]!}${orderedMatch[4]!}`;
    view.dispatch({
      changes: { from: main.from, to: main.to, insert: nextPrefix },
      selection: EditorSelection.cursor(main.from + nextPrefix.length),
      userEvent: 'input.format',
      scrollIntoView: true,
    });
    return true;
  }

  return false;
}

/**
 * Handles `Backspace` cleanly in Live Formatted View:
 * - Behind a heading / blockquote / list prefix (or anywhere in a hidden one): demotes to plain body.
 *   A visible marker is edited like any other text from the inside.
 * - Immediately after a hidden closing inline marker (`**`, `~~`, `*`, `` ` ``): deletes the last visible char inside the span (or unwraps when empty) instead of leaving raw orphan syntax.
 */
export function handleFormattedBackspace(view: EditorView): boolean {
  const { state } = view;
  const main = state.selection.main;
  if (!main.empty || state.selection.ranges.length > 1) return false;
  const line = state.doc.lineAt(main.head);
  const relCol = main.head - line.from;

  // 1. Heading / quote / list prefix demotion when caret is at col 0 or right after hidden prefix
  const blockMatch =
    /^([ \t]*)(#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+\[[ xX]\][ \t]+|[-*+][ \t]+|\d+[.)][ \t]+)/.exec(
      line.text,
    );
  if (blockMatch) {
    const indentLen = blockMatch[1]!.length;
    const prefixEnd = indentLen + blockMatch[2]!.length;
    const marker = blockMatch[2]![0]!;
    const firstCol = /\d/.test(marker)
      ? prefixEnd
      : marker === '#' || marker === '>'
        ? indentLen
        : indentLen + 1;
    if (relCol >= firstCol && relCol <= prefixEnd) {
      if (isInFence(state, line.number)) return false;
      view.dispatch({
        changes: { from: line.from + indentLen, to: line.from + prefixEnd, insert: '' },
        selection: EditorSelection.cursor(line.from + indentLen),
        userEvent: 'delete.backward',
      });
      return true;
    }
  }

  // 2. Caret right after a hidden inline closing marker (`**hi**|`, `~~hi~~|`, `*hi*|`, `` `hi`| ``)
  if (relCol >= 3) {
    const before = line.text.slice(0, relCol);
    const patterns: Array<{ marker: string; re: RegExp }> = [
      { marker: '***', re: /\*\*\*([^*\n]+)\*\*\*$/ },
      { marker: '**', re: /(?<!\*)\*\*([^*\n]+)\*\*$/ },
      { marker: '~~', re: /~~([^~\n]+)~~$/ },
      { marker: '*', re: /(?<!\*)\*(?!\s)([^*\n]*?[^\s*])\*$|(?<!\*)\*([^\s*])\*$/ },
      { marker: '`', re: /`([^`\n]+)`$/ },
    ];
    for (const { marker, re } of patterns) {
      const m = re.exec(before);
      if (!m) continue;
      const inner = m[1] ?? m[2] ?? '';
      if (!inner) continue;
      if (isInFence(state, line.number)) return false;
      const spanFrom = line.from + m.index;
      const spanTo = main.head;
      const chars = Array.from(inner);
      if (chars.length <= 1) {
        // Removing last visible char removes the entire empty styled span cleanly.
        view.dispatch({
          changes: { from: spanFrom, to: spanTo, insert: '' },
          selection: EditorSelection.cursor(spanFrom),
          userEvent: 'delete.backward',
        });
      } else {
        const trimmed = chars.slice(0, -1).join('');
        const nextText = `${marker}${trimmed}${marker}`;
        view.dispatch({
          changes: { from: spanFrom, to: spanTo, insert: nextText },
          selection: EditorSelection.cursor(spanFrom + nextText.length),
          userEvent: 'delete.backward',
        });
      }
      return true;
    }
  }

  return false;
}

/**
 * Smart `Home` in Live Formatted View: moves caret to the start of visible text after a hidden
 * heading/quote/list prefix so the user never lands invisibly before `# `.
 */
export function handleFormattedHome(view: EditorView): boolean {
  const { state } = view;
  const main = state.selection.main;
  if (!main.empty || state.selection.ranges.length > 1) return false;
  const line = state.doc.lineAt(main.head);
  const blockMatch =
    /^([ \t]*)(#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+\[[ xX]\][ \t]+|[-*+][ \t]+|\d+[.)][ \t]+)/.exec(
      line.text,
    );
  if (!blockMatch || isInFence(state, line.number)) return false;
  const visibleStart = line.from + blockMatch[0].length;
  if (main.head === visibleStart) return false;
  view.dispatch({
    selection: EditorSelection.cursor(visibleStart),
    scrollIntoView: true,
  });
  return true;
}

/** Removes common Markdown block prefixes and inline emphasis markers from the target lines. */
export function clearMarkdownFormatting(view: EditTarget): boolean {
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
