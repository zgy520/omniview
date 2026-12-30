import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { EditorView } from '@codemirror/view';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { LightweightTextEditor } from '../components/editor/LightweightTextEditor';
import { DirtyCloseDialog } from '../components/DirtyCloseDialog';
import { buildExplorerContextActions } from '../components/explorer/contextActions';
import { getEditorSessionCache, removeEditorSessionCache } from '../services/editorSessionCache';
import { editorClient } from '../services/editorClient';
import { publishResourceMutated } from '../services/resourceMutationBus';
import {
  confirmCloseViews,
  hasDirtyViews,
  registerDirtyGuard,
  setDirtyPromptResolver,
} from '../utils/dirtyGuardRegistry';

vi.mock('../services/editorClient', () => ({
  editorClient: {
    openFile: vi.fn(),
    createDraft: vi.fn(),
    save: vi.fn(),
    saveAs: vi.fn(),
    diffWithDisk: vi.fn(),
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

describe('P2-04 LightweightTextEditor & dirty close guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDirtyPromptResolver(null);
  });

  afterEach(() => {
    setDirtyPromptResolver(null);
    applyLocaleToDocument(defaultManifest, 'en');
  });

  it('keeps an oversized edit dirty and editable after a rejected save', async () => {
    vi.mocked(editorClient.save).mockRejectedValueOnce({
      code: 'INTERNAL_ERROR', params: { reason: 'file_too_large' }, recoverable: true,
    });
    const app = await renderWithI18n(
      <LightweightTextEditor viewId="oversize" draftId="oversize" initialDirty
        initialUri="file:///D:/large.txt" initialTitle="large.txt" initialContent="edited"
        initialEncoding="utf8" initialLineEnding="lf" />
    );
    try {
      fireEvent.click(screen.getByTestId('editor-save-btn'));
      expect(await screen.findByTestId('editor-save-error')).toHaveTextContent('Not saved. Reduce the content to 16 MiB');
      const view = EditorView.findFromDOM(app.container.querySelector<HTMLElement>('.cm-editor')!)!;
      expect(view.state.readOnly).toBe(false);
      expect(view.state.doc.toString()).toBe('edited');
      expect(getEditorSessionCache('oversize')?.dirty).toBe(true);
    } finally {
      app.unmount();
      removeEditorSessionCache('oversize');
    }
  });

  it('never saves the initial content when a Save As dialog outlives its editor', async () => {
    let choose!: (uri: string) => void;
    vi.mocked(editorClient.pickSaveUri).mockImplementationOnce(() => new Promise(resolve => { choose = resolve; }));
    const app = await renderWithI18n(
      <LightweightTextEditor viewId="picker" draftId="picker" initialUri={null}
        initialTitle="new.txt" initialContent="first" initialEncoding="utf8" initialLineEnding="lf" />
    );
    try {
      const view = EditorView.findFromDOM(app.container.querySelector<HTMLElement>('.cm-editor')!)!;
      act(() => view.dispatch({ changes: { from: 5, insert: ' edit' } }));
      fireEvent.click(screen.getByTestId('editor-save-btn'));
      app.unmount();
      await act(async () => choose('file:///D:/saved.txt'));
      expect(editorClient.saveAs).not.toHaveBeenCalled();
      expect(getEditorSessionCache('picker')).toMatchObject({ dirty: true, content: 'first edit' });
    } finally {
      removeEditorSessionCache('picker');
    }
  });

  it('rejects a stale background close acknowledgement after the file is detached', async () => {
    const app = await renderWithI18n(
      <LightweightTextEditor viewId="hidden-close" draftId="hidden-close" initialDirty
        initialUri="file:///D:/tmp.txt" initialTitle="tmp.txt" initialContent="sent"
        initialEncoding="utf8" initialLineEnding="lf" />
    );
    app.unmount();
    setDirtyPromptResolver(async () => 'save');
    vi.mocked(editorClient.save).mockImplementationOnce(async () => {
      publishResourceMutated({
        event: 'resource_mutated', kind: 'deleted', op_id: 3, uri: 'file:///D:/tmp.txt',
        target_uri: null, is_dir: false, trashed: true,
      });
      return {
        status: 'saved', uri: 'file:///D:/tmp.txt', title: 'tmp.txt', size_bytes: 4,
        baseline: null, conflict_diff: [], conflict_truncated: false,
      };
    });
    try {
      expect(await confirmCloseViews(['hidden-close'], 'window')).toBe(false);
      expect(editorClient.save).toHaveBeenCalledOnce();
      expect(getEditorSessionCache('hidden-close')).toMatchObject({ dirty: true, missing: true });
    } finally {
      removeEditorSessionCache('hidden-close');
    }
  });

  it('persists the latest hidden draft without requiring another input', async () => {
    const app = await renderWithI18n(
      <LightweightTextEditor viewId="wal-hidden" draftId="wal-hidden"
        initialUri="file:///D:/a.txt" initialTitle="a.txt" initialContent="buffer"
        initialEncoding="utf8" initialLineEnding="lf" />
    );
    vi.useFakeTimers();
    try {
      fireEvent.change(screen.getByTestId('editor-eol-select'), { target: { value: 'crlf' } });
      app.unmount();
      await vi.advanceTimersByTimeAsync(3000);
      expect(getEditorSessionCache('wal-hidden')?.dirty).toBe(true);
      expect(editorClient.writeRecovery).toHaveBeenCalledWith(expect.objectContaining({
        draftId: 'wal-hidden', content: 'buffer', lineEnding: 'crlf',
      }));
    } finally {
      vi.useRealTimers();
      removeEditorSessionCache('wal-hidden');
    }
  });

  it('keeps edits made while the save response is in flight dirty', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(editorClient.save).mockImplementationOnce(async () => {
      await pending;
      return {
        status: 'saved', uri: 'file:///D:/a.txt', title: 'a.txt', size_bytes: 1,
        baseline: null, conflict_diff: [], conflict_truncated: false,
      };
    });
    await renderWithI18n(
      <LightweightTextEditor viewId="save-race" draftId="save-race"
        initialUri="file:///D:/a.txt" initialTitle="a.txt" initialContent="a"
        initialEncoding="utf8" initialLineEnding="lf" initialDirty />
    );
    fireEvent.click(screen.getByTestId('editor-save-btn'));
    fireEvent.change(screen.getByTestId('editor-eol-select'), { target: { value: 'crlf' } });
    await act(async () => { finish(); await pending; });
    expect(hasDirtyViews(['save-race'])).toBe(true);
  });

  it('guards typing after a save that finished behind a remounted editor', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(editorClient.save).mockImplementationOnce(async () => {
      await pending;
      return {
        status: 'saved', uri: 'file:///D:/a.txt', title: 'a.txt', size_bytes: 1,
        baseline: null, conflict_diff: [], conflict_truncated: false,
      };
    });
    const editor = (
      <LightweightTextEditor viewId="save-remount" draftId="save-remount"
        initialUri="file:///D:/a.txt" initialTitle="a.txt" initialContent="a"
        initialEncoding="utf8" initialLineEnding="lf" initialDirty />
    );
    const first = await renderWithI18n(editor);
    fireEvent.click(screen.getByTestId('editor-save-btn'));
    first.unmount();
    const second = await renderWithI18n(editor);
    await act(async () => { finish(); await pending; });
    expect(hasDirtyViews(['save-remount'])).toBe(false);

    const view = EditorView.findFromDOM(second.container.querySelector<HTMLElement>('.cm-editor')!)!;
    act(() => view.dispatch({ changes: { from: 0, insert: 'later ' } }));
    expect(hasDirtyViews(['save-remount'])).toBe(true);
    second.unmount();
    removeEditorSessionCache('save-remount');
  });

  it('mounts CodeMirror 6, saves cleanly, and handles OCC conflict modal actions', async () => {
    vi.mocked(editorClient.save)
      .mockResolvedValueOnce({
        status: 'conflict',
        uri: 'file:///D:/work/note.md',
        title: 'note.md',
        size_bytes: 20,
        baseline: null,
        conflict_diff: [
          { kind: 'delete', left_line: 1, right_line: null, text: 'disk line' },
          { kind: 'insert', left_line: null, right_line: 1, text: 'local line' },
        ],
        conflict_truncated: false,
      })
      .mockResolvedValueOnce({
        status: 'saved',
        uri: 'file:///D:/work/note.md',
        title: 'note.md',
        size_bytes: 20,
        baseline: null,
        conflict_diff: [],
        conflict_truncated: false,
      });

    const onSavedUri = vi.fn();
    await renderWithI18n(
      <LightweightTextEditor
        viewId="v-ed-1"
        draftId="draft-1"
        initialUri="file:///D:/work/note.md"
        initialTitle="note.md"
        initialContent="hello world"
        initialEncoding="utf8"
        initialLineEnding="lf"
        onSavedUri={onSavedUri}
      />,
    );

    expect(screen.getByTestId('lightweight-text-editor')).toBeInTheDocument();
    // Redundant filename was removed from the editor docbar; the CodeMirror surface carries aria-label.
    expect(screen.getByLabelText('note.md')).toBeInTheDocument();

    // Switching encoding marks the view dirty.
    fireEvent.change(screen.getByTestId('editor-encoding-select'), {
      target: { value: 'gb18030' },
    });
    expect(hasDirtyViews(['v-ed-1'])).toBe(true);

    // Save triggers OCC conflict dialog showing diff rows.
    fireEvent.click(screen.getByTestId('editor-save-btn'));
    const modal = await screen.findByTestId('editor-conflict-modal');
    expect(modal.textContent).toContain('disk line');
    expect(modal.textContent).toContain('local line');

    // Force overwrite succeeds and clears dirty state.
    fireEvent.click(screen.getByTestId('editor-conflict-force-overwrite'));
    await waitFor(() => {
      expect(editorClient.save).toHaveBeenLastCalledWith(
        expect.objectContaining({
          draftId: 'draft-1',
          encoding: 'gb18030',
          forceOverwrite: true,
        }),
      );
    });
    await waitFor(() => {
      expect(hasDirtyViews(['v-ed-1'])).toBe(false);
    });
    expect(onSavedUri).toHaveBeenCalledWith('file:///D:/work/note.md', 'note.md', 20);
  });

  it('hot-rebinds title on rename and shows rescue banner on delete without closing', async () => {
    await renderWithI18n(
      <LightweightTextEditor
        viewId="v-ed-2"
        draftId="draft-2"
        initialUri="file:///D:/work/sub/doc.txt"
        initialTitle="doc.txt"
        initialContent="precious edits"
        initialEncoding="utf8"
        initialLineEnding="crlf"
      />,
    );

    act(() => {
      publishResourceMutated({
        event: 'resource_mutated',
        op_id: 1,
        kind: 'renamed',
        uri: 'file:///D:/work/sub/doc.txt',
        target_uri: 'file:///D:/work/sub/renamed.txt',
        is_dir: false,
        trashed: false,
      });
    });
    await waitFor(() => {
      expect(screen.getByLabelText('renamed.txt')).toBeInTheDocument();
    });

    act(() => {
      publishResourceMutated({
        event: 'resource_mutated',
        op_id: 2,
        kind: 'deleted',
        uri: 'file:///D:/work/sub/renamed.txt',
        target_uri: null,
        is_dir: false,
        trashed: true,
      });
    });
    expect(await screen.findByTestId('editor-missing-banner')).toBeInTheDocument();
  });

  it('DirtyCloseDialog resolves save / discard / cancel with confirmCloseViews', async () => {
    const saveMock = vi.fn().mockResolvedValue(true);
    const discardMock = vi.fn();
    const unreg = registerDirtyGuard({
      viewId: 'v-dirty',
      isDirty: () => true,
      getTitle: () => 'unsaved.md',
      save: saveMock,
      discard: discardMock,
    });

    const onResolve = vi.fn();
    await renderWithI18n(
      <DirtyCloseDialog
        entries={[{ viewId: 'v-dirty', title: 'unsaved.md' }]}
        reason="tab"
        onResolve={onResolve}
      />,
    );
    fireEvent.click(screen.getByTestId('dirty-close-save'));
    expect(onResolve).toHaveBeenCalledWith('save');

    setDirtyPromptResolver(async () => 'discard');
    expect(await confirmCloseViews(['v-dirty'], 'tab')).toBe(true);
    expect(discardMock).toHaveBeenCalledTimes(1);

    setDirtyPromptResolver(async () => 'cancel');
    expect(await confirmCloseViews(['v-dirty'], 'window')).toBe(false);
    unreg();
  });

  it('unlocks Explorer edit action only for lightweight-editable files (excludes Office/PDF)', () => {
    const mdActions = buildExplorerContextActions({
      selectedCount: 1,
      isFile: true,
      name: 'README.md',
      writable: true,
      editEnabled: true,
    });
    expect(mdActions.some((a) => a.id === 'edit')).toBe(true);

    for (const nonEditable of ['report.docx', 'sheet.xlsx', 'deck.pptx', 'paper.pdf', 'book.epub']) {
      const actions = buildExplorerContextActions({
        selectedCount: 1,
        isFile: true,
        name: nonEditable,
        writable: true,
        editEnabled: true,
      });
      expect(actions.some((a) => a.id === 'edit'), nonEditable).toBe(false);
    }
  });

  it('does not steal focus on mount when autoFocus is false', async () => {
    const externalBtn = document.createElement('button');
    externalBtn.textContent = 'External Focus';
    document.body.appendChild(externalBtn);
    externalBtn.focus();
    expect(document.activeElement).toBe(externalBtn);
    try {
      await renderWithI18n(
        <LightweightTextEditor
          viewId="v-no-autofocus"
          docId={42}
          draftId="draft-no-autofocus"
          initialUri="file:///D:/work/sample.txt"
          initialTitle="sample.txt"
          initialContent="hello world"
          initialEncoding="utf8"
          initialLineEnding="lf"
          autoFocus={false}
        />,
      );
      expect(await screen.findByTestId('lightweight-text-editor')).toBeInTheDocument();
      expect(document.activeElement).toBe(externalBtn);
    } finally {
      externalBtn.remove();
    }
  });

  it('clears dirty state when undoing back to the original content or reverting encoding', async () => {
    const app = await renderWithI18n(
      <LightweightTextEditor
        viewId="v-undo-clean"
        draftId="draft-undo-clean"
        initialUri="file:///D:/work/undo.txt"
        initialTitle="undo.txt"
        initialContent="hello"
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );
    try {
      const view = EditorView.findFromDOM(app.container.querySelector<HTMLElement>('.cm-editor')!)!;
      act(() => {
        view.dispatch({ changes: { from: 5, insert: '!' } });
      });
      expect(getEditorSessionCache('draft-undo-clean')?.dirty).toBe(true);
      act(() => {
        fireEvent.click(screen.getByTestId('editor-undo-btn'));
      });
      expect(view.state.doc.toString()).toBe('hello');
      expect(getEditorSessionCache('draft-undo-clean')?.dirty).toBe(false);

      fireEvent.change(screen.getByTestId('editor-eol-select'), { target: { value: 'crlf' } });
      expect(getEditorSessionCache('draft-undo-clean')?.dirty).toBe(true);
      fireEvent.change(screen.getByTestId('editor-eol-select'), { target: { value: 'lf' } });
      expect(getEditorSessionCache('draft-undo-clean')?.dirty).toBe(false);
    } finally {
      app.unmount();
      removeEditorSessionCache('draft-undo-clean');
    }
  });

  it('shows format-only notice in diff modal when only encoding or EOL changed and hides excerpt on untitled drafts', async () => {
    vi.mocked(editorClient.diffWithDisk).mockResolvedValueOnce({
      has_changes: true,
      disk_missing: false,
      rows: [],
      truncated: false,
    });
    const app = await renderWithI18n(
      <LightweightTextEditor
        viewId="v-format-diff"
        draftId="draft-format-diff"
        initialUri="file:///D:/work/eol.txt"
        initialTitle="eol.txt"
        initialContent="a\nb"
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );
    try {
      fireEvent.click(screen.getByTestId('editor-more-menu-btn'));
      fireEvent.click(screen.getByTestId('editor-view-diff-btn'));
      expect(await screen.findByTestId('editor-diff-format-only')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('editor-conflict-cancel'));
    } finally {
      app.unmount();
      removeEditorSessionCache('draft-format-diff');
    }

    const untitled = await renderWithI18n(
      <LightweightTextEditor
        viewId="v-untitled-ctx"
        draftId="draft-untitled-ctx"
        initialUri={null}
        initialTitle="untitled.txt"
        initialContent="selected text"
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );
    try {
      const view = EditorView.findFromDOM(untitled.container.querySelector<HTMLElement>('.cm-editor')!)!;
      view.dispatch({ selection: { anchor: 0, head: 8 } });
      fireEvent.contextMenu(untitled.container.querySelector<HTMLElement>('.cm-editor')!.parentElement!);
      expect(await screen.findByTestId('editor-context-menu')).toBeInTheDocument();
      expect(screen.queryByTestId('editor-ctx-excerpt')).toBeNull();
    } finally {
      untitled.unmount();
      removeEditorSessionCache('draft-untitled-ctx');
    }
  });
});
