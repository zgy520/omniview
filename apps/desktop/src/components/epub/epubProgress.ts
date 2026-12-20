import type {
  EpubTocItem,
  EpubVerticalDirection,
  EpubWritingMode,
} from '../../types/epub';

export interface LinearBookProgress {
  ratio: number;
  percent: number;
  completedBytes: number;
  totalBytes: number;
  linearCount: number;
}

export interface BookLocationEstimate {
  currentPage: number;
  totalPages: number;
}

/**
 * Computes reading progress across linear spine chapters weighted by `byte_len`.
 * Non-linear chapters (`linear === false`) do not inflate the total weight and resolve
 * between surrounding linear chapters; falls back to all spine items if none are linear.
 */
export function computeLinearBookProgress(
  spine: ReadonlyArray<{ byte_len?: number; linear?: boolean }>,
  spineIndex: number,
  intraChapterRatio: number,
): LinearBookProgress {
  if (spine.length === 0) {
    return { ratio: 0, percent: 0, completedBytes: 0, totalBytes: 0, linearCount: 0 };
  }
  const clampedIntra = Number.isFinite(intraChapterRatio)
    ? Math.min(1, Math.max(0, intraChapterRatio))
    : 0;
  const rawLinearIndices: number[] = [];
  for (let i = 0; i < spine.length; i += 1) {
    if (spine[i].linear !== false) {
      rawLinearIndices.push(i);
    }
  }
  const linearIndices =
    rawLinearIndices.length > 0 ? rawLinearIndices : spine.map((_, idx) => idx);
  const linearCount = linearIndices.length;

  let totalBytes = 0;
  for (const idx of linearIndices) {
    const b = spine[idx]?.byte_len;
    if (typeof b === 'number' && Number.isFinite(b) && b > 0) {
      totalBytes += b;
    }
  }

  let ratio = 0;
  let completedBytes = 0;
  if (totalBytes <= 0) {
    const currentLinearRank = linearIndices.indexOf(spineIndex);
    if (currentLinearRank >= 0) {
      ratio = (currentLinearRank + clampedIntra) / linearCount;
    } else {
      let precedingLinear = 0;
      for (const idx of linearIndices) {
        if (idx < spineIndex) precedingLinear += 1;
      }
      ratio = precedingLinear / linearCount;
    }
  } else {
    for (const idx of linearIndices) {
      const w =
        typeof spine[idx]?.byte_len === 'number' && (spine[idx]?.byte_len ?? 0) > 0
          ? (spine[idx].byte_len as number)
          : 0;
      if (idx < spineIndex) {
        completedBytes += w;
      } else if (idx === spineIndex) {
        completedBytes += w * clampedIntra;
      }
    }
    ratio = completedBytes / totalBytes;
  }

  const clampedRatio = Math.min(1, Math.max(0, ratio));
  const percent = Math.min(100, Math.max(0, Math.round(clampedRatio * 100)));
  return {
    ratio: clampedRatio,
    percent,
    completedBytes,
    totalBytes,
    linearCount,
  };
}

/**
 * Estimates whole-book page/location number independent of current font size or layout.
 */
export function estimateBookLocation(
  spine: ReadonlyArray<{ byte_len?: number; linear?: boolean }>,
  spineIndex: number,
  intraChapterRatio: number,
  bytesPerPage = 1800,
): BookLocationEstimate {
  const { ratio, totalBytes, linearCount } = computeLinearBookProgress(
    spine,
    spineIndex,
    intraChapterRatio,
  );
  const totalPages =
    totalBytes > 0
      ? Math.max(1, Math.round(totalBytes / Math.max(200, bytesPerPage)))
      : Math.max(1, linearCount);
  const currentPage =
    totalPages <= 1
      ? 1
      : Math.min(totalPages, Math.max(1, Math.round(ratio * (totalPages - 1)) + 1));
  return { currentPage, totalPages };
}

/**
 * Estimates remaining reading minutes locally using linear byte progress (~1800 bytes/min).
 * Returns `null` when total linear bytes are unavailable, `0` when `<1 min` remains.
 */
export function estimateRemainingMinutes(
  totalLinearBytes: number,
  completedLinearBytes: number,
  bytesPerMinute = 1800,
): number | null {
  if (!Number.isFinite(totalLinearBytes) || totalLinearBytes <= 0) {
    return null;
  }
  const completed = Number.isFinite(completedLinearBytes) ? Math.max(0, completedLinearBytes) : 0;
  const remaining = Math.max(0, totalLinearBytes - completed);
  if (remaining <= 0 || remaining / totalLinearBytes < 0.005) {
    return 0;
  }
  return Math.max(1, Math.round(remaining / Math.max(300, bytesPerMinute)));
}

function escapeIdSelector(id: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(id);
  }
  return id.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Resolve a section within one spine file. A jump target may have scrolled out of view. */
export function resolveReadingTocItem(
  entries: readonly EpubTocItem[],
  article: HTMLElement | null,
  stage: HTMLElement | null,
  fragment: string | null,
  writingMode: EpubWritingMode,
  paginated: boolean,
  verticalDirection: EpubVerticalDirection,
): EpubTocItem | null {
  // Parent groups may share their first child's destination. Prefer the more specific title.
  const start = entries.reduce<EpubTocItem | null>((best, item) => {
    if (item.fragment || (best && best.level >= item.level)) return best;
    return item;
  }, null);
  if (!article || !stage) return start;
  const viewport = stage.getBoundingClientRect();
  // Continuous reading uses an outer scroller with one iframe per spine file.
  const frame = article.ownerDocument === stage.ownerDocument
    ? null
    : article.ownerDocument.defaultView?.frameElement;
  const frameTop = frame?.getBoundingClientRect().top ?? 0;
  const readingLine = viewport.top + viewport.height * 0.25;
  const atEnd = stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 1;
  const atStart = frame ? frameTop >= viewport.top : stage.scrollTop === 0 && stage.scrollLeft === 0;
  if (start && atStart && !fragment) return start;
  let reached: EpubTocItem | null = null;
  for (const item of entries) {
    if (!item.fragment) continue;
    const marker = article.ownerDocument.getElementById(item.fragment);
    if (!marker || !article.contains(marker)) continue;
    const targeted = item.fragment === fragment;
    const firstBox = marker.getClientRects()[0];
    const rect = firstBox ?? marker.getBoundingClientRect();
    if (!firstBox && !rect.width && !rect.height) {
      if (targeted && !viewport.height && !viewport.width) reached = item;
      continue;
    }
    if (writingMode === 'vertical' || paginated) {
      const rtl = writingMode === 'vertical' && verticalDirection === 'rl';
      const visible = rect.right > viewport.left && rect.left < viewport.right;
      if (targeted && visible) return item;
      if (rtl ? rect.right > viewport.left : rect.left < viewport.right) reached = item;
    } else {
      const top = rect.top + frameTop;
      // Short sections at the end cannot scroll all the way to the reading line.
      if (targeted && atEnd && top >= viewport.top && top < viewport.bottom) return item;
      if (start && atStart && !atEnd && !frame) continue;
      if (top <= readingLine + 1 || (atEnd && stage.scrollTop > 0 && top < viewport.bottom)) {
        reached = item;
      }
    }
  }
  return reached ?? start;
}

/**
 * Resolves the active publisher print page from `book.page_list` based on current spine index
 * and DOM marker geometry within the reading stage.
 */
export function resolveCurrentPrintPage(
  pageList: ReadonlyArray<EpubTocItem>,
  spineIndex: number,
  article: HTMLElement | null,
  stage: HTMLElement | null,
  writingMode: EpubWritingMode,
  isPaginated: boolean,
  verticalDirection: EpubVerticalDirection = 'rl',
): string | null {
  if (!pageList || pageList.length === 0) return null;

  let prevChapterItem: EpubTocItem | null = null;
  const onChapter: EpubTocItem[] = [];
  for (const item of pageList) {
    if (item.spine_index < spineIndex) {
      prevChapterItem = item;
    } else if (item.spine_index === spineIndex) {
      onChapter.push(item);
    }
  }

  if (onChapter.length === 0) {
    return prevChapterItem?.title ?? null;
  }

  if (article && stage) {
    const stageRect = stage.getBoundingClientRect();
    if (stageRect.width > 0 || stageRect.height > 0) {
      let matchedAnyDom = false;
      let latestReached: EpubTocItem | null = null;

      for (const item of onChapter) {
        if (!item.fragment) continue;
        const marker = article.querySelector<HTMLElement>(
          `[id="${escapeIdSelector(item.fragment)}"]`,
        );
        if (!marker) continue;
        const rect = marker.getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) continue;
        matchedAnyDom = true;

        let reached = false;
        if (writingMode === 'vertical') {
          reached =
            verticalDirection === 'rl'
              ? rect.left >= stageRect.left - 4
              : rect.left <= stageRect.right + 4;
        } else if (isPaginated) {
          reached = rect.left <= stageRect.right + 4;
        } else {
          reached = rect.top <= stageRect.top + Math.max(32, stageRect.height * 0.5);
        }

        if (reached) {
          latestReached = item;
        }
      }

      if (matchedAnyDom) {
        return latestReached?.title ?? prevChapterItem?.title ?? onChapter[0].title;
      }
    }
  }

  return onChapter[0].title;
}

/**
 * Exact inverse of `computeLinearBookProgress`: maps a whole-book target ratio `[0, 1]`
 * back to `{ spineIndex, intraRatio }`, skipping non-linear spine entries when linear
 * chapters exist (and falling back to uniform chapter weights when byte lengths are absent).
 */
export function resolveLinearBookRatio(
  spine: ReadonlyArray<{ byte_len?: number; linear?: boolean }>,
  targetRatio: number,
): { spineIndex: number; intraRatio: number } {
  if (spine.length === 0) return { spineIndex: 0, intraRatio: 0 };
  const clamped = Number.isFinite(targetRatio) ? Math.min(1, Math.max(0, targetRatio)) : 0;
  const rawLinear: number[] = [];
  for (let i = 0; i < spine.length; i += 1) {
    if (spine[i].linear !== false) rawLinear.push(i);
  }
  const linearIndices = rawLinear.length > 0 ? rawLinear : spine.map((_, i) => i);
  const weights = linearIndices.map((idx) => {
    const b = spine[idx]?.byte_len;
    return typeof b === 'number' && Number.isFinite(b) && b > 0 ? b : 0;
  });
  const totalBytes = weights.reduce((acc, w) => acc + w, 0);
  if (totalBytes <= 0) {
    const scaled = clamped * linearIndices.length;
    const rank = Math.min(linearIndices.length - 1, Math.floor(scaled));
    const intra = clamped >= 1 ? 1 : Math.min(1, Math.max(0, scaled - rank));
    return { spineIndex: linearIndices[rank], intraRatio: intra };
  }
  const targetByte = clamped * totalBytes;
  let acc = 0;
  for (let i = 0; i < linearIndices.length; i += 1) {
    const w = weights[i];
    if (w <= 0) continue;
    if (targetByte <= acc + w || i === linearIndices.length - 1) {
      return {
        spineIndex: linearIndices[i],
        intraRatio: Math.min(1, Math.max(0, (targetByte - acc) / w)),
      };
    }
    acc += w;
  }
  return { spineIndex: linearIndices[linearIndices.length - 1], intraRatio: 1 };
}
