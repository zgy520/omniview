import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatTimeDelta } from './utils/logTime';
import { bookmarkCommands } from '../../viewers/bookmarkCapability';
import { BookmarkConfirmButton, BookmarkReviewHeader, type BookmarkReviewActions } from '../../features/bookmarks/BookmarkReview';

import { IconClose } from '../Icons';

export interface LogBookmarkItem {
  id: string;
  lineNumber: number;
  byteOffset?: number;
  totalLineBytes?: number;
  preview: string;
  tsMs: number | null;
  note?: string;
  stale?: boolean;
  needsReview?: boolean;
}

interface LogBookmarksPanelProps {
  bookmarks: LogBookmarkItem[];
  /** LOG-12: optimistic-update failure notice, shown instead of silent divergence. */
  notice?: string | null;
  canReveal: boolean;
  onJump: (id: string) => void;
  onStepBookmark: (delta: number) => void;
  onUpdateNote?: (id: string, note: string, expected: string) => void;
  onRemoveBookmark: (id: string) => void;
  onClearBookmarks: () => void;
  review: BookmarkReviewActions;
  onOpenExport: () => void;
  onClose: () => void;
}

export function LogBookmarksPanel({
  bookmarks,
  notice,
  canReveal, onJump,
  onStepBookmark,
  onUpdateNote,
  onRemoveBookmark,
  onClearBookmarks,
  review,
  onOpenExport,
  onClose,
}: LogBookmarksPanelProps) {
  const { t, i18n } = useTranslation('common');
  const numbers = new Intl.NumberFormat(i18n.language);
  const [editing, setEditing] = useState<{id:string; note:string} | null>(null);
  const [confirmClear,setConfirmClear] = useState(false);
  useEffect(() => { setConfirmClear(false); }, [bookmarks]);
  const [draftNote, setDraftNote] = useState<string>('');
  const sorted = [...bookmarks].sort((a, b) => a.lineNumber - b.lineNumber);
  const spanInfo =
    sorted.length >= 2
      ? {
          first: sorted[0].lineNumber + 1,
          last: sorted[sorted.length - 1].lineNumber + 1,
          lines: sorted[sorted.length - 1].lineNumber - sorted[0].lineNumber + 1,
        }
      : null;

  function startEditNote(bm: LogBookmarkItem) {
    setEditing({id: bm.id,note: bm.note ?? ''});
    setDraftNote(bm.note ?? '');
  }

  function commitEditNote() {
    if (editing) onUpdateNote?.(editing.id, draftNote.trim(), editing.note);
    setEditing(null);
  }

  return (
    <aside
      data-testid="log-bookmarks-panel"
      aria-label={t('text_viewer.bookmarks_title')}
      className="flex w-72 shrink-0 flex-col border-s border-[var(--ov-border)] bg-[var(--ov-chrome)] text-xs"
    >
      <div className="flex items-center justify-between gap-1 border-b border-[var(--ov-border)] px-3 py-2">
        <span className="truncate font-semibold text-[var(--ov-fg)]">
          {t('text_viewer.bookmarks_title')} ({numbers.format(sorted.length)})
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="bookmarks-prev-btn"
            title={`${t(bookmarkCommands.previous.label)} (${bookmarkCommands.previous.shortcut})`}
            onClick={() => onStepBookmark(-1)}
            disabled={!canReveal || sorted.length === 0}
            className="ov-btn-ghost px-1.5 text-[11px] disabled:opacity-40"
          >
            {t('text_viewer.bookmarks_prev')}
          </button>
          <button
            type="button"
            data-testid="bookmarks-next-btn"
            title={`${t(bookmarkCommands.next.label)} (${bookmarkCommands.next.shortcut})`}
            onClick={() => onStepBookmark(1)}
            disabled={!canReveal || sorted.length === 0}
            className="ov-btn-ghost px-1.5 text-[11px] disabled:opacity-40"
          >
            {t('text_viewer.bookmarks_next')}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('text_viewer.search_close')}
            className="ov-btn-ghost px-1.5 text-sm leading-none"
          >
            <IconClose size={12} />
          </button>
        </div>
      </div>

      {notice && (
        <div
          role="alert"
          data-testid="bookmarks-notice"
          className="border-b border-[var(--ov-border)] px-3 py-1.5 text-[11px] text-[var(--ov-log-error)]"
        >
          {notice}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {sorted.length === 0 ? (
          <div className="py-4 text-center text-[11px] text-[var(--ov-muted)]">
            {t('text_viewer.bookmarks_empty')}
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {[sorted.filter(b => !b.needsReview), sorted.filter(b => b.needsReview)].flatMap((group, part) => [
              part === 1 && group.length > 0 && (
                <BookmarkReviewHeader key="review" count={group.length} disabled={!canReveal} onClear={review.clear} />
              ),
              ...group.map((bm, idx) => {
              const prev = idx > 0 ? group[idx - 1] : null;
              const deltaText =
                idx === 0
                  ? t('text_viewer.bookmark_base')
                  : bm.tsMs !== null && prev?.tsMs !== null && prev !== null
                    ? formatTimeDelta(bm.tsMs - prev.tsMs)
                    : null;
              const isEditing = editing?.id === bm.id;
              return (
                <div
                  key={bm.id}
                  className={`rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] p-2 ${
                    bm.stale ? 'opacity-75' : ''
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <button
                      type="button"
                      data-testid={`bookmark-jump-${bm.lineNumber}`}
                      disabled={!canReveal || bm.stale}
                      onClick={() => onJump(bm.id)}
                      className="ov-num font-mono text-[11px] font-semibold text-[var(--ov-fg)] hover:underline disabled:cursor-not-allowed disabled:opacity-60 disabled:no-underline"
                    >
                      #{numbers.format(bm.lineNumber + 1)}
                      {(prev?.lineNumber === bm.lineNumber || group[idx+1]?.lineNumber === bm.lineNumber) &&
                        bm.byteOffset != null && ` @${numbers.format(bm.byteOffset)}`}
                    </button>
                    <div className="flex items-center gap-1">
                      {deltaText && (
                        <span
                          data-testid={`bookmark-delta-${bm.lineNumber}`}
                          className="ov-num rounded bg-[var(--ov-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ov-log-info)]"
                        >
                          {deltaText}
                        </span>
                      )}
                      {bm.needsReview && <BookmarkConfirmButton id={bm.id} disabled={!canReveal} onConfirm={review.confirm} />}
                      {onUpdateNote && (
                        <button
                          type="button"
                          data-testid={`bookmark-note-edit-${bm.lineNumber}`}
                          title={t('text_viewer.bookmark_note_edit')}
                          aria-label={t('text_viewer.bookmark_note_edit')}
                          onClick={() => startEditNote(bm)}
                          className="ov-btn-ghost px-1 text-[11px] leading-none"
                        >
                          ✎
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid={`bookmark-remove-${bm.lineNumber}`}
                        onClick={() => onRemoveBookmark(bm.id)}
                        aria-label={t('pdf_viewer.bookmarks_delete')}
                        className="ov-btn-ghost inline-flex items-center justify-center px-1 text-xs leading-none"
                      >
                        <IconClose size={11} />
                      </button>
                    </div>
                  </div>
                  {isEditing ? (
                    <input
                      type="text"
                      autoFocus
                      data-testid={`bookmark-note-input-${bm.lineNumber}`}
                      value={draftNote}
                      placeholder={t('text_viewer.bookmark_note_placeholder')}
                      onChange={(e) => setDraftNote(e.target.value)}
                      onBlur={commitEditNote}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitEditNote();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          setEditing(null);
                        }
                      }}
                      className="mt-1 h-6 w-full rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 text-[11px] text-[var(--ov-fg)] outline-none focus:border-[var(--ov-fg)]"
                    />
                  ) : (
                    bm.note && (
                      <div
                        data-testid={`bookmark-note-text-${bm.lineNumber}`}
                        onClick={() => onUpdateNote && startEditNote(bm)}
                        className="mt-1 cursor-pointer truncate rounded bg-[var(--ov-accent-soft)] px-1.5 py-0.5 text-[11px] text-[var(--ov-fg)]"
                      >
                        {bm.note}
                      </div>
                    )
                  )}
                  {bm.stale && (
                    <div
                      data-testid={`bookmark-stale-${bm.lineNumber}`}
                      className="mt-1 inline-block rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-log-warn)]"
                    >
                      {t('text_viewer.bookmark_stale_hint')}
                    </div>
                  )}
                  {bm.preview && (
                    <div className="mt-1 truncate font-mono text-[11px] text-[var(--ov-muted)]">
                      {bm.preview}
                    </div>
                  )}
                </div>
              );
              }),
            ])}
          </div>
        )}
      </div>

      {spanInfo && (
        <div
          data-testid="bookmarks-span-summary"
          className="border-t border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1 font-mono text-[10px] text-[var(--ov-muted)]"
        >
          {t('text_viewer.bookmarks_span_summary', spanInfo)}
        </div>
      )}

      {sorted.length > 0 && (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--ov-border)] px-3 py-1.5">
          <button
            type="button"
            data-testid="bookmarks-clear-btn"
            onClick={() => { if (confirmClear) onClearBookmarks(); setConfirmClear(!confirmClear); }}
            onBlur={() => setConfirmClear(false)}
            className="ov-btn-ghost text-[11px]"
          >
            {t(confirmClear ? 'pdf_viewer.bookmarks_clear_confirm' : 'text_viewer.bookmarks_clear')}
          </button>
          <button
            type="button"
            data-testid="bookmarks-export-btn"
            onClick={onOpenExport}
            className="rounded bg-[var(--ov-fg)] px-2.5 py-1 text-[11px] font-medium text-[var(--ov-bg)] hover:opacity-85"
          >
            {t('text_viewer.export_toggle')}
          </button>
        </div>
      )}
    </aside>
  );
}
