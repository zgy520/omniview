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
  return chunkWindowAt(chunkOffsets(items), scrollTop, viewportHeight, overscanBlocks);
}

export function chunkOffsets(items: readonly ChunkLayoutItem[], measured?: ReadonlyMap<number, number>) {
  const offsets = [0];
  for (const item of items) {
    const height = measured?.get(item.block_id) ?? item.estimated_height_px;
    offsets.push(offsets[offsets.length - 1] + Math.max(1, height));
  }
  return offsets;
}

export function chunkWindowAt(
  offsets: readonly number[], scrollTop: number, viewportHeight: number, overscanBlocks = 2,
): ChunkWindowRange {
  const count = offsets.length - 1;
  if (count <= 0) return { start: 0, end: 0, topSpacerPx: 0, bottomSpacerPx: 0 };
  const blockAt = (y: number) => {
    let low = 0;
    let high = count - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (offsets[mid + 1] <= y) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  const top = Math.max(0, scrollTop);
  const extra = Math.max(0, overscanBlocks);
  const start = Math.max(0, blockAt(top) - extra);
  const end = Math.min(count, blockAt(top + Math.max(0, viewportHeight)) + 1 + extra);
  return { start, end, topSpacerPx: offsets[start], bottomSpacerPx: offsets[count] - offsets[end] };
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
  /** Blocks in the mounted window: never evicted, so a visible block cannot go blank. */
  private pinned = new Set<number>();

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

  /** Replaces the pinned (mounted-window) set; pinned entries survive eviction and trim. */
  pin(blockIds: Iterable<number>): void {
    this.pinned = new Set(blockIds);
  }

  /** Evicts least-recently-used unpinned entries until the cache fits its byte budget. */
  trim(): void {
    while (this.totalBytes > this.maxBytes) {
      if (!this.evictOldestUnpinned()) break;
    }
  }

  private evictOldestUnpinned(except?: number): boolean {
    for (const [key, entry] of this.entries) {
      if (key === except || this.pinned.has(key)) continue;
      this.entries.delete(key);
      this.totalBytes -= entry.bytes;
      return true;
    }
    return false;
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
    // A single block larger than the whole budget still stays resident: rejecting it
    // would leave the mounted window blank and refetching it would loop forever.
    // The budget bounds everything else; pinned (visible) entries are kept as well.
    while (this.totalBytes + bytes > this.maxBytes) {
      if (!this.evictOldestUnpinned(blockId)) break;
    }
    this.entries.set(blockId, { epoch, html, bytes });
    this.totalBytes += bytes;
    return true;
  }
}
