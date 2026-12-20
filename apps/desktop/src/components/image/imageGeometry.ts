import type {
  ImageCheckerMode,
  ImageDocumentInfo,
  ImageFitKind,
  ImageStageBackdrop,
  ImageTabViewState,
} from '../../types/image';

export const MIN_IMAGE_SCALE = 0.02;
/** Absolute floor so ultra-wide/tall images can still fit a small stage. */
export const ABSOLUTE_MIN_IMAGE_SCALE = 0.0005;
export const MAX_IMAGE_SCALE = 16;
export const MAX_VISIBLE_TILES = 36;
export const ZOOM_PRESETS = [0.25, 0.5, 1, 2, 4, 8] as const;

export interface TileCoord {
  z: number;
  x: number;
  y: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

export function normalizeRotation(deg: number): number {
  const mod = ((Math.round(deg) % 360) + 360) % 360;
  return mod;
}

export function screenPointToImagePixel(
  cx: number,
  cy: number,
  tx: number,
  ty: number,
  scale: number,
  rotation: number,
  flipH: boolean,
  flipV: boolean,
  info: Pick<ImageDocumentInfo, 'width' | 'height'> | null,
): { x: number; y: number } | null {
  if (!info || scale <= 0) return null;
  const vx = (cx - tx) / Math.max(ABSOLUTE_MIN_IMAGE_SCALE, scale);
  const vy = (cy - ty) / Math.max(ABSOLUTE_MIN_IMAGE_SCALE, scale);
  // CSS transform scale() scale(flip) rotate() applies rotate to the point
  // first, then flip; the inverse is flip^-1 then rotate^-1.
  const fx = vx * (flipH ? -1 : 1);
  const fy = vy * (flipV ? -1 : 1);
  const rad = (-rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const lx = fx * cos - fy * sin + info.width / 2;
  const ly = fx * sin + fy * cos + info.height / 2;
  if (
    !Number.isFinite(lx) ||
    !Number.isFinite(ly) ||
    lx < 0 ||
    ly < 0 ||
    lx >= info.width ||
    ly >= info.height
  ) {
    return null;
  }
  return {
    x: Math.min(info.width - 1, Math.max(0, Math.floor(lx))),
    y: Math.min(info.height - 1, Math.max(0, Math.floor(ly))),
  };
}

export function clampImageScale(s: number, floor: number = MIN_IMAGE_SCALE): number {
  const lo = Math.max(ABSOLUTE_MIN_IMAGE_SCALE, Math.min(MIN_IMAGE_SCALE, floor));
  return Math.max(lo, Math.min(MAX_IMAGE_SCALE, s));
}

/**
 * Zoom-out floor for a given image/stage: the usual 0.02, lowered when the
 * fit scale itself is smaller (ultra-wide image, small window) so fit and
 * a little extra zoom-out remain reachable.
 */
export function minImageScaleFor(
  docInfo: Pick<ImageDocumentInfo, 'width' | 'height'> | null,
  stageW: number,
  stageH: number,
  rotDeg = 0,
): number {
  if (!docInfo || stageW <= 0 || stageH <= 0) return MIN_IMAGE_SCALE;
  const { effW, effH } = getEffectiveImageSize(docInfo, rotDeg);
  const fit = Math.min(stageW / effW, stageH / effH);
  return Math.max(ABSOLUTE_MIN_IMAGE_SCALE, Math.min(MIN_IMAGE_SCALE, fit / 2));
}

export function getEffectiveImageSize(
  docInfo: Pick<ImageDocumentInfo, 'width' | 'height'>,
  rotDeg: number,
): { effW: number; effH: number } {
  const normalized = ((rotDeg % 360) + 360) % 360;
  const rotatedSideways = normalized === 90 || normalized === 270;
  return {
    effW: Math.max(1, rotatedSideways ? docInfo.height : docInfo.width),
    effH: Math.max(1, rotatedSideways ? docInfo.width : docInfo.height),
  };
}

export function computeImageFitTransform(
  docInfo: Pick<ImageDocumentInfo, 'width' | 'height'>,
  rotDeg: number,
  stageW: number,
  stageH: number,
  kind: 'window' | 'width' = 'window',
): { scale: number; tx: number; ty: number } {
  const { effW, effH } = getEffectiveImageSize(docInfo, rotDeg);
  const pad = 36;
  const availW = Math.max(64, stageW - pad);
  const availH = Math.max(64, stageH - pad);
  if (kind === 'width') {
    const rawWidth = Math.min(availW / effW, 8);
    const widthScale = clampImageScale(rawWidth, Math.min(MIN_IMAGE_SCALE, rawWidth));
    const scaledH = effH * widthScale;
    return {
      scale: widthScale,
      tx: stageW / 2,
      ty: scaledH > stageH ? scaledH / 2 : stageH / 2,
    };
  }
  // Fit-if-larger: shrink oversized images to fit the stage while keeping small images/icons crisp at 100%.
  const rawFit = Math.min(availW / effW, availH / effH, 1);
  const fitScale = clampImageScale(rawFit, Math.min(MIN_IMAGE_SCALE, rawFit));
  return {
    scale: fitScale,
    tx: stageW / 2,
    ty: stageH / 2,
  };
}

export function canImagePan(
  docInfo: Pick<ImageDocumentInfo, 'width' | 'height'> | null,
  scale: number,
  rotDeg: number,
  stageW: number,
  stageH: number,
): { x: boolean; y: boolean; any: boolean } {
  if (!docInfo || stageW <= 0 || stageH <= 0) {
    return { x: false, y: false, any: false };
  }
  const { effW, effH } = getEffectiveImageSize(docInfo, rotDeg);
  const x = effW * scale > stageW + 1;
  const y = effH * scale > stageH + 1;
  return { x, y, any: x || y };
}

/**
 * Locks fitted axes to the stage center and clamps overflowing axes strictly to the
 * image bounds so the image can never be dragged away into empty canvas.
 */
export function clampImagePan(
  tx: number,
  ty: number,
  scale: number,
  docInfo: Pick<ImageDocumentInfo, 'width' | 'height'> | null,
  rotDeg: number,
  stageW: number,
  stageH: number,
): { tx: number; ty: number } {
  if (!docInfo || stageW <= 0 || stageH <= 0) {
    return { tx, ty };
  }
  const { effW, effH } = getEffectiveImageSize(docInfo, rotDeg);
  const scaledW = effW * scale;
  const scaledH = effH * scale;
  const halfScaledW = scaledW / 2;
  const halfScaledH = scaledH / 2;

  const nextTx =
    scaledW <= stageW + 1
      ? stageW / 2
      : Math.max(stageW - halfScaledW, Math.min(halfScaledW, tx));
  const nextTy =
    scaledH <= stageH + 1
      ? stageH / 2
      : Math.max(stageH - halfScaledH, Math.min(halfScaledH, ty));

  return { tx: nextTx, ty: nextTy };
}

export function computeWheelZoomFactor(deltaY: number, ctrlKey: boolean): number {
  // Clamp extreme deltas from coarse mouse wheels while preserving smooth trackpad pinch precision.
  const clamped = Math.max(-180, Math.min(180, deltaY));
  const sensitivity = ctrlKey ? 0.0085 : 0.0018;
  return Math.exp(-clamped * sensitivity);
}

export interface VisibleTilesOptions {
  /** Device pixel ratio: z-level selection uses physical pixels. */
  dpr?: number;
  flipH?: boolean;
  flipV?: boolean;
}

export function computeVisibleImageTiles(
  info: ImageDocumentInfo | null,
  scale: number,
  tx: number,
  ty: number,
  rotation: number,
  stageW: number,
  stageH: number,
  options: VisibleTilesOptions = {},
): TileCoord[] {
  if (!info || !info.is_tiled || info.is_animated) return [];
  const dpr = Math.max(0.5, Math.min(4, options.dpr || 1));
  const effectiveScale = scale * dpr;
  const previewRatio = info.preview_width / Math.max(1, info.width);
  if (effectiveScale <= previewRatio * 1.15) {
    return [];
  }
  const rad = (-rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const corners: [number, number][] = [
    [0, 0],
    [stageW, 0],
    [0, stageH],
    [stageW, stageH],
  ];
  let minLx = Infinity;
  let maxLx = -Infinity;
  let minLy = Infinity;
  let maxLy = -Infinity;
  for (const [cx, cy] of corners) {
    const vx = (cx - tx) / Math.max(ABSOLUTE_MIN_IMAGE_SCALE, scale);
    const vy = (cy - ty) / Math.max(ABSOLUTE_MIN_IMAGE_SCALE, scale);
    // Inverse of scale() scale(flip) rotate(): flip^-1, then rotate^-1.
    const fx = vx * (options.flipH ? -1 : 1);
    const fy = vy * (options.flipV ? -1 : 1);
    const lx = fx * cos - fy * sin + info.width / 2;
    const ly = fx * sin + fy * cos + info.height / 2;
    minLx = Math.min(minLx, lx);
    maxLx = Math.max(maxLx, lx);
    minLy = Math.min(minLy, ly);
    maxLy = Math.max(maxLy, ly);
  }

  const clampedMinX = Math.max(0, Math.min(info.width - 1, minLx));
  const clampedMaxX = Math.max(0, Math.min(info.width, maxLx));
  const clampedMinY = Math.max(0, Math.min(info.height - 1, minLy));
  const clampedMaxY = Math.max(0, Math.min(info.height, maxLy));
  if (clampedMaxX <= clampedMinX || clampedMaxY <= clampedMinY) return [];

  const ts = Math.max(1, info.tile_size);
  const preferredZ =
    effectiveScale <= 0.14 ? 3 : effectiveScale <= 0.28 ? 2 : effectiveScale <= 0.55 ? 1 : 0;

  for (let z = preferredZ; z <= 3; z += 1) {
    const levelScale = 1 << z;
    const levelW = Math.ceil(info.width / levelScale);
    const levelH = Math.ceil(info.height / levelScale);
    const levelCols = Math.ceil(levelW / ts);
    const levelRows = Math.ceil(levelH / ts);

    const tx0 = Math.max(0, Math.floor(clampedMinX / (ts * levelScale)));
    const tx1 = Math.min(
      levelCols - 1,
      Math.floor(Math.max(0, clampedMaxX - 1) / (ts * levelScale)),
    );
    const ty0 = Math.max(0, Math.floor(clampedMinY / (ts * levelScale)));
    const ty1 = Math.min(
      levelRows - 1,
      Math.floor(Math.max(0, clampedMaxY - 1) / (ts * levelScale)),
    );

    const cols = Math.max(0, tx1 - tx0 + 1);
    const rows = Math.max(0, ty1 - ty0 + 1);
    if (cols * rows > MAX_VISIBLE_TILES) {
      continue;
    }

    const out: TileCoord[] = [];
    for (let y = ty0; y <= ty1; y += 1) {
      for (let x = tx0; x <= tx1; x += 1) {
        const left = x * ts * levelScale;
        const top = y * ts * levelScale;
        out.push({
          z,
          x,
          y,
          left,
          top,
          width: Math.min(ts * levelScale, info.width - left),
          height: Math.min(ts * levelScale, info.height - top),
        });
      }
    }
    return out;
  }
  return [];
}

export function resolveStageBackdropStyle(stageBg: ImageStageBackdrop): {
  backgroundColor: string;
  isDarkBackdrop: boolean;
} {
  switch (stageBg) {
    case 'neutral':
      return { backgroundColor: '#52555c', isDarkBackdrop: true };
    case 'light':
      return { backgroundColor: '#f3f4f6', isDarkBackdrop: false };
    case 'dark':
      return { backgroundColor: '#1c1e23', isDarkBackdrop: true };
    case 'black':
      return { backgroundColor: '#090a0c', isDarkBackdrop: true };
    case 'auto':
    default:
      return { backgroundColor: 'var(--ov-img-stage-bg)', isDarkBackdrop: false };
  }
}

export function shouldRenderCheckerboard(
  checkerMode: ImageCheckerMode,
  info: Pick<ImageDocumentInfo, 'has_alpha' | 'is_svg'> | null,
): boolean {
  if (checkerMode === 'on') return true;
  if (checkerMode === 'off') return false;
  return Boolean(info?.has_alpha || info?.is_svg);
}

export function parsePersistedImageState(
  raw: Record<string, unknown> | null | undefined,
): ImageTabViewState | null {
  if (!raw || typeof raw !== 'object') return null;
  const num = (v: unknown, def: number) =>
    typeof v === 'number' && Number.isFinite(v) ? v : def;

  let stageBg: ImageStageBackdrop = 'auto';
  if (
    raw.stageBg === 'auto' ||
    raw.stageBg === 'neutral' ||
    raw.stageBg === 'light' ||
    raw.stageBg === 'dark' ||
    raw.stageBg === 'black'
  ) {
    stageBg = raw.stageBg;
  } else if (raw.bgMode === 'light') {
    stageBg = 'light';
  } else if (raw.bgMode === 'dark') {
    stageBg = 'dark';
  }

  let checkerMode: ImageCheckerMode = 'auto';
  if (raw.checkerMode === 'auto' || raw.checkerMode === 'on' || raw.checkerMode === 'off') {
    checkerMode = raw.checkerMode;
  } else if (raw.bgMode === 'light' || raw.bgMode === 'dark') {
    checkerMode = 'off';
  }

  const parsedFitMode = typeof raw.fitMode === 'boolean' ? raw.fitMode : true;
  const parsedFitKind: ImageFitKind =
    raw.fitKind === 'window' || raw.fitKind === 'width' || raw.fitKind === 'custom'
      ? raw.fitKind
      : parsedFitMode
        ? 'window'
        : 'custom';

  return {
    scale: clampImageScale(num(raw.scale, 1), ABSOLUTE_MIN_IMAGE_SCALE),
    tx: num(raw.tx, 450),
    ty: num(raw.ty, 310),
    rotation: num(raw.rotation, 0),
    flipH: typeof raw.flipH === 'boolean' ? raw.flipH : false,
    flipV: typeof raw.flipV === 'boolean' ? raw.flipV : false,
    stageBg,
    checkerMode,
    pixelated: typeof raw.pixelated === 'boolean' ? raw.pixelated : false,
    showFilmstrip: typeof raw.showFilmstrip === 'boolean' ? raw.showFilmstrip : false,
    showInfo: typeof raw.showInfo === 'boolean' ? raw.showInfo : false,
    fitMode: parsedFitKind !== 'custom',
    fitKind: parsedFitKind,
  };
}

/** Two-pointer pinch geometry: distance + midpoint of a pointer pair. */
export function pinchGeometry(
  a: { x: number; y: number },
  b: { x: number; y: number },
): { distance: number; cx: number; cy: number } {
  return {
    distance: Math.hypot(b.x - a.x, b.y - a.y),
    cx: (a.x + b.x) / 2,
    cy: (a.y + b.y) / 2,
  };
}

/** Computes exact pixel delta and Euclidean distance in original image coordinates (`IMG-02`). */
export function computeRulerMetrics(
  start: { x: number; y: number },
  end: { x: number; y: number },
): { dx: number; dy: number; distance: number } {
  const dx = Math.round(Math.abs(end.x - start.x) * 10) / 10;
  const dy = Math.round(Math.abs(end.y - start.y) * 10) / 10;
  const distance = Math.round(Math.hypot(end.x - start.x, end.y - start.y) * 10) / 10;
  return { dx, dy, distance };
}

/**
 * Forward projection from an original image pixel coordinate to stage CSS coordinates (`IMG-02`).
 * Exact inverse of `screenPointToImagePixel` using pixel center `(px.x + 0.5, px.y + 0.5)`.
 */
export function imagePixelToScreenPoint(
  px: { x: number; y: number },
  tx: number,
  ty: number,
  scale: number,
  rotation: number,
  flipH: boolean,
  flipV: boolean,
  info: Pick<ImageDocumentInfo, 'width' | 'height'> | null,
): { x: number; y: number } | null {
  if (!info || scale <= 0) return null;
  if (!Number.isFinite(px.x) || !Number.isFinite(px.y)) return null;
  const effScale = Math.max(ABSOLUTE_MIN_IMAGE_SCALE, scale);
  const dx = px.x + 0.5 - info.width / 2;
  const dy = px.y + 0.5 - info.height / 2;
  const rad = (rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rx = dx * cos - dy * sin;
  const ry = dx * sin + dy * cos;
  const fx = rx * (flipH ? -1 : 1);
  const fy = ry * (flipV ? -1 : 1);
  const sx = tx + fx * effScale;
  const sy = ty + fy * effScale;
  if (!Number.isFinite(sx) || !Number.isFinite(sy)) return null;
  return { x: sx, y: sy };
}

/**
 * Converts a stage CSS point to original image pixel coordinates clamped to image bounds (`IMG-02`).
 * Used during ruler drag gestures so dragging to/past the image edge measures full width/height.
 */
export function screenPointToClampedImagePixel(
  cx: number,
  cy: number,
  tx: number,
  ty: number,
  scale: number,
  rotation: number,
  flipH: boolean,
  flipV: boolean,
  info: Pick<ImageDocumentInfo, 'width' | 'height'> | null,
): { x: number; y: number } | null {
  if (!info || scale <= 0 || info.width <= 0 || info.height <= 0) return null;
  const effScale = Math.max(ABSOLUTE_MIN_IMAGE_SCALE, scale);
  const vx = (cx - tx) / effScale;
  const vy = (cy - ty) / effScale;
  const fx = vx * (flipH ? -1 : 1);
  const fy = vy * (flipV ? -1 : 1);
  const rad = (-rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const lx = fx * cos - fy * sin + info.width / 2;
  const ly = fx * sin + fy * cos + info.height / 2;
  if (!Number.isFinite(lx) || !Number.isFinite(ly)) return null;
  return {
    x: Math.min(info.width - 1, Math.max(0, Math.floor(lx))),
    y: Math.min(info.height - 1, Math.max(0, Math.floor(ly))),
  };
}

/**
 * Normalized viewport centre for IMG-03 linked compare: the original-image
 * point shown at the stage centre, as `(normX, normY) ∈ [0, 1]²`, so two
 * images of different sizes map the same relative spot to each other.
 * Continuous (sub-pixel) counterpart of `screenPointToImagePixel`.
 */
export function normalizedCenterFromTransform(
  tx: number,
  ty: number,
  scale: number,
  rotation: number,
  flipH: boolean,
  flipV: boolean,
  info: Pick<ImageDocumentInfo, 'width' | 'height'> | null,
  stageW: number,
  stageH: number,
): { normX: number; normY: number } | null {
  if (!info || scale <= 0 || info.width <= 0 || info.height <= 0) return null;
  const effScale = Math.max(ABSOLUTE_MIN_IMAGE_SCALE, scale);
  const vx = (stageW / 2 - tx) / effScale;
  const vy = (stageH / 2 - ty) / effScale;
  const fx = vx * (flipH ? -1 : 1);
  const fy = vy * (flipV ? -1 : 1);
  const rad = (-rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const lx = fx * cos - fy * sin + info.width / 2;
  const ly = fx * sin + fy * cos + info.height / 2;
  if (!Number.isFinite(lx) || !Number.isFinite(ly)) return null;
  return {
    normX: Math.min(1, Math.max(0, lx / info.width)),
    normY: Math.min(1, Math.max(0, ly / info.height)),
  };
}

/**
 * Inverse of `normalizedCenterFromTransform`: the pan (`tx`, `ty`) that puts
 * the normalized original-image point at the stage centre at `scale`.
 * Callers still run the result through `clampImagePan`.
 */
export function transformFromNormalizedCenter(
  normX: number,
  normY: number,
  scale: number,
  rotation: number,
  flipH: boolean,
  flipV: boolean,
  info: Pick<ImageDocumentInfo, 'width' | 'height'> | null,
  stageW: number,
  stageH: number,
): { tx: number; ty: number } | null {
  if (!info || scale <= 0 || info.width <= 0 || info.height <= 0) return null;
  const effScale = Math.max(ABSOLUTE_MIN_IMAGE_SCALE, scale);
  const dx = Math.min(1, Math.max(0, normX)) * info.width - info.width / 2;
  const dy = Math.min(1, Math.max(0, normY)) * info.height - info.height / 2;
  const rad = (rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rx = dx * cos - dy * sin;
  const ry = dx * sin + dy * cos;
  const fx = rx * (flipH ? -1 : 1);
  const fy = ry * (flipV ? -1 : 1);
  const tx = stageW / 2 - fx * effScale;
  const ty = stageH / 2 - fy * effScale;
  if (!Number.isFinite(tx) || !Number.isFinite(ty)) return null;
  return { tx, ty };
}
