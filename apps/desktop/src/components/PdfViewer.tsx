import { appendDocRefToCanvas, excerptSource } from '../services/notesBridge';
import { consumePendingViewerJump, subscribeViewerJump, type ViewerJump } from '../utils/viewerJumpBus';
import { contributeContextMenuItems } from '../utils/contextMenuContributions';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { isPreviewDocId } from '../viewers/ViewerHostModeContext';
import { useTranslation } from 'react-i18next';
import { IconChevronLeft, IconChevronRight } from './Icons';
import { PdfGoToPagePopover } from './pdf/PdfGoToPagePopover';
import { PdfLinkPeekCard } from './pdf/PdfLinkPeekCard';
import { PdfPageSurface, type PdfSurfaceHighlightRect } from './pdf/PdfPageSurface';
import { PdfPasswordGate } from './pdf/PdfPasswordGate';
import { PdfPluginInstallCard } from './pdf/PdfPluginInstallCard';
import { PdfPresentationOverlay } from './pdf/PdfPresentationOverlay';
import { PdfPageOverview } from './pdf/PdfPageOverview';
import { PdfPropertiesModal } from './pdf/PdfPropertiesModal';
import { PdfReadingGuideOverlay } from './pdf/PdfReadingGuideOverlay';
import { PdfSearchBar } from './pdf/PdfSearchBar';
import {
  PdfSelectionContextMenu,
  type PdfSelectionMenuState,
} from './pdf/PdfSelectionContextMenu';
import { PdfSidebarPanel, findActiveOutlineIndex } from './pdf/PdfSidebarPanel';
import { PdfSplitPane } from './pdf/PdfSplitPane';
import { usePdfBookmarks } from './pdf/usePdfBookmarks';
import { addBookmarkCommand, isAddBookmarkShortcut } from '../viewers/bookmarkCapability';
import {
  notifyPrintCapabilityChanged,
  registerPrintCapability,
} from '../viewers/printCapability';
import { subscribeViewerEvents } from '../services/viewerEvents';
import { PdfViewerControls, LAYOUT_BUTTONS } from './pdf/PdfViewerControls';
import {
  PDF_CSS_PT_SCALE,
  canCopyPdfDocument,
  clampPdfZoom,
  computeFullPageRenderScale,
  computeNormalizedViewportCrop,
  computeRegionCopyPlan,
  useDevicePixelRatio,
  getRotatedPageCssSize,
  getRotatedPagePts,
  normalizeRotation,
  parsePngIhdrDimensions,
  PDF_REGION_MAX_DIM,
  PDF_REGION_MAX_PIXELS,
  shouldReuseViewportCrop,
  shouldUseCropRendering,
  stepPdfZoom,
  transformRectForRotation,
  type PageStageBounds,
  type PdfRotation,
  PDF_FAST_SCROLL_SETTLE_MS,
  createPdfScrollMotion,
  isPdfFastScrolling,
  recordPdfScrollSample,
  type PdfScrollRenderHint,
  type ViewportBox,
} from './pdf/pdfGeometry';
import {
  buildSpreadRows,
  extractPdfSelectionText,
  pdfSelectionAnchor,
  findSpreadRowIndex,
  neighborPrefetchPages,
  resolvePdfPaperVisual,
  smartJoinPdfSelection,
  unifySpreadPairContentBoxes,
} from './pdf/pdfReadingHelpers';
import { PDFIUM_PLUGIN_ID, usePdfDocumentActions } from './pdf/usePdfDocumentActions';
import { usePdfNavigation } from './pdf/usePdfNavigation';
import { usePdfSearch } from './pdf/usePdfSearch';
import { buildPdfPageAssetUrl, engineClient, nextEngineRequestId } from '../services/engineClient';
import { notifyBlockedSourceFromResponse } from '../services/externalChangeRegistry';
import { decodePdfSearchProgress, pdfClient } from '../services/pdfClient';
import { isTauriRuntime } from '../services/transport';
import { getViewerState, useAppStore } from '../store/appStore';
import {
  DISMISS_PRIORITY,
  isEditableTargetElement,
  isZoomInShortcut,
  isZoomOutShortcut,
  isZoomResetShortcut,
  registerDismissible,
  isPropertiesShortcut,
  registerDocumentKeyHandler,
} from '../utils/shortcut';
import { registerViewerFlusher } from '../utils/viewerFlush';
import { useReadingProgress } from '../utils/readingProgress';
import { registerViewportFitController } from '../utils/viewportFitRegistry';
import { emitZoomFeedback, registerZoomFitCapability } from '../viewers/zoomFitCapability';
import {
  registerViewerCommandProvider,
  type ViewerPaletteCommand,
} from '../utils/commandRegistry';
import type { AnchorCoordinate, DocOpenResponse } from '../types/core';
import type {
  PdfContentBox,
  PdfDocumentInfo,
  PdfFitMode,
  PdfInteractionMode,
  PdfLayoutMode,
  PdfPaperToneMode,
  PdfRenderCrop,
  PdfSignatureInfo,
  PdfSidebarMode,
  PdfTabViewState,
} from '../types/pdf';

function findRowAtOffset(rowOffsets: number[], y: number): number {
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

const PAGE_GAP_PX = 16;
const STAGE_PAD_PX = 20;
const EMPTY_HIGHLIGHTS: PdfSurfaceHighlightRect[] = [];

interface PdfViewerProps {
  tab: DocOpenResponse;
  onOpenUri?: (uri: string) => void;
  onRevealUri?: (uri: string) => void;
  onReloadTab?: (docId: number) => void;
  onOpenWithDefaultApp?: (uri: string) => void;
}

interface PersistedPdfState extends PdfTabViewState {
  searchOpen?: boolean;
  searchQuery?: string;
}

interface PendingZoomAnchor {
  ratio: number;
  anchorX: number;
  anchorY: number;
  prevScrollLeft: number;
  prevScrollTop: number;
  continuous: boolean;
  anchorRowIdx: number;
  rowFracY: number;
}

function isInteractiveControlTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') return true;
  const role = target.getAttribute('role');
  return (
    role === 'button' ||
    role === 'menuitem' ||
    role === 'tab' ||
    role === 'checkbox' ||
    role === 'switch' ||
    role === 'link'
  );
}

function parsePersistedPdfState(
  raw: Record<string, unknown> | null | undefined,
): PersistedPdfState | null {
  if (!raw || typeof raw !== 'object') return null;
  const currentPage =
    typeof raw.currentPage === 'number' && Number.isFinite(raw.currentPage)
      ? Math.max(0, Math.floor(raw.currentPage))
      : 0;
  const scrollNormY =
    typeof raw.scrollNormY === 'number' && Number.isFinite(raw.scrollNormY)
      ? Math.max(0, Math.min(1, raw.scrollNormY))
      : 0;
  const zoom =
    typeof raw.zoom === 'number' && Number.isFinite(raw.zoom)
      ? clampPdfZoom(raw.zoom)
      : 1.0;
  const layout: PdfLayoutMode =
    raw.layout === 'continuous' ||
    raw.layout === 'continuous_spread' ||
    raw.layout === 'single' ||
    raw.layout === 'spread'
      ? raw.layout
      : 'continuous';
  const sidebar: PdfSidebarMode =
    raw.sidebar === 'none' ||
    raw.sidebar === 'outline' ||
    raw.sidebar === 'thumbs' ||
    raw.sidebar === 'bookmarks' ||
    raw.sidebar === 'annotations' ||
    raw.sidebar === 'attachments' ||
    raw.sidebar === 'search'
      ? raw.sidebar
      : 'none';
  const rotation = normalizeRotation(typeof raw.rotation === 'number' ? raw.rotation : 0);
  const fitMode: PdfFitMode =
    raw.fitMode === 'fit_width' || raw.fitMode === 'fit_page' || raw.fitMode === 'custom'
      ? raw.fitMode
      : 'custom';
  const interactionMode: PdfInteractionMode =
    raw.interactionMode === 'hand' || raw.interactionMode === 'select'
      ? raw.interactionMode
      : 'select';
  const paperTone: PdfPaperToneMode =
    raw.paperTone === 'original' || raw.paperTone === 'theme' || raw.paperTone === 'dark_soft'
      ? raw.paperTone
      : 'theme';
  const coverPage = typeof raw.coverPage === 'boolean' ? raw.coverPage : true;
  const trimMargins = typeof raw.trimMargins === 'boolean' ? raw.trimMargins : false;
  const searchOpen = typeof raw.searchOpen === 'boolean' ? raw.searchOpen : false;
  const searchQuery = typeof raw.searchQuery === 'string' ? raw.searchQuery : '';
  return {
    currentPage,
    scrollNormY,
    zoom,
    layout,
    sidebar,
    rotation,
    fitMode,
    interactionMode,
    paperTone,
    coverPage,
    trimMargins,
    searchOpen,
    searchQuery,
  };
}

export function PdfViewer({
  tab,
  onOpenUri,
}: PdfViewerProps) {
  const { t } = useTranslation('common');
  const theme = useAppStore((s) => s.theme);
  const zenMode = useAppStore((s) => s.zenMode);
  const setZenMode = useAppStore((s) => s.setZenMode);
  const tocSide = useAppStore((s) => s.tocSide);
  const pdfLosslessRender = useAppStore((s) => s.pdfLosslessRender);
  const setPdfLosslessRender = useAppStore((s) => s.setPdfLosslessRender);

  const handleToggleLosslessRender = useCallback(() => {
    const next = !pdfLosslessRender;
    setPdfLosslessRender(next);
    void engineClient.prefsSet('pdf.lossless_render', next).catch(() => {});
  }, [pdfLosslessRender, setPdfLosslessRender]);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const zoomCanvasRef = useRef<HTMLDivElement | null>(null);
  const zoomPreviewRef = useRef<{
    active: boolean;
    baseZoom: number;
    targetZoom: number;
    anchor: { clientX: number; clientY: number };
    timer: number | null;
  }>({
    active: false,
    baseZoom: 1,
    targetZoom: 1,
    anchor: { clientX: 0, clientY: 0 },
    timer: null,
  });
  const tocPanelRef = useRef<HTMLElement | null>(null);
  const tocToggleRef = useRef<HTMLButtonElement | null>(null);
  const readingGuideOverlayRef = useRef<HTMLDivElement | null>(null);
  const readingGuideYRef = useRef<number>(220);
  const scrollRafRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const pendingZoomScrollRef = useRef<PendingZoomAnchor | null>(null);
  const prevLayoutRef = useRef<PdfLayoutMode | null>(null);

  // Hand-panning pointer state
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
  // Middle-click auto-scroll state (PDF-02).
  const [autoScrollAnchor, setAutoScrollAnchor] = useState<{ x: number; y: number } | null>(null);
  const [regionCopyMode, setRegionCopyMode] = useState(false);
  const [regionCopyPending, setRegionCopyPending] = useState(false);
  const regionCopyGenRef = useRef(0);
  const regionCopyReqRef = useRef<number | null>(null);
  const regionCopyPendingRef = useRef(false);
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
  }, []);
  useEffect(() => {
    return () => {
      stopAutoScroll();
    };
  }, [tab.doc_id, stopAutoScroll]);
  useEffect(() => {
    if (!autoScrollAnchor) return;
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
  }, [autoScrollAnchor, stopAutoScroll]);
  const spaceHeldRef = useRef<boolean>(false);
  const spaceDraggedRef = useRef<boolean>(false);
  const spaceHoldTimerRef = useRef<number | null>(null);
  const wheelPageTurnCooldownRef = useRef<number>(0);
  const cropCacheRef = useRef<Map<number, PdfRenderCrop>>(new Map());
  const cropContextKeyRef = useRef<string>('');
  const lastScrollTsRef = useRef<number>(0);
  const scrollMotionRef = useRef(createPdfScrollMotion());
  const hiPendingCountRef = useRef<number>(0);

  const savedView =
    getViewerState<PersistedPdfState>(tab.doc_id) ??
    parsePersistedPdfState(tab.view_state);
  const initialAnchorPage =
    tab.last_anchor?.kind === 'pdf_page_rect' ? Math.max(0, tab.last_anchor.page_index) : 0;
  const initialScrollNormYRef = useRef<number>(
    savedView?.scrollNormY && savedView.scrollNormY > 0
      ? savedView.scrollNormY
      : tab.last_anchor?.kind === 'pdf_page_rect' && tab.last_anchor.y > 0
        ? Math.max(0, Math.min(1, tab.last_anchor.y))
        : 0,
  );

  const [info, setInfo] = useState<PdfDocumentInfo | null>(null);
  // False while only progressive placeholder pages/permissions are known.
  const [detailsReady, setDetailsReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState<number>(
    savedView?.currentPage ?? initialAnchorPage,
  );
  const [zoom, setZoom] = useState<number>(
    savedView?.zoom ??
      (typeof tab.zoom_scale === 'number' && tab.zoom_scale > 0
        ? clampPdfZoom(tab.zoom_scale)
        : 1.0),
  );
  const [rotation, setRotation] = useState<PdfRotation>(normalizeRotation(savedView?.rotation));
  const dpr = useDevicePixelRatio();
  const [layout, setLayout] = useState<PdfLayoutMode>(savedView?.layout ?? 'continuous');
  const [sidebar, setSidebar] = useState<PdfSidebarMode>(savedView?.sidebar ?? 'none');
  const [sidebarWidth, setSidebarWidth] = useState<number>(256);
  const lastOpenSidebarRef = useRef<Exclude<PdfSidebarMode, 'none'>>(
    savedView?.sidebar && savedView.sidebar !== 'none' ? savedView.sidebar : 'outline',
  );
  const initialDefaultFitMode: PdfFitMode = (() => {
    if (savedView?.fitMode) return savedView.fitMode;
    const pref = useAppStore.getState().defaultFitMode;
    if (pref === 'fit_width') return 'fit_width';
    if (pref === 'fit_page') return 'fit_page';
    return 'custom';
  })();
  const [fitMode, setFitMode] = useState<PdfFitMode>(initialDefaultFitMode);
  const [interactionMode, setInteractionMode] = useState<PdfInteractionMode>(
    savedView?.interactionMode ?? 'select',
  );
  const [paperTone, setPaperTone] = useState<PdfPaperToneMode>(savedView?.paperTone ?? 'theme');
  const [coverPage, setCoverPage] = useState<boolean>(savedView?.coverPage ?? true);
  const [trimMargins, setTrimMargins] = useState<boolean>(savedView?.trimMargins ?? false);
  const [contentBoxes, setContentBoxes] = useState<Record<number, PdfContentBox>>({});
  const fetchingBoxesRef = useRef<Set<number>>(new Set());

  const [spaceHandActive, setSpaceHandActive] = useState<boolean>(false);
  const [isDraggingPan, setIsDraggingPan] = useState<boolean>(false);
  const [gotoOpen, setGotoOpen] = useState<boolean>(false);
  const [propertiesOpen, setPropertiesOpen] = useState<boolean>(false);
  const [signatureInfo, setSignatureInfo] = useState<PdfSignatureInfo | null>(null);
  const [signaturesLoading, setSignaturesLoading] = useState<boolean>(false);
  const signaturesForDocRef = useRef<number | null>(null);
  const [selectionMenu, setSelectionMenu] = useState<PdfSelectionMenuState | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [splitOpen, setSplitOpen] = useState<boolean>(false);
  const [splitPage, setSplitPage] = useState<number>(0);
  const [lastReadingSurface, setLastReadingSurface] = useState<'main' | 'split'>('main');
  const bookmarkSurface = splitOpen ? lastReadingSurface : 'main';
  useEffect(() => { if (!splitOpen) setLastReadingSurface('main'); }, [splitOpen]);
  const [presentationOpen, setPresentationOpen] = useState<boolean>(false);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [readingGuideOpen, setReadingGuideOpen] = useState<boolean>(false);
  const [readingGuideBandPx, setReadingGuideBandPx] = useState<number>(64);

  const [viewportBox, setViewportBox] = useState<ViewportBox>({
    scrollLeft: 0,
    scrollTop: 0,
    width: 860,
    height: 640,
  });

  const currentPageRef = useRef<number>(currentPage);
  currentPageRef.current = currentPage;
  const rotationRef = useRef<PdfRotation>(rotation);
  rotationRef.current = rotation;

  const isDocReady = Boolean(info && info.plugin_installed && !info.password_required);
  useEffect(() => {
    setSignatureInfo(null);
    setSignaturesLoading(false);
    signaturesForDocRef.current = null;
  }, [tab.doc_id]);

  // PDF-03: signature info is read-only display data, fetched lazily the
  // first time the properties panel opens so document open never pays the
  // scan. Nothing here verifies a signature.
  useEffect(() => {
    if (!propertiesOpen || !isDocReady) return;
    if (signaturesForDocRef.current === tab.doc_id) return;
    const targetDocId = tab.doc_id;
    const reqId = nextEngineRequestId();
    let cancelled = false;
    let resolved = false;
    setSignaturesLoading(true);
    engineClient
      .pdfGetSignatures(targetDocId, reqId)
      .then((res) => {
        if (!cancelled) {
          resolved = true;
          signaturesForDocRef.current = targetDocId;
          setSignatureInfo(res);
        }
      })
      .catch(() => {
        if (!cancelled) {
          signaturesForDocRef.current = null;
          setSignatureInfo(null);
        }
      })
      .finally(() => {
        if (!cancelled) setSignaturesLoading(false);
      });
    return () => {
      cancelled = true;
      if (!resolved) {
        void engineClient.requestCancel(reqId);
      }
      setSignaturesLoading(false);
    };
  }, [propertiesOpen, isDocReady, tab.doc_id]);
  const isContinuousLayout = layout === 'continuous' || layout === 'continuous_spread';
  const isSpreadLayout = layout === 'spread' || layout === 'continuous_spread';
  const effectiveHandMode = interactionMode === 'hand' || spaceHandActive;

  const latestRef = useRef({
    currentPage,
    zoom,
    rotation,
    layout,
    sidebar,
    fitMode,
    interactionMode,
    paperTone,
    coverPage,
    trimMargins,
    searchOpen: savedView?.searchOpen ?? false,
    searchQuery: savedView?.searchQuery ?? '',
    ready: false,
  });

  const nextReqId = useCallback(() => nextEngineRequestId(), []);
  // Stable (never breaks memo): velocity-aware scroll & render-queue state.
  // Slow reading scroll fires HiDPI immediately (1 render/page); only true fast flings
  // defer metadata and fall back to low-res immediately.
  const getScrollRenderHint = useCallback((): PdfScrollRenderHint => {
    const now = performance.now();
    const fastScroll = isPdfFastScrolling(scrollMotionRef.current, now);
    const recentlyScrolled = lastScrollTsRef.current > 0 && now - lastScrollTsRef.current < 120;
    return {
      fastScroll,
      metadataDelayMs: fastScroll ? 120 : recentlyScrolled ? 80 : 0,
      hiQueueDepth: hiPendingCountRef.current,
    };
  }, []);
  const getMetadataDelayMs = useCallback(() => getScrollRenderHint().metadataDelayMs, [getScrollRenderHint]);
  const onHiPendingChange = useCallback((delta: 1 | -1) => {
    hiPendingCountRef.current = Math.max(0, hiPendingCountRef.current + delta);
  }, []);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
      toastTimerRef.current = null;
    }, 1800);
  }, []);

  const cancelRegionCopy = useCallback(() => {
    regionCopyGenRef.current += 1;
    const reqId = regionCopyReqRef.current;
    regionCopyReqRef.current = null;
    regionCopyPendingRef.current = false;
    setRegionCopyPending(false);
    if (reqId !== null) {
      void engineClient.requestCancel(reqId).catch(() => {});
    }
  }, []);

  useEffect(() => {
    cancelRegionCopy();
    setRegionCopyMode(false);
  }, [tab.doc_id, cancelRegionCopy]);

  // Rotating mid-copy invalidates the selection's meaning; cancel it.
  useEffect(() => {
    if (regionCopyPendingRef.current) cancelRegionCopy();
  }, [rotation, cancelRegionCopy]);

  // Esc / toggling the tool off while a copy is in flight cancels it.
  // (Completion clears pending before leaving the mode, so it is unaffected.)
  useEffect(() => {
    if (!regionCopyMode && regionCopyPendingRef.current) cancelRegionCopy();
  }, [regionCopyMode, cancelRegionCopy]);

  useEffect(
    () => () => {
      regionCopyGenRef.current += 1;
      const reqId = regionCopyReqRef.current;
      regionCopyReqRef.current = null;
      if (reqId !== null) {
        void engineClient.requestCancel(reqId).catch(() => {});
      }
    },
    [],
  );

  useEffect(() => {
    if (!regionCopyMode) return undefined;
    return registerDismissible(DISMISS_PRIORITY.MODE, () => {
      setRegionCopyMode(false);
      return true;
    });
  }, [regionCopyMode]);

  const clipboardImageWriteAvailable = useCallback(
    () =>
      typeof ClipboardItem !== 'undefined' &&
      typeof navigator !== 'undefined' &&
      Boolean(navigator.clipboard) &&
      typeof navigator.clipboard.write === 'function',
    [],
  );

  const handleToggleRegionCopy = useCallback(() => {
    if (regionCopyMode) {
      setRegionCopyMode(false);
      return;
    }
    if (regionCopyPendingRef.current) return;
    if (!detailsReady || !info) {
      showToast(t('pdf_viewer.region_copy_failed'));
      return;
    }
    if (!canCopyPdfDocument(info.metadata)) {
      showToast(t('pdf_viewer.region_copy_denied'));
      return;
    }
    if (!clipboardImageWriteAvailable()) {
      showToast(t('pdf_viewer.region_copy_failed'));
      return;
    }
    setRegionCopyMode(true);
  }, [regionCopyMode, detailsReady, info, showToast, t, clipboardImageWriteAvailable]);

  const handleRegionSelected = useCallback(
    async (pageIndex: number, crop: PdfRenderCrop) => {
      if (regionCopyPendingRef.current) return;
      if (!info || !detailsReady) {
        showToast(t('pdf_viewer.region_copy_failed'));
        return;
      }
      if (!canCopyPdfDocument(info.metadata)) {
        setRegionCopyMode(false);
        showToast(t('pdf_viewer.region_copy_denied'));
        return;
      }
      const metric = info.pages[pageIndex];
      const plan = metric ? computeRegionCopyPlan(metric, rotation, crop) : null;
      if (!plan || !plan.ok) {
        showToast(
          t(
            plan?.reason === 'over_budget'
              ? 'pdf_viewer.region_copy_over_budget'
              : 'pdf_viewer.region_copy_invalid',
          ),
        );
        return;
      }
      if (!clipboardImageWriteAvailable()) {
        showToast(t('pdf_viewer.region_copy_failed'));
        return;
      }
      const gen = regionCopyGenRef.current + 1;
      regionCopyGenRef.current = gen;
      const reqId = nextEngineRequestId();
      regionCopyReqRef.current = reqId;
      regionCopyPendingRef.current = true;
      setRegionCopyPending(true);
      const isCurrent = () => regionCopyGenRef.current === gen;
      const finish = () => {
        if (!isCurrent()) return;
        regionCopyReqRef.current = null;
        regionCopyPendingRef.current = false;
        setRegionCopyPending(false);
        setRegionCopyMode(false);
      };
      const url = buildPdfPageAssetUrl(tab.doc_id, pageIndex, plan.scale, reqId, {
        rotation,
        crop,
        lossless: true,
        purpose: 'region-copy',
      });
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!isCurrent()) return;
        if (!res.ok) {
          const reason = res.headers?.get?.('x-omniview-error-reason');
          finish();
          if (res.status === 403 || reason === 'pdf_copy_restricted') {
            showToast(t('pdf_viewer.region_copy_denied'));
          } else if (res.status === 413 || reason === 'pdf_region_over_budget') {
            showToast(t('pdf_viewer.region_copy_over_budget'));
          } else {
            notifyBlockedSourceFromResponse(tab.doc_id, res);
            showToast(t('pdf_viewer.region_copy_failed'));
          }
          return;
        }
        const blob = await res.blob();
        if (!isCurrent()) return;
        const bytes = new Uint8Array(
          typeof blob.arrayBuffer === 'function'
            ? await blob.arrayBuffer()
            : await new Promise<ArrayBuffer>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result as ArrayBuffer);
                reader.onerror = () => reject(reader.error);
                reader.readAsArrayBuffer(blob);
              }),
        );
        if (!isCurrent()) return;
        const dims = parsePngIhdrDimensions(bytes);
        if (
          blob.type !== 'image/png' ||
          !dims ||
          dims.width > PDF_REGION_MAX_DIM ||
          dims.height > PDF_REGION_MAX_DIM ||
          dims.width * dims.height > PDF_REGION_MAX_PIXELS
        ) {
          finish();
          showToast(t('pdf_viewer.region_copy_failed'));
          return;
        }
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        if (!isCurrent()) return;
        finish();
        showToast(
          t('pdf_viewer.region_copy_done', { width: dims.width, height: dims.height }),
        );
      } catch {
        if (!isCurrent()) return;
        finish();
        showToast(t('pdf_viewer.region_copy_failed'));
      }
    },
    [info, detailsReady, rotation, showToast, t, tab.doc_id, clipboardImageWriteAvailable],
  );

  const progress = useReadingProgress(tab.doc_id);
  const setSidebarTracked = useCallback((next: PdfSidebarMode) => {
    progress.accept();
    if (next !== 'none') {
      lastOpenSidebarRef.current = next;
    }
    setSidebar(next);
  }, [progress]);

  const toggleSidebar = useCallback(() => {
    progress.accept();
    setSidebar((cur) => {
      if (cur !== 'none') return 'none';
      const hasOutline = (info?.outline.length ?? 0) > 0;
      if (!hasOutline && lastOpenSidebarRef.current === 'outline') {
        lastOpenSidebarRef.current = 'thumbs';
        return 'thumbs';
      }
      return lastOpenSidebarRef.current;
    });
  }, [info?.outline.length, progress]);

  const closeSidebarPanel = useCallback(() => {
    setSidebar('none');
    tocToggleRef.current?.focus({ preventScroll: true });
  }, []);

  const closeSidebarWhenOverlay = useCallback(() => {
    if (
      tocPanelRef.current &&
      window.getComputedStyle(tocPanelRef.current).position === 'absolute'
    ) {
      closeSidebarPanel();
    }
  }, [closeSidebarPanel]);

  const clearZoomPreview = useCallback(() => {
    const zp = zoomPreviewRef.current;
    if (zp.timer !== null) {
      window.clearTimeout(zp.timer);
      zp.timer = null;
    }
    zp.active = false;
    const canvas = zoomCanvasRef.current;
    if (canvas) {
      canvas.style.transform = '';
      canvas.style.transformOrigin = '';
      canvas.style.willChange = '';
    }
  }, []);

  const detailsReqIdRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);

  const cancelPendingDetails = useCallback(() => {
    const activeReqId = detailsReqIdRef.current;
    if (activeReqId !== null) {
      detailsReqIdRef.current = null;
      void engineClient.requestCancel(activeReqId).catch(() => {});
    }
  }, []);

  const applyLoadedInfo = useCallback(
    (res: PdfDocumentInfo) => {
      setInfo(res);
      if (res.metadata?.encrypted && !res.password_required) {
        useAppStore.getState().markDocProtected(tab.doc_id);
      }
      if (res.plugin_installed && !res.password_required && res.page_count > 0) {
        setCurrentPage((p) => Math.min(p, res.page_count - 1));
      }
    },
    [tab.doc_id],
  );

  const loadInfo = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    cancelPendingDetails();
    setDetailsReady(false);
    setLoadError(null);
    const useProgressive =
      isTauriRuntime() ||
      engineClient.pdfGetInitialInfo !== pdfClient.pdfGetInitialInfo ||
      engineClient.pdfGetInfo === pdfClient.pdfGetInfo;
    try {
      if (!useProgressive) {
        const res = await engineClient.pdfGetInfo(tab.doc_id);
        if (loadSeqRef.current !== seq) return;
        applyLoadedInfo(res);
        setDetailsReady(true);
        return;
      }

      const init = await engineClient.pdfGetInitialInfo(tab.doc_id);
      if (loadSeqRef.current !== seq) return;
      const placeholderPages = [...init.initial_pages];
      for (let i = placeholderPages.length; i < init.page_count; i += 1) {
        placeholderPages.push({
          page_index: i,
          width_pt: 612,
          height_pt: 792,
          label: String(i + 1),
        });
      }
      applyLoadedInfo({
        plugin_installed: init.plugin_installed,
        password_required: init.password_required,
        page_count: init.page_count,
        title: init.title,
        pages: placeholderPages,
        outline: [],
        metadata: {
          title: null,
          author: null,
          subject: null,
          keywords: null,
          creator: null,
          producer: null,
          creation_date: null,
          mod_date: null,
          pdf_version: null,
          permissions: 0,
          encrypted: init.encrypted,
        },
        attachments: [],
      });

      if (!init.plugin_installed || init.password_required) {
        return;
      }

      const detailsReqId = nextEngineRequestId();
      detailsReqIdRef.current = detailsReqId;
      try {
        const details = await engineClient.pdfGetDocumentDetails(tab.doc_id, detailsReqId);
        if (loadSeqRef.current !== seq) return;
        if (detailsReqIdRef.current === detailsReqId) {
          detailsReqIdRef.current = null;
        }
        if (details.metadata?.encrypted) {
          useAppStore.getState().markDocProtected(tab.doc_id);
        }
        setDetailsReady(true);
        setInfo((prev) =>
          prev
            ? {
                ...prev,
                page_count: details.page_count,
                pages: details.pages,
                outline: details.outline,
                metadata: details.metadata,
                attachments: details.attachments,
              }
            : null,
        );
      } catch {
        if (detailsReqIdRef.current === detailsReqId) {
          detailsReqIdRef.current = null;
        }
      }
    } catch {
      if (loadSeqRef.current === seq) {
        setLoadError(t('pdf_viewer.load_failed'));
      }
    }
  }, [tab.doc_id, t, applyLoadedInfo, cancelPendingDetails]);

  useEffect(() => {
    void loadInfo();
    return () => {
      loadSeqRef.current += 1;
      cancelPendingDetails();
    };
  }, [loadInfo, cancelPendingDetails]);

  // Spread rows for `spread` & `continuous_spread` (respecting Cover Page toggle)
  const spreadRows = useMemo(() => {
    if (!info || !isDocReady) return [] as number[][];
    return buildSpreadRows(info.pages.length, coverPage);
  }, [info, isDocReady, coverPage]);

  // In two-page spread modes, unify facing pages' trimmed boxes so left/right edges align flush.
  const effectiveContentBoxes = useMemo(() => {
    if (!trimMargins) return {} as Record<number, PdfContentBox>;
    if (!isSpreadLayout) return contentBoxes;
    const unified: Record<number, PdfContentBox> = {};
    for (const row of spreadRows) {
      if (row.length === 2) {
        const [leftIdx, rightIdx] = row;
        const [uLeft, uRight] = unifySpreadPairContentBoxes(
          contentBoxes[leftIdx],
          contentBoxes[rightIdx],
        );
        if (uLeft) unified[leftIdx] = uLeft;
        if (uRight) unified[rightIdx] = uRight;
      } else if (row.length === 1) {
        const solo = contentBoxes[row[0]];
        if (solo) unified[row[0]] = solo;
      }
    }
    return unified;
  }, [trimMargins, isSpreadLayout, spreadRows, contentBoxes]);

  const getPageDisplayBox = useCallback(
    (pageIndex: number) => {
      const m = info?.pages[pageIndex];
      if (!m) {
        return {
          fullW: 612,
          fullH: 792,
          outerW: 612,
          outerH: 792,
          trimBox: null as PdfContentBox | null,
          rotatedTrim: null as PdfContentBox | null,
        };
      }
      const { widthPx: fullW, heightPx: fullH } = getRotatedPageCssSize(m, zoom, rotation);
      const trimBox = trimMargins ? effectiveContentBoxes[pageIndex] ?? null : null;
      const rotatedTrim = trimBox ? transformRectForRotation(trimBox, rotation) : null;
      const outerW = rotatedTrim ? Math.max(120, Math.round(fullW * rotatedTrim.w)) : fullW;
      const outerH = rotatedTrim ? Math.max(120, Math.round(fullH * rotatedTrim.h)) : fullH;
      return { fullW, fullH, outerW, outerH, trimBox, rotatedTrim };
    },
    [info, zoom, rotation, trimMargins, effectiveContentBoxes],
  );

  // Virtualized row layout for both `continuous` and `continuous_spread`
  const continuousRowLayout = useMemo(() => {
    if (!info || !isDocReady) {
      return {
        rows: [] as number[][],
        rowOffsets: [] as number[],
        rowHeights: [] as number[],
        rowWidths: [] as number[],
        pageToRow: [] as number[],
        totalHeight: 0,
        maxWidth: 0,
      };
    }
    const rows: number[][] =
      layout === 'continuous_spread'
        ? spreadRows
        : info.pages.map((p) => [p.page_index]);

    const rowOffsets: number[] = [];
    const rowHeights: number[] = [];
    const rowWidths: number[] = [];
    const pageToRow = new Array<number>(info.pages.length).fill(0);
    let y = PAGE_GAP_PX;
    let maxWidth = 0;

    for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
      const rowPages = rows[rIdx];
      let rowH = 0;
      let rowW = 0;
      for (let i = 0; i < rowPages.length; i += 1) {
        const pIdx = rowPages[i];
        pageToRow[pIdx] = rIdx;
        const { outerW, outerH } = getPageDisplayBox(pIdx);
        if (outerH > rowH) rowH = outerH;
        rowW += outerW + (i > 0 ? PAGE_GAP_PX : 0);
      }
      rowOffsets.push(y);
      rowHeights.push(rowH);
      rowWidths.push(rowW);
      if (rowW > maxWidth) maxWidth = rowW;
      y += rowH + PAGE_GAP_PX;
    }

    return {
      rows,
      rowOffsets,
      rowHeights,
      rowWidths,
      pageToRow,
      totalHeight: y,
      maxWidth,
    };
  }, [info, isDocReady, layout, spreadRows, getPageDisplayBox]);

  const computeFitZoom = useCallback(
    (mode: 'fit_width' | 'fit_page', pageOverride?: number): number | null => {
      if (!info || info.pages.length === 0) return null;
      const containerW = Math.max(240, (stageRef.current?.clientWidth || viewportBox.width) - 48);
      const containerH = Math.max(240, (stageRef.current?.clientHeight || viewportBox.height) - 48);
      const pIdx = Math.min(pageOverride ?? latestRef.current.currentPage, info.pages.length - 1);
      const page = info.pages[pIdx] ?? info.pages[0];
      const { widthPt, heightPt } = getRotatedPagePts(page, rotation);
      const rawTrim = trimMargins ? effectiveContentBoxes[pIdx] : undefined;
      const rotTrim = rawTrim ? transformRectForRotation(rawTrim, rotation) : null;
      const effWpt = widthPt * (rotTrim ? rotTrim.w : 1);
      const effHpt = heightPt * (rotTrim ? rotTrim.h : 1);

      const spreadTwoUp = isSpreadLayout && !(coverPage && pIdx === 0 && info.pages.length > 1);
      const widthDivisor = spreadTwoUp
        ? effWpt * 2 * PDF_CSS_PT_SCALE + PAGE_GAP_PX
        : effWpt * PDF_CSS_PT_SCALE;
      const fitW = containerW / Math.max(1, widthDivisor);
      if (mode === 'fit_width') {
        return clampPdfZoom(fitW);
      }
      const fitH = containerH / Math.max(1, effHpt * PDF_CSS_PT_SCALE);
      return clampPdfZoom(Math.min(fitW, fitH));
    },
    [
      info,
      rotation,
      isSpreadLayout,
      coverPage,
      trimMargins,
      effectiveContentBoxes,
      viewportBox.width,
      viewportBox.height,
    ],
  );

  const userScrollRef = useRef(0);
  const applyZoom = useCallback(
    (
      nextZoomRaw: number,
      anchor?: { clientX: number; clientY: number },
      nextFitMode: PdfFitMode = 'custom',
      action = progress.reserve(),
    ) => {
      const nextZoom = clampPdfZoom(nextZoomRaw);
      const prevZoom = latestRef.current.zoom;
      const unchanged = Math.abs(nextZoom - prevZoom) < 0.001;
      if (action && (!unchanged || nextFitMode !== latestRef.current.fitMode) && !progress.accept(action)) return;
      clearZoomPreview();
      setFitMode(nextFitMode);
      if (unchanged) return;
      latestRef.current.zoom = nextZoom;
      const el = stageRef.current;
      if (el) {
        const rect = el.getBoundingClientRect();
        const anchorX = anchor ? anchor.clientX - rect.left : el.clientWidth / 2;
        const anchorY = anchor ? anchor.clientY - rect.top : el.clientHeight / 2;
        let anchorRowIdx = 0;
        let rowFracY = 0;
        if (isContinuousLayout && continuousRowLayout.rowOffsets.length > 0) {
          const docY = Math.max(0, el.scrollTop + anchorY - STAGE_PAD_PX);
          anchorRowIdx = findRowAtOffset(continuousRowLayout.rowOffsets, docY);
          const rOff = continuousRowLayout.rowOffsets[anchorRowIdx] ?? 0;
          const rH = Math.max(1, continuousRowLayout.rowHeights[anchorRowIdx] ?? 1);
          rowFracY = Math.max(0, Math.min(1, (docY - rOff) / rH));
        }
        pendingZoomScrollRef.current = {
          ratio: nextZoom / prevZoom,
          anchorX,
          anchorY,
          prevScrollLeft: el.scrollLeft,
          prevScrollTop: el.scrollTop,
          continuous: isContinuousLayout,
          anchorRowIdx,
          rowFracY,
        };
      }
      setZoom(nextZoom);
    },
    [
      clearZoomPreview,
      progress,
      isContinuousLayout,
      continuousRowLayout.rowOffsets,
      continuousRowLayout.rowHeights,
    ],
  );

  // Domain hooks: navigation + search + document actions (bookmarks, annotations, print, plugin, password)
  const nav = usePdfNavigation({
    onNavigate: progress.accept,
    docId: tab.doc_id,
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
  });

  // Positions of excerpt cards. Bookmarks and older cards name a whole page.
  const showAnchorRef = useRef((_anchor: AnchorCoordinate) => {});
  showAnchorRef.current = (anchor) => {
    if (anchor.kind !== 'pdf_page_rect') return;
    const wholePage = anchor.w >= 1 && anchor.h >= 1;
    nav.navigateWithHistory(anchor.page_index, wholePage ? null : anchor.y, true, wholePage ? null : anchor.x);
  };
  const canShowAnchor = isDocReady && Boolean(info);
  useEffect(() => {
    if (!canShowAnchor) return;
    const applyJump = (jump: ViewerJump | null) => { if (jump) showAnchorRef.current(jump.anchor); };
    applyJump(consumePendingViewerJump(tab.uri, tab.doc_id));
    return subscribeViewerJump(tab.uri, applyJump, tab.doc_id);
  }, [canShowAnchor, tab.doc_id, tab.uri]);

  const pdfViewId = useAppStore(
    (s) => s.viewBindings[tab.doc_id]?.viewId ?? `document:${tab.doc_id}`,
  );
  const search = usePdfSearch({
    progress,
    docId: tab.doc_id,
    viewId: pdfViewId,
    isDocReady,
    initialSearchOpen: savedView?.searchOpen ?? false,
    initialSearchQuery: savedView?.searchQuery ?? '',
    rotationRef,
    nextReqId,
    navigateWithHistory: nav.navigateWithHistory,
  });

  const docActions = usePdfDocumentActions({
    docId: tab.doc_id,
    isDocReady,
    setInfo: ((next: React.SetStateAction<PdfDocumentInfo | null>) => {
      setInfo(next);
      setDetailsReady(true);
    }) as React.Dispatch<React.SetStateAction<PdfDocumentInfo | null>>,
    setCurrentPage,
    currentPageRef,
    sidebar,
    loadInfo,
    nextReqId,
    showToast,
    onOpenUri,
  });

  const pdfBookmarks = usePdfBookmarks(tab, info?.pages ?? [], isDocReady && !presentationOpen && !overviewOpen,
    bookmarkSurface, bookmarkSurface === 'split' ? splitPage : currentPage, page => {
      if (bookmarkSurface === 'split') setSplitPage(page);
      else nav.navigateWithHistory(page, null, true);
      closeSidebarWhenOverlay();
    }, showToast);
  const bookmarkRef = useRef(pdfBookmarks);
  bookmarkRef.current = pdfBookmarks;

  latestRef.current = {
    currentPage,
    zoom,
    rotation,
    layout,
    sidebar,
    fitMode,
    interactionMode,
    paperTone,
    coverPage,
    trimMargins,
    searchOpen: search.searchOpen,
    searchQuery: search.searchQuery,
    ready: isDocReady,
  };

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
      if (spaceHoldTimerRef.current !== null) {
        window.clearTimeout(spaceHoldTimerRef.current);
      }
      setZenMode(false);
    };
  }, [setZenMode]);

  const persistPdfState = useCallback(async () => {
    const s = latestRef.current;
    if (!s.ready) return;
    const docId = tab.doc_id;
    const store = useAppStore.getState();
    const spot = nav.captureSpotRef.current();
    const scrollNormY = Number(spot.normY.toFixed(4));
    const viewSnapshot: Record<string, unknown> = {
      currentPage: s.currentPage,
      scrollNormY,
      zoom: s.zoom,
      rotation: s.rotation,
      layout: s.layout,
      sidebar: s.sidebar,
      fitMode: s.fitMode,
      interactionMode: s.interactionMode,
      paperTone: s.paperTone,
      coverPage: s.coverPage,
      trimMargins: s.trimMargins,
      searchOpen: s.searchOpen,
      searchQuery: s.searchQuery,
    };
    store.setViewerState(docId, viewSnapshot);
    const anchor: AnchorCoordinate = {
      kind: 'pdf_page_rect',
      page_index: s.currentPage,
      x: 0,
      y: scrollNormY,
      w: 1,
      h: 1,
    };
    store.updateTabAnchor(docId, anchor);
    store.updateTabViewState(docId, viewSnapshot, s.zoom);
    await progress.save(progress.current(), { anchor, zoom: s.zoom, state: viewSnapshot });
  }, [tab.doc_id, nav.captureSpotRef, progress]);

  // Register flusher & persist tab state on unmount
  useEffect(() => {
    const unregister = registerViewerFlusher(tab.doc_id, persistPdfState);
    return () => {
      unregister();
      void persistPdfState().catch(() => {});
    };
  }, [tab.doc_id, persistPdfState]);

  // Listen to plugin download progress & streaming PDF search progress batches
  const handlePluginProgressEvent = docActions.handlePluginProgressEvent;
  const handleSearchProgressEvent = search.handleSearchProgressEvent;
  useEffect(() => {
    const subscription = subscribeViewerEvents(evt => {
        if (evt.event === 'plugin_download_progress' && evt.plugin_id === PDFIUM_PLUGIN_ID) {
          handlePluginProgressEvent(evt.received_bytes);
        } else {
          const decoded = decodePdfSearchProgress(evt);
          if (decoded) {
            handleSearchProgressEvent(decoded.doc_id, decoded.request_id, decoded.progress);
          }
        }
    });
    return subscription.dispose;
  }, [tab.doc_id, handlePluginProgressEvent, handleSearchProgressEvent]);

  // Reset cached content boxes and local overlays when switching doc
  useEffect(() => {
    setContentBoxes({});
    fetchingBoxesRef.current.clear();
    cropCacheRef.current.clear();
    setSplitOpen(false);
    setPresentationOpen(false);
    setOverviewOpen(false);
    prevLayoutRef.current = null;
  }, [tab.doc_id]);

  // Cancel any transient GPU wheel-zoom transform when doc, layout, rotation changes or unmounts
  useEffect(() => {
    return () => {
      clearZoomPreview();
    };
  }, [clearZoomPreview, tab.doc_id, layout, rotation]);

  // Observe viewport size
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      setViewportBox((prev) => {
        const nextWidth = el.clientWidth > 0 ? el.clientWidth : prev.width;
        const nextHeight = el.clientHeight > 0 ? el.clientHeight : prev.height;
        if (
          prev.scrollLeft === el.scrollLeft &&
          prev.scrollTop === el.scrollTop &&
          prev.width === nextWidth &&
          prev.height === nextHeight
        ) {
          return prev;
        }
        return {
          scrollLeft: el.scrollLeft,
          scrollTop: el.scrollTop,
          width: nextWidth,
          height: nextHeight,
        };
      });
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [isDocReady]);

  // Debounced anchor & full view state save
  useEffect(() => {
    if (!isDocReady) return;
    const timer = window.setTimeout(() => {
      void persistPdfState().catch(() => {});
    }, 600);
    return () => window.clearTimeout(timer);
  }, [
    tab.doc_id,
    isDocReady,
    currentPage,
    viewportBox.scrollTop,
    zoom,
    rotation,
    layout,
    sidebar,
    fitMode,
    interactionMode,
    paperTone,
    coverPage,
    trimMargins,
    search.searchOpen,
    search.searchQuery,
    persistPdfState,
  ]);

  // Bucketed scrollbar hit markers (at most 160 ticks) for active search matches
  const searchTrackMarkers = useMemo(() => {
    if (
      !info ||
      info.page_count === 0 ||
      search.highlightsMuted ||
      search.searchMatches.length === 0
    ) {
      return [];
    }
    const MAX_BUCKETS = 160;
    const buckets = new Map<
      number,
      { ratio: number; matchIndex: number; pageIndex: number; active: boolean }
    >();
    const totalHeight = continuousRowLayout.totalHeight;
    for (let i = 0; i < search.searchMatches.length; i += 1) {
      const m = search.searchMatches[i];
      let ratio = 0.5;
      if (isContinuousLayout && totalHeight > 0) {
        const rIdx = continuousRowLayout.pageToRow[m.page_index] ?? 0;
        const rowOff = continuousRowLayout.rowOffsets[rIdx] ?? 0;
        const rowH = continuousRowLayout.rowHeights[rIdx] ?? 0;
        const yFrac = m.rects.length > 0 ? Math.max(0, Math.min(1, m.rects[0].y)) : 0.5;
        ratio = Math.max(0, Math.min(1, (rowOff + rowH * yFrac) / totalHeight));
      } else if (info.page_count > 1) {
        ratio = Math.max(0, Math.min(1, m.page_index / (info.page_count - 1)));
      }
      const bucket = Math.round(ratio * (MAX_BUCKETS - 1));
      const isActive = i === search.activeMatchIdx;
      const existing = buckets.get(bucket);
      if (!existing || isActive) {
        buckets.set(bucket, {
          ratio,
          matchIndex: i,
          pageIndex: m.page_index,
          active: isActive,
        });
      }
    }
    return Array.from(buckets.values());
  }, [
    info,
    search.highlightsMuted,
    search.searchMatches,
    search.activeMatchIdx,
    isContinuousLayout,
    continuousRowLayout,
  ]);

  // Keep active Fit Width / Fit Page in sync with stage resize, rotation, layout, or trim change
  const fitPageDep = isContinuousLayout ? 0 : currentPage;
  useEffect(() => {
    if (!isDocReady || fitMode === 'custom') return;
    const next = computeFitZoom(
      fitMode,
      isContinuousLayout ? latestRef.current.currentPage : fitPageDep,
    );
    if (next !== null && Math.abs(next - latestRef.current.zoom) >= 0.01) {
      applyZoom(next, undefined, fitMode, 0);
    }
  }, [isDocReady, fitMode, isContinuousLayout, fitPageDep, computeFitZoom, applyZoom]);

  // Restore scroll position around logical row/cursor anchor immediately after zoomed DOM updates
  useLayoutEffect(() => {
    const pending = pendingZoomScrollRef.current;
    const el = stageRef.current;
    if (!pending || !el) return;
    pendingZoomScrollRef.current = null;
    const nextLeft = Math.max(
      0,
      (pending.prevScrollLeft + pending.anchorX) * pending.ratio - pending.anchorX,
    );
    let nextTop: number;
    if (
      pending.continuous &&
      isContinuousLayout &&
      pending.anchorRowIdx < continuousRowLayout.rowOffsets.length
    ) {
      const rOff = continuousRowLayout.rowOffsets[pending.anchorRowIdx] ?? 0;
      const rH = Math.max(1, continuousRowLayout.rowHeights[pending.anchorRowIdx] ?? 1);
      nextTop = Math.max(0, STAGE_PAD_PX + rOff + pending.rowFracY * rH - pending.anchorY);
    } else {
      nextTop = Math.max(
        0,
        (pending.prevScrollTop + pending.anchorY) * pending.ratio - pending.anchorY,
      );
    }
    userScrollRef.current = 0;
    el.scrollLeft = nextLeft;
    el.scrollTop = nextTop;
    setViewportBox((prev) => ({
      ...prev,
      scrollLeft: el.scrollLeft,
      scrollTop: el.scrollTop,
    }));
  }, [zoom, rotation, isContinuousLayout, continuousRowLayout]);

  // Align scroll position when document becomes ready (restoring intra-page normY) OR when switching layouts
  useLayoutEffect(() => {
    if (!isDocReady) return;
    const prevLayout = prevLayoutRef.current;
    prevLayoutRef.current = layout;
    const restoreNormY = prevLayout === null ? initialScrollNormYRef.current : 0;
    if (prevLayout === null) {
      initialScrollNormYRef.current = 0;
    }
    if (!isContinuousLayout) {
      if (restoreNormY > 0.005) {
        const { outerH } = getPageDisplayBox(latestRef.current.currentPage);
        const nextTop = Math.max(0, STAGE_PAD_PX + Math.round(restoreNormY * outerH));
        if (stageRef.current) stageRef.current.scrollTop = nextTop;
        setViewportBox((prev) => ({ ...prev, scrollTop: nextTop }));
      } else if (prevLayout !== null && prevLayout !== layout) {
        if (stageRef.current) {
          stageRef.current.scrollTop = 0;
        }
        setViewportBox((prev) => ({ ...prev, scrollTop: 0 }));
      }
      return;
    }
    const enteredContinuous = prevLayout === null || prevLayout !== layout;
    if (!enteredContinuous) return;
    const targetPage = latestRef.current.currentPage;
    if (targetPage > 0 || restoreNormY > 0.005 || prevLayout !== null) {
      const rowIdx = continuousRowLayout.pageToRow[targetPage] ?? 0;
      const y = continuousRowLayout.rowOffsets[rowIdx] ?? 0;
      const rowH = continuousRowLayout.rowHeights[rowIdx] ?? 0;
      const nextTop =
        restoreNormY > 0.005
          ? Math.max(0, STAGE_PAD_PX + y + Math.round(restoreNormY * rowH))
          : Math.max(0, STAGE_PAD_PX + y - PAGE_GAP_PX);
      nav.programmaticJumpRef.current = { pageIndex: targetPage, scrollTop: nextTop, ts: Date.now() };
      if (stageRef.current) {
        stageRef.current.scrollTop = nextTop;
      }
      setViewportBox((prev) => ({ ...prev, scrollTop: nextTop }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDocReady, layout]);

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
            el.scrollLeft + (zp.anchor.clientX - stageRect.left) - STAGE_PAD_PX,
          );
          const originY = Math.max(
            0,
            el.scrollTop + (zp.anchor.clientY - stageRect.top) - STAGE_PAD_PX,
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
          nav.stepPageRef.current(1);
        }
      } else if (e.deltaY < 0 && atTop) {
        e.preventDefault();
        const now = Date.now();
        if (now - wheelPageTurnCooldownRef.current >= 260) {
          wheelPageTurnCooldownRef.current = now;
          nav.stepPageRef.current(-1);
        }
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [isDocReady, applyZoom, clearZoomPreview, nav.stepPageRef]);

  // Visible rows & page indices (binary-search bounds)
  const visibleRowIndices = useMemo<number[]>(() => {
    if (!info || !isDocReady || info.pages.length === 0) return [];
    if (!isContinuousLayout) return [];
    const { rows, rowOffsets, rowHeights, pageToRow } = continuousRowLayout;
    if (rows.length === 0) return [];
    const minY = Math.max(0, viewportBox.scrollTop - 300);
    const maxY = viewportBox.scrollTop + viewportBox.height + 300;
    const out: number[] = [];
    const startIdx = findRowAtOffset(rowOffsets, minY);
    for (let r = startIdx; r < rows.length; r += 1) {
      const top = rowOffsets[r] ?? 0;
      if (top > maxY) break;
      const bottom = top + (rowHeights[r] ?? 0);
      if (bottom >= minY) {
        out.push(r);
      }
    }
    if (out.length === 0) {
      out.push(pageToRow[Math.min(currentPage, info.pages.length - 1)] ?? 0);
    }
    return out;
  }, [info, isDocReady, isContinuousLayout, viewportBox.scrollTop, viewportBox.height, continuousRowLayout, currentPage]);

  const visibleIndices = useMemo<number[]>(() => {
    if (!info || !isDocReady || info.pages.length === 0) return [];
    if (layout === 'single') {
      return [Math.min(currentPage, info.pages.length - 1)];
    }
    if (layout === 'spread') {
      const rowIdx = findSpreadRowIndex(spreadRows, currentPage);
      return spreadRows[rowIdx] ?? [0];
    }
    const pages: number[] = [];
    for (const rIdx of visibleRowIndices) {
      const row = continuousRowLayout.rows[rIdx];
      if (row) pages.push(...row);
    }
    return pages;
  }, [info, isDocReady, layout, currentPage, spreadRows, visibleRowIndices, continuousRowLayout.rows]);

  const contentBoxesRef = useRef<Record<number, PdfContentBox>>({});
  contentBoxesRef.current = contentBoxes;

  // Lazily compute & cache trimmed content boxes for visible pages (plus split pane page) when Auto Margin Trim is ON.
  useEffect(() => {
    if (!isDocReady || !trimMargins) return;
    const targetPages = splitOpen
      ? Array.from(new Set([...visibleIndices, splitPage]))
      : visibleIndices;
    if (targetPages.length === 0) return;
    let cancelled = false;
    const activeDocId = tab.doc_id;
    for (const pIdx of targetPages) {
      if (contentBoxesRef.current[pIdx] || fetchingBoxesRef.current.has(pIdx)) continue;
      fetchingBoxesRef.current.add(pIdx);
      void engineClient
        .pdfGetPageContentBox(activeDocId, pIdx)
        .then((box) => {
          if (!cancelled) {
            setContentBoxes((prev) => (prev[pIdx] ? prev : { ...prev, [pIdx]: box }));
          }
        })
        .catch(() => {})
        .finally(() => {
          fetchingBoxesRef.current.delete(pIdx);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [tab.doc_id, isDocReady, trimMargins, visibleIndices, splitOpen, splitPage]);

  // Track the last navigated unit, not the last dispatched batch: several real turns
  // may be coalesced during the settle delay. Re-renders of the same unit keep its direction.
  const prefetchHistory = useRef<{
    docId: number; layout: PdfLayoutMode; coverPage: boolean; unit: number; direction: 1 | -1;
  } | null>(null);
  const pageCount = info?.page_count ?? 0;
  useEffect(() => {
    if (!isDocReady || pageCount <= 1 || currentPage >= pageCount) {
      prefetchHistory.current = null;
      return;
    }
    const unit = isSpreadLayout ? findSpreadRowIndex(spreadRows, currentPage) : currentPage;
    const previous = prefetchHistory.current;
    let direction: 1 | -1 = 1;
    if (previous?.docId === tab.doc_id && previous.layout === layout && previous.coverPage === coverPage) {
      if (unit === previous.unit) direction = previous.direction;
      else if (unit === previous.unit - 1) direction = -1;
    }
    prefetchHistory.current = { docId: tab.doc_id, layout, coverPage, unit, direction };
    const rawCandidates = neighborPrefetchPages(
      unit,
      direction,
      pageCount,
      isSpreadLayout ? spreadRows : undefined,
    );
    if (rawCandidates.length === 0) return;
    // In high-zoom crop mode, cap full-page speculative prefetch to the immediate next page
    // so crop rendering bandwidth is not starved.
    const candidates = zoom > 2.5 ? rawCandidates.slice(0, 1) : rawCandidates;
    const scale = computeFullPageRenderScale(zoom, dpr);
    let cancelled = false;
    let timer = 0;
    const dispatchPrefetch = () => {
      // Preview sessions do no neighbour prefetch (EXP-08a).
      if (cancelled || isPreviewDocId(tab.doc_id)) return;
      if (isPdfFastScrolling(scrollMotionRef.current, performance.now())) {
        timer = window.setTimeout(dispatchPrefetch, PDF_FAST_SCROLL_SETTLE_MS);
        return;
      }
      if (pdfLosslessRender) {
        void engineClient.pdfPrefetchPages(tab.doc_id, candidates, scale, rotation, true);
      } else {
        void engineClient.pdfPrefetchPages(tab.doc_id, candidates, scale, rotation);
      }
    };
    timer = window.setTimeout(dispatchPrefetch, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    tab.doc_id,
    pageCount,
    isDocReady,
    currentPage,
    zoom,
    rotation,
    layout,
    coverPage,
    isSpreadLayout,
    spreadRows,
    pdfLosslessRender,
    dpr,
  ]);

  const rotateBy = useCallback((deltaDeg: number) => {
    progress.accept();
    setRotation((prev) => normalizeRotation(prev + deltaDeg));
  }, []);

  const handleExitPresentation = useCallback(() => {
    setPresentationOpen(false);
  }, []);

  useEffect(() => {
    if (!presentationOpen) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      setPresentationOpen(false);
      return true;
    });
  }, [presentationOpen]);

  useEffect(() => {
    if (!nav.linkPeek) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      nav.dismissLinkPeek();
      return true;
    });
  }, [nav.linkPeek, nav.dismissLinkPeek]);

  useEffect(() => {
    if (!gotoOpen) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setGotoOpen(false);
      return true;
    });
  }, [gotoOpen]);

  useEffect(() => {
    if (!search.searchOpen) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      search.closeSearchAndReset();
      return true;
    });
  }, [search.searchOpen, search.closeSearchAndReset]);

  useEffect(() => {
    if (!zenMode) return;
    return registerDismissible(DISMISS_PRIORITY.MODE, () => {
      setZenMode(false);
      return true;
    });
  }, [zenMode, setZenMode]);

  // Single-layer Escape (BAR, above zen/focus MODE): with the page focused and
  // the sidebar floating over it on a narrow stage, Escape closes only the
  // sidebar and returns focus to its handle. Higher layers (presentation,
  // popovers) win by priority; the search bar keeps priority by this guard.
  const sidebarEscBlocked =
    search.searchOpen ||
    presentationOpen ||
    gotoOpen ||
    propertiesOpen ||
    Boolean(selectionMenu) ||
    Boolean(nav.linkPeek);
  useEffect(() => {
    if (sidebar === 'none' || zenMode || sidebarEscBlocked) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      const st = useAppStore.getState();
      const focusedDocId =
        st.focusedPane === 'secondary' && st.secondaryDocId !== null
          ? st.secondaryDocId
          : st.activeDocId;
      if (st.secondaryDocId !== null && focusedDocId !== tab.doc_id) return false;
      closeSidebarPanel();
      return true;
    });
  }, [sidebar, zenMode, sidebarEscBlocked, closeSidebarPanel, tab.doc_id]);

  // Keyboard shortcuts (Ctrl+F, F3, Ctrl+P, Ctrl+G, Ctrl+D, Alt+Left/Right, Ctrl+=/-/0, [/], H/V, G, F5, F11, Home/End, PageUp/Down, Space, Arrows)
  useEffect(() => {
    const unregisterKeys = registerDocumentKeyHandler(tab.doc_id, (e, ctx) => {
      const lower = e.key.toLowerCase();
      if (overviewOpen) return false;
      if (lower === 'o' && !ctx.mod && !e.altKey && !e.shiftKey && !ctx.isEditable && latestRef.current.ready) {
        if (presentationOpen || !info?.page_count) return false;
        e.preventDefault();
        if (!e.repeat) setOverviewOpen(true);
        return true;
      }

      if (ctx.mod && lower === 'f') {
        if (!latestRef.current.ready) return false;
        e.preventDefault();
        search.openSearchAndFocus();
        return true;
      }

      if (e.key === 'F3' && !ctx.mod && !e.altKey) {
        if (!latestRef.current.ready) return false;
        e.preventDefault();
        search.handleF3Step(e.shiftKey ? -1 : 1);
        return true;
      }

      if (isPropertiesShortcut(e, ctx)) {
        if (!latestRef.current.ready) return false;
        e.preventDefault();
        setPropertiesOpen((v) => !v);
        return true;
      }

      if (ctx.mod && !e.shiftKey && !e.altKey && lower === 'p') {
        if (!latestRef.current.ready) return false;
        e.preventDefault();
        void docActions.handlePrintPdf();
        return true;
      }

      if (!latestRef.current.ready || ctx.isEditable) return false;

      if (ctx.mod && !e.shiftKey && !e.altKey && lower === 'b') {
        e.preventDefault();
        toggleSidebar();
        return true;
      }

      if (ctx.mod && lower === 'g') {
        e.preventDefault();
        setGotoOpen((open) => !open);
        return true;
      }

      if (bookmarkRef.current.available && isAddBookmarkShortcut(e, ctx.mod)) {
        e.preventDefault();
        bookmarkRef.current.add();
        return true;
      }

      if (e.altKey && !ctx.mod && e.key === 'ArrowLeft') {
        e.preventDefault();
        nav.goBack();
        return true;
      }

      if (e.altKey && !ctx.mod && e.key === 'ArrowRight') {
        e.preventDefault();
        nav.goForward();
        return true;
      }

      if (e.key === 'F5' && !ctx.mod && !e.altKey) {
        e.preventDefault();
        setPresentationOpen((v) => !v);
        return true;
      }

      if (e.key === 'F11' && !ctx.mod && !e.altKey) {
        e.preventDefault();
        setZenMode(!useAppStore.getState().zenMode);
        return true;
      }

      if (isZoomInShortcut(e)) {
        e.preventDefault();
        applyZoom(stepPdfZoom(latestRef.current.zoom, 1));
        emitZoomFeedback(`${Math.round(latestRef.current.zoom * 100)}%`);
        return true;
      }
      if (isZoomOutShortcut(e)) {
        e.preventDefault();
        applyZoom(stepPdfZoom(latestRef.current.zoom, -1));
        emitZoomFeedback(`${Math.round(latestRef.current.zoom * 100)}%`);
        return true;
      }
      if (isZoomResetShortcut(e)) {
        e.preventDefault();
        fitHandlersRef.current.resetZoom();
        emitZoomFeedback(`${Math.round(latestRef.current.zoom * 100)}%`);
        return true;
      }

      if (ctx.mod || e.altKey) return false;

      const total = info?.page_count ?? 0;

      if (e.key === '[' || e.key === '【' || e.code === 'BracketLeft') {
        e.preventDefault();
        rotateBy(-90);
        return true;
      }
      if (e.key === ']' || e.key === '】' || e.code === 'BracketRight') {
        e.preventDefault();
        rotateBy(90);
        return true;
      }
      if (lower === 'h' || e.code === 'KeyH') {
        e.preventDefault();
        setRegionCopyMode(false);
        setInteractionMode('hand');
        return true;
      }
      if (lower === 'v' || e.code === 'KeyV') {
        e.preventDefault();
        setRegionCopyMode(false);
        setInteractionMode('select');
        return true;
      }
      if (lower === 'g' || e.code === 'KeyG') {
        e.preventDefault();
        setReadingGuideOpen((v) => !v);
        return true;
      }
      if (e.key === 'Home' && total > 0) {
        e.preventDefault();
        nav.navigateWithHistory(0);
        return true;
      }
      if (e.key === 'End' && total > 0) {
        e.preventDefault();
        nav.navigateWithHistory(total - 1);
        return true;
      }
      if (e.key === 'PageDown') {
        e.preventDefault();
        if (isContinuousLayout && stageRef.current) {
          userScrollRef.current = progress.reserve();
          stageRef.current.scrollTop += Math.max(
            200,
            Math.round(stageRef.current.clientHeight * 0.85),
          );
        } else {
          nav.scrollOrStepPaged(1);
        }
        return true;
      }
      if (e.key === 'PageUp') {
        e.preventDefault();
        if (isContinuousLayout && stageRef.current) {
          userScrollRef.current = progress.reserve();
          stageRef.current.scrollTop -= Math.max(
            200,
            Math.round(stageRef.current.clientHeight * 0.85),
          );
        } else {
          nav.scrollOrStepPaged(-1);
        }
        return true;
      }
      if (e.key === 'ArrowRight' && !isContinuousLayout) {
        e.preventDefault();
        nav.stepPage(1);
        return true;
      }
      if (e.key === 'ArrowLeft' && !isContinuousLayout) {
        e.preventDefault();
        nav.stepPage(-1);
        return true;
      }
      if (e.key === ' ' && !e.repeat && !isInteractiveControlTarget(ctx.originTarget)) {
        e.preventDefault();
        spaceHeldRef.current = true;
        spaceDraggedRef.current = false;
        if (spaceHoldTimerRef.current !== null) {
          window.clearTimeout(spaceHoldTimerRef.current);
        }
        spaceHoldTimerRef.current = window.setTimeout(() => {
          spaceHoldTimerRef.current = null;
          if (spaceHeldRef.current) {
            setSpaceHandActive(true);
          }
        }, 160);
        return true;
      }
      if (e.key === ' ' && e.repeat && !isInteractiveControlTarget(ctx.originTarget)) {
        e.preventDefault();
        return true;
      }
      return false;
    });

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === ' ' && spaceHeldRef.current) {
        spaceHeldRef.current = false;
        if (spaceHoldTimerRef.current !== null) {
          window.clearTimeout(spaceHoldTimerRef.current);
          spaceHoldTimerRef.current = null;
        }
        setSpaceHandActive(false);
        if (
          !spaceDraggedRef.current &&
          latestRef.current.ready &&
          !isEditableTargetElement(e.target) &&
          !isInteractiveControlTarget(e.target)
        ) {
          if (isContinuousLayout && stageRef.current) {
            userScrollRef.current = progress.reserve();
            const delta = Math.max(200, Math.round(stageRef.current.clientHeight * 0.85));
            stageRef.current.scrollTop += e.shiftKey ? -delta : delta;
          } else {
            nav.scrollOrStepPaged(e.shiftKey ? -1 : 1);
          }
        }
        spaceDraggedRef.current = false;
      }
    };

    const onBlur = () => {
      if (spaceHeldRef.current) {
        spaceHeldRef.current = false;
        spaceDraggedRef.current = false;
        if (spaceHoldTimerRef.current !== null) {
          window.clearTimeout(spaceHoldTimerRef.current);
          spaceHoldTimerRef.current = null;
        }
        setSpaceHandActive(false);
      }
    };

    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      unregisterKeys();
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [
    isDocReady,
    overviewOpen,
    presentationOpen,
    isContinuousLayout,
    search.openSearchAndFocus,
    search.handleF3Step,
    toggleSidebar,
    nav.navigateWithHistory,
    nav.goBack,
    nav.goForward,
    nav.stepPage,
    nav.scrollOrStepPaged,
    info?.page_count,
    docActions.handlePrintPdf,
    applyZoom,
    rotateBy,
    setZenMode,
  ]);

  function handleStagePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    const el = stageRef.current;
    if (!el) return;
    if (e.target === el || e.pointerType === 'touch') userScrollRef.current = progress.reserve();
    if (e.button === 3) {
      e.preventDefault();
      nav.goBack();
      return;
    }
    if (e.button === 4) {
      e.preventDefault();
      nav.goForward();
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
    [],
  );

  const handleStageCopy = useCallback((e: ReactClipboardEvent<HTMLDivElement>) => {
    const sel = window.getSelection();
    const extracted = extractPdfSelectionText(sel, e.currentTarget);
    if (extracted !== null && e.clipboardData) {
      e.preventDefault();
      e.clipboardData.setData('text/plain', extracted);
    }
  }, []);

  async function writeClipboard(text: string, toastKey: string) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      showToast(t(toastKey));
    } catch {
      // Fallback ignored in restricted environments
    }
  }

  function handleStageScroll() {
    const el = stageRef.current;
    if (!el) return;
    const action = userScrollRef.current;
    userScrollRef.current = 0;
    const now = performance.now();
    lastScrollTsRef.current = now;
    recordPdfScrollSample(scrollMotionRef.current, el.scrollTop, now);
    if (selectionMenu) setSelectionMenu(null);
    if (nav.linkPeek) {
      nav.dismissLinkPeek();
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
    const recentJump = nav.programmaticJumpRef.current;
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
    nav.programmaticJumpRef.current = null;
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
      el.scrollTop - STAGE_PAD_PX + (el.clientHeight || viewportBox.height) * 0.35,
    );
    const foundRow = findRowAtOffset(continuousRowLayout.rowOffsets, probeY);
    const firstPageInRow = continuousRowLayout.rows[foundRow]?.[0] ?? 0;
    if (firstPageInRow !== currentPage) setCurrentPage(firstPageInRow);
  }

  function handleFitWidth() {
    const next = computeFitZoom('fit_width');
    if (next !== null) {
      applyZoom(next, undefined, 'fit_width');
    }
  }

  function handleFitPage() {
    const next = computeFitZoom('fit_page');
    if (next !== null) {
      applyZoom(next, undefined, 'fit_page');
    }
  }

  function handleResetZoom() {
    const pref = useAppStore.getState().defaultFitMode;
    if (pref === 'fit_width') {
      handleFitWidth();
    } else if (pref === 'fit_page') {
      handleFitPage();
    } else {
      applyZoom(1.0);
    }
  }

  const fitHandlersRef = useRef({
    fitWidth: handleFitWidth,
    fitPage: handleFitPage,
    actualSize: () => applyZoom(1.0),
    zoomIn: () => applyZoom(stepPdfZoom(latestRef.current.zoom, 1)),
    zoomOut: () => applyZoom(stepPdfZoom(latestRef.current.zoom, -1)),
    resetZoom: handleResetZoom,
    toggleSearch: search.toggleSearch,
    printPdf: () => void docActions.handlePrintPdf(),
    printing: docActions.printing,
    openProperties: () => setPropertiesOpen(true),
    fitMode,
  });
  fitHandlersRef.current = {
    fitWidth: handleFitWidth,
    fitPage: handleFitPage,
    actualSize: () => applyZoom(1.0),
    zoomIn: () => applyZoom(stepPdfZoom(latestRef.current.zoom, 1)),
    zoomOut: () => applyZoom(stepPdfZoom(latestRef.current.zoom, -1)),
    resetZoom: handleResetZoom,
    toggleSearch: search.toggleSearch,
    printPdf: () => void docActions.handlePrintPdf(),
    printing: docActions.printing,
    openProperties: () => setPropertiesOpen(true),
    fitMode,
  };

  useEffect(() => {
    notifyPrintCapabilityChanged();
  }, [docActions.printing]);

  useLayoutEffect(() => {
    return registerPrintCapability(pdfViewId, {
      print: () => fitHandlersRef.current.printPdf(),
      isPrinting: () => fitHandlersRef.current.printing,
    });
  }, [pdfViewId]);

  useLayoutEffect(() => {
    return registerZoomFitCapability(pdfViewId, {
      fitLabelKeys: {
        fit_width: 'pdf_viewer.fit_width',
        fit_page: 'pdf_viewer.fit_page',
        actual_size: 'viewport_fit.default_actual_size',
      },
      fitWidth: () => fitHandlersRef.current.fitWidth(),
      fitPage: () => fitHandlersRef.current.fitPage(),
      actualSize: () => fitHandlersRef.current.actualSize(),
      getActiveMode: () => fitHandlersRef.current.fitMode,
      zoomIn: () => fitHandlersRef.current.zoomIn(),
      zoomOut: () => fitHandlersRef.current.zoomOut(),
      resetZoom: () => fitHandlersRef.current.resetZoom(),
      getZoomLabel: () => `${Math.round(latestRef.current.zoom * 100)}%`,
    });
  }, [pdfViewId, fitMode]);

  useEffect(() => {
    return registerViewportFitController(tab.doc_id, {
      openProperties: () => fitHandlersRef.current.openProperties(),
      propertiesLabelKey: 'pdf_viewer.properties_title',
    });
  }, [tab.doc_id]);

  const paletteCommandsRef = useRef<() => ViewerPaletteCommand[]>(() => []);
  paletteCommandsRef.current = () => {
    if (!isDocReady || presentationOpen || overviewOpen) return [];
    return [
      {
        id: 'pdf-overview',
        label: t('pdf_viewer.overview'),
        shortcut: 'O',
        run: () => setOverviewOpen(true),
      },
      {
        id: 'pdf-split',
        label: t('pdf_viewer.split_pane_title'),
        keywords: 'split compare',
        run: () => setSplitOpen((v) => !v),
      },
      {
        inContextMenu: true,
        id: 'pdf-presentation',
        label: t('pdf_viewer.presentation_mode'),
        shortcut: 'F5',
        keywords: 'presentation fullscreen slide',
        run: () => setPresentationOpen(true),
      },
      {
        id: 'pdf-rotate-cw',
        label: t('pdf_viewer.rotate_cw'),
        shortcut: ']',
        keywords: 'rotate clockwise',
        run: () => rotateBy(90),
      },
      {
        id: 'pdf-rotate-ccw',
        label: t('pdf_viewer.rotate_ccw'),
        shortcut: '[',
        keywords: 'rotate counterclockwise',
        run: () => rotateBy(-90),
      },
      {
        id: 'pdf-reading-guide',
        label: t('pdf_viewer.reading_guide_tooltip'),
        shortcut: 'G',
        keywords: 'guide ruler focus',
        run: () => setReadingGuideOpen((v) => !v),
      },
      ...(pdfBookmarks.available ? [{
        ...addBookmarkCommand,
        label: t(addBookmarkCommand.label),
        keywords: 'bookmark',
        run: () => bookmarkRef.current.add(),
      }] : []),
    ];
  };

  useEffect(() => {
    return registerViewerCommandProvider(tab.doc_id, () => paletteCommandsRef.current());
  }, [tab.doc_id]);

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

  if (loadError && !info) {
    return (
      <div
        data-testid="pdf-load-error"
        role="alert"
        className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm"
      >
        <p className="text-[var(--ov-danger)]">{loadError}</p>
        <button
          type="button"
          data-testid="pdf-load-retry"
          onClick={() => void loadInfo()}
          className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs font-medium text-[var(--ov-fg)] hover:border-[var(--ov-fg)]"
        >
          {t('pdf_viewer.load_retry')}
        </button>
      </div>
    );
  }

  if (!info) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-[var(--ov-muted)]">
        {t('pdf_viewer.loading')}
      </div>
    );
  }

  if (!info.plugin_installed) {
    return (
      <PdfPluginInstallCard
        installing={docActions.installing}
        receivedBytes={docActions.receivedBytes}
        installError={docActions.installError}
        onInstallOnline={() => void docActions.handleInstallOnline()}
        onImportLocal={() => void docActions.handleImportLocal()}
      />
    );
  }

  if (info.password_required) {
    return (
      <PdfPasswordGate
        title={info.title || tab.metadata.title}
        submitting={docActions.unlocking}
        error={docActions.passwordError}
        onUnlock={docActions.handleUnlockPdf}
        onClearError={() => docActions.setPasswordError(null)}
      />
    );
  }

  const curSpreadRowIdx = isSpreadLayout ? findSpreadRowIndex(spreadRows, currentPage) : 0;
  const canStepPrev = isSpreadLayout ? curSpreadRowIdx > 0 : currentPage > 0;
  const canStepNext = isSpreadLayout
    ? curSpreadRowIdx + 1 < spreadRows.length
    : currentPage + 1 < info.page_count;

  const currentMetric = info.pages[currentPage];
  const currentPageLabel = currentMetric?.label?.trim();
  const hasDistinctLabel =
    Boolean(currentPageLabel) && currentPageLabel !== String(currentPage + 1);
  const readingProgressPct =
    info.page_count > 0
      ? Math.min(100, Math.max(0, Math.round(((currentPage + 1) / info.page_count) * 100)))
      : 0;
  const activeOutlineIdx =
    info.outline.length > 0 ? findActiveOutlineIndex(info.outline, currentPage) : -1;
  const activeChapterTitle =
    activeOutlineIdx >= 0 ? info.outline[activeOutlineIdx]?.title?.trim() ?? null : null;

  const nextCropContextKey = `${tab.doc_id}|${zoom}|${rotation}|${layout}|${trimMargins}`;
  if (cropContextKeyRef.current !== nextCropContextKey) {
    cropContextKeyRef.current = nextCropContextKey;
    cropCacheRef.current.clear();
  }
  const stabilizeCrop = (
    pageIdx: number,
    pageBounds: PageStageBounds | null,
  ): PdfRenderCrop | null => {
    if (!pageBounds) {
      cropCacheRef.current.delete(pageIdx);
      return null;
    }
    const prev = cropCacheRef.current.get(pageIdx);
    if (prev && shouldReuseViewportCrop(prev, pageBounds, viewportBox)) {
      return prev;
    }
    const next = computeNormalizedViewportCrop(pageBounds, viewportBox);
    if (!next) {
      cropCacheRef.current.delete(pageIdx);
      return null;
    }
    if (prev && prev.x === next.x && prev.y === next.y && prev.w === next.w && prev.h === next.h) {
      return prev;
    }
    cropCacheRef.current.set(pageIdx, next);
    return next;
  };
  const stageContentWidth = Math.max(
    viewportBox.width - STAGE_PAD_PX * 2,
    continuousRowLayout.maxWidth,
  );
  const spreadTotalWidth =
    layout === 'spread'
      ? visibleIndices.reduce((acc, idx, i) => {
          const { outerW } = getPageDisplayBox(idx);
          return acc + outerW + (i > 0 ? PAGE_GAP_PX : 0);
        }, 0)
      : 0;

  const sidebarOpen = sidebar !== 'none' && !zenMode;
  const sidebarPanelId = `pdf-sidebar-${tab.doc_id}`;


  return (
    <div onCopy={handleStageCopy} className="relative flex min-h-0 flex-1 flex-col">
      {/* Document-Specific Toolbar + Bottom Status Items */}
      <PdfViewerControls
        docId={tab.doc_id}
        interactionMode={interactionMode}
        onSetInteractionMode={(mode) => { progress.accept(); setRegionCopyMode(false); setInteractionMode(mode); }}
        regionCopyMode={regionCopyMode}
        onToggleRegionCopy={handleToggleRegionCopy}
        layout={layout}
        isSpreadLayout={isSpreadLayout}
        onSetLayout={(next) => { progress.accept(); setLayout(next); }}
        coverPage={coverPage}
        onToggleCoverPage={() => { progress.accept(); setCoverPage((v) => !v); }}
        paperTone={paperTone}
        onSetPaperTone={(tone) => { progress.accept(); setPaperTone(tone); }}
        trimMargins={trimMargins}
        onToggleTrimMargins={() => { progress.accept(); setTrimMargins((v) => !v); }}
        losslessRender={pdfLosslessRender}
        onToggleLosslessRender={handleToggleLosslessRender}
        canGoBack={nav.canGoBack}
        canGoForward={nav.canGoForward}
        onGoBack={nav.goBack}
        onGoForward={nav.goForward}
        onRotateBy={rotateBy}
        splitOpen={splitOpen}
        onToggleSplit={() =>
          setSplitOpen((prev) => {
            if (!prev) setSplitPage(currentPage);
            return !prev;
          })
        }
        readingGuideOpen={readingGuideOpen}
        onToggleReadingGuide={() => setReadingGuideOpen((v) => !v)}
        readingGuideBandPx={readingGuideBandPx}
        onCycleReadingGuideBand={() =>
          setReadingGuideBandPx((cur) => (cur === 44 ? 64 : cur === 64 ? 96 : 44))
        }
        onToggleOverview={presentationOpen ? undefined : () => setOverviewOpen(v => !v)}
        overviewOpen={overviewOpen}
        onOpenPresentation={() => { setOverviewOpen(false); setPresentationOpen(true); }}
        currentPage={currentPage}
        pageCount={info.page_count}
        currentPageLabel={currentPageLabel}
        hasDistinctLabel={hasDistinctLabel}
        canStepPrev={canStepPrev}
        canStepNext={canStepNext}
        onStepPage={nav.stepPage}
        onToggleGoto={() => setGotoOpen((open) => !open)}
        onOpenOutline={() => setSidebarTracked('outline')}
        onResetRotation={() => { progress.accept(); setRotation(0); }}
        activeChapterTitle={activeChapterTitle}
        rotation={rotation}
      />

      {/* Main On-Demand Edge-Arrow Sidebar + Floating-Overlay Reading Viewport */}
      <div
        className="ov-md-stage ov-pdf-stage relative flex min-h-0 flex-1 overflow-hidden"
        data-side={tocSide}
        data-open={sidebarOpen}
        style={{ '--toc-width': `min(${sidebarWidth}px, 75%)` } as React.CSSProperties}
      >
        {overviewOpen && !presentationOpen && info.pages.length > 0 && (
          <PdfPageOverview key={tab.doc_id} docId={tab.doc_id} pages={info.pages} current={currentPage}
            rotation={rotation} boxes={effectiveContentBoxes} onClose={() => setOverviewOpen(false)}
            onJump={(page) => {
              setOverviewOpen(false);
              if (page !== currentPage) nav.navigateWithHistory(page);
            }} />
        )}
        {!zenMode && (
          <button
            ref={tocToggleRef}
            type="button"
            data-testid="pdf-toc-toggle-btn"
            className="ov-md-toc-handle"
            aria-expanded={sidebarOpen}
            aria-controls={sidebarOpen ? sidebarPanelId : undefined}
            aria-label={t(sidebarOpen ? 'pdf_viewer.toc_close' : 'pdf_viewer.toc_open')}
            title={t(sidebarOpen ? 'pdf_viewer.toc_close' : 'pdf_viewer.toc_open')}
            onClick={toggleSidebar}
          >
            {(tocSide === 'left') !== sidebarOpen ? <IconChevronRight /> : <IconChevronLeft />}
          </button>
        )}

        {sidebarOpen && (
          <PdfSidebarPanel
            panelId={sidebarPanelId}
            panelRef={tocPanelRef}
            tocSide={tocSide}
            sidebarWidth={sidebarWidth}
            onSidebarWidthChange={setSidebarWidth}
            docId={tab.doc_id}
            mode={sidebar}
            onModeChange={setSidebarTracked}
            pages={info.pages}
            outline={info.outline}
            currentPage={currentPage}
            rotation={rotation}
            bookmarks={pdfBookmarks.items}
            bookmarkAvailable={pdfBookmarks.available}
            onRevealBookmark={pdfBookmarks.reveal}
            annotations={docActions.docAnnotations}
            annotationsLoading={docActions.annotationsLoading}
            attachments={info.attachments ?? []}
            searchQuery={search.searchQuery}
            searching={search.searching}
            searchMatches={search.searchMatches}
            searchTruncated={search.searchTruncated}
            searchScannedNoText={search.searchScannedNoText}
            activeMatchIdx={search.activeMatchIdx}
            onJumpPage={(pIdx, normY) => {
              nav.navigateWithHistory(pIdx, normY, true);
              closeSidebarWhenOverlay();
            }}
            splitActive={splitOpen}
            onJumpSplitPage={(pIdx) => setSplitPage(pIdx)}
            onAddCurrentBookmark={pdfBookmarks.add}
            onDeleteBookmark={id => pdfBookmarks.manage({kind: 'remove', id})}
            onClearBookmarks={() => pdfBookmarks.manage({kind: 'clear'})}
            bookmarkReview={pdfBookmarks.review}
            onOpenAttachment={
              onOpenUri ? (idx) => void docActions.handleOpenAttachment(idx) : undefined
            }
            onSaveAttachment={(idx) => void docActions.handleSaveAttachment(idx)}
            onSelectSearchMatch={(idx) => search.focusSearchMatch(search.searchMatches, idx)}
            onSearchQueryChange={search.handleQueryChange}
            onSearchSubmit={() => search.handleSearchEnter(false)}
          />
        )}

        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {/* Floating Search Pill Overlay (Ctrl+F, never shifts canvas) */}
          {search.searchOpen && (
            <PdfSearchBar
              searchInputRef={search.searchInputRef}
              searchQuery={search.searchQuery}
              searchCaseSensitive={search.searchCaseSensitive}
              searchWholeWord={search.searchWholeWord}
              searching={search.searching}
              searchProgress={search.searchProgress}
              searchMatchesCount={search.searchMatches.length}
              searchTruncated={search.searchTruncated}
              searchScannedNoText={search.searchScannedNoText}
              activeMatchIdx={search.activeMatchIdx}
              highlightsMuted={search.highlightsMuted}
              sidebar={sidebar}
              onQueryChange={search.handleQueryChange}
              onEnter={search.handleSearchEnter}
              onToggleCaseSensitive={search.toggleCaseSensitive}
              onToggleWholeWord={search.toggleWholeWord}
              onStopSearch={search.stopSearch}
              onStepHit={search.stepSearchHit}
              onToggleMuteHighlights={search.toggleMuteHighlights}
              onOpenSearchSidebar={() => setSidebarTracked('search')}
              onClose={search.closeSearchAndReset}
            />
          )}
          {/* Contextual Navigation Back/Forward Floating Pill (visible when history exists) */}
          {(nav.canGoBack || nav.canGoForward) && !zenMode && !presentationOpen && (
            <div
              data-testid="pdf-nav-pill"
              className="absolute bottom-4 start-4 z-30 flex items-center gap-0.5 rounded-full border border-[var(--ov-border)] bg-[var(--ov-bg-elevated,var(--ov-bg))]/95 p-0.5 shadow-lg backdrop-blur-md"
            >
              <button
                type="button"
                data-testid="pdf-nav-pill-back"
                title={t('pdf_viewer.nav_back')}
                aria-label={t('pdf_viewer.nav_back_short')}
                disabled={!nav.canGoBack}
                onClick={nav.goBack}
                className="ov-btn-ghost h-6 w-6 justify-center rounded-full p-0 disabled:opacity-35"
              >
                <IconChevronLeft size={13} />
              </button>
              <button
                type="button"
                data-testid="pdf-nav-pill-forward"
                title={t('pdf_viewer.nav_forward')}
                aria-label={t('pdf_viewer.nav_forward_short')}
                disabled={!nav.canGoForward}
                onClick={nav.goForward}
                className="ov-btn-ghost h-6 w-6 justify-center rounded-full p-0 disabled:opacity-35"
              >
                <IconChevronRight size={13} />
              </button>
            </div>
          )}
          {readingGuideOpen && (
            <PdfReadingGuideOverlay
              overlayRef={readingGuideOverlayRef}
              initialY={readingGuideYRef.current}
              bandHeightPx={readingGuideBandPx}
              isDarkSurface={resolvePdfPaperVisual(paperTone, theme).isDarkSurface}
            />
          )}
          {autoScrollAnchor && (
            <div
              data-testid="pdf-autoscroll-anchor"
              aria-hidden="true"
              style={{
                left: `${autoScrollAnchor.x}px`,
                top: `${autoScrollAnchor.y}px`,
                transform: 'translate(-50%, -50%)',
              }}
              className="pointer-events-none fixed z-40 flex h-7 w-7 items-center justify-center rounded-full border border-[var(--ov-accent)] bg-[var(--ov-bg)]/90 text-[10px] font-bold text-[var(--ov-accent)] shadow-md"
            >
              ↕
            </div>
          )}
          <div
            ref={stageRef}
            data-testid="pdf-viewport-stage"
            onContextMenu={e => {
              if (!e.defaultPrevented) contributeContextMenuItems(LAYOUT_BUTTONS.map(option => ({
                id: 'layout-' + option.id, group: { id: 'layout', label: t('pdf_viewer.section_layout') },
                label: t(option.key) + (layout === option.id ? ' ✓' : ''),
                run: () => { progress.accept(); setLayout(option.id); },
              })));
            }}
            data-pdf-reading-surface="main"
            onPointerDownCapture={() => setLastReadingSurface('main')}
            onClickCapture={() => setLastReadingSurface('main')}
            onFocusCapture={() => setLastReadingSurface('main')}
            onWheelCapture={() => setLastReadingSurface('main')}
            onContextMenuCapture={() => setLastReadingSurface('main')}
            onScroll={handleStageScroll}
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={endStagePan}
            onPointerCancel={endStagePan}
            onDoubleClick={handleStageDoubleClick}
            className={`relative min-h-0 flex-1 overflow-auto bg-[var(--ov-surface)] p-5 ${
              effectiveHandMode
                ? isDraggingPan
                  ? 'cursor-grabbing select-none'
                  : 'cursor-grab select-none'
                : ''
            }`}
          >
            {isContinuousLayout ? (
              <div
                ref={zoomCanvasRef}
                data-testid="pdf-zoom-canvas"
                style={{
                  position: 'relative',
                  height: `${continuousRowLayout.totalHeight}px`,
                  minWidth: `${continuousRowLayout.maxWidth}px`,
                }}
              >
                {visibleRowIndices.map((rIdx) => {
                  const rowPages = continuousRowLayout.rows[rIdx] ?? [];
                  const topPx = continuousRowLayout.rowOffsets[rIdx] ?? 0;
                  const rowW = continuousRowLayout.rowWidths[rIdx] ?? 0;
                  const rowStartLeft =
                    STAGE_PAD_PX + Math.max(0, (stageContentWidth - rowW) / 2);
                  let cursorLeft = rowStartLeft;

                  return (
                    <div
                      key={rIdx}
                      data-testid={`pdf-row-${rIdx}`}
                      style={{ position: 'absolute', insetInline: 0, top: `${topPx}px` }}
                      className="flex items-start justify-center gap-4"
                    >
                      {rowPages.map((pIdx) => {
                        const m = info.pages[pIdx];
                        const { fullW, fullH, outerW, trimBox, rotatedTrim } =
                          getPageDisplayBox(pIdx);
                        const pageFullLeft =
                          cursorLeft - (rotatedTrim ? Math.round(rotatedTrim.x * fullW) : 0);
                        const pageFullTop =
                          STAGE_PAD_PX +
                          topPx -
                          (rotatedTrim ? Math.round(rotatedTrim.y * fullH) : 0);
                        cursorLeft += outerW + PAGE_GAP_PX;

                        const viewportCrop = stabilizeCrop(
                          pIdx,
                          shouldUseCropRendering(m, zoom, rotation, dpr)
                            ? { left: pageFullLeft, top: pageFullTop, width: fullW, height: fullH }
                            : null,
                        );
                        const hits = search.highlightsMuted
                          ? EMPTY_HIGHLIGHTS
                          : (search.highlightsByPage.get(pIdx) ?? EMPTY_HIGHLIGHTS);

                        return (
                          <PdfPageSurface
                            key={pIdx}
                            docId={tab.doc_id}
                            metric={m}
                            zoom={zoom}
                            rotation={rotation}
                            handMode={effectiveHandMode}
                            regionCopyMode={regionCopyMode}
                            onRegionSelected={handleRegionSelected}
                            paperTone={paperTone}
                            theme={theme}
                            lossless={pdfLosslessRender}
                            contentBox={trimBox}
                            viewportCrop={viewportCrop}
                            nextReqId={nextReqId}
                            getMetadataDelayMs={getMetadataDelayMs}
                            getScrollRenderHint={getScrollRenderHint}
                            onHiPendingChange={onHiPendingChange}
                            highlights={hits}
                            landingFlashY={
                              nav.landingFlash && nav.landingFlash.pageIndex === pIdx
                                ? nav.landingFlash.normY
                                : null
                            }
                            pageLabel={t('pdf_viewer.page_number', { page: pIdx + 1 })}
                            onSelectionContextMenu={handleSelectionContextMenu}
                            onInternalLinkClick={nav.handleInternalLinkClick}
                            onInternalLinkHover={nav.handleInternalLinkHover}
                            onInternalLinkLeave={nav.handleInternalLinkLeave}
                            onExternalLinkClick={nav.handleExternalLinkClick}
                          />
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div
                ref={zoomCanvasRef}
                data-testid="pdf-zoom-canvas"
                className="flex min-h-full w-max min-w-full items-start justify-center gap-4 pb-8"
                style={
                  layout === 'spread' && spreadTotalWidth > 0
                    ? { minWidth: `${spreadTotalWidth}px` }
                    : undefined
                }
              >
                {visibleIndices.map((pIdx, slotIdx) => {
                  const m = info.pages[pIdx];
                  const { fullW, fullH, outerW, trimBox, rotatedTrim } =
                    getPageDisplayBox(pIdx);
                  let pageOuterLeft =
                    STAGE_PAD_PX + Math.max(0, (viewportBox.width - STAGE_PAD_PX * 2 - outerW) / 2);
                  if (layout === 'spread') {
                    const rowStart =
                      STAGE_PAD_PX +
                      Math.max(0, (viewportBox.width - STAGE_PAD_PX * 2 - spreadTotalWidth) / 2);
                    const prevW =
                      slotIdx > 0 ? getPageDisplayBox(visibleIndices[0]).outerW + PAGE_GAP_PX : 0;
                    pageOuterLeft = rowStart + prevW;
                  }
                  const pageFullLeft =
                    pageOuterLeft - (rotatedTrim ? Math.round(rotatedTrim.x * fullW) : 0);
                  const pageFullTop =
                    STAGE_PAD_PX - (rotatedTrim ? Math.round(rotatedTrim.y * fullH) : 0);
                  const viewportCrop = stabilizeCrop(
                    pIdx,
                    shouldUseCropRendering(m, zoom, rotation, dpr)
                      ? { left: pageFullLeft, top: pageFullTop, width: fullW, height: fullH }
                      : null,
                  );
                  const hits = search.highlightsMuted
                    ? EMPTY_HIGHLIGHTS
                    : (search.highlightsByPage.get(pIdx) ?? EMPTY_HIGHLIGHTS);
                  return (
                    <PdfPageSurface
                      key={pIdx}
                      docId={tab.doc_id}
                      metric={m}
                      zoom={zoom}
                      rotation={rotation}
                      handMode={effectiveHandMode}
                      regionCopyMode={regionCopyMode}
                      onRegionSelected={handleRegionSelected}
                      paperTone={paperTone}
                      theme={theme}
                      lossless={pdfLosslessRender}
                      contentBox={trimBox}
                      viewportCrop={viewportCrop}
                      nextReqId={nextReqId}
                      getScrollRenderHint={getScrollRenderHint}
                      onHiPendingChange={onHiPendingChange}
                      highlights={hits}
                      landingFlashY={
                        nav.landingFlash && nav.landingFlash.pageIndex === pIdx
                          ? nav.landingFlash.normY
                          : null
                      }
                      pageLabel={t('pdf_viewer.page_number', { page: pIdx + 1 })}
                      onSelectionContextMenu={handleSelectionContextMenu}
                      onInternalLinkClick={nav.handleInternalLinkClick}
                      onInternalLinkHover={nav.handleInternalLinkHover}
                      onInternalLinkLeave={nav.handleInternalLinkLeave}
                      onExternalLinkClick={nav.handleExternalLinkClick}
                    />
                  );
                })}
              </div>
            )}
          </div>
          {searchTrackMarkers.length > 0 && !presentationOpen && (
            <div
              data-testid="pdf-search-scrollbar-markers"
              role="group"
              aria-label={t('pdf_viewer.search_markers_label')}
              className="pointer-events-none absolute inset-y-2 end-0.5 z-20 w-2.5"
            >
              {searchTrackMarkers.map((marker) => (
                <button
                  key={`${marker.matchIndex}-${marker.active ? 'a' : 'n'}`}
                  type="button"
                  data-testid={marker.active ? 'pdf-search-marker-active' : 'pdf-search-marker'}
                  aria-label={t('pdf_viewer.page_number', { page: marker.pageIndex + 1 })}
                  title={t('pdf_viewer.page_number', { page: marker.pageIndex + 1 })}
                  onClick={() => search.focusSearchMatch(search.searchMatches, marker.matchIndex)}
                  style={{ top: `${(marker.ratio * 100).toFixed(2)}%` }}
                  className={`pointer-events-auto absolute inset-x-0 -translate-y-1/2 rounded-full transition-transform hover:scale-y-150 ${
                    marker.active
                      ? 'z-10 h-1.5 bg-[var(--ov-accent)]'
                      : 'h-1 bg-amber-400/85 dark:bg-amber-300/80'
                  }`}
                />
              ))}
            </div>
          )}
        </div>

        {/* Side-by-Side Comparison Split View */}
        {splitOpen && (
          <PdfSplitPane
            docId={tab.doc_id}
            pages={info.pages}
            pageIndex={splitPage}
            onActivate={() => setLastReadingSurface('split')}
            onSelectionContextMenu={handleSelectionContextMenu}
            onPageChange={(next) => setSplitPage(next)}
            mainCurrentPage={currentPage}
            onSyncFromMain={() => setSplitPage(currentPage)}
            onJumpMainToSplit={() => nav.navigateWithHistory(splitPage)}
            onClose={() => setSplitOpen(false)}
            rotation={rotation}
            paperTone={paperTone}
            theme={theme}
            lossless={pdfLosslessRender}
            contentBox={trimMargins ? (contentBoxes[splitPage] ?? null) : null}
            nextReqId={nextReqId}
            onExternalLinkClick={nav.handleExternalLinkClick}
          />
        )}
      </div>

      {/* Bottom 2px Reading Progress Micro-Indicator (physically separated from top tab strip) */}
      <div
        data-testid="pdf-progress-bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={readingProgressPct}
        title={`${readingProgressPct}%`}
        className="h-[2px] w-full shrink-0 bg-[var(--ov-border-subtle)]/40"
      >
        <div
          style={{ width: `${readingProgressPct}%` }}
          className="h-full bg-[var(--ov-log-info)] transition-[width] duration-150"
        />
      </div>

      {/* Immersive Fullscreen Presentation Mode (F5) */}
      {presentationOpen && (
        <PdfPresentationOverlay
          docId={tab.doc_id}
          pages={info.pages}
          pageIndex={currentPage}
          onPageChange={(next) => nav.jumpToPageDirect(next)}
          onExit={handleExitPresentation}
          rotation={rotation}
          paperTone={paperTone}
          theme={theme}
          lossless={pdfLosslessRender}
          nextReqId={nextReqId}
          onExternalLinkClick={nav.handleExternalLinkClick}
        />
      )}

      {/* Cross-Reference Hover Preview Card (Sioyek-style Peek / Portal) */}
      <PdfLinkPeekCard
        docId={tab.doc_id}
        peek={nav.linkPeek}
        rotation={rotation}
        paperTone={paperTone}
        theme={theme}
        pageLabel={nav.linkPeek ? info.pages[nav.linkPeek.targetPage]?.label : null}
        onMouseEnter={nav.handlePeekCardEnter}
        onMouseLeave={nav.handlePeekCardLeave}
        onJump={(targetPage, targetY) => {
          nav.dismissLinkPeek();
          nav.navigateWithHistory(targetPage, targetY, true);
        }}
        onOpenSplit={(targetPage) => {
          nav.dismissLinkPeek();
          setSplitOpen(true);
          setSplitPage(targetPage);
        }}
      />

      {regionCopyMode && (
        <div
          data-testid="pdf-region-copy-badge"
          role="status"
          aria-live="polite"
          className="ov-popover pointer-events-none fixed bottom-20 start-1/2 z-50 -translate-x-1/2 rounded-full px-3 py-1 text-xs font-medium text-[var(--ov-popover-fg)]"
        >
          {t(
            regionCopyPending
              ? 'pdf_viewer.region_copy_pending'
              : 'pdf_viewer.region_copy_active',
          )}
        </div>
      )}

      {/* Transient Feedback Toast */}
      {toastMessage && (
        <div
          data-testid="pdf-toast"
          role="status"
          aria-live="polite"
          className="ov-popover pointer-events-none fixed bottom-10 start-1/2 z-50 -translate-x-1/2 rounded-full px-3 py-1 text-xs font-medium text-[var(--ov-popover-fg)]"
        >
          {toastMessage}
        </div>
      )}

      {/* Selection Right-Click Context Menu */}
      <PdfSelectionContextMenu
        menu={selectionMenu}
        onCopyRaw={(txt) => void writeClipboard(txt, 'pdf_viewer.toast_copied')}
        onCopySmart={(txt) =>
          void writeClipboard(smartJoinPdfSelection(txt), 'pdf_viewer.toast_smart_copied')
        }
        onSearchSelection={(txt) => {
          const clean = smartJoinPdfSelection(txt).replace(/\s+/g, ' ').slice(0, 120);
          search.searchFromSelection(clean);
        }}
        onAddBookmark={pdfBookmarks.available ? (txt, pIdx) => {
          const clean = smartJoinPdfSelection(txt).slice(0, 80);
          pdfBookmarks.addSelection(pIdx, clean);
        } : undefined}
        onExcerptToCanvas={(txt, anchor) => {
          const clean = smartJoinPdfSelection(txt).slice(0, 2000);
          if (!clean.trim()) return;
          void appendDocRefToCanvas({
            title: tab.metadata.title,
            ...excerptSource(tab),
            sourceUri: tab.uri,
            viewerKind: 'pdf',
            excerpt: clean,
            lineHint: anchor.page_index + 1,
            anchor,
            defaults: {
              defaultNotebookTitle: t('notes.default_notebook'),
              defaultSectionTitle: t('notes.default_section'),
              defaultPageTitle: t('notes.default_page'),
            },
          });
        }}
        onClose={() => setSelectionMenu(null)}
      />

      {/* GoTo Page Popover (Ctrl+G or clicking page counter; supports Page Labels!) */}
      <PdfGoToPagePopover
        open={gotoOpen}
        currentPage={currentPage}
        pageCount={info.page_count}
        pages={info.pages}
        onJump={(target) => nav.navigateWithHistory(target)}
        onClose={() => setGotoOpen(false)}
      />

      {/* Document Properties Modal */}
      <PdfPropertiesModal
        open={propertiesOpen}
        info={info}
        currentPageMetric={currentMetric}
        fileSizeBytes={tab.metadata.size_bytes}
        signatures={signatureInfo}
        signaturesLoading={signaturesLoading}
        onClose={() => setPropertiesOpen(false)}
      />
    </div>
  );
}
