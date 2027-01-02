import {
  useCallback,
  useEffect,
  useRef,
  type ClipboardEvent as ReactClipboardEvent,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
} from 'react';
import {
  clampPdfZoom,
  recordPdfScrollSample,
  type PdfScrollMotionState,
  type ViewportBox,
} from './pdfGeometry';
import { extractPdfSelectionText, pdfSelectionAnchor } from './pdfReadingHelpers';
import type { PdfSelectionMenuState } from './PdfSelectionContextMenu';
import type { PdfFitMode, PdfLayoutMode } from '../../types/pdf';
import type { ReadingProgress } from '../../utils/readingProgress';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';

export function findRowAtOffset(rowOffsets: number[], y: number): number {
  if (rowOffsets.length === 0) return 0;
  let lo = 0;
  let hi = rowOffsets.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rowOffsets[mid] <= y) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

export interface UsePdfStageInteractionsOptions {
  docId: number;
  stagePadPx: number;
  isDocReady: boolean;
  currentPage: number;
  isContinuousLayout: boolean;
  effectiveHandMode: boolean;
  spaceHandActive: boolean;
  readingGuideOpen: boolean;
  selectionMenu: PdfSelectionMenuState | null;
  viewportBox: ViewportBox;
  continuousRowLayout: {
    rows: number[][];
    rowOffsets: number[];
  };
  stageRef: MutableRefObject<HTMLDivElement | null>;
  zoomCanvasRef: MutableRefObject<HTMLDivElement | null>;
  zoomPreviewRef: MutableRefObject<{
    active: boolean;
    baseZoom: number;
    targetZoom: number;
    anchor: { clientX: number; clientY: number };
    timer: number | null;
  }>;
  readingGuideOverlayRef: MutableRefObject<HTMLDivElement | null>;
  readingGuideYRef: MutableRefObject<number>;
  scrollRafRef: MutableRefObject<number | null>;
  userScrollRef: MutableRefObject<number>;
  lastScrollTsRef: MutableRefObject<number>;
  scrollMotionRef: MutableRefObject<PdfScrollMotionState>;
  spaceHeldRef: MutableRefObject<boolean>;
  spaceDraggedRef: MutableRefObject<boolean>;
  spaceHoldTimerRef: MutableRefObject<number | null>;
  wheelPageTurnCooldownRef: MutableRefObject<number>;
  programmaticJumpRef: MutableRefObject<{
    pageIndex: number;
    scrollTop: number;
    ts: number;
  } | null>;
  stepPageRef: MutableRefObject<(delta: -1 | 1) => void>;
  latestRef: MutableRefObject<{
    zoom: number;
    layout: PdfLayoutMode;
  }>;
  linkPeek: unknown;
  progress: ReadingProgress;
  setSpaceHandActive: Dispatch<SetStateAction<boolean>>;
  setIsDraggingPan: Dispatch<SetStateAction<boolean>>;
  setAutoScrollAnchor: Dispatch<SetStateAction<{ x: number; y: number } | null>>;
  setViewportBox: Dispatch<SetStateAction<ViewportBox>>;
  setCurrentPage: Dispatch<SetStateAction<number>>;
  setSelectionMenu: Dispatch<SetStateAction<PdfSelectionMenuState | null>>;
  dismissLinkPeek: () => void;
  goBack: () => void;
  goForward: () => void;
  clearZoomPreview: () => void;
  computeFitZoom: (mode: 'fit_width' | 'fit_page') => number | null;
  applyZoom: (
    nextZoom: number,
    anchor?: { clientX: number; clientY: number },
    nextFit?: PdfFitMode,
    reservedAction?: number,
  ) => void;
}

/** Manages PDF wheel GPU zoom preview, edge page turning, hand-pan/auto-scroll, double-click zoom, scroll tracking, and selection copy/menu. */
export function usePdfStageInteractions({
  docId,
  stagePadPx,
  isDocReady,
  currentPage,
  isContinuousLayout,
  effectiveHandMode,
  spaceHandActive,
  readingGuideOpen,
  selectionMenu,
  viewportBox,
  continuousRowLayout,
  stageRef,
  zoomCanvasRef,
  zoomPreviewRef,
  readingGuideOverlayRef,
  readingGuideYRef,
  scrollRafRef,
  userScrollRef,
  lastScrollTsRef,
  scrollMotionRef,
  spaceHeldRef,
  spaceDraggedRef,
  spaceHoldTimerRef,
  wheelPageTurnCooldownRef,
  programmaticJumpRef,
  stepPageRef,
  latestRef,
  linkPeek,
  progress,
  setSpaceHandActive,
  setIsDraggingPan,
  setAutoScrollAnchor,
  setViewportBox,
  setCurrentPage,
  setSelectionMenu,
  dismissLinkPeek,
  goBack,
  goForward,
  clearZoomPreview,
  computeFitZoom,
  applyZoom,
}: UsePdfStageInteractionsOptions) {
  const panDragRef = useRef<{
    active: boolean;
    isMiddle: boolean;
    moved: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    startScrollLeft: number;
    startScrollTop: number;
  }>({
    active: false,
    isMiddle: false,
    moved: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    startScrollLeft: 0,
    startScrollTop: 0,
  });

  const autoScrollRef = useRef<{
    active: boolean;
    anchorX: number;
    anchorY: number;
    curX: number;
    curY: number;
    rafId: number | null;
    lastTs: number;
  }>({
    active: false,
    anchorX: 0,
    anchorY: 0,
    curX: 0,
    curY: 0,
    rafId: null,
    lastTs: 0,
  });

  const stopAutoScroll = useCallback(() => {
    const state = autoScrollRef.current;
    if (!state.active && state.rafId === null) return;
    state.active = false;
    if (state.rafId !== null) {
      window.cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    setAutoScrollAnchor(null);
  }, [setAutoScrollAnchor]);

  useEffect(() => {
    return () => {
      stopAutoScroll();
    };
  }, [docId, stopAutoScroll]);

  const startAutoScrollLoop = useCallback(
    (anchor: { x: number; y: number } | null) => {
      if (!anchor) return undefined;
      const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.MODE, () => {
        stopAutoScroll();
        return true;
      });
      const onGlobalPointerMove = (e: PointerEvent) => {
        if (!autoScrollRef.current.active) return;
        autoScrollRef.current.curX = e.clientX;
        autoScrollRef.current.curY = e.clientY;
      };
      const onGlobalPointerDown = (e: PointerEvent) => {
        if (!autoScrollRef.current.active) return;
        if (e.button === 1) {
          e.preventDefault();
          e.stopPropagation();
        }
        stopAutoScroll();
      };
      const step = (ts: number) => {
        const state = autoScrollRef.current;
        const el = stageRef.current;
        if (!state.active || !el) {
          state.rafId = null;
          return;
        }
        const dt = state.lastTs > 0 ? Math.min(64, ts - state.lastTs) : 16;
        state.lastTs = ts;
        const dx = state.curX - state.anchorX;
        const dy = state.curY - state.anchorY;
        const deadzone = 12;
        const vel = (delta: number) => {
          const abs = Math.abs(delta);
          if (abs <= deadzone) return 0;
          const speed = Math.min(2400, (abs - deadzone) * 6);
          return Math.sign(delta) * speed * (dt / 1000);
        };
        const sx = vel(dx);
        const sy = vel(dy);
        if (sx !== 0) el.scrollLeft += sx;
        if (sy !== 0) el.scrollTop += sy;
        state.rafId = window.requestAnimationFrame(step);
      };
      autoScrollRef.current.lastTs = 0;
      autoScrollRef.current.rafId = window.requestAnimationFrame(step);
      window.addEventListener('pointermove', onGlobalPointerMove);
      window.addEventListener('pointerdown', onGlobalPointerDown, true);
      return () => {
        unregisterDismiss();
        window.removeEventListener('pointermove', onGlobalPointerMove);
        window.removeEventListener('pointerdown', onGlobalPointerDown, true);
        if (autoScrollRef.current.rafId !== null) {
          window.cancelAnimationFrame(autoScrollRef.current.rafId);
          autoScrollRef.current.rafId = null;
        }
      };
    },
    [stageRef, stopAutoScroll],
  );

  // Ctrl + Wheel GPU composite preview zoom -> single high-res commit on settle, plus edge wheel turning
  useEffect(() => {
    const el = stageRef.current;
    if (!el || !isDocReady) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) userScrollRef.current = progress.reserve();
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * 0.0018);
        const clampedFactor = Math.min(1.35, Math.max(0.74, factor));
        const zp = zoomPreviewRef.current;
        const curBase = zp.active ? zp.baseZoom : latestRef.current.zoom;
        const prevTarget = zp.active ? zp.targetZoom : curBase;
        const nextTarget = clampPdfZoom(prevTarget * clampedFactor);
        if (!zp.active) {
          zp.active = true;
          zp.baseZoom = curBase;
          zp.anchor = { clientX: e.clientX, clientY: e.clientY };
        }
        zp.targetZoom = nextTarget;

        const canvas = zoomCanvasRef.current;
        if (canvas) {
          const stageRect = el.getBoundingClientRect();
          const originX = Math.max(
            0,
            el.scrollLeft + (zp.anchor.clientX - stageRect.left) - stagePadPx,
          );
          const originY = Math.max(
            0,
            el.scrollTop + (zp.anchor.clientY - stageRect.top) - stagePadPx,
          );
          const ratio = nextTarget / Math.max(0.01, zp.baseZoom);
          canvas.style.willChange = 'transform';
          canvas.style.transformOrigin = `${originX}px ${originY}px`;
          canvas.style.transform = `scale(${ratio.toFixed(4)})`;
        }

        if (zp.timer !== null) {
          window.clearTimeout(zp.timer);
        }
        const action = progress.reserve();
        zp.timer = window.setTimeout(() => {
          const committedTarget = zp.targetZoom;
          const committedAnchor = zp.anchor;
          const didChange = Math.abs(committedTarget - latestRef.current.zoom) >= 0.001;
          clearZoomPreview();
          if (didChange) {
            applyZoom(committedTarget, committedAnchor, 'custom', action);
          }
        }, 120);
        return;
      }
      const curLayout = latestRef.current.layout;
      if (curLayout !== 'single' && curLayout !== 'spread') return;
      if (Math.abs(e.deltaY) < 4 || Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
      const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
      const atTop = el.scrollTop <= 2;
      if (e.deltaY > 0 && atBottom) {
        e.preventDefault();
        const now = Date.now();
        if (now - wheelPageTurnCooldownRef.current >= 260) {
          wheelPageTurnCooldownRef.current = now;
          stepPageRef.current(1);
        }
      } else if (e.deltaY < 0 && atTop) {
        e.preventDefault();
        const now = Date.now();
        if (now - wheelPageTurnCooldownRef.current >= 260) {
          wheelPageTurnCooldownRef.current = now;
          stepPageRef.current(-1);
        }
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [
    isDocReady,
    stagePadPx,
    stageRef,
    zoomCanvasRef,
    zoomPreviewRef,
    latestRef,
    userScrollRef,
    wheelPageTurnCooldownRef,
    stepPageRef,
    progress,
    applyZoom,
    clearZoomPreview,
  ]);

  function handleStagePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    const el = stageRef.current;
    if (!el) return;
    if (e.target === el || e.pointerType === 'touch') userScrollRef.current = progress.reserve();
    if (e.button === 3) {
      e.preventDefault();
      goBack();
      return;
    }
    if (e.button === 4) {
      e.preventDefault();
      goForward();
      return;
    }
    const isMiddle = e.button === 1;
    const isPrimaryHand = e.button === 0 && (effectiveHandMode || spaceHeldRef.current);
    if (!isMiddle && !isPrimaryHand) return;
    if (panDragRef.current.active && panDragRef.current.pointerId !== e.pointerId) return;
    if (isMiddle && autoScrollRef.current.active) {
      e.preventDefault();
      stopAutoScroll();
      return;
    }
    if (spaceHeldRef.current && !spaceHandActive) {
      if (spaceHoldTimerRef.current !== null) {
        window.clearTimeout(spaceHoldTimerRef.current);
        spaceHoldTimerRef.current = null;
      }
      setSpaceHandActive(true);
    }

    e.preventDefault();
    panDragRef.current = {
      active: true,
      isMiddle,
      moved: false,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startScrollLeft: el.scrollLeft,
      startScrollTop: el.scrollTop,
    };
    setIsDraggingPan(true);
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // jsdom does not implement pointer capture
    }
  }

  function handleStagePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const el = stageRef.current;
    if (e.buttons && (e.target === el || e.pointerType === 'touch')) userScrollRef.current = progress.reserve();
    if (readingGuideOpen && el && Number.isFinite(e.clientY)) {
      const rect = el.getBoundingClientRect();
      const nextY = Math.max(0, Math.min(rect.height || 640, e.clientY - rect.top));
      readingGuideYRef.current = nextY;
      const guideEl = readingGuideOverlayRef.current;
      if (guideEl) {
        guideEl.style.setProperty('--ov-guide-y', `${Math.round(nextY)}px`);
        guideEl.setAttribute('data-center-y', String(Math.round(nextY)));
      }
    }
    const drag = panDragRef.current;
    if (!drag.active || !el || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (Math.abs(dx) > 5 || Math.abs(dy) > 5) {
      drag.moved = true;
    }
    if (spaceHeldRef.current && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) {
      spaceDraggedRef.current = true;
    }
    el.scrollLeft = drag.startScrollLeft - dx;
    userScrollRef.current = progress.reserve();
    el.scrollTop = drag.startScrollTop - dy;
  }

  function endStagePan(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = panDragRef.current;
    if (!drag.active || drag.pointerId !== e.pointerId) return;
    panDragRef.current.active = false;
    setIsDraggingPan(false);
    try {
      stageRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if not captured
    }
    // Middle-click without dragging toggles smooth auto-scroll anchored at the click point (PDF-02).
    if (drag.isMiddle && !drag.moved && e.type === 'pointerup') {
      autoScrollRef.current = {
        active: true,
        anchorX: drag.startX,
        anchorY: drag.startY,
        curX: drag.startX,
        curY: drag.startY,
        rafId: null,
        lastTs: 0,
      };
      setAutoScrollAnchor({ x: drag.startX, y: drag.startY });
    }
  }

  const handleSelectionContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, pageIndex: number) => {
      const sel = window.getSelection();
      const owner = e.currentTarget.closest<HTMLElement>('[data-pdf-reading-surface]');
      if (owner && [sel?.anchorNode, sel?.focusNode].some(node => node && !owner.contains(node))) return;
      const extracted = extractPdfSelectionText(sel, owner ?? e.currentTarget);
      const selected = (extracted ?? sel?.toString() ?? '').trim();
      if (!selected) return;
      e.preventDefault();
      e.stopPropagation();
      setSelectionMenu({
        x: e.clientX,
        y: e.clientY,
        text: selected,
        pageIndex,
        anchor: pdfSelectionAnchor(sel, owner ?? e.currentTarget, pageIndex),
      });
    },
    [setSelectionMenu],
  );

  const handleStageCopy = useCallback((e: ReactClipboardEvent<HTMLDivElement>) => {
    const sel = window.getSelection();
    const extracted = extractPdfSelectionText(sel, e.currentTarget);
    if (extracted !== null && e.clipboardData) {
      e.preventDefault();
      e.clipboardData.setData('text/plain', extracted);
    }
  }, []);

  function handleStageScroll() {
    const el = stageRef.current;
    if (!el) return;
    const action = userScrollRef.current;
    userScrollRef.current = 0;
    const now = performance.now();
    lastScrollTsRef.current = now;
    recordPdfScrollSample(scrollMotionRef.current, el.scrollTop, now);
    if (selectionMenu) setSelectionMenu(null);
    if (linkPeek) {
      dismissLinkPeek();
    }

    const flushViewportBox = () => {
      scrollRafRef.current = null;
      const curEl = stageRef.current;
      if (!curEl) return;
      setViewportBox((prev) =>
        prev.scrollLeft === curEl.scrollLeft && prev.scrollTop === curEl.scrollTop
          ? prev
          : { ...prev, scrollLeft: curEl.scrollLeft, scrollTop: curEl.scrollTop },
      );
    };
    if (typeof window.requestAnimationFrame === 'function') {
      if (scrollRafRef.current === null) {
        scrollRafRef.current = window.requestAnimationFrame(flushViewportBox);
      }
    } else {
      flushViewportBox();
    }

    const atBottom =
      el.scrollHeight > el.clientHeight && el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
    const recentJump = programmaticJumpRef.current;
    if (recentJump && Date.now() - recentJump.ts < 250) {
      if (
        Math.abs(el.scrollTop - recentJump.scrollTop) < 4 ||
        atBottom ||
        (el.scrollTop === 0 && recentJump.scrollTop === 0)
      ) {
        if (recentJump.pageIndex !== currentPage) setCurrentPage(recentJump.pageIndex);
        return;
      }
    }
    programmaticJumpRef.current = null;
    if (action) progress.accept(action);
    if (!isContinuousLayout || continuousRowLayout.rowOffsets.length === 0) return;

    if (atBottom) {
      const lastRow = continuousRowLayout.rows[continuousRowLayout.rows.length - 1];
      const lastFirstPage = lastRow?.[0] ?? 0;
      if (lastFirstPage !== currentPage) setCurrentPage(lastFirstPage);
      return;
    }

    const probeY = Math.max(
      0,
      el.scrollTop - stagePadPx + (el.clientHeight || viewportBox.height) * 0.35,
    );
    const foundRow = findRowAtOffset(continuousRowLayout.rowOffsets, probeY);
    const firstPageInRow = continuousRowLayout.rows[foundRow]?.[0] ?? 0;
    if (firstPageInRow !== currentPage) setCurrentPage(firstPageInRow);
  }

  function handleStageDoubleClick(e: ReactMouseEvent<HTMLDivElement>) {
    if (!isDocReady) return;
    const targetEl = e.target instanceof HTMLElement ? e.target : null;
    if (targetEl?.closest('button, a, input, select, textarea')) return;
    if (!effectiveHandMode) {
      if (targetEl?.closest('[data-pdf-span="1"], .ov-pdf-text-layer')) return;
      const sel = window.getSelection()?.toString();
      if (sel && sel.trim().length > 0) return;
    }
    const fitW = computeFitZoom('fit_width') ?? 1.0;
    if (latestRef.current.zoom > fitW * 1.15) {
      applyZoom(fitW, undefined, 'fit_width');
    } else {
      const targetZoom = clampPdfZoom(Math.max(2.0, Number((fitW * 1.5).toFixed(2))));
      applyZoom(targetZoom, { clientX: e.clientX, clientY: e.clientY }, 'custom');
    }
  }

  return {
    startAutoScrollLoop,
    handleStagePointerDown,
    handleStagePointerMove,
    endStagePan,
    handleSelectionContextMenu,
    handleStageCopy,
    handleStageScroll,
    handleStageDoubleClick,
  };
}
