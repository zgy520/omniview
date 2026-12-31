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
import { RichTextBlock } from '../components/canvas/blocks/RichTextBlock';
import { MAX_CANVAS_PAYLOAD_BYTES, parseTextPayload } from '../components/canvas/blockSchemas';
import { pushBlocksDownOnGrowth } from '../components/canvas/canvasGeometry';
import { domToMarkdown } from '../components/canvas/wysiwygMarkdown';
import { hexToHsv, hsvToHex } from '../components/canvas/ColorSpectrumPicker';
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
    Object.defineProperty(pasteEv, 'clipboardData', { value: { files: [imageFile], getData: () => '' } });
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
    Object.defineProperty(pasteEv, 'clipboardData', { value: { files: [imageFile], getData: () => '' } });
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

  it('auto-inherits paragraph indent on Enter, exits indent on double-Enter, and handles heading/list/code Enter & Backspace', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Auto Indent', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-auto', 80, 80, '# Title\n\tSecond line')],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-auto-indent" />);
    const textBlock = await screen.findByTestId('canvas-block-text');

    fireEvent.mouseDown(textBlock, { button: 0, clientX: 90, clientY: 96 });
    fireEvent.mouseUp(textBlock, { button: 0, clientX: 90, clientY: 96 });
    const editor = await screen.findByTestId('canvas-block-textarea');

    const sel = window.getSelection()!;
    const setCaret = (node: Node, offset: number) => {
      const r = document.createRange();
      r.setStart(node, offset);
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
    };

    // 1. Tab-indented line Enter -> inherits '\t' with caret right after '\t'; second Enter clears indent.
    const line2 = editor.querySelector('p')!;
    const line2Text = line2.firstChild as Text;
    setCaret(line2Text, line2Text.length);
    fireEvent.keyDown(editor, { key: 'Enter' });
    const line3 = line2.nextElementSibling as HTMLParagraphElement;
    expect(line3.tagName).toBe('P');
    expect(line3.textContent).toBe('\t');
    expect(sel.anchorOffset).toBe(1);

    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(line3.textContent).toBe('');

    // 2. Space-indented line Enter -> inherits 4 leading spaces.
    line3.replaceChildren(document.createTextNode('    Four spaces'));
    setCaret(line3.firstChild as Text, (line3.firstChild as Text).length);
    fireEvent.keyDown(editor, { key: 'Enter' });
    const line4 = line3.nextElementSibling as HTMLParagraphElement;
    expect(line4.textContent).toBe('    ');
    expect(sel.anchorOffset).toBe(4);

    // 3. Mid-line split keeps indent on both lines.
    line2.replaceChildren(document.createTextNode('\tFirstSecond'));
    setCaret(line2.firstChild as Text, 6); // after '\tFirst'
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(line2.textContent).toBe('\tFirst');
    expect(line2.nextElementSibling?.textContent).toBe('\tSecond');

    // 4. Mid-heading split keeps <h1> and moves trailing text to <p>.
    const h1 = editor.querySelector('h1')!;
    h1.replaceChildren(document.createTextNode('HeadBody'));
    setCaret(h1.firstChild as Text, 4);
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(h1.textContent).toBe('Head');
    expect(h1.nextElementSibling?.tagName).toBe('P');
    expect(h1.nextElementSibling?.textContent).toBe('Body');

    // 5. Empty <li> Enter exits <ul> cleanly, and Backspace at start of <li> unwraps to <p>.
    const ul = document.createElement('ul');
    const li1 = document.createElement('li');
    li1.textContent = 'Item';
    const li2 = document.createElement('li');
    li2.appendChild(document.createElement('br'));
    ul.append(li1, li2);
    editor.appendChild(ul);
    setCaret(li2, 0);
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(ul.querySelectorAll('li')).toHaveLength(1);
    expect(ul.nextElementSibling?.tagName).toBe('P');

    setCaret(li1.firstChild as Text, 0);
    fireEvent.keyDown(editor, { key: 'Backspace' });
    expect(editor.querySelector('ul')).toBeNull();
    expect(Array.from(editor.querySelectorAll('p')).some((p) => p.textContent === 'Item')).toBe(true);

    // 6. Code block <pre><code>: Enter inserts '\n' + indent, double-Enter at end exits to <p>.
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.textContent = '  const x = 1;';
    pre.appendChild(code);
    editor.appendChild(pre);
    setCaret(code.firstChild as Text, code.textContent.length);
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(code.textContent).toBe('  const x = 1;\n  ');
    // Move to trailing '\n' edge (clear spaces) and press Enter to exit <pre>.
    code.textContent = '  const x = 1;\n';
    setCaret(code.firstChild as Text, code.textContent.length);
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(code.textContent).toBe('  const x = 1;');
    expect(pre.nextElementSibling?.tagName).toBe('P');
  });

  it('applies inline/line text color, resets to default, and switches font family & font size without losing focus', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Typography', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-typo', 80, 80, 'Color me and style me')],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-typo" />);
    const textBlock = await screen.findByTestId('canvas-block-text');

    fireEvent.mouseDown(textBlock, { button: 0, clientX: 90, clientY: 96 });
    fireEvent.mouseUp(textBlock, { button: 0, clientX: 90, clientY: 96 });
    const editor = await screen.findByTestId('canvas-block-textarea');

    // Select "Color me" (chars 0..8) and apply red via top toolbar popover without blurring editor.
    const textNode = editor.querySelector('p')!.firstChild as Text;
    const sel = window.getSelection()!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 8);
    sel.removeAllRanges();
    sel.addRange(range);

    const colorBtn = screen.getByTestId('richtext-text-color-btn');
    fireEvent.mouseDown(colorBtn);
    fireEvent.click(colorBtn);
    const redSwatch = await screen.findByTestId('richtext-text-color-red');
    fireEvent.mouseDown(redSwatch);
    fireEvent.click(redSwatch);
    expect(screen.getByTestId('canvas-block-textarea')).toBeInTheDocument();
    expect(editor.querySelector('span[data-ov-color="red"]')?.textContent).toBe('Color me');

    // Collapse caret inside red span and reset to default color.
    const redSpan = editor.querySelector('span[data-ov-color="red"]')!;
    const rReset = document.createRange();
    rReset.setStart(redSpan.firstChild!, 2);
    rReset.collapse(true);
    sel.removeAllRanges();
    sel.addRange(rReset);
    fireEvent.mouseDown(colorBtn);
    fireEvent.click(colorBtn);
    const defaultSwatch = await screen.findByTestId('richtext-text-color-default');
    fireEvent.mouseDown(defaultSwatch);
    fireEvent.click(defaultSwatch);
    expect(editor.querySelector('span[data-ov-color]')).toBeNull();

    // Collapsed caret on whole line applies purple color.
    const pText = editor.querySelector('p')!.firstChild as Text;
    const rLine = document.createRange();
    rLine.setStart(pText, 3);
    rLine.collapse(true);
    sel.removeAllRanges();
    sel.addRange(rLine);
    fireEvent.mouseDown(colorBtn);
    fireEvent.click(colorBtn);
    const purpleSwatch = await screen.findByTestId('richtext-text-color-purple');
    fireEvent.mouseDown(purpleSwatch);
    fireEvent.click(purpleSwatch);
    expect(editor.querySelector('span[data-ov-color="purple"]')?.textContent).toBe('Color me and style me');

    // Switch font family to Kai and font size to 20px via toolbar popovers.
    const fontBtn = screen.getByTestId('richtext-font-family-btn');
    fireEvent.mouseDown(fontBtn);
    fireEvent.click(fontBtn);
    const kaiItem = await screen.findByTestId('richtext-font-family-kai');
    fireEvent.mouseDown(kaiItem);
    fireEvent.click(kaiItem);

    const sizeBtn = screen.getByTestId('richtext-font-size-btn');
    fireEvent.mouseDown(sizeBtn);
    fireEvent.click(sizeBtn);
    const size20 = await screen.findByTestId('richtext-font-size-20');
    fireEvent.mouseDown(size20);
    fireEvent.click(size20);

    // Exit edit mode and confirm rendered view preserves color, fontFamily, and fontSize.
    fireEvent.blur(editor);
    const rendered = await screen.findByTestId('canvas-richtext-rendered');
    expect(rendered.style.fontSize).toBe('20px');
    expect(rendered.style.fontFamily.toLowerCase()).toContain('kaiti');
    expect(rendered.querySelector('span[data-ov-color="purple"]')?.textContent).toBe(
      'Color me and style me',
    );
  });

  it('accepts only preset or six-digit background colors from saved blocks', () => {
    const bg = (value: unknown) => parseTextPayload(JSON.stringify({ bg: value })).bg;
    for (const preset of ['default', 'yellow', 'blue', 'green', 'rose']) expect(bg(preset)).toBe(preset);
    expect(bg('#00AFcD')).toBe('#00afcd');
    for (const bad of ['#abc', '#12345678', '#12GGef', 'url(x)', ['#ff0000'], null]) expect(bg(bad)).toBe('default');
  });

  it('discards a cancelled fill preview and restores the saved color without adding undo history', async () => {
    setupTreeAndPage({
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Fill', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-fill', 80, 80, 'Fill')], edges: [],
    });
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-fill" />);
    const block = await screen.findByTestId('canvas-block-text');
    fireEvent.mouseDown(block, { button: 0, clientX: 90, clientY: 96 });
    fireEvent.mouseUp(block, { button: 0, clientX: 90, clientY: 96 });
    const editor = await screen.findByTestId('canvas-block-textarea');
    const fill = editor.parentElement!;
    fireEvent.click(screen.getByTestId('richtext-bg-rose'));
    fireEvent.click(screen.getByTestId('richtext-bg-custom'));
    const hex = screen.getByTestId('richtext-bg-hex');
    fireEvent.change(hex, { target: { value: '#FF0000' } });
    expect(fill.style.backgroundColor).toBe('rgba(255, 0, 0, 0.4)');
    const slider = screen.getByTestId('richtext-color-hue-slider');
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 120, 12));
    const down = createEvent.pointerDown(slider);
    Object.defineProperty(down, 'clientX', { value: 40 });
    fireEvent(slider, down);
    expect(fill.style.backgroundColor).toBe('rgba(0, 255, 0, 0.4)');
    fireEvent.pointerCancel(slider);
    expect(fill.style.backgroundColor).toBe('rgba(255, 0, 0, 0.4)');
    expect(hex).toHaveValue('#FF0000');
    fireEvent.change(hex, { target: { value: '#xxxxxx' } });
    expect(hex).toHaveAttribute('aria-invalid', 'true');
    fireEvent.keyDown(hex, { key: 'Enter' });
    expect(fill.style.backgroundColor).toBe('rgba(255, 0, 0, 0.4)');
    fireEvent.keyDown(editor, { key: 'Escape' });
    fireEvent.keyDown(editor, { key: 'z', ctrlKey: true });
    expect(screen.getByTestId('richtext-bg-rose')).toHaveAttribute('aria-pressed', 'true');
    expect(fill.style.backgroundColor).toBe('');
  });

  it('supports HSV/Hex conversion and custom spectrum color picking without losing editor focus', async () => {
    expect(hsvToHex(0, 1, 1)).toBe('#ff0000');
    expect(hsvToHex(120, 1, 1)).toBe('#00ff00');
    expect(hsvToHex(240, 1, 1)).toBe('#0000ff');
    const roundHsv = hexToHsv('#ff4d8d');
    expect(hsvToHex(roundHsv.h, roundHsv.s, roundHsv.v)).toBe('#ff4d8d');

    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Spectrum', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-spec', 80, 80, 'Pick custom color')],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-spectrum" />);
    const textBlock = await screen.findByTestId('canvas-block-text');

    fireEvent.mouseDown(textBlock, { button: 0, clientX: 90, clientY: 96 });
    fireEvent.mouseUp(textBlock, { button: 0, clientX: 90, clientY: 96 });
    const editor = await screen.findByTestId('canvas-block-textarea');

    const colorBtn = screen.getByTestId('richtext-text-color-btn');
    fireEvent.mouseDown(colorBtn);
    fireEvent.click(colorBtn);

    const menu = await screen.findByTestId('richtext-text-color-menu');
    expect(menu.className).toContain('w-56');

    const svPad = screen.getByTestId('richtext-color-sv-pad');
    const hueSlider = screen.getByTestId('richtext-color-hue-slider');
    vi.spyOn(svPad, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, right: 200, bottom: 100, width: 200, height: 100, x: 0, y: 0, toJSON: () => ({}),
    });
    vi.spyOn(hueSlider, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, right: 200, bottom: 12, width: 200, height: 12, x: 0, y: 0, toJSON: () => ({}),
    });

    // Pick red hue (x=0) and pure saturated color (x=200, y=0 -> #ff0000).
    // jsdom lacks a native PointerEvent constructor with clientX/clientY, so define them explicitly.
    const firePointer = (el: Element, type: 'pointerDown' | 'pointerUp', clientX: number, clientY: number) => {
      const ev = createEvent[type](el);
      Object.defineProperty(ev, 'clientX', { value: clientX });
      Object.defineProperty(ev, 'clientY', { value: clientY });
      fireEvent(el, ev);
    };
    firePointer(hueSlider, 'pointerDown', 0, 6);
    firePointer(hueSlider, 'pointerUp', 0, 6);
    firePointer(svPad, 'pointerDown', 200, 0);
    firePointer(svPad, 'pointerUp', 200, 0);

    expect(screen.getByTestId('canvas-block-textarea')).toBeInTheDocument();
    expect(screen.getByTestId('richtext-color-hex-value').textContent).toBe('#FF0000');
    const span = editor.querySelector('span[data-ov-color="#ff0000"]') as HTMLElement;
    expect(span?.textContent).toBe('Pick custom color');

    fireEvent.blur(editor);
    const rendered = await screen.findByTestId('canvas-richtext-rendered');
    const renderedSpan = rendered.querySelector('span[data-ov-color="#ff0000"]') as HTMLElement;
    expect(renderedSpan?.textContent).toBe('Pick custom color');
    expect(renderedSpan?.style.color).toBeTruthy();
  });

  it('never pushes text down a line when coloring a paragraph with trailing <br> or triple-click (p1,0)->(p2,0) selection', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'No Shift', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-noshift', 80, 80, 'Line one\nLine two')],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-noshift" />);
    const textBlock = await screen.findByTestId('canvas-block-text');

    fireEvent.mouseDown(textBlock, { button: 0, clientX: 90, clientY: 96 });
    fireEvent.mouseUp(textBlock, { button: 0, clientX: 90, clientY: 96 });
    const editor = await screen.findByTestId('canvas-block-textarea');

    // Simulate Chromium triple-click on Line one: selection ends at (Line two, 0).
    const paragraphs = Array.from(editor.querySelectorAll('p'));
    expect(paragraphs).toHaveLength(2);
    const p1 = paragraphs[0]!;
    const p2 = paragraphs[1]!;
    p1.appendChild(document.createElement('br'));

    const sel = window.getSelection()!;
    const r = document.createRange();
    r.setStart(p1, 0);
    r.setEnd(p2, 0);
    sel.removeAllRanges();
    sel.addRange(r);

    const colorBtn = screen.getByTestId('richtext-text-color-btn');
    fireEvent.mouseDown(colorBtn);
    fireEvent.click(colorBtn);
    const redSwatch = await screen.findByTestId('richtext-text-color-red');
    fireEvent.mouseDown(redSwatch);
    fireEvent.click(redSwatch);

    // Must keep exact 2 <p> elements, NO ghost empty <p>, NO <p> wrapped in <span>,
    // trailing <br> stays OUTSIDE the color span, and Line two remains untouched.
    const afterPs = Array.from(editor.querySelectorAll('p'));
    expect(afterPs).toHaveLength(2);
    expect(editor.querySelector('span p')).toBeNull();
    const redSpan = afterPs[0]!.querySelector('span[data-ov-color="red"]');
    expect(redSpan?.textContent).toBe('Line one');
    expect(redSpan?.querySelector('br')).toBeNull();
    expect(afterPs[1]!.querySelector('span[data-ov-color]')).toBeNull();
    expect(afterPs[1]!.textContent).toBe('Line two');

    // Blur and verify read mode keeps exact 2 lines (no blank extra line).
    fireEvent.blur(editor);
    const rendered = await screen.findByTestId('canvas-richtext-rendered');
    expect(rendered.querySelectorAll('p')).toHaveLength(2);
    expect(rendered.querySelector('span[data-ov-color="red"]')?.textContent).toBe('Line one');
  });

  it('hardens block conversions, highlight/code toggling, bare Line-1 triggers, and mid-line slash preservation (P2-20)', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Hardening', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-harden', 80, 80, '<span data-ov-color="blue">**Keep**</span>\nSecond')],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-p2-20" />);
    const textBlock = await screen.findByTestId('canvas-block-text');

    fireEvent.mouseDown(textBlock, { button: 0, clientX: 90, clientY: 96 });
    fireEvent.mouseUp(textBlock, { button: 0, clientX: 90, clientY: 96 });
    const editor = await screen.findByTestId('canvas-block-textarea');

    const sel = window.getSelection()!;
    const setCaret = (node: Node, offset: number) => {
      const r = document.createRange();
      r.setStart(node, offset);
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
    };

    // 1. Converting colored+bold <p> to H2 and Todo preserves color span and <strong>; Todo toggles back to <p>.
    const p1 = editor.querySelectorAll('p')[0]!;
    const p2 = editor.querySelectorAll('p')[1]!;
    setCaret(p1.querySelector('strong')!.firstChild as Text, 2);
    fireEvent.click(screen.getByTestId('richtext-fmt-heading'));
    const h2 = editor.querySelector('h2')!;
    expect(h2.querySelector('span[data-ov-color="blue"] strong')?.textContent).toBe('Keep');

    fireEvent.click(screen.getByTestId('richtext-fmt-todo'));
    const todo = editor.querySelector('[data-ov-todo="true"]')!;
    expect(todo.querySelector('span[data-ov-color="blue"] strong')?.textContent).toBe('Keep');

    // Toggle Todo OFF -> unwraps cleanly back to <p> preserving nested styles.
    fireEvent.click(screen.getByTestId('richtext-fmt-todo'));
    expect(editor.querySelector('[data-ov-todo="true"]')).toBeNull();
    expect(editor.querySelector('p span[data-ov-color="blue"] strong')?.textContent).toBe('Keep');

    // 2. Highlight on triple-click (p1,0)->(p2,0) never wraps <p> in <mark> or adds blank lines; toggle OFF keeps nested color+bold.
    const curP1 = editor.querySelectorAll('p')[0]!;
    const rTriple = document.createRange();
    rTriple.setStart(curP1, 0);
    rTriple.setEnd(p2, 0);
    sel.removeAllRanges();
    sel.addRange(rTriple);
    fireEvent.click(screen.getByTestId('richtext-fmt-highlight'));
    expect(editor.querySelectorAll('p')).toHaveLength(2);
    expect(editor.querySelector('mark p')).toBeNull();
    expect(curP1.querySelector('mark span[data-ov-color="blue"] strong')?.textContent).toBe('Keep');

    fireEvent.click(screen.getByTestId('richtext-fmt-highlight'));
    expect(curP1.querySelector('mark')).toBeNull();
    expect(curP1.querySelector('span[data-ov-color="blue"] strong')?.textContent).toBe('Keep');

    // 3. Converting one <li> in a 2-item <ul> to Todo splits list cleanly preserving sibling <li>.
    const ul = document.createElement('ul');
    const liA = document.createElement('li');
    liA.textContent = 'First item';
    const liB = document.createElement('li');
    liB.textContent = 'Second item';
    ul.append(liA, liB);
    editor.appendChild(ul);
    setCaret(liA.firstChild as Text, 2);
    fireEvent.click(screen.getByTestId('richtext-fmt-todo'));
    expect(editor.querySelector('[data-ov-todo="true"] .ov-todo-text')?.textContent).toBe('First item');
    expect(editor.querySelector('ul li')?.textContent).toBe('Second item');

    // 4. Mid-line `Keep me /` -> H1 slash menu preserves `Keep me` inside <h1>.
    const slashP = document.createElement('p');
    slashP.textContent = 'Keep me /';
    editor.appendChild(slashP);
    setCaret(slashP.firstChild as Text, 9);
    fireEvent.input(editor);
    const h1Item = await screen.findByTestId('canvas-slash-item-h1');
    fireEvent.click(h1Item);
    expect(Array.from(editor.querySelectorAll('h1')).some((el) => el.textContent === 'Keep me')).toBe(true);
    expect(screen.queryByTestId('canvas-slash-menu')).not.toBeInTheDocument();

    // 5. Bare Line-1 text node `# ` trigger replaces in-place with <h1> without leaving orphaned `# `.
    editor.replaceChildren(document.createTextNode('# '));
    setCaret(editor.firstChild as Text, 2);
    fireEvent.input(editor);
    expect(editor.querySelector('h1')).not.toBeNull();
    expect(editor.textContent).toBe('');
  });

  it('preserves leading spaces in headings, todos, and list items across blur and re-edit', async () => {
    const md = [
      '#   H1 indented',
      '##    Indented H2',
      '###  H3 indented',
      '- [ ]   Indented todo',
      '-    Indented bullet',
    ].join('\n');
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Heading Indent', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-hindent', 80, 80, md)],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-hindent" />);

    const rendered = await screen.findByTestId('canvas-richtext-rendered');
    const h1 = rendered.querySelector('h1')!;
    const h2 = rendered.querySelector('h2')!;
    const h3 = rendered.querySelector('h3')!;
    const todoSpan = rendered.querySelector('label span')!;
    const bulletText = Array.from(rendered.querySelectorAll('div span')).find((s) =>
      s.textContent?.includes('Indented bullet'),
    )!;

    expect(h1.textContent).toBe('  H1 indented');
    expect(h1.className).toContain('whitespace-pre-wrap');
    expect(h2.textContent).toBe('   Indented H2');
    expect(h2.className).toContain('whitespace-pre-wrap');
    expect(h3.textContent).toBe(' H3 indented');
    expect(h3.className).toContain('whitespace-pre-wrap');
    expect(todoSpan.textContent).toBe('  Indented todo');
    expect(todoSpan.className).toContain('whitespace-pre-wrap');
    expect(bulletText.textContent).toBe('   Indented bullet');
    expect(bulletText.className).toContain('whitespace-pre-wrap');

    // Re-enter edit mode and verify leading spaces stay intact, then blur back.
    const textBlock = screen.getByTestId('canvas-block-text');
    fireEvent.mouseDown(textBlock, { button: 0, clientX: 90, clientY: 96 });
    fireEvent.mouseUp(textBlock, { button: 0, clientX: 90, clientY: 96 });
    const editor = await screen.findByTestId('canvas-block-textarea');
    expect(editor.querySelector('h2')?.textContent).toBe('   Indented H2');
    expect(editor.querySelector('ul li')?.textContent).toBe('   Indented bullet');

    fireEvent.blur(editor);
    const renderedAfter = await screen.findByTestId('canvas-richtext-rendered');
    expect(renderedAfter.querySelector('h2')?.textContent).toBe('   Indented H2');
    expect(renderedAfter.querySelector('label span')?.textContent).toBe('  Indented todo');
  });

  it('supports per-line & multi-line horizontal alignment, vertical alignment, shortcuts, and multi-block right/middle/bottom alignment', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Align', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        makeTextBlock('b-a', 100, 100, 'Line 1\nLine 2\nLine 3', { w: 200, h: 120 }),
        makeTextBlock('b-b', 400, 200, 'Block B', { w: 120, h: 80 }),
      ],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-align-full" />);

    await screen.findAllByTestId('canvas-block-text');
    const bA = document.querySelector('[data-block-id="b-a"]') as HTMLElement;
    const bB = document.querySelector('[data-block-id="b-b"]') as HTMLElement;

    const placeCaret = (node: Node) => {
      const sel = window.getSelection()!;
      const range = document.createRange();
      range.selectNodeContents(node);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    };

    // Single line alignment must affect ONLY the active line, never the whole box.
    fireEvent.mouseDown(bA, { button: 0, clientX: 120, clientY: 120 });
    fireEvent.mouseUp(bA, { button: 0, clientX: 120, clientY: 120 });
    const editor = await screen.findByTestId('canvas-block-textarea');
    const pLines = editor.querySelectorAll('p');
    placeCaret(pLines[1]!);

    const alignBtn = screen.getByTestId('richtext-align-btn');
    fireEvent.mouseDown(alignBtn);
    fireEvent.click(alignBtn);
    const centerBtn = await screen.findByTestId('richtext-align-center');
    fireEvent.mouseDown(centerBtn);
    fireEvent.click(centerBtn);
    expect(pLines[0]!.style.textAlign).toBe('');
    expect(pLines[1]!.style.textAlign).toBe('center');
    expect(pLines[2]!.style.textAlign).toBe('');

    // Ctrl+Shift+R / Ctrl+Shift+J / Ctrl+Shift+L align ONLY the active line without blurring.
    fireEvent.keyDown(editor, { key: 'r', ctrlKey: true, shiftKey: true });
    expect(pLines[1]!.style.textAlign).toBe('right');
    expect(pLines[0]!.style.textAlign).toBe('');
    fireEvent.keyDown(editor, { key: 'j', ctrlKey: true, shiftKey: true });
    expect(pLines[1]!.style.textAlign).toBe('justify');
    fireEvent.keyDown(editor, { key: 'l', ctrlKey: true, shiftKey: true });
    expect(pLines[1]!.style.textAlign).toBe('');
    fireEvent.keyDown(editor, { key: 'e', ctrlKey: true, shiftKey: true });
    expect(pLines[1]!.style.textAlign).toBe('center');

    // Multi-line selection spanning Line 2 & Line 3 aligns ONLY those two lines.
    const sel = window.getSelection()!;
    const range = document.createRange();
    range.setStart(pLines[1]!.firstChild!, 0);
    range.setEnd(pLines[2]!.firstChild!, pLines[2]!.textContent!.length);
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    fireEvent.mouseDown(alignBtn);
    fireEvent.click(alignBtn);
    fireEvent.click(await screen.findByTestId('richtext-align-right'));
    expect(pLines[0]!.style.textAlign).toBe('');
    expect(pLines[1]!.style.textAlign).toBe('right');
    expect(pLines[2]!.style.textAlign).toBe('right');

    // Vertical alignment stays container-level.
    fireEvent.mouseDown(alignBtn);
    fireEvent.click(alignBtn);
    fireEvent.click(await screen.findByTestId('richtext-valign-middle'));
    fireEvent.blur(editor);

    const rendered = bA.querySelector('[data-testid="canvas-richtext-rendered"]') as HTMLElement;
    const renderedPs = rendered.querySelectorAll('p');
    expect(renderedPs[0]!.style.textAlign).toBe('');
    expect(renderedPs[1]!.style.textAlign).toBe('right');
    expect(renderedPs[2]!.style.textAlign).toBe('right');
    expect(rendered.className).toContain('justify-center');
    expect(bA.style.minHeight).toBe('120px');

    // Re-enter to set bottom vertical alignment and verify justify-end.
    fireEvent.mouseDown(bA, { button: 0, clientX: 120, clientY: 120 });
    fireEvent.mouseUp(bA, { button: 0, clientX: 120, clientY: 120 });
    const ed2 = await screen.findByTestId('canvas-block-textarea');
    fireEvent.mouseDown(screen.getByTestId('richtext-align-btn'));
    fireEvent.click(screen.getByTestId('richtext-align-btn'));
    fireEvent.click(await screen.findByTestId('richtext-valign-bottom'));
    fireEvent.blur(ed2);
    expect(bA.querySelector('[data-testid="canvas-richtext-rendered"]')?.className).toContain(
      'justify-end',
    );

    // Multi-block alignment bar: right, middle, bottom.
    fireEvent.keyDown(screen.getByTestId('notes-canvas-stage-root'), { key: 'a', ctrlKey: true });
    expect(await screen.findByTestId('canvas-multi-align-bar')).toBeInTheDocument();

    // Right align: maxRight = max(100+200, 400+120) = 520 -> bA.x = 320, bB.x = 400.
    fireEvent.click(screen.getByTestId('canvas-align-right-btn'));
    expect(bA.style.left).toBe('320px');
    expect(bB.style.left).toBe('400px');

    // Bottom align: maxBottom = max(100+120, 200+80) = 280 -> bA.y = 160, bB.y = 200.
    fireEvent.click(screen.getByTestId('canvas-align-bottom-btn'));
    expect(bA.style.top).toBe('160px');
    expect(bB.style.top).toBe('200px');

    // Middle align: avgCy = ((160+60) + (200+40)) / 2 = 230 -> bA.y = 170->168, bB.y = 190->192 (8px grid).
    fireEvent.click(screen.getByTestId('canvas-align-middle-btn'));
    expect(bA.style.top).toBe('168px');
    expect(bB.style.top).toBe('192px');
  });

  it('undoes alignment, font/size/bg/verticalAlign, falls back to canvas history, discards empty ephemeral spot, and keeps edit focus on toolbar undo', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Undo', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-u', 100, 100, 'First\nSecond', { w: 260, h: 120 })],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-undo-full" />);

    await screen.findByTestId('canvas-block-text');
    const stage = screen.getByTestId('notes-canvas-stage');
    const bU = document.querySelector('[data-block-id="b-u"]') as HTMLElement;

    // 0. Record a canvas-level move so fallback undo has something to revert.
    fireEvent.mouseDown(bU, { button: 0, clientX: 120, clientY: 120 });
    fireEvent.mouseMove(stage, { clientX: 200, clientY: 120 });
    fireEvent.mouseUp(stage, { clientX: 200, clientY: 120 });
    const movedLeft = bU.style.left;
    expect(movedLeft).not.toBe('100px');

    // Enter edit mode on b-u.
    fireEvent.mouseDown(bU, { button: 0, clientX: 220, clientY: 120 });
    fireEvent.mouseUp(bU, { button: 0, clientX: 220, clientY: 120 });
    const editor = await screen.findByTestId('canvas-block-textarea');

    const placeCaret = (node: Node) => {
      const sel = window.getSelection()!;
      const range = document.createRange();
      range.selectNodeContents(node);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    };

    // 1. Align line 2 center -> Ctrl+Z reverts immediately, Ctrl+Y / Ctrl+Shift+Z redoes.
    placeCaret(editor.querySelectorAll('p')[1]!);
    fireEvent.keyDown(editor, { key: 'e', code: 'KeyE', ctrlKey: true, shiftKey: true });
    expect(editor.querySelectorAll('p')[1]!.style.textAlign).toBe('center');

    fireEvent.keyDown(editor, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(editor.querySelectorAll('p')[1]!.style.textAlign).toBe('');

    fireEvent.keyDown(editor, { key: 'y', code: 'KeyY', ctrlKey: true });
    expect(editor.querySelectorAll('p')[1]!.style.textAlign).toBe('center');

    fireEvent.keyDown(editor, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(editor.querySelectorAll('p')[1]!.style.textAlign).toBe('');

    fireEvent.keyDown(editor, { key: 'Z', code: 'KeyZ', ctrlKey: true, shiftKey: true });
    expect(editor.querySelectorAll('p')[1]!.style.textAlign).toBe('center');

    // 2. Change fontSize, fontFamily, bg, verticalAlign inside edit mode and undo each step.
    fireEvent.mouseDown(screen.getByTestId('richtext-font-size-btn'));
    fireEvent.click(screen.getByTestId('richtext-font-size-btn'));
    fireEvent.click(await screen.findByTestId('richtext-font-size-20'));
    expect(editor.style.fontSize).toBe('20px');

    fireEvent.mouseDown(screen.getByTestId('richtext-font-family-btn'));
    fireEvent.click(screen.getByTestId('richtext-font-family-btn'));
    fireEvent.click(await screen.findByTestId('richtext-font-family-mono'));
    expect(editor.style.fontFamily).toContain('monospace');

    fireEvent.mouseDown(screen.getByTestId('richtext-bg-yellow'));
    fireEvent.click(screen.getByTestId('richtext-bg-yellow'));
    expect(editor.parentElement?.className).toContain('ov-hl-0-bg');

    fireEvent.mouseDown(screen.getByTestId('richtext-align-btn'));
    fireEvent.click(screen.getByTestId('richtext-align-btn'));
    fireEvent.click(await screen.findByTestId('richtext-valign-middle'));
    expect(editor.parentElement?.className).toContain('justify-center');

    // 5. Toolbar Undo button while editing reverts verticalAlign WITHOUT exiting edit mode.
    const undoBtn = screen.getByTestId('canvas-undo-btn');
    fireEvent.mouseDown(undoBtn);
    fireEvent.click(undoBtn);
    expect(screen.getByTestId('canvas-block-textarea')).toBeInTheDocument();
    expect(editor.parentElement?.className).toContain('justify-start');

    fireEvent.keyDown(editor, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(editor.parentElement?.className).toContain('bg-transparent');

    fireEvent.keyDown(editor, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(editor.style.fontFamily).not.toContain('monospace');

    fireEvent.keyDown(editor, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(editor.style.fontSize).toBe('14px');

    fireEvent.keyDown(editor, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(editor.querySelectorAll('p')[1]!.style.textAlign).toBe('');

    // 3. One more Ctrl+Z past local edit start falls directly through to canvas move undo (no wasted press).
    fireEvent.keyDown(editor, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(screen.queryByTestId('canvas-block-textarea')).toBeNull();
    expect(bU.style.left).toBe('100px');

    // Redo move, then click empty canvas (spawn ephemeral block), and Ctrl+Z discards it & undoes move.
    fireEvent.keyDown(screen.getByTestId('notes-canvas-stage-root'), { key: 'y', code: 'KeyY', ctrlKey: true });
    expect(bU.style.left).toBe(movedLeft);

    fireEvent.mouseDown(stage, { button: 0, clientX: 600, clientY: 400 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 600, clientY: 400 });
    const ephemEditor = await screen.findByTestId('canvas-block-textarea');
    expect(screen.getAllByTestId('canvas-block-text').length).toBe(2);

    fireEvent.keyDown(ephemEditor, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(screen.queryByTestId('canvas-block-textarea')).toBeNull();
    expect(screen.getAllByTestId('canvas-block-text').length).toBe(1);
    expect(bU.style.left).toBe('100px');
  });

  it('checks the whole text payload after input and restores the original bytes on undo', async () => {
    const text = 'a'.repeat(180);
    const room = MAX_CANVAS_PAYLOAD_BYTES - JSON.stringify({ text, extra: '' }).length;
    const raw = JSON.stringify({ text, extra: 'b'.repeat(room) });
    const changed = vi.fn();
    const rejected = vi.fn();
    await renderWithI18n(<RichTextBlock pageId="limit" editing payloadJson={raw}
      onChangePayload={changed} onTextTooLarge={rejected} onExitEdit={vi.fn()} />);
    const editor = screen.getByTestId('canvas-block-textarea');
    editor.querySelector('p')!.textContent = text + '中';
    fireEvent.input(editor);
    expect(rejected).toHaveBeenCalledOnce();
    expect(changed).not.toHaveBeenCalled();
    expect(editor.textContent).toBe(text);
    editor.querySelector('p')!.textContent = 'ok';
    fireEvent.input(editor);
    expect(changed).toHaveBeenCalledOnce();
    fireEvent.keyDown(editor, { key: 'z', ctrlKey: true });
    expect(changed).toHaveBeenLastCalledWith(raw);
    expect(editor.textContent).toBe(text);
  });

  it('promotes one level on empty Enter or line-start Backspace, preserving formatted siblings in order', async () => {
    const text = '1. parent\n    1. **one**\n    2. two\n    3. three\n2. end';
    await renderWithI18n(<RichTextBlock pageId="list" editing payloadJson={JSON.stringify({ text })}
      onChangePayload={vi.fn()} onExitEdit={vi.fn()} />);
    const editor = screen.getByTestId('canvas-block-textarea');
    const sel = window.getSelection()!;
    const key = (key: string) => fireEvent.keyDown(editor, { key });
    sel.collapse(editor.querySelector('ol ol strong')!.firstChild, 0);
    key('Backspace');
    expect(domToMarkdown(editor)).toBe('1. parent\n2. **one**\n    1. two\n    2. three\n3. end');
    expect(sel.anchorNode?.textContent).toBe('one');
    sel.collapse(editor.querySelector('ol ol li:last-child .ov-list-text')!.firstChild, 5);
    key('Enter');
    key('Tab');
    expect(domToMarkdown(editor)).toContain('    2. three\n        1. \n3. end');
    key('Enter');
    expect(domToMarkdown(editor)).toContain('    2. three\n    3. \n3. end');
    key('Enter');
    expect(domToMarkdown(editor)).toContain('    2. three\n3. \n4. end');
    key('Enter');
    expect(domToMarkdown(editor)).toBe('1. parent\n2. **one**\n    1. two\n    2. three\n\n1. end');
  });

  it('moves selected bullet siblings and their child together, with an intact selection and no orphan indent', async () => {
    const text = '- root\n- one\n    - **child**\n- two\n- end';
    await renderWithI18n(<RichTextBlock pageId="list" editing payloadJson={JSON.stringify({ text })}
      onChangePayload={vi.fn()} onExitEdit={vi.fn()} />);
    const editor = screen.getByTestId('canvas-block-textarea');
    const sel = window.getSelection()!;
    const rows = editor.querySelectorAll(':scope > ul > li > .ov-list-text');
    sel.collapse(rows[0]!.firstChild, 1);
    fireEvent.keyDown(editor, { key: 'Tab' });
    expect(domToMarkdown(editor)).toBe(text);
    sel.setBaseAndExtent(rows[2]!.firstChild!, 2, rows[1]!.firstChild!, 1);
    const selected = sel.toString();
    fireEvent.keyDown(editor, { key: 'Tab' });
    expect(domToMarkdown(editor)).toBe('- root\n    - one\n        - **child**\n    - two\n- end');
    expect(sel.toString()).toBe(selected);
    fireEvent.keyDown(editor, { key: 'Tab', shiftKey: true });
    expect(domToMarkdown(editor)).toBe(text);
    expect(sel.toString()).toBe(selected);
    sel.collapse(rows[1]!.firstChild, 1);
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(domToMarkdown(editor)).toBe('- root\n- o\n- ne\n    - **child**\n- two\n- end');
  });

  it('supports bullet/ordered lists, quote, divider buttons, multi-line conversion, adjacent merge, shortcuts, and slash item', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-onenote', section_id: 'sec-1', title: 'Lists', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-list', 100, 100, 'Alpha\nBeta\nGamma')],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-onenote-lists" />);

    const block = await screen.findByTestId('canvas-block-text');
    fireEvent.mouseDown(block, { button: 0, clientX: 120, clientY: 120 });
    fireEvent.mouseUp(block, { button: 0, clientX: 120, clientY: 120 });
    const editor = await screen.findByTestId('canvas-block-textarea');

    const selectAllInEditor = () => {
      const sel = window.getSelection()!;
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    };

    const bulletBtn = screen.getByTestId('richtext-fmt-bullet');
    const orderedBtn = screen.getByTestId('richtext-fmt-ordered');
    const quoteBtn = screen.getByTestId('richtext-fmt-quote');
    const dividerBtn = screen.getByTestId('richtext-fmt-divider');

    // Multi-line selection (3 <p>s) -> 1 <ol> with 3 <li>s, then toggle back to 3 <p>s.
    selectAllInEditor();
    fireEvent.mouseDown(orderedBtn);
    fireEvent.click(orderedBtn);
    expect(editor.querySelectorAll('ol').length).toBe(1);
    expect(editor.querySelectorAll('ol > li').length).toBe(3);
    expect(orderedBtn.getAttribute('aria-pressed')).toBe('true');

    selectAllInEditor();
    fireEvent.mouseDown(orderedBtn);
    fireEvent.click(orderedBtn);
    expect(editor.querySelectorAll('ol').length).toBe(0);
    expect(editor.querySelectorAll('p').length).toBe(3);

    // Consecutive Line 1 <ol> + Line 2 <ol> merge automatically into 1 <ol>.
    const setCaretInNode = (node: Node) => {
      const sel = window.getSelection()!;
      const range = document.createRange();
      range.selectNodeContents(node);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    };
    const ps = editor.querySelectorAll('p');
    setCaretInNode(ps[0]!);
    fireEvent.mouseDown(orderedBtn);
    fireEvent.click(orderedBtn);
    expect(editor.querySelectorAll('ol').length).toBe(1);

    setCaretInNode(editor.querySelectorAll('p')[0]!);
    fireEvent.mouseDown(orderedBtn);
    fireEvent.click(orderedBtn);
    expect(editor.querySelectorAll('ol').length).toBe(1);
    expect(editor.querySelectorAll('ol > li').length).toBe(2);

    // Ctrl+Shift+8 converts to bullet list, Ctrl+Shift+9 to todo, Ctrl+Shift+7 back to ordered.
    setCaretInNode(editor.querySelectorAll('p')[0]!);
    fireEvent.keyDown(editor, { key: '*', code: 'Digit8', ctrlKey: true, shiftKey: true });
    expect(editor.querySelectorAll('ul > li').length).toBe(1);
    expect(bulletBtn.getAttribute('aria-pressed')).toBe('true');

    fireEvent.keyDown(editor, { key: '(', code: 'Digit9', ctrlKey: true, shiftKey: true });
    expect(editor.querySelectorAll('[data-ov-todo="true"]').length).toBe(1);

    fireEvent.keyDown(editor, { key: '&', code: 'Digit7', ctrlKey: true, shiftKey: true });
    expect(editor.querySelectorAll('ol > li').length).toBe(3);
    expect(editor.querySelectorAll('ol').length).toBe(1);

    // Toolbar bullet, quote, and divider buttons.
    setCaretInNode(editor.querySelectorAll('ol > li')[2]!);
    fireEvent.mouseDown(bulletBtn);
    fireEvent.click(bulletBtn);
    expect(editor.querySelectorAll('ul > li').length).toBe(1);
    expect(bulletBtn.getAttribute('aria-pressed')).toBe('true');

    fireEvent.mouseDown(quoteBtn);
    fireEvent.click(quoteBtn);
    expect(editor.querySelectorAll('blockquote').length).toBe(1);
    expect(quoteBtn.getAttribute('aria-pressed')).toBe('true');

    fireEvent.mouseDown(dividerBtn);
    fireEvent.click(dividerBtn);
    expect(editor.querySelectorAll('hr').length).toBe(1);

    // Slash menu includes `ordered` item (`canvas-slash-item-ordered`).
    const trailingP = editor.querySelector('p:last-child')!;
    trailingP.textContent = '/';
    setCaretInNode(trailingP);
    fireEvent.input(editor);
    const slashOrdered = await screen.findByTestId('canvas-slash-item-ordered');
    fireEvent.mouseDown(slashOrdered);
    fireEvent.click(slashOrdered);
    expect(editor.querySelectorAll('ol').length).toBe(2);
  });

  it('guards <pre> from markdown/slash triggers, exits indented <pre> on double Enter, and handles CJK IME (Package B)', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-pkgb-code', section_id: 'sec-1', title: 'Code', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-pkgb-code', 80, 80, '```py\n\n```')],
      edges: [],
    };
    setupTreeAndPage(snap);
    const setCaret = (node: Node, offset: number) => {
      const sel = window.getSelection()!;
      const range = document.createRange();
      range.setStart(node, offset);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    };
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-pkgb-code" />);
    const rendered = await screen.findByTestId('canvas-richtext-rendered');
    fireEvent.doubleClick(rendered);
    const editor = await screen.findByTestId('canvas-block-textarea');
    const code = editor.querySelector('pre code')!;
    expect(code).not.toBeNull();

    // Typing `# ` or `/` inside `<pre>` must NOT destroy `<pre>` or open slash menu.
    code.textContent = '# ';
    setCaret(code.firstChild!, 2);
    fireEvent.input(editor);
    expect(editor.querySelector('pre')).not.toBeNull();
    expect(editor.querySelector('h1')).toBeNull();
    code.textContent = '/';
    setCaret(code.firstChild!, 1);
    fireEvent.input(editor);
    expect(screen.queryByTestId('canvas-slash-menu')).toBeNull();

    // Pressing Enter on an indented line followed by Enter exits `<pre>` cleanly.
    code.textContent = '  pass';
    setCaret(code.firstChild!, 6);
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(editor.querySelector('pre')).not.toBeNull();
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(editor.querySelector('p')).not.toBeNull();

    // CJK IME commit triggers `1、` -> ordered list; keyCode 229 is ignored in keyDown.
    const p = editor.querySelector('p')!;
    p.textContent = '1、';
    setCaret(p.firstChild!, 2);
    fireEvent.compositionStart(editor);
    fireEvent.compositionEnd(editor);
    expect(editor.querySelector('ol > li')).not.toBeNull();
    fireEvent.keyDown(editor, { key: 'Escape', keyCode: 229 });
    expect(screen.getByTestId('canvas-block-textarea')).toBeInTheDocument();
  });

  it('preserves formatting on todo split, syncs checkbox data-checked on change, and keeps edit mode on toolbar popover Escape (Package B)', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-pkgb-todo', section_id: 'sec-1', title: 'Todo', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-pkgb-todo', 80, 80, '- [ ] hello **world**')],
      edges: [],
    };
    setupTreeAndPage(snap);
    const setCaret = (node: Node, offset: number) => {
      const sel = window.getSelection()!;
      const range = document.createRange();
      range.setStart(node, offset);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    };
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-pkgb-todo" />);
    const rendered = await screen.findByTestId('canvas-richtext-rendered');
    fireEvent.doubleClick(rendered);
    const editor = await screen.findByTestId('canvas-block-textarea');

    // Toggle checkbox via click/change -> `data-checked` updates immediately to `true`.
    const cb = editor.querySelector('input[type="checkbox"]') as HTMLInputElement;
    fireEvent.click(cb);
    expect(editor.querySelector('[data-ov-todo="true"]')?.getAttribute('data-checked')).toBe('true');

    // Split todo before `**world**` -> second todo preserves `<strong>world</strong>`.
    const textNode = editor.querySelector('.ov-todo-text')?.firstChild as Text;
    setCaret(textNode, 6);
    fireEvent.keyDown(editor, { key: 'Enter' });
    const rows = editor.querySelectorAll('[data-ov-todo="true"]');
    expect(rows).toHaveLength(2);
    expect(rows[1]?.querySelector('strong')?.textContent).toBe('world');

    // Open Font dropdown and press Escape -> closes dropdown ONLY, stays in edit mode.
    const fontBtn = screen.getByTestId('richtext-font-family-btn');
    fireEvent.mouseDown(fontBtn);
    fireEvent.click(fontBtn);
    expect(await screen.findByTestId('richtext-font-family-menu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('richtext-font-family-menu')).toBeNull());
    expect(screen.getByTestId('canvas-block-textarea')).toBeInTheDocument();
  });

  it('toggles the exact checklist line after a multi-line align block in view mode (Package B)', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-pkgb-chk', section_id: 'sec-1', title: 'Checklist', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        makeTextBlock(
          'b-pkgb-chk',
          80,
          80,
          '<div data-ov-align="center">A\nB</div>\n- [ ] first\n- [ ] second',
        ),
      ],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-pkgb-chk" />);
    const boxes = await screen.findAllByRole('checkbox');
    expect(boxes).toHaveLength(2);
    fireEvent.click(boxes[1]!);
    await waitFor(() => {
      expect(boxes[0]).not.toBeChecked();
      expect(boxes[1]).toBeChecked();
    });
  });

  it('recalls empty-text copied clips for captionless images/frames (Package C)', async () => {
    const { rememberCopy, recallCopy } = await import('../components/canvas/canvasClipboard');
    const clip = {
      version: 1,
      pageId: 'pg-c',
      blocks: [
        {
          id: 'img-1',
          page_id: 'pg-c',
          block_type: 'image',
          x: 0,
          y: 0,
          w: 200,
          h: 100,
          z_index: 1,
          payload_json: JSON.stringify({ attachmentId: 'att-1', mime: 'image/png' }),
          attachment_ids: ['att-1'],
          file_id: null,
          canonical_key: null,
          source_uri: null,
          anchor_json: null,
          source_missing: false,
          fallback_text: '',
          schema_version: 2,
          updated_at: 1,
        },
      ],
      edges: [],
    };
    rememberCopy(clip, '');
    expect(recallCopy('')?.blocks[0]?.id).toBe('img-1');
    expect(recallCopy('other text')).toBeNull();
  });

  it('exits text editing when selecting an edge, ignores Space on buttons, and guards F3 (Package C)', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-pkgc-int', section_id: 'sec-1', title: 'Interactions', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        makeTextBlock('b1', 80, 80, 'Source'),
        makeTextBlock('b2', 360, 80, 'Target'),
      ],
      edges: [
        {
          id: 'e1',
          page_id: 'pg-pkgc-int',
          from_block_id: 'b1',
          from_port: 'right',
          to_block_id: 'b2',
          to_port: 'left',
          label: '',
          style_json: '{}',
          updated_at: 100,
        },
      ],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-pkgc-int" />);
    const blocks = await screen.findAllByTestId('canvas-block-text');
    const stage = screen.getByTestId('notes-canvas-stage');

    // Double-click b1 to enter inline text editing, then click edge -> exits editing.
    fireEvent.doubleClick(blocks[0]!);
    expect(await screen.findByTestId('canvas-block-textarea')).toBeInTheDocument();
    const edgePath = screen.getByTestId('canvas-edge-path');
    fireEvent.click(edgePath);
    await waitFor(() => {
      expect(screen.queryByTestId('canvas-block-textarea')).toBeNull();
    });

    // Clicking empty stage while the edge is selected deselects cleanly WITHOUT spawning a new text box.
    fireEvent.mouseDown(stage, { button: 0, clientX: 600, clientY: 400 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 600, clientY: 400 });
    expect(screen.queryByTestId('canvas-block-textarea')).toBeNull();
    expect(screen.getAllByTestId('canvas-block-text')).toHaveLength(2);

    // Subsequent click on empty stage spawns the ephemeral typing spot.
    fireEvent.mouseDown(stage, { button: 0, clientX: 600, clientY: 400 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 600, clientY: 400 });
    const ephem = await screen.findByTestId('canvas-block-textarea');
    fireEvent.keyDown(ephem, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('canvas-block-textarea')).toBeNull();
    });

    // Space on a button must NOT stick the canvas in pan cursor mode.
    const btn = screen.getByTestId('canvas-add-table-btn');
    fireEvent.keyDown(btn, { code: 'Space', key: ' ' });
    expect(stage.className).not.toContain('cursor-grab');

    // Shape mode shows crosshair cursor.
    fireEvent.click(screen.getByTestId('canvas-shape-rect-btn'));
    expect(stage.className).toContain('cursor-crosshair');

    // F3 when find bar is closed does not open find bar or error.
    fireEvent.keyDown(window, { key: 'F3' });
    expect(screen.queryByTestId('canvas-search-bar')).toBeNull();
  });

  it('prevents placeholder and empty box overlap when clicking beside an existing paragraph', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-clearance', section_id: 'sec-1', title: 'Clearance', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        makeTextBlock('b-existing', 300, 120, 'Existing paragraph on the right', { w: 460, h: 100 }),
        {
          id: 'fr-open',
          page_id: 'pg-clearance',
          block_type: 'frame',
          x: 800,
          y: 40,
          w: 600,
          h: 400,
          z_index: 0,
          payload_json: JSON.stringify({ title: 'Open Frame', color: 'default' }),
          attachment_ids: [],
          source_uri: null,
          anchor_json: null,
          source_missing: false,
          fallback_text: null,
          schema_version: 1,
          updated_at: 100,
        },
      ],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-clearance" />);
    const stage = await screen.findByTestId('notes-canvas-stage');

    // 1. Moderate room to the left of b-existing (x=300): click wx=60, wy=140 -> x=50.
    // Fits within 300 - 50 - 12 = 238px and suppresses data-placeholder while keeping aria-label.
    fireEvent.mouseDown(stage, { button: 0, clientX: 60, clientY: 140 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 60, clientY: 140 });
    const edModerate = await screen.findByTestId('canvas-block-textarea');
    const modBlock = edModerate.closest('[data-testid="canvas-block-text"]') as HTMLElement;
    expect(modBlock.style.width).toBe('238px');
    expect(edModerate.hasAttribute('data-placeholder')).toBe(false);
    expect(edModerate.getAttribute('aria-label')).toBeTruthy();

    fireEvent.keyDown(edModerate, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('canvas-block-textarea')).toBeNull();
    });

    // 2. Very close to the left of b-existing (x=300): click wx=265, wy=140 -> x=255.
    // Narrow slit (< 96px) pushes the new box cleanly below b-existing instead of overlapping it.
    fireEvent.mouseDown(stage, { button: 0, clientX: 265, clientY: 140 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 265, clientY: 140 });
    const edTight = await screen.findByTestId('canvas-block-textarea');
    const tightBlock = edTight.closest('[data-testid="canvas-block-text"]') as HTMLElement;
    expect(parseFloat(tightBlock.style.top)).toBeGreaterThanOrEqual(232);
    expect(tightBlock.style.width).toBe('460px');

    edTight.textContent = 'Typed note';
    fireEvent.input(edTight);
    await waitFor(() => {
      expect(tightBlock.style.width).toBe('460px');
      expect(parseFloat(tightBlock.style.top)).toBeGreaterThanOrEqual(232);
    });
    fireEvent.keyDown(edTight, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('canvas-block-textarea')).toBeNull();
    });
    // Deselect the promoted block before spawning the next ephemeral typing spot.
    fireEvent.keyDown(screen.getByTestId('notes-canvas-stage-root'), { key: 'Escape' });

    // 3. Slightly above b-existing where vertical bands overlap (y=105-8=97, h=36 -> y2=137 > 116).
    // Pushed below existing solid blocks instead of overlapping b-existing.
    fireEvent.mouseDown(stage, { button: 0, clientX: 350, clientY: 105 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 350, clientY: 105 });
    const edAbove = await screen.findByTestId('canvas-block-textarea');
    const aboveBlock = edAbove.closest('[data-testid="canvas-block-text"]') as HTMLElement;
    expect(parseFloat(aboveBlock.style.top)).toBeGreaterThanOrEqual(232);
    fireEvent.keyDown(edAbove, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('canvas-block-textarea')).toBeNull();
    });

    // 4. Inside an open frame: single-click does NOT spawn a text box (Scheme B).
    fireEvent.mouseDown(stage, { button: 0, clientX: 850, clientY: 140 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 850, clientY: 140 });
    expect(screen.queryByTestId('canvas-block-textarea')).toBeNull();

    // Double-clicking inside the frame spawns a text box constrained within the frame bounds.
    fireEvent.doubleClick(stage, { clientX: 850, clientY: 140 });
    const edOpen1 = await screen.findByTestId('canvas-block-textarea');
    const openBlock1 = edOpen1.closest('[data-testid="canvas-block-text"]') as HTMLElement;
    const x1 = parseFloat(openBlock1.style.left);
    const y1 = parseFloat(openBlock1.style.top);
    const w1 = parseFloat(openBlock1.style.width);
    expect(x1).toBeGreaterThanOrEqual(816);
    expect(x1 + w1).toBeLessThanOrEqual(1384);
    expect(edOpen1.getAttribute('data-placeholder')).toBeTruthy();
    edOpen1.textContent = 'First inside frame';
    fireEvent.input(edOpen1);
    fireEvent.keyDown(edOpen1, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('canvas-block-textarea')).toBeNull();
    });

    // Double-clicking at a nearby spot inside the same frame places the second box without overlap.
    fireEvent.doubleClick(stage, { clientX: 860, clientY: 150 });
    const edOpen2 = await screen.findByTestId('canvas-block-textarea');
    const openBlock2 = edOpen2.closest('[data-testid="canvas-block-text"]') as HTMLElement;
    const x2 = parseFloat(openBlock2.style.left);
    const y2 = parseFloat(openBlock2.style.top);
    const w2 = parseFloat(openBlock2.style.width);
    expect(x2).toBeGreaterThanOrEqual(816);
    expect(x2 + w2).toBeLessThanOrEqual(1384);
    expect(y2).toBeGreaterThanOrEqual(y1 + 44);
    expect(y2).toBeLessThanOrEqual(440);
  });

  it('always spawns an input box on blank canvas click across consecutive, editing, jitter, and offscreen-selection cases', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-spawn-reliable', section_id: 'sec-1', title: 'Reliable Spawn', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        makeTextBlock('b-visible', 80, 80, 'Existing note', { w: 220, h: 60 }),
        makeTextBlock('b-offscreen', 4000, 4000, 'Far offscreen note', { w: 220, h: 60 }),
      ],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-spawn-reliable" />);
    const stage = await screen.findByTestId('notes-canvas-stage');

    // 1. Consecutive clicks on empty spots immediately move the ephemeral typing spot.
    fireEvent.mouseDown(stage, { button: 0, clientX: 500, clientY: 200 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 500, clientY: 200 });
    const first = await screen.findByTestId('canvas-block-textarea');
    const firstBlock = first.closest('[data-testid="canvas-block-text"]') as HTMLElement;
    expect(firstBlock.style.left).toBe('490px');

    fireEvent.mouseDown(stage, { button: 0, clientX: 640, clientY: 320 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 640, clientY: 320 });
    const second = await screen.findByTestId('canvas-block-textarea');
    const secondBlock = second.closest('[data-testid="canvas-block-text"]') as HTMLElement;
    expect(secondBlock.style.left).toBe('630px');
    expect(secondBlock.style.top).toBe('312px');

    // 2. Clicking blank canvas while editing a non-empty text block exits it and spawns immediately.
    const visibleBlock = screen
      .getAllByTestId('canvas-block-text')
      .find((el) => el.getAttribute('data-block-id') === 'b-visible')!;
    fireEvent.doubleClick(visibleBlock);
    expect(await screen.findByTestId('canvas-block-textarea')).toBeInTheDocument();

    fireEvent.mouseDown(stage, { button: 0, clientX: 520, clientY: 360 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 520, clientY: 360 });
    const spawnedAfterEdit = await screen.findByTestId('canvas-block-textarea');
    const spawnedBlock = spawnedAfterEdit.closest('[data-testid="canvas-block-text"]') as HTMLElement;
    expect(spawnedBlock.getAttribute('data-block-id')).not.toBe('b-visible');
    expect(spawnedBlock.style.left).toBe('510px');

    // 3. Pointer jitter of 7px (< 8px marquee threshold) still spawns an input box.
    fireEvent.mouseDown(stage, { button: 0, clientX: 400, clientY: 420 });
    fireEvent.mouseMove(stage, { clientX: 407, clientY: 420 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 407, clientY: 420 });
    const jittered = await screen.findByTestId('canvas-block-textarea');
    const jitteredBlock = jittered.closest('[data-testid="canvas-block-text"]') as HTMLElement;
    expect(jitteredBlock.style.left).toBe('397px');

    // 4a. Selecting a visible non-editing block then clicking blank canvas deselects without spawning.
    fireEvent.mouseDown(visibleBlock, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 108, clientY: 100 });
    fireEvent.mouseUp(window, { clientX: 108, clientY: 100 });
    expect(screen.queryByTestId('canvas-block-textarea')).toBeNull();

    fireEvent.mouseDown(stage, { button: 0, clientX: 560, clientY: 260 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 560, clientY: 260 });
    expect(screen.queryByTestId('canvas-block-textarea')).toBeNull();

    // 4b. Clicking blank canvas while a selected block is panned completely off-screen spawns immediately.
    fireEvent.mouseDown(visibleBlock, { button: 0, clientX: 108, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 116, clientY: 100 });
    fireEvent.mouseUp(window, { clientX: 116, clientY: 100 });
    expect(screen.queryByTestId('canvas-block-textarea')).toBeNull();
    // Pan viewport far right/down so b-visible leaves the visible viewport.
    fireEvent.wheel(stage, { deltaX: 2500, deltaY: 2500 });
    fireEvent.mouseDown(stage, { button: 0, clientX: 300, clientY: 300 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 300, clientY: 300 });
    expect(await screen.findByTestId('canvas-block-textarea')).toBeInTheDocument();
  });

  it('only captures clicks on the visible image box, not transparent letterbox margins', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-img-hit', section_id: 'sec-1', title: 'Image Hit Box', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        {
          id: 'img-portrait',
          page_id: 'pg-img-hit',
          block_type: 'image',
          x: 120,
          y: 120,
          w: 360,
          h: 240,
          z_index: 1,
          payload_json: JSON.stringify({
            attachmentId: 'att-portrait',
            mime: 'image/png',
            caption: '',
            rotation: 0,
            naturalWidth: 200,
            naturalHeight: 400,
          }),
          attachment_ids: ['att-portrait'],
          file_id: null,
          canonical_key: null,
          source_uri: null,
          anchor_json: null,
          source_missing: false,
          fallback_text: null,
          schema_version: 1,
          updated_at: 100,
        },
      ],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-img-hit" />);
    const imgBlock = await screen.findByTestId('canvas-block-image');
    const hitBox = screen.getByTestId('canvas-image-hit-box');

    // Outer container passes through transparent margins and disables native image selection.
    expect(imgBlock.className).toContain('pointer-events-none');
    expect(imgBlock.className).toContain('select-none');
    expect(screen.queryByTestId('canvas-block-resize')).toBeNull();

    // Inner hit box tightly tracks the displayed portrait aspect ratio (0.5) and captures clicks.
    expect(hitBox.className).toContain('pointer-events-auto');
    expect(hitBox.style.width).toBe('min(100cqw, 50cqh)');
    expect(hitBox.style.height).toBe('min(100cqh, 200cqw)');

    // Clicking the visible image hit box selects it and reveals interactive resize + caption controls.
    fireEvent.mouseDown(hitBox, { button: 0, clientX: 300, clientY: 240 });
    fireEvent.mouseUp(hitBox, { button: 0, clientX: 300, clientY: 240 });
    expect(await screen.findByTestId('canvas-block-resize')).toBeInTheDocument();
    expect(screen.getByTestId('canvas-image-caption-input').className).toContain('pointer-events-auto');
  });

  it('prevents stage scrolling, uses physical left-1/2 centering for RTL, cancels drags on Escape, and discards empty links', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-audit-fix', section_id: 'sec-1', title: 'AuditFixes', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [makeTextBlock('b-drag', 100, 100, 'Drag me')],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-audit-fix" />);
    const stage = await screen.findByTestId('notes-canvas-stage');
    const stageRoot = screen.getByTestId('notes-canvas-stage-root');
    const dock = screen.getByTestId('canvas-floating-dock');

    // Stage and root use overflow-clip so browser focus/caret never scrolls floating HUDs upward.
    expect(stage.className).toContain('overflow-clip');
    expect(stageRoot.className).toContain('overflow-clip');
    // Dock uses physical left-1/2 with -translate-x-1/2 so RTL centering stays accurate.
    expect(dock.className).toContain('left-1/2');
    expect(dock.className).not.toContain('start-1/2');

    // Escape mid-move restores the original position and discards the uncommitted snapshot.
    const textBlock = screen.getByTestId('canvas-block-text');
    expect(textBlock.style.left).toBe('100px');
    fireEvent.mouseDown(textBlock, { button: 0, clientX: 120, clientY: 112 });
    fireEvent.mouseMove(stage, { clientX: 220, clientY: 192 });
    expect(textBlock.style.left).not.toBe('100px');
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.mouseUp(window, { clientX: 220, clientY: 192 });
    expect(textBlock.style.left).toBe('100px');
    expect(textBlock.style.top).toBe('100px');

    // Empty link card created from dock is discarded on Escape without leaving an empty block.
    fireEvent.click(screen.getByTestId('canvas-add-link-btn'));
    const urlInput = await screen.findByTestId('canvas-link-url-input');
    expect(screen.getByTestId('canvas-block-link')).toBeInTheDocument();
    fireEvent.keyDown(urlInput, { key: 'Escape' });
    expect(screen.queryByTestId('canvas-block-link')).toBeNull();
  });

  it('avoids overlapping text boxes from toolbar add button on blank canvas and inside a selected frame', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-toolbar-nonoverlap', section_id: 'sec-1', title: 'ToolbarNoOverlap', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        {
          id: 'fr-tight',
          page_id: 'pg-toolbar-nonoverlap',
          block_type: 'frame',
          x: 40,
          y: 40,
          w: 320,
          h: 120,
          z_index: 0,
          payload_json: JSON.stringify({ title: 'Tight Frame', color: 'default' }),
          attachment_ids: [],
          source_uri: null,
          anchor_json: null,
          source_missing: false,
          fallback_text: null,
          schema_version: 1,
          updated_at: 100,
        },
      ],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-toolbar-nonoverlap" />);
    const addTextBtn = await screen.findByTestId('canvas-add-text-btn');

    // 1. Two consecutive toolbar inserts on the canvas do not overlap.
    fireEvent.click(addTextBtn);
    const ed1 = await screen.findByTestId('canvas-block-textarea');
    ed1.textContent = 'Canvas one';
    fireEvent.input(ed1);
    fireEvent.keyDown(ed1, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('canvas-block-textarea')).toBeNull());

    fireEvent.click(addTextBtn);
    const ed2 = await screen.findByTestId('canvas-block-textarea');
    ed2.textContent = 'Canvas two';
    fireEvent.input(ed2);
    fireEvent.keyDown(ed2, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('canvas-block-textarea')).toBeNull());

    const canvasBlocks = screen.getAllByTestId('canvas-block-text');
    expect(canvasBlocks).toHaveLength(2);
    const cy1 = parseFloat(canvasBlocks[0]!.style.top);
    const cy2 = parseFloat(canvasBlocks[1]!.style.top);
    expect(cy2).toBeGreaterThanOrEqual(cy1 + 44);

    // 2. Selecting a frame and clicking add text twice keeps both inside without overlap and auto-expands the frame.
    const frameTitle = screen.getByTestId('canvas-frame-title').parentElement!;
    fireEvent.mouseDown(frameTitle, { button: 0, clientX: 60, clientY: 28 });
    fireEvent.mouseUp(window, { clientX: 60, clientY: 28 });
    fireEvent.click(addTextBtn);
    const fe1 = await screen.findByTestId('canvas-block-textarea');
    fe1.textContent = 'Frame one';
    fireEvent.input(fe1);
    fireEvent.keyDown(fe1, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('canvas-block-textarea')).toBeNull());

    fireEvent.mouseDown(frameTitle, { button: 0, clientX: 60, clientY: 28 });
    fireEvent.mouseUp(window, { clientX: 60, clientY: 28 });
    fireEvent.click(addTextBtn);
    const fe2 = await screen.findByTestId('canvas-block-textarea');
    fe2.textContent = 'Frame two';
    fireEvent.input(fe2);
    fireEvent.keyDown(fe2, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('canvas-block-textarea')).toBeNull());

    const frameEl = screen.getByTestId('canvas-block-frame');
    const frameH = parseFloat(frameEl.style.height);
    const allTexts = screen.getAllByTestId('canvas-block-text');
    const inFrame = allTexts.filter((el) => parseFloat(el.style.left) >= 40 && parseFloat(el.style.left) < 360);
    expect(inFrame).toHaveLength(2);
    const fy1 = parseFloat(inFrame[0]!.style.top);
    const fy2 = parseFloat(inFrame[1]!.style.top);
    const fw1 = parseFloat(inFrame[0]!.style.width);
    const fw2 = parseFloat(inFrame[1]!.style.width);
    expect(fy1).toBeGreaterThanOrEqual(56);
    expect(fy2).toBeGreaterThanOrEqual(fy1 + 44);
    expect(parseFloat(inFrame[0]!.style.left) + fw1).toBeLessThanOrEqual(344);
    expect(parseFloat(inFrame[1]!.style.left) + fw2).toBeLessThanOrEqual(344);
    expect(frameH).toBeGreaterThanOrEqual(fy2 + 44 + 16 - 40);
  });

  it('pushBlocksDownOnGrowth cascades lower blocks, respects locks/disjoint columns, and expands nested frames', () => {
    const makeFrame = (
      id: string,
      x: number,
      y: number,
      w: number,
      h: number,
      locked = false,
    ): CanvasBlockDto => ({
      id,
      page_id: 'pg-reflow',
      block_type: 'frame',
      x,
      y,
      w,
      h,
      z_index: 0,
      payload_json: JSON.stringify({ title: id, color: 'default', ...(locked ? { locked: true } : {}) }),
      attachment_ids: [],
      file_id: null,
      canonical_key: null,
      source_uri: null,
      anchor_json: null,
      source_missing: false,
      fallback_text: null,
      schema_version: 1,
      updated_at: 100,
    });
    const makeBlock = (
      id: string,
      x: number,
      y: number,
      w: number,
      h: number,
      locked = false,
    ): CanvasBlockDto => ({
      ...makeTextBlock(id, x, y, id, { w, h }),
      payload_json: JSON.stringify({ text: id, ...(locked ? { locked: true } : {}) }),
    });

    const outer = makeFrame('fr-outer', 0, 0, 800, 300);
    const inner = makeFrame('fr-inner', 20, 20, 500, 220);
    const lockedFrame = makeFrame('fr-locked', 20, 20, 500, 220, true);
    const above = makeBlock('above', 40, 30, 300, 40);
    const grown = makeBlock('grown', 40, 96, 300, 140);
    const mid = makeBlock('mid', 40, 152, 300, 48);
    const bottom = makeBlock('bottom', 40, 212, 300, 48);
    const side = makeBlock('side', 400, 152, 100, 48);
    const lockedMid = makeBlock('locked-mid', 40, 152, 300, 48, true);

    // 1. Direct + transitive cascade, preserving column isolation and ignoring blocks above.
    const r1 = pushBlocksDownOnGrowth('grown', [outer, inner, above, grown, mid, bottom, side]);
    expect(r1.movedYs.has('above')).toBe(false);
    expect(r1.movedYs.has('side')).toBe(false);
    expect(r1.movedYs.get('mid')).toBe(248); // ceil((96+140+12)/8)*8 = 248
    expect(r1.movedYs.get('bottom')).toBe(312); // ceil((248+48+12)/8)*8 = 312
    // Inner expands to bottom(312+48)+16 - 20 = 356 -> ceil/8*8 = 360
    expect(r1.expandedFrameHeights.get('fr-inner')).toBe(360);
    // Outer expands to inner(20+360)+16 - 0 = 396 -> ceil/8*8 = 400
    expect(r1.expandedFrameHeights.get('fr-outer')).toBe(400);

    // 2. Locked blocks are never moved, and cascaded unlocked blocks clear locked obstacles.
    const r2 = pushBlocksDownOnGrowth('grown', [lockedFrame, grown, lockedMid, bottom]);
    expect(r2.movedYs.has('locked-mid')).toBe(false);
    expect(r2.movedYs.get('bottom')).toBe(248);
    expect(r2.expandedFrameHeights.has('fr-locked')).toBe(false);
  });

  it('reflows lower text blocks and expands frame when editing upper block grows vertically, and does not push on initial hydration', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-growth-reflow', section_id: 'sec-1', title: 'GrowthReflow', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        {
          id: 'fr-1',
          page_id: 'pg-growth-reflow',
          block_type: 'frame',
          x: 40,
          y: 40,
          w: 560,
          h: 220,
          z_index: 0,
          payload_json: JSON.stringify({ title: 'Note Frame', color: 'default' }),
          attachment_ids: [],
          file_id: null,
          canonical_key: null,
          source_uri: null,
          anchor_json: null,
          source_missing: false,
          fallback_text: null,
          schema_version: 1,
          updated_at: 100,
        },
        makeTextBlock('b-upper', 64, 96, 'Upper', { w: 460, h: 44 }),
        makeTextBlock('b-lower', 64, 152, '士大夫', { w: 460, h: 44 }),
      ],
      edges: [],
    };
    setupTreeAndPage(snap);
    const origOffset = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    const origScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    let mockedUpperH = 128;
    const isTargetUpper = (el: HTMLElement) =>
      el.getAttribute('data-testid') === 'canvas-block-textarea' &&
      el.closest('[data-block-id="b-upper"]') !== null;
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (isTargetUpper(this)) return mockedUpperH;
        return origOffset?.get ? origOffset.get.call(this) : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (isTargetUpper(this)) return mockedUpperH;
        return origScroll?.get ? origScroll.get.call(this) : 0;
      },
    });

    try {
      await renderWithI18n(<NotesCanvasWorkspace viewId="v-growth-reflow" />);
      const upperEl = (await screen.findAllByTestId('canvas-block-text')).find(
        (el) => el.getAttribute('data-block-id') === 'b-upper',
      )!;
      const lowerEl = screen
        .getAllByTestId('canvas-block-text')
        .find((el) => el.getAttribute('data-block-id') === 'b-lower')!;
      const frameEl = screen.getByTestId('canvas-block-frame');

      // Initial mount must not push historical blocks.
      expect(lowerEl.style.top).toBe('152px');
      expect(frameEl.style.height).toBe('220px');

      // Double-click upper block and simulate multi-line wrapped Chinese input.
      fireEvent.doubleClick(upperEl);
      const editor = await screen.findByTestId('canvas-block-textarea');
      editor.textContent =
        '所发生的士大夫士大夫士大夫士大夫士大夫发范德萨发生的士大夫深度发到第三方大师傅似的手动阀手动阀';
      fireEvent.input(editor);

      await waitFor(() => {
        expect(parseFloat(lowerEl.style.top)).toBeGreaterThanOrEqual(240);
      });
      expect(parseFloat(frameEl.style.height)).toBeGreaterThanOrEqual(
        parseFloat(lowerEl.style.top) + 44 + 16 - 40,
      );

      // Single Undo restores upper text, lower position, and frame height.
      mockedUpperH = 44;
      fireEvent.keyDown(editor, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('canvas-block-textarea')).toBeNull());
      fireEvent.keyDown(screen.getByTestId('notes-canvas-stage-root'), { key: 'z', ctrlKey: true });

      await waitFor(() => {
        expect(lowerEl.style.top).toBe('152px');
        expect(frameEl.style.height).toBe('220px');
      });
    } finally {
      if (origOffset) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffset);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight;
      if (origScroll) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScroll);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollHeight;
    }
  });

  it('provides external drag handles on newly created editing blocks, guards locked blocks, and disables text selection at rest', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-drag-handles', section_id: 'sec-1', title: 'DragHandles', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        makeTextBlock('b-rest', 80, 80, 'Resting text'),
        {
          ...makeTextBlock('b-locked', 80, 180, 'Locked text'),
          payload_json: JSON.stringify({ text: 'Locked text', locked: true }),
        },
      ],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-drag-handles" />);
    const stage = await screen.findByTestId('notes-canvas-stage');

    // Non-editing unlocked text has cursor-grab and select-none; locked block has no drag handle.
    const restBlock = screen
      .getAllByTestId('canvas-block-text')
      .find((el) => el.getAttribute('data-block-id') === 'b-rest')!;
    const lockedBlock = screen
      .getAllByTestId('canvas-block-text')
      .find((el) => el.getAttribute('data-block-id') === 'b-locked')!;
    expect(restBlock.className).toContain('cursor-grab');
    expect(restBlock.querySelector('[data-testid="canvas-richtext-rendered"]')?.className).toContain('select-none');
    // The handle exists only while it can be used.
    const grip = (el: HTMLElement) => el.querySelector('[data-testid="canvas-block-drag-handle"]');
    expect(grip(restBlock)).toBeNull();
    fireEvent.mouseEnter(restBlock);
    expect(grip(restBlock)).not.toBeNull();
    fireEvent.mouseLeave(restBlock);
    expect(grip(restBlock)).toBeNull();
    fireEvent.mouseEnter(lockedBlock);
    expect(grip(lockedBlock)).toBeNull();

    // 1. Newly spawned empty text box immediately shows drag handle and moves without discarding.
    fireEvent.mouseDown(stage, { button: 0, clientX: 500, clientY: 200 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 500, clientY: 200 });
    const emptyEd = await screen.findByTestId('canvas-block-textarea');
    const emptyBlock = emptyEd.closest('[data-testid="canvas-block-text"]') as HTMLElement;
    const emptyHandle = emptyBlock.querySelector('[data-testid="canvas-block-drag-handle"]') as HTMLElement;
    expect(emptyHandle).not.toBeNull();
    const startX = parseFloat(emptyBlock.style.left);
    fireEvent.mouseDown(emptyHandle, { button: 0, clientX: 510, clientY: 185 });
    fireEvent.mouseMove(window, { clientX: 590, clientY: 225 });
    fireEvent.mouseUp(window, { clientX: 590, clientY: 225 });
    expect(parseFloat(emptyBlock.style.left)).toBeGreaterThan(startX);
    expect(screen.getByTestId('canvas-block-textarea')).toBeInTheDocument();

    // 2. Newly created table shows drag handle while editing and drags immediately.
    fireEvent.click(screen.getByTestId('canvas-add-table-btn'));
    const tableBlock = await screen.findByTestId('canvas-block-table');
    const tableHandle = tableBlock.querySelector('[data-testid="canvas-block-drag-handle"]') as HTMLElement;
    expect(tableHandle).not.toBeNull();
    const tStartX = parseFloat(tableBlock.style.left);
    fireEvent.mouseDown(tableHandle, { button: 0, clientX: 200, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 280, clientY: 140 });
    fireEvent.mouseUp(window, { clientX: 280, clientY: 140 });
    expect(parseFloat(tableBlock.style.left)).toBeGreaterThan(tStartX);

    // 3. Newly created link card shows drag handle while editing and drags immediately.
    fireEvent.click(screen.getByTestId('canvas-add-link-btn'));
    const linkBlock = await screen.findByTestId('canvas-block-link');
    const linkHandle = linkBlock.querySelector('[data-testid="canvas-block-drag-handle"]') as HTMLElement;
    expect(linkHandle).not.toBeNull();
    const lStartX = parseFloat(linkBlock.style.left);
    fireEvent.mouseDown(linkHandle, { button: 0, clientX: 200, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 264, clientY: 132 });
    fireEvent.mouseUp(window, { clientX: 264, clientY: 132 });
    expect(parseFloat(linkBlock.style.left)).toBeGreaterThan(lStartX);

    // 4. Newly created frame shows drag handle while editing title and drags immediately.
    fireEvent.click(screen.getByTestId('canvas-add-frame-btn'));
    const frameBlock = await screen.findByTestId('canvas-block-frame');
    const frameHandle = frameBlock.querySelector('[data-testid="canvas-frame-drag-handle"]') as HTMLElement;
    expect(frameHandle).not.toBeNull();
    expect(screen.getByTestId('canvas-frame-title-input')).toBeInTheDocument();
    const fStartX = parseFloat(frameBlock.style.left);
    fireEvent.mouseDown(frameHandle, { button: 0, clientX: 200, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 280, clientY: 140 });
    fireEvent.mouseUp(window, { clientX: 280, clientY: 140 });
    expect(parseFloat(frameBlock.style.left)).toBeGreaterThan(fStartX);
  });

  it('discards empty double-clicked text box inside a frame and restores frame height when moving elsewhere or pressing Escape', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-ephem-frame', section_id: 'sec-1', title: 'EphemFrame', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        {
          id: 'fr-ephem',
          page_id: 'pg-ephem-frame',
          block_type: 'frame',
          x: 40,
          y: 40,
          w: 500,
          h: 120,
          z_index: 0,
          payload_json: JSON.stringify({ title: 'Frame', color: 'default' }),
          attachment_ids: [],
          file_id: null,
          canonical_key: null,
          source_uri: null,
          anchor_json: null,
          source_missing: false,
          fallback_text: null,
          schema_version: 1,
          updated_at: 100,
        },
      ],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-ephem-frame" />);
    const stage = await screen.findByTestId('notes-canvas-stage');
    const frameEl = screen.getByTestId('canvas-block-frame');
    expect(frameEl.style.height).toBe('120px');

    // 1. Double-click near bottom of frame (causes temporary frame expansion), leave without typing via Escape.
    fireEvent.doubleClick(stage, { clientX: 80, clientY: 140 });
    const ed1 = await screen.findByTestId('canvas-block-textarea');
    expect(screen.getAllByTestId('canvas-block-text')).toHaveLength(1);
    expect(parseFloat(frameEl.style.height)).toBeGreaterThan(120);
    fireEvent.keyDown(ed1, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('canvas-block-text')).toBeNull();
    });
    expect(frameEl.style.height).toBe('120px');

    // 2. Double-click inside frame without typing, then click blank canvas elsewhere -> discards previous empty box.
    fireEvent.doubleClick(stage, { clientX: 80, clientY: 140 });
    await screen.findByTestId('canvas-block-textarea');
    expect(screen.getAllByTestId('canvas-block-text')).toHaveLength(1);
    fireEvent.mouseDown(stage, { button: 0, clientX: 700, clientY: 200 });
    fireEvent.mouseUp(stage, { button: 0, clientX: 700, clientY: 200 });
    await waitFor(() => {
      expect(screen.getAllByTestId('canvas-block-text')).toHaveLength(1);
    });
    expect(frameEl.style.height).toBe('120px');
    expect(parseFloat(screen.getByTestId('canvas-block-text').style.left)).toBeGreaterThan(600);

    // 3. Double-click inside frame, type real text -> promotes it, and one Ctrl+Z removes it AND restores frame height.
    fireEvent.doubleClick(stage, { clientX: 80, clientY: 140 });
    const ed3 = await screen.findByTestId('canvas-block-textarea');
    ed3.textContent = 'Kept note';
    fireEvent.input(ed3);
    const expandedH = parseFloat(frameEl.style.height);
    expect(expandedH).toBeGreaterThan(120);
    fireEvent.keyDown(ed3, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('canvas-block-textarea')).toBeNull());
    expect(screen.getAllByTestId('canvas-block-text')).toHaveLength(1);
    fireEvent.keyDown(screen.getByTestId('notes-canvas-stage-root'), { key: 'z', ctrlKey: true });
    await waitFor(() => {
      expect(screen.queryByTestId('canvas-block-text')).toBeNull();
    });
    expect(frameEl.style.height).toBe('120px');
  });

  it('handles inline code insertion, clean exit, substring split, multi-line promotion to code block, and safe pre toggling (P2-60)', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-code', section_id: 'sec-1', title: 'CodeUX', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        makeTextBlock('b-empty', 60, 60, '', { w: 360, h: 60 }),
        makeTextBlock('b-multi', 60, 160, 'const a = 1;\nconst b = 2;', { w: 360, h: 80 }),
        makeTextBlock('b-rendered', 60, 280, 'Use `foo` here\n\n```js\nlet x = 1;\n```', { w: 360, h: 120 }),
      ],
      edges: [],
    };
    setupTreeAndPage(snap);
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-code" />);
    await screen.findByTestId('notes-canvas-stage');

    // 4. Rendered read mode uses unified .ov-inline-code and .ov-note-codeblock classes.
    const renderedBlock = screen
      .getAllByTestId('canvas-block-text')
      .find((el) => el.getAttribute('data-block-id') === 'b-rendered')!;
    expect(renderedBlock.querySelector('code.ov-inline-code')?.textContent).toBe('foo');
    expect(renderedBlock.querySelector('pre.ov-note-codeblock code')?.textContent).toContain('let x = 1;');

    // 1. Empty line inline code: insert active <code>, type without leaking \u200b, exit at end without deleting.
    const emptyBlock = screen
      .getAllByTestId('canvas-block-text')
      .find((el) => el.getAttribute('data-block-id') === 'b-empty')!;
    fireEvent.doubleClick(emptyBlock);
    const ed = await screen.findByTestId('canvas-block-textarea');
    const inlineBtn = await screen.findByTestId('richtext-fmt-code');
    ed.focus();
    const sel = window.getSelection()!;
    const r0 = document.createRange();
    r0.setStart(ed.firstChild ?? ed, 0);
    r0.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r0);

    fireEvent.click(inlineBtn);
    const codeEl = ed.querySelector('code')!;
    expect(codeEl).not.toBeNull();
    codeEl.textContent = 'foo bar baz';
    fireEvent.input(ed);

    // Place caret at end of <code> and click inline code again -> exits <code>, keeps text intact.
    const rEnd = document.createRange();
    rEnd.setStart(codeEl.firstChild!, codeEl.firstChild!.textContent!.length);
    rEnd.collapse(true);
    sel.removeAllRanges();
    sel.addRange(rEnd);
    fireEvent.click(inlineBtn);
    expect(ed.querySelector('code')?.textContent).toBe('foo bar baz');
    expect(sel.anchorNode?.parentElement?.tagName.toLowerCase()).not.toBe('code');

    // 2. Select middle substring "bar" inside <code>foo bar baz</code> -> splits cleanly without nesting.
    const rMid = document.createRange();
    rMid.setStart(codeEl.firstChild!, 4);
    rMid.setEnd(codeEl.firstChild!, 7);
    sel.removeAllRanges();
    sel.addRange(rMid);
    fireEvent.click(inlineBtn);
    expect(ed.querySelector('code code')).toBeNull();
    const codes = Array.from(ed.querySelectorAll('code')).map((c) => c.textContent);
    expect(codes).toEqual(['foo ', ' baz']);
    expect(ed.textContent?.replace(/\u200b/g, '')).toBe('foo bar baz');

    fireEvent.keyDown(ed, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('canvas-block-textarea')).toBeNull());
    // Ensure serialized text contains zero \u200b characters.
    expect(emptyBlock.textContent).not.toContain('\u200b');

    // 3. Multi-line selection + inline code promotes to single <pre><code>; clicking inline code inside <pre> is safe; code-block button toggles back to <p>.
    const multiBlock = screen
      .getAllByTestId('canvas-block-text')
      .find((el) => el.getAttribute('data-block-id') === 'b-multi')!;
    fireEvent.doubleClick(multiBlock);
    const edMulti = await screen.findByTestId('canvas-block-textarea');
    const ps = edMulti.querySelectorAll('p');
    expect(ps.length).toBeGreaterThanOrEqual(2);
    const rMulti = document.createRange();
    rMulti.setStart(ps[0]!, 0);
    rMulti.setEnd(ps[ps.length - 1]!, ps[ps.length - 1]!.childNodes.length);
    sel.removeAllRanges();
    sel.addRange(rMulti);
    fireEvent.click(await screen.findByTestId('richtext-fmt-code'));
    const pre = edMulti.querySelector('pre');
    expect(pre).not.toBeNull();
    expect(pre?.querySelector('code')?.textContent).toContain('const a = 1;');
    expect(pre?.querySelector('code')?.textContent).toContain('const b = 2;');

    // Clicking inline code inside <pre> does NOT destroy <pre><code>.
    const rInPre = document.createRange();
    rInPre.setStart(pre!.querySelector('code')!.firstChild!, 2);
    rInPre.collapse(true);
    sel.removeAllRanges();
    sel.addRange(rInPre);
    fireEvent.click(screen.getByTestId('richtext-fmt-code'));
    expect(edMulti.querySelector('pre code')).not.toBeNull();

    // Clicking code block button inside <pre> cleanly restores <p> lines.
    fireEvent.click(screen.getByTestId('richtext-fmt-code-block'));
    expect(edMulti.querySelector('pre')).toBeNull();
    expect(edMulti.querySelectorAll('p').length).toBeGreaterThanOrEqual(2);
  });
});
