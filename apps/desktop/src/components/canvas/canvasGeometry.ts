import type { CanvasBlockDto, CanvasEdgeDto } from '../../generated/core';
import {
  isBlockLocked,
  isLineShape,
  parseEdgeStyle,
  parseShapePayload,
  strokeWidthToPx,
  type EdgeCurveKind,
} from './blockSchemas';
import { isFrame, rectContains } from './canvasFrames';
import type { WorldRect } from './spatialIndex';

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 3.0;
export const SNAP_GRID = 8;
export const SNAP_THRESHOLD = 6;
export const DEFAULT_TEXT_SPAWN_WIDTH = 460;
export const MIN_TEXT_FIT_WIDTH = 96;
export const TEXT_SPAWN_GUTTER = 12;
export const FRAME_INNER_PAD = 16;
export const MIN_PLACEHOLDER_WIDTH = 360;

const MIN_EMPTY_HIT_WIDTH = 24;
const CLEARANCE_VERTICAL_PAD = 4;

function isSolidTextObstacle(block: CanvasBlockDto): boolean {
  if (isFrame(block)) return false;
  if (block.block_type === 'shape' && isLineShape(parseShapePayload(block.payload_json).kind)) {
    return false;
  }
  return true;
}

export function rectsOverlap(a: WorldRect, b: WorldRect, pad = 0): boolean {
  return (
    a.x < b.x + b.w + pad &&
    a.x + a.w + pad > b.x &&
    a.y < b.y + b.h + pad &&
    a.y + a.h + pad > b.y
  );
}

/** Shrinks a newly spawned text box to fit to the left of any solid neighbor or right bound. */
export function fitTextSpawnWidth(
  x: number,
  y: number,
  h: number,
  blocks: readonly CanvasBlockDto[],
  defaultW = DEFAULT_TEXT_SPAWN_WIDTH,
  maxRightX = Infinity,
): number {
  const y1 = y - CLEARANCE_VERTICAL_PAD;
  const y2 = y + Math.max(h, 36) + CLEARANCE_VERTICAL_PAD;
  let nearestRightX = Infinity;
  for (const b of blocks) {
    if (!isSolidTextObstacle(b)) continue;
    if (b.y < y2 && b.y + b.h > y1 && b.x > x && b.x < nearestRightX) {
      nearestRightX = b.x;
    }
  }
  const obstacleRight = Number.isFinite(nearestRightX)
    ? nearestRightX - TEXT_SPAWN_GUTTER
    : Infinity;
  const rightBound = Math.min(maxRightX, obstacleRight);
  if (!Number.isFinite(rightBound)) return defaultW;
  return Math.min(defaultW, Math.floor(rightBound - x));
}

export interface PlaceTextBoxOptions {
  defaultW?: number;
  minW?: number;
  enclosingFrame?: WorldRect | null;
  snap?: boolean;
}

/**
 * Places a new text box near (desiredX, desiredY) without overlapping solid obstacles.
 * When `enclosingFrame` is provided, keeps the box inside its horizontal bounds (and top edge).
 */
export function placeTextBoxWithoutOverlap(
  desiredX: number,
  desiredY: number,
  h: number,
  blocks: readonly CanvasBlockDto[],
  opts?: PlaceTextBoxOptions,
): { x: number; y: number; w: number } {
  const defaultW = opts?.defaultW ?? DEFAULT_TEXT_SPAWN_WIDTH;
  const minW = opts?.minW ?? MIN_TEXT_FIT_WIDTH;
  const snap = opts?.snap ?? false;
  const boxH = Math.max(h, 44);
  const frame = opts?.enclosingFrame ?? null;
  let x = desiredX;
  let y = desiredY;
  let frameMaxRight = Infinity;

  if (frame) {
    const innerLeft = frame.x + FRAME_INNER_PAD;
    const innerRight = frame.x + frame.w - FRAME_INNER_PAD;
    const innerTop = frame.y + FRAME_INNER_PAD;
    frameMaxRight = innerRight;
    x = Math.max(innerLeft, Math.min(desiredX, Math.max(innerLeft, innerRight - minW)));
    y = Math.max(innerTop, desiredY);
    if (snap) {
      x = Math.ceil(x / SNAP_GRID) * SNAP_GRID;
      if (x < innerLeft) x = innerLeft;
      y = Math.ceil(y / SNAP_GRID) * SNAP_GRID;
      if (y < innerTop) y = innerTop;
      const maxSnapX = Math.max(innerLeft, Math.floor((innerRight - minW) / SNAP_GRID) * SNAP_GRID);
      if (x > maxSnapX) x = maxSnapX;
    }
  } else if (snap) {
    x = Math.round(x / SNAP_GRID) * SNAP_GRID;
    y = Math.round(y / SNAP_GRID) * SNAP_GRID;
  }

  for (let i = 0; i < 24; i += 1) {
    const availW = fitTextSpawnWidth(x, y, boxH, blocks, defaultW, frameMaxRight);
    const probeW =
      availW >= minW
        ? availW
        : Math.min(
            defaultW,
            Number.isFinite(frameMaxRight) ? Math.max(minW, Math.floor(frameMaxRight - x)) : defaultW,
          );
    const y1 = y - CLEARANCE_VERTICAL_PAD;
    const y2 = y + boxH + CLEARANCE_VERTICAL_PAD;
    let maxBottom = -Infinity;
    let hasCollision = false;

    for (const b of blocks) {
      if (!isSolidTextObstacle(b)) continue;
      if (!(b.y < y2 && b.y + b.h > y1)) continue;
      const overlapsProbe = b.x < x + probeW && b.x + b.w > x;
      const causesNarrowGap = availW < minW && b.x > x && b.x - TEXT_SPAWN_GUTTER - x < minW;
      if (overlapsProbe || causesNarrowGap) {
        hasCollision = true;
        maxBottom = Math.max(maxBottom, b.y + b.h);
      }
    }

    if (availW >= minW && !hasCollision) {
      return { x, y, w: availW };
    }
    if (!hasCollision) {
      return { x, y, w: Math.max(minW, availW) };
    }
    y = Math.ceil((maxBottom + TEXT_SPAWN_GUTTER) / SNAP_GRID) * SNAP_GRID;
  }

  let fallbackBottom = y;
  for (const b of blocks) {
    if (isSolidTextObstacle(b)) {
      fallbackBottom = Math.max(fallbackBottom, b.y + b.h);
    }
  }
  const finalY = Math.ceil((fallbackBottom + TEXT_SPAWN_GUTTER) / SNAP_GRID) * SNAP_GRID;
  const finalAvailW = fitTextSpawnWidth(x, finalY, boxH, blocks, defaultW, frameMaxRight);
  return { x, y: finalY, w: Math.max(minW, finalAvailW) };
}

/** Shifts a fixed-size block downward along the grid until it clears all solid obstacles. */
export function findNonOverlappingPosition(
  desiredX: number,
  desiredY: number,
  w: number,
  h: number,
  blocks: readonly CanvasBlockDto[],
  opts?: { pad?: number },
): { x: number; y: number } {
  const pad = opts?.pad ?? TEXT_SPAWN_GUTTER;
  const x = Math.round(desiredX / SNAP_GRID) * SNAP_GRID;
  let y = Math.round(desiredY / SNAP_GRID) * SNAP_GRID;

  for (let i = 0; i < 32; i += 1) {
    const candidate: WorldRect = { x, y, w, h };
    let maxBottom = -Infinity;
    let collided = false;
    for (const b of blocks) {
      if (!isSolidTextObstacle(b)) continue;
      if (rectsOverlap(candidate, b, pad - 1)) {
        collided = true;
        maxBottom = Math.max(maxBottom, b.y + b.h);
      }
    }
    if (!collided) return { x, y };
    y = Math.ceil((maxBottom + pad) / SNAP_GRID) * SNAP_GRID;
  }

  return { x, y };
}

export interface GrowthReflowResult {
  movedYs: Map<string, number>;
  expandedFrameHeights: Map<string, number>;
}

function inFrameHorizAndBelowTop(rect: WorldRect, frame: WorldRect): boolean {
  return (
    rect.x >= frame.x &&
    rect.x + rect.w <= frame.x + frame.w &&
    rect.y >= frame.y &&
    rect.y < frame.y + frame.h
  );
}

/**
 * When a block grows vertically (e.g. wrapping text, IME, paste, or narrowing width),
 * cascades unlocked solid blocks below it downward and expands unlocked enclosing frames.
 */
export function pushBlocksDownOnGrowth(
  grownId: string,
  blocks: readonly CanvasBlockDto[],
  opts?: { gap?: number },
): GrowthReflowResult {
  const movedYs = new Map<string, number>();
  const expandedFrameHeights = new Map<string, number>();
  const root = blocks.find((b) => b.id === grownId);
  if (!root || !isSolidTextObstacle(root)) {
    return { movedYs, expandedFrameHeights };
  }

  const gap = opts?.gap ?? TEXT_SPAWN_GUTTER;
  const candidates: CanvasBlockDto[] = [];
  const lockedObstacles: CanvasBlockDto[] = [];

  for (const b of blocks) {
    if (b.id === grownId || !isSolidTextObstacle(b)) continue;
    if (isBlockLocked(b.payload_json)) {
      lockedObstacles.push(b);
    } else if (b.y > root.y) {
      candidates.push(b);
    }
  }

  candidates.sort((a, b) => a.y - b.y || a.id.localeCompare(b.id));

  const activePushers: WorldRect[] = [{ x: root.x, y: root.y, w: root.w, h: root.h }];

  for (const b of candidates) {
    let targetY = b.y;
    for (const p of activePushers) {
      if (b.x < p.x + p.w && b.x + b.w > p.x && targetY < p.y + p.h + gap) {
        targetY = Math.max(targetY, Math.ceil((p.y + p.h + gap) / SNAP_GRID) * SNAP_GRID);
      }
    }
    if (targetY > b.y) {
      for (let i = 0; i < 16; i += 1) {
        let hitLocked = false;
        let nextY = targetY;
        for (const l of lockedObstacles) {
          if (
            b.x < l.x + l.w &&
            b.x + b.w > l.x &&
            targetY < l.y + l.h + gap &&
            targetY + b.h + gap > l.y
          ) {
            hitLocked = true;
            nextY = Math.max(nextY, Math.ceil((l.y + l.h + gap) / SNAP_GRID) * SNAP_GRID);
          }
        }
        if (!hitLocked || nextY === targetY) break;
        targetY = nextY;
      }
      movedYs.set(b.id, targetY);
      activePushers.push({ x: b.x, y: targetY, w: b.w, h: b.h });
    }
  }

  const affected: CanvasBlockDto[] = [root];
  for (const b of blocks) {
    if (b.id !== grownId && movedYs.has(b.id)) affected.push(b);
  }

  const unlockedFrames = blocks
    .filter((b) => isFrame(b) && !isBlockLocked(b.payload_json))
    .sort((a, b) => a.w * a.h - b.w * b.h);

  for (const f of unlockedFrames) {
    let maxBottom = -Infinity;
    for (const b of affected) {
      if (!inFrameHorizAndBelowTop(b, f)) continue;
      const effY = movedYs.get(b.id) ?? b.y;
      maxBottom = Math.max(maxBottom, effY + b.h);
    }
    for (const inner of unlockedFrames) {
      if (inner.id === f.id) continue;
      const innerH = expandedFrameHeights.get(inner.id);
      if (innerH === undefined) continue;
      if (!inFrameHorizAndBelowTop(inner, f)) continue;
      maxBottom = Math.max(maxBottom, inner.y + innerH);
    }
    if (Number.isFinite(maxBottom)) {
      const neededH = Math.ceil((maxBottom + FRAME_INNER_PAD - f.y) / SNAP_GRID) * SNAP_GRID;
      if (neededH > f.h) {
        expandedFrameHeights.set(f.id, neededH);
      }
    }
  }

  return { movedYs, expandedFrameHeights };
}

export interface EmptyTextClearance {
  suppressPlaceholder: boolean;
  visualWidth: number;
}

/** Computes placeholder visibility and safe empty hit width for a blank borderless note. */
export function analyzeEmptyTextClearance(
  block: CanvasBlockDto,
  blocks: readonly CanvasBlockDto[],
): EmptyTextClearance {
  const h = Math.max(block.h, 36);
  const x1 = block.x;
  const x2 = block.x + block.w;
  const y1 = block.y - CLEARANCE_VERTICAL_PAD;
  const y2 = block.y + h + CLEARANCE_VERTICAL_PAD;
  let overlapsObstacle = false;
  let nearestRightX = Infinity;
  for (const other of blocks) {
    if (other.id === block.id || !isSolidTextObstacle(other)) continue;
    if (!(other.y < y2 && other.y + other.h > y1)) continue;
    if (other.x < x2 && other.x + other.w > x1) {
      overlapsObstacle = true;
    }
    if (other.x > x1 && other.x < nearestRightX) {
      nearestRightX = other.x;
    }
  }
  let visualWidth = block.w;
  if (Number.isFinite(nearestRightX) && x2 > nearestRightX - 4) {
    visualWidth = Math.max(
      MIN_EMPTY_HIT_WIDTH,
      Math.min(block.w, Math.floor(nearestRightX - x1 - 4)),
    );
  }
  return {
    suppressPlaceholder: overlapsObstacle || visualWidth < MIN_PLACEHOLDER_WIDTH,
    visualWidth,
  };
}

export type PortSide = 'top' | 'right' | 'bottom' | 'left';
export const PORT_SIDES: readonly PortSide[] = ['top', 'right', 'bottom', 'left'];

export function nearestPortSide(from: { x: number; y: number }, target: CanvasBlockDto): PortSide {
  const cx = target.x + target.w / 2;
  const cy = target.y + target.h / 2;
  const dx = from.x - cx;
  const dy = from.y - cy;
  if (Math.abs(dx / Math.max(1, target.w)) > Math.abs(dy / Math.max(1, target.h))) {
    return dx >= 0 ? 'right' : 'left';
  }
  return dy >= 0 ? 'bottom' : 'top';
}

export interface EdgeDropTarget {
  block: CanvasBlockDto;
  port: PortSide;
  point: { x: number; y: number };
}

/**
 * Resolves the connectable target block and anchor side for a connector drop/preview point.
 * Used by both drag-move preview and drag-up commit so preview and final attachment match.
 */
function distToSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function resolveEdgeDropTarget(args: {
  point: { x: number; y: number };
  candidates: readonly CanvasBlockDto[];
  excludeBlockId: string;
  sourceBlock?: CanvasBlockDto;
  snapRadius: number;
  compareOrder: (a: CanvasBlockDto, b: CanvasBlockDto) => number;
  fallbackOrigin?: { x: number; y: number };
}): EdgeDropTarget | null {
  const {
    point,
    candidates,
    excludeBlockId,
    sourceBlock,
    snapRadius,
    compareOrder,
    fallbackOrigin,
  } = args;
  const nonLine = candidates
    .filter((b) => {
      if (b.id === excludeBlockId) return false;
      if (b.block_type === 'shape' && isLineShape(parseShapePayload(b.payload_json).kind)) {
        return false;
      }
      return true;
    })
    .sort(compareOrder);

  const solidBlocks = nonLine.filter((b) => !isFrame(b));
  const frameBlocks = nonLine.filter((b) => isFrame(b));

  // Pass 1: pointer is inside a connectable non-frame block (inner blocks always win over frames).
  for (const b of solidBlocks) {
    if (point.x < b.x || point.x > b.x + b.w || point.y < b.y || point.y > b.y + b.h) continue;
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    let port: PortSide;
    if (
      fallbackOrigin &&
      Math.abs(point.x - cx) <= Math.max(4, b.w * 0.1) &&
      Math.abs(point.y - cy) <= Math.max(4, b.h * 0.1)
    ) {
      port = nearestPortSide(fallbackOrigin, b);
    } else {
      const innerSnap = Math.min(snapRadius, Math.min(b.w, b.h) * 0.35);
      let closestSide: PortSide | null = null;
      let closestDist = Infinity;
      for (const side of PORT_SIDES) {
        const p = portPoint(b, side);
        const d = Math.hypot(point.x - p.x, point.y - p.y);
        if (d < closestDist) {
          closestDist = d;
          closestSide = side;
        }
      }
      port = closestSide && closestDist <= innerSnap ? closestSide : nearestPortSide(point, b);
    }
    return { block: b, port, point: portPoint(b, port) };
  }

  // Pass 2a: outer magnetic halo around circular anchors (solid blocks and frames).
  let bestAnchor: { block: CanvasBlockDto; side: PortSide; point: { x: number; y: number }; dist: number } | null = null;
  for (const b of [...solidBlocks, ...frameBlocks]) {
    for (const side of PORT_SIDES) {
      const p = portPoint(b, side);
      const dist = Math.hypot(point.x - p.x, point.y - p.y);
      if (dist <= snapRadius && (!bestAnchor || dist < bestAnchor.dist)) {
        bestAnchor = { block: b, side, point: p, dist };
      }
    }
  }
  if (bestAnchor) {
    return { block: bestAnchor.block, port: bestAnchor.side, point: bestAnchor.point };
  }

  // Pass 2b: border strip hit for non-enclosing frames (interior space still spawns notes).
  let bestBorder: { frame: CanvasBlockDto; side: PortSide; dist: number } | null = null;
  for (const f of frameBlocks) {
    if (sourceBlock && rectContains(f, sourceBlock)) continue;
    const segments: ReadonlyArray<[PortSide, number, number, number, number]> = [
      ['top', f.x, f.y, f.x + f.w, f.y],
      ['bottom', f.x, f.y + f.h, f.x + f.w, f.y + f.h],
      ['left', f.x, f.y, f.x, f.y + f.h],
      ['right', f.x + f.w, f.y, f.x + f.w, f.y + f.h],
    ];
    for (const [side, x1, y1, x2, y2] of segments) {
      const dist = distToSegment(point.x, point.y, x1, y1, x2, y2);
      if (dist <= snapRadius && (!bestBorder || dist < bestBorder.dist)) {
        bestBorder = { frame: f, side, dist };
      }
    }
  }
  if (!bestBorder) return null;
  return {
    block: bestBorder.frame,
    port: bestBorder.side,
    point: portPoint(bestBorder.frame, bestBorder.side),
  };
}

export function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function clampZoom(z: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(z * 10000) / 10000));
}

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  if (a === b || a.length === 0) return true;
  const members = new Set(a);
  return b.every((id) => members.has(id));
}

/** Attachments are compared as a set: the page lists them in reading order, storage by id. */
export function blockEqual(a: CanvasBlockDto, b: CanvasBlockDto): boolean {
  return a === b || (sameMembers(a.attachment_ids, b.attachment_ids) && blockContentEqual(a, b));
}

/**
 * Everything the user edits. Leaves out `attachment_ids`, which follow from the payload:
 * storage drops the ones it does not know, so they are no sign of a competing edit. The
 * identity of a quoted file is left out too: the engine completes it in the background.
 */
export function blockContentEqual(a: CanvasBlockDto, b: CanvasBlockDto): boolean {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.w === b.w &&
    a.h === b.h &&
    a.z_index === b.z_index &&
    a.payload_json === b.payload_json &&
    a.source_uri === b.source_uri &&
    a.anchor_json === b.anchor_json &&
    Boolean(a.source_missing) === Boolean(b.source_missing) &&
    a.fallback_text === b.fallback_text &&
    a.schema_version === b.schema_version &&
    a.block_type === b.block_type
  );
}

export function edgeEqual(a: CanvasEdgeDto, b: CanvasEdgeDto): boolean {
  return (
    a.from_block_id === b.from_block_id &&
    a.to_block_id === b.to_block_id &&
    a.from_port === b.from_port &&
    a.to_port === b.to_port &&
    a.style_json === b.style_json &&
    a.label === b.label
  );
}

/** Horizontal inset from block left/right edge to the sloped side midpoint of certain shapes. */
export function shapeHorizontalPortInset(block: CanvasBlockDto): number {
  if (block.block_type !== 'shape') return 0;
  const shape = parseShapePayload(block.payload_json);
  if (shape.kind === 'triangle') return block.w * 0.25;
  if (shape.kind === 'parallelogram') {
    const pad = Math.max(1, Math.ceil(strokeWidthToPx(shape.strokeWidth, 'default') / 2));
    const skew = Math.min(Math.max(0, block.w - pad * 2) * 0.22, 28);
    return pad + skew / 2;
  }
  return 0;
}

export function portOffset(block: CanvasBlockDto, port: string): { x: number; y: number } {
  const inset = shapeHorizontalPortInset(block);
  switch (port) {
    case 'left':
      return { x: inset, y: block.h / 2 };
    case 'top':
      return { x: block.w / 2, y: 0 };
    case 'bottom':
      return { x: block.w / 2, y: block.h };
    case 'right':
    default:
      return { x: block.w - inset, y: block.h / 2 };
  }
}

export function portPoint(block: CanvasBlockDto, port: string): { x: number; y: number } {
  const off = portOffset(block, port);
  return { x: block.x + off.x, y: block.y + off.y };
}

export function portNormal(port: string): { dx: number; dy: number } {
  switch (port) {
    case 'left':
      return { dx: -1, dy: 0 };
    case 'top':
      return { dx: 0, dy: -1 };
    case 'bottom':
      return { dx: 0, dy: 1 };
    case 'right':
    default:
      return { dx: 1, dy: 0 };
  }
}

interface Point {
  x: number;
  y: number;
}

/** How far a stepped connector runs straight out of a block before it may turn. */
const STEP_STUB = 20;

/** Corners of a stepped connector that leaves and enters each block at a right angle. */
function stepPoints(
  p1: Point,
  p2: Point,
  n1: { dx: number; dy: number },
  n2: { dx: number; dy: number },
): Point[] {
  const a = { x: p1.x + n1.dx * STEP_STUB, y: p1.y + n1.dy * STEP_STUB };
  const b = { x: p2.x + n2.dx * STEP_STUB, y: p2.y + n2.dy * STEP_STUB };
  const across1 = n1.dx !== 0;
  const across2 = n2.dx !== 0;
  if (across1 && across2) {
    const sameWay = n1.dx === n2.dx;
    if (sameWay || (b.x - a.x) * n1.dx >= 0) {
      const x = !sameWay
        ? (p1.x + p2.x) / 2
        : n1.dx > 0 ? Math.max(a.x, b.x) : Math.min(a.x, b.x);
      return [p1, { x, y: p1.y }, { x, y: p2.y }, p2];
    }
    const y = (p1.y + p2.y) / 2;
    return [p1, a, { x: a.x, y }, { x: b.x, y }, b, p2];
  }
  if (!across1 && !across2) {
    const sameWay = n1.dy === n2.dy;
    if (sameWay || (b.y - a.y) * n1.dy >= 0) {
      const y = !sameWay
        ? (p1.y + p2.y) / 2
        : n1.dy > 0 ? Math.max(a.y, b.y) : Math.min(a.y, b.y);
      return [p1, { x: p1.x, y }, { x: p2.x, y }, p2];
    }
    const x = (p1.x + p2.x) / 2;
    return [p1, a, { x, y: a.y }, { x, y: b.y }, b, p2];
  }
  if (across1) {
    return (p2.x - p1.x) * n1.dx >= 0 && (p1.y - p2.y) * n2.dy >= 0
      ? [p1, { x: p2.x, y: p1.y }, p2]
      : [p1, a, { x: a.x, y: b.y }, b, p2];
  }
  return (p2.y - p1.y) * n1.dy >= 0 && (p1.x - p2.x) * n2.dx >= 0
    ? [p1, { x: p1.x, y: p2.y }, p2]
    : [p1, a, { x: b.x, y: a.y }, b, p2];
}

function pointHalfway(points: readonly Point[]): Point {
  const lengths = points.slice(1).map((p, i) => Math.hypot(p.x - points[i]!.x, p.y - points[i]!.y));
  let left = lengths.reduce((sum, l) => sum + l, 0) / 2;
  for (let i = 0; i < lengths.length; i += 1) {
    const length = lengths[i]!;
    if (left <= length && length > 0) {
      const from = points[i]!;
      const to = points[i + 1]!;
      const k = left / length;
      return { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k };
    }
    left -= length;
  }
  return points[0]!;
}

export function buildEdgePath(
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  curve: EdgeCurveKind,
  fromPort: string = 'right',
  toPort: string = 'left',
): { d: string; midX: number; midY: number } {
  const midX = (p1.x + p2.x) / 2;
  const midY = (p1.y + p2.y) / 2;
  if (curve === 'straight') {
    return { d: `M ${p1.x} ${p1.y} L ${p2.x} ${p2.y}`, midX, midY };
  }
  if (curve === 'step') {
    const points = stepPoints(p1, p2, portNormal(fromPort), portNormal(toPort));
    const mid = pointHalfway(points);
    return {
      d: points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' '),
      midX: mid.x,
      midY: mid.y,
    };
  }
  const dist = Math.max(40, Math.min(180, Math.hypot(p2.x - p1.x, p2.y - p1.y) * 0.4));
  const n1 = portNormal(fromPort);
  const n2 = portNormal(toPort);
  return {
    // Halfway along the curve, which bulges away from the straight line between its ends.
    midX: midX + ((n1.dx + n2.dx) * dist * 3) / 8,
    midY: midY + ((n1.dy + n2.dy) * dist * 3) / 8,
    d: `M ${p1.x} ${p1.y} C ${p1.x + n1.dx * dist} ${p1.y + n1.dy * dist}, ${p2.x + n2.dx * dist} ${p2.y + n2.dy * dist}, ${p2.x} ${p2.y}`,
  };
}

/**
 * Conservative world-space bounding box of a connector (endpoints, bezier control-point
 * convex hull or step corners, plus padding for arrowheads, stroke hit area, and label).
 */
export function edgeWorldBounds(
  from: CanvasBlockDto,
  to: CanvasBlockDto,
  edge: Pick<CanvasEdgeDto, 'from_port' | 'to_port' | 'style_json' | 'label'>,
): WorldRect {
  const p1 = portPoint(from, edge.from_port);
  const p2 = portPoint(to, edge.to_port);
  const curve = parseEdgeStyle(edge.style_json).curve ?? 'bezier';
  let minX = Math.min(p1.x, p2.x);
  let maxX = Math.max(p1.x, p2.x);
  let minY = Math.min(p1.y, p2.y);
  let maxY = Math.max(p1.y, p2.y);
  const include = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  if (curve === 'step') {
    for (const pt of stepPoints(p1, p2, portNormal(edge.from_port), portNormal(edge.to_port))) {
      include(pt.x, pt.y);
    }
  } else if (curve === 'bezier') {
    const dist = Math.max(40, Math.min(180, Math.hypot(p2.x - p1.x, p2.y - p1.y) * 0.4));
    const n1 = portNormal(edge.from_port);
    const n2 = portNormal(edge.to_port);
    include(p1.x + n1.dx * dist, p1.y + n1.dy * dist);
    include(p2.x + n2.dx * dist, p2.y + n2.dy * dist);
  }
  const hasLabel = Boolean(edge.label && edge.label.length > 0);
  const padX = hasLabel ? Math.max(48, edge.label!.length * 7) : 32;
  const padY = hasLabel ? 36 : 32;
  return {
    x: minX - padX,
    y: minY - padY,
    w: maxX - minX + padX * 2,
    h: maxY - minY + padY * 2,
  };
}

export function edgeIntersectsRect(
  from: CanvasBlockDto,
  to: CanvasBlockDto,
  edge: Pick<CanvasEdgeDto, 'from_port' | 'to_port' | 'style_json' | 'label'>,
  rect: WorldRect,
): boolean {
  return rectsOverlap(edgeWorldBounds(from, to, edge), rect);
}
