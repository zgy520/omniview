import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { EditorRecoveryItem } from '../generated/core';

export interface EditorRecoveryBannerProps {
  recoveries: EditorRecoveryItem[];
  busy: boolean;
  locale: string;
  onRestore: (item: EditorRecoveryItem) => void;
  onDiscard: (draftId: string) => void;
  onRestoreAll?: () => void;
  onDiscardAll?: () => void;
}

function formatRecoveryTimestamp(updatedAtMs: number, locale: string): string {
  if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) return '';
  try {
    return new Intl.DateTimeFormat(locale || undefined, {
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(new Date(updatedAtMs));
  } catch {
    return '';
  }
}

export function EditorRecoveryBanner({
  recoveries,
  busy,
  locale,
  onRestore,
  onDiscard,
  onRestoreAll,
  onDiscardAll,
}: EditorRecoveryBannerProps) {
  const { t } = useTranslation('common');
  const [expanded, setExpanded] = useState(false);

  if (recoveries.length === 0) return null;
  const primary = recoveries[0]!;
  const primaryTime = formatRecoveryTimestamp(primary.updated_at_ms, locale);
  const showingList = expanded && recoveries.length > 1;

  return (
    <div
      role="status"
      data-testid="editor-recovery-banner"
      className="ov-popover pointer-events-auto flex w-[min(34rem,calc(100vw-2rem))] max-w-full min-w-0 shrink-0 flex-col rounded-xl text-xs text-[var(--ov-fg)]"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="min-w-0 wrap-anywhere font-medium">
            {t('editor.recovery_banner', {
              count: recoveries.length,
              name: primary.title,
            })}
          </span>
          {!showingList && primary.preview && (
            <span
              data-testid="editor-recovery-preview"
              className="min-w-0 max-w-full truncate rounded bg-[var(--ov-chrome)] px-1.5 py-0.5 text-[11px] text-[var(--ov-muted)]"
              title={primary.preview}
            >
              {primary.preview}
            </span>
          )}
          {!showingList && primaryTime && (
            <span className="ov-num shrink-0 text-[11px] text-[var(--ov-muted)]">
              {primaryTime}
            </span>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {recoveries.length > 1 && (
            <button
              type="button"
              data-testid="editor-recovery-list-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
              className="ov-btn-ghost h-6 px-2"
            >
              {expanded
                ? t('editor.recovery_hide_all')
                : t('editor.recovery_show_all', { count: recoveries.length })}
            </button>
          )}
          {showingList ? (
            <>
              {onDiscardAll && (
                <button
                  type="button"
                  data-testid="editor-recovery-discard-all"
                  disabled={busy}
                  onClick={onDiscardAll}
                  className="ov-btn-ghost h-6 px-2"
                >
                  {t('editor.recovery_discard_all')}
                </button>
              )}
              {onRestoreAll && (
                <button
                  type="button"
                  data-testid="editor-recovery-restore-all"
                  disabled={busy}
                  onClick={onRestoreAll}
                  className="ov-btn-primary h-6 px-2.5"
                >
                  {t('editor.recovery_restore_all')}
                </button>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                data-testid="editor-recovery-discard"
                disabled={busy}
                onClick={() => onDiscard(primary.draft_id)}
                className="ov-btn-ghost h-6 px-2"
              >
                {t('editor.recovery_discard')}
              </button>
              <button
                type="button"
                data-testid="editor-recovery-restore"
                disabled={busy}
                onClick={() => onRestore(primary)}
                className="ov-btn-primary h-6 px-2.5"
              >
                {t('editor.recovery_restore')}
              </button>
            </>
          )}
        </div>
      </div>

      {expanded && recoveries.length > 1 && (
        <ul
          data-testid="editor-recovery-list"
          className="max-h-40 min-w-0 overflow-auto rounded-b-xl divide-y divide-[var(--ov-border-subtle)] border-t border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)]/60"
        >
          {recoveries.map((item) => {
            const stamp = formatRecoveryTimestamp(item.updated_at_ms, locale);
            return (
              <li
                key={item.draft_id}
                data-testid="editor-recovery-item"
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-1.5"
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="min-w-0 truncate font-medium text-[var(--ov-fg)]">
                    {item.title}
                  </span>
                  {item.preview && (
                    <span
                      data-testid="editor-recovery-item-preview"
                      className="min-w-0 max-w-full truncate rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[11px] text-[var(--ov-muted)]"
                      title={item.preview}
                    >
                      {item.preview}
                    </span>
                  )}
                  {stamp && (
                    <span className="ov-num shrink-0 text-[11px] text-[var(--ov-muted)]">
                      {stamp}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="editor-recovery-item-discard"
                    disabled={busy}
                    onClick={() => onDiscard(item.draft_id)}
                    className="ov-btn-ghost h-6 px-2"
                  >
                    {t('editor.recovery_discard')}
                  </button>
                  <button
                    type="button"
                    data-testid="editor-recovery-item-restore"
                    disabled={busy}
                    onClick={() => onRestore(item)}
                    className="ov-btn-primary h-6 px-2.5"
                  >
                    {t('editor.recovery_restore')}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
