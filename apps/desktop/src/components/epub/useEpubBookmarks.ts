import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDocumentBookmarks } from '../../features/bookmarks/useDocumentBookmarks';
import { engineClient } from '../../services/engineClient';
import { focusedView, useAppStore } from '../../store/appStore';
import type { AnchorCoordinate } from '../../types/core';
import type { DocBookmarkItem, DocOpenResponse, EpubBookInfo, EpubResolvedLocation } from '../../types/engine';
import type { ReadingProgress } from '../../utils/readingProgress';
import type { BookmarkPosition } from '../../viewers/bookmarkCapability';
import { formatInteger } from './epubFormat';
import { formatStandardEpubCfi } from './epubPagination';

export interface EpubMarkLocation {
  spineIndex: number;
  blockIndex: number;
  charOffset: number;
  article: HTMLElement;
  chapterTitle?: string;
}

type Feedback = 'added' | 'exists' | 'failed' | 'jump_failed';

interface Options {
  tab: DocOpenResponse;
  spine: EpubBookInfo['spine'];
  ready: boolean;
  currentPosition: () => EpubMarkLocation | null;
  surface: string;
  progress: ReadingProgress;
  navigationVersion: () => number;
  navigate: (loc: EpubResolvedLocation, action: number, valid: () => boolean) => Promise<boolean>;
  setStaleAnchorToast: (stale: boolean) => void;
}

/** EPUB owns the interpretation of a CFI. The shared session owns the list,
 * atomic add, deletion by ID, cross-view invalidations and conditional migration. */
export function useEpubBookmarks({tab, spine, ready, currentPosition,
  surface, progress, navigationVersion, navigate, setStaleAnchorToast}: Options) {
  const { t, i18n } = useTranslation('common');
  const [bookmarkFeedback, setFeedback] = useState<Feedback | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const ticket = useRef(0);
  const identityRevision = useAppStore(s => s.identityRevisions[tab.doc_id] ?? 0);
  useLayoutEffect(() => {
    setFeedback(null);
    return () => { ticket.current++; window.clearTimeout(timer.current); };
  }, [tab.doc_id, identityRevision, surface]);

  function feedback(value: Feedback) {
    window.clearTimeout(timer.current);
    setFeedback(value);
    timer.current = window.setTimeout(() => setFeedback(null), 2200);
  }

  function position(loc: EpubMarkLocation | null, excerpt?: string): BookmarkPosition | null {
    if (!loc || !loc.article.isConnected) return null;
    const {spineIndex, blockIndex:block, charOffset:offset, article, chapterTitle} = loc;
    const entry = spine[spineIndex];
    if (!entry) return null;
    const label = chapterTitle || t('epub_viewer.bookmark_untitled_chapter', {index: formatInteger(i18n.language, spineIndex + 1)});
    return {
      title: excerpt ? t('epub_viewer.bookmark_title_with_excerpt', {chapter:label, excerpt:excerpt.trim().slice(0, 48)}) : label,
      anchor: {kind:'epub_cfi', spine_index:spineIndex, cfi:formatStandardEpubCfi(spineIndex, entry.id, article, block, offset)},
      // Hydrated excerpts come from the engine; a selected excerpt is already bounded.
      preview: excerpt?.slice(0, 120) ?? null,
    };
  }

  // An excerpt card has no record to repair, so a lost position shows the start of its chapter.
  async function reveal(anchor: AnchorCoordinate, item?: DocBookmarkItem) {
    if (anchor.kind !== 'epub_cfi') return;
    const id = ++ticket.current;
    const action = progress.reserve();
    const version = navigationVersion();
    const valid = () => {
      const state = useAppStore.getState();
      const focus = focusedView(state);
      return id === ticket.current && progress.current() <= action &&
        (!state.viewBindings[tab.doc_id] || (focus?.kind === 'document' && focus.docId === tab.doc_id));
    };
    try {
      let loc = await engineClient.epubResolveCfi(tab.doc_id, anchor.cfi);
      if (!valid() || version !== navigationVersion()) return;
      if (loc.stale || !spine[loc.spine_index]) {
        if (item || !spine.length) { setStaleAnchorToast(true); return; }
        loc = { ...loc, spine_index: Math.min(anchor.spine_index, spine.length - 1),
          block_index: 0, char_offset: null, fragment: null, migrated_cfi: null };
      }
      const reached = await navigate(loc, action, valid);
      if (!valid()) return;
      if (!reached) { feedback('jump_failed'); return; }
      if (item && loc.migrated_cfi) suite.manage({kind:'update', id:item.id,
        expected_anchor:item.anchor, expected_title:item.title, title:item.title,
        anchor:{kind:'epub_cfi', spine_index:loc.spine_index, cfi:loc.migrated_cfi}});
    } catch { if (valid()) feedback('jump_failed'); }
  }

  const suite = useDocumentBookmarks(tab, ready ? {
    action:'add', capture:() => position(currentPosition()), reveal:item => reveal(item.anchor, item),
  } : null, surface, () => feedback('failed'), result => {
    if (result.kind === 'added' || result.kind === 'exists') feedback(result.kind);
    else { window.clearTimeout(timer.current); setFeedback(null); }
  });
  return {
    bookmarks:suite.items, bookmarkFeedback, available:suite.available,
    add:() => suite.dispatch('add'),
    captureSelection: position,
    revealAnchor:(anchor: AnchorCoordinate) => void reveal(anchor),
    addSelection(target: BookmarkPosition, done: () => void) {
      suite.dispatch('add', target, done);
    },
    select(item: DocBookmarkItem) {
      if (!suite.available) return;
      if (item.stale) { ticket.current++; setStaleAnchorToast(true); } else suite.reveal(item);
    },
    remove:(id: string) => suite.manage({kind:'remove', id}),
    review:suite.review,
    cancelNavigation:() => { ticket.current++; },
  };
}
