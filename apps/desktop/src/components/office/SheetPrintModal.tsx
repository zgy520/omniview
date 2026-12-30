import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../../services/engineClient';
import { printReaderArticle } from '../../utils/readerPrint';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { colIndexToLetters } from './officeHelpers';
import type { NormalizedSelection } from './spreadsheetCache';

import { IconClose } from '../Icons';

export const MAX_SHEET_PRINT_ROWS = 500;
export const MAX_SHEET_PRINT_COLS = 32;
const PRINT_ROW_BATCH = 100;

interface SheetPrintModalProps {
  open: boolean;
  docId: number;
  sheetIndex: number;
  sheetName: string;
  totalRows: number;
  totalCols: number;
  selection: NormalizedSelection | null;
  onClose: () => void;
}

/**
 * Active-sheet / selection print modal for spreadsheets (`XLS-04`):
 * explicit bounds (500 rows × 32 cols), repeat header row, gridlines toggle.
 */
export function SheetPrintModal({
  open,
  docId,
  sheetIndex,
  sheetName,
  totalRows,
  totalCols,
  selection,
  onClose,
}: SheetPrintModalProps) {
  const { t } = useTranslation('common');
  const [scope, setScope] = useState<'sheet' | 'selection'>('sheet');
  const [showGridlines, setShowGridlines] = useState(true);
  const [repeatHeader, setRepeatHeader] = useState(true);
  const [loading, setLoading] = useState(false);
  const [rows, setRows] = useState<string[][]>([]);
  const [colOffset, setColOffset] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(open, dialogRef);

  useEffect(() => {
    if (!open) return undefined;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onClose();
      return true;
    });
  }, [onClose, open]);

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    const useSel = scope === 'selection' && selection !== null;
    const rStart = useSel ? selection.r0 : 0;
    const rEndRaw = useSel ? selection.r1 + 1 : totalRows;
    const cStart = useSel ? selection.c0 : 0;
    const cEndRaw = useSel ? selection.c1 + 1 : totalCols;
    const rCount = Math.max(0, Math.min(rEndRaw - rStart, MAX_SHEET_PRINT_ROWS));
    const cCount = Math.max(0, Math.min(cEndRaw - cStart, MAX_SHEET_PRINT_COLS));
    setTruncated(
      rEndRaw - rStart > MAX_SHEET_PRINT_ROWS || cEndRaw - cStart > MAX_SHEET_PRINT_COLS,
    );
    setColOffset(cStart);
    setLoading(true);
    setError(null);

    void (async () => {
      const matrix: string[][] = Array.from({ length: rCount }, () =>
        Array.from({ length: cCount }, () => ''),
      );
      try {
        for (let off = 0; off < rCount; off += PRINT_ROW_BATCH) {
          const take = Math.min(PRINT_ROW_BATCH, rCount - off);
          const res = await engineClient.officeSheetRange(
            docId,
            sheetIndex,
            rStart + off,
            take,
            cStart,
            cCount,
          );
          if (cancelled) return;
          for (let ri = 0; ri < res.rows.length; ri += 1) {
            const rr = off + ri;
            if (rr >= rCount) break;
            const srcRow = res.rows[ri];
            for (let ci = 0; ci < srcRow.length && ci < cCount; ci += 1) {
              matrix[rr][ci] = srcRow[ci] ?? '';
            }
          }
        }
        if (!cancelled) {
          setRows(matrix);
          setLoading(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError(String(err));
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [docId, open, scope, selection, sheetIndex, totalCols, totalRows]);

  if (!open) return null;

  const headerRow = repeatHeader && rows.length > 0 ? rows[0] : null;
  const bodyRows = repeatHeader && rows.length > 0 ? rows.slice(1) : rows;
  const colCount = rows[0]?.length ?? 0;

  return (
    <div
      ref={dialogRef}
      data-testid="sheet-print-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('office_viewer.sheet_print_title')}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-[var(--ov-border)] bg-[var(--ov-bg)] shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] px-4 py-2.5 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-[var(--ov-fg)]">
              {t('office_viewer.sheet_print_title')}
            </span>
            <span className="rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
              {sheetName}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <select
              data-testid="sheet-print-scope"
              value={scope}
              onChange={(e) => setScope(e.target.value as 'sheet' | 'selection')}
              className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 py-0.5 text-xs text-[var(--ov-fg)]"
            >
              <option value="sheet">{t('office_viewer.sheet_print_scope_all')}</option>
              <option value="selection" disabled={!selection}>
                {t('office_viewer.sheet_print_scope_selection')}
              </option>
            </select>
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                data-testid="sheet-print-header-toggle"
                checked={repeatHeader}
                onChange={(e) => setRepeatHeader(e.target.checked)}
              />
              <span>{t('office_viewer.sheet_print_repeat_header')}</span>
            </label>
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                data-testid="sheet-print-grid-toggle"
                checked={showGridlines}
                onChange={(e) => setShowGridlines(e.target.checked)}
              />
              <span>{t('office_viewer.sheet_print_gridlines')}</span>
            </label>
            <button
              type="button"
              data-testid="sheet-print-confirm"
              disabled={loading || rows.length === 0}
              onClick={() => printReaderArticle('office', window, docId, onClose)}
              className="ov-btn-primary px-3 py-1"
            >
              {t('office_viewer.print_action')}
            </button>
            <button
              type="button"
              data-testid="sheet-print-close"
              aria-label={t('properties.close')}
              onClick={onClose}
              className="ov-btn-ghost px-2 py-1"
            >
              <IconClose size={12} />
            </button>
          </div>
        </div>

        {truncated && (
          <div
            data-testid="sheet-print-truncated"
            className="border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-4 py-1 text-[11px] text-[var(--ov-muted)]"
          >
            {t('office_viewer.sheet_print_truncated', {
              rows: MAX_SHEET_PRINT_ROWS,
              cols: MAX_SHEET_PRINT_COLS,
            })}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-auto p-4">
          {loading ? (
            <div className="py-10 text-center text-xs text-[var(--ov-muted)]">
              {t('office_viewer.loading')}
            </div>
          ) : error ? (
            <div className="py-6 text-xs text-[var(--ov-danger)]">{error}</div>
          ) : (
            <div
              data-ov-print-root=""
              data-ov-print-doc={String(docId)}
              className="w-max min-w-full bg-white text-black"
            >
              <table className="w-full border-collapse text-[11px]">
                <thead>
                  <tr>
                    {Array.from({ length: colCount }, (_, c) => (
                      <th
                        key={c}
                        className={`bg-neutral-100 px-2 py-1 text-start font-semibold ${
                          showGridlines ? 'border border-neutral-300' : ''
                        }`}
                      >
                        {headerRow ? headerRow[c] : colIndexToLetters(colOffset + c)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {bodyRows.map((row, r) => (
                    <tr key={r}>
                      {row.map((cell, c) => (
                        <td
                          key={c}
                          className={`px-2 py-0.5 align-top whitespace-pre-wrap break-words ${
                            showGridlines ? 'border border-neutral-300' : ''
                          }`}
                        >
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
