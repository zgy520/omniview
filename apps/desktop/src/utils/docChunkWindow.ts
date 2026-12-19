/**
 * Shared viewport chunk window & LRU byte-budget cache for chunked read-only document
 * rendering (`MD-02` & `DOC-01`, ADR-014). Pure math, zero format-parsing coupling.
 */

export const MAX_CHUNK_CACHE_BYTES = 8 * 1024 * 1024;

export interface ChunkLayoutItem {
  block_id: number;
  estimated_height_px: number;
}

export interface ChunkWindowRange {
  start: number;
  end: number; // exclusive
  topSpacerPx: number;
  bottomSpacerPx: number;
}

export function computeChunkWindow(
  items: readonly ChunkLayoutItem[],
  scrollTop: number,
  viewportHeight: number,
  overscanBlocks = 2,
): ChunkWindowRange {
  const count = items.length;
  if (count === 0) {
    return { start: 0, end: 0, topSpacerPx: 0, bottomSpacerPx: 0 };
  }
  const safeTop = Math.max(0, scrollTop);
  const safeBottom = safeTop + Math.max(0, viewportHeight);

  let y = 0;
  let firstVisible = count - 1;
  let lastVisible = 0;
  let foundStart = false;
  for (let i = 0; i < count; i++) {
    const h = Math.max(1, items[i].estimated_height_px);
    const nextY = y + h;
    if (!foundStart && nextY > safeTop) {
      firstVisible = i;
      foundStart = true;
    }
    if (y <= safeBottom) {
      lastVisible = i;
    }
    y = nextY;
  }

  const start = Math.max(0, (foundStart ? firstVisible : count - 1) - Math.max(0, overscanBlocks));
  const end = Math.min(count, Math.max(start, lastVisible) + 1 + Math.max(0, overscanBlocks));

  let topSpacerPx = 0;
  for (let i = 0; i < start; i++) {
    topSpacerPx += Math.max(1, items[i].estimated_height_px);
  }
  let bottomSpacerPx = 0;
  for (let i = end; i < count; i++) {
    bottomSpacerPx += Math.max(1, items[i].estimated_height_px);
  }
  return { start, end, topSpacerPx, bottomSpacerPx };
}

export interface EpochChunkCacheEntry {
  epoch: number;
  html: string;
  bytes: number;
}

/**
 * Bounded LRU cache of rendered chunk HTML strings keyed by `block_id`, fencing out
 * stale responses from superseded `render_epoch` values.
 */
export class EpochChunkCache {
  private readonly maxBytes: number;
  private epoch: number;
  private totalBytes = 0;
  private entries = new Map<number, EpochChunkCacheEntry>();

  constructor(initialEpoch = 0, maxBytes = MAX_CHUNK_CACHE_BYTES) {
    this.epoch = initialEpoch;
    this.maxBytes = Math.max(1024, maxBytes);
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  get byteSize(): number {
    return this.totalBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  resetEpoch(nextEpoch: number): void {
    if (nextEpoch === this.epoch) return;
    this.epoch = nextEpoch;
    this.entries.clear();
    this.totalBytes = 0;
  }

  get(blockId: number, epoch = this.epoch): string | null {
    if (epoch !== this.epoch) return null;
    const hit = this.entries.get(blockId);
    if (!hit || hit.epoch !== epoch) return null;
    this.entries.delete(blockId);
    this.entries.set(blockId, hit);
    return hit.html;
  }

  set(blockId: number, html: string, epoch: number): boolean {
    if (epoch !== this.epoch) return false;
    const bytes = html.length * 2;
    const prev = this.entries.get(blockId);
    if (prev) {
      this.totalBytes -= prev.bytes;
      this.entries.delete(blockId);
    }
    if (bytes > this.maxBytes) return false;
    while (this.totalBytes + bytes > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
    }
    this.entries.set(blockId, { epoch, html, bytes });
    this.totalBytes += bytes;
    return true;
  }
}
