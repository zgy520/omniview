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

/** Takes a discard back when the step it was made for did not happen. */
export type UndoDiscard = () => void;

export interface DirtyViewGuard {
  viewId: string;
  isDirty: () => boolean;
  getTitle: () => string;
  save?: () => Promise<boolean>;
  /** Marks the changes as unwanted. The view stays usable until it is actually closed. */
  discard?: () => Promise<UndoDiscard | void> | UndoDiscard | void;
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

export function getDirtyViews(viewIds: readonly string[] | 'all' = 'all'): DirtyViewSummary[] {
  return matchingDirtyGuards(viewIds).map((g) => ({
    viewId: g.viewId,
    title: g.getTitle(),
  }));
}

export interface DirtyCloseResult {
  proceed: boolean;
  savedAny: boolean;
  /** Marks discarded views dirty again. Call it when the close or reload falls through. */
  restore: () => void;
}

const nothingToRestore = () => {};

/**
 * Prompts before closing any dirty views matching `viewIds`, except `excluded` ones.
 * Returns whether closing may proceed and whether at least one dirty view was saved.
 */
export async function confirmCloseViewsDetailed(
  viewIds: readonly string[] | 'all',
  reason: DirtyCloseReason,
  excluded?: ReadonlySet<string>,
): Promise<DirtyCloseResult> {
  const dirty = matchingDirtyGuards(viewIds).filter((g) => !excluded?.has(g.viewId));
  if (dirty.length === 0) {
    return { proceed: true, savedAny: false, restore: nothingToRestore };
  }
  const summaries: DirtyViewSummary[] = dirty.map((g) => ({
    viewId: g.viewId,
    title: g.getTitle(),
  }));
  const resolver = promptResolver ?? defaultCancelResolver;
  const action = await resolver(summaries, reason);
  if (action === 'cancel') {
    return { proceed: false, savedAny: false, restore: nothingToRestore };
  }
  if (action === 'discard') {
    const undo: UndoDiscard[] = [];
    for (const guard of dirty) {
      const taken = await guard.discard?.();
      if (taken) undo.push(taken);
    }
    return { proceed: true, savedAny: false, restore: () => undo.splice(0).forEach((fn) => fn()) };
  }
  let savedAny = false;
  const stopped = () => ({ proceed: false, savedAny, restore: nothingToRestore });
  for (const guard of dirty) {
    if (!guard.save) return stopped();
    try {
      if (!(await guard.save())) return stopped();
      savedAny = true;
    } catch {
      return stopped();
    }
  }
  return { proceed: true, savedAny, restore: nothingToRestore };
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
