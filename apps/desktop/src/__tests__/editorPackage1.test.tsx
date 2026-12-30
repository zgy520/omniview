import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { undo } from '@codemirror/commands';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { LightweightTextEditor } from '../components/editor/LightweightTextEditor';
import { removeEditorSessionCache } from '../services/editorSessionCache';
import { editorClient } from '../services/editorClient';
import {
  computeSelectionStats,
  convertCase,
  convertIndentation,
  deduplicateLines,
  joinLines,
  removeEmptyLines,
  sortLines,
  trimTrailingWhitespace,
} from '../components/editor/textTransforms';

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
    renderMarkdownPreview: vi.fn().mockResolvedValue({
      html: '<h1 data-source-line="1">Top</h1><p data-source-line="5">Target paragraph</p>',
      block_count: 2,
    }),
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

async function renderWithI18n(ui: React.ReactElement) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  applyLocaleToDocument(defaultManifest, 'en');
  return render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>);
}

describe('Package 1: Notepad O1/O2/O5/O6 + P2-E1 transforms', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyLocaleToDocument(defaultManifest, 'en');
  });

  afterEach(() => {
    applyLocaleToDocument(defaultManifest, 'en');
  });

  it('O1: shows match count, validates invalid regex, and restricts replace to selection scope', async () => {
    const app = await renderWithI18n(
      <LightweightTextEditor
        viewId="v-search-p1"
        draftId="draft-search-p1"
        initialUri="file:///D:/work/s.txt"
        initialTitle="s.txt"
        initialContent={'foo 1\nfoo 2\nfoo 3\n'}
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );
    try {
      const view = EditorView.findFromDOM(app.container.querySelector<HTMLElement>('.cm-editor')!)!;
      // Select only lines 1–2 ("foo 1\nfoo 2")
      act(() => {
        view.dispatch({ selection: EditorSelection.range(0, 11) });
      });
      fireEvent.click(screen.getByTestId('editor-find-btn'));
      const searchInput = await screen.findByTestId('editor-search-input');
      fireEvent.input(searchInput, { target: { value: 'foo' } });
      expect(screen.getByTestId('editor-search-count')).toHaveTextContent('0 / 3');

      // Enable In Selection scope -> only 2 matches inside lines 1-2
      fireEvent.click(screen.getByTestId('editor-search-scope-btn'));
      expect(screen.getByTestId('editor-search-scope-btn')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('editor-search-count')).toHaveTextContent('0 / 2');

      // Replace all inside selection -> line 3 stays "foo 3"
      const replaceInput = screen.getByTestId('editor-replace-input');
      fireEvent.input(replaceInput, { target: { value: 'bar' } });
      fireEvent.click(screen.getByTestId('editor-replace-all-btn'));
      expect(view.state.doc.toString()).toBe('bar 1\nbar 2\nfoo 3\n');

      // Invalid regex displays explicit alert instead of failing silently
      fireEvent.click(screen.getByTestId('editor-search-regex-btn'));
      fireEvent.input(searchInput, { target: { value: '[unclosed' } });
      expect(searchInput).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByTestId('editor-search-regex-error')).not.toHaveClass('hidden');
    } finally {
      app.unmount();
      removeEditorSessionCache('draft-search-p1');
    }
  });

  it('O2: allows switching syntax mode on untitled draft and unlocks JSON/Markdown tools + Save As ext', async () => {
    vi.mocked(editorClient.pickSaveUri).mockResolvedValueOnce(null);
    const app = await renderWithI18n(
      <LightweightTextEditor
        viewId="v-lang-p1"
        draftId="draft-lang-p1"
        initialUri={null}
        initialTitle="untitled.txt"
        initialContent={'{"a":1}'}
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );
    try {
      const langSelect = screen.getByTestId('editor-language-badge');
      expect(langSelect).toHaveValue('plain');
      expect(screen.queryByTestId('editor-json-format-btn')).toBeNull();

      // Switch to JSON -> JSON format button appears immediately
      fireEvent.change(langSelect, { target: { value: 'json' } });
      expect(langSelect).toHaveValue('json');
      expect(await screen.findByTestId('editor-json-format-btn')).toBeInTheDocument();

      // Switch to Markdown -> outline & preview buttons appear, and Save As suggests untitled.md
      fireEvent.change(langSelect, { target: { value: 'markdown' } });
      expect(await screen.findByTestId('editor-md-preview-toggle')).toBeInTheDocument();
      expect(screen.getByTestId('editor-md-outline-toggle')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('editor-save-btn'));
      await waitFor(() => {
        expect(editorClient.pickSaveUri).toHaveBeenCalledWith('untitled.md');
      });
    } finally {
      app.unmount();
      removeEditorSessionCache('draft-lang-p1');
    }
  });

  it('O5: displays live CJK + Latin selection stats and multi-cursor count', async () => {
    const app = await renderWithI18n(
      <LightweightTextEditor
        viewId="v-stats-p1"
        draftId="draft-stats-p1"
        initialUri="file:///D:/work/stats.txt"
        initialTitle="stats.txt"
        initialContent={'hello 世界\nfoo bar'}
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );
    try {
      const view = EditorView.findFromDOM(app.container.querySelector<HTMLElement>('.cm-editor')!)!;
      expect(screen.queryByTestId('editor-selection-stats')).toBeNull();

      // Select "hello 世界\nfoo" -> 12 chars, 4 words ("hello", "世", "界", "foo"), 2 lines
      act(() => {
        view.dispatch({ selection: EditorSelection.range(0, 12) });
      });
      const statsEl = await screen.findByTestId('editor-selection-stats');
      expect(statsEl).toHaveTextContent('12 chars · 4 words · 2 lines');

      // Multi-cursor (2 cursors)
      act(() => {
        view.dispatch({
          selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(9)]),
        });
      });
      expect(screen.getByTestId('editor-selection-stats')).toHaveTextContent('2 cursors');
      expect(computeSelectionStats(view.state).cursorCount).toBe(2);
    } finally {
      app.unmount();
      removeEditorSessionCache('draft-stats-p1');
    }
  });

  it('O6: Markdown split preview pauses sync on manual scroll, resumes on click, and jumps to source on double-click', async () => {
    const app = await renderWithI18n(
      <LightweightTextEditor
        viewId="v-md-p1"
        draftId="draft-md-p1"
        initialUri="file:///D:/work/doc.md"
        initialTitle="doc.md"
        initialContent={'# Top\n\nline 3\nline 4\nTarget paragraph\n'}
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );
    try {
      const view = EditorView.findFromDOM(app.container.querySelector<HTMLElement>('.cm-editor')!)!;
      fireEvent.click(screen.getByTestId('editor-md-preview-toggle'));
      const preview = await screen.findByTestId('editor-md-preview');
      await waitFor(() => {
        expect(preview.querySelector('[data-source-line="5"]')).not.toBeNull();
      });

      // Double-click paragraph with data-source-line="5" -> jumps editor cursor to line 5
      fireEvent.doubleClick(preview.querySelector('[data-source-line="5"]')!);
      expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(5);

      // Simulate manual scroll after programmatic window -> shows Resume sync button
      const scroller = preview.querySelector<HTMLElement>('.overflow-auto')!;
      const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(999_999);
      try {
        fireEvent.scroll(scroller);
        const resumeBtn = await screen.findByTestId('editor-md-sync-resume');
        fireEvent.click(resumeBtn);
        expect(screen.queryByTestId('editor-md-sync-resume')).toBeNull();
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      app.unmount();
      removeEditorSessionCache('draft-md-p1');
    }
  });

  it('P2-E1: executes line & text transforms as single undoable transactions and toggles whitespace visibility', async () => {
    const app = await renderWithI18n(
      <LightweightTextEditor
        viewId="v-tx-p1"
        draftId="draft-tx-p1"
        initialUri="file:///D:/work/list.txt"
        initialTitle="list.txt"
        initialContent={'10 item  \n2 item\n\n10 item  \n1 item'}
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );
    try {
      const view = EditorView.findFromDOM(app.container.querySelector<HTMLElement>('.cm-editor')!)!;

      act(() => { trimTrailingWhitespace(view); });
      expect(view.state.doc.toString()).toBe('10 item\n2 item\n\n10 item\n1 item');
      act(() => { undo(view); });
      expect(view.state.doc.toString()).toBe('10 item  \n2 item\n\n10 item  \n1 item');

      act(() => {
        trimTrailingWhitespace(view);
        deduplicateLines(view);
        removeEmptyLines(view);
        sortLines(view, 'numeric', 'en');
      });
      expect(view.state.doc.toString()).toBe('1 item\n2 item\n10 item');

      act(() => { sortLines(view, 'desc', 'en'); });
      expect(view.state.doc.toString()).toBe('2 item\n10 item\n1 item');

      act(() => { joinLines(view); });
      expect(view.state.doc.toString()).toBe('2 item 10 item\n1 item');

      act(() => { convertCase(view, 'upper', 'en'); });
      expect(view.state.doc.toString()).toBe('2 ITEM 10 ITEM\n1 ITEM');
      act(() => { convertCase(view, 'title', 'en'); });
      expect(view.state.doc.toString()).toBe('2 Item 10 Item\n1 Item');
      act(() => { convertCase(view, 'lower', 'en'); });
      expect(view.state.doc.toString()).toBe('2 item 10 item\n1 item');

      // Indentation conversion tabs <-> spaces
      act(() => {
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '\tfoo\n    bar' } });
      });
      act(() => { convertIndentation(view, 'spaces', 2); });
      expect(view.state.doc.toString()).toBe('  foo\n    bar');
      act(() => { convertIndentation(view, 'tabs', 2); });
      expect(view.state.doc.toString()).toBe('\tfoo\n\t\tbar');

      // UI menu: whitespace toggle & collapsible transforms list
      fireEvent.click(screen.getByTestId('editor-more-menu-btn'));
      fireEvent.click(screen.getByTestId('editor-whitespace-toggle'));
      fireEvent.click(screen.getByTestId('editor-more-menu-btn'));
      expect(screen.getByTestId('editor-whitespace-toggle')).toHaveAttribute('aria-checked', 'true');
      fireEvent.click(screen.getByTestId('editor-transforms-toggle'));
      expect(await screen.findByTestId('editor-transforms-list')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('editor-transform-upper'));
      expect(view.state.doc.toString()).toBe('\tFOO\n\t\tBAR');
    } finally {
      app.unmount();
      removeEditorSessionCache('draft-tx-p1');
    }
  });
});
