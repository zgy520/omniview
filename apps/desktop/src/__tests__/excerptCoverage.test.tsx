import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { addFilesToCanvas, MAX_FILES_AT_ONCE } from '../components/canvas/addFiles';
import { hasManagedCopy } from '../components/canvas/blockSchemas';
import { DocRefBlock } from '../components/canvas/blocks/DocRefBlock';
import { buildExplorerContextActions } from '../components/explorer/contextActions';
import { ConfigStructuredView } from '../components/text/ConfigStructuredView';
import { ProseReaderView } from '../components/text/ProseReaderView';
import { XmlTreeView } from '../components/text/XmlTreeView';
import { TextExcerpt, type ExcerptText } from '../components/text/textExcerpt';
import type { SourcePoint } from '../components/text/structuredBookmarks';
import type { CanvasBlockDto, NotesSavePagePatchArgs } from '../generated/core';
import { initI18nWithManifest } from '../i18n';
import {
  appendDocRefToCanvas, moveExcerpt, setActiveNotesPageId, subscribeNotesToast, type ExcerptReceipt,
} from '../services/notesBridge';
import { notesClient } from '../services/notesClient';
import { takeContextMenuContributions } from '../utils/contextMenuContributions';

vi.mock('../services/notesClient', () => ({
  notesClient: {
    listTree: vi.fn(), loadPage: vi.fn(), savePagePatch: vi.fn(), appendDocRef: vi.fn(),
    ensureDefaultPage: vi.fn(), ingestAttachment: vi.fn(), ingestFileUri: vi.fn(), probeFileUri: vi.fn(),
  },
}));

const defaults = { defaultNotebookTitle: 'N', defaultSectionTitle: 'S', defaultPageTitle: 'P' };
const noop = () => {};

describe('excerpts from structured views', () => {
  async function show(view: ReactNode, send?: (text: ExcerptText, point: SourcePoint) => void) {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    takeContextMenuContributions();
    render(
      <I18nextProvider i18n={i18n}>
        <TextExcerpt.Provider value={send ?? null}>{view}</TextExcerpt.Provider>
      </I18nextProvider>,
    );
  }
  const excerptAt = (el: Element) => {
    fireEvent.contextMenu(el);
    return takeContextMenuContributions().find((item) => item.id === 'excerpt-canvas');
  };

  it('never sends a secret that is hidden on screen', async () => {
    const send = vi.fn();
    await show(
      <ConfigStructuredView
        format="env" rawText={'HOST=example.org\nAPI_TOKEN=s3cr3t-value\n'} loading={false} tooLarge={false}
        fontSize={13} onSwitchToSource={noop} onJumpToSourceLine={noop}
      />, send,
    );
    excerptAt(screen.getByTestId('cfg-entry-0'))!.run();
    expect(send).toHaveBeenLastCalledWith('HOST = example.org', { line: 0 });
    excerptAt(screen.getByTestId('cfg-entry-1'))!.run();
    expect(send).toHaveBeenLastCalledWith('API_TOKEN', { line: 1 });
    fireEvent.click(screen.getByTestId('cfg-secret-toggle-1'));
    excerptAt(screen.getByTestId('cfg-entry-1'))!.run();
    expect(send).toHaveBeenLastCalledWith('API_TOKEN = s3cr3t-value', { line: 1 });
  });

  it('quotes an XML element with its content and source position', async () => {
    const send = vi.fn();
    await show(
      <XmlTreeView
        rawText={'<order id="7">\n  <item>Pen</item>\n  <paid/>\n</order>'} loading={false} tooLarge={false}
        fontSize={13} onSwitchToSource={noop} onJumpToSourceLine={noop}
      />, send,
    );
    excerptAt(screen.getByTestId('xml-node-order'))!.run();
    const [text, point] = send.mock.calls[0]!;
    expect(await text()).toBe('<order id="7">\n  <item>Pen</item>\n  <paid/>\n</order>');
    expect(point).toMatchObject({ line: 0 });
    excerptAt(screen.getByTestId('xml-node-item'))!.run();
    expect(send.mock.calls[1]![1]).toMatchObject({ line: 1 });
  });

  it('offers a passage only on a selection, and nothing without a canvas to send it to', async () => {
    const prose = (
      <ProseReaderView
        rawText={'First paragraph here.\n\nSecond paragraph here.'} loading={false} tooLarge={false}
        fontSize={13} onSwitchToSource={noop} onJumpToSourceLine={noop}
      />
    );
    const send = vi.fn();
    await show(prose, send);
    const second = screen.getByText('Second paragraph here.');
    expect(excerptAt(second)).toBeUndefined();
    const range = document.createRange();
    range.selectNodeContents(second);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    const item = excerptAt(second)!;
    expect(item.objectOnly).toBe(true);
    item.run();
    expect(send).toHaveBeenCalledWith('Second paragraph here.', { line: 2 });
    // Outside the selection.
    expect(excerptAt(screen.getByText('First paragraph here.'))).toBeUndefined();
    document.getSelection()!.removeAllRanges();
  });

  it('adds nothing to the menu where no text viewer provides the canvas', async () => {
    await show(
      <ConfigStructuredView
        format="env" rawText={'HOST=example.org\n'} loading={false} tooLarge={false}
        fontSize={13} onSwitchToSource={noop} onJumpToSourceLine={noop}
      />,
    );
    expect(excerptAt(screen.getByTestId('cfg-entry-0'))).toBeUndefined();
  });
});

describe('content sent to the notes', () => {
  let pages: Record<string, CanvasBlockDto[]>;
  let toasts: { excerpt?: ExcerptReceipt }[];

  beforeEach(() => {
    vi.clearAllMocks();
    pages = { p1: [], p2: [] };
    toasts = [];
    setActiveNotesPageId('p1');
    const snapshot = (id: string) => ({ page: { id }, blocks: pages[id]!, edges: [] }) as never;
    vi.mocked(notesClient.listTree).mockResolvedValue(
      { notebooks: [], sections: [], pages: [{ id: 'p1' }, { id: 'p2' }] } as never,
    );
    vi.mocked(notesClient.loadPage).mockImplementation(async (id) => snapshot(id));
    vi.mocked(notesClient.ensureDefaultPage).mockImplementation(async () => snapshot('p1'));
    vi.mocked(notesClient.savePagePatch).mockImplementation(async (patch: NotesSavePagePatchArgs) => {
      const ids = new Set([...patch.deleteBlockIds, ...patch.upsertBlocks.map((b) => b.id)]);
      pages[patch.pageId] = [...pages[patch.pageId]!.filter((b) => !ids.has(b.id)), ...patch.upsertBlocks];
    });
    vi.mocked(notesClient.appendDocRef).mockImplementation(async (args) => {
      const pageId = args.pageId ?? 'p1';
      const block = {
        id: `ref-${pages[pageId]!.length}-${pageId}`, page_id: pageId, block_type: 'doc_ref', x: 80, y: 80, w: 300, h: 156,
        z_index: 1, payload_json: JSON.stringify({ title: args.title, excerpt: args.excerpt }), attachment_ids: [],
        updated_at: 5,
      } as unknown as CanvasBlockDto;
      pages[pageId]!.push(block);
      return { page_id: pageId, block };
    });
    vi.mocked(notesClient.ingestAttachment).mockResolvedValue({ attachment: { id: 'pic' } } as never);
    vi.mocked(notesClient.probeFileUri).mockImplementation(async (uri) => {
      const title = uri.split('/').pop()!;
      if (title === 'gone.txt') throw new Error('missing');
      const mime = title.endsWith('.png') ? 'image/png' : title.endsWith('.mp4') ? 'video/mp4' : 'application/octet-stream';
      return { uri, title, mime, size_bytes: title === 'big.mp4' ? 900 * 1024 * 1024 : 10 };
    });
    vi.mocked(notesClient.ingestFileUri).mockImplementation(async ({ uri, mode, mime }) => {
      if (uri.endsWith('bad.png')) throw new Error('attachment_mime_mismatch');
      return { attachment: { id: `att-${uri.split('/').pop()}`, storage_mode: mode, mime } } as never;
    });
    return subscribeNotesToast((toast) => toasts.push(toast));
  });

  const picture = { bytes: new Uint8Array([1]), mime: 'image/webp', width: 640, height: 320 };
  const image = () => appendDocRefToCanvas({
    title: 'cat.png', sourceUri: 'file:///D:/cat.png', viewerKind: 'image', excerpt: 'cat.png (9×9)', picture, defaults,
  });

  it('keeps a picture on the card, also after it moves to another page', async () => {
    await image();
    const [card] = pages.p1!;
    expect(card).toMatchObject({ attachment_ids: ['pic'], h: 136 + 112 });
    expect(JSON.parse(card!.payload_json)).toEqual({ title: 'cat.png', excerpt: 'cat.png (9×9)', attachmentId: 'pic' });
    // Refused if the user changed the card in the meantime.
    expect(vi.mocked(notesClient.savePagePatch).mock.calls[0]![0].sourceViewId).toBe(`excerpt:${card!.id}`);
    await moveExcerpt(toasts[0]!.excerpt!, 'p2');
    expect(pages.p1).toEqual([]);
    expect(pages.p2![0]!.attachment_ids).toEqual(['pic']);
  });

  it('still makes the card when the picture cannot be stored', async () => {
    vi.mocked(notesClient.ingestAttachment).mockRejectedValue(new Error('disk full'));
    await image();
    expect(pages.p1).toHaveLength(1);
    expect(toasts[0]!.excerpt).toBeDefined();
  });

  it('does not take the preview picture for a copy of the source', async () => {
    const card = { payload_json: '{"attachmentId":"pic"}', attachment_ids: ['pic'] };
    expect(hasManagedCopy({ ...card, block_type: 'image' })).toBe(true);
    expect(hasManagedCopy({ ...card, block_type: 'doc_ref' })).toBe(false);
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <DocRefBlock
          pageId="p1" sourceUri="file:///D:/cat.png" sourceMissing onJumpToRef={vi.fn()}
          payloadJson='{"title":"cat.png","excerpt":"cat","attachmentId":"pic"}'
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('canvas-docref-picture')).toHaveAttribute('src', expect.stringContaining('pic'));
    expect(screen.getByTestId('canvas-docref-jump-btn')).toBeDisabled();
  });

  it('adds files by kind below the page content and counts what is left out', async () => {
    pages.p1 = [{ id: 'old', y: 100, h: 50, z_index: 4 } as CanvasBlockDto];
    const file = (name: string, isDir = false) => ({ uri: `file:///D:/${name}`, isDir });
    expect(await addFilesToCanvas(
      ['a.png', 'big.mp4', 'spec.pdf', 'bad.png', 'gone.txt', 'e.pdf'].map((n) => file(n)).concat(file('dir', true)), defaults,
    )).toBe(true);
    const added = pages.p1.slice(1);
    expect(added.map((b) => b.block_type)).toEqual(['image', 'video', 'file', 'file', 'file']);
    expect(JSON.parse(added[1]!.payload_json).storageMode).toBe('linked');
    expect(added.every((b) => b.y >= 150 && b.z_index > 4)).toBe(true);
    // Four in a row, the fifth below the tallest of them.
    expect(added[4]!.y).toBeGreaterThanOrEqual(added[0]!.y + 420);
    const { excerpt } = toasts[0]!;
    expect(excerpt!.files).toEqual({ added: 5, skipped: 2 });
    const { removed } = await moveExcerpt(excerpt!, 'p2');
    expect(removed).toBe(true);
    expect(pages.p1.map((b) => b.id)).toEqual(['old']);
    expect(pages.p2).toHaveLength(5);
  });

  it('adds nothing for folders alone and stops at the limit', async () => {
    expect(await addFilesToCanvas([{ uri: 'file:///D:/dir/', isDir: true }], defaults)).toBe(false);
    expect(await addFilesToCanvas([{ uri: 'file:///D:/gone.txt', isDir: false }], defaults)).toBe(false);
    expect(toasts).toEqual([]);
    const many = Array.from({ length: MAX_FILES_AT_ONCE + 3 }, (_, i) => ({ uri: `file:///D:/${i}.pdf`, isDir: false }));
    await addFilesToCanvas(many, defaults);
    await waitFor(() => expect(toasts[0]!.excerpt!.files).toEqual({ added: MAX_FILES_AT_ONCE, skipped: 3 }));
  });

  it('offers files and mixed selections to the canvas, not a folder alone', () => {
    const offers = (input: Parameters<typeof buildExplorerContextActions>[0]) =>
      buildExplorerContextActions(input).some((action) => action.id === 'add_to_canvas');
    expect(offers({ selectedCount: 1, isFile: true, name: 'a.pdf', writable: false })).toBe(true);
    expect(offers({ selectedCount: 1, isDir: true, name: 'd' })).toBe(false);
    expect(offers({ selectedCount: 3, isDir: true, name: 'd' })).toBe(true);
  });
});
