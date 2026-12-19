import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../services/engineClient';

interface AboutSectionProps {
  version?: string;
}

/**
 * Compact About & Default Apps guidance section (`UI-02`).
 * Never modifies system file associations automatically; surfaces PDFium bundled status,
 * open-source component summary, and local-only redacted log policy.
 */
export function AboutSection({ version }: AboutSectionProps) {
  const { t } = useTranslation('common');
  const [noteVisible, setNoteVisible] = useState(false);
  const resolvedVersion =
    version ?? (typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0');

  const handleOpenDefaultApps = () => {
    setNoteVisible(true);
    void engineClient.openExternalUrl('ms-settings:defaultapps').catch(() => {
      // Strictly keep allowlist error non-fatal; user still sees the safe guidance note.
    });
  };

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
      <p className="text-[var(--ov-fg)]">{t('about.pdfium_bundled')}</p>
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
      {noteVisible && (
        <span data-testid="about-default-apps-hint" className="font-mono text-[10px] text-[var(--ov-muted)]">
          ms-settings:defaultapps
        </span>
      )}
    </div>
  );
}
