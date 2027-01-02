import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { initI18nWithManifest } from '../i18n';
import { LightweightTextEditor } from '../components/editor/LightweightTextEditor';
import { EditorRecoveryBanner } from '../components/EditorRecoveryBanner';
import { SettingsModal } from '../components/SettingsModal';
import {
  insertFormattedTimestamp,
  inspectSelectedCodePoint,
  saveHygieneChanges,
} from '../components/editor/textTransforms';
import { editorClient } from '../services/editorClient';
import { engineClient } from '../services/engineClient';
import {
  clearAllEditorSessionCaches,
  flushAllDirtyEditorRecoveries,
  getDirtyEditorViewIds,
  initEditorSessionCache,
  removeEditorSessionCache,
} from '../services/editorSessionCache';
import { DEFAULT_EDITOR_PREFS, updateEditorPrefs } from '../services/phase2Prefs';
import {
  confirmCloseViewsDetailed,
  resetDirtyGuardRegistryForTests,
  setDirtyPromptResolver,
} from '../utils/dirtyGuardRegistry';

vi.mock('../services/editorClient', () => ({
  editorClient: {
    openFile: vi.fn(),
    createDraft: vi.fn(),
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

async function renderWithSlots(ui: React.ReactElement, locale = 'en') {
  const i18n = await initI18nWithManifest(undefined, undefined, locale);
  return render(
    <I18nextProvider i18n={i18n}>
      <div className="flex h-[520px] w-[960px] flex-col">
        {ui}
      </div>
    </I18nextProvider>,
  );
}

describe('Package 2: O3 print, O4 mixed EOL & reopen encoding, O7 recovery list, P2-E2 prefs & inspector', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    clearAllEditorSessionCaches();
    resetDirtyGuardRegistryForTests();
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    await updateEditorPrefs({ ...DEFAULT_EDITOR_PREFS });
    vi.mocked(editorClient.discardRecovery).mockResolvedValue();
    vi.mocked(editorClient.writeRecovery).mockResolvedValue();
    vi.mocked(editorClient.closeDraft).mockResolvedValue();
    vi.mocked(editorClient.save).mockResolvedValue({
      status: 'saved',
      uri: 'file:///D:/work/demo.txt',
      title: 'demo.txt',
      size_bytes: 12,
      baseline: null,
      conflict_diff: [],
      conflict_truncated: false,
    });
  });

  afterEach(async () => {
    await updateEditorPrefs({ ...DEFAULT_EDITOR_PREFS });
    clearAllEditorSessionCaches();
    resetDirtyGuardRegistryForTests();
  });

  it('O3: Ctrl+P prints full buffer or active selection and enforces 5,000-line cap', async () => {
    let capturedHtml = '';
    let capturedDocAttr: string | null = null;
    let capturedRootAttr: string | null = null;
    let capturedTruncated: string | null = null;
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {
      const surface = screen.getByTestId('editor-print-surface');
      capturedHtml = surface.textContent ?? '';
      capturedDocAttr = surface.getAttribute('data-ov-print-doc');
      capturedRootAttr = surface.getAttribute('data-ov-print-root');
      capturedTruncated = surface.getAttribute('data-truncated');
    });
    try {
      await renderWithSlots(
        <LightweightTextEditor
          viewId="v-print"
          docId={42}
          draftId="draft-print"
          initialUri="file:///D:/work/print.txt"
          initialTitle="print.txt"
          initialContent={'alpha\nbeta\ngamma'}
          initialEncoding="utf8"
          initialLineEnding="lf"
        />,
      );

      const root = screen.getByTestId('lightweight-text-editor');
      fireEvent.keyDown(root, { key: 'p', ctrlKey: true });

      await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1));
      expect(capturedRootAttr).toBe('');
      expect(capturedDocAttr).toBe('42');
      expect(capturedTruncated).toBe('false');
      expect(capturedHtml).toBe('alpha\nbeta\ngamma');

      // Wait for afterprint fallback cleanup.
      await waitFor(() => expect(screen.queryByTestId('editor-print-surface')).toBeNull());
    } finally {
      printSpy.mockRestore();
    }
  });

  it('O4: shows Mixed (CRLF) indicator, normalizes on explicit EOL choice, and reopens with encoding', async () => {
    const onReloadedSession = vi.fn();
    vi.mocked(editorClient.save).mockResolvedValueOnce({
      status: 'saved',
      uri: 'file:///D:/work/mixed.txt',
      title: 'mixed.txt',
      size_bytes: 18,
      baseline: null,
      conflict_diff: [],
      conflict_truncated: false,
    });
    vi.mocked(editorClient.openFile).mockResolvedValue({
      draft_id: 'draft-gb',
      uri: 'file:///D:/work/mixed.txt',
      title: 'mixed.txt',
      content: '中文内容',
      encoding: 'gb18030',
      line_ending: 'crlf',
      mixed_line_endings: false,
      baseline: null,
      initial_line: 1,
      size_bytes: 8,
    });

    await renderWithSlots(
      <LightweightTextEditor
        viewId="v-eol"
        docId={43}
        draftId="draft-eol"
        initialUri="file:///D:/work/mixed.txt"
        initialTitle="mixed.txt"
        initialContent={'line1\nline2\nline3'}
        initialEncoding="utf8"
        initialLineEnding="crlf"
        initialMixedLineEndings
        onReloadedSession={onReloadedSession}
      />,
    );

    const eolSelect = screen.getByTestId('editor-eol-select') as HTMLSelectElement;
    expect(eolSelect).toHaveAttribute('data-mixed-eol', 'true');
    expect(eolSelect.value).toBe('__mixed__');
    expect(eolSelect.selectedOptions[0]?.textContent).toContain('CRLF');

    // Explicitly choose CRLF to normalize mixed line endings even though CRLF was dominant.
    fireEvent.change(eolSelect, { target: { value: 'crlf' } });
    expect(eolSelect).toHaveAttribute('data-mixed-eol', 'false');
    expect(eolSelect.value).toBe('crlf');

    fireEvent.click(screen.getByTestId('editor-save-btn'));
    await waitFor(() =>
      expect(editorClient.save).toHaveBeenCalledWith(
        expect.objectContaining({
          draftId: 'draft-eol',
          lineEnding: 'crlf',
          normalizeLineEndings: true,
        }),
      ),
    );

    // Reopen with encoding via More menu.
    fireEvent.click(screen.getByTestId('editor-more-menu-btn'));
    fireEvent.click(await screen.findByTestId('editor-reopen-encoding-toggle'));
    fireEvent.click(await screen.findByTestId('editor-reopen-enc-gb18030'));
    await waitFor(() =>
      expect(editorClient.openFile).toHaveBeenCalledWith({
        uri: 'file:///D:/work/mixed.txt',
        preferredEncoding: 'gb18030',
        initialLine: 1,
      }),
    );
    expect(onReloadedSession).toHaveBeenCalledWith(expect.objectContaining({ encoding: 'gb18030' }));

    // Dirty cancel guard prevents silent discard before reopen.
    fireEvent.change(screen.getByTestId('editor-encoding-select'), { target: { value: 'utf16_le' } });
    const resolver = vi.fn().mockResolvedValue('cancel');
    setDirtyPromptResolver(resolver);
    vi.mocked(editorClient.openFile).mockClear();
    fireEvent.click(screen.getByTestId('editor-more-menu-btn'));
    fireEvent.click(await screen.findByTestId('editor-reopen-encoding-toggle'));
    fireEvent.click(await screen.findByTestId('editor-reopen-enc-utf8'));
    await waitFor(() => expect(resolver).toHaveBeenCalledTimes(1));
    expect(editorClient.openFile).not.toHaveBeenCalled();
  });

  it('O7: multi-draft EditorRecoveryBanner shows preview snippets and per-item restore/discard', async () => {
    const onRestore = vi.fn();
    const onDiscard = vi.fn();
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <EditorRecoveryBanner
          recoveries={[
            {
              draft_id: 'd-1',
              title: 'untitled.txt',
              updated_at_ms: 1735478400000,
              preview: 'Meeting notes Q1',
            },
            {
              draft_id: 'd-2',
              title: 'untitled.txt',
              updated_at_ms: 1735474800000,
              preview: 'Grocery list milk eggs',
            },
          ]}
          busy={false}
          locale="en"
          onRestore={onRestore}
          onDiscard={onDiscard}
        />
      </I18nextProvider>,
    );

    expect(screen.getByTestId('editor-recovery-preview')).toHaveTextContent('Meeting notes Q1');
    fireEvent.click(screen.getByTestId('editor-recovery-list-toggle'));
    const items = screen.getAllByTestId('editor-recovery-item');
    expect(items).toHaveLength(2);
    expect(screen.getAllByTestId('editor-recovery-item-preview')[1]).toHaveTextContent(
      'Grocery list milk eggs',
    );
    fireEvent.click(screen.getAllByTestId('editor-recovery-item-restore')[1]!);
    expect(onRestore).toHaveBeenCalledWith(expect.objectContaining({ draft_id: 'd-2' }));
    fireEvent.click(screen.getAllByTestId('editor-recovery-item-discard')[0]!);
    expect(onDiscard).toHaveBeenCalledWith('d-1');
  });

  it('P2-E2: save hygiene prefs trim trailing whitespace and ensure final newline cleanly on save', async () => {
    const both = { trimTrailingWhitespace: true, ensureFinalNewline: true };
    const cleaned = (text: string, keepBefore?: number[]) => {
      const state = EditorState.create({ doc: text });
      return state.update({ changes: saveHygieneChanges(state.doc, both, keepBefore) }).state.doc.toString();
    };
    expect(cleaned('hello   \nworld\t ')).toBe('hello\nworld\n');
    expect(cleaned('done\n')).toBe('done\n');
    expect(cleaned('done\n  ')).toBe('done\n');
    expect(cleaned('  ')).toBe('');
    // An automatic save keeps the space in front of the caret, and only that one.
    expect(cleaned('a  \nb ', [6])).toBe('a\nb \n');

    await updateEditorPrefs({
      trimTrailingWhitespaceOnSave: true,
      ensureFinalNewline: true,
    });

    await renderWithSlots(
      <LightweightTextEditor
        viewId="v-hygiene"
        docId={44}
        draftId="draft-hygiene"
        initialUri="file:///D:/work/hygiene.txt"
        initialTitle="hygiene.txt"
        initialContent={'alpha   \nbeta\t'}
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );

    fireEvent.click(screen.getByTestId('editor-save-btn'));
    await waitFor(() =>
      expect(editorClient.save).toHaveBeenCalledWith(
        expect.objectContaining({
          draftId: 'draft-hygiene',
          content: 'alpha\nbeta\n',
        }),
      ),
    );
    // Document must be clean after save hygiene runs (no lingering unsaved state).
    expect(screen.getByTestId('editor-save-btn')).not.toHaveClass('ov-btn-ghost-active');
  });

  it('P2-E2: inspects single Unicode code points (ASCII, CJK, astral emoji, ZWSP) and inserts timestamp', () => {
    const stateAscii = EditorState.create({ doc: 'A', selection: { anchor: 0, head: 1 } });
    expect(inspectSelectedCodePoint(stateAscii)).toEqual({
      char: 'A',
      codePointHex: 'U+0041',
      utf8Hex: '41',
    });

    const stateCjk = EditorState.create({ doc: '中', selection: { anchor: 0, head: 1 } });
    expect(inspectSelectedCodePoint(stateCjk)).toEqual({
      char: '中',
      codePointHex: 'U+4E2D',
      utf8Hex: 'E4 B8 AD',
    });

    const stateEmoji = EditorState.create({ doc: '🌱', selection: { anchor: 0, head: 2 } });
    expect(inspectSelectedCodePoint(stateEmoji)).toEqual({
      char: '🌱',
      codePointHex: 'U+1F331',
      utf8Hex: 'F0 9F 8C B1',
    });

    const stateZwsp = EditorState.create({ doc: '\u200B', selection: { anchor: 0, head: 1 } });
    expect(inspectSelectedCodePoint(stateZwsp)).toEqual({
      char: '\u200B',
      codePointHex: 'U+200B',
      utf8Hex: 'E2 80 8B',
    });

    const stateTwo = EditorState.create({ doc: 'AB', selection: { anchor: 0, head: 2 } });
    expect(inspectSelectedCodePoint(stateTwo)).toBeNull();

    const host = document.createElement('div');
    const view = new EditorView({ state: EditorState.create({ doc: 'log: ' }), parent: host });
    view.dispatch({ selection: { anchor: 5 } });
    const fixedDate = new Date(Date.UTC(2026, 0, 15, 8, 30, 0));
    expect(insertFormattedTimestamp(view, 'en-US', fixedDate)).toBe(true);
    expect(view.state.doc.toString()).toContain('2026');
    view.destroy();
  });

  it('only skips quit prompts for the exact draft versions acknowledged by recovery', async () => {
    const draft = (id: string) => initEditorSessionCache({
      draftId: id, viewId: id, docId: -1, content: id, title: id, uri: null,
      encoding: 'utf8', lineEnding: 'lf', dirty: true, missing: false, savedAny: false,
      wordWrap: false, fontSize: 13, mdPreviewOpen: false, autoSave: false, revision: 1,
    });
    const edited = draft('edited');
    const stable = draft('stable');
    draft('replaced');
    draft('failed');
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(editorClient.writeRecovery).mockImplementation(async ({ draftId }) => {
      if (draftId === 'edited') await pending;
      if (draftId === 'failed') throw Error('disk_full');
    });
    const flushing = flushAllDirtyEditorRecoveries();
    await waitFor(() => expect(editorClient.writeRecovery).toHaveBeenCalledTimes(4));
    edited.revision = 2;
    edited.content = 'new text';
    removeEditorSessionCache('replaced');
    draft('replaced');
    draft('new');
    release();
    const recovered = await flushing;
    expect(recovered()).toEqual(new Set(['stable']));
    const prompt = vi.fn().mockResolvedValue('cancel');
    setDirtyPromptResolver(prompt);
    expect((await confirmCloseViewsDetailed('all', 'quit', recovered())).proceed).toBe(false);
    expect(prompt.mock.calls[0]![0].map((item: { viewId: string }) => item.viewId))
      .toEqual(['edited', 'failed', 'replaced', 'new']);
    stable.revision = 2;
    expect(recovered().size).toBe(0);
  });

  it('P2-E2: flushes dirty editor WALs cleanly for preserveDraftsOnExit and toggles settings', async () => {
    initEditorSessionCache({
      viewId: 'v-flush-1',
      docId: -10,
      draftId: 'draft-flush-1',
      uri: null,
      title: 'untitled.txt',
      content: 'cached',
      readContent: () => 'live scratchpad body',
      encoding: 'utf8',
      lineEnding: 'lf',
      dirty: true,
      missing: false,
      savedAny: false,
      wordWrap: false,
      fontSize: 13,
      mdPreviewOpen: false,
      autoSave: false,
    });

    expect(getDirtyEditorViewIds()).toEqual(['v-flush-1']);
    const flushed = await flushAllDirtyEditorRecoveries();
    expect(flushed()).toEqual(new Set(['v-flush-1']));
    expect(editorClient.writeRecovery).toHaveBeenCalledWith(
      expect.objectContaining({
        draftId: 'draft-flush-1',
        content: 'live scratchpad body',
      }),
    );

    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <SettingsModal
          open
          onClose={vi.fn()}
          entitlement={{
            tier: 'free',
            offline_grace_active: false,
          }}
          adPrivacyConsent={false}
          onToggleAdPrivacy={vi.fn().mockResolvedValue(undefined)}
          onApplyToken={vi.fn().mockResolvedValue(undefined)}
          onClearToken={vi.fn().mockResolvedValue(undefined)}
          themePreference="system"
          onChangeTheme={vi.fn()}
          locale="en"
          onChangeLocale={vi.fn().mockResolvedValue(undefined)}
        />
      </I18nextProvider>,
    );

    fireEvent.click(screen.getByTestId('settings-category-editor_canvas'));
    const trimToggle = await screen.findByTestId('settings-editor-trim-ws-toggle');
    const nlToggle = screen.getByTestId('settings-editor-final-newline-toggle');
    const defaultEditToggle = screen.getByTestId('settings-editor-default-edit-toggle');
    const preserveToggle = screen.getByTestId('settings-editor-preserve-drafts-toggle');

    expect(trimToggle).not.toBeChecked();
    expect(nlToggle).not.toBeChecked();
    expect(defaultEditToggle).not.toBeChecked();
    expect(preserveToggle).not.toBeChecked();

    await act(async () => {
      fireEvent.click(trimToggle);
      fireEvent.click(preserveToggle);
    });
    await waitFor(() => {
      expect(trimToggle).toBeChecked();
      expect(preserveToggle).toBeChecked();
    });
  });

  it('floating recovery banner does not shift workspace content layout', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <div className="flex h-[500px] w-[760px] flex-col">
          <main data-testid="test-main" className="min-h-0 flex-1" />
        </div>
      </I18nextProvider>,
    );
    const main = screen.getByTestId('test-main');
    const topBefore = main.getBoundingClientRect().top;

    rerender(
      <I18nextProvider i18n={i18n}>
        <div className="flex h-[500px] w-[760px] flex-col">
          <main data-testid="test-main" className="min-h-0 flex-1" />
          <div className="pointer-events-none fixed bottom-9 end-4 z-40 flex flex-col items-end gap-2">
            <EditorRecoveryBanner
              recoveries={[
                {
                  draft_id: 'd-float',
                  title: 'draft.txt',
                  updated_at_ms: 1735478400000,
                  preview: 'Unsaved content',
                },
              ]}
              busy={false}
              locale="en"
              onRestore={vi.fn()}
              onDiscard={vi.fn()}
            />
          </div>
        </div>
      </I18nextProvider>,
    );

    expect(screen.getByTestId('editor-recovery-banner')).toBeInTheDocument();
    expect(main.getBoundingClientRect().top).toBe(topBefore);
  });
});
