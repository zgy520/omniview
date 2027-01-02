import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExplorerSnapshotMeta } from '../../generated/core';
import { ViewerStatusItems } from '../ShellSlots';
import { IconCollection, IconSplitPane } from '../Icons';
import { formatClock, formatSize } from './formatters';

export interface ExplorerStatusBarProps {
  locale: string;
  uri: string;
  searching: boolean;
  setSearchStatusTarget: (el: HTMLDivElement | null) => void;
  meta: ExplorerSnapshotMeta | null;
  viewTotal: number;
  selectionSummary: {
    count: number;
    knownBytes: number;
    missingCount: number;
  };
  autoRefresh: boolean;
  updatedAt: number | null;
  onToggleAutoRefresh: () => void;
  onOpenInSplit?: (uri: string) => void;
  collectionCount: number;
  collectionOpen: boolean;
  collectionTriggerRef: RefObject<HTMLButtonElement | null>;
  collectionPanelId: string;
  onToggleCollection: () => void;
}

export function ExplorerStatusBar({
  locale,
  uri,
  searching,
  setSearchStatusTarget,
  meta,
  viewTotal,
  selectionSummary,
  autoRefresh,
  updatedAt,
  onToggleAutoRefresh,
  onOpenInSplit,
  collectionCount,
  collectionOpen,
  collectionTriggerRef,
  collectionPanelId,
  onToggleCollection,
}: ExplorerStatusBarProps) {
  const { t } = useTranslation('common');

  return (
    <ViewerStatusItems>
      <div role="status" className="flex min-w-0 flex-1 flex-nowrap items-center justify-between gap-2 text-[11px]">
        {searching ? (
          <div ref={setSearchStatusTarget} className="flex min-w-0 items-center gap-2 overflow-hidden" />
        ) : (
          <div className="flex min-w-0 items-center gap-2 overflow-hidden">
            {meta && (
              <>
                <span className="ov-num shrink-0">
                  {t('explorer.showing', { shown: viewTotal, total: meta.total_known })}
                </span>
                {meta.bytes_estimate > 0 && (
                  <span
                    data-testid="explorer-index-stats"
                    className="ov-num shrink-0 rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]"
                  >
                    {t('explorer.index_memory', { size: formatSize(meta.bytes_estimate, locale) })}
                  </span>
                )}
                {meta.status === 'truncated' && (
                  <span
                    data-testid="explorer-truncated-badge"
                    className="shrink-0 rounded bg-[var(--ov-log-warn)]/15 px-1.5 py-0.5 text-[10px] font-medium text-[var(--ov-log-warn)]"
                  >
                    {t('explorer.truncated_badge')}
                  </span>
                )}
              </>
            )}
            <span className="ov-num min-w-0 truncate">
              {t('explorer.selected_count', { count: selectionSummary.count })}
              {selectionSummary.count > 0 &&
                ` · ${t('explorer.selected_known_size', {
                  size: formatSize(selectionSummary.knownBytes, locale),
                })}`}
              {selectionSummary.missingCount > 0 &&
                ` · ${t('explorer.selected_unknown_size', {
                  count: selectionSummary.missingCount,
                })}`}
            </span>
          </div>
        )}
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-pressed={autoRefresh}
            data-testid="explorer-auto-refresh"
            onClick={onToggleAutoRefresh}
            className={`ov-btn-ghost ov-num h-5 px-2 text-[11px] ${
              autoRefresh ? 'text-[var(--ov-fg)]' : 'text-[var(--ov-muted)]'
            }`}
          >
            {t(autoRefresh ? 'explorer.auto_refresh_on' : 'explorer.auto_refresh_off')}
            {updatedAt !== null && ` · ${t('explorer.auto_refresh_updated', { time: formatClock(updatedAt, locale) })}`}
          </button>
          {onOpenInSplit && (
            <button
              type="button"
              data-testid="explorer-open-in-split"
              onClick={() => onOpenInSplit(uri)}
              className="ov-btn-ghost h-5 gap-1 px-2 text-[11px] text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
            >
              <IconSplitPane size={11} />
              <span>{t('explorer.open_in_split')}</span>
            </button>
          )}
          <button
            type="button"
            ref={collectionTriggerRef}
            aria-expanded={collectionOpen}
            aria-controls={collectionOpen ? collectionPanelId : undefined}
            aria-haspopup="dialog"
            data-testid="explorer-collection-toggle"
            onClick={onToggleCollection}
            className={`ov-btn-ghost h-5 gap-1 px-2 text-[11px] ${
              collectionOpen || collectionCount > 0
                ? 'ov-btn-ghost-active'
                : 'text-[var(--ov-muted)] hover:text-[var(--ov-fg)]'
            }`}
          >
            <IconCollection size={11} />
            <span>{t('explorer.collection', { count: collectionCount })}</span>
          </button>
        </div>
      </div>
    </ViewerStatusItems>
  );
}
