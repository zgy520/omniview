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

let current: QuickAccessState = emptyQuickAccess;
let loaded = false;
// A failed first read must not brick the store for the whole session (pinned
// directories vanished until restart): keep `loaded` false, retain queued
// edits, and retry with bounded backoff. Save failures surface via
// `saveFailed` instead of being swallowed.
let saveFailed = false;
let loadFailures = 0;
let nextRetryAt = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
type QuickAccessChange = (state: QuickAccessState) => QuickAccessState;
let loading: Promise<QuickAccessState> | undefined;
let queued: QuickAccessChange[] = [];
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function getQuickAccess(): QuickAccessState {
  return current;
}

/** True after a preference write failed; cleared by the next successful save. */
export function getQuickAccessSaveFailed(): boolean {
  return saveFailed;
}

function setSaveFailed(next: boolean): void {
  if (saveFailed === next) return;
  saveFailed = next;
  emit();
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

function mergeEdits(saved: QuickAccessState, before: QuickAccessState, after: QuickAccessState,
  policy: Awaited<ReturnType<typeof engineClient.historyGet>>) {
  // Apply add/remove intent. Replaying a toggle on fresh data can undo a pin.
  const pinned = new Set(saved.pinned);
  for (const uri of before.pinned) if (!after.pinned.includes(uri)) pinned.delete(uri);
  for (const uri of after.pinned) if (!before.pinned.includes(uri)) pinned.add(uri);

  // Only new visits may enter the saved list. A stale window cannot restore
  // a cleared history or prune another window's newer history epoch.
  const visits = after.recent.filter(entry => !before.recent.includes(entry));
  let recent = saved.recent;
  if (recent.length || visits.length) {
    const byUri = new Map<string, RecentLocation>();
    if (policy.record_recent_files) {
      for (const entry of [...recent, ...visits]) {
        if (entry.epoch !== policy.recent_epoch || (byUri.get(entry.uri)?.at ?? -1) > entry.at) continue;
        byUri.set(entry.uri, entry);
      }
    }
    recent = [...byUri.values()].sort((a, b) => b.at - a.at).slice(0, QUICK_ACCESS_RECENT_MAX);
  }
  return { pinned: [...pinned], recent };
}

const LOAD_RETRY_BASE_MS = 1_000;
const LOAD_RETRY_MAX_MS = 30_000;
const LOAD_RETRY_MAX_ATTEMPTS = 6;

export function loadQuickAccess(): Promise<QuickAccessState> {
  if (loaded) return Promise.resolve(current);
  if (loading) return loading;
  // Backoff gate: repeated mounts/updates during an outage must not storm
  // the preference channel. The scheduled retry (or a later call after the
  // gate) performs the next attempt.
  if (Date.now() < nextRetryAt) return Promise.resolve(current);
  const edits = queued;
  const read = async () => {
    const [raw, policy] = await Promise.all([engineClient.prefsGet(QUICK_ACCESS_PREF_KEY), engineClient.historyGet()]);
    if (edits !== queued) return;
    const saved = parseQuickAccess(raw);
    const early = edits.reduce((state, change) => change(state), emptyQuickAccess);
    const initial = mergeEdits(saved, emptyQuickAccess, early, policy);
    current = initial;
    queued = [];
    loaded = true;
    loadFailures = 0;
    nextRetryAt = 0;
    emit();
    if (edits.length || saved.recent.length !== initial.recent.length) {
      try {
        await engineClient.prefsSet(QUICK_ACCESS_PREF_KEY, initial);
        setSaveFailed(false);
      } catch {
        // Data was read fine; only the write-back failed. Stay loaded and
        // writable, but tell the user the change may not persist.
        setSaveFailed(true);
      }
    }
  };
  // Hold the same lock through any edits queued during the first read.
  const pending = navigator.locks ? exclusive(read) : read();
  if (!navigator.locks) localWrites = pending.catch(() => {});
  loading = pending.catch(() => {
    if (edits !== queued) return;
    // Keep queued edits for the retry merge; show them optimistically.
    current = edits.reduce((state, change) => change(state), emptyQuickAccess);
    loadFailures += 1;
    const delay = Math.min(LOAD_RETRY_MAX_MS, LOAD_RETRY_BASE_MS * 2 ** (loadFailures - 1));
    nextRetryAt = Date.now() + delay;
    emit();
    if (loadFailures <= LOAD_RETRY_MAX_ATTEMPTS && retryTimer === undefined) {
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void loadQuickAccess();
      }, delay);
    }
  }).then(() => {
    loading = undefined;
    return current;
  });
  return loading;
}

export function updateQuickAccess(change: QuickAccessChange): void {
  if (!loaded) {
    queued.push(change);
    void loadQuickAccess();
    return;
  }
  const before = current;
  const next = change(before);
  if (next === before) return;
  current = next;
  emit();
  void exclusive(async () => {
    const [raw, policy] = await Promise.all([engineClient.prefsGet(QUICK_ACCESS_PREF_KEY), engineClient.historyGet()]);
    // In-memory hosts have no saved value to re-read. Their last local state
    // is the only baseline until a preference store becomes available.
    const saved = raw === null && !isTauriRuntime() ? before : parseQuickAccess(raw);
    const merged = mergeEdits(saved, before, next, policy);
    await engineClient.prefsSet(QUICK_ACCESS_PREF_KEY, merged);
    setSaveFailed(false);
    // A subsequent optimistic edit owns the UI until its own write finishes.
    if (current !== next) return;
    current = merged;
    emit();
  }).catch(() => {
    // Keep the optimistic edit visible, but never pretend it persisted.
    setSaveFailed(true);
  });
}

/** Test hook: reset module state without touching preferences. */
export function resetQuickAccessForTest(
  state: QuickAccessState = emptyQuickAccess,
  options: { loaded?: boolean } = {},
): void {
  loading = undefined;
  queued = [];
  saveFailed = false;
  loadFailures = 0;
  nextRetryAt = 0;
  if (retryTimer !== undefined) clearTimeout(retryTimer);
  retryTimer = undefined;
  current = state;
  loaded = options.loaded ?? true;
  emit();
}
