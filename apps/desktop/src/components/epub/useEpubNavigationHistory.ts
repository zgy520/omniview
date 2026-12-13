import { useCallback, useState } from 'react';

export interface EpubNavLocation {
  spineIndex: number;
  blockIndex: number;
  charOffset: number;
  pageIndex: number;
  fragment: string | null;
}

const MAX_HISTORY = 40;

export function useEpubNavigationHistory() {
  const [backStack, setBackStack] = useState<EpubNavLocation[]>([]);
  const [forwardStack, setForwardStack] = useState<EpubNavLocation[]>([]);

  const pushLocation = useCallback((loc: EpubNavLocation) => {
    setBackStack((prev) => {
      const top = prev[prev.length - 1];
      if (
        top &&
        top.spineIndex === loc.spineIndex &&
        top.blockIndex === loc.blockIndex &&
        top.charOffset === loc.charOffset &&
        top.pageIndex === loc.pageIndex &&
        top.fragment === loc.fragment
      ) {
        return prev;
      }
      const next = [...prev, loc];
      return next.length > MAX_HISTORY ? next.slice(next.length - MAX_HISTORY) : next;
    });
    setForwardStack([]);
  }, []);

  const popBack = useCallback(
    (current: EpubNavLocation): EpubNavLocation | null => {
      if (backStack.length === 0) return null;
      const target = backStack[backStack.length - 1];
      setBackStack((prev) => prev.slice(0, -1));
      setForwardStack((prev) => [...prev, current]);
      return target;
    },
    [backStack],
  );

  const popForward = useCallback(
    (current: EpubNavLocation): EpubNavLocation | null => {
      if (forwardStack.length === 0) return null;
      const target = forwardStack[forwardStack.length - 1];
      setForwardStack((prev) => prev.slice(0, -1));
      setBackStack((prev) => [...prev, current]);
      return target;
    },
    [forwardStack],
  );

  return {
    canGoBack: backStack.length > 0,
    canGoForward: forwardStack.length > 0,
    pushLocation,
    popBack,
    popForward,
  };
}
