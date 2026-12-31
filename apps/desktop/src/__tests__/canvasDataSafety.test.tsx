import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import type { CanvasBlockDto, CanvasEdgeDto, NotePageSummary } from '../generated/core';
import { initI18nWithManifest } from '../i18n';
import { CanvasHistoryStack } from '../components/canvas/canvasHistory';
import { buildScene } from '../components/canvas/canvasExport';
import { mergeConflict } from '../components/canvas/canvasConflict';
import { blockContentEqual } from '../components/canvas/canvasGeometry';
import { NotesCanvasWorkspace } from '../components/canvas/NotesCanvasWorkspace';
import { notesClient } from '../services/notesClient';
import { systemClient } from '../services/systemClient';
import { deliverRecording } from '../components/canvas/recordingDelivery';
import {
  publishNotesPageChanged,
  setActiveNotesPageId,
  subscribeNotesToast,
  type NotesToastPayload,
} from '../services/notesBridge';
import { publishResourceMutated } from '../services/resourceMutationBus';
import { confirmCloseViews, hasDirtyViews, setDirtyPromptResolver } from '../utils/dirtyGuardRegistry';

vi.mock('../services/notesClient', () => ({
  notesClient: {
    listTree: vi.fn(),
    ensureDefaultPage: vi.fn(),
    loadPage: vi.fn(),
    savePagePatch: vi.fn(),
    ingestAttachment: vi.fn(),
    probeFileUri: vi.fn(),
  },
}));
vi.mock('../services/systemClient', async () => {
  const actual = await vi.importActual<typeof import('../services/systemClient')>('../services/systemClient');
  return {
    ...actual,
    systemClient: {
      ...actual.systemClient,
      pickFileUri: vi.fn(),
    },
  };
});

const page = (id: string): NotePageSummary => ({ id, section_id: 's', title: id, sort_order: 0, updated_at: 1 });

function block(id: string, extra: Partial<CanvasBlockDto> = {}): CanvasBlockDto {
  return {
    id, page_id: 'pg-1', block_type: 'text', x: 0, y: 0, w: 220, h: 100, z_index: 0,
    payload_json: JSON.stringify({ text: id }), attachment_ids: [], file_id: null, canonical_key: null,
    source_uri: null, anchor_json: null, source_missing: false, fallback_text: null,
    schema_version: 1, updated_at: 100, ...extra,
  };
}

const line = (id: string, from: string, to: string): CanvasEdgeDto => ({
  id, page_id: 'pg-1', from_block_id: from, to_block_id: to, from_port: 'right', to_port: 'left',
  style_json: '{}', label: null, updated_at: 1,
});

/** Behaves like storage where it matters: ids sorted, unknown attachments dropped. */
let stored: Map<string, CanvasBlockDto>;
const known = new Set(['att-a', 'att-b']);

async function openCanvas(viewId: string) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  return render(<I18nextProvider i18n={i18n}><NotesCanvasWorkspace viewId={viewId} /></I18nextProvider>);
}

const save = () => fireEvent.keyDown(screen.getByTestId('notes-canvas-stage-root'), { key: 's', ctrlKey: true });
const textOf = (id: string) => (JSON.parse(stored.get(id)!.payload_json) as { text: string }).text;

beforeEach(() => {
  vi.clearAllMocks();
  stored = new Map();
  vi.mocked(notesClient.listTree).mockResolvedValue({
    notebooks: [{ id: 'n', title: 'N', sort_order: 0, updated_at: 1 }],
    sections: [{ id: 's', notebook_id: 'n', title: 'S', sort_order: 0, updated_at: 1 }],
    pages: [page('pg-1'), page('pg-2')],
  });
  vi.mocked(notesClient.loadPage).mockImplementation(async (id) => ({
    page: page(id), viewport: { x: 0, y: 0, zoom: 1 }, edges: [],
    blocks: [...stored.values()].filter((b) => b.page_id === id).map((b) => ({ ...b })),
  }));
  vi.mocked(notesClient.savePagePatch).mockImplementation(async (patch) => {
    for (const b of patch.upsertBlocks) {
      stored.set(b.id, { ...b, attachment_ids: b.attachment_ids.filter((a) => known.has(a)).sort() });
    }
    for (const id of patch.deleteBlockIds) stored.delete(id);
  });
});

afterEach(() => {
  setDirtyPromptResolver(null);
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'mediaDevices');
});

describe('canvas history and changes from outside', () => {
  it('keeps snapshots isolated from mutable input, attachment order and replayed scenes', () => {
    const history = new CanvasHistoryStack();
    const a = block('a', { attachment_ids: ['i', 'j'] });
    const scene = { blocks: [a, block('b')], edges: [line('l', 'a', 'b')] };
    history.push(scene);
    history.push(scene);
    a.attachment_ids.reverse();
    a.file_id = 'new-file';
    scene.edges[0].updated_at++;
    history.push(scene);
    a.x = 20;
    a.attachment_ids.push('later');
    const latest = history.undo(scene)!;
    expect(latest.blocks[0]).toMatchObject({ x: 0, file_id: 'new-file', attachment_ids: ['j', 'i'] });
    expect(latest.edges[0].updated_at).toBe(2);
    const earlier = history.undo(latest)!;
    expect(earlier.blocks[0]).toMatchObject({ file_id: null, attachment_ids: ['i', 'j'] });
    earlier.blocks[0].attachment_ids.length = 0;
    earlier.edges[0].label = 'changed';
    const first = history.undo(earlier)!;
    expect(first.blocks[0].attachment_ids).toEqual(['i', 'j']);
    expect(first.edges[0]).toMatchObject({ updated_at: 1, label: null });
  });

  it('applies external changes to both branches without sharing data with the incoming scene', () => {
    const history = new CanvasHistoryStack();
    const snap = (x: number) => ({ blocks: [block('a', { x }), block('b')], edges: [line('l', 'a', 'b')] });
    history.push(snap(1));
    history.push(snap(2));
    const current = history.undo(snap(3))!;
    const incoming = snap(3);
    incoming.blocks[0].attachment_ids = ['external'];
    incoming.blocks.push(block('c', { attachment_ids: ['new'] }));
    incoming.edges[0].label = 'remote';
    history.rebase({
      blocks: new Map(snap(3).blocks.map((b) => [b.id, b])),
      edges: new Map([['l', line('l', 'a', 'b')]]),
    }, incoming);
    incoming.blocks[0].attachment_ids.length = 0;
    incoming.blocks[2].attachment_ids.length = 0;
    const future = history.redo(current)!;
    expect(future.edges[0].label).toBe('remote');
    expect(future.blocks[0]).toMatchObject({ x: 3, attachment_ids: ['external'] });
    expect(future.blocks[2].attachment_ids).toEqual(['new']);
    const earlier = history.undo(history.undo(future)!)!;
    expect(earlier.blocks[0]).toMatchObject({ x: 1, attachment_ids: ['external'] });
    expect(earlier.blocks[2].attachment_ids).toEqual(['new']);
  });

  it('rebases every step field by field and never leaves a dangling line', () => {
    const history = new CanvasHistoryStack();
    history.push({ blocks: [block('a', { x: 1 })], edges: [] });
    history.push({ blocks: [block('a', { x: 2 }), block('b'), block('gone')], edges: [line('l', 'b', 'gone')] });

    const before = {
      blocks: new Map([block('a', { x: 3 }), block('b'), block('gone')].map((b) => [b.id, b])),
      edges: new Map([['l', line('l', 'b', 'gone')]]),
    };
    history.rebase(before, {
      blocks: [block('a', { x: 3, payload_json: '{"text":"theirs"}' }), block('b'), block('excerpt')],
      edges: [line('new', 'b', 'excerpt')],
    });

    const current = { blocks: [], edges: [] };
    const newer = history.undo(current)!;
    expect(newer.blocks.map((b) => b.id)).toEqual(['a', 'b', 'excerpt']);
    expect(newer.edges.map((e) => e.id)).toEqual(['new']);
    // Their text, my earlier position.
    expect(newer.blocks[0]).toMatchObject({ x: 2, payload_json: '{"text":"theirs"}' });
    const older = history.undo(newer)!;
    expect(older.blocks.map((b) => b.id)).toEqual(['a', 'excerpt']);
    expect(older.edges).toEqual([]);
  });

  it('keeps an excerpt that arrived after the edit being undone', async () => {
    await openCanvas('undo-excerpt');
    fireEvent.click(await screen.findByTestId('canvas-add-text-btn'));
    const editor = await screen.findByTestId('canvas-block-textarea');
    editor.textContent = 'mine';
    fireEvent.input(editor);
    fireEvent.blur(editor);
    save();
    await waitFor(() => expect(stored.size).toBe(1));

    stored.set('excerpt', block('excerpt', { x: 400 }));
    act(() => publishNotesPageChanged('pg-1', 'other-view'));
    await waitFor(() => expect(screen.getAllByTestId('canvas-block-text')).toHaveLength(2));

    fireEvent.click(screen.getByTestId('canvas-undo-btn'));
    fireEvent.click(screen.getByTestId('canvas-undo-btn'));
    save();
    await waitFor(() => expect([...stored.keys()]).toEqual(['excerpt']));
  });

  it('removes a block that another window deleted', async () => {
    stored.set('a', block('a'));
    stored.set('b', block('b', { x: 400 }));
    await openCanvas('remote-delete');
    await waitFor(() => expect(screen.getAllByTestId('canvas-block-text')).toHaveLength(2));
    stored.delete('b');
    act(() => publishNotesPageChanged('pg-1', 'other-view'));
    await waitFor(() => expect(screen.getAllByTestId('canvas-block-text')).toHaveLength(1));
  });
});

it('opens the page clicked last while an earlier one is still loading', async () => {
  const tree = await notesClient.listTree();
  vi.mocked(notesClient.listTree).mockResolvedValue({ ...tree, pages: [...tree.pages, page('pg-3')] });
  for (const id of ['pg-2', 'pg-3']) stored.set(id, block(id, { page_id: id }));
  await openCanvas('last-click');
  await screen.findByTestId('canvas-add-text-btn');
  fireEvent.click(screen.getByTestId('notes-page-item-pg-2'));
  fireEvent.click(screen.getByTestId('notes-page-item-pg-3'));
  expect(await screen.findByTestId('canvas-block-text')).toHaveTextContent('pg-3');
});

it('reports unreadable images without mutating the live canvas or fetching all at once', async () => {
  let active = 0;
  let peak = 0;
  vi.stubGlobal('fetch', async () => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return { ok: false };
  });
  const world = document.createElement('div');
  for (let i = 0; i < 9; i++) {
    const image = document.createElement('img');
    image.src = 'blob:missing-' + i;
    world.appendChild(image);
  }
  const scene = await buildScene(world, { x: 0, y: 0, w: 500, h: 500 });
  expect(peak).toBe(4);
  expect(scene.missingImages).toBe(9);
  expect(scene.svg.querySelectorAll('img[src]')).toHaveLength(0);
  expect(world.querySelectorAll('img[src]')).toHaveLength(9);
});

it('finishes a delayed multi-image paste on the source page before switching', async () => {
  let resume!: () => void;
  const pause = new Promise<void>(resolve => { resume = resolve; });
  vi.mocked(notesClient.ingestAttachment).mockImplementation(async (_page, mime, data) => {
    await pause;
    return {
      attachment: {
        id: data[0] === 1 ? 'att-a' : 'att-b', blake3_hash: 'h', mime, size_bytes: 1, storage_mode: 'managed',
        local_uri: null, ref_count: 1,
      },
      asset_url: '',
    };
  });
  await openCanvas('paste-switch');
  const stage = await screen.findByTestId('notes-canvas-stage-root');
  const files = [1, 2].map(n => ({ name: n + '.png', type: 'image/png', arrayBuffer: async () => new Uint8Array([n]).buffer }));
  fireEvent.paste(stage, { clipboardData: { files, getData: () => '' } });
  await waitFor(() => expect(notesClient.ingestAttachment).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByTestId('notes-page-item-pg-2'));
  await act(async () => { await Promise.resolve(); });
  await act(async () => { resume(); });
  await waitFor(() => expect(notesClient.loadPage).toHaveBeenCalledWith('pg-2'));
  expect([...stored.values()].map(b => [b.page_id, ...b.attachment_ids])).toEqual([
    ['pg-1', 'att-a'], ['pg-1', 'att-b'],
  ]);
});

it('keeps saving a note whose images are not in id order or are unknown', async () => {
  const text = '![x](ov-att://att-b)\n![y](ov-att://att-a)\n![z](ov-att://nope)\ntail';
  stored.set('t', block('t', { payload_json: JSON.stringify({ text }), attachment_ids: ['att-a', 'att-b'] }));
  await openCanvas('two-images');
  for (const word of ['one', 'two', 'three']) {
    const target = await screen.findByTestId('canvas-block-text');
    fireEvent.doubleClick(target);
    const editor = await screen.findByTestId('canvas-block-textarea');
    editor.lastElementChild!.textContent = word;
    fireEvent.input(editor);
    fireEvent.blur(editor);
    save();
    await waitFor(() => expect(textOf('t').endsWith(word)).toBe(true));
    expect(screen.getByTestId('canvas-save-status')).not.toHaveTextContent(/failed/i);
    fireEvent.keyDown(screen.getByTestId('notes-canvas-stage-root'), { key: 'Escape' });
  }
});

describe('a page changed in two windows', () => {
  it('does not take a completed file identity for an edit', () => {
    const card = block('a', { file_id: 'f', canonical_key: null });
    const known = { ...card, file_id: 'merged', canonical_key: 'blake3:abc' };
    expect(blockContentEqual(card, known)).toBe(true);
    expect(blockContentEqual(card, { ...known, x: 5 })).toBe(false);
  });

  const change = (id: string, text: string, extra: Partial<CanvasBlockDto> = {}) =>
    stored.set(id, { ...stored.get(id)!, payload_json: JSON.stringify({ text }), updated_at: 200, ...extra });

  /** Leaves this view with an unsaved edit of `a` that another window edited as well. */
  async function conflict(viewId: string) {
    stored.set('a', block('a'));
    stored.set('b', block('b', { x: 400 }));
    await openCanvas(viewId);
    fireEvent.doubleClick((await screen.findAllByTestId('canvas-block-text'))[0]!);
    const editor = await screen.findByTestId('canvas-block-textarea');
    editor.firstElementChild!.textContent = 'mine';
    change('a', 'theirs');
    change('b', 'theirs too');
    fireEvent.input(editor);
    fireEvent.blur(editor);
    save();
    await screen.findByTestId('canvas-conflict');
    expect(textOf('a')).toBe('theirs');
  }

  it('explains why the page cannot be left and saves my version on request', async () => {
    await conflict('conflict-mine');
    fireEvent.click(screen.getByTestId('notes-page-item-pg-2'));
    await waitFor(() => expect(screen.getByTestId('canvas-conflict')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('canvas-conflict-mine'));
    await waitFor(() => expect(textOf('a')).toBe('mine'));
    expect(textOf('b')).toBe('theirs too');
    expect(screen.queryByTestId('canvas-conflict')).toBeNull();
    fireEvent.click(screen.getByTestId('notes-page-item-pg-2'));
    await waitFor(() => expect(notesClient.loadPage).toHaveBeenLastCalledWith('pg-2'));
  });

  it('takes the other version and can bring mine back', async () => {
    await conflict('conflict-theirs');
    fireEvent.click(screen.getByTestId('canvas-conflict-theirs'));
    await waitFor(() => expect(screen.queryByTestId('canvas-conflict')).toBeNull());
    expect(screen.getByTestId('notes-canvas-stage')).toHaveTextContent('theirs');
    expect(textOf('a')).toBe('theirs');
    fireEvent.click(screen.getByTestId('canvas-undo-btn'));
    save();
    await waitFor(() => expect(textOf('a')).toBe('mine'));
    expect(textOf('b')).toBe('theirs too');
  });

  it('merges by field and settles deletions by choice', () => {
    const base = {
      blocks: new Map(['a', 'mineGone', 'theirsGone', 'idle'].map((id) => [id, block(id)])),
      edges: new Map([['e', line('e', 'a', 'theirsGone')]]),
    };
    const mine = {
      blocks: [block('a', { x: 5 }), block('theirsGone', { x: 9 }), block('idle'), block('new')],
      edges: [line('e', 'a', 'theirsGone')],
    };
    const theirs = {
      blocks: [block('a', { payload_json: '{"text":"t"}' }), block('mineGone', { x: 7 }), block('added')],
      edges: [],
    };
    const keepMine = mergeConflict(base, mine, theirs, 'mine');
    expect(keepMine.blocks.map((b) => b.id)).toEqual(['a', 'theirsGone', 'new', 'added']);
    expect(keepMine.blocks[0]).toMatchObject({ x: 5, payload_json: '{"text":"t"}' });
    const useTheirs = mergeConflict(base, mine, theirs, 'theirs');
    expect(useTheirs.blocks.map((b) => b.id)).toEqual(['a', 'new', 'mineGone', 'added']);
    expect(useTheirs.edges).toEqual([]);
    expect(useTheirs.blocks[0]).toMatchObject({ x: 5, payload_json: '{"text":"t"}' });
    expect(mergeConflict(base, theirs, mine, 'theirs').blocks[0]).toMatchObject({ x: 5, payload_json: '{"text":"t"}' });
  });

  it('resolves only overlapping fields and keeps attachment references with their payload', () => {
    const base = { blocks: new Map([['a', block('a')]]), edges: new Map() };
    const mine = { blocks: [block('a', { x: 5, y: 12, payload_json: '{"text":"local"}' })], edges: [] };
    const theirs = { blocks: [block('a', { x: 8, w: 350, payload_json: '{"image":"att-a"}',
      attachment_ids: ['att-a'], fallback_text: 'image' })], edges: [] };
    expect(mergeConflict(base, mine, theirs, 'mine').blocks[0]).toMatchObject({
      x: 5, y: 12, w: 350, attachment_ids: [], fallback_text: null, payload_json: '{"text":"local"}',
    });
    expect(mergeConflict(base, mine, theirs, 'theirs').blocks[0]).toMatchObject({
      x: 8, y: 12, w: 350, attachment_ids: ['att-a'], fallback_text: 'image',
    });
  });
});

it.each(['canvas-tool-pan-btn', 'canvas-insert-space-toggle'])('%s does not drag the block under the pointer', async (tool) => {
  stored.set('a', block('a', { x: 40, y: 40 }));
  await openCanvas(tool);
  const target = await screen.findByTestId('canvas-block-text');
  fireEvent.click(screen.getByTestId(tool));
  fireEvent.mouseDown(target, { button: 0, clientX: 60, clientY: 60 });
  fireEvent.mouseMove(window, { clientX: 160, clientY: 140 });
  fireEvent.mouseUp(window, { clientX: 160, clientY: 140 });
  expect(target.style.left).toBe('40px');
});

it('keeps showing an imported image after its original is deleted', async () => {
  const uri = 'file:///D:/pics/a.png';
  stored.set('img', block('img', {
    block_type: 'image', payload_json: JSON.stringify({ attachmentId: 'att-a', mime: 'image/png' }),
    attachment_ids: ['att-a'], source_uri: uri,
  }));
  stored.set('card', block('card', { block_type: 'file', payload_json: '{"title":"a.png"}', source_uri: uri }));
  await openCanvas('managed-copy');
  await screen.findByTestId('canvas-block-image');
  act(() => publishResourceMutated({
    event: 'resource_mutated', op_id: 1, kind: 'deleted', uri, target_uri: null, is_dir: false, trashed: true,
  }));
  expect(await screen.findByTestId('canvas-file-missing-badge')).toBeInTheDocument();
  expect(screen.queryByTestId('canvas-image-missing-badge')).toBeNull();
});

describe('recordings', () => {
  const stopTrack = vi.fn();

  beforeEach(() => {
    if (!Blob.prototype.arrayBuffer) {
      Object.defineProperty(Blob.prototype, 'arrayBuffer', {
        configurable: true, value: async () => new Uint8Array([1, 2]).buffer,
      });
    }
    stopTrack.mockClear();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] })) },
    });
    vi.stubGlobal('MediaRecorder', class {
      static isTypeSupported() { return true; }
      state = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable?: (e: { data: Blob }) => void;
      onstop?: () => void;
      start() { this.state = 'recording'; }
      stop() {
        this.state = 'inactive';
        queueMicrotask(() => {
          this.ondataavailable?.({ data: new Blob(['ab']) });
          this.onstop?.();
        });
      }
    });
    vi.mocked(notesClient.ingestAttachment).mockResolvedValue({
      attachment: {
        id: 'att-a', blake3_hash: 'h', mime: 'audio/webm', size_bytes: 2, storage_mode: 'managed',
        local_uri: null, ref_count: 1,
      },
      asset_url: '',
    });
  });

  async function startRecording(viewId: string) {
    await openCanvas(viewId);
    fireEvent.click(await screen.findByTestId('canvas-record-audio-btn'));
    await waitFor(() => expect(hasDirtyViews([viewId])).toBe(true));
  }

  it('stores a recording on its own page when the user opens another one', async () => {
    await startRecording('rec-switch');
    fireEvent.click(screen.getByTestId('notes-page-item-pg-2'));
    await waitFor(() => expect([...stored.values()]).toMatchObject([
      { page_id: 'pg-1', block_type: 'audio', attachment_ids: ['att-a'] },
    ]));
    expect(stopTrack).toHaveBeenCalled();
    expect(hasDirtyViews('all')).toBe(false);
  });

  it('asks before closing and saves the recording with the page', async () => {
    await startRecording('rec-close');
    setDirtyPromptResolver(async () => 'save');
    await act(async () => { expect(await confirmCloseViews(['rec-close'], 'tab')).toBe(true); });
    expect([...stored.values()]).toMatchObject([{ block_type: 'audio' }]);
  });

  it('keeps a recording that could not be stored and retries it', async () => {
    vi.mocked(notesClient.ingestAttachment).mockRejectedValueOnce(new Error('disk full'));
    await startRecording('rec-fail');
    fireEvent.click(screen.getByTestId('notes-page-item-pg-2'));
    await waitFor(() => expect(notesClient.ingestAttachment).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(hasDirtyViews('all')).toBe(true));
    expect(stored.size).toBe(0);

    setDirtyPromptResolver(async () => 'save');
    expect(await confirmCloseViews('all', 'quit')).toBe(true);
    expect([...stored.values()]).toMatchObject([{ page_id: 'pg-1', block_type: 'audio' }]);
    expect(hasDirtyViews('all')).toBe(false);
  });

  it('turns the microphone off when permission arrives after leaving', async () => {
    let allow!: () => void;
    vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementationOnce(() => new Promise((resolve) => {
      allow = () => resolve({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream);
    }));
    const app = await openCanvas('rec-late');
    fireEvent.click(await screen.findByTestId('canvas-record-audio-btn'));
    app.unmount();
    await act(async () => allow());
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(notesClient.ingestAttachment).not.toHaveBeenCalled();
  });

  it('settles finish() on MediaRecorder.onerror without hanging close confirmation', async () => {
    vi.stubGlobal('MediaRecorder', class {
      static isTypeSupported() { return true; }
      state = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable?: (e: { data: Blob }) => void;
      onstop?: () => void;
      onerror?: () => void;
      start() { this.state = 'recording'; }
      stop() {
        this.state = 'inactive';
        queueMicrotask(() => {
          this.onerror?.();
        });
      }
    });
    await startRecording('rec-err');
    setDirtyPromptResolver(async () => 'save');
    await act(async () => {
      expect(await confirmCloseViews(['rec-err'], 'tab')).toBe(false);
    });
    expect(stopTrack).toHaveBeenCalled();
  });

  it('does not trap dirty guard forever when recording exceeds 64 MiB limit', async () => {
    const oversized = new Uint8Array(64 * 1024 * 1024 + 1);
    const ok = await deliverRecording({
      pageId: 'pg-1',
      pageTitle: 'pg-1',
      title: 'huge.webm',
      bytes: oversized,
      mime: 'audio/webm',
      x: 0,
      y: 0,
      zIndex: 1,
      defaults: { defaultNotebookTitle: 'N', defaultSectionTitle: 'S', defaultPageTitle: 'P' },
      insert: () => false,
    });
    expect(ok).toBe(false);
    expect(hasDirtyViews('all')).toBe(false);
  });

  // The engine rejects with a plain object. Only `params.detail` says why.
  const gone = { code: 'INTERNAL_ERROR', params: { detail: 'note_page_not_found' }, recoverable: false };

  it('puts a recording on the open page once its own page is deleted, and says where', async () => {
    stored.set('b', block('b', { page_id: 'pg-2', x: 40, y: 60, h: 100, z_index: 4 }));
    const ingest = vi.mocked(notesClient.ingestAttachment).getMockImplementation()!;
    vi.mocked(notesClient.ingestAttachment).mockImplementation(async (id, ...rest) => {
      if (id === 'pg-1') throw gone;
      return ingest(id, ...rest);
    });
    const toasts: NotesToastPayload[] = [];
    const stop = subscribeNotesToast((toast) => toasts.push(toast));
    await startRecording('rec-deleted');
    fireEvent.click(screen.getByTestId('notes-page-item-pg-2'));
    await waitFor(() => expect(stored.size).toBe(2));
    const audio = [...stored.values()].find((b) => b.block_type === 'audio')!;
    expect(audio).toMatchObject({ page_id: 'pg-2', x: 40, y: 192, z_index: 5, attachment_ids: ['att-a'] });
    await waitFor(() => expect(hasDirtyViews('all')).toBe(false));
    expect(toasts).toMatchObject([{ kind: 'success', excerpt: { pageId: 'pg-2', blockIds: [audio.id] } }]);
    stop();
  });

  it('makes a page for the recording when none is left, and gives up on one that can never be stored', async () => {
    setActiveNotesPageId(null);
    const defaults = { defaultNotebookTitle: 'N', defaultSectionTitle: 'S', defaultPageTitle: 'P' };
    const rec = {
      pageId: 'pg-1', pageTitle: 'pg-1', title: 'r.webm', bytes: new Uint8Array([1]), mime: 'audio/webm',
      x: 0, y: 0, zIndex: 1, defaults, insert: () => false,
    };
    vi.mocked(notesClient.ensureDefaultPage).mockImplementation(async () => notesClient.loadPage('pg-new'));
    vi.mocked(notesClient.ingestAttachment).mockRejectedValueOnce(gone);
    expect(await deliverRecording(rec)).toBe(true);
    expect(notesClient.ensureDefaultPage).toHaveBeenCalledWith(defaults);
    expect([...stored.values()]).toMatchObject([{ page_id: 'pg-new', block_type: 'audio', x: 80, y: 80 }]);

    vi.mocked(notesClient.ingestAttachment).mockRejectedValueOnce(
      { ...gone, params: { detail: 'attachment_exceeds_managed_limit' } });
    expect(await deliverRecording(rec)).toBe(false);
    expect(hasDirtyViews('all')).toBe(false);
  });
});

describe('P2-61 content that must not get lost', () => {
  const caret = (node: Node, offset: number) => {
    window.getSelection()!.collapse(node, offset);
  };
  const select = (from: Node, to: Node) => {
    window.getSelection()!.setBaseAndExtent(from, 0, to, to.textContent!.length);
  };
  async function edit(text: string) {
    stored.set('t', block('t', { payload_json: JSON.stringify({ text }) }));
    await openCanvas('loss-' + text.length);
    fireEvent.doubleClick(await screen.findByTestId('canvas-block-text'));
    return screen.findByTestId('canvas-block-textarea');
  }
  async function saved(editor: HTMLElement) {
    fireEvent.keyDown(editor, { key: 'Escape' });
    save();
    await waitFor(() => expect(screen.getByTestId('canvas-save-status')).toHaveTextContent('Saved'));
    return textOf('t');
  }

  it('gives a checklist line split at its end a place to type in', async () => {
    const editor = await edit('- [ ] milk');
    const text = editor.querySelector('.ov-todo-text')!.firstChild!;
    caret(text, 4);
    fireEvent.keyDown(editor, { key: 'Enter' });
    const lines = editor.querySelectorAll('.ov-todo-text');
    expect(lines).toHaveLength(2);
    // An empty text node alone makes the browser type beside the span.
    expect(lines[1]!.innerHTML).toBe('<br>');

    caret(lines[0]!.firstChild!, 0);
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(Array.from(editor.querySelectorAll('.ov-todo-text'), (el) => el.innerHTML)).toEqual(['<br>', 'milk', '<br>']);
  });

  it('keeps what the browser put beside a checklist text or a code element', async () => {
    const editor = await edit('- [ ] \n```\ncode\n```');
    const row = editor.querySelector('[data-ov-todo]')!;
    const typed = document.createTextNode('eggs');
    row.append(typed);
    caret(typed, 4);
    fireEvent.input(editor);
    expect(row.querySelector('.ov-todo-text')!.innerHTML).toBe('eggs');
    expect(window.getSelection()).toMatchObject({ anchorNode: typed, anchorOffset: 4 });

    const pre = editor.querySelector('pre')!;
    const joined = document.createTextNode(' para');
    pre.append(joined);
    caret(joined, 0);
    fireEvent.input(editor);
    expect(pre.innerHTML).toBe('<code>code para</code>');
    expect(await saved(editor)).toBe('- [ ] eggs\n```\ncode para\n```');
  });

  it.each([
    ['list items', '- one\n- two\n- three\n- four', 'li .ov-list-text', 1, 2, '- one\n```\ntwo\nthree\n```\n- four'],
    ['one list item', '1. one\n2. two\n3. three', 'li .ov-list-text', 1, 1, '1. one\n```\ntwo\n```\n1. three'],
    ['nested items', '- a\n    - b\n    - c\n- d', 'li .ov-list-text', 0, 1, '```\na\nb\n```\n- c\n- d'],
    ['checklist lines', '- [ ] one\n- [x] two\n- [ ] three', '.ov-todo-text', 0, 1, '```\none\ntwo\n```\n- [ ] three'],
    ['blank lines', 'one\n\ntwo\n\nthree', 'p', 0, 2, '```\none\n\ntwo\n```\n\nthree'],
    ['a picture between', 'one\n![x](ov-att://att-a)\ntwo', 'p', 0, 1, '```\none\n```\n![x](ov-att://att-a)\n```\ntwo\n```'],
    ['code between', 'one\n```\nold\n```\ntwo', 'p', 0, 1, '```\none\n```\n```\nold\n```\n```\ntwo\n```'],
  ])('turns only the selected lines into code: %s', async (_, text, lines, from, to, expected) => {
    const editor = await edit(text);
    const all = editor.querySelectorAll(lines);
    select(all[from]!.firstChild!, all[to]!.firstChild!);
    fireEvent.click(screen.getByTestId('richtext-fmt-code-block'));
    expect(await saved(editor)).toBe(expected);
  });

  it('edits one note out of a selection without keeping the others selected', async () => {
    for (const id of ['a', 'b', 'c']) stored.set(id, block(id, { y: 200 * stored.size }));
    await openCanvas('multi-edit');
    const root = await screen.findByTestId('notes-canvas-stage-root');
    await waitFor(() => expect(screen.getAllByTestId('canvas-block-text')).toHaveLength(3));
    fireEvent.keyDown(root, { key: 'a', ctrlKey: true });
    const target = screen.getAllByTestId('canvas-block-text')[1]!;
    fireEvent.mouseDown(target, { button: 0, clientX: 20, clientY: 220 });
    fireEvent.mouseUp(window, { clientX: 20, clientY: 220 });
    fireEvent.keyDown(await screen.findByTestId('canvas-block-textarea'), { key: 'Escape' });
    fireEvent.keyDown(root, { key: 'Delete' });
    save();
    await waitFor(() => expect([...stored.keys()]).toEqual(['a', 'c']));
  });

  it('does not touch the notes of a page that is only looked at', async () => {
    const heights = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!;
    const observers: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(run: () => void) { observers.push(run); }
      observe() {}
      disconnect() {}
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 180 });
    try {
      stored.set('a', block('a'));
      await openCanvas('only-looking');
      const note = await screen.findByTestId('canvas-block-text');
      act(() => observers.forEach((run) => run()));
      fireEvent.wheel(screen.getByTestId('notes-canvas-stage'), { deltaY: 40 });
      await waitFor(() => expect(notesClient.savePagePatch).toHaveBeenCalledTimes(1));
      expect(vi.mocked(notesClient.savePagePatch).mock.lastCall![0]).toMatchObject({
        viewport: { y: -40 }, upsertBlocks: [], deleteBlockIds: [], upsertEdges: [], deleteEdgeIds: [],
      });
      expect(hasDirtyViews('all')).toBe(false);

      // The measured height is stored with the next real edit.
      fireEvent.mouseDown(note, { button: 0, shiftKey: true });
      fireEvent.mouseUp(window, {});
      fireEvent.keyDown(screen.getByTestId('notes-canvas-stage-root'), { key: 'ArrowRight' });
      save();
      await waitFor(() => expect(stored.get('a')).toMatchObject({ x: 8, h: 180 }));
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', heights);
    }
  });

  it('saves the last of several zoom steps', async () => {
    await openCanvas('zoom-steps');
    const stage = await screen.findByTestId('notes-canvas-stage');
    act(() => {
      for (const deltaY of [-20, 10, -20]) fireEvent.wheel(stage, { ctrlKey: true, deltaY, clientX: 50, clientY: 50 });
    });
    await waitFor(() => expect(notesClient.savePagePatch).toHaveBeenCalled());
    expect(vi.mocked(notesClient.savePagePatch).mock.lastCall![0].viewport!.zoom).toBeCloseTo(Math.exp(0.15), 3);
  });

  describe('after a failed save', () => {
    const busy = { code: 'INTERNAL_ERROR', params: { detail: 'database is locked' }, recoverable: false };
    const status = () => screen.getByTestId('canvas-save-status');
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

    async function moveBlock(viewId: string) {
      stored.set('a', block('a', { block_type: 'shape', payload_json: '{"kind":"rect"}' }));
      await openCanvas(viewId);
      const target = await screen.findByTestId('canvas-block-shape');
      vi.useFakeTimers();
      fireEvent.mouseDown(target, { button: 0, clientX: 20, clientY: 20 });
      fireEvent.mouseUp(window, { clientX: 20, clientY: 20 });
      fireEvent.keyDown(screen.getByTestId('notes-canvas-stage-root'), { key: 'ArrowRight' });
    }
    afterEach(() => vi.useRealTimers());

    it('tries again by itself, waiting longer each time, and keeps showing the failure', async () => {
      vi.mocked(notesClient.savePagePatch).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
      await moveBlock('save-retry');
      await tick(600);
      expect(status()).toHaveTextContent(/failed/i);
      await tick(2000);
      expect(notesClient.savePagePatch).toHaveBeenCalledTimes(2);
      expect(status()).toHaveTextContent(/failed/i);
      await tick(4900);
      expect(notesClient.savePagePatch).toHaveBeenCalledTimes(2);
      await tick(200);
      expect(status()).toHaveTextContent('Saved');
      expect(stored.get('a')!.x).toBe(8);
      await tick(120_000);
      expect(notesClient.savePagePatch).toHaveBeenCalledTimes(3);
    });

    it.each(['note_block_conflict', 'note_page_not_found'])('does not repeat a save refused with %s', async (detail) => {
      vi.mocked(notesClient.savePagePatch).mockRejectedValue({ ...busy, params: { detail } });
      await moveBlock('save-refused-' + detail);
      await tick(120_000);
      expect(notesClient.savePagePatch).toHaveBeenCalledTimes(1);
      vi.mocked(notesClient.savePagePatch).mockResolvedValue(undefined);
    });

    it('does not write edits the user has discarded', async () => {
      vi.mocked(notesClient.savePagePatch).mockRejectedValue(busy);
      await moveBlock('save-discarded');
      await tick(600);
      setDirtyPromptResolver(async () => 'discard');
      await act(async () => { expect(await confirmCloseViews(['save-discarded'], 'tab')).toBe(true); });
      vi.mocked(notesClient.savePagePatch).mockClear();
      await tick(120_000);
      expect(notesClient.savePagePatch).not.toHaveBeenCalled();
    });
  });
});

describe('package A save, merge, history, and relink safety', () => {
  it('drains concurrent edit made during an in-flight save so page switch succeeds', async () => {
    let releaseFirst!: () => void;
    let calls = 0;
    vi.mocked(notesClient.savePagePatch).mockImplementation(async (patch) => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      for (const b of patch.upsertBlocks) {
        stored.set(b.id, { ...b });
      }
      for (const id of patch.deleteBlockIds) stored.delete(id);
    });

    await openCanvas('concurrent-save');
    fireEvent.click(await screen.findByTestId('canvas-add-text-btn'));
    const editor = await screen.findByTestId('canvas-block-textarea');
    editor.textContent = 'first';
    fireEvent.input(editor);
    save();
    await waitFor(() => expect(calls).toBe(1));

    // Edit #2 arrives while save #1 is still in flight, then user immediately switches page.
    editor.textContent = 'second';
    fireEvent.input(editor);
    fireEvent.click(screen.getByTestId('notes-page-item-pg-2'));
    await act(async () => { releaseFirst(); });

    await waitFor(() => expect(notesClient.loadPage).toHaveBeenCalledWith('pg-2'));
    const saved = [...stored.values()][0]!;
    expect((JSON.parse(saved.payload_json) as { text: string }).text).toBe('second');
  });

  it('merges newly arriving external excerpt while local edits are dirty without losing either', async () => {
    await openCanvas('dirty-external-merge');
    fireEvent.click(await screen.findByTestId('canvas-add-text-btn'));
    const editor = await screen.findByTestId('canvas-block-textarea');
    editor.textContent = 'local draft';
    fireEvent.input(editor);

    stored.set('excerpt-new', block('excerpt-new', { x: 420 }));
    act(() => publishNotesPageChanged('pg-1', 'other-view'));

    await waitFor(() => expect(screen.getAllByTestId('canvas-block-text')).toHaveLength(2));
    expect(screen.getByTestId('notes-canvas-stage')).toHaveTextContent('local draft');
    expect(screen.getByTestId('notes-canvas-stage')).toHaveTextContent('excerpt-new');
  });

  it('discards no-op undo entries without polluting redo stack', () => {
    const history = new CanvasHistoryStack();
    const s0 = { blocks: [block('a', { x: 0 })], edges: [] as CanvasEdgeDto[] };
    const s1 = { blocks: [block('a', { x: 40 })], edges: [] as CanvasEdgeDto[] };
    const eq = (a: typeof s0, b: typeof s0) =>
      a.blocks.length === b.blocks.length &&
      a.blocks.every((blk, i) => blockContentEqual(blk, b.blocks[i]!)) &&
      a.edges.length === b.edges.length;
    history.push(s0);
    history.push(s1);
    const undone = history.undoDifferent(s1, eq)!;
    expect(undone.blocks[0]!.x).toBe(0);
    const redone = history.redoDifferent(undone, eq)!;
    expect(redone.blocks[0]!.x).toBe(40);
    expect(history.redoDifferent(redone, eq)).toBeNull();
  });

  it('persists rapid Delete + Ctrl+S immediately before React commit', async () => {
    stored.set('a', block('a'));
    await openCanvas('rapid-delete-save');
    const target = await screen.findByTestId('canvas-block-text');
    fireEvent.mouseDown(target, { button: 0, clientX: 20, clientY: 20 });
    fireEvent.mouseUp(window, { clientX: 20, clientY: 20 });
    // Exit edit mode so Delete targets the selected block.
    fireEvent.keyDown(screen.getByTestId('notes-canvas-stage-root'), { key: 'Escape' });
    fireEvent.keyDown(screen.getByTestId('notes-canvas-stage-root'), { key: 'Delete' });
    save();
    await waitFor(() => expect(stored.size).toBe(0));
  });

  it('updates file card sizeBytes when linking an imported card without source_uri', async () => {
    stored.set('f1', block('f1', {
      block_type: 'file',
      source_uri: null,
      source_missing: true,
      payload_json: JSON.stringify({ title: 'report.pdf', sizeBytes: 12 }),
    }));
    vi.mocked(systemClient.pickFileUri).mockResolvedValueOnce('file:///D:/docs/report.pdf');
    vi.mocked(notesClient.probeFileUri).mockResolvedValueOnce({
      uri: 'file:///D:/docs/report.pdf',
      title: 'report.pdf',
      mime: 'application/pdf',
      size_bytes: 2048,
    });
    await openCanvas('link-card-size');
    fireEvent.click(await screen.findByTestId('canvas-relink-btn'));
    await waitFor(() => {
      const payload = JSON.parse(stored.get('f1')?.payload_json ?? '{}') as { sizeBytes?: number };
      expect(payload.sizeBytes).toBe(2048);
    });
  });
});
