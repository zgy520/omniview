import type { CanvasBlockDto } from '../../generated/core';
import { stackOrder } from './canvasFrames';

export interface WorldRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const SPATIAL_CELL_SIZE = 512;
const MAX_CELLS_PER_BLOCK = 256;
const MAX_CELLS_PER_QUERY = 4096;

/**
 * Uniform-grid spatial index (512px world cells) for viewport culling of
 * large infinite-canvas boards so DOM mounting stays bounded to the visible
 * viewport plus a one-screen overscan buffer.
 */
export class SpatialGridIndex {
  private readonly cellSize: number;
  private readonly cells = new Map<string, string[]>();
  private readonly blocksById = new Map<string, CanvasBlockDto>();
  private readonly largeBlocks: CanvasBlockDto[] = [];
  private readonly order = new Map<string, number>();

  constructor(cellSize = SPATIAL_CELL_SIZE) {
    this.cellSize = Math.max(64, cellSize);
  }

  private key(cx: number, cy: number): string {
    return `${cx},${cy}`;
  }

  private cellBounds(x: number, y: number, w: number, h: number, limit: number) {
    const minCx = Math.floor(x / this.cellSize);
    const minCy = Math.floor(y / this.cellSize);
    const maxCx = Math.floor((x + Math.max(0, w)) / this.cellSize);
    const maxCy = Math.floor((y + Math.max(0, h)) / this.cellSize);
    // A large frame must not allocate a grid proportional to its area. At extreme
    // world positions even a finite cell coordinate may no longer advance by 1.
    if (![minCx, minCy, maxCx, maxCy].every(Number.isSafeInteger) ||
        (maxCx - minCx + 1) * (maxCy - minCy + 1) > limit) return null;
    return { minCx, minCy, maxCx, maxCy };
  }

  rebuild(blocks: readonly CanvasBlockDto[]): void {
    this.cells.clear();
    this.blocksById.clear();
    this.largeBlocks.length = 0;
    this.order.clear();
    for (const block of blocks) {
      this.order.set(block.id, this.blocksById.size);
      this.blocksById.set(block.id, block);
      const bounds = this.cellBounds(block.x, block.y, block.w, block.h, MAX_CELLS_PER_BLOCK);
      if (!bounds) {
        this.largeBlocks.push(block);
        continue;
      }
      const { minCx, minCy, maxCx, maxCy } = bounds;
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
    const bounds = this.cellBounds(rect.x, rect.y, rect.w, rect.h, MAX_CELLS_PER_QUERY);
    const seen = new Set<string>();
    const out: string[] = [];
    const rx2 = rect.x + rect.w;
    const ry2 = rect.y + rect.h;
    const collect = (b: CanvasBlockDto) => {
      if (b.x + b.w >= rect.x && b.x <= rx2 && b.y + b.h >= rect.y && b.y <= ry2) out.push(b.id);
    };
    if (!bounds) {
      this.blocksById.forEach(collect);
      return out;
    }
    this.largeBlocks.forEach(collect);
    const { minCx, minCy, maxCx, maxCy } = bounds;

    for (let cy = minCy; cy <= maxCy; cy += 1) {
      for (let cx = minCx; cx <= maxCx; cx += 1) {
        const list = this.cells.get(this.key(cx, cy));
        if (!list) continue;
        for (const id of list) {
          if (seen.has(id)) continue;
          seen.add(id);
          const b = this.blocksById.get(id);
          if (b) collect(b);
        }
      }
    }
    return out;
  }

  hitTestPoint(wx: number, wy: number): string | null {
    const cx = Math.floor(wx / this.cellSize);
    const cy = Math.floor(wy / this.cellSize);
    const list = this.cells.get(this.key(cx, cy));
    let best: CanvasBlockDto | null = null;
    const candidates = this.largeBlocks.slice();
    if (list) for (const id of list) candidates.push(this.blocksById.get(id)!);
    for (const b of candidates) {
      if (wx < b.x || wx > b.x + b.w || wy < b.y || wy > b.y + b.h) continue;
      if (!best || this.compare(b, best) >= 0) best = b;
    }
    return best ? best.id : null;
  }

  /** Match the DOM paint order even when equal-z objects came from different cells. */
  compare(a: CanvasBlockDto, b: CanvasBlockDto): number {
    return stackOrder(a) - stackOrder(b) || this.order.get(a.id)! - this.order.get(b.id)!;
  }

  visibleBlocks(rect: WorldRect, editingId: string | null): CanvasBlockDto[] {
    const ids = this.queryRect(rect);
    if (editingId && this.blocksById.has(editingId) && !ids.includes(editingId)) ids.push(editingId);
    return ids.map(id => this.blocksById.get(id)!).sort((a, b) => this.compare(a, b));
  }
}
