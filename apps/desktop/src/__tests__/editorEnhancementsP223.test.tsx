import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import {
  extractMarkdownHeadings,
  insertMarkdownLink,
  toggleMarkdownWrap,
} from '../components/editor/markdownHelpers';
import { EditorConflictModal } from '../components/editor/EditorConflictModal';
import { DEFAULT_EDITOR_PREFS, getEditorPrefs, updateEditorPrefs } from '../services/phase2Prefs';

vi.mock('../services/engineClient', () => ({
  engineClient: {
    prefsGet: vi.fn().mockResolvedValue(null),
    prefsSet: vi.fn().mockResolvedValue(undefined),
  },
}));

async function renderWithI18n(ui: React.ReactElement, locale = 'en') {
  const instance = await initI18nWithManifest(undefined, undefined, locale);
  applyLocaleToDocument(defaultManifest, locale);
  return render(<I18nextProvider i18n={instance}>{ui}</I18nextProvider>);
}

function makeView(doc: string, from: number, to: number): EditorView {
  return new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: from, head: to },
    }),
  });
}

describe('P2-23 markdownHelpers', () => {
  it('wraps and unwraps bold, italic, and inline code markers', () => {
    const v = makeView('hello world', 6, 11);
    toggleMarkdownWrap(v, '**');
    expect(v.state.doc.toString()).toBe('hello **world**');

    // Unwrap when markers immediately surround selection
    toggleMarkdownWrap(v, '**');
    expect(v.state.doc.toString()).toBe('hello world');

    // Insert paired markers when caret is collapsed
    const v2 = makeView('abc', 1, 1);
    toggleMarkdownWrap(v2, '`');
    expect(v2.state.doc.toString()).toBe('a``bc');
    expect(v2.state.selection.main.from).toBe(2);
    v.destroy();
    v2.destroy();
  });

  it('inserts markdown links cleanly for selected and empty carets', () => {
    const v1 = makeView('OmniView', 0, 8);
    insertMarkdownLink(v1);
    expect(v1.state.doc.toString()).toBe('[OmniView](url)');
    expect(v1.state.sliceDoc(v1.state.selection.main.from, v1.state.selection.main.to)).toBe('url');

    const v2 = makeView('', 0, 0);
    insertMarkdownLink(v2);
    expect(v2.state.doc.toString()).toBe('[](url)');
    expect(v2.state.selection.main.from).toBe(1);
    v1.destroy();
    v2.destroy();
  });

  it('extracts ATX headings while skipping fenced code blocks', () => {
    const md = [
      '# Top Title',
      'Some text',
      '```bash',
      '# Not a heading',
      '## Still code',
      '```',
      '~~~md',
      '### Tilde fenced',
      '~~~',
      '## Section Two ##',
      '### Subsection',
    ].join('\n');
    expect(extractMarkdownHeadings(md)).toEqual([
      { line: 1, level: 1, text: 'Top Title' },
      { line: 10, level: 2, text: 'Section Two' },
      { line: 11, level: 3, text: 'Subsection' },
    ]);
  });
});

describe('P2-23 EditorPrefs indent defaults & review diff modal', () => {
  it('exposes and updates indentKind and tabSize preferences', async () => {
    expect(DEFAULT_EDITOR_PREFS.indentKind).toBe('spaces');
    expect(DEFAULT_EDITOR_PREFS.tabSize).toBe(2);
    await updateEditorPrefs({ indentKind: 'tabs', tabSize: 4 });
    expect(getEditorPrefs().indentKind).toBe('tabs');
    expect(getEditorPrefs().tabSize).toBe(4);
    await updateEditorPrefs({ indentKind: 'spaces', tabSize: 2 });
  });

  it('renders review diff mode with no-changes state and hides force-overwrite', async () => {
    const onCancel = vi.fn();
    await renderWithI18n(
      <EditorConflictModal
        mode="review"
        title="notes.md"
        rows={[]}
        truncated={false}
        noChanges
        busy={false}
        onCancel={onCancel}
        onSaveAs={vi.fn()}
        onForceOverwrite={vi.fn()}
      />,
    );
    expect(screen.getByTestId('editor-diff-no-changes')).toBeInTheDocument();
    expect(screen.queryByTestId('editor-conflict-force-overwrite')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('editor-conflict-cancel'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('renders Save action in review mode when unsaved changes exist', async () => {
    const onSaveNow = vi.fn();
    await renderWithI18n(
      <EditorConflictModal
        mode="review"
        title="notes.md"
        rows={[
          { kind: 'delete', left_line: 1, right_line: null, text: 'old' },
          { kind: 'insert', left_line: null, right_line: 1, text: 'new' },
        ]}
        truncated={false}
        noChanges={false}
        busy={false}
        onCancel={vi.fn()}
        onSaveNow={onSaveNow}
        onSaveAs={vi.fn()}
        onForceOverwrite={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('editor-conflict-force-overwrite')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('editor-diff-save-btn'));
    expect(onSaveNow).toHaveBeenCalledTimes(1);
  });
});
