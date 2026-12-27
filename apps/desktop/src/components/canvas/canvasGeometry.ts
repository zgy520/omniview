import type { CanvasBlockDto, CanvasEdgeDto } from '../../generated/core';
import type { EdgeCurveKind } from './blockSchemas';

export const MIN_ZOOM = 0.2;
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
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(z * 100) / 100));
}

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const members = new Set(a);
  return b.every((id) => members.has(id));
}

/** Attachments are compared as a set: the page lists them in reading order, storage by id. */
export function blockEqual(a: CanvasBlockDto, b: CanvasBlockDto): boolean {
  return sameMembers(a.attachment_ids, b.attachment_ids) && blockContentEqual(a, b);
}

/**
 * Everything the user edits. Leaves out `attachment_ids`, which follow from the payload:
 * storage drops the ones it does not know, so they are no sign of a competing edit.
 */
export function blockContentEqual(a: CanvasBlockDto, b: CanvasBlockDto): boolean {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.w === b.w &&
    a.h === b.h &&
    a.z_index === b.z_index &&
    a.payload_json === b.payload_json &&
    (a.file_id ?? null) === (b.file_id ?? null) &&
    (a.canonical_key ?? null) === (b.canonical_key ?? null) &&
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
    return {
      d: `M ${p1.x} ${p1.y} L ${midX} ${p1.y} L ${midX} ${p2.y} L ${p2.x} ${p2.y}`,
      midX,
      midY,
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
