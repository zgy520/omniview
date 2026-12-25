import { useTranslation } from 'react-i18next';
import { IconClose } from './Icons';
import type { ShellError } from '../store/appStore';
import type { AppErrorPayload } from '../types/core';
import { appErrorI18nKey, sanitizeErrorParamsForDisplay } from '../utils/appError';
import { formatResourceUriLocation } from '../utils/resourceUri';

interface ShellErrorBannerProps {
  errors: ShellError[];
  onDismiss: (id: number) => void;
  onRetry: (error: ShellError) => void;
  onReveal: (uri: string) => void;
  onOpenWithDefaultApp: (uri: string) => void;
}

/**
 * Actionable shell errors. Every failure stays visible until dismissed (a
 * later failure never overwrites an earlier one), offers the recovery that
 * fits it — retry, reveal in folder, open with the default app — and never
 * renders raw exception text or full paths.
 */
export function ShellErrorBanner({
  errors,
  onDismiss,
  onRetry,
  onReveal,
  onOpenWithDefaultApp,
}: ShellErrorBannerProps) {
  const { t } = useTranslation('common');
  if (errors.length === 0) return null;
  return (
    <div data-testid="shell-error-list" className="flex flex-col">
      {errors.map((error) => {
        const isLocalFile = error.uri?.toLowerCase().startsWith('file://') ?? false;
        return (
          <div
            key={error.id}
            role="alert"
            data-testid="shell-error-banner"
            className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--ov-danger)]/35 bg-[var(--ov-log-error-bg)] px-4 py-2 text-xs text-[var(--ov-danger)]"
          >
            <span className="min-w-0 flex-1 wrap-anywhere">
              {error.uri && (
                <span className="font-medium">
                  {formatResourceUriLocation(error.uri).fileName}
                  {': '}
                </span>
              )}
              {t(appErrorI18nKey(error), sanitizeErrorParamsForDisplay(error.params))}
            </span>
            {error.retryKind && (
              <button
                type="button"
                data-testid="shell-error-retry-btn"
                onClick={() => onRetry(error)}
                className="shrink-0 rounded border border-[var(--ov-danger)]/40 px-2 py-0.5 font-medium hover:bg-[var(--ov-accent-soft)]"
              >
                {t('app_shell.reload_file')}
              </button>
            )}
            {error.uri && isLocalFile && (
              <>
                <button
                  type="button"
                  data-testid="shell-error-reveal-btn"
                  onClick={() => onReveal(error.uri as string)}
                  className="shrink-0 rounded border border-[var(--ov-danger)]/40 px-2 py-0.5 hover:bg-[var(--ov-accent-soft)]"
                >
                  {t('app_shell.reveal_in_folder')}
                </button>
                <button
                  type="button"
                  data-testid="shell-error-open-default-btn"
                  onClick={() => onOpenWithDefaultApp(error.uri as string)}
                  className="shrink-0 rounded border border-[var(--ov-danger)]/40 px-2 py-0.5 hover:bg-[var(--ov-accent-soft)]"
                >
                  {t('app_shell.open_with_default_app')}
                </button>
              </>
            )}
            <button
              type="button"
              aria-label={t('entitlement.close')}
              title={t('entitlement.close')}
              onClick={() => onDismiss(error.id)}
              className="shrink-0 rounded p-1 hover:bg-[var(--ov-accent-soft)]"
            >
              <IconClose size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

interface WakeErrorPlaceholderProps {
  fileName: string;
  error: AppErrorPayload;
  onRetry: () => void;
  onReveal: () => void;
  onOpenWithDefaultApp: () => void;
  onRemove: () => void;
}

/**
 * A dormant/hibernated tab whose file could not be reopened. The tab is kept
 * (never silently dropped from the session) with the actions that can fix it.
 */
export function WakeErrorPlaceholder({
  fileName,
  error,
  onRetry,
  onReveal,
  onOpenWithDefaultApp,
  onRemove,
}: WakeErrorPlaceholderProps) {
  const { t } = useTranslation('common');
  return (
    <div className="flex min-w-0 flex-1 items-center justify-center p-6">
      <div
        data-testid="wake-error-placeholder"
        role="alert"
        className="flex min-w-0 max-w-full flex-col items-center gap-3 rounded-xl border border-[var(--ov-border)] bg-[var(--ov-surface)] p-6 text-center text-sm"
      >
        <div className="min-w-0 font-medium text-[var(--ov-fg)] wrap-anywhere">{fileName}</div>
        <div className="min-w-0 text-xs text-[var(--ov-muted)] wrap-anywhere">
          {t(appErrorI18nKey(error), sanitizeErrorParamsForDisplay(error.params))}
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            data-testid="wake-error-retry-btn"
            onClick={onRetry}
            className="rounded-md bg-[var(--ov-fg)] px-3 py-1.5 text-xs font-medium text-[var(--ov-bg)] transition-opacity hover:opacity-85"
          >
            {t('app_shell.reload_file')}
          </button>
          <button
            type="button"
            data-testid="wake-error-reveal-btn"
            onClick={onReveal}
            className="rounded-md border border-[var(--ov-border)] px-3 py-1.5 text-xs text-[var(--ov-fg)] hover:bg-[var(--ov-surface-hover)]"
          >
            {t('app_shell.reveal_in_folder')}
          </button>
          <button
            type="button"
            data-testid="wake-error-open-default-btn"
            onClick={onOpenWithDefaultApp}
            className="rounded-md border border-[var(--ov-border)] px-3 py-1.5 text-xs text-[var(--ov-fg)] hover:bg-[var(--ov-surface-hover)]"
          >
            {t('app_shell.open_with_default_app')}
          </button>
          <button
            type="button"
            data-testid="wake-error-remove-btn"
            onClick={onRemove}
            className="rounded-md border border-[var(--ov-border)] px-3 py-1.5 text-xs text-[var(--ov-fg)] hover:bg-[var(--ov-surface-hover)]"
          >
            {t('toolbar.close_tab')}
          </button>
        </div>
      </div>
    </div>
  );
}
