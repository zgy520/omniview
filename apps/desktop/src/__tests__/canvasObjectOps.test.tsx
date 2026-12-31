import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import type { CanvasBlockDto, CanvasEdgeDto, NotePageSnapshot } from '../generated/core';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { buildEdgePath, portPoint, shapeHorizontalPortInset } from '../components/canvas/canvasGeometry';
import { NotesCanvasWorkspace } from '../components/canvas/NotesCanvasWorkspace';
import {
  buildClip,
  clipToText,
  instantiateClip,
  parseClip,
  serializeClip,
  recallCopy,
  rememberCopy,
} from '../components/canvas/canvasClipboard';
import { cellsToText, parseCells, pasteCells } from '../components/canvas/tableClipboard';
import { rectContains, withFrameContents } from '../components/canvas/canvasFrames';
import { constrainToAxis, resizeRect, snapToOthers } from '../components/canvas/canvasTransform';
import { notesClient } from '../services/notesClient';
import { takeContextMenuContributions } from '../utils/contextMenuContributions';

vi.mock('../services/notesClient', () => ({
  notesClient: {
    listTree: vi.fn(),
    ensureDefaultPage: vi.fn(),
    loadPage: vi.fn(),
    savePagePatch: vi.fn().mockResolvedValue(undefined),
    renamePage: vi.fn(),
  },
}));

const PAGE = 'pg-ops';

function block(id: string, x: number, y: number, extra?: Partial<CanvasBlockDto>): CanvasBlockDto {
  return {
    id,
    page_id: PAGE,
    block_type: 'text',
    x,
    y,
    w: 200,
    h: 48,
    z_index: 1,
    payload_json: JSON.stringify({ text: `Note ${id}` }),
    attachment_ids: [],
    file_id: null,
    canonical_key: null,
    source_uri: null,
    anchor_json: null,
    source_missing: false,
    fallback_text: null,
    schema_version: 1,
    updated_at: 100,
    ...extra,
  };
}

function edge(id: string, from: string, to: string): CanvasEdgeDto {
  return {
    id,
    page_id: PAGE,
    from_block_id: from,
    to_block_id: to,
    from_port: 'right',
    to_port: 'left',
    style_json: JSON.stringify({ curve: 'bezier' }),
    label: null,
    updated_at: 100,
  };
}

const lockedPayload = (id: string) => JSON.stringify({ text: `Note ${id}`, locked: true });

async function openPage(blocks: CanvasBlockDto[], edges: CanvasEdgeDto[] = []) {
  const snap: NotePageSnapshot = {
    page: { id: PAGE, section_id: 'sec-1', title: 'Ops', sort_order: 0, updated_at: 100 },
    viewport: { x: 0, y: 0, zoom: 1 },
    blocks,
    edges,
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
      <NotesCanvasWorkspace viewId="v-ops" />
    </I18nextProvider>,
  );
  await screen.findByTestId('notes-canvas-stage');
}

const root = () => screen.getByTestId('notes-canvas-stage-root');
const stage = () => screen.getByTestId('notes-canvas-stage');
const texts = () => screen.queryAllByTestId('canvas-block-text');
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-block-id="${id}"]`)!;

function openMenu(id: string) {
  takeContextMenuContributions();
  fireEvent.contextMenu(byId(id));
  return takeContextMenuContributions();
}

async function pick(items: ReturnType<typeof openMenu>, id: string) {
  const item = items.find((i) => i.id === id);
  expect(item).toBeDefined();
  await act(async () => {
    await item!.run();
  });
}

describe('canvas object operations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(notesClient.savePagePatch).mockResolvedValue(undefined);
  });

  it('deletes the whole multi-selection from the context menu and keeps locked blocks', async () => {
    await openPage([
      block('a', 0, 0),
      block('b', 300, 0),
      block('c', 600, 0, { payload_json: lockedPayload('c') }),
    ]);
    fireEvent.keyDown(root(), { key: 'a', ctrlKey: true });
    await pick(openMenu('a'), 'canvas-block-delete');
    expect(texts().map((el) => el.dataset.blockId)).toEqual(['c']);

    fireEvent.click(screen.getByTestId('canvas-undo-btn'));
    await waitFor(() => expect(texts()).toHaveLength(3));
  });

  it('acts on one block only when the right-click is outside the selection', async () => {
    await openPage([block('a', 0, 0), block('b', 300, 0)]);
    await pick(openMenu('b'), 'canvas-block-delete');
    expect(texts().map((el) => el.dataset.blockId)).toEqual(['a']);
  });

  it('duplicates a multi-selection together with the connector between its blocks', async () => {
    await openPage([block('a', 0, 0), block('b', 300, 0)], [edge('e1', 'a', 'b')]);
    fireEvent.keyDown(root(), { key: 'a', ctrlKey: true });
    await pick(openMenu('a'), 'canvas-block-duplicate');
    expect(texts()).toHaveLength(4);
    expect(screen.getAllByTestId('canvas-edge-path')).toHaveLength(2);
  });

  it('changes the selection by clicking, and drags all of it otherwise', async () => {
    const shape = (id: string, x: number) =>
      block(id, x, 0, { block_type: 'shape', payload_json: JSON.stringify({ kind: 'rect', text: id }) });
    await openPage([shape('a', 0), shape('b', 300), shape('c', 600)]);
    const at = (id: string) => ({ button: 0, clientX: parseFloat(byId(id).style.left) + 10, clientY: 10 });
    const click = (id: string, keys = {}) => {
      fireEvent.mouseDown(byId(id), { ...at(id), ...keys });
      fireEvent.mouseUp(window, { ...at(id), ...keys });
    };
    const selected = () => ['a', 'b', 'c'].filter((id) => byId(id).querySelector('[data-testid^="canvas-block-port-"]'));

    fireEvent.keyDown(root(), { key: 'a', ctrlKey: true });
    expect(selected()).toEqual(['a', 'b', 'c']);
    click('b', { shiftKey: true });
    expect(selected()).toEqual(['a', 'c']);
    click('b', { shiftKey: true });
    expect(selected()).toEqual(['a', 'b', 'c']);

    // Shift held on something selected can also be the start of a straight drag.
    fireEvent.mouseDown(byId('b'), { ...at('b'), shiftKey: true });
    fireEvent.mouseMove(window, { clientX: 390, clientY: 14, shiftKey: true });
    fireEvent.mouseUp(window, { clientX: 390, clientY: 14, shiftKey: true });
    expect(['a', 'b', 'c'].map((id) => byId(id).style.left)).toEqual(['80px', '380px', '680px']);
    expect(selected()).toEqual(['a', 'b', 'c']);

    click('c');
    expect(selected()).toEqual(['c']);
  });

  it('centers and spaces blocks exactly, whatever their sizes', async () => {
    const shape = (id: string, x: number, y: number, w: number, h: number) =>
      block(id, x, y, { block_type: 'shape', payload_json: '{"kind":"rect"}', w, h });
    await openPage([shape('a', 100, 60, 100, 45), shape('b', 300, 90, 101, 83), shape('c', 503, 40, 100, 58)]);
    const box = (id: string) => {
      const { left, top, width, height } = byId(id).style;
      return { x: parseFloat(left), y: parseFloat(top), w: parseFloat(width), h: parseFloat(height) };
    };
    fireEvent.keyDown(root(), { key: 'a', ctrlKey: true });
    fireEvent.click(screen.getByTestId('canvas-align-middle-btn'));
    const centers = ['a', 'b', 'c'].map((id) => box(id).y + box(id).h / 2);
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(0.5);
    fireEvent.click(screen.getByTestId('canvas-dist-h-btn'));
    const [a, b, c] = ['a', 'b', 'c'].map(box) as [ReturnType<typeof box>, ReturnType<typeof box>, ReturnType<typeof box>];
    expect(Math.abs((b.x - a.x - a.w) - (c.x - b.x - b.w))).toBeLessThanOrEqual(1);
  });

  it('puts the label of a curve on the curve', () => {
    const at = (from: string, to: string) => {
      const { d, midX, midY } = buildEdgePath({ x: 0, y: 0 }, { x: 0, y: 300 }, 'bezier', from, to);
      const [x1, y1, cx1, cy1, cx2, cy2, x2, y2] = d.match(/-?[\d.]+/g)!.map(Number) as number[];
      expect(midX).toBeCloseTo((x1! + 3 * cx1! + 3 * cx2! + x2!) / 8);
      expect(midY).toBeCloseTo((y1! + 3 * cy1! + 3 * cy2! + y2!) / 8);
      return midX;
    };
    expect(at('right', 'right')).toBeGreaterThan(50);
    expect(at('right', 'left')).toBe(0);
  });

  it('takes a run of arrow keys back in one step, and starts another after a pause', async () => {
    await openPage([block('a', 0, 0, { block_type: 'shape', payload_json: '{"kind":"rect"}' })]);
    const now = vi.spyOn(Date, 'now');
    let time = 1_000_000;
    now.mockImplementation(() => time);
    const nudge = (times: number) => {
      for (let i = 0; i < times; i += 1) {
        time += 30;
        fireEvent.keyDown(root(), { key: 'ArrowRight' });
      }
    };
    const select = () => fireEvent.keyDown(root(), { key: 'a', ctrlKey: true });
    const undo = () => fireEvent.keyDown(root(), { key: 'z', ctrlKey: true });
    const left = () => byId('a').style.left;
    try {
      select();
      nudge(20);
      time += 1000;
      nudge(5);
      expect(left()).toBe('200px');
      undo();
      expect(left()).toBe('160px');
      // Moving right after an undo is a new step, not part of what was undone.
      select();
      nudge(2);
      expect(left()).toBe('176px');
      undo();
      expect(left()).toBe('160px');
      undo();
      expect(left()).toBe('0px');
    } finally {
      now.mockRestore();
    }
  });

  it('locks the whole multi-selection and offers no editing for locked blocks', async () => {
    await openPage([block('a', 0, 0), block('b', 300, 0)]);
    fireEvent.keyDown(root(), { key: 'a', ctrlKey: true });
    await pick(openMenu('a'), 'canvas-block-lock');
    expect(screen.getAllByTestId('canvas-block-lock-badge')).toHaveLength(2);

    fireEvent.keyDown(root(), { key: 'Escape' });
    expect(openMenu('a').map((i) => i.id)).not.toContain('canvas-block-edit');
  });

  it('never opens a locked note from the page title', async () => {
    await openPage([block('a', 0, 0, { payload_json: lockedPayload('a') })]);
    fireEvent.keyDown(screen.getByTestId('canvas-page-title-input'), { key: 'Enter' });
    const editor = await screen.findByTestId('canvas-block-textarea');
    expect(byId('a').contains(editor)).toBe(false);
  });

  it('leaves locked blocks in place when inserting space', async () => {
    await openPage([
      block('a', 0, 200),
      block('b', 300, 200, { payload_json: lockedPayload('b') }),
    ]);
    fireEvent.click(screen.getByTestId('canvas-insert-space-toggle'));
    fireEvent.mouseDown(stage(), { button: 0, clientX: 20, clientY: 100 });
    fireEvent.mouseMove(stage(), { clientX: 20, clientY: 180 });
    fireEvent.mouseUp(stage(), { button: 0, clientX: 20, clientY: 180 });
    expect(byId('a').style.top).toBe('280px');
    expect(byId('b').style.top).toBe('200px');
  });

  it('says so when "Paste here" cannot read the clipboard', async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: () => Promise.reject(new Error('denied')) },
    });
    try {
      await openPage([]);
      takeContextMenuContributions();
      fireEvent.contextMenu(stage(), { clientX: 50, clientY: 50 });
      await pick(takeContextMenuContributions(), 'canvas-paste-here');
      expect(await screen.findByTestId('canvas-notice-error')).toHaveTextContent('Ctrl+V');
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });
});

describe('canvas frames, shapes, tables and connectors on the page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(notesClient.savePagePatch).mockResolvedValue(undefined);
  });

  const drag = (from: [number, number], to: [number, number], target: Element = stage(), keys = {}) => {
    fireEvent.mouseDown(target, { button: 0, clientX: from[0], clientY: from[1], ...keys });
    fireEvent.mouseMove(stage(), { clientX: to[0], clientY: to[1], ...keys });
    fireEvent.mouseUp(stage(), { button: 0, clientX: to[0], clientY: to[1], ...keys });
  };

  it('checks the exact copy including block count, encoded length and edge endpoints', () => {
    const blocks = Array.from({ length: 2000 }, (_, i) =>
      block(String(i), i, 0, { block_type: 'shape', payload_json: '{}' }));
    const clip = buildClip(new Set(blocks.map(b => b.id)), blocks, [edge('e', '0', '1')], PAGE)!;
    expect(parseClip(serializeClip(clip)!)?.blocks).toHaveLength(2000);
    rememberCopy(clip, '');
    expect(recallCopy('')?.blocks).toHaveLength(2000);
    expect(recallCopy('different clipboard text')).toBeNull();
    expect(serializeClip({ ...clip, blocks: [...blocks, block('extra', 0, 0)] })).toBeNull();
    expect(serializeClip({ ...clip, edges: [edge('bad', '1', 'missing')] })).toBeNull();
    const large = JSON.stringify({ text: 'x'.repeat(500000) });
    expect(serializeClip({ ...clip, blocks: blocks.slice(0, 34).map(b => ({ ...b, payload_json: large })) })).toBeNull();
  });

  it('keeps the selection when a cut cannot round-trip or write the clipboard', async () => {
    await openPage([block('a', 0, 0)]);
    fireEvent.keyDown(root(), { key: 'a', ctrlKey: true });
    fireEvent.cut(root(), { clipboardData: { setData: () => { throw new Error('denied'); } } });
    expect(await screen.findByTestId('canvas-notice-error')).toBeInTheDocument();
    expect(texts()).toHaveLength(1);
    fireEvent.paste(root(), { clipboardData: { getData: (type: string) => type === 'text/plain' ? 'fallback' : '{' } });
    expect(texts()).toHaveLength(1);
  });

  it('copies with Ctrl+C data and pastes the blocks with their connector', async () => {
    await openPage([block('a', 0, 0), block('b', 300, 0)], [edge('e1', 'a', 'b')]);
    fireEvent.keyDown(root(), { key: 'a', ctrlKey: true });
    const store = new Map<string, string>();
    const clipboardData = {
      setData: (type: string, value: string) => void store.set(type, value),
      getData: (type: string) => store.get(type) ?? '',
      files: [],
      items: [],
      types: [],
    };
    fireEvent.copy(root(), { clipboardData });
    expect(store.get('text/plain')).toBe('Note a\n\nNote b');
    fireEvent.paste(root(), { clipboardData });
    expect(texts()).toHaveLength(4);
    expect(screen.getAllByTestId('canvas-edge-path')).toHaveLength(2);

    fireEvent.keyDown(root(), { key: 'a', ctrlKey: true });
    fireEvent.cut(root(), { clipboardData });
    expect(texts()).toHaveLength(0);
  });

  it('groups a selection in a frame that then carries it', async () => {
    await openPage([block('a', 80, 80), block('b', 320, 80), block('far', 1000, 400)]);
    fireEvent.mouseDown(byId('a'), { button: 0, shiftKey: true });
    fireEvent.mouseUp(stage());
    fireEvent.mouseDown(byId('b'), { button: 0, shiftKey: true });
    fireEvent.mouseUp(stage());
    fireEvent.keyDown(root(), { key: 'g', ctrlKey: true });
    const title = await screen.findByTestId('canvas-frame-title-input');
    fireEvent.change(title, { target: { value: 'Plan' } });
    fireEvent.keyDown(title, { key: 'Enter' });
    expect(screen.getByTestId('canvas-frame-title')).toHaveTextContent('Plan');

    drag([100, 40], [180, 40], screen.getByTestId('canvas-frame-title').parentElement!);
    expect(byId('a').style.left).toBe('160px');
    expect(byId('b').style.left).toBe('400px');
    expect(byId('far').style.left).toBe('1000px');
  });

  it('leaves the original in place when dragging with Alt', async () => {
    await openPage([block('a', 0, 0)]);
    drag([10, 10], [170, 10], byId('a'), { altKey: true });
    expect(texts()).toHaveLength(2);
    expect(byId('a').style.left).toBe('0px');
    expect(texts().map((el) => el.style.left)).toContain('160px');
  });

  it('draws an arrow, then colors it', async () => {
    await openPage([]);
    fireEvent.click(screen.getByTestId('canvas-shape-arrow-btn'));
    drag([100, 100], [300, 220]);
    const shape = screen.getByTestId('canvas-block-shape');
    expect([shape.style.left, shape.style.width, shape.style.height]).toEqual(['104px', '200px', '120px']);
    const line = () => shape.querySelector('[data-shape-line]');
    expect(line()).toHaveAttribute('x2', '200');
    fireEvent.click(screen.getByTestId('canvas-style-color-red'));
    expect(line()).toHaveAttribute('stroke', 'var(--ov-tc-red)');
  });

  it('shows real shape and arrow previews while dragging (P2-72)', async () => {
    await openPage([]);
    fireEvent.click(screen.getByTestId('canvas-shape-ellipse-btn'));
    fireEvent.mouseDown(stage(), { button: 0, clientX: 100, clientY: 100 });
    fireEvent.mouseMove(stage(), { clientX: 260, clientY: 200 });
    expect(screen.getByTestId('canvas-shape-preview').querySelector('ellipse')).not.toBeNull();
    fireEvent.mouseUp(stage(), { clientX: 260, clientY: 200 });

    fireEvent.click(screen.getByTestId('canvas-shape-diamond-btn'));
    fireEvent.mouseDown(stage(), { button: 0, clientX: 100, clientY: 240 });
    fireEvent.mouseMove(stage(), { clientX: 220, clientY: 320 });
    expect(screen.getByTestId('canvas-shape-preview').querySelector('polygon')).not.toBeNull();
    fireEvent.mouseUp(stage(), { clientX: 220, clientY: 320 });

    fireEvent.click(screen.getByTestId('canvas-shape-arrow-btn'));
    fireEvent.mouseDown(stage(), { button: 0, clientX: 300, clientY: 100 });
    fireEvent.mouseMove(stage(), { clientX: 460, clientY: 180 });
    const previewLine = screen.getByTestId('canvas-shape-preview').querySelector('line')!;
    expect(previewLine.getAttribute('marker-end')).toBeTruthy();
    fireEvent.mouseUp(stage(), { clientX: 460, clientY: 180 });
  });

  it('exposes line endpoint handles instead of a box frame and ignores double-click edit (P2-72)', async () => {
    const arrow = block('arr-1', 100, 100, {
      block_type: 'shape',
      w: 160,
      h: 24,
      payload_json: JSON.stringify({
        kind: 'arrow',
        text: '',
        color: 'default',
        filled: false,
        from: { x: 0, y: 0.5 },
        to: { x: 1, y: 0.5 },
      }),
    });
    await openPage([arrow]);
    fireEvent.mouseDown(byId('arr-1'), { button: 0, shiftKey: true });
    fireEvent.mouseUp(stage());
    expect(screen.getByTestId('canvas-line-end-from')).toBeInTheDocument();
    expect(screen.getByTestId('canvas-line-end-to')).toBeInTheDocument();
    expect(screen.queryByTestId('canvas-block-resize')).toBeNull();
    expect(screen.queryByTestId('canvas-resize-e')).toBeNull();
    expect(byId('arr-1').className).toContain('border-transparent');

    fireEvent.doubleClick(byId('arr-1'));
    expect(screen.queryByTestId('canvas-shape-text-input')).toBeNull();

    // Drag the 'to' endpoint downward to slant the arrow.
    fireEvent.mouseDown(screen.getByTestId('canvas-line-end-to'), { button: 0, clientX: 260, clientY: 112 });
    fireEvent.mouseMove(stage(), { clientX: 260, clientY: 232 });
    fireEvent.mouseUp(stage(), { clientX: 260, clientY: 232 });
    expect(parseFloat(byId('arr-1').style.height)).toBeGreaterThan(100);
  });

  it('expands a frame when insert_space drags through its middle (P2-72)', async () => {
    const frame = block('f1', 0, 0, {
      block_type: 'frame',
      w: 400,
      h: 240,
      payload_json: JSON.stringify({ title: 'Section' }),
    });
    await openPage([frame, block('top', 24, 24), block('bot', 24, 150)]);
    fireEvent.click(screen.getByTestId('canvas-insert-space-toggle'));
    fireEvent.mouseDown(stage(), { button: 0, clientX: 100, clientY: 100 });
    fireEvent.mouseMove(stage(), { clientX: 100, clientY: 180 });
    fireEvent.mouseUp(stage(), { clientX: 100, clientY: 180 });
    expect(byId('top').style.top).toBe('24px');
    expect(byId('bot').style.top).toBe('230px');
    expect(byId('f1').style.height).toBe('320px');
  });

  it('exits image caption on Enter/Escape and returns focus to the canvas root (P2-72)', async () => {
    const img = block('img-1', 40, 40, {
      block_type: 'image',
      w: 320,
      h: 240,
      payload_json: JSON.stringify({ attachmentId: 'att-1', mime: 'image/png', caption: 'Hi' }),
    });
    await openPage([img]);
    fireEvent.mouseDown(byId('img-1'), { button: 0, shiftKey: true });
    fireEvent.mouseUp(stage());
    const caption = await screen.findByTestId('canvas-image-caption-input');
    caption.focus();
    fireEvent.keyDown(caption, { key: 'Enter' });
    expect(document.activeElement).toBe(root());
    caption.focus();
    fireEvent.keyDown(caption, { key: 'Escape' });
    expect(document.activeElement).toBe(root());
  });

  it('preserves unknown link payload fields and commits on Ctrl+Enter in note textarea (P2-72)', async () => {
    const lnk = block('lnk-1', 40, 40, {
      block_type: 'link',
      w: 280,
      h: 160,
      payload_json: JSON.stringify({ url: 'https://example.com', title: 'Ex', note: '', customTag: 42 }),
    });
    await openPage([lnk]);
    fireEvent.doubleClick(byId('lnk-1'));
    const urlInput = await screen.findByTestId('canvas-link-url-input');
    fireEvent.change(urlInput, { target: { value: 'https://omniview.dev' } });
    const noteArea = byId('lnk-1').querySelector('textarea')!;
    fireEvent.change(noteArea, { target: { value: 'Saved note' } });
    fireEvent.keyDown(noteArea, { key: 'Enter', ctrlKey: true });
    expect(screen.queryByTestId('canvas-link-url-input')).toBeNull();

    fireEvent.keyDown(root(), { key: 's', ctrlKey: true });
    await waitFor(() => expect(notesClient.savePagePatch).toHaveBeenCalled());
    const saved = vi.mocked(notesClient.savePagePatch).mock.calls.at(-1)![0].upsertBlocks[0]!;
    expect(JSON.parse(saved.payload_json)).toMatchObject({
      url: 'https://omniview.dev',
      note: 'Saved note',
      customTag: 42,
    });
  });

  it('searches connector labels and highlights the matching edge (P2-72)', async () => {
    const labeled = { ...edge('e1', 'a', 'b'), label: 'triggers' };
    await openPage([block('a', 0, 0), block('b', 400, 0)], [labeled]);
    fireEvent.click(screen.getByTestId('canvas-search-btn'));
    const input = await screen.findByTestId('canvas-search-input');
    fireEvent.change(input, { target: { value: 'triggers' } });
    expect(await screen.findByTestId('canvas-search-count')).toHaveTextContent('1 / 1');
    expect(document.querySelector('[data-edge-id="e1"]')).toHaveAttribute('data-search-match', 'active');
    expect(screen.getByTestId('canvas-edge-end-to')).toBeInTheDocument();
  });

  it('rejects overflowing cell ranges before changing any cells', () => {
    const rows = [['keep']];
    expect(pasteCells(rows, { row: 199, col: 25 }, [['a', 'b'], ['c', 'd']])).toBeNull();
    expect(pasteCells(rows, { row: 199, col: 25 }, [['last']])?.[199][25]).toBe('last');
    expect(rows).toEqual([['keep']]);
    const quoted = [['a\tb', 'one\ntwo'], ['x"y', '']];
    expect(parseCells(cellsToText(quoted))).toEqual(quoted);
    expect(parseCells('"oops\tb')).toBeNull();
    expect(parseCells('a\n'.repeat(201))).toBeNull();
  });

  it('pastes quoted and single-column rows, preserving the whole table on rejection', async () => {
    await openPage([]);
    fireEvent.click(screen.getByTestId('canvas-add-table-btn'));
    const first = await screen.findByTestId('canvas-table-cell-0-0');
    const paste = (text: string) => fireEvent.paste(first, { clipboardData: { getData: () => text } });
    paste('"one\r\ntwo"\t"a""b"\r\n');
    expect(first).toHaveValue('one\ntwo');
    expect(screen.getByTestId('canvas-table-cell-0-1')).toHaveValue('a"b');
    paste('hello\r\nworld\r\n');
    expect(screen.getByTestId('canvas-table-cell-1-0')).toHaveValue('world');
    for (const bad of ['z\t'.repeat(26), '界'.repeat(175000), 'a\n'.repeat(201), '"open\t']) {
      paste(bad);
      expect(first).toHaveValue('hello');
      expect(screen.getByTestId('canvas-notice-error')).toHaveTextContent('512 KiB');
    }
  });

  it('edits a table with the keyboard and takes cells from a spreadsheet', async () => {
    await openPage([]);
    fireEvent.click(screen.getByTestId('canvas-add-table-btn'));
    const cell = await screen.findByTestId('canvas-table-cell-2-2');
    fireEvent.keyDown(cell, { key: 'Tab' });
    expect(screen.getByTestId('canvas-table-cell-3-0')).toHaveFocus();
    fireEvent.paste(screen.getByTestId('canvas-table-cell-3-0'), {
      clipboardData: { getData: () => 'a\tb\tc\td\r\ne\tf\tg\th\r\n', files: [], items: [], types: [] },
    });
    expect(screen.getByTestId('canvas-table-cell-4-3')).toHaveValue('h');
    fireEvent.click(screen.getByTestId('canvas-table-delete_col'));
    expect(screen.queryByTestId('canvas-table-cell-0-3')).not.toBeInTheDocument();
  });

  it('keeps unknown connector fields while changing its look, and attaches it elsewhere', async () => {
    const styled = { ...edge('e1', 'a', 'b'), style_json: JSON.stringify({ curve: 'step', plugin: 7 }) };
    await openPage([block('a', 0, 0), block('b', 300, 0), block('c', 300, 300)], [styled]);
    fireEvent.click(screen.getByTestId('canvas-edge-path'));
    fireEvent.click(screen.getByTestId('canvas-edge-arrows-both'));
    fireEvent.click(screen.getByTestId('canvas-edge-dashed'));
    const path = screen.getByTestId('canvas-edge-path');
    expect(path).toHaveAttribute('marker-start');
    expect(path).toHaveAttribute('stroke-dasharray');

    drag([300, 24], [320, 310], screen.getByTestId('canvas-edge-end-to'));
    fireEvent.keyDown(root(), { key: 's', ctrlKey: true });
    await waitFor(() => expect(notesClient.savePagePatch).toHaveBeenCalled());
    const saved = vi.mocked(notesClient.savePagePatch).mock.calls.at(-1)![0].upsertEdges[0]!;
    expect(saved.to_block_id).toBe('c');
    expect(JSON.parse(saved.style_json)).toMatchObject({ curve: 'step', plugin: 7, arrows: 'both', dashed: true });
  });

  it('selects a connector that is drawn again instead of hiding a second one under it', async () => {
    await openPage([block('a', 0, 0), block('b', 400, 0)]);
    const connect = (y: number) => {
      fireEvent.click(screen.getByTestId('canvas-connect-toggle'));
      drag([190, y], [410, y], byId('a').querySelector('[data-testid="canvas-block-port-right"]')!);
      fireEvent.click(screen.getByTestId('canvas-connect-toggle'));
    };
    connect(24);
    expect(screen.getAllByTestId('canvas-edge-path')).toHaveLength(1);
    fireEvent.keyDown(root(), { key: 'Escape' });
    expect(screen.queryByTestId('canvas-edge-end-to')).toBeNull();
    connect(26);
    expect(screen.getAllByTestId('canvas-edge-path')).toHaveLength(1);
    expect(screen.getByTestId('canvas-edge-end-to')).toBeInTheDocument();
  });

  it('starts a new note where a connector is dropped on the page', async () => {
    await openPage([block('a', 0, 0)]);
    fireEvent.mouseDown(byId('a'), { button: 0, shiftKey: true });
    fireEvent.mouseUp(stage());
    drag([200, 24], [500, 200], screen.getByTestId('canvas-block-port-right'));
    expect(texts()).toHaveLength(2);
    expect(screen.getAllByTestId('canvas-edge-path')).toHaveLength(1);
    expect(await screen.findByTestId('canvas-block-textarea')).toBeInTheDocument();
    const created = texts().find((el) => el.dataset.blockId !== 'a')!;
    expect(created.style.borderStyle).toBe('solid');
  });

  it('gives connected plain text blocks a default solid frame unless explicitly turned off (P2-68)', async () => {
    await openPage(
      [block('a', 0, 0), block('b', 360, 0), block('free', 0, 200)],
      [edge('e1', 'a', 'b')],
    );
    expect(byId('a').style.borderStyle).toBe('solid');
    expect(byId('b').style.borderStyle).toBe('solid');
    expect(byId('free').style.borderStyle).toBe('');

    // Explicit "no border" overrides the connected default.
    fireEvent.mouseDown(byId('b'), { button: 0, shiftKey: true });
    fireEvent.mouseUp(stage());
    fireEvent.click(screen.getByTestId('canvas-style-stroke-none'));
    expect(byId('b').style.borderStyle).toBe('');
  });

  it('copies the look of one shape to another', async () => {
    const shape = (id: string, x: number, extra: object) =>
      block(id, x, 0, { block_type: 'shape', payload_json: JSON.stringify({ kind: 'rect', text: id, ...extra }) });
    await openPage([shape('a', 0, { color: 'green', filled: true }), shape('b', 400, {})]);
    await pick(openMenu('a'), 'canvas-block-copy-style');
    await pick(openMenu('b'), 'canvas-block-paste-style');
    expect(byId('b').querySelector('rect')).toHaveAttribute('stroke', 'var(--ov-tc-green)');
    expect(byId('b')).toHaveTextContent('b');
  });

  it('hides se resize handle on top-aligned text blocks while keeping width grips (Package C)', async () => {
    await openPage([block('t-top', 40, 40)]);
    fireEvent.mouseDown(byId('t-top'), { button: 0, shiftKey: true });
    fireEvent.mouseUp(stage());
    expect(screen.queryByTestId('canvas-block-resize')).toBeNull();
    expect(screen.getByTestId('canvas-resize-w')).toBeInTheDocument();
  });

  it('shows four target anchors, snaps preview, and attaches to the highlighted port (P2-67)', async () => {
    await openPage([block('a', 0, 0), block('b', 400, 0)]);
    fireEvent.mouseDown(byId('a'), { button: 0, shiftKey: true });
    fireEvent.mouseUp(stage());
    const rightPort = byId('a').querySelector('[data-testid="canvas-block-port-right"]')!;

    // Drag to outer halo of b's top port: (500, -6) is 6px above (500, 0).
    fireEvent.mouseDown(rightPort, { button: 0, clientX: 200, clientY: 24 });
    fireEvent.mouseMove(stage(), { clientX: 500, clientY: -6 });
    expect(screen.getByTestId('canvas-edge-target-ring')).toHaveAttribute('data-target-block-id', 'b');
    for (const side of ['top', 'right', 'bottom', 'left']) {
      expect(screen.getByTestId(`canvas-edge-target-port-${side}`)).toHaveAttribute(
        'data-active',
        side === 'top' ? 'true' : 'false',
      );
    }
    expect(screen.getByTestId('canvas-edge-preview')).toHaveAttribute('data-snapped', 'true');

    // Release on the outer halo -> attaches to b's top port instead of creating a new note.
    fireEvent.mouseUp(stage(), { clientX: 500, clientY: -6 });
    expect(texts()).toHaveLength(2);
    expect(screen.queryByTestId('canvas-edge-target-ring')).toBeNull();
    fireEvent.keyDown(root(), { key: 's', ctrlKey: true });
    await waitFor(() => expect(notesClient.savePagePatch).toHaveBeenCalled());
    const saved = vi.mocked(notesClient.savePagePatch).mock.calls.at(-1)![0].upsertEdges[0]!;
    expect(saved.to_block_id).toBe('b');
    expect(saved.to_port).toBe('top');
  });

  it('clears target anchors when moving back to empty space and creates a note on drop (P2-67)', async () => {
    await openPage([block('a', 0, 0), block('b', 400, 0)]);
    fireEvent.mouseDown(byId('a'), { button: 0, shiftKey: true });
    fireEvent.mouseUp(stage());
    const rightPort = byId('a').querySelector('[data-testid="canvas-block-port-right"]')!;

    fireEvent.mouseDown(rightPort, { button: 0, clientX: 200, clientY: 24 });
    fireEvent.mouseMove(stage(), { clientX: 410, clientY: 24 });
    expect(screen.getByTestId('canvas-edge-target-ring')).toHaveAttribute('data-target-block-id', 'b');
    expect(screen.getByTestId('canvas-edge-target-port-left')).toHaveAttribute('data-active', 'true');

    // Pull away to empty space: overlay clears and preview unsnaps.
    fireEvent.mouseMove(stage(), { clientX: 500, clientY: 240 });
    expect(screen.queryByTestId('canvas-edge-target-ring')).toBeNull();
    expect(screen.getByTestId('canvas-edge-preview')).toHaveAttribute('data-snapped', 'false');

    fireEvent.mouseUp(stage(), { clientX: 500, clientY: 240 });
    expect(texts()).toHaveLength(3);
    expect(screen.getAllByTestId('canvas-edge-path')).toHaveLength(1);
  });

  it('shows four target anchors and snaps when reconnecting an edge endpoint to another port (P2-67)', async () => {
    await openPage([block('a', 0, 0), block('b', 400, 0)], [edge('e1', 'a', 'b')]);
    fireEvent.click(screen.getByTestId('canvas-edge-path'));
    const endTo = screen.getByTestId('canvas-edge-end-to');

    fireEvent.mouseDown(endTo, { button: 0, clientX: 400, clientY: 24 });
    fireEvent.mouseMove(stage(), { clientX: 500, clientY: 48 });
    expect(screen.getByTestId('canvas-edge-target-ring')).toHaveAttribute('data-target-block-id', 'b');
    expect(screen.getByTestId('canvas-edge-target-port-bottom')).toHaveAttribute('data-active', 'true');
    expect(screen.getByTestId('canvas-edge-preview')).toHaveAttribute('data-snapped', 'true');

    fireEvent.mouseUp(stage(), { clientX: 500, clientY: 48 });
    fireEvent.keyDown(root(), { key: 's', ctrlKey: true });
    await waitFor(() => expect(notesClient.savePagePatch).toHaveBeenCalled());
    const saved = vi.mocked(notesClient.savePagePatch).mock.calls.at(-1)![0].upsertEdges[0]!;
    expect(saved.to_block_id).toBe('b');
    expect(saved.to_port).toBe('bottom');
  });

  it('draws preview above blocks, dims the reconnecting edge, and prevents duplicate reconnects (P2-69)', async () => {
    const e1 = edge('e1', 'a', 'b');
    const e2 = { ...edge('e2', 'a', 'b'), to_port: 'bottom' };
    await openPage([block('a', 0, 0), block('b', 400, 0)], [e1, e2]);
    const e1Group = document.querySelector<SVGGElement>('[data-edge-id="e1"]')!;
    fireEvent.click(e1Group.querySelector('[data-testid="canvas-edge-path"]')!);

    const endTo = screen.getByTestId('canvas-edge-end-to');
    fireEvent.mouseDown(endTo, { button: 0, clientX: 400, clientY: 24 });
    fireEvent.mouseMove(stage(), { clientX: 500, clientY: 48 });

    // Preview lives in top-level overlay SVG above blocks.
    const previewSvg = screen.getByTestId('canvas-edge-preview').closest('svg')!;
    expect(Number(previewSvg.style.zIndex)).toBeGreaterThanOrEqual(1_000_000);
    // Original edge is dimmed during reconnect.
    expect(e1Group).toHaveAttribute('data-reconnecting', 'true');
    expect(e1Group.getAttribute('opacity')).toBe('0.25');

    // Release onto e2's exact endpoint -> avoids creating a duplicate and selects e2.
    fireEvent.mouseUp(stage(), { clientX: 500, clientY: 48 });
    expect(screen.getAllByTestId('canvas-edge-path')).toHaveLength(2);
    expect(e1Group).not.toHaveAttribute('data-reconnecting');
    fireEvent.keyDown(root(), { key: 's', ctrlKey: true });
    await waitFor(() => expect(notesClient.savePagePatch).not.toHaveBeenCalled());
  });

  it('focuses the canvas root when selecting an edge so Delete removes it immediately (P2-69)', async () => {
    await openPage([block('a', 0, 0), block('b', 400, 0)], [edge('e1', 'a', 'b')]);
    const titleInput = screen.getByTestId('canvas-page-title-input');
    titleInput.focus();
    expect(document.activeElement).toBe(titleInput);

    fireEvent.click(screen.getByTestId('canvas-edge-path'));
    expect(document.activeElement).toBe(root());
    fireEvent.keyDown(root(), { key: 'Delete' });
    expect(screen.queryAllByTestId('canvas-edge-path')).toHaveLength(0);
  });

  it('places left and right ports on the sloped edges of triangles and parallelograms (P2-69)', async () => {
    const tri = block('tri', 100, 100, {
      block_type: 'shape',
      w: 200,
      h: 120,
      payload_json: JSON.stringify({ kind: 'triangle', text: '', color: 'default', filled: false }),
    });
    const para = block('para', 400, 100, {
      block_type: 'shape',
      w: 200,
      h: 120,
      payload_json: JSON.stringify({ kind: 'parallelogram', text: '', color: 'default', filled: false }),
    });
    expect(portPoint(tri, 'left')).toEqual({ x: 150, y: 160 });
    expect(portPoint(tri, 'right')).toEqual({ x: 250, y: 160 });
    const paraInset = shapeHorizontalPortInset(para);
    expect(paraInset).toBeGreaterThan(10);
    expect(portPoint(para, 'left')).toEqual({ x: 400 + paraInset, y: 160 });
    expect(portPoint(para, 'right')).toEqual({ x: 600 - paraInset, y: 160 });

    await openPage([tri]);
    fireEvent.mouseDown(byId('tri'), { button: 0, shiftKey: true });
    fireEvent.mouseUp(stage());
    const leftPort = byId('tri').querySelector<HTMLElement>('[data-testid="canvas-block-port-left"]')!;
    const rightPort = byId('tri').querySelector<HTMLElement>('[data-testid="canvas-block-port-right"]')!;
    expect(leftPort.style.left).toBe('42px');
    expect(rightPort.style.left).toBe('142px');
  });

  it('copies the effective solid border from a connected plain text block (P2-69)', async () => {
    await openPage([block('a', 0, 0), block('b', 360, 0), block('c', 0, 200)], [edge('e1', 'a', 'b')]);
    await pick(openMenu('a'), 'canvas-block-copy-style');
    await pick(openMenu('c'), 'canvas-block-paste-style');
    expect(byId('c').style.borderStyle).toBe('solid');
  });

  it('connects to a sibling frame border while keeping enclosing frame interior free (P2-69)', async () => {
    const outer = block('outer', 0, 0, {
      block_type: 'frame',
      w: 360,
      h: 260,
      payload_json: JSON.stringify({ title: 'Outer' }),
    });
    const sibling = block('sibling', 480, 0, {
      block_type: 'frame',
      w: 240,
      h: 200,
      payload_json: JSON.stringify({ title: 'Sibling' }),
    });
    await openPage([outer, block('src', 40, 40), sibling]);
    fireEvent.mouseDown(byId('src'), { button: 0, shiftKey: true });
    fireEvent.mouseUp(stage());
    const rightPort = byId('src').querySelector('[data-testid="canvas-block-port-right"]')!;

    // Drag onto sibling frame's left border -> shows 4 anchors and attaches to sibling frame.
    fireEvent.mouseDown(rightPort, { button: 0, clientX: 240, clientY: 64 });
    fireEvent.mouseMove(stage(), { clientX: 482, clientY: 100 });
    expect(screen.getByTestId('canvas-edge-target-ring')).toHaveAttribute('data-target-block-id', 'sibling');
    expect(screen.getByTestId('canvas-edge-target-port-left')).toHaveAttribute('data-active', 'true');
    fireEvent.mouseUp(stage(), { clientX: 482, clientY: 100 });
    expect(screen.getAllByTestId('canvas-edge-path')).toHaveLength(1);
    expect(texts()).toHaveLength(1);

    // Drag onto enclosing outer frame's empty interior -> spawns a note instead of snapping to outer frame.
    const nextRightPort = byId('src').querySelector('[data-testid="canvas-block-port-right"]')!;
    fireEvent.mouseDown(nextRightPort, { button: 0, clientX: 240, clientY: 64 });
    fireEvent.mouseMove(stage(), { clientX: 280, clientY: 180 });
    expect(screen.queryByTestId('canvas-edge-target-ring')).toBeNull();
    fireEvent.mouseUp(stage(), { clientX: 280, clientY: 180 });
    expect(texts()).toHaveLength(2);
  });

  it('opens an inline label editor when double-clicking a connector (P2-69)', async () => {
    await openPage([block('a', 0, 0), block('b', 400, 0)], [edge('e1', 'a', 'b')]);
    fireEvent.doubleClick(screen.getByTestId('canvas-edge-path'));
    const input = await screen.findByTestId('canvas-edge-inline-label-input');
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: 'Leads to' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.queryByTestId('canvas-edge-inline-label-input')).toBeNull();
    expect(document.activeElement).toBe(root());
    expect(document.querySelector('[data-edge-id="e1"] text')?.textContent).toBe('Leads to');
  });

  it('skips enclosing frame and line shapes when dropping a connector (Package C)', async () => {
    const frameBg = block('f-bg', 0, 0, {
      block_type: 'frame',
      w: 700,
      h: 400,
      payload_json: JSON.stringify({ title: 'Container' }),
    });
    const line = block('line-1', 420, 0, {
      block_type: 'shape',
      w: 200,
      h: 120,
      payload_json: JSON.stringify({ kind: 'line', text: '', from: { x: 0, y: 0 }, to: { x: 1, y: 1 } }),
    });
    await openPage([frameBg, block('src', 40, 40), line]);
    fireEvent.mouseDown(byId('src'), { button: 0, shiftKey: true });
    fireEvent.mouseUp(stage());
    // Drop over empty area inside the frame & inside the line's bounding box -> spawns new note instead of attaching to frame/line.
    const srcRightPort = byId('src').querySelector('[data-testid="canvas-block-port-right"]')!;
    fireEvent.mouseDown(srcRightPort, { button: 0, clientX: 240, clientY: 64 });
    fireEvent.mouseMove(stage(), { clientX: 520, clientY: 60 });
    expect(screen.queryByTestId('canvas-edge-target-ring')).toBeNull();
    fireEvent.mouseUp(stage(), { clientX: 520, clientY: 60 });
    expect(texts()).toHaveLength(2);
    expect(screen.getAllByTestId('canvas-edge-path')).toHaveLength(1);
  });

  it('uses snapshot bounds during minimap edge drag to prevent runaway drift (Package C)', async () => {
    await openPage([block('a', 0, 0)]);
    fireEvent.click(screen.getByTestId('canvas-minimap-toggle'));
    const minimap = await screen.findByTestId('canvas-minimap');
    const canvas = minimap.querySelector('canvas')!;
    Object.defineProperty(canvas, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, width: 160, height: 104, right: 160, bottom: 104 }),
    });
    fireEvent.pointerDown(canvas, { clientX: 155, clientY: 52, pointerId: 1 });
    const firstTransform = (stage().querySelector('[style*="translate("]') as HTMLElement)?.style.transform;
    // Holding the exact same edge coordinate on pointerMove must keep the viewport steady (no runaway feedback).
    fireEvent.pointerMove(canvas, { clientX: 155, clientY: 52, pointerId: 1 });
    const secondTransform = (stage().querySelector('[style*="translate("]') as HTMLElement)?.style.transform;
    fireEvent.pointerUp(canvas, { clientX: 155, clientY: 52, pointerId: 1 });
    expect(secondTransform).toBe(firstTransform);
  });
});

describe('canvas frames, transforms and clipboard data', () => {
  const frame = block('f', 0, 0, {
    block_type: 'frame',
    w: 500,
    h: 300,
    payload_json: JSON.stringify({ title: 'Plan' }),
  });

  it('takes in only what lies fully inside a frame', () => {
    const blocks = [frame, block('in', 20, 20), block('edge', 400, 20), block('out', 600, 20)];
    expect(withFrameContents(new Set(['f']), blocks)).toEqual(new Set(['f', 'in']));
    expect(withFrameContents(new Set(['in']), blocks)).toEqual(new Set(['in']));
    expect(rectContains(frame, frame)).toBe(true);
  });

  it('resizes from any side while the opposite side stays put', () => {
    const orig = { x: 100, y: 100, w: 200, h: 100 };
    const opts = { minW: 80, minH: 40, grid: 8 };
    expect(resizeRect(orig, 'se', 40, 24, opts)).toEqual({ x: 100, y: 100, w: 240, h: 128 });
    const nw = resizeRect(orig, 'nw', -20, -20, opts);
    expect([nw.x + nw.w, nw.y + nw.h]).toEqual([300, 200]);
    const tooSmall = resizeRect(orig, 'w', 500, 0, opts);
    expect(tooSmall).toEqual({ x: 220, y: 100, w: 80, h: 100 });
    const scaled = resizeRect(orig, 'nw', -100, 0, { ...opts, aspect: 2 });
    expect(scaled).toEqual({ x: 0, y: 50, w: 300, h: 150 });
  });

  it('snaps right edges and centres, and keeps a constrained drag on one axis', () => {
    const other = { x: 100, y: 0, w: 200, h: 40 };
    const right = snapToOthers({ x: 187, y: 200, w: 110, h: 40 }, [other], 6);
    expect(right.dx).toBe(3);
    expect(right.guides).toEqual([{ axis: 'x', pos: 300 }]);
    expect(snapToOthers({ x: 152, y: 200, w: 100, h: 40 }, [other], 6).dx).toBe(-2);
    expect(constrainToAxis(12, -30)).toEqual({ dx: 0, dy: -30 });
  });

  it('round-trips copied blocks onto another page with new ids', () => {
    const blocks = [frame, block('in', 20, 20), block('out', 600, 20)];
    const edges = [edge('e1', 'f', 'in'), edge('e2', 'in', 'out')];
    const clip = parseClip(JSON.stringify(buildClip(new Set(['f']), blocks, edges, PAGE)))!;
    expect(clip.blocks.map((b) => b.id)).toEqual(['f', 'in']);
    expect(clip.edges).toHaveLength(1);
    expect(clipToText(clip)).toBe('Plan\n\nNote in');

    const made = instantiateClip(clip, 'pg-other', { wx: 1000, wy: 40 }, 7);
    expect(made.blocks.map((b) => [b.page_id, b.x, b.y, b.z_index])).toEqual([
      ['pg-other', 1000, 40, 7],
      ['pg-other', 1020, 60, 8],
    ]);
    expect(made.edges[0]).toMatchObject({
      from_block_id: made.blocks[0]!.id,
      to_block_id: made.blocks[1]!.id,
    });
    expect(made.blocks.some((b) => b.id === 'f' || b.id === 'in')).toBe(false);
  });

  it('refuses clipboard data that is not a valid canvas copy', () => {
    const good = buildClip(new Set(['f']), [frame], [], PAGE)!;
    expect(parseClip('')).toBeNull();
    expect(parseClip('{')).toBeNull();
    expect(parseClip(JSON.stringify({ ...good, version: 99 }))).toBeNull();
    expect(
      parseClip(JSON.stringify({ ...good, blocks: [{ ...frame, w: -1 }] })),
    ).toBeNull();
    expect(
      parseClip(JSON.stringify({ ...good, blocks: [{ ...frame, payload_json: '[]' }] })),
    ).toBeNull();
  });

  it('supports clicked-cell focus, local undo/redo, HTML tables, and quoted plain multiline paste (Package B)', async () => {
    await openPage([]);
    fireEvent.click(screen.getByTestId('canvas-add-table-btn'));
    const first = await screen.findByTestId('canvas-table-cell-0-0');
    fireEvent.change(first, { target: { value: 'Header' } });
    fireEvent.click(screen.getByTestId('canvas-table-add_row'));
    expect(screen.getAllByRole('row')).toHaveLength(4);

    // Local undo reverts only the added row, NOT the whole table edit session.
    fireEvent.keyDown(screen.getByTestId('canvas-table-cell-1-0'), { key: 'z', ctrlKey: true });
    expect(screen.getAllByRole('row')).toHaveLength(3);
    expect(screen.getByTestId('canvas-table-cell-0-0')).toHaveValue('Header');

    // Local redo brings the row back.
    fireEvent.keyDown(screen.getByTestId('canvas-table-cell-0-0'), { key: 'y', ctrlKey: true });
    expect(screen.getAllByRole('row')).toHaveLength(4);

    // Multi-line non-TSV plain text with leading quotes pastes cleanly.
    const c00 = screen.getByTestId('canvas-table-cell-0-0');
    fireEvent.paste(c00, {
      clipboardData: {
        getData: (mime: string) => (mime === 'text/plain' ? '"Note" hello\nSecond line' : ''),
      },
    });
    expect(screen.getByTestId('canvas-table-cell-0-0')).toHaveValue('"Note" hello');
    expect(screen.getByTestId('canvas-table-cell-1-0')).toHaveValue('Second line');

    // HTML table paste populates rows & columns.
    fireEvent.paste(screen.getByTestId('canvas-table-cell-0-0'), {
      clipboardData: {
        getData: (mime: string) =>
          mime === 'text/html'
            ? '<table><tr><td>A1</td><td>B1</td></tr><tr><td>A2</td><td>B2</td></tr></table>'
            : '',
      },
    });
    expect(screen.getByTestId('canvas-table-cell-0-0')).toHaveValue('A1');
    expect(screen.getByTestId('canvas-table-cell-1-1')).toHaveValue('B2');

    // Exit edit mode and double-click cell (1, 1) -> focuses (1, 1), not (0, 0).
    fireEvent.keyDown(screen.getByTestId('canvas-table-cell-0-0'), { key: 'Escape' });
    const cell11Text = await screen.findByText('B2');
    fireEvent.mouseDown(cell11Text);
    fireEvent.doubleClick(cell11Text);
    expect(await screen.findByTestId('canvas-table-cell-1-1')).toHaveFocus();
  });

  it('preserves small zoom deltas at low zoom (smooth trackpad pinch)', async () => {
    const { clampZoom } = await import('../components/canvas/canvasGeometry');
    expect(clampZoom(0.3 * Math.exp(0.004))).toBeGreaterThan(0.3);
    expect(clampZoom(0.5 * Math.exp(-0.004))).toBeLessThan(0.5);
  });

  it('resizes aspect-locked corners using vertical drag delta when vertical dominates (Package C)', () => {
    const orig = { x: 100, y: 100, w: 200, h: 100 };
    const opts = { minW: 80, minH: 40, grid: 0, aspect: 2 };
    // Pure vertical drag on bottom-right corner doubles height and scales width to 400.
    const next = resizeRect(orig, 'se', 0, 100, opts);
    expect(next).toEqual({ x: 100, y: 100, w: 400, h: 200 });
  });

  it('supports stroke style, width, corner style, fill toggle, new shape kinds, text borders, and style copy (P2-59)', async () => {
    const { parseEdgeStyle } = await import('../components/canvas/blockSchemas');
    const makeBlock = (
      id: string,
      block_type: string,
      x: number,
      y: number,
      payload: Record<string, unknown>,
      w = 200,
      h = 48,
    ): CanvasBlockDto =>
      block(id, x, y, { block_type, w, h, payload_json: JSON.stringify(payload) });

    // Legacy edge flags remain backward compatible.
    const legacy = parseEdgeStyle(JSON.stringify({ dashed: true, thick: true }));
    expect(legacy.strokeStyle).toBe('dashed');
    expect(legacy.strokeWidth).toBe('thick');
    expect(legacy.dashed).toBe(true);
    expect(legacy.thick).toBe(true);

    await openPage([
      makeBlock('t1', 'text', 60, 60, { text: 'Boxed text' }, 220, 60),
      makeBlock('f1', 'frame', 340, 60, { title: 'Wire Frame', color: 'default' }, 260, 180),
      makeBlock('s1', 'shape', 60, 200, { kind: 'rect', text: 'Rect', color: 'default', filled: false }, 160, 96),
      makeBlock('s2', 'shape', 260, 260, { kind: 'triangle', text: 'Tri', color: 'blue', filled: false }, 140, 100),
      makeBlock('s3', 'shape', 440, 260, { kind: 'parallelogram', text: 'Para', color: 'green', filled: true }, 160, 90),
      makeBlock('s4', 'shape', 640, 260, { kind: 'pill', text: 'Pill', color: 'amber', filled: false }, 150, 60),
    ]);

    // 1. Frame: dashed, thick, sharp corners, transparent wireframe.
    const frameTitle = screen.getByTestId('canvas-frame-title').parentElement!;
    fireEvent.mouseDown(frameTitle, { button: 0, clientX: 360, clientY: 50 });
    fireEvent.mouseUp(window, { clientX: 360, clientY: 50 });
    fireEvent.click(await screen.findByTestId('canvas-style-stroke-dashed'));
    fireEvent.click(screen.getByTestId('canvas-style-width-thick'));
    fireEvent.click(screen.getByTestId('canvas-style-corner-sharp'));
    fireEvent.click(screen.getByTestId('canvas-style-filled'));
    const frameEl = screen.getByTestId('canvas-block-frame');
    expect(frameEl.style.borderStyle).toBe('dashed');
    expect(frameEl.style.borderWidth).toBe('4px');
    expect(frameEl.style.backgroundColor).toBe('transparent');
    expect(frameEl.className).toContain('rounded-none');

    // 2. Shape (rect): dotted, medium, sharp corners.
    const rectBlock = byId('s1');
    fireEvent.mouseDown(rectBlock, { button: 0, clientX: 100, clientY: 220 });
    fireEvent.mouseUp(window, { clientX: 100, clientY: 220 });
    fireEvent.click(screen.getByTestId('canvas-style-stroke-dotted'));
    fireEvent.click(screen.getByTestId('canvas-style-width-medium'));
    fireEvent.click(screen.getByTestId('canvas-style-corner-sharp'));
    const rectSvg = rectBlock.querySelector('rect')!;
    expect(rectSvg).toHaveAttribute('rx', '0');
    expect(rectSvg).toHaveAttribute('stroke-width', '2.5');
    expect(rectSvg).toHaveAttribute('stroke-dasharray');

    // New closed shape kinds render valid SVG primitives.
    expect(byId('s2').querySelector('[data-shape-kind="triangle"] polygon')).not.toBeNull();
    expect(byId('s3').querySelector('[data-shape-kind="parallelogram"] polygon')).not.toBeNull();
    expect(byId('s4').querySelector('[data-shape-kind="pill"] rect')).not.toBeNull();

    // 3. Draw a double_arrow shape and verify both markers exist.
    fireEvent.click(screen.getByTestId('canvas-shape-double_arrow-btn'));
    fireEvent.mouseDown(stage(), { button: 0, clientX: 100, clientY: 420 });
    fireEvent.mouseMove(stage(), { clientX: 300, clientY: 420 });
    fireEvent.mouseUp(stage(), { clientX: 300, clientY: 420 });
    const doubleArrowLine = screen
      .getAllByTestId('canvas-block-shape')
      .find((el) => el.querySelector('[data-shape-kind="double_arrow"]'))!
      .querySelector('[data-shape-line]')!;
    expect(doubleArrowLine).toHaveAttribute('marker-start');
    expect(doubleArrowLine).toHaveAttribute('marker-end');

    // 4. Text block border: picking a border color promotes borderStyle from 'none' to 'solid', then dashed/thick/sharp.
    const textEl = byId('t1');
    fireEvent.mouseDown(textEl, { button: 0, clientX: 80, clientY: 80 });
    fireEvent.mouseMove(window, { clientX: 88, clientY: 80 });
    fireEvent.mouseUp(window, { clientX: 88, clientY: 80 });
    // Dragging >4px selects without entering edit mode -> style bar appears.
    fireEvent.click(await screen.findByTestId('canvas-style-color-red'));
    expect(textEl.style.borderStyle).toBe('solid');
    fireEvent.click(screen.getByTestId('canvas-style-stroke-dashed'));
    fireEvent.click(screen.getByTestId('canvas-style-width-thick'));
    fireEvent.click(screen.getByTestId('canvas-style-corner-sharp'));
    expect(textEl.style.borderStyle).toBe('dashed');
    expect(textEl.style.borderWidth).toBe('4px');
    expect(textEl.className).toContain('rounded-none');
    fireEvent.click(screen.getByTestId('canvas-style-stroke-none'));
    expect(textEl.style.borderStyle).toBe('');

    // 5. Copy/paste style transfers strokeStyle/strokeWidth/cornerStyle between blocks.
    const { copyStyle, applyCopiedStyle } = await import('../components/canvas/canvasStyleClipboard');
    copyStyle(makeBlock('src-f', 'frame', 0, 0, {
      title: 'S',
      color: 'purple',
      strokeStyle: 'dotted',
      strokeWidth: 'thick',
      cornerStyle: 'sharp',
      filled: false,
    }));
    const patched = JSON.parse(
      applyCopiedStyle(makeBlock('dst-s', 'shape', 0, 0, { kind: 'rect', text: '', color: 'default', filled: true }))!,
    );
    expect(patched).toMatchObject({
      color: 'purple',
      strokeStyle: 'dotted',
      strokeWidth: 'thick',
      cornerStyle: 'sharp',
      filled: false,
    });
  });
});
