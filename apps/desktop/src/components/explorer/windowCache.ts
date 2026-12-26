import type { ExplorerItem } from '../../generated/core';

export const EXPLORER_WINDOW_CHUNK = 200;
export const MAX_WINDOW_CHUNKS = 10;
const chunkAt = (index: number) => Math.floor(index / EXPLORER_WINDOW_CHUNK);

/** Half-open item range shared by directory rows, grid cards and search hits. */
export function visibleRange(row: number, height: number, rowHeight: number, total: number, columns = 1, overscan = 12) {
  const start = Math.max(0, row - overscan) * columns;
  const end = Math.min(total, (row + Math.ceil(height / rowHeight) + 1 + overscan) * columns);
  return { start, end };
}

/** One per mounted directory. Only the viewport subscribes to pixel/range changes. */
export class ExplorerWindowCache {
  private revision = 0;
  private readonly listeners = new Set<() => void>();
  private readonly chunks = new Map<number, ExplorerItem[]>();
  private first = 0;
  private last = -1;
  private order = 0;
  get orderVersion() { return this.order; }
  readonly offsets = { list: 0, grid: 0 };

  version = () => this.revision;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };

  private notify() {
    this.revision++;
    for (const listener of this.listeners) listener();
  }

  scroll(mode: 'list' | 'grid', top: number, height: number) {
    const previous = this.offsets[mode];
    this.offsets[mode] = top;
    if (Math.floor(previous / height) !== Math.floor(top / height)) this.notify();
  }

  clear() {
    this.chunks.clear();
    // A sort/filter can replace every item without moving the viewport.
    // Preserve its protection even when React sees the exact same range.
    this.notify();
  }

  /** Swaps in rows of a newer snapshot at once, so a refresh never blanks the list. */
  replace(chunks: ReadonlyMap<number, ExplorerItem[]>) {
    this.chunks.clear();
    for (const [index, items] of chunks) this.chunks.set(index, items);
    this.order++;
    this.notify();
  }

  has(chunk: number) { return this.chunks.has(chunk); }
  visible(chunk: number) { return this.first <= chunk && chunk <= this.last; }

  itemAt = (index: number) =>
    this.chunks.get(chunkAt(index))?.[index % EXPLORER_WINDOW_CHUNK] ?? null;

  findByName = (name: string): ExplorerItem | null => {
    for (const items of this.chunks.values()) {
      for (const item of items) {
        if (item.name === name) return item;
      }
    }
    return null;
  };

  allLoadedNames = (): string[] => {
    const names: string[] = [];
    for (const items of this.chunks.values()) {
      for (const item of items) {
        names.push(item.name);
      }
    }
    return names;
  };

  // Touch at viewport boundaries only. Reads during render never mutate LRU order.
  protect(start: number, end: number) {
    const first = chunkAt(start);
    const last = chunkAt(end - 1);
    if (first === this.first && last === this.last) return;
    this.first = first;
    this.last = last;
    for (let i = first; i <= last; i++) {
      const items = this.chunks.get(i);
      if (!items) continue;
      this.chunks.delete(i);
      this.chunks.set(i, items);
    }
  }

  store(chunk: number, items: ExplorerItem[], focus: number) {
    // The first read of a new order belongs to the anchor request. Let the
    // viewport fill any adjacent gaps only after that request settles.
    const firstReply = this.chunks.size === 0;
    if (firstReply) this.order++;
    if (!this.chunks.has(chunk) && this.chunks.size >= MAX_WINDOW_CHUNKS) {
      // A late reply after a fling must never evict a visible chunk. The
      // focused chunk gets priority over other off-screen data, not visible rows.
      const focused = chunkAt(focus);
      let victim: number | undefined;
      for (const i of this.chunks.keys()) {
        if (this.visible(i)) continue;
        victim = i;
        if (i !== focused) break;
      }
      if (victim === undefined || (victim === focused && !this.visible(chunk))) return false;
      this.chunks.delete(victim);
    }
    this.chunks.set(chunk, items);
    if (firstReply || this.visible(chunk) || this.last < 0) this.notify();
    return true;
  }

  *items() {
    for (const chunk of this.chunks.values()) yield* chunk;
  }
}
