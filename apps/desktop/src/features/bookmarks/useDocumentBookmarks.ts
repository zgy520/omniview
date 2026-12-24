import { useAppStore } from '../../store/appStore';
import type { DocOpenResponse } from '../../types/core';
import type { BookmarkOutcome } from '../../generated/core';
import { useViewerHostMode } from '../../viewers/ViewerHostModeContext';
import type { BookmarkCapability } from '../../viewers/bookmarkCapability';
import { useBookmarks } from './useBookmarks';

/** Bind a viewer-provided position adapter to the current workspace identity. */
export function useDocumentBookmarks(tab: DocOpenResponse, capability: BookmarkCapability | null,
  surface: string, onError: () => void, onCommit?: (result: BookmarkOutcome) => void) {
  const fileId = useAppStore(s => s.tabs.find(d => d.doc_id === tab.doc_id)?.file_id ?? tab.file_id);
  const verified = useAppStore(s => s.tabs.find(d => d.doc_id === tab.doc_id)?.identity_verified ?? tab.identity_verified);
  const viewId = useAppStore(s => s.viewBindings[tab.doc_id]?.viewId ?? `document:${tab.doc_id}`);
  const mode = useViewerHostMode();
  return useBookmarks({ docId: tab.doc_id, fileId, verified, viewId, surface, revision: 0,
    projection: () => tab.viewer_kind,
    persistent: !!capability && mode === 'formal' && !tab.preview && !fileId.startsWith('mem-') && !tab.uri.startsWith('memory:'),
  }, capability, () => {}, onError, onCommit);
}
