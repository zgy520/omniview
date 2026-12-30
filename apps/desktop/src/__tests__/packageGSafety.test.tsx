import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorSessionSnapshot } from '../generated/core';
import { reloadTabDocument, type DocTabMutationsContext } from '../hooks/documentOpen/docTabMutations';
import { editorClient } from '../services/editorClient';
import { engineClient } from '../services/engineClient';
import {
  registerCanvasOsDropHandler,
  tryDispatchCanvasOsDrop,
} from '../services/notesBridge';
import { useAppStore } from '../store/appStore';
import {
  registerDirtyGuard,
  resetDirtyGuardRegistryForTests,
  setDirtyPromptResolver,
} from '../utils/dirtyGuardRegistry';
import { createCanvasViewTab, createEditorDraftTab } from '../viewers/viewRegistry';

function makeSnap(overrides: Partial<EditorSessionSnapshot> = {}): EditorSessionSnapshot {
  return {
    draft_id: 'draft-1',
    uri: 'file:///D:/work/note.md',
    title: 'note.md',
    content: 'disk v1',
    encoding: 'utf8',
    line_ending: 'lf',
    mixed_line_endings: false,
    baseline: null,
    initial_line: 1,
    size_bytes: 7,
    ...overrides,
  };
}

function makeCtx(
  overrides: Partial<DocTabMutationsContext> = {},
): DocTabMutationsContext {
  return {
    reloadingDocIdsRef: { current: new Set<number>() },
    replaceTabSeqRef: { current: new Map<number, number>() },
    history: {
      capture: vi.fn(async () => ({
        record_recent_files: true,
        restore_session: true,
        workspace_seq: 1,
        recent_epoch: 1,
        restore_epoch: 1,
      })),
    },
    suppressLateEdit: vi.fn(),
    refreshRecentFiles: vi.fn(async () => {}),
    wakeTabIfHibernated: vi.fn(async () => {}),
    showShellToast: vi.fn(),
    closeContextMenu: vi.fn(),
    t: (k) => k,
    openTab: useAppStore.getState().openTab,
    replaceTab: useAppStore.getState().replaceTab,
    selectTab: useAppStore.getState().selectTab,
    swapSplitPanes: useAppStore.getState().swapSplitPanes,
    exitSplit: useAppStore.getState().exitSplit,
    setTrayHibernated: useAppStore.getState().setTrayHibernated,
    clearShellErrorsForUri: useAppStore.getState().clearShellErrorsForUri,
    setLastError: vi.fn(),
    ...overrides,
  };
}

describe('Package G data safety & OS drop routing', () => {
  beforeEach(() => {
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      secondaryDocId: null,
      directoryTabs: [],
      activeDirectoryViewId: null,
      secondaryDirectoryViewId: null,
      viewBindings: {},
      pinnedDocIds: [],
      hibernatedDocIds: [],
      viewerStates: {},
    });
    resetDirtyGuardRegistryForTests();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    resetDirtyGuardRegistryForTests();
    setDirtyPromptResolver(null);
  });

  it('never calls engine docOpen when reloading editor_draft or canvas_page tabs', async () => {
    const docOpenSpy = vi.spyOn(engineClient, 'docOpen');
    const draftTab = createEditorDraftTab(makeSnap({ uri: null, draft_id: 'unsaved-1' }));
    const canvasTab = createCanvasViewTab({ pageId: 'pg-1', title: 'Page 1' });
    useAppStore.getState().openTab(draftTab, { activate: true, allowDuplicate: true });
    useAppStore.getState().openTab(canvasTab, { activate: true, allowDuplicate: true });

    const ctx = makeCtx();
    expect(await reloadTabDocument(ctx, draftTab.doc_id)).toBe(false);
    expect(await reloadTabDocument(ctx, canvasTab.doc_id)).toBe(false);
    expect(docOpenSpy).not.toHaveBeenCalled();
  });

  it('prompts before reloading a dirty edit-mode tab and reloads cleanly on discard', async () => {
    const docOpenSpy = vi.spyOn(engineClient, 'docOpen');
    const editorOpenSpy = vi
      .spyOn(editorClient, 'openFile')
      .mockResolvedValue(makeSnap({ draft_id: 'draft-2', content: 'disk v2' }));

    const fileTab = {
      doc_id: 7,
      file_id: 'f-7',
      uri: 'file:///D:/work/note.md',
      viewer_kind: 'text',
      capabilities: {
        read: true,
        search: true,
        outline: false,
        text_extract: true,
        edit: false,
        export: false,
      },
      metadata: { title: 'note.md', mime_or_ext: 'md', size_bytes: 7 },
      fast_fingerprint: 'fp',
      canonical_key: null,
      identity_verified: true,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 1,
    };
    useAppStore.getState().openTab(fileTab, { activate: true });
    const viewId = useAppStore.getState().viewBindings[7]!.viewId;
    let dirty = true;
    registerDirtyGuard({
      viewId,
      isDirty: () => dirty,
      getTitle: () => 'note.md',
      save: async () => {
        dirty = false;
        return true;
      },
      discard: async () => {
        dirty = false;
      },
    });

    const onReloadedEditSession = vi.fn();
    const editingSessionsRef = { current: { 7: makeSnap() } };
    const ctx = makeCtx({ editingSessionsRef, onReloadedEditSession });

    // User cancels -> no reload, dirty preserved.
    setDirtyPromptResolver(async () => 'cancel');
    expect(await reloadTabDocument(ctx, 7)).toBe(false);
    expect(dirty).toBe(true);
    expect(editorOpenSpy).not.toHaveBeenCalled();
    expect(docOpenSpy).not.toHaveBeenCalled();

    // User discards -> stays in edit mode with fresh editor snapshot, no engine docOpen.
    setDirtyPromptResolver(async () => 'discard');
    expect(await reloadTabDocument(ctx, 7)).toBe(true);
    expect(dirty).toBe(false);
    expect(editorOpenSpy).toHaveBeenCalledTimes(1);
    expect(onReloadedEditSession).toHaveBeenCalledWith(
      7,
      'draft-1',
      expect.objectContaining({ draft_id: 'draft-2', content: 'disk v2' }),
    );
    expect(docOpenSpy).not.toHaveBeenCalled();
  });

  it('routes OS file drops to Canvas only when cursor hits Canvas stage', () => {
    const handled = vi.fn();
    const dispose = registerCanvasOsDropHandler({
      containsPoint: (x, y) => x >= 100 && x <= 500 && y >= 50 && y <= 400,
      handleDrop: handled,
    });
    try {
      expect(tryDispatchCanvasOsDrop(['file:///D:/a.png'], 20, 20)).toBe(false);
      expect(handled).not.toHaveBeenCalled();

      expect(tryDispatchCanvasOsDrop(['file:///D:/a.png'], 250, 200)).toBe(true);
      expect(handled).toHaveBeenCalledWith(['file:///D:/a.png'], 250, 200);
    } finally {
      dispose();
    }
    expect(tryDispatchCanvasOsDrop(['file:///D:/a.png'], 250, 200)).toBe(false);
  });
});
