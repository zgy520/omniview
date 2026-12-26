import {
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type MutableRefObject,
  type RefObject,
} from 'react';
import { epubChapterPrefetchable, type EpubChapterCache } from './epubChapterCache';
import { engineClient, rewriteEpubResourceUrls } from '../../services/engineClient';
import type {
  EpubBookInfo,
  EpubChapterContent,
  EpubFootnoteDisplay,
  EpubStyleMode,
} from '../../types/engine';
import { toTopClientPoint } from '../../utils/frameGeometry';
import {
  extractFootnoteHtml,
  extractXrefPeekHtml,
  isFootnoteAnchor,
  isXrefAnchor,
  resolveSelectionBlockAndOffset,
} from './epubContentLinks';
import { ownerDocumentOf } from './epubDom';
import { rectOfElement } from './EpubFootnotePopover';
import { findPopupFootnoteContainer } from './epubFootnotes';
import type { EpubLightboxMedia } from './EpubImageLightbox';
import type { EpubSelectionMenuState } from './EpubSelectionMenu';
import type { EpubFootnotesApi } from './useEpubFootnotes';
import type { EpubMarkLocation } from './useEpubBookmarks';
import type { BookmarkPosition } from '../../viewers/bookmarkCapability';

interface EpubContentInteractionsOptions {
  captureBookmark: (loc: EpubMarkLocation, excerpt: string) => BookmarkPosition | null;
  docId: number;
  book: EpubBookInfo | null;
  chapter: EpubChapterContent | null;
  spineIndex: number;
  blockIndex: number;
  contentRef: RefObject<HTMLElement | null>;
  chapterCacheRef: MutableRefObject<{ docId: number; map: EpubChapterCache }>;
  cacheChapter: (ch: EpubChapterContent) => void;
  footnoteDisplay: EpubFootnoteDisplay;
  styleMode: EpubStyleMode;
  footnotes: EpubFootnotesApi;
  navigateWithHistory: (
    targetSpine: number,
    targetBlock?: number,
    targetFragment?: string | null,
    targetCharOffset?: number,
  ) => void;
}

/** Clicks, hovers and context menus inside the chapter: links, notes, images, selections. */
export function useEpubContentInteractions({
  captureBookmark,
  docId,
  book,
  chapter,
  spineIndex,
  blockIndex,
  contentRef,
  chapterCacheRef,
  cacheChapter,
  footnoteDisplay,
  styleMode,
  footnotes,
  navigateWithHistory,
}: EpubContentInteractionsOptions) {
  const {
    footnote,
    openFootnote,
    xrefHoverTimerRef,
    hoveredReferenceRef,
    cancelFootnoteHoverClose,
    scheduleFootnoteHoverClose,
  } = footnotes;
  const [lightboxMedia, setLightboxMedia] = useState<EpubLightboxMedia | null>(null);
  const [selectionMenu, setSelectionMenu] = useState<EpubSelectionMenuState | null>(null);
  const parsedFootnoteDocCacheRef = useRef<{ docId: number; map: WeakMap<EpubChapterContent, Document> }>({
    docId,
    map: new WeakMap(),
  });
  if (parsedFootnoteDocCacheRef.current.docId !== docId) {
    parsedFootnoteDocCacheRef.current = { docId, map: new WeakMap() };
  }

  const getParsedChapterDoc = (targetChapter: EpubChapterContent): Document => {
    const cache = parsedFootnoteDocCacheRef.current.map;
    const hit = cache.get(targetChapter);
    if (hit) return hit;
    const rewritten = rewriteEpubResourceUrls(targetChapter.html, docId);
    const parsed = new DOMParser().parseFromString(rewritten, 'text/html');
    cache.set(targetChapter, parsed);
    return parsed;
  };

  /** Publisher stylesheet a note from `source` is shown with in its pop-up. */
  const noteCssOf = (source: EpubChapterContent | null | undefined): string =>
    styleMode === 'publisher' && source?.css ? rewriteEpubResourceUrls(source.css, docId) : '';

  async function tryOpenFootnote(
    anchorEl: HTMLAnchorElement,
    targetSpine: number,
    fragPart: string | null,
    mode: 'footnote' | 'xref' = 'footnote',
    trigger: 'click' | 'hover' = 'click',
  ): Promise<boolean> {
    if (!fragPart) return false;
    const label = (anchorEl.textContent ?? '').trim();
    const extractor = mode === 'xref' ? extractXrefPeekHtml : extractFootnoteHtml;
    const show = (source: ParentNode, sourceChapter: EpubChapterContent | null | undefined): boolean => {
      const noteHtml = extractor(source, fragPart);
      if (!noteHtml) return false;
      // A hover peek resolved after the pointer already left its reference stays closed.
      if (trigger === 'hover' && hoveredReferenceRef.current !== anchorEl) return true;
      const target = source.querySelector(`[id="${CSS.escape(fragPart)}"]`);
      openFootnote(
        {
          label,
          html: noteHtml,
          targetSpine,
          targetFragment: fragPart,
          mode,
          trigger,
          anchorRect: anchorEl.isConnected ? rectOfElement(anchorEl) : null,
          targetHidden: footnoteDisplay === 'popup' && findPopupFootnoteContainer(target) !== null,
          root: sourceChapter?.root,
          css: noteCssOf(sourceChapter),
        },
        anchorEl,
      );
      return true;
    };
    if (targetSpine === spineIndex && contentRef.current) {
      return show(contentRef.current, chapter);
    }
    const cached = chapterCacheRef.current.map.get(targetSpine);
    if (cached) {
      return show(getParsedChapterDoc(cached), cached);
    }
    // A hover peek must not process a whole oversized chapter that neither
    // cache can retain (EPUB-09); clicking still loads it on user intent.
    if (trigger === 'hover' && !epubChapterPrefetchable(book?.spine[targetSpine]?.byte_len)) {
      return true;
    }
    try {
      const targetChapter = await engineClient.epubReadChapter(docId, targetSpine);
      cacheChapter(targetChapter);
      return show(getParsedChapterDoc(targetChapter), targetChapter);
    } catch {
      // Fallback to chapter navigation
    }
    return false;
  }

  function handleContentMouseOver(e: MouseEvent<HTMLElement>) {
    if (!book) return;
    const anchorEl = (e.target as HTMLElement | null)?.closest('a');
    if (!anchorEl) return;
    const href = anchorEl.getAttribute('href') ?? '';
    if (!isXrefAnchor(anchorEl, href)) return;
    hoveredReferenceRef.current = anchorEl;
    cancelFootnoteHoverClose();
    if (xrefHoverTimerRef.current !== null) {
      window.clearTimeout(xrefHoverTimerRef.current);
    }
    xrefHoverTimerRef.current = window.setTimeout(() => {
      xrefHoverTimerRef.current = null;
      if (href.startsWith('#ov-epub-link:')) {
        const targetRaw = href.slice('#ov-epub-link:'.length);
        const [pathPart, fragPart] = targetRaw.split('#');
        const targetSpine = book.spine.findIndex(
          (s) => s.href.toLowerCase() === pathPart.toLowerCase(),
        );
        if (targetSpine >= 0 && fragPart) {
          void tryOpenFootnote(anchorEl, targetSpine, fragPart, 'xref', 'hover');
        }
      } else if (href.startsWith('#') && href.length > 1) {
        void tryOpenFootnote(anchorEl, spineIndex, href.slice(1), 'xref', 'hover');
      }
    }, 320);
  }

  function handleContentMouseOut(e: MouseEvent<HTMLElement>) {
    const anchorEl = (e.target as HTMLElement | null)?.closest('a');
    const related = e.relatedTarget as Node | null;
    if (anchorEl && related && anchorEl.contains(related)) return;
    if (xrefHoverTimerRef.current !== null) {
      window.clearTimeout(xrefHoverTimerRef.current);
      xrefHoverTimerRef.current = null;
    }
    if (anchorEl && hoveredReferenceRef.current === anchorEl) {
      hoveredReferenceRef.current = null;
      if (footnote?.trigger === 'hover') scheduleFootnoteHoverClose();
    }
  }

  function handleContentClick(e: MouseEvent<HTMLElement>) {
    const targetEl = e.target as HTMLElement | null;
    if (!targetEl) return;

    const anchorEl = targetEl.closest('a');
    if (anchorEl && book) {
      const href = anchorEl.getAttribute('href') ?? '';
      if (href.startsWith('#ov-epub-link:')) {
        e.preventDefault();
        const targetRaw = href.slice('#ov-epub-link:'.length);
        const [pathPart, fragPart] = targetRaw.split('#');
        const targetSpine = book.spine.findIndex(
          (s) => s.href.toLowerCase() === pathPart.toLowerCase(),
        );
        if (targetSpine >= 0) {
          if (isFootnoteAnchor(anchorEl, href) && fragPart) {
            void tryOpenFootnote(anchorEl, targetSpine, fragPart, 'footnote').then((opened) => {
              if (!opened) navigateWithHistory(targetSpine, 0, fragPart);
            });
          } else if (e.altKey && fragPart) {
            void tryOpenFootnote(anchorEl, targetSpine, fragPart, 'xref').then((opened) => {
              if (!opened) navigateWithHistory(targetSpine, 0, fragPart);
            });
          } else {
            navigateWithHistory(targetSpine, 0, fragPart ?? null);
          }
        }
        return;
      }
      if (href.startsWith('#') && href.length > 1) {
        e.preventDefault();
        const frag = href.slice(1);
        if (isFootnoteAnchor(anchorEl, href)) {
          void tryOpenFootnote(anchorEl, spineIndex, frag, 'footnote').then((opened) => {
            if (!opened) navigateWithHistory(spineIndex, 0, frag);
          });
        } else if (e.altKey) {
          void tryOpenFootnote(anchorEl, spineIndex, frag, 'xref').then((opened) => {
            if (!opened) navigateWithHistory(spineIndex, 0, frag);
          });
        } else {
          navigateWithHistory(spineIndex, 0, frag);
        }
        return;
      }
      // Only intercept <a> when it targets a navigable chapter/external destination;
      // otherwise let nested <img>/<svg> clicks open the image lightbox.
      const isExternalHref = /^(https?:|mailto:|tel:)/i.test(href);
      if (isExternalHref) {
        return;
      }
      const imgInside = targetEl.closest('img');
      if (!imgInside) {
        return;
      }
    }

    const imgEl = targetEl.closest('img');
    if (imgEl) {
      if (imgEl.getAttribute('data-ov-eq-img') !== 'inline') {
        const src = imgEl.getAttribute('src');
        if (src) {
          setLightboxMedia({ kind: 'img', src, alt: imgEl.getAttribute('alt') ?? '' });
        }
      }
      return;
    }
    const svgEl = targetEl.closest('svg');
    if (svgEl && contentRef.current?.contains(svgEl)) {
      setLightboxMedia({
        kind: 'svg',
        html: svgEl.outerHTML,
        alt: svgEl.querySelector('title, desc')?.textContent ?? '',
      });
    }
  }

  function openSelectionMenuFromSelection(article: HTMLElement, coords?: { x: number; y: number }): boolean {
    // The chapter has its own document (book frame), hence its own selection.
    const sel = article ? ownerDocumentOf(article).getSelection() : null;
    if (!article || !sel || sel.isCollapsed) return false;
    const selectedText = sel.toString().trim();
    if (!selectedText) return false;
    if (!article.contains(sel.anchorNode) || !article.contains(sel.focusNode)) return false;
    const range = sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    const start = range?.startContainer;
    const block = (start?.nodeType === 1 ? start as Element : start?.parentElement)?.closest('[data-ov-block]');
    const { blockIndex: blk, charOffset } = range
      ? resolveSelectionBlockAndOffset(article, range)
      : { blockIndex, charOffset: 0 };
    let clientX = coords?.x;
    let clientY = coords?.y;
    if (clientX === undefined || clientY === undefined) {
      const rect = range?.getBoundingClientRect?.();
      if (rect && (rect.width > 0 || rect.height > 0)) {
        clientX = rect.left + Math.min(rect.width / 2, 16);
        clientY = rect.bottom + 6;
      } else {
        clientX = 48;
        clientY = 48;
      }
    }
    // The menu is drawn by the app, over the frame.
    const point = toTopClientPoint(article, clientX, clientY);
    const resolvedSpineIndex = Number(article.dataset.epubSpine ?? spineIndex);
    setSelectionMenu({
      bookmark: block && article.contains(block) ? captureBookmark({article, spineIndex: resolvedSpineIndex,
        chapterTitle: article.dataset.epubTitle ?? chapter?.title, blockIndex: blk, charOffset}, selectedText) : null,
      spineIndex: Number.isFinite(resolvedSpineIndex) ? resolvedSpineIndex : spineIndex,
      chapterTitle: article.dataset.epubTitle ?? chapter?.title,
      x: point.x,
      y: point.y,
      text: selectedText,
      blockIndex: blk,
      charOffset,
    });
    return true;
  }

  function handleContentContextMenu(e: MouseEvent<HTMLElement>) {
    if (!openSelectionMenuFromSelection(e.currentTarget, { x: e.clientX, y: e.clientY })) return;
    e.preventDefault();
    e.stopPropagation();
  }

  function handleContentKeyDown(e: KeyboardEvent<HTMLElement>) {
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      if (openSelectionMenuFromSelection(e.currentTarget)) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
  }

  return {
    lightboxMedia,
    setLightboxMedia,
    selectionMenu,
    setSelectionMenu,
    tryOpenFootnote,
    contentHandlers: {
      onClick: handleContentClick,
      onMouseOver: handleContentMouseOver,
      onMouseOut: handleContentMouseOut,
      onContextMenu: handleContentContextMenu,
      onKeyDown: handleContentKeyDown,
    },
  };
}

export type EpubContentHandlers = ReturnType<typeof useEpubContentInteractions>['contentHandlers'];
