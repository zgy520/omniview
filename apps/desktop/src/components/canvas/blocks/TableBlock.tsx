import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import {
  fitsCanvasPayload,
  MAX_CANVAS_PAYLOAD_BYTES,
  MAX_TABLE_COLS,
  MAX_TABLE_ROWS,
  parseTablePayload,
  patchJson,
} from '../blockSchemas';
import { parseCells, pasteCells } from '../tableClipboard';

export interface TableUndoHandle {
  undo: () => boolean;
  redo: () => boolean;
}

export interface TableBlockProps {
  payloadJson: string;
  editing: boolean;
  undoHandleRef?: MutableRefObject<TableUndoHandle | null>;
  onLocalHistoryChange?: (state: { canUndo: boolean; canRedo: boolean }) => void;
  onCanvasUndo?: () => void;
  onCanvasRedo?: () => void;
  onChangePayload: (nextJson: string) => void;
  onExitEdit: () => void;
  onPasteRejected?: () => void;
  onAutoHeight?: (neededHeight: number) => void;
}

function isImeKey(ev: React.KeyboardEvent): boolean {
  return ev.nativeEvent.isComposing || ev.nativeEvent.keyCode === 229 || ev.key === 'Process';
}

function parseHtmlTable(html: string): string[][] | null {
  if (!html || !/<table[\s>]/i.test(html) || typeof DOMParser === 'undefined') return null;
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const table = doc.querySelector('table');
    if (!table) return null;
    const rows: string[][] = [];
    const trs = table.querySelectorAll('tr');
    for (const tr of trs) {
      if (rows.length >= MAX_TABLE_ROWS) return null;
      const cells = Array.from(tr.querySelectorAll(':scope > th, :scope > td')).map((el) =>
        (el.textContent ?? '').replace(/\r\n?/g, '\n').trim(),
      );
      if (cells.length === 0) continue;
      if (cells.length > MAX_TABLE_COLS) return null;
      rows.push(cells);
    }
    return rows.length > 0 ? rows : null;
  } catch {
    return null;
  }
}

export const TableBlock = memo(function TableBlock({
  payloadJson,
  editing,
  undoHandleRef,
  onLocalHistoryChange,
  onCanvasUndo,
  onCanvasRedo,
  onChangePayload,
  onExitEdit,
  onAutoHeight,
  onPasteRejected,
}: TableBlockProps) {
  const { t } = useTranslation('common');
  const { rows } = useMemo(() => parseTablePayload(payloadJson), [payloadJson]);
  const cols = rows[0]!.length;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const cellRefs = useRef(new Map<string, HTMLTextAreaElement>());
  const composingRef = useRef(false);
  const clickedCellRef = useRef<{ row: number; col: number } | null>(null);
  const localHistoryRef = useRef<{ past: string[]; future: string[]; lastPushAt: number }>({
    past: [],
    future: [],
    lastPushAt: 0,
  });
  const payloadJsonRef = useRef(payloadJson);
  payloadJsonRef.current = payloadJson;
  const onLocalHistoryChangeRef = useRef(onLocalHistoryChange);
  onLocalHistoryChangeRef.current = onLocalHistoryChange;
  const onCanvasUndoRef = useRef(onCanvasUndo);
  onCanvasUndoRef.current = onCanvasUndo;
  const onCanvasRedoRef = useRef(onCanvasRedo);
  onCanvasRedoRef.current = onCanvasRedo;

  const [active, setActive] = useState({ row: 0, col: 0 });
  // The cell that a structural change, such as a new row, puts the caret in.
  const pendingFocus = useRef<{ row: number; col: number } | null>(null);

  const notifyLocalHistory = useCallback(() => {
    const hist = localHistoryRef.current;
    onLocalHistoryChangeRef.current?.({
      canUndo: hist.past.length > 0,
      canRedo: hist.future.length > 0,
    });
  }, []);

  const focusCell = (row: number, col: number) => {
    const el = cellRefs.current.get(`${row}:${col}`);
    if (el) {
      el.focus({ preventScroll: true });
      el.select();
    }
  };

  useEffect(() => {
    if (editing) {
      const target = clickedCellRef.current ?? { row: 0, col: 0 };
      clickedCellRef.current = null;
      const safeRow = Math.max(0, Math.min(rows.length - 1, target.row));
      const safeCol = Math.max(0, Math.min(cols - 1, target.col));
      setActive({ row: safeRow, col: safeCol });
      focusCell(safeRow, safeCol);
      notifyLocalHistory();
    } else {
      localHistoryRef.current = { past: [], future: [], lastPushAt: 0 };
      notifyLocalHistory();
    }
    // Only run on edit mode enter/exit (not on every cell keystroke).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  useEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = null;
    focusCell(target.row, target.col);
  });

  // Auto-size editing textareas to match wrapped content height (avoid collapsing to 1 line).
  // Columns have fixed widths, so typing changes the height of its own row only. Writing and
  // measuring in turns would lay the whole page out again for every cell.
  const sizedRows = useRef<{ rows: string[][]; width: number } | null>(null);
  useLayoutEffect(() => {
    if (!editing) {
      sizedRows.current = null;
      return;
    }
    const width = rootRef.current?.offsetWidth ?? 0;
    const before = sizedRows.current?.width === width && sizedRows.current.rows.length === rows.length
      ? sizedRows.current.rows
      : null;
    sizedRows.current = { rows, width };
    const cells: HTMLTextAreaElement[] = [];
    rows.forEach((cellsInRow, row) => {
      const old = before?.[row];
      cellsInRow.forEach((value, col) => {
        const el = old?.length === cellsInRow.length && old[col] === value
          ? null
          : cellRefs.current.get(`${row}:${col}`);
        if (el) cells.push(el);
      });
    });
    for (const el of cells) el.style.height = 'auto';
    const heights = cells.map((el) => el.scrollHeight);
    cells.forEach((el, i) => {
      if (heights[i]! > 0) el.style.height = `${Math.min(240, Math.max(32, heights[i]!))}px`;
    });
  }, [editing, rows]);

  const reportHeight = useRef(onAutoHeight);
  reportHeight.current = onAutoHeight;
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const report = () => {
      if (el.offsetHeight > 0) reportHeight.current?.(el.offsetHeight + 2);
    };
    report();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const runLocalUndo = useCallback(
    (allowCanvasFallback = true): boolean => {
      const hist = localHistoryRef.current;
      const prevJson = hist.past.pop();
      if (prevJson === undefined) {
        if (allowCanvasFallback) onCanvasUndoRef.current?.();
        return false;
      }
      hist.future.push(payloadJsonRef.current);
      hist.lastPushAt = 0;
      payloadJsonRef.current = prevJson;
      onChangePayload(prevJson);
      notifyLocalHistory();
      return true;
    },
    [notifyLocalHistory, onChangePayload],
  );

  const runLocalRedo = useCallback(
    (allowCanvasFallback = true): boolean => {
      const hist = localHistoryRef.current;
      const nextJson = hist.future.pop();
      if (nextJson === undefined) {
        if (allowCanvasFallback) onCanvasRedoRef.current?.();
        return false;
      }
      hist.past.push(payloadJsonRef.current);
      hist.lastPushAt = 0;
      payloadJsonRef.current = nextJson;
      onChangePayload(nextJson);
      notifyLocalHistory();
      return true;
    },
    [notifyLocalHistory, onChangePayload],
  );

  useEffect(() => {
    if (!undoHandleRef) return;
    if (!editing) {
      undoHandleRef.current = null;
      return;
    }
    const handle: TableUndoHandle = {
      undo: () => runLocalUndo(false),
      redo: () => runLocalRedo(false),
    };
    undoHandleRef.current = handle;
    return () => {
      if (undoHandleRef.current === handle) undoHandleRef.current = null;
    };
  }, [editing, runLocalRedo, runLocalUndo, undoHandleRef]);

  const commit = (next: string[][], forceSnapshot = false): boolean => {
    const nextJson = patchJson(payloadJsonRef.current, { rows: next });
    if (!fitsCanvasPayload(nextJson)) {
      onPasteRejected?.();
      return false;
    }
    const prevJson = payloadJsonRef.current;
    if (nextJson === prevJson) return true;
    const now = Date.now();
    const hist = localHistoryRef.current;
    if (forceSnapshot || hist.future.length > 0 || hist.past.length === 0 || now - hist.lastPushAt >= 400) {
      if (hist.past[hist.past.length - 1] !== prevJson) {
        hist.past.push(prevJson);
        if (hist.past.length > 100) hist.past.shift();
      }
    }
    hist.future = [];
    hist.lastPushAt = now;
    payloadJsonRef.current = nextJson;
    onChangePayload(nextJson);
    notifyLocalHistory();
    return true;
  };

  const addRow = (after = active.row, focusCol = active.col) => {
    if (rows.length >= MAX_TABLE_ROWS) return;
    const at = after + 1;
    pendingFocus.current = { row: at, col: focusCol };
    commit([...rows.slice(0, at), Array.from({ length: cols }, () => ''), ...rows.slice(at)], true);
  };
  const addCol = () => {
    if (cols >= MAX_TABLE_COLS) return;
    const at = active.col + 1;
    pendingFocus.current = { row: active.row, col: at };
    commit(rows.map((r) => [...r.slice(0, at), '', ...r.slice(at)]), true);
  };
  const deleteRow = () => {
    if (rows.length <= 1) return;
    pendingFocus.current = { row: Math.min(active.row, rows.length - 2), col: active.col };
    commit(rows.filter((_, i) => i !== active.row), true);
  };
  const deleteCol = () => {
    if (cols <= 1) return;
    pendingFocus.current = { row: active.row, col: Math.min(active.col, cols - 2) };
    commit(rows.map((r) => r.filter((_, i) => i !== active.col)), true);
  };

  const actions = [
    { key: 'add_row', run: () => addRow(), disabled: rows.length >= MAX_TABLE_ROWS },
    { key: 'add_col', run: addCol, disabled: cols >= MAX_TABLE_COLS },
    { key: 'delete_row', run: deleteRow, disabled: rows.length <= 1 },
    { key: 'delete_col', run: deleteCol, disabled: cols <= 1 },
  ];

  return (
    <div
      ref={rootRef}
      className="min-w-0 shrink-0"
      onMouseDown={editing ? (ev) => ev.stopPropagation() : undefined}
      onBlur={(ev) => {
        // Rebuilding the rows moves the focus. Only leaving the table ends editing.
        if (!editing || pendingFocus.current) return;
        if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) onExitEdit();
      }}
      onKeyDown={(ev) => {
        if (!editing || isImeKey(ev) || composingRef.current) return;
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          onExitEdit();
          return;
        }
        if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
          const k = ev.key.toLowerCase();
          if (k === 'z' || ev.code === 'KeyZ') {
            ev.preventDefault();
            ev.stopPropagation();
            if (ev.shiftKey) runLocalRedo(true);
            else runLocalUndo(true);
          } else if (k === 'y' || ev.code === 'KeyY') {
            ev.preventDefault();
            ev.stopPropagation();
            runLocalRedo(true);
          }
        }
      }}
    >
      {editing && (
        <div
          data-canvas-table-toolbar=""
          className="flex min-w-0 flex-wrap gap-1 border-b border-[var(--ov-border-subtle)] px-1.5 py-1"
        >
          {actions.map(({ key, run, disabled }) => (
            <button
              key={key}
              type="button"
              data-testid={`canvas-table-${key}`}
              disabled={disabled}
              onMouseDown={(ev) => ev.preventDefault()}
              onClick={run}
              className="ov-btn-ghost h-6 min-w-0 px-1.5 text-[11px] disabled:opacity-40"
            >
              {t(`notes.table_${key}`)}
            </button>
          ))}
        </div>
      )}
      <table className="w-full table-fixed border-collapse text-[13px]">
        <tbody>
          {rows.map((cells, row) => (
            <tr key={row} className={row === 0 ? 'bg-[var(--ov-chrome)] font-semibold' : ''}>
              {cells.map((value, col) => {
                const Cell = row === 0 ? 'th' : 'td';
                return (
                  <Cell
                    key={col}
                    className="border border-[var(--ov-border-subtle)] p-0 text-start align-top font-[inherit]"
                  >
                    {editing ? (
                      <textarea
                        ref={(el) => {
                          if (el) cellRefs.current.set(`${row}:${col}`, el);
                          else cellRefs.current.delete(`${row}:${col}`);
                        }}
                        rows={1}
                        value={value}
                        aria-label={t('notes.table_cell', { row: row + 1, col: col + 1 })}
                        data-testid={`canvas-table-cell-${row}-${col}`}
                        data-canvas-table-cell=""
                        onCompositionStart={() => {
                          composingRef.current = true;
                        }}
                        onCompositionEnd={() => {
                          composingRef.current = false;
                        }}
                        onFocus={() => setActive({ row, col })}
                        onChange={(ev) => {
                          const text = ev.target.value;
                          commit(
                            rows.map((r, i) =>
                              i === row ? r.map((v, j) => (j === col ? text : v)) : r,
                            ),
                            false,
                          );
                        }}
                        onPaste={(ev) => {
                          const html = ev.clipboardData?.getData('text/html') ?? '';
                          const at = { row, col };
                          if (html && /<table[\s>]/i.test(html)) {
                            const htmlRows = parseHtmlTable(html);
                            const next = htmlRows && pasteCells(rows, at, htmlRows);
                            if (next && commit(next, true)) {
                              ev.preventDefault();
                              ev.stopPropagation();
                              return;
                            }
                            ev.preventDefault();
                            ev.stopPropagation();
                            onPasteRejected?.();
                            return;
                          }
                          const text = ev.clipboardData?.getData('text/plain') ?? '';
                          if (!text) return;
                          if (text.length > MAX_CANVAS_PAYLOAD_BYTES) {
                            ev.preventDefault();
                            ev.stopPropagation();
                            onPasteRejected?.();
                            return;
                          }
                          if (!/[\r\n\t]/.test(text)) {
                            const { selectionStart, selectionEnd } = ev.currentTarget;
                            const valueAfter = value.slice(0, selectionStart) + text + value.slice(selectionEnd);
                            const next = pasteCells(rows, at, [[valueAfter]]);
                            if (next && fitsCanvasPayload(patchJson(payloadJsonRef.current, { rows: next }))) return;
                          } else {
                            let pasted = parseCells(text);
                            // Allow non-TSV multi-line plain text containing quotes (e.g. `"Note" hi\nLine 2`).
                            if (!pasted && !text.includes('\t')) {
                              const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
                              if (lines.length <= MAX_TABLE_ROWS) {
                                pasted = lines.map((line) => [line]);
                              }
                            }
                            const next = pasted && pasteCells(rows, at, pasted);
                            if (next && commit(next, true)) {
                              ev.preventDefault();
                              ev.stopPropagation();
                              return;
                            }
                          }
                          ev.preventDefault();
                          ev.stopPropagation();
                          onPasteRejected?.();
                        }}
                        onKeyDown={(ev) => {
                          if (isImeKey(ev) || composingRef.current) return;
                          if (ev.key === 'Tab') {
                            ev.preventDefault();
                            const index = row * cols + col + (ev.shiftKey ? -1 : 1);
                            if (index >= rows.length * cols) addRow(row, 0);
                            else if (index >= 0) focusCell(Math.floor(index / cols), index % cols);
                          } else if (ev.key === 'Enter' && !ev.shiftKey) {
                            ev.preventDefault();
                            if (row === rows.length - 1) addRow(row, col);
                            else focusCell(row + 1, col);
                          }
                        }}
                        className="block min-h-8 w-full min-w-0 resize-none bg-transparent px-2 py-1.5 leading-5 font-[inherit] text-[var(--ov-fg)] outline-none focus:bg-[var(--ov-accent-soft)]"
                      />
                    ) : (
                      <div
                        onMouseDown={() => {
                          clickedCellRef.current = { row, col };
                        }}
                        onDoubleClick={() => {
                          clickedCellRef.current = { row, col };
                        }}
                        className="min-h-8 px-2 py-1.5 leading-5 wrap-anywhere whitespace-pre-wrap"
                      >
                        {value}
                      </div>
                    )}
                  </Cell>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
});
