import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import type { NotePageSnapshot } from '../generated/core';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { CommandPalette } from '../components/CommandPalette';
import { NotesCanvasWorkspace } from '../components/canvas/NotesCanvasWorkspace';
import { LightweightTextEditor } from '../components/editor/LightweightTextEditor';
import { tryDispatchCanvasOsDrop } from '../services/notesBridge';
import { exportTextFile } from '../services/exportTextFile';
import { appendSnapshotToCanvas, setActiveNotesPageId, subscribeNotesToast } from '../services/notesBridge';
import { editorClient } from '../services/editorClient';
import { notesClient } from '../services/notesClient';
import { publishResourceMutated } from '../services/resourceMutationBus';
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
    appendDocRef: vi.fn(),
    appendImageBlock: vi.fn(),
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

// CodeMirror 6 queries DOM Range client rects during layout measurement.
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

function makeBasePage(): NotePageSnapshot {
  return {
    page: { id: 'pg-int', section_id: 'sec-1', title: 'Integration Board', sort_order: 0, updated_at: 100 },
    viewport: { x: 0, y: 0, zoom: 1 },
    blocks: [
      {
        id: 'b-ref',
        page_id: 'pg-int',
        block_type: 'doc_ref',
        x: 20,
        y: 20,
        w: 300,
        h: 160,
        z_index: 1,
        payload_json: JSON.stringify({
          title: 'notes.md',
          viewerKind: 'text',
          excerpt: 'Important quoted architecture invariant',
          lineHint: 42,
        }),
        attachment_ids: [],
        source_uri: 'file:///D:/work/notes.md',
        anchor_json: JSON.stringify({ kind: 'text_byte_range', start_byte: 10, end_byte: 49, line_hint: 42 }),
        source_missing: false,
        fallback_text: 'Important quoted architecture invariant',
        schema_version: 1,
        updated_at: 100,
      },
      {
        id: 'b-docx',
        page_id: 'pg-int',
        block_type: 'file',
        x: 360,
        y: 20,
        w: 280,
        h: 140,
        z_index: 1,
        payload_json: JSON.stringify({
          title: 'Spec.docx',
          ext: 'docx',
          sizeBytes: 12000,
        }),
        attachment_ids: [],
        source_uri: 'file:///D:/work/Spec.docx',
        anchor_json: null,
        source_missing: false,
        fallback_text: null,
        schema_version: 1,
        updated_at: 100,
      },
      {
        id: 'b-txt',
        page_id: 'pg-int',
        block_type: 'text',
        x: 20,
        y: 220,
        w: 260,
        h: 140,
        z_index: 1,
        payload_json: JSON.stringify({ text: 'Export me to disk', bg: 'default' }),
        attachment_ids: [],
        source_uri: null,
        anchor_json: null,
        source_missing: false,
        fallback_text: null,
        schema_version: 1,
        updated_at: 100,
      },
    ],
    edges: [],
  };
}

describe('P2-08 cross-pillar integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDirtyPromptResolver(null);
    setActiveNotesPageId(null);
    vi.mocked(notesClient.savePagePatch).mockResolvedValue(undefined);
    vi.mocked(notesClient.listTree).mockResolvedValue({
      notebooks: [{ id: 'nb-1', title: 'Engineering', sort_order: 0, updated_at: 100 }],
      sections: [{ id: 'sec-1', notebook_id: 'nb-1', title: 'Phase 2', sort_order: 0, updated_at: 100 }],
      pages: [makeBasePage().page],
    });
    vi.mocked(notesClient.loadPage).mockResolvedValue(makeBasePage());
  });

  afterEach(() => {
    setDirtyPromptResolver(null);
    setActiveNotesPageId(null);
    applyLocaleToDocument(defaultManifest, 'en');
  });

  it('drops Explorer files onto canvas, hot-rebinds on ResourceMutated, handles doc_ref/file actions, and exports text block to file', async () => {
    vi.mocked(notesClient.probeFileUri).mockResolvedValue({
      uri: 'file:///D:/work/dropped.pdf',
      title: 'dropped.pdf',
      mime: 'application/pdf',
      size_bytes: 2048,
    });
    vi.mocked(editorClient.pickSaveUri).mockResolvedValue('file:///D:/work/exported.md');
    vi.mocked(editorClient.createDraft).mockResolvedValue({
      draft_id: 'd-exp',
      uri: null,
      title: 'note.md',
      content: 'Export me to disk',
      encoding: 'utf8',
      line_ending: 'lf',
      mixed_line_endings: false,
      size_bytes: 17,
      initial_line: null,
      baseline: null,
    });
    vi.mocked(editorClient.saveAs).mockResolvedValue({
      status: 'saved',
      uri: 'file:///D:/work/exported.md',
      title: 'exported.md',
      size_bytes: 17,
      baseline: null,
      conflict_diff: [],
      conflict_truncated: false,
    });

    const onJumpToRef = vi.fn();
    const onLocateInExplorer = vi.fn();
    const onEditUri = vi.fn();

    await renderWithI18n(
      <NotesCanvasWorkspace
        viewId="v-int-1"
        onJumpToRef={onJumpToRef}
        onLocateInExplorer={onLocateInExplorer}
        onEditUri={onEditUri}
      />,
    );

    await screen.findByTestId('canvas-block-docref-inner');

    // DocRef card supports jump / locate / edit; Office `.docx` FileCard hides edit.
    fireEvent.click(screen.getByTestId('canvas-docref-jump-btn'));
    expect(onJumpToRef).toHaveBeenCalledWith(
      'file:///D:/work/notes.md',
      expect.stringContaining('"line_hint":42'),
      expect.objectContaining({ excerpt: 'Important quoted architecture invariant' }),
    );
    fireEvent.click(screen.getByTestId('canvas-docref-locate-btn'));
    expect(onLocateInExplorer).toHaveBeenCalledWith('file:///D:/work/notes.md');
    fireEvent.click(screen.getByTestId('canvas-docref-edit-btn'));
    expect(onEditUri).toHaveBeenCalledWith('file:///D:/work/notes.md', 42);
    expect(screen.queryByTestId('canvas-file-edit-btn')).not.toBeInTheDocument();

    // Explorer drag payload dropped onto canvas creates a `file` block.
    const stage = screen.getByTestId('notes-canvas-stage');
    expect(stage).toHaveAttribute('data-file-canvas');
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 480));
    act(() => { expect(tryDispatchCanvasOsDrop(['file:///D:/work/dropped.pdf'], 200, 120)).toBe(true); });
    await waitFor(() => {
      expect(notesClient.probeFileUri).toHaveBeenCalledWith('file:///D:/work/dropped.pdf');
      expect(screen.getAllByTestId('canvas-block-file')).toHaveLength(2);
    });

    // ResourceMutated rename rebinds doc_ref URI, delete flags missing while keeping excerpt.
    act(() => {
      publishResourceMutated({
        event: 'resource_mutated',
        op_id: 1,
        kind: 'renamed',
        uri: 'file:///D:/work/notes.md',
        target_uri: 'file:///D:/work/renamed.md',
        is_dir: false,
        trashed: false,
      });
    });
    await waitFor(() => {
      fireEvent.click(screen.getByTestId('canvas-docref-jump-btn'));
      expect(onJumpToRef).toHaveBeenLastCalledWith(
        'file:///D:/work/renamed.md',
        expect.any(String),
        expect.objectContaining({ excerpt: 'Important quoted architecture invariant' }),
      );
    });

    act(() => {
      publishResourceMutated({
        event: 'resource_mutated',
        op_id: 2,
        kind: 'deleted',
        uri: 'file:///D:/work/renamed.md',
        target_uri: null,
        is_dir: false,
        trashed: true,
      });
    });
    expect(await screen.findByTestId('canvas-docref-missing-badge')).toBeInTheDocument();
    expect(screen.getByText('Important quoted architecture invariant')).toBeInTheDocument();

    // RichText block exports to a local file via editorClient atomic saveAs and opens editor.
    fireEvent.doubleClick(screen.getByTestId('canvas-block-text'));
    await screen.findByTestId('canvas-block-textarea');
    fireEvent.click(screen.getByTestId('richtext-export-file-btn'));
    await waitFor(() => {
      expect(editorClient.saveAs).toHaveBeenCalledWith(
        expect.objectContaining({ targetUri: 'file:///D:/work/exported.md' }),
      );
      expect(onEditUri).toHaveBeenCalledWith('file:///D:/work/exported.md', undefined, {
        forceReload: true,
      });
    });
  });

  it('sends editor excerpt and raw PNG snapshot to canvas, and aggregates canvas pages in CommandPalette', async () => {
    setActiveNotesPageId('pg-int');
    vi.mocked(notesClient.appendDocRef).mockResolvedValue({
      page_id: 'pg-int',
      block: {
        id: 'ref-snap',
        page_id: 'pg-int',
        block_type: 'doc_ref',
        x: 80,
        y: 80,
        w: 300,
        h: 156,
        z_index: 1,
        payload_json: JSON.stringify({ title: 'guide.md', excerpt: 'Line one architecture quote' }),
        attachment_ids: [],
        source_uri: 'file:///D:/work/guide.md',
        anchor_json: null,
        source_missing: false,
        fallback_text: 'Line one architecture quote',
        schema_version: 1,
        updated_at: 100,
      },
    });
    vi.mocked(notesClient.appendImageBlock).mockResolvedValue({
      page_id: 'pg-int',
      block: {
        id: 'img-snap',
        page_id: 'pg-int',
        block_type: 'image',
        x: 80,
        y: 268,
        w: 340,
        h: 260,
        z_index: 2,
        payload_json: JSON.stringify({ attachmentId: 'att-snap', mime: 'image/png', caption: '', rotation: 0 }),
        attachment_ids: ['att-snap'],
        source_uri: null,
        anchor_json: null,
        source_missing: false,
        fallback_text: null,
        schema_version: 1,
        updated_at: 101,
      },
    });

    // Editor excerpt button delegates to headless `notesClient.appendDocRef`.
    await renderWithI18n(
      <LightweightTextEditor
        viewId="v-ed-int"
        draftId="draft-int"
        initialUri="file:///D:/work/guide.md"
        initialTitle="guide.md"
        initialContent="Line one architecture quote"
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );
    fireEvent.click(screen.getByTestId('editor-more-menu-btn'));
    fireEvent.click(await screen.findByTestId('editor-excerpt-to-canvas-btn'));
    await waitFor(() => {
      expect(notesClient.appendDocRef).toHaveBeenCalledWith(
        expect.objectContaining({
          pageId: 'pg-int',
          sourceUri: 'file:///D:/work/guide.md',
        }),
      );
    });

    // Snapshot Studio bridge sends raw Uint8Array directly to headless `appendImageBlock`.
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const toast = vi.fn();
    const unsubscribe = subscribeNotesToast(toast);
    await appendSnapshotToCanvas({
      pngBytes,
      defaults: {
        defaultNotebookTitle: 'NB',
        defaultSectionTitle: 'SEC',
        defaultPageTitle: 'PG',
      },
    });
    unsubscribe();
    // The notice also says which page the picture went to (P2-55).
    expect(toast).toHaveBeenCalledWith({
      kind: 'success', messageKey: 'notes.snapshot_sent', excerpt: expect.objectContaining({ pageId: 'pg-int' }),
    });
    expect(notesClient.appendImageBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        pageId: 'pg-int',
        mime: 'image/png',
        bytes: pngBytes,
      }),
    );

    // CommandPalette aggregates canvas pages and quick-create actions.
    const onOpenNotesCanvas = vi.fn();
    const onNewDraft = vi.fn();
    await renderWithI18n(
      <CommandPalette
        open
        onClose={vi.fn()}
        tabs={[]}
        activeDocId={null}
        recentFiles={[]}
        themeIds={['system', 'light', 'dark']}
        onPickFile={vi.fn()}
        onSelectTab={vi.fn()}
        onOpenRecent={vi.fn()}
        onSetTheme={vi.fn()}
        onChangeLocale={vi.fn()}
        onOpenEntitlement={vi.fn()}
        onOpenNotesCanvas={onOpenNotesCanvas}
        onNewDraft={onNewDraft}
      />,
    );

    const pageEntry = await screen.findByText(/Integration Board — Engineering \/ Phase 2/);
    fireEvent.click(pageEntry);
    expect(onOpenNotesCanvas).toHaveBeenCalledWith('pg-int');
  });

  it('closes a temporary export draft even on an I/O failure and sends the body only once', async () => {
    vi.mocked(editorClient.pickSaveUri).mockResolvedValueOnce('file:///D:/out.md');
    vi.mocked(editorClient.createDraft).mockResolvedValueOnce({
      draft_id: 'temp', title: 'note.md', content: '', uri: null, encoding: 'utf8',
      line_ending: 'lf', mixed_line_endings: false, size_bytes: 0, baseline: null, initial_line: null,
    });
    vi.mocked(editorClient.saveAs).mockRejectedValueOnce(new Error('write'));
    await expect(exportTextFile('note.md', () => 'only copy')).rejects.toThrow('write');
    expect(editorClient.createDraft).toHaveBeenLastCalledWith({
      title: 'note.md', encoding: 'utf8', lineEnding: 'lf',
    });
    expect(editorClient.saveAs).toHaveBeenLastCalledWith(expect.objectContaining({ content: 'only copy' }));
    expect(editorClient.closeDraft).toHaveBeenCalledWith('temp');
  });
});
