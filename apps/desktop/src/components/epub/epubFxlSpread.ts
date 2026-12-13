import type { EpubBookInfo, EpubSpineItem } from '../../types/engine';

export interface FxlSpreadSlot {
  primaryIndex: number;
  partnerIndex: number | null;
  /** Visual horizontal ordering of `[primary, partner]`: `'ltr'` renders primary left, `'rtl'` right. */
  visualOrder: 'ltr' | 'rtl';
  nextSpreadIndex: number | null;
  prevSpreadIndex: number | null;
}

type FxlBookSignals = Pick<EpubBookInfo, 'page_progression' | 'spine'> & {
  rendition_spread?: string;
  cover_href?: string | null;
};

function looksLikeCover(
  book: FxlBookSignals,
  item: Pick<EpubSpineItem, 'properties' | 'id' | 'href'>,
): boolean {
  if (hasProp(item, 'cover-image') || hasProp(item, 'rendition:cover')) return true;
  if (book.cover_href && item.href === book.cover_href) return true;
  return /(^|[/_-])cover([/_.-]|$)/i.test(item.id) || /(^|[/_-])cover([/_.-]|$)/i.test(item.href);
}

function hasProp(item: Pick<EpubSpineItem, 'properties'>, token: string): boolean {
  if (!item.properties) return false;
  return item.properties.split(/\s+/).some((p) => p === token);
}

function isStandaloneSpreadItem(item: Pick<EpubSpineItem, 'properties'>): boolean {
  return (
    hasProp(item, 'page-spread-center') ||
    hasProp(item, 'rendition:page-spread-center') ||
    hasProp(item, 'rendition:spread-none')
  );
}

function isSpreadLeft(item: Pick<EpubSpineItem, 'properties'>): boolean {
  return hasProp(item, 'page-spread-left') || hasProp(item, 'rendition:page-spread-left');
}

function isSpreadRight(item: Pick<EpubSpineItem, 'properties'>): boolean {
  return hasProp(item, 'page-spread-right') || hasProp(item, 'rendition:page-spread-right');
}

/**
 * Computes fixed-layout spread pairing and navigation targets respecting `page-progression-direction`
 * (`ltr` / `rtl`) and EPUB 3 spine `page-spread-left` / `page-spread-right` / `page-spread-center`
 * properties.
 */
export function resolveFxlSpread(
  book: FxlBookSignals,
  currentSpineIndex: number,
  spreadEnabled: boolean,
): FxlSpreadSlot {
  const isRtl = book.page_progression === 'rtl';
  const defaultOrder: 'ltr' | 'rtl' = isRtl ? 'rtl' : 'ltr';
  const hasLinear = book.spine.some((s) => s.linear !== false);
  const linearItems = hasLinear ? book.spine.filter((s) => s.linear !== false) : book.spine;
  const linearPos = linearItems.findIndex((s) => s.index === currentSpineIndex);

  if (linearPos < 0 || !spreadEnabled || book.rendition_spread === 'none') {
    return {
      primaryIndex: currentSpineIndex,
      partnerIndex: null,
      visualOrder: defaultOrder,
      prevSpreadIndex: linearPos > 0 ? linearItems[linearPos - 1].index : null,
      nextSpreadIndex:
        linearPos >= 0 && linearPos + 1 < linearItems.length
          ? linearItems[linearPos + 1].index
          : null,
    };
  }

  const isLeadingSlot = (item: Pick<EpubSpineItem, 'properties'>) =>
    isRtl ? isSpreadRight(item) : isSpreadLeft(item);
  const isTrailingSlot = (item: Pick<EpubSpineItem, 'properties'>) =>
    isRtl ? isSpreadLeft(item) : isSpreadRight(item);

  const groups: number[][] = [];
  let i = 0;
  while (i < linearItems.length) {
    const cur = linearItems[i];
    if (isStandaloneSpreadItem(cur)) {
      groups.push([cur.index]);
      i += 1;
      continue;
    }
    if (
      i === 0 &&
      !isLeadingSlot(cur) &&
      !isTrailingSlot(cur) &&
      // Page 0 stands alone only when it is actually the cover, or when
      // later pages carry spread annotations (pairing starts after it).
      // A fully unannotated book pairs from the first page instead of
      // shifting every spread by one.
      (looksLikeCover(book, cur) ||
        linearItems.slice(1).some((item) => isLeadingSlot(item) || isTrailingSlot(item)))
    ) {
      groups.push([cur.index]);
      i += 1;
      continue;
    }
    if (isTrailingSlot(cur)) {
      groups.push([cur.index]);
      i += 1;
      continue;
    }
    const next = linearItems[i + 1];
    if (next && !isStandaloneSpreadItem(next) && !isLeadingSlot(next)) {
      groups.push([cur.index, next.index]);
      i += 2;
    } else {
      groups.push([cur.index]);
      i += 1;
    }
  }

  const gIdx = groups.findIndex((g) => g.includes(currentSpineIndex));
  if (gIdx < 0) {
    return {
      primaryIndex: currentSpineIndex,
      partnerIndex: null,
      visualOrder: defaultOrder,
      prevSpreadIndex: null,
      nextSpreadIndex: null,
    };
  }

  const group = groups[gIdx];
  const prevSpreadIndex = gIdx > 0 ? groups[gIdx - 1][0] : null;
  const nextSpreadIndex = gIdx + 1 < groups.length ? groups[gIdx + 1][0] : null;

  if (group.length === 1) {
    return {
      primaryIndex: currentSpineIndex,
      partnerIndex: null,
      visualOrder: defaultOrder,
      prevSpreadIndex,
      nextSpreadIndex,
    };
  }

  const [first, second] = group;
  if (currentSpineIndex === first) {
    return {
      primaryIndex: first,
      partnerIndex: second,
      visualOrder: defaultOrder,
      prevSpreadIndex,
      nextSpreadIndex,
    };
  }

  // Opened directly on the trailing page of a spread: keep both pages in their true visual slots.
  return {
    primaryIndex: second,
    partnerIndex: first,
    visualOrder: isRtl ? 'ltr' : 'rtl',
    prevSpreadIndex,
    nextSpreadIndex,
  };
}
