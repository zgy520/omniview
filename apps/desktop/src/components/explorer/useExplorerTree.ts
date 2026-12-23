import { useCallback, useEffect, useRef, useState } from 'react';
import { explorerClient } from '../../services/explorerClient';
import { isAncestorDirectoryUri, logicalChildUri, parentDirectoryUri, sameDirectoryUri } from './directoryUri';

export interface ChildDirectory {
  name: string;
  uri: string;
}

export interface ExplorerTreeState {
  expanded: ReadonlySet<string>;
  children: ReadonlyMap<string, ChildDirectory[]>;
}

/** Folders between a tree root and `uri`, the root first and `uri` itself left out. */
export function treePath(roots: readonly string[], uri: string): string[] {
  // Already listed as a place of its own: opening a drive as well only adds noise.
  if (roots.some((candidate) => sameDirectoryUri(candidate, uri))) return [];
  const root = roots
    .filter((candidate) => isAncestorDirectoryUri(candidate, uri))
    .sort((a, b) => b.length - a.length)[0];
  if (!root) return [];
  const path: string[] = [];
  let current = parentDirectoryUri(uri);
  while (current && !sameDirectoryUri(current, root)) {
    path.unshift(current);
    current = parentDirectoryUri(current);
  }
  return current ? [root, ...path] : [];
}

/** The sidebar tree. It opens down to the current folder on every navigation, and
 *  stays as the user left it otherwise (EXP-36). */
export function useExplorerTree(options: {
  viewId: string;
  locale: string;
  uri: string;
  roots: readonly string[];
  /** False while the folder itself is loading: it reads the disk first. */
  ready: boolean;
  initial?: ExplorerTreeState;
}) {
  const { viewId, locale, uri, roots, ready, initial } = options;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => initial?.expanded ?? new Set());
  const [children, setChildren] = useState<ReadonlyMap<string, ChildDirectory[]>>(() => initial?.children ?? new Map());
  const childrenRef = useRef(children);
  childrenRef.current = children;
  const sequence = useRef(0);

  /** Bounded child-directory listing for tree/siblings/completion. Uses a
   *  throwaway snapshot identity so it never replaces the view snapshot;
   *  child URIs are constructed from the canonical parent URI + encoded
   *  name (logical parent semantics), never from a bare OS path. */
  const fetchChildDirs = useCallback(async (parentUri: string): Promise<ChildDirectory[]> => {
    const seq = ++sequence.current;
    const { meta } = await explorerClient.snapshotOpen({
      uri: parentUri, viewId: `tree-${viewId}-${seq}`, generation: seq, locale, foldersOnly: true,
    });
    try {
      const window = await explorerClient.snapshotWindow(meta.snapshot_id, 0, 2000, { filterKind: 'folders' });
      const dirs: ChildDirectory[] = [];
      for (const item of window.items) {
        if (item.uri) dirs.push({ name: item.name, uri: item.uri });
        else if (parentUri.startsWith('disk://')) {
          const resolved = await explorerClient.snapshotResolve(meta.snapshot_id, item.name).catch(() => null);
          if (resolved?.item?.uri) dirs.push({ name: item.name, uri: resolved.item.uri });
        } else dirs.push({ name: item.name, uri: logicalChildUri(parentUri, item.name) });
      }
      return dirs;
    } finally {
      void explorerClient.snapshotClose(meta.snapshot_id).catch(() => {});
    }
  }, [locale, viewId]);

  const loadNode = useCallback(async (nodeUri: string) => {
    if (childrenRef.current.has(nodeUri)) return;
    const dirs = await fetchChildDirs(nodeUri).catch(() => []);
    setChildren((previous) => new Map(previous).set(nodeUri, dirs));
  }, [fetchChildDirs]);

  const toggleTreeNode = useCallback((nodeUri: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (!next.delete(nodeUri)) next.add(nodeUri);
      return next;
    });
    void loadNode(nodeUri);
  }, [loadNode]);

  const revealed = useRef(initial ? uri : null);
  const rootKey = roots.join('\n');
  useEffect(() => {
    if (!ready || revealed.current === uri) return;
    const path = treePath(rootKey.split('\n'), uri);
    if (path.length === 0) return;
    revealed.current = uri;
    setExpanded((previous) => new Set([...previous, ...path]));
    void (async () => {
      for (const node of path) {
        if (revealed.current !== uri) return; // The user has moved on.
        await loadNode(node);
      }
    })();
  }, [ready, uri, rootKey, loadNode]);

  return { expanded, children, fetchChildDirs, toggleTreeNode };
}
