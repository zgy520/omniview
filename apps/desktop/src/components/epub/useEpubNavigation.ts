import { useCallback, useEffect, useRef, type MouseEvent, type RefObject, type WheelEvent } from 'react';
import { useAppStore } from '../../store/appStore';
import type {
  EpubBookInfo,
  EpubChapterContent,
  EpubLayoutMode,
  EpubVerticalStepMode,
  EpubWritingMode,
} from '../../types/engine';
import { toTopClientPoint, toTopClientRect } from '../../utils/frameGeometry';
import {
  isZoomInShortcut,
  isZoomOutShortcut,
  isZoomResetShortcut,
  registerViewerKeyHandler,
} from '../../utils/shortcut';
import { emitZoomFeedback } from '../../utils/viewportFitRegistry';
import { isElementNode, ownerDocumentOf } from './epubDom';
import type { FxlSpreadSlot } from './epubFxlSpread';
import {
  captureVerticalLineAnchor,
  captureVisibleAnchor,
  DEFAULT_EPUB_FONT_SIZE,
} from './epubPagination';
import type { EpubLoadChapter } from './useEpubChapterLoader';
import type { EpubLayoutApi } from './useEpubLayout';
import { useEpubNavigationHistory } from './useEpubNavigationHistory';
import type { EpubPositionState } from './useEpubPositionState';
import type { EpubViewState } from './useEpubViewState';

interface EpubNavigationOptions {
  view: EpubViewState;
  pos: EpubPositionState;
  book: EpubBookInfo | null;
  chapter: EpubChapterContent | null;
  fxlSpreadSlot: FxlSpreadSlot | null;
  isPaginated: boolean;
  isFixedLayout: boolean;
  loadChapter: EpubLoadChapter;
  layoutApi: EpubLayoutApi;
  closeFootnote: (restoreFocus?: boolean) => void;
  setSearchOpen: (open: boolean) => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onFindStep?: (delta: -1 | 1) => void;
  onPrint?: () => void;
  onToggleProperties?: () => void;
}

/**
 * Moving through the book: pages, screens and vertical lines, chapter edges, back/forward
 * history, layout and writing-mode switches that keep the reading position, and the keyboard,
 * wheel and click-zone bindings.
 */
export function useEpubNavigation({
  view,
  pos,
  book,
  chapter,
  fxlSpreadSlot,
  isPaginated,
  isFixedLayout,
  loadChapter,
  layoutApi,
  closeFootnote,
  setSearchOpen,
  searchInputRef,
  onFindStep,
  onPrint,
  onToggleProperties,
}: EpubNavigationOptions) {
  const {
    layout,
    setLayout,
    writingMode,
    setWritingMode,
    textDirection,
    verticalDirection,
    verticalStepMode,
    setVerticalStepMode,
    fontSize,
    stepFontSize,
    applyFontSize,
    lineHeight,
    writingModeSourceRef,
    applyFxlZoom,
    stepFxlZoom,
  } = view;
  const {
    stageRef,
    contentRef,
    spineIndex,
    blockIndex,
    charOffset,
    activeFragment,
    pageIndexRef,
    blockIndexRef,
    charOffsetRef,
    setBlockIndex,
    setCharOffset,
    totalPages,
    stageSize,
    setScrollRatio,
    setTrackWidth,
    pendingTargetSpineRef,
    pendingBlockRef,
    pendingCharOffsetRef,
    pendingFragmentRef,
    pendingPageEdgeRef,
    preservedVerticalAnchorRef,
    pendingVerticalRestoreRef,
    scrollAtBottomSinceRef,
  } = pos;
  const { scrollToPage, scrollToVerticalPixel, armIgnoreScrollSync } = layoutApi;

  const history = useEpubNavigationHistory();
  const lastWheelFlipRef = useRef<number>(0);
  const actionsRef = useRef({ onFindStep, onPrint, onToggleProperties });
  actionsRef.current = { onFindStep, onPrint, onToggleProperties };
  const isRtlProgression =
    writingMode === 'vertical'
      ? verticalDirection === 'rl'
      : isFixedLayout
        ? book?.page_progression === 'rtl'
        : book?.page_progression === 'rtl' || textDirection === 'rtl';

  const currentNavLocation = useCallback(
    () => ({
      spineIndex,
      blockIndex,
      charOffset,
      pageIndex: pageIndexRef.current,
      fragment: activeFragment,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [spineIndex, blockIndex, charOffset, activeFragment],
  );

  const navigateWithHistory = useCallback(
    (
      targetSpine: number,
      targetBlock = 0,
      targetFragment: string | null = null,
      targetCharOffset = 0,
    ) => {
      history.pushLocation(currentNavLocation());
      void loadChapter(targetSpine, targetBlock, targetFragment, 'start', targetCharOffset);
    },
    [history, currentNavLocation, loadChapter],
  );

  const handleGoBack = useCallback(() => {
    const dest = history.popBack(currentNavLocation());
    if (!dest) return;
    void loadChapter(dest.spineIndex, dest.blockIndex, dest.fragment, 'start', dest.charOffset);
  }, [history, currentNavLocation, loadChapter]);

  const handleGoForward = useCallback(() => {
    const dest = history.popForward(currentNavLocation());
    if (!dest) return;
    void loadChapter(dest.spineIndex, dest.blockIndex, dest.fragment, 'start', dest.charOffset);
  }, [history, currentNavLocation, loadChapter]);

  const stepPageOrChapter = useCallback(
    (delta: number) => {
      if (!chapter) return;
      closeFootnote(false);
      preservedVerticalAnchorRef.current = null;
      if (isFixedLayout) {
        const target = delta > 0 ? fxlSpreadSlot?.nextSpreadIndex : fxlSpreadSlot?.prevSpreadIndex;
        if (target !== null && target !== undefined) {
          void loadChapter(target, 0, null, delta > 0 ? 'start' : 'end');
        }
        return;
      }
      if (isPaginated && !(writingMode === 'vertical' && verticalStepMode === 'line')) {
        const nextPage = pageIndexRef.current + delta;
        if (nextPage >= 0 && nextPage < totalPages) {
          scrollToPage(nextPage);
          return;
        }
        if (delta > 0 && chapter.next_index !== null) {
          void loadChapter(chapter.next_index, 0, null, 'start');
        } else if (delta < 0 && chapter.prev_index !== null) {
          void loadChapter(chapter.prev_index, 0, null, 'end');
        }
        return;
      }
      if (writingMode === 'vertical' && stageRef.current) {
        const stage = stageRef.current;
        const pageStride = Math.max(200, stage.clientWidth || stageSize.w);
        const contentW = Math.max(contentRef.current?.scrollWidth ?? 0, stage.scrollWidth);
        const maxScroll = Math.max(0, contentW - pageStride);
        const curAbs = Math.abs(stage.scrollLeft);
        if (delta > 0 && curAbs >= maxScroll - 2) {
          if (chapter.next_index !== null) {
            void loadChapter(chapter.next_index, 0, null, 'start');
          }
          return;
        }
        if (delta < 0 && curAbs <= 2) {
          if (chapter.prev_index !== null) {
            void loadChapter(chapter.prev_index, 0, null, 'end');
          }
          return;
        }
        const nextAbs = Math.max(0, Math.min(maxScroll, curAbs + delta * pageStride));
        scrollToVerticalPixel(nextAbs, pageStride, Math.max(1, totalPages));
        if (!isPaginated) {
          setScrollRatio(maxScroll > 0 ? Math.min(1, nextAbs / maxScroll) : 0);
        }
        return;
      }
      if (delta > 0 && chapter.next_index !== null) {
        void loadChapter(chapter.next_index, 0, null, 'start');
      } else if (delta < 0 && chapter.prev_index !== null) {
        // Horizontal scroll mode treats this as "previous chapter" (opened at its start);
        // paging layouts continue from the previous chapter's last page.
        const scrollMode = !isPaginated && !isFixedLayout && writingMode === 'horizontal';
        void loadChapter(chapter.prev_index, 0, null, scrollMode ? 'start' : 'end');
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      chapter,
      isPaginated,
      isFixedLayout,
      fxlSpreadSlot,
      totalPages,
      writingMode,
      verticalStepMode,
      stageSize.w,
      loadChapter,
      scrollToPage,
      scrollToVerticalPixel,
      closeFootnote,
    ],
  );

  /**
   * Horizontal scroll mode: scroll one screen (keeping one line of overlap). At the end of the
   * chapter, continue at the start of the next one; at the top, at the end of the previous one.
   */
  const scrollByScreen = useCallback(
    (delta: number) => {
      const stage = stageRef.current;
      if (!stage || !chapter) return;
      closeFootnote(false);
      const maxScroll = Math.max(0, stage.scrollHeight - stage.clientHeight);
      if (delta > 0 && stage.scrollTop >= maxScroll - 2) {
        if (chapter.next_index !== null) {
          void loadChapter(chapter.next_index, 0, null, 'start');
        }
        return;
      }
      if (delta < 0 && stage.scrollTop <= 2) {
        if (chapter.prev_index !== null) {
          void loadChapter(chapter.prev_index, 0, null, 'end');
        }
        return;
      }
      const overlap = Math.round(fontSize * lineHeight);
      const step = Math.max(40, stage.clientHeight - overlap);
      stage.scrollTop = Math.max(0, Math.min(maxScroll, stage.scrollTop + delta * step));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chapter, fontSize, lineHeight, loadChapter, closeFootnote],
  );

  const stepVerticalLines = useCallback(
    (deltaLines: number) => {
      if (!chapter || writingMode !== 'vertical') return;
      const stage = stageRef.current;
      if (!stage) return;
      closeFootnote(false);
      preservedVerticalAnchorRef.current = null;
      const pageStride = Math.max(200, stage.clientWidth || stageSize.w);
      const contentW = Math.max(contentRef.current?.scrollWidth ?? 0, stage.scrollWidth);
      const maxScroll = Math.max(0, contentW - pageStride);
      const curAbs = Math.abs(stage.scrollLeft);
      if (deltaLines > 0 && curAbs >= maxScroll - 2) {
        if (chapter.next_index !== null) {
          void loadChapter(chapter.next_index, 0, null, 'start');
        }
        return;
      }
      if (deltaLines < 0 && curAbs <= 2) {
        if (chapter.prev_index !== null) {
          void loadChapter(chapter.prev_index, 0, null, 'end');
        }
        return;
      }
      const linePx = Math.max(18, Math.round(fontSize * lineHeight));
      const nextAbs = Math.max(0, Math.min(maxScroll, curAbs + deltaLines * linePx));
      scrollToVerticalPixel(nextAbs, pageStride, Math.max(1, totalPages));
      if (!isPaginated) {
        setScrollRatio(maxScroll > 0 ? Math.min(1, nextAbs / maxScroll) : 0);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      chapter,
      writingMode,
      stageSize.w,
      fontSize,
      lineHeight,
      totalPages,
      isPaginated,
      loadChapter,
      scrollToVerticalPixel,
      closeFootnote,
    ],
  );

  const handleVerticalStepModeChange = useCallback(
    (nextStepMode: EpubVerticalStepMode) => {
      if (nextStepMode === verticalStepMode) return;
      const stage = stageRef.current;
      const article = contentRef.current;
      if (stage && article && chapter) {
        const anchor =
          preservedVerticalAnchorRef.current?.spineIndex === chapter.spine_index
            ? preservedVerticalAnchorRef.current.anchor
            : captureVerticalLineAnchor(
                stage,
                article,
                blockIndexRef.current,
                verticalDirection,
              );
        preservedVerticalAnchorRef.current = { spineIndex: chapter.spine_index, anchor };
        pendingVerticalRestoreRef.current = {
          spineIndex: chapter.spine_index,
          anchor,
          targetStepMode: nextStepMode,
        };
      }
      setVerticalStepMode(nextStepMode);
      if (nextStepMode === 'page' && layout === 'scroll') {
        setLayout('single');
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [verticalStepMode, chapter, layout],
  );

  function captureAndLockLiveBlock(): number {
    const stage = stageRef.current;
    const article = contentRef.current;
    const live =
      stage && article && chapter
        ? captureVisibleAnchor(
            stage,
            article,
            writingMode,
            isPaginated,
            blockIndexRef.current,
            charOffsetRef.current,
            verticalDirection,
          )
        : { blockIndex: blockIndexRef.current, charOffset: charOffsetRef.current };
    if (live.blockIndex !== blockIndexRef.current) {
      blockIndexRef.current = live.blockIndex;
      setBlockIndex(live.blockIndex);
    }
    if (live.charOffset !== charOffsetRef.current) {
      charOffsetRef.current = live.charOffset;
      setCharOffset(live.charOffset);
    }
    pendingTargetSpineRef.current = chapter?.spine_index ?? null;
    pendingBlockRef.current = live.blockIndex > 0 || live.charOffset > 0 ? live.blockIndex : null;
    pendingCharOffsetRef.current = live.charOffset > 0 ? live.charOffset : null;
    pendingFragmentRef.current = null;
    pendingPageEdgeRef.current = null;
    return live.blockIndex;
  }

  function handleLayoutChange(nextLayout: EpubLayoutMode) {
    if (nextLayout === layout) return;
    const stage = stageRef.current;
    const article = contentRef.current;
    const liveBlock = captureAndLockLiveBlock();
    if (writingMode === 'vertical' && stage && article && chapter) {
      const anchor =
        preservedVerticalAnchorRef.current?.spineIndex === chapter.spine_index
          ? preservedVerticalAnchorRef.current.anchor
          : captureVerticalLineAnchor(stage, article, liveBlock, verticalDirection);
      preservedVerticalAnchorRef.current = { spineIndex: chapter.spine_index, anchor };
      pendingVerticalRestoreRef.current = {
        spineIndex: chapter.spine_index,
        anchor,
        targetStepMode: nextLayout === 'scroll' ? 'line' : verticalStepMode,
      };
    }
    armIgnoreScrollSync(160, { left: 0, top: 0 });
    if (stage) {
      stage.scrollTop = 0;
      stage.scrollLeft = 0;
    }
    setTrackWidth(null);
    setLayout(nextLayout);
  }

  function handleWritingModeChange(nextMode: EpubWritingMode) {
    if (nextMode === writingMode) return;
    const stage = stageRef.current;
    captureAndLockLiveBlock();
    preservedVerticalAnchorRef.current = null;
    pendingVerticalRestoreRef.current = null;
    armIgnoreScrollSync(160, { left: 0, top: 0 });
    if (stage) {
      stage.scrollTop = 0;
      stage.scrollLeft = 0;
    }
    setTrackWidth(null);
    writingModeSourceRef.current.source = 'user';
    setWritingMode(nextMode);
    if (nextMode === 'vertical' && verticalStepMode === 'page' && layout === 'scroll') {
      setLayout('single');
    }
  }

  // Keyboard shortcuts: Ctrl+F search, Alt+ArrowLeft/Right history, Ctrl++/-/0 zoom/reset, Arrow page/line turns
  useEffect(() => {
    return registerViewerKeyHandler((e, ctx) => {
      if (ctx.mod && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setSearchOpen(true);
        window.setTimeout(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        }, 0);
        return true;
      }
      if (e.key === 'F3' && !ctx.mod && !e.altKey) {
        e.preventDefault();
        actionsRef.current.onFindStep?.(e.shiftKey ? -1 : 1);
        return true;
      }
      if (ctx.mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        actionsRef.current.onPrint?.();
        return true;
      }
      if (e.altKey && !ctx.mod && !e.shiftKey && e.key === 'Enter') {
        e.preventDefault();
        actionsRef.current.onToggleProperties?.();
        return true;
      }
      if (ctx.isEditable) {
        return false;
      }
      if (isZoomInShortcut(e)) {
        e.preventDefault();
        if (isFixedLayout) {
          const next = stepFxlZoom(1);
          emitZoomFeedback(`${Math.round(next * 100)}%`);
        } else {
          const next = stepFontSize(1);
          emitZoomFeedback(`${Math.round((next / DEFAULT_EPUB_FONT_SIZE) * 100)}%`);
        }
        return true;
      }
      if (isZoomOutShortcut(e)) {
        e.preventDefault();
        if (isFixedLayout) {
          const next = stepFxlZoom(-1);
          emitZoomFeedback(`${Math.round(next * 100)}%`);
        } else {
          const next = stepFontSize(-1);
          emitZoomFeedback(`${Math.round((next / DEFAULT_EPUB_FONT_SIZE) * 100)}%`);
        }
        return true;
      }
      if (isZoomResetShortcut(e)) {
        e.preventDefault();
        if (isFixedLayout) {
          const pref = useAppStore.getState().defaultFitMode;
          const next = applyFxlZoom(pref === 'actual_size' ? 1.0 : 'fit');
          emitZoomFeedback(next === 'fit' ? '100%' : `${Math.round(next * 100)}%`);
        } else {
          const next = applyFontSize(DEFAULT_EPUB_FONT_SIZE);
          emitZoomFeedback(`${Math.round((next / DEFAULT_EPUB_FONT_SIZE) * 100)}%`);
        }
        return true;
      }
      const targetEl = isElementNode(ctx.originTarget) ? ctx.originTarget : null;
      const isInteractiveControl =
        targetEl !== null &&
        (['BUTTON', 'A'].includes(targetEl.tagName) || targetEl.getAttribute('role') === 'button');
      if (isInteractiveControl) {
        // Keep Enter/Space activating the focused button/link and let menus/dialogs/TOC handle arrows.
        if (
          e.key === ' ' ||
          e.key === 'Enter' ||
          targetEl.closest(
            '[role="menu"], [role="dialog"], .ov-popover, [data-testid="epub-toc-sidebar"]',
          )
        ) {
          return false;
        }
      }
      const horizontalScroll = !isPaginated && !isFixedLayout && writingMode === 'horizontal';
      if (e.key === ' ' && (isPaginated || isFixedLayout)) {
        e.preventDefault();
        stepPageOrChapter(e.shiftKey ? -1 : 1);
        return true;
      }
      if (e.key === ' ' && horizontalScroll) {
        e.preventDefault();
        scrollByScreen(e.shiftKey ? -1 : 1);
        return true;
      }
      if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault();
        handleGoBack();
        return true;
      }
      if (e.altKey && e.key === 'ArrowRight') {
        e.preventDefault();
        handleGoForward();
        return true;
      }
      if (e.key === 'PageDown') {
        e.preventDefault();
        if (horizontalScroll) {
          scrollByScreen(1);
        } else {
          stepPageOrChapter(1);
        }
        return true;
      }
      if (e.key === 'PageUp') {
        e.preventDefault();
        if (horizontalScroll) {
          scrollByScreen(-1);
        } else {
          stepPageOrChapter(-1);
        }
        return true;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        const dir = isRtlProgression ? -1 : 1;
        if (writingMode === 'vertical' && !isFixedLayout) {
          if (e.shiftKey) {
            stepVerticalLines(dir);
          } else if (verticalStepMode === 'line') {
            stepVerticalLines(dir * 2);
          } else {
            stepPageOrChapter(dir);
          }
        } else {
          stepPageOrChapter(dir);
        }
        return true;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const dir = isRtlProgression ? 1 : -1;
        if (writingMode === 'vertical' && !isFixedLayout) {
          if (e.shiftKey) {
            stepVerticalLines(dir);
          } else if (verticalStepMode === 'line') {
            stepVerticalLines(dir * 2);
          } else {
            stepPageOrChapter(dir);
          }
        } else {
          stepPageOrChapter(dir);
        }
        return true;
      }
      if (
        e.key === 'ArrowDown' &&
        writingMode === 'vertical' &&
        (verticalStepMode === 'line' || !isPaginated)
      ) {
        e.preventDefault();
        stepVerticalLines(1);
        return true;
      }
      if (
        e.key === 'ArrowUp' &&
        writingMode === 'vertical' &&
        (verticalStepMode === 'line' || !isPaginated)
      ) {
        e.preventDefault();
        stepVerticalLines(-1);
        return true;
      }
      return false;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    stepPageOrChapter,
    stepVerticalLines,
    scrollByScreen,
    writingMode,
    verticalDirection,
    isRtlProgression,
    verticalStepMode,
    isPaginated,
    isFixedLayout,
    handleGoBack,
    handleGoForward,
  ]);

  function handleWheelPageTurn(e: WheelEvent<HTMLDivElement>) {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 1 : e.deltaY > 0 ? -1 : 0;
      if (delta !== 0) {
        if (isFixedLayout) {
          stepFxlZoom(delta);
        } else {
          stepFontSize(delta);
        }
      }
      return;
    }
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (writingMode === 'vertical' && (verticalStepMode === 'line' || e.shiftKey)) {
      if (Math.abs(e.deltaY) > 6) {
        e.preventDefault();
        stepVerticalLines(e.deltaY > 0 ? 1 : -1);
      }
      return;
    }
    if (!isPaginated && writingMode !== 'vertical') {
      const stage = stageRef.current;
      if (!isFixedLayout && stage && chapter?.next_index !== null && chapter && e.deltaY > 18) {
        const atBottom = stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 2;
        if (atBottom) {
          const now = Date.now();
          if (scrollAtBottomSinceRef.current === null) {
            scrollAtBottomSinceRef.current = now;
          } else if (now - scrollAtBottomSinceRef.current >= 220) {
            scrollAtBottomSinceRef.current = null;
            void loadChapter(chapter.next_index, 0, null, 'start');
          }
        } else {
          scrollAtBottomSinceRef.current = null;
        }
      }
      return;
    }
    const now = Date.now();
    if (now - lastWheelFlipRef.current < 160) return;
    if (e.deltaY > 12) {
      lastWheelFlipRef.current = now;
      stepPageOrChapter(1);
    } else if (e.deltaY < -12) {
      lastWheelFlipRef.current = now;
      stepPageOrChapter(-1);
    }
  }

  function handleStageClick(e: MouseEvent<HTMLDivElement>) {
    if (!isPaginated && !isFixedLayout) return;
    if (writingMode === 'vertical' && verticalStepMode === 'line') return;
    const stage = stageRef.current;
    if (!stage) return;
    const targetEl = isElementNode(e.target) ? e.target : null;
    if (targetEl?.closest('a, button, img, svg, input, pre, summary, [role="button"]')) {
      return;
    }
    // The click may come from a book frame (its own selection and viewport): compare positions
    // in the app's viewport.
    const sel = targetEl ? ownerDocumentOf(targetEl).getSelection() : window.getSelection();
    if (sel && !sel.isCollapsed) return;
    const rect = toTopClientRect(stage);
    const width = rect.right - rect.left;
    if (width < 120) return;
    const point = toTopClientPoint(targetEl ?? stage, e.clientX, e.clientY);
    const ratioX = (point.x - rect.left) / width;
    if (ratioX <= 0.14) {
      stepPageOrChapter(isRtlProgression ? 1 : -1);
    } else if (ratioX >= 0.86) {
      stepPageOrChapter(isRtlProgression ? -1 : 1);
    }
  }

  return {
    history,
    navigateWithHistory,
    handleGoBack,
    handleGoForward,
    stepPageOrChapter,
    stepVerticalLines,
    handleVerticalStepModeChange,
    handleLayoutChange,
    handleWritingModeChange,
    handleWheelPageTurn,
    handleStageClick,
  };
}

export type EpubNavigationApi = ReturnType<typeof useEpubNavigation>;
