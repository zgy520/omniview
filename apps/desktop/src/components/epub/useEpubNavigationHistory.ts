import { useCallback, useRef, useState } from 'react';
import type { EpubNavLocation } from '../../types/epub';

export type { EpubNavLocation };

const MAX_HISTORY = 40;

function trimHistory(stack: EpubNavLocation[]): EpubNavLocation[] {
  return stack.length > MAX_HISTORY ? stack.slice(stack.length - MAX_HISTORY) : stack;
}

export function useEpubNavigationHistory(
  initialBack?: EpubNavLocation[],
  initialForward?: EpubNavLocation[],
) {
  const [backStack, setBackStack] = useState<EpubNavLocation[]>(() =>
    initialBack && initialBack.length > 0 ? trimHistory([...initialBack]) : [],
  );
  const [forwardStack, setForwardStack] = useState<EpubNavLocation[]>(() =>
    initialForward && initialForward.length > 0 ? trimHistory([...initialForward]) : [],
  );
  const backStackRef = useRef<EpubNavLocation[]>(backStack);
  backStackRef.current = backStack;
  const forwardStackRef = useRef<EpubNavLocation[]>(forwardStack);
  forwardStackRef.current = forwardStack;

  const pushLocation = useCallback((loc: EpubNavLocation) => {
    const prev = backStackRef.current;
    const top = prev[prev.length - 1];
    if (
      top &&
      top.spineIndex === loc.spineIndex &&
      top.blockIndex === loc.blockIndex &&
      top.charOffset === loc.charOffset &&
      top.pageIndex === loc.pageIndex &&
      top.fragment === loc.fragment
    ) {
      return;
    }
    const nextBack = trimHistory([...prev, loc]);
    backStackRef.current = nextBack;
    forwardStackRef.current = [];
    setBackStack(nextBack);
    setForwardStack([]);
  }, []);

  const popBack = useCallback((current: EpubNavLocation): EpubNavLocation | null => {
    const curBack = backStackRef.current;
    if (curBack.length === 0) return null;
    const target = curBack[curBack.length - 1];
    const nextBack = curBack.slice(0, -1);
    const nextForward = trimHistory([...forwardStackRef.current, current]);
    backStackRef.current = nextBack;
    forwardStackRef.current = nextForward;
    setBackStack(nextBack);
    setForwardStack(nextForward);
    return target;
  }, []);

  const popForward = useCallback((current: EpubNavLocation): EpubNavLocation | null => {
    const curForward = forwardStackRef.current;
    if (curForward.length === 0) return null;
    const target = curForward[curForward.length - 1];
    const nextForward = curForward.slice(0, -1);
    const nextBack = trimHistory([...backStackRef.current, current]);
    forwardStackRef.current = nextForward;
    backStackRef.current = nextBack;
    setForwardStack(nextForward);
    setBackStack(nextBack);
    return target;
  }, []);

  return {
    backStack,
    forwardStack,
    canGoBack: backStack.length > 0,
    canGoForward: forwardStack.length > 0,
    pushLocation,
    popBack,
    popForward,
  };
}
