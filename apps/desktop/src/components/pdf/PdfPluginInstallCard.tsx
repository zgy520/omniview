import { useTranslation } from 'react-i18next';

export interface PdfPluginInstallCardProps {
  installing: boolean;
  receivedBytes: number;
  installError: string | null;
  onInstallOnline: () => void;
  onImportLocal: () => void;
}

export function PdfPluginInstallCard({
  installing,
  receivedBytes,
  installError,
  onInstallOnline,
  onImportLocal,
}: PdfPluginInstallCardProps) {
  const { t, i18n } = useTranslation('common');
  const formattedBytes = new Intl.NumberFormat(i18n.language).format(receivedBytes);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 items-center-safe justify-center-safe overflow-auto p-6">
      <section
        data-testid="pdf-plugin-install-card"
        className="flex w-full max-w-lg flex-col gap-4 rounded-lg border border-[var(--ov-border)] bg-[var(--ov-surface)] p-6"
      >
        <h2 className="text-lg font-semibold text-[var(--ov-fg)]">{t('plugin.pdf_title')}</h2>
        <p className="text-sm text-[var(--ov-muted)]">{t('plugin.pdf_desc')}</p>

        {installing && (
          <div className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] p-3 text-xs">
            <div className="font-medium text-[var(--ov-fg)]">{t('plugin.installing')}</div>
            <div className="mt-1 font-mono text-[var(--ov-muted)]">
              {t('plugin.progress_bytes', { received: formattedBytes })}
            </div>
          </div>
        )}

        {installError && (
          <div className="rounded border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700 wrap-anywhere">
            {installError}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={installing}
            onClick={onInstallOnline}
            className="ov-btn-primary px-4 py-2 text-sm"
          >
            {t('plugin.install_online')}
          </button>
          <button
            type="button"
            disabled={installing}
            onClick={onImportLocal}
            className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-3 py-2 text-sm hover:border-[var(--ov-accent)] disabled:opacity-50"
          >
            {t('plugin.import_local')}
          </button>
        </div>
      </section>
    </div>
  );
}
