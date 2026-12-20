import { create } from 'zustand';

/**
 * IMG-03 side-by-side culling coordination (ADR-019 §2).
 *
 * Pure-frontend, pure-memory: no Rust/IPC, no disk writes, no source-file
 * deletion or moves. Two split-pane `ImageViewer`s publish/subscribe a
 * normalized viewport centre through this store; the compare bar reads the
 * registered pane summaries (EXIF fields already decoded by the existing
 * image path — this store never triggers a decode).
 */

/** `fit`: both panes share a zoom factor relative to their own fit scale.
 *  `actual`: both panes share one absolute (1:1 pixel) scale. */
export type ImageCompareZoomMode = 'fit' | 'actual';
export type CullMark = 'pick' | 'reject';
export type ComparePaneRole = 'primary' | 'secondary';

export interface CompareViewport {
  /** Viewport centre in original-image coordinates, clamped to [0, 1]². */
  normX: number;
  normY: number;
  /**
   * Zoom factor whose meaning follows `zoomMode`: a multiple of the pane's
   * own fit scale in `fit` mode, an absolute scale in `actual` mode.
   */
  zoomFactor: number;
  /** Publishing document, or `null` for a canonical align from the bar.
   *  Subscribers ignore viewports they originated (anti-loop). */
  originDocId: number | null;
  seq: number;
}

export interface CompareCursor {
  x: number;
  y: number;
  originDocId: number;
}

/** Summary a split-pane image viewer registers for the compare bar. */
export interface ComparePaneInfo {
  docId: number;
  uri: string;
  title: string;
  width: number | null;
  height: number | null;
  focalLength: string | null;
  fNumber: string | null;
  exposureTime: string | null;
  iso: string | null;
  /** Colour gamut/profile when the decoder reported one, else colour space. */
  colorGamut: string | null;
  hasSiblings: boolean;
  /** Steps this pane to a sibling image (its own `onNavigateUri` path). */
  onStep: (delta: number) => void;
}

export interface ImageCompareState {
  /** Linked pan/zoom on/off. */
  enabled: boolean;
  zoomMode: ImageCompareZoomMode;
  viewport: CompareViewport | null;
  cursor: CompareCursor | null;
  /** In-memory cull marks by resource URI. Never persisted or written out. */
  cullMarks: Record<string, CullMark>;
  /** Pane locked as the reference image while the other pane steps. */
  lockedPane: ComparePaneRole | null;
  panes: Partial<Record<ComparePaneRole, ComparePaneInfo>>;
  setEnabled: (enabled: boolean) => void;
  setZoomMode: (mode: ImageCompareZoomMode) => void;
  publishViewport: (input: {
    normX: number;
    normY: number;
    zoomFactor: number;
    originDocId: number;
  }) => void;
  publishCursor: (cursor: CompareCursor | null, originDocId: number) => void;
  toggleCullMark: (uri: string, mark: CullMark) => void;
  setLockedPane: (pane: ComparePaneRole | null) => void;
  registerPane: (role: ComparePaneRole, info: ComparePaneInfo) => void;
  unregisterPane: (role: ComparePaneRole, docId: number) => void;
}

export function clampNorm(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(1, Math.max(0, value));
}

const EPSILON = 1e-6;

function canonicalViewport(
  mode: ImageCompareZoomMode,
  prev: CompareViewport | null,
): CompareViewport {
  // Fit re-aligns both panes to the whole image; 1:1 keeps the shared centre
  // so the user stays on the same spot at pixel scale.
  return {
    normX: mode === 'fit' ? 0.5 : clampNorm(prev?.normX ?? 0.5),
    normY: mode === 'fit' ? 0.5 : clampNorm(prev?.normY ?? 0.5),
    zoomFactor: 1,
    originDocId: null,
    seq: (prev?.seq ?? 0) + 1,
  };
}

function samePane(a: ComparePaneInfo | undefined, b: ComparePaneInfo): boolean {
  return (
    a !== undefined &&
    a.docId === b.docId &&
    a.uri === b.uri &&
    a.title === b.title &&
    a.width === b.width &&
    a.height === b.height &&
    a.focalLength === b.focalLength &&
    a.fNumber === b.fNumber &&
    a.exposureTime === b.exposureTime &&
    a.iso === b.iso &&
    a.colorGamut === b.colorGamut &&
    a.hasSiblings === b.hasSiblings &&
    a.onStep === b.onStep
  );
}

export const useImageCompareStore = create<ImageCompareState>((set) => ({
  enabled: true,
  zoomMode: 'fit',
  viewport: null,
  cursor: null,
  cullMarks: {},
  lockedPane: null,
  panes: {},

  setEnabled: (enabled) =>
    set((s) => {
      if (s.enabled === enabled) return s;
      // Turning sync on re-aligns both panes to the canonical mode view;
      // turning it off leaves each pane exactly where it is.
      return enabled
        ? { enabled, viewport: canonicalViewport(s.zoomMode, s.viewport) }
        : { enabled };
    }),

  setZoomMode: (zoomMode) =>
    set((s) =>
      s.enabled
        ? { zoomMode, viewport: canonicalViewport(zoomMode, s.viewport) }
        : { zoomMode },
    ),

  publishViewport: ({ normX, normY, zoomFactor, originDocId }) =>
    set((s) => {
      if (!s.enabled || !Number.isFinite(zoomFactor) || zoomFactor <= 0) return s;
      const next = {
        normX: clampNorm(normX),
        normY: clampNorm(normY),
        zoomFactor,
      };
      const prev = s.viewport;
      if (
        prev &&
        prev.originDocId === originDocId &&
        Math.abs(prev.normX - next.normX) < EPSILON &&
        Math.abs(prev.normY - next.normY) < EPSILON &&
        Math.abs(prev.zoomFactor - next.zoomFactor) < EPSILON
      ) {
        return s;
      }
      return {
        viewport: { ...next, originDocId, seq: (prev?.seq ?? 0) + 1 },
      };
    }),

  publishCursor: (cursor, originDocId) =>
    set((s) => {
      if (cursor === null) {
        return s.cursor?.originDocId === originDocId ? { cursor: null } : s;
      }
      if (
        s.cursor &&
        s.cursor.originDocId === cursor.originDocId &&
        s.cursor.x === cursor.x &&
        s.cursor.y === cursor.y
      ) {
        return s;
      }
      return { cursor };
    }),

  toggleCullMark: (uri, mark) =>
    set((s) => {
      const next = { ...s.cullMarks };
      if (next[uri] === mark) {
        delete next[uri];
      } else {
        next[uri] = mark;
      }
      return { cullMarks: next };
    }),

  setLockedPane: (lockedPane) =>
    set((s) => (s.lockedPane === lockedPane ? s : { lockedPane })),

  registerPane: (role, info) =>
    set((s) =>
      samePane(s.panes[role], info) ? s : { panes: { ...s.panes, [role]: info } },
    ),

  unregisterPane: (role, docId) =>
    set((s) => {
      if (s.panes[role]?.docId !== docId) return s;
      const panes = { ...s.panes };
      delete panes[role];
      return { panes };
    }),
}));

/** URIs marked `pick`, in the order they were first marked. */
export function pickedUris(cullMarks: Record<string, CullMark>): string[] {
  return Object.entries(cullMarks)
    .filter(([, mark]) => mark === 'pick')
    .map(([uri]) => uri);
}
