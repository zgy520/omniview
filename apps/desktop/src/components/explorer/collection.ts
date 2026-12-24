import type { ExplorerItem } from '../../generated/core';
import { explorerClient } from '../../services/explorerClient';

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
  const additions: CollectionEntry[] = [];
  const seen = new Set(entries.map(entry => entry.uri));
  for (const item of items) {
    if (seen.size >= COLLECTION_MAX) break;
    if (seen.has(item.uri)) continue;
    seen.add(item.uri);
    additions.push({ ...item, status: 'unknown' });
  }
  if (additions.length) {
    entries = entries.concat(additions);
    publish();
  }
  return additions.length;
}

/** False when the limit kept some of `items` out. */
export function collectionHasAll(items: readonly { uri: string }[]): boolean {
  const held = new Set(entries.map(entry => entry.uri));
  return items.every(item => held.has(item.uri));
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
  if (!entries.some(entry => entry.uri === uri && entry.status !== status)) return;
  entries = entries.map((entry) => (entry.uri === uri ? { ...entry, status } : entry));
  publish();
}

const checks = new WeakMap<CollectionEntry, Promise<ExplorerItem | null>>();

/** Removing and re-adding a URI creates a different reference. */
export function verifyCollectionEntry(entry: CollectionEntry): Promise<ExplorerItem | null> {
  if (!entries.includes(entry)) return Promise.resolve(null);
  const pending = checks.get(entry);
  if (pending) return pending;
  const lookup = explorerClient.lookup(entry.dirUri, entry.name).catch(() => null).then(found => {
    if (!entries.includes(entry)) return null;
    const item = found?.found && found.item?.uri === entry.uri ? found.item : null;
    setCollectionStatus(entry.uri, item ? 'ok' : 'missing');
    return item;
  }).finally(() => checks.delete(entry));
  checks.set(entry, lookup);
  return lookup;
}
