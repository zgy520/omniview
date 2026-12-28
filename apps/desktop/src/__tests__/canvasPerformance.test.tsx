import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import type { CanvasBlockDto, CanvasEdgeDto, NotePageSnapshot } from '../generated/core';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { CanvasViewportStage } from '../components/canvas/CanvasViewportStage';
import { SpatialGridIndex } from '../components/canvas/spatialIndex';
import { notesClient } from '../services/notesClient';
import { systemClient } from '../services/systemClient';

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

vi.mock('../services/systemClient', () => ({
  systemClient: {
    pickFileUris: vi.fn().mockResolvedValue([]),
    pickDirectoryUri: vi.fn(),
    openExternalUrl: vi.fn().mockResolvedValue(undefined),
    openWithDefaultApp: vi.fn().mockResolvedValue(undefined),
  },
}));

async function renderWithI18n(ui: React.ReactElement, locale = 'en') {
  const instance = await initI18nWithManifest(undefined, undefined, locale);
  applyLocaleToDocument(defaultManifest, locale);
  return render(<I18nextProvider i18n={instance}>{ui}</I18nextProvider>);
}

function buildStressSnapshot(count: number, edgeCount: number): NotePageSnapshot {
  const cols = 32;
  const blocks: CanvasBlockDto[] = [];
  for (let i = 0; i < count; i += 1) {
    const x = (i % cols) * 320;
    const y = Math.floor(i / cols) * 320;
    const mod = i % 8;
    let blockType = 'text';
    let payload: Record<string, unknown> = { text: `Note block ${i}` };
    let fallbackText: string | null = null;
    if (mod === 1) {
      blockType = 'image';
      payload = { attachmentId: `att-img-${i}`, caption: `Img ${i}` };
    } else if (mod === 2) {
      blockType = 'link';
      payload = { url: `https://example.com/${i}`, title: `Link ${i}` };
    } else if (mod === 3) {
      blockType = 'doc_ref';
      payload = { title: `Doc ${i}`, excerpt: `Excerpt ${i}`, sourceUri: `file:///D:/docs/d${i}.md` };
    } else if (mod === 4) {
      blockType = 'audio';
      payload = { attachmentId: `att-aud-${i}`, title: `Audio ${i}`, storageMode: 'managed', mime: 'audio/mpeg' };
    } else if (mod === 5) {
      blockType = 'video';
      payload = { attachmentId: `att-vid-${i}`, title: `Video ${i}`, storageMode: 'linked', mime: 'video/mp4', sizeBytes: 1024 * 1024 };
    } else if (mod === 6) {
      blockType = 'file';
      payload = { title: `file-${i}.pdf`, ext: 'pdf', sizeBytes: 2048, uri: `file:///D:/docs/f${i}.pdf` };
    } else if (mod === 7) {
      blockType = 'future.mindmap';
      payload = { nodes: [{ id: `n-${i}` }] };
      fallbackText = `Fallback ${i}`;
    }
    blocks.push({
      id: `blk-${i}`,
      page_id: 'pg-stress',
      block_type: blockType,
      x,
      y,
      w: 280,
      h: 220,
      z_index: i + 1,
      payload_json: JSON.stringify(payload),
      attachment_ids: [],
      source_uri: mod === 3 ? `file:///D:/docs/d${i}.md` : mod === 6 ? `file:///D:/docs/f${i}.pdf` : null,
      anchor_json: null,
      source_missing: false,
      fallback_text: fallbackText,
      schema_version: mod === 7 ? 3 : 1,
      updated_at: i,
    });
  }

  const edges: CanvasEdgeDto[] = [];
  for (let i = 0; i < edgeCount; i += 1) {
    edges.push({
      id: `edg-${i}`,
      page_id: 'pg-stress',
      from_block_id: `blk-${i}`,
      to_block_id: `blk-${i + 1}`,
      from_port: 'right',
      to_port: 'left',
      style_json: '{"curve":"bezier"}',
      label: null,
      updated_at: i,
    });
  }

  return {
    page: {
      id: 'pg-stress',
      section_id: 'sec-stress',
      title: 'Stress Canvas',
      sort_order: 0,
      updated_at: 1000,
    },
    viewport: { x: 0, y: 0, zoom: 1 },
    blocks,
    edges,
  };
}

describe('P2-09 canvas performance, culling & open export', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('indexes very large objects once and preserves hit order across grid boundaries', () => {
    const [seed] = buildStressSnapshot(1, 0).blocks;
    const near = { ...seed!, id: 'near', x: 5, y: 5, w: 45, h: 45 };
    const huge = { ...near, id: 'huge', x: -100, y: -100, w: 1e9, h: 1e9 };
    const far = { ...near, id: 'far', x: 1e24 };
    const index = new SpatialGridIndex();
    index.rebuild([huge, near, far]);
    expect(index.hitTestPoint(10, 10)).toBe('near');
    expect(index.hitTestPoint(1e8, 20)).toBe('huge');
    expect(index.hitTestPoint(1e24, 20)).toBe('far');
    expect(index.queryRect({ x: 1e24, y: 0, w: 100, h: 80 })).toEqual(['far']);
    expect(index.queryRect({ x: 0, y: 0, w: 1e25, h: 1e20 })).toEqual(['huge', 'near', 'far']);
    expect(index.visibleBlocks(near, 'far')).toEqual([huge, near, far]);
    index.rebuild([near, huge]);
    expect(index.hitTestPoint(10, 10)).toBe('huge');
    expect(index.visibleBlocks(near, null)).toEqual([near, huge]);
    index.rebuild([near]);
    expect(index.hitTestPoint(1e8, 20)).toBeNull();
  });

  it('handles 1,000 mixed blocks with bounded DOM culling and fast viewport queries', async () => {
    const snap = buildStressSnapshot(1000, 200);
    const index = new SpatialGridIndex();
    index.rebuild(snap.blocks);

    const t0 = performance.now();
    for (let i = 0; i < 60; i += 1) {
      const hits = index.queryRect({
        x: (i * 140) % 8000,
        y: (i * 110) % 8000,
        w: 1280,
        h: 800,
      });
      expect(hits.length).toBeGreaterThan(0);
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(150);
    expect(elapsedMs / 60).toBeLessThan(5);

    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      return {
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 1280,
        bottom: 800,
        width: 1280,
        height: 800,
        toJSON: () => ({}),
      } as DOMRect;
    };

    try {
      const { container } = await renderWithI18n(
        <CanvasViewportStage
          viewId="view-stress"
          pageSnapshot={snap}
          sidebarOpen={false}
          onToggleSidebar={() => {}}
        />,
      );
      const mountedBlocks = container.querySelectorAll('[data-block-id]');
      expect(mountedBlocks.length).toBeGreaterThan(0);
      expect(mountedBlocks.length).toBeLessThan(120);
      // Overscan covers viewport but never mounts the full 1,000-block world at once.
      expect(mountedBlocks.length).toBeLessThan(snap.blocks.length / 5);
      fireEvent.keyDown(screen.getByTestId('notes-canvas-stage-root'), { key: 'a', ctrlKey: true });
      expect(container.querySelectorAll('[data-block-id]')).toHaveLength(mountedBlocks.length);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origGetRect;
    }
  });

  it('video blocks mount zero decoders by default, unload on click, and export buttons invoke exporters', async () => {
    const snap: NotePageSnapshot = {
      page: {
        id: 'pg-vid-exp',
        section_id: 'sec-1',
        title: 'Media Export Page',
        sort_order: 0,
        updated_at: 100,
      },
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        {
          id: 'vid-1',
          page_id: 'pg-vid-exp',
          block_type: 'video',
          x: 40,
          y: 40,
          w: 320,
          h: 220,
          z_index: 1,
          payload_json: JSON.stringify({
            attachmentId: 'att-v1',
            title: 'Clip 1',
            storageMode: 'linked',
            mime: 'video/mp4',
            sizeBytes: 5 * 1024 * 1024,
            localUri: 'file:///D:/videos/clip1.mp4',
          }),
          attachment_ids: ['att-v1'],
          source_uri: 'file:///D:/videos/clip1.mp4',
          anchor_json: null,
          source_missing: false,
          fallback_text: null,
          schema_version: 1,
          updated_at: 100,
        },
      ],
      edges: [],
    };

    vi.mocked(notesClient.pickExportOvnoteUri).mockResolvedValue('file:///D:/exports/page.ovnote');
    vi.mocked(notesClient.exportOvnote).mockResolvedValue({
      output_uri: 'file:///D:/exports/page.ovnote',
      pages_exported: 1,
      blocks_exported: 1,
      managed_assets_exported: 0,
      linked_assets_referenced: 1,
      missing_assets: 0,
      bytes_written: 1024,
    });
    vi.mocked(systemClient.pickDirectoryUri).mockResolvedValue('file:///D:/exports/');
    vi.mocked(notesClient.exportMarkdownDir).mockResolvedValue({
      output_uri: 'file:///D:/exports/Media%20Export%20Page/',
      pages_exported: 1,
      blocks_exported: 1,
      managed_assets_exported: 0,
      linked_assets_referenced: 1,
      missing_assets: 2,
      bytes_written: 512,
    });

    const { container } = await renderWithI18n(
      <CanvasViewportStage
        viewId="view-vid-exp"
        pageSnapshot={snap}
        sidebarOpen={false}
        onToggleSidebar={() => {}}
      />,
    );

    // Zero `<video>` elements mounted before Play is clicked.
    expect(container.querySelectorAll('video').length).toBe(0);
    expect(screen.getByTestId('canvas-video-poster')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('canvas-video-play-btn'));
    expect(container.querySelectorAll('video').length).toBe(1);

    fireEvent.click(screen.getByTestId('canvas-video-unload-btn'));
    expect(container.querySelectorAll('video').length).toBe(0);

    // Open export: `.ovnote`
    fireEvent.click(screen.getByTestId('canvas-more-menu-btn'));
    fireEvent.click(await screen.findByTestId('canvas-export-ovnote-btn'));
    await waitFor(() => {
      expect(notesClient.pickExportOvnoteUri).toHaveBeenCalledWith('Media Export Page.ovnote');
      expect(notesClient.exportOvnote).toHaveBeenCalledWith({
        scope: 'page',
        targetId: 'pg-vid-exp',
        outputUri: 'file:///D:/exports/page.ovnote',
      });
      expect(screen.getByTestId('canvas-notice-info')).toBeInTheDocument();
    });

    // Open export: Markdown + attachments directory
    fireEvent.click(screen.getByTestId('canvas-more-menu-btn'));
    fireEvent.click(await screen.findByTestId('canvas-export-markdown-btn'));
    await waitFor(() => {
      expect(systemClient.pickDirectoryUri).toHaveBeenCalled();
      expect(notesClient.exportMarkdownDir).toHaveBeenCalledWith({
        scope: 'page',
        targetId: 'pg-vid-exp',
        outputDirUri: 'file:///D:/exports/',
      });
    });
    // Two attachments were lost: the notice says what was written and what is not in it.
    const notice = await screen.findByTestId('canvas-notice-error');
    expect(notice).toHaveTextContent('Exported 1 page(s)');
    expect(notice).toHaveTextContent('Missing images or attachments: 2');
  });
});
