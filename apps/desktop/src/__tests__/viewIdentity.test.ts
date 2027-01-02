import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/core';
import {
  collectViewerCommandsByView,
  registerViewerCommandProvider,
} from '../utils/commandRegistry';
import { isCurrentViewBinding, resolveDocIdForView } from '../utils/viewIdentity';
import {
  getViewportFitControllerByView,
  registerViewportFitController,
} from '../utils/viewportFitRegistry';
import { registerZoomFitCapability, zoomFitCapability } from '../viewers/zoomFitCapability';

function makeDoc(docId: number, uri: string): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `file-${docId}`,
    uri,
    viewer_kind: 'text',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: true,
      edit: false,
      export: false,
    },
    metadata: {
      title: uri.split('/').pop() ?? 'doc.txt',
      mime_or_ext: 'txt',
      size_bytes: 100,
    },
    fast_fingerprint: 'a'.repeat(64),
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 1,
  };
}

describe('viewIdentity (WS-05 / ADR-012)', () => {
  beforeEach(() => {
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      viewBindings: {},
      activeViewId: null,
      hibernatedDocIds: [],
      protectedDocIds: [],
      pinnedUris: [],
      wakeErrors: {},
      viewerStates: {},
    });
  });

  it('preserves stable viewId and increments bindingGeneration across reload/wake', () => {
    const store = useAppStore.getState();
    const doc1 = makeDoc(10, 'file:///D:/docs/notes.txt');
    store.openTab(doc1);

    const initial = useAppStore.getState().viewBindings[10];
    expect(initial.docId).toBe(10);
    expect(initial.bindingGeneration).toBe(1);
    expect(useAppStore.getState().activeViewId).toBe(initial.viewId);
    expect(isCurrentViewBinding(useAppStore.getState().viewBindings, initial.viewId, 1)).toBe(true);

    // Reload replaces doc_id 10 -> 25 for the same URI.
    const doc2 = makeDoc(25, 'file:///D:/docs/notes.txt');
    const replaced = useAppStore.getState().replaceTab(10, doc2);
    expect(replaced).toBe(true);

    const bindingsAfter = useAppStore.getState().viewBindings;
    expect(bindingsAfter[10]).toBeUndefined();
    expect(bindingsAfter[25]).toEqual({
      viewId: initial.viewId,
      docId: 25,
      bindingGeneration: 2,
    });
    expect(useAppStore.getState().activeViewId).toBe(initial.viewId);
    expect(isCurrentViewBinding(bindingsAfter, initial.viewId, 1)).toBe(false);
    expect(isCurrentViewBinding(bindingsAfter, initial.viewId, 2)).toBe(true);
    expect(resolveDocIdForView(bindingsAfter, initial.viewId)).toBe(25);

    // Closing removes binding cleanly.
    useAppStore.getState().closeTab(25);
    expect(useAppStore.getState().viewBindings[25]).toBeUndefined();
    expect(useAppStore.getState().activeViewId).toBeNull();
    expect(resolveDocIdForView(useAppStore.getState().viewBindings, initial.viewId)).toBeNull();
  });

  it('keeps a distinct duplicate restore candidate as a second instance, listed once', () => {
    const store = useAppStore.getState();
    const live = makeDoc(10, 'file:///D:/docs/live.txt');
    const extra = makeDoc(11, live.uri);
    const dormant = makeDoc(-1, 'file:///D:/docs/sleep.txt');
    store.openTab(live);
    const originalView = useAppStore.getState().activeViewId;
    // WS-04: extra is a second instance of the same URI (distinct doc_id),
    // so it is kept, not discarded; exact repeats still collapse to one tab.
    const discard = store.restoreSessionTabs([live, live, extra, extra, dormant], 11, [-1]);
    expect(discard).toEqual([]);
    expect(useAppStore.getState().tabs.map((t) => t.doc_id)).toEqual([10, 11, -1]);
    expect(useAppStore.getState().activeViewId).toBe(originalView);
    const sleeping = useAppStore.getState().viewBindings[-1];
    expect(store.replaceTab(-1, makeDoc(12, dormant.uri))).toBe(true);
    expect(store.replaceTab(-1, makeDoc(13, dormant.uri))).toBe(false);
    expect(useAppStore.getState().viewBindings[12]).toEqual({
      viewId: sleeping.viewId, bindingGeneration: 2, docId: 12,
    });
    expect(useAppStore.getState().hibernatedDocIds).toEqual([]);
    expect(useAppStore.getState().activeViewId).toBe(originalView);
  });

  it('resolves viewport-fit controller and commands by stable viewId across reloads', () => {
    useAppStore.getState().openTab(makeDoc(30, 'file:///D:/docs/a.txt'));
    const viewId = useAppStore.getState().activeViewId!;

    const ctrl1 = { openProperties: vi.fn(), propertiesLabelKey: 'menu.document_properties' };
    const unregFit1 = registerViewportFitController(30, ctrl1);
    const zoom1 = { zoomIn: vi.fn(), zoomOut: vi.fn(), resetZoom: vi.fn(), getZoomLabel: () => '100%' };
    const unregZoom1 = registerZoomFitCapability(viewId, zoom1);
    const unregCmd1 = registerViewerCommandProvider(30, () => [
      { id: 'cmd-1', label: 'First', keywords: 'first', run: vi.fn() },
    ]);

    expect(getViewportFitControllerByView(useAppStore.getState().viewBindings, viewId)).toBe(ctrl1);
    expect(zoomFitCapability(viewId)).toBe(zoom1);
    expect(collectViewerCommandsByView(useAppStore.getState().viewBindings, viewId)).toHaveLength(1);

    // Reload swaps doc_id 30 -> 41 while viewId stays constant.
    unregFit1();
    unregCmd1();
    useAppStore.getState().replaceTab(30, makeDoc(41, 'file:///D:/docs/a.txt'));
    const ctrl2 = { openProperties: vi.fn(), propertiesLabelKey: 'menu.document_properties' };
    const unregFit2 = registerViewportFitController(41, ctrl2);
    const unregCmd2 = registerViewerCommandProvider(41, () => [
      { id: 'cmd-2', label: 'Second', keywords: 'second', run: vi.fn() },
    ]);

    expect(getViewportFitControllerByView(useAppStore.getState().viewBindings, viewId)).toBe(ctrl2);
    expect(zoomFitCapability(viewId)).toBe(zoom1);
    expect(collectViewerCommandsByView(useAppStore.getState().viewBindings, viewId)[0].id).toBe(
      'cmd-2',
    );
    unregFit2();
    unregZoom1();
    unregCmd2();
  });
});
