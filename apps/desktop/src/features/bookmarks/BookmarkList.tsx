import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DocBookmarkItem } from '../../types/core';

export interface BookmarkListActions {
  available: boolean;
  items: readonly DocBookmarkItem[];
  add(): void;
  reveal(item: DocBookmarkItem): void;
  remove(id: string): void;
  clear(): void;
}

/** Presentation only. Consumers may supply a position label, never a persistence callback per row. */
export function BookmarkList({ actions, detail, canReveal, prefix = 'viewer', addLabel, emptyLabel }: {
  actions: BookmarkListActions; detail?: (item: DocBookmarkItem) => string | undefined;
  canReveal?: (item: DocBookmarkItem) => boolean; prefix?: string; addLabel?: string; emptyLabel?: string;
}) {
  const { t } = useTranslation('common');
  const [confirm, setConfirm] = useState(false);
  useEffect(() => { setConfirm(false); }, [actions.items]);
  useEffect(() => {
    if (!confirm) return;
    const id = window.setTimeout(() => setConfirm(false), 3000);
    return () => window.clearTimeout(id);
  }, [confirm]);
  return <section aria-label={t('bookmarks.title')} className="flex min-h-0 min-w-0 flex-1 flex-col">
    <div className="flex shrink-0 flex-wrap justify-between gap-1 border-b border-[var(--ov-border-subtle)] p-2">
      <button type="button" data-testid={`${prefix}-bookmark-add-btn`} disabled={!actions.available} onClick={actions.add}
        className="ov-btn-ghost min-w-0 wrap-anywhere">{addLabel ?? t('bookmarks.add')}</button>
      {actions.items.length > 0 && <button type="button" data-testid={`${prefix}-bookmark-clear-btn`} disabled={!actions.available}
        onBlur={() => setConfirm(false)} onClick={() => { if (confirm) actions.clear(); setConfirm(!confirm); }} className="ov-btn-ghost">
        {t(confirm ? 'bookmarks.confirm_clear' : 'bookmarks.clear')}</button>}
    </div>
    <div className="min-h-0 flex-1 overflow-auto p-2">
      {!actions.items.length && <p>{emptyLabel ?? t('bookmarks.empty')}</p>}
      <ul className="flex flex-col gap-1">{actions.items.map(item => <li key={item.id} data-testid={`${prefix}-bookmark-item-${item.id}`}
        className="flex min-w-0 items-start justify-between gap-1 rounded border border-[var(--ov-border-subtle)] p-2">
        <button type="button" disabled={!actions.available || item.stale || canReveal?.(item) === false}
          onClick={() => actions.reveal(item)} className="flex min-w-0 flex-1 flex-col text-start wrap-anywhere">
          <span className="line-clamp-2 font-medium">{item.title || item.preview || t('bookmarks.title')}</span>
          {detail && <span className="ov-num text-[10px] text-[var(--ov-muted)]">{detail(item)}</span>}
        </button>
        <button type="button" data-testid={`${prefix}-bookmark-delete-${item.id}`} aria-label={t('bookmarks.remove')}
          disabled={!actions.available} onClick={() => actions.remove(item.id)} className="ov-btn-ghost shrink-0">×</button>
      </li>)}</ul>
    </div>
  </section>;
}
