import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { history, undo } from '@codemirror/commands';
import { initI18nWithManifest } from '../i18n';
import { LightweightTextEditor } from '../components/editor/LightweightTextEditor';
import {
  clearMarkdownFormatting,
  detectActiveMarkdownFormat,
  findBalancedMarkdownLinks,
  handleFormattedBackspace,
  handleFormattedEnter,
  handleFormattedHome,
  indentEditorLines,
  insertMarkdownLink,
  insertMarkdownLinkWithValues,
  insertMarkdownTable,
  isSafeEditorLinkUrl,
  outdentEditorLines,
  removeMarkdownLinkAt,
  setMarkdownBlockStyle,
  toggleMarkdownList,
  toggleMarkdownWrap,
} from '../components/editor/markdownHelpers';
import { clearAllEditorSessionCaches } from '../services/editorSessionCache';
import { resetDirtyGuardRegistryForTests } from '../utils/dirtyGuardRegistry';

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
    renderMarkdownPreview: vi.fn().mockResolvedValue({ html: '<p>ok</p>', block_count: 1 }),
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

function makeView(doc: string, selection?: { anchor: number; head?: number }): EditorView {
  const host = document.createElement('div');
  return new EditorView({
    state: EditorState.create({
      doc,
      selection: selection ? { anchor: selection.anchor, head: selection.head ?? selection.anchor } : undefined,
      extensions: [history()],
    }),
    parent: host,
  });
}

async function renderEditor(ui: React.ReactElement, locale = 'en') {
  const i18n = await initI18nWithManifest(undefined, undefined, locale);
  return render(
    <I18nextProvider i18n={i18n}>
      <div className="flex h-[520px] w-[960px] flex-col">{ui}</div>
    </I18nextProvider>,
  );
}

describe('Win11-style WYSIWYG formatting view and toolbar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAllEditorSessionCaches();
    resetDirtyGuardRegistryForTests();
  });

  afterEach(() => {
    clearAllEditorSessionCaches();
    resetDirtyGuardRegistryForTests();
  });

  it('applies paragraph styles, lists, indent/outdent, inline styles, link dialog, table, and clear formatting cleanly', () => {
    const view = makeView('alpha\nbeta', { anchor: 0, head: 5 });

    expect(setMarkdownBlockStyle(view, 'h1')).toBe(true);
    expect(view.state.doc.toString()).toBe('# alpha\nbeta');
    expect(detectActiveMarkdownFormat(view.state).blockStyle).toBe('h1');

    expect(setMarkdownBlockStyle(view, 'h2')).toBe(true);
    expect(view.state.doc.toString()).toBe('## alpha\nbeta');
    expect(detectActiveMarkdownFormat(view.state).blockStyle).toBe('h2');

    expect(setMarkdownBlockStyle(view, 'h3')).toBe(true);
    expect(view.state.doc.toString()).toBe('### alpha\nbeta');
    expect(detectActiveMarkdownFormat(view.state).blockStyle).toBe('h3');

    expect(setMarkdownBlockStyle(view, 'body')).toBe(true);
    expect(view.state.doc.toString()).toBe('alpha\nbeta');

    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
    expect(toggleMarkdownList(view, 'bullet')).toBe(true);
    expect(view.state.doc.toString()).toBe('- alpha\n- beta');
    expect(toggleMarkdownList(view, 'ordered')).toBe(true);
    expect(view.state.doc.toString()).toBe('1. alpha\n2. beta');
    expect(toggleMarkdownList(view, 'task')).toBe(true);
    expect(view.state.doc.toString()).toBe('- [ ] alpha\n- [ ] beta');
    expect(toggleMarkdownList(view, 'task')).toBe(true);
    expect(view.state.doc.toString()).toBe('alpha\nbeta');

    view.dispatch({ selection: { anchor: 0, head: 5 } });
    expect(indentEditorLines(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('  alpha\nbeta');
    expect(outdentEditorLines(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('alpha\nbeta');

    view.dispatch({ selection: { anchor: 0, head: 5 } });
    toggleMarkdownWrap(view, '**');
    expect(view.state.doc.toString()).toBe('**alpha**\nbeta');
    toggleMarkdownWrap(view, '~~');
    expect(view.state.doc.toString()).toBe('**~~alpha~~**\nbeta');

    expect(clearMarkdownFormatting(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('alpha\nbeta');

    view.dispatch({ selection: { anchor: 0, head: 5 } });
    expect(insertMarkdownLinkWithValues(view, 'OmniView', 'https://example.com')).toBe(true);
    expect(view.state.doc.toString()).toBe('[OmniView](https://example.com)\nbeta');

    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'Intro' }, selection: { anchor: 5 } });
    expect(insertMarkdownTable(view, 3, 2)).toBe(true);
    expect(view.state.doc.toString()).toContain('|  |  |  |');
    expect(view.state.doc.toString()).toContain('| --- | --- | --- |');
    undo(view);
    expect(view.state.doc.toString()).toBe('Intro');

    view.dispatch({ selection: { anchor: 0, head: 5 } });
    insertMarkdownLink(view);
    expect(view.state.doc.toString()).toBe('[Intro](url)');

    view.destroy();
  });

  it('renders WYSIWYG formatted view (hiding raw markers, interactive checkboxes, visual editable table) and toggles cleanly to Syntax view', async () => {
    const view = await renderEditor(
      <LightweightTextEditor
        viewId="v-live"
        docId={-60}
        draftId="draft-live"
        initialUri={null}
        initialTitle="untitled.txt"
        initialContent={'# My Title\n- [ ] Buy milk\n**Bold** ~~old~~ [Site](https://example.com)\n\n| A | B |\n| --- | --- |\n| 1 | 2 |'}
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );

    // New untitled draft opens directly with formatting toolbar & WYSIWYG view (no toggle button)
    expect(screen.getByTestId('editor-format-bar')).toBeInTheDocument();
    expect(screen.getByTestId('editor-language-badge')).toHaveValue('plain');
    expect(screen.queryByTestId('editor-format-bar-toggle')).toBeNull();
    expect(screen.queryByTestId('editor-fmt-view-toggle')).toBeNull();
    expect(document.querySelector('.cm-content')).toHaveAttribute('data-ov-live-format', 'true');

    // Heading line has H1 class and hides `# `
    const h1Line = document.querySelector('.cm-line.ov-cm-fmt-h1');
    expect(h1Line).not.toBeNull();
    expect(h1Line?.textContent).toBe('My Title');

    // Inline bold / strike / link render styled spans without raw symbols
    expect(document.querySelector('.ov-cm-fmt-bold')?.textContent).toBe('Bold');
    expect(document.querySelector('.ov-cm-fmt-strike')?.textContent).toBe('old');
    const linkSpan = document.querySelector('.ov-cm-fmt-link');
    expect(linkSpan?.textContent).toBe('Site');
    expect(linkSpan).toHaveAttribute('data-ov-link-url', 'https://example.com');

    // Interactive task checkbox toggles underlying `[ ]` -> `[x]`
    const checkbox = screen.getByTestId('editor-live-task-checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    await waitFor(() => expect(document.querySelector('.ov-cm-fmt-task-done')).not.toBeNull());

    // Visual editable table widget replaces raw `| --- |` pipes and supports live cell edits & +Row
    expect(screen.getByTestId('editor-live-table')).toBeInTheDocument();
    const cell00 = screen.getByTestId('editor-live-table-cell-0-0') as HTMLInputElement;
    expect(cell00.value).toBe('1');
    fireEvent.input(cell00, { target: { value: 'Updated' } });
    fireEvent.click(screen.getByTestId('editor-live-table-add-row'));
    await waitFor(() => expect(screen.getByTestId('editor-live-table-cell-1-0')).toBeInTheDocument());

    // Link popover inserts clean link and renders visually
    fireEvent.click(screen.getByTestId('editor-fmt-link-btn'));
    fireEvent.change(screen.getByTestId('editor-fmt-link-text'), { target: { value: 'Docs' } });
    fireEvent.change(screen.getByTestId('editor-fmt-link-url'), { target: { value: 'https://docs.test' } });
    fireEvent.click(screen.getByTestId('editor-fmt-link-confirm'));
    await waitFor(() => expect(screen.queryByTestId('editor-fmt-link-popover')).toBeNull());
    expect(document.querySelector('[data-ov-link-url="https://docs.test"]')?.textContent).toBe('Docs');

    view.unmount();

    // Existing `.txt` file also shows formatting bar directly; `.json` hides it
    const diskTxt = await renderEditor(
      <LightweightTextEditor
        viewId="v-txt"
        docId={61}
        draftId="draft-txt"
        initialUri="file:///D:/work/plain.txt"
        initialTitle="plain.txt"
        initialContent="# Heading"
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );
    expect(screen.getByTestId('editor-format-bar')).toBeInTheDocument();
    expect(screen.queryByTestId('editor-format-bar-toggle')).toBeNull();
    expect(document.querySelector('.cm-line.ov-cm-fmt-h1')?.textContent).toBe('Heading');
    diskTxt.unmount();

    const json = await renderEditor(
      <LightweightTextEditor
        viewId="v-json"
        docId={62}
        draftId="draft-json"
        initialUri="file:///D:/work/config.json"
        initialTitle="config.json"
        initialContent='{"a":1}'
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );
    expect(screen.queryByTestId('editor-format-bar')).toBeNull();
    expect(screen.queryByTestId('editor-format-bar-toggle')).toBeNull();
    json.unmount();
  });

  it('handles balanced-paren URLs, unsafe URL rejection, list Enter continuation, heading Backspace demotion, and live-format toggle', async () => {
    // Balanced-paren URL parsing & safety validation
    const wikiUrl = 'https://en.wikipedia.org/wiki/Rust_(programming_language)';
    const parsed = findBalancedMarkdownLinks(`See [Rust](${wikiUrl}) now`);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.url).toBe(wikiUrl);
    expect(isSafeEditorLinkUrl(wikiUrl)).toBe(true);
    expect(isSafeEditorLinkUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeEditorLinkUrl('https://')).toBe(false);

    // Caret at end of **bold|** still reports bold=true
    const boldView = makeView('**typedBold**', { anchor: 11 });
    expect(detectActiveMarkdownFormat(boldView.state).bold).toBe(true);
    // Backspace after **hi** deletes 'i' cleanly instead of exposing raw '*'
    boldView.dispatch({ changes: { from: 0, to: boldView.state.doc.length, insert: '**hi**' }, selection: { anchor: 6 } });
    expect(handleFormattedBackspace(boldView)).toBe(true);
    expect(boldView.state.doc.toString()).toBe('**h**');
    // Remove link unwraps cleanly
    boldView.dispatch({ changes: { from: 0, to: boldView.state.doc.length, insert: `[Rust](${wikiUrl})` } });
    expect(removeMarkdownLinkAt(boldView, { from: 0, to: boldView.state.doc.length })).toBe(true);
    expect(boldView.state.doc.toString()).toBe('Rust');
    boldView.destroy();

    // Smart Home + Backspace demotes H1 on line 2 instead of merging `# ` into line 1
    const hView = makeView('Intro\n# Heading', { anchor: 12 });
    expect(handleFormattedHome(hView)).toBe(true);
    expect(hView.state.selection.main.head).toBe(8);
    expect(handleFormattedBackspace(hView)).toBe(true);
    expect(hView.state.doc.toString()).toBe('Intro\nHeading');

    // List Enter auto-continues & empty Enter exits
    hView.dispatch({ changes: { from: 0, to: hView.state.doc.length, insert: '- First' }, selection: { anchor: 7 } });
    expect(handleFormattedEnter(hView)).toBe(true);
    expect(hView.state.doc.toString()).toBe('- First\n- ');
    expect(handleFormattedEnter(hView)).toBe(true);
    expect(hView.state.doc.toString()).toBe('- First\n');
    hView.destroy();

    // Live-format toggle in More menu switches Formatted <-> Raw and keeps math `*` untouched
    const view = await renderEditor(
      <LightweightTextEditor
        viewId="v-toggle-live"
        docId={-63}
        draftId="draft-toggle-live"
        initialUri={null}
        initialTitle="notes.txt"
        initialContent={'2 * 3 * 4 = 24\n# Title'}
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );
    expect(document.querySelector('.ov-cm-fmt-italic')).toBeNull();
    expect(document.querySelector('.cm-line.ov-cm-fmt-h1')?.textContent).toBe('Title');

    fireEvent.click(screen.getByTestId('editor-more-menu-btn'));
    fireEvent.click(await screen.findByTestId('editor-live-format-toggle'));
    await waitFor(() => expect(document.querySelector('.cm-content')).not.toHaveAttribute('data-ov-live-format'));
    expect(document.querySelector('.cm-line.ov-cm-fmt-h1')).toBeNull();
    view.unmount();
  });
});
