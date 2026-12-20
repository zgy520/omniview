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

const byView = new Map<string, LoadedFileEntry[]>();
const listeners = new Set<() => void>();
let snapshot: LoadedFileEntry[] = [];

function publish(): void {
  snapshot = [...byView.values()].flat();
  for (const listener of listeners) listener();
}

export function registerLoadedFiles(
  viewId: string,
  dirUri: string,
  items: readonly { name: string; kind: string }[],
): void {
  const entries: LoadedFileEntry[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.name) || entries.length >= LOADED_FILES_PER_VIEW_MAX) continue;
    seen.add(item.name);
    entries.push({
      viewId,
      dirUri,
      name: item.name,
      kind: item.kind === 'directory' || item.kind === 'volume' ? 'directory' : 'file',
    });
  }
  // Re-registering moves the view to the newest position for eviction.
  byView.delete(viewId);
  byView.set(viewId, entries);
  let total = [...byView.values()].reduce((sum, list) => sum + list.length, 0);
  while (total > LOADED_FILES_TOTAL_MAX && byView.size > 1) {
    const oldest = byView.keys().next().value as string;
    total -= byView.get(oldest)?.length ?? 0;
    byView.delete(oldest);
  }
  publish();
}

export function clearLoadedFiles(viewId?: string): void {
  if (viewId === undefined) byView.clear();
  else byView.delete(viewId);
  publish();
}

export function getLoadedFiles(): LoadedFileEntry[] {
  return snapshot;
}

export function subscribeLoadedFiles(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
