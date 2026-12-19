/** Maximum sandboxed iframes mounted simultaneously in continuous cross-chapter EPUB mode (ADR-018). */
export const MAX_MOUNTED_EPUB_FRAMES = 3;

export const DEFAULT_CHAPTER_PLACEHOLDER_HEIGHT = 640;

/**
 * Computes the sorted slice of at most 3 adjacent chapter spine indices (`active - 1 ..= active + 1`)
 * clamped to `[0, chapterCount - 1]`.
 */
export function computeMountedChapterWindow(
  chapterCount: number,
  activeIndex: number,
): number[] {
  if (chapterCount <= 0) return [];
  const clamped = Math.min(chapterCount - 1, Math.max(0, activeIndex));
  const start = Math.max(0, clamped - 1);
  const end = Math.min(chapterCount - 1, clamped + 1);
  const result: number[] = [];
  for (let i = start; i <= end; i += 1) {
    result.push(i);
  }
  return result;
}

export interface ChapterBandOffset {
  spineIndex: number;
  top: number;
  height: number;
}

/**
 * Resolves which mounted chapter owns the current reading line (`scrollTop + viewportHeight * 0.25`)
 * so scrolling forward and backward transitions cleanly without flickering.
 */
export function resolveActiveChapterFromOffsets(
  bands: ChapterBandOffset[],
  scrollTop: number,
  viewportHeight: number,
  fallbackIndex: number,
): number {
  if (bands.length === 0) return fallbackIndex;
  const readingLine = scrollTop + Math.max(0, viewportHeight) * 0.25;
  for (const band of bands) {
    const bottom = band.top + Math.max(1, band.height);
    if (readingLine >= band.top && readingLine < bottom) {
      return band.spineIndex;
    }
  }
  const first = bands[0];
  const last = bands[bands.length - 1];
  if (readingLine < first.top) return first.spineIndex;
  if (readingLine >= last.top + Math.max(1, last.height)) return last.spineIndex;
  return fallbackIndex;
}
