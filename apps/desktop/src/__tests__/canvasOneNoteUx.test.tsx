import { act, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import type { CanvasBlockDto, NotePageSnapshot } from '../generated/core';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import {
  fitImageInitialBox,
  probeImageDimensionsFromBytes,
} from '../components/canvas/imageSizing';
import { NotesCanvasWorkspace } from '../components/canvas/NotesCanvasWorkspace';
import { notesClient } from '../services/notesClient';
import { systemClient } from '../services/systemClient';
import { setDirtyPromptResolver } from '../utils/dirtyGuardRegistry';

vi.mock('../services/notesClient', () => ({
  notesClient: {
    listTree: vi.fn(),
    ensureDefaultPage: vi.fn(),
    createNotebook: vi.fn(),
    renameNotebook: vi.fn(),
    deleteNotebook: vi.fn(),
    createSection: vi.fn(),
    renameSection: vi.fn(),
    deleteSection: vi.fn(),
    createPage: vi.fn(),
    renamePage: vi.fn(),
    deletePage: vi.fn(),
    loadPage: vi.fn(),
    savePagePatch: vi.fn().mockResolvedValue(undefined),
    registerLinkedAttachment: vi.fn(),
    probeFileUri: vi.fn(),
    ingestFileUri: vi.fn(),
    ingestAttachment: vi.fn(),
    pickExportOvnoteUri: vi.fn(),
    exportOvnote: vi.fn(),
    exportMarkdownDir: vi.fn(),
  },
}));

async function renderWithI18n(ui: React.ReactElement, locale = 'en') {
  const instance = await initI18nWithManifest(undefined, undefined, locale);
  applyLocaleToDocument(defaultManifest, locale);
  return render(<I18nextProvider i18n={instance}>{ui}</I18nextProvider>);
}

function makePngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  bytes[16] = (width >>> 24) & 0xff;
  bytes[17] = (width >>> 16) & 0xff;
  bytes[18] = (width >>> 8) & 0xff;
  bytes[19] = width & 0xff;
  bytes[20] = (height >>> 24) & 0xff;
  bytes[21] = (height >>> 16) & 0xff;
  bytes[22] = (height >>> 8) & 0xff;
  bytes[23] = height & 0xff;
  return bytes;
}

function makeGifBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(10);
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0); // GIF89a
  bytes[6] = width & 0xff;
  bytes[7] = (width >>> 8) & 0xff;
  bytes[8] = height & 0xff;
  bytes[9] = (height >>> 8) & 0xff;
  return bytes;
}

function makeJpegBytes(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    0x00, 0x11, // length
    0x08, // precision
    (height >>> 8) & 0xff,
    height & 0xff,
    (width >>> 8) & 0xff,
    width & 0xff,
    0x03,
    0x01,
    0x11,
    0x00,
    0x02,
    0x11,
    0x01,
    0x03,
    0x11,
    0x01,
  ]);
}

function makeWebpVp8xBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  bytes.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  const wMinus = width - 1;
  const hMinus = height - 1;
  bytes[24] = wMinus & 0xff;
  bytes[25] = (wMinus >>> 8) & 0xff;
  bytes[26] = (wMinus >>> 16) & 0xff;
  bytes[27] = hMinus & 0xff;
  bytes[28] = (hMinus >>> 8) & 0xff;
  bytes[29] = (hMinus >>> 16) & 0xff;
  return bytes;
}

function makeTextBlock(id: string, x: number, y: number, text: string, extra?: Partial<CanvasBlockDto>): CanvasBlockDto {
  return {
    id,
    page_id: 'pg-onenote',
    block_type: 'text',
    x,
    y,
    w: 320,
    h: 48,
    z_index: 1,
    payload_json: JSON.stringify({ text, bg: 'default' }),
    attachment_ids: [],
    source_uri: null,
    anchor_json: null,
    source_missing: false,
    fallback_text: null,
    schema_version: 1,
    updated_at: 100,
    ...extra,
  };
}

function setupTreeAndPage(snap: NotePageSnapshot) {
  vi.mocked(notesClient.listTree).mockResolvedValue({
    notebooks: [{ id: 'nb-1', title: 'Notebook', sort_order: 0, updated_at: 100 }],
    sections: [{ id: 'sec-1', notebook_id: 'nb-1', title: 'Notes', sort_order: 0, updated_at: 100 }],
    pages: [snap.page],
  });
  vi.mocked(notesClient.loadPage).mockResolvedValue(snap);
}

describe('OneNote-style infinite canvas UX', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDirtyPromptResolver(null);
    vi.mocked(notesClient.savePagePatch).mockResolvedValue(undefined);
    vi.mocked(notesClient.renamePage).mockResolvedValue({
      id: 'pg-onenote',
      section_id: 'sec-1',
      title: 'Meeting Notes',
      sort_order: 0,
      updated_at: 200,
    });
    vi.mocked(notesClient.ingestAttachment).mockResolvedValue({
      attachment: {
        id: 'att-img-1',
        blake3_hash: 'abc123',
        mime: 'image/png',
        size_bytes: 24,
        storage_mode: 'managed',
        local_uri: null,
        ref_count: 1,
      },
      asset_url: 'omniview-asset://notes/pg-onenote/att/att-img-1',
    });
  });

  afterEach(() => {
    setDirtyPromptResolver(null);
    applyLocaleToDocument(defaultManifest, 'en');
  });

  it('probes PNG, GIF, JPEG, WebP headers and computes aspect-preserving initial boxes', () => {
    expect(probeImageDimensionsFromBytes(makePngBytes(800, 400), 'image/png')).toEqual({ w: 800, h: 400 });
    expect(probeImageDimensionsFromBytes(makeGifBytes(320, 180), 'image/gif')).toEqual({ w: 320, h: 180 });
    expect(probeImageDimensionsFromBytes(makeJpegBytes(1920, 1080), 'image/jpeg')).toEqual({ w: 1920, h: 1080 });
    expect(probeImageDimensionsFromBytes(makeWebpVp8xBytes(640, 480), 'image/webp')).toEqual({ w: 640, h: 480 });
    expect(probeImageDimensionsFromBytes(new Uint8Array([1, 2, 3]), 'image/png')).toBeNull();

    // Large landscape scales down within 480x420 keeping 2:1 aspect ratio.
    expect(fitImageInitialBox(800, 400)).toEqual({ w: 480, h: 240 });
    // Small screenshot stays crisp at 1:1.
    expect(fitImageInitialBox(200, 150)).toEqual({ w: 200, h: 150 });
    // Invalid dimensions fall back safely.
    expect(fitImageInitialBox(0, -10)).toEqual({ w: 360, h: 240 });
  });

  it('single-click spawns ephemeral typing spot, cleans up if left empty, and promotes on input', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Scratch', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-1" />);
    const stage = await screen.findByTestId('notes-canvas-stage');

    // Click empty canvas -> spawns ephemeral text block immediately in edit mode.
    fireEvent.mouseDown(stage, { button: 0, clientX: 200, clientY: 160 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 200, clientY: 160 });
    const ta1 = await screen.findByTestId('canvas-block-textarea');
    expect(screen.getAllByTestId('canvas-block-text')).toHaveLength(1);
    const ephemBlock = screen.getByTestId('canvas-block-text');
    expect(ephemBlock.style.left).toBe('190px');
    expect(ephemBlock.style.top).toBe('152px');
    // Blank ephemeral typing spot is completely borderless (pure cursor on paper).
    expect(ephemBlock.className).toContain('border-transparent');
    expect(screen.getByTestId('canvas-text-format-bar')).toBeInTheDocument();

    // Escape without typing -> silently discards ephemeral block, no save, Undo stays disabled.
    fireEvent.keyDown(ta1, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryAllByTestId('canvas-block-text')).toHaveLength(0);
    });
    expect(screen.getByTestId('canvas-undo-btn')).toBeDisabled();
    expect(notesClient.savePagePatch).not.toHaveBeenCalled();

    // Click again, type text -> promotes to real block and Undo removes it in one step.
    fireEvent.mouseDown(stage, { button: 0, clientX: 240, clientY: 180 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 240, clientY: 180 });
    const ta2 = await screen.findByTestId('canvas-block-textarea');
    ta2.textContent = 'Hello OneNote!';
    fireEvent.input(ta2);
    fireEvent.blur(ta2);
    expect(await screen.findByText('Hello OneNote!')).toBeInTheDocument();
    expect(screen.getByTestId('canvas-undo-btn')).not.toBeDisabled();

    fireEvent.click(screen.getByTestId('canvas-undo-btn'));
    await waitFor(() => {
      expect(screen.queryAllByTestId('canvas-block-text')).toHaveLength(0);
    });
  });

  it('dragging on empty canvas selects blocks via marquee without spawning a text block', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Marquee', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b1', 80, 80, 'Block One')],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-marquee" />);
    const stage = await screen.findByTestId('notes-canvas-stage');

    fireEvent.mouseDown(stage, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.mouseMove(stage, { clientX: 420, clientY: 200 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 420, clientY: 200 });

    expect(screen.getAllByTestId('canvas-block-text')).toHaveLength(1);
    expect(screen.queryByTestId('canvas-block-textarea')).not.toBeInTheDocument();
  });

  it('replaces empty ephemeral block with aspect-sized pasted image at clicked coords and hides empty caption when unselected', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Paste Img', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-paste" />);
    const stage = await screen.findByTestId('notes-canvas-stage');

    // Click at (210, 130) -> ephemeral text block spawns at (200, 122).
    fireEvent.mouseDown(stage, { button: 0, clientX: 210, clientY: 130 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 210, clientY: 130 });
    await screen.findByTestId('canvas-block-textarea');

    // Paste 800x400 PNG -> replaces empty text block with 480x240 image block at (200, 120).
    const pngBytes = makePngBytes(800, 400);
    const imageFile = {
      type: 'image/png',
      name: 'shot.png',
      arrayBuffer: async () => pngBytes.buffer.slice(0),
    } as unknown as File;
    const pasteEv = createEvent.paste(screen.getByTestId('notes-canvas-stage-root'));
    Object.defineProperty(pasteEv, 'clipboardData', { value: { files: [imageFile] } });
    fireEvent(screen.getByTestId('notes-canvas-stage-root'), pasteEv);

    const imgBlock = await screen.findByTestId('canvas-block-image');
    expect(screen.queryAllByTestId('canvas-block-text')).toHaveLength(0);
    expect(imgBlock.style.left).toBe('200px');
    expect(imgBlock.style.top).toBe('120px');
    expect(imgBlock.style.width).toBe('480px');
    expect(imgBlock.style.height).toBe('240px');

    // Caption input appears while selected, hides when unselected with empty caption.
    expect(screen.getByTestId('canvas-image-caption-input')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('notes-canvas-stage-root'), { key: 'Escape' });
    expect(screen.queryByTestId('canvas-image-caption-input')).not.toBeInTheDocument();
  });

  it('pastes image inline inside an active non-empty text container, syncs attachment_ids, and supports inline removal', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Inline Paste', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-existing', 160, 80, 'Existing note', { h: 64 })],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-inline" />);
    const textBlock = await screen.findByTestId('canvas-block-text');

    // Single-click existing text block enters edit immediately.
    fireEvent.mouseDown(textBlock, { button: 0, clientX: 180, clientY: 96 });
    fireEvent.mouseUp(textBlock, { button: 0, clientX: 180, clientY: 96 });
    const editor = await screen.findByTestId('canvas-block-textarea');

    const pngBytes = makePngBytes(400, 200);
    const imageFile = {
      type: 'image/png',
      name: 'inline.png',
      arrayBuffer: async () => pngBytes.buffer.slice(0),
    } as unknown as File;
    const pasteEv = createEvent.paste(editor);
    Object.defineProperty(pasteEv, 'clipboardData', { value: { files: [imageFile] } });
    fireEvent(editor, pasteEv);

    // Image stays INSIDE the same text container — zero separate canvas-block-image created!
    const inlineImg = await screen.findByTestId('canvas-inline-image');
    expect(textBlock.contains(inlineImg)).toBe(true);
    expect(screen.queryByTestId('canvas-block-image')).not.toBeInTheDocument();
    expect(inlineImg.getAttribute('src')).toContain('/notes/pg-onenote/att/att-img-1');

    // Wait for debounced save and verify attachment_ids + inline Markdown marker persist.
    await waitFor(
      () => {
        expect(notesClient.savePagePatch).toHaveBeenCalled();
      },
      { timeout: 2500 },
    );
    const saved = vi.mocked(notesClient.savePagePatch).mock.calls.at(-1)?.[0];
    const savedTextBlock = saved?.upsertBlocks.find((b) => b.id === 'b-existing');
    expect(savedTextBlock?.attachment_ids).toEqual(['att-img-1']);
    expect(savedTextBlock?.payload_json).toContain('ov-att://att-img-1');

    // Removing the inline image clears it from the container.
    fireEvent.mouseDown(screen.getByTestId('canvas-inline-image-remove'), { button: 0 });
    await waitFor(() => {
      expect(screen.queryByTestId('canvas-inline-image')).not.toBeInTheDocument();
    });
  });

  it('single-click edits existing text block while drag > 4px moves it, and inline title renames page', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Initial Title', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-move', 120, 120, 'Click or Drag')],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-edit-move" />);
    const textBlock = await screen.findByTestId('canvas-block-text');

    // Drag > 4px moves block instead of opening edit mode.
    fireEvent.mouseDown(textBlock, { button: 0, clientX: 140, clientY: 140 });
    fireEvent.mouseMove(window, { clientX: 200, clientY: 180 });
    fireEvent.mouseUp(window, { clientX: 200, clientY: 180 });
    expect(screen.queryByTestId('canvas-block-textarea')).not.toBeInTheDocument();
    expect(textBlock.style.left).toBe('184px');
    expect(textBlock.style.top).toBe('160px');

    // Clean single-click opens inline edit and shows contextual formatting in the top toolbar (zero floating box).
    fireEvent.mouseDown(textBlock, { button: 0, clientX: 190, clientY: 170 });
    fireEvent.mouseUp(textBlock, { button: 0, clientX: 190, clientY: 170 });
    expect(await screen.findByTestId('canvas-block-textarea')).toBeInTheDocument();
    expect(screen.getByTestId('canvas-text-format-bar')).toBeInTheDocument();
    expect(screen.queryByTestId('canvas-richtext-floating-toolbar')).not.toBeInTheDocument();

    // Inline page title: Escape reverts, Enter commits rename.
    const titleInput = screen.getByTestId('canvas-page-title-input') as HTMLInputElement;
    expect(titleInput.value).toBe('Initial Title');
    fireEvent.focus(titleInput);
    fireEvent.change(titleInput, { target: { value: 'Draft' } });
    fireEvent.keyDown(titleInput, { key: 'Escape' });
    expect(titleInput.value).toBe('Initial Title');
    expect(notesClient.renamePage).not.toHaveBeenCalled();

    fireEvent.focus(titleInput);
    fireEvent.change(titleInput, { target: { value: 'Meeting Notes' } });
    await act(async () => {
      fireEvent.keyDown(titleInput, { key: 'Enter' });
    });
    expect(notesClient.renamePage).toHaveBeenCalledWith('pg-onenote', 'Meeting Notes');
  });

  it('supports slash menu, live markdown heading, minimap toggle, paper styles, insert space, and multi-select alignment', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Workspace', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        makeTextBlock('b1', 100, 120, 'Top block'),
        makeTextBlock('b2', 220, 260, 'Lower block'),
      ],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-features" />);
    const stage = await screen.findByTestId('notes-canvas-stage');

    // Floating dock & minimap toggle
    expect(screen.getByTestId('canvas-floating-dock')).toBeInTheDocument();
    expect(screen.queryByTestId('canvas-minimap')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('canvas-minimap-toggle'));
    expect(await screen.findByTestId('canvas-minimap')).toBeInTheDocument();

    // Paper style menu switching
    fireEvent.click(screen.getByTestId('canvas-more-menu-btn'));
    fireEvent.click(await screen.findByTestId('canvas-paper-lines'));
    fireEvent.click(screen.getByTestId('canvas-more-menu-btn'));
    expect(await screen.findByTestId('canvas-paper-lines')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByTestId('canvas-paper-dots'));

    // Insert vertical space shifts only blocks below the split line
    fireEvent.click(screen.getByTestId('canvas-insert-space-toggle'));
    fireEvent.mouseDown(stage, { button: 0, clientX: 50, clientY: 200 });
    fireEvent.mouseMove(window, { clientX: 50, clientY: 280 });
    fireEvent.mouseUp(window, { clientX: 50, clientY: 280 });
    const b1 = document.querySelector('[data-block-id="b1"]') as HTMLElement;
    const b2 = document.querySelector('[data-block-id="b2"]') as HTMLElement;
    expect(b1.style.top).toBe('120px');
    expect(b2.style.top).toBe('340px');
    fireEvent.click(screen.getByTestId('canvas-tool-select-btn'));

    // Multi-select alignment bar aligns left edges
    fireEvent.keyDown(screen.getByTestId('notes-canvas-stage-root'), { key: 'a', ctrlKey: true });
    expect(await screen.findByTestId('canvas-multi-align-bar')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('canvas-align-left-btn'));
    expect(b1.style.left).toBe('100px');
    expect(b2.style.left).toBe('100px');

    // Live `/` slash menu opens inside WYSIWYG editor
    fireEvent.mouseDown(b1, { button: 0, clientX: 110, clientY: 130 });
    fireEvent.mouseUp(b1, { button: 0, clientX: 110, clientY: 130 });
    const editor = await screen.findByTestId('canvas-block-textarea');
    const p = editor.querySelector('p') ?? editor;
    p.textContent = '/';
    fireEvent.input(editor);
    expect(await screen.findByTestId('canvas-slash-menu')).toBeInTheDocument();
    fireEvent.keyDown(editor, { key: 'Escape' });
    expect(screen.queryByTestId('canvas-slash-menu')).not.toBeInTheDocument();
  });

  it('inserts tab indentation on Tab and outdents on Shift+Tab without escaping the editor', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Indent', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-indent', 120, 120, 'First line')],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-tab" />);
    const textBlock = await screen.findByTestId('canvas-block-text');

    fireEvent.mouseDown(textBlock, { button: 0, clientX: 140, clientY: 136 });
    fireEvent.mouseUp(textBlock, { button: 0, clientX: 140, clientY: 136 });
    const editor = await screen.findByTestId('canvas-block-textarea');

    // Simulate a new empty line `<p><br></p>` with caret at offset 0.
    const secondLine = document.createElement('p');
    secondLine.appendChild(document.createElement('br'));
    editor.appendChild(secondLine);
    const sel = window.getSelection()!;
    const range = document.createRange();
    range.setStart(secondLine, 0);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);

    // Tab inserts '\t' without blurring/exiting edit mode.
    fireEvent.keyDown(editor, { key: 'Tab' });
    expect(screen.getByTestId('canvas-block-textarea')).toBeInTheDocument();
    expect(secondLine.textContent?.startsWith('\t')).toBe(true);

    // Type text after tab and verify Shift+Tab outdents the leading '\t'.
    const textNode = secondLine.firstChild as Text;
    textNode.appendData('Indented');
    fireEvent.input(editor);
    fireEvent.keyDown(editor, { key: 'Tab', shiftKey: true });
    expect(screen.getByTestId('canvas-block-textarea')).toBeInTheDocument();
    expect(secondLine.textContent).toBe('Indented');

    // Re-indent with Tab at start of line, blur, and verify rendered <p> preserves '\tIndented' with whitespace-pre-wrap.
    const nextRange = document.createRange();
    nextRange.setStart(secondLine.firstChild as Text, 0);
    nextRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(nextRange);
    fireEvent.keyDown(editor, { key: 'Tab' });
    expect(secondLine.textContent).toBe('\tIndented');

    fireEvent.blur(editor);
    const rendered = await screen.findByTestId('canvas-richtext-rendered');
    const renderedParagraphs = Array.from(rendered.querySelectorAll('p'));
    const indentedP = renderedParagraphs.find((el) => el.textContent === '\tIndented');
    expect(indentedP).toBeDefined();
    expect(indentedP?.className).toContain('whitespace-pre-wrap');
  });

  it('preserves multi-line plain text paste, handles structured todo/heading Enter & Backspace, and renders clickable safe links', async () => {
    const openExternalSpy = vi.spyOn(systemClient, 'openExternalUrl').mockResolvedValue(undefined);
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Details', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-detail', 80, 80, 'Visit [Omni](https://example.com)')],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-details" />);

    // Read mode renders clickable safe link invoking openExternalUrl.
    const link = await screen.findByRole('link', { name: 'Omni' });
    fireEvent.click(link);
    expect(openExternalSpy).toHaveBeenCalledWith('https://example.com');
    openExternalSpy.mockRestore();

    // Enter edit mode on the text block (default width should be preserved; new blocks use 460px).
    const textBlock = screen.getByTestId('canvas-block-text');
    fireEvent.mouseDown(textBlock, { button: 0, clientX: 90, clientY: 90 });
    fireEvent.mouseUp(textBlock, { button: 0, clientX: 90, clientY: 90 });
    const editor = await screen.findByTestId('canvas-block-textarea');

    // Multi-line plain text paste preserves all lines without merging.
    const pasteEv = createEvent.paste(editor);
    Object.defineProperty(pasteEv, 'clipboardData', {
      value: {
        files: [],
        items: [],
        getData: (type: string) => (type === 'text/plain' ? 'Line A\nLine B\nLine C' : ''),
      },
    });
    fireEvent(editor, pasteEv);
    expect(editor.textContent).toContain('Line A');
    expect(editor.textContent).toContain('Line B');
    expect(editor.textContent).toContain('Line C');
    expect(editor.querySelectorAll('p').length).toBeGreaterThanOrEqual(3);

    // Structured todo: Enter splits/adds next row, Enter on empty exits to <p>, Backspace at start unwraps.
    const firstP = editor.querySelector('p')!;
    firstP.textContent = '[] ';
    const sel = window.getSelection()!;
    const r0 = document.createRange();
    r0.setStart(firstP.firstChild!, 3);
    r0.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r0);
    fireEvent.input(editor);

    const todoRow = editor.querySelector('[data-ov-todo="true"]') as HTMLElement;
    expect(todoRow).toBeTruthy();
    const todoSpan = todoRow.querySelector('.ov-todo-text') as HTMLElement;
    todoSpan.textContent = 'Task 1';
    const r1 = document.createRange();
    r1.setStart(todoSpan.firstChild!, 6);
    r1.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r1);
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(editor.querySelectorAll('[data-ov-todo="true"]')).toHaveLength(2);

    // Enter on the newly created empty todo exits back to <p>.
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(editor.querySelectorAll('[data-ov-todo="true"]')).toHaveLength(1);

    // Backspace at start of first todo unwraps it back to <p>.
    const r2 = document.createRange();
    r2.setStart(todoSpan.firstChild!, 0);
    r2.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r2);
    fireEvent.keyDown(editor, { key: 'Backspace' });
    expect(editor.querySelectorAll('[data-ov-todo="true"]')).toHaveLength(0);
  });

  it('supports title Enter jumping to body, non-passive Ctrl+Wheel zoom, Shift+Wheel pan, and sidebar add-page button', async () => {
    vi.mocked(notesClient.createPage).mockResolvedValue({
      id: 'pg-added',
      section_id: 'sec-1',
      title: 'Untitled Canvas',
      sort_order: 1,
      updated_at: 300,
    });
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Empty Page', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-stage-polish" />);
    const stage = await screen.findByTestId('notes-canvas-stage');

    // Ctrl+Wheel zooms and cancels native WebView2 zoom (defaultPrevented === true).
    const ctrlWheel = createEvent.wheel(stage, { ctrlKey: true, deltaY: -120, clientX: 200, clientY: 160 });
    fireEvent(stage, ctrlWheel);
    expect(ctrlWheel.defaultPrevented).toBe(true);

    // Shift+Wheel pans horizontally and cancels default vertical scroll.
    const shiftWheel = createEvent.wheel(stage, { shiftKey: true, deltaX: 0, deltaY: 100 });
    fireEvent(stage, shiftWheel);
    expect(shiftWheel.defaultPrevented).toBe(true);

    // Page title Enter on empty page immediately spawns a 460px focused editor in the body.
    const titleInput = screen.getByTestId('canvas-page-title-input');
    fireEvent.focus(titleInput);
    fireEvent.keyDown(titleInput, { key: 'Enter' });
    expect(await screen.findByTestId('canvas-block-textarea')).toBeInTheDocument();
    expect(screen.getByTestId('canvas-block-text').style.width).toBe('460px');

    // Persistent + button in Pages header creates a page in the active section.
    await act(async () => {
      fireEvent.click(screen.getByTestId('notes-pages-add-btn'));
    });
    expect(notesClient.createPage).toHaveBeenCalledWith('sec-1', 'Untitled Canvas');
  });
});
