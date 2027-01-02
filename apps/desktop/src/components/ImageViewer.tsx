import { appendDocRefToCanvas, excerptSource } from '../services/notesBridge';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent,
  type WheelEvent,
} from 'react';
import { isPreviewDocId } from '../viewers/ViewerHostModeContext';
import { registerPrintCapability } from '../viewers/printCapability';
import { useTranslation } from 'react-i18next';
import {
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconFilmstrip,
  IconPause,
  IconPlay,
  IconPresentation,
  IconReset,
  IconRotateCcw,
  IconRotateCw,
} from './Icons';
import { ViewerStatusItems } from './ShellSlots';
import { ViewerDocumentBar } from './ViewerDocumentBar';
import { ViewerMoreMenu } from './ViewerMoreMenu';
import { ViewerStepper } from './ViewerStepper';
import { ImageAnimationBar } from './image/ImageAnimationBar';
import { ImageContextMenu } from './image/ImageContextMenu';
import { ImageExifSidebar } from './image/ImageExifSidebar';
import { ImageFilmstrip } from './image/ImageFilmstrip';
import { computeMinimapMetrics, ImageMinimap } from './image/ImageMinimap';
import { ImageViewMenu } from './image/ImageViewMenu';
import { drawImageElement, EXCERPT_PICTURE_EDGE, renderImageElementToRgba, thumbnailOf } from './image/imageClipboard';
import { recordViewerFirstContentPaint } from '../utils/perfTrace';
import {
  canUseThumbBlobCache,
  getHeldSiblingWindow,
  getPredecodedView,
  heldAfterAnswer,
  holdSiblingWindow,
  MAX_PREDECODED_VIEW_PIXELS,
  noteSiblingStep,
  predecodeSiblingView,
  SIBLING_WINDOW_RADIUS,
  siblingAt,
  siblingCandidates,
  siblingPosition,
  siblingWindowKey,
  takeSkippedSiblingStep,
  thumbCacheKey,
  type HeldSiblingWindow,
} from './image/imageDirectoryCache';
import {
  MIN_IMAGE_SCALE,
  canImagePan,
  clampImagePan,
  clampImageScale,
  computeImageFitTransform,
  computeVisibleImageTiles,
  computeWheelZoomFactor,
  minImageScaleFor,
  normalizeRotation,
  pinchGeometry,
  parsePersistedImageState,
  resolveStageBackdropStyle,
  computeRulerMetrics,
  imagePixelToScreenPoint,
  normalizedCenterFromTransform,
  transformFromNormalizedCenter,
  screenPointToClampedImagePixel,
  screenPointToImagePixel,
  shouldRenderCheckerboard,
  type TileCoord,
} from './image/imageGeometry';
import { useImageSessionPrefs } from './image/imageSessionPrefs';
import { buildImageAssetUrl, engineClient, nextEngineRequestId } from '../services/engineClient';
import {
  notifyBlockedSourceFromResponse,
  notifySourceChangedBlocked,
} from '../services/externalChangeRegistry';
import { prefersReducedMotion } from '../utils/motion';
import { getViewerState, useAppStore } from '../store/appStore';
import { useImageCompareStore, type ComparePaneRole } from '../store/imageCompareStore';
import { formatResourceUriLocation } from '../utils/resourceUri';
import {
  DISMISS_PRIORITY,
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
import { registerZoomFitCapability } from '../viewers/zoomFitCapability';
import {
  registerViewerCommandProvider,
  type ViewerPaletteCommand,
} from '../utils/commandRegistry';
import type {
  DocOpenResponse,
  ImageCheckerMode,
  ImageDocumentInfo,
  ImageFitKind,
  ImageSiblingItem,
  ImageSiblingWindow,
  ImageSiblingWindowArgs,
  ImageTabViewState,
} from '../types/engine';
import type { ImageSlideshowIntervalSec, ImageWheelAction } from '../types/image';

const TILE_GESTURE_SETTLE_MS = 90;
const WHEEL_NAV_COOLDOWN_MS = 120;
const SLIDESHOW_INTERVALS: readonly ImageSlideshowIntervalSec[] = [2, 3, 5, 10];

interface ImageViewerProps {
  tab: DocOpenResponse;
  onNavigateUri: (uri: string, fallbackUris?: string[]) => void;
  onReloadTab?: (docId: number) => void;
  onCloseTab?: (docId: number) => void;
  onOpenWithDefaultApp?: (uri: string) => void;
}

function nextCheckerMode(cur: ImageCheckerMode): ImageCheckerMode {
  if (cur === 'auto') return 'on';
  if (cur === 'on') return 'off';
  return 'auto';
}

interface WebImageDecoderInstance {
  tracks: {
    ready: Promise<void>;
    selectedTrack: { frameCount: number } | null;
  };
  decode: (opts: { frameIndex: number }) => Promise<{
    image: CanvasImageSource & { close(): void; duration?: number | null };
  }>;
  close: () => void;
}

type WebImageDecoderCtor = new (init: {
  data: BufferSource;
  type: string;
}) => WebImageDecoderInstance;

function mimeForAnimFormat(fmt: string): string {
  const upper = fmt.toUpperCase();
  if (upper === 'WEBP') return 'image/webp';
  if (upper === 'PNG') return 'image/png';
  if (upper === 'AVIF') return 'image/avif';
  return 'image/gif';
}

function toHexByte(n: number): string {
  return n.toString(16).padStart(2, '0').toUpperCase();
}

function loadOffscreenImage(src: string): Promise<HTMLImageElement | null> {
  if (typeof Image === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

export function ImageViewer({
  tab,
  onNavigateUri,
  onReloadTab,
  onOpenWithDefaultApp,
}: ImageViewerProps) {
  const { t, i18n } = useTranslation('common');
  const stageRef = useRef<HTMLDivElement | null>(null);
  const transformLayerRef = useRef<HTMLDivElement | null>(null);
  const minimapViewportRef = useRef<HTMLDivElement | null>(null);
  const lastTileSignatureRef = useRef<string>('');
  const loadedTilesRef = useRef<Set<string>>(new Set());
  const prevTilesRef = useRef<TileCoord[]>([]);
  const baseImgRef = useRef<HTMLImageElement | null>(null);
  const originalImgRef = useRef<HTMLImageElement | null>(null);
  const animCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const animDecoderRef = useRef<WebImageDecoderInstance | null>(null);
  const animDecoderPromiseRef = useRef<Promise<WebImageDecoderInstance | null> | null>(null);
  const animDecoderEpochRef = useRef<number>(0);
  const animSeqRef = useRef<number>(0);
  const eyedropperCacheRef = useRef<{
    key: string;
    canvas: HTMLCanvasElement;
    scaleX: number;
    scaleY: number;
  } | null>(null);
  const moreMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const inertiaRafRef = useRef<number | null>(null);
  const tileSettleTimerRef = useRef<number | null>(null);
  const deferTileCommitRef = useRef<boolean>(false);
  const mountPerfRef = useRef<number>(performance.now());
  const firstFrameRecordedRef = useRef<boolean>(false);
  const dragRef = useRef<{
    active: boolean;
    lastX: number;
    lastY: number;
    vx: number;
    vy: number;
  }>({ active: false, lastX: 0, lastY: 0, vx: 0, vy: 0 });
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{
    distance: number;
    cx: number;
    cy: number;
    scale: number;
  } | null>(null);

  const savedView =
    getViewerState<ImageTabViewState>(tab.doc_id) ??
    parsePersistedImageState(tab.view_state);

  const rawInfoRef = useRef<ImageDocumentInfo | null>(null);
  const [info, setInfo] = useState<ImageDocumentInfo | null>(null);
  const [infoError, setInfoError] = useState<boolean>(false);
  const [loadNonce, setLoadNonce] = useState<number>(0);
  const [animFailed, setAnimFailed] = useState<boolean>(false);
  // IMG-03: this pane is in a two-image split view (the only compare state;
  // single-image and mixed splits take none of the paths below).
  const compareRole = useAppStore((s): ComparePaneRole | null =>
    s.secondaryDocId === null
      ? null
      : s.activeDocId === tab.doc_id
        ? 'primary'
        : s.secondaryDocId === tab.doc_id
          ? 'secondary'
          : null,
  );
  const compareActive = useAppStore((s) => {
    if (s.secondaryDocId === null) return false;
    const otherId =
      s.activeDocId === tab.doc_id
        ? s.secondaryDocId
        : s.secondaryDocId === tab.doc_id
          ? s.activeDocId
          : null;
    if (otherId === null) return false;
    return s.tabs.find((t) => t.doc_id === otherId)?.viewer_kind === 'image';
  });
  const compareEnabled = useImageCompareStore((s) => s.enabled);
  const sortMode = useImageSessionPrefs((s) => s.sortMode);
  const setSortMode = useImageSessionPrefs((s) => s.setSortMode);
  const siblingLocale = i18n.language;
  // The engine keeps the order of the directory's images; this is the window of it around the
  // open one. Stepping, the counter and the filmstrip all read positions of the whole order.
  const [siblingWindow, setSiblingWindow] = useState<HeldSiblingWindow | null>(() =>
    getHeldSiblingWindow(tab.uri, sortMode, siblingLocale),
  );
  // A window of another order is still shown until its successor arrives, but not stepped in.
  const siblingOrderReady =
    siblingWindow !== null &&
    siblingWindow.sort === sortMode &&
    siblingWindow.locale === siblingLocale;
  const siblingTotal = siblingWindow?.total ?? 0;
  const hasSiblings = siblingTotal > 1;
  const currentSiblingPosition = useMemo(
    () => siblingPosition(siblingWindow, tab.uri),
    [siblingWindow, tab.uri],
  );
  const siblingJumpSeqRef = useRef<number>(0);
  /** Requests for a window the engine has not answered yet. */
  const siblingRequestsRef = useRef<Set<number>>(new Set());
  const askSiblingWindow = useCallback(
    (args: ImageSiblingWindowArgs): Promise<ImageSiblingWindow> => {
      const requestId = nextEngineRequestId();
      const pending = siblingRequestsRef.current;
      pending.add(requestId);
      return engineClient
        .imageSiblingWindow(tab.doc_id, args, requestId)
        .finally(() => pending.delete(requestId));
    },
    [tab.doc_id],
  );
  const [scale, setScale] = useState<number>(savedView?.scale ?? 1);
  const [tx, setTx] = useState<number>(savedView?.tx ?? 450);
  const [ty, setTy] = useState<number>(savedView?.ty ?? 310);
  const [tileTransform, setTileTransform] = useState<{
    scale: number;
    tx: number;
    ty: number;
  }>(() => ({
    scale: savedView?.scale ?? 1,
    tx: savedView?.tx ?? 450,
    ty: savedView?.ty ?? 310,
  }));
  // Prevent a spurious scale=1 tile/0/* burst on the commit where imageGetInfo
  // sets `info` before the initial fit transform is committed.
  const [transformReadyDocId, setTransformReadyDocId] = useState<number | null>(() =>
    savedView ? tab.doc_id : null,
  );
  const [rotation, setRotation] = useState<number>(normalizeRotation(savedView?.rotation ?? 0));
  const [flipH, setFlipH] = useState<boolean>(savedView?.flipH ?? false);
  const [flipV, setFlipV] = useState<boolean>(savedView?.flipV ?? false);
  const stageBg = useImageSessionPrefs((s) => s.stageBg);
  const setStageBg = useImageSessionPrefs((s) => s.setStageBg);
  const checkerMode = useImageSessionPrefs((s) => s.checkerMode);
  const setCheckerMode = useImageSessionPrefs((s) => s.setCheckerMode);
  const [pixelated, setPixelated] = useState<boolean>(savedView?.pixelated ?? false);
  const showFilmstrip = useImageSessionPrefs((s) => s.filmstripOpen);
  const setShowFilmstrip = useImageSessionPrefs((s) => s.setFilmstripOpen);
  const showInfo = useImageSessionPrefs((s) => s.infoOpen);
  const setShowInfo = useImageSessionPrefs((s) => s.setInfoOpen);
  const wheelAction = useImageSessionPrefs((s) => s.wheelAction);
  const wheelActionHydrated = useImageSessionPrefs((s) => s.wheelActionHydrated);
  const setWheelAction = useImageSessionPrefs((s) => s.setWheelAction);
  const slideshowIntervalSec = useImageSessionPrefs((s) => s.slideshowIntervalSec);
  const setSlideshowIntervalSec = useImageSessionPrefs((s) => s.setSlideshowIntervalSec);
  const lastNavDirection = useImageSessionPrefs((s) => s.lastNavDirection);
  const setLastNavDirection = useImageSessionPrefs((s) => s.setLastNavDirection);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [slideshowActive, setSlideshowActive] = useState<boolean>(false);
  const [slideshowPaused, setSlideshowPaused] = useState<boolean>(false);
  const [predecodedFallbackFailed, setPredecodedFallbackFailed] = useState<boolean>(false);
  const [decodedOriginal, setDecodedOriginal] = useState<string | null>(null);
  const wheelNavLastAtRef = useRef<number>(0);
  const [openToolbarMenu, setOpenToolbarMenu] = useState<'none' | 'more'>('none');
  const [baseImgLoaded, setBaseImgLoaded] = useState<boolean>(false);
  const [imageLoadError, setImageLoadError] = useState<boolean>(false);
  const [showLoadingHint, setShowLoadingHint] = useState<boolean>(false);
  const [hudText, setHudText] = useState<string | null>(null);
  const [contextMenuPos, setContextMenuPos] = useState<{ x: number; y: number } | null>(null);
  // QA-05: animated images start paused under prefers-reduced-motion.
  const [animPaused, setAnimPaused] = useState<boolean>(() => prefersReducedMotion());
  const [animFrameIndex, setAnimFrameIndex] = useState<number>(0);
  const [animFrameCount, setAnimFrameCount] = useState<number | null>(null);
  const [animCanvasReady, setAnimCanvasReady] = useState<boolean>(false);
  const animPlayTimerRef = useRef<number | null>(null);
  const animFrameIndexRef = useRef<number>(0);
  const animFrameCountRef = useRef<number | null>(null);
  animFrameIndexRef.current = animFrameIndex;
  animFrameCountRef.current = animFrameCount;
  const [eyedropperLocked, setEyedropperLocked] = useState<boolean>(false);
  // IMG-02: non-mutating pixel ruler & distance measuring overlay (original image coords).
  const [rulerActive, setRulerActive] = useState<boolean>(false);
  const [tiffPage, setTiffPage] = useState<number>(0);
  const [tiffPageReqId, setTiffPageReqId] = useState<number>(0);
  const tiffPageReqIdRef = useRef<number>(0);
  const [tiffPageError, setTiffPageError] = useState<boolean>(false);
  const tiffNavRef = useRef<((delta: number) => boolean) | null>(null);
  const [rulerStart, setRulerStart] = useState<{ x: number; y: number } | null>(null);
  const [rulerEnd, setRulerEnd] = useState<{ x: number; y: number } | null>(null);
  const [rulerHover, setRulerHover] = useState<{ x: number; y: number } | null>(null);
  const rulerDraggingRef = useRef<boolean>(false);
  const rulerDownClientRef = useRef<{ x: number; y: number } | null>(null);
  const rulerStartRef = useRef<{ x: number; y: number } | null>(null);
  const rulerEndRef = useRef<{ x: number; y: number } | null>(null);
  const rulerHoverRef = useRef<{ x: number; y: number } | null>(null);
  const rulerLineBgRef = useRef<SVGLineElement | null>(null);
  const rulerLineFgRef = useRef<SVGLineElement | null>(null);
  const rulerDotStartRef = useRef<SVGCircleElement | null>(null);
  const rulerDotEndRef = useRef<SVGCircleElement | null>(null);
  rulerStartRef.current = rulerStart;
  rulerEndRef.current = rulerEnd;
  rulerHoverRef.current = rulerHover;

  const clearRulerPoints = useCallback(() => {
    rulerDraggingRef.current = false;
    rulerDownClientRef.current = null;
    rulerStartRef.current = null;
    rulerEndRef.current = null;
    rulerHoverRef.current = null;
    setRulerStart(null);
    setRulerEnd(null);
    setRulerHover(null);
  }, []);

  const toggleRuler = useCallback(() => {
    setRulerActive((prev) => {
      const next = !prev;
      if (next) {
        setEyedropperLocked(false);
      } else {
        clearRulerPoints();
      }
      return next;
    });
  }, [clearRulerPoints]);

  const toggleEyedropper = useCallback(() => {
    setEyedropperLocked((prev) => {
      const next = !prev;
      if (next) {
        setRulerActive(false);
        clearRulerPoints();
      }
      return next;
    });
  }, [clearRulerPoints]);

  useEffect(() => {
    clearRulerPoints();
  }, [tab.doc_id, tiffPage, tiffPageError, info?.width, info?.height, clearRulerPoints]);
  useEffect(() => {
    if (!rulerActive) return;
    return registerDismissible(DISMISS_PRIORITY.MODE, () => {
      setRulerActive(false);
      clearRulerPoints();
      return true;
    });
  }, [rulerActive, clearRulerPoints]);
  const [altHeld, setAltHeld] = useState<boolean>(false);
  const [probeSample, setProbeSample] = useState<{
    x: number;
    y: number;
    hex: string | null;
    rgba: string | null;
  } | null>(null);
  const [heldTiles, setHeldTiles] = useState<TileCoord[]>([]);
  const hudTimerRef = useRef<number | null>(null);

  const initialFitKind: ImageFitKind = savedView?.fitKind
    ? savedView.fitKind
    : savedView
      ? savedView.fitMode
        ? 'window'
        : 'custom'
      : 'window';
  const [fitKind, setFitKind] = useState<ImageFitKind>(initialFitKind);
  const fitMode = fitKind !== 'custom';
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 900, h: 620 });

  const latestRef = useRef({
    scale,
    tx,
    ty,
    rotation,
    flipH,
    flipV,
    stageBg,
    checkerMode,
    pixelated,
    showFilmstrip,
    showInfo,
    fitMode,
    fitKind,
    ready: info !== null,
  });
  latestRef.current = {
    scale,
    tx,
    ty,
    rotation,
    flipH,
    flipV,
    stageBg,
    checkerMode,
    pixelated,
    showFilmstrip,
    showInfo,
    fitMode,
    fitKind,
    ready: info !== null,
  };

  const stopInertia = useCallback(() => {
    if (inertiaRafRef.current !== null) {
      window.cancelAnimationFrame(inertiaRafRef.current);
      inertiaRafRef.current = null;
      setTx(latestRef.current.tx);
      setTy(latestRef.current.ty);
    }
  }, []);

  const clearDeferredTileCommit = useCallback(() => {
    if (tileSettleTimerRef.current !== null) {
      window.clearTimeout(tileSettleTimerRef.current);
      tileSettleTimerRef.current = null;
    }
    deferTileCommitRef.current = false;
  }, []);

  const flushTileTransform = useCallback(() => {
    clearDeferredTileCommit();
    const cur = latestRef.current;
    setTileTransform((prev) =>
      prev.scale === cur.scale && prev.tx === cur.tx && prev.ty === cur.ty
        ? prev
        : { scale: cur.scale, tx: cur.tx, ty: cur.ty },
    );
  }, [clearDeferredTileCommit]);

  const scheduleDeferredTileTransform = useCallback(() => {
    deferTileCommitRef.current = true;
    if (tileSettleTimerRef.current !== null) {
      window.clearTimeout(tileSettleTimerRef.current);
    }
    tileSettleTimerRef.current = window.setTimeout(() => {
      tileSettleTimerRef.current = null;
      deferTileCommitRef.current = false;
      const cur = latestRef.current;
      setTileTransform((prev) =>
        prev.scale === cur.scale && prev.tx === cur.tx && prev.ty === cur.ty
          ? prev
          : { scale: cur.scale, tx: cur.tx, ty: cur.ty },
      );
    }, TILE_GESTURE_SETTLE_MS);
  }, []);

  useEffect(() => {
    if (deferTileCommitRef.current) return;
    setTileTransform((prev) =>
      prev.scale === scale && prev.tx === tx && prev.ty === ty
        ? prev
        : { scale, tx, ty },
    );
  }, [scale, tx, ty]);

  const flashHud = useCallback((label: string) => {
    setHudText(label);
    if (hudTimerRef.current !== null) {
      window.clearTimeout(hudTimerRef.current);
    }
    hudTimerRef.current = window.setTimeout(() => {
      setHudText(null);
      hudTimerRef.current = null;
    }, 900);
  }, []);

  const progress = useReadingProgress(tab.doc_id);
  const persistImageState = useCallback(async () => {
    const s = latestRef.current;
    if (!s.ready) return;
    const docId = tab.doc_id;
    const store = useAppStore.getState();
    const viewSnapshot: ImageTabViewState = {
      scale: s.scale,
      tx: s.tx,
      ty: s.ty,
      rotation: s.rotation,
      flipH: s.flipH,
      flipV: s.flipV,
      stageBg: s.stageBg,
      checkerMode: s.checkerMode,
      pixelated: s.pixelated,
      showFilmstrip: s.showFilmstrip,
      showInfo: s.showInfo,
      fitMode: s.fitMode,
      fitKind: s.fitKind,
    };
    store.setViewerState(docId, viewSnapshot as unknown as Record<string, unknown>);
    store.updateTabViewState(docId, viewSnapshot as unknown as Record<string, unknown>, s.scale);
    await progress.save(progress.current(), {
      anchor: null, zoom: s.scale, state: viewSnapshot as unknown as Record<string, unknown>,
    });
  }, [tab.doc_id, progress]);

  // IMG-03 linked compare. Publishing happens only from explicit user
  // transform actions (zoom/pan/fit below), never from a generic state
  // effect: a freshly stepped compare image loading its fit view must not
  // move the locked base, and applying a remote viewport must not echo back.
  const compareActiveRef = useRef(compareActive);
  compareActiveRef.current = compareActive;
  const infoRef = useRef(info);
  infoRef.current = info;
  const stageSizeRef = useRef(stageSize);
  stageSizeRef.current = stageSize;
  const appliedCompareSeqRef = useRef(0);
  const wasCompareActiveRef = useRef(compareActive);
  const compareDocIdRef = useRef(tab.doc_id);
  if (compareDocIdRef.current !== tab.doc_id) {
    compareDocIdRef.current = tab.doc_id;
    appliedCompareSeqRef.current = 0;
  }

  const publishCompareViewport = useCallback(
    (nextScale: number, nextTx: number, nextTy: number) => {
      if (!compareActiveRef.current) return;
      const store = useImageCompareStore.getState();
      if (!store.enabled) return;
      const curInfo = infoRef.current;
      if (!curInfo) return;
      const cur = latestRef.current;
      const stage = stageSizeRef.current;
      const center = normalizedCenterFromTransform(
        nextTx,
        nextTy,
        nextScale,
        cur.rotation,
        cur.flipH,
        cur.flipV,
        curInfo,
        stage.w,
        stage.h,
      );
      if (!center) return;
      const zoomFactor =
        store.zoomMode === 'actual'
          ? nextScale
          : nextScale /
            Math.max(
              0.0005,
              computeImageFitTransform(curInfo, cur.rotation, stage.w, stage.h, 'window')
                .scale,
            );
      store.publishViewport({ ...center, zoomFactor, originDocId: tab.doc_id });
    },
    [tab.doc_id],
  );
  const publishCompareViewportRef = useRef(publishCompareViewport);
  publishCompareViewportRef.current = publishCompareViewport;
  const comparePublishRafRef = useRef<number | null>(null);
  const pendingComparePublishRef = useRef<{ scale: number; tx: number; ty: number } | null>(null);

  useEffect(() => {
    return () => {
      if (comparePublishRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(comparePublishRafRef.current);
      }
      comparePublishRafRef.current = null;
      pendingComparePublishRef.current = null;
    };
  }, [tab.doc_id]);

  const applyCompareViewport = useCallback((): boolean => {
    if (!compareActiveRef.current) return false;
    const store = useImageCompareStore.getState();
    const viewport = store.viewport;
    if (!store.enabled || !viewport) return false;
    if (viewport.seq <= appliedCompareSeqRef.current) return true;
    if (viewport.originDocId === tab.doc_id) {
      appliedCompareSeqRef.current = viewport.seq;
      return true;
    }
    const curInfo = infoRef.current;
    if (!curInfo) return false;
    const cur = latestRef.current;
    const stage = stageSizeRef.current;
    if (stage.w <= 0 || stage.h <= 0) return false;
    const fitScale = computeImageFitTransform(
      curInfo,
      cur.rotation,
      stage.w,
      stage.h,
      'window',
    ).scale;
    const targetScale = clampImageScale(
      store.zoomMode === 'actual' ? viewport.zoomFactor : fitScale * viewport.zoomFactor,
      minImageScaleFor(curInfo, stage.w, stage.h, cur.rotation),
    );
    const target = transformFromNormalizedCenter(
      viewport.normX,
      viewport.normY,
      targetScale,
      cur.rotation,
      cur.flipH,
      cur.flipV,
      curInfo,
      stage.w,
      stage.h,
    );
    if (!target) return false;
    const clamped = clampImagePan(
      target.tx,
      target.ty,
      targetScale,
      curInfo,
      cur.rotation,
      stage.w,
      stage.h,
    );
    appliedCompareSeqRef.current = viewport.seq;
    progress.accept();
    if (curInfo.is_tiled) scheduleDeferredTileTransform();
    setFitKind(
      store.zoomMode === 'fit' && Math.abs(viewport.zoomFactor - 1) < 1e-6
        ? 'window'
        : 'custom',
    );
    latestRef.current.scale = targetScale;
    latestRef.current.tx = clamped.tx;
    latestRef.current.ty = clamped.ty;
    setScale(targetScale);
    setTx(clamped.tx);
    setTy(clamped.ty);
    return true;
  }, [tab.doc_id, progress, scheduleDeferredTileTransform]);

  // Entering a split with a viewport left over from an earlier pair must not
  // yank both panes to it; the first user move publishes a fresh one. A pane
  // that mounts already in compare (stepped compare image) instead applies
  // the shared viewport so it arrives at the base image's zoom/centre.
  useEffect(() => {
    if (compareActive && !wasCompareActiveRef.current) {
      appliedCompareSeqRef.current =
        useImageCompareStore.getState().viewport?.seq ?? appliedCompareSeqRef.current;
    }
    if (!compareActive) {
      useImageCompareStore.getState().publishCursor(null, tab.doc_id);
    }
    wasCompareActiveRef.current = compareActive;
  }, [compareActive, tab.doc_id]);

  useEffect(() => {
    if (!compareActive) return undefined;
    applyCompareViewport();
    return useImageCompareStore.subscribe((state, prev) => {
      if (
        state.viewport !== prev.viewport ||
        state.enabled !== prev.enabled ||
        state.zoomMode !== prev.zoomMode
      ) {
        applyCompareViewport();
      }
    });
  }, [compareActive, compareEnabled, info, stageSize, applyCompareViewport]);

  useEffect(() => {
    mountPerfRef.current = performance.now();
    firstFrameRecordedRef.current = false;
    setBaseImgLoaded(false);
    setImageLoadError(false);
    setShowLoadingHint(false);
    setContextMenuPos(null);
    setAnimPaused(false);
    setAnimFailed(false);
    setInfoError(false);
    setAnimFrameIndex(0);
    setAnimFrameCount(null);
    setAnimCanvasReady(false);
    if (animPlayTimerRef.current !== null) {
      window.clearTimeout(animPlayTimerRef.current);
      animPlayTimerRef.current = null;
    }
    setProbeSample(null);
    eyedropperCacheRef.current = null;
    lastTileSignatureRef.current = '';
    loadedTilesRef.current.clear();
    prevTilesRef.current = [];
    setHeldTiles([]);
    animDecoderEpochRef.current += 1;
    animDecoderPromiseRef.current = null;
    animDecoderRef.current?.close();
    animDecoderRef.current = null;
    const unregister = registerViewerFlusher(tab.doc_id, persistImageState);
    return () => {
      stopInertia();
      clearDeferredTileCommit();
      animSeqRef.current += 1;
      animDecoderEpochRef.current += 1;
      if (animPlayTimerRef.current !== null) {
        window.clearTimeout(animPlayTimerRef.current);
        animPlayTimerRef.current = null;
      }
      animDecoderPromiseRef.current = null;
      animDecoderRef.current?.close();
      animDecoderRef.current = null;
      if (typeof document !== 'undefined' && document.documentElement.dataset.ovPrint === 'image') {
        delete document.documentElement.dataset.ovPrint;
      }
      if (hudTimerRef.current !== null) {
        window.clearTimeout(hudTimerRef.current);
        hudTimerRef.current = null;
      }
      unregister();
      void persistImageState().catch(() => {});
    };
  }, [tab.doc_id, stopInertia, clearDeferredTileCommit, persistImageState]);

  useEffect(() => {
    if (info && (baseImgLoaded || imageLoadError)) {
      setShowLoadingHint(false);
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setShowLoadingHint(true);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [info, baseImgLoaded, imageLoadError]);

  useEffect(() => {
    if (!info) return;
    const timer = window.setTimeout(() => {
      void persistImageState().catch(() => {});
    }, 600);
    return () => window.clearTimeout(timer);
  }, [
    tab.doc_id,
    info,
    scale,
    tx,
    ty,
    rotation,
    flipH,
    flipV,
    stageBg,
    checkerMode,
    pixelated,
    showFilmstrip,
    showInfo,
    fitMode,
    persistImageState,
  ]);

  useEffect(() => {
    if (openToolbarMenu === 'none') return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const target = e.target as Node;
      const inMore = moreMenuWrapRef.current?.contains(target) ?? false;
      if (!inMore) {
        setOpenToolbarMenu('none');
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setOpenToolbarMenu('none');
      return true;
    });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      unregisterDismiss();
    };
  }, [openToolbarMenu]);

  useEffect(() => {
    if (!eyedropperLocked) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      setEyedropperLocked(false);
      return true;
    });
  }, [eyedropperLocked]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth || 900;
      const h = el.clientHeight || 620;
      setStageSize({ w, h });
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  useEffect(() => {
    let cancelled = false;

    void engineClient
      .imageGetInfo(tab.doc_id)
      .then((docInfo) => {
        if (cancelled) return;
        rawInfoRef.current = docInfo;
        setInfoError(false);
        setInfo(docInfo);
        const curSaved =
          getViewerState<ImageTabViewState>(tab.doc_id) ??
          parsePersistedImageState(tab.view_state);
        if (curSaved && (curSaved.fitKind === 'custom' || (!curSaved.fitKind && !curSaved.fitMode))) {
          // Reloaded image may have different dimensions: clamp restored pan.
          const w = stageRef.current?.clientWidth || 900;
          const h = stageRef.current?.clientHeight || 620;
          const clamped = clampImagePan(
            curSaved.tx,
            curSaved.ty,
            curSaved.scale,
            docInfo,
            normalizeRotation(curSaved.rotation ?? 0),
            w,
            h,
          );
          setTx(clamped.tx);
          setTy(clamped.ty);
          setTileTransform({ scale: curSaved.scale, tx: clamped.tx, ty: clamped.ty });
        }
        if (!curSaved) {
          const w = stageRef.current?.clientWidth || 900;
          const h = stageRef.current?.clientHeight || 620;
          const pref = useAppStore.getState().defaultFitMode;
          if (pref === 'actual_size') {
            setScale(1);
            setTx(w / 2);
            setTy(h / 2);
            setTileTransform({ scale: 1, tx: w / 2, ty: h / 2 });
            setFitKind('custom');
          } else {
            const targetKind: 'window' | 'width' =
              pref === 'fit_width' ? 'width' : 'window';
            const fit = computeImageFitTransform(docInfo, 0, w, h, targetKind);
            setScale(fit.scale);
            setTx(fit.tx);
            setTy(fit.ty);
            setTileTransform({ scale: fit.scale, tx: fit.tx, ty: fit.ty });
            setFitKind(targetKind);
          }
        }
        setTransformReadyDocId(tab.doc_id);
      })
      .catch(() => {
        if (!cancelled) setInfoError(true);
      });

    return () => {
      cancelled = true;
    };
  }, [tab.doc_id, tab.uri, i18n.language, loadNonce]);

  // Ask the engine for the window around this image. It is told which window is held, and
  // sends another only when that one no longer serves.
  useEffect(() => {
    let cancelled = false;
    const held = getHeldSiblingWindow(tab.uri, sortMode, siblingLocale);
    if (held) setSiblingWindow(held);

    void askSiblingWindow({
      sort: sortMode,
      locale: siblingLocale,
      radius: SIBLING_WINDOW_RADIUS,
      held: held ? siblingWindowKey(held) : undefined,
      // The image a step asked for was skipped: the directory is not what the listing says.
      refresh: takeSkippedSiblingStep(tab.uri),
    })
      .then((answer) => {
        if (cancelled) return;
        const next = heldAfterAnswer(held, answer, sortMode, siblingLocale);
        if (!next) return;
        holdSiblingWindow(tab.uri, next);
        setSiblingWindow(next);
        const position = siblingPosition(next, tab.uri);
        if (position >= 0) {
          const neighborUris = [position - 1, position + 1, position - 2, position + 2]
            .map((p) => siblingAt(next, p)?.uri)
            .filter((uri): uri is string => uri !== undefined);
          // Preview sessions do no neighbour prefetch (EXP-08a).
          if (!isPreviewDocId(tab.doc_id)) {
            void engineClient.imagePrefetch(neighborUris).catch(() => {});
          }
        }
      })
      .catch(() => {
        if (cancelled) return;
        // A window of this order still serves; the neighbours one of another order names
        // are not the neighbours asked for.
        setSiblingWindow((current) =>
          current && current.sort === sortMode && current.locale === siblingLocale ? current : null,
        );
      });

    return () => {
      cancelled = true;
      // An answer to a jump asked from this image, or in this order, is no longer wanted.
      siblingJumpSeqRef.current += 1;
    };
  }, [tab.doc_id, tab.uri, sortMode, siblingLocale, loadNonce, askSiblingWindow]);

  // What the engine is still doing for this image when it is left is of no use to it. (The
  // engine finishes short work all the same: the next image of the folder asks for it.)
  useEffect(() => {
    const pending = siblingRequestsRef.current;
    return () => {
      for (const requestId of pending) {
        void engineClient.requestCancel(requestId).catch(() => {});
      }
      pending.clear();
    };
  }, [tab.doc_id]);

  useEffect(() => {
    if (!info || fitKind === 'custom') return;
    const fit = computeImageFitTransform(info, rotation, stageSize.w, stageSize.h, fitKind);
    setScale(fit.scale);
    setTx(fit.tx);
    setTy(fit.ty);
  }, [info, fitKind, rotation, stageSize.w, stageSize.h]);

  /**
   * Opens the image at `position` of the order. A step (`delta` of 1 or -1) names the images
   * after it as well, to fall back on if it cannot be opened; a jump (`delta` of 0) does not.
   * A position outside the window held is asked of the engine first.
   */
  const openSiblingAt = useCallback(
    (position: number, delta: number) => {
      // Whatever was asked for before, this is what is wanted now.
      siblingJumpSeqRef.current += 1;
      if (!siblingWindow || !siblingOrderReady) return;
      const from = delta === 0 ? -1 : currentSiblingPosition;
      const open = (held: HeldSiblingWindow, target: number): boolean => {
        const uris = siblingCandidates(held, target, delta, from);
        if (uris.length === 0) return false;
        // Home or End on the image already open moves nowhere.
        if (uris[0] !== tab.uri) noteSiblingStep(uris[0]);
        if (delta === 0) {
          onNavigateUri(uris[0], []);
        } else if (uris.length > 1) {
          onNavigateUri(uris[0], uris.slice(1));
        } else {
          onNavigateUri(uris[0]);
        }
        return true;
      };
      if (open(siblingWindow, position)) return;
      const seq = siblingJumpSeqRef.current;
      void askSiblingWindow({
        sort: sortMode,
        locale: siblingLocale,
        center: position,
        radius: SIBLING_WINDOW_RADIUS,
        refresh: false,
      })
        .then((answer) => {
          if (seq !== siblingJumpSeqRef.current) return;
          const next = heldAfterAnswer(null, answer, sortMode, siblingLocale);
          if (!next) return;
          // Held for the image about to open; this one keeps showing its own window.
          holdSiblingWindow(tab.uri, next);
          // The order may have fewer images by now: its last one is then the one meant.
          open(next, Math.min(position, next.total - 1));
        })
        .catch(() => {});
    },
    [
      siblingWindow,
      siblingOrderReady,
      currentSiblingPosition,
      onNavigateUri,
      askSiblingWindow,
      tab.uri,
      sortMode,
      siblingLocale,
    ],
  );

  const stepSibling = useCallback(
    (delta: number) => {
      if (siblingTotal <= 1 || currentSiblingPosition < 0) return;
      const direction = delta < 0 ? -1 : 1;
      setLastNavDirection(direction);
      const target = (((currentSiblingPosition + direction) % siblingTotal) + siblingTotal) % siblingTotal;
      openSiblingAt(target, direction);
    },
    [siblingTotal, currentSiblingPosition, openSiblingAt, setLastNavDirection],
  );

  // IMG-03: register this pane's summary/stepper for the compare bar.
  useEffect(() => {
    if (!compareActive || !compareRole) return;
    useImageCompareStore.getState().registerPane(compareRole, {
      docId: tab.doc_id,
      uri: tab.uri,
      title: tab.metadata.title,
      width: info?.width ?? null,
      height: info?.height ?? null,
      focalLength: info?.exif.focal_length ?? null,
      fNumber: info?.exif.f_number ?? null,
      exposureTime: info?.exif.exposure_time ?? null,
      iso: info?.exif.iso ?? null,
      colorGamut: info ? (info.color_profile ?? info.color_space) : null,
      hasSiblings,
      onStep: stepSibling,
    });
  }, [
    compareActive,
    compareRole,
    tab.doc_id,
    tab.uri,
    tab.metadata.title,
    info,
    hasSiblings,
    stepSibling,
  ]);
  useEffect(() => {
    if (!compareActive || !compareRole) return undefined;
    const role = compareRole;
    const docId = tab.doc_id;
    return () => useImageCompareStore.getState().unregisterPane(role, docId);
  }, [compareActive, compareRole, tab.doc_id]);

  // Hydrate persisted mouse-wheel action preference once per session.
  useEffect(() => {
    if (wheelActionHydrated) return;
    let cancelled = false;
    void engineClient
      .prefsGet('image.wheel_action')
      .then((saved) => {
        if (cancelled) return;
        if (saved === 'zoom' || saved === 'navigate') {
          setWheelAction(saved, true);
        } else {
          setWheelAction('zoom', true);
        }
      })
      .catch(() => {
        if (!cancelled) setWheelAction('zoom', true);
      });
    return () => {
      cancelled = true;
    };
  }, [wheelActionHydrated, setWheelAction]);

  const handleChangeWheelAction = useCallback(
    (next: ImageWheelAction) => {
      setWheelAction(next, true);
      void engineClient.prefsSet('image.wheel_action', next).catch(() => {});
    },
    [setWheelAction],
  );

  // Reset predecode error override whenever document changes.
  useEffect(() => {
    setPredecodedFallbackFailed(false);
  }, [tab.doc_id, tab.uri]);

  // Track native Web Fullscreen state on the image stage.
  useEffect(() => {
    const syncFullscreen = () => {
      setIsFullscreen(document.fullscreenElement === stageRef.current);
    };
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => {
      document.removeEventListener('fullscreenchange', syncFullscreen);
    };
  }, []);

  const toggleFullscreen = useCallback(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;
    if (document.fullscreenElement === stageEl) {
      void document.exitFullscreen?.().catch(() => {});
      return;
    }
    if (typeof stageEl.requestFullscreen === 'function') {
      void stageEl.requestFullscreen().catch(() => {});
    }
  }, []);

  // Slideshow timer + Escape dismissal integration.
  useEffect(() => {
    if (!slideshowActive) return;
    if (!hasSiblings) {
      setSlideshowActive(false);
      return;
    }
    const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.MODE, () => {
      setSlideshowActive(false);
      setSlideshowPaused(false);
      return true;
    });
    return unregisterDismiss;
  }, [slideshowActive, hasSiblings]);

  useEffect(() => {
    if (!slideshowActive || slideshowPaused || !hasSiblings) return;
    const timer = window.setInterval(() => {
      stepSibling(1);
    }, slideshowIntervalSec * 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [slideshowActive, slideshowPaused, slideshowIntervalSec, hasSiblings, stepSibling]);

  const toggleSlideshow = useCallback(() => {
    if (!hasSiblings) return;
    setSlideshowActive((active) => {
      if (active) {
        setSlideshowPaused(false);
        return false;
      }
      setSlideshowPaused(false);
      return true;
    });
  }, [hasSiblings]);

  const selectSiblingUri = useCallback(
    (targetUri: string) => {
      siblingJumpSeqRef.current += 1;
      noteSiblingStep(targetUri);
      onNavigateUri(targetUri, []);
    },
    [onNavigateUri],
  );

  const zoomAtPoint = useCallback(
    (nextScaleRaw: number, cx: number, cy: number, showHud = true) => {
      stopInertia();
      const curScale = latestRef.current.scale;
      const curTx = latestRef.current.tx;
      const curTy = latestRef.current.ty;
      const nextScale = clampImageScale(
        nextScaleRaw,
        minImageScaleFor(info, stageSize.w, stageSize.h, rotation),
      );
      const ratio = nextScale / Math.max(0.0005, curScale);
      if (nextScale !== curScale) progress.accept();
      const rawTx = cx - (cx - curTx) * ratio;
      const rawTy = cy - (cy - curTy) * ratio;
      const clamped = clampImagePan(rawTx, rawTy, nextScale, info, rotation, stageSize.w, stageSize.h);
      setFitKind('custom');
      latestRef.current.tx = clamped.tx;
      latestRef.current.ty = clamped.ty;
      latestRef.current.scale = nextScale;
      setTx(clamped.tx);
      setTy(clamped.ty);
      setScale(nextScale);
      publishCompareViewportRef.current(nextScale, clamped.tx, clamped.ty);
      if (showHud) {
        flashHud(t('image_viewer.zoom_percent', { zoom: Math.round(nextScale * 100) }));
      }
    },
    [info, rotation, stageSize.w, stageSize.h, stopInertia, flashHud, t],
  );

  const applyFit = useCallback(() => {
    if (!info) return;
    progress.accept();
    stopInertia();
    clearDeferredTileCommit();
    const fit = computeImageFitTransform(info, rotation, stageSize.w, stageSize.h, 'window');
    setFitKind('window');
    latestRef.current.tx = fit.tx;
    latestRef.current.ty = fit.ty;
    latestRef.current.scale = fit.scale;
    setScale(fit.scale);
    setTx(fit.tx);
    setTy(fit.ty);
    publishCompareViewportRef.current(fit.scale, fit.tx, fit.ty);
    flashHud(t('image_viewer.fit_window'));
  }, [info, rotation, stageSize.w, stageSize.h, stopInertia, clearDeferredTileCommit, flashHud, t]);

  const applyFitWidth = useCallback(() => {
    if (!info) return;
    progress.accept();
    stopInertia();
    clearDeferredTileCommit();
    const fit = computeImageFitTransform(info, rotation, stageSize.w, stageSize.h, 'width');
    setFitKind('width');
    latestRef.current.tx = fit.tx;
    latestRef.current.ty = fit.ty;
    latestRef.current.scale = fit.scale;
    setScale(fit.scale);
    setTx(fit.tx);
    setTy(fit.ty);
    publishCompareViewportRef.current(fit.scale, fit.tx, fit.ty);
    flashHud(t('image_viewer.fit_width'));
  }, [info, rotation, stageSize.w, stageSize.h, stopInertia, clearDeferredTileCommit, flashHud, t]);

  const applyActualSize = useCallback(() => {
    progress.accept();
    stopInertia();
    clearDeferredTileCommit();
    setFitKind('custom');
    latestRef.current.tx = stageSize.w / 2;
    latestRef.current.ty = stageSize.h / 2;
    latestRef.current.scale = 1;
    setScale(1);
    setTx(stageSize.w / 2);
    setTy(stageSize.h / 2);
    publishCompareViewportRef.current(1, stageSize.w / 2, stageSize.h / 2);
    flashHud(t('image_viewer.actual_size'));
  }, [stageSize.w, stageSize.h, stopInertia, clearDeferredTileCommit, flashHud, t]);

  const shellCtrlRef = useRef({
    applyFitWidth,
    applyFit,
    applyActualSize,
    fitKind,
    zoomIn: () => {
      clearDeferredTileCommit();
      zoomAtPoint(latestRef.current.scale * 1.25, stageSize.w / 2, stageSize.h / 2);
    },
    zoomOut: () => {
      clearDeferredTileCommit();
      zoomAtPoint(latestRef.current.scale / 1.25, stageSize.w / 2, stageSize.h / 2);
    },
    resetZoom: () => {
      const pref = useAppStore.getState().defaultFitMode;
      if (pref === 'fit_width') applyFitWidth();
      else if (pref === 'actual_size') applyActualSize();
      else applyFit();
    },
    print: () => {},
    toggleInfo: () => setShowInfo(!latestRef.current.showInfo),
  });
  shellCtrlRef.current = {
    applyFitWidth,
    applyFit,
    applyActualSize,
    fitKind,
    zoomIn: () => {
      clearDeferredTileCommit();
      zoomAtPoint(latestRef.current.scale * 1.25, stageSize.w / 2, stageSize.h / 2);
    },
    zoomOut: () => {
      clearDeferredTileCommit();
      zoomAtPoint(latestRef.current.scale / 1.25, stageSize.w / 2, stageSize.h / 2);
    },
    resetZoom: () => {
      const pref = useAppStore.getState().defaultFitMode;
      if (pref === 'fit_width') applyFitWidth();
      else if (pref === 'actual_size') applyActualSize();
      else applyFit();
    },
    print: shellCtrlRef.current.print,
    toggleInfo: () => setShowInfo(!latestRef.current.showInfo),
  };

  const imageViewId = useAppStore(
    (s) => s.viewBindings[tab.doc_id]?.viewId ?? `document:${tab.doc_id}`,
  );
  useLayoutEffect(() => {
    return registerPrintCapability(imageViewId, {
      print: () => shellCtrlRef.current.print(),
    });
  }, [imageViewId]);

  useLayoutEffect(() => {
    return registerZoomFitCapability(imageViewId, {
      fitLabelKeys: {
        fit_page: 'image_viewer.fit_window',
        actual_size: 'viewport_fit.default_actual_size',
      },
      fitWidth: () => shellCtrlRef.current.applyFitWidth(),
      fitPage: () => shellCtrlRef.current.applyFit(),
      actualSize: () => shellCtrlRef.current.applyActualSize(),
      getActiveMode: () =>
        shellCtrlRef.current.fitKind === 'width'
          ? 'fit_width'
          : shellCtrlRef.current.fitKind === 'window'
            ? 'fit_page'
            : 'custom',
      zoomIn: () => shellCtrlRef.current.zoomIn(),
      zoomOut: () => shellCtrlRef.current.zoomOut(),
      resetZoom: () => shellCtrlRef.current.resetZoom(),
      getZoomLabel: () =>
        t('image_viewer.zoom_percent', { zoom: Math.round(latestRef.current.scale * 100) }),
    });
  }, [imageViewId, fitKind, t]);

  useEffect(() => {
    return registerViewportFitController(tab.doc_id, {
      openProperties: () => shellCtrlRef.current.toggleInfo(),
      propertiesLabelKey: 'image_viewer.info_toggle',
    });
  }, [tab.doc_id]);

  const rotateBy = useCallback(
    (deltaDeg: number) => {
      stopInertia();
      clearDeferredTileCommit();
      const next = normalizeRotation(latestRef.current.rotation + deltaDeg);
      progress.accept();
      latestRef.current.rotation = next;
      setRotation(next);
      if (info && fitKind !== 'custom') {
        const fit = computeImageFitTransform(info, next, stageSize.w, stageSize.h, fitKind);
        latestRef.current.scale = fit.scale;
        latestRef.current.tx = fit.tx;
        latestRef.current.ty = fit.ty;
        setScale(fit.scale);
        setTx(fit.tx);
        setTy(fit.ty);
      }
      flashHud(`${next}°`);
    },
    [info, fitKind, stageSize.w, stageSize.h, stopInertia, clearDeferredTileCommit, flashHud],
  );

  const animSupported = Boolean(
    info?.is_animated &&
      !info?.is_tiled &&
      !animFailed &&
      typeof window !== 'undefined' &&
      'ImageDecoder' in window,
  );
  const eyedropperActive = Boolean(info && (eyedropperLocked || altHeld));

  const ensureAnimDecoder = useCallback(async (): Promise<WebImageDecoderInstance | null> => {
    if (!info || !animSupported) return null;
    if (animDecoderRef.current) return animDecoderRef.current;
    if (animDecoderPromiseRef.current) return animDecoderPromiseRef.current;
    const Ctor = (window as unknown as { ImageDecoder?: WebImageDecoderCtor }).ImageDecoder;
    if (!Ctor) return null;
    const docIdAtStart = tab.doc_id;
    const epoch = ++animDecoderEpochRef.current;
    const task = (async () => {
      const src = buildImageAssetUrl(docIdAtStart, 'raw');
      const resp = await fetch(src, { cache: 'force-cache' }).catch(() => null);
      if (!resp || !resp.ok) {
        if (resp) notifyBlockedSourceFromResponse(docIdAtStart, resp);
        return null;
      }
      const buf = await resp.arrayBuffer();
      const decoder = new Ctor({
        data: buf,
        type: mimeForAnimFormat(info.format),
      });
      await decoder.tracks.ready;
      if (animDecoderEpochRef.current !== epoch) {
        decoder.close();
        return null;
      }
      animDecoderRef.current = decoder;
      const count = decoder.tracks.selectedTrack?.frameCount ?? null;
      setAnimFrameCount(count);
      return decoder;
    })().finally(() => {
      if (animDecoderEpochRef.current === epoch) {
        animDecoderPromiseRef.current = null;
      }
    });
    animDecoderPromiseRef.current = task;
    return task;
  }, [info, animSupported, tab.doc_id]);

  const showAnimFrame = useCallback(
    async (targetIdx: number): Promise<number | null> => {
      if (!info) return null;
      const seq = ++animSeqRef.current;
      try {
        const decoder = await ensureAnimDecoder();
        if (!decoder) {
          // Fall back to the native <img> animation instead of a blank canvas.
          if (seq === animSeqRef.current) {
            setAnimFailed(true);
            setAnimCanvasReady(false);
          }
          return null;
        }
        if (seq !== animSeqRef.current) return null;
        const total = decoder.tracks.selectedTrack?.frameCount ?? animFrameCountRef.current ?? 1;
        const wrapped = ((targetIdx % total) + total) % total;
        const decoded = await decoder.decode({ frameIndex: wrapped });
        if (seq !== animSeqRef.current) {
          decoded.image.close();
          return null;
        }
        const rawDurUs = decoded.image.duration;
        const delayMs =
          typeof rawDurUs === 'number' && Number.isFinite(rawDurUs) && rawDurUs > 0
            ? Math.max(20, Math.round(rawDurUs / 1000))
            : 100;
        const canvas = animCanvasRef.current;
        if (canvas) {
          canvas.width = info.width;
          canvas.height = info.height;
          const ctx = canvas.getContext('2d');
          ctx?.clearRect(0, 0, info.width, info.height);
          ctx?.drawImage(decoded.image, 0, 0, info.width, info.height);
        }
        decoded.image.close();
        eyedropperCacheRef.current = null;
        animFrameIndexRef.current = wrapped;
        animFrameCountRef.current = total;
        setAnimCanvasReady(true);
        setAnimFrameIndex(wrapped);
        setAnimFrameCount(total);
        return delayMs;
      } catch {
        setAnimCanvasReady(false);
        setAnimFailed(true);
        return null;
      }
    },
    [info, ensureAnimDecoder],
  );

  useEffect(() => {
    if (!animSupported || animPaused) {
      if (animPlayTimerRef.current !== null) {
        window.clearTimeout(animPlayTimerRef.current);
        animPlayTimerRef.current = null;
      }
      return undefined;
    }
    let cancelled = false;
    const stepLoop = async (targetIdx: number) => {
      const delayMs = await showAnimFrame(targetIdx);
      if (cancelled || delayMs === null) return;
      animPlayTimerRef.current = window.setTimeout(() => {
        if (cancelled) return;
        void stepLoop(animFrameIndexRef.current + 1);
      }, delayMs);
    };
    void stepLoop(animFrameIndexRef.current);
    return () => {
      cancelled = true;
      if (animPlayTimerRef.current !== null) {
        window.clearTimeout(animPlayTimerRef.current);
        animPlayTimerRef.current = null;
      }
    };
  }, [animSupported, animPaused, showAnimFrame]);

  const toggleAnimPause = useCallback(() => {
    if (!animSupported) return;
    if (animPaused) {
      setAnimPaused(false);
      eyedropperCacheRef.current = null;
    } else {
      if (animPlayTimerRef.current !== null) {
        window.clearTimeout(animPlayTimerRef.current);
        animPlayTimerRef.current = null;
      }
      setAnimPaused(true);
      void showAnimFrame(animFrameIndexRef.current);
    }
  }, [animSupported, animPaused, showAnimFrame]);

  const stepAnimFrame = useCallback(
    (delta: number) => {
      if (!animSupported) return;
      if (animPlayTimerRef.current !== null) {
        window.clearTimeout(animPlayTimerRef.current);
        animPlayTimerRef.current = null;
      }
      const nextBase = animFrameIndexRef.current + delta;
      setAnimPaused(true);
      void showAnimFrame(nextBase);
    },
    [animSupported, showAnimFrame],
  );

  const handleCopyImage = useCallback(async () => {
    if (!info) return;
    let source: HTMLImageElement | HTMLCanvasElement | null =
      animPaused && animCanvasRef.current ? animCanvasRef.current :
        decodedOriginal && originalImgRef.current ? originalImgRef.current : baseImgRef.current;
    if (info.is_tiled || (
      source instanceof HTMLImageElement && source.naturalWidth > 0 &&
      source.naturalWidth * source.naturalHeight < info.width * info.height
    )) {
      const highRes = await loadOffscreenImage(buildImageAssetUrl(tab.doc_id, 'copy-image'));
      if (highRes) {
        source = highRes;
      }
    }
    if (!source) return;
    const rendered = renderImageElementToRgba(
      source,
      info.width,
      info.height,
      rotation,
      flipH,
      flipV,
    );
    if (!rendered) return;
    try {
      const copied = await engineClient.copySnapshotToClipboard(
        rendered.width,
        rendered.height,
        rendered.rgba,
      );
      if (copied) {
        flashHud(t('image_viewer.copied_image'));
      }
    } catch {
      // Ignore clipboard write errors in restricted environments
    }
  }, [info, tab.doc_id, animPaused, decodedOriginal, rotation, flipH, flipV, flashHud, t]);

  const paletteCommandsRef = useRef<() => ViewerPaletteCommand[]>(() => []);
  paletteCommandsRef.current = () => {
    if (!info) return [];
    const cmds: ViewerPaletteCommand[] = [
      {
        id: 'image-rotate-cw',
        label: t('image_viewer.rotate_cw'),
        shortcut: 'R',
        keywords: 'rotate clockwise',
        run: () => rotateBy(90),
      },
      {
        id: 'image-rotate-ccw',
        label: t('image_viewer.rotate_ccw'),
        shortcut: 'Shift+R',
        keywords: 'rotate counterclockwise',
        run: () => rotateBy(-90),
      },
      {
        id: 'image-fullscreen',
        label: isFullscreen ? t('image_viewer.exit_fullscreen') : t('image_viewer.fullscreen'),
        shortcut: 'F5',
        keywords: 'fullscreen',
        run: () => toggleFullscreen(),
      },
      {
        id: 'image-copy',
        label: t('image_viewer.copy_image'),
        shortcut: 'Ctrl+C',
        keywords: 'copy clipboard',
        run: () => void handleCopyImage(),
      },
      {
        id: 'image-ruler',
        label: t('image_viewer.ruler_toggle'),
        keywords: 'ruler measure distance pixel',
        run: () => {
          if (!tiffPageError) toggleRuler();
        },
      },
    ];
    if (hasSiblings) {
      cmds.push({
        id: 'image-slideshow',
        label: slideshowActive ? t('image_viewer.slideshow_stop') : t('image_viewer.slideshow_start'),
        keywords: 'slideshow play gallery',
        run: () => {
          setSlideshowPaused(false);
          setSlideshowActive((v) => !v);
        },
      });
    }
    return cmds;
  };

  useEffect(() => {
    return registerViewerCommandProvider(tab.doc_id, () => paletteCommandsRef.current());
  }, [tab.doc_id]);

  const handleCopyPath = useCallback(async () => {
    const loc = formatResourceUriLocation(tab.uri, tab.metadata.title);
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(loc.fullPath);
        flashHud(t('menu.path_copied'));
      } catch {
        // Ignore clipboard denial
      }
    }
  }, [tab.uri, tab.metadata.title, flashHud, t]);

  const handleRevealInFolder = useCallback(() => {
    void engineClient.revealInFileManager(tab.uri);
  }, [tab.uri]);

  const handleOpenWithDefaultApp = useCallback(() => {
    if (onOpenWithDefaultApp) {
      onOpenWithDefaultApp(tab.uri);
    } else {
      void engineClient.openWithDefaultApp(tab.uri);
    }
  }, [onOpenWithDefaultApp, tab.uri]);

  const handleResetView = useCallback(() => {
    stopInertia();
    clearDeferredTileCommit();
    progress.accept();
    setRotation(0);
    latestRef.current.rotation = 0;
    setFlipH(false);
    setFlipV(false);
    setPixelated(false);
    setEyedropperLocked(false);
    clearRulerPoints();
    setStageBg('auto');
    setCheckerMode('auto');
    if (info) {
      const fit = computeImageFitTransform(info, 0, stageSize.w, stageSize.h, 'window');
      setFitKind('window');
      latestRef.current.scale = fit.scale;
      latestRef.current.tx = fit.tx;
      latestRef.current.ty = fit.ty;
      setScale(fit.scale);
      setTx(fit.tx);
      setTy(fit.ty);
      publishCompareViewportRef.current(fit.scale, fit.tx, fit.ty);
    }
    flashHud(t('image_viewer.reset_view'));
  }, [
    info,
    stageSize.w,
    stageSize.h,
    stopInertia,
    clearDeferredTileCommit,
    setStageBg,
    setCheckerMode,
    flashHud,
    t,
  ]);

  const handlePrintImage = useCallback(() => {
    if (!info || imageLoadError || typeof document === 'undefined' || typeof window === 'undefined') {
      return;
    }
    const rootEl = document.documentElement;
    rootEl.dataset.ovPrint = 'image';
    const cleanup = () => {
      if (rootEl.dataset.ovPrint === 'image') {
        delete rootEl.dataset.ovPrint;
      }
      window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup);
    try {
      window.print();
    } catch {
      cleanup();
    }
  }, [info, imageLoadError]);
  shellCtrlRef.current.print = handlePrintImage;

  useEffect(() => {
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt') {
        setAltHeld(false);
      }
    };
    const onBlur = () => setAltHeld(false);
    const unregisterKeys = registerDocumentKeyHandler(tab.doc_id, (e, ctx) => {
      if (isPropertiesShortcut(e, ctx)) {
        e.preventDefault();
        setAltHeld(false);
        setShowInfo(!showInfo);
        return true;
      }
      if (ctx.isEditable) return false;
      if (e.key === 'Alt' && !e.ctrlKey && !e.metaKey) {
        setAltHeld(true);
        return false;
      }
      if (ctx.mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        handlePrintImage();
        return true;
      }
      if (ctx.mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c') {
        if (!window.getSelection()?.toString()) {
          e.preventDefault();
          void handleCopyImage();
          return true;
        }
        return false;
      }
      if (isZoomInShortcut(e)) {
        e.preventDefault();
        zoomAtPoint(scale * 1.25, stageSize.w / 2, stageSize.h / 2);
        return true;
      }
      if (isZoomOutShortcut(e)) {
        e.preventDefault();
        zoomAtPoint(scale / 1.25, stageSize.w / 2, stageSize.h / 2);
        return true;
      }
      if (isZoomResetShortcut(e)) {
        e.preventDefault();
        const pref = useAppStore.getState().defaultFitMode;
        if (pref === 'fit_width') applyFitWidth();
        else if (pref === 'actual_size') applyActualSize();
        else applyFit();
        return true;
      }
      if (e.key === 'F5' && !ctx.mod && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        toggleFullscreen();
        return true;
      }
      if (e.key === 'F11' && !ctx.mod && !e.altKey) {
        e.preventDefault();
        const st = useAppStore.getState();
        st.setZenMode(!st.zenMode);
        return true;
      }
      if (ctx.mod || e.altKey) {
        return false;
      }
      if (compareActive && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault();
        useImageCompareStore.getState().toggleCullMark(tab.uri, 'pick');
        return true;
      }
      if (compareActive && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault();
        useImageCompareStore.getState().toggleCullMark(tab.uri, 'reject');
        return true;
      }
      if (e.key === 'PageDown' || e.key === 'PageUp') {
        if (tiffNavRef.current?.(e.key === 'PageDown' ? 1 : -1)) {
          e.preventDefault();
          return true;
        }
        return false;
      }
      if (e.key === 'ArrowLeft' || e.key === 'Backspace') {
        e.preventDefault();
        stepSibling(-1);
        return true;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        stepSibling(1);
        return true;
      }
      if (e.key === ' ' || e.code === 'Space') {
        if (hasSiblings) {
          e.preventDefault();
          stepSibling(e.shiftKey ? -1 : 1);
          return true;
        }
        return false;
      }
      if (e.key === 'Home') {
        if (hasSiblings) {
          e.preventDefault();
          openSiblingAt(0, 0);
          return true;
        }
        return false;
      }
      if (e.key === 'End') {
        if (hasSiblings) {
          e.preventDefault();
          openSiblingAt(siblingTotal - 1, 0);
          return true;
        }
        return false;
      }
      if (e.key === 'k' || e.key === 'K') {
        if (animSupported) {
          e.preventDefault();
          toggleAnimPause();
          return true;
        }
        return false;
      }
      if (e.key === ',') {
        if (animSupported) {
          e.preventDefault();
          stepAnimFrame(-1);
          return true;
        }
        return false;
      }
      if (e.key === '.') {
        if (animSupported) {
          e.preventDefault();
          stepAnimFrame(1);
          return true;
        }
        return false;
      }
      if (e.key === 'e' || e.key === 'E') {
        e.preventDefault();
        setEyedropperLocked((v) => !v);
        return true;
      }
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomAtPoint(scale * 1.25, stageSize.w / 2, stageSize.h / 2);
        return true;
      }
      if (e.key === '-') {
        e.preventDefault();
        zoomAtPoint(scale / 1.25, stageSize.w / 2, stageSize.h / 2);
        return true;
      }
      if (e.key === '0' || e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        applyFit();
        return true;
      }
      if (e.key === '1') {
        e.preventDefault();
        applyActualSize();
        return true;
      }
      if (e.key === 'w' || e.key === 'W') {
        e.preventDefault();
        applyFitWidth();
        return true;
      }
      if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        rotateBy(e.shiftKey ? -90 : 90);
        return true;
      }
      if (e.key === 'h' || e.key === 'H') {
        e.preventDefault();
        progress.accept();
        setFlipH((v) => !v);
        return true;
      }
      if (e.key === 'v' || e.key === 'V') {
        e.preventDefault();
        progress.accept();
        setFlipV((v) => !v);
        return true;
      }
      if (e.key === 't' || e.key === 'T') {
        e.preventDefault();
        setCheckerMode(nextCheckerMode(checkerMode));
        return true;
      }
      if (e.key === 'p' || e.key === 'P') {
        e.preventDefault();
        setPixelated((v) => !v);
        return true;
      }
      if (e.key === 'g' || e.key === 'G') {
        if (hasSiblings) {
          e.preventDefault();
          setShowFilmstrip(!showFilmstrip);
          return true;
        }
        return false;
      }
      if (e.key === 'i' || e.key === 'I') {
        e.preventDefault();
        setShowInfo(!showInfo);
        return true;
      }
      return false;
    });
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      unregisterKeys();
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [
    compareActive,
    tab.uri,
    stepSibling,
    openSiblingAt,
    hasSiblings,
    siblingTotal,
    zoomAtPoint,
    scale,
    stageSize.w,
    stageSize.h,
    applyFit,
    applyFitWidth,
    applyActualSize,
    rotateBy,
    handleCopyImage,
    handlePrintImage,
    animSupported,
    toggleAnimPause,
    stepAnimFrame,
    checkerMode,
    showFilmstrip,
    showInfo,
    toggleFullscreen,
    setCheckerMode,
    setShowFilmstrip,
    setShowInfo,
  ]);

  function handleWheel(e: WheelEvent<HTMLDivElement>) {
    e.preventDefault();
    if (wheelAction === 'navigate' && !e.ctrlKey && !e.metaKey && hasSiblings) {
      const now = performance.now();
      if (now - wheelNavLastAtRef.current >= WHEEL_NAV_COOLDOWN_MS && Math.abs(e.deltaY) >= 4) {
        wheelNavLastAtRef.current = now;
        stepSibling(e.deltaY > 0 ? 1 : -1);
      }
      return;
    }
    if (fitKind === 'width' && panCaps.y && !e.ctrlKey && !e.metaKey) {
      stopInertia();
      const delta = e.deltaY * (e.deltaMode === 1 ? 36 : 1);
      const dx = e.shiftKey && panCaps.x ? -delta : -e.deltaX;
      const dy = e.shiftKey && panCaps.x ? 0 : -delta;
      const clamped = clampImagePan(
        latestRef.current.tx + dx,
        latestRef.current.ty + dy,
        latestRef.current.scale,
        info,
        latestRef.current.rotation,
        stageSize.w,
        stageSize.h,
      );
      if (info?.is_tiled) {
        scheduleDeferredTileTransform();
      }
      if (clamped.tx !== latestRef.current.tx || clamped.ty !== latestRef.current.ty) progress.accept();
      latestRef.current.tx = clamped.tx;
      latestRef.current.ty = clamped.ty;
      setTx(clamped.tx);
      setTy(clamped.ty);
      publishCompareViewportRef.current(latestRef.current.scale, clamped.tx, clamped.ty);
      return;
    }
    const rect = stageRef.current?.getBoundingClientRect();
    const cx = rect ? e.clientX - rect.left : stageSize.w / 2;
    const cy = rect ? e.clientY - rect.top : stageSize.h / 2;
    const factor = computeWheelZoomFactor(e.deltaY, e.ctrlKey);
    if (info?.is_tiled) {
      scheduleDeferredTileTransform();
    }
    zoomAtPoint(latestRef.current.scale * factor, cx, cy);
  }

  function handleDoubleClick(e: ReactMouseEvent<HTMLDivElement>) {
    if (!info) return;
    clearDeferredTileCommit();
    if (fitKind === 'window') {
      const rect = stageRef.current?.getBoundingClientRect();
      const cx = rect ? e.clientX - rect.left : stageSize.w / 2;
      const cy = rect ? e.clientY - rect.top : stageSize.h / 2;
      if (Math.abs(scale - 1) > 0.05) {
        zoomAtPoint(1, cx, cy);
        return;
      }
    }
    applyFit();
  }

  const maxSvgEdge = info ? Math.max(1, info.width, info.height) : 1;
  const maxSafeSvgFactor = Math.max(1, Math.floor(4096 / maxSvgEdge));
  const svgRasterFactor =
    info?.is_svg && scale > 1
      ? Math.min(
          8,
          maxSafeSvgFactor,
          Math.max(1, Math.ceil(scale * (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1))),
        )
      : 1;

  const samplePixelAtClient = useCallback(
    (clientX: number, clientY: number) => {
      if (!info) return null;
      const rect = stageRef.current?.getBoundingClientRect();
      const cx = rect ? clientX - rect.left : clientX;
      const cy = rect ? clientY - rect.top : clientY;
      const pt = screenPointToImagePixel(cx, cy, tx, ty, scale, rotation, flipH, flipV, info);
      if (!pt) {
        setProbeSample(null);
        return null;
      }

      let hex: string | null = null;
      let rgba: string | null = null;
      try {
        const source = animPaused && animCanvasRef.current ? animCanvasRef.current :
          decodedOriginal && originalImgRef.current ? originalImgRef.current : baseImgRef.current;
        if (source) {
          const srcKey = `${tab.doc_id}:${animPaused ? animFrameIndex : 'live'}:svg${svgRasterFactor}`;
          let entry = eyedropperCacheRef.current;
          if (!entry || entry.key !== srcKey) {
            const natW =
              source instanceof HTMLCanvasElement ? source.width : source.naturalWidth;
            const natH =
              source instanceof HTMLCanvasElement ? source.height : source.naturalHeight;
            if (natW > 0 && natH > 0) {
              const capScale = Math.min(1, 4096 / Math.max(natW, natH));
              const cw = Math.max(1, Math.round(natW * capScale));
              const ch = Math.max(1, Math.round(natH * capScale));
              const off = document.createElement('canvas');
              off.width = cw;
              off.height = ch;
              const octx = off.getContext('2d', { willReadFrequently: true });
              if (octx) {
                octx.drawImage(source, 0, 0, cw, ch);
                entry = {
                  key: srcKey,
                  canvas: off,
                  scaleX: cw / Math.max(1, info.width),
                  scaleY: ch / Math.max(1, info.height),
                };
                eyedropperCacheRef.current = entry;
              }
            }
          }
          if (entry) {
            const octx = entry.canvas.getContext('2d', { willReadFrequently: true });
            const sx = Math.min(entry.canvas.width - 1, Math.max(0, Math.floor(pt.x * entry.scaleX)));
            const sy = Math.min(entry.canvas.height - 1, Math.max(0, Math.floor(pt.y * entry.scaleY)));
            const px = octx?.getImageData(sx, sy, 1, 1).data;
            if (px) {
              hex = `#${toHexByte(px[0])}${toHexByte(px[1])}${toHexByte(px[2])}`;
              const alpha = +(px[3] / 255).toFixed(2);
              rgba = `rgba(${px[0]}, ${px[1]}, ${px[2]}, ${alpha})`;
            }
          }
        }
      } catch {
        // Gracefully report coordinates when canvas pixel readout is unavailable
      }
      const nextSample = { x: pt.x, y: pt.y, hex, rgba };
      setProbeSample(nextSample);
      return nextSample;
    },
    [info, tx, ty, scale, rotation, flipH, flipV, animPaused, animFrameIndex, svgRasterFactor, tab.doc_id, decodedOriginal],
  );

  function handlePointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.pointerType === 'touch' || e.pointerType === 'pen') {
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      e.currentTarget.setPointerCapture?.(e.pointerId);
      if (pointersRef.current.size === 2) {
        const [a, b] = [...pointersRef.current.values()];
        const geo = pinchGeometry(a, b);
        pinchRef.current = {
          distance: Math.max(1, geo.distance),
          cx: geo.cx,
          cy: geo.cy,
          scale: latestRef.current.scale,
        };
        dragRef.current.active = false;
        stopInertia();
        return;
      }
      if (pointersRef.current.size > 2) return;
    }
    if (e.button !== 0) return;
    if (rulerActive && info && !tiffPageError) {
      const rect = stageRef.current?.getBoundingClientRect();
      if (rect) {
        const cur = latestRef.current;
        const px = screenPointToImagePixel(
          e.clientX - rect.left,
          e.clientY - rect.top,
          cur.tx,
          cur.ty,
          cur.scale,
          rotation,
          flipH,
          flipV,
          info,
        );
        if (px) {
          if (!rulerStartRef.current || (rulerStartRef.current && rulerEndRef.current)) {
            rulerStartRef.current = px;
            rulerEndRef.current = null;
            rulerHoverRef.current = px;
            setRulerStart(px);
            setRulerEnd(null);
            setRulerHover(px);
            rulerDraggingRef.current = true;
            rulerDownClientRef.current = { x: e.clientX, y: e.clientY };
            e.currentTarget.setPointerCapture?.(e.pointerId);
          } else {
            rulerEndRef.current = px;
            rulerHoverRef.current = null;
            setRulerEnd(px);
            setRulerHover(null);
            rulerDraggingRef.current = false;
            rulerDownClientRef.current = null;
          }
        }
      }
      return;
    }
    if (eyedropperActive) {
      const sample = samplePixelAtClient(e.clientX, e.clientY);
      const copyVal = sample?.hex ?? (sample ? `${sample.x}, ${sample.y}` : null);
      if (copyVal && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(copyVal).catch(() => {});
      }
      if (sample?.hex) {
        flashHud(t('image_viewer.copied_color', { hex: sample.hex }));
      }
      return;
    }
    if (!panCaps.any) return;
    stopInertia();
    dragRef.current = {
      active: true,
      lastX: e.clientX,
      lastY: e.clientY,
      vx: 0,
      vy: 0,
    };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  }

  function applyDomPan(nextTx: number, nextTy: number) {
    latestRef.current.tx = nextTx;
    latestRef.current.ty = nextTy;
    if (typeof requestAnimationFrame === 'function') {
      pendingComparePublishRef.current = {
        scale: latestRef.current.scale,
        tx: nextTx,
        ty: nextTy,
      };
      if (comparePublishRafRef.current === null) {
        comparePublishRafRef.current = requestAnimationFrame(() => {
          comparePublishRafRef.current = null;
          const pending = pendingComparePublishRef.current;
          pendingComparePublishRef.current = null;
          if (pending) {
            publishCompareViewportRef.current(pending.scale, pending.tx, pending.ty);
          }
        });
      }
    } else {
      publishCompareViewportRef.current(latestRef.current.scale, nextTx, nextTy);
    }
    if (!info) {
      setTx(nextTx);
      setTy(nextTy);
      return;
    }
    const cur = latestRef.current;
    if (transformLayerRef.current) {
      transformLayerRef.current.style.transform = `translate3d(${nextTx - info.width / 2}px, ${nextTy - info.height / 2}px, 0) scale(${cur.scale}) scale(${cur.flipH ? -1 : 1}, ${cur.flipV ? -1 : 1}) rotate(${cur.rotation}deg)`;
    }
    const rStart = rulerStartRef.current;
    const rEnd = rulerEndRef.current ?? rulerHoverRef.current;
    if (rStart) {
      const p1 = imagePixelToScreenPoint(
        rStart,
        nextTx,
        nextTy,
        cur.scale,
        cur.rotation,
        cur.flipH,
        cur.flipV,
        info,
      );
      if (p1 && rulerDotStartRef.current) {
        rulerDotStartRef.current.setAttribute('cx', String(p1.x));
        rulerDotStartRef.current.setAttribute('cy', String(p1.y));
      }
      const p2 = rEnd
        ? imagePixelToScreenPoint(rEnd, nextTx, nextTy, cur.scale, cur.rotation, cur.flipH, cur.flipV, info)
        : null;
      if (p1 && p2) {
        for (const line of [rulerLineBgRef.current, rulerLineFgRef.current]) {
          if (!line) continue;
          line.setAttribute('x1', String(p1.x));
          line.setAttribute('y1', String(p1.y));
          line.setAttribute('x2', String(p2.x));
          line.setAttribute('y2', String(p2.y));
        }
        if (rulerDotEndRef.current) {
          rulerDotEndRef.current.setAttribute('cx', String(p2.x));
          rulerDotEndRef.current.setAttribute('cy', String(p2.y));
        }
      }
    }
    if (minimapViewportRef.current) {
      const m = computeMinimapMetrics(
        info,
        cur.scale,
        nextTx,
        nextTy,
        cur.rotation,
        stageSize.w,
        stageSize.h,
        cur.flipH,
        cur.flipV,
      );
      const vpStyle = minimapViewportRef.current.style;
      vpStyle.left = `${m.rectLeft}px`;
      vpStyle.top = `${m.rectTop}px`;
      vpStyle.width = `${m.rectW}px`;
      vpStyle.height = `${m.rectH}px`;
    }
    if (info.is_tiled) {
      const tiles = computeVisibleImageTiles(
        info,
        cur.scale,
        nextTx,
        nextTy,
        cur.rotation,
        stageSize.w,
        stageSize.h,
        {
          dpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
          flipH: cur.flipH,
          flipV: cur.flipV,
        },
      );
      const sig = tiles.map((tile) => `${tile.z}:${tile.x}:${tile.y}`).join(',');
      if (sig !== lastTileSignatureRef.current) {
        lastTileSignatureRef.current = sig;
        scheduleDeferredTileTransform();
      }
    }
  }

  function handlePointerMove(e: PointerEvent<HTMLDivElement>) {
    if (compareActiveRef.current && info) {
      const rect = stageRef.current?.getBoundingClientRect();
      const cur = latestRef.current;
      const pt = screenPointToImagePixel(
        rect ? e.clientX - rect.left : e.clientX,
        rect ? e.clientY - rect.top : e.clientY,
        cur.tx,
        cur.ty,
        cur.scale,
        cur.rotation,
        cur.flipH,
        cur.flipV,
        info,
      );
      const store = useImageCompareStore.getState();
      if (pt) {
        store.publishCursor({ x: pt.x, y: pt.y, originDocId: tab.doc_id }, tab.doc_id);
      } else {
        store.publishCursor(null, tab.doc_id);
      }
    }
    if (pointersRef.current.has(e.pointerId)) {
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinchRef.current && pointersRef.current.size >= 2) {
        const [a, b] = [...pointersRef.current.values()];
        const geo = pinchGeometry(a, b);
        const rect = stageRef.current?.getBoundingClientRect();
        const cx = rect ? geo.cx - rect.left : geo.cx;
        const cy = rect ? geo.cy - rect.top : geo.cy;
        const nextScale =
          pinchRef.current.scale * (geo.distance / Math.max(1, pinchRef.current.distance));
        // Pan by midpoint movement, then zoom around the midpoint.
        const panDx = geo.cx - pinchRef.current.cx;
        const panDy = geo.cy - pinchRef.current.cy;
        pinchRef.current.cx = geo.cx;
        pinchRef.current.cy = geo.cy;
        if (info?.is_tiled) {
          scheduleDeferredTileTransform();
        }
        if (panDx !== 0 || panDy !== 0) {
          const clamped = clampImagePan(
            latestRef.current.tx + panDx,
            latestRef.current.ty + panDy,
            latestRef.current.scale,
            info,
            latestRef.current.rotation,
            stageSize.w,
            stageSize.h,
          );
          latestRef.current.tx = clamped.tx;
          latestRef.current.ty = clamped.ty;
          setTx(clamped.tx);
          setTy(clamped.ty);
        }
        zoomAtPoint(nextScale, cx, cy, false);
        return;
      }
    }
    if (rulerActive && info && !tiffPageError && rulerStartRef.current && !rulerEndRef.current) {
      const rect = stageRef.current?.getBoundingClientRect();
      if (rect) {
        const cur = latestRef.current;
        const px = rulerDraggingRef.current
          ? screenPointToClampedImagePixel(
              e.clientX - rect.left,
              e.clientY - rect.top,
              cur.tx,
              cur.ty,
              cur.scale,
              rotation,
              flipH,
              flipV,
              info,
            )
          : screenPointToImagePixel(
              e.clientX - rect.left,
              e.clientY - rect.top,
              cur.tx,
              cur.ty,
              cur.scale,
              rotation,
              flipH,
              flipV,
              info,
            );
        if (px) {
          rulerHoverRef.current = px;
          setRulerHover(px);
        }
      }
      return;
    }
    if (eyedropperActive && !dragRef.current.active) {
      samplePixelAtClient(e.clientX, e.clientY);
      return;
    }
    if (!dragRef.current.active || !panCaps.any) return;
    const dx = panCaps.x ? e.clientX - dragRef.current.lastX : 0;
    const dy = panCaps.y ? e.clientY - dragRef.current.lastY : 0;
    dragRef.current.lastX = e.clientX;
    dragRef.current.lastY = e.clientY;
    dragRef.current.vx = dx;
    dragRef.current.vy = dy;
    if (latestRef.current.fitKind !== 'custom') {
      latestRef.current.fitKind = 'custom';
      latestRef.current.fitMode = false;
      setFitKind('custom');
    }
    const clamped = clampImagePan(
      latestRef.current.tx + dx,
      latestRef.current.ty + dy,
      latestRef.current.scale,
      info,
      latestRef.current.rotation,
      stageSize.w,
      stageSize.h,
    );
    if (clamped.tx !== latestRef.current.tx || clamped.ty !== latestRef.current.ty) progress.accept();
    applyDomPan(clamped.tx, clamped.ty);
  }

  function handlePointerUp(e?: PointerEvent<HTMLDivElement>) {
    if (rulerDraggingRef.current) {
      rulerDraggingRef.current = false;
      const down = rulerDownClientRef.current;
      rulerDownClientRef.current = null;
      if (e?.type === 'pointercancel') {
        if (!rulerEndRef.current) {
          setRulerStart(null);
          setRulerHover(null);
        }
        return;
      }
      if (e && info && rulerStartRef.current && !rulerEndRef.current) {
        const rect = stageRef.current?.getBoundingClientRect();
        const movedPx = down ? Math.hypot(e.clientX - down.x, e.clientY - down.y) : 0;
        if (rect) {
          const cur = latestRef.current;
          const px = screenPointToClampedImagePixel(
            e.clientX - rect.left,
            e.clientY - rect.top,
            cur.tx,
            cur.ty,
            cur.scale,
            rotation,
            flipH,
            flipV,
            info,
          );
          if (px && (movedPx >= 4 || px.x !== rulerStartRef.current.x || px.y !== rulerStartRef.current.y)) {
            rulerEndRef.current = px;
            rulerHoverRef.current = null;
            setRulerEnd(px);
            setRulerHover(null);
          }
        }
      }
      return;
    }
    let pinchEnded = false;
    if (e) {
      pointersRef.current.delete(e.pointerId);
      if (pointersRef.current.size < 2 && pinchRef.current) {
        pinchRef.current = null;
        pinchEnded = true;
      }
    }
    if (!dragRef.current.active) {
      if (pinchEnded) flushTileTransform();
      return;
    }
    dragRef.current.active = false;
    if (!panCaps.any) {
      if (pinchEnded) flushTileTransform();
      return;
    }
    let vx = dragRef.current.vx;
    let vy = dragRef.current.vy;
    if (Math.hypot(vx, vy) < 1.8) {
      setTx(latestRef.current.tx);
      setTy(latestRef.current.ty);
      flushTileTransform();
      return;
    }

    const tick = () => {
      vx *= 0.9;
      vy *= 0.9;
      if (Math.hypot(vx, vy) < 0.25) {
        inertiaRafRef.current = null;
        setTx(latestRef.current.tx);
        setTy(latestRef.current.ty);
        flushTileTransform();
        return;
      }
      const clamped = clampImagePan(
        latestRef.current.tx + vx,
        latestRef.current.ty + vy,
        latestRef.current.scale,
        info,
        latestRef.current.rotation,
        stageSize.w,
        stageSize.h,
      );
      applyDomPan(clamped.tx, clamped.ty);
      inertiaRafRef.current = window.requestAnimationFrame(tick);
    };
    inertiaRafRef.current = window.requestAnimationFrame(tick);
  }

  function handleStageContextMenu(e: ReactMouseEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    setContextMenuPos({ x: e.clientX, y: e.clientY });
  }

  const panCaps = canImagePan(info, scale, rotation, stageSize.w, stageSize.h);

  const visibleTiles = useMemo(
    () =>
      transformReadyDocId !== tab.doc_id || tiffPage > 0
        ? []
        : computeVisibleImageTiles(
            info,
            tileTransform.scale,
            tileTransform.tx,
            tileTransform.ty,
            rotation,
            stageSize.w,
            stageSize.h,
            {
              dpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
              flipH,
              flipV,
            },
          ),
    [
      transformReadyDocId,
      tab.doc_id,
      info,
      tileTransform.scale,
      tileTransform.tx,
      tileTransform.ty,
      rotation,
      stageSize.w,
      stageSize.h,
      flipH,
      flipV,
    ],
  );
  lastTileSignatureRef.current = visibleTiles
    .map((tile) => `${tile.z}:${tile.x}:${tile.y}`)
    .join(',');

  useEffect(() => {
    const prev = prevTilesRef.current;
    const prevZ = prev[0]?.z;
    const nextZ = visibleTiles[0]?.z;
    prevTilesRef.current = visibleTiles;
    if (visibleTiles.length === 0) {
      setHeldTiles([]);
      return;
    }
    const allNewLoaded = visibleTiles.every((t) =>
      loadedTilesRef.current.has(`${t.z}-${t.x}-${t.y}`),
    );
    if (allNewLoaded) {
      setHeldTiles([]);
      return;
    }
    if (prevZ !== undefined && nextZ !== undefined && prevZ !== nextZ) {
      const readyPrev = prev.filter((t) =>
        loadedTilesRef.current.has(`${t.z}-${t.x}-${t.y}`),
      );
      if (readyPrev.length > 0) {
        setHeldTiles(readyPrev);
      }
    }
  }, [visibleTiles]);

  const handleTileReady = useCallback(
    (tileKey: string) => {
      loadedTilesRef.current.add(tileKey);
      if (
        visibleTiles.length > 0 &&
        visibleTiles.every((t) => loadedTilesRef.current.has(`${t.z}-${t.x}-${t.y}`))
      ) {
        setHeldTiles([]);
      }
    },
    [visibleTiles],
  );

  const backdropStyle = resolveStageBackdropStyle(stageBg);
  const showChecker = shouldRenderCheckerboard(checkerMode, info);
  const screenConstantCheckerPx = Math.max(2, 14 / Math.max(MIN_IMAGE_SCALE, scale));

  const exposureSummary = info
    ? [
        info.exif.focal_length,
        info.exif.f_number,
        info.exif.exposure_time,
        info.exif.iso ? `ISO ${info.exif.iso}` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  const currentSiblingMeta = siblingAt(siblingWindow, currentSiblingPosition);
  // Positions of an album of tens of thousands read better with digit grouping.
  const siblingCounterLabel = useMemo(() => {
    if (currentSiblingPosition < 0) return '—';
    const number = new Intl.NumberFormat(siblingLocale);
    return t('image_viewer.sibling_counter', {
      current: number.format(currentSiblingPosition + 1),
      total: number.format(siblingTotal),
    });
  }, [currentSiblingPosition, siblingTotal, siblingLocale, t]);
  const predecodedView = useMemo(() => {
    if (predecodedFallbackFailed || !currentSiblingMeta) return null;
    return getPredecodedView(
      thumbCacheKey(
        currentSiblingMeta.uri,
        currentSiblingMeta.size_bytes,
        currentSiblingMeta.modified_at,
      ),
    );
  }, [currentSiblingMeta, predecodedFallbackFailed]);
  const predecodedBaseSrc = predecodedView?.url ?? null;

  const directBaseSrc = info
    ? (info.page_count ?? 1) > 1 && (tiffPage > 0 || !info.is_tiled)
      ? `${buildImageAssetUrl(tab.doc_id, `page/${tiffPage}`)}${tiffPageReqId > 0 ? `?req=${tiffPageReqId}` : ''}`
      : buildImageAssetUrl(
          tab.doc_id,
          info.is_tiled && !info.is_animated ? 'preview' : 'raw',
        )
    : '';
  const needsOriginal = Boolean(
    info && predecodedView && !info.is_tiled && !info.is_svg && !info.is_animated &&
    predecodedView.width > 0 && predecodedView.height > 0 &&
    predecodedView.width * predecodedView.height < info.width * info.height,
  );
  // Opaque originals naturally cover their predecoded background as they paint, allowing
  // the browser's display-size decode. Transparent originals need an atomic layer swap.
  const opaquePreview = needsOriginal && !info?.has_alpha;
  const originalSrc = needsOriginal && decodedOriginal === directBaseSrc ? directBaseSrc : null;
  useEffect(() => {
    rawInfoRef.current = null;
    setTiffPage(0);
    setTiffPageError(false);
    setTiffPageReqId(0);
    if (tiffPageReqIdRef.current > 0) {
      void engineClient.requestCancel(tiffPageReqIdRef.current);
      tiffPageReqIdRef.current = 0;
    }
  }, [tab.doc_id]);

  useEffect(() => {
    if (tiffPage === 0 && rawInfoRef.current?.is_tiled) {
      setInfo(rawInfoRef.current);
    }
  }, [tiffPage]);

  const stepTiffPage = useCallback(
    (next: number) => {
      const total = info?.page_count ?? 1;
      if (total <= 1) return;
      const clamped = Math.min(total - 1, Math.max(0, next));
      if (clamped === tiffPage && !tiffPageError) return;
      if (tiffPageReqIdRef.current > 0) {
        void engineClient.requestCancel(tiffPageReqIdRef.current);
      }
      const reqId = clamped > 0 || !info?.is_tiled ? nextEngineRequestId() : 0;
      tiffPageReqIdRef.current = reqId;
      setTiffPageError(false);
      setImageLoadError(false);
      setTiffPageReqId(reqId);
      setTiffPage(clamped);
    },
    [info?.page_count, info?.is_tiled, tiffPage, tiffPageError],
  );

  tiffNavRef.current = (delta: number) => {
    const total = info?.page_count ?? 1;
    if (total <= 1) return false;
    const next = Math.min(total - 1, Math.max(0, tiffPage + delta));
    if (next === tiffPage) return false;
    stepTiffPage(next);
    return true;
  };
  useEffect(() => {
    const total = info?.page_count ?? 1;
    if (tiffPage > total - 1) setTiffPage(Math.max(0, total - 1));
  }, [info?.page_count, tiffPage]);

  const baseSrc = info ? opaquePreview ? directBaseSrc : predecodedBaseSrc ?? directBaseSrc : '';
  const originalRequestId = useMemo(
    () => needsOriginal && !opaquePreview && directBaseSrc ? nextEngineRequestId() : 0,
    [needsOriginal, opaquePreview, directBaseSrc],
  );
  const originalAssetSrc = `${directBaseSrc}?req=${originalRequestId}`;
  useEffect(() => {
    const element = originalImgRef.current;
    if (!needsOriginal || opaquePreview || !element) return;
    let active = true;
    const ready = async () => {
      try {
        if (typeof element.decode === 'function') await element.decode();
        if (!active || !element.naturalWidth) return;
        eyedropperCacheRef.current = null;
        setDecodedOriginal(directBaseSrc);
      } catch {
        if (active) { setBaseImgLoaded(true); setImageLoadError(true); }
      }
    };
    element.addEventListener('load', ready);
    if (element.complete && element.naturalWidth > 0) void ready();
    return () => {
      active = false;
      element.removeEventListener('load', ready);
      // Removing src from a still-connected image activates Chromium's broken-image
      // viewport listener, which can retain its detached subtree. React owns removal of
      // the element; cancel the engine request instead of mutating the retiring node.
      void engineClient.requestCancel(originalRequestId).catch(() => {});
    };
  }, [needsOriginal, opaquePreview, directBaseSrc, originalRequestId]);

  // Finish the current original before spending CPU on the next previews. A preview's load
  // event alone is not permission to compete with the current image's full-resolution decode.
  useEffect(() => {
    if (!baseImgLoaded || !info || (needsOriginal && !opaquePreview && !originalSrc) ||
      !siblingOrderReady || siblingTotal <= 1 || currentSiblingPosition < 0 || !canUseThumbBlobCache()) return;
    const controller = new AbortController();
    const offsets = lastNavDirection >= 0 ? [1, -1] : [-1, 1];
    const targets: ImageSiblingItem[] = [];
    for (const off of offsets) {
      // The neighbour past an end of the order is the image at its other end, when held.
      const position = ((currentSiblingPosition + off) % siblingTotal + siblingTotal) % siblingTotal;
      const item = siblingAt(siblingWindow, position);
      if (item && item.uri !== tab.uri && !targets.some((t) => t.uri === item.uri)) targets.push(item);
    }
    void (async () => {
      for (const item of targets) {
        if (controller.signal.aborted) break;
        await predecodeSiblingView(
          thumbCacheKey(item.uri, item.size_bytes, item.modified_at),
          buildImageAssetUrl(tab.doc_id, `sibling-view?uri=${encodeURIComponent(item.uri)}&max_px=${MAX_PREDECODED_VIEW_PIXELS}`),
          controller.signal,
        );
      }
    })();
    return () => controller.abort();
  }, [baseImgLoaded, info, needsOriginal, opaquePreview, originalSrc, siblingWindow, siblingOrderReady, siblingTotal, currentSiblingPosition, lastNavDirection, tab.doc_id, tab.uri]);

  const imgStyle: CSSProperties = {
    imageOrientation: 'from-image',
    imageRendering: pixelated ? 'pixelated' : 'auto',
  };

  const layerStyle: CSSProperties & { '--ov-checker-size'?: string } = {
    position: 'absolute',
    left: 0,
    top: 0,
    width: info ? `${info.width}px` : undefined,
    height: info ? `${info.height}px` : undefined,
    transformOrigin: 'center center',
    transform: info
      ? `translate3d(${tx - info.width / 2}px, ${ty - info.height / 2}px, 0) scale(${scale}) scale(${flipH ? -1 : 1}, ${flipV ? -1 : 1}) rotate(${rotation}deg)`
      : undefined,
    willChange: 'transform',
    '--ov-checker-size': `${screenConstantCheckerPx}px`,
  };

  const handleBaseImageReady = () => {
    setBaseImgLoaded(true);
    setImageLoadError(false);
    setTiffPageError(false);
    tiffPageReqIdRef.current = 0;
    if (
      (rawInfoRef.current?.page_count ?? info?.page_count ?? 1) > 1 &&
      (tiffPage > 0 || !rawInfoRef.current?.is_tiled)
    ) {
      const natW = baseImgRef.current?.naturalWidth ?? 0;
      const natH = baseImgRef.current?.naturalHeight ?? 0;
      if (natW > 0 && natH > 0) {
        setInfo((prev) =>
          prev && (prev.width !== natW || prev.height !== natH || prev.is_tiled)
            ? {
                ...prev,
                width: natW,
                height: natH,
                preview_width: natW,
                preview_height: natH,
                is_tiled: false,
              }
            : prev,
        );
      }
    }
    recordViewerFirstContentPaint(tab.doc_id);
    if (!firstFrameRecordedRef.current) {
      firstFrameRecordedRef.current = true;
      const store = useAppStore.getState();
      const docStart = store.consumeDocStartPerf(tab.doc_id);
      if (docStart !== undefined) {
        const e2eMs = Math.max(1, Math.round(performance.now() - docStart));
        store.updateTabOpenMs(tab.doc_id, e2eMs);
      } else {
        const renderMs = Math.max(0, Math.round(performance.now() - mountPerfRef.current));
        if (tab.open_ms === 0 && renderMs > 0) {
          store.updateTabOpenMs(tab.doc_id, renderMs);
        }
      }
    }
  };

  const handleBaseImageError = () => {
    notifySourceChangedBlocked(tab.doc_id);
    if (!opaquePreview && !originalSrc && predecodedBaseSrc && !predecodedFallbackFailed) {
      setPredecodedFallbackFailed(true);
      return;
    }
    if ((info?.page_count ?? 1) > 1 && (tiffPage > 0 || !info?.is_tiled)) {
      setBaseImgLoaded(true);
      setTiffPageError(true);
      return;
    }
    setBaseImgLoaded(true);
    setImageLoadError(true);
  };

  const hasResettableState =
    rotation !== 0 ||
    flipH ||
    flipV ||
    pixelated ||
    eyedropperLocked ||
    stageBg !== 'auto' ||
    checkerMode !== 'auto' ||
    fitKind === 'custom';

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* Document-Specific Toolbar */}
      <ViewerDocumentBar docId={tab.doc_id}>
        {hasSiblings && (
          <>
            <button
              type="button"
              data-testid="image-filmstrip-toggle"
              aria-label={t('image_viewer.filmstrip_toggle')}
              aria-pressed={showFilmstrip}
              onClick={() => setShowFilmstrip(!showFilmstrip)}
              className={`ov-btn-ghost ov-md-tool shrink-0 px-2 ${showFilmstrip ? 'ov-btn-ghost-active' : ''}`}
            >
              <IconFilmstrip size={14} />
            </button>

            <div className="ov-divider shrink-0" />
          </>
        )}

        {info && (info.page_count ?? 1) > 1 && (
          <div
            data-testid="image-tiff-pager"
            className="flex shrink-0 items-center gap-1 rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] px-1 py-0.5 text-[11px]"
          >
            <button
              type="button"
              data-testid="image-tiff-prev"
              disabled={tiffPage <= 0}
              aria-label={t('image_viewer.tiff_prev_page')}
              onClick={() => stepTiffPage(tiffPage - 1)}
              className="ov-btn-ghost h-5 w-5 justify-center px-0 disabled:opacity-35"
            >
              <IconChevronLeft size={12} />
            </button>
            <span
              data-testid="image-tiff-page-indicator"
              aria-live="polite"
              className="ov-num min-w-[3.2rem] text-center font-mono text-[10px]"
            >
              {tiffPage + 1} / {info.page_count ?? 1}
            </span>
            <button
              type="button"
              data-testid="image-tiff-next"
              disabled={tiffPage >= (info.page_count ?? 1) - 1}
              aria-label={t('image_viewer.tiff_next_page')}
              onClick={() => stepTiffPage(tiffPage + 1)}
              className="ov-btn-ghost h-5 w-5 justify-center px-0 disabled:opacity-35"
            >
              <IconChevronRight size={12} />
            </button>
          </div>
        )}

        <button
          type="button"
          data-testid="image-ruler-toggle"
          aria-pressed={rulerActive}
          disabled={!info || tiffPageError}
          onClick={toggleRuler}
          className={`ov-btn-ghost shrink-0 px-2 text-[11px] disabled:opacity-40 ${rulerActive ? 'ov-btn-ghost-active' : ''}`}
        >
          {t('image_viewer.ruler_toggle')}
        </button>

        {/* High-frequency 1-click actions: Rotate CCW/CW & Copy Image (single-source .ov-md-tool tooltips via aria-label) */}
        <button
          type="button"
          data-testid="image-rotate-ccw"
          aria-label={`${t('image_viewer.rotate_ccw')} (Shift+R)`}
          onClick={() => rotateBy(-90)}
          className="ov-btn-ghost ov-md-tool shrink-0 px-1.5"
        >
          <IconRotateCcw size={13} />
        </button>
        <button
          type="button"
          data-testid="image-rotate-cw"
          aria-label={`${t('image_viewer.rotate_cw')} (R)`}
          onClick={() => rotateBy(90)}
          className="ov-btn-ghost ov-md-tool shrink-0 px-1.5"
        >
          <IconRotateCw size={13} />
        </button>
        <button
          type="button"
          data-testid="image-copy-btn"
          aria-label={`${t('image_viewer.copy_image')} (Ctrl+C)`}
          onClick={() => void handleCopyImage()}
          className="ov-btn-ghost ov-md-tool shrink-0 px-1.5"
        >
          <IconCopy size={13} />
        </button>

        {/* Display Adjustments Menu + Shared More Tools Menu */}
        <ImageViewMenu
          stageBg={stageBg}
          checkerMode={checkerMode}
          wheelAction={wheelAction}
          hasAlpha={Boolean(info?.has_alpha || info?.is_svg)}
          flipH={flipH}
          flipV={flipV}
          pixelated={pixelated}
          eyedropperActive={eyedropperActive}
          onChangeStageBg={(next) => { progress.accept(); setStageBg(next); }}
          onChangeCheckerMode={(next) => { progress.accept(); setCheckerMode(next); }}
          onChangeWheelAction={handleChangeWheelAction}
          onToggleFlipH={() => { progress.accept(); setFlipH((v) => !v); }}
          onToggleFlipV={() => { progress.accept(); setFlipV((v) => !v); }}
          onTogglePixelated={() => { progress.accept(); setPixelated((v) => !v); }}
          onToggleEyedropper={toggleEyedropper}
        />

        <ViewerMoreMenu
          wrapRef={moreMenuWrapRef}
          open={openToolbarMenu === 'more'}
          active={isFullscreen || slideshowActive}
          label={t('image_viewer.more_tools')}
          onToggle={() =>
            setOpenToolbarMenu((cur) => (cur === 'more' ? 'none' : 'more'))
          }
          buttonTestId="image-more-tools-btn"
          menuTestId="image-more-tools-menu"
          menuClassName="w-56"
        >
          <button
            type="button"
            role="menuitem"
            data-testid="image-fullscreen-btn"
            onClick={() => {
              setOpenToolbarMenu('none');
              toggleFullscreen();
            }}
            className={`ov-menu-item justify-between ${isFullscreen ? 'ov-menu-item-active' : ''}`}
          >
            <span className="flex items-center gap-2">
              <IconPresentation size={13} />
              <span>
                {isFullscreen
                  ? t('image_viewer.exit_fullscreen')
                  : t('image_viewer.fullscreen')}
              </span>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="image-slideshow-btn"
            disabled={!hasSiblings}
            onClick={() => {
              setOpenToolbarMenu('none');
              toggleSlideshow();
            }}
            className={`ov-menu-item justify-between disabled:opacity-40 ${slideshowActive ? 'ov-menu-item-active' : ''}`}
          >
            <span className="flex items-center gap-2">
              {slideshowActive ? <IconPause size={13} /> : <IconPlay size={13} />}
              <span>
                {slideshowActive
                  ? t('image_viewer.slideshow_stop')
                  : t('image_viewer.slideshow_start')}
              </span>
            </span>
          </button>
          <div className="ov-menu-separator" />
          <button
            type="button"
            role="menuitem"
            data-testid="image-reset-view-btn"
            disabled={!hasResettableState}
            onClick={() => {
              handleResetView();
              setOpenToolbarMenu('none');
            }}
            className="ov-menu-item"
          >
            <IconReset />
            <span>{t('image_viewer.reset_view')}</span>
          </button>
        </ViewerMoreMenu>
      </ViewerDocumentBar>

      {/* Main Viewport + Collapsible EXIF Drawer */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div
          ref={stageRef}
          data-testid="image-stage"
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onPointerLeave={() =>
            useImageCompareStore.getState().publishCursor(null, tab.doc_id)
          }
          onDoubleClick={handleDoubleClick}
          onContextMenu={handleStageContextMenu}
          style={{ backgroundColor: backdropStyle.backgroundColor, touchAction: 'none' }}
          className={`group relative min-h-0 flex-1 overflow-hidden select-none transition-colors duration-150 ${
            eyedropperActive || rulerActive
              ? 'cursor-crosshair'
              : panCaps.any
                ? 'cursor-grab active:cursor-grabbing'
                : 'cursor-default'
          }`}
        >
          {tiffPageError && info && (info.page_count ?? 1) > 1 && (
            <div
              data-testid="image-tiff-page-error"
              role="alert"
              className="absolute inset-x-4 top-3 z-30 flex items-center justify-between gap-2 rounded-md border border-[var(--ov-danger)] bg-[var(--ov-bg)] px-3 py-1.5 text-xs shadow-sm"
            >
              <span className="min-w-0 flex-1 break-words text-[var(--ov-danger)]">
                {t('image_viewer.tiff_page_error', { page: tiffPage + 1 })}
              </span>
              <button
                type="button"
                data-testid="image-tiff-error-retry"
                onClick={() => stepTiffPage(tiffPage)}
                className="ov-btn-ghost shrink-0 px-2 text-[11px]"
              >
                {t('app_shell.reload_file')}
              </button>
            </div>
          )}

          {showLoadingHint && (!info || (!baseImgLoaded && !imageLoadError)) && (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-sm text-[var(--ov-muted)]">
              {t('image_viewer.loading')}
            </div>
          )}

          {!info ? (
            infoError ? (
              <div
                data-testid="image-info-error"
                className="flex h-full items-center justify-center p-6 text-center"
              >
                <div className="max-w-sm rounded-lg border border-[var(--ov-border)] bg-[var(--ov-surface)] px-4 py-3 text-xs text-[var(--ov-muted)]">
                  <div>{t('image_viewer.load_error')}</div>
                  <button
                    type="button"
                    data-testid="image-info-retry"
                    className="ov-btn-ghost mt-2 px-2"
                    onClick={() => {
                      setInfoError(false);
                      setLoadNonce((n) => n + 1);
                    }}
                  >
                    {t('image_viewer.retry')}
                  </button>
                </div>
              </div>
            ) : null
          ) : imageLoadError ? (
            <div
              data-testid="image-load-error"
              className="flex h-full items-center justify-center p-6 text-center"
            >
              <div className="max-w-sm rounded-lg border border-[var(--ov-border)] bg-[var(--ov-surface)] px-4 py-3 text-xs text-[var(--ov-muted)]">
                {t('image_viewer.load_error')}
              </div>
            </div>
          ) : (
            <div
              ref={transformLayerRef}
              data-testid="image-transform-layer"
              className={`ov-image-frame ${showChecker ? 'ov-checkerboard' : ''}`}
              style={layerStyle}
            >
              {svgRasterFactor > 1 ? (
                <div
                  style={{
                    width: `${info.width * svgRasterFactor}px`,
                    height: `${info.height * svgRasterFactor}px`,
                    transform: `scale(${1 / svgRasterFactor})`,
                    transformOrigin: '0 0',
                  }}
                >
                  <img
                    ref={baseImgRef}
                    src={baseSrc}
                    alt={tab.metadata.title}
                    crossOrigin="anonymous"
                    draggable={false}
                    onLoad={handleBaseImageReady}
                    onError={handleBaseImageError}
                    className="block h-full w-full select-none object-contain"
                    style={imgStyle}
                  />
                </div>
              ) : !originalSrc ? (
                <img
                  ref={baseImgRef}
                  src={baseSrc}
                  alt={tab.metadata.title}
                  crossOrigin="anonymous"
                  draggable={false}
                  onLoad={handleBaseImageReady}
                  onError={handleBaseImageError}
                  className={`block h-full w-full select-none object-contain ${
                    animSupported && (animPaused || animCanvasReady) ? 'invisible' : ''
                  }`}
                  style={opaquePreview && predecodedBaseSrc ? {
                    ...imgStyle,
                    backgroundImage: `url("${predecodedBaseSrc}")`,
                    backgroundSize: 'contain',
                    backgroundPosition: 'center',
                    backgroundRepeat: 'no-repeat',
                  } : imgStyle}
                />
              ) : null}
              {needsOriginal && !opaquePreview && (
                <img
                  ref={originalImgRef}
                  data-testid="image-original"
                  src={originalAssetSrc}
                  alt={tab.metadata.title}
                  crossOrigin="anonymous"
                  decoding="async"
                  draggable={false}
                  onError={() => { notifySourceChangedBlocked(tab.doc_id); setBaseImgLoaded(true); setImageLoadError(true); }}
                  className={`absolute inset-0 block h-full w-full select-none object-contain ${originalSrc ? '' : 'invisible'}`}
                  style={imgStyle}
                />
              )}
              {animSupported && (animPaused || animCanvasReady) && (
                <canvas
                  ref={animCanvasRef}
                  data-testid={animPaused ? 'image-anim-paused-canvas' : 'image-anim-live-canvas'}
                  width={info.width}
                  height={info.height}
                  className="pointer-events-none absolute inset-0 block h-full w-full"
                  style={imgStyle}
                />
              )}
              {heldTiles.map((tile) => (
                <img
                  key={`held-${tile.z}-${tile.x}-${tile.y}`}
                  src={buildImageAssetUrl(tab.doc_id, `tile/${tile.z}/${tile.x}/${tile.y}`)}
                  alt=""
                  draggable={false}
                  style={{
                    position: 'absolute',
                    left: `${tile.left}px`,
                    top: `${tile.top}px`,
                    width: `${tile.width}px`,
                    height: `${tile.height}px`,
                    zIndex: 1,
                    pointerEvents: 'none',
                    imageRendering: pixelated ? 'pixelated' : 'auto',
                  }}
                />
              ))}
              {visibleTiles.map((tile) => {
                const tileKey = `${tile.z}-${tile.x}-${tile.y}`;
                return (
                  <img
                    key={tileKey}
                    data-testid={
                      tile.z === 0
                        ? `image-tile-${tile.x}-${tile.y}`
                        : `image-tile-z${tile.z}-${tile.x}-${tile.y}`
                    }
                    src={buildImageAssetUrl(tab.doc_id, `tile/${tile.z}/${tile.x}/${tile.y}`)}
                    alt=""
                    decoding="async"
                    draggable={false}
                    onLoad={() => handleTileReady(tileKey)}
                    onError={() => { notifySourceChangedBlocked(tab.doc_id); handleTileReady(tileKey); }}
                    style={{
                      position: 'absolute',
                      left: `${tile.left}px`,
                      top: `${tile.top}px`,
                      width: `${tile.width}px`,
                      height: `${tile.height}px`,
                      zIndex: 2,
                      imageRendering: pixelated ? 'pixelated' : 'auto',
                    }}
                  />
                );
              })}
            </div>
          )}

          {hudText && (
            <div
              data-testid="image-hud-toast"
              className="pointer-events-none absolute inset-x-0 bottom-4 z-30 flex justify-center"
            >
              <span className="ov-num rounded-full border border-white/15 bg-black/70 px-3 py-1 font-mono text-xs font-medium text-white shadow-md backdrop-blur-sm">
                {hudText}
              </span>
            </div>
          )}

          {rulerActive && info && !tiffPageError && rulerStart && (() => {
            const activeEnd = rulerEnd ?? rulerHover;
            const p1 = imagePixelToScreenPoint(
              rulerStart,
              tx,
              ty,
              scale,
              rotation,
              flipH,
              flipV,
              info,
            );
            const p2 = activeEnd
              ? imagePixelToScreenPoint(
                  activeEnd,
                  tx,
                  ty,
                  scale,
                  rotation,
                  flipH,
                  flipV,
                  info,
                )
              : null;
            if (!p1) return null;
            const committed = Boolean(rulerEnd);
            return (
              <svg
                data-testid="image-ruler-overlay"
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-20 h-full w-full"
              >
                {p2 && (
                  <>
                    <line
                      ref={rulerLineBgRef}
                      x1={p1.x}
                      y1={p1.y}
                      x2={p2.x}
                      y2={p2.y}
                      stroke="rgba(0, 0, 0, 0.75)"
                      strokeWidth={3.5}
                      strokeLinecap="round"
                    />
                    <line
                      ref={rulerLineFgRef}
                      data-testid="image-ruler-line"
                      x1={p1.x}
                      y1={p1.y}
                      x2={p2.x}
                      y2={p2.y}
                      stroke="#38bdf8"
                      strokeWidth={1.75}
                      strokeDasharray={committed ? undefined : '5 4'}
                      strokeLinecap="round"
                    />
                  </>
                )}
                <circle
                  ref={rulerDotStartRef}
                  data-testid="image-ruler-dot-start"
                  cx={p1.x}
                  cy={p1.y}
                  r={4}
                  fill="#38bdf8"
                  stroke="#000000"
                  strokeWidth={1.5}
                />
                {p2 && (
                  <circle
                    ref={rulerDotEndRef}
                    data-testid="image-ruler-dot-end"
                    cx={p2.x}
                    cy={p2.y}
                    r={4}
                    fill={committed ? '#facc15' : '#38bdf8'}
                    stroke="#000000"
                    strokeWidth={1.5}
                  />
                )}
              </svg>
            );
          })()}

          {rulerActive && info && !tiffPageError && rulerStart && (rulerEnd ?? rulerHover) && (() => {
            const metrics = computeRulerMetrics(rulerStart, (rulerEnd ?? rulerHover)!);
            return (
              <div
                data-testid="image-ruler-readout"
                className="pointer-events-auto absolute end-3 top-3 z-30 flex items-center gap-2 rounded-full border border-white/15 bg-black/75 px-3 py-1 font-mono text-[11px] text-white shadow-lg backdrop-blur-md"
              >
                <span className="ov-num">
                  {t('image_viewer.ruler_summary', {
                    dx: metrics.dx,
                    dy: metrics.dy,
                    dist: metrics.distance,
                  })}
                </span>
                <button
                  type="button"
                  data-testid="image-ruler-clear"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    clearRulerPoints();
                  }}
                  className="text-[10px] text-white/80 underline hover:text-white"
                >
                  {t('image_viewer.ruler_clear')}
                </button>
              </div>
            );
          })()}

          {eyedropperActive && (
            <div
              data-testid="image-eyedropper-pill"
              className={`pointer-events-none absolute start-3 z-20 inline-flex items-center gap-2 rounded-full border border-white/15 bg-black/75 px-2.5 py-1 font-mono text-[11px] text-white shadow-lg backdrop-blur-md ${
                animSupported ? 'bottom-13' : 'bottom-3'
              }`}
            >
              {probeSample ? (
                <>
                  {probeSample.hex && (
                    <span
                      className="inline-block h-3 w-3 shrink-0 rounded-full border border-white/40"
                      style={{ backgroundColor: probeSample.hex }}
                      aria-hidden="true"
                    />
                  )}
                  <span className="ov-num">
                    X:{probeSample.x} Y:{probeSample.y}
                  </span>
                  {probeSample.hex && <span className="font-semibold">{probeSample.hex}</span>}
                  {probeSample.rgba && (
                    <span className="hidden text-white/75 sm:inline">{probeSample.rgba}</span>
                  )}
                </>
              ) : (
                <span>{t('image_viewer.eyedropper_hint')}</span>
              )}
            </div>
          )}

          {animSupported && (
            <ImageAnimationBar
              paused={animPaused}
              frameIndex={animFrameIndex}
              frameCount={animFrameCount}
              onTogglePause={toggleAnimPause}
              onStepFrame={stepAnimFrame}
            />
          )}

          {slideshowActive && hasSiblings && (
            <div
              data-testid="image-slideshow-bar"
              onPointerDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              className="pointer-events-none absolute inset-x-0 bottom-4 z-30 flex justify-center"
            >
              <div className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-black/75 px-3 py-1 text-xs text-white shadow-lg backdrop-blur-md">
                <button
                  type="button"
                  data-testid="image-slideshow-pause-btn"
                  aria-label={
                    slideshowPaused
                      ? t('image_viewer.slideshow_resume')
                      : t('image_viewer.slideshow_pause')
                  }
                  onClick={() => setSlideshowPaused((p) => !p)}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-full hover:bg-white/15"
                >
                  {slideshowPaused ? <IconPlay size={12} /> : <IconPause size={12} />}
                </button>
                <span className="ov-num px-1 font-mono text-[11px] text-white/90">
                  {siblingCounterLabel}
                </span>
                <div className="flex items-center gap-0.5 border-s border-white/15 ps-1.5">
                  {SLIDESHOW_INTERVALS.map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      data-testid={`image-slideshow-interval-${sec}`}
                      aria-pressed={slideshowIntervalSec === sec}
                      onClick={() => setSlideshowIntervalSec(sec)}
                      className={`ov-num rounded px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                        slideshowIntervalSec === sec
                          ? 'bg-white/25 font-semibold text-white'
                          : 'text-white/70 hover:bg-white/10 hover:text-white'
                      }`}
                    >
                      {t('image_viewer.slideshow_interval_sec', { sec })}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  data-testid="image-slideshow-stop-btn"
                  aria-label={t('image_viewer.slideshow_stop')}
                  onClick={() => {
                    setSlideshowActive(false);
                    setSlideshowPaused(false);
                  }}
                  className="ms-1 inline-flex h-6 w-6 items-center justify-center rounded-full text-white/80 hover:bg-white/15 hover:text-white"
                >
                  <IconClose size={11} />
                </button>
              </div>
            </div>
          )}

          {info && hasSiblings && (
            <>
              <button
                type="button"
                data-testid="image-stage-prev"
                aria-label={t('image_viewer.prev')}
                title={`${t('image_viewer.prev')} (←)`}
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={() => stepSibling(-1)}
                className="absolute start-3 top-1/2 z-20 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full border border-white/15 bg-black/45 text-white opacity-0 shadow-md backdrop-blur-sm transition-opacity duration-150 hover:bg-black/65 focus-visible:opacity-100 group-hover:opacity-100"
              >
                <IconChevronLeft size={16} />
              </button>
              <button
                type="button"
                data-testid="image-stage-next"
                aria-label={t('image_viewer.next')}
                title={`${t('image_viewer.next')} (→)`}
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={() => stepSibling(1)}
                className="absolute end-3 top-1/2 z-20 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full border border-white/15 bg-black/45 text-white opacity-0 shadow-md backdrop-blur-sm transition-opacity duration-150 hover:bg-black/65 focus-visible:opacity-100 group-hover:opacity-100"
              >
                <IconChevronRight size={16} />
              </button>
            </>
          )}

          {info && !imageLoadError && (
            <div data-testid="image-print-surface" className="hidden">
              <img
                src={needsOriginal && !opaquePreview ? originalAssetSrc : baseSrc}
                alt={tab.metadata.title}
                style={{
                  maxWidth: rotation === 90 || rotation === 270 ? '96vh' : '96vw',
                  maxHeight: rotation === 90 || rotation === 270 ? '96vw' : '96vh',
                  objectFit: 'contain',
                  transform: `scale(${flipH ? -1 : 1}, ${flipV ? -1 : 1}) rotate(${rotation}deg)`,
                  imageOrientation: 'from-image',
                }}
              />
            </div>
          )}

          {info && (
            <ImageMinimap
              src={baseSrc}
              info={info}
              scale={scale}
              tx={tx}
              ty={ty}
              rotation={rotation}
              flipH={flipH}
              flipV={flipV}
              stageW={stageSize.w}
              stageH={stageSize.h}
              viewportRef={minimapViewportRef}
              onPanToImagePoint={(nextTx, nextTy) => {
                stopInertia();
                const clamped = clampImagePan(
                  nextTx,
                  nextTy,
                  scale,
                  info,
                  rotation,
                  stageSize.w,
                  stageSize.h,
                );
                setFitKind('custom');
                latestRef.current.tx = clamped.tx;
                latestRef.current.ty = clamped.ty;
                setTx(clamped.tx);
                setTy(clamped.ty);
                publishCompareViewportRef.current(scale, clamped.tx, clamped.ty);
              }}
            />
          )}
        </div>

        {showInfo && info && (
          <ImageExifSidebar
            info={info}
            imageElement={originalSrc ? originalImgRef.current : baseImgRef.current}
            imageSrc={baseSrc}
          />
        )}
      </div>

      {showFilmstrip && siblingWindow && hasSiblings && (
        <ImageFilmstrip
          docId={tab.doc_id}
          currentUri={tab.uri}
          held={siblingWindow}
          sortMode={sortMode}
          onChangeSortMode={setSortMode}
          onSelectUri={selectSiblingUri}
        />
      )}

      {contextMenuPos && info && (
        <ImageContextMenu
          resourceUri={tab.uri}
          x={contextMenuPos.x}
          y={contextMenuPos.y}
          onClose={() => setContextMenuPos(null)}
          onCopyImage={() => void handleCopyImage()}
          onPrint={handlePrintImage}
          onFitWindow={applyFit}
          onActualSize={applyActualSize}
          onRotateCcw={() => rotateBy(-90)}
          onRotateCw={() => rotateBy(90)}
          onExcerptToCanvas={() => void (async () => {
            const source = animPaused && animCanvasRef.current ? animCanvasRef.current
              : decodedOriginal && originalImgRef.current ? originalImgRef.current : baseImgRef.current;
            // The menu can be opened while a large picture is still loading.
            if (source instanceof HTMLImageElement) await source.decode?.().catch(() => {});
            // Without a picture the card still names the file and leads back to it.
            const picture = await thumbnailOf(source && drawImageElement(
              source, info.width, info.height, rotation, flipH, flipV, EXCERPT_PICTURE_EDGE,
            )).catch(() => null);
            await appendDocRefToCanvas({
              title: tab.metadata.title,
              ...excerptSource(tab),
              sourceUri: tab.uri,
              viewerKind: 'image',
              excerpt: `${tab.metadata.title} (${info.width}×${info.height})`,
              picture,
              defaults: {
                defaultNotebookTitle: t('notes.default_notebook'),
                defaultSectionTitle: t('notes.default_section'),
                defaultPageTitle: t('notes.default_page'),
              },
            });
          })().catch(() => {})}
          onReload={onReloadTab ? () => onReloadTab(tab.doc_id) : undefined}
          onOpenWithDefaultApp={handleOpenWithDefaultApp}
          onCopyPath={() => void handleCopyPath()}
          onRevealInFolder={handleRevealInFolder}
          docId={tab.doc_id}
        />
      )}

      {/* Document-Specific Bottom Status Items */}
      <ViewerStatusItems>
        {hasSiblings && (
          <ViewerStepper
            prevLabel={t('image_viewer.prev')}
            nextLabel={t('image_viewer.next')}
            label={siblingCounterLabel}
            canPrev={hasSiblings}
            canNext={hasSiblings}
            onPrev={() => stepSibling(-1)}
            onNext={() => stepSibling(1)}
            prevTestId="image-prev-btn"
            nextTestId="image-next-btn"
            labelTestId="image-sibling-counter"
          />
        )}
        {siblingWindow?.scanTruncated && (
          <span
            data-testid="image-siblings-truncated"
            title={t('image_viewer.siblings_truncated_tooltip')}
            className="inline-flex shrink-0 whitespace-nowrap rounded-full border border-[var(--ov-border)] px-2 py-0.5 text-[10px] font-medium text-[var(--ov-fg)]"
          >
            {t('image_viewer.siblings_truncated')}
          </span>
        )}
        {hasSiblings && siblingOrderReady && sortMode === 'name' && siblingWindow?.collation === 'fallback' && (
          <span
            data-testid="image-sort-collation-badge"
            title={t('image_viewer.sort_fallback_tooltip')}
            className="hidden shrink-0 whitespace-nowrap rounded-full border border-[var(--ov-border)] px-2 py-0.5 text-[10px] md:inline-flex"
          >
            {t('image_viewer.sort_fallback')}
          </span>
        )}
        {info?.is_tiled && (
          <span className="hidden rounded-full bg-[var(--ov-accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--ov-fg)] md:inline-flex">
            {t('image_viewer.tiled_badge')}
          </span>
        )}
        {info?.is_animated && (
          <span className="hidden rounded-full border border-[var(--ov-border)] px-2 py-0.5 text-[10px] md:inline-flex">
            {t('image_viewer.animated_badge')}
          </span>
        )}
        {info?.is_svg && (
          <span className="hidden rounded-full border border-[var(--ov-border)] px-2 py-0.5 text-[10px] md:inline-flex">
            {t('image_viewer.svg_badge')}
          </span>
        )}
        {info?.is_raw_preview && (
          <span className="hidden rounded-full border border-[var(--ov-border)] px-2 py-0.5 text-[10px] md:inline-flex">
            {t('image_viewer.raw_preview_badge')}
            {info.original_width && info.original_height
              ? ` · ${info.original_width} × ${info.original_height}`
              : ''}
          </span>
        )}
        {info?.is_psd_preview && (
          <span className="hidden rounded-full border border-[var(--ov-border)] px-2 py-0.5 text-[10px] md:inline-flex">
            {t('image_viewer.psd_preview_badge')}
            {info.original_width && info.original_height &&
            (info.original_width !== info.width || info.original_height !== info.height)
              ? ` · ${info.original_width} × ${info.original_height}`
              : ''}
          </span>
        )}
        {info?.has_alpha && !info.is_svg && (
          <span className="hidden rounded-full border border-[var(--ov-border)] px-2 py-0.5 text-[10px] md:inline-flex">
            {t('image_viewer.alpha_badge')}
          </span>
        )}
        {exposureSummary && (
          <span className="ov-num hidden font-mono text-[11px] text-[var(--ov-muted)] sm:inline">
            {exposureSummary}
          </span>
        )}
        {info && (
          <span className="ov-num font-mono text-[11px]">
            {info.width} × {info.height} · {info.format}
          </span>
        )}
      </ViewerStatusItems>
    </div>
  );
}
