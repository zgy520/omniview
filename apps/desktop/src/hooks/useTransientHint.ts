import { useCallback, useEffect, useState } from 'react';

/**
 * A short "copied" hint: `show` sets the value, which returns to null after
 * `durationMs`. Showing again restarts the time. The timer belongs to the shown
 * value, so closing the view ends it and a late `show` starts nothing.
 */
export function useTransientHint<T>(durationMs: number): [T | null, (value: T) => void] {
  const [shown, setShown] = useState<{ value: T } | null>(null);
  useEffect(() => {
    if (!shown) return;
    const timer = window.setTimeout(() => setShown(null), durationMs);
    return () => window.clearTimeout(timer);
  }, [shown, durationMs]);
  const show = useCallback((value: T) => setShown({ value }), []);
  return [shown ? shown.value : null, show];
}
