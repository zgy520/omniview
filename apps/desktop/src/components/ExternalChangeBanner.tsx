import { useTranslation } from 'react-i18next';
import type { ExternalChangeNotice } from '../hooks/useExternalChangeMonitor';
import { formatResourceUriLocation } from '../utils/resourceUri';

interface ExternalChangeBannerProps {
  notice: ExternalChangeNotice | null;
  reloading: boolean;
  onReload: (docId: number) => void;
  onIgnore: (docId: number) => void;
}

/**
 * Non-blocking banner shown when the active document's source changed, was
 * replaced, became unavailable, or blocked an on-demand read (`source_changed`).
 * Only renders the normalized URI leaf name (never raw OS paths).
 */
export function ExternalChangeBanner({
  notice,
  reloading,
  onReload,
  onIgnore,
}: ExternalChangeBannerProps) {
  const { t } = useTranslation('common');
  if (!notice) return null;

  const fileName = formatResourceUriLocation(notice.uri).fileName;
  const isUrgent =
    notice.kind === 'missing' ||
    notice.kind === 'access_denied' ||
    notice.kind === 'blocked' ||
    notice.kind === 'indeterminate';

  return (
    <div
      role={isUrgent ? 'alert' : 'status'}
      aria-live={isUrgent ? 'assertive' : 'polite'}
      aria-busy={reloading}
      data-testid="external-change-banner"
      data-change-kind={notice.kind}
      className={
        isUrgent
          ? 'flex min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-amber-400/50 bg-amber-50 px-4 py-1.5 text-xs text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-100'
          : 'flex min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--ov-border)] bg-[var(--ov-surface)] px-4 py-1.5 text-xs text-[var(--ov-fg)]'
      }
    >
      <span className="min-w-0 flex-1 wrap-anywhere">
        <span className="font-medium">{fileName}: </span>
        <span>{t(`external_change.${notice.kind}`)}</span>
        {notice.reloadFailed && (
          <span
            data-testid="external-change-reload-failed"
            className="ms-2 font-medium text-red-700 dark:text-red-300"
          >
            {t('external_change.reload_failed')}
          </span>
        )}
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          data-testid="external-change-reload-btn"
          disabled={reloading}
          onClick={() => onReload(notice.docId)}
          className="shrink-0 cursor-pointer rounded border border-current/25 px-2 py-0.5 font-medium hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-white/10"
        >
          {t('external_change.reload')}
        </button>
        <button
          type="button"
          data-testid="external-change-ignore-btn"
          disabled={reloading}
          onClick={() => onIgnore(notice.docId)}
          className="shrink-0 cursor-pointer rounded px-2 py-0.5 opacity-80 hover:bg-black/5 hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-white/10"
        >
          {t('external_change.ignore')}
        </button>
      </div>
    </div>
  );
}
