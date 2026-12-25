import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { EditorDiffRow } from '../../generated/core';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';

interface EditorConflictModalProps {
  title: string;
  rows: EditorDiffRow[];
  truncated: boolean;
  busy: boolean;
  onCancel: () => void;
  onReloadFromDisk?: () => void;
  onSaveAs: () => void;
  onForceOverwrite: () => void;
}

export function EditorConflictModal({
  title,
  rows,
  truncated,
  busy,
  onCancel,
  onReloadFromDisk,
  onSaveAs,
  onForceOverwrite,
}: EditorConflictModalProps) {
  const { t } = useTranslation('common');
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useModalFocusTrap(true, dialogRef, cancelBtnRef);

  useEffect(() => {
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      if (!busy) onCancel();
      return true;
    });
  }, [busy, onCancel]);

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="editor-conflict-modal"
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !busy) {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
        className="ov-popover flex max-h-[80vh] w-full max-w-2xl min-w-0 flex-col gap-3 rounded-xl p-4 text-xs shadow-xl"
      >
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id={titleId} className="text-sm font-semibold text-[var(--ov-fg)] wrap-anywhere">
            {t('editor.conflict_title')}
          </h2>
          <p className="text-[var(--ov-muted)] wrap-anywhere">
            {t('editor.conflict_desc', { name: title })}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-3 text-[11px] text-[var(--ov-muted)]">
          <span className="rounded bg-[var(--ov-log-error-bg)] px-1.5 py-0.5 text-[var(--ov-fg)]">
            {t('editor.conflict_disk_label')}
          </span>
          <span className="rounded bg-[var(--ov-accent-soft)] px-1.5 py-0.5 text-[var(--ov-fg)]">
            {t('editor.conflict_local_label')}
          </span>
        </div>

        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] font-mono text-[11px]">
          {rows.length === 0 ? (
            <div className="px-3 py-4 text-center text-[var(--ov-muted)]">—</div>
          ) : (
            rows.map((row, idx) => (
              <div
                key={idx}
                data-testid="editor-conflict-row"
                data-kind={row.kind}
                className={`flex min-w-0 items-baseline gap-2 px-2 py-0.5 ${
                  row.kind === 'delete'
                    ? 'bg-[var(--ov-log-error-bg)]'
                    : row.kind === 'insert'
                      ? 'bg-[var(--ov-accent-soft)]'
                      : ''
                }`}
              >
                <span className="ov-num w-8 shrink-0 text-end text-[var(--ov-muted)]">
                  {row.left_line ?? ''}
                </span>
                <span className="ov-num w-8 shrink-0 text-end text-[var(--ov-muted)]">
                  {row.right_line ?? ''}
                </span>
                <span className="w-3 shrink-0 select-none text-[var(--ov-muted)]">
                  {row.kind === 'delete' ? '-' : row.kind === 'insert' ? '+' : ' '}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all text-[var(--ov-fg)]">
                  {row.text}
                </span>
              </div>
            ))
          )}
          {truncated && (
            <div className="border-t border-[var(--ov-border-subtle)] px-3 py-1.5 text-[11px] text-[var(--ov-muted)]">
              {t('editor.conflict_truncated')}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <button
            ref={cancelBtnRef}
            type="button"
            disabled={busy}
            data-testid="editor-conflict-cancel"
            onClick={onCancel}
            className="ov-btn-ghost min-w-0 px-3 py-1.5"
          >
            {t('editor.dirty_cancel')}
          </button>
          {onReloadFromDisk && (
            <button
              type="button"
              disabled={busy}
              data-testid="editor-conflict-reload-disk"
              onClick={onReloadFromDisk}
              className="ov-btn-ghost min-w-0 px-3 py-1.5"
            >
              {t('editor.conflict_reload_disk')}
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            data-testid="editor-conflict-save-as"
            onClick={onSaveAs}
            className="ov-btn-ghost min-w-0 px-3 py-1.5"
          >
            {t('editor.conflict_save_as')}
          </button>
          <button
            type="button"
            disabled={busy}
            data-testid="editor-conflict-force-overwrite"
            onClick={onForceOverwrite}
            className="min-w-0 rounded-md bg-[var(--ov-danger-solid)] px-3 py-1.5 font-medium text-[var(--ov-danger-solid-fg)] disabled:opacity-60"
          >
            {t('editor.conflict_force_overwrite')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
