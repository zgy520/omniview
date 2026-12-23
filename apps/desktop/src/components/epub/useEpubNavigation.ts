import {
  useCallback,
  useEffect,
  useRef,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
  type WheelEvent,
} from 'react';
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
  registerDocumentKeyHandler,
} from '../../utils/shortcut';
import { emitZoomFeedback } from '../../utils/viewportFitRegistry';
import { isAddBookmarkShortcut } from '../../viewers/bookmarkCapability';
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
  docId: number;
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
  onAddBookmark?: () => boolean;
}

/**
 * Moving through the book: pages, screens and vertical lines, chapter edges, back/forward
 * history, layout and writing-mode switches that keep the reading position, and the keyboard,
 * wheel and click-zone bindings.
 */
export function useEpubNavigation({
  docId,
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
  onAddBookmark,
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
  const { scrollToPage, scrollToVerticalPixel, armIgnoreScrollSync, triggerPageTurnAnimation } =
    layoutApi;

  const history = useEpubNavigationHistory(
    view.savedView?.navBackStack,
    view.savedView?.navForwardStack,
  );
  const lastWheelFlipRef = useRef<number>(0);
  const pointerSwipeRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startTime: number;
  } | null>(null);
  const suppressClickUntilRef = useRef<number>(0);
  const actionsRef = useRef({ onFindStep, onPrint, onToggleProperties, onAddBookmark });
  actionsRef.current = { onFindStep, onPrint, onToggleProperties, onAddBookmark };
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

  const pushCurrentNavLocation = useCallback(() => {
    history.pushLocation(currentNavLocation());
  }, [history, currentNavLocation]);

  const navigateWithHistory = useCallback(
    (
      targetSpine: number,
      targetBlock = 0,
      targetFragment: string | null = null,
      targetCharOffset = 0,
      action?: number,
    ) => {
      if (action !== undefined && action <= view.progress.current()) return;
      history.pushLocation(currentNavLocation());
      void loadChapter(targetSpine, targetBlock, targetFragment, 'start', targetCharOffset, action);
    },
    [history, currentNavLocation, loadChapter, view.progress],
  );

  const seekToChapterRatio = useCallback(
    (targetSpine: number, intraRatio: number, pushHistory = false) => {
      if (pushHistory) history.pushLocation(currentNavLocation());
      void loadChapter(targetSpine, 0, null, null, 0, undefined, intraRatio);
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
      if (!chapter || delta === 0) return;
      closeFootnote(false);
      preservedVerticalAnchorRef.current = null;
      const visualDir: 'next' | 'prev' = (delta > 0) !== isRtlProgression ? 'next' : 'prev';
      if (isFixedLayout) {
        const target = delta > 0 ? fxlSpreadSlot?.nextSpreadIndex : fxlSpreadSlot?.prevSpreadIndex;
        if (target !== null && target !== undefined) {
          triggerPageTurnAnimation(visualDir);
          void loadChapter(target, 0, null, delta > 0 ? 'start' : 'end');
        }
        return;
      }
      if (isPaginated && !(writingMode === 'vertical' && verticalStepMode === 'line')) {
        const nextPage = pageIndexRef.current + delta;
        if (nextPage >= 0 && nextPage < totalPages) {
          triggerPageTurnAnimation(visualDir);
          view.progress.accept();
          scrollToPage(nextPage);
          return;
        }
        if (delta > 0 && chapter.next_index !== null) {
          triggerPageTurnAnimation(visualDir);
          void loadChapter(chapter.next_index, 0, null, 'start');
        } else if (delta < 0 && chapter.prev_index !== null) {
          triggerPageTurnAnimation(visualDir);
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
            triggerPageTurnAnimation(visualDir);
            void loadChapter(chapter.next_index, 0, null, 'start');
          }
          return;
        }
        if (delta < 0 && curAbs <= 2) {
          if (chapter.prev_index !== null) {
            triggerPageTurnAnimation(visualDir);
            void loadChapter(chapter.prev_index, 0, null, 'end');
          }
          return;
        }
        const nextAbs = Math.max(0, Math.min(maxScroll, curAbs + delta * pageStride));
        triggerPageTurnAnimation(visualDir);
        view.progress.accept();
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
      isRtlProgression,
      fxlSpreadSlot,
      totalPages,
      writingMode,
      verticalStepMode,
      stageSize.w,
      loadChapter,
      scrollToPage,
      scrollToVerticalPixel,
      triggerPageTurnAnimation,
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
      view.progress.accept();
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
      view.markUserTouched();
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
    view.markUserTouched();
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
    view.markUserTouched();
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
    return registerDocumentKeyHandler(docId, (e, ctx) => {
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
      if (isAddBookmarkShortcut(e, ctx.mod) && actionsRef.current.onAddBookmark?.()) {
        e.preventDefault();
        return true;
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
      if (e.key === 'Home' && !e.altKey && !e.shiftKey) {
        suppressClickUntilRef.current = 0;
        e.preventDefault();
        if (ctx.mod) {
          if (!book || book.spine_count === 0) return true;
          const firstLinear = book.spine.findIndex((s) => s.linear !== false);
          navigateWithHistory(firstLinear >= 0 ? firstLinear : 0, 0, null, 0);
        } else if (isFixedLayout) {
          if (stageRef.current) {
            stageRef.current.scrollTop = 0;
            stageRef.current.scrollLeft = 0;
          }
        } else if (isPaginated) {
          view.progress.accept();
          scrollToPage(0);
        } else if (writingMode === 'vertical' && stageRef.current) {
          const pageStride = Math.max(200, stageRef.current.clientWidth || stageSize.w);
          view.progress.accept();
          scrollToVerticalPixel(0, pageStride, Math.max(1, totalPages));
          setScrollRatio(0);
        } else if (stageRef.current) {
          stageRef.current.scrollTop = 0;
          setScrollRatio(0);
        }
        return true;
      }
      if (e.key === 'End' && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        if (ctx.mod) {
          if (!book || book.spine_count === 0) return true;
          let lastLinear = book.spine_count - 1;
          for (let i = book.spine.length - 1; i >= 0; i -= 1) {
            if (book.spine[i].linear !== false) {
              lastLinear = i;
              break;
            }
          }
          history.pushLocation(currentNavLocation());
          void loadChapter(lastLinear, 0, null, 'end', 0);
        } else if (isFixedLayout) {
          if (stageRef.current) {
            stageRef.current.scrollTop = Math.max(
              0,
              stageRef.current.scrollHeight - stageRef.current.clientHeight,
            );
          }
        } else if (isPaginated) {
          view.progress.accept();
          scrollToPage(Math.max(0, totalPages - 1));
        } else if (writingMode === 'vertical' && stageRef.current) {
          const stage = stageRef.current;
          const pageStride = Math.max(200, stage.clientWidth || stageSize.w);
          const contentW = Math.max(contentRef.current?.scrollWidth ?? 0, stage.scrollWidth);
          const maxScroll = Math.max(0, contentW - pageStride);
          view.progress.accept();
          scrollToVerticalPixel(maxScroll, pageStride, Math.max(1, totalPages));
          setScrollRatio(maxScroll > 0 ? 1 : 0);
        } else if (stageRef.current) {
          const stage = stageRef.current;
          const maxScroll = Math.max(0, stage.scrollHeight - stage.clientHeight);
          stage.scrollTop = maxScroll;
          setScrollRatio(maxScroll > 0 ? 1 : 0);
        }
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

  function handleStagePointerDown(e: PointerEvent<HTMLDivElement>) {
    suppressClickUntilRef.current = 0;
    if (!isPaginated && !isFixedLayout) return;
    if (writingMode === 'vertical' && verticalStepMode === 'line') return;
    if (e.isPrimary === false) return;
    if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
    const targetEl = isElementNode(e.target) ? e.target : null;
    if (targetEl?.closest('a, button, input, pre, [role="button"]')) return;
    const rawX = Number.isFinite(e.clientX) ? e.clientX : 0;
    const rawY = Number.isFinite(e.clientY) ? e.clientY : 0;
    const point = toTopClientPoint(targetEl ?? e.currentTarget, rawX, rawY);
    pointerSwipeRef.current = {
      pointerId: e.pointerId,
      startX: point.x,
      startY: point.y,
      startTime: Date.now(),
    };
  }

  function handleStagePointerMove(_e: PointerEvent<HTMLDivElement>) {
    // Swipe gesture is evaluated on pointerup cleanly without intermediate DOM mutations.
  }

  function handleStagePointerUp(e: PointerEvent<HTMLDivElement>) {
    const active = pointerSwipeRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    pointerSwipeRef.current = null;
    if (Date.now() - active.startTime > 800) return;
    const targetEl = isElementNode(e.target) ? e.target : null;
    const sel = targetEl ? ownerDocumentOf(targetEl).getSelection() : window.getSelection();
    if (sel && !sel.isCollapsed) return;
    const rawX = Number.isFinite(e.clientX) ? e.clientX : 0;
    const rawY = Number.isFinite(e.clientY) ? e.clientY : 0;
    const point = toTopClientPoint(targetEl ?? e.currentTarget, rawX, rawY);
    const dx = point.x - active.startX;
    const dy = point.y - active.startY;
    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      suppressClickUntilRef.current = Date.now() + 120;
      const swipeDelta = dx < 0 ? (isRtlProgression ? -1 : 1) : isRtlProgression ? 1 : -1;
      stepPageOrChapter(swipeDelta);
    }
  }

  function handleStagePointerCancel(e: PointerEvent<HTMLDivElement>) {
    if (pointerSwipeRef.current?.pointerId === e.pointerId) {
      pointerSwipeRef.current = null;
    }
  }

  function handleStageClick(e: MouseEvent<HTMLDivElement>) {
    if (Date.now() < suppressClickUntilRef.current || e.defaultPrevented) return;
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
    } else if (
      ratioX >= 0.3 &&
      ratioX <= 0.7 &&
      !targetEl?.closest('a, button, img, svg, input, pre, code, summary, details, [role="button"]')
    ) {
      const st = useAppStore.getState();
      st.setZenMode(!st.zenMode);
    }
  }

  return {
    history,
    currentNavLocation,
    pushCurrentNavLocation,
    navigateWithHistory,
    seekToChapterRatio,
    handleGoBack,
    handleGoForward,
    stepPageOrChapter,
    stepVerticalLines,
    handleVerticalStepModeChange,
    handleLayoutChange,
    handleWritingModeChange,
    handleWheelPageTurn,
    handleStagePointerDown,
    handleStagePointerMove,
    handleStagePointerUp,
    handleStagePointerCancel,
    handleStageClick,
  };
}

export type EpubNavigationApi = ReturnType<typeof useEpubNavigation>;
