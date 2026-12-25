import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { DirtyCloseAction, DirtyCloseReason, DirtyViewSummary } from '../utils/dirtyGuardRegistry';

interface DirtyCloseDialogProps {
  entries: DirtyViewSummary[];
  reason: DirtyCloseReason;
  onResolve: (action: DirtyCloseAction) => void;
}

export function DirtyCloseDialog({ entries, onResolve }: DirtyCloseDialogProps) {
  const { t } = useTranslation('common');
  if (entries.length === 0) return null;
  const titleText = entries.map((e) => e.title).join(', ');
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onResolve('cancel');
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        data-testid="dirty-close-dialog"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onResolve('cancel');
          }
        }}
        className="ov-popover flex w-full max-w-md min-w-0 flex-col gap-3 rounded-xl p-4 text-xs shadow-xl"
      >
        <h2 className="text-sm font-semibold text-[var(--ov-fg)] wrap-anywhere">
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
            type="button"
            data-testid="dirty-close-save"
            onClick={() => onResolve('save')}
            className="min-w-0 rounded-md bg-[var(--ov-accent)] px-3 py-1.5 font-medium text-white"
          >
            {t('editor.dirty_save')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
