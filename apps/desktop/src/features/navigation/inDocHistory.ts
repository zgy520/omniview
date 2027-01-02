import { useCallback, useMemo, useRef, useState } from 'react';

const DEFAULT_MAX_HISTORY = 50;

export interface InDocHistoryController<T> {
  back: T[];
  forward: T[];
  canGoBack: boolean;
  canGoForward: boolean;
  pushLocation: (loc: T) => boolean;
  popBack: (current: T | null) => T | null;
  popForward: (current: T | null) => T | null;
  step: (direction: -1 | 1, captureCurrent: () => T | null) => T | null;
  clear: () => void;
}

export interface InDocHistoryOptions<T> {
  initialBack?: readonly T[];
  initialForward?: readonly T[];
  maxEntries?: number;
  equals?: (a: T, b: T) => boolean;
}

function trimStack<T>(stack: T[], maxEntries: number): T[] {
  return stack.length > maxEntries ? stack.slice(stack.length - maxEntries) : stack;
}

/** Pure, imperative in-document navigation history stack (usable in refs without re-render). */
export class InDocHistoryEngine<T> {
  private backItems: T[];
  private forwardItems: T[];
  private readonly maxEntries: number;
  private readonly equals: (a: T, b: T) => boolean;

  constructor(options: InDocHistoryOptions<T> = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_HISTORY;
    this.equals = options.equals ?? ((a, b) => a === b);
    this.backItems = options.initialBack?.length
      ? trimStack([...options.initialBack], this.maxEntries)
      : [];
    this.forwardItems = options.initialForward?.length
      ? trimStack([...options.initialForward], this.maxEntries)
      : [];
  }

  get back(): T[] {
    return this.backItems;
  }

  get forward(): T[] {
    return this.forwardItems;
  }

  get canGoBack(): boolean {
    return this.backItems.length > 0;
  }

  get canGoForward(): boolean {
    return this.forwardItems.length > 0;
  }

  /**
   * Records a departure spot before jumping away. Deduplicates consecutive identical
   * origins and discards any invalidated forward branch.
   */
  pushLocation(loc: T): boolean {
    const top = this.backItems[this.backItems.length - 1];
    if (top !== undefined && this.equals(top, loc)) {
      if (this.forwardItems.length === 0) return false;
      this.forwardItems = [];
      return true;
    }
    this.backItems = trimStack([...this.backItems, loc], this.maxEntries);
    this.forwardItems = [];
    return true;
  }

  step(direction: -1 | 1, captureCurrent: () => T | null): T | null {
    const source = direction < 0 ? this.backItems : this.forwardItems;
    if (source.length === 0) return null;
    const destination = source[source.length - 1]!;
    const restSource = source.slice(0, -1);
    const current = captureCurrent();
    const opposite = direction < 0 ? this.forwardItems : this.backItems;
    const nextOpposite =
      current !== null ? trimStack([...opposite, current], this.maxEntries) : [...opposite];
    if (direction < 0) {
      this.backItems = restSource;
      this.forwardItems = nextOpposite;
    } else {
      this.forwardItems = restSource;
      this.backItems = nextOpposite;
    }
    return destination;
  }

  clear(): void {
    this.backItems = [];
    this.forwardItems = [];
  }
}

/** Reactive React hook wrapper over `InDocHistoryEngine<T>` for viewers rendering Back/Forward state. */
export function useInDocHistory<T>(
  options: InDocHistoryOptions<T> = {},
): InDocHistoryController<T> {
  const equalsRef = useRef(options.equals);
  equalsRef.current = options.equals;

  const engineRef = useRef<InDocHistoryEngine<T> | null>(null);
  if (!engineRef.current) {
    engineRef.current = new InDocHistoryEngine<T>({
      initialBack: options.initialBack,
      initialForward: options.initialForward,
      maxEntries: options.maxEntries,
      equals: (a, b) => (equalsRef.current ? equalsRef.current(a, b) : a === b),
    });
  }
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => setVersion((v) => v + 1), []);

  const pushLocation = useCallback(
    (loc: T) => {
      const changed = engineRef.current!.pushLocation(loc);
      if (changed) bump();
      return changed;
    },
    [bump],
  );

  const step = useCallback(
    (direction: -1 | 1, captureCurrent: () => T | null) => {
      const target = engineRef.current!.step(direction, captureCurrent);
      if (target !== null) bump();
      return target;
    },
    [bump],
  );

  const popBack = useCallback(
    (current: T | null) => step(-1, () => current),
    [step],
  );

  const popForward = useCallback(
    (current: T | null) => step(1, () => current),
    [step],
  );

  const clear = useCallback(() => {
    const eng = engineRef.current!;
    if (!eng.canGoBack && !eng.canGoForward) return;
    eng.clear();
    bump();
  }, [bump]);

  const eng = engineRef.current;
  return useMemo(() => {
    void version;
    return {
      back: eng.back,
      forward: eng.forward,
      canGoBack: eng.canGoBack,
      canGoForward: eng.canGoForward,
      pushLocation,
      popBack,
      popForward,
      step,
      clear,
    };
  }, [eng, version, pushLocation, popBack, popForward, step, clear]);
}
