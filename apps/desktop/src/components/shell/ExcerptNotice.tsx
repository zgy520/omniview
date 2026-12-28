import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { NotesTreeSnapshot } from '../../generated/core';
import { moveExcerpt, subscribeNotesToast, type ExcerptReceipt } from '../../services/notesBridge';
import { notesClient } from '../../services/notesClient';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { IconClose } from '../Icons';

const VISIBLE_MS = 8000;

type Outcome = 'sent' | 'moved' | 'copied' | 'move_failed';

const MESSAGE: Record<Outcome, string> = {
  sent: 'notes.excerpt_sent_to',
  moved: 'notes.excerpt_moved_to',
  copied: 'notes.excerpt_copied_to',
  move_failed: 'notes.excerpt_move_failed',
};

/**
 * Says which page an excerpt went to, and lets the user go there or pick another page. It
 * neither takes the focus nor blocks the document, so reading and excerpting can go on.
 */
export function ExcerptNotice({ onOpen }: { onOpen: (pageId: string, blockId: string) => void }) {
  const { t } = useTranslation('common');
  const [receipt, setReceipt] = useState<ExcerptReceipt | null>(null);
  const [outcome, setOutcome] = useState<Outcome>('sent');
  const [tree, setTree] = useState<NotesTreeSnapshot | null>(null);
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState('');
  const [moving, setMoving] = useState(false);
  const [held, setHeld] = useState(false);
  const latest = useRef<ExcerptReceipt | null>(null);
  const filterRef = useRef<HTMLInputElement | null>(null);

  const show = (next: ExcerptReceipt | null, how: Outcome = 'sent') => {
    latest.current = next;
    setReceipt(next);
    setOutcome(how);
    setPicking(false);
    setMoving(false);
    if (!next) setHeld(false);
  };

  useEffect(
    () => subscribeNotesToast((payload) => { if (payload.excerpt) show(payload.excerpt); }),
    [],
  );

  // Page names are looked up afterwards: storing the excerpt does not wait for them.
  useEffect(() => {
    if (!receipt) return;
    let active = true;
    void notesClient.listTree().then(
      (next) => { if (active) setTree(next); },
      () => {},
    );
    return () => { active = false; };
  }, [receipt]);

  useEffect(() => {
    if (!receipt || picking || moving || held) return;
    const timer = window.setTimeout(() => show(null), VISIBLE_MS);
    return () => window.clearTimeout(timer);
  }, [receipt, outcome, picking, moving, held]);

  useEffect(() => {
    if (!picking) return;
    const before = document.activeElement as HTMLElement | null;
    filterRef.current?.focus({ preventScroll: true });
    const unregister = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setPicking(false);
      return true;
    });
    return () => {
      unregister();
      // A focused field that is removed does not always report losing the focus.
      setHeld(false);
      if (before && before !== document.body && before.isConnected) before.focus({ preventScroll: true });
    };
  }, [picking]);

  if (!receipt) return null;

  const page = tree?.pages.find((item) => item.id === receipt.pageId);
  const { files } = receipt;
  const message = !page ? t(files ? 'notes.saved' : 'notes.excerpt_sent')
    : files && outcome === 'sent' ? t('notes.files_added_to', { page: page.title, count: files.added })
      : files && outcome === 'move_failed' ? t('notes.files_move_failed', { page: page.title })
        : files && outcome === 'copied' ? t('notes.files_copied_to', { page: page.title })
          : t(MESSAGE[outcome], { page: page.title });
  const needle = query.trim().toLowerCase();
  const choices = !picking || !tree ? [] : tree.pages
    .map((item) => {
      const section = tree.sections.find((s) => s.id === item.section_id);
      const notebook = tree.notebooks.find((n) => n.id === section?.notebook_id);
      return { id: item.id, title: item.title, path: [notebook?.title, section?.title].filter(Boolean).join(' / ') };
    })
    .filter((item) => item.id !== receipt.pageId &&
      (!needle || `${item.title} ${item.path}`.toLowerCase().includes(needle)));

  const moveTo = async (pageId: string) => {
    const from = receipt;
    setPicking(false);
    setMoving(true);
    try {
      const { receipt: next, removed } = await moveExcerpt(from, pageId);
      // Another excerpt may have been made meanwhile. Its notice stays.
      if (latest.current === from) show(next, removed ? 'moved' : 'copied');
    } catch {
      if (latest.current === from) show(from, 'move_failed');
    }
  };

  return (
    <aside
      data-testid="excerpt-notice"
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
      // Clicking here must not drop the selection or the focus of the document being read.
      onMouseDown={(e) => { if (!(e.target instanceof HTMLInputElement)) e.preventDefault(); }}
      className="ov-popover fixed bottom-10 end-4 z-40 flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2 rounded-xl p-3 text-xs"
    >
      <div className="flex items-start gap-2">
        <div role="status" data-testid="excerpt-notice-text" className="min-w-0 flex-1 wrap-anywhere">
          {message}
          {files && files.skipped > 0 && (
            <div data-testid="excerpt-notice-skipped" className="mt-0.5 text-[var(--ov-muted)]">
              {t('notes.files_skipped', { count: files.skipped })}
            </div>
          )}
        </div>
        <button
          type="button"
          data-testid="excerpt-notice-close"
          aria-label={t('entitlement.close')}
          title={t('entitlement.close')}
          onClick={() => show(null)}
          className="shrink-0 rounded p-1 text-[var(--ov-muted)] hover:bg-[var(--ov-popover-hover)] hover:text-[var(--ov-fg)]"
        >
          <IconClose size={12} />
        </button>
      </div>

      {picking && (
        <div role="group" aria-label={t('notes.excerpt_change_page')} className="flex min-w-0 flex-col gap-1">
          <input
            ref={filterRef}
            value={query}
            data-testid="excerpt-page-filter"
            aria-label={t('notes.excerpt_page_filter')}
            placeholder={t('notes.excerpt_page_filter')}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing || !choices[0]) return;
              e.preventDefault();
              void moveTo(choices[0].id);
            }}
            className="w-full min-w-0 rounded border border-[var(--ov-border)] bg-transparent px-2 py-1 outline-none focus:border-[var(--ov-accent)]"
          />
          <div data-testid="excerpt-page-list" className="flex max-h-48 min-h-0 flex-col overflow-y-auto">
            {choices.map((item) => (
              <button
                key={item.id}
                type="button"
                data-testid={`excerpt-page-${item.id}`}
                onClick={() => void moveTo(item.id)}
                className="ov-menu-item min-w-0 shrink-0 flex-col items-start gap-0"
              >
                <span className="w-full min-w-0 truncate text-start">{item.title}</span>
                <span className="w-full min-w-0 truncate text-start text-[10px] text-[var(--ov-muted)]">{item.path}</span>
              </button>
            ))}
            {choices.length === 0 && (
              <div className="px-2 py-1.5 text-[var(--ov-muted)]">{t('notes.search_no_match')}</div>
            )}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-1.5">
        {tree && tree.pages.length > 1 && (
          <button
            type="button"
            data-testid="excerpt-change-page"
            aria-expanded={picking}
            disabled={moving}
            onClick={() => {
              setQuery('');
              setPicking((open) => !open);
            }}
            className="rounded border border-[var(--ov-border)] px-2 py-1 text-[11px] text-[var(--ov-fg)] hover:bg-[var(--ov-popover-hover)] disabled:opacity-40"
          >
            {t('notes.excerpt_change_page')}
          </button>
        )}
        <button
          type="button"
          data-testid="excerpt-open-card"
          disabled={moving}
          onClick={() => {
            show(null);
            onOpen(receipt.pageId, receipt.blockIds[0]!);
          }}
          className="rounded bg-[var(--ov-fg)] px-2.5 py-1 text-[11px] font-medium text-[var(--ov-bg)] transition-opacity hover:opacity-85 disabled:opacity-40"
        >
          {t('notes.excerpt_open')}
        </button>
      </div>
    </aside>
  );
}
