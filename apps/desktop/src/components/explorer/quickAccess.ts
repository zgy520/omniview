import { engineClient } from '../../services/engineClient';
import { isTauriRuntime } from '../../services/transport';
import { isDirectoryUri } from './directoryUri';

/**
 * Quick access (EXP-09, design §3.1/§4.2): pinned directories are an
 * explicit user save persisted through the preference channel
 * (`explorer.quick_access`, device-local) — clearing history never
 * deletes them. Recent locations are derived history: privacy mode
 * never writes them, and a clear-history epoch change prunes them.
 * Only canonical directory URIs are stored, never bare OS paths.
 */

export const QUICK_ACCESS_PREF_KEY = 'explorer.quick_access';
export const QUICK_ACCESS_RECENT_MAX = 20;

export interface RecentLocation {
  uri: string;
  at: number;
  /** History epoch the visit was recorded under. */
  epoch: number;
}

export interface QuickAccessState {
  pinned: string[];
  recent: RecentLocation[];
}

export const emptyQuickAccess: QuickAccessState = { pinned: [], recent: [] };

export function togglePinned(state: QuickAccessState, uri: string): QuickAccessState {
  if (!isDirectoryUri(uri)) return state;
  return state.pinned.includes(uri)
    ? { ...state, pinned: state.pinned.filter((p) => p !== uri) }
    : { ...state, pinned: [...state.pinned, uri] };
}

export function noteRecent(
  state: QuickAccessState,
  uri: string,
  options: { privacy: boolean; epoch: number; now?: number },
): QuickAccessState {
  if (options.privacy || !isDirectoryUri(uri)) return state;
  const recent = [
    { uri, at: options.now ?? Date.now(), epoch: options.epoch },
    ...state.recent.filter((r) => r.uri !== uri),
  ].slice(0, QUICK_ACCESS_RECENT_MAX);
  return { ...state, recent };
}

/**
 * Applies privacy/clear-history semantics: privacy hides and drops
 * recent locations; an epoch change (clear history) prunes entries
 * recorded under older epochs. Pinned directories always survive.
 */
export function pruneRecent(
  state: QuickAccessState,
  options: { privacy: boolean; epoch: number },
): QuickAccessState {
  if (options.privacy) {
    return state.recent.length === 0 ? state : { ...state, recent: [] };
  }
  const recent = state.recent.filter((r) => r.epoch === options.epoch);
  return recent.length === state.recent.length ? state : { ...state, recent };
}

export function parseQuickAccess(raw: unknown): QuickAccessState {
  if (!raw || typeof raw !== 'object') return emptyQuickAccess;
  const obj = raw as { pinned?: unknown; recent?: unknown };
  const pinned = Array.isArray(obj.pinned)
    ? obj.pinned.filter((u): u is string => typeof u === 'string' && isDirectoryUri(u))
    : [];
  const recent = Array.isArray(obj.recent)
    ? obj.recent
        .filter(
          (r): r is RecentLocation =>
            Boolean(r) &&
            typeof r === 'object' &&
            typeof (r as RecentLocation).uri === 'string' &&
            isDirectoryUri((r as RecentLocation).uri) &&
            typeof (r as RecentLocation).epoch === 'number',
        )
        .slice(0, QUICK_ACCESS_RECENT_MAX)
    : [];
  return { pinned: [...new Set(pinned)], recent };
}

// --- shared in-window store with preference persistence ---

type QuickAccessChange = (state: QuickAccessState) => QuickAccessState;
type HistoryPolicy = Awaited<ReturnType<typeof engineClient.historyGet>>;
interface QuickAccessIntent {
  pins: { uri: string; pinned: boolean }[];
  visits: RecentLocation[];
}

let current: QuickAccessState = emptyQuickAccess;
let acknowledged: QuickAccessState = emptyQuickAccess;
let loaded = false;
let saveFailed = false;
let loadFailures = 0;
let nextRetryAt = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let loading: Promise<QuickAccessState> | undefined;
let saving: Promise<void> | undefined;
// Convert each UI edit to explicit intent against what the user saw, not a
// toggle or a net difference spanning an already successful write.
let pending: QuickAccessIntent[] = [];
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function getQuickAccess(): QuickAccessState {
  return current;
}

/** A failed save is not cleared until all outstanding intent has persisted. */
export function getQuickAccessSaveFailed(): boolean {
  return saveFailed;
}

export function subscribeQuickAccess(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Same-origin desktop windows share the preferences, but not their JS stores.
// Serialize read/merge/write just like Home favorites. Keep local edits immediate.
let localWrites = Promise.resolve();
async function exclusive(run: () => Promise<void>): Promise<void> {
  if (navigator.locks) {
    await navigator.locks.request(QUICK_ACCESS_PREF_KEY, run);
    return;
  }
  const next = localWrites.then(run);
  localWrites = next.catch(() => {});
  return next;
}

function editIntent(before: QuickAccessState, after: QuickAccessState): QuickAccessIntent {
  return {
    pins: [
      ...before.pinned.filter(uri => !after.pinned.includes(uri)).map(uri => ({ uri, pinned: false })),
      ...after.pinned.filter(uri => !before.pinned.includes(uri)).map(uri => ({ uri, pinned: true })),
    ],
    visits: after.recent.filter(entry => !before.recent.includes(entry)),
  };
}

function applyPins(saved: readonly string[], intents: readonly QuickAccessIntent[]): string[] {
  const pinned = new Set(saved);
  for (const intent of intents) {
    for (const { uri, pinned: add } of intent.pins) {
      if (add) pinned.add(uri);
      else pinned.delete(uri);
    }
  }
  return [...pinned];
}

function mergeIntents(saved: QuickAccessState, intents: readonly QuickAccessIntent[],
  policy: HistoryPolicy): QuickAccessState {
  // The active history policy is authoritative. A stale window must not
  // restore cleared history or prune another window's newer history epoch.
  const visits = intents.flatMap(intent => intent.visits);
  const byUri = new Map<string, RecentLocation>();
  if (policy.record_recent_files) {
    for (const entry of [...saved.recent, ...visits]) {
      if (entry.epoch !== policy.recent_epoch || (byUri.get(entry.uri)?.at ?? -1) > entry.at) continue;
      byUri.set(entry.uri, entry);
    }
  }
  return {
    pinned: applyPins(saved.pinned, intents),
    recent: [...byUri.values()].sort((a, b) => b.at - a.at).slice(0, QUICK_ACCESS_RECENT_MAX),
  };
}

/** Acknowledge exactly the prefix written, even when newer edits already own
 * the UI. Rebase their pin operations on the stored result; never restore
 * older recent rows while a newer history/prune operation is outstanding. */
function acknowledge(queue: QuickAccessIntent[], count: number, stored: QuickAccessState): void {
  if (queue !== pending) return;
  queue.splice(0, count);
  acknowledged = stored;
  current = queue.length
    ? { pinned: applyPins(stored.pinned, queue), recent: current.recent }
    : stored;
  if (!queue.length) saveFailed = false;
  emit();
}

function reportSaveFailure(queue: QuickAccessIntent[]): void {
  if (queue !== pending || !queue.length) return;
  saveFailed = true;
  emit();
}

function persistQuickAccess(): Promise<void> {
  const queue = pending;
  const run = exclusive(async () => {
    if (queue !== pending || !queue.length) return;
    try {
      const [raw, policy] = await Promise.all([engineClient.prefsGet(QUICK_ACCESS_PREF_KEY), engineClient.historyGet()]);
      if (queue !== pending) return;
      // In-memory hosts have no saved value to re-read.
      const saved = raw === null && !isTauriRuntime() ? acknowledged : parseQuickAccess(raw);
      const count = queue.length;
      const merged = mergeIntents(saved, queue.slice(0, count), policy);
      await engineClient.prefsSet(QUICK_ACCESS_PREF_KEY, merged);
      acknowledge(queue, count, merged);
    } catch {
      reportSaveFailure(queue);
    }
  }).catch(() => reportSaveFailure(queue));
  saving = run.finally(() => {
    if (saving === run) saving = undefined;
  });
  return saving;
}

/**
 * Wait for any in-flight or queued quick-access read/write to finish before the
 * window closes or restarts so recent/pinned intents are not dropped mid-flight.
 */
export async function flushQuickAccess(): Promise<void> {
  if (loading) await loading;
  if (saving) await saving;
  if (pending.length && loaded) {
    await persistQuickAccess();
  }
}

const LOAD_RETRY_BASE_MS = 1_000;
const LOAD_RETRY_MAX_MS = 30_000;
const LOAD_RETRY_MAX_ATTEMPTS = 6;

export function loadQuickAccess(): Promise<QuickAccessState> {
  if (loaded) {
    if (pending.length) persistQuickAccess();
    return Promise.resolve(current);
  }
  if (loading) return loading;
  // Repeated mounts/edits during an outage cannot storm the preference channel.
  if (Date.now() < nextRetryAt) return Promise.resolve(current);
  const queue = pending;
  const read = async () => {
    const [raw, policy] = await Promise.all([engineClient.prefsGet(QUICK_ACCESS_PREF_KEY), engineClient.historyGet()]);
    if (queue !== pending) return;
    const saved = parseQuickAccess(raw);
    acknowledged = saved;
    const count = queue.length;
    const initial = mergeIntents(saved, queue.slice(0, count), policy);
    current = initial;
    loaded = true;
    loadFailures = 0;
    nextRetryAt = 0;
    emit();
    if (count || saved.recent.length !== initial.recent.length) {
      try {
        await engineClient.prefsSet(QUICK_ACCESS_PREF_KEY, initial);
        acknowledge(queue, count, initial);
      } catch {
        // A failed policy-only write must also be retriable (no pin/visit
        // intent, but history still needs reconciling on the next save).
        if (!count) queue.unshift({ pins: [], visits: [] });
        reportSaveFailure(queue);
      }
    }
  };
  // Hold the same lock through first read and write-back. The no-Web-Locks
  // path starts the lazy read immediately, then serializes later writes.
  const operation = navigator.locks ? exclusive(read) : read();
  if (!navigator.locks) localWrites = operation.catch(() => {});
  loading = operation.catch(() => {
    if (queue !== pending) return;
    if (queue.length) reportSaveFailure(queue);
    loadFailures += 1;
    const delay = Math.min(LOAD_RETRY_MAX_MS, LOAD_RETRY_BASE_MS * 2 ** (loadFailures - 1));
    nextRetryAt = Date.now() + delay;
    if (loadFailures <= LOAD_RETRY_MAX_ATTEMPTS && retryTimer === undefined) {
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void loadQuickAccess();
      }, delay);
    }
  }).then(() => {
    if (queue === pending) loading = undefined;
    return current;
  });
  return loading;
}

export function updateQuickAccess(change: QuickAccessChange): void {
  const before = current;
  const next = change(before);
  if (next !== before) {
    pending.push(editIntent(before, next));
    current = next;
    if (!loaded && loadFailures) saveFailed = true;
    emit();
  }
  if (!loaded) {
    void loadQuickAccess();
  } else if (pending.length) {
    void persistQuickAccess();
  }
}

/** Test hook: reset module state without touching preferences. */
export function resetQuickAccessForTest(
  state: QuickAccessState = emptyQuickAccess,
  options: { loaded?: boolean } = {},
): void {
  loading = undefined;
  saving = undefined;
  pending = [];
  saveFailed = false;
  loadFailures = 0;
  nextRetryAt = 0;
  if (retryTimer !== undefined) clearTimeout(retryTimer);
  retryTimer = undefined;
  current = acknowledged = state;
  loaded = options.loaded ?? true;
  emit();
}
