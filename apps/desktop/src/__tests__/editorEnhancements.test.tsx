import { act, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorView } from '@codemirror/view';
import { I18nextProvider } from 'react-i18next';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { LightweightTextEditor } from '../components/editor/LightweightTextEditor';
import {
  resolveConfigKind,
  resolveEditorLanguage,
} from '../components/editor/languageLoader';
import { editorClient } from '../services/editorClient';
import { setDirtyPromptResolver } from '../utils/dirtyGuardRegistry';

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

describe('P2-05 editor enhancements', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDirtyPromptResolver(null);
    vi.mocked(editorClient.validateConfig).mockResolvedValue({
      valid: true,
      diagnostics: [],
    });
    vi.mocked(editorClient.renderMarkdownPreview).mockResolvedValue({
      html: '',
      block_count: 0,
    });
  });

  afterEach(() => {
    setDirtyPromptResolver(null);
    applyLocaleToDocument(defaultManifest, 'en');
  });

  it('resolves editor languages and config kinds across code, config, markdown, and plain files', () => {
    expect(resolveEditorLanguage('notes.md')).toBe('markdown');
    expect(resolveEditorLanguage('app.tsx')).toBe('typescript');
    expect(resolveEditorLanguage('index.mjs')).toBe('javascript');
    expect(resolveEditorLanguage('config.json')).toBe('json');
    expect(resolveEditorLanguage('deploy.yaml')).toBe('yaml');
    expect(resolveEditorLanguage('layout.xml')).toBe('xml');
    expect(resolveEditorLanguage('Cargo.toml')).toBe('toml');
    expect(resolveEditorLanguage('Cargo.lock')).toBe('toml');
    expect(resolveEditorLanguage('.env')).toBe('ini');
    expect(resolveEditorLanguage('.env.local')).toBe('ini');
    expect(resolveEditorLanguage('main.rs')).toBe('rust');
    expect(resolveEditorLanguage('script.py')).toBe('python');
    expect(resolveEditorLanguage('query.sql')).toBe('sql');
    expect(resolveEditorLanguage('page.html')).toBe('html');
    expect(resolveEditorLanguage('style.css')).toBe('css');
    expect(resolveEditorLanguage('readme.txt')).toBe('plain');

    expect(resolveConfigKind('config.json')).toBe('json');
    expect(resolveConfigKind('records.jsonl')).toBeNull();
    expect(resolveConfigKind('settings.jsonc')).toBeNull();
    expect(resolveConfigKind('deploy.yaml')).toBe('yaml');
    expect(resolveConfigKind('layout.xml')).toBe('xml');
    expect(resolveConfigKind('Cargo.toml')).toBe('toml');
    expect(resolveConfigKind('.env')).toBe('ini');
    expect(resolveConfigKind('main.rs')).toBeNull();
    expect(resolveConfigKind('notes.md')).toBeNull();
    expect(resolveConfigKind('readme.txt')).toBeNull();
  });

  it('uses the full display name for language detection and JSON diagnostics', () => {
    expect(resolveEditorLanguage('plan #1.MD')).toBe('markdown');
    expect(resolveEditorLanguage('foo#1.ts')).toBe('typescript');
    expect(resolveEditorLanguage('foo.md#1.txt')).toBe('plain');
    expect(resolveEditorLanguage('foo.md#1')).toBe('plain');
    expect(resolveConfigKind('bad#1.json')).toBe('json');
    expect(resolveConfigKind('draft.json#1.jsonc')).toBeNull();
    expect(resolveConfigKind('events?1.jsonl')).toBeNull();
  });

  it('validates JSON with diagnostics drawer jump, format/minify, and invalid alert', async () => {
    vi.mocked(editorClient.validateConfig).mockResolvedValue({
      valid: false,
      diagnostics: [
        {
          line: 2,
          column: 4,
          severity: 'error',
          code: 'json_syntax',
          message: 'Expected comma or closing brace before very_long_unexpected_token_name_for_layout_check',
        },
      ],
    });
    vi.mocked(editorClient.formatJson)
      .mockResolvedValueOnce({ formatted: '{\n  "a": 1\n}' })
      .mockResolvedValueOnce({ formatted: '{"a":1}' })
      .mockRejectedValueOnce(new Error('invalid json'));

    await renderWithI18n(
      <LightweightTextEditor
        viewId="v-json-1"
        draftId="draft-json-1"
        initialUri="file:///D:/work/config.json"
        initialTitle="config.json"
        initialContent={'{\n  "a": 1\n}'}
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );

    expect(screen.getByTestId('editor-language-badge')).toHaveTextContent('JSON');

    await waitFor(
      () => {
        expect(editorClient.validateConfig).toHaveBeenCalledWith({
          kind: 'json',
          content: '{\n  "a": 1\n}',
        });
      },
      { timeout: 2000 },
    );

    const pill = await screen.findByTestId('editor-diagnostics-pill');
    await waitFor(() => {
      expect(pill).not.toBeDisabled();
    });
    fireEvent.click(pill);

    const panel = await screen.findByTestId('editor-diagnostics-panel');
    expect(panel).toBeInTheDocument();
    const item = screen.getByTestId('editor-diagnostic-item');
    expect(item.textContent).toContain('2:4');
    fireEvent.click(item);

    // Cursor position jumps to line 2, column 4.
    await waitFor(() => {
      expect(screen.getByTestId('lightweight-text-editor').textContent).toContain('Ln 2');
      expect(screen.getByTestId('lightweight-text-editor').textContent).toContain('Col 4');
    });

    // Format JSON updates the buffer via editorClient.formatJson(minify: false).
    fireEvent.click(screen.getByTestId('editor-json-format-btn'));
    await waitFor(() => {
      expect(editorClient.formatJson).toHaveBeenCalledWith({
        content: '{\n  "a": 1\n}',
        minify: false,
      });
    });

    // Minify JSON replaces the buffer via editorClient.formatJson(minify: true).
    fireEvent.click(screen.getByTestId('editor-more-menu-btn'));
    fireEvent.click(await screen.findByTestId('editor-json-minify-btn'));
    await waitFor(() => {
      expect(editorClient.formatJson).toHaveBeenCalledWith({
        content: '{\n  "a": 1\n}',
        minify: true,
      });
    });
    await waitFor(() => {
      const content = screen
        .getByTestId('lightweight-text-editor')
        .querySelector('.cm-content');
      expect(content?.textContent).toContain('{"a":1}');
    });

    // Invalid JSON displays the localized error banner.
    fireEvent.click(screen.getByTestId('editor-json-format-btn'));
    const errBanner = await screen.findByTestId('editor-save-error');
    expect(errBanner).toHaveTextContent('Invalid JSON syntax; cannot format.');
  });

  it('rejects oversized JSON before replacing the working copy or moving the selection', async () => {
    vi.mocked(editorClient.formatJson)
      .mockRejectedValueOnce({ params: { reason: 'file_too_large' } })
      .mockResolvedValueOnce({ formatted: ' '.repeat(8 * 1024 * 1024) });
    const app = await renderWithI18n(
      <LightweightTextEditor viewId="v-large" draftId="large"
        initialUri="file:///D:/large.json" initialTitle="large.json" initialContent="[1]"
        initialEncoding="utf16_le" initialLineEnding="lf" />,
    );
    const view = EditorView.findFromDOM(app.container.querySelector<HTMLElement>('.cm-editor')!)!;
    act(() => view.dispatch({ selection: { anchor: 1 } }));
    const original = view.state.doc;
    for (let i = 0; i < 2; i++) {
      fireEvent.click(await screen.findByTestId('editor-json-format-btn'));
      expect(await screen.findByTestId('editor-save-error')).toHaveTextContent('exceeds 16 MiB');
      expect(view.state.doc).toBe(original);
      expect(view.state.selection.main.head).toBe(1);
    }
  });

  it('formats what was typed while the first result was on its way', async () => {
    let answer!: () => void;
    vi.mocked(editorClient.formatJson)
      .mockImplementationOnce(({ content }) => new Promise((resolve) => {
        answer = () => resolve({ formatted: `${content}//stale` });
      }))
      .mockImplementationOnce(async ({ content }) => ({ formatted: `${content}//fresh` }));
    const app = await renderWithI18n(
      <LightweightTextEditor viewId="v-json-race" draftId="draft-json-race"
        initialUri="file:///D:/work/race.json" initialTitle="race.json" initialContent="[1]"
        initialEncoding="utf8" initialLineEnding="lf" />,
    );
    const view = EditorView.findFromDOM(app.container.querySelector<HTMLElement>('.cm-editor')!)!;
    fireEvent.click(await screen.findByTestId('editor-json-format-btn'));
    act(() => view.dispatch({ changes: { from: 2, insert: ',2' } }));
    await act(async () => answer());
    await waitFor(() => expect(view.state.doc.toString()).toBe('[1,2]//fresh'));
  });

  it('skips automatic config diagnostics for documents above 2 MiB', async () => {
    vi.useFakeTimers();
    try {
      const huge = `{"k":"${'x'.repeat(2 * 1024 * 1024 + 64)}"}`;
      await renderWithI18n(
        <LightweightTextEditor
          viewId="v-huge-json"
          draftId="draft-huge-json"
          initialUri="file:///D:/work/huge.json"
          initialTitle="huge.json"
          initialContent={huge}
          initialEncoding="utf8"
          initialLineEnding="lf"
        />,
      );
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
      expect(editorClient.validateConfig).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('toggles Markdown split preview and handles image paste for saved vs untitled docs', async () => {
    vi.mocked(editorClient.renderMarkdownPreview).mockResolvedValue({
      html: '<h1 data-source-line="1">Preview Heading</h1><p data-source-line="3">Hello <strong>OmniView</strong></p>',
      block_count: 2,
    });
    vi.mocked(editorClient.savePastedImage).mockResolvedValue({
      uri: 'file:///D:/work/assets/guide-123.png',
      relative_path: 'assets/guide-123.png',
      size_bytes: 8,
    });

    const { unmount } = await renderWithI18n(
      <LightweightTextEditor
        viewId="v-md-1"
        draftId="draft-md-1"
        initialUri="file:///D:/work/guide.md"
        initialTitle="guide.md"
        initialContent={'# Preview Heading\n\nHello **OmniView**'}
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );

    expect(screen.getByTestId('editor-language-badge')).toHaveTextContent('Markdown');
    fireEvent.click(screen.getByTestId('editor-md-preview-toggle'));

    const preview = await screen.findByTestId('editor-md-preview');
    await waitFor(
      () => {
        expect(editorClient.renderMarkdownPreview).toHaveBeenCalledWith(
          '# Preview Heading\n\nHello **OmniView**',
        );
        expect(preview.querySelector('.ov-markdown h1')?.textContent).toBe('Preview Heading');
      },
      { timeout: 2000 },
    );

    // Paste PNG image on a saved Markdown document -> sends raw Uint8Array and inserts relative link.
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imageFile = {
      type: 'image/png',
      name: 'clip.png',
      arrayBuffer: async () => pngBytes.buffer.slice(0),
    } as unknown as File;
    const pasteEvent = createEvent.paste(screen.getByTestId('lightweight-text-editor'));
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: { files: [imageFile] },
    });
    fireEvent(screen.getByTestId('lightweight-text-editor'), pasteEvent);

    await waitFor(() => {
      expect(editorClient.savePastedImage).toHaveBeenCalledTimes(1);
    });
    const [calledUri, calledBytes] = vi.mocked(editorClient.savePastedImage).mock.calls[0]!;
    expect(calledUri).toBe('file:///D:/work/guide.md');
    expect(calledBytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(calledBytes)).toEqual(Array.from(pngBytes));

    await waitFor(() => {
      const content = screen
        .getByTestId('lightweight-text-editor')
        .querySelector('.cm-content');
      expect(content?.textContent).toContain('![](assets/guide-123.png)');
    });

    unmount();
    vi.clearAllMocks();

    // Untitled Markdown draft warns to save first and never calls savePastedImage.
    await renderWithI18n(
      <LightweightTextEditor
        viewId="v-md-2"
        draftId="draft-md-2"
        initialUri={null}
        initialTitle="untitled.md"
        initialContent="# Draft"
        initialEncoding="utf8"
        initialLineEnding="lf"
      />,
    );

    const draftPaste = createEvent.paste(screen.getByTestId('lightweight-text-editor'));
    Object.defineProperty(draftPaste, 'clipboardData', {
      value: { files: [imageFile] },
    });
    fireEvent(screen.getByTestId('lightweight-text-editor'), draftPaste);

    const warn = await screen.findByTestId('editor-save-error');
    expect(warn).toHaveTextContent('Save this document to disk before pasting images.');
    expect(editorClient.savePastedImage).not.toHaveBeenCalled();
  });
});
