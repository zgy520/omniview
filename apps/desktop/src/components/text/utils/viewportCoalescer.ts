import type { MutableRefObject } from 'react';

export interface LatestTaskCoalescer {
  /**
   * Single-flight + latest-wins scheduler sharing `seqRef`:
   * - At most one async task runs at any instant.
   * - Calls arriving while a task is in-flight overwrite `pending` and immediately
   *   advance `seqRef.current`, invalidating any stale in-flight commit.
   * - When the active task settles, only the latest pending task runs next.
   */
  schedule: (run: (seq: number) => Promise<void>) => Promise<void>;
  /** Cancels any queued task, advances `seqRef` + `generation`, and unblocks future runs. */
  cancel: () => void;
  /** Returns true while a task of the current generation is running. */
  isInFlight: () => boolean;
}

export function createLatestTaskCoalescer(
  seqRef: MutableRefObject<number>,
): LatestTaskCoalescer {
  let generation = 0;
  let inFlight = false;
  let pending: { seq: number; run: (seq: number) => Promise<void> } | null = null;
  let waiters: Array<() => void> = [];

  const flushWaiters = () => {
    if (waiters.length === 0) return;
    const toResolve = waiters;
    waiters = [];
    for (const resolve of toResolve) resolve();
  };

  const pump = () => {
    if (inFlight) return;
    const next = pending;
    if (!next) {
      flushWaiters();
      return;
    }
    pending = null;
    if (next.seq !== seqRef.current) {
      flushWaiters();
      return;
    }
    const runGen = generation;
    inFlight = true;
    void next
      .run(next.seq)
      .catch(() => {
        // Keep the coalescer draining after transient read errors.
      })
      .finally(() => {
        if (runGen !== generation) return;
        inFlight = false;
        if (pending) {
          pump();
        } else {
          flushWaiters();
        }
      });
  };

  return {
    schedule(run) {
      const seq = ++seqRef.current;
      pending = { seq, run };
      return new Promise<void>((resolve) => {
        waiters.push(resolve);
        pump();
      });
    },
    cancel() {
      generation += 1;
      seqRef.current += 1;
      pending = null;
      inFlight = false;
      flushWaiters();
    },
    isInFlight() {
      return inFlight;
    },
  };
}
