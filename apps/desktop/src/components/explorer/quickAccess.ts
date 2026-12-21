import { engineClient } from '../../services/engineClient';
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
let writable = true;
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

export function subscribeQuickAccess(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function persist(): void {
  if (!writable) return; // A failed read must never replace saved pins with a partial list.
  void engineClient.prefsSet(QUICK_ACCESS_PREF_KEY, current).catch(() => {});
}

export function loadQuickAccess(): Promise<QuickAccessState> {
  if (loaded) return Promise.resolve(current);
  if (loading) return loading;
  // A directory can be opened and pinned before the first preference read finishes.
  // Replay edits on the saved data before publishing, never on an empty placeholder.
  const edits = queued;
  loading = engineClient.prefsGet(QUICK_ACCESS_PREF_KEY).catch(() => {
    if (edits === queued) writable = false;
    return null;
  }).then(raw => {
    if (edits !== queued) return current;
    const saved = parseQuickAccess(raw);
    current = edits.reduce((state, change) => change(state), saved);
    queued = [];
    loaded = true;
    loading = undefined;
    if (current !== saved) persist();
    emit();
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
  const next = change(current);
  if (next === current) return;
  current = next;
  emit();
  persist();
}

/** Test hook: reset module state without touching preferences. */
export function resetQuickAccessForTest(state: QuickAccessState = emptyQuickAccess): void {
  loading = undefined;
  queued = [];
  writable = true;
  current = state;
  loaded = true;
  emit();
}
