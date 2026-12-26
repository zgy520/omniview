import type {
  ExplorerFilterKind,
  ExplorerSnapshotMeta,
  ExplorerSortKey,
} from '../../generated/core';
import type { ExplorerDensity } from './ExplorerView';
import type { NavHistory } from './navHistory';
import type { SelectionModel } from './selection';
import type { ExplorerTreeState } from './useExplorerTree';

/**
 * Single-directory session cache (EXP-06a, design §4.2). Switching away
 * keeps the engine snapshot and the view scene (sort/filter/selection/
 * viewport/focus) so switching back restores without a rescan — but only
 * under the authorization tier the cache was taken in:
 *
 * - ordinary local directory, same authorization generation: restore
 *   immediately, revalidate asynchronously; failure withdraws at once.
 * - authorization generation changed, or a source that needs proof
 *   (network/authenticated/unknown): skeleton only (no names, no
 *   counts) until revalidation passes.
 * - in-app signals (clear history, privacy switch on): withdraw
 *   immediately, no skeleton wait.
 * - external changes (volume removal, ACL revocation) have no signal:
 *   discovered by revalidation on switch-back/focus/refresh.
 * - privacy mode: cache lives only while visible; switching away clears.
 * - revalidation timeout (1s from the request): hide the stale names.
 */

export type ExplorerSourceTier = 'local' | 'other';

export interface AuthorizationState {
  /** Combined generation: history epoch + volume generation. */
  generation: string;
  recentEpoch: number;
  volumeGeneration: number;
  /** Unified privacy switch (existing record-recent setting off). */
  privacy: boolean;
  /** Known in-app withdrawal signal, when one fired. */
  signal?: 'clear_history' | 'privacy_on' | null;
}

export interface CachedExplorerSession {
  viewId: string;
  uri: string;
  snapshotId: number;
  meta: ExplorerSnapshotMeta;
  sortKey: ExplorerSortKey;
  sortDesc: boolean;
  filterQuery: string;
  filterKind: ExplorerFilterKind;
  showHidden?: boolean;
  density: ExplorerDensity;
  focusKey: string | null;
  focusIndex: number;
  selection: SelectionModel;
  scrollTop: number;
  gridScrollTop?: number;
  viewMode?: 'list' | 'columns' | 'grid';
  focusZone: 'list' | 'filter';
  tier: ExplorerSourceTier;
  authorization: AuthorizationState;
  savedAt: number;
  /** EXP-15 pinned preview record: reopen by position key on return;
   *  generation mismatch returns to first screen with a notice. */
  pinnedPreview?: { name: string; generation: string } | null;
  /** EXP-17: returning retains the recursive-search query. */
  recursiveSearch?: boolean;
}

export type RestoreDecision =
  | 'restore_recheck_async'
  | 'skeleton_recheck'
  | 'drop';

/** Ordinary local directories are the only restore-first tier. */
export function sourceTier(uri: string): ExplorerSourceTier {
  // file:// with a local host (empty/localhost/drive) is ordinary local;
  // UNC/network hosts and other schemes need proof first.
  const match = /^file:\/\/([^/]*)\//i.exec(uri);
  if (!match) return 'other';
  const host = match[1].toLowerCase();
  return host === '' || host === 'localhost' ? 'local' : 'other';
}

export function decideRestore(
  cached: CachedExplorerSession,
  current: AuthorizationState,
): RestoreDecision {
  if (current.signal === 'clear_history' || current.signal === 'privacy_on') {
    return 'drop';
  }
  if (current.privacy) return 'drop';
  // Clear-history is an in-app signal: withdraw immediately.
  if (cached.authorization.recentEpoch !== current.recentEpoch) return 'drop';
  if (cached.tier !== 'local') return 'skeleton_recheck';
  if (cached.authorization.generation !== current.generation) {
    return 'skeleton_recheck';
  }
  return 'restore_recheck_async';
}

/** EXP-06 multi-directory cache: at most 16 scenes and the shared
 *  48 MiB snapshot budget (design §4.2); LRU eviction closes the
 *  evicted engine snapshot but the light visit state is the caller's
 *  history, so back-navigation still works after eviction. */
export const MAX_CACHED_SESSIONS = 16;
export const MAX_CACHED_BYTES = 48 * 1024 * 1024;
const sessions = new Map<string, CachedExplorerSession>();

/** One lightweight record per open folder tab. It outlives individual
 * directory snapshots, but not a close or a history/privacy invalidation. */
export interface ExplorerTabScene {
  history: NavHistory;
  sidebarOpen: boolean;
  sidebarMode?: 'focus' | 'tree';
  workRoot?: string | null;
  sidebarWidth: number;
  sidebarUserToggled: boolean;
  previewHidden: boolean;
  previewWidthPct: number;
  zoom: number;
  collapsedSections: ReadonlySet<string>;
  tree: ExplorerTreeState;
}

const tabScenes = new Map<string, { scene?: ExplorerTabScene }>();

export function peekTabScene(viewId: string): ExplorerTabScene | undefined {
  return tabScenes.get(viewId)?.scene;
}

/** A close can precede React's unmount cleanup. Deleting this identity
 * invalidates the last writer so it cannot resurrect the closed tab. */
export function beginExplorerVisit(viewId: string) {
  const record = tabScenes.get(viewId) ?? {};
  tabScenes.set(viewId, record);
  return {
    isCurrent: () => tabScenes.get(viewId) === record,
    remember(scene: ExplorerTabScene) { record.scene = scene; },
  };
}

function cacheKey(viewId: string, uri: string): string {
  return `${viewId}\n${uri}`;
}

export function saveExplorerSession(
  session: CachedExplorerSession,
  onEvict: (evicted: CachedExplorerSession) => void,
): void {
  const key = cacheKey(session.viewId, session.uri);
  sessions.delete(key);
  sessions.set(key, session);
  const totalBytes = () =>
    [...sessions.values()].reduce((sum, s) => sum + s.meta.bytes_estimate, 0);
  while (sessions.size > MAX_CACHED_SESSIONS || totalBytes() > MAX_CACHED_BYTES) {
    const oldest = sessions.entries().next().value as
      | [string, CachedExplorerSession]
      | undefined;
    if (!oldest) break;
    sessions.delete(oldest[0]);
    onEvict(oldest[1]);
  }
}

export function takeExplorerSession(
  viewId: string,
  uri: string,
): CachedExplorerSession | null {
  const key = cacheKey(viewId, uri);
  const session = sessions.get(key) ?? null;
  if (session) sessions.delete(key);
  return session;
}

export function peekExplorerSession(
  viewId: string,
  uri: string,
): CachedExplorerSession | null {
  return sessions.get(cacheKey(viewId, uri)) ?? null;
}

/** Drops every cached session of a view (tab closed / privacy on). */
export function clearExplorerSessions(
  viewId: string | null,
  onEvict: (evicted: CachedExplorerSession) => void,
): void {
  if (viewId === null) tabScenes.clear();
  else tabScenes.delete(viewId);
  for (const [key, session] of [...sessions.entries()]) {
    if (viewId === null || session.viewId === viewId) {
      sessions.delete(key);
      onEvict(session);
    }
  }
}

export function cachedSessionCount(): number {
  return sessions.size;
}

export function cachedSessionBytes(): number {
  return [...sessions.values()].reduce((sum, s) => sum + s.meta.bytes_estimate, 0);
}
