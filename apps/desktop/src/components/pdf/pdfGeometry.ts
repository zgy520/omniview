import { useEffect, useState } from 'react';
import type { PdfPageMetric, PdfRenderCrop } from '../../types/engine';

/** Standard CSS 96 DPI / PDF 72 pt ratio. */
export const PDF_CSS_PT_SCALE = 96 / 72;
export const MIN_PDF_ZOOM = 0.25;
export const MAX_PDF_ZOOM = 6.0;
const MAX_AUXILIARY_PDF_ZOOM = 5.0;
export const CROP_ZOOM_THRESHOLD = 2.5;
export const CROP_PIXEL_THRESHOLD = 3072;
export const ZOOM_STEPS = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0, 5.0, MAX_PDF_ZOOM,
] as const;

export type PdfRotation = 0 | 90 | 180 | 270;

export interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ViewportBox {
  scrollLeft: number;
  scrollTop: number;
  width: number;
  height: number;
}

export interface PageStageBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function clampPdfZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1.0;
  return Number(Math.min(MAX_PDF_ZOOM, Math.max(MIN_PDF_ZOOM, zoom)).toFixed(2));
}

/** Split-pane zoom and presentation fit keep their own ceiling. */
export function clampAuxiliaryPdfZoom(zoom: number): number {
  return Math.min(MAX_AUXILIARY_PDF_ZOOM, clampPdfZoom(zoom));
}

/** Steps along the main PDF reader's zoom stops. */
export function stepPdfZoom(current: number, direction: -1 | 1): number {
  const cur = clampPdfZoom(current);
  const eps = 0.005;
  if (direction > 0) {
    for (const stop of ZOOM_STEPS) {
      if (stop > cur + eps) return stop;
    }
    return MAX_PDF_ZOOM;
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (ZOOM_STEPS[i] < cur - eps) return ZOOM_STEPS[i];
  }
  return MIN_PDF_ZOOM;
}

export function normalizeRotation(deg: number | undefined | null): PdfRotation {
  if (typeof deg !== 'number' || !Number.isFinite(deg)) return 0;
  const mod = ((Math.round(deg / 90) * 90) % 360 + 360) % 360;
  if (mod === 90 || mod === 180 || mod === 270) return mod;
  return 0;
}

export function getRotatedPagePts(
  metric: PdfPageMetric,
  rotation: PdfRotation,
): { widthPt: number; heightPt: number } {
  const sideways = rotation === 90 || rotation === 270;
  return {
    widthPt: sideways ? metric.height_pt : metric.width_pt,
    heightPt: sideways ? metric.width_pt : metric.height_pt,
  };
}

export function getRotatedPageCssSize(
  metric: PdfPageMetric,
  zoom: number,
  rotation: PdfRotation,
): { widthPx: number; heightPx: number } {
  const { widthPt, heightPt } = getRotatedPagePts(metric, rotation);
  return {
    widthPx: Math.max(120, Math.round(widthPt * zoom * PDF_CSS_PT_SCALE)),
    heightPx: Math.max(120, Math.round(heightPt * zoom * PDF_CSS_PT_SCALE)),
  };
}

export function getDevicePixelRatioSafe(): number {
  if (typeof window === 'undefined') return 1;
  const raw = window.devicePixelRatio;
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  return Math.min(3, Math.max(1, raw));
}

/**
 * Reactive DPR (PDF-05): moving the window across monitors with different
 * scaling can leave the CSS viewport size unchanged, so a plain render-time
 * `devicePixelRatio` read never re-renders and the page stays at the old
 * monitor's bitmap scale (blurry after 1x→2x, wasteful after 2x→1x).
 * Subscribe to resolution media-query changes (re-armed after each change,
 * since the query pins the current ratio) plus window resize as a fallback.
 */
const dprListeners = new Set<() => void>();
let dprMediaQuery: MediaQueryList | null = null;
let dprObservedRatio: number | null = null;

function rearmDprMediaQuery(): void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
  const currentRatio = window.devicePixelRatio;
  if (dprMediaQuery && dprObservedRatio === currentRatio) return;
  if (dprMediaQuery) dprMediaQuery.removeEventListener?.('change', handleDprMediaChange);
  dprObservedRatio = currentRatio;
  dprMediaQuery = window.matchMedia(`(resolution: ${currentRatio}dppx)`);
  dprMediaQuery.addEventListener?.('change', handleDprMediaChange);
}

function notifyDprListeners(): void {
  for (const listener of dprListeners) {
    listener();
  }
}

function handleDprMediaChange(): void {
  rearmDprMediaQuery();
  notifyDprListeners();
}

function handleDprResize(): void {
  rearmDprMediaQuery();
  notifyDprListeners();
}

function subscribeDprListener(listener: () => void): () => void {
  if (dprListeners.size === 0 && typeof window !== 'undefined') {
    rearmDprMediaQuery();
    window.addEventListener('resize', handleDprResize);
  }
  dprListeners.add(listener);
  return () => {
    dprListeners.delete(listener);
    if (dprListeners.size === 0 && typeof window !== 'undefined') {
      window.removeEventListener('resize', handleDprResize);
      if (dprMediaQuery) {
        dprMediaQuery.removeEventListener?.('change', handleDprMediaChange);
        dprMediaQuery = null;
        dprObservedRatio = null;
      }
    }
  };
}

export function useDevicePixelRatio(): number {
  const [dpr, setDpr] = useState<number>(() => getDevicePixelRatioSafe());
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const update = () => setDpr(getDevicePixelRatioSafe());
    update();
    return subscribeDprListener(update);
  }, []);
  return dpr;
}

export function shouldUseCropRendering(
  metric: PdfPageMetric,
  zoom: number,
  rotation: PdfRotation,
  dpr: number,
): boolean {
  if (zoom > CROP_ZOOM_THRESHOLD) return true;
  const { widthPt, heightPt } = getRotatedPagePts(metric, rotation);
  const physScale = zoom * PDF_CSS_PT_SCALE * dpr;
  return Math.max(widthPt * physScale, heightPt * physScale) > CROP_PIXEL_THRESHOLD;
}

function quantizeRenderScale(raw: number, minScale: number, maxScale: number): number {
  const clamped = Math.min(maxScale, Math.max(minScale, raw));
  const stepped = Math.ceil(clamped * 4 - 1e-6) / 4;
  return Number(Math.min(maxScale, Math.max(minScale, stepped)).toFixed(2));
}

export function computeFullPageRenderScale(zoom: number, dpr: number): number {
  const target = zoom * PDF_CSS_PT_SCALE * dpr;
  // Below 100% zoom, avoid oversampling tiny overview pages at 1.5x (saves 4x pixel decode work).
  const minScale = zoom < 0.99 ? 0.75 : 1.5;
  const effective = zoom < 0.99 ? target * 1.15 : target;
  return quantizeRenderScale(effective, minScale, 3.0);
}

export function computeCropRenderScale(zoom: number, dpr: number): number {
  const target = zoom * PDF_CSS_PT_SCALE * dpr;
  // PDF-05: no 2.5x floor. Crop mode also triggers for oversized pages
  // (engineering drawings) at low zoom, where a 2.5x floor oversampled
  // 1.88x linearly (3.5x pixels) versus the physical display size and
  // evicted body pages from the render cache. The ceil-quantized target
  // already covers the physical pixels; the 8x cap bounds 600% / DPR 2
  // (target 16x) to a deliberate 0.5x-linear undersample.
  return quantizeRenderScale(target, 0.75, 8.0);
}

/**
 * Hysteresis check: returns true if `prevCrop` still covers the current visible
 * slice of the page with enough safety margin that no re-render is needed yet.
 */
export function shouldReuseViewportCrop(
  prevCrop: PdfRenderCrop,
  page: PageStageBounds,
  viewport: ViewportBox,
): boolean {
  if (page.width <= 0 || page.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return false;
  }

  const visLeft = Math.max(page.left, viewport.scrollLeft);
  const visTop = Math.max(page.top, viewport.scrollTop);
  const visRight = Math.min(page.left + page.width, viewport.scrollLeft + viewport.width);
  const visBottom = Math.min(page.top + page.height, viewport.scrollTop + viewport.height);

  if (visRight <= visLeft || visBottom <= visTop) {
    return false;
  }

  const rawX0 = (visLeft - page.left) / page.width;
  const rawY0 = (visTop - page.top) / page.height;
  const rawX1 = (visRight - page.left) / page.width;
  const rawY1 = (visBottom - page.top) / page.height;
  const visW = rawX1 - rawX0;
  const visH = rawY1 - rawY0;

  if (rawX0 <= 0.01 && rawY0 <= 0.01 && visW >= 0.98 && visH >= 0.98) {
    return false;
  }

  if (
    prevCrop.w > Math.min(1, visW * 2.5 + 0.12) ||
    prevCrop.h > Math.min(1, visH * 2.5 + 0.12)
  ) {
    return false;
  }

  const prevX1 = prevCrop.x + prevCrop.w;
  const prevY1 = prevCrop.y + prevCrop.h;
  const marginX = Math.min(0.03, visW * 0.15);
  const marginY = Math.min(0.03, visH * 0.15);

  const leftOk = prevCrop.x <= 0.001 ? rawX0 >= 0 : rawX0 >= prevCrop.x + marginX;
  const topOk = prevCrop.y <= 0.001 ? rawY0 >= 0 : rawY0 >= prevCrop.y + marginY;
  const rightOk = prevX1 >= 0.999 ? rawX1 <= 1 : rawX1 <= prevX1 - marginX;
  const bottomOk = prevY1 >= 0.999 ? rawY1 <= 1 : rawY1 <= prevY1 - marginY;

  return leftOk && topOk && rightOk && bottomOk;
}

/**
 * Computes a quantized normalized crop rectangle `[0, 1]` representing the visible
 * slice of a high-zoom page inside the scroll viewport, padded with 15% overscan.
 */
export function computeNormalizedViewportCrop(
  page: PageStageBounds,
  viewport: ViewportBox,
): PdfRenderCrop | null {
  if (page.width <= 0 || page.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return null;
  }

  const visLeft = Math.max(page.left, viewport.scrollLeft);
  const visTop = Math.max(page.top, viewport.scrollTop);
  const visRight = Math.min(page.left + page.width, viewport.scrollLeft + viewport.width);
  const visBottom = Math.min(page.top + page.height, viewport.scrollTop + viewport.height);

  if (visRight <= visLeft || visBottom <= visTop) {
    return null;
  }

  const rawX = (visLeft - page.left) / page.width;
  const rawY = (visTop - page.top) / page.height;
  const rawW = (visRight - visLeft) / page.width;
  const rawH = (visBottom - visTop) / page.height;

  // Add 15% overscan margin so micro-scrolls do not re-trigger renders.
  const padX = Math.max(0.04, rawW * 0.15);
  const padY = Math.max(0.04, rawH * 0.15);

  const quantizeDown = (v: number) => Math.max(0, Math.floor(v * 50) / 50);
  const quantizeUp = (v: number) => Math.min(1, Math.ceil(v * 50) / 50);

  const x0 = quantizeDown(rawX - padX);
  const y0 = quantizeDown(rawY - padY);
  const x1 = quantizeUp(rawX + rawW + padX);
  const y1 = quantizeUp(rawY + rawH + padY);

  const w = Number(Math.max(0.02, Math.min(1 - x0, x1 - x0)).toFixed(4));
  const h = Number(Math.max(0.02, Math.min(1 - y0, y1 - y0)).toFixed(4));

  // If almost the entire page is visible anyway, no crop overlay needed.
  if (x0 <= 0.01 && y0 <= 0.01 && w >= 0.98 && h >= 0.98) {
    return null;
  }

  return {
    x: Number(x0.toFixed(4)),
    y: Number(y0.toFixed(4)),
    w,
    h,
  };
}

/** Transforms unrotated PDF normalized coordinates `[0, 1]` into clockwise-rotated page space. */
export function transformRectForRotation(
  rect: NormalizedRect,
  rotation: PdfRotation,
): NormalizedRect {
  switch (rotation) {
    case 90:
      return {
        x: Math.max(0, 1 - rect.y - rect.h),
        y: rect.x,
        w: rect.h,
        h: rect.w,
      };
    case 180:
      return {
        x: Math.max(0, 1 - rect.x - rect.w),
        y: Math.max(0, 1 - rect.y - rect.h),
        w: rect.w,
        h: rect.h,
      };
    case 270:
      return {
        x: rect.y,
        y: Math.max(0, 1 - rect.x - rect.w),
        w: rect.h,
        h: rect.w,
      };
    default:
      return rect;
  }
}

export const PDF_FAST_SCROLL_VELOCITY_PX_S = 1800;
export const PDF_SCROLL_IDLE_MS = 160;
export const PDF_FAST_SCROLL_SETTLE_MS = 120;
export const PDF_LOW_FALLBACK_QUEUE_THRESHOLD = 2;

export interface PdfScrollMotionState {
  lastScrollTop: number;
  lastScrollTs: number;
  velocityPxPerSec: number;
}

export interface PdfScrollRenderHint {
  fastScroll: boolean;
  metadataDelayMs: number;
  hiQueueDepth: number;
}

export function createPdfScrollMotion(): PdfScrollMotionState {
  return { lastScrollTop: 0, lastScrollTs: 0, velocityPxPerSec: 0 };
}

/** Updates an EMA scroll velocity tracker (px/s) from a stage scrollTop sample. */
export function recordPdfScrollSample(
  state: PdfScrollMotionState,
  scrollTop: number,
  nowMs: number,
): number {
  const dy = Math.abs(scrollTop - state.lastScrollTop);
  if (state.lastScrollTs <= 0) {
    state.lastScrollTop = scrollTop;
    state.lastScrollTs = nowMs;
    const inst = dy > 0 ? (dy / 16) * 1000 : 0;
    state.velocityPxPerSec = inst;
    return inst;
  }
  const dtMs = nowMs - state.lastScrollTs;
  state.lastScrollTop = scrollTop;
  state.lastScrollTs = nowMs;
  if (dtMs <= 0 || dtMs > PDF_SCROLL_IDLE_MS) {
    const clampedDt = dtMs > 0 ? Math.min(dtMs, PDF_SCROLL_IDLE_MS) : 16;
    const inst = dy > 0 ? (dy / Math.max(16, clampedDt)) * 1000 : 0;
    state.velocityPxPerSec = inst;
    return inst;
  }
  const inst = (dy / Math.max(8, dtMs)) * 1000;
  state.velocityPxPerSec = state.velocityPxPerSec * 0.45 + inst * 0.55;
  return state.velocityPxPerSec;
}

/** True only during genuinely rapid scrolling (fling/scrollbar drag), never during calm reading scrolls. */
export function isPdfFastScrolling(state: PdfScrollMotionState, nowMs: number): boolean {
  if (state.lastScrollTs <= 0) return false;
  if (nowMs - state.lastScrollTs > PDF_SCROLL_IDLE_MS) return false;
  return state.velocityPxPerSec >= PDF_FAST_SCROLL_VELOCITY_PX_S;
}

/** ADR-018 hard pixel budget for PDF rectangular high-res region copy (16 MP = 64 MiB BGRA). */
export const PDF_REGION_MAX_PIXELS = 16 * 1024 * 1024;
/** Backend bitmap single-side cap; a region wider/taller than this must be refused, never downscaled. */
export const PDF_REGION_MAX_DIM = 4096;
export const PDF_REGION_DEFAULT_DPI = 300;
export const PDF_REGION_DEFAULT_SCALE = PDF_REGION_DEFAULT_DPI / 72;

/** Fail-closed: unknown metadata/permissions (e.g. progressive placeholder) cannot copy. */
export function canCopyPdfDocument(
  metadata: { encrypted?: boolean; permissions?: number } | null | undefined,
): boolean {
  if (!metadata) return false;
  if (!metadata.encrypted) return true;
  if (typeof metadata.permissions !== 'number' || !Number.isFinite(metadata.permissions)) {
    return false;
  }
  return (metadata.permissions & 0x10) !== 0;
}

/** Inverse of `transformRectForRotation`: maps clockwise-rotated `[0, 1]` rect back to logical PDF space. */
export function inverseTransformRectForRotation(
  rect: NormalizedRect,
  rotation: PdfRotation,
): NormalizedRect {
  switch (rotation) {
    case 90:
      return transformRectForRotation(rect, 270);
    case 180:
      return transformRectForRotation(rect, 180);
    case 270:
      return transformRectForRotation(rect, 90);
    default:
      return rect;
  }
}

export type PdfRegionCopyPlan =
  | {
      ok: true;
      scale: number;
      outWidth: number;
      outHeight: number;
    }
  | {
      ok: false;
      reason: 'invalid_rect' | 'over_budget';
      estimatedPixels: number;
      maxPixels: number;
      suggestedScale: number;
    };

const invalidPlan = (): PdfRegionCopyPlan => ({
  ok: false,
  reason: 'invalid_rect',
  estimatedPixels: 0,
  maxPixels: PDF_REGION_MAX_PIXELS,
  suggestedScale: 1,
});

export function computeRegionCopyPlan(
  metric: PdfPageMetric,
  rotation: PdfRotation,
  crop: PdfRenderCrop,
  requestedScale = PDF_REGION_DEFAULT_SCALE,
): PdfRegionCopyPlan {
  const values = [
    metric?.width_pt,
    metric?.height_pt,
    crop?.x,
    crop?.y,
    crop?.w,
    crop?.h,
    requestedScale,
  ];
  if (
    !metric ||
    !crop ||
    values.some((v) => typeof v !== 'number' || !Number.isFinite(v)) ||
    ![0, 90, 180, 270].includes(rotation) ||
    metric.width_pt <= 0 ||
    metric.height_pt <= 0 ||
    crop.x < 0 ||
    crop.y < 0 ||
    crop.w <= 0 ||
    crop.h <= 0 ||
    crop.x + crop.w > 1.0001 ||
    crop.y + crop.h > 1.0001
  ) {
    return invalidPlan();
  }
  // Budget at the exact 2-decimal scale that travels in the asset URL.
  const scale = Number(Math.min(8, Math.max(0.2, requestedScale)).toFixed(2));
  const { widthPt, heightPt } = getRotatedPagePts(metric, rotation);
  // Mirror the backend tile math: full page rounds, cropped tile ceils.
  const outWidth = Math.max(1, Math.ceil(Math.min(1, crop.w) * Math.round(widthPt * scale)));
  const outHeight = Math.max(1, Math.ceil(Math.min(1, crop.h) * Math.round(heightPt * scale)));
  const estimatedPixels = outWidth * outHeight;
  if (
    outWidth > PDF_REGION_MAX_DIM ||
    outHeight > PDF_REGION_MAX_DIM ||
    estimatedPixels > PDF_REGION_MAX_PIXELS
  ) {
    const factor = Math.min(
      Math.sqrt(PDF_REGION_MAX_PIXELS / estimatedPixels),
      PDF_REGION_MAX_DIM / outWidth,
      PDF_REGION_MAX_DIM / outHeight,
    );
    return {
      ok: false,
      reason: 'over_budget',
      estimatedPixels,
      maxPixels: PDF_REGION_MAX_PIXELS,
      // Floor so the suggestion itself stays inside every budget.
      suggestedScale: Math.max(0.01, Math.floor(scale * factor * 100) / 100),
    };
  }
  return {
    ok: true,
    scale,
    outWidth,
    outHeight,
  };
}

/** Actual PNG dimensions from the IHDR chunk; null for non-PNG/truncated bytes. */
export function parsePngIhdrDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || signature.some((b, i) => bytes[i] !== b)) return null;
  // IHDR chunk type at offset 12, width/height big-endian at 16/20.
  if (String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]) !== 'IHDR') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width === 0 || height === 0) return null;
  return { width, height };
}
