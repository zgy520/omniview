import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { CommandPalette } from '../components/CommandPalette';
import { NotesCanvasWorkspace } from '../components/canvas/NotesCanvasWorkspace';
import { NotesReferences } from '../components/shell/NotesReferences';
import type { CanvasBlockDto, NotesReference, NotesSearchHit } from '../generated/core';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { checkNotesSources, publishNotesPageChanged } from '../services/notesBridge';
import { notesClient } from '../services/notesClient';
import { systemClient } from '../services/systemClient';
import type { DocOpenResponse } from '../types/engine';

vi.mock('../services/notesClient', () => ({
  notesClient: {
    listTree: vi.fn(),
    loadPage: vi.fn(),
    savePagePatch: vi.fn().mockResolvedValue(undefined),
    searchNotebook: vi.fn(),
    listReferences: vi.fn(),
    checkSources: vi.fn(),
    relinkSource: vi.fn(),
    probeFileUri: vi.fn(),
    ingestFileUri: vi.fn(),
  },
}));

const client = vi.mocked(notesClient);
const FILE = 'file:///D:/a.txt';
const LONG = 'Quarterly_report_without_a_single_break_'.repeat(8);

function tab(extra: Partial<DocOpenResponse> = {}): DocOpenResponse {
  return {
    doc_id: 1, uri: FILE, file_id: 'f1', viewer_kind: 'text', canonical_key: 'blake3:a', identity_verified: true,
    metadata: { title: 'a.txt', mime_or_ext: 'txt', size_bytes: 3 }, ...extra,
  } as DocOpenResponse;
}

function reference(id: string, extra: Partial<NotesReference> = {}): NotesReference {
  return {
    notebook_title: 'Work', section_title: 'Contracts', page_id: 'p1', page_title: 'Terms',
    block_id: id, block_type: 'doc_ref', snippet: `quote ${id}`, anchor_json: null, ...extra,
  };
}

async function show(node: React.ReactNode, locale = 'en') {
  const i18n = await initI18nWithManifest(undefined, undefined, locale);
  applyLocaleToDocument(defaultManifest, locale);
  const wrap = (child: React.ReactNode) => <I18nextProvider i18n={i18n}>{child}</I18nextProvider>;
  const view = render(wrap(node));
  return { ...view, update: (child: React.ReactNode) => view.rerender(wrap(child)) };
}

beforeEach(() => {
  client.listTree.mockResolvedValue({
    notebooks: [{ id: 'n', title: 'Work', sort_order: 0, updated_at: 1 }],
    sections: [{ id: 's', notebook_id: 'n', title: 'Contracts', sort_order: 0, updated_at: 1 }],
    pages: [{ id: 'p1', section_id: 's', title: 'Terms', sort_order: 0, updated_at: 1 }],
  });
  client.listReferences.mockReset().mockResolvedValue([]);
  client.searchNotebook.mockReset().mockResolvedValue([]);
  client.checkSources.mockReset().mockResolvedValue(undefined);
  client.relinkSource.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  applyLocaleToDocument(defaultManifest, 'en');
});

describe('cards that use the open file', () => {
  it('counts them after the document is shown, lists them and goes to one', async () => {
    client.listReferences.mockResolvedValue([reference('b1'), reference('b2', { page_id: 'p2' })]);
    const onOpen = vi.fn();
    await show(<NotesReferences tab={tab()} onOpen={onOpen} />);
    expect(client.listReferences).not.toHaveBeenCalled();
    const button = await screen.findByTestId('notes-references-btn', {}, { timeout: 2000 });
    expect(button).toHaveTextContent('In notes: 2');
    expect(client.listReferences).toHaveBeenCalledExactlyOnceWith({ uri: FILE, fileId: 'f1', canonicalKey: 'blake3:a' });
    fireEvent.click(button);
    fireEvent.click(screen.getByTestId('notes-reference-b2'));
    expect(onOpen).toHaveBeenCalledWith('p2', 'b2');
    expect(screen.queryByTestId('notes-references-list')).toBeNull();
  });

  it('shows nothing for no cards, follows changes and drops the count of the last file', async () => {
    const { update } = await show(<NotesReferences tab={tab({ identity_verified: false })} onOpen={vi.fn()} />);
    await waitFor(() => expect(client.listReferences).toHaveBeenCalledOnce(), { timeout: 2000 });
    // A key that is not verified could belong to an older version of the file.
    expect(client.listReferences.mock.calls[0]![0].canonicalKey).toBeNull();
    expect(screen.queryByTestId('notes-references-btn')).toBeNull();

    client.listReferences.mockResolvedValue([reference('b1')]);
    act(() => { publishNotesPageChanged('p1'); publishNotesPageChanged('p1'); });
    await screen.findByTestId('notes-references-btn', {}, { timeout: 2000 });
    expect(client.listReferences).toHaveBeenCalledTimes(2);

    update(<NotesReferences tab={tab({ uri: 'file:///D:/b.txt' })} onOpen={vi.fn()} />);
    expect(screen.queryByTestId('notes-references-btn')).toBeNull();
  });

  it('does not ask for previews, notes or views without a file', async () => {
    vi.useFakeTimers();
    for (const other of [
      null,
      tab({ preview: true } as Partial<DocOpenResponse>),
      tab({ doc_id: -5, uri: 'note://p1', viewer_kind: 'canvas_page' }),
    ]) {
      const { unmount } = await show(<NotesReferences tab={other} onOpen={vi.fn()} />);
      act(() => { vi.advanceTimersByTime(5000); });
      unmount();
    }
    expect(client.listReferences).not.toHaveBeenCalled();
  });

  it('keeps long names inside the list', async () => {
    client.listReferences.mockResolvedValue([
      reference('b1', { page_title: LONG, notebook_title: LONG, section_title: LONG, snippet: LONG }),
    ]);
    await show(<NotesReferences tab={tab()} onOpen={vi.fn()} />, 'de');
    fireEvent.click(await screen.findByTestId('notes-references-btn', {}, { timeout: 2000 }));
    const row = screen.getByTestId('notes-reference-b1');
    expect(row).toHaveClass('min-w-0');
    for (const line of row.children) expect(line).toHaveClass('min-w-0', 'truncate');
  });
});

describe('note text in the command palette', () => {
  const hit = (id: string | null, snippet: string): NotesSearchHit => ({
    notebook_id: 'n2', notebook_title: 'Home', page_id: 'p9', section_id: 's', section_title: 'S',
    page_title: 'Garden', block_id: id, snippet,
  });
  const palette = (onOpenNotesCanvas = vi.fn(), onSetTheme = vi.fn()) => show(
    <CommandPalette
      open onClose={vi.fn()} tabs={[]} activeDocId={null} recentFiles={[]} themeIds={['dark']}
      onPickFile={vi.fn()} onSelectTab={vi.fn()} onOpenRecent={vi.fn()} onSetTheme={onSetTheme}
      onChangeLocale={vi.fn()} onOpenEntitlement={vi.fn()} onOpenNotesCanvas={onOpenNotesCanvas}
    />,
  );
  const type = (value: string) => fireEvent.change(screen.getByRole('combobox'), { target: { value } });

  it('searches every notebook from two characters on and goes to the card', async () => {
    client.searchNotebook.mockResolvedValue([hit(null, 'Garden'), hit('b7', 'plant the roses')]);
    const open = vi.fn();
    await palette(open);
    type('r');
    await act(() => new Promise((done) => setTimeout(done, 300)));
    expect(client.searchNotebook).not.toHaveBeenCalled();
    type('roses');
    const option = await screen.findByRole('option', { name: /plant the roses — Garden/ });
    expect(client.searchNotebook).toHaveBeenCalledExactlyOnceWith(null, 'roses', 100);
    expect(screen.getAllByRole('option')).toHaveLength(1);
    fireEvent.click(option);
    expect(open).toHaveBeenCalledWith('p9', 'b7');
  });

  it('puts them after the commands and never shows those of an earlier query', async () => {
    client.searchNotebook.mockResolvedValue([hit('b7', 'a dark corner')]);
    const setTheme = vi.fn();
    await palette(vi.fn(), setTheme);
    type('dark');
    await screen.findByRole('option', { name: /a dark corner/ });
    expect(screen.getAllByRole('option').at(-1)).toHaveTextContent('a dark corner');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    expect(setTheme).toHaveBeenCalledWith('dark');
    type('darker');
    expect(screen.queryByRole('option', { name: /a dark corner/ })).toBeNull();
  });
});

describe('cards whose file is gone', () => {
  const card = (id: string, missing: boolean): CanvasBlockDto => ({
    id, page_id: 'p1', block_type: 'doc_ref', x: 40, y: 40, w: 300, h: 156, z_index: 1,
    payload_json: JSON.stringify({ title: 'a.txt', viewerKind: 'text', excerpt: 'quoted' }),
    attachment_ids: [], file_id: null, canonical_key: 'blake3:a', source_uri: FILE, anchor_json: null,
    source_missing: missing, fallback_text: 'quoted', schema_version: 2, updated_at: 100,
  });
  const page = (blocks: CanvasBlockDto[], id = 'p1') => client.loadPage.mockResolvedValue({
    page: { id, section_id: 's', title: 'Terms', sort_order: 0, updated_at: 1 },
    viewport: { x: 0, y: 0, zoom: 1 }, blocks, edges: [],
  });
  const relink = async (locale?: string) => {
    page([card('b1', true)]);
    await show(<NotesCanvasWorkspace viewId="v" />, locale);
    fireEvent.click(await screen.findByTestId('canvas-relink-btn'));
  };

  it('looks for the files at most every 30 seconds', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await checkNotesSources('px');
    now.mockReturnValue(1_029_000);
    await checkNotesSources('px');
    expect(client.checkSources).toHaveBeenCalledTimes(1);
    await checkNotesSources('py');
    now.mockReturnValue(1_030_000);
    client.checkSources.mockRejectedValueOnce(new Error('busy'));
    await checkNotesSources('px');
    expect(client.checkSources.mock.calls).toEqual([['px'], ['py'], ['px']]);
  });

  it('checks an opened page, and again when the window gets the focus', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(9_000_000);
    page([card('b1', false)]);
    await show(<NotesCanvasWorkspace viewId="v" />);
    await screen.findByTestId('notes-canvas-stage');
    expect(screen.queryByTestId('canvas-relink-btn')).toBeNull();
    await waitFor(() => expect(client.checkSources).toHaveBeenCalledExactlyOnceWith('p1'), { timeout: 2000 });
    now.mockReturnValue(9_040_000);
    fireEvent.focus(window);
    expect(client.checkSources).toHaveBeenCalledTimes(2);
  });

  it('lets a card from an archive, which names no file, be pointed at one', async () => {
    vi.spyOn(systemClient, 'pickFileUri').mockResolvedValue('file:///D:/here.txt');
    client.probeFileUri.mockResolvedValue({ uri: 'file:///D:/here.txt', title: 'here.txt', mime: 'text/plain', size_bytes: 3 });
    page([{ ...card('b1', true), source_uri: null }]);
    await show(<NotesCanvasWorkspace viewId="v" />);
    fireEvent.click(await screen.findByTestId('canvas-relink-btn'));
    await waitFor(() => expect(client.savePagePatch).toHaveBeenCalled(), { timeout: 3000 });
    const saved = client.savePagePatch.mock.calls.at(-1)![0].upsertBlocks[0]!;
    // The words and the identity of what was quoted stay, so a different file is noticed on jump.
    expect(saved).toMatchObject({
      id: 'b1', source_uri: 'file:///D:/here.txt', source_missing: false, canonical_key: 'blake3:a',
      payload_json: card('b1', true).payload_json,
    });
    expect(screen.queryByTestId('canvas-relink-btn')).toBeNull();
    expect(client.relinkSource).not.toHaveBeenCalled();
  });

  it('links a clip from an archive in place and refuses a file of another kind', async () => {
    const pick = vi.spyOn(systemClient, 'pickFileUri').mockResolvedValue('file:///D:/a.txt');
    client.probeFileUri.mockResolvedValueOnce({ uri: 'file:///D:/a.txt', title: 'a.txt', mime: 'text/plain', size_bytes: 3 });
    client.savePagePatch.mockClear();
    page([{
      ...card('b1', true), source_uri: null, block_type: 'video', canonical_key: null,
      payload_json: JSON.stringify({ attachmentId: 'old', title: 'clip', mime: 'video/mp4', storageMode: 'linked', timestamps: [{ id: 't', timeMs: 5, text: 'here' }] }),
    }]);
    await show(<NotesCanvasWorkspace viewId="v" />);
    fireEvent.click(await screen.findByTestId('canvas-relink-btn'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not relink');
    expect(client.savePagePatch).not.toHaveBeenCalled();

    pick.mockResolvedValue('file:///D:/clip.mp4');
    client.probeFileUri.mockResolvedValueOnce({ uri: 'file:///D:/clip.mp4', title: 'clip.mp4', mime: 'video/mp4', size_bytes: 9 });
    client.ingestFileUri.mockResolvedValue({
      attachment: { id: 'new', blake3_hash: 'h', mime: 'video/mp4', size_bytes: 9, storage_mode: 'linked', local_uri: 'file:///D:/clip.mp4', ref_count: 1 },
      asset_url: '',
    });
    fireEvent.click(screen.getByTestId('canvas-relink-btn'));
    await waitFor(() => expect(client.savePagePatch).toHaveBeenCalled(), { timeout: 3000 });
    const saved = client.savePagePatch.mock.calls.at(-1)![0].upsertBlocks[0]!;
    expect(saved.attachment_ids).toEqual(['new']);
    expect(JSON.parse(saved.payload_json)).toMatchObject({
      attachmentId: 'new', title: 'clip', timestamps: [{ id: 't', timeMs: 5, text: 'here' }],
    });
  });

  it('updates the only card without asking', async () => {
    vi.spyOn(systemClient, 'pickFileUri').mockResolvedValue('file:///D:/new%20name.txt');
    client.listReferences.mockResolvedValue([reference('b1')]);
    client.relinkSource.mockResolvedValue({ content_differs: false, pages: 1, blocks: 1 });
    await relink();
    await waitFor(() => expect(client.relinkSource).toHaveBeenCalledExactlyOnceWith({
      oldUri: FILE, newUri: 'file:///D:/new%20name.txt', blockId: null, acceptDifferent: false,
    }));
    expect(await screen.findByTestId('notes-workspace-notice')).toHaveTextContent('1 card relinked to “new name.txt”');
  });

  it('asks about the other cards, and about a file with other content', async () => {
    vi.spyOn(systemClient, 'pickFileUri').mockResolvedValue('file:///D:/b.txt');
    client.listReferences.mockResolvedValue([reference('b1'), reference('b2'), reference('b3')]);
    client.relinkSource
      .mockResolvedValueOnce({ content_differs: true, pages: 0, blocks: 0 })
      .mockResolvedValueOnce({ content_differs: false, pages: 1, blocks: 1 });
    await relink();
    const all = await screen.findByTestId('relink-all');
    expect(all).toBeChecked();
    expect(screen.getByTestId('relink-dialog')).toHaveTextContent('Also update 2 other cards');
    expect(screen.queryByTestId('relink-differs')).toBeNull();
    fireEvent.click(all);
    fireEvent.click(screen.getByTestId('relink-confirm'));
    await screen.findByTestId('relink-differs');
    // The choice made in the first question is kept.
    expect(screen.getByTestId('relink-all')).not.toBeChecked();
    fireEvent.click(screen.getByTestId('relink-confirm'));
    await waitFor(() => expect(client.relinkSource).toHaveBeenCalledTimes(2));
    expect(client.relinkSource.mock.calls.map(([args]) => [args.blockId, args.acceptDifferent]))
      .toEqual([['b1', false], ['b1', true]]);
  });

  it('changes nothing when the user cancels, and says when it fails', async () => {
    const picker = vi.spyOn(systemClient, 'pickFileUri').mockResolvedValue(null);
    client.listReferences.mockResolvedValue([reference('b1'), reference('b2')]);
    await relink('fr');
    await waitFor(() => expect(picker).toHaveBeenCalledOnce());
    expect(client.listReferences).not.toHaveBeenCalled();

    picker.mockResolvedValue(`file:///D:/${LONG}.txt`);
    fireEvent.click(screen.getByTestId('canvas-relink-btn'));
    const dialog = await screen.findByTestId('relink-dialog');
    expect(dialog).toHaveClass('min-w-0', 'max-w-md');
    expect(dialog.querySelector('h2')).toHaveClass('wrap-anywhere');
    fireEvent.click(screen.getByTestId('relink-cancel'));
    expect(screen.queryByTestId('relink-dialog')).toBeNull();
    expect(client.relinkSource).not.toHaveBeenCalled();

    client.relinkSource.mockRejectedValue(new Error('gone'));
    fireEvent.click(screen.getByTestId('canvas-relink-btn'));
    fireEvent.click(await screen.findByTestId('relink-confirm'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Association impossible');
  });

  it('anchors NotesReferences popover above its button to avoid ExcerptNotice overlap (Package C)', async () => {
    client.listReferences.mockResolvedValue([reference('b1')]);
    await show(<NotesReferences tab={tab()} onOpen={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('notes-references-btn', {}, { timeout: 2000 }));
    const list = screen.getByTestId('notes-references-list');
    expect(list.className).toContain('absolute');
    expect(list.className).toContain('bottom-full');
    expect(list.className).not.toContain('fixed');
  });
});
