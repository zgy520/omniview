import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useModalFocusTrap } from '../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';
import type { DirtyCloseAction, DirtyCloseReason, DirtyViewSummary } from '../utils/dirtyGuardRegistry';

interface DirtyCloseDialogProps {
  entries: DirtyViewSummary[];
  reason: DirtyCloseReason;
  onResolve: (action: DirtyCloseAction) => void;
}

export function DirtyCloseDialog({ entries, onResolve }: DirtyCloseDialogProps) {
  const { t } = useTranslation('common');
  const open = entries.length > 0;
  const dialogRef = useRef<HTMLDivElement>(null);
  const saveBtnRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useModalFocusTrap(open, dialogRef, saveBtnRef);

  useEffect(() => {
    if (!open) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onResolve('cancel');
      return true;
    });
  }, [onResolve, open]);

  if (!open) return null;
  const titleText = entries.map((e) => e.title).join(', ');
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onResolve('cancel');
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="dirty-close-dialog"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onResolve('cancel');
          }
        }}
        className="ov-popover flex w-full max-w-md min-w-0 flex-col gap-3 rounded-xl p-4 text-xs shadow-xl"
      >
        <h2 id={titleId} className="text-sm font-semibold text-[var(--ov-fg)] wrap-anywhere">
          {t('editor.dirty_title')}
        </h2>
        <p className="text-[var(--ov-muted)] wrap-anywhere">
          {t('editor.dirty_desc', { count: entries.length, names: titleText })}
        </p>
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="dirty-close-cancel"
            onClick={() => onResolve('cancel')}
            className="ov-btn-ghost min-w-0 px-3 py-1.5"
          >
            {t('editor.dirty_cancel')}
          </button>
          <button
            type="button"
            data-testid="dirty-close-discard"
            onClick={() => onResolve('discard')}
            className="ov-btn-ghost min-w-0 px-3 py-1.5 text-[var(--ov-danger)]"
          >
            {t('editor.dirty_discard')}
          </button>
          <button
            ref={saveBtnRef}
            type="button"
            data-testid="dirty-close-save"
            onClick={() => onResolve('save')}
            className="min-w-0 rounded-md bg-[var(--ov-fg)] px-3 py-1.5 font-medium text-[var(--ov-bg)] hover:opacity-90"
          >
            {t('editor.dirty_save')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
