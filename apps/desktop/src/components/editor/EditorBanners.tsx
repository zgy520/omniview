import { useTranslation } from 'react-i18next';
import type { DiskChange } from './useEditorDiskWatch';

export interface EditorBannersProps {
  missing: boolean;
  diskNotice: DiskChange | null;
  hasConflict: boolean;
  saving: boolean;
  canReloadFromDisk: boolean;
  clipboardError: 'clipboard_failed' | 'clipboard_changed' | null;
  saveError: string | null;
  onSaveAs: () => void;
  onViewDiff: () => void;
  onReloadFromDisk: () => void;
  onIgnoreDiskNotice: () => void;
  onClearError: () => void;
}

export function EditorBanners({
  missing,
  diskNotice,
  hasConflict,
  saving,
  canReloadFromDisk,
  clipboardError,
  saveError,
  onSaveAs,
  onViewDiff,
  onReloadFromDisk,
  onIgnoreDiskNotice,
  onClearError,
}: EditorBannersProps) {
  const { t } = useTranslation('common');
  return (
    <>
      {missing && (
        <div
          role="alert"
          data-testid="editor-missing-banner"
          className="flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-log-error-bg)] px-3 py-1.5 text-xs text-[var(--ov-danger)]"
        >
          <span className="min-w-0 wrap-anywhere">{t('editor.missing_banner')}</span>
          <button
            type="button"
            onClick={onSaveAs}
            className="ov-btn-ghost h-6 shrink-0 px-2"
          >
            {t('editor.save_as')}
          </button>
        </div>
      )}

      {diskNotice && !missing && !hasConflict && (
        <div
          role="status"
          data-testid="editor-disk-notice"
          data-change-kind={diskNotice}
          className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]"
        >
          <span className="min-w-0 flex-1 wrap-anywhere">{t(`external_change.${diskNotice}`)}</span>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {diskNotice === 'missing' ? (
              <button
                type="button"
                data-testid="editor-disk-save-as"
                disabled={saving}
                onClick={onSaveAs}
                className="ov-btn-ghost h-6 min-w-0 px-2"
              >
                {t('editor.save_as')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  data-testid="editor-disk-compare"
                  onClick={onViewDiff}
                  className="ov-btn-ghost h-6 min-w-0 px-2"
                >
                  {t('editor.diff_review_title')}
                </button>
                {canReloadFromDisk && (
                  <button
                    type="button"
                    data-testid="editor-disk-reload"
                    disabled={saving}
                    onClick={onReloadFromDisk}
                    className="ov-btn-ghost h-6 min-w-0 px-2"
                  >
                    {t('external_change.reload')}
                  </button>
                )}
              </>
            )}
            <button
              type="button"
              data-testid="editor-disk-ignore"
              onClick={onIgnoreDiskNotice}
              className="ov-btn-ghost h-6 min-w-0 px-2"
            >
              {t('external_change.ignore')}
            </button>
          </div>
        </div>
      )}

      {(clipboardError || saveError) && (
        <div
          role="alert"
          data-testid="editor-save-error"
          className="flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-log-error-bg)] px-3 py-1.5 text-xs text-[var(--ov-danger)]"
        >
          <span className="min-w-0 wrap-anywhere">
            {clipboardError ? t(`editor.${clipboardError}`) : saveError}
          </span>
          <button type="button" onClick={onClearError} className="ov-btn-ghost h-6 shrink-0 px-2">
            {t('entitlement.close')}
          </button>
        </div>
      )}
    </>
  );
}
