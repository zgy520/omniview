import { useTranslation } from 'react-i18next';
import type { ExplorerSnapshotMeta } from '../../generated/core';
import { explorerClient } from '../../services/explorerClient';
import { COLLECTION_MAX } from './collection';
import { formatSize } from './formatters';
import type { ActiveTransferState } from './useExplorerFileOps';

export interface ExplorerBannersProps {
  locale: string;
  searching: boolean;
  meta: ExplorerSnapshotMeta | null;
  activeTransfer: ActiveTransferState | null;
  fileOpNotice: { text: string; failed: boolean } | null;
  onDismissFileOpNotice: () => void;
  navFailed: boolean;
  onDismissNavFailed: () => void;
  systemActionFailed: boolean;
  onDismissSystemActionFailed: () => void;
  pasteFailed: boolean;
  onDismissPasteFailed: () => void;
  onContinueScan: () => void;
  slowCheck: boolean;
  collectionFull: boolean;
  onDismissCollectionFull: () => void;
  budgetNotice: boolean;
}

export function ExplorerBanners({
  locale,
  searching,
  meta,
  activeTransfer,
  fileOpNotice,
  onDismissFileOpNotice,
  navFailed,
  onDismissNavFailed,
  systemActionFailed,
  onDismissSystemActionFailed,
  pasteFailed,
  onDismissPasteFailed,
  onContinueScan,
  slowCheck,
  collectionFull,
  onDismissCollectionFull,
  budgetNotice,
}: ExplorerBannersProps) {
  const { t } = useTranslation('common');

  return (
    <>
      {activeTransfer && (
        <div
          role="status"
          data-testid="explorer-transfer-progress"
          className="order-last flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]"
        >
          <span className="min-w-0 truncate">
            {t(activeTransfer.mode === 'move' ? 'explorer.transfer_moving' : 'explorer.transfer_copying')}
            {' · '}
            {t('explorer.transfer_progress', {
              done: activeTransfer.itemsDone,
              total: activeTransfer.totalItems,
              size: formatSize(activeTransfer.bytesCopied, locale),
            })}
          </span>
          <button
            type="button"
            data-testid="explorer-transfer-cancel"
            onClick={() => void explorerClient.cancel(activeTransfer.requestId)}
            className="ov-btn-ghost h-6 shrink-0 px-2"
          >
            {t('explorer.transfer_cancel')}
          </button>
        </div>
      )}
      {fileOpNotice && (
        <div
          role="status"
          data-testid="explorer-file-op-notice"
          data-failed={fileOpNotice.failed || undefined}
          className={`order-last flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] px-3 py-1.5 text-xs ${
            fileOpNotice.failed ? 'bg-[var(--ov-log-error-bg)] text-[var(--ov-danger)]' : 'bg-[var(--ov-surface)] text-[var(--ov-fg)]'}`}
        >
          <span className="min-w-0 wrap-anywhere">{fileOpNotice.text}</span>
          <button
            type="button"
            onClick={onDismissFileOpNotice}
            className="ov-btn-ghost h-6 shrink-0 px-2"
          >
            {t('entitlement.close')}
          </button>
        </div>
      )}
      {navFailed && (
        <div role="alert" className="flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-log-error-bg)] px-3 py-1.5 text-xs text-[var(--ov-fg)]">
          <span>{t('explorer.nav_failed')}</span>
          <button type="button" onClick={onDismissNavFailed} className="ov-btn-ghost h-6 px-2">
            {t('entitlement.close')}
          </button>
        </div>
      )}
      {systemActionFailed && (
        <div role="alert" data-testid="explorer-system-error" className="flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]">
          <span className="min-w-0 wrap-anywhere">{t('explorer.system_action_failed')}</span>
          <button type="button" onClick={onDismissSystemActionFailed} className="ov-btn-ghost h-6 px-2">
            {t('entitlement.close')}
          </button>
        </div>
      )}
      {pasteFailed && (
        <div role="alert" className="flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]">
          <span className="min-w-0">{t('explorer.paste_path_failed')}</span>
          <button type="button" onClick={onDismissPasteFailed} className="ov-btn-ghost h-6 px-2">
            {t('entitlement.close')}
          </button>
        </div>
      )}
      {!searching && meta?.status === 'truncated' && (
        <div
          role="status"
          data-testid="explorer-truncated-banner"
          className="flex min-w-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-muted)]"
        >
          <span className="min-w-0 wrap-anywhere">
            {t(meta.can_continue ? 'explorer.truncated' : 'explorer.truncated_limit', { count: meta.total_known })}
            {meta.examined > 0 && ` · ${t('explorer.truncated_detail', { examined: meta.examined, memory: formatSize(meta.bytes_estimate, locale) })}`}
          </span>
          {meta.can_continue && (
            <button
              type="button"
              data-testid="explorer-continue-scan-btn"
              onClick={onContinueScan}
              className="ov-btn-ghost ov-btn-ghost-active h-6 shrink-0 px-2.5"
            >
              {t('explorer.continue_scan')}
            </button>
          )}
        </div>
      )}
      {!searching && meta?.status === 'partial' && (
        <div role="status" className="border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-muted)]">
          {t('explorer.partial', { count: meta.skipped })}
        </div>
      )}
      {slowCheck && (
        <div role="status" data-testid="explorer-slow-check" className="border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-muted)]">
          {t('explorer.recheck_slow')}
        </div>
      )}
      {collectionFull && (
        <div role="status" data-testid="explorer-collection-full" className="flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]">
          <span className="min-w-0 wrap-anywhere">{t('explorer.collection_full', { max: COLLECTION_MAX })}</span>
          <button type="button" onClick={onDismissCollectionFull} className="ov-btn-ghost h-6 shrink-0 px-2">
            {t('entitlement.close')}
          </button>
        </div>
      )}
      {!searching && budgetNotice && (
        <div role="status" className="border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-muted)]">
          {t('explorer.selection_budget')}
        </div>
      )}
    </>
  );
}
