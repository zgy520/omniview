import { useEffect, useRef } from 'react';
import type {
  EpubFontFamily,
  EpubFontWeight,
  EpubFootnoteDisplay,
  EpubLayoutMode,
  EpubMeasureWidth,
  EpubParagraphSpacing,
  EpubStyleMode,
  EpubTextAlign,
  EpubVerticalDirection,
  EpubVerticalStepMode,
  EpubWritingMode,
} from '../../types/engine';
import { COLUMN_GAP, resolveVerticalAnchorDistance } from './epubPagination';
import { useEpubScrollSync, type EpubScrollSyncOptions } from './useEpubScrollSync';

interface EpubLayoutOptions extends EpubScrollSyncOptions {
  searchOpen: boolean;
  zenMode?: boolean;
  /** Changes when a book frame of the stage becomes ready (see EpubViewer). */
  frameEpoch: number;
}

/**
 * Lays the current chapter out in the stage: measures it, counts pages and restores the reading
 * position after loads and reflows. Scrolling primitives and scroll sync come from
 * `useEpubScrollSync`.
 */
export function useEpubLayout(options: EpubLayoutOptions) {
  const { view, pos, chapter, isPaginated, searchOpen, zenMode = false, frameEpoch } = options;
  const {
    layout,
    writingMode,
    verticalDirection,
    verticalStepMode,
    fontSize,
    lineHeight,
    marginPx,
    padPx,
    fontFamily,
    styleMode,
    textAlign,
    hyphens,
    orphanTighten,
    measureWidth,
    paragraphSpacing,
    fontWeight,
    letterSpacing,
    wordSpacing,
    paragraphIndent,
    codeLineNumbers,
    footnoteDisplay,
    showRuby,
    tocOpen,
    splitOpen,
  } = view;
  const {
    stageRef,
    contentRef,
    pendingBlockRef,
    pendingCharOffsetRef,
    pendingFragmentRef,
    pendingPageEdgeRef,
    pendingRatioRef,
    pendingTargetSpineRef,
    setTotalPages,
    setTrackWidth,
    setScrollRatio,
    stageSize,
    setStageSize,
    layoutTick,
    setLayoutTick,
    setMissingAnchorToast,
    stableAnchorRef,
    pageIndexRef,
    blockIndexRef,
    charOffsetRef,
    pendingVerticalRestoreRef,
  } = pos;

  const scroll = useEpubScrollSync(options);
  const { resizeLockUntilRef, scrollToPage, scrollToVerticalPixel, focusElementInStage } = scroll;

  const lastLayoutSnapshotRef = useRef<{
    spineIndex: number;
    layout: EpubLayoutMode;
    fontSize: number;
    lineHeight: number;
    marginPx: number;
    fontFamily: EpubFontFamily;
    styleMode: EpubStyleMode;
    textAlign: EpubTextAlign;
    hyphens: boolean;
    orphanTighten: boolean;
    measureWidth: EpubMeasureWidth;
    paragraphSpacing: EpubParagraphSpacing;
    fontWeight: EpubFontWeight;
    letterSpacing: number;
    wordSpacing: number;
    paragraphIndent: string;
    codeLineNumbers: boolean;
    footnoteDisplay: EpubFootnoteDisplay;
    showRuby: boolean;
    writingMode: EpubWritingMode;
    verticalDirection: EpubVerticalDirection;
    verticalStepMode: EpubVerticalStepMode;
    stageW: number;
    stageH: number;
  } | null>(null);

  // Measure reader stage
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const w = el.clientWidth || (rect.width > 0 ? Math.round(rect.width) : 820);
      const h = el.clientHeight || (rect.height > 0 ? Math.round(rect.height) : 620);
      setStageSize((prev) => {
        if (prev.w === w && prev.h === h) return prev;
        resizeLockUntilRef.current = Date.now() + 600;
        return { w, h };
      });
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tocOpen, layout, writingMode, marginPx, searchOpen, splitOpen, zenMode, frameEpoch]);

  // Re-paginate when chapter article dimensions change (e.g. async image/font loads)
  useEffect(() => {
    const article = contentRef.current;
    if (!article || !chapter || !isPaginated) return;
    let rafId: number | null = null;
    const bump = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        setLayoutTick((n) => n + 1);
      });
    };
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(bump);
      ro.observe(article);
    }
    let cancelled = false;
    // Book fonts load in the chapter's own frame document.
    const fonts = article.ownerDocument.fonts as FontFaceSet | undefined;
    if (fonts?.ready) {
      void fonts.ready.then(() => {
        if (!cancelled) bump();
      });
    }
    return () => {
      cancelled = true;
      ro?.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chapter, isPaginated, styleMode, frameEpoch]);

  // Apply CFI / fragment scroll and compute paginated page counts after chapter renders
  useEffect(() => {
    const stage = stageRef.current;
    const article = contentRef.current;
    if (!chapter || !stage || !article) return;

    const prevSnap = lastLayoutSnapshotRef.current;
    const sameChapter = prevSnap !== null && prevSnap.spineIndex === chapter.spine_index;
    const reflowChanged =
      sameChapter &&
      (prevSnap.fontSize !== fontSize ||
        prevSnap.lineHeight !== lineHeight ||
        prevSnap.marginPx !== marginPx ||
        prevSnap.fontFamily !== fontFamily ||
        prevSnap.styleMode !== styleMode ||
        prevSnap.textAlign !== textAlign ||
        prevSnap.hyphens !== hyphens ||
        prevSnap.orphanTighten !== orphanTighten ||
        prevSnap.measureWidth !== measureWidth ||
        prevSnap.paragraphSpacing !== paragraphSpacing ||
        prevSnap.fontWeight !== fontWeight ||
        prevSnap.letterSpacing !== letterSpacing ||
        prevSnap.wordSpacing !== wordSpacing ||
        prevSnap.paragraphIndent !== paragraphIndent ||
        prevSnap.codeLineNumbers !== codeLineNumbers ||
        prevSnap.footnoteDisplay !== footnoteDisplay ||
        prevSnap.showRuby !== showRuby ||
        prevSnap.writingMode !== writingMode ||
        prevSnap.verticalDirection !== verticalDirection ||
        prevSnap.stageW !== stageSize.w ||
        prevSnap.stageH !== stageSize.h);
    const layoutChanged = prevSnap !== null && prevSnap.layout !== layout;
    lastLayoutSnapshotRef.current = {
      spineIndex: chapter.spine_index,
      layout,
      fontSize,
      lineHeight,
      marginPx,
      fontFamily,
      styleMode,
      textAlign,
      hyphens,
      orphanTighten,
      measureWidth,
      paragraphSpacing,
      fontWeight,
      letterSpacing,
      wordSpacing,
      paragraphIndent,
      codeLineNumbers,
      footnoteDisplay,
      showRuby,
      writingMode,
      verticalDirection,
      verticalStepMode,
      stageW: stageSize.w,
      stageH: stageSize.h,
    };

    const hasMeasuredElement = (el: HTMLElement | null): el is HTMLElement => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 || rect.height > 0;
    };

    // Pending intents are only consumed by the chapter they target.
    const ownsPending =
      pendingTargetSpineRef.current === null ||
      pendingTargetSpineRef.current === chapter.spine_index;

    const takePageEdge = (): 'start' | 'end' | null => {
      if (!ownsPending) return null;
      const edge = pendingPageEdgeRef.current;
      pendingPageEdgeRef.current = null;
      return edge;
    };

    const takePendingRatio = (): number | null => {
      if (!ownsPending) return null;
      const ratio = pendingRatioRef.current;
      pendingRatioRef.current = null;
      return ratio;
    };

    // A pending block/fragment/char-offset target, or `'start'` for an explicit jump to the top
    // of the chapter (block 0 without char offset, TOC entry, or missing fragment).
    const findPendingTarget = (): { el: HTMLElement; charOffset: number | null } | 'start' | null => {
      if (!ownsPending) return null;
      pendingTargetSpineRef.current = null;
      // Unified landing口径: block index + char offset inside the block is
      // authoritative. A fragment only lands when there is no block target
      // (TOC/landmark jumps); applying a block offset inside an inline or
      // section id element would shift the landing.
      const pendingBlk = pendingBlockRef.current;
      const pendingOff = pendingCharOffsetRef.current;
      const hasBlockTarget =
        pendingBlk !== null && (pendingBlk > 0 || (pendingOff !== null && pendingOff > 0));
      if (pendingFragmentRef.current && !hasBlockTarget) {
        const frag = pendingFragmentRef.current;
        const charOff = pendingCharOffsetRef.current;
        pendingFragmentRef.current = null;
        pendingBlockRef.current = null;
        pendingCharOffsetRef.current = null;
        const found = article.querySelector<HTMLElement>(`[id="${CSS.escape(frag)}"]`);
        if (!found) {
          setMissingAnchorToast(true);
          return 'start';
        }
        return { el: found, charOffset: charOff };
      }
      pendingFragmentRef.current = null;
      const blk = pendingBlockRef.current;
      const charOff = pendingCharOffsetRef.current;
      pendingBlockRef.current = null;
      pendingCharOffsetRef.current = null;
      if (blk !== null && (blk > 0 || (charOff !== null && charOff > 0))) {
        const el = article.querySelector<HTMLElement>(`[data-ov-block="${blk}"]`);
        return el ? { el, charOffset: charOff } : blk === 0 ? 'start' : null;
      }
      return blk === 0 ? 'start' : null;
    };

    const resolveReflowAnchor = (): { el: HTMLElement; charOffset: number } | null => {
      const hasStable =
        stableAnchorRef.current.spineIndex === chapter.spine_index &&
        (stableAnchorRef.current.blockIndex > 0 || stableAnchorRef.current.charOffset > 0);
      const stableBlk = hasStable ? stableAnchorRef.current.blockIndex : blockIndexRef.current;
      const stableOff = hasStable ? stableAnchorRef.current.charOffset : charOffsetRef.current;
      if (stableBlk <= 0 && stableOff <= 0) return null;
      const el = article.querySelector<HTMLElement>(`[data-ov-block="${stableBlk}"]`);
      return el ? { el, charOffset: stableOff } : null;
    };

    const liveW = stage.clientWidth || stageSize.w;
    const liveH = stage.clientHeight || stageSize.h;
    if (isPaginated && (Math.abs(liveW - stageSize.w) > 1 || Math.abs(liveH - stageSize.h) > 1)) {
      setStageSize({ w: liveW, h: liveH });
      return;
    }

    if (isPaginated && writingMode === 'horizontal') {
      stage.scrollTop = 0;
      const innerW = Math.max(240, stage.clientWidth || stageSize.w);
      const pageStride = innerW + COLUMN_GAP;
      const contentW = Math.max(article.scrollWidth || innerW, innerW);
      const count = Math.max(1, Math.ceil((contentW + COLUMN_GAP - 2) / pageStride));
      setTotalPages(count);
      setTrackWidth(count * pageStride - COLUMN_GAP);

      const pageEdge = takePageEdge();
      const pendingRatio = takePendingRatio();
      const pendingTarget = findPendingTarget();
      const reflowAnchor =
        !pendingTarget && !pageEdge && pendingRatio === null && reflowChanged ? resolveReflowAnchor() : null;
      if (pendingRatio !== null) {
        const targetPage = Math.max(0, Math.min(count - 1, Math.round(pendingRatio * Math.max(0, count - 1))));
        scrollToPage(targetPage, pageStride, false);
      } else if (pendingTarget !== null && pendingTarget !== 'start') {
        focusElementInStage(pendingTarget.el, count, pageStride, false, pendingTarget.charOffset);
      } else if (pageEdge === 'end') {
        scrollToPage(count - 1, pageStride, false);
      } else if (pendingTarget === 'start') {
        scrollToPage(0, pageStride, false);
      } else if (reflowAnchor && hasMeasuredElement(reflowAnchor.el)) {
        focusElementInStage(reflowAnchor.el, count, pageStride, true, reflowAnchor.charOffset);
      } else {
        const clampedPage = Math.max(0, Math.min(pageIndexRef.current, count - 1));
        scrollToPage(clampedPage, pageStride, reflowChanged);
      }
    } else if (isPaginated) {
      stage.scrollTop = 0;
      const pageStride = Math.max(200, stage.clientWidth || stageSize.w);
      // Measure only the article's intrinsic vertical width (never stage/track width)
      // so trackWidth padding on epub-paginated-track never feeds back into page count.
      const contentW = Math.max(article.scrollWidth || pageStride, pageStride);
      const count = Math.max(1, Math.ceil((contentW - 2) / pageStride));
      setTotalPages(count);
      setTrackWidth(verticalStepMode === 'page' ? count * pageStride : null);

      const pendingRestore =
        pendingVerticalRestoreRef.current?.spineIndex === chapter.spine_index
          ? pendingVerticalRestoreRef.current
          : null;
      pendingVerticalRestoreRef.current = null;

      const pageEdge = takePageEdge();
      const pendingRatio = takePendingRatio();
      const pendingTarget = findPendingTarget();
      const reflowAnchor =
        !pendingTarget && !pageEdge && pendingRatio === null && reflowChanged ? resolveReflowAnchor() : null;
      if (pendingRatio !== null) {
        if (verticalStepMode === 'page') {
          const targetPage = Math.max(0, Math.min(count - 1, Math.round(pendingRatio * Math.max(0, count - 1))));
          scrollToPage(targetPage, pageStride);
        } else {
          const maxScroll = Math.max(0, contentW - pageStride);
          scrollToVerticalPixel(Math.round(pendingRatio * maxScroll), pageStride, count);
        }
      } else if (pendingTarget !== null && pendingTarget !== 'start') {
        focusElementInStage(pendingTarget.el, count, pageStride, false, pendingTarget.charOffset);
      } else if (pageEdge === 'end') {
        scrollToPage(count - 1, pageStride);
      } else if (pendingTarget === 'start') {
        scrollToPage(0, pageStride);
      } else if (pendingRestore) {
        const dist = resolveVerticalAnchorDistance(
          article,
          pendingRestore.anchor,
          verticalDirection,
        );
        if (dist !== null) {
          if (pendingRestore.targetStepMode === 'page') {
            const targetPage = Math.max(0, Math.min(count - 1, Math.floor(dist / pageStride)));
            scrollToPage(targetPage, pageStride);
          } else {
            scrollToVerticalPixel(Math.round(dist), pageStride, count);
          }
        } else {
          const fallbackEl =
            pendingRestore.anchor.blockIndex > 0
              ? article.querySelector<HTMLElement>(
                  `[data-ov-block="${pendingRestore.anchor.blockIndex}"]`,
                )
              : null;
          if (hasMeasuredElement(fallbackEl)) {
            focusElementInStage(fallbackEl, count, pageStride);
          } else {
            const clampedPage = Math.max(0, Math.min(pageIndexRef.current, count - 1));
            scrollToPage(clampedPage, pageStride);
          }
        }
      } else if (reflowAnchor && hasMeasuredElement(reflowAnchor.el)) {
        focusElementInStage(reflowAnchor.el, count, pageStride, true, reflowAnchor.charOffset);
      } else if (
        sameChapter &&
        !layoutChanged &&
        writingMode === 'vertical' &&
        verticalStepMode === 'line'
      ) {
        const curAbs = Math.abs(stage.scrollLeft);
        const maxScroll = Math.max(0, contentW - pageStride);
        if (curAbs > maxScroll) {
          scrollToVerticalPixel(maxScroll, pageStride, count);
        }
      } else {
        const clampedPage = Math.max(0, Math.min(pageIndexRef.current, count - 1));
        scrollToPage(clampedPage, pageStride);
      }
    } else {
      setTrackWidth(null);
      setTotalPages(1);
      const pageEdge = takePageEdge();
      const pendingRatio = takePendingRatio();
      const pendingRestore =
        pendingVerticalRestoreRef.current?.spineIndex === chapter.spine_index
          ? pendingVerticalRestoreRef.current
          : null;
      pendingVerticalRestoreRef.current = null;
      const pendingTarget = findPendingTarget();
      if (pendingRatio !== null) {
        if (writingMode === 'vertical') {
          const maxScroll = Math.max(0, Math.max(article.scrollWidth, stage.scrollWidth) - stage.clientWidth);
          scrollToVerticalPixel(Math.round(pendingRatio * maxScroll), Math.max(200, stage.clientWidth || stageSize.w), 1);
        } else {
          const maxTop = Math.max(0, stage.scrollHeight - stage.clientHeight);
          stage.scrollTop = Math.round(pendingRatio * maxTop);
          stage.scrollLeft = 0;
        }
        setScrollRatio(pendingRatio);
      } else if (pendingTarget !== null && pendingTarget !== 'start') {
        if (typeof pendingTarget.charOffset === 'number' && pendingTarget.charOffset > 0) {
          focusElementInStage(
            pendingTarget.el,
            1,
            Math.max(200, stage.clientWidth || stageSize.w),
            false,
            pendingTarget.charOffset,
          );
        } else {
          pendingTarget.el.scrollIntoView?.({ block: 'start' });
        }
      } else if (pageEdge === 'end' && writingMode === 'horizontal') {
        // Continuing backwards from the next chapter (PageUp at its top).
        stage.scrollLeft = 0;
        stage.scrollTop = Math.max(0, stage.scrollHeight - stage.clientHeight);
      } else if (pendingTarget === 'start') {
        stage.scrollTop = 0;
        stage.scrollLeft = 0;
      } else if (pendingRestore && writingMode === 'vertical') {
        const dist = resolveVerticalAnchorDistance(
          article,
          pendingRestore.anchor,
          verticalDirection,
        );
        const pageStride = Math.max(200, stage.clientWidth || stageSize.w);
        if (dist !== null) {
          scrollToVerticalPixel(Math.max(0, Math.round(dist - padPx)), pageStride, 1);
        }
      } else if (reflowChanged && !layoutChanged) {
        const reflowAnchor = resolveReflowAnchor();
        if (reflowAnchor && hasMeasuredElement(reflowAnchor.el)) {
          if (reflowAnchor.charOffset > 0) {
            focusElementInStage(
              reflowAnchor.el,
              1,
              Math.max(200, stage.clientWidth || stageSize.w),
              true,
              reflowAnchor.charOffset,
            );
          } else {
            reflowAnchor.el.scrollIntoView?.({ block: 'start' });
          }
        }
      } else if ((!sameChapter || layoutChanged) && stage.ownerDocument === article.ownerDocument) {
        // The continuous stage owns its outer scroll offset across iframe changes.
        stage.scrollTop = 0;
        stage.scrollLeft = 0;
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    chapter,
    layout,
    isPaginated,
    fontSize,
    lineHeight,
    marginPx,
    fontFamily,
    styleMode,
    textAlign,
    hyphens,
    orphanTighten,
    measureWidth,
    paragraphSpacing,
    fontWeight,
    letterSpacing,
    wordSpacing,
    paragraphIndent,
    codeLineNumbers,
    footnoteDisplay,
    showRuby,
    writingMode,
    verticalDirection,
    verticalStepMode,
    padPx,
    stageSize.w,
    stageSize.h,
    layoutTick,
    frameEpoch,
    scrollToPage,
    scrollToVerticalPixel,
    focusElementInStage,
  ]);

  return {
    armIgnoreScrollSync: scroll.armIgnoreScrollSync,
    scrollToPage,
    scrollToVerticalPixel,
    focusElementInStage,
    triggerPageTurnAnimation: scroll.triggerPageTurnAnimation,
    handleStageScroll: scroll.handleStageScroll,
  };
}

export type EpubLayoutApi = ReturnType<typeof useEpubLayout>;
