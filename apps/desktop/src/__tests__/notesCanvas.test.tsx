import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import type { CanvasBlockDto, NotePageSnapshot } from '../generated/core';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { CanvasHistoryStack } from '../components/canvas/canvasHistory';
import { SpatialGridIndex } from '../components/canvas/spatialIndex';
import { NotesCanvasWorkspace } from '../components/canvas/NotesCanvasWorkspace';
import { notesClient } from '../services/notesClient';
import { setDirtyPromptResolver } from '../utils/dirtyGuardRegistry';

vi.mock('../services/notesClient', () => ({
  notesClient: {
    listTree: vi.fn(),
    ensureDefaultPage: vi.fn(),
    createNotebook: vi.fn(),
    renameNotebook: vi.fn(),
    deleteNotebook: vi.fn(),
    createSection: vi.fn(),
    renameSection: vi.fn(),
    deleteSection: vi.fn(),
    createPage: vi.fn(),
    renamePage: vi.fn(),
    deletePage: vi.fn(),
    loadPage: vi.fn(),
    savePagePatch: vi.fn().mockResolvedValue(undefined),
    registerLinkedAttachment: vi.fn(),
    probeFileUri: vi.fn(),
    ingestFileUri: vi.fn(),
    ingestAttachment: vi.fn(),
    pickExportOvnoteUri: vi.fn().mockResolvedValue('file:///D:/exports/notebook.ovnote'),
    exportOvnote: vi.fn().mockResolvedValue({
      output_uri: 'file:///D:/exports/notebook.ovnote',
      pages_exported: 1,
      blocks_exported: 2,
      managed_assets_exported: 0,
      linked_assets_referenced: 0,
      missing_assets: 0,
      bytes_written: 1024,
    }),
    exportMarkdownDir: vi.fn(),
  },
}));

async function renderWithI18n(ui: React.ReactElement, locale = 'en') {
  const instance = await initI18nWithManifest(undefined, undefined, locale);
  applyLocaleToDocument(defaultManifest, locale);
  return render(<I18nextProvider i18n={instance}>{ui}</I18nextProvider>);
}

function makeBlock(id: string, x: number, y: number, extra?: Partial<CanvasBlockDto>): CanvasBlockDto {
  return {
    id,
    page_id: 'pg-1',
    block_type: 'text',
    x,
    y,
    w: 220,
    h: 100,
    z_index: 0,
    payload_json: JSON.stringify({ text: `note ${id}` }),
    attachment_ids: [],
    source_uri: null,
    anchor_json: null,
    source_missing: false,
    fallback_text: null,
    schema_version: 1,
    updated_at: 100,
    ...extra,
  };
}

describe('P2-06 Notes & Infinite Canvas engine', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDirtyPromptResolver(null);
    vi.mocked(notesClient.savePagePatch).mockResolvedValue(undefined);
  });

  afterEach(() => {
    setDirtyPromptResolver(null);
    applyLocaleToDocument(defaultManifest, 'en');
  });

  it('culls 1,000 blocks via SpatialGridIndex to only the visible viewport subset', () => {
    const blocks: CanvasBlockDto[] = [];
    // 40 x 25 grid spaced 600px apart -> spans 24,000 x 15,000 world units.
    for (let row = 0; row < 25; row += 1) {
      for (let col = 0; col < 40; col += 1) {
        blocks.push(makeBlock(`b-${row}-${col}`, col * 600, row * 600));
      }
    }
    const index = new SpatialGridIndex();
    index.rebuild(blocks);

    const visible = index.queryRect({ x: 0, y: 0, w: 1200, h: 720 });
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.length).toBeLessThan(20);
    expect(visible).toContain('b-0-0');
    expect(visible).not.toContain('b-24-39');
    expect(index.hitTestPoint(610, 610)).toBe('b-1-1');
  });

  it('manages CanvasHistoryStack undo, redo, branch truncation, and 100-step cap', () => {
    const history = new CanvasHistoryStack(100);
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(false);

    for (let i = 0; i < 110; i += 1) {
      history.push({ blocks: [makeBlock(`b-${i}`, i * 10, 0)], edges: [] });
    }
    expect(history.undoDepth).toBe(100);

    const cur = { blocks: [makeBlock('cur', 999, 0)], edges: [] };
    const u1 = history.undo(cur);
    expect(u1?.blocks[0]?.id).toBe('b-109');
    expect(history.canRedo).toBe(true);

    const r1 = history.redo(u1!);
    expect(r1?.blocks[0]?.id).toBe('cur');

    // Pushing a new change truncates the redo stack.
    history.undo(r1!);
    history.push({ blocks: [makeBlock('branch', 0, 0)], edges: [] });
    expect(history.canRedo).toBe(false);
  });

  it('supplies the stored versions for a deleted block and its incident edge', async () => {
    const page = { id: 'pg-1', section_id: 's', title: 'A', sort_order: 0, updated_at: 1 };
    vi.mocked(notesClient.listTree).mockResolvedValue({
      notebooks: [{ id: 'n', title: 'N', sort_order: 0, updated_at: 1 }],
      sections: [{ id: 's', notebook_id: 'n', title: 'S', sort_order: 0, updated_at: 1 }],
      pages: [page],
    });
    vi.mocked(notesClient.loadPage).mockResolvedValue({
      page, viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeBlock('a', 20, 20), makeBlock('b', 320, 20)],
      edges: [{
        id: 'line', page_id: 'pg-1', from_block_id: 'a', to_block_id: 'b',
        from_port: 'right', to_port: 'left', style_json: '{}', label: null, updated_at: 117,
      }],
    });
    await renderWithI18n(<NotesCanvasWorkspace viewId="delete-view" />);
    const [block] = await screen.findAllByTestId('canvas-block-text');
    fireEvent.mouseDown(block!, { button: 0, shiftKey: true });
    fireEvent.mouseUp(window);
    const root = screen.getByTestId('notes-canvas-stage-root');
    fireEvent.keyDown(root, { key: 'Delete' });
    fireEvent.keyDown(root, { key: 's', ctrlKey: true });
    await waitFor(() => expect(notesClient.savePagePatch).toHaveBeenCalledWith(expect.objectContaining({
      sourceViewId: 'delete-view',
      deleteBlockIds: ['a'],
      deleteEdgeIds: ['line'],
      expectedDeletes: { blocks: { a: 100 }, edges: { line: 117 } },
    })));
  });

  it('keeps the current working copy when save fails before a page switch', async () => {
    const page = { id: 'pg-1', section_id: 's', title: 'A', sort_order: 0, updated_at: 1 };
    vi.mocked(notesClient.listTree).mockResolvedValue({
      notebooks: [{ id: 'n', title: 'N', sort_order: 0, updated_at: 1 }],
      sections: [{ id: 's', notebook_id: 'n', title: 'S', sort_order: 0, updated_at: 1 }],
      pages: [page, { ...page, id: 'pg-2', title: 'B' }],
    });
    vi.mocked(notesClient.loadPage).mockResolvedValue({
      page, viewport: { x: 0, y: 0, zoom: 1 }, blocks: [], edges: [],
    });
    // Fails until told otherwise: a failed save is tried again by itself after two seconds.
    vi.mocked(notesClient.savePagePatch).mockRejectedValue(new Error('write'));
    await renderWithI18n(<NotesCanvasWorkspace viewId="failed-save" />);
    fireEvent.click(await screen.findByTestId('canvas-add-text-btn'));
    const editor = await screen.findByTestId('canvas-block-textarea');
    editor.textContent = 'only copy';
    fireEvent.input(editor);
    fireEvent.blur(editor);
    fireEvent.click(screen.getByTestId('notes-page-item-pg-2'));
    await waitFor(() => expect(screen.getByTestId('canvas-save-status')).toHaveTextContent(/failed/i));
    expect(notesClient.loadPage).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('canvas-richtext-rendered')).toHaveTextContent('only copy');
    vi.mocked(notesClient.savePagePatch).mockResolvedValue(undefined);
    fireEvent.click(screen.getByTestId('notes-page-item-pg-2'));
    await waitFor(() => expect(notesClient.loadPage).toHaveBeenCalledWith('pg-2'));
  });

  it('creates text blocks, auto-saves patches, preserves unknown blocks losslessly, and handles tree CRUD', async () => {
    const unknownPayload = '{"nodes":[{"id":"n1","nested":{"flag":true}}]}';
    const initialSnap: NotePageSnapshot = {
      page: {
        id: 'pg-1',
        section_id: 'sec-1',
        title: 'Sprint Board with a reasonably long descriptive title',
        sort_order: 0,
        updated_at: 100,
      },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        makeBlock('blk-future', 20, 20, {
          block_type: 'future.mindmap',
          schema_version: 3,
          payload_json: unknownPayload,
          fallback_text: 'Future mindmap node placeholder awaiting plugin',
        }),
      ],
      edges: [],
    };

    vi.mocked(notesClient.listTree).mockResolvedValue({
      notebooks: [{ id: 'nb-1', title: 'Workspace Notebook', sort_order: 0, updated_at: 100 }],
      sections: [{ id: 'sec-1', notebook_id: 'nb-1', title: 'Architecture', sort_order: 0, updated_at: 100 }],
      pages: [initialSnap.page],
    });
    vi.mocked(notesClient.loadPage).mockResolvedValue(initialSnap);
    vi.mocked(notesClient.createPage).mockResolvedValue({
      id: 'pg-2',
      section_id: 'sec-1',
      title: 'Untitled Canvas',
      sort_order: 1,
      updated_at: 200,
    });
    vi.mocked(notesClient.deletePage).mockResolvedValue(undefined);

    const onPageTitleChange = vi.fn();
    await renderWithI18n(
      <NotesCanvasWorkspace viewId="v-canvas-1" onPageTitleChange={onPageTitleChange} />,
    );

    expect(await screen.findByTestId('notes-canvas-workspace')).toBeInTheDocument();
    expect(onPageTitleChange).toHaveBeenCalledWith('pg-1', initialSnap.page.title);

    // Unknown block renders its fallback card without dropping payload.
    const unknownCard = await screen.findByTestId('canvas-block-unknown');
    expect(unknownCard.textContent).toContain('future.mindmap');
    expect(unknownCard.textContent).toContain('Future mindmap node placeholder awaiting plugin');

    // Add a new text block, type into it, and wait for debounced savePagePatch.
    fireEvent.click(screen.getByTestId('canvas-add-text-btn'));
    const editor = await screen.findByTestId('canvas-block-textarea');
    editor.textContent = 'Hello infinite canvas!';
    fireEvent.input(editor);
    fireEvent.blur(editor);

    await waitFor(
      () => {
        expect(notesClient.savePagePatch).toHaveBeenCalled();
      },
      { timeout: 2500 },
    );

    const savedArgs = vi.mocked(notesClient.savePagePatch).mock.calls.at(-1)?.[0];
    expect(savedArgs?.pageId).toBe('pg-1');
    // Unknown block was NOT modified or rewritten in upsertBlocks.
    expect(savedArgs?.upsertBlocks.some((b) => b.id === 'blk-future')).toBe(false);
    expect(savedArgs?.upsertBlocks.some((b) => b.block_type === 'text')).toBe(true);

    // First Undo reverts the typing edit (preserving the block), second Undo removes the block.
    fireEvent.click(screen.getByTestId('canvas-undo-btn'));
    await waitFor(() => {
      expect(screen.queryAllByTestId('canvas-block-text')).toHaveLength(1);
    });
    expect(screen.queryByText('Hello infinite canvas!')).toBeNull();
    fireEvent.click(screen.getByTestId('canvas-undo-btn'));
    await waitFor(() => {
      expect(screen.queryAllByTestId('canvas-block-text')).toHaveLength(0);
    });
    // Redo restores the block and then the typed text.
    fireEvent.click(screen.getByTestId('canvas-redo-btn'));
    await waitFor(() => {
      expect(screen.queryAllByTestId('canvas-block-text')).toHaveLength(1);
    });
    fireEvent.click(screen.getByTestId('canvas-redo-btn'));
    await waitFor(() => {
      expect(screen.queryByText('Hello infinite canvas!')).not.toBeNull();
    });

    // Sidebar tree creates a new page and soft-deletes a page.
    await act(async () => {
      fireEvent.click(screen.getByTestId('notes-new-page-sec-1'));
    });
    expect(notesClient.createPage).toHaveBeenCalledWith('sec-1', 'Untitled Canvas');

    await act(async () => {
      fireEvent.click(screen.getByTestId('notes-delete-page-pg-1'));
    });
    expect(await screen.findByTestId('notes-delete-confirm-dialog')).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByTestId('notes-delete-cancel-btn'));
    });
    expect(notesClient.deletePage).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByTestId('notes-delete-page-pg-1'));
    });
    await act(async () => {
      fireEvent.click(await screen.findByTestId('notes-delete-confirm-btn'));
    });
    expect(notesClient.deletePage).toHaveBeenCalledWith('pg-1');
  });

  it('steps through matches in reading order, frame by frame (M4)', async () => {
    const note = (id: string, x: number, y: number) =>
      makeBlock(id, x, y, { w: 200, h: 100, payload_json: JSON.stringify({ text: `needle ${id}` }) });
    const frame = (id: string, x: number) =>
      makeBlock(id, x, 0, { block_type: 'frame', w: 300, h: 500, payload_json: JSON.stringify({ title: id }) });
    vi.mocked(notesClient.loadPage).mockResolvedValue({
      page: { id: 'pg-1', section_id: 'sec-1', title: 'Main Canvas', sort_order: 0, updated_at: 10 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [frame('f1', 0), frame('f2', 400), note('b1', 420, 119), note('a1', 20, 121), note('a2', 20, 300)],
      edges: [],
    });

    await renderWithI18n(<NotesCanvasWorkspace viewId="notes-search-order" />);
    fireEvent.keyDown(await screen.findByTestId('notes-canvas-stage-root'), { key: 'f', ctrlKey: true });
    fireEvent.change(await screen.findByTestId('canvas-search-input'), { target: { value: 'needle' } });
    const visited: (string | null | undefined)[] = [];
    for (let i = 0; i < 3; i += 1) {
      visited.push(document.querySelector('[data-search-match="active"]')?.getAttribute('data-block-id'));
      fireEvent.click(screen.getByTestId('canvas-search-next'));
    }
    expect(visited).toEqual(['a1', 'a2', 'b1']);
  });

  it('supports in-canvas Ctrl+F search cycling and sidebar notebook export menu', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-1', section_id: 'sec-1', title: 'Main Canvas', sort_order: 0, updated_at: 10 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        makeBlock('b-alpha', 0, 0, { payload_json: JSON.stringify({ text: 'Alpha needle one' }) }),
        makeBlock('b-beta', 280, 120, { payload_json: JSON.stringify({ text: 'Beta needle two' }) }),
        makeBlock('b-gamma', 0, 260, { payload_json: JSON.stringify({ text: 'Unrelated block' }) }),
      ],
      edges: [],
    };
    vi.mocked(notesClient.listTree).mockResolvedValue({
      notebooks: [{ id: 'nb-1', title: 'Research', sort_order: 0, updated_at: 10 }],
      sections: [{ id: 'sec-1', notebook_id: 'nb-1', title: 'Ideas', sort_order: 0, updated_at: 10 }],
      pages: [snap.page],
    });
    vi.mocked(notesClient.loadPage).mockResolvedValue(snap);

    await renderWithI18n(<NotesCanvasWorkspace viewId="notes-search" />);
    const root = await screen.findByTestId('notes-canvas-stage-root');

    fireEvent.keyDown(root, { key: 'f', ctrlKey: true });
    const input = await screen.findByTestId('canvas-search-input');
    fireEvent.change(input, { target: { value: 'needle' } });
    expect(await screen.findByTestId('canvas-search-count')).toHaveTextContent('1 / 2');
    expect(document.querySelector('[data-block-id="b-alpha"]')).toHaveAttribute('data-search-match', 'active');

    fireEvent.click(screen.getByTestId('canvas-search-next'));
    expect(screen.getByTestId('canvas-search-count')).toHaveTextContent('2 / 2');
    expect(document.querySelector('[data-block-id="b-beta"]')).toHaveAttribute('data-search-match', 'active');

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('canvas-search-bar')).toBeNull();

    // Notebook export menu triggers notebook-scoped exportOvnote
    fireEvent.click(screen.getByTestId('notes-export-notebook-nb-1'));
    await act(async () => {
      fireEvent.click(await screen.findByTestId('notes-export-notebook-ovnote-nb-1'));
    });
    expect(notesClient.exportOvnote).toHaveBeenCalledWith({
      scope: 'notebook',
      targetId: 'nb-1',
      outputUri: 'file:///D:/exports/notebook.ovnote',
    });
    expect(await screen.findByTestId('notes-workspace-notice')).toBeInTheDocument();
  });
});
