import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../../services/engineClient';
import { useAppStore } from '../../store/appStore';
import type { DocBookmarkItem, EpubBookInfo } from '../../types/engine';
import { formatInteger } from './epubFormat';
import { formatStandardEpubCfi } from './epubPagination';

export type EpubBookmarkFeedback = 'added' | 'exists' | 'failed';

interface EpubBookmarksOptions {
  progress: import('../../utils/readingProgress').ReadingProgress;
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
    action?: number,
  ) => void;
}

/** Saved bookmarks of the book: listing, adding (whole block or selection), jumping, deleting. */
export function useEpubBookmarks({
  progress,
  docId,
  book,
  chapterTitle,
  contentRef,
  setStaleAnchorToast,
  navigateWithHistory,
}: EpubBookmarksOptions) {
  const { t, i18n } = useTranslation('common');
  const [bookmarks, setBookmarks] = useState<DocBookmarkItem[]>([]);
  const [bookmarkFeedback, setBookmarkFeedback] = useState<EpubBookmarkFeedback | null>(null);
  const bookmarksRef = useRef<DocBookmarkItem[]>([]);
  bookmarksRef.current = bookmarks;
  const inFlightKeysRef = useRef<Set<string>>(new Set());
  const feedbackTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const identityRevision = useAppStore((s) => s.identityRevisions[docId] ?? 0);

  const showFeedback = useCallback((kind: EpubBookmarkFeedback) => {
    if (!mountedRef.current) return;
    setBookmarkFeedback(kind);
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = window.setTimeout(() => {
      feedbackTimerRef.current = null;
      if (mountedRef.current) setBookmarkFeedback(null);
    }, 2200);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    inFlightKeysRef.current.clear();
    setBookmarkFeedback(null);
  }, [docId]);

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
    async (
      targetSpine: number,
      targetBlock: number,
      charOffset = 0,
      customLabel?: string,
    ): Promise<EpubBookmarkFeedback> => {
      const spineIdref = book?.spine[targetSpine]?.id ?? null;
      const cfi = formatStandardEpubCfi(
        targetSpine,
        spineIdref,
        contentRef.current,
        targetBlock,
        charOffset,
      );
      const dedupeKey = `${docId}::${targetSpine}::${cfi}`;
      const alreadyExists =
        inFlightKeysRef.current.has(dedupeKey) ||
        bookmarksRef.current.some(
          (b) =>
            b.anchor.kind === 'epub_cfi' &&
            b.anchor.spine_index === targetSpine &&
            b.anchor.cfi === cfi,
        );
      if (alreadyExists) {
        showFeedback('exists');
        return 'exists';
      }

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

      inFlightKeysRef.current.add(dedupeKey);
      try {
        const saved = await engineClient.docUpsertBookmark(docId, null, title, {
          kind: 'epub_cfi',
          spine_index: targetSpine,
          cfi,
        });
        if (mountedRef.current) {
          setBookmarks((prev) => {
            const filtered = prev.filter((b) => b.id !== saved.id);
            return [...filtered, saved];
          });
        }
        showFeedback('added');
        return 'added';
      } catch {
        showFeedback('failed');
        return 'failed';
      } finally {
        inFlightKeysRef.current.delete(dedupeKey);
      }
    },
    [docId, book, chapterTitle, contentRef, t, i18n.language, showFeedback],
  );

  const handleSelectBookmark = useCallback(
    async (bm: DocBookmarkItem) => {
      if (bm.anchor.kind !== 'epub_cfi') return;
      const action = progress.reserve();
      const resolved = await engineClient.epubResolveCfi(docId, bm.anchor.cfi);
      if (!mountedRef.current || progress.current() > action) return;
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
        action,
      );
    },
    [docId, navigateWithHistory, setStaleAnchorToast, progress],
  );

  const handleDeleteBookmark = useCallback(
    async (bookmarkId: string) => {
      await engineClient.docDeleteBookmark(docId, bookmarkId);
      setBookmarks((prev) => prev.filter((b) => b.id !== bookmarkId));
    },
    [docId],
  );

  return {
    bookmarks,
    bookmarkFeedback,
    handleAddBookmark,
    handleSelectBookmark,
    handleDeleteBookmark,
  };
}
