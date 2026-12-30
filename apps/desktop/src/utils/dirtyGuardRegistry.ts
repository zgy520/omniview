/**
 * View-scoped dirty-state close guard registry (ADR-008 / ADR-024 / ADR-025).
 *
 * Keyed by stable `viewId` with per-registration tokens so a stale unmount
 * can never remove a newer guard for the same view. Read-only Phase 1 tabs
 * register no guard and hit the synchronous clean fast-path immediately.
 */

export type DirtyCloseReason = 'tab' | 'window' | 'quit';
export type DirtyCloseAction = 'save' | 'discard' | 'cancel';

export interface DirtyViewSummary {
  viewId: string;
  title: string;
}

export interface DirtyViewGuard {
  viewId: string;
  isDirty: () => boolean;
  getTitle: () => string;
  save?: () => Promise<boolean>;
  discard?: () => Promise<void> | void;
}

export type DirtyPromptResolver = (
  entries: DirtyViewSummary[],
  reason: DirtyCloseReason,
) => Promise<DirtyCloseAction>;

interface RegisteredGuard {
  token: number;
  guard: DirtyViewGuard;
}

const guardsByViewId = new Map<string, RegisteredGuard>();
let nextToken = 1;
let promptResolver: DirtyPromptResolver | null = null;
const listeners = new Set<() => void>();
let dirtySnapshot: ReadonlySet<string> = new Set();

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) {
    if (!b.has(v)) return false;
  }
  return true;
}

function refreshDirtySnapshot(): void {
  const next = new Set<string>();
  for (const [viewId, entry] of guardsByViewId.entries()) {
    if (entry.guard.isDirty()) next.add(viewId);
  }
  if (setsEqual(dirtySnapshot, next)) return;
  dirtySnapshot = next;
  for (const listener of listeners) listener();
}

export function subscribeDirtyGuards(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyDirtyGuardChanged(): void {
  refreshDirtySnapshot();
}

export function getDirtyViewIdsSnapshot(): ReadonlySet<string> {
  return dirtySnapshot;
}

function defaultCancelResolver(): Promise<DirtyCloseAction> {
  return Promise.resolve('cancel');
}

/** Registers a dirty-state guard for `guard.viewId` and returns a token-safe unregister closure. */
export function registerDirtyGuard(guard: DirtyViewGuard): () => void {
  const token = nextToken;
  nextToken += 1;
  guardsByViewId.set(guard.viewId, { token, guard });
  refreshDirtySnapshot();
  return () => {
    const current = guardsByViewId.get(guard.viewId);
    if (current && current.token === token) {
      guardsByViewId.delete(guard.viewId);
      refreshDirtySnapshot();
    }
  };
}

/** Installs or clears the UI prompt resolver used when closing dirty views. */
export function setDirtyPromptResolver(resolver: DirtyPromptResolver | null): void {
  promptResolver = resolver;
}

function matchingDirtyGuards(viewIds: readonly string[] | 'all'): DirtyViewGuard[] {
  const out: DirtyViewGuard[] = [];
  if (viewIds === 'all') {
    for (const entry of guardsByViewId.values()) {
      if (entry.guard.isDirty()) out.push(entry.guard);
    }
    return out;
  }
  const seen = new Set<string>();
  for (const viewId of viewIds) {
    if (seen.has(viewId)) continue;
    seen.add(viewId);
    const entry = guardsByViewId.get(viewId);
    if (entry && entry.guard.isDirty()) {
      out.push(entry.guard);
    }
  }
  return out;
}

export function hasDirtyViews(viewIds: readonly string[] | 'all' = 'all'): boolean {
  return matchingDirtyGuards(viewIds).length > 0;
}

export function hasDirtyViewsExcluding(excludedViewIds: ReadonlySet<string>): boolean {
  for (const [viewId, entry] of guardsByViewId.entries()) {
    if (!excludedViewIds.has(viewId) && entry.guard.isDirty()) return true;
  }
  return false;
}

export async function confirmCloseViewsExcluding(
  excludedViewIds: ReadonlySet<string>,
  reason: DirtyCloseReason,
): Promise<boolean> {
  const remaining: string[] = [];
  for (const [viewId, entry] of guardsByViewId.entries()) {
    if (!excludedViewIds.has(viewId) && entry.guard.isDirty()) {
      remaining.push(viewId);
    }
  }
  if (remaining.length === 0) return true;
  return confirmCloseViews(remaining, reason);
}

export function getDirtyViews(viewIds: readonly string[] | 'all' = 'all'): DirtyViewSummary[] {
  return matchingDirtyGuards(viewIds).map((g) => ({
    viewId: g.viewId,
    title: g.getTitle(),
  }));
}

export interface DirtyCloseResult {
  proceed: boolean;
  savedAny: boolean;
}

/**
 * Prompts before closing any dirty views matching `viewIds`.
 * Returns whether closing may proceed and whether at least one dirty view was saved.
 */
export async function confirmCloseViewsDetailed(
  viewIds: readonly string[] | 'all',
  reason: DirtyCloseReason,
): Promise<DirtyCloseResult> {
  const dirty = matchingDirtyGuards(viewIds);
  if (dirty.length === 0) {
    return { proceed: true, savedAny: false };
  }
  const summaries: DirtyViewSummary[] = dirty.map((g) => ({
    viewId: g.viewId,
    title: g.getTitle(),
  }));
  const resolver = promptResolver ?? defaultCancelResolver;
  const action = await resolver(summaries, reason);
  if (action === 'cancel') {
    return { proceed: false, savedAny: false };
  }
  if (action === 'discard') {
    for (const guard of dirty) {
      await guard.discard?.();
    }
    return { proceed: true, savedAny: false };
  }
  let savedAny = false;
  for (const guard of dirty) {
    if (!guard.save) {
      return { proceed: false, savedAny };
    }
    try {
      const ok = await guard.save();
      if (!ok) {
        return { proceed: false, savedAny };
      }
      savedAny = true;
    } catch {
      return { proceed: false, savedAny };
    }
  }
  return { proceed: true, savedAny };
}

/**
 * Prompts before closing any dirty views matching `viewIds`.
 * Returns `true` when closing may proceed, `false` when cancelled or any save fails.
 */
export async function confirmCloseViews(
  viewIds: readonly string[] | 'all',
  reason: DirtyCloseReason,
): Promise<boolean> {
  return (await confirmCloseViewsDetailed(viewIds, reason)).proceed;
}

/** Clears all guards and the custom prompt resolver (tests only). */
export function resetDirtyGuardRegistryForTests(): void {
  guardsByViewId.clear();
  promptResolver = null;
}
