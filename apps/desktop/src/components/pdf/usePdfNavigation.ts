import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { PdfLinkPeekState } from './PdfLinkPeekCard';
import {
  transformRectForRotation,
  type PdfRotation,
  type ViewportBox,
} from './pdfGeometry';
import { findSpreadRowIndex } from './pdfReadingHelpers';
import { engineClient } from '../../services/engineClient';
import type { PdfContentBox, PdfDocumentInfo } from '../../types/pdf';

const PAGE_GAP_PX = 16;
const STAGE_PAD_PX = 20;
const MAX_NAV_HISTORY = 50;

export interface NavHistorySpot {
  pageIndex: number;
  normY: number;
  alignTop?: boolean;
  alreadyRotated?: boolean;
}

export interface PdfPageDisplayBox {
  fullW: number;
  fullH: number;
  outerW: number;
  outerH: number;
  trimBox: PdfContentBox | null;
  rotatedTrim: PdfContentBox | null;
}

export interface PdfContinuousRowLayout {
  rows: number[][];
  rowOffsets: number[];
  rowHeights: number[];
  rowWidths: number[];
  pageToRow: number[];
  totalHeight: number;
  maxWidth: number;
}

export interface UsePdfNavigationParams {
  onNavigate: (action?: number) => boolean;
  docId: number;
  stageRef: RefObject<HTMLDivElement | null>;
  info: PdfDocumentInfo | null;
  setCurrentPage: Dispatch<SetStateAction<number>>;
  currentPageRef: MutableRefObject<number>;
  rotation: PdfRotation;
  isContinuousLayout: boolean;
  isSpreadLayout: boolean;
  spreadRows: number[][];
  continuousRowLayout: PdfContinuousRowLayout;
  getPageDisplayBox: (pageIndex: number) => PdfPageDisplayBox;
  viewportBox: ViewportBox;
  setViewportBox: Dispatch<SetStateAction<ViewportBox>>;
}

export function usePdfNavigation({
  onNavigate,
  docId,
  stageRef,
  info,
  setCurrentPage,
  currentPageRef,
  rotation,
  isContinuousLayout,
  isSpreadLayout,
  spreadRows,
  continuousRowLayout,
  getPageDisplayBox,
  viewportBox,
  setViewportBox,
}: UsePdfNavigationParams) {
  const [navHistory, setNavHistory] = useState<{
    entries: NavHistorySpot[];
    cursor: number;
  }>({ entries: [], cursor: -1 });
  const [landingFlash, setLandingFlash] = useState<{ pageIndex: number; normY: number } | null>(
    null,
  );
  const [linkPeek, setLinkPeek] = useState<PdfLinkPeekState | null>(null);

  const viewportBoxRef = useRef<ViewportBox>(viewportBox);
  viewportBoxRef.current = viewportBox;

  const captureSpotRef = useRef<() => NavHistorySpot>(() => ({ pageIndex: 0, normY: 0 }));
  const programmaticJumpRef = useRef<{ pageIndex: number; scrollTop: number; ts: number } | null>(
    null,
  );
  const stepPageRef = useRef<(direction: -1 | 1) => void>(() => {});
  const landingFlashTimerRef = useRef<number | null>(null);
  const peekOpenTimerRef = useRef<number | null>(null);
  const peekCloseTimerRef = useRef<number | null>(null);

  const clearPeekTimers = useCallback(() => {
    if (peekOpenTimerRef.current !== null) {
      window.clearTimeout(peekOpenTimerRef.current);
      peekOpenTimerRef.current = null;
    }
    if (peekCloseTimerRef.current !== null) {
      window.clearTimeout(peekCloseTimerRef.current);
      peekCloseTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (landingFlashTimerRef.current !== null) {
        window.clearTimeout(landingFlashTimerRef.current);
      }
      if (peekOpenTimerRef.current !== null) {
        window.clearTimeout(peekOpenTimerRef.current);
      }
      if (peekCloseTimerRef.current !== null) {
        window.clearTimeout(peekCloseTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setNavHistory({ entries: [], cursor: -1 });
    setLandingFlash(null);
    setLinkPeek(null);
    clearPeekTimers();
  }, [docId, clearPeekTimers]);

  const triggerLandingFlash = useCallback((pageIndex: number, normY: number) => {
    setLandingFlash({ pageIndex, normY });
    if (landingFlashTimerRef.current !== null) {
      window.clearTimeout(landingFlashTimerRef.current);
    }
    landingFlashTimerRef.current = window.setTimeout(() => {
      setLandingFlash(null);
      landingFlashTimerRef.current = null;
    }, 1300);
  }, []);

  const jumpToPageDirect = useCallback(
    (
      targetPage: number,
      targetNormY?: number,
      opts?: { alignTop?: boolean; targetNormX?: number; alreadyRotated?: boolean },
      action?: number,
    ): number => {
      if (!info || info.page_count === 0) return 0;
      const clamped = Math.max(0, Math.min(targetPage, info.page_count - 1));
      if ((currentPageRef.current !== clamped || targetNormY !== undefined) && !onNavigate(action)) return 0;
      setCurrentPage(clamped);
      let nextTop = 0;
      const el = stageRef.current;
      const vh = el?.clientHeight || viewportBoxRef.current.height;
      const { fullW, fullH, rotatedTrim } = getPageDisplayBox(clamped);

      let effNormY: number | undefined = targetNormY;
      let effNormX: number | undefined = opts?.targetNormX;
      if (targetNormY !== undefined && !opts?.alreadyRotated && rotation !== 0) {
        const pt = transformRectForRotation(
          { x: opts?.targetNormX ?? 0.5, y: targetNormY, w: 0, h: 0 },
          rotation,
        );
        effNormY = Math.max(0, Math.min(1, pt.y));
        if (opts?.targetNormX !== undefined || rotation === 90 || rotation === 270) {
          effNormX = Math.max(0, Math.min(1, pt.x));
        }
      }

      if (isContinuousLayout) {
        const rowIdx = continuousRowLayout.pageToRow[clamped] ?? 0;
        const rowY = continuousRowLayout.rowOffsets[rowIdx] ?? 0;
        if (effNormY !== undefined) {
          const relY = rotatedTrim ? (effNormY - rotatedTrim.y) * fullH : effNormY * fullH;
          nextTop = opts?.alignTop
            ? Math.max(0, STAGE_PAD_PX + rowY + relY)
            : Math.max(0, STAGE_PAD_PX + rowY + relY - Math.round(vh * 0.42));
        } else {
          nextTop = Math.max(0, STAGE_PAD_PX + rowY - PAGE_GAP_PX);
        }
        programmaticJumpRef.current = { pageIndex: clamped, scrollTop: nextTop, ts: Date.now() };
        if (el) {
          el.scrollTop = nextTop;
        }
        setViewportBox((prev) => ({ ...prev, scrollTop: nextTop }));
      } else {
        if (effNormY !== undefined) {
          const relY = rotatedTrim ? (effNormY - rotatedTrim.y) * fullH : effNormY * fullH;
          nextTop = opts?.alignTop
            ? Math.max(0, STAGE_PAD_PX + relY)
            : Math.max(0, STAGE_PAD_PX + relY - Math.round(vh * 0.42));
        } else {
          nextTop = 0;
        }
        if (el) {
          el.scrollTop = nextTop;
        }
        setViewportBox((prev) => ({ ...prev, scrollTop: nextTop }));
      }

      if (el && effNormX !== undefined && el.scrollWidth > el.clientWidth) {
        const relX = rotatedTrim
          ? (effNormX - rotatedTrim.x) * fullW
          : effNormX * fullW;
        const nextLeft = Math.max(0, STAGE_PAD_PX + relX - Math.round(el.clientWidth * 0.42));
        el.scrollLeft = nextLeft;
        setViewportBox((prev) => ({ ...prev, scrollLeft: el.scrollLeft }));
      }
      return nextTop;
    },
    [
      info,
      onNavigate,
      currentPageRef,
      stageRef,
      setCurrentPage,
      isContinuousLayout,
      rotation,
      continuousRowLayout.pageToRow,
      continuousRowLayout.rowOffsets,
      getPageDisplayBox,
      setViewportBox,
    ],
  );

  const captureCurrentSpot = useCallback((): NavHistorySpot => {
    const pIdx = currentPageRef.current;
    const scrollTop = stageRef.current?.scrollTop ?? viewportBoxRef.current.scrollTop;
    if (isContinuousLayout && continuousRowLayout.rowOffsets.length > 0) {
      const rowIdx = continuousRowLayout.pageToRow[pIdx] ?? 0;
      const rowY = continuousRowLayout.rowOffsets[rowIdx] ?? 0;
      const rowH = Math.max(1, continuousRowLayout.rowHeights[rowIdx] ?? 1);
      const normY = Math.max(0, Math.min(1, (scrollTop - STAGE_PAD_PX - rowY) / rowH));
      return { pageIndex: pIdx, normY, alignTop: true, alreadyRotated: true };
    }
    const { outerH } = getPageDisplayBox(pIdx);
    const normY = Math.max(0, Math.min(1, (scrollTop - STAGE_PAD_PX) / Math.max(1, outerH)));
    return { pageIndex: pIdx, normY, alignTop: true, alreadyRotated: true };
  }, [
    currentPageRef,
    stageRef,
    isContinuousLayout,
    continuousRowLayout.pageToRow,
    continuousRowLayout.rowOffsets,
    continuousRowLayout.rowHeights,
    getPageDisplayBox,
  ]);
  captureSpotRef.current = captureCurrentSpot;

  /** Jumps to target page (and optional normalized Y/X center) while recording zoom-independent Back/Forward history. */
  const navigateWithHistory = useCallback(
    (
      targetPage: number,
      targetNormY?: number | null,
      flashLanding = false,
      targetNormX?: number | null,
      alreadyRotated = false,
      action?: number,
    ) => {
      if (!info || info.page_count === 0) return;
      const clamped = Math.max(0, Math.min(targetPage, info.page_count - 1));
      const normY =
        typeof targetNormY === 'number' && Number.isFinite(targetNormY)
          ? Math.max(0, Math.min(1, targetNormY))
          : undefined;
      const normX =
        typeof targetNormX === 'number' && Number.isFinite(targetNormX)
          ? Math.max(0, Math.min(1, targetNormX))
          : undefined;
      const curSpot = captureCurrentSpot();
      jumpToPageDirect(
        clamped,
        normY,
        normX !== undefined || alreadyRotated
          ? { ...(normX !== undefined ? { targetNormX: normX } : {}), alreadyRotated }
          : undefined,
        action,
      );
      if (flashLanding && normY !== undefined) {
        triggerLandingFlash(clamped, normY);
      }
      const destSpot: NavHistorySpot = {
        pageIndex: clamped,
        normY: normY ?? 0,
        alignTop: normY === undefined,
        alreadyRotated,
      };

      if (
        curSpot.pageIndex === destSpot.pageIndex &&
        Math.abs(curSpot.normY - destSpot.normY) < 0.03
      ) {
        return;
      }

      setNavHistory((prev) => {
        const base = prev.cursor >= 0 ? prev.entries.slice(0, prev.cursor + 1) : [];
        const nextEntries = [...base];
        const last = nextEntries[nextEntries.length - 1];
        if (
          !last ||
          last.pageIndex !== curSpot.pageIndex ||
          Math.abs(last.normY - curSpot.normY) >= 0.03
        ) {
          nextEntries.push(curSpot);
        }
        nextEntries.push(destSpot);
        const trimmed =
          nextEntries.length > MAX_NAV_HISTORY
            ? nextEntries.slice(nextEntries.length - MAX_NAV_HISTORY)
            : nextEntries;
        return { entries: trimmed, cursor: trimmed.length - 1 };
      });
    },
    [info, captureCurrentSpot, jumpToPageDirect, triggerLandingFlash],
  );

  const canGoBack = navHistory.cursor > 0;
  const canGoForward =
    navHistory.cursor >= 0 && navHistory.cursor + 1 < navHistory.entries.length;

  const goBack = useCallback(() => {
    if (navHistory.cursor <= 0) return;
    const nextCursor = navHistory.cursor - 1;
    const spot = navHistory.entries[nextCursor];
    if (!spot) return;
    setNavHistory((prev) => ({ ...prev, cursor: nextCursor }));
    jumpToPageDirect(spot.pageIndex, spot.normY > 0.005 ? spot.normY : undefined, {
      alignTop: spot.alignTop ?? true,
      alreadyRotated: spot.alreadyRotated ?? true,
    });
  }, [navHistory, jumpToPageDirect]);

  const goForward = useCallback(() => {
    if (navHistory.cursor < 0 || navHistory.cursor + 1 >= navHistory.entries.length) return;
    const nextCursor = navHistory.cursor + 1;
    const spot = navHistory.entries[nextCursor];
    if (!spot) return;
    setNavHistory((prev) => ({ ...prev, cursor: nextCursor }));
    jumpToPageDirect(spot.pageIndex, spot.normY > 0.005 ? spot.normY : undefined, {
      alignTop: spot.alignTop ?? true,
      alreadyRotated: spot.alreadyRotated ?? true,
    });
  }, [navHistory, jumpToPageDirect]);

  const stepPage = useCallback(
    (direction: -1 | 1) => {
      if (!info || info.page_count === 0) return;
      const curPage = currentPageRef.current;
      if (isSpreadLayout && spreadRows.length > 0) {
        const curRow = findSpreadRowIndex(spreadRows, curPage);
        const nextRow = Math.max(0, Math.min(spreadRows.length - 1, curRow + direction));
        const nextFirstPage = spreadRows[nextRow]?.[0] ?? 0;
        jumpToPageDirect(nextFirstPage);
        return;
      }
      jumpToPageDirect(curPage + direction);
    },
    [info, isSpreadLayout, spreadRows, currentPageRef, jumpToPageDirect],
  );
  stepPageRef.current = stepPage;

  const scrollOrStepPaged = useCallback(
    (direction: -1 | 1) => {
      const el = stageRef.current;
      if (el && el.scrollHeight > el.clientHeight + 4) {
        const stepPx = Math.max(200, Math.round(el.clientHeight * 0.85));
        if (direction > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 4) {
          onNavigate();
          el.scrollTop = Math.min(el.scrollHeight - el.clientHeight, el.scrollTop + stepPx);
          return;
        }
        if (direction < 0 && el.scrollTop > 4) {
          onNavigate();
          el.scrollTop = Math.max(0, el.scrollTop - stepPx);
          return;
        }
      }
      stepPage(direction);
    },
    [stageRef, stepPage, onNavigate],
  );

  const dismissLinkPeek = useCallback(() => {
    clearPeekTimers();
    setLinkPeek(null);
  }, [clearPeekTimers]);

  const handleInternalLinkClick = useCallback(
    (destPage: number, normY?: number | null) => {
      navigateWithHistory(destPage, normY, true);
    },
    [navigateWithHistory],
  );

  const handleExternalLinkClick = useCallback((uri: string) => {
    void engineClient.openExternalUrl(uri);
  }, []);

  const handleInternalLinkHover = useCallback(
    (
      targetPage: number,
      targetY: number | null,
      clientX: number,
      clientY: number,
      linkLabel?: string | null,
    ) => {
      if (peekCloseTimerRef.current !== null) {
        window.clearTimeout(peekCloseTimerRef.current);
        peekCloseTimerRef.current = null;
      }
      if (peekOpenTimerRef.current !== null) {
        window.clearTimeout(peekOpenTimerRef.current);
      }
      peekOpenTimerRef.current = window.setTimeout(() => {
        peekOpenTimerRef.current = null;
        setLinkPeek({ targetPage, targetY, clientX, clientY, linkLabel: linkLabel ?? null });
      }, 240);
    },
    [],
  );

  const handleInternalLinkLeave = useCallback(() => {
    if (peekOpenTimerRef.current !== null) {
      window.clearTimeout(peekOpenTimerRef.current);
      peekOpenTimerRef.current = null;
    }
    if (peekCloseTimerRef.current !== null) {
      window.clearTimeout(peekCloseTimerRef.current);
    }
    peekCloseTimerRef.current = window.setTimeout(() => {
      peekCloseTimerRef.current = null;
      setLinkPeek(null);
    }, 140);
  }, []);

  const handlePeekCardEnter = useCallback(() => {
    if (peekCloseTimerRef.current !== null) {
      window.clearTimeout(peekCloseTimerRef.current);
      peekCloseTimerRef.current = null;
    }
  }, []);

  const handlePeekCardLeave = useCallback(() => {
    clearPeekTimers();
    setLinkPeek(null);
  }, [clearPeekTimers]);

  return {
    canGoBack,
    canGoForward,
    landingFlash,
    linkPeek,
    captureSpotRef,
    programmaticJumpRef,
    stepPageRef,
    jumpToPageDirect,
    navigateWithHistory,
    goBack,
    goForward,
    stepPage,
    scrollOrStepPaged,
    dismissLinkPeek,
    handleInternalLinkClick,
    handleExternalLinkClick,
    handleInternalLinkHover,
    handleInternalLinkLeave,
    handlePeekCardEnter,
    handlePeekCardLeave,
  };
}
