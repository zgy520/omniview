import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import type { AnchorCoordinate, CanvasBlockDto, NotePageSnapshot, NotesTreeSnapshot } from '../generated/core';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { NotesCanvasWorkspace } from '../components/canvas/NotesCanvasWorkspace';
import { CanvasViewportStage } from '../components/canvas/CanvasViewportStage';
import { LightweightTextEditor } from '../components/editor/LightweightTextEditor';
import { appendDocRefToCanvas } from '../services/notesBridge';
import { notesClient } from '../services/notesClient';
import { setDirtyPromptResolver } from '../utils/dirtyGuardRegistry';

// Stateful in-memory backend simulator backing `notesClient`.
const memStore = {
  tree: {
    notebooks: [] as NotesTreeSnapshot['notebooks'],
    sections: [] as NotesTreeSnapshot['sections'],
    pages: [] as NotesTreeSnapshot['pages'],
  },
  pagesById: new Map<string, NotePageSnapshot>(),
  reset() {
    this.tree = {
      notebooks: [{ id: 'nb-1', title: 'Notebook', sort_order: 0, updated_at: 1 }],
      sections: [{ id: 'sec-1', notebook_id: 'nb-1', title: 'Section', sort_order: 0, updated_at: 1 }],
      pages: [
        { id: 'pg-1', section_id: 'sec-1', title: 'Page One', sort_order: 0, updated_at: 1 },
        { id: 'pg-2', section_id: 'sec-1', title: 'Page Two', sort_order: 1, updated_at: 1 },
      ],
    };
    this.pagesById = new Map([
      [
        'pg-1',
        {
          page: { id: 'pg-1', section_id: 'sec-1', title: 'Page One', sort_order: 0, updated_at: 1 },
          viewport: { x: 0, y: 0, zoom: 1 },
          blocks: [
            {
              id: 'blk-1',
              page_id: 'pg-1',
              block_type: 'text',
              x: 40,
              y: 40,
              w: 240,
              h: 120,
              z_index: 1,
              payload_json: JSON.stringify({ text: 'Original P1 text', bg: 'default' }),
              attachment_ids: [],
              source_uri: null,
              anchor_json: null,
              source_missing: false,
              fallback_text: null,
              schema_version: 1,
              updated_at: 10,
            },
          ],
          edges: [],
        },
      ],
      [
        'pg-2',
        {
          page: { id: 'pg-2', section_id: 'sec-1', title: 'Page Two', sort_order: 1, updated_at: 1 },
          viewport: { x: 0, y: 0, zoom: 1 },
          blocks: [],
          edges: [],
        },
      ],
    ]);
  },
  clonePage(pageId: string): NotePageSnapshot {
    const p = this.pagesById.get(pageId);
    if (!p) throw new Error(`missing page ${pageId}`);
    return structuredClone(p);
  },
};

vi.mock('../services/notesClient', () => ({
  notesClient: {
    listTree: vi.fn(async () => structuredClone(memStore.tree)),
    ensureDefaultPage: vi.fn(async () => memStore.clonePage('pg-1')),
    createNotebook: vi.fn(),
    renameNotebook: vi.fn(),
    deleteNotebook: vi.fn(),
    createSection: vi.fn(),
    renameSection: vi.fn(),
    deleteSection: vi.fn(),
    createPage: vi.fn(),
    renamePage: vi.fn(async (pageId: string, title: string) => {
      const meta = memStore.tree.pages.find((p) => p.id === pageId)!;
      meta.title = title;
      const snap = memStore.pagesById.get(pageId)!;
      snap.page.title = title;
      return structuredClone(meta);
    }),
    deletePage: vi.fn(),
    loadPage: vi.fn(async (pageId: string) => memStore.clonePage(pageId)),
    savePagePatch: vi.fn(
      async (args: {
        pageId: string;
        viewport?: { x: number; y: number; zoom: number } | null;
        upsertBlocks: CanvasBlockDto[];
        deleteBlockIds: string[];
        upsertEdges: NotePageSnapshot['edges'];
        deleteEdgeIds: string[];
      }) => {
        const snap = memStore.pagesById.get(args.pageId)!;
        if (args.viewport) snap.viewport = { ...args.viewport };
        const delBlocks = new Set(args.deleteBlockIds);
        snap.blocks = snap.blocks.filter((b) => !delBlocks.has(b.id));
        for (const up of args.upsertBlocks) {
          const idx = snap.blocks.findIndex((b) => b.id === up.id);
          if (idx >= 0) snap.blocks[idx] = structuredClone(up);
          else snap.blocks.push(structuredClone(up));
        }
        const delEdges = new Set(args.deleteEdgeIds);
        snap.edges = snap.edges.filter((e) => !delEdges.has(e.id));
        for (const up of args.upsertEdges) {
          const idx = snap.edges.findIndex((e) => e.id === up.id);
          if (idx >= 0) snap.edges[idx] = structuredClone(up);
          else snap.edges.push(structuredClone(up));
        }
      },
    ),
    registerLinkedAttachment: vi.fn(),
    probeFileUri: vi.fn(),
    ingestFileUri: vi.fn(),
    ingestAttachment: vi.fn(),
    appendDocRef: vi.fn(async (args: {
      pageId?: string | null;
      title: string;
      sourceUri: string;
      viewerKind?: string | null;
      excerpt: string;
      lineHint?: number | null;
      fileId?: string | null;
      canonicalKey?: string | null;
      anchor?: AnchorCoordinate | null;
    }) => {
      const targetPageId = args.pageId ?? 'pg-1';
      const snap = memStore.pagesById.get(targetPageId)!;
      const block: CanvasBlockDto = {
        id: `ref-${Date.now()}`,
        page_id: targetPageId,
        block_type: 'doc_ref',
        x: 80,
        y: 200,
        w: 300,
        h: 156,
        z_index: snap.blocks.length + 1,
        payload_json: JSON.stringify({
          title: args.title,
          viewerKind: args.viewerKind ?? 'text',
          excerpt: args.excerpt,
          lineHint: args.lineHint ?? null,
        }),
        attachment_ids: [],
        file_id: args.fileId ?? null,
        canonical_key: args.canonicalKey ?? null,
        source_uri: args.sourceUri,
        anchor_json: args.anchor ? JSON.stringify(args.anchor) : null,
        source_missing: false,
        fallback_text: args.excerpt,
        schema_version: 2,
        updated_at: Date.now(),
      };
      snap.blocks.push(block);
      return { page_id: targetPageId, block };
    }),
    appendImageBlock: vi.fn(),
    pickExportOvnoteUri: vi.fn(),
    exportOvnote: vi.fn(),
    exportMarkdownDir: vi.fn(),
  },
}));

vi.mock('../services/editorClient', () => ({
  editorClient: {
    openFile: vi.fn(),
    createDraft: vi.fn(),
    save: vi.fn(),
    saveAs: vi.fn(),
    writeRecovery: vi.fn().mockResolvedValue(undefined),
    listRecoveries: vi.fn().mockResolvedValue([]),
    discardRecovery: vi.fn().mockResolvedValue(undefined),
    closeDraft: vi.fn().mockResolvedValue(undefined),
    pickSaveUri: vi.fn(),
    validateConfig: vi.fn().mockResolvedValue({ valid: true, diagnostics: [] }),
    formatJson: vi.fn(),
    renderMarkdownPreview: vi.fn().mockResolvedValue({ html: '', block_count: 0 }),
    savePastedImage: vi.fn(),
  },
}));

if (typeof Range !== 'undefined' && !Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (typeof Range !== 'undefined' && !Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
}

async function renderWithI18n(ui: React.ReactElement, locale = 'en') {
  const instance = await initI18nWithManifest(undefined, undefined, locale);
  applyLocaleToDocument(defaultManifest, locale);
  return render(<I18nextProvider i18n={instance}>{ui}</I18nextProvider>);
}

describe('P2 full E2E user journeys & UX defect regressions', () => {
  beforeEach(() => {
    memStore.reset();
    vi.clearAllMocks();
    setDirtyPromptResolver(null);
  });

  afterEach(() => {
    setDirtyPromptResolver(null);
    applyLocaleToDocument(defaultManifest, 'en');
  });

  it('flushes unsaved canvas edits on immediate page switch and avoids redundant reload on title sync', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    applyLocaleToDocument(defaultManifest, 'en');

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <NotesCanvasWorkspace
          viewId="v-e2e-1"
          initialPageId={null}
          onPageTitleChange={(pid) => {
            // Simulate App.tsx updating tab.uri = note://<pageId> which changes initialPageId prop.
            rerender(
              <I18nextProvider i18n={i18n}>
                <NotesCanvasWorkspace viewId="v-e2e-1" initialPageId={pid} />
              </I18nextProvider>,
            );
          }}
        />
      </I18nextProvider>,
    );

    expect(await screen.findByText('Original P1 text')).toBeInTheDocument();
    expect(vi.mocked(notesClient.listTree)).toHaveBeenCalledTimes(1);

    // Edit block text and immediately switch to Page Two (< 600ms debounce).
    fireEvent.doubleClick(screen.getByTestId('canvas-block-text'));
    const editor = await screen.findByTestId('canvas-block-textarea');
    editor.textContent = 'Edited P1 before switch';
    fireEvent.input(editor);
    fireEvent.blur(editor);

    fireEvent.click(screen.getByTestId('notes-page-item-pg-2'));
    await waitFor(() => {
      expect(screen.queryByText('Edited P1 before switch')).not.toBeInTheDocument();
    });

    // Switch back to Page One and confirm the edit was flushed cleanly (zero data loss).
    fireEvent.click(screen.getByTestId('notes-page-item-pg-1'));
    expect(await screen.findByText('Edited P1 before switch')).toBeInTheDocument();
  });

  it('preserves unsaved edits and Undo stack across sidebar page rename and external doc_ref insert', async () => {
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-e2e-2" initialPageId="pg-1" />);
    expect(await screen.findByText('Original P1 text')).toBeInTheDocument();

    const stageRoot = screen.getByTestId('notes-canvas-stage-root');
    // Zoom in via Ctrl+= to create a custom viewport.
    fireEvent.keyDown(stageRoot, { key: '=', ctrlKey: true });
    await waitFor(() => {
      expect(screen.getByTestId('canvas-zoom-reset-btn')).toHaveTextContent('120%');
    });

    // Create a new text block so Undo stack is non-empty and page is dirty.
    fireEvent.click(screen.getByTestId('canvas-add-text-btn'));
    await waitFor(() => {
      expect(screen.getAllByTestId('canvas-block-text')).toHaveLength(2);
    });
    // A note left empty would go away again.
    const newNote = screen.getByTestId('canvas-block-textarea');
    newNote.textContent = 'Second note';
    fireEvent.input(newNote);

    // Rename active page via sidebar while dirty -> must NOT wipe new block or Undo stack.
    const pageItem = screen.getByTestId('notes-page-item-pg-1');
    const pageRow = pageItem.parentElement as HTMLElement;
    const renameBtn = pageRow.querySelector('button[title="Rename"]') as HTMLButtonElement;
    fireEvent.click(renameBtn);
    const renameInput = within(pageRow).getByDisplayValue('Page One');
    fireEvent.change(renameInput, { target: { value: 'Renamed P1' } });
    fireEvent.keyDown(renameInput, { key: 'Enter' });

    await waitFor(() => {
      expect(notesClient.renamePage).toHaveBeenCalledWith('pg-1', 'Renamed P1');
    });
    expect(screen.getAllByTestId('canvas-block-text')).toHaveLength(2);
    expect(screen.getByTestId('canvas-undo-btn')).not.toBeDisabled();

    // External excerpt insert while canvas has custom zoom & Undo stack.
    await act(async () => {
      await appendDocRefToCanvas({
        title: 'spec.md',
        sourceUri: 'file:///D:/work/spec.md',
        excerpt: 'External architecture note',
        lineHint: 12,
        defaults: { defaultNotebookTitle: 'NB', defaultSectionTitle: 'SEC', defaultPageTitle: 'P' },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('canvas-block-doc_ref')).toBeInTheDocument();
      expect(screen.getByText('External architecture note')).toBeInTheDocument();
    });
    // Custom viewport zoom is preserved (not reset to 100%).
    expect(screen.getByTestId('canvas-zoom-reset-btn')).toHaveTextContent('120%');
    // Undo stack is still intact.
    expect(screen.getByTestId('canvas-undo-btn')).not.toBeDisabled();
  });

  it('supports Escape cascade and Ctrl+0/+/- keyboard zoom on canvas stage', async () => {
    const snap = memStore.clonePage('pg-1');
    await renderWithI18n(
      <CanvasViewportStage
        viewId="v-kbd"
        pageSnapshot={snap}
        sidebarOpen={false}
        onToggleSidebar={() => {}}
      />,
    );

    const root = screen.getByTestId('notes-canvas-stage-root');
    fireEvent.keyDown(root, { key: '+', ctrlKey: true });
    expect(screen.getByTestId('canvas-zoom-reset-btn')).toHaveTextContent('120%');
    fireEvent.keyDown(root, { key: '-', ctrlKey: true });
    expect(screen.getByTestId('canvas-zoom-reset-btn')).toHaveTextContent('100%');
    fireEvent.keyDown(root, { key: '+', ctrlKey: true });
    fireEvent.keyDown(root, { key: '0', ctrlKey: true });
    expect(screen.getByTestId('canvas-zoom-reset-btn')).toHaveTextContent('100%');

    // Escape exits connect mode first.
    const connectBtn = screen.getByTestId('canvas-connect-toggle');
    fireEvent.click(connectBtn);
    expect(connectBtn).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(root, { key: 'Escape' });
    expect(connectBtn).toHaveAttribute('aria-pressed', 'false');

    // Escape clears selection next.
    fireEvent.mouseDown(screen.getByTestId('canvas-block-text'), { button: 0 });
    expect(screen.getByTestId('canvas-delete-btn')).not.toBeDisabled();
    fireEvent.keyDown(root, { key: 'Escape' });
    expect(screen.getByTestId('canvas-delete-btn')).toBeDisabled();
  });

  it('jumps cursor to requested line on an already-open editor session and enables exit on saved draft', async () => {
    const onExit = vi.fn();
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    applyLocaleToDocument(defaultManifest, 'en');

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <LightweightTextEditor
          viewId="v-ed"
          draftId="d-1"
          initialUri="file:///D:/work/sample.txt"
          initialTitle="sample.txt"
          initialContent={lines}
          initialEncoding="utf8"
          initialLineEnding="lf"
          initialLine={1}
          jumpLineRequest={null}
          onExitToReadOnly={onExit}
        />
      </I18nextProvider>,
    );

    expect(screen.getByText(/Ln 1, Col 1/)).toBeInTheDocument();

    rerender(
      <I18nextProvider i18n={i18n}>
        <LightweightTextEditor
          viewId="v-ed"
          draftId="d-1"
          initialUri="file:///D:/work/sample.txt"
          initialTitle="sample.txt"
          initialContent={lines}
          initialEncoding="utf8"
          initialLineEnding="lf"
          initialLine={1}
          jumpLineRequest={{ line: 12, seq: 1 }}
          onExitToReadOnly={onExit}
        />
      </I18nextProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/Ln 12, Col 1/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('editor-back-readonly-btn'));
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});
