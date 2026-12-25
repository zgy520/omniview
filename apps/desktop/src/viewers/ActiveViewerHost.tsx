import { memo, useEffect, useMemo } from 'react';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/core';
import { recordViewerFirstFrame, recordViewerMount } from '../utils/perfTrace';
import type { RegisteredViewerComponent, ViewerHostProps } from './registry';

interface ActiveViewerHostProps {
  viewer: RegisteredViewerComponent;
  /**
   * The active tab as the shell sees it. Its saved reading state may lag behind the store: the
   * shell ignores those fields (see sameShellTabs).
   */
  tab: DocOpenResponse;
  onOpenUri: NonNullable<ViewerHostProps['onOpenUri']>;
  onRevealUri: NonNullable<ViewerHostProps['onRevealUri']>;
  onReplaceTabUri: NonNullable<ViewerHostProps['onReplaceTabUri']>;
  onReloadTab: NonNullable<ViewerHostProps['onReloadTab']>;
  onCloseTab: NonNullable<ViewerHostProps['onCloseTab']>;
  onOpenWithDefaultApp: NonNullable<ViewerHostProps['onOpenWithDefaultApp']>;
  onRequestEdit?: ViewerHostProps['onRequestEdit'];
}

/**
 * The active viewer, kept out of the shell's re-renders (menus, toasts, the open time in the
 * status bar): it re-renders only when its tab becomes a different document to show.
 *
 * Mount it with `key={tab.doc_id}`. The viewer gets the tab object from the store when it
 * mounts, so it reads the latest saved reading state; later saves (which rewrite the tab) are
 * not passed on. Viewers read `view_state`, `last_anchor` and `zoom_scale` only when they mount
 * or switch documents, which this relies on.
 */
export const ActiveViewerHost = memo(function ActiveViewerHost({
  viewer: Viewer,
  tab,
  onOpenUri,
  onRevealUri,
  onReplaceTabUri,
  onReloadTab,
  onCloseTab,
  onOpenWithDefaultApp,
  onRequestEdit,
}: ActiveViewerHostProps) {
  const { doc_id: docId, uri, viewer_kind: viewerKind, metadata } = tab;
  useEffect(() => {
    recordViewerMount(docId, viewerKind);
    const rafId = window.requestAnimationFrame(() => {
      recordViewerFirstFrame(docId);
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [docId, viewerKind]);

  const viewerTab = useMemo(
    () => useAppStore.getState().tabs.find((t) => t.doc_id === docId) ?? tab,
    // Only a different document to show; `tab` itself changes with the open time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [docId, uri, viewerKind, metadata],
  );
  // The same element while nothing the viewer needs changed: React then skips the viewer.
  return useMemo(
    () => (
      <Viewer
        tab={viewerTab}
        onOpenUri={onOpenUri}
        onRevealUri={onRevealUri}
        onReplaceTabUri={onReplaceTabUri}
        onReloadTab={onReloadTab}
        onCloseTab={onCloseTab}
        onOpenWithDefaultApp={onOpenWithDefaultApp}
        onRequestEdit={onRequestEdit}
      />
    ),
    [
      Viewer,
      viewerTab,
      onOpenUri,
      onRevealUri,
      onReplaceTabUri,
      onReloadTab,
      onCloseTab,
      onOpenWithDefaultApp,
      onRequestEdit,
    ],
  );
});
