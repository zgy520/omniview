import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PdfViewer } from '../components/PdfViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, PdfDocumentMetadata } from '../types/engine';

const tab: DocOpenResponse = {
  doc_id: 501,
  file_id: 'pdf-region',
  uri: 'file:///D:/pdfs/region.pdf',
  viewer_kind: 'pdf',
  capabilities: {
    read: true,
    search: true,
    outline: true,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'region.pdf', mime_or_ext: 'pdf', size_bytes: 1000 },
  fast_fingerprint: 'fp-region',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 1,
};

function metadata(over: Partial<PdfDocumentMetadata>): PdfDocumentMetadata {
  return {
    title: null,
    author: null,
    subject: null,
    keywords: null,
    creator: null,
    producer: null,
    creation_date: null,
    mod_date: null,
    pdf_version: '1.7',
    permissions: 0,
    encrypted: false,
    ...over,
  };
}

function pngBlob(width: number, height: number): Blob {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return new Blob([bytes], { type: 'image/png' });
}

const clipboardWrite = vi.fn(async () => {});

async function renderViewer(
  docId: number,
  meta: PdfDocumentMetadata,
  page = { width_pt: 612, height_pt: 792 },
) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  vi.spyOn(engineClient, 'pdfGetInitialInfo').mockResolvedValue({
    plugin_installed: true,
    password_required: false,
    page_count: 1,
    title: 'region.pdf',
    initial_pages: [{ page_index: 0, ...page, label: null }],
    encrypted: meta.encrypted,
    details_complete: false,
  });
  vi.spyOn(engineClient, 'pdfGetDocumentDetails').mockResolvedValue({
    page_count: 1,
    pages: [{ page_index: 0, ...page, label: null }],
    outline: [],
    metadata: meta,
    attachments: [],
  });
  vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
  vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
  vi.spyOn(engineClient, 'pdfGetPageAnnotations').mockResolvedValue([]);
  vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
  vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  const utils = render(
    <I18nextProvider i18n={i18n}>
      <PdfViewer tab={{ ...tab, doc_id: docId }} />
    </I18nextProvider>,
  );
  await screen.findByTestId('pdf-page-visual-0');
  // Let progressive details land so detailsReady opens.
  await act(async () => {});
  return utils;
}

async function enableRegionCopy() {
  fireEvent.click(screen.getByTestId('pdf-more-tools-btn'));
  fireEvent.click(await screen.findByTestId('pdf-region-copy-btn'));
}

function dragRegion(x1 = 80, y1 = 100, x2 = 400, y2 = 500) {
  const overlay = screen.getByTestId('pdf-region-overlay-0');
  const pointer = (type: string, clientX: number, clientY: number) => {
    const ev = new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY });
    Object.defineProperty(ev, 'pointerId', { value: 1 });
    fireEvent(overlay, ev);
  };
  pointer('pointerdown', x1, y1);
  pointer('pointermove', x2, y2);
  pointer('pointerup', x2, y2);
}

describe('PDF-01 region copy guards', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clipboardWrite.mockClear();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
    vi.stubGlobal(
      'ClipboardItem',
      class {
        constructor(public items: Record<string, Blob>) {}
      },
    );
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { write: clipboardWrite },
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 800,
      bottom: 1000,
      width: 800,
      height: 1000,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('denied permissions precheck: no mode, no fetch', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await renderViewer(501, metadata({ encrypted: true, permissions: 0x04 }));
    await enableRegionCopy();
    expect(await screen.findByTestId('pdf-toast')).toHaveTextContent(/restricted/i);
    expect(screen.queryByTestId('pdf-region-overlay-0')).not.toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('single-side over-budget selection: toast, no fetch', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    // 20x5in page; near-full-width drag exceeds 4096px at 300 DPI.
    await renderViewer(502, metadata({}), { width_pt: 1440, height_pt: 360 });
    await enableRegionCopy();
    expect(await screen.findByTestId('pdf-region-copy-badge')).toBeInTheDocument();
    dragRegion(0, 0, 800, 200);
    expect(await screen.findByTestId('pdf-toast')).toHaveTextContent(/16 MP/i);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(clipboardWrite).not.toHaveBeenCalled();
  });

  it('success copies validated PNG and toasts actual IHDR size', async () => {
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      blob: async () => pngBlob(100, 50),
    }));
    vi.stubGlobal('fetch', fetchSpy);
    await renderViewer(503, metadata({}));
    await enableRegionCopy();
    dragRegion();
    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('pdf-toast')).toHaveTextContent('100 × 50');
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('purpose=region-copy');
    expect(url).toMatch(/req=[1-9]\d*/);
    expect(init).toEqual({ cache: 'no-store' });
  });

  it('maps backend 403/413 to denied/over-budget toasts', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        headers: new Headers({ 'x-omniview-error-reason': 'pdf_copy_restricted' }),
        blob: async () => pngBlob(1, 1),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 413,
        headers: new Headers({ 'x-omniview-error-reason': 'pdf_region_over_budget' }),
        blob: async () => pngBlob(1, 1),
      });
    vi.stubGlobal('fetch', fetchSpy);

    const first = await renderViewer(504, metadata({}));
    await enableRegionCopy();
    dragRegion();
    expect(await screen.findByTestId('pdf-toast')).toHaveTextContent(/restricted/i);
    first.unmount();

    await renderViewer(505, metadata({}));
    await enableRegionCopy();
    dragRegion();
    expect(await screen.findByTestId('pdf-toast')).toHaveTextContent(/16 MP/i);
    expect(clipboardWrite).not.toHaveBeenCalled();
  });

  it('late raster after unmount never writes the clipboard', async () => {
    let resolveFetch!: (v: unknown) => void;
    const fetchSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    const { unmount } = await renderViewer(506, metadata({}));
    await enableRegionCopy();
    dragRegion();
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('pdf-region-copy-badge')).toHaveTextContent(/Copying/i);
    unmount();
    await act(async () => {
      resolveFetch({
        ok: true,
        status: 200,
        headers: new Headers(),
        blob: async () => pngBlob(100, 50),
      });
    });
    expect(clipboardWrite).not.toHaveBeenCalled();
  });
});
