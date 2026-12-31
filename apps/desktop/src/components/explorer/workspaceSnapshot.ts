import { getEditorSessionCache } from '../../services/editorSessionCache';
import { focusedView, normalizedViewOrder, type AppState } from '../../store/appStore';
import type { WorkspaceSessionState } from '../../types/core';
import { resolveViewCapabilities } from '../../viewers/viewRegistry';

/** A pristine window cannot clear another window's contribution. */
export function shouldSubmitWorkspaceSnapshot(snapshot: WorkspaceSessionState, hadTabs: boolean): boolean {
  return hadTabs || snapshot.open_uris.length > 0 || !!snapshot.directory_tabs?.length;
}

/** Only the editor owns the draft body. Its recovery ID is stable across restarts. */
export function workspaceSnapshot(state: AppState): WorkspaceSessionState {
  const focus = focusedView(state);
  const pinned = new Set(state.pinnedDocIds);
  const docs = new Map(state.tabs.map(tab => [tab.doc_id, tab]));
  const dirs = new Map(state.directoryTabs.map(tab => [tab.viewId, tab]));
  const snapshot: WorkspaceSessionState = { open_uris: [], active_uri: null };
  let index = 0;
  for (const ref of normalizedViewOrder(state)) {
    if (ref.kind === 'directory') {
      const dir = dirs.get(ref.viewId)!;
      (snapshot.directory_tabs ??= []).push({ uri: dir.uri, index: index++, pinned: !!dir.pinned });
      if (focus?.kind === 'directory' && focus.viewId === dir.viewId) snapshot.active_uri = dir.uri;
      continue;
    }
    const tab = docs.get(ref.docId)!;
    if (tab.viewer_kind === 'editor_draft' && tab.uri.startsWith('draft://')) {
      const entry = getEditorSessionCache(tab.uri.slice('draft://'.length));
      if (tab.preview || !entry?.dirty || entry.uri || entry.docId !== tab.doc_id) continue;
    } else if (!resolveViewCapabilities(tab).persistInSession) continue;
    snapshot.open_uris.push(tab.uri);
    index++;
    if (focus?.kind === 'document' && focus.docId === tab.doc_id) snapshot.active_uri = tab.uri;
    if (pinned.has(tab.doc_id)) (snapshot.pinned_uris ??= []).push(tab.uri);
  }
  return snapshot;
}
