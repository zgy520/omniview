import { formatResourceUriLocation } from './resourceUri';

export const HOME_FAVORITES_PREF_KEY = 'home.favorites';
export const MAX_HOME_FAVORITES = 50;

export interface HomeFavoriteEntry {
  uri: string;
  displayName: string;
  ext: string;
  pinned: boolean;
  addedAt: number;
}

/**
 * Sorts pinned favorites ahead of unpinned favorites, and most recently added
 * entries first within each group.
 */
export function sortHomeFavorites(items: HomeFavoriteEntry[]): HomeFavoriteEntry[] {
  return [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.addedAt !== b.addedAt) return b.addedAt - a.addedAt;
    return a.displayName.localeCompare(b.displayName);
  });
}

function inferExtFromName(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase().slice(0, 16);
}

function favoriteDisplayName(uri: string, title?: string): string {
  const leaf = (name: string) => name.split(/[\\/]/).pop()?.trim() ?? '';
  return (leaf(title ?? '') || leaf(formatResourceUriLocation(uri).fileName)).slice(0, 260);
}

/**
 * Defensively parses persisted `home.favorites` preferences. Rejects bare OS
 * paths and malformed records so corrupt storage safely falls back to `[]`.
 */
export function parseHomeFavorites(raw: unknown): HomeFavoriteEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: HomeFavoriteEntry[] = [];
  for (const candidate of raw) {
    if (!candidate || typeof candidate !== 'object') continue;
    const item = candidate as Partial<HomeFavoriteEntry>;
    if (typeof item.uri !== 'string' || !item.uri.includes('://')) continue;
    if (seen.has(item.uri)) continue;
    seen.add(item.uri);
    const displayName = favoriteDisplayName(
      item.uri, typeof item.displayName === 'string' ? item.displayName : undefined,
    );
    const ext =
      typeof item.ext === 'string' && item.ext.trim()
        ? item.ext.trim().toLowerCase().slice(0, 16)
        : inferExtFromName(displayName);
    out.push({
      uri: item.uri,
      displayName,
      ext,
      pinned: item.pinned === true,
      addedAt:
        typeof item.addedAt === 'number' && Number.isFinite(item.addedAt) && item.addedAt > 0
          ? item.addedAt
          : 0,
    });
    if (out.length >= MAX_HOME_FAVORITES) break;
  }
  return sortHomeFavorites(out);
}

export function toggleHomeFavorite(
  current: HomeFavoriteEntry[],
  input: { uri: string; displayName?: string; ext?: string },
  now = Date.now(),
): HomeFavoriteEntry[] {
  if (!input.uri.includes('://')) return current;
  if (current.some((f) => f.uri === input.uri)) {
    return current.filter((f) => f.uri !== input.uri);
  }
  const displayName = favoriteDisplayName(input.uri, input.displayName);
  const ext = input.ext?.trim()
    ? input.ext.trim().toLowerCase().slice(0, 16)
    : inferExtFromName(displayName);
  const next: HomeFavoriteEntry[] = [
    { uri: input.uri, displayName, ext, pinned: false, addedAt: now },
    ...current,
  ];
  const sorted = sortHomeFavorites(next);
  if (sorted.length <= MAX_HOME_FAVORITES) return sorted;
  // Preserve pinned favorites first when capping at MAX_HOME_FAVORITES.
  return sorted.slice(0, MAX_HOME_FAVORITES);
}

export function toggleHomeFavoritePinned(
  current: HomeFavoriteEntry[],
  uri: string,
): HomeFavoriteEntry[] {
  if (!current.some((f) => f.uri === uri)) return current;
  return sortHomeFavorites(
    current.map((f) => (f.uri === uri ? { ...f, pinned: !f.pinned } : f)),
  );
}

export function removeHomeFavorite(
  current: HomeFavoriteEntry[],
  uri: string,
): HomeFavoriteEntry[] {
  if (!current.some((f) => f.uri === uri)) return current;
  return current.filter((f) => f.uri !== uri);
}

export type FavoriteChange =
  | { kind: 'add'; uri: string; displayName?: string; ext?: string }
  | { kind: 'remove'; uri: string }
  | { kind: 'pin'; uri: string; pinned: boolean };

interface FavoritePreferences {
  prefsGet(key: string): Promise<unknown>;
  prefsSet(key: string, value: HomeFavoriteEntry[]): Promise<void>;
}

let localQueue = Promise.resolve();

/** Serialize the entire read/modify/write across same-origin desktop windows. */
export async function syncHomeFavorites(
  prefs: FavoritePreferences,
  apply: (items: HomeFavoriteEntry[]) => void,
  change?: FavoriteChange,
): Promise<void> {
  const run = async () => {
    const current = parseHomeFavorites(await prefs.prefsGet(HOME_FAVORITES_PREF_KEY));
    let next = current;
    if (change) {
      // Apply the explicit action shown in the originating window. A stale
      // "add" must never toggle off an entry another window just added.
      const item = current.find((f) => f.uri === change.uri);
      if (change.kind === 'add' && !item) next = toggleHomeFavorite(current, change);
      if (change.kind === 'remove') next = removeHomeFavorite(current, change.uri);
      if (change.kind === 'pin' && item && item.pinned !== change.pinned) {
        next = toggleHomeFavoritePinned(current, change.uri);
      }
      if (next !== current) await prefs.prefsSet(HOME_FAVORITES_PREF_KEY, next);
    }
    apply(next);
  };
  if (navigator.locks) {
    await navigator.locks.request(HOME_FAVORITES_PREF_KEY, run);
    return;
  }
  // Hosts without Web Locks can still serialize requests within this window.
  const pending = localQueue.then(run);
  localQueue = pending.catch(() => {});
  return pending;
}
