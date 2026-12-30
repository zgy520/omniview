import type { WorldRect } from './spatialIndex';

export type ResizeHandle = 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw';
export const RESIZE_HANDLES: readonly ResizeHandle[] = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'];

export interface SnapGuide {
  axis: 'x' | 'y';
  pos: number;
}

export interface ResizeOptions {
  minW: number;
  minH: number;
  /** Rounds the dragged edges to this grid. 0 turns it off. */
  grid: number;
  /** Width divided by height, when the proportions must be kept. */
  aspect?: number | null;
}

/** Moves the edges named by the handle and leaves the opposite ones where they are. */
export function resizeRect(
  orig: WorldRect,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  { minW, minH, grid, aspect }: ResizeOptions,
): WorldRect {
  const west = handle.includes('w');
  const east = handle.includes('e');
  const north = handle.includes('n');
  const south = handle.includes('s');
  const round = (v: number) => (grid > 0 ? Math.round(v / grid) * grid : Math.round(v));

  let w = orig.w;
  let h = orig.h;
  if (east) w = round(orig.w + dx);
  if (west) w = orig.x + orig.w - round(orig.x + dx);
  if (south) h = round(orig.h + dy);
  if (north) h = orig.y + orig.h - round(orig.y + dy);

  if (aspect && aspect > 0) {
    const fromHeight =
      (!east && !west) ||
      ((north || south) && Math.abs(dy / Math.max(1, orig.h)) > Math.abs(dx / Math.max(1, orig.w)));
    let exactW = fromHeight ? (orig.h + (north ? -dy : dy)) * aspect : orig.w + (west ? -dx : dx);
    exactW = Math.max(exactW, minW, minH * aspect);
    w = Math.round(exactW);
    h = Math.round(exactW / aspect);
  } else {
    w = Math.max(minW, w);
    h = Math.max(minH, h);
  }

  return {
    x: west ? orig.x + orig.w - w : orig.x,
    y: north ? orig.y + orig.h - h : orig.y,
    w,
    h,
  };
}

/** Keeps a drag on the axis it has moved furthest along. */
export function constrainToAxis(dx: number, dy: number): { dx: number; dy: number } {
  return Math.abs(dx) >= Math.abs(dy) ? { dx, dy: 0 } : { dx: 0, dy };
}

/** Thickness of the box around a level or upright line, so it can still be grabbed. */
const LINE_BOX_MIN = 24;

/**
 * The box a drawn shape occupies, and where a line runs inside it. With `constrain`, closed
 * shapes come out as wide as high and lines run at multiples of 45 degrees.
 */
export function drawnShape(
  start: { wx: number; wy: number },
  end: { wx: number; wy: number },
  line: boolean,
  constrain: boolean,
): { box: WorldRect; from: { x: number; y: number }; to: { x: number; y: number } } {
  let dx = end.wx - start.wx;
  let dy = end.wy - start.wy;
  if (constrain && line) {
    const length = Math.hypot(dx, dy);
    const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    dx = Math.cos(angle) * length;
    dy = Math.sin(angle) * length;
  } else if (constrain) {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    dx = dx < 0 ? -side : side;
    dy = dy < 0 ? -side : side;
  }
  const w = Math.abs(dx);
  const h = Math.abs(dy);
  const boxW = Math.max(w, LINE_BOX_MIN);
  const boxH = Math.max(h, LINE_BOX_MIN);
  const padX = (boxW - w) / 2;
  const padY = (boxH - h) / 2;
  const left = Math.min(start.wx, start.wx + dx);
  const top = Math.min(start.wy, start.wy + dy);
  const at = (x: number, y: number) => ({
    x: (x - left + padX) / boxW,
    y: (y - top + padY) / boxH,
  });
  return {
    box: { x: left - padX, y: top - padY, w: boxW, h: boxH },
    from: at(start.wx, start.wy),
    to: at(start.wx + dx, start.wy + dy),
  };
}

function closest(
  own: readonly number[],
  targets: readonly number[],
  threshold: number,
): { shift: number; pos: number } | null {
  let best: { shift: number; pos: number } | null = null;
  for (const target of targets) {
    for (const edge of own) {
      const shift = target - edge;
      if (Math.abs(shift) <= threshold && (!best || Math.abs(shift) < Math.abs(best.shift))) {
        best = { shift, pos: target };
      }
    }
  }
  return best;
}

/** Lines the edges and centre of a moving rectangle up with those of the others. */
export function snapToOthers(
  moving: WorldRect,
  others: readonly WorldRect[],
  threshold: number,
): { dx: number; dy: number; guides: SnapGuide[] } {
  const xs = others.flatMap((o) => [o.x, o.x + o.w / 2, o.x + o.w]);
  const ys = others.flatMap((o) => [o.y, o.y + o.h / 2, o.y + o.h]);
  const x = closest([moving.x, moving.x + moving.w / 2, moving.x + moving.w], xs, threshold);
  const y = closest([moving.y, moving.y + moving.h / 2, moving.y + moving.h], ys, threshold);
  const guides: SnapGuide[] = [];
  if (x) guides.push({ axis: 'x', pos: x.pos });
  if (y) guides.push({ axis: 'y', pos: y.pos });
  return { dx: x?.shift ?? 0, dy: y?.shift ?? 0, guides };
}
