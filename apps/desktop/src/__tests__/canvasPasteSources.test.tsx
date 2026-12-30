import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import type { CanvasBlockDto, NotePageSnapshot } from '../generated/core';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { copiedTable, pastedImages } from '../components/canvas/canvasClipboard';
import { NotesCanvasWorkspace } from '../components/canvas/NotesCanvasWorkspace';
import { cleanWysiwygForFileExport, markOmittedImages } from '../components/canvas/wysiwygMarkdown';
import { notesClient } from '../services/notesClient';
import { takeContextMenuContributions } from '../utils/contextMenuContributions';

vi.mock('../services/notesClient', () => ({
  notesClient: {
    listTree: vi.fn(),
    ensureDefaultPage: vi.fn(),
    loadPage: vi.fn(),
    savePagePatch: vi.fn(),
    renamePage: vi.fn(),
    ingestAttachment: vi.fn(),
  },
}));

const PAGE = 'pg-paste';
// As Excel writes them: styles in the head, one table, quoted line breaks in the text.
const SHEET_HTML = '<html><head><style>td {color:red}</style></head><body><table><!--StartFragment-->' +
  '<tr><td>编号</td><td>名称</td></tr><tr><td>00123</td><td>a b</td></tr><!--EndFragment--></table></body></html>';
const SHEET_TEXT = '编号\t名称\r\n00123\t"a\nb"\r\n';
const SHEET_ROWS = [['编号', '名称'], ['00123', 'a\nb']];

const png = () => ({
  name: 'image.png', type: 'image/png', arrayBuffer: async () => new Uint8Array([1]).buffer,
}) as unknown as File;

function clipboard(text: Record<string, string>, files: File[] = [png()]) {
  return {
    files, items: [], types: [...Object.keys(text), ...(files.length ? ['Files'] : [])],
    getData: (type: string) => text[type] ?? '',
  } as unknown as DataTransfer;
}
const sheet = () => clipboard({ 'text/html': SHEET_HTML, 'text/plain': SHEET_TEXT });

// A view's unsaved work outlives it, so every test gets a view of its own.
let views = 0;

async function openPage(blocks: CanvasBlockDto[] = []) {
  const snap: NotePageSnapshot = {
    page: { id: PAGE, section_id: 'sec-1', title: 'Paste', sort_order: 0, updated_at: 100 },
    viewport: { x: 0, y: 0, zoom: 1 },
    blocks,
    edges: [],
  };
  vi.mocked(notesClient.listTree).mockResolvedValue({
    notebooks: [{ id: 'nb-1', title: 'Notebook', sort_order: 0, updated_at: 100 }],
    sections: [{ id: 'sec-1', notebook_id: 'nb-1', title: 'Notes', sort_order: 0, updated_at: 100 }],
    pages: [snap.page],
  });
  vi.mocked(notesClient.loadPage).mockResolvedValue(snap);
  const instance = await initI18nWithManifest(undefined, undefined, 'en');
  applyLocaleToDocument(defaultManifest, 'en');
  render(
    <I18nextProvider i18n={instance}>
      <NotesCanvasWorkspace viewId={`v-paste-${++views}`} />
    </I18nextProvider>,
  );
  await screen.findByTestId('notes-canvas-stage');
}

const root = () => screen.getByTestId('notes-canvas-stage-root');
const stage = () => screen.getByTestId('notes-canvas-stage');
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

async function savedBlocks() {
  fireEvent.keyDown(root(), { key: 's', ctrlKey: true });
  await waitFor(() => expect(notesClient.savePagePatch).toHaveBeenCalled());
  return vi.mocked(notesClient.savePagePatch).mock.calls.at(-1)![0].upsertBlocks;
}

describe('which form of a copy is pasted (R6)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(notesClient.savePagePatch).mockResolvedValue(undefined as never);
    vi.mocked(notesClient.ingestAttachment).mockRejectedValue(new Error('no picture expected'));
  });

  it('takes a picture only when nothing readable comes with it', () => {
    const count = (text: Record<string, string>) => pastedImages(clipboard(text)).length;
    expect(count({})).toBe(1);
    // A picture copied in a browser, and one from a tool that adds its address.
    expect(count({ 'text/html': '<img src="https://a.example/x.png" alt="x">' })).toBe(1);
    expect(count({ 'text/plain': 'C:\\shots\\x.png' })).toBe(1);
    expect(count({ 'text/html': '<style>p{}</style><p>&nbsp;<img src="x"></p>', 'text/plain': ' ' })).toBe(1);
    expect(count({ 'text/html': SHEET_HTML, 'text/plain': SHEET_TEXT })).toBe(0);
    expect(count({ 'text/html': '<p>Word</p>', 'text/plain': 'Word' })).toBe(0);
  });

  it('recognizes copied cells, and leaves everything else as text', () => {
    expect(copiedTable(SHEET_HTML, SHEET_TEXT)).toEqual(SHEET_ROWS);
    expect(copiedTable('<table><tr><td>one</td></tr></table>', 'one')).toBeNull();
    expect(copiedTable('<p>Intro</p>' + SHEET_HTML, 'Intro\n' + SHEET_TEXT)).toBeNull();
    // A web table whose cell holds two paragraphs has more lines than rows.
    expect(copiedTable('<table><tr><td><p>a</p><p>b</p></td><td>c</td></tr></table>', 'a\nb\tc')).toBeNull();
    expect(copiedTable('<pre>a\tb</pre>', 'a\tb')).toBeNull();
    const wide = Array.from({ length: 27 }, (_, i) => String(i));
    expect(copiedTable(`<table><tr>${wide.map((c) => `<td>${c}</td>`).join('')}</tr></table>`, wide.join('\t'))).toBeNull();
  });

  it('pastes spreadsheet cells on the page as a table, undone in one step', async () => {
    await openPage();
    fireEvent.paste(root(), { clipboardData: sheet() });
    await settle();
    expect(notesClient.ingestAttachment).not.toHaveBeenCalled();
    const [table] = await savedBlocks();
    expect(table!.block_type).toBe('table');
    expect(JSON.parse(table!.payload_json).rows).toEqual(SHEET_ROWS);
    fireEvent.click(screen.getByTestId('canvas-undo-btn'));
    expect(document.querySelectorAll('[data-block-id]')).toHaveLength(0);
  });

  it('puts the table where the empty typing spot was', async () => {
    await openPage();
    fireEvent.keyDown(screen.getByTestId('canvas-page-title-input'), { key: 'Enter' });
    fireEvent.paste(await screen.findByTestId('canvas-block-textarea'), { clipboardData: sheet() });
    await settle();
    const blocks = await savedBlocks();
    expect(blocks.map((b) => b.block_type)).toEqual(['table']);
    fireEvent.click(screen.getByTestId('canvas-undo-btn'));
    expect(document.querySelectorAll('[data-block-id]')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('canvas-redo-btn'));
    expect(document.querySelectorAll('[data-block-id]')).toHaveLength(1);
    expect(screen.getByTestId('canvas-block-table')).toBeInTheDocument();
  });

  it('pastes the text of cells into a note being written', async () => {
    await openPage([{
      id: 'a', page_id: PAGE, block_type: 'text', x: 0, y: 0, w: 200, h: 48, z_index: 1,
      payload_json: JSON.stringify({ text: 'Note' }), attachment_ids: [], file_id: null, canonical_key: null,
      source_uri: null, anchor_json: null, source_missing: false, fallback_text: null, schema_version: 1, updated_at: 100,
    }]);
    fireEvent.doubleClick(screen.getByTestId('canvas-block-text'));
    const editor = await screen.findByTestId('canvas-block-textarea');
    fireEvent.paste(editor, { clipboardData: sheet() });
    await settle();
    expect(notesClient.ingestAttachment).not.toHaveBeenCalled();
    expect(editor.textContent).toContain('00123');
  });

  it('preserves rich formatting (color, bold, link) when pasting Baidu-style HTML onto blank canvas', async () => {
    const html =
      '<a href="https://example.com/bd"><strong>OmniView</strong> <em style="font-style: normal; color: rgb(247, 49, 49);">高亮</em>内容</a>';
    const plain = 'OmniView 高亮内容';
    await openPage();
    fireEvent.paste(root(), {
      clipboardData: clipboard({ 'text/html': html, 'text/plain': plain }),
    });
    await settle();
    const [block] = await savedBlocks();
    expect(block!.block_type).toBe('text');
    const saved = JSON.parse(block!.payload_json) as { text: string };
    expect(saved.text).toBe(
      '[**OmniView** <span data-ov-color="#f73131">高亮</span>内容](https://example.com/bd)',
    );
  });

  it('preserves color and bold when pasting HTML into an active RichTextBlock', async () => {
    const html =
      '<p>Intro <span style="color: rgb(247, 49, 49); font-weight: bold;">Key</span></p>';
    await openPage([{
      id: 'rich-1', page_id: PAGE, block_type: 'text', x: 0, y: 0, w: 320, h: 48, z_index: 1,
      payload_json: JSON.stringify({ text: '' }), attachment_ids: [], file_id: null, canonical_key: null,
      source_uri: null, anchor_json: null, source_missing: false, fallback_text: null, schema_version: 1, updated_at: 100,
    }]);
    fireEvent.doubleClick(screen.getByTestId('canvas-block-text'));
    const editor = await screen.findByTestId('canvas-block-textarea');
    fireEvent.paste(editor, {
      clipboardData: clipboard({ 'text/html': html, 'text/plain': 'Intro Key' }),
    });
    await settle();
    expect(editor.querySelector('[data-ov-color="#f73131"]')?.textContent).toBe('Key');
    expect(editor.querySelector('strong')?.textContent).toBe('Key');
    const [block] = await savedBlocks();
    const saved = JSON.parse(block!.payload_json) as { text: string };
    expect(saved.text).toBe('Intro <span data-ov-color="#f73131">**Key**</span>');
  });

  it('keeps HTML pasted inside a code block as plain text', async () => {
    await openPage([{
      id: 'code-1', page_id: PAGE, block_type: 'text', x: 0, y: 0, w: 320, h: 80, z_index: 1,
      payload_json: JSON.stringify({ text: '```js\nlet a = 1;\n```' }), attachment_ids: [], file_id: null,
      canonical_key: null, source_uri: null, anchor_json: null, source_missing: false, fallback_text: null,
      schema_version: 1, updated_at: 100,
    }]);
    fireEvent.doubleClick(screen.getByTestId('canvas-block-text'));
    const editor = await screen.findByTestId('canvas-block-textarea');
    const codeText = editor.querySelector('pre code')!.firstChild!;
    getSelection()!.collapse(codeText, codeText.textContent!.length);
    fireEvent.paste(editor, {
      clipboardData: clipboard({
        'text/html': '<span style="color: rgb(247, 49, 49); font-weight: bold;">const b = 2;</span>',
        'text/plain': 'const b = 2;',
      }),
    });
    await settle();
    expect(editor.querySelector('pre [data-ov-color]')).toBeNull();
    expect(editor.querySelector('pre strong')).toBeNull();
    expect(editor.querySelector('pre')?.textContent).toContain('const b = 2;');
  });

  describe('from the menu', () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    afterEach(() => {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    });

    it('chooses the same way', async () => {
      const data: Record<string, string> = { 'text/plain': SHEET_TEXT, 'text/html': SHEET_HTML, 'image/png': '' };
      const item = { types: Object.keys(data), getType: async (type: string) => ({ text: async () => data[type] }) };
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { read: async () => [item], readText: async () => SHEET_TEXT },
      });
      await openPage();
      takeContextMenuContributions();
      fireEvent.contextMenu(stage(), { clientX: 50, clientY: 50 });
      await act(async () => { await takeContextMenuContributions().find((i) => i.id === 'canvas-paste-here')!.run(); });
      await settle();
      expect(notesClient.ingestAttachment).not.toHaveBeenCalled();
      expect((await savedBlocks()).map((b) => b.block_type)).toEqual(['table']);
      fireEvent.click(screen.getByTestId('canvas-undo-btn'));
      expect(document.querySelectorAll('[data-block-id]')).toHaveLength(0);
    });

    // WebView2 asks in a bubble of its own. It holds the focus, so the read that asked fails
    // with "Document is not focused" even when the answer was yes.
    it.each([['granted', true], ['denied', false]] as const)('when the first question is %s', async (state, pastes) => {
      const permissions = Object.getOwnPropertyDescriptor(navigator, 'permissions');
      const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
      const read = vi.fn()
        .mockRejectedValueOnce(new DOMException('Document is not focused.', 'NotAllowedError'))
        .mockResolvedValue([]);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true, value: { read, readText: async () => 'from the menu' },
      });
      Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query: async () => ({ state }) } });
      try {
        await openPage();
        takeContextMenuContributions();
        fireEvent.contextMenu(stage(), { clientX: 50, clientY: 50 });
        await act(async () => { await takeContextMenuContributions().find((i) => i.id === 'canvas-paste-here')!.run(); });
        await settle();
        expect(document.querySelectorAll('[data-block-id]')).toHaveLength(0);
        focused.mockReturnValue(true);
        fireEvent.focus(window);
        await settle();
        await settle();
        expect(document.querySelectorAll('[data-block-id]')).toHaveLength(pastes ? 1 : 0);
        expect(Boolean(screen.queryByTestId('canvas-notice-error'))).toBe(!pastes);
        expect(read).toHaveBeenCalledTimes(pastes ? 2 : 1);
      } finally {
        focused.mockRestore();
        if (permissions) Object.defineProperty(navigator, 'permissions', permissions);
        else Reflect.deleteProperty(navigator, 'permissions');
      }
    });
  });
});

describe('a note saved as a file of its own (R8)', () => {
  it('marks where pictures were left out', () => {
    const md = 'Before\n![](ov-att://a1)\n![Plan **B**](ov-att://a2)\nAfter';
    const marked = markOmittedImages(md, 'Image not included');
    expect(cleanWysiwygForFileExport(marked, true))
      .toBe('Before\n[Image not included]\n[Image not included] Plan **B**\nAfter');
    expect(cleanWysiwygForFileExport(marked, false))
      .toBe('Before\n[Image not included]\n[Image not included] Plan B\nAfter');
  });
});
