import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import {
  BUILT_IN_SEARCH_PRESETS,
  type SearchHistoryItem,
  type SearchPreset,
} from './utils/searchHistory';

import { IconClose } from '../Icons';

interface SearchHistoryPopoverProps {
  open: boolean;
  anchorContainerRef: React.RefObject<HTMLElement | null>;
  historyItems: SearchHistoryItem[];
  canSaveCurrent: boolean;
  showLogPresets?: boolean;
  onApplyPreset: (preset: SearchPreset) => void;
  onApplyHistory: (item: SearchHistoryItem) => void;
  onTogglePin: (id: string) => void;
  onRemoveItem: (id: string) => void;
  onSaveCurrent: () => void;
  onClearRecent: () => void;
  onClose: () => void;
}

export function SearchHistoryPopover({
  open,
  anchorContainerRef,
  historyItems,
  canSaveCurrent,
  showLogPresets = true,
  onApplyPreset,
  onApplyHistory,
  onTogglePin,
  onRemoveItem,
  onSaveCurrent,
  onClearRecent,
  onClose,
}: SearchHistoryPopoverProps) {
  const { t } = useTranslation('common');
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && anchorContainerRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    window.addEventListener('mousedown', onMouseDown);
    const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      onClose();
      return true;
    });
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      unregisterDismiss();
    };
  }, [open, anchorContainerRef, onClose]);

  if (!open) return null;

  const pinnedItems = historyItems.filter((i) => i.pinned);
  const recentItems = historyItems.filter((i) => !i.pinned);
  const hasAnyUnpinned = recentItems.length > 0;

  const renderItem = (item: SearchHistoryItem) => {
    const incChipsLabel =
      item.includeTerms && item.includeTerms.length > 0
        ? item.includeTerms.join(item.includeMode === 'any' ? ' | ' : ' & ')
        : '';
    const excChipsLabel =
      item.excludeTerms && item.excludeTerms.length > 0
        ? item.excludeTerms.map((t) => `-${t}`).join(' ')
        : '';
    const label =
      [item.query, incChipsLabel].filter(Boolean).join(' + ') ||
      (item.levels.length > 0 ? item.levels.map((l) => l.toUpperCase()).join(' + ') : '') ||
      [item.exclude ? `-${item.exclude}` : '', excChipsLabel].filter(Boolean).join(' ');

    return (
      <div
        key={item.id}
        data-testid={`search-history-item-${item.id}`}
        className="group flex items-center justify-between gap-1.5 rounded px-2 py-1 hover:bg-[var(--ov-accent-soft)]"
      >
        <button
          type="button"
          onClick={() => onApplyHistory(item)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-start text-[11px] text-[var(--ov-fg)]"
        >
          <span className="shrink-0 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1 py-0.5 font-mono text-[9px] text-[var(--ov-muted)]">
            {item.mode === 'filter' ? t('text_viewer.mode_filter') : t('text_viewer.mode_find')}
          </span>
          <span className="min-w-0 flex-1 truncate font-mono">{label}</span>
          {item.caseSensitive && (
            <span className="shrink-0 rounded bg-[var(--ov-surface)] px-1 font-mono text-[9px] text-[var(--ov-muted)]">
              Aa
            </span>
          )}
          {item.useRegex && (
            <span className="shrink-0 rounded bg-[var(--ov-surface)] px-1 font-mono text-[9px] text-[var(--ov-muted)]">
              .*
            </span>
          )}
          {item.exclude && (
            <span className="max-w-20 shrink-0 truncate rounded bg-[var(--ov-surface)] px-1 font-mono text-[9px] text-[var(--ov-log-warn)]">
              -{item.exclude}
            </span>
          )}
        </button>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            data-testid={`history-pin-${item.id}`}
            aria-label={
              item.pinned ? t('text_viewer.search_history_unpin') : t('text_viewer.search_history_pin')
            }
            title={
              item.pinned ? t('text_viewer.search_history_unpin') : t('text_viewer.search_history_pin')
            }
            onClick={() => onTogglePin(item.id)}
            className={`px-1 text-xs leading-none ${
              item.pinned
                ? 'text-amber-500'
                : 'text-[var(--ov-muted)] opacity-70 hover:text-[var(--ov-fg)] hover:opacity-100'
            }`}
          >
            {item.pinned ? '★' : '☆'}
          </button>
          <button
            type="button"
            data-testid={`history-remove-${item.id}`}
            aria-label={t('text_viewer.search_history_remove')}
            title={t('text_viewer.search_history_remove')}
            onClick={() => onRemoveItem(item.id)}
            className="px-1 text-xs leading-none text-[var(--ov-muted)] opacity-70 hover:text-[var(--ov-log-error)] hover:opacity-100"
          >
            <IconClose size={11} />
          </button>
        </div>
      </div>
    );
  };

  return (
    <div
      ref={popoverRef}
      data-testid="search-history-popover"
      className="absolute start-0 top-full z-40 mt-1 w-96 max-w-[92vw] rounded-md border border-[var(--ov-border)] bg-[var(--ov-popover-bg)] p-2 text-xs text-[var(--ov-popover-fg)] shadow-xl"
    >
      {/* Built-in Troubleshooting Presets (Shown for Log Profile Only) */}
      {showLogPresets && (
        <div className="mb-2 border-b border-[var(--ov-border-subtle)] pb-2">
          <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--ov-muted)]">
            {t('text_viewer.search_history_presets')}
          </div>
          <div className="flex flex-wrap gap-1">
            {BUILT_IN_SEARCH_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                data-testid={`search-preset-${preset.id}`}
                onClick={() => onApplyPreset(preset)}
                className="rounded-full border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--ov-fg)] transition-colors hover:border-[var(--ov-fg)] hover:bg-[var(--ov-accent-soft)]"
              >
                {t(preset.labelKey)}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Pinned Favorites */}
      {pinnedItems.length > 0 && (
        <div className="mb-2 border-b border-[var(--ov-border-subtle)] pb-1.5">
          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-[var(--ov-muted)]">
            {t('text_viewer.search_history_pinned')}
          </div>
          <div className="flex max-h-28 flex-col gap-0.5 overflow-y-auto">
            {pinnedItems.map(renderItem)}
          </div>
        </div>
      )}

      {/* Recent History */}
      <div>
        <div className="mb-1 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wide text-[var(--ov-muted)]">
          <span>{t('text_viewer.search_history_recent')}</span>
          <div className="flex items-center gap-2">
            {canSaveCurrent && (
              <button
                type="button"
                data-testid="history-save-current"
                onClick={onSaveCurrent}
                className="normal-case text-[10px] font-medium text-[var(--ov-fg)] hover:underline"
              >
                {t('text_viewer.search_history_save_current')}
              </button>
            )}
            {hasAnyUnpinned && (
              <button
                type="button"
                data-testid="history-clear-btn"
                onClick={onClearRecent}
                className="normal-case text-[10px] font-medium text-[var(--ov-muted)] hover:text-[var(--ov-fg)] hover:underline"
              >
                {t('text_viewer.search_history_clear')}
              </button>
            )}
          </div>
        </div>
        {recentItems.length === 0 ? (
          <div className="py-2 text-center text-[11px] text-[var(--ov-muted)]">
            {t('text_viewer.search_history_empty')}
          </div>
        ) : (
          <div className="flex max-h-40 flex-col gap-0.5 overflow-y-auto">
            {recentItems.map(renderItem)}
          </div>
        )}
      </div>
    </div>
  );
}
