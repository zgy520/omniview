/**
 * Preview open limiter (EXP-08a, design §4.2): per directory view at
 * most 1 preview open executing + 1 replaceable waiting request, at
 * most 2 executing app-wide. A newer selection replaces the waiting
 * request (the replaced one resolves as superseded, never opens).
 * Formal opens never queue behind previews: they bypass this limiter,
 * and `noteFormalOpen` drops waiting preview requests so a formal open
 * is never delayed by preview backlog. A running preview is not
 * interrupted (doc_open has no cancellation); its slot returns only
 * after it finishes and the stale session is cleaned up by the caller.
 */

export type PreviewOpenOutcome<T> =
  | { status: 'opened'; value: T }
  | { status: 'superseded' }
  | { status: 'failed'; error: unknown };

interface WaitingRequest {
  viewId: string;
  run: () => Promise<unknown>;
  resolve: (outcome: PreviewOpenOutcome<never>) => void;
}

const MAX_GLOBAL_RUNNING = 2;

let running = 0;
const runningViews = new Set<string>();
const waiting = new Map<string, WaitingRequest>();

function pump(): void {
  for (const [viewId, request] of [...waiting.entries()]) {
    if (running >= MAX_GLOBAL_RUNNING) return;
    if (runningViews.has(viewId)) continue;
    waiting.delete(viewId);
    void execute(request);
  }
}

async function execute(request: WaitingRequest): Promise<void> {
  running += 1;
  runningViews.add(request.viewId);
  try {
    const value = await request.run();
    request.resolve({ status: 'opened', value: value as never });
  } catch (error) {
    request.resolve({ status: 'failed', error });
  } finally {
    running -= 1;
    runningViews.delete(request.viewId);
    pump();
  }
}

export function requestPreviewOpen<T>(
  viewId: string,
  run: () => Promise<T>,
): Promise<PreviewOpenOutcome<T>> {
  return new Promise((resolve) => {
    const previous = waiting.get(viewId);
    if (previous) previous.resolve({ status: 'superseded' });
    waiting.set(viewId, {
      viewId,
      run: run as () => Promise<unknown>,
      resolve: resolve as (outcome: PreviewOpenOutcome<never>) => void,
    });
    pump();
  });
}

/** A formal open drops waiting previews; running ones finish cleanup. */
export function noteFormalOpen(): void {
  for (const request of waiting.values()) {
    request.resolve({ status: 'superseded' });
  }
  waiting.clear();
}

export function previewLimiterStats(): { running: number; waiting: number } {
  return { running, waiting: waiting.size };
}
