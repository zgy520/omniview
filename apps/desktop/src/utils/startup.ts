/**
 * Startup sequencing helpers: the shell must show the requested file before slow,
 * non-core work (entitlement, ads, recent list) finishes, and restoring a session
 * must never wait forever on files that vanished or live on a stalled drive.
 */

/** Resolves to `fallback` instead of rejecting, so one slow/failing IPC call
 *  cannot block the rest of startup. */
export function settled<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return promise.catch(() => fallback);
}

/** Races a promise against a deadline; resolves to `null` when the deadline wins. */
export function withDeadline<T>(promise: Promise<T>, deadlineMs: number): Promise<T | null> {
  if (deadlineMs <= 0) return Promise.resolve(null);
  return new Promise<T | null>((resolve) => {
    const timer = window.setTimeout(() => resolve(null), deadlineMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      () => {
        window.clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

export interface SessionCandidateResult<T> {
  /** The first candidate that opened inside the budget, or `null`. */
  opened: T | null;
  openedUri: string | null;
  /** Candidates that failed or timed out; they become dormant placeholders
   *  only when they merely timed out, and are dropped when they errored. */
  failedUris: Set<string>;
  timedOutUris: Set<string>;
}

/**
 * Tries session-restore candidates (active file first) under a total time
 * budget. Each candidate gets at most `perCandidateMs`; a candidate that is
 * still opening when its slice expires is abandoned for now (it stays a
 * dormant tab the user can wake) and `onLateOpened` is called if it ever
 * completes, so the caller can close the orphaned backend session.
 */
export async function attemptSessionCandidates<T>(
  candidates: readonly string[],
  open: (uri: string) => Promise<T>,
  options: {
    totalMs?: number;
    perCandidateMs?: number;
    onLateOpened?: (uri: string, opened: T) => void;
    isCancelled?: () => boolean;
  } = {},
): Promise<SessionCandidateResult<T>> {
  const totalMs = options.totalMs ?? 6000;
  const perCandidateMs = options.perCandidateMs ?? 2500;
  const deadline = Date.now() + totalMs;
  const failedUris = new Set<string>();
  const timedOutUris = new Set<string>();

  for (const uri of candidates) {
    if (options.isCancelled?.()) break;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      timedOutUris.add(uri);
      continue;
    }
    let abandoned = false;
    let lateHandled = false;
    const notifyLate = (opened: T) => {
      if (!lateHandled) {
        lateHandled = true;
        options.onLateOpened?.(uri, opened);
      }
    };
    const opening = open(uri);
    // A late or cancelled success must not leak a backend session nobody shows.
    void opening.then(
      (opened) => {
        if (abandoned || options.isCancelled?.()) notifyLate(opened);
      },
      () => {},
    );
    const slice = Math.min(perCandidateMs, remaining);
    let timerId: number | undefined;
    let outcome:
      | { kind: 'opened'; opened: T }
      | { kind: 'failed' }
      | { kind: 'timeout' };
    try {
      outcome = await Promise.race([
        opening.then(
          (opened) => ({ kind: 'opened' as const, opened }),
          () => ({ kind: 'failed' as const }),
        ),
        new Promise<{ kind: 'timeout' }>((resolve) => {
          timerId = window.setTimeout(() => resolve({ kind: 'timeout' }), slice);
        }),
      ]);
    } finally {
      if (timerId !== undefined) window.clearTimeout(timerId);
    }
    if (outcome.kind === 'opened') {
      if (options.isCancelled?.()) {
        notifyLate(outcome.opened);
        break;
      }
      return { opened: outcome.opened, openedUri: uri, failedUris, timedOutUris };
    }
    if (outcome.kind === 'timeout') {
      abandoned = true;
      timedOutUris.add(uri);
    } else {
      failedUris.add(uri);
    }
  }
  return { opened: null, openedUri: null, failedUris, timedOutUris };
}

/**
 * Runs `worker` over `items` with at most `concurrency` invocations in flight
 * at once. Each item settles independently so a slow or failing item never
 * stalls the remaining worker slots.
 */
export async function runBoundedConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(Math.trunc(concurrency), items.length));
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex;
        nextIndex += 1;
        await worker(items[idx], idx);
      }
    }),
  );
}
