import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../../services/engineClient';
import {
  appErrorI18nKey,
  normalizeAppError,
  sanitizeErrorParamsForDisplay,
} from '../../utils/appError';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { printReaderArticle } from '../../utils/readerPrint';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';

export const MAX_TEXT_PRINT_LINES = 5_000;
export const MAX_TEXT_PRINT_LINE_CHARS = 4_096;

export interface TextPrintModalProps {
  open: boolean;
  onClose: () => void;
  docId: number;
  title: string;
  totalLines: number;
  selectedText?: string;
}

/**
 * Plain-text and source print dialog (`TXT-03`).
 * Loads lines starting from line 1 via `textReadViewport` (up to `MAX_TEXT_PRINT_LINES`)
 * instead of printing only the virtualized viewport, isolates split-pane prints via
 * `data-ov-print-doc`, guards in-flight fetches against cancel/close/doc switch, and
 * honors selection, line-number, and wrap options.
 */
export function TextPrintModal({
  open,
  onClose,
  docId,
  title,
  totalLines,
  selectedText = '',
}: TextPrintModalProps) {
  const { t } = useTranslation('common');
  const hasSelection = selectedText.trim().length > 0;
  const [scope, setScope] = useState<'doc' | 'selection'>(hasSelection ? 'selection' : 'doc');
  const [includeLineNumbers, setIncludeLineNumbers] = useState(true);
  const [wrapLines, setWrapLines] = useState(true);
  const [busy, setBusy] = useState(false);
  const [printLines, setPrintLines] = useState<string[] | null>(null);
  const preparedRun = useRef(0);
  const [truncated, setTruncated] = useState(false);
  const [lineTruncated, setLineTruncated] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const runIdRef = useRef(0);
  const printTimerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const cancelInFlight = useCallback(() => {
    runIdRef.current += 1;
    if (printTimerRef.current !== null) {
      window.clearTimeout(printTimerRef.current);
      printTimerRef.current = null;
    }
    setBusy(false);
  }, []);

  const handleClose = useCallback(() => {
    cancelInFlight();
    onCloseRef.current();
  }, [cancelInFlight]);

  useModalFocusTrap(open, dialogRef, closeBtnRef);

  useEffect(() => {
    cancelInFlight();
    if (!open) return;
    setScope(hasSelection ? 'selection' : 'doc');
    setPrintLines(null);
    setTruncated(false);
    setLineTruncated(false);
    setErrorMessage(null);
  }, [open, docId, hasSelection, cancelInFlight]);

  useEffect(() => () => {
    runIdRef.current += 1;
    if (printTimerRef.current !== null) {
      window.clearTimeout(printTimerRef.current);
      printTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      handleClose();
      return true;
    });
  }, [open, handleClose]);

  // The print root only exists after React commits printLines. A timer scheduled from
  // the IPC callback can fire before that commit in a real browser.
  useEffect(() => {
    if (!open || !printLines || preparedRun.current !== runIdRef.current) return;
    const run = preparedRun.current;
    printTimerRef.current = window.setTimeout(() => {
      printTimerRef.current = null;
      if (runIdRef.current !== run) return;
      printReaderArticle('text', window, docId, handleClose);
      if (runIdRef.current === run) setBusy(false);
    }, 0);
    return () => {
      if (printTimerRef.current !== null) window.clearTimeout(printTimerRef.current);
    };
  }, [docId, open, printLines, handleClose]);

  if (!open) return null;

  const handlePrint = async () => {
    const myRunId = runIdRef.current + 1;
    runIdRef.current = myRunId;
    if (printTimerRef.current !== null) {
      window.clearTimeout(printTimerRef.current);
      printTimerRef.current = null;
    }
    setBusy(true);
    setLineTruncated(false);
    setErrorMessage(null);
    try {
      let lines: string[];
      let wasTruncated = false;
      let anyLineTruncated = false;
      if (scope === 'selection' && hasSelection) {
        const split = selectedText.replace(/\r\n/g, '\n').split('\n');
        wasTruncated = split.length > MAX_TEXT_PRINT_LINES;
        lines = split.slice(0, MAX_TEXT_PRINT_LINES);
      } else if (totalLines === 0) {
        lines = [''];
        wasTruncated = false;
      } else {
        const collected: string[] = [];
        let cursor = 0;
        let lastTotalLines = totalLines;
        let lastIndexingComplete = true;
        while (collected.length < MAX_TEXT_PRINT_LINES) {
          const batchSize = Math.min(500, MAX_TEXT_PRINT_LINES - collected.length);
          const vp = await engineClient.textReadViewport(
            docId,
            cursor,
            batchSize,
            0,
            MAX_TEXT_PRINT_LINE_CHARS,
          );
          if (runIdRef.current !== myRunId) return;
          lastTotalLines = Math.max(lastTotalLines, vp.total_lines);
          lastIndexingComplete = vp.indexing_complete;
          if (vp.locating || vp.approximate || vp.lines.length === 0) break;
          for (const l of vp.lines) {
            if (l.truncated) anyLineTruncated = true;
            collected.push(l.text);
          }
          cursor += vp.lines.length;
          if ((vp.indexing_complete && cursor >= vp.total_lines) || vp.lines.length < batchSize) {
            break;
          }
        }
        if (runIdRef.current !== myRunId) return;
        lines = collected;
        wasTruncated =
          !lastIndexingComplete ||
          lastTotalLines > collected.length ||
          totalLines > MAX_TEXT_PRINT_LINES;
      }
      if (runIdRef.current !== myRunId) return;
      preparedRun.current = myRunId;
      setPrintLines(lines);
      setTruncated(wasTruncated);
      setLineTruncated(anyLineTruncated);
    } catch (err) {
      if (runIdRef.current !== myRunId) return;
      const normalized = normalizeAppError(err);
      setErrorMessage(
        t(appErrorI18nKey(normalized), sanitizeErrorParamsForDisplay(normalized.params)),
      );
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="text-print-backdrop"
      className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/40 p-4"
      onClick={handleClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        data-testid="text-print-modal"
        onClick={(e) => e.stopPropagation()}
        className="flex w-full max-w-md flex-col gap-3 rounded-lg border border-[var(--ov-border)] bg-[var(--ov-bg)] p-4 text-xs text-[var(--ov-fg)] shadow-xl"
      >
        <div className="text-sm font-semibold">{t('text_viewer.print_title')}</div>
        <div className="truncate font-mono text-[11px] text-[var(--ov-muted)]">{title}</div>

        <fieldset className="flex flex-col gap-1.5 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] p-2.5">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              data-testid="text-print-scope-doc"
              checked={scope === 'doc'}
              onChange={() => setScope('doc')}
            />
            <span>{t('text_viewer.print_scope_doc')}</span>
          </label>
          <label className={`flex items-center gap-2 ${hasSelection ? '' : 'opacity-50'}`}>
            <input
              type="radio"
              data-testid="text-print-scope-selection"
              disabled={!hasSelection}
              checked={scope === 'selection'}
              onChange={() => setScope('selection')}
            />
            <span>{t('text_viewer.print_scope_selection')}</span>
          </label>
        </fieldset>

        <div className="flex flex-col gap-1.5">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              data-testid="text-print-line-numbers"
              checked={includeLineNumbers}
              onChange={(e) => setIncludeLineNumbers(e.target.checked)}
            />
            <span>{t('text_viewer.print_line_numbers')}</span>
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              data-testid="text-print-wrap"
              checked={wrapLines}
              onChange={(e) => setWrapLines(e.target.checked)}
            />
            <span>{t('text_viewer.print_wrap')}</span>
          </label>
        </div>

        {(totalLines > MAX_TEXT_PRINT_LINES || truncated) && (
          <div
            data-testid="text-print-truncated-note"
            className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2.5 py-1.5 text-[11px] text-[var(--ov-muted)]"
          >
            {t('text_viewer.print_truncated_note', { count: MAX_TEXT_PRINT_LINES })}
          </div>
        )}

        {lineTruncated && (
          <div
            data-testid="text-print-line-truncated-note"
            className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2.5 py-1.5 text-[11px] text-[var(--ov-muted)]"
          >
            {t('text_viewer.print_line_truncated_note', { count: MAX_TEXT_PRINT_LINE_CHARS })}
          </div>
        )}

        {errorMessage && (
          <div
            role="alert"
            data-testid="text-print-error"
            className="rounded border border-[var(--ov-danger)] bg-[var(--ov-surface)] px-2.5 py-1.5 text-[11px] text-[var(--ov-danger)]"
          >
            {errorMessage}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            ref={closeBtnRef}
            type="button"
            data-testid="text-print-cancel"
            onClick={handleClose}
            className="rounded border border-[var(--ov-border)] px-3 py-1.5 text-xs hover:bg-[var(--ov-surface)]"
          >
            {t('text_viewer.print_cancel')}
          </button>
          <button
            type="button"
            data-testid="text-print-confirm"
            disabled={busy}
            onClick={() => void handlePrint()}
            className="rounded bg-[var(--ov-fg)] px-3 py-1.5 text-xs font-medium text-[var(--ov-bg)] hover:opacity-90 disabled:opacity-50"
          >
            {t('text_viewer.print_confirm')}
          </button>
        </div>
      </div>

      {printLines && (
        <pre
          data-ov-print-root=""
          data-ov-print-doc={docId}
          data-testid="text-print-surface"
          className={`hidden min-w-0 max-w-full overflow-hidden font-mono text-[10px] leading-snug text-black print:block ${wrapLines ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'}`}
        >
          {printLines
            .map((line, i) => (includeLineNumbers ? `${String(i + 1).padStart(5, ' ')}  ${line}` : line))
            .join('\n')}
        </pre>
      )}
    </div>
  );
}
