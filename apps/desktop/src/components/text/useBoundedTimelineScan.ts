import { useCallback, useEffect, useRef, useState } from 'react';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';

interface ScanInput<T> {
  // Identity owns the source and query; version is append-only progress.
  identity: string | null;
  version: string;
  request: (id: number) => Promise<T>;
  debounceMs: number;
  maxWaitMs: number;
}

interface ScanSnapshot<T> {
  identity: string;
  version: string;
  startedAt: number;
  data: T;
}

interface ScanFeedback {
  identity: string | null;
  version: string;
  pending: boolean;
  error: boolean;
}

interface RunningScan {
  id: number;
  generation: number;
  cancelSent: boolean;
}

interface ScanState {
  active: boolean;
  identity: string | null;
  generation: number;
  observedVersion: string;
  requestedVersion: string | null;
  running: RunningScan | null;
  timer: number | null;
  dirtySince: number | null;
  lastGrowthAt: number;
  lastFinishedAt: number | null;
}

/**
 * LOG-41: bounded trailing debounce with one active scan per chart/view.
 * Appending never cancels an already-running scan. Once it settles, the next
 * scan observes the newest file version instead of replaying every Tail poll.
 * A source/query change cancels the obsolete request and waits for it to
 * settle before starting the latest identity; its late result is discarded.
 */
export function useBoundedTimelineScan<T>(input: ScanInput<T>) {
  const latest = useRef(input);
  latest.current = input;
  const state = useRef<ScanState>({
    active: false, identity: null, generation: 0, observedVersion: '', requestedVersion: null,
    running: null, timer: null, dirtySince: null, lastGrowthAt: 0, lastFinishedAt: null,
  });
  const [snapshot, setSnapshot] = useState<ScanSnapshot<T> | null>(null);
  const [feedback, setFeedback] = useState<ScanFeedback>({
    identity: null, version: '', pending: false, error: false,
  });

  const clearTimer = useCallback(() => {
    if (state.current.timer !== null) window.clearTimeout(state.current.timer);
    state.current.timer = null;
  }, []);

  const invalidate = useCallback(() => {
    const s = state.current;
    clearTimer();
    s.generation += 1;
    s.identity = null;
    s.requestedVersion = null;
    s.dirtySince = null;
    s.lastFinishedAt = null;
    if (s.running && !s.running.cancelSent) {
      s.running.cancelSent = true;
      void engineClient.requestCancel(s.running.id).catch(() => {});
    }
  }, [clearTimer]);

  const reset = useCallback(() => {
    invalidate();
    setSnapshot(null);
    setFeedback({ identity: null, version: '', pending: false, error: false });
  }, [invalidate]);

  const reconcile = useCallback(function reconcileLatest() {
    const s = state.current;
    const current = latest.current;
    if (!s.active) return;
    const now = performance.now();
    if (current.identity !== s.identity) {
      invalidate();
      s.identity = current.identity;
      s.observedVersion = current.version;
      s.lastGrowthAt = now;
    } else if (s.observedVersion !== current.version) {
      s.observedVersion = current.version;
      s.dirtySince ??= now;
      s.lastGrowthAt = now;
    }

    clearTimer();
    if (s.identity === null) {
      setFeedback({ identity: null, version: current.version, pending: false, error: false });
      return;
    }

    // A settled (possibly failed) request for the newest version needs no
    // more work unless a new version, identity or explicit retry appears.
    if (s.requestedVersion === current.version) return;
    setFeedback({ identity: s.identity, version: current.version, pending: true, error: false });
    if (s.running !== null) return; // single-flight, including scope changes

    const initial = s.requestedVersion === null;
    const waitUntil = initial ? now : Math.max(
      (s.lastFinishedAt ?? now) + current.debounceMs,
      Math.min(s.lastGrowthAt + current.debounceMs, (s.dirtySince ?? now) + current.maxWaitMs),
    );
    if (waitUntil > now) {
      s.timer = window.setTimeout(reconcileLatest, Math.ceil(waitUntil - now));
      return;
    }

    const identity = s.identity;
    const version = current.version;
    const startedAt = Date.now();
    const running: RunningScan = { id: nextEngineRequestId(), generation: s.generation, cancelSent: false };
    s.running = running;
    s.requestedVersion = version;
    s.dirtySince = null;

    // Invoke synchronously so an open/retry sends its request immediately.
    // Normalize even a synchronous client exception through the same settle path.
    let task: Promise<T>;
    try {
      task = current.request(running.id);
    } catch (err) {
      task = Promise.reject(err);
    }
    let failed = false;
    void task.then((data) => {
      if (s.active && running.generation === s.generation && latest.current.identity === identity) {
        setSnapshot({ identity, version, startedAt, data });
      }
    }).catch(() => {
      failed = true;
    }).finally(() => {
      if (s.running !== running) return;
      s.running = null;
      if (!s.active) return;
      if (running.generation === s.generation && latest.current.identity === identity) {
        s.lastFinishedAt = performance.now();
        const newest = latest.current.version === version;
        setFeedback({ identity, version, pending: !newest, error: failed && newest });
      }
      reconcileLatest();
    });
  }, [clearTimer, invalidate]);

  useEffect(() => {
    state.current.active = true;
    return () => {
      state.current.active = false;
      invalidate();
    };
  }, [invalidate]);

  useEffect(() => {
    reconcile();
  }, [input.identity, input.version, reconcile]);

  const feedbackCurrent = feedback.identity === input.identity && feedback.version === input.version;
  return {
    snapshot,
    // Fence incompatible charts even in the render before the effect runs.
    pending: input.identity !== null && (!feedbackCurrent || feedback.pending),
    error: feedbackCurrent && feedback.error,
    reset,
  };
}
