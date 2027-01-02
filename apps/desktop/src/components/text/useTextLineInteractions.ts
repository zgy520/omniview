import {
  useCallback,
  useEffect,
  useLayoutEffect,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import { useCtrlWheelZoom } from '../../hooks/useCtrlWheelZoom';
import { engineClient } from '../../services/engineClient';
import type { TextLineSlice, TextViewMode } from '../../types/engine';
import type { LogFixedPrefix } from '../../types/text';
import type { ReadingProgress } from '../../utils/readingProgress';
import { emitZoomFeedback } from '../../utils/viewportFitRegistry';
import { readFixedLogCopy } from './utils/logFixedPrefix';
import { advanceWrapSubline, mapRowToScrollTop, mapScrollTopToRow, type RafCoalescer } from './utils/scrollModel';
import { readSourceSelection, type SourceSelection } from './utils/textSelectionStats';

export interface TextContextMenuState {
  x: number;
  y: number;
  selectedText: string;
  selection?: SourceSelection | null;
  line: TextLineSlice;
}

export interface TextExpandedLineEntry {
  text: string;
  truncated: boolean;
  nextColStart: number;
  capped?: boolean;
  clippedStart?: boolean;
  byteOffset?: number;
  highlightRange?: [number, number] | null;
  fromSearchReveal?: boolean;
}

export interface TextWheelState {
  activeRowCount: number;
  visibleRows: number;
  activeStartRow: number;
  maxStartLine: number;
  maxScrollTop: number;
  lineHeight: number;
  isFilterActive: boolean;
  filteredViewportStart: number | null;
  tailEnabled: boolean;
  newestFirst: boolean;
  wrap: boolean;
  viewportHeight: number;
  firstRenderedLineNumber: number | null;
  wrapSublineOffsetPx: number;
}

export interface UseTextLineInteractionsOptions {
  docId: number;
  defaultFontSize: number;
  maxCols: number;
  viewMode: TextViewMode;
  recordView: boolean;
  hasInfo: boolean;
  lines: TextLineSlice[];
  wrap: boolean;
  fontSize: number;
  viewportHeight: number;
  reverseWindow: boolean;
  activeRowCount: number;
  visibleRows: number;
  activeStartRow: number;
  startLine: number;
  maxScrollTop: number;
  maxStartLine: number;
  filterStartIndex: number;
  isFilterActive: boolean;
  hasLogWindow: boolean;
  tailEnabled: boolean;
  foldAllStacks: boolean;
  logToolbar: boolean;
  logFixedPrefixMode: LogFixedPrefix['mode'];
  switchingEncoding: boolean;
  hasDiffTarget: boolean;
  progress: ReadingProgress;
  scrollRef: RefObject<HTMLDivElement | null>;
  initializedRef: MutableRefObject<boolean>;
  needsScrollSyncRef: MutableRefObject<boolean>;
  activeDocIdRef: MutableRefObject<number>;
  sourceContentIdentityRef: MutableRefObject<string>;
  expandedLinesRef: MutableRefObject<Record<number, TextExpandedLineEntry>>;
  wheelStateRef: MutableRefObject<TextWheelState>;
  wheelPixelAccumRef: MutableRefObject<number>;
  smallWrapOverflowRef: MutableRefObject<boolean>;
  wrapEnterFromBelowRef: MutableRefObject<number | null>;
  pendingRestoreLineRef: MutableRefObject<number | null>;
  scrollCommitRef: MutableRefObject<(scrollTop: number) => void>;
  scrollCoalescerRef: MutableRefObject<RafCoalescer<number> | null>;
  dragHintTimerRef: MutableRefObject<number | null>;
  scrollbarPointerDownRef: MutableRefObject<boolean>;
  lastScrollTopRef: MutableRefObject<number>;
  observedScrollTopRef: MutableRefObject<number>;
  applyProgramScrollTop: (el: HTMLElement, top: number) => void;
  setViewportHeight: Dispatch<SetStateAction<number>>;
  setViewportWidth: Dispatch<SetStateAction<number>>;
  setWrapSubline: Dispatch<SetStateAction<{ row: number; offsetPx: number } | null>>;
  setStartLine: Dispatch<SetStateAction<number>>;
  setCsvStart: (row: number) => void;
  setFilterStartIndex: Dispatch<SetStateAction<number>>;
  setTailPaused: Dispatch<SetStateAction<boolean>>;
  setDragTargetLine: Dispatch<SetStateAction<number | null>>;
  setExpandedLines: Dispatch<SetStateAction<Record<number, TextExpandedLineEntry>>>;
  setCollapsedStackHeads: Dispatch<SetStateAction<Set<number>>>;
  setExpandedStackHeads: Dispatch<SetStateAction<Set<number>>>;
  setContextMenu: Dispatch<SetStateAction<TextContextMenuState | null>>;
  adjustFontSize: (step: -1 | 1) => number;
}

export function useTextLineInteractions({
  docId,
  defaultFontSize,
  maxCols,
  viewMode,
  recordView,
  hasInfo,
  lines,
  wrap,
  fontSize,
  viewportHeight,
  reverseWindow,
  activeRowCount,
  visibleRows,
  activeStartRow,
  startLine,
  maxScrollTop,
  maxStartLine,
  filterStartIndex,
  isFilterActive,
  hasLogWindow,
  tailEnabled,
  foldAllStacks,
  logToolbar,
  logFixedPrefixMode,
  switchingEncoding,
  hasDiffTarget,
  progress,
  scrollRef,
  initializedRef,
  needsScrollSyncRef,
  activeDocIdRef,
  sourceContentIdentityRef,
  expandedLinesRef,
  wheelStateRef,
  wheelPixelAccumRef,
  smallWrapOverflowRef,
  wrapEnterFromBelowRef,
  pendingRestoreLineRef,
  scrollCommitRef,
  scrollCoalescerRef,
  dragHintTimerRef,
  scrollbarPointerDownRef,
  lastScrollTopRef,
  observedScrollTopRef,
  applyProgramScrollTop,
  setViewportHeight,
  setViewportWidth,
  setWrapSubline,
  setStartLine,
  setCsvStart,
  setFilterStartIndex,
  setTailPaused,
  setDragTargetLine,
  setExpandedLines,
  setCollapsedStackHeads,
  setExpandedStackHeads,
  setContextMenu,
  adjustFontSize,
}: UseTextLineInteractionsOptions) {
  const openLineMenu = useCallback((payload: TextContextMenuState) => {
    const original = logToolbar && logFixedPrefixMode !== 'off' && scrollRef.current
      ? readFixedLogCopy(scrollRef.current) : null;
    setContextMenu({
      ...payload,
      selectedText: original && payload.selectedText ? original : payload.selectedText,
      selection: payload.selectedText && scrollRef.current ? readSourceSelection(scrollRef.current) : null,
    });
  }, [logToolbar, logFixedPrefixMode, scrollRef, setContextMenu]);

  const handleLogWheelZoom = useCallback((step: -1 | 1) => {
    const next = adjustFontSize(step);
    emitZoomFeedback(`${Math.round((next / defaultFontSize) * 100)}%`);
  }, [adjustFontSize, defaultFontSize]);

  // Like Markdown, consume only Ctrl+vertical wheel on the current document
  // viewport. The ordinary virtual-scroll listener remains unchanged.
  useCtrlWheelZoom(scrollRef, logToolbar ? handleLogWheelZoom : undefined,
    [docId, logToolbar, handleLogWheelZoom, switchingEncoding, hasDiffTarget]);

  const scrollByLines = useCallback(
    (deltaLines: number, boundaryJump = false) => {
      if (deltaLines === 0) return;
      const ws = wheelStateRef.current;
      // LOG-23 slice 1: a wrap row taller than the viewport is walked in
      // sub-line steps (one lineHeight per logical line) before the start
      // row advances, so its middle screens are reachable. The start row
      // (and therefore the LOG-11 anchor) does not move while offsetting.
      // Ctrl+Home/End (explicit boundaryJump) must leave the row immediately.
      const rowWindowReady = ws.isFilterActive
        ? ws.filteredViewportStart === ws.activeStartRow
        : ws.firstRenderedLineNumber === ws.activeStartRow;
      const wrapTallReady = ws.wrap && !recordView && rowWindowReady;
      const firstRowEl = wrapTallReady && ws.firstRenderedLineNumber !== null
        ? scrollRef.current?.querySelector<HTMLElement>(
            `[data-testid="log-line-${ws.firstRenderedLineNumber}"]`,
          )
        : null;
      const rowHeightPx = firstRowEl?.offsetHeight ?? 0;
      const tallRowActive =
        wrapTallReady && (rowHeightPx > ws.viewportHeight || ws.wrapSublineOffsetPx > 0);
      if (tallRowActive && ws.activeRowCount <= ws.visibleRows) {
        smallWrapOverflowRef.current = true;
      }
      // Small files (rows <= viewport) still need sub-line walking through a
      // tall wrapped row even though normal virtual scrolling is inactive.
      const smallWrapNav = ws.wrap && !recordView && ws.activeRowCount <= ws.visibleRows &&
        (tallRowActive || smallWrapOverflowRef.current);
      if (!tallRowActive && !smallWrapNav &&
          (ws.activeRowCount <= ws.visibleRows || ws.maxStartLine <= 0)) return;
      let clearSubline = false;
      if (tallRowActive && !boundaryJump) {
        const step = advanceWrapSubline({
          offsetPx: ws.wrapSublineOffsetPx,
          deltaPx: deltaLines * ws.lineHeight,
          rowHeightPx,
          viewportHeightPx: ws.viewportHeight,
        });
        if (step.rowDelta === 0) {
          if (ws.tailEnabled && (ws.newestFirst ? deltaLines > 0 : deltaLines < 0)) setTailPaused(true);
          progress.accept();
          setWrapSubline({ row: ws.activeStartRow, offsetPx: step.offsetPx });
          return;
        }
        // Leaving the tall row: fall through with a single-row step so
        // the remainder of a large delta is not applied twice.
        deltaLines = step.rowDelta;
        clearSubline = true;
      } else if (ws.wrap && !recordView && (boundaryJump || ws.wrapSublineOffsetPx > 0)) {
        clearSubline = true;
      }
      if (boundaryJump) wrapEnterFromBelowRef.current = null;
      const maxStartRow = ws.maxStartLine > 0
        ? ws.maxStartLine
        : (ws.wrap && !recordView ? Math.max(0, ws.activeRowCount - 1) : 0);
      const nextRow = Math.max(0, Math.min(maxStartRow, ws.activeStartRow + deltaLines));
      if (ws.tailEnabled && (ws.newestFirst ? deltaLines > 0 : deltaLines < 0)) {
        setTailPaused(true);
      }
      if (nextRow === ws.activeStartRow) {
        // Single tall row (or already at the boundary): keep the current
        // screen instead of snapping back to the row top; boundary jumps
        // still reset to the exact first/last line.
        if (clearSubline && boundaryJump) setWrapSubline(null);
        return;
      }
      if (clearSubline) setWrapSubline(null);
      wrapEnterFromBelowRef.current =
        ws.wrap && !recordView && !boundaryJump && deltaLines < 0 ? nextRow : null;
      progress.accept();
      pendingRestoreLineRef.current = null;
      ws.activeStartRow = nextRow;
      if (recordView) {
        setCsvStart(nextRow);
      } else if (ws.isFilterActive) {
        setFilterStartIndex(nextRow);
      } else {
        setStartLine(nextRow);
      }
      const el = scrollRef.current;
      if (el) {
        applyProgramScrollTop(
          el,
          mapRowToScrollTop(nextRow, ws.maxScrollTop, ws.maxStartLine),
        );
      }
    },
    [
      applyProgramScrollTop,
      pendingRestoreLineRef,
      progress,
      recordView,
      scrollRef,
      setCsvStart,
      setFilterStartIndex,
      setStartLine,
      setTailPaused,
      setWrapSubline,
      smallWrapOverflowRef,
      wheelStateRef,
      wrapEnterFromBelowRef,
    ],
  );

  // Intercept vertical mouse wheel to scroll a predictable fixed number of lines regardless of file compression ratio.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || viewMode === 'markdown') return;
    const onWheel = (e: WheelEvent) => {
      if (
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        e.deltaY === 0 ||
        Math.abs(e.deltaY) <= Math.abs(e.deltaX)
      ) {
        return;
      }
      // Context drawers own their own bounded vertical scroll. Do not
      // interpret their pixel wheel as a jump between filter matches.
      const contextScroll = e.target instanceof Element
        ? e.target.closest<HTMLElement>('[data-context-scroll]') : null;
      if (contextScroll) {
        const atEdge = e.deltaY < 0 ? contextScroll.scrollTop <= 0
          : contextScroll.scrollTop + contextScroll.clientHeight >= contextScroll.scrollHeight - 1;
        if (atEdge) e.preventDefault();
        return;
      }
      const ws = wheelStateRef.current;
      if ((ws.activeRowCount <= ws.visibleRows || ws.maxStartLine <= 0) &&
          !(ws.wrap && !recordView)) {
        return;
      }
      e.preventDefault();

      let deltaLines = 0;
      if (e.deltaMode === 1) {
        deltaLines = Math.trunc(e.deltaY);
      } else if (e.deltaMode === 2) {
        deltaLines = Math.trunc(e.deltaY * ws.visibleRows);
      } else {
        if (wheelPixelAccumRef.current * e.deltaY < 0) {
          wheelPixelAccumRef.current = 0;
        }
        wheelPixelAccumRef.current += e.deltaY;
        const pxPerLine = Math.max(ws.lineHeight, 33);
        deltaLines = Math.trunc(wheelPixelAccumRef.current / pxPerLine);
        wheelPixelAccumRef.current -= deltaLines * pxPerLine;
      }
      scrollByLines(deltaLines);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [recordView, scrollByLines, scrollRef, viewMode, wheelPixelAccumRef, wheelStateRef]);

  // Track container size (including horizontal scrollbar height changes)
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const updateHeight = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
      if (el.clientWidth > 0) setViewportWidth(el.clientWidth);
    };
    updateHeight();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateHeight);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [scrollRef, setViewportHeight, setViewportWidth, viewMode]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (
      !el ||
      viewMode === 'markdown' ||
      viewMode === 'json_tree' ||
      viewMode === 'ignore_rules'
    ) {
      return;
    }
    if (el.clientHeight > 0 && el.clientHeight !== viewportHeight) {
      setViewportHeight(el.clientHeight);
    }
  }, [lines, wrap, fontSize, viewMode, viewportHeight, scrollRef, setViewportHeight]);

  // LOG-23 slice 2: scrollbar drags fire a burst of scroll events; only
  // record the latest position and commit once per animation frame, with
  // a target-line hint while dragging (1px can cover several rows at the
  // 4M virtual cap). Programmatic scrolls are filtered before coalescing.
  scrollCommitRef.current = (scrollTop: number) => {
    if (!hasInfo) return;
    if (activeRowCount <= visibleRows) {
      if (recordView) return;
      if (isFilterActive) setFilterStartIndex(0);
      else setStartLine(0);
      return;
    }
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = scrollTop;
    const nextRow = mapScrollTopToRow(scrollTop, maxScrollTop, maxStartLine);
    if (nextRow !== activeStartRow) progress.accept();
    const newestFirst = isFilterActive && hasLogWindow;
    if (tailEnabled && (newestFirst
      ? scrollTop > prevTop || nextRow > 0
      : scrollTop < prevTop || nextRow + 1 < maxStartLine)) {
      setTailPaused(true);
    }
    if (recordView) {
      if (nextRow !== activeStartRow) setCsvStart(nextRow);
    } else if (isFilterActive) {
      if (nextRow !== filterStartIndex) setFilterStartIndex(nextRow);
    } else if (nextRow !== startLine) {
      pendingRestoreLineRef.current = null;
      setStartLine(nextRow);
    }
    setDragTargetLine(nextRow + 1);
    if (dragHintTimerRef.current !== null) window.clearTimeout(dragHintTimerRef.current);
    if (!scrollbarPointerDownRef.current) {
      dragHintTimerRef.current = window.setTimeout(() => setDragTargetLine(null), 700);
    }
  };

  useEffect(() => {
    const clearDrag = () => {
      if (!scrollbarPointerDownRef.current) return;
      scrollbarPointerDownRef.current = false;
      if (dragHintTimerRef.current !== null) window.clearTimeout(dragHintTimerRef.current);
      dragHintTimerRef.current = window.setTimeout(() => setDragTargetLine(null), 700);
    };
    window.addEventListener('mouseup', clearDrag);
    window.addEventListener('blur', clearDrag);
    return () => {
      window.removeEventListener('mouseup', clearDrag);
      window.removeEventListener('blur', clearDrag);
      scrollCoalescerRef.current?.cancel();
      if (dragHintTimerRef.current !== null) window.clearTimeout(dragHintTimerRef.current);
    };
  }, [dragHintTimerRef, scrollCoalescerRef, scrollbarPointerDownRef, setDragTargetLine]);

  const handleScroll = useCallback(() => {
    if (!initializedRef.current || !hasInfo || needsScrollSyncRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    // When the last visible row is short, the horizontal bar can disappear.
    // Chromium clamps scrollTop before ResizeObserver reports the new height.
    // Never turn that clamp into a user drag against the old denominator.
    if (reverseWindow && el.clientHeight > 0 && el.clientHeight !== viewportHeight) {
      scrollCoalescerRef.current?.cancel();
      setViewportHeight(el.clientHeight);
      return;
    }
    // Native scroll events also fire when only scrollLeft changes. At the
    // virtual-height cap, round-tripping an unchanged Y through pixels
    // can lose the exact source row selected by a search or jump.
    const top = el.scrollTop;
    if (top === observedScrollTopRef.current) return;
    observedScrollTopRef.current = top;
    if (top === lastScrollTopRef.current) {
      // A vertical drag returned to the committed position before the rAF.
      scrollCoalescerRef.current?.cancel();
      return;
    }
    scrollCoalescerRef.current?.push(top);
  }, [
    hasInfo,
    initializedRef,
    needsScrollSyncRef,
    observedScrollTopRef,
    lastScrollTopRef,
    reverseWindow,
    scrollCoalescerRef,
    scrollRef,
    setViewportHeight,
    viewportHeight,
  ]);

  const handleLoadMoreLine = useCallback(
    async (line: TextLineSlice) => {
      const targetDocId = docId;
      const content = sourceContentIdentityRef.current;
      const existing = expandedLinesRef.current[line.line_number];
      const baseText = existing ? existing.text : line.text;
      const colStart = existing ? existing.nextColStart : Array.from(baseText).length;
      try {
        const chunks = await engineClient.textReadLines(targetDocId, [line.line_number], colStart, maxCols);
        if (activeDocIdRef.current !== targetDocId || sourceContentIdentityRef.current !== content) return;
        const nextChunk = chunks.find((c) => c.line_number === line.line_number);
        if (!nextChunk) return;
        const combinedText = baseText + nextChunk.text;
        const nextOffset = colStart + Array.from(nextChunk.text).length;
        setExpandedLines((prev) => ({
          ...prev,
          [line.line_number]: {
            text: combinedText,
            truncated: nextChunk.truncated,
            nextColStart: nextOffset,
            // Empty chunk that still claims truncation = column cap reached.
            capped: nextChunk.text.length === 0 && nextChunk.truncated,
          },
        }));
      } catch {
        // Ignore transient read failures
      }
    },
    [activeDocIdRef, docId, expandedLinesRef, maxCols, setExpandedLines, sourceContentIdentityRef],
  );

  const handleToggleStackHead = useCallback((headLine: number, currentlyCollapsed: boolean) => {
    progress.accept();
    if (foldAllStacks) {
      setExpandedStackHeads((prev) => {
        const next = new Set(prev);
        if (currentlyCollapsed) next.add(headLine);
        else next.delete(headLine);
        return next;
      });
    } else {
      setCollapsedStackHeads((prev) => {
        const next = new Set(prev);
        if (currentlyCollapsed) next.delete(headLine);
        else next.add(headLine);
        return next;
      });
    }
  }, [foldAllStacks, progress, setCollapsedStackHeads, setExpandedStackHeads]);

  return {
    openLineMenu,
    scrollByLines,
    handleScroll,
    handleLoadMoreLine,
    handleToggleStackHead,
  };
}
