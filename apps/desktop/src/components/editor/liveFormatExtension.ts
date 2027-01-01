import {
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  RangeSetBuilder,
  StateField,
  type Extension,
  type Range,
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
import {
  findBalancedMarkdownLinks,
  handleFormattedBackspace,
  handleFormattedEnter,
  handleFormattedHome,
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

interface ParsedTableBlock {
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  headers: string[];
  rows: string[][];
}

const RE_TABLE_SEP = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

/** Scans the document for valid GFM tables outside fenced code blocks. */
export function parseGfmTables(state: EditorState): ParsedTableBlock[] {
  const { doc } = state;
  if (doc.length > MAX_LIVE_FORMAT_CHARS) return [];
  const tables: ParsedTableBlock[] = [];
  let fence: string | null = null;
  let lineNum = 1;

  while (lineNum <= doc.lines) {
    const line = doc.line(lineNum);
    const raw = line.text;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
    if (fence !== null) {
      if (fenceMatch?.[1]!.startsWith(fence) && fenceMatch[2]!.trim() === '') fence = null;
      lineNum += 1;
      continue;
    }
    if (fenceMatch && !(fenceMatch[1]![0] === '`' && fenceMatch[2]!.includes('`'))) {
      fence = fenceMatch[1]!;
      lineNum += 1;
      continue;
    }

    if (lineNum + 1 <= doc.lines && raw.includes('|')) {
      const sepLine = doc.line(lineNum + 1);
      if (RE_TABLE_SEP.test(sepLine.text)) {
        const headers = tableCells(raw).map((cell) => cell.text);
        if (headers.length >= 2) {
          const cols = headers.length;
          const rows: string[][] = [];
          let endLine = lineNum + 1;
          let probe = lineNum + 2;
          while (probe <= doc.lines) {
            const body = doc.line(probe);
            if (!body.text.includes('|') || body.text.trim() === '') break;
            const cells = tableCells(body.text);
            rows.push(Array.from({ length: cols }, (_, i) => cells[i]?.text ?? ''));
            endLine = probe;
            probe += 1;
          }
          tables.push({
            from: line.from,
            to: doc.line(endLine).to,
            startLine: lineNum,
            endLine,
            headers,
            rows,
          });
          lineNum = endLine + 1;
          continue;
        }
      }
    }
    lineNum += 1;
  }
  return tables;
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
  from: number;
  to: number;
  headers: string[];
  rows: string[][];
  renderedCols: number;
  renderedRows: number;
  searchKey: string;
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

class EditableTableWidget extends WidgetType {
  constructor(
    private readonly table: ParsedTableBlock,
    private readonly options: LiveFormatOptions,
    private readonly activeSearch: TableSearchSnapshot | null,
  ) {
    super();
  }

  eq(other: EditableTableWidget): boolean {
    if (
      this.table.from !== other.table.from ||
      this.table.to !== other.table.to ||
      this.table.headers.length !== other.table.headers.length ||
      this.table.rows.length !== other.table.rows.length ||
      (this.activeSearch?.key ?? '') !== (other.activeSearch?.key ?? '')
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
    const line = doc.line(doc.lineAt(binding.from).number + rowOffset);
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
    const first = doc.lineAt(binding.from).number;
    const last = doc.lineAt(binding.to).number;
    const changes: LineChange[] = [];
    for (let n = first; n <= last; n += 1) {
      const line = doc.line(n);
      const change = edit(line.text, n - first);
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
    const line = doc.line(Math.min(doc.lineAt(binding.from).number + rowOffset, doc.lines));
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
        const afterPos = Math.min(binding.to + 1, view.state.doc.length);
        view.dispatch({ selection: EditorSelection.cursor(afterPos), scrollIntoView: true });
        view.focus();
        return;
      }
      if (e.key === 'ArrowUp') {
        if (isHeader) {
          e.preventDefault();
          if (binding.from === 0) {
            // Table is at line 1: insert a blank paragraph above so the user can escape upward.
            view.dispatch({
              changes: { from: 0, insert: '\n' },
              selection: EditorSelection.cursor(0),
              userEvent: 'input.format',
              scrollIntoView: true,
            });
          } else {
            const prevPos = Math.max(0, binding.from - 1);
            view.dispatch({ selection: EditorSelection.cursor(prevPos), scrollIntoView: true });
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
          if (binding.to >= view.state.doc.length) {
            view.dispatch({
              changes: { from: view.state.doc.length, insert: '\n' },
              selection: EditorSelection.cursor(view.state.doc.length + 1),
              userEvent: 'input.format',
              scrollIntoView: true,
            });
          } else {
            const nextPos = Math.min(binding.to + 1, view.state.doc.length);
            view.dispatch({ selection: EditorSelection.cursor(nextPos), scrollIntoView: true });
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
      input.className = `ov-cm-fmt-table-input ov-cm-fmt-table-header-input${
        cellMatchesQuery(hText, this.activeSearch) ? ' ov-cm-fmt-table-input-match' : ''
      }`;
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
        input.className = `ov-cm-fmt-table-input${
          cellMatchesQuery(cellText, this.activeSearch) ? ' ov-cm-fmt-table-input-match' : ''
        }`;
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
    wrap.appendChild(scroll);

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
        const indent = /^[ \t]*/.exec(view.state.doc.lineAt(cur.from).text)![0];
        view.dispatch({
          changes: { from: cur.to, insert: `\n${indent}|${'  |'.repeat(cur.headers.length)}` },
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
        const last = doc.lineAt(cur.to);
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
          let delFrom = cur.from;
          let delTo = cur.to;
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

    wrap.appendChild(controls);
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'ov-cm-fmt-table-wrap';
    wrap.setAttribute('data-testid', 'editor-live-table');
    wrap.setAttribute('data-table-from', String(this.table.from));
    tableDomBindings.set(wrap, {
      from: this.table.from,
      to: this.table.to,
      headers: [...this.table.headers],
      rows: this.table.rows.map((r) => [...r]),
      renderedCols: 0,
      renderedRows: 0,
      searchKey: this.activeSearch?.key ?? '',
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
    dom.setAttribute('data-table-from', String(this.table.from));
    const sameShape =
      prev.renderedCols === this.table.headers.length &&
      prev.renderedRows === this.table.rows.length;
    tableDomBindings.set(dom, {
      from: this.table.from,
      to: this.table.to,
      headers: [...this.table.headers],
      rows: this.table.rows.map((r) => [...r]),
      renderedCols: prev.renderedCols,
      renderedRows: prev.renderedRows,
      searchKey: this.activeSearch?.key ?? '',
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
      if (inp) {
        sync(inp, val);
        inp.classList.toggle('ov-cm-fmt-table-input-match', cellMatchesQuery(val, this.activeSearch));
      }
    });
    this.table.rows.forEach((row, r) => {
      row.forEach((val, c) => {
        const inp = dom.querySelector<HTMLInputElement>(
          `[data-testid="editor-live-table-cell-${r}-${c}"]`,
        );
        if (inp) {
          sync(inp, val);
          inp.classList.toggle('ov-cm-fmt-table-input-match', cellMatchesQuery(val, this.activeSearch));
        }
      });
    });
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
        out.push(Decoration.replace({}).range(absStart, absLabelStart));
        out.push(
          Decoration.mark({
            class: 'ov-cm-fmt-link',
            attributes: {
              title: openLinkHint ? `${link.url} (${openLinkHint})` : link.url,
              'data-ov-link-url': link.url,
            },
          }).range(absLabelStart, absLabelEnd),
        );
        out.push(Decoration.replace({}).range(absLabelEnd, absEnd));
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
      out.push(Decoration.replace({}).range(start, start + 3));
      out.push(
        Decoration.mark({ class: 'ov-cm-fmt-bold ov-cm-fmt-italic' }).range(start + 3, end - 3),
      );
      out.push(Decoration.replace({}).range(end - 3, end));
      collectInlineDecorations(lineFrom, text, absMatchIdx + 3, absMatchIdx + match[0].length - 3, out, openLinkHint, depth + 1);
      continue;
    }

    if (match[2] !== undefined) {
      // **bold**
      out.push(Decoration.replace({}).range(start, start + 2));
      out.push(Decoration.mark({ class: 'ov-cm-fmt-bold' }).range(start + 2, end - 2));
      out.push(Decoration.replace({}).range(end - 2, end));
      collectInlineDecorations(lineFrom, text, absMatchIdx + 2, absMatchIdx + match[0].length - 2, out, openLinkHint, depth + 1);
      continue;
    }

    if (match[3] !== undefined) {
      // ~~strike~~
      out.push(Decoration.replace({}).range(start, start + 2));
      out.push(Decoration.mark({ class: 'ov-cm-fmt-strike' }).range(start + 2, end - 2));
      out.push(Decoration.replace({}).range(end - 2, end));
      collectInlineDecorations(lineFrom, text, absMatchIdx + 2, absMatchIdx + match[0].length - 2, out, openLinkHint, depth + 1);
      continue;
    }

    if (match[4] !== undefined || match[5] !== undefined) {
      // *italic*
      out.push(Decoration.replace({}).range(start, start + 1));
      out.push(Decoration.mark({ class: 'ov-cm-fmt-italic' }).range(start + 1, end - 1));
      out.push(Decoration.replace({}).range(end - 1, end));
      collectInlineDecorations(lineFrom, text, absMatchIdx + 1, absMatchIdx + match[0].length - 1, out, openLinkHint, depth + 1);
      continue;
    }

    if (match[6] !== undefined) {
      // `code`
      out.push(Decoration.replace({}).range(start, start + 1));
      out.push(Decoration.mark({ class: 'ov-cm-fmt-code' }).range(start + 1, end - 1));
      out.push(Decoration.replace({}).range(end - 1, end));
    }
  }
}

function buildInlineViewportDecorations(
  view: EditorView,
  tableLineSet: Set<number>,
  openLinkHint: string,
): DecorationSet {
  const { doc } = view.state;
  if (doc.length > MAX_LIVE_FORMAT_CHARS) return Decoration.none;

  const ranges: Range<Decoration>[] = [];
  const seenLines = new Set<number>();

  // Track fenced code blocks accurately up to the end of visible ranges.
  let maxVisibleLine = 1;
  for (const r of view.visibleRanges) {
    maxVisibleLine = Math.max(maxVisibleLine, doc.lineAt(r.to).number);
  }
  const fencedLines = new Set<number>();
  let activeFence: string | null = null;
  for (let n = 1; n <= maxVisibleLine; n += 1) {
    const raw = doc.line(n).text;
    const fm = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
    if (activeFence !== null) {
      fencedLines.add(n);
      if (fm?.[1]!.startsWith(activeFence) && fm[2]!.trim() === '') activeFence = null;
      continue;
    }
    if (fm && !(fm[1]![0] === '`' && fm[2]!.includes('`'))) {
      activeFence = fm[1]!;
      fencedLines.add(n);
    }
  }

  for (const range of view.visibleRanges) {
    const startLine = doc.lineAt(range.from).number;
    const endLine = doc.lineAt(range.to).number;
    for (let n = startLine; n <= endLine; n += 1) {
      if (seenLines.has(n) || tableLineSet.has(n) || fencedLines.has(n)) continue;
      seenLines.add(n);
      const line = doc.line(n);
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
        ranges.push(Decoration.replace({}).range(hideFrom, hideTo));
        scanStart = hMatch[0].length;
      } else {
        // 2. Blockquote
        const qMatch = /^([ \t]*)(>[ \t]?)/.exec(text);
        if (qMatch) {
          ranges.push(Decoration.line({ attributes: { class: 'ov-cm-fmt-quote' } }).range(line.from));
          const hideFrom = line.from + qMatch[1]!.length;
          const hideTo = hideFrom + qMatch[2]!.length;
          ranges.push(Decoration.replace({}).range(hideFrom, hideTo));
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
  '.ov-cm-fmt-table-wrap': {
    margin: '0.4em 0',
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

  const tableField = StateField.define<{
    decorations: DecorationSet;
    lineSet: Set<number>;
    searchKey: string;
  }>({
    create(state) {
      return computeTables(state, options);
    },
    update(value, tr) {
      const nextSearchKey = getActiveTableSearch(tr.state)?.key ?? '';
      if (!tr.docChanged && nextSearchKey === value.searchKey) return value;
      return computeTables(tr.state, options);
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.decorations),
  });

  const inlinePlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        const lineSet = view.state.field(tableField).lineSet;
        this.decorations = buildInlineViewportDecorations(
          view,
          lineSet,
          options.getLabels().openLinkHint,
        );
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) {
          const lineSet = update.state.field(tableField).lineSet;
          this.decorations = buildInlineViewportDecorations(
            update.view,
            lineSet,
            options.getLabels().openLinkHint,
          );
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
  const liveKeymap = Prec.high(
    keymap.of([
      { key: 'Enter', run: handleFormattedEnter },
      { key: 'Backspace', run: whileHidden(handleFormattedBackspace) },
      { key: 'Home', run: whileHidden(handleFormattedHome) },
    ]),
  );

  return [
    liveFormatTheme,
    EditorView.contentAttributes.of({ 'data-ov-live-format': 'true' }),
    tableField,
    inlinePlugin,
    linkClickHandler,
    liveKeymap,
  ];
}

function computeTables(
  state: EditorState,
  options: LiveFormatOptions,
): { decorations: DecorationSet; lineSet: Set<number>; searchKey: string } {
  const activeSearch = getActiveTableSearch(state);
  const searchKey = activeSearch?.key ?? '';
  const tables = parseGfmTables(state);
  const lineSet = new Set<number>();
  if (tables.length === 0) {
    return { decorations: Decoration.none, lineSet, searchKey };
  }
  const builder = new RangeSetBuilder<Decoration>();
  for (const t of tables) {
    for (let n = t.startLine; n <= t.endLine; n += 1) lineSet.add(n);
    builder.add(
      t.from,
      t.to,
      Decoration.replace({
        block: true,
        widget: new EditableTableWidget(t, options, activeSearch),
      }),
    );
  }
  return { decorations: builder.finish(), lineSet, searchKey };
}

export type LiveFormatCompartment = Compartment;
