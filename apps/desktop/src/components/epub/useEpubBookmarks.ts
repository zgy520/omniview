import { useCallback, useEffect, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../../services/engineClient';
import { useAppStore } from '../../store/appStore';
import type { DocBookmarkItem, EpubBookInfo } from '../../types/engine';
import { formatInteger } from './epubFormat';
import { formatStandardEpubCfi } from './epubPagination';

interface EpubBookmarksOptions {
  docId: number;
  book: EpubBookInfo | null;
  chapterTitle: string | undefined;
  contentRef: RefObject<HTMLElement | null>;
  setStaleAnchorToast: (stale: boolean) => void;
  navigateWithHistory: (
    targetSpine: number,
    targetBlock?: number,
    targetFragment?: string | null,
    targetCharOffset?: number,
  ) => void;
}

/** Saved bookmarks of the book: listing, adding (whole block or selection), jumping, deleting. */
export function useEpubBookmarks({
  docId,
  book,
  chapterTitle,
  contentRef,
  setStaleAnchorToast,
  navigateWithHistory,
}: EpubBookmarksOptions) {
  const { t, i18n } = useTranslation('common');
  const [bookmarks, setBookmarks] = useState<DocBookmarkItem[]>([]);
  const identityRevision = useAppStore((s) => s.identityRevisions[docId] ?? 0);

  // Load persisted SQLite bookmarks with hydrated previews; reload when
  // background hashing merges/splits this document's identity.
  useEffect(() => {
    let cancelled = false;
    void engineClient
      .docListBookmarks(docId)
      .then((items) => {
        if (!cancelled) setBookmarks(items);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [docId, identityRevision]);

  const handleAddBookmark = useCallback(
    async (targetSpine: number, targetBlock: number, charOffset = 0, customLabel?: string) => {
      const chTitle =
        chapterTitle ||
        t('epub_viewer.bookmark_untitled_chapter', {
          index: formatInteger(i18n.language, targetSpine + 1),
        });
      const title = customLabel?.trim()
        ? t('epub_viewer.bookmark_title_with_excerpt', {
            chapter: chTitle,
            excerpt: customLabel.trim().slice(0, 48),
          })
        : chTitle;
      const spineIdref = book?.spine[targetSpine]?.id ?? null;
      const saved = await engineClient.docUpsertBookmark(docId, null, title, {
        kind: 'epub_cfi',
        spine_index: targetSpine,
        cfi: formatStandardEpubCfi(
          targetSpine,
          spineIdref,
          contentRef.current,
          targetBlock,
          charOffset,
        ),
      });
      setBookmarks((prev) => {
        const filtered = prev.filter((b) => b.id !== saved.id);
        return [...filtered, saved];
      });
    },
    [docId, book, chapterTitle, contentRef, t, i18n.language],
  );

  const handleSelectBookmark = useCallback(
    async (bm: DocBookmarkItem) => {
      if (bm.anchor.kind !== 'epub_cfi') return;
      const resolved = await engineClient.epubResolveCfi(docId, bm.anchor.cfi);
      if (resolved.stale) {
        setStaleAnchorToast(true);
        return;
      }
      if (resolved.migrated_cfi) {
        // Persist the migrated standard CFI over the legacy bookmark so it
        // is upgraded once, not re-migrated on every jump.
        const migrated = resolved.migrated_cfi;
        void engineClient
          .docUpsertBookmark(docId, bm.id, bm.title, {
            kind: 'epub_cfi',
            spine_index: resolved.spine_index,
            cfi: migrated,
          })
          .then((saved) => {
            setBookmarks((prev) => prev.map((b) => (b.id === saved.id ? saved : b)));
          })
          .catch(() => {});
      }
      navigateWithHistory(
        resolved.spine_index,
        resolved.block_index,
        resolved.fragment ?? null,
        resolved.char_offset ?? 0,
      );
    },
    [docId, navigateWithHistory, setStaleAnchorToast],
  );

  const handleDeleteBookmark = useCallback(
    async (bookmarkId: string) => {
      await engineClient.docDeleteBookmark(docId, bookmarkId);
      setBookmarks((prev) => prev.filter((b) => b.id !== bookmarkId));
    },
    [docId],
  );

  return { bookmarks, handleAddBookmark, handleSelectBookmark, handleDeleteBookmark };
}
