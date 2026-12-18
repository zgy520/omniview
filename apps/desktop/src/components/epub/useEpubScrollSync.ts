import { useCallback, useEffect, useRef } from 'react';
import type { EpubChapterContent } from '../../types/engine';
import type { EpubFootnoteData } from './EpubFootnotePopover';
import {
  captureVisibleAnchor,
  COLUMN_GAP,
  locateCharRangeInBlock,
  resolvePageFromScrollLeft,
  resolvePageScrollLeft,
} from './epubPagination';
import { FOOTNOTE_SCROLL_GRACE_MS } from './useEpubFootnotes';
import type { EpubPositionState } from './useEpubPositionState';
import type { EpubViewState } from './useEpubViewState';

function prefersReducedMotion(win?: Window | null): boolean {
  try {
    const query = '(prefers-reduced-motion: reduce)';
    const topMatches = typeof window !== 'undefined' && Boolean(window.matchMedia?.(query).matches);
    const frameMatches = Boolean(win && win !== window && win.matchMedia?.(query).matches);
    return topMatches || frameMatches;
  } catch {
    return false;
  }
}

export interface EpubScrollSyncOptions {
  view: EpubViewState;
  pos: EpubPositionState;
  chapter: EpubChapterContent | null;
  isPaginated: boolean;
  hidePaginatedScrollbar: boolean;
  footnote: EpubFootnoteData | null;
  footnoteOpenedAtRef: { current: number };
  closeFootnote: (restoreFocus?: boolean) => void;
}

/**
 * Programmatic scrolling of the stage (to a page, a vertical offset or an element) and the
 * reverse direction: turning the reader's own scrolling into page / block position, while
 * ignoring the scroll events the programmatic moves cause.
 */
export function useEpubScrollSync({
  view,
  pos,
  chapter,
  isPaginated,
  hidePaginatedScrollbar,
  footnote,
  footnoteOpenedAtRef,
  closeFootnote,
}: EpubScrollSyncOptions) {
  const { writingMode, verticalDirection } = view;
  const {
    stageRef,
    contentRef,
    pendingBlockRef,
    setBlockIndex,
    setCharOffset,
    setPageIndex,
    totalPages,
    stageSize,
    setScrollRatio,
    scrollAtBottomSinceRef,
    stableAnchorRef,
    pageIndexRef,
    blockIndexRef,
    charOffsetRef,
    preservedVerticalAnchorRef,
  } = pos;

  const ignoreScrollSyncRef = useRef<boolean>(false);
  const ignoreScrollTimerRef = useRef<number | null>(null);
  const expectedScrollRef = useRef<{ left: number; top: number } | null>(null);
  const scrollSnapTimerRef = useRef<number | null>(null);
  const scrollRafIdRef = useRef<number | null>(null);
  const scrollLastRunAtRef = useRef<number>(0);
  const pageTurnAnimTimerRef = useRef<number | null>(null);
  /** Until this time, scroll sync keeps the stable anchor (the stage is being resized). */
  const resizeLockUntilRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (ignoreScrollTimerRef.current !== null) {
        window.clearTimeout(ignoreScrollTimerRef.current);
        ignoreScrollTimerRef.current = null;
      }
      if (scrollSnapTimerRef.current !== null) {
        window.clearTimeout(scrollSnapTimerRef.current);
        scrollSnapTimerRef.current = null;
      }
      if (scrollRafIdRef.current !== null) {
        window.cancelAnimationFrame(scrollRafIdRef.current);
        scrollRafIdRef.current = null;
      }
      if (pageTurnAnimTimerRef.current !== null) {
        window.clearTimeout(pageTurnAnimTimerRef.current);
        pageTurnAnimTimerRef.current = null;
      }
    };
  }, []);

  const triggerPageTurnAnimation = useCallback(
    (visualDir: 'next' | 'prev') => {
      const stage = stageRef.current;
      if (!stage) return;
      const win = stage.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null);
      if (prefersReducedMotion(win)) return;
      const target = stage.firstElementChild as HTMLElement | null;
      if (!target) return;
      if (pageTurnAnimTimerRef.current !== null) {
        window.clearTimeout(pageTurnAnimTimerRef.current);
        pageTurnAnimTimerRef.current = null;
      }
      target.classList.remove('ov-epub-turn-next', 'ov-epub-turn-prev');
      stage.setAttribute('data-ov-page-turn', visualDir);
      const cls = visualDir === 'next' ? 'ov-epub-turn-next' : 'ov-epub-turn-prev';
      target.classList.add(cls);
      const clearAnim = () => {
        target.classList.remove('ov-epub-turn-next', 'ov-epub-turn-prev');
        stage.removeAttribute('data-ov-page-turn');
        if (pageTurnAnimTimerRef.current !== null) {
          window.clearTimeout(pageTurnAnimTimerRef.current);
          pageTurnAnimTimerRef.current = null;
        }
      };
      target.addEventListener('animationend', clearAnim, { once: true });
      pageTurnAnimTimerRef.current = window.setTimeout(clearAnim, 200);
    },
    [stageRef],
  );

  const armIgnoreScrollSync = useCallback(
    (durationMs = 140, expected?: { left: number; top: number } | null) => {
      if (ignoreScrollTimerRef.current !== null) {
        window.clearTimeout(ignoreScrollTimerRef.current);
        ignoreScrollTimerRef.current = null;
      }
      if (scrollSnapTimerRef.current !== null) {
        window.clearTimeout(scrollSnapTimerRef.current);
        scrollSnapTimerRef.current = null;
      }
      expectedScrollRef.current = expected ?? null;
      ignoreScrollSyncRef.current = true;
      ignoreScrollTimerRef.current = window.setTimeout(() => {
        ignoreScrollSyncRef.current = false;
        expectedScrollRef.current = null;
        ignoreScrollTimerRef.current = null;
      }, durationMs);
    },
    [],
  );

  const syncVisibleBlock = useCallback(
    (stage: HTMLElement, article: HTMLElement, updateStableAnchor = true) => {
      const captured = captureVisibleAnchor(
        stage,
        article,
        writingMode,
        isPaginated,
        blockIndexRef.current,
        charOffsetRef.current,
        verticalDirection,
      );
      if (captured.blockIndex !== blockIndexRef.current) {
        blockIndexRef.current = captured.blockIndex;
        setBlockIndex(captured.blockIndex);
      }
      if (captured.charOffset !== charOffsetRef.current) {
        charOffsetRef.current = captured.charOffset;
        setCharOffset(captured.charOffset);
      }
      if (updateStableAnchor && chapter) {
        stableAnchorRef.current = {
          spineIndex: chapter.spine_index,
          blockIndex: captured.blockIndex,
          charOffset: captured.charOffset,
        };
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isPaginated, writingMode, verticalDirection, chapter],
  );

  const scrollToPage = useCallback(
    (targetPage: number, strideOverride?: number, preserveStableAnchor = false) => {
      const stage = stageRef.current;
      pageIndexRef.current = targetPage;
      setPageIndex(targetPage);
      if (stage) {
        const stride =
          strideOverride ??
          (writingMode === 'horizontal'
            ? Math.max(240, stage.clientWidth || stageSize.w) + COLUMN_GAP
            : Math.max(200, stage.clientWidth || stageSize.w));
        const nextLeft = resolvePageScrollLeft(targetPage, stride, writingMode, verticalDirection);
        armIgnoreScrollSync(140, { left: nextLeft, top: 0 });
        stage.scrollTop = 0;
        stage.scrollLeft = nextLeft;
        if (contentRef.current) {
          syncVisibleBlock(stage, contentRef.current, !preserveStableAnchor);
        }
      } else {
        armIgnoreScrollSync(140, null);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [armIgnoreScrollSync, writingMode, verticalDirection, stageSize.w, syncVisibleBlock],
  );

  const scrollToVerticalPixel = useCallback(
    (
      targetAbsOffset: number,
      pageStride: number,
      totalPageCount: number,
      preserveStableAnchor = false,
    ) => {
      const stage = stageRef.current;
      const maxScroll = stage
        ? Math.max(
            0,
            Math.max(contentRef.current?.scrollWidth ?? 0, stage.scrollWidth) -
              Math.max(200, stage.clientWidth || stageSize.w),
          )
        : targetAbsOffset;
      const clampedAbs = Math.max(0, Math.min(maxScroll, targetAbsOffset));
      const nextLeft = verticalDirection === 'lr' ? clampedAbs : clampedAbs > 0 ? -clampedAbs : 0;
      armIgnoreScrollSync(140, { left: nextLeft, top: 0 });
      if (stage) {
        stage.scrollTop = 0;
        stage.scrollLeft = nextLeft;
        if (contentRef.current) {
          syncVisibleBlock(stage, contentRef.current, !preserveStableAnchor);
        }
      }
      const snapped = resolvePageFromScrollLeft(nextLeft, pageStride, totalPageCount);
      pageIndexRef.current = snapped;
      setPageIndex(snapped);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [armIgnoreScrollSync, verticalDirection, stageSize.w, syncVisibleBlock],
  );

  // Scroll/snap an arbitrary element or UTF-16 char offset inside the stage
  const focusElementInStage = useCallback(
    (
      el: HTMLElement,
      totalPageCount: number,
      pageStride: number,
      preserveStableAnchor = false,
      charOffset?: number | null,
      rangeOverride?: Range | null,
    ) => {
      const stage = stageRef.current;
      if (!stage) return;

      let targetRect: DOMRect | null = null;
      const targetRange =
        rangeOverride ??
        (typeof charOffset === 'number' && charOffset > 0
          ? locateCharRangeInBlock(el, charOffset)
          : null);
      if (targetRange) {
        const rRects =
          typeof targetRange.getClientRects === 'function'
            ? Array.from(targetRange.getClientRects())
            : [];
        const firstRangeRect = rRects.find((r) => r.width > 0 || r.height > 0);
        if (firstRangeRect) {
          targetRect = firstRangeRect;
        } else if (typeof targetRange.getBoundingClientRect === 'function') {
          const bRect = targetRange.getBoundingClientRect();
          if (bRect.width > 0 || bRect.height > 0) {
            targetRect = bRect;
          }
        }
      }

      if (isPaginated && writingMode === 'horizontal') {
        const rectLeft = targetRect
          ? targetRect.left
          : (() => {
              const rects =
                typeof el.getClientRects === 'function' ? Array.from(el.getClientRects()) : [];
              const firstRect = rects.find((r) => r.width > 0 || r.height > 0);
              return firstRect ? firstRect.left : el.getBoundingClientRect().left;
            })();
        const leftOffset = rectLeft - stage.getBoundingClientRect().left + stage.scrollLeft;
        const targetPage = Math.max(
          0,
          Math.min(totalPageCount - 1, Math.floor(Math.max(0, leftOffset + 4) / pageStride)),
        );
        scrollToPage(targetPage, pageStride, preserveStableAnchor);
      } else if (isPaginated) {
        const stageRect = stage.getBoundingClientRect();
        const rect = targetRect ?? el.getBoundingClientRect();
        const edgeOffset =
          verticalDirection === 'lr'
            ? rect.left - stageRect.left + Math.max(0, stage.scrollLeft)
            : stageRect.right > 0
              ? stageRect.right - rect.right + Math.abs(stage.scrollLeft)
              : Math.max(0, rect.left);
        const targetPage = Math.max(
          0,
          Math.min(totalPageCount - 1, Math.floor(Math.max(0, edgeOffset) / pageStride)),
        );
        scrollToPage(targetPage, pageStride, preserveStableAnchor);
      } else if (targetRect && writingMode === 'vertical') {
        const stageRect = stage.getBoundingClientRect();
        const edgeOffset =
          verticalDirection === 'lr'
            ? targetRect.left - stageRect.left + Math.max(0, stage.scrollLeft)
            : stageRect.right > 0
              ? stageRect.right - targetRect.right + Math.abs(stage.scrollLeft)
              : Math.max(0, targetRect.left);
        scrollToVerticalPixel(Math.max(0, Math.round(edgeOffset)), pageStride, totalPageCount, preserveStableAnchor);
      } else if (targetRect && stage.clientHeight > 0) {
        const stageRect = stage.getBoundingClientRect();
        const delta = targetRect.top - stageRect.top - Math.max(24, stageRect.height * 0.25);
        const nextTop = Math.max(0, stage.scrollTop + delta);
        armIgnoreScrollSync(140, { left: stage.scrollLeft, top: nextTop });
        stage.scrollTop = nextTop;
      } else {
        el.scrollIntoView?.({ block: 'center' });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isPaginated, writingMode, scrollToPage, scrollToVerticalPixel, armIgnoreScrollSync],
  );

  function flushStageScroll() {
    const stage = stageRef.current;
    const article = contentRef.current;
    if (!stage || !article || !chapter) return;

    if (isPaginated && stage.scrollTop !== 0) {
      stage.scrollTop = 0;
    }
    if (ignoreScrollSyncRef.current) {
      const exp = expectedScrollRef.current;
      const matchesExpected =
        exp !== null &&
        Math.abs(stage.scrollLeft - exp.left) <= 2 &&
        Math.abs(stage.scrollTop - exp.top) <= 2;
      if (matchesExpected || pendingBlockRef.current !== null) {
        return;
      }
      // Genuine user/test scroll moved away from programmatic offset -> resume sync.
      ignoreScrollSyncRef.current = false;
      expectedScrollRef.current = null;
    }

    // Reading on moves away from the reference a pop-up is attached to.
    if (footnote && Date.now() - footnoteOpenedAtRef.current > FOOTNOTE_SCROLL_GRACE_MS) {
      closeFootnote(false);
    }

    preservedVerticalAnchorRef.current = null;

    if (isPaginated) {
      const innerW = Math.max(240, stage.clientWidth || stageSize.w);
      const pageStride = writingMode === 'horizontal' ? innerW + COLUMN_GAP : Math.max(200, innerW);
      const snapped = resolvePageFromScrollLeft(stage.scrollLeft, pageStride, totalPages);
      if (snapped !== pageIndexRef.current) {
        pageIndexRef.current = snapped;
        setPageIndex(snapped);
      }
      if (hidePaginatedScrollbar && totalPages > 1) {
        if (scrollSnapTimerRef.current !== null) {
          window.clearTimeout(scrollSnapTimerRef.current);
        }
        scrollSnapTimerRef.current = window.setTimeout(() => {
          scrollSnapTimerRef.current = null;
          const activeStage = stageRef.current;
          if (!activeStage || ignoreScrollSyncRef.current) return;
          const expectedLeft = resolvePageScrollLeft(
            snapped,
            pageStride,
            writingMode,
            verticalDirection,
          );
          if (Math.abs(activeStage.scrollLeft - expectedLeft) > 2) {
            armIgnoreScrollSync(100);
            activeStage.scrollLeft = expectedLeft;
          }
        }, 120);
      }
    } else if (writingMode === 'vertical') {
      const maxScroll = Math.max(0, stage.scrollWidth - stage.clientWidth);
      setScrollRatio(maxScroll > 0 ? Math.min(1, Math.abs(stage.scrollLeft) / maxScroll) : 0);
    } else {
      const maxScroll = Math.max(0, stage.scrollHeight - stage.clientHeight);
      const nextRatio = maxScroll > 0 ? Math.min(1, stage.scrollTop / maxScroll) : 0;
      setScrollRatio(nextRatio);
      if (maxScroll > 0 && stage.scrollTop < maxScroll - 4) {
        scrollAtBottomSinceRef.current = null;
      }
    }

    const stageResizing =
      (stage.clientWidth > 0 && Math.abs(stage.clientWidth - stageSize.w) > 1) ||
      (stage.clientHeight > 0 && Math.abs(stage.clientHeight - stageSize.h) > 1);
    const userScroll = !stageResizing && Date.now() > resizeLockUntilRef.current;
    if (userScroll) view.progress.accept();
    syncVisibleBlock(stage, article, userScroll);
  }

  function handleStageScroll() {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    // Leading edge runs synchronously (keeps single events & tests immediate); bursts coalesce via rAF.
    if (now - scrollLastRunAtRef.current >= 16) {
      scrollLastRunAtRef.current = now;
      flushStageScroll();
      return;
    }
    if (scrollRafIdRef.current === null) {
      scrollRafIdRef.current = window.requestAnimationFrame(() => {
        scrollRafIdRef.current = null;
        scrollLastRunAtRef.current =
          typeof performance !== 'undefined' ? performance.now() : Date.now();
        flushStageScroll();
      });
    }
  }

  return {
    resizeLockUntilRef,
    armIgnoreScrollSync,
    scrollToPage,
    scrollToVerticalPixel,
    focusElementInStage,
    triggerPageTurnAnimation,
    handleStageScroll,
  };
}
