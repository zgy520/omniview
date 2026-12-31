/** How long after its last event a wheel gesture still counts as the same one. */
export const WHEEL_GESTURE_MS = 180;

/**
 * One notch of a mouse wheel zooms by about a fifth. A pinch on a trackpad arrives as many
 * small steps, which stay proportional to the movement.
 */
export function wheelZoomFactor(deltaY: number): number {
  const size = Math.abs(deltaY);
  const amount = Math.min(size * 0.005, 0.18 * Math.max(1, size / 100), 0.45);
  return Math.exp(-Math.sign(deltaY) * amount);
}

/** The innermost element inside `stage` that can still scroll the way the wheel turns. */
export function scrollerUnder(target: Element | null, stage: Element, dx: number, dy: number): Element | null {
  const sideways = Math.abs(dx) > Math.abs(dy);
  const delta = sideways ? dx : dy;
  for (let el = target; el && el !== stage; el = el.parentElement) {
    const room = sideways ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
    if (room <= 1) continue;
    const style = getComputedStyle(el);
    if (!/auto|scroll/.test(sideways ? style.overflowX : style.overflowY)) continue;
    // Right-to-left content counts from 0 down.
    const at = !sideways ? el.scrollTop : style.direction === 'rtl' ? room + el.scrollLeft : el.scrollLeft;
    if (delta > 0 ? at < room - 1 : at > 1) return el;
  }
  return null;
}

const EDGE_ZONE = 40;
const EDGE_SPEED = 900;

/**
 * How fast the page moves, in pixels per second, while something is dragged near its edge or
 * beyond. Only once the drag has gone that way: many blocks lie near an edge to begin with.
 */
export function edgePanSpeed(
  area: { left: number; top: number; right: number; bottom: number },
  from: { x: number; y: number },
  to: { x: number; y: number },
): { x: number; y: number } {
  const along = (start: number, end: number, before: number, now: number) => {
    const zone = Math.min(EDGE_ZONE, (end - start) / 6);
    if (zone <= 0) return 0;
    const moved = now - before;
    const depth = moved < -8 ? Math.min(0, now - start - zone) : moved > 8 ? Math.max(0, now - end + zone) : 0;
    return depth === 0 ? 0 : Math.sign(depth) * Math.min(1, Math.abs(depth) / zone) ** 2 * EDGE_SPEED;
  };
  return {
    x: along(area.left, area.right, from.x, to.x),
    y: along(area.top, area.bottom, from.y, to.y),
  };
}
