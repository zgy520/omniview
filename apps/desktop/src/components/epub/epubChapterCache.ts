import type { EpubChapterContent } from '../../types/engine';

/** Hard ceilings for the in-memory chapter cache: entry count and total
 * HTML+CSS size. A single chapter larger than the byte budget is served
 * but never cached. Sizes are UTF-16 code units (JS string length), a
 * stable proxy for retained memory. */
export const EPUB_CHAPTER_CACHE_MAX_ITEMS = 6;
export const EPUB_CHAPTER_CACHE_MAX_CHARS = 8 * 1024 * 1024;

export function epubChapterCacheSize(chapter: EpubChapterContent): number {
  return chapter.html.length + chapter.css.length;
}

/**
 * Whether speculatively prefetching a chapter can possibly pay off
 * (EPUB-09): a chapter whose raw XHTML already exceeds the cache budget
 * will never be retained (processed HTML+CSS is larger still, and the
 * backend chapter cache has the same ceiling), so prefetching it is pure
 * contention with the visible chapter. Unknown sizes stay prefetchable.
 */
export function epubChapterPrefetchable(byteLen: number | undefined): boolean {
  return byteLen === undefined || byteLen <= EPUB_CHAPTER_CACHE_MAX_CHARS;
}

export class EpubChapterCache {
  private map = new Map<number, EpubChapterContent>();
  private totalChars = 0;

  get size(): number {
    return this.map.size;
  }

  get totalSize(): number {
    return this.totalChars;
  }

  has(spineIndex: number): boolean {
    return this.map.has(spineIndex);
  }

  get(spineIndex: number): EpubChapterContent | undefined {
    const hit = this.map.get(spineIndex);
    if (hit) {
      // Refresh LRU order.
      this.map.delete(spineIndex);
      this.map.set(spineIndex, hit);
    }
    return hit;
  }

  set(chapter: EpubChapterContent): void {
    const size = epubChapterCacheSize(chapter);
    const prev = this.map.get(chapter.spine_index);
    if (prev) {
      this.totalChars -= epubChapterCacheSize(prev);
      this.map.delete(chapter.spine_index);
    }
    if (size > EPUB_CHAPTER_CACHE_MAX_CHARS) {
      return;
    }
    while (
      this.map.size >= EPUB_CHAPTER_CACHE_MAX_ITEMS ||
      this.totalChars + size > EPUB_CHAPTER_CACHE_MAX_CHARS
    ) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      if (oldest) this.totalChars -= epubChapterCacheSize(oldest);
      this.map.delete(oldestKey);
    }
    this.map.set(chapter.spine_index, chapter);
    this.totalChars += size;
  }

  clear(): void {
    this.map.clear();
    this.totalChars = 0;
  }
}
