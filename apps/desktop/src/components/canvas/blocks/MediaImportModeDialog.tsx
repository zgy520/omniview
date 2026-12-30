import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useModalFocusTrap } from '../../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../../utils/shortcut';
import {
  formatByteSize,
  MAX_MANAGED_ATTACHMENT_BYTES,
} from '../blockSchemas';

export interface MediaImportModeDialogProps {
  title: string;
  sizeBytes: number;
  onChoose: (mode: 'managed' | 'linked' | 'cancel') => void;
}

export function MediaImportModeDialog({
  title,
  sizeBytes,
  onChoose,
}: MediaImportModeDialogProps) {
  const { t } = useTranslation('common');
  const managedAllowed = sizeBytes <= MAX_MANAGED_ATTACHMENT_BYTES;
  const dialogRef = useRef<HTMLDivElement>(null);
  const linkedBtnRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useModalFocusTrap(true, dialogRef, linkedBtnRef);

  useEffect(() => {
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onChoose('cancel');
      return true;
    });
  }, [onChoose]);

  return createPortal(
    <div
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onChoose('cancel');
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="media-import-mode-dialog"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onChoose('cancel');
          }
        }}
        className="ov-popover flex w-full max-w-md flex-col gap-3 rounded-lg p-4 text-xs"
      >
        <h2 id={titleId} className="text-sm font-semibold text-[var(--ov-fg)]">
          {t('notes.large_media_title')}
        </h2>
        <p className="wrap-anywhere text-[var(--ov-muted)]">
          {t('notes.large_media_desc', {
            name: title,
            size: formatByteSize(sizeBytes),
          })}
        </p>
        <div className="flex flex-col gap-2">
          <button
            ref={linkedBtnRef}
            type="button"
            data-testid="media-import-linked-btn"
            onClick={() => onChoose('linked')}
            className="rounded-md bg-[var(--ov-fg)] px-3 py-2 text-start font-medium text-[var(--ov-bg)] hover:opacity-90"
          >
            {t('notes.large_media_linked')}
          </button>
          <button
            type="button"
            data-testid="media-import-managed-btn"
            disabled={!managedAllowed}
            onClick={() => onChoose('managed')}
            className="rounded-md border border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-2 text-start font-medium text-[var(--ov-fg)] disabled:opacity-45"
          >
            {t('notes.large_media_managed')}
          </button>
        </div>
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => onChoose('cancel')}
            className="ov-btn-ghost h-7 px-3"
          >
            {t('editor.dirty_cancel')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
