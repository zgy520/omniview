import { useInDocHistory } from '../../features/navigation/inDocHistory';
import type { EpubNavLocation } from '../../types/epub';

export type { EpubNavLocation };

const MAX_HISTORY = 40;

function sameEpubLocation(a: EpubNavLocation, b: EpubNavLocation): boolean {
  return (
    a.spineIndex === b.spineIndex &&
    a.blockIndex === b.blockIndex &&
    a.charOffset === b.charOffset &&
    a.pageIndex === b.pageIndex &&
    a.fragment === b.fragment
  );
}

export function useEpubNavigationHistory(
  initialBack?: EpubNavLocation[],
  initialForward?: EpubNavLocation[],
) {
  const {
    back: backStack,
    forward: forwardStack,
    canGoBack,
    canGoForward,
    pushLocation,
    popBack,
    popForward,
  } = useInDocHistory<EpubNavLocation>({
    initialBack,
    initialForward,
    maxEntries: MAX_HISTORY,
    equals: sameEpubLocation,
  });

  return {
    backStack,
    forwardStack,
    canGoBack,
    canGoForward,
    pushLocation,
    popBack,
    popForward,
  };
}
