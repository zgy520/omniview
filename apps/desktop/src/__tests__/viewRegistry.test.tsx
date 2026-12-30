import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DocOpenResponse } from '../types/core';
import type { EditorSessionSnapshot } from '../generated/core';
import {
  allocateSyntheticDocId,
  createCanvasViewTab,
  createEditorDraftTab,
  getViewDescriptor,
  getViewDescriptorForUri,
  isNonFileViewUri,
  listRegisteredViewKinds,
  registerViewDescriptor,
  renderWorkspaceView,
  resolveViewCapabilities,
  resolveViewDescriptor,
} from '../viewers/viewRegistry';

function makeDocTab(overrides: Partial<DocOpenResponse> = {}): DocOpenResponse {
  return {
    doc_id: 1,
    file_id: 'f-1',
    fast_fingerprint: 'fp',
    canonical_key: null,
    identity_verified: false,
    uri: 'file:///D:/work/readme.md',
    viewer_kind: 'text',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: true,
      edit: false,
      export: false,
    },
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    metadata: {
      title: 'readme.md',
      mime_or_ext: 'md',
      size_bytes: 128,
    },
    open_ms: 5,
    ...overrides,
  };
}

function makeEditSnapshot(overrides: Partial<EditorSessionSnapshot> = {}): EditorSessionSnapshot {
  return {
    draft_id: 'draft-abc',
    uri: null,
    title: 'Untitled.txt',
    content: 'hello',
    encoding: 'utf8',
    line_ending: 'lf',
    mixed_line_endings: false,
    size_bytes: 5,
    initial_line: null,
    baseline: null,
    ...overrides,
  };
}

describe('ViewDescriptorRegistry', () => {
  it('registers all built-in read-only and Phase 2 view kinds', () => {
    const kinds = listRegisteredViewKinds();
    for (const kind of ['text', 'image', 'epub', 'pdf', 'office', 'editor_draft', 'canvas_page']) {
      expect(kinds).toContain(kind);
      expect(getViewDescriptor(kind)).toBeDefined();
    }
  });

  it('resolves capabilities across disk, editing, preview, ephemeral, draft, canvas, and null tabs', () => {
    expect(resolveViewCapabilities(null)).toEqual({
      hasDiskFile: false,
      persistInSession: false,
      recordInClosedHistory: false,
      allowTrayHibernation: false,
      ownsFullStatusSlot: false,
      allowDuplicate: false,
      allowDetach: false,
      allowPin: false,
    });

    expect(resolveViewCapabilities(makeDocTab())).toEqual({
      hasDiskFile: true,
      persistInSession: true,
      recordInClosedHistory: true,
      allowTrayHibernation: true,
      ownsFullStatusSlot: false,
      allowDuplicate: true,
      allowDetach: true,
      allowPin: true,
    });

    const editingCaps = resolveViewCapabilities(makeDocTab(), { isEditing: true });
    expect(editingCaps.hasDiskFile).toBe(true);
    expect(editingCaps.allowTrayHibernation).toBe(false);
    expect(editingCaps.ownsFullStatusSlot).toBe(true);

    const previewCaps = resolveViewCapabilities(makeDocTab({ preview: true }));
    expect(previewCaps.persistInSession).toBe(false);
    expect(previewCaps.recordInClosedHistory).toBe(false);
    expect(previewCaps.allowDuplicate).toBe(false);

    const ephemeralCaps = resolveViewCapabilities(
      makeDocTab({ uri: 'memory://clipboard-1', doc_id: 7 }),
    );
    expect(ephemeralCaps.hasDiskFile).toBe(false);
    expect(ephemeralCaps.persistInSession).toBe(false);
    expect(ephemeralCaps.recordInClosedHistory).toBe(false);
    expect(ephemeralCaps.allowTrayHibernation).toBe(false);
    expect(ephemeralCaps.allowDuplicate).toBe(false);
    expect(ephemeralCaps.allowDetach).toBe(false);

    const draftCaps = resolveViewCapabilities(createEditorDraftTab(makeEditSnapshot()));
    expect(draftCaps.hasDiskFile).toBe(false);
    expect(draftCaps.persistInSession).toBe(false);
    expect(draftCaps.recordInClosedHistory).toBe(false);
    expect(draftCaps.allowTrayHibernation).toBe(false);
    expect(draftCaps.ownsFullStatusSlot).toBe(true);
    expect(draftCaps.allowDuplicate).toBe(false);
    expect(draftCaps.allowDetach).toBe(false);
    expect(draftCaps.allowPin).toBe(true);

    const canvasCaps = resolveViewCapabilities(createCanvasViewTab({ title: 'Canvas' }));
    expect(canvasCaps.hasDiskFile).toBe(false);
    expect(canvasCaps.persistInSession).toBe(true);
    expect(canvasCaps.recordInClosedHistory).toBe(false);
    expect(canvasCaps.allowTrayHibernation).toBe(false);
    expect(canvasCaps.ownsFullStatusSlot).toBe(true);
    expect(canvasCaps.allowDuplicate).toBe(false);
    expect(canvasCaps.allowDetach).toBe(false);
    expect(canvasCaps.allowPin).toBe(true);
  });

  it('classifies file and non-file URIs using registered descriptors', () => {
    expect(isNonFileViewUri('file:///D:/work/a.txt')).toBe(false);
    expect(isNonFileViewUri('memory://clip-1')).toBe(true);
    expect(isNonFileViewUri('draft://draft-1')).toBe(true);
    expect(isNonFileViewUri('note://pg-1')).toBe(true);
    expect(isNonFileViewUri('graph://main')).toBe(false);
  });

  it('creates draft and canvas tabs and restores canvas URIs declaratively', () => {
    const idA = allocateSyntheticDocId();
    const idB = allocateSyntheticDocId();
    expect(idA).toBeLessThan(0);
    expect(idB).toBeLessThan(idA);

    const draftTab = createEditorDraftTab(makeEditSnapshot({ draft_id: 'd-42', title: 'Notes.md', size_bytes: 9 }));
    expect(draftTab.viewer_kind).toBe('editor_draft');
    expect(draftTab.uri).toBe('draft://d-42');
    expect(draftTab.metadata.title).toBe('Notes.md');
    expect(draftTab.metadata.size_bytes).toBe(9);

    const canvasDesc = getViewDescriptor('canvas_page');
    expect(canvasDesc?.createRestoredTab).toBeDefined();
    const restoredWorkspace = canvasDesc!.createRestoredTab!({
      uri: 'note://workspace',
      docId: -50,
      t: (k) => k,
    });
    expect(restoredWorkspace.uri).toBe('note://workspace');
    expect(restoredWorkspace.file_id).toBe('note:workspace:-50');
    expect(restoredWorkspace.metadata.title).toBe('notes.open_canvas');

    const restoredPage = canvasDesc!.createRestoredTab!({
      uri: 'note://pg-42',
      docId: -51,
      t: (k) => k,
    });
    expect(restoredPage.uri).toBe('note://pg-42');
    expect(restoredPage.file_id).toBe('note:pg-42');
  });

  it('supports dynamic custom view registration, rendering, and clean disposal', () => {
    const dispose = registerViewDescriptor({
      kind: 'knowledge_graph',
      uriSchemes: ['graph:'],
      capabilities: {
        hasDiskFile: false,
        persistInSession: true,
        recordInClosedHistory: false,
        allowTrayHibernation: false,
        ownsFullStatusSlot: true,
        allowDuplicate: false,
        allowDetach: false,
        allowPin: true,
      },
      createRestoredTab: ({ uri, docId }) =>
        makeDocTab({
          doc_id: docId,
          file_id: `graph:${uri}`,
          uri,
          viewer_kind: 'knowledge_graph',
          metadata: { title: 'Graph', mime_or_ext: 'graph', size_bytes: 0 },
        }),
      render: (ctx) => <div data-testid="custom-graph-view">{ctx.tab.uri}</div>,
    });

    expect(getViewDescriptorForUri('graph://workspace')?.kind).toBe('knowledge_graph');
    expect(isNonFileViewUri('graph://workspace')).toBe(true);

    const tab = getViewDescriptorForUri('graph://workspace')!.createRestoredTab!({
      uri: 'graph://workspace',
      docId: -999,
      t: (k) => k,
    });
    expect(resolveViewDescriptor(tab)?.kind).toBe('knowledge_graph');

    render(
      <>
        {renderWorkspaceView(
          {
            tab,
            viewId: 'v-graph-1',
            viewerCallbacks: {
              onOpenUri: vi.fn(),
              onRevealUri: vi.fn(),
              onReplaceTabUri: vi.fn(),
              onReloadTab: vi.fn(),
              onCloseTab: vi.fn(),
              onOpenWithDefaultApp: vi.fn(),
            },
            onRequestEdit: vi.fn(),
            onExitEditMode: vi.fn(),
            onReloadedEditSession: vi.fn(),
            onSavedEditUri: vi.fn(),
            onLocateInExplorer: vi.fn(),
            onOpenUriForEdit: vi.fn(),
            onJumpToCanvasRef: vi.fn(),
            onOpenNotesCanvas: vi.fn(),
            onUpdateTab: vi.fn(),
          },
          <div>unavailable</div>,
        )}
      </>,
    );
    expect(screen.getByTestId('custom-graph-view')).toHaveTextContent('graph://workspace');

    dispose();
    expect(getViewDescriptor('knowledge_graph')).toBeUndefined();
    expect(getViewDescriptorForUri('graph://workspace')).toBeUndefined();
    expect(isNonFileViewUri('graph://workspace')).toBe(false);
  });
});
