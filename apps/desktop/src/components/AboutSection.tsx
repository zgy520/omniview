import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../services/engineClient';
import { isTauriRuntime } from '../services/transport';

const PDFIUM_PLUGIN_ID = 'omniview.viewer.pdfium';

interface AboutSectionProps {
  version?: string;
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
export function AboutSection({ version }: AboutSectionProps) {
  const { t } = useTranslation('common');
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
