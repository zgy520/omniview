import type { CanvasBlockDto, CanvasEdgeDto } from '../../generated/core';
import type { EdgeCurveKind } from './blockSchemas';

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 3.0;
export const SNAP_GRID = 8;
export const SNAP_THRESHOLD = 6;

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

export function portPoint(block: CanvasBlockDto, port: string): { x: number; y: number } {
  switch (port) {
    case 'left':
      return { x: block.x, y: block.y + block.h / 2 };
    case 'top':
      return { x: block.x + block.w / 2, y: block.y };
    case 'bottom':
      return { x: block.x + block.w / 2, y: block.y + block.h };
    case 'right':
    default:
      return { x: block.x + block.w, y: block.y + block.h / 2 };
  }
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
    d: `M ${p1.x} ${p1.y} C ${p1.x + n1.dx * dist} ${p1.y + n1.dy * dist}, ${p2.x + n2.dx * dist} ${p2.y + n2.dy * dist}, ${p2.x} ${p2.y}`,
    midX,
    midY,
  };
}
