import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

/** Bookmarks carried over from earlier content of the file (ADR-022). */
export interface BookmarkReviewActions {
  confirm(id: string): void;
  clear(): void;
}

/** Heads the group of bookmarks whose position the user still has to check. */
export function BookmarkReviewHeader({ count, disabled, onClear }: { count: number; disabled: boolean; onClear(): void }) {
  const { t } = useTranslation('common');
  const [sure, setSure] = useState(false);
  useEffect(() => { setSure(false); }, [count]);
  return <div data-testid="bookmark-review-header"
    className="flex min-w-0 flex-wrap items-center justify-between gap-1 py-1 text-[11px] text-[var(--ov-log-warn)]">
    <span className="min-w-0 wrap-anywhere">{t('bookmarks.review_title', { count })}</span>
    <button type="button" data-testid="bookmark-review-clear-btn" disabled={disabled} onBlur={() => setSure(false)}
      onClick={() => { if (sure) onClear(); setSure(!sure); }} className="ov-btn-ghost min-w-0 wrap-anywhere text-[11px]">
      {t(sure ? 'bookmarks.confirm_clear' : 'bookmarks.review_clear')}</button>
  </div>;
}

export function BookmarkConfirmButton({ id, disabled, onConfirm }: { id: string; disabled: boolean; onConfirm(id: string): void }) {
  const { t } = useTranslation('common');
  return <button type="button" data-testid={`bookmark-confirm-${id}`} disabled={disabled} title={t('bookmarks.review_confirm_hint')}
    onClick={() => onConfirm(id)} className="ov-btn-ghost shrink-0 px-1 text-[11px]">{t('bookmarks.review_confirm')}</button>;
}
