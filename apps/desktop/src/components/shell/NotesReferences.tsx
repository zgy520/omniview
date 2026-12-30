import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { NotesReference } from '../../generated/core';
import { subscribeNotesPageChanged, subscribeNotesTreeChanged } from '../../services/notesBridge';
import { notesClient } from '../../services/notesClient';
import type { DocOpenResponse } from '../../types/engine';
import { isPreviewTab } from '../../utils/explorerPreview';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { resolveViewCapabilities } from '../../viewers/viewRegistry';

/** Asked only once the document is on screen, and once after a series of changes to the notes. */
const QUERY_DELAY_MS = 600;
/** The most the engine lists for one file. */
const LISTED_AT_MOST = 200;

/** Shows how many note cards quote the open file, and goes to one of them (ADR-027). */
export function NotesReferences({
  tab,
  onOpen,
}: {
  tab: DocOpenResponse | null;
  onOpen: (pageId: string, blockId: string) => void;
}) {
  const { t } = useTranslation('common');
  const asks = tab !== null && resolveViewCapabilities(tab).hasDiskFile && !isPreviewTab(tab);
  const uri = asks ? tab.uri : null;
  const fileId = asks ? tab.file_id : null;
  // An unverified key may belong to an earlier version of the file.
  const canonicalKey = asks && tab.identity_verified ? tab.canonical_key : null;
  const [found, setFound] = useState<{ uri: string; cards: NotesReference[] } | null>(null);
  const [changes, setChanges] = useState(0);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const again = () => setChanges((n) => n + 1);
    const stopPage = subscribeNotesPageChanged(again);
    const stopTree = subscribeNotesTreeChanged(again);
    return () => {
      stopPage();
      stopTree();
    };
  }, []);

  useEffect(() => {
    if (!uri) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const cards = await notesClient.listReferences({ uri, fileId, canonicalKey });
        if (active) setFound({ uri, cards });
      } catch {
        // Reading goes on without it.
      }
    }, QUERY_DELAY_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [uri, fileId, canonicalKey, changes]);

  useEffect(() => setOpen(false), [uri]);

  useEffect(() => {
    if (!open) return;
    const unregister = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setOpen(false);
      buttonRef.current?.focus({ preventScroll: true });
      return true;
    });
    const outside = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside, true);
    return () => {
      unregister();
      document.removeEventListener('pointerdown', outside, true);
    };
  }, [open]);

  const cards = found && found.uri === uri ? found.cards : [];
  if (cards.length === 0) return null;

  return (
    <div ref={rootRef} className="relative flex shrink-0 items-center gap-2">
      <button
        ref={buttonRef}
        type="button"
        data-testid="notes-references-btn"
        title={t('notes.references_title')}
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="ov-num rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--ov-fg)] transition-colors hover:bg-[var(--ov-accent-soft)]"
      >
        {t('notes.references_count', { count: cards.length })}
        {cards.length >= LISTED_AT_MOST ? '+' : ''}
      </button>
      <span className="ov-divider" />
      {open && (
        <div
          role="group"
          aria-label={t('notes.references_title')}
          data-testid="notes-references-list"
          className="ov-popover absolute bottom-full end-0 z-50 mb-2 flex max-h-[min(20rem,60vh)] w-[min(22rem,calc(100vw-2rem))] flex-col overflow-y-auto rounded-xl p-1.5 text-xs"
        >
          {cards.map((card) => (
            <button
              key={card.block_id}
              type="button"
              data-testid={`notes-reference-${card.block_id}`}
              onClick={() => {
                setOpen(false);
                onOpen(card.page_id, card.block_id);
              }}
              className="ov-menu-item min-w-0 shrink-0 flex-col items-start gap-0"
            >
              <span className="w-full min-w-0 truncate text-start font-medium">{card.page_title}</span>
              <span className="w-full min-w-0 truncate text-start text-[10px] text-[var(--ov-muted)]">
                {`${card.notebook_title} / ${card.section_title}`}
              </span>
              {card.snippet && (
                <span className="w-full min-w-0 truncate text-start text-[11px] text-[var(--ov-muted)]">
                  {card.snippet}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
