import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { TFunction } from 'i18next';
import { renderImageElementToRgba } from './imageClipboard';
import { computeImageFitTransform } from './imageGeometry';
import { buildImageAssetUrl, engineClient } from '../../services/engineClient';
import { notifyBlockedSourceFromResponse } from '../../services/externalChangeRegistry';
import type {
  ImageCheckerMode,
  ImageDocumentInfo,
  ImageFitKind,
  ImageStageBackdrop,
} from '../../types/engine';
import { registerViewerCommandProvider, type ViewerPaletteCommand } from '../../utils/commandRegistry';
import type { ReadingProgress } from '../../utils/readingProgress';
import { formatResourceUriLocation } from '../../utils/resourceUri';

export interface WebImageDecoderInstance {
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

export interface UseImageAnimationAndActionsOptions {
  docId: number;
  uri: string;
  title: string;
  info: ImageDocumentInfo | null;
  stageSize: { w: number; h: number };
  rotation: number;
  flipH: boolean;
  flipV: boolean;
  decodedOriginal: string | null;
  imageLoadError: boolean;
  tiffPageError: boolean;
  isFullscreen: boolean;
  hasSiblings: boolean;
  slideshowActive: boolean;
  altHeld: boolean;
  eyedropperLocked: boolean;
  animPaused: boolean;
  animFailed: boolean;
  setAnimFailed: Dispatch<SetStateAction<boolean>>;
  setAnimPaused: Dispatch<SetStateAction<boolean>>;
  setAnimFrameIndex: Dispatch<SetStateAction<number>>;
  setAnimFrameCount: Dispatch<SetStateAction<number | null>>;
  setAnimCanvasReady: Dispatch<SetStateAction<boolean>>;
  setRotation: Dispatch<SetStateAction<number>>;
  setFlipH: Dispatch<SetStateAction<boolean>>;
  setFlipV: Dispatch<SetStateAction<boolean>>;
  setPixelated: Dispatch<SetStateAction<boolean>>;
  setEyedropperLocked: Dispatch<SetStateAction<boolean>>;
  setStageBg: (next: ImageStageBackdrop) => void;
  setCheckerMode: (next: ImageCheckerMode) => void;
  setFitKind: Dispatch<SetStateAction<ImageFitKind>>;
  setScale: Dispatch<SetStateAction<number>>;
  setTx: Dispatch<SetStateAction<number>>;
  setTy: Dispatch<SetStateAction<number>>;
  setSlideshowActive: Dispatch<SetStateAction<boolean>>;
  setSlideshowPaused: Dispatch<SetStateAction<boolean>>;
  baseImgRef: MutableRefObject<HTMLImageElement | null>;
  originalImgRef: MutableRefObject<HTMLImageElement | null>;
  animCanvasRef: MutableRefObject<HTMLCanvasElement | null>;
  animDecoderRef: MutableRefObject<WebImageDecoderInstance | null>;
  animDecoderPromiseRef: MutableRefObject<Promise<WebImageDecoderInstance | null> | null>;
  animDecoderEpochRef: MutableRefObject<number>;
  animSeqRef: MutableRefObject<number>;
  animPlayTimerRef: MutableRefObject<number | null>;
  animFrameIndexRef: MutableRefObject<number>;
  animFrameCountRef: MutableRefObject<number | null>;
  eyedropperCacheRef: MutableRefObject<{
    key: string;
    canvas: HTMLCanvasElement;
    scaleX: number;
    scaleY: number;
  } | null>;
  latestRef: MutableRefObject<{
    scale: number;
    tx: number;
    ty: number;
    rotation: number;
  }>;
  publishCompareViewportRef: MutableRefObject<(s: number, x: number, y: number) => void>;
  progress: ReadingProgress;
  stopInertia: () => void;
  clearDeferredTileCommit: () => void;
  clearRulerPoints: () => void;
  toggleRuler: () => void;
  toggleFullscreen: () => void;
  rotateBy: (deltaDeg: number) => void;
  flashHud: (label: string) => void;
  onOpenWithDefaultApp?: (uri: string) => void;
  t: TFunction;
}

/** Manages ImageDecoder frame playback, copy/print/reset actions, and Command Palette registrations. */
export function useImageAnimationAndActions({
  docId,
  uri,
  title,
  info,
  stageSize,
  rotation,
  flipH,
  flipV,
  decodedOriginal,
  imageLoadError,
  tiffPageError,
  isFullscreen,
  hasSiblings,
  slideshowActive,
  altHeld,
  eyedropperLocked,
  animPaused,
  animFailed,
  setAnimFailed,
  setAnimPaused,
  setAnimFrameIndex,
  setAnimFrameCount,
  setAnimCanvasReady,
  setRotation,
  setFlipH,
  setFlipV,
  setPixelated,
  setEyedropperLocked,
  setStageBg,
  setCheckerMode,
  setFitKind,
  setScale,
  setTx,
  setTy,
  setSlideshowActive,
  setSlideshowPaused,
  baseImgRef,
  originalImgRef,
  animCanvasRef,
  animDecoderRef,
  animDecoderPromiseRef,
  animDecoderEpochRef,
  animSeqRef,
  animPlayTimerRef,
  animFrameIndexRef,
  animFrameCountRef,
  eyedropperCacheRef,
  latestRef,
  publishCompareViewportRef,
  progress,
  stopInertia,
  clearDeferredTileCommit,
  clearRulerPoints,
  toggleRuler,
  toggleFullscreen,
  rotateBy,
  flashHud,
  onOpenWithDefaultApp,
  t,
}: UseImageAnimationAndActionsOptions) {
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
    const docIdAtStart = docId;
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
  }, [info, animSupported, docId, animDecoderRef, animDecoderPromiseRef, animDecoderEpochRef, setAnimFrameCount]);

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
    [info, ensureAnimDecoder, animSeqRef, animFrameCountRef, animFrameIndexRef, animCanvasRef, eyedropperCacheRef, setAnimFailed, setAnimCanvasReady, setAnimFrameIndex, setAnimFrameCount],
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
  }, [animSupported, animPaused, showAnimFrame, animPlayTimerRef, animFrameIndexRef]);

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
  }, [animSupported, animPaused, showAnimFrame, setAnimPaused, eyedropperCacheRef, animPlayTimerRef, animFrameIndexRef]);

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
    [animSupported, showAnimFrame, animPlayTimerRef, animFrameIndexRef, setAnimPaused],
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
      const highRes = await loadOffscreenImage(buildImageAssetUrl(docId, 'copy-image'));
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
  }, [info, docId, animPaused, decodedOriginal, rotation, flipH, flipV, flashHud, t, animCanvasRef, originalImgRef, baseImgRef]);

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
    return registerViewerCommandProvider(docId, () => paletteCommandsRef.current());
  }, [docId]);

  const handleCopyPath = useCallback(async () => {
    const loc = formatResourceUriLocation(uri, title);
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(loc.fullPath);
        flashHud(t('menu.path_copied'));
      } catch {
        // Ignore clipboard denial
      }
    }
  }, [uri, title, flashHud, t]);

  const handleRevealInFolder = useCallback(() => {
    void engineClient.revealInFileManager(uri);
  }, [uri]);

  const handleOpenWithDefaultApp = useCallback(() => {
    if (onOpenWithDefaultApp) {
      onOpenWithDefaultApp(uri);
    } else {
      void engineClient.openWithDefaultApp(uri);
    }
  }, [onOpenWithDefaultApp, uri]);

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
    progress,
    latestRef,
    setRotation,
    setFlipH,
    setFlipV,
    setPixelated,
    setEyedropperLocked,
    clearRulerPoints,
    setStageBg,
    setCheckerMode,
    setFitKind,
    setScale,
    setTx,
    setTy,
    publishCompareViewportRef,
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

  return {
    animSupported,
    eyedropperActive,
    toggleAnimPause,
    stepAnimFrame,
    handleCopyImage,
    handleCopyPath,
    handleRevealInFolder,
    handleOpenWithDefaultApp,
    handleResetView,
    handlePrintImage,
  };
}
