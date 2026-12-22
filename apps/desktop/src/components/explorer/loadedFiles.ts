/**
 * Loaded-directory file registry for unified find (EXP-10). Each directory
 * view publishes the items it has already pulled from the engine snapshot
 * (bounded windows only — never a whole 100k directory, never a disk scan
 * triggered by typing in Ctrl+K). Entries are canonical directory URIs plus
 * position keys (child names); no bare OS path ever enters this registry.
 * The palette filters entries to still-open directory tabs, so a closed
 * tab's files disappear without an explicit unregister on unmount (the
 * view unmounts on every tab switch while its scene stays cached).
 */

export interface LoadedFileEntry {
  viewId: string;
  dirUri: string;
  name: string;
  kind: 'directory' | 'file';
}

/** Per-view cap: windows already pulled, not the whole directory. */
export const LOADED_FILES_PER_VIEW_MAX = 2_000;
/** Whole-registry cap across views; oldest views drop first. */
export const LOADED_FILES_TOTAL_MAX = 10_000;

const byView = new Map<string, { dirUri: string; entries: Map<string, LoadedFileEntry> }>();
const listeners = new Set<() => void>();
let snapshot: LoadedFileEntry[] | undefined;
let total = 0;

function publish(): void {
  // Materialize only when an open palette asks for the snapshot.
  snapshot = undefined;
  for (const listener of listeners) listener();
}

export function registerLoadedFiles(
  viewId: string,
  dirUri: string,
  items: readonly { name: string; kind: string }[],
): void {
  const previous = byView.get(viewId);
  const entries = previous?.dirUri === dirUri ? previous.entries : new Map<string, LoadedFileEntry>();
  total -= previous?.entries.size ?? 0;
  byView.delete(viewId);
  for (const item of items) {
    entries.delete(item.name);
    entries.set(item.name, {
      viewId,
      dirUri,
      name: item.name,
      kind: item.kind === 'directory' || item.kind === 'volume' ? 'directory' : 'file',
    });
  }
  // Evict in one pass; restarting a Map iterator for each row repeatedly
  // scans the tombstones left by earlier windows.
  for (const name of entries.keys()) {
    if (entries.size <= LOADED_FILES_PER_VIEW_MAX) break;
    entries.delete(name);
  }
  if (entries.size) byView.set(viewId, { dirUri, entries });
  total += entries.size;
  while (total > LOADED_FILES_TOTAL_MAX && byView.size > 1) {
    const oldest = byView.keys().next().value as string;
    total -= byView.get(oldest)!.entries.size;
    byView.delete(oldest);
  }
  publish();
}

export function clearLoadedFiles(viewId?: string): void {
  if (viewId === undefined) {
    byView.clear();
    total = 0;
  } else {
    const view = byView.get(viewId);
    if (!view) return;
    total -= view.entries.size;
    byView.delete(viewId);
  }
  publish();
}

export function getLoadedFiles(): LoadedFileEntry[] {
  return snapshot ??= [...byView.values()].flatMap(view => [...view.entries.values()]);
}

export function subscribeLoadedFiles(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
