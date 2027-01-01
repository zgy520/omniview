import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LightweightTextEditor } from '../components/editor/LightweightTextEditor';
import { handleFormattedBackspace, handleFormattedEnter } from '../components/editor/markdownHelpers';
import { appendCell, removeCell, rewriteCell, tableCells, type LineChange } from '../components/editor/markdownTable';
import { initI18nWithManifest } from '../i18n';
import { docClient } from '../services/docClient';
import { editorClient } from '../services/editorClient';
import { clearAllEditorSessionCaches, getEditorSessionCache, initEditorSessionCache } from '../services/editorSessionCache';
import { engineClient } from '../services/engineClient';
import { DEFAULT_EDITOR_PREFS, updateEditorPrefs } from '../services/phase2Prefs';
import { collectViewerCommands } from '../utils/commandRegistry';
import { resetDirtyGuardRegistryForTests } from '../utils/dirtyGuardRegistry';

vi.mock('../services/editorClient', () => ({
  editorClient: {
    openFile: vi.fn(),
    save: vi.fn(),
    saveAs: vi.fn(),
    diffWithDisk: vi.fn(),
    writeRecovery: vi.fn(),
    listRecoveries: vi.fn(),
    discardRecovery: vi.fn(),
    closeDraft: vi.fn(),
    pickSaveUri: vi.fn(),
    validateConfig: vi.fn(),
    formatJson: vi.fn(),
    renderMarkdownPreview: vi.fn(),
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

function saved(title: string) {
  return {
    status: 'saved' as const, uri: `file:///D:/work/${title}`, title, size_bytes: 1, baseline: null,
    conflict_diff: [], conflict_truncated: false,
  };
}

async function mountEditor(title: string, content: string, uri: string | null = `file:///D:/work/${title}`) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const ui = () => (
    <I18nextProvider i18n={i18n}>
      <div className="flex h-[520px] w-[960px] flex-col">
        <LightweightTextEditor
          viewId="v" docId={1} draftId="d" initialUri={uri} initialTitle={title}
          initialContent={content} initialEncoding="utf8" initialLineEnding="lf"
        />
      </div>
    </I18nextProvider>
  );
  const shown = render(ui());
  const view = () => EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!;
  return { ...shown, view, reopen: () => render(ui()) };
}

const applied = (line: string, change: LineChange | null) =>
  change ? line.slice(0, change.from) + change.insert + line.slice(change.to) : line;

describe('editor content safety', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    clearAllEditorSessionCaches();
    resetDirtyGuardRegistryForTests();
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    await updateEditorPrefs({ ...DEFAULT_EDITOR_PREFS });
    vi.mocked(editorClient.writeRecovery).mockResolvedValue();
    vi.mocked(editorClient.discardRecovery).mockResolvedValue();
    vi.mocked(editorClient.validateConfig).mockResolvedValue({ valid: true, diagnostics: [] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await updateEditorPrefs({ ...DEFAULT_EDITOR_PREFS });
    clearAllEditorSessionCaches();
    resetDirtyGuardRegistryForTests();
  });

  it('rewrites only the edited cell of a table line', () => {
    const edit = (line: string, col: number, value: string) => applied(line, rewriteCell(line, col, value));
    expect(edit('|  a   | b |', 0, 'xyz')).toBe('|  xyz   | b |');
    expect(edit('| a | b | extra |', 1, 'c')).toBe('| a | c | extra |');
    expect(edit('|  |  |', 1, 'x')).toBe('|  | x |');
    expect(edit('|||', 0, 'x')).toBe('| x ||');
    expect(edit('| a |', 2, 'z')).toBe('| a |  | z |');
    expect(edit('a | b', 2, 'z')).toBe('a | b | z |');
    expect(edit('| a | b |', 0, 'x|y')).toBe('| x\\|y | b |');
    expect(edit('| a | b |', 0, 'a ')).toBe('| a | b |');
    // Clearing an outer cell of a table without outer pipes must not shift its neighbours.
    for (const [line, col] of [['a | b', 0], ['a | b', 1], ['|a|b|', 0]] as const) {
      const cleared = tableCells(edit(line, col, '')).map((cell) => cell.text);
      expect(cleared).toEqual(col === 0 ? ['', 'b'] : ['a', '']);
    }
    // Whatever is typed comes back unchanged, also right before a pipe without padding.
    for (const value of ['a\\', '\\|', '**b**', '中文 emoji 🌱']) {
      for (const line of ['|a|b|', '| a | b |', 'a | b', '||b|']) {
        const cells = tableCells(edit(line, 0, value)).map((cell) => cell.text);
        expect(cells, `${value} in ${line}`).toEqual([value, 'b']);
      }
    }
    expect(applied('| :-- | --: |', appendCell('| :-- | --: |', 2, '---'))).toBe('| :-- | --: | --- |');
    expect(appendCell('| a | b | extra |', 2, '')).toBeNull();
    expect(applied('| a | b | c |', removeCell('| a | b | c |', 2))).toBe('| a | b |');
    expect(removeCell('| a |', 2)).toBeNull();
  });

  it('keeps alignment and surplus cells through cell, row and column edits, and undoes typing as one step', async () => {
    const source = '| Name | Qty |\n| :--- | ---: |\n| a | 1 |\n| b | 2 | note |';
    const { view } = await mountEditor('t.md', source);
    const lines = () => view().state.doc.toString().split('\n');
    const cell = screen.getByTestId('editor-live-table-cell-0-0') as HTMLInputElement;
    act(() => cell.focus());
    for (const value of ['ap', 'app', 'appl', 'apple']) fireEvent.input(cell, { target: { value } });
    expect(lines()).toEqual(['| Name | Qty |', '| :--- | ---: |', '| apple | 1 |', '| b | 2 | note |']);

    fireEvent.click(screen.getByTestId('editor-undo-btn'));
    expect(view().state.doc.toString()).toBe(source);
    expect(cell.value).toBe('a');
    fireEvent.keyDown(cell, { key: 'y', ctrlKey: true });
    expect(cell.value).toBe('apple');

    fireEvent.click(screen.getByTestId('editor-live-table-add-row'));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('editor-live-table-cell-0-0')));
    fireEvent.click(screen.getByTestId('editor-live-table-add-col'));
    expect(lines()).toEqual([
      '| Name | Qty |  |', '| :--- | ---: | --- |', '| apple | 1 |  |', '| b | 2 | note |', '|  |  |  |',
    ]);
    fireEvent.click(screen.getByTestId('editor-live-table-del-col'));
    fireEvent.click(screen.getByTestId('editor-live-table-del-row'));
    expect(lines()).toEqual(['| Name | Qty |', '| :--- | ---: |', '| apple | 1 |', '| b | 2 |']);
  });

  it('formats the table cell in use and not the text behind it', async () => {
    const { view } = await mountEditor('t.md', 'intro\n\n| Name | Qty |\n| --- | --- |\n| apple | 1 |\n');
    const row = () => view().state.doc.line(5).text;
    const cell = screen.getByTestId('editor-live-table-cell-0-0') as HTMLInputElement;
    act(() => { cell.focus(); cell.select(); });
    fireEvent.click(screen.getByTestId('editor-fmt-bold-btn'));
    expect(row()).toBe('| **apple** | 1 |');
    expect(cell.value.slice(cell.selectionStart!, cell.selectionEnd!)).toBe('apple');
    fireEvent.keyDown(cell, { key: 'b', ctrlKey: true });
    expect(row()).toBe('| apple | 1 |');

    fireEvent.click(screen.getByTestId('editor-fmt-link-btn'));
    expect(screen.getByTestId('editor-fmt-link-text')).toHaveValue('apple');
    act(() => screen.getByTestId('editor-fmt-link-url').focus());
    fireEvent.change(screen.getByTestId('editor-fmt-link-url'), { target: { value: 'https://a.test' } });
    fireEvent.click(screen.getByTestId('editor-fmt-link-confirm'));
    expect(row()).toBe('| [apple](https://a.test) | 1 |');
    expect(view().state.doc.line(1).text).toBe('intro');

    expect(screen.getByTestId('editor-fmt-heading-select')).toBeDisabled();
    expect(screen.getByTestId('editor-fmt-task-btn')).toBeDisabled();
    const before = view().state.doc.toString();
    act(() => collectViewerCommands(1).find((command) => command.id === 'editor.fmt_table')!.run());
    expect(view().state.doc.toString()).toBe(before);
    act(() => view().focus());
    expect(screen.getByTestId('editor-fmt-heading-select')).toBeEnabled();
  });

  it('shows scripts, sources and delimited tables as plain text', async () => {
    for (const title of ['setup.sh', 'Main.java', 'data.csv', 'app.log']) {
      const { view, unmount } = await mountEditor(title, '# Install\n| a | b |\n| --- | --- |\n| 1 | 2 |');
      expect(view().contentDOM, title).not.toHaveAttribute('data-ov-live-format');
      expect(document.querySelector('.cm-line')?.textContent, title).toBe('# Install');
      expect(screen.queryByTestId('editor-format-bar'), title).toBeNull();
      unmount();
      clearAllEditorSessionCaches();
    }
  });

  it('leaves visible markers and fenced code to ordinary editing', () => {
    const press = (run: (view: EditorView) => boolean, doc: string, anchor: number) => {
      const view = new EditorView({ state: EditorState.create({ doc, selection: { anchor } }) });
      const handled = run(view);
      const text = view.state.doc.toString();
      view.destroy();
      return handled ? text : null;
    };
    expect(press(handleFormattedBackspace, '12. item', 2)).toBeNull();
    expect(press(handleFormattedBackspace, '12. item', 4)).toBe('item');
    expect(press(handleFormattedBackspace, 'a\n- item', 2)).toBeNull();
    expect(press(handleFormattedBackspace, '- [ ] item', 6)).toBe('item');
    expect(press(handleFormattedBackspace, '# title', 0)).toBe('title');
    const fenced = '```sh\n# note\n- x\n```\n# title';
    expect(press(handleFormattedBackspace, fenced, 6)).toBeNull();
    expect(press(handleFormattedBackspace, fenced, 8)).toBeNull();
    expect(press(handleFormattedEnter, fenced, 16)).toBeNull();
    expect(press(handleFormattedBackspace, fenced, fenced.lastIndexOf('title'))).toBe('```sh\n# note\n- x\n```\ntitle');
  });

  it('keeps caret and unrelated lines in place when saving trims whitespace', async () => {
    await updateEditorPrefs({ trimTrailingWhitespaceOnSave: true });
    vi.mocked(editorClient.save).mockResolvedValue(saved('h.ts'));
    const { view } = await mountEditor('h.ts', 'one  \ntwo\nthree ');
    act(() => view().dispatch({ selection: { anchor: 8 } }));
    fireEvent.click(screen.getByTestId('editor-save-btn'));
    await waitFor(() => expect(editorClient.save).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'one\ntwo\nthree' }),
    ));
    expect(view().state.selection.main.head).toBe(6);
  });

  it('finishes a pending automatic save after the tab was left, and the reopened editor knows', async () => {
    await updateEditorPrefs({ autoSave: true });
    let finish!: () => void;
    vi.mocked(editorClient.save).mockImplementation(() => new Promise((resolve) => {
      finish = () => resolve(saved('a.ts'));
    }));
    const { view, unmount, reopen } = await mountEditor('a.ts', 'start');
    initEditorSessionCache(getEditorSessionCache('d')!);
    act(() => view().dispatch({ changes: { from: 5, insert: ' EDITED' } }));
    unmount();
    await waitFor(() => expect(editorClient.save).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'start EDITED' }),
    ));
    reopen();
    expect(screen.getByTestId('editor-save-btn')).toHaveClass('ov-btn-ghost-active');
    await act(async () => finish());
    expect(screen.getByTestId('editor-save-btn')).not.toHaveClass('ov-btn-ghost-active');
    expect(getEditorSessionCache('d')?.dirty).toBe(false);
    // Undoing past the save differs from the disk again.
    fireEvent.click(screen.getByTestId('editor-undo-btn'));
    expect(screen.getByTestId('editor-save-btn')).toHaveClass('ov-btn-ghost-active');
  });

  it('tells of an outside change, once per version, and not of the original after saving elsewhere', async () => {
    const baseline = { size_bytes: 5, modified_unix_nanos: '1700000000000000000' };
    const status = { availability: 'available', size_bytes: 9, modified_at: 1700000005000 };
    const probe = vi.spyOn(docClient, 'docGetResourceStatus').mockImplementation(async () => ({ ...status }) as never);
    const i18n = await initI18nWithManifest(undefined, undefined, 'de');
    const title = `${'sehr_langer_dateiname_'.repeat(8)}.ts`;
    const common = {
      viewId: 'v', docId: 1, draftId: 'd', encoding: 'utf8', lineEnding: 'lf', dirty: false, missing: false,
      savedAny: false, wordWrap: false, fontSize: 13, mdPreviewOpen: false, autoSave: false,
    } as const;
    initEditorSessionCache({ ...common, uri: `file:///D:/work/${title}`, title, content: 'start', diskBaseline: baseline });
    render(
      <I18nextProvider i18n={i18n}>
        <div className="flex h-[520px] w-[480px] flex-col">
          <LightweightTextEditor
            viewId="v" docId={1} draftId="d" initialUri={`file:///D:/work/${title}`} initialTitle={title}
            initialContent="start" initialEncoding="utf8" initialLineEnding="lf" onReloadedSession={vi.fn()}
          />
        </div>
      </I18nextProvider>,
    );
    const returnToWindow = async () => {
      const calls = probe.mock.calls.length;
      fireEvent(window, new Event('focus'));
      await waitFor(() => expect(probe.mock.calls.length).toBeGreaterThan(calls));
      await act(async () => {});
    };
    const notice = () => screen.queryByTestId('editor-disk-notice');
    await waitFor(() => expect(notice()).toHaveAttribute('data-change-kind', 'modified'));
    fireEvent.click(screen.getByTestId('editor-disk-ignore'));
    await returnToWindow();
    expect(notice()).toBeNull();
    status.size_bytes = 12;
    await returnToWindow();
    expect(notice()).not.toBeNull();

    vi.mocked(editorClient.pickSaveUri).mockResolvedValue('file:///D:/work/copy.ts');
    vi.mocked(editorClient.saveAs).mockResolvedValue({ ...saved('copy.ts'), baseline });
    fireEvent.click(screen.getByTestId('editor-more-menu-btn'));
    fireEvent.click(await screen.findByTestId('editor-save-as-btn'));
    await waitFor(() => expect(editorClient.saveAs).toHaveBeenCalled());
    await waitFor(() => expect(notice()).toBeNull());
    const calls = probe.mock.calls.length;
    fireEvent(window, new Event('focus'));
    await act(async () => {});
    expect(probe.mock.calls.length).toBe(calls);
    probe.mockRestore();
  });

  it('does not save on leaving while automatic saving is off', async () => {
    const { view, unmount } = await mountEditor('a.ts', 'start');
    act(() => view().dispatch({ changes: { from: 5, insert: '!' } }));
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(editorClient.save).not.toHaveBeenCalled();
    expect(getEditorSessionCache('d')?.dirty).toBe(true);
  });
});
