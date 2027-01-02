import { useTranslation } from 'react-i18next';
import { IconClose } from './Icons';
import { formatReleaseDate } from '../utils/updateCheck';

export interface UpdateToastProps {
  version: string;
  publishedAt: string | null;
  stacked?: boolean;
  onDownload: () => void;
  onLater: () => void;
  onIgnore: () => void;
}

/**
 * Non-blocking bottom-end corner toast shown at most once per release version.
 * Uses no backdrop or focus trap so reading and keyboard navigation continue uninterrupted.
 */
export function UpdateToast({
  version,
  publishedAt,
  stacked = false,
  onDownload,
  onLater,
  onIgnore,
}: UpdateToastProps) {
  const { t, i18n } = useTranslation('common');
  const formattedDate = formatReleaseDate(publishedAt, i18n.language);

  return (
    <aside
      role="status"
      aria-live="polite"
      data-testid="update-toast"
      className={`ov-popover flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2.5 rounded-xl p-3.5 text-xs ${
        stacked ? 'pointer-events-auto max-w-full' : 'fixed bottom-4 end-4 z-40'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-[var(--ov-fg)] wrap-anywhere">
            {t('update.available_title', { version })}
          </div>
          {formattedDate && (
            <div className="mt-0.5 text-[11px] text-[var(--ov-muted)] wrap-anywhere">
              {t('update.published_at', { date: formattedDate })}
            </div>
          )}
        </div>
        <button
          type="button"
          data-testid="update-toast-close-btn"
          aria-label={t('update.later_btn')}
          title={t('update.later_btn')}
          onClick={onLater}
          className="shrink-0 rounded p-1 text-[var(--ov-muted)] hover:bg-[var(--ov-popover-hover)] hover:text-[var(--ov-fg)]"
        >
          <IconClose size={12} />
        </button>
      </div>

      <p className="min-w-0 text-[11px] leading-relaxed text-[var(--ov-muted)] wrap-anywhere">
        {t('update.toast_desc')}
      </p>

      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <button
          type="button"
          data-testid="update-toast-ignore-btn"
          onClick={onIgnore}
          className="rounded border border-[var(--ov-border)] px-2 py-1 text-[11px] text-[var(--ov-muted)] hover:bg-[var(--ov-popover-hover)] hover:text-[var(--ov-fg)]"
        >
          {t('update.ignore_btn')}
        </button>
        <button
          type="button"
          data-testid="update-toast-later-btn"
          onClick={onLater}
          className="rounded border border-[var(--ov-border)] px-2 py-1 text-[11px] text-[var(--ov-fg)] hover:bg-[var(--ov-popover-hover)]"
        >
          {t('update.later_btn')}
        </button>
        <button
          type="button"
          data-testid="update-toast-download-btn"
          onClick={onDownload}
          className="rounded bg-[var(--ov-fg)] px-2.5 py-1 text-[11px] font-medium text-[var(--ov-bg)] transition-opacity hover:opacity-85"
        >
          {t('update.download_btn')}
        </button>
      </div>
    </aside>
  );
}
