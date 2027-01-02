import {
  useCallback,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type PointerEvent,
  type SetStateAction,
  type WheelEvent,
} from 'react';
import type { TFunction } from 'i18next';
import {
  clampImagePan,
  computeVisibleImageTiles,
  computeWheelZoomFactor,
  imagePixelToScreenPoint,
  pinchGeometry,
  screenPointToClampedImagePixel,
  screenPointToImagePixel,
} from './imageGeometry';
import { computeMinimapMetrics } from './ImageMinimap';
import type { ImageProbeSample } from './ImageStageOverlays';
import { useImageCompareStore } from '../../store/imageCompareStore';
import type {
  ImageDocumentInfo,
  ImageFitKind,
  ImageWheelAction,
} from '../../types/engine';
import type { ReadingProgress } from '../../utils/readingProgress';

const WHEEL_NAV_COOLDOWN_MS = 120;

function toHexByte(n: number): string {
  return n.toString(16).padStart(2, '0').toUpperCase();
}

export interface UseImagePointerHandlersOptions {
  docId: number;
  info: ImageDocumentInfo | null;
  stageSize: { w: number; h: number };
  fitKind: ImageFitKind;
  scale: number;
  tx: number;
  ty: number;
  rotation: number;
  flipH: boolean;
  flipV: boolean;
  wheelAction: ImageWheelAction;
  hasSiblings: boolean;
  panCaps: { x: boolean; y: boolean; any: boolean };
  rulerActive: boolean;
  eyedropperActive: boolean;
  tiffPageError: boolean;
  animPaused: boolean;
  animFrameIndex: number;
  svgRasterFactor: number;
  decodedOriginal: string | null;
  stageRef: MutableRefObject<HTMLDivElement | null>;
  transformLayerRef: MutableRefObject<HTMLDivElement | null>;
  minimapViewportRef: MutableRefObject<HTMLDivElement | null>;
  baseImgRef: MutableRefObject<HTMLImageElement | null>;
  originalImgRef: MutableRefObject<HTMLImageElement | null>;
  animCanvasRef: MutableRefObject<HTMLCanvasElement | null>;
  eyedropperCacheRef: MutableRefObject<{
    key: string;
    canvas: HTMLCanvasElement;
    scaleX: number;
    scaleY: number;
  } | null>;
  wheelNavLastAtRef: MutableRefObject<number>;
  lastTileSignatureRef: MutableRefObject<string>;
  inertiaRafRef: MutableRefObject<number | null>;
  comparePublishRafRef: MutableRefObject<number | null>;
  pendingComparePublishRef: MutableRefObject<{ scale: number; tx: number; ty: number } | null>;
  dragRef: MutableRefObject<{
    active: boolean;
    lastX: number;
    lastY: number;
    vx: number;
    vy: number;
  }>;
  pointersRef: MutableRefObject<Map<number, { x: number; y: number }>>;
  pinchRef: MutableRefObject<{
    distance: number;
    cx: number;
    cy: number;
    scale: number;
  } | null>;
  compareActiveRef: MutableRefObject<boolean>;
  publishCompareViewportRef: MutableRefObject<(scale: number, tx: number, ty: number) => void>;
  rulerDraggingRef: MutableRefObject<boolean>;
  rulerDownClientRef: MutableRefObject<{ x: number; y: number } | null>;
  rulerStartRef: MutableRefObject<{ x: number; y: number } | null>;
  rulerEndRef: MutableRefObject<{ x: number; y: number } | null>;
  rulerHoverRef: MutableRefObject<{ x: number; y: number } | null>;
  rulerLineBgRef: MutableRefObject<SVGLineElement | null>;
  rulerLineFgRef: MutableRefObject<SVGLineElement | null>;
  rulerDotStartRef: MutableRefObject<SVGCircleElement | null>;
  rulerDotEndRef: MutableRefObject<SVGCircleElement | null>;
  latestRef: MutableRefObject<{
    scale: number;
    tx: number;
    ty: number;
    rotation: number;
    flipH: boolean;
    flipV: boolean;
    fitMode: boolean;
    fitKind: ImageFitKind;
  }>;
  progress: ReadingProgress;
  setTx: Dispatch<SetStateAction<number>>;
  setTy: Dispatch<SetStateAction<number>>;
  setFitKind: Dispatch<SetStateAction<ImageFitKind>>;
  setProbeSample: Dispatch<SetStateAction<ImageProbeSample | null>>;
  setRulerStart: Dispatch<SetStateAction<{ x: number; y: number } | null>>;
  setRulerEnd: Dispatch<SetStateAction<{ x: number; y: number } | null>>;
  setRulerHover: Dispatch<SetStateAction<{ x: number; y: number } | null>>;
  setContextMenuPos: Dispatch<SetStateAction<{ x: number; y: number } | null>>;
  stopInertia: () => void;
  clearDeferredTileCommit: () => void;
  flushTileTransform: () => void;
  scheduleDeferredTileTransform: () => void;
  stepSibling: (delta: -1 | 1) => void;
  zoomAtPoint: (nextScale: number, cx: number, cy: number, recordProgress?: boolean) => void;
  applyFit: () => void;
  flashHud: (label: string) => void;
  t: TFunction;
}

/** Handles wheel zoom/navigation, pointer pan with inertia, touch pinch, eyedropper sampling, and pixel ruler dragging. */
export function useImagePointerHandlers({
  docId,
  info,
  stageSize,
  fitKind,
  scale,
  tx,
  ty,
  rotation,
  flipH,
  flipV,
  wheelAction,
  hasSiblings,
  panCaps,
  rulerActive,
  eyedropperActive,
  tiffPageError,
  animPaused,
  animFrameIndex,
  svgRasterFactor,
  decodedOriginal,
  stageRef,
  transformLayerRef,
  minimapViewportRef,
  baseImgRef,
  originalImgRef,
  animCanvasRef,
  eyedropperCacheRef,
  wheelNavLastAtRef,
  lastTileSignatureRef,
  inertiaRafRef,
  comparePublishRafRef,
  pendingComparePublishRef,
  dragRef,
  pointersRef,
  pinchRef,
  compareActiveRef,
  publishCompareViewportRef,
  rulerDraggingRef,
  rulerDownClientRef,
  rulerStartRef,
  rulerEndRef,
  rulerHoverRef,
  rulerLineBgRef,
  rulerLineFgRef,
  rulerDotStartRef,
  rulerDotEndRef,
  latestRef,
  progress,
  setTx,
  setTy,
  setFitKind,
  setProbeSample,
  setRulerStart,
  setRulerEnd,
  setRulerHover,
  setContextMenuPos,
  stopInertia,
  clearDeferredTileCommit,
  flushTileTransform,
  scheduleDeferredTileTransform,
  stepSibling,
  zoomAtPoint,
  applyFit,
  flashHud,
  t,
}: UseImagePointerHandlersOptions) {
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
          const srcKey = `${docId}:${animPaused ? animFrameIndex : 'live'}:svg${svgRasterFactor}`;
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
    [info, tx, ty, scale, rotation, flipH, flipV, animPaused, animFrameIndex, svgRasterFactor, docId, decodedOriginal, stageRef, animCanvasRef, originalImgRef, baseImgRef, eyedropperCacheRef, setProbeSample],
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
        store.publishCursor({ x: pt.x, y: pt.y, originDocId: docId }, docId);
      } else {
        store.publishCursor(null, docId);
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

  return {
    handleWheel,
    handleDoubleClick,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handleStageContextMenu,
  };
}
