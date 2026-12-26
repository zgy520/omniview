import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExplorerItem } from '../../generated/core';
import { explorerClient } from '../../services/explorerClient';
import { nextEngineRequestId } from '../../services/transport';
import { isAncestorDirectoryUri, logicalChildUri, parentDirectoryUri, sameDirectoryUri } from './directoryUri';

export interface ChildDirectory {
  name: string;
  uri: string;
  stopDescent?: boolean;
}

export interface ExplorerTreeState {
  expanded: ReadonlySet<string>;
}

export interface ChildListing {
  items: ChildDirectory[];
  incomplete: boolean;
}

const MAX_TREE_READS = 2;

export function stopAutomaticDescent(item: ExplorerItem): boolean {
  const attrs = item.attrs;
  return item.is_link || attrs.reparse || attrs.cloud_placeholder || attrs.offline ||
    attrs.unknown || attrs.hidden || attrs.system;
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
  scope?: string | null;
  visible: boolean;
}) {
  const { viewId, locale, uri, roots, ready, initial, scope, visible } = options;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => initial?.expanded ?? new Set());
  // Retain only expansion intent across tab switches. Recheck names on return.
  const [children, setChildren] = useState(() => new Map<string, ChildListing | null>());
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const revealed = useRef(initial ? uri : null);
  const pending = useRef(new Map<string, number>());

  /** Bounded child-directory listing for tree/siblings/completion. Uses a
   *  throwaway snapshot identity so it never replaces the view snapshot;
   *  child URIs are constructed from the canonical parent URI + encoded
   *  name (logical parent semantics), never from a bare OS path. */
  const fetchChildDirs = useCallback(async (
    parentUri: string, requestId = nextEngineRequestId(),
    { limit = 2000, showHidden = true, maxExamined }: { limit?: number; showHidden?: boolean; maxExamined?: number } = {},
  ): Promise<ChildListing> => {
    const { meta } = await explorerClient.snapshotOpen({
      uri: parentUri, viewId: `tree-${viewId}-${requestId}`, generation: requestId, requestId, locale, foldersOnly: true, maxExamined,
    });
    try {
      const window = await explorerClient.snapshotWindow(meta.snapshot_id, 0, limit, { filterKind: 'folders', showHidden });
      const dirs: ChildDirectory[] = [];
      for (const item of window.items) {
        const stopDescent = stopAutomaticDescent(item);
        if (item.uri) dirs.push({ name: item.name, uri: item.uri, stopDescent });
        else if (parentUri.startsWith('disk://')) {
          const resolved = await explorerClient.snapshotResolve(meta.snapshot_id, item.name).catch(() => null);
          if (resolved?.item?.uri) dirs.push({ name: item.name, uri: resolved.item.uri, stopDescent });
        } else dirs.push({ name: item.name, uri: logicalChildUri(parentUri, item.name), stopDescent });
      }
      if (!dirs.length && (window.status !== 'complete' || window.items.length)) {
        throw new Error('tree_listing_incomplete');
      }
      return { items: dirs, incomplete: meta.skipped > 0 || window.status !== 'complete' || dirs.length < window.view_total };
    } finally {
      void explorerClient.snapshotClose(meta.snapshot_id).catch(() => {});
    }
  }, [locale, viewId]);

  const cancelNode = useCallback((node: string) => {
    const id = pending.current.get(node);
    if (id === undefined) return;
    pending.current.delete(node);
    void explorerClient.cancel(id).catch(() => {});
  }, []);
  const cancelAll = useCallback(() => {
    for (const node of pending.current.keys()) cancelNode(node);
  }, [cancelNode]);
  useEffect(() => cancelAll, [cancelAll]);

  const collapse = useCallback((root: string) => {
    const keep = (node: string) => node !== root && !isAncestorDirectoryUri(root, node);
    for (const node of pending.current.keys()) if (!keep(node)) cancelNode(node);
    setExpanded(previous => new Set([...previous].filter(keep)));
    setChildren(previous => new Map([...previous].filter(([node]) => keep(node))));
  }, [cancelNode]);

  const loadNode = useCallback(async (nodeUri: string) => {
    if (pending.current.has(nodeUri)) return;
    const id = nextEngineRequestId();
    pending.current.set(nodeUri, id);
    const dirs = await fetchChildDirs(nodeUri, id).catch(() => null);
    if (pending.current.get(nodeUri) !== id) return;
    pending.current.delete(nodeUri);
    // A deleted or unreadable subtree must not reappear from the tab cache.
    const present = new Set(dirs?.items.map(dir => dir.uri));
    for (const node of expandedRef.current) {
      if (parentDirectoryUri(node) === nodeUri && !present.has(node)) collapse(node);
    }
    setChildren(previous => new Map(previous).set(nodeUri, dirs));
  }, [fetchChildDirs, collapse]);

  const refreshTreeNode = useCallback((nodeUri: string) => {
    if (!expandedRef.current.has(nodeUri)) return;
    cancelNode(nodeUri);
    setChildren(previous => {
      const next = new Map(previous);
      next.delete(nodeUri);
      return next;
    });
  }, [cancelNode]);

  const toggleTreeNode = useCallback((nodeUri: string) => {
    if (expandedRef.current.has(nodeUri)) {
      collapse(nodeUri);
    } else {
      setExpanded(previous => new Set(previous).add(nodeUri));
    }
  }, [collapse]);

  const clearTree = useCallback(() => {
    cancelAll();
    revealed.current = null;
    setChildren(new Map());
    setExpanded(new Set());
  }, [cancelAll]);

  // Stop old tree requests when switching modes; retain only expansion intent.
  useEffect(() => {
    if (!visible) {
      cancelAll();
      revealed.current = null;
      setChildren(previous => previous.size ? new Map() : previous);
    }
  }, [visible, cancelAll]);

  const previousScope = useRef(scope);
  useEffect(() => {
    if (previousScope.current !== scope) revealed.current = null;
    previousScope.current = scope;
  }, [scope]);

  const rootKey = roots.join('\n');
  useEffect(() => {
    if (!visible || !ready || revealed.current === uri) return;
    const path = treePath(rootKey.split('\n'), uri);
    if (path.length === 0) return;
    revealed.current = uri;
    setExpanded((previous) => new Set([...previous, ...path]));
  }, [visible, ready, uri, rootKey]);

  // Restore interrupted expansions on remount. Wait for a parent, not for unrelated drives.
  useEffect(() => {
    if (!visible || !ready) return;
    for (const node of expanded) {
      if (pending.current.size >= MAX_TREE_READS) break;
      if (scope && !sameDirectoryUri(scope, node) && !isAncestorDirectoryUri(scope, node)) continue;
      if (children.has(node)) continue;
      const parent = parentDirectoryUri(node);
      if (node !== scope && parent && expanded.has(parent) && !children.get(parent)) continue;
      void loadNode(node);
    }
  }, [visible, ready, expanded, children, loadNode, scope]);

  return { expanded, children, fetchChildDirs, toggleTreeNode, refreshTreeNode, clearTree };
}
