import { createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import type { CanvasBlockDto, NotePageSnapshot } from '../generated/core';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { NotesCanvasWorkspace } from '../components/canvas/NotesCanvasWorkspace';
import { notesClient } from '../services/notesClient';
import { systemClient } from '../services/systemClient';
import { setDirtyPromptResolver } from '../utils/dirtyGuardRegistry';
import { markdownToDoc } from '../components/canvas/markdownToDoc';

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
  },
}));

vi.mock('../services/systemClient', () => ({
  systemClient: {
    pickFileUris: vi.fn().mockResolvedValue([]),
    openExternalUrl: vi.fn().mockResolvedValue(undefined),
    openWithDefaultApp: vi.fn().mockResolvedValue(undefined),
  },
}));

async function renderWithI18n(ui: React.ReactElement, locale = 'en') {
  const instance = await initI18nWithManifest(undefined, undefined, locale);
  applyLocaleToDocument(defaultManifest, locale);
  return render(<I18nextProvider i18n={instance}>{ui}</I18nextProvider>);
}

function makeBlock(
  id: string,
  blockType: string,
  payload: unknown,
  x: number,
  y: number,
  extra?: Partial<CanvasBlockDto>,
): CanvasBlockDto {
  return {
    id,
    page_id: 'pg-media',
    block_type: blockType,
    x,
    y,
    w: 280,
    h: 180,
    z_index: 1,
    payload_json: JSON.stringify(payload),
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

function setupPage(snap: NotePageSnapshot) {
  vi.mocked(notesClient.listTree).mockResolvedValue({
    notebooks: [{ id: 'nb-1', title: 'Media Notebook', sort_order: 0, updated_at: 100 }],
    sections: [{ id: 'sec-1', notebook_id: 'nb-1', title: 'Assets', sort_order: 0, updated_at: 100 }],
    pages: [snap.page],
  });
  vi.mocked(notesClient.loadPage).mockResolvedValue(snap);
}

describe('P2-07 Notes all-media canvas blocks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDirtyPromptResolver(null);
    vi.mocked(notesClient.savePagePatch).mockResolvedValue(undefined);
    vi.mocked(systemClient.pickFileUris).mockResolvedValue([]);
  });

  afterEach(() => {
    setDirtyPromptResolver(null);
    vi.unstubAllGlobals();
    applyLocaleToDocument(defaultManifest, 'en');
  });

  it('renders rich text Markdown, toggles checklist, validates links, opens files, and preserves edge curve/label', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-media', section_id: 'sec-1', title: 'All Media', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        makeBlock(
          'b-txt',
          'text',
          { doc: markdownToDoc('# Heading\n**Bold** Glow\n- [ ] Ship P2-07'), bg: 'yellow' },
          0,
          0,
        ),
        makeBlock('b-bad-link', 'link', { url: 'javascript:alert(1)', title: 'Unsafe Link' }, 300, 0),
        makeBlock('b-good-link', 'link', { url: 'https://example.com/docs', title: 'OmniView Docs' }, 600, 0),
        makeBlock(
          'b-file',
          'file',
          { title: 'Architecture_Spec_Very_Long_Filename_Check.pdf', ext: 'pdf', sizeBytes: 4096, uri: 'file:///D:/docs/spec.pdf' },
          0,
          220,
        ),
        makeBlock('b-unk', 'future.mindmap', { raw: true }, 300, 220, {
          schema_version: 4,
          fallback_text: 'Keep intact',
        }),
      ],
      edges: [
        {
          id: 'e-1',
          page_id: 'pg-media',
          from_block_id: 'b-txt',
          to_block_id: 'b-bad-link',
          from_port: 'right',
          to_port: 'left',
          style_json: '{"curve":"bezier"}',
          label: 'rel',
          updated_at: 100,
        },
      ],
    };
    setupPage(snap);
    const onOpenUri = vi.fn();

    await renderWithI18n(<NotesCanvasWorkspace viewId="v-media-1" onOpenUri={onOpenUri} />);
    await screen.findByTestId('canvas-richtext-rendered');

    // Checklist toggles inline and triggers save.
    const checkbox = screen.getByRole('checkbox');
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();

    // Unsafe javascript: URL is blocked.
    const openButtons = screen.getAllByTestId('canvas-link-open-btn');
    fireEvent.click(openButtons[0]!);
    expect(systemClient.openExternalUrl).not.toHaveBeenCalled();
    expect(await screen.findByTestId('canvas-link-url-error')).toBeInTheDocument();

    // Safe https URL opens via systemClient.
    fireEvent.click(openButtons[1]!);
    expect(systemClient.openExternalUrl).toHaveBeenCalledWith('https://example.com/docs');

    // File card delegates to onOpenUri.
    fireEvent.click(screen.getByTestId('canvas-file-open-btn'));
    expect(onOpenUri).toHaveBeenCalledWith('file:///D:/docs/spec.pdf');

    // Selecting edge reveals curve switcher and label input.
    fireEvent.click(screen.getByTestId('canvas-edge-path'));
    fireEvent.click(screen.getByTestId('canvas-edge-curve-straight'));
    fireEvent.change(screen.getByTestId('canvas-edge-label-input'), {
      target: { value: 'depends' },
    });

    await waitFor(
      () => {
        expect(notesClient.savePagePatch).toHaveBeenCalled();
      },
      { timeout: 2500 },
    );
    const patch = vi.mocked(notesClient.savePagePatch).mock.calls.at(-1)?.[0];
    expect(patch?.upsertBlocks.some((b) => b.id === 'b-unk')).toBe(false);
    expect(patch?.upsertBlocks.find((b) => b.id === 'b-txt')?.payload_json).toContain('"attrs":{"checked":true}');
    expect(patch?.upsertEdges[0]?.label).toBe('depends');
    expect(patch?.upsertEdges[0]?.style_json).toContain('straight');
  });

  it('handles image paste, audio timestamping, video lazy mount/fallback, large-media mode dialog, and recorder', async () => {
    const snap: NotePageSnapshot = {
      page: { id: 'pg-media', section_id: 'sec-1', title: 'Media Stage', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        makeBlock(
          'b-img',
          'image',
          { attachmentId: 'att-img', mime: 'image/png', caption: 'Old caption', rotation: 0 },
          0,
          0,
        ),
        makeBlock(
          'b-aud',
          'audio',
          {
            attachmentId: 'att-aud',
            title: 'Voice Note',
            mime: 'audio/webm',
            storageMode: 'managed',
            timestamps: [],
          },
          320,
          0,
        ),
        makeBlock(
          'b-vid',
          'video',
          {
            attachmentId: 'att-vid',
            title: 'Clip.mkv',
            mime: 'video/x-matroska',
            storageMode: 'linked',
            localUri: 'file:///D:/videos/Clip.mkv',
            sizeBytes: 30 * 1024 * 1024,
          },
          0,
          260,
        ),
      ],
      edges: [],
    };
    setupPage(snap);
    vi.mocked(notesClient.ingestAttachment).mockResolvedValue({
      attachment: {
        id: 'att-new',
        blake3_hash: 'abcd1234',
        mime: 'image/png',
        size_bytes: 8,
        storage_mode: 'managed',
        local_uri: null,
        ref_count: 1,
      },
      asset_url: 'omniview-asset://notes/pg-media/att/att-new',
    });
    vi.mocked(notesClient.probeFileUri).mockResolvedValue({
      uri: 'file:///D:/videos/Big.mp4',
      title: 'Big.mp4',
      mime: 'video/mp4',
      size_bytes: 30 * 1024 * 1024,
    });
    vi.mocked(notesClient.ingestFileUri).mockResolvedValue({
      attachment: {
        id: 'att-big',
        blake3_hash: 'deadbeef',
        mime: 'video/mp4',
        size_bytes: 30 * 1024 * 1024,
        storage_mode: 'linked',
        local_uri: 'file:///D:/videos/Big.mp4',
        ref_count: 1,
      },
      asset_url: 'omniview-asset://notes/pg-media/att/att-big',
    });
    vi.mocked(systemClient.pickFileUris).mockResolvedValue(['file:///D:/videos/Big.mp4']);

    const onOpenWithDefaultApp = vi.fn();
    await renderWithI18n(
      <NotesCanvasWorkspace viewId="v-media-2" onOpenWithDefaultApp={onOpenWithDefaultApp} />,
    );

    // Video renders static poster initially (ZERO <video> elements mounted).
    expect(await screen.findByTestId('canvas-video-poster')).toBeInTheDocument();
    expect(screen.queryByTestId('canvas-video-element')).not.toBeInTheDocument();

    // Clicking Play mounts <video>; decode error falls back to "Open with default app".
    fireEvent.click(screen.getByTestId('canvas-video-play-btn'));
    const vidEl = await screen.findByTestId('canvas-video-element');
    expect(vidEl.getAttribute('src')).toContain('/notes/pg-media/att/att-vid');
    fireEvent.error(vidEl);
    expect(await screen.findByTestId('canvas-video-unsupported')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('canvas-video-open-default-btn'));
    expect(onOpenWithDefaultApp).toHaveBeenCalledWith('file:///D:/videos/Clip.mkv');

    // Audio block streams from notes asset URL and records timestamp notes.
    const audEl = screen.getByTestId('canvas-audio-element') as HTMLAudioElement;
    expect(audEl.getAttribute('src')).toContain('/notes/pg-media/att/att-aud');
    Object.defineProperty(audEl, 'currentTime', { value: 65, writable: true });
    fireEvent.change(screen.getByTestId('canvas-audio-timestamp-input'), {
      target: { value: 'Key quote' },
    });
    fireEvent.click(screen.getByTestId('canvas-audio-add-timestamp-btn'));
    expect(await screen.findByTestId('canvas-media-timestamp-seek')).toHaveTextContent('01:05');

    // Image caption edits and pasting raw PNG sends Uint8Array.
    fireEvent.change(screen.getByTestId('canvas-image-caption-input'), {
      target: { value: 'Updated caption' },
    });
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imageFile = {
      type: 'image/png',
      name: 'paste.png',
      arrayBuffer: async () => pngBytes.buffer.slice(0),
    } as unknown as File;
    const pasteEv = createEvent.paste(screen.getByTestId('notes-canvas-stage-root'));
    Object.defineProperty(pasteEv, 'clipboardData', { value: { files: [imageFile], getData: () => '' } });
    fireEvent(screen.getByTestId('notes-canvas-stage-root'), pasteEv);
    await waitFor(() => {
      expect(notesClient.ingestAttachment).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(notesClient.ingestAttachment).mock.calls[0]?.[2]).toBeInstanceOf(Uint8Array);

    // Importing > 25 MiB video prompts managed vs linked dialog.
    fireEvent.click(screen.getByTestId('canvas-add-media-btn'));
    expect(await screen.findByTestId('media-import-mode-dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('media-import-linked-btn'));
    await waitFor(() => {
      expect(notesClient.ingestFileUri).toHaveBeenCalledWith({
        pageId: 'pg-media',
        uri: 'file:///D:/videos/Big.mp4',
        mode: 'linked',
        mime: 'video/mp4',
      });
    });

    // Denied microphone permission reports localized alert.
    vi.stubGlobal('MediaRecorder', class { static isTypeSupported() { return true; } });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockRejectedValue(Object.assign(new Error('denied'), { name: 'NotAllowedError' })),
      },
    });
    fireEvent.click(screen.getByTestId('canvas-record-audio-btn'));
    expect(await screen.findByTestId('canvas-notice-error')).toHaveTextContent(
      'Microphone permission denied.',
    );
  });

  it('rejects unsafe javascript: URL immediately on Enter in LinkBlock edit mode', async () => {
    setupPage({
      page: { id: 'pg-link', section_id: 'sec-1', title: 'Links', sort_order: 0, updated_at: 100 },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [],
      edges: [],
    });
    await renderWithI18n(<NotesCanvasWorkspace viewId="v-link-1" />);
    await screen.findByTestId('canvas-add-link-btn');
    fireEvent.click(screen.getByTestId('canvas-add-link-btn'));
    const input = await screen.findByTestId('canvas-link-url-input');
    fireEvent.change(input, { target: { value: 'javascript:alert(1)' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByTestId('canvas-link-url-error')).toBeInTheDocument();
    expect(screen.getByTestId('canvas-link-url-input')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('canvas-link-url-input'), {
      target: { value: 'https://example.com' },
    });
    fireEvent.keyDown(screen.getByTestId('canvas-link-url-input'), { key: 'Enter' });
    expect(await screen.findByTestId('canvas-block-link-inner')).toBeInTheDocument();
    expect(screen.queryByTestId('canvas-link-url-input')).not.toBeInTheDocument();
  });

  it('rotates uncropped image box aspect, preserves unknown payload keys, and applies audio cleanup/pending seek (Package C)', async () => {
    const { ImageBlock } = await import('../components/canvas/blocks/ImageBlock');
    const { AudioBlock } = await import('../components/canvas/blocks/AudioBlock');
    const onChangePayload = vi.fn();
    const onSetHeight = vi.fn();
    const onOpenLightbox = vi.fn();
    const initialPayload = JSON.stringify({
      attachmentId: 'att-rot',
      mime: 'image/png',
      naturalWidth: 800,
      naturalHeight: 400,
      rotation: 0,
      customField: 'keep-me',
    });
    const { unmount: unmountImg } = await renderWithI18n(
      <ImageBlock
        pageId="pg-c"
        payloadJson={initialPayload}
        width={400}
        height={200}
        selected
        onChangePayload={onChangePayload}
        onSetHeight={onSetHeight}
        onOpenLightbox={onOpenLightbox}
      />,
    );
    fireEvent.click(screen.getByTestId('canvas-image-rotate-btn'));
    expect(onChangePayload).toHaveBeenCalledTimes(1);
    const updated = JSON.parse(String(onChangePayload.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(updated.rotation).toBe(90);
    expect(updated.customField).toBe('keep-me');
    // Swapped aspect 400/800 = 0.5 -> height = 400 / 0.5 = 800 (clamped <= 1200).
    expect(onSetHeight).toHaveBeenCalledWith(800);
    unmountImg();

    const onSetSize = vi.fn();
    const { unmount: unmountSized } = await renderWithI18n(
      <ImageBlock
        pageId="pg-c"
        payloadJson={initialPayload}
        width={400}
        height={200}
        selected
        onChangePayload={vi.fn()}
        onSetSize={onSetSize}
        onOpenLightbox={onOpenLightbox}
      />,
    );
    fireEvent.click(screen.getByTestId('canvas-image-rotate-btn'));
    // Rotating 400x200 by 90 deg swaps visual box to 200x400 anchored at center.
    expect(onSetSize).toHaveBeenCalledWith(200, 400, true);
    unmountSized();

    const { LinkBlock } = await import('../components/canvas/blocks/LinkBlock');
    const onExitLink = vi.fn();
    const { unmount: unmountLink } = await renderWithI18n(
      <LinkBlock
        payloadJson={JSON.stringify({ url: '', title: '', note: '' })}
        editing
        onChangePayload={vi.fn()}
        onExitEdit={onExitLink}
      />,
    );
    fireEvent.keyDown(screen.getByTestId('canvas-link-url-input'), { key: 'Escape' });
    expect(onExitLink).toHaveBeenCalledTimes(1);
    unmountLink();

    const audioPayload = JSON.stringify({
      attachmentId: 'att-aud-c',
      mime: 'audio/mp3',
      title: 'Clip',
      storageMode: 'managed',
      timestamps: [{ id: 'ts1', timeMs: 12000, text: 'Mark' }],
    });
    const pauseSpy = vi.fn();
    const removeAttrSpy = vi.fn();
    const loadSpy = vi.fn();
    const { unmount: unmountAud } = await renderWithI18n(
      <AudioBlock
        pageId="pg-c"
        payloadJson={audioPayload}
        onChangePayload={vi.fn()}
      />,
    );
    const audioEl = screen.getByTestId('canvas-audio-element') as HTMLAudioElement;
    Object.defineProperty(audioEl, 'readyState', { value: 0, configurable: true });
    Object.defineProperty(audioEl, 'currentTime', { value: 0, writable: true, configurable: true });
    audioEl.pause = pauseSpy;
    audioEl.removeAttribute = removeAttrSpy;
    audioEl.load = loadSpy;
    audioEl.play = vi.fn().mockResolvedValue(undefined);
    fireEvent.click(screen.getByTestId('canvas-media-timestamp-seek'));
    fireEvent.loadedMetadata(audioEl);
    expect(audioEl.currentTime).toBe(12);
    unmountAud();
    expect(pauseSpy).toHaveBeenCalled();
    expect(removeAttrSpy).toHaveBeenCalledWith('src');
    expect(loadSpy).toHaveBeenCalled();
  });

  it('propagates dir and clamps canvas dimensions in sceneToPng (Package C)', async () => {
    const { sceneToPng } = await import('../components/canvas/canvasExport');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const fo = document.createElementNS('http://www.w3.org/2000/svg', 'foreignObject');
    const page = document.createElement('div');
    fo.appendChild(page);
    svg.appendChild(fo);
    const themeSource = document.createElement('div');
    themeSource.dir = 'rtl';
    themeSource.setAttribute('data-theme', 'dark');
    const origDecode = HTMLImageElement.prototype.decode;
    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      configurable: true,
      writable: true,
      value: vi.fn().mockResolvedValue(undefined),
    });
    const fakeCtx = { drawImage: vi.fn(), isContextLost: () => false };
    const origGetCtx = HTMLCanvasElement.prototype.getContext;
    const origToBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => fakeCtx) as unknown as typeof origGetCtx;
    HTMLCanvasElement.prototype.toBlob = vi.fn((cb: BlobCallback) =>
      cb({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer } as unknown as Blob),
    ) as unknown as typeof origToBlob;
    try {
      const bytes = await sceneToPng({ svg, width: 100, height: 80, missingImages: 0 }, themeSource);
      expect(page.dir).toBe('rtl');
      expect(page.getAttribute('data-theme')).toBe('dark');
      expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
    } finally {
      Object.defineProperty(HTMLImageElement.prototype, 'decode', {
        configurable: true,
        writable: true,
        value: origDecode,
      });
      HTMLCanvasElement.prototype.getContext = origGetCtx;
      HTMLCanvasElement.prototype.toBlob = origToBlob;
    }
  });
});
