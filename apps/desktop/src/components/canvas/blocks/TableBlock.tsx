import { useEffect, useLayoutEffect, useRef, useState } from 'react';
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

export interface TableBlockProps {
  payloadJson: string;
  editing: boolean;
  onChangePayload: (nextJson: string) => void;
  onExitEdit: () => void;
  onPasteRejected?: () => void;
  onAutoHeight?: (neededHeight: number) => void;
}

export function TableBlock({
  payloadJson,
  editing,
  onChangePayload,
  onExitEdit,
  onAutoHeight,
  onPasteRejected,
}: TableBlockProps) {
  const { t } = useTranslation('common');
  const { rows } = parseTablePayload(payloadJson);
  const cols = rows[0]!.length;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const cellRefs = useRef(new Map<string, HTMLTextAreaElement>());
  const [active, setActive] = useState({ row: 0, col: 0 });
  // The cell that a structural change, such as a new row, puts the caret in.
  const pendingFocus = useRef<{ row: number; col: number } | null>(null);

  const focusCell = (row: number, col: number) => {
    const el = cellRefs.current.get(`${row}:${col}`);
    if (el) {
      el.focus({ preventScroll: true });
      el.select();
    }
  };

  useEffect(() => {
    if (editing) focusCell(0, 0);
  }, [editing]);

  useEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = null;
    focusCell(target.row, target.col);
  });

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

  const commit = (next: string[][]) => onChangePayload(patchJson(payloadJson, { rows: next }));

  const addRow = (after = active.row, focusCol = active.col) => {
    if (rows.length >= MAX_TABLE_ROWS) return;
    const at = after + 1;
    pendingFocus.current = { row: at, col: focusCol };
    commit([...rows.slice(0, at), Array.from({ length: cols }, () => ''), ...rows.slice(at)]);
  };
  const addCol = () => {
    if (cols >= MAX_TABLE_COLS) return;
    const at = active.col + 1;
    pendingFocus.current = { row: active.row, col: at };
    commit(rows.map((r) => [...r.slice(0, at), '', ...r.slice(at)]));
  };
  const deleteRow = () => {
    if (rows.length <= 1) return;
    pendingFocus.current = { row: Math.min(active.row, rows.length - 2), col: active.col };
    commit(rows.filter((_, i) => i !== active.row));
  };
  const deleteCol = () => {
    if (cols <= 1) return;
    pendingFocus.current = { row: active.row, col: Math.min(active.col, cols - 2) };
    commit(rows.map((r) => r.filter((_, i) => i !== active.col)));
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
        if (!editing || ev.nativeEvent.isComposing || ev.key !== 'Escape') return;
        ev.preventDefault();
        ev.stopPropagation();
        onExitEdit();
      }}
    >
      {editing && (
        <div className="flex min-w-0 flex-wrap gap-1 border-b border-[var(--ov-border-subtle)] px-1.5 py-1">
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
                        rows={Math.min(12, value.split('\n').length)}
                        value={value}
                        aria-label={t('notes.table_cell', { row: row + 1, col: col + 1 })}
                        data-testid={`canvas-table-cell-${row}-${col}`}
                        data-canvas-table-cell=""
                        onFocus={() => setActive({ row, col })}
                        onChange={(ev) => {
                          const text = ev.target.value;
                          commit(
                            rows.map((r, i) =>
                              i === row ? r.map((v, j) => (j === col ? text : v)) : r,
                            ),
                          );
                        }}
                        onPaste={(ev) => {
                          const text = ev.clipboardData?.getData('text/plain') ?? '';
                          if (!text) return;
                          if (text.length > MAX_CANVAS_PAYLOAD_BYTES) {
                            ev.preventDefault();
                            ev.stopPropagation();
                            onPasteRejected?.();
                            return;
                          }
                          const at = { row, col };
                          if (!/[\r\n\t]/.test(text)) {
                            // Preserve native caret, selection and undo for plain in-cell text.
                            const { selectionStart, selectionEnd } = ev.currentTarget;
                            const valueAfter = value.slice(0, selectionStart) + text + value.slice(selectionEnd);
                            const next = pasteCells(rows, at, [[valueAfter]]);
                            if (next && fitsCanvasPayload(patchJson(payloadJson, { rows: next }))) return;
                          } else {
                            const pasted = parseCells(text);
                            const next = pasted && pasteCells(rows, at, pasted);
                            const json = next && patchJson(payloadJson, { rows: next });
                            if (json && fitsCanvasPayload(json)) {
                              ev.preventDefault();
                              ev.stopPropagation();
                              onChangePayload(json);
                              return;
                            }
                          }
                          ev.preventDefault();
                          ev.stopPropagation();
                          onPasteRejected?.();
                        }}
                        onKeyDown={(ev) => {
                          if (ev.nativeEvent.isComposing) return;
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
                        className="block w-full min-w-0 resize-none bg-transparent px-2 py-1.5 leading-5 font-[inherit] text-[var(--ov-fg)] outline-none focus:bg-[var(--ov-accent-soft)]"
                      />
                    ) : (
                      <div className="min-h-8 px-2 py-1.5 leading-5 wrap-anywhere whitespace-pre-wrap">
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
}
