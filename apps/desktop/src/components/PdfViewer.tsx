import { consumePendingViewerJump, subscribeViewerJump, type ViewerJump } from '../utils/viewerJumpBus';
import { contributeContextMenuItems } from '../utils/contextMenuContributions';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { isPreviewDocId } from '../viewers/ViewerHostModeContext';
import { useTranslation } from 'react-i18next';
import { IconChevronLeft, IconChevronRight } from './Icons';
import { PdfPageSurface, type PdfSurfaceHighlightRect } from './pdf/PdfPageSurface';
import { PdfPasswordGate } from './pdf/PdfPasswordGate';
import { PdfPluginInstallCard } from './pdf/PdfPluginInstallCard';
import { PdfPageOverview } from './pdf/PdfPageOverview';
import type { PdfSelectionMenuState } from './pdf/PdfSelectionContextMenu';
import { PdfSidebarPanel, findActiveOutlineIndex } from './pdf/PdfSidebarPanel';
import { PdfSplitPane } from './pdf/PdfSplitPane';
import {
  PdfSearchTrackMarkers,
  PdfStageFloatingOverlays,
  PdfViewerModalsAndFeedback,
} from './pdf/PdfStageOverlays';
import { usePdfBookmarks } from './pdf/usePdfBookmarks';
import { usePdfDocumentLoader } from './pdf/usePdfDocumentLoader';
import { usePdfRegionCopy } from './pdf/usePdfRegionCopy';
import { usePdfShortcuts } from './pdf/usePdfShortcuts';
import { findRowAtOffset, usePdfStageInteractions } from './pdf/usePdfStageInteractions';
import { addBookmarkCommand } from '../viewers/bookmarkCapability';
import {
  notifyPrintCapabilityChanged,
  registerPrintCapability,
} from '../viewers/printCapability';
import { subscribeViewerEvents } from '../services/viewerEvents';
import { PdfViewerControls, LAYOUT_BUTTONS } from './pdf/PdfViewerControls';
import {
  PDF_CSS_PT_SCALE,
  clampPdfZoom,
  computeFullPageRenderScale,
  computeNormalizedViewportCrop,
  useDevicePixelRatio,
  getRotatedPageCssSize,
  getRotatedPagePts,
  normalizeRotation,
  shouldReuseViewportCrop,
  shouldUseCropRendering,
  stepPdfZoom,
  transformRectForRotation,
  type PageStageBounds,
  type PdfRotation,
  PDF_FAST_SCROLL_SETTLE_MS,
  createPdfScrollMotion,
  isPdfFastScrolling,
  type PdfScrollRenderHint,
  type ViewportBox,
} from './pdf/pdfGeometry';
import {
  buildSpreadRows,
  findSpreadRowIndex,
  neighborPrefetchPages,
  unifySpreadPairContentBoxes,
} from './pdf/pdfReadingHelpers';
import { PDFIUM_PLUGIN_ID, usePdfDocumentActions } from './pdf/usePdfDocumentActions';
import { usePdfNavigation } from './pdf/usePdfNavigation';
import { usePdfSearch } from './pdf/usePdfSearch';
import { decodePdfSearchProgress } from '../services/pdfClient';
import { engineClient, nextEngineRequestId } from '../services/engineClient';
import { getViewerState, useAppStore } from '../store/appStore';
import {
  DISMISS_PRIORITY,
  registerDismissible,
} from '../utils/shortcut';
import { registerViewerFlusher } from '../utils/viewerFlush';
import { useReadingProgress } from '../utils/readingProgress';
import {
  notifyNavigationCapabilityChanged,
  registerNavigationCapability,
} from '../viewers/navigationCapability';
import { registerPropertiesCapability } from '../viewers/propertiesCapability';
import { registerZoomFitCapability } from '../viewers/zoomFitCapability';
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

  // Middle-click auto-scroll state (PDF-02).
  const [autoScrollAnchor, setAutoScrollAnchor] = useState<{ x: number; y: number } | null>(null);
  const startAutoScrollLoopRef = useRef<(anchor: { x: number; y: number } | null) => void | (() => void)>(() => undefined);
  useEffect(() => startAutoScrollLoopRef.current(autoScrollAnchor), [autoScrollAnchor]);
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

  const {
    regionCopyMode,
    setRegionCopyMode,
    regionCopyPending,
    handleToggleRegionCopy,
    handleRegionSelected,
  } = usePdfRegionCopy({
    docId: tab.doc_id,
    info,
    detailsReady,
    rotation,
    showToast,
    t,
  });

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

  const { loadInfo } = usePdfDocumentLoader({
    docId: tab.doc_id,
    setInfo,
    setDetailsReady,
    setLoadError,
    setCurrentPage,
    t,
  });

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

  usePdfShortcuts({
    docId: tab.doc_id,
    pageCount: info?.page_count,
    isDocReady,
    overviewOpen,
    presentationOpen,
    isContinuousLayout,
    stageRef,
    latestRef,
    fitHandlersRef,
    bookmarkRef,
    userScrollRef,
    spaceHeldRef,
    spaceDraggedRef,
    spaceHoldTimerRef,
    progress,
    setOverviewOpen,
    setPropertiesOpen,
    setGotoOpen,
    setPresentationOpen,
    setRegionCopyMode,
    setInteractionMode,
    setReadingGuideOpen,
    setSpaceHandActive,
    setZenMode,
    toggleSidebar,
    openSearchAndFocus: search.openSearchAndFocus,
    handleF3Step: search.handleF3Step,
    handlePrintPdf: docActions.handlePrintPdf,
    goBack: nav.goBack,
    goForward: nav.goForward,
    navigateWithHistory: nav.navigateWithHistory,
    stepPage: nav.stepPage,
    scrollOrStepPaged: nav.scrollOrStepPaged,
    applyZoom,
    rotateBy,
  });

  const {
    startAutoScrollLoop,
    handleStagePointerDown,
    handleStagePointerMove,
    endStagePan,
    handleSelectionContextMenu,
    handleStageCopy,
    handleStageScroll,
    handleStageDoubleClick,
  } = usePdfStageInteractions({
    docId: tab.doc_id,
    stagePadPx: STAGE_PAD_PX,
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
    programmaticJumpRef: nav.programmaticJumpRef,
    stepPageRef: nav.stepPageRef,
    latestRef,
    linkPeek: nav.linkPeek,
    progress,
    setSpaceHandActive,
    setIsDraggingPan,
    setAutoScrollAnchor,
    setViewportBox,
    setCurrentPage,
    setSelectionMenu,
    dismissLinkPeek: nav.dismissLinkPeek,
    goBack: nav.goBack,
    goForward: nav.goForward,
    clearZoomPreview,
    computeFitZoom,
    applyZoom,
  });
  startAutoScrollLoopRef.current = startAutoScrollLoop;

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

  const navCapRef = useRef({
    canGoBack: false,
    canGoForward: false,
    goBack: () => {},
    goForward: () => {},
  });
  navCapRef.current = {
    canGoBack: nav.canGoBack,
    canGoForward: nav.canGoForward,
    goBack: nav.goBack,
    goForward: nav.goForward,
  };

  useEffect(() => {
    notifyNavigationCapabilityChanged();
  }, [nav.canGoBack, nav.canGoForward]);

  useLayoutEffect(() => {
    return registerNavigationCapability(pdfViewId, {
      canGoBack: () => navCapRef.current.canGoBack,
      canGoForward: () => navCapRef.current.canGoForward,
      goBack: () => navCapRef.current.goBack(),
      goForward: () => navCapRef.current.goForward(),
    });
  }, [pdfViewId]);

  useLayoutEffect(() => {
    return registerPropertiesCapability(pdfViewId, {
      openProperties: () => fitHandlersRef.current.openProperties(),
      propertiesLabelKey: 'pdf_viewer.properties_title',
    });
  }, [pdfViewId]);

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
          <PdfStageFloatingOverlays
            searchOpen={search.searchOpen}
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
            onCloseSearch={search.closeSearchAndReset}
            canGoBack={nav.canGoBack}
            canGoForward={nav.canGoForward}
            zenMode={zenMode}
            presentationOpen={presentationOpen}
            onGoBack={nav.goBack}
            onGoForward={nav.goForward}
            readingGuideOpen={readingGuideOpen}
            readingGuideOverlayRef={readingGuideOverlayRef}
            readingGuideInitialY={readingGuideYRef.current}
            readingGuideBandPx={readingGuideBandPx}
            paperTone={paperTone}
            theme={theme}
            autoScrollAnchor={autoScrollAnchor}
          />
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
          {!presentationOpen && (
            <PdfSearchTrackMarkers
              markers={searchTrackMarkers}
              searchMatches={search.searchMatches}
              onFocusMatch={search.focusSearchMatch}
            />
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

      <PdfViewerModalsAndFeedback
        tab={tab}
        info={info}
        currentPage={currentPage}
        currentMetric={currentMetric}
        rotation={rotation}
        paperTone={paperTone}
        theme={theme}
        lossless={pdfLosslessRender}
        readingProgressPct={readingProgressPct}
        presentationOpen={presentationOpen}
        linkPeek={nav.linkPeek}
        regionCopyMode={regionCopyMode}
        regionCopyPending={regionCopyPending}
        toastMessage={toastMessage}
        selectionMenu={selectionMenu}
        gotoOpen={gotoOpen}
        propertiesOpen={propertiesOpen}
        signatureInfo={signatureInfo}
        signaturesLoading={signaturesLoading}
        bookmarkAvailable={pdfBookmarks.available}
        nextReqId={nextReqId}
        onJumpDirect={nav.jumpToPageDirect}
        onExitPresentation={handleExitPresentation}
        onExternalLinkClick={nav.handleExternalLinkClick}
        onPeekCardEnter={nav.handlePeekCardEnter}
        onPeekCardLeave={nav.handlePeekCardLeave}
        onDismissLinkPeek={nav.dismissLinkPeek}
        onNavigateWithHistory={nav.navigateWithHistory}
        onOpenSplitAtPage={(targetPage) => {
          setSplitOpen(true);
          setSplitPage(targetPage);
        }}
        onWriteClipboard={writeClipboard}
        onSearchSelection={search.searchFromSelection}
        onAddSelectionBookmark={pdfBookmarks.addSelection}
        setSelectionMenu={setSelectionMenu}
        setGotoOpen={setGotoOpen}
        setPropertiesOpen={setPropertiesOpen}
      />
    </div>
  );
}
