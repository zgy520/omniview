export interface WindowWriteStamp {
  windowId: string;
  viewId: string;
  epoch: number;
  seq: number;
}

/**
 * Client-side monotonic sequence tracker for ADR-016 `(window_id, view_id, epoch, seq)`
 * late-write protection during multi-window tab detach/handoff.
 */
export class WindowHandoffGuard {
  private readonly seqByKey = new Map<string, number>();
  private readonly epochByView = new Map<string, number>();
  private readonly ownerByView = new Map<string, string>();

  constructor(private readonly localWindowId = 'main') {}

  claim(viewId: string, windowId = this.localWindowId, epoch?: number): number {
    const nextEpoch = epoch ?? (this.epochByView.get(viewId) ?? 0) + 1;
    this.ownerByView.set(viewId, windowId);
    this.epochByView.set(viewId, nextEpoch);
    return nextEpoch;
  }

  nextWriteStamp(viewId: string): WindowWriteStamp {
    const key = `${this.localWindowId}:${viewId}`;
    const seq = (this.seqByKey.get(key) ?? 0) + 1;
    this.seqByKey.set(key, seq);
    return {
      windowId: this.localWindowId,
      viewId,
      epoch: this.epochByView.get(viewId) ?? 1,
      seq,
    };
  }

  acceptRemoteHandoff(viewId: string, targetWindowId: string, epoch: number): boolean {
    const currentEpoch = this.epochByView.get(viewId) ?? 0;
    if (epoch < currentEpoch) return false;
    this.ownerByView.set(viewId, targetWindowId);
    this.epochByView.set(viewId, epoch);
    return true;
  }

  canWrite(stamp: WindowWriteStamp): boolean {
    const owner = this.ownerByView.get(stamp.viewId);
    if (owner !== undefined && owner !== stamp.windowId) return false;
    const epoch = this.epochByView.get(stamp.viewId) ?? 1;
    if (stamp.epoch < epoch) return false;
    const key = `${stamp.windowId}:${stamp.viewId}`;
    const prevSeq = this.seqByKey.get(key) ?? 0;
    return stamp.seq >= prevSeq;
  }
}

export interface WindowLaunchContext {
  windowId: string;
  handoffToken: string | null;
}

export function parseWindowLaunchContext(
  search: string = typeof window !== 'undefined' ? window.location.search : '',
): WindowLaunchContext {
  const params = new URLSearchParams(search);
  const rawWindowId = params.get('windowId')?.trim() ?? '';
  const rawToken = params.get('handoffToken')?.trim() ?? '';
  return {
    windowId: rawWindowId || 'main',
    handoffToken: rawToken || null,
  };
}

let activeWindowId = parseWindowLaunchContext().windowId;

export function getLocalWindowId(): string {
  return activeWindowId;
}

export function setLocalWindowId(windowId: string): void {
  activeWindowId = windowId.trim() || 'main';
}

export const defaultWindowHandoffGuard = new WindowHandoffGuard(activeWindowId);
