import {
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  StateField,
  type Extension,
  type Range,
  type Text,
  type Transaction,
} from '@codemirror/state';
import { isolateHistory, redo, undo } from '@codemirror/commands';
import { getSearchQuery, searchPanelOpen } from '@codemirror/search';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { HIDDEN, deleteAcrossHidden, moveAcrossHidden } from './hiddenMarkers';
import {
  findFences,
  findTables,
  isFenced,
  trackBlocks,
  type TableBlock,
  type TextSpan,
} from './markdownBlocks';
import {
  findBalancedMarkdownLinks,
  handleFormattedBackspace,
  handleFormattedEnter,
  handleFormattedHome,
  insertLineAboveHeading,
  isSafeEditorLinkUrl,
} from './markdownHelpers';
import { appendCell, removeCell, rewriteCell, tableCells, type LineChange } from './markdownTable';

const MAX_LIVE_FORMAT_CHARS = 512 * 1024;

export interface LiveFormatLabels {
  addRow: string;
  addCol: string;
  delRow: string;
  delCol: string;
  delTable: string;
  tableAria: string;
  headerPlaceholder: string;
  cellPlaceholder: string;
  openLinkHint: string;
}

export interface LiveFormatOptions {
  getLabels: () => LiveFormatLabels;
  onOpenLink?: (url: string) => void;
  consumePendingTableFocus?: (tableFrom: number) => boolean;
  onFocusTableLine?: (lineNumber: number) => void;
}

/** Every table shown as a grid. */
export function parseGfmTables({ doc }: EditorState): TableBlock[] {
  return doc.length > MAX_LIVE_FORMAT_CHARS ? [] : findTables(doc, findFences(doc));
}

class BulletMarkerWidget extends WidgetType {
  eq(): boolean {
    return true;
  }
  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'ov-cm-fmt-bullet';
    span.setAttribute('aria-hidden', 'true');
    span.textContent = '•';
    return span;
  }
}

class TaskCheckboxWidget extends WidgetType {
  constructor(
    private readonly checked: boolean,
    private readonly bracketPos: number,
  ) {
    super();
  }

  eq(other: TaskCheckboxWidget): boolean {
    return this.checked === other.checked && this.bracketPos === other.bracketPos;
  }

  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = this.checked;
    input.className = 'ov-cm-fmt-checkbox';
    input.setAttribute('data-testid', 'editor-live-task-checkbox');
    input.addEventListener('mousedown', (e) => {
      e.preventDefault();
    });
    input.addEventListener('change', () => {
      const next = input.checked ? 'x' : ' ';
      const pos = this.bracketPos;
      if (pos >= 0 && pos < view.state.doc.length) {
        view.dispatch({
          changes: { from: pos, to: pos + 1, insert: next },
          userEvent: 'input.format',
        });
      }
    });
    return input;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

interface TableDomBinding {
  headers: string[];
  rows: string[][];
  renderedCols: number;
  renderedRows: number;
  /** Cell to return to when the grid is rebuilt around the focus. */
  lastCell?: string;
}

const tableDomBindings = new WeakMap<HTMLElement, TableDomBinding>();

function cellMatchesQuery(
  cellText: string,
  query: { search: string; caseSensitive: boolean; regexp: boolean; wholeWord: boolean; valid: boolean } | null,
): boolean {
  if (!query || !query.search || !query.valid || !cellText) return false;
  try {
    if (query.regexp) {
      const flags = query.caseSensitive ? '' : 'i';
      return new RegExp(query.search, flags).test(cellText);
    }
    const hay = query.caseSensitive ? cellText : cellText.toLowerCase();
    const needle = query.caseSensitive ? query.search : query.search.toLowerCase();
    if (!query.wholeWord) return hay.includes(needle);
    const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${esc}\\b`, query.caseSensitive ? '' : 'i').test(cellText);
  } catch {
    return false;
  }
}

interface TableSearchSnapshot {
  key: string;
  search: string;
  caseSensitive: boolean;
  regexp: boolean;
  wholeWord: boolean;
  valid: boolean;
}

function getActiveTableSearch(state: EditorState): TableSearchSnapshot | null {
  if (!searchPanelOpen(state)) return null;
  const q = getSearchQuery(state);
  if (!q.search || !q.valid) return null;
  return {
    key: `${q.search}\0${q.caseSensitive ? 1 : 0}${q.regexp ? 1 : 0}${q.wholeWord ? 1 : 0}`,
    search: q.search,
    caseSensitive: q.caseSensitive,
    regexp: q.regexp,
    wholeWord: q.wholeWord,
    valid: q.valid,
  };
}

function markMatchingCells(wrap: HTMLElement, search: TableSearchSnapshot | null): void {
  for (const input of wrap.querySelectorAll<HTMLInputElement>('.ov-cm-fmt-table-input')) {
    input.classList.toggle('ov-cm-fmt-table-input-match', cellMatchesQuery(input.value.trim(), search));
  }
}

/** Where the table shown by `wrap` is now: a heading, a separator, and its rows. */
function tableSpan(
  view: EditorView,
  wrap: HTMLElement,
  { rows }: TableDomBinding,
): TextSpan & { firstLine: number; lastLine: number } {
  const { doc } = view.state;
  const first = doc.lineAt(view.posAtDOM(wrap));
  const last = doc.line(Math.min(doc.lines, first.number + 1 + rows.length));
  return { from: first.from, to: last.to, firstLine: first.number, lastLine: last.number };
}

class EditableTableWidget extends WidgetType {
  constructor(
    /** `from` is where the table stood when it was parsed. Edits elsewhere move it since. */
    private readonly table: TableBlock,
    private readonly options: LiveFormatOptions,
  ) {
    super();
  }

  eq(other: EditableTableWidget): boolean {
    if (
      this.table.headers.length !== other.table.headers.length ||
      this.table.rows.length !== other.table.rows.length
    ) {
      return false;
    }
    for (let i = 0; i < this.table.headers.length; i += 1) {
      if (this.table.headers[i] !== other.table.headers[i]) return false;
    }
    for (let r = 0; r < this.table.rows.length; r += 1) {
      const rowA = this.table.rows[r]!;
      const rowB = other.table.rows[r]!;
      for (let c = 0; c < rowA.length; c += 1) {
        if (rowA[c] !== rowB[c]) return false;
      }
    }
    return true;
  }

  private editCell(
    view: EditorView,
    wrap: HTMLElement,
    rowOffset: number,
    col: number,
    value: string,
    event: Event,
  ): void {
    const binding = tableDomBindings.get(wrap);
    if (!binding) return;
    const { doc } = view.state;
    const line = doc.line(tableSpan(view, wrap, binding).firstLine + rowOffset);
    const change = rewriteCell(line.text, col, value);
    if (!change) return;
    // Keystrokes undo together. A paste or a formatting command is a step of its own.
    const typed = event instanceof InputEvent && event.inputType !== 'insertFromPaste';
    view.dispatch({
      changes: { from: line.from + change.from, to: line.from + change.to, insert: change.insert },
      userEvent: typed ? 'input.type' : 'input.format',
      annotations: typed ? undefined : isolateHistory.of('full'),
    });
  }

  /** Changes every line of the table in one undoable step. */
  private editLines(
    view: EditorView,
    wrap: HTMLElement,
    edit: (line: string, offset: number) => LineChange | null,
  ): void {
    const binding = tableDomBindings.get(wrap);
    if (!binding) return;
    const { doc } = view.state;
    const { firstLine, lastLine } = tableSpan(view, wrap, binding);
    const changes: LineChange[] = [];
    for (let n = firstLine; n <= lastLine; n += 1) {
      const line = doc.line(n);
      const change = edit(line.text, n - firstLine);
      if (change) {
        changes.push({ ...change, from: line.from + change.from, to: line.from + change.to });
      }
    }
    if (changes.length > 0) view.dispatch({ changes, userEvent: 'input.format' });
  }

  /** Commands that act on the editor's own selection must find it in the focused cell. */
  private syncSelectionToCell(view: EditorView, wrap: HTMLElement, rowOffset: number, col: number): void {
    const binding = tableDomBindings.get(wrap);
    if (!binding) return;
    const { doc } = view.state;
    const line = doc.line(Math.min(tableSpan(view, wrap, binding).firstLine + rowOffset, doc.lines));
    this.options.onFocusTableLine?.(line.number);
    const cell = tableCells(line.text)[col];
    view.dispatch({ selection: EditorSelection.cursor(cell ? line.from + cell.from : line.to) });
  }

  private attachCellNavigation(
    input: HTMLInputElement,
    view: EditorView,
    wrap: HTMLElement,
    isHeader: boolean,
    rowIdx: number,
    colIdx: number,
  ): void {
    input.addEventListener('focus', () => {
      // Header is line +0, separator is +1, body row i is +(2 + i)
      const binding = tableDomBindings.get(wrap);
      if (binding) binding.lastCell = input.dataset.testid;
      this.syncSelectionToCell(view, wrap, isHeader ? 0 : 2 + rowIdx, colIdx);
    });
    input.addEventListener('keydown', (e) => {
      const binding = tableDomBindings.get(wrap);
      if (!binding || e.isComposing) return;
      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (key === 'z' || (key === 'y' && !e.shiftKey))) {
        // The field's own history knows nothing of toolbar edits or other cells.
        e.preventDefault();
        (key === 'y' || e.shiftKey ? redo : undo)(view);
        if (!wrap.isConnected) view.focus();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        const afterPos = Math.min(tableSpan(view, wrap, binding).to + 1, view.state.doc.length);
        view.dispatch({ selection: EditorSelection.cursor(afterPos), scrollIntoView: true });
        view.focus();
        return;
      }
      if (e.key === 'ArrowUp') {
        if (isHeader) {
          e.preventDefault();
          const { from } = tableSpan(view, wrap, binding);
          if (from === 0) {
            // Table is at line 1: insert a blank paragraph above so the user can escape upward.
            view.dispatch({
              changes: { from: 0, insert: '\n' },
              selection: EditorSelection.cursor(0),
              userEvent: 'input.format',
              scrollIntoView: true,
            });
          } else {
            view.dispatch({ selection: EditorSelection.cursor(from - 1), scrollIntoView: true });
          }
          view.focus();
        } else if (rowIdx === 0) {
          e.preventDefault();
          wrap.querySelector<HTMLInputElement>(`[data-testid="editor-live-table-head-${colIdx}"]`)?.focus();
        } else {
          e.preventDefault();
          wrap.querySelector<HTMLInputElement>(`[data-testid="editor-live-table-cell-${rowIdx - 1}-${colIdx}"]`)?.focus();
        }
        return;
      }
      if (e.key === 'ArrowDown') {
        if (isHeader) {
          e.preventDefault();
          wrap.querySelector<HTMLInputElement>(`[data-testid="editor-live-table-cell-0-${colIdx}"]`)?.focus();
        } else if (rowIdx + 1 < binding.rows.length) {
          e.preventDefault();
          wrap.querySelector<HTMLInputElement>(`[data-testid="editor-live-table-cell-${rowIdx + 1}-${colIdx}"]`)?.focus();
        } else {
          e.preventDefault();
          const { to } = tableSpan(view, wrap, binding);
          if (to >= view.state.doc.length) {
            view.dispatch({
              changes: { from: view.state.doc.length, insert: '\n' },
              selection: EditorSelection.cursor(view.state.doc.length + 1),
              userEvent: 'input.format',
              scrollIntoView: true,
            });
          } else {
            view.dispatch({ selection: EditorSelection.cursor(to + 1), scrollIntoView: true });
          }
          view.focus();
        }
      }
    });
  }

  private renderContent(wrap: HTMLElement, view: EditorView): void {
    const binding = tableDomBindings.get(wrap);
    if (!binding) return;
    binding.renderedCols = binding.headers.length;
    binding.renderedRows = binding.rows.length;
    const labels = this.options.getLabels();
    wrap.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'ov-cm-fmt-table-box';
    wrap.appendChild(box);

    const scroll = document.createElement('div');
    scroll.className = 'ov-cm-fmt-table-scroll';
    const tableEl = document.createElement('table');
    tableEl.className = 'ov-cm-fmt-table';
    tableEl.setAttribute('aria-label', labels.tableAria);

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    binding.headers.forEach((hText, colIdx) => {
      const th = document.createElement('th');
      const input = document.createElement('input');
      input.type = 'text';
      input.value = hText;
      input.placeholder = `${labels.headerPlaceholder} ${colIdx + 1}`;
      input.className = 'ov-cm-fmt-table-input ov-cm-fmt-table-header-input';
      input.setAttribute('data-testid', `editor-live-table-head-${colIdx}`);
      this.attachCellNavigation(input, view, wrap, true, -1, colIdx);
      input.addEventListener('input', (e) => {
        this.editCell(view, wrap, 0, colIdx, input.value, e);
      });
      th.appendChild(input);
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    tableEl.appendChild(thead);

    const tbody = document.createElement('tbody');
    binding.rows.forEach((row, rowIdx) => {
      const tr = document.createElement('tr');
      row.forEach((cellText, colIdx) => {
        const td = document.createElement('td');
        const input = document.createElement('input');
        input.type = 'text';
        input.value = cellText;
        input.placeholder = labels.cellPlaceholder;
        input.className = 'ov-cm-fmt-table-input';
        input.setAttribute('data-testid', `editor-live-table-cell-${rowIdx}-${colIdx}`);
        this.attachCellNavigation(input, view, wrap, false, rowIdx, colIdx);
        input.addEventListener('input', (e) => {
          this.editCell(view, wrap, 2 + rowIdx, colIdx, input.value, e);
        });
        td.appendChild(input);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    tableEl.appendChild(tbody);
    scroll.appendChild(tableEl);
    box.appendChild(scroll);

    const controls = document.createElement('div');
    controls.className = 'ov-cm-fmt-table-controls';

    const makeBtn = (text: string, testId: string, disabled: boolean, onClick: () => void, danger = false) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = text;
      btn.disabled = disabled;
      btn.className = `ov-cm-fmt-table-btn${danger ? ' ov-cm-fmt-table-btn-danger' : ''}`;
      btn.setAttribute('data-testid', testId);
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      });
      return btn;
    };

    controls.appendChild(
      makeBtn(labels.addRow, 'editor-live-table-add-row', false, () => {
        const cur = tableDomBindings.get(wrap);
        if (!cur) return;
        const { from, to } = tableSpan(view, wrap, cur);
        const indent = /^[ \t]*/.exec(view.state.doc.lineAt(from).text)![0];
        view.dispatch({
          changes: { from: to, insert: `\n${indent}|${'  |'.repeat(cur.headers.length)}` },
          userEvent: 'input.format',
        });
      }),
    );
    controls.appendChild(
      makeBtn(labels.addCol, 'editor-live-table-add-col', binding.headers.length >= 10, () => {
        const cur = tableDomBindings.get(wrap);
        if (!cur || cur.headers.length >= 10) return;
        const cols = cur.headers.length;
        this.editLines(view, wrap, (line, offset) => appendCell(line, cols, offset === 1 ? '---' : ''));
      }),
    );
    controls.appendChild(
      makeBtn(labels.delRow, 'editor-live-table-del-row', binding.rows.length <= 1, () => {
        const cur = tableDomBindings.get(wrap);
        if (!cur || cur.rows.length <= 1) return;
        const { doc } = view.state;
        const last = doc.lineAt(tableSpan(view, wrap, cur).to);
        view.dispatch({
          changes: { from: doc.line(last.number - 1).to, to: last.to },
          userEvent: 'delete.format',
        });
      }),
    );
    controls.appendChild(
      makeBtn(labels.delCol, 'editor-live-table-del-col', binding.headers.length <= 2, () => {
        const cur = tableDomBindings.get(wrap);
        if (!cur || cur.headers.length <= 2) return;
        const col = cur.headers.length - 1;
        this.editLines(view, wrap, (line) => removeCell(line, col));
      }),
    );
    controls.appendChild(
      makeBtn(
        labels.delTable,
        'editor-live-table-del-table',
        false,
        () => {
          const cur = tableDomBindings.get(wrap);
          if (!cur) return;
          const doc = view.state.doc;
          let { from: delFrom, to: delTo } = tableSpan(view, wrap, cur);
          if (delTo < doc.length && doc.sliceString(delTo, delTo + 1) === '\n') {
            delTo += 1;
          } else if (delFrom > 0 && doc.sliceString(delFrom - 1, delFrom) === '\n') {
            delFrom -= 1;
          }
          view.dispatch({
            changes: { from: delFrom, to: delTo, insert: '' },
            selection: EditorSelection.cursor(delFrom),
            userEvent: 'delete.format',
            scrollIntoView: true,
          });
          view.focus();
        },
        true,
      ),
    );

    box.appendChild(controls);
    markMatchingCells(wrap, getActiveTableSearch(view.state));
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'ov-cm-fmt-table-wrap';
    wrap.setAttribute('data-testid', 'editor-live-table');
    tableDomBindings.set(wrap, {
      headers: this.table.headers,
      rows: this.table.rows,
      renderedCols: 0,
      renderedRows: 0,
    });
    this.renderContent(wrap, view);
    if (this.options.consumePendingTableFocus?.(this.table.from)) {
      queueMicrotask(() => {
        wrap.querySelector<HTMLInputElement>('[data-testid="editor-live-table-head-0"]')?.focus();
      });
    }
    return wrap;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const prev = tableDomBindings.get(dom);
    if (!prev) return false;
    const sameShape =
      prev.renderedCols === this.table.headers.length &&
      prev.renderedRows === this.table.rows.length;
    tableDomBindings.set(dom, {
      headers: this.table.headers,
      rows: this.table.rows,
      renderedCols: prev.renderedCols,
      renderedRows: prev.renderedRows,
      lastCell: prev.lastCell,
    });
    if (!sameShape) {
      const hadFocus = dom.contains(document.activeElement);
      this.renderContent(dom, view);
      if (hadFocus) {
        // Focusing dispatches, which has to wait until this update is over.
        queueMicrotask(() => {
          const cell =
            (prev.lastCell && dom.querySelector<HTMLElement>(`[data-testid="${prev.lastCell}"]`)) ||
            dom.querySelector<HTMLElement>('[data-testid="editor-live-table-head-0"]');
          cell?.focus();
        });
      }
      return true;
    }
    const sync = (inp: HTMLInputElement, val: string) => {
      // The focused field may hold spaces the source does not; anything else came from an undo.
      const shown = inp === document.activeElement ? inp.value.trim() : inp.value;
      if (shown === val) return;
      const caret = inp.selectionStart ?? val.length;
      inp.value = val;
      if (inp === document.activeElement) inp.setSelectionRange(caret, caret);
    };
    this.table.headers.forEach((val, c) => {
      const inp = dom.querySelector<HTMLInputElement>(`[data-testid="editor-live-table-head-${c}"]`);
      if (inp) sync(inp, val);
    });
    this.table.rows.forEach((row, r) => {
      row.forEach((val, c) => {
        const inp = dom.querySelector<HTMLInputElement>(
          `[data-testid="editor-live-table-cell-${r}-${c}"]`,
        );
        if (inp) sync(inp, val);
      });
    });
    markMatchingCells(dom, getActiveTableSearch(view.state));
    return true;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

// Strict CommonMark-style emphasis regex: never matches `* 3 *` (spaces next to asterisks in math expressions).
const INLINE_EMPHASIS_RE =
  /\*\*\*([^*\n]+)\*\*\*|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|(?<!\*)\*(?!\s)([^*\n]*?[^\s*])\*(?!\*)|(?<!\*)\*([^\s*])\*(?!\*)|`([^`\n]+)`/g;

function collectInlineDecorations(
  lineFrom: number,
  text: string,
  scanStart: number,
  scanEnd: number,
  out: Range<Decoration>[],
  openLinkHint: string,
  depth = 0,
): void {
  if (depth > 3 || scanStart >= scanEnd) return;
  const sub = text.slice(scanStart, scanEnd);

  // First extract balanced-parentheses Markdown links so URLs like `Rust_(programming_language)` stay intact.
  if (depth === 0 && sub.includes('](')) {
    const links = findBalancedMarkdownLinks(sub);
    if (links.length > 0) {
      let cursor = 0;
      for (const link of links) {
        if (link.start > cursor) {
          collectInlineDecorations(
            lineFrom,
            text,
            scanStart + cursor,
            scanStart + link.start,
            out,
            openLinkHint,
            depth + 1,
          );
        }
        const absStart = lineFrom + scanStart + link.start;
        const absLabelStart = lineFrom + scanStart + link.labelStart;
        const absLabelEnd = lineFrom + scanStart + link.labelEnd;
        const absEnd = lineFrom + scanStart + link.end;
        out.push(HIDDEN.range(absStart, absLabelStart));
        out.push(
          Decoration.mark({
            class: 'ov-cm-fmt-link',
            attributes: {
              title: openLinkHint ? `${link.url} (${openLinkHint})` : link.url,
              'data-ov-link-url': link.url,
            },
          }).range(absLabelStart, absLabelEnd),
        );
        out.push(HIDDEN.range(absLabelEnd, absEnd));
        cursor = link.end;
      }
      if (cursor < sub.length) {
        collectInlineDecorations(
          lineFrom,
          text,
          scanStart + cursor,
          scanEnd,
          out,
          openLinkHint,
          depth + 1,
        );
      }
      return;
    }
  }

  const re = new RegExp(INLINE_EMPHASIS_RE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(sub)) !== null) {
    const absMatchIdx = scanStart + match.index;
    const start = lineFrom + absMatchIdx;
    const end = start + match[0].length;

    if (match[1] !== undefined) {
      // ***bold+italic***
      out.push(HIDDEN.range(start, start + 3));
      out.push(
        Decoration.mark({ class: 'ov-cm-fmt-bold ov-cm-fmt-italic' }).range(start + 3, end - 3),
      );
      out.push(HIDDEN.range(end - 3, end));
      collectInlineDecorations(lineFrom, text, absMatchIdx + 3, absMatchIdx + match[0].length - 3, out, openLinkHint, depth + 1);
      continue;
    }

    if (match[2] !== undefined) {
      // **bold**
      out.push(HIDDEN.range(start, start + 2));
      out.push(Decoration.mark({ class: 'ov-cm-fmt-bold' }).range(start + 2, end - 2));
      out.push(HIDDEN.range(end - 2, end));
      collectInlineDecorations(lineFrom, text, absMatchIdx + 2, absMatchIdx + match[0].length - 2, out, openLinkHint, depth + 1);
      continue;
    }

    if (match[3] !== undefined) {
      // ~~strike~~
      out.push(HIDDEN.range(start, start + 2));
      out.push(Decoration.mark({ class: 'ov-cm-fmt-strike' }).range(start + 2, end - 2));
      out.push(HIDDEN.range(end - 2, end));
      collectInlineDecorations(lineFrom, text, absMatchIdx + 2, absMatchIdx + match[0].length - 2, out, openLinkHint, depth + 1);
      continue;
    }

    if (match[4] !== undefined || match[5] !== undefined) {
      // *italic*
      out.push(HIDDEN.range(start, start + 1));
      out.push(Decoration.mark({ class: 'ov-cm-fmt-italic' }).range(start + 1, end - 1));
      out.push(HIDDEN.range(end - 1, end));
      collectInlineDecorations(lineFrom, text, absMatchIdx + 1, absMatchIdx + match[0].length - 1, out, openLinkHint, depth + 1);
      continue;
    }

    if (match[6] !== undefined) {
      // `code`
      out.push(HIDDEN.range(start, start + 1));
      out.push(Decoration.mark({ class: 'ov-cm-fmt-code' }).range(start + 1, end - 1));
      out.push(HIDDEN.range(end - 1, end));
    }
  }
}

function buildInlineViewportDecorations(
  view: EditorView,
  { tables, fences }: LiveBlocks,
  openLinkHint: string,
): DecorationSet {
  const { doc } = view.state;
  if (doc.length > MAX_LIVE_FORMAT_CHARS) return Decoration.none;

  const ranges: Range<Decoration>[] = [];
  const seenLines = new Set<number>();

  for (const range of view.visibleRanges) {
    const startLine = doc.lineAt(range.from).number;
    const endLine = doc.lineAt(range.to).number;
    const inTable: TextSpan[] = [];
    tables.between(range.from, range.to, (from, to) => void inTable.push({ from, to }));
    for (let n = startLine; n <= endLine; n += 1) {
      if (seenLines.has(n)) continue;
      seenLines.add(n);
      const line = doc.line(n);
      if (isFenced(inTable, line.from) || isFenced(fences, line.from)) continue;
      const text = line.text;
      let scanStart = 0;

      // 1. Headings (# .. ######)
      const hMatch = /^([ \t]*)(#{1,6})([ \t]+)/.exec(text);
      if (hMatch) {
        const level = hMatch[2]!.length;
        const cls =
          level === 1
            ? 'ov-cm-fmt-h1'
            : level === 2
              ? 'ov-cm-fmt-h2'
              : level === 3
                ? 'ov-cm-fmt-h3'
                : 'ov-cm-fmt-h4';
        ranges.push(Decoration.line({ attributes: { class: cls } }).range(line.from));
        const hideFrom = line.from + hMatch[1]!.length;
        const hideTo = hideFrom + hMatch[2]!.length + hMatch[3]!.length;
        ranges.push(HIDDEN.range(hideFrom, hideTo));
        scanStart = hMatch[0].length;
      } else {
        // 2. Blockquote
        const qMatch = /^([ \t]*)(>[ \t]?)/.exec(text);
        if (qMatch) {
          ranges.push(Decoration.line({ attributes: { class: 'ov-cm-fmt-quote' } }).range(line.from));
          const hideFrom = line.from + qMatch[1]!.length;
          const hideTo = hideFrom + qMatch[2]!.length;
          ranges.push(HIDDEN.range(hideFrom, hideTo));
          scanStart = qMatch[0].length;
        } else {
          // 3. Task list (- [ ] / - [x])
          const tMatch = /^([ \t]*)([-*+][ \t]+\[([ xX])\][ \t]+)/.exec(text);
          if (tMatch) {
            const checked = tMatch[3]!.toLowerCase() === 'x';
            const prefixFrom = line.from + tMatch[1]!.length;
            const prefixTo = prefixFrom + tMatch[2]!.length;
            const bracketIdx = text.indexOf('[', tMatch[1]!.length) + 1;
            ranges.push(
              Decoration.replace({
                widget: new TaskCheckboxWidget(checked, line.from + bracketIdx),
              }).range(prefixFrom, prefixTo),
            );
            scanStart = tMatch[0].length;
            if (checked && scanStart < text.length) {
              ranges.push(
                Decoration.mark({ class: 'ov-cm-fmt-task-done' }).range(line.from + scanStart, line.to),
              );
            }
          } else {
            // 4. Bullet list (- / * / +)
            const bMatch = /^([ \t]*)([-*+])([ \t]+)/.exec(text);
            if (bMatch) {
              const markerFrom = line.from + bMatch[1]!.length;
              const markerTo = markerFrom + bMatch[2]!.length;
              ranges.push(
                Decoration.replace({ widget: new BulletMarkerWidget() }).range(markerFrom, markerTo),
              );
              scanStart = bMatch[0].length;
            } else {
              // 5. Ordered list (1. )
              const oMatch = /^([ \t]*)(\d+[.)])([ \t]+)/.exec(text);
              if (oMatch) {
                const markerFrom = line.from + oMatch[1]!.length;
                const markerTo = markerFrom + oMatch[2]!.length;
                ranges.push(
                  Decoration.mark({ class: 'ov-cm-fmt-ol-num' }).range(markerFrom, markerTo),
                );
                scanStart = oMatch[0].length;
              }
            }
          }
        }
      }

      // 6. Inline formatting markers (links, bold, italic, strikethrough, inline code)
      collectInlineDecorations(line.from, text, scanStart, text.length, ranges, openLinkHint);
    }
  }

  return Decoration.set(ranges, true);
}

const liveFormatTheme = EditorView.theme({
  '.cm-content[data-ov-live-format="true"]': {
    fontFamily: '"Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, -apple-system, sans-serif',
  },
  '.cm-line.ov-cm-fmt-h1': {
    fontSize: '1.75em',
    fontWeight: '700',
    lineHeight: '1.35',
    paddingTop: '0.25em',
    paddingBottom: '0.15em',
    textDecoration: 'none',
  },
  '.cm-line.ov-cm-fmt-h2': {
    fontSize: '1.4em',
    fontWeight: '700',
    lineHeight: '1.4',
    paddingTop: '0.2em',
    paddingBottom: '0.1em',
    textDecoration: 'none',
  },
  '.cm-line.ov-cm-fmt-h3': {
    fontSize: '1.18em',
    fontWeight: '600',
    lineHeight: '1.45',
    paddingTop: '0.15em',
    textDecoration: 'none',
  },
  '.cm-line.ov-cm-fmt-h4': {
    fontSize: '1.05em',
    fontWeight: '600',
    textDecoration: 'none',
  },
  '.cm-line.ov-cm-fmt-quote': {
    borderInlineStart: '3px solid var(--ov-accent)',
    paddingInlineStart: '0.75em',
    color: 'var(--ov-muted)',
    fontStyle: 'italic',
  },
  '.ov-cm-fmt-bold': {
    fontWeight: '700',
  },
  '.ov-cm-fmt-italic': {
    fontStyle: 'italic',
  },
  '.ov-cm-fmt-strike': {
    textDecoration: 'line-through',
    opacity: '0.8',
  },
  '.ov-cm-fmt-code': {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    backgroundColor: 'var(--ov-surface)',
    border: '1px solid var(--ov-border-subtle)',
    borderRadius: '3px',
    padding: '0 3px',
    fontSize: '0.92em',
  },
  '.ov-cm-fmt-link': {
    color: 'var(--ov-log-info)',
    textDecoration: 'underline',
    textUnderlineOffset: '2px',
    cursor: 'pointer',
  },
  '.ov-cm-fmt-bullet': {
    display: 'inline-block',
    width: '0.85em',
    textAlign: 'center',
    fontWeight: '700',
    color: 'var(--ov-accent)',
  },
  '.ov-cm-fmt-ol-num': {
    fontVariantNumeric: 'tabular-nums',
    fontWeight: '600',
    color: 'var(--ov-muted)',
  },
  '.ov-cm-fmt-checkbox': {
    verticalAlign: 'middle',
    marginInlineEnd: '0.45em',
    accentColor: 'var(--ov-accent)',
    cursor: 'pointer',
  },
  '.ov-cm-fmt-task-done': {
    textDecoration: 'line-through',
    color: 'var(--ov-muted)',
  },
  // CodeMirror does not see margins of a block: every line number below would be off by them.
  '.ov-cm-fmt-table-wrap': {
    padding: '0.4em 0',
  },
  '.ov-cm-fmt-table-box': {
    border: '1px solid var(--ov-border)',
    borderRadius: '6px',
    backgroundColor: 'var(--ov-surface)',
    overflow: 'hidden',
  },
  '.ov-cm-fmt-table-scroll': {
    overflowX: 'auto',
    maxWidth: '100%',
  },
  '.ov-cm-fmt-table': {
    width: '100%',
    borderCollapse: 'collapse',
    fontSize: '0.95em',
  },
  '.ov-cm-fmt-table th, .ov-cm-fmt-table td': {
    borderBottom: '1px solid var(--ov-border-subtle)',
    borderInlineEnd: '1px solid var(--ov-border-subtle)',
    padding: '0',
    minWidth: '88px',
  },
  '.ov-cm-fmt-table th:last-child, .ov-cm-fmt-table td:last-child': {
    borderInlineEnd: 'none',
  },
  '.ov-cm-fmt-table th': {
    backgroundColor: 'var(--ov-chrome)',
  },
  '.ov-cm-fmt-table-input': {
    display: 'block',
    width: '100%',
    border: 'none',
    background: 'transparent',
    color: 'var(--ov-fg)',
    padding: '5px 8px',
    font: 'inherit',
    outline: 'none',
  },
  '.ov-cm-fmt-table-input:focus': {
    backgroundColor: 'var(--ov-accent-soft)',
  },
  '.ov-cm-fmt-table-input-match': {
    backgroundColor: 'var(--ov-hit-bg)',
    boxShadow: 'inset 0 0 0 1px var(--ov-log-warn)',
  },
  '.ov-cm-fmt-table-header-input': {
    fontWeight: '600',
  },
  '.ov-cm-fmt-table-controls': {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '4px',
    padding: '4px 6px',
    backgroundColor: 'var(--ov-chrome)',
    borderTop: '1px solid var(--ov-border-subtle)',
    opacity: '0.55',
    transition: 'opacity 120ms ease',
  },
  '.ov-cm-fmt-table-wrap:hover .ov-cm-fmt-table-controls, .ov-cm-fmt-table-wrap:focus-within .ov-cm-fmt-table-controls': {
    opacity: '1',
  },
  '.ov-cm-fmt-table-btn': {
    fontSize: '11px',
    lineHeight: '1.2',
    padding: '2px 7px',
    borderRadius: '4px',
    border: '1px solid var(--ov-border)',
    backgroundColor: 'var(--ov-surface)',
    color: 'var(--ov-fg)',
    cursor: 'pointer',
  },
  '.ov-cm-fmt-table-btn:hover:not(:disabled)': {
    backgroundColor: 'var(--ov-surface-hover)',
  },
  '.ov-cm-fmt-table-btn-danger': {
    marginInlineStart: 'auto',
    color: 'var(--ov-danger)',
  },
  '.ov-cm-fmt-table-btn:disabled': {
    opacity: '0.45',
    cursor: 'default',
  },
});

/**
 * Creates a CodeMirror 6 extension rendering Win11-Notepad-style formatted visual view
 * (rich headings, hidden markers for bold/italic/strike/links, bullet dots, clickable task
 * checkboxes, and directly editable GFM grid tables) backed by standard plain text.
 */
export function createLiveFormatExtension(
  optionsOrGetLabels: LiveFormatOptions | (() => LiveFormatLabels),
): Extension {
  const options: LiveFormatOptions =
    typeof optionsOrGetLabels === 'function'
      ? { getLabels: optionsOrGetLabels }
      : optionsOrGetLabels;

  const blockField = StateField.define<LiveBlocks>({
    create: (state) => findBlocks(state.doc, options),
    update: (value, tr) => (tr.docChanged ? updateBlocks(value, tr, options) : value),
    provide: (f) => EditorView.decorations.from(f, (v) => v.tables),
  });

  const inlinePlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = this.build(view);
      }
      build(view: EditorView) {
        return buildInlineViewportDecorations(
          view,
          view.state.field(blockField),
          options.getLabels().openLinkHint,
        );
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) this.decorations = this.build(update.view);
        // Tables drawn from now on look the search up themselves.
        const search = getActiveTableSearch(update.state);
        if (search?.key !== getActiveTableSearch(update.startState)?.key) {
          for (const wrap of update.view.contentDOM.querySelectorAll<HTMLElement>('.ov-cm-fmt-table-wrap')) {
            markMatchingCells(wrap, search);
          }
        }
      }
    },
    { decorations: (v) => v.decorations },
  );

  const linkClickHandler = EditorView.domEventHandlers({
    click(event) {
      if (!(event.ctrlKey || event.metaKey)) return false;
      const target = (event.target as HTMLElement | null)?.closest?.<HTMLElement>('[data-ov-link-url]');
      const url = target?.getAttribute('data-ov-link-url')?.trim();
      if (!url || !isSafeEditorLinkUrl(url) || !options.onOpenLink) return false;
      event.preventDefault();
      event.stopPropagation();
      options.onOpenLink(url);
      return true;
    },
  });

  // Past the size limit nothing is hidden, so the keys must not act as if it were.
  const whileHidden = (run: (view: EditorView) => boolean) => (view: EditorView) =>
    view.state.doc.length <= MAX_LIVE_FORMAT_CHARS && run(view);
  const hidden = (view: EditorView) => view.plugin(inlinePlugin)?.decorations ?? Decoration.none;
  const move = (forward: boolean, options: { byGroup?: boolean; extend?: boolean } = {}) =>
    (view: EditorView) => moveAcrossHidden(view, hidden(view), forward, options);
  const remove = (forward: boolean) => (view: EditorView) =>
    deleteAcrossHidden(view, hidden(view), forward);
  const arrow = (side: 'Left' | 'Right', forward: boolean) => [
    { key: `Arrow${side}`, run: move(forward), shift: move(forward, { extend: true }) },
    {
      key: `Ctrl-Arrow${side}`,
      mac: `Alt-Arrow${side}`,
      run: move(forward, { byGroup: true }),
      shift: move(forward, { byGroup: true, extend: true }),
    },
  ];
  const liveKeymap = Prec.high(
    keymap.of([
      { key: 'Enter', run: whileHidden(insertLineAboveHeading) },
      { key: 'Enter', run: handleFormattedEnter },
      { key: 'Backspace', run: whileHidden(handleFormattedBackspace) },
      { key: 'Backspace', run: remove(false) },
      { key: 'Delete', run: remove(true) },
      { key: 'Home', run: whileHidden(handleFormattedHome) },
      ...arrow('Left', false),
      ...arrow('Right', true),
    ]),
  );

  // In front of a hidden heading or quote marker looks the same as behind it, but text typed
  // there would end up before the marker and break it.
  const behindPrefix = EditorState.transactionFilter.of((tr) => {
    if (!tr.selection || tr.docChanged || !tr.isUserEvent('select')) return tr;
    const { main, ranges } = tr.newSelection;
    if (ranges.length > 1 || !main.empty || tr.newDoc.length > MAX_LIVE_FORMAT_CHARS) return tr;
    const line = tr.newDoc.lineAt(main.head);
    const prefix = /^([ \t]*)(?:#{1,6}[ \t]+|>[ \t]?)/.exec(line.text);
    if (!prefix || main.head !== line.from + prefix[1]!.length) return tr;
    if (isFenced(tr.startState.field(blockField).fences, line.from)) return tr;
    return [tr, { selection: EditorSelection.cursor(line.from + prefix[0].length), sequential: true }];
  });

  return [
    liveFormatTheme,
    EditorView.contentAttributes.of({ 'data-ov-live-format': 'true' }),
    blockField,
    inlinePlugin,
    linkClickHandler,
    liveKeymap,
    behindPrefix,
  ];
}

interface LiveBlocks {
  /** One block widget in place of each table. */
  tables: DecorationSet;
  fences: TextSpan[];
}

const NO_BLOCKS: LiveBlocks = { tables: Decoration.none, fences: [] };

function tableDecorations(tables: TableBlock[], options: LiveFormatOptions): Range<Decoration>[] {
  return tables.map((table) =>
    Decoration.replace({ block: true, widget: new EditableTableWidget(table, options) }).range(
      table.from,
      table.to,
    ),
  );
}

function findBlocks(doc: Text, options: LiveFormatOptions): LiveBlocks {
  if (doc.length > MAX_LIVE_FORMAT_CHARS) return NO_BLOCKS;
  const fences = findFences(doc);
  return { tables: Decoration.set(tableDecorations(findTables(doc, fences), options)), fences };
}

function updateBlocks(value: LiveBlocks, tr: Transaction, options: LiveFormatOptions): LiveBlocks {
  const doc = tr.newDoc;
  const tooLong =
    doc.length > MAX_LIVE_FORMAT_CHARS || tr.startState.doc.length > MAX_LIVE_FORMAT_CHARS;
  const change = tooLong ? null : trackBlocks(tr, value.fences);
  if (!change) return findBlocks(doc, options);
  const { fences, firstLine, lastLine } = change;
  return {
    fences,
    tables: value.tables.map(tr.changes).update({
      filterFrom: doc.line(firstLine).from,
      filterTo: doc.line(lastLine).to,
      filter: () => false,
      add: tableDecorations(findTables(doc, fences, firstLine, lastLine), options),
    }),
  };
}

export type LiveFormatCompartment = Compartment;
