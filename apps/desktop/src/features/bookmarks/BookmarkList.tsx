import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DocBookmarkItem } from '../../types/core';
import { BookmarkConfirmButton, BookmarkReviewHeader, type BookmarkReviewActions } from './BookmarkReview';

import { IconClose } from '../../components/Icons';

export interface BookmarkListActions {
  available: boolean;
  items: readonly DocBookmarkItem[];
  add(): void;
  reveal(item: DocBookmarkItem): void;
  remove(id: string): void;
  clear(): void;
  review: BookmarkReviewActions;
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
  const review = actions.items.filter(item => item.needs_review);
  const rows = (items: readonly DocBookmarkItem[]) => <ul className="flex flex-col gap-1">{items.map(item =>
    <li key={item.id} data-testid={`${prefix}-bookmark-item-${item.id}`}
      className="flex min-w-0 items-start justify-between gap-1 rounded border border-[var(--ov-border-subtle)] p-2">
      <button type="button" disabled={!actions.available || item.stale || canReveal?.(item) === false}
        onClick={() => actions.reveal(item)} className="flex min-w-0 flex-1 flex-col text-start wrap-anywhere">
        <span className="line-clamp-2 font-medium">{item.title || item.preview || t('bookmarks.title')}</span>
        {detail && <span className="ov-num text-[10px] text-[var(--ov-muted)]">{detail(item)}</span>}
      </button>
      {item.needs_review && <BookmarkConfirmButton id={item.id} disabled={!actions.available} onConfirm={actions.review.confirm} />}
      <button type="button" data-testid={`${prefix}-bookmark-delete-${item.id}`} aria-label={t('bookmarks.remove')}
        disabled={!actions.available} onClick={() => actions.remove(item.id)} className="ov-btn-ghost inline-flex shrink-0 items-center justify-center"><IconClose size={11} /></button>
    </li>)}</ul>;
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
      {rows(actions.items.filter(item => !item.needs_review))}
      {review.length > 0 && <>
        <BookmarkReviewHeader count={review.length} disabled={!actions.available} onClear={actions.review.clear} />
        {rows(review)}
      </>}
    </div>
  </section>;
}
