import type { CanvasBlockDto } from '../../generated/core';
import { stackOrder } from './canvasFrames';

export interface WorldRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const SPATIAL_CELL_SIZE = 512;

/**
 * Uniform-grid spatial index (512px world cells) for viewport culling of
 * large infinite-canvas boards so DOM mounting stays bounded to the visible
 * viewport plus a one-screen overscan buffer.
 */
export class SpatialGridIndex {
  private readonly cellSize: number;
  private readonly cells = new Map<string, string[]>();
  private readonly blocksById = new Map<string, CanvasBlockDto>();

  constructor(cellSize = SPATIAL_CELL_SIZE) {
    this.cellSize = Math.max(64, cellSize);
  }

  private key(cx: number, cy: number): string {
    return `${cx},${cy}`;
  }

  private cellBounds(x: number, y: number, w: number, h: number) {
    const minCx = Math.floor(x / this.cellSize);
    const minCy = Math.floor(y / this.cellSize);
    const maxCx = Math.floor((x + Math.max(0, w)) / this.cellSize);
    const maxCy = Math.floor((y + Math.max(0, h)) / this.cellSize);
    return { minCx, minCy, maxCx, maxCy };
  }

  rebuild(blocks: readonly CanvasBlockDto[]): void {
    this.cells.clear();
    this.blocksById.clear();
    for (const block of blocks) {
      this.blocksById.set(block.id, block);
      const { minCx, minCy, maxCx, maxCy } = this.cellBounds(
        block.x,
        block.y,
        block.w,
        block.h,
      );
      for (let cy = minCy; cy <= maxCy; cy += 1) {
        for (let cx = minCx; cx <= maxCx; cx += 1) {
          const k = this.key(cx, cy);
          const list = this.cells.get(k);
          if (list) list.push(block.id);
          else this.cells.set(k, [block.id]);
        }
      }
    }
  }

  queryRect(rect: WorldRect): string[] {
    const { minCx, minCy, maxCx, maxCy } = this.cellBounds(
      rect.x,
      rect.y,
      rect.w,
      rect.h,
    );
    const seen = new Set<string>();
    const out: string[] = [];
    const rx2 = rect.x + rect.w;
    const ry2 = rect.y + rect.h;

    for (let cy = minCy; cy <= maxCy; cy += 1) {
      for (let cx = minCx; cx <= maxCx; cx += 1) {
        const list = this.cells.get(this.key(cx, cy));
        if (!list) continue;
        for (const id of list) {
          if (seen.has(id)) continue;
          seen.add(id);
          const b = this.blocksById.get(id);
          if (!b) continue;
          if (b.x + b.w >= rect.x && b.x <= rx2 && b.y + b.h >= rect.y && b.y <= ry2) {
            out.push(id);
          }
        }
      }
    }
    return out;
  }

  hitTestPoint(wx: number, wy: number): string | null {
    const cx = Math.floor(wx / this.cellSize);
    const cy = Math.floor(wy / this.cellSize);
    const list = this.cells.get(this.key(cx, cy));
    if (!list) return null;
    let best: CanvasBlockDto | null = null;
    for (const id of list) {
      const b = this.blocksById.get(id);
      if (!b) continue;
      if (wx >= b.x && wx <= b.x + b.w && wy >= b.y && wy <= b.y + b.h) {
        if (!best || stackOrder(b) >= stackOrder(best)) {
          best = b;
        }
      }
    }
    return best ? best.id : null;
  }
}
