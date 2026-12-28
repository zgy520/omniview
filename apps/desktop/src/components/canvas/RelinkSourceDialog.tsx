import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';

export interface RelinkQuestion {
  blockId: string;
  oldUri: string;
  newUri: string;
  /** Name of the chosen file. */
  name: string;
  /** Other cards that use the same file. */
  others: number;
  /** Whether those are updated too. */
  all: boolean;
  /** The chosen file does not have the content that was quoted. */
  differs: boolean;
}

interface RelinkSourceDialogProps {
  question: RelinkQuestion;
  onCancel: () => void;
  onConfirm: (all: boolean) => void;
}

export function RelinkSourceDialog({ question, onCancel, onConfirm }: RelinkSourceDialogProps) {
  const { t } = useTranslation('common');
  const [all, setAll] = useState(question.all);
  const dialogRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useModalFocusTrap(true, dialogRef, confirmRef);

  useEffect(
    () =>
      registerDismissible(DISMISS_PRIORITY.MODAL, () => {
        onCancel();
        return true;
      }),
    [onCancel],
  );

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="relink-dialog"
        onKeyDown={(e) => {
          // Keys must not reach the canvas behind the dialog.
          e.stopPropagation();
          if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          }
        }}
        className="ov-popover flex max-h-full w-full max-w-md min-w-0 flex-col gap-3 overflow-y-auto rounded-xl p-4 text-xs shadow-xl"
      >
        <h2 id={titleId} className="text-sm font-semibold text-[var(--ov-fg)] wrap-anywhere">
          {t('notes.relink_title', { name: question.name })}
        </h2>
        {question.differs && (
          <p data-testid="relink-differs" className="text-[var(--ov-danger)] wrap-anywhere">
            {t('notes.relink_differs')}
          </p>
        )}
        {question.others > 0 && (
          <label className="flex min-w-0 items-start gap-2 text-[var(--ov-fg)]">
            <input
              type="checkbox"
              data-testid="relink-all"
              checked={all}
              onChange={(e) => setAll(e.target.checked)}
              className="mt-0.5 shrink-0"
            />
            <span className="min-w-0 wrap-anywhere">
              {t('notes.relink_all', { count: question.others })}
            </span>
          </label>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="relink-cancel"
            onClick={onCancel}
            className="ov-btn-ghost min-w-0 px-3 py-1.5"
          >
            {t('editor.dirty_cancel')}
          </button>
          <button
            ref={confirmRef}
            type="button"
            data-testid="relink-confirm"
            onClick={() => onConfirm(all)}
            className="min-w-0 rounded-md bg-[var(--ov-fg)] px-3 py-1.5 font-medium text-[var(--ov-bg)] hover:opacity-90"
          >
            {t('notes.relink_confirm')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
