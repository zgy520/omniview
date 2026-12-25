import { useTranslation } from 'react-i18next';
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

  return (
    <div
      role="dialog"
      aria-modal="true"
      data-testid="media-import-mode-dialog"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
    >
      <div className="ov-popover flex w-full max-w-md flex-col gap-3 rounded-lg p-4 text-xs">
        <h2 className="text-sm font-semibold text-[var(--ov-fg)]">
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
    </div>
  );
}
