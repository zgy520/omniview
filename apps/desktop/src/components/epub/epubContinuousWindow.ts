/** Maximum sandboxed iframes mounted simultaneously in continuous cross-chapter EPUB mode (ADR-018). */
export const MAX_MOUNTED_EPUB_FRAMES = 3;

export const DEFAULT_CHAPTER_PLACEHOLDER_HEIGHT = 640;

/** Slot padding-bottom (16) + border-bottom (1); placeholder must include it to avoid 17px jumps. */
export const CONTINUOUS_SLOT_EXTRA_HEIGHT = 17;

/** Initial placeholder estimate from spine byte length, before a chapter is measured. */
export function estimateChapterPlaceholderHeight(byteLen: number | undefined): number {
  if (!byteLen || !Number.isFinite(byteLen) || byteLen <= 0) {
    return DEFAULT_CHAPTER_PLACEHOLDER_HEIGHT;
  }
  return Math.round(Math.min(6000, Math.max(320, 240 + byteLen / 8)));
}

/**
 * Sorted slice of at most 3 adjacent chapters around the active one.
 * `sequence` is either a chapter count (legacy) or the explicit spine sequence
 * (linear chapters for EPUB-04, so non-linear chapters are not scrolled into).
 */
export function computeMountedChapterWindow(
  sequence: number | number[],
  activeIndex: number,
): number[] {
  const seq = typeof sequence === 'number'
    ? Array.from({ length: Math.max(0, sequence) }, (_, i) => i)
    : sequence;
  if (seq.length === 0) return [];
  let pos = seq.indexOf(activeIndex);
  if (pos < 0) {
    // Active chapter outside the sequence (explicit non-linear target): mount nearest neighbours.
    pos = seq.findIndex((idx) => idx > activeIndex);
    if (pos < 0) pos = seq.length - 1;
    const start = Math.max(0, pos - 1);
    return seq.slice(start, start + MAX_MOUNTED_EPUB_FRAMES);
  }
  const start = Math.max(0, pos - 1);
  const end = Math.min(seq.length, pos + 2);
  return seq.slice(start, end);
}

export interface ChapterBandOffset {
  spineIndex: number;
  top: number;
  height: number;
}

/**
 * Resolves which chapter owns the current reading line (`scrollTop + viewportHeight * 0.25`).
 * Bands should cover the whole sequence so a scrollbar drag lands in one step.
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
