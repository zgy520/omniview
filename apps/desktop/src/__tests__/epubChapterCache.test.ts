import { describe, expect, it } from 'vitest';
import {
  EPUB_CHAPTER_CACHE_MAX_CHARS,
  EpubChapterCache,
  epubChapterPrefetchable,
} from '../components/epub/epubChapterCache';
import type { EpubChapterContent } from '../types/engine';

function chapter(spineIndex: number, chars: number): EpubChapterContent {
  return {
    spine_index: spineIndex,
    title: `Ch ${spineIndex}`,
    href: `ch${spineIndex}.xhtml`,
    html: 'x'.repeat(chars),
    css: '',
    is_fixed_layout: false,
    linear: true,
    fixed_viewport: null,
    root: { html: {}, body: {} },
    prev_index: null,
    next_index: null,
  } as EpubChapterContent;
}

describe('EpubChapterCache', () => {
  it('enforces count and byte ceilings and never caches an oversized chapter', () => {
    const cache = new EpubChapterCache();
    const quarter = Math.floor(EPUB_CHAPTER_CACHE_MAX_CHARS / 4);
    for (let i = 0; i < 6; i += 1) cache.set(chapter(i, quarter));
    expect(cache.size).toBeLessThanOrEqual(6);
    expect(cache.totalSize).toBeLessThanOrEqual(EPUB_CHAPTER_CACHE_MAX_CHARS);
    expect(cache.has(0)).toBe(false);
    expect(cache.has(5)).toBe(true);

    cache.set(chapter(99, EPUB_CHAPTER_CACHE_MAX_CHARS + 1));
    expect(cache.has(99)).toBe(false);
    expect(cache.totalSize).toBeLessThanOrEqual(EPUB_CHAPTER_CACHE_MAX_CHARS);
  });

  it('only prefetches chapters a cache could retain (EPUB-09)', () => {
    expect(epubChapterPrefetchable(undefined)).toBe(true);
    expect(epubChapterPrefetchable(1024)).toBe(true);
    expect(epubChapterPrefetchable(EPUB_CHAPTER_CACHE_MAX_CHARS)).toBe(true);
    expect(epubChapterPrefetchable(EPUB_CHAPTER_CACHE_MAX_CHARS + 1)).toBe(false);
    expect(epubChapterPrefetchable(64 * 1024 * 1024)).toBe(false);
  });
});
