import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../services/engineClient';
import { isTauriRuntime } from '../services/transport';
import {
  UPDATE_CHECK_RELEASES_FALLBACK_URL,
  formatReleaseDate,
  type UpdateCheckCachedLatest,
} from '../utils/updateCheck';

const PDFIUM_PLUGIN_ID = 'omniview.viewer.pdfium';

export type UpdateCheckViewStatus =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'unsupported'
  | 'error';

export interface AboutUpdateProps {
  autoCheckEnabled: boolean;
  onToggleAutoCheck: (enabled: boolean) => void | Promise<void>;
  status: UpdateCheckViewStatus;
  checking: boolean;
  lastCheckedDate: string | null;
  availableUpdate: UpdateCheckCachedLatest | null;
  ignoredVersion: string | null;
  onCheckNow: () => void;
  onDownload: (url: string, version: string) => void;
  onIgnoreVersion: (version: string) => void;
  onOpenReleasesPage: () => void;
}

interface AboutSectionProps {
  version?: string;
  tier?: string;
  update?: AboutUpdateProps;
}

type PdfiumProbeState =
  | { kind: 'checking' }
  | { kind: 'ready'; version: string }
  | { kind: 'missing' }
  | { kind: 'unknown' };

/**
 * Compact About & Default Apps guidance section (`UI-02`).
 * Never modifies system file associations automatically; probes PDFium availability live,
 * surfaces open-source component summary, and local-only redacted log policy.
 */
export function AboutSection({ version, tier, update }: AboutSectionProps) {
  const { t, i18n } = useTranslation('common');
  const [note, setNote] = useState<'windows-hint' | 'unsupported' | null>(null);
  const [pdfiumState, setPdfiumState] = useState<PdfiumProbeState>(() =>
    isTauriRuntime() ? { kind: 'checking' } : { kind: 'unknown' },
  );
  const resolvedVersion =
    version ?? (typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0');

  useEffect(() => {
    let active = true;
    void engineClient
      .pluginStatus(PDFIUM_PLUGIN_ID)
      .then((status) => {
        if (!active) return;
        if (!status) {
          setPdfiumState({ kind: 'unknown' });
          return;
        }
        if (status.installed) {
          setPdfiumState({ kind: 'ready', version: status.version?.trim() || '-' });
        } else {
          setPdfiumState({ kind: 'missing' });
        }
      })
      .catch(() => {
        if (active) setPdfiumState({ kind: 'unknown' });
      });
    return () => {
      active = false;
    };
  }, []);

  const handleOpenDefaultApps = () => {
    // ms-settings: is Windows-only and the shell allowlist rejects it elsewhere;
    // on other platforms show guidance instead of firing a doomed request.
    const isWindows =
      typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
    if (!isWindows) {
      setNote('unsupported');
      return;
    }
    setNote('windows-hint');
    void engineClient.openExternalUrl('ms-settings:defaultapps').catch(() => {
      // Strictly keep allowlist error non-fatal; user still sees the safe guidance note.
    });
  };

  const pdfiumText =
    pdfiumState.kind === 'ready'
      ? t('about.pdfium_ready', { version: pdfiumState.version })
      : pdfiumState.kind === 'missing'
        ? t('about.pdfium_missing')
        : pdfiumState.kind === 'checking'
          ? t('about.pdfium_checking')
          : t('about.pdfium_unknown');

  return (
    <div
      data-testid="about-section"
      className="flex flex-col gap-2 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] p-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-[var(--ov-fg)]">{t('about.title')}</span>
        <span className="ov-num font-mono text-[11px] text-[var(--ov-muted)]">
          {t('about.version_label')} {resolvedVersion}
        </span>
      </div>
      <p className="text-[var(--ov-muted)]">{t('app.tagline')}</p>
      {tier && (
        <div data-testid="about-tier">
          {t('status.tier_label', { tier: t(`entitlement.tiers.${tier}`) })}
        </div>
      )}
      {update && (
        <div
          data-testid="about-update-section"
          className="mt-1 flex flex-col gap-2 border-t border-[var(--ov-border-subtle)] pt-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex min-w-0 items-center gap-2 text-[11px] font-medium text-[var(--ov-fg)]">
              <input
                type="checkbox"
                data-testid="about-update-auto-toggle"
                checked={update.autoCheckEnabled}
                onChange={(e) => void update.onToggleAutoCheck(e.target.checked)}
                className="shrink-0"
              />
              <span className="min-w-0 wrap-anywhere">{t('update.auto_check_label')}</span>
            </label>
            <button
              type="button"
              data-testid="about-update-check-btn"
              disabled={update.checking}
              onClick={update.onCheckNow}
              className="shrink-0 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--ov-fg)] hover:bg-[var(--ov-popover-hover)] disabled:opacity-50"
            >
              {update.checking ? t('update.checking') : t('update.check_btn')}
            </button>
          </div>
          <p
            data-testid="about-update-status"
            aria-live="polite"
            className="min-w-0 text-[11px] text-[var(--ov-muted)] wrap-anywhere"
          >
            {update.status === 'checking'
              ? t('update.checking')
              : update.status === 'available' && update.availableUpdate
                ? t('update.available_title', { version: update.availableUpdate.version })
                : update.status === 'up_to_date'
                  ? update.lastCheckedDate
                    ? t('update.up_to_date_with_date', { date: update.lastCheckedDate })
                    : t('update.up_to_date')
                  : update.status === 'unsupported'
                    ? t('update.unsupported')
                    : update.status === 'error'
                      ? t('update.check_failed')
                      : update.lastCheckedDate
                        ? t('update.last_checked', { date: update.lastCheckedDate })
                        : t('update.idle_hint')}
          </p>
          {update.availableUpdate && (
            <div
              data-testid="about-update-available-card"
              className="flex min-w-0 flex-col gap-1.5 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] p-2.5"
            >
              {(() => {
                const dateText = formatReleaseDate(
                  update.availableUpdate.publishedAt,
                  i18n.language,
                );
                return dateText ? (
                  <div className="text-[11px] text-[var(--ov-muted)] wrap-anywhere">
                    {t('update.published_at', { date: dateText })}
                  </div>
                ) : null;
              })()}
              {update.availableUpdate.notesExcerpt && (
                <div
                  data-testid="about-update-notes"
                  className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-[var(--ov-fg)]"
                >
                  {update.availableUpdate.notesExcerpt}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <button
                  type="button"
                  data-testid="about-update-download-btn"
                  onClick={() =>
                    update.onDownload(
                      update.availableUpdate?.releaseUrl ?? UPDATE_CHECK_RELEASES_FALLBACK_URL,
                      update.availableUpdate?.version ?? '',
                    )
                  }
                  className="rounded bg-[var(--ov-fg)] px-2.5 py-1 text-[11px] font-medium text-[var(--ov-bg)] transition-opacity hover:opacity-85"
                >
                  {t('update.download_btn')}
                </button>
                {update.ignoredVersion !== update.availableUpdate.version && (
                  <button
                    type="button"
                    data-testid="about-update-ignore-btn"
                    onClick={() =>
                      update.onIgnoreVersion(update.availableUpdate?.version ?? '')
                    }
                    className="rounded border border-[var(--ov-border)] px-2 py-1 text-[11px] text-[var(--ov-muted)] hover:bg-[var(--ov-popover-hover)] hover:text-[var(--ov-fg)]"
                  >
                    {t('update.ignore_btn')}
                  </button>
                )}
              </div>
            </div>
          )}
          {update.status === 'error' && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="about-update-retry-btn"
                onClick={update.onCheckNow}
                className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-0.5 text-[11px] text-[var(--ov-fg)] hover:bg-[var(--ov-popover-hover)]"
              >
                {t('update.retry_btn')}
              </button>
              <button
                type="button"
                data-testid="about-update-releases-link"
                onClick={update.onOpenReleasesPage}
                className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-0.5 text-[11px] text-[var(--ov-fg)] hover:bg-[var(--ov-popover-hover)]"
              >
                {t('update.open_releases_page')}
              </button>
            </div>
          )}
        </div>
      )}
      <p data-testid="about-pdfium-status" aria-live="polite" className="text-[var(--ov-fg)]">
        {pdfiumText}
      </p>
      <p className="text-[11px] text-[var(--ov-muted)]">{t('about.licenses_note')}</p>
      <p className="text-[11px] text-[var(--ov-muted)]">{t('about.diagnostics_note')}</p>
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <button
          type="button"
          data-testid="about-default-apps-btn"
          onClick={handleOpenDefaultApps}
          className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--ov-fg)] hover:bg-[var(--ov-popover-hover)]"
        >
          {t('about.default_apps_btn')}
        </button>
        <span className="min-w-0 text-[11px] text-[var(--ov-muted)]">
          {t('about.default_apps_note')}
        </span>
      </div>
      {note === 'windows-hint' && (
        <span data-testid="about-default-apps-hint" className="font-mono text-[10px] text-[var(--ov-muted)]">
          ms-settings:defaultapps
        </span>
      )}
      {note === 'unsupported' && (
        <span data-testid="about-default-apps-unsupported" className="text-[11px] text-[var(--ov-muted)]">
          {t('about.default_apps_unsupported')}
        </span>
      )}
    </div>
  );
}
