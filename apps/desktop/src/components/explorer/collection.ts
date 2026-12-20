/**
 * Temporary collection (EXP-16, design §3.4): cross-directory references
 * held only in this window's memory. Removing/clearing changes only the
 * collection, never source files; closing the window releases it (no
 * persistence, no placeholder file_id — §4.4). Stale references stay
 * visible and can be retried or removed.
 */

export interface CollectionEntry {
  uri: string;
  name: string;
  dirUri: string;
  status: 'ok' | 'missing' | 'unknown';
}

export const COLLECTION_MAX = 500;

let entries: CollectionEntry[] = [];
const listeners = new Set<() => void>();

function publish(): void {
  entries = [...entries];
  for (const listener of listeners) listener();
}

export function getCollection(): CollectionEntry[] {
  return entries;
}

export function subscribeCollection(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Adds references, deduped by URI. Returns how many were added. */
export function addToCollection(
  items: readonly { uri: string; name: string; dirUri: string }[],
): number {
  let added = 0;
  for (const item of items) {
    if (entries.length >= COLLECTION_MAX) break;
    if (entries.some((entry) => entry.uri === item.uri)) continue;
    entries.push({ ...item, status: 'unknown' });
    added += 1;
  }
  if (added > 0) publish();
  return added;
}

export function removeFromCollection(uri: string): void {
  entries = entries.filter((entry) => entry.uri !== uri);
  publish();
}

export function clearCollection(): void {
  entries = [];
  publish();
}

export function setCollectionStatus(uri: string, status: CollectionEntry['status']): void {
  entries = entries.map((entry) => (entry.uri === uri ? { ...entry, status } : entry));
  publish();
}
