/**
 * Headless, view-scoped find session controller (CAP-01).
 *
 * Owns query generation, debouncing, cooperative cancellation, progressive hit
 * merging, stale/late response suppression, circular hit stepping, and status
 * transitions. Format-specific matching, coordinates, and highlighting stay in
 * each viewer adapter.
 */
export type FindStatus = 'idle' | 'scanning' | 'ready' | 'truncated' | 'error';

export interface FindProgress {
  scanned: number;
  total: number;
}

export interface FindSnapshot<THit> {
  status: FindStatus;
  hits: THit[];
  totalHits: number;
  truncated: boolean;
  progress: FindProgress | null;
  activeIndex: number;
  userSelected: boolean;
}

export interface FindUpdateMeta {
  truncated?: boolean;
  totalHits?: number;
}

export interface FindFinishMeta extends FindUpdateMeta {
  error?: boolean;
}

export interface FindRunContext<THit> {
  readonly generation: number;
  readonly signal: AbortSignal;
  isCurrent(): boolean;
  onCancel(fn: () => void): void;
  setProgress(progress: FindProgress | null): void;
  appendHits(batch: readonly THit[], meta?: FindUpdateMeta): void;
  setHits(hits: readonly THit[], meta?: FindUpdateMeta): void;
  finish(meta?: FindFinishMeta): void;
}

export interface FindRunOptions {
  debounceMs?: number;
}

function emptySnapshot<THit>(): FindSnapshot<THit> {
  return {
    status: 'idle',
    hits: [],
    totalHits: 0,
    truncated: false,
    progress: null,
    activeIndex: 0,
    userSelected: false,
  };
}

export class FindSession<THit> {
  private snapshot: FindSnapshot<THit> = emptySnapshot<THit>();
  private generation = 0;
  private settled = true;
  private abortController: AbortController | null = null;
  private cancelCallbacks: Array<() => void> = [];
  private debounceTimer: number | null = null;
  private listeners = new Set<(snap: FindSnapshot<THit>) => void>();
  private disposed = false;

  getSnapshot(): FindSnapshot<THit> {
    return this.snapshot;
  }

  getGeneration(): number {
    return this.generation;
  }

  subscribe(listener: (snap: FindSnapshot<THit>) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(next: FindSnapshot<THit>): void {
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  private clearTimer(): void {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private abortInFlight(): void {
    this.clearTimer();
    const callbacks = this.cancelCallbacks;
    this.cancelCallbacks = [];
    const controller = this.abortController;
    this.abortController = null;
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
    for (const fn of callbacks) {
      try {
        fn();
      } catch {
        // Cancellation hooks must never break teardown or a subsequent search.
      }
    }
  }

  /**
   * Starts a new search run, cancelling any previous in-flight run or timer.
   * All writes performed through `ctx` become strict no-ops once superseded,
   * cancelled, reset, disposed, or finished.
   */
  run(
    executor: (ctx: FindRunContext<THit>) => void | Promise<void>,
    options: FindRunOptions = {},
  ): number {
    if (this.disposed) return this.generation;
    this.abortInFlight();
    const gen = ++this.generation;
    this.settled = false;
    const controller = new AbortController();
    this.abortController = controller;

    this.emit({
      status: 'scanning',
      hits: [],
      totalHits: 0,
      truncated: false,
      progress: null,
      activeIndex: 0,
      userSelected: false,
    });

    const isCurrent = () =>
      !this.disposed && !this.settled && this.generation === gen && !controller.signal.aborted;

    const ctx: FindRunContext<THit> = {
      generation: gen,
      signal: controller.signal,
      isCurrent,
      onCancel: (fn) => {
        if (controller.signal.aborted || this.settled || this.generation !== gen) {
          try {
            fn();
          } catch {
            // Best-effort cancellation.
          }
          return;
        }
        this.cancelCallbacks.push(fn);
      },
      setProgress: (progress) => {
        if (!isCurrent()) return;
        this.emit({ ...this.snapshot, progress });
      },
      appendHits: (batch, meta) => {
        if (!isCurrent()) return;
        const hits = batch.length > 0 ? this.snapshot.hits.concat(batch) : this.snapshot.hits;
        const truncated = meta?.truncated ?? this.snapshot.truncated;
        const totalHits = meta?.totalHits ?? Math.max(this.snapshot.totalHits, hits.length);
        this.emit({
          ...this.snapshot,
          hits,
          totalHits,
          truncated,
        });
      },
      setHits: (hits, meta) => {
        if (!isCurrent()) return;
        const nextHits = [...hits];
        const truncated = meta?.truncated ?? this.snapshot.truncated;
        const totalHits = meta?.totalHits ?? nextHits.length;
        const activeIndex =
          nextHits.length === 0 ? 0 : Math.min(this.snapshot.activeIndex, nextHits.length - 1);
        this.emit({
          ...this.snapshot,
          hits: nextHits,
          totalHits,
          truncated,
          activeIndex,
        });
      },
      finish: (meta) => {
        if (!isCurrent()) return;
        this.settled = true;
        this.abortController = null;
        this.cancelCallbacks = [];
        const truncated = meta?.truncated ?? this.snapshot.truncated;
        const totalHits = meta?.totalHits ?? Math.max(this.snapshot.totalHits, this.snapshot.hits.length);
        const status: FindStatus = meta?.error
          ? 'error'
          : truncated
            ? 'truncated'
            : 'ready';
        this.emit({
          ...this.snapshot,
          status,
          truncated,
          totalHits,
          progress: null,
        });
      },
    };

    const start = () => {
      if (!isCurrent()) return;
      Promise.resolve()
        .then(() => executor(ctx))
        .catch(() => {
          if (isCurrent()) {
            ctx.finish({ error: true });
          }
        });
    };

    const debounceMs = options.debounceMs ?? 0;
    if (debounceMs > 0) {
      this.debounceTimer = window.setTimeout(() => {
        this.debounceTimer = null;
        start();
      }, debounceMs);
    } else {
      start();
    }
    return gen;
  }

  /** Stops the active search without discarding hits collected so far. */
  cancel(): void {
    if (this.disposed) return;
    this.generation += 1;
    this.settled = true;
    this.abortInFlight();
    if (this.snapshot.status === 'scanning' || this.snapshot.progress !== null) {
      this.emit({
        ...this.snapshot,
        status: this.snapshot.truncated
          ? 'truncated'
          : this.snapshot.hits.length > 0
            ? 'ready'
            : 'idle',
        progress: null,
      });
    }
  }

  /** Cancels any active search and clears all hits, progress, and selection state. */
  reset(): void {
    if (this.disposed) return;
    this.generation += 1;
    this.settled = true;
    this.abortInFlight();
    this.emit(emptySnapshot<THit>());
  }

  /** Selects an explicit hit index (clamped when hits exist). */
  select(index: number, fromUser = true): THit | null {
    const len = this.snapshot.hits.length;
    if (len === 0) return null;
    const clamped = Math.max(0, Math.min(len - 1, index));
    this.emit({
      ...this.snapshot,
      activeIndex: clamped,
      userSelected: fromUser ? true : this.snapshot.userSelected,
    });
    return this.snapshot.hits[clamped] ?? null;
  }

  /** Circularly steps to the previous (`-1`) or next (`+1`) hit. */
  step(delta: -1 | 1): { index: number; hit: THit } | null {
    const len = this.snapshot.hits.length;
    if (len === 0) return null;
    const nextIndex = ((this.snapshot.activeIndex + delta) % len + len) % len;
    this.emit({
      ...this.snapshot,
      activeIndex: nextIndex,
      userSelected: true,
    });
    return { index: nextIndex, hit: this.snapshot.hits[nextIndex]! };
  }

  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    this.settled = true;
    this.abortInFlight();
    this.listeners.clear();
  }
}
