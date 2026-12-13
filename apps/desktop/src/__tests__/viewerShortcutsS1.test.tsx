import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { EpubViewer } from '../components/EpubViewer';
import { ImageViewer } from '../components/ImageViewer';
import { OfficeViewer } from '../components/OfficeViewer';
import { PdfViewer } from '../components/PdfViewer';
import { ShellSlotsProvider } from '../components/ShellSlots';
import { DEFAULT_EPUB_FONT_SIZE } from '../components/epub/epubPagination';
import { useImageSessionPrefs } from '../components/image/imageSessionPrefs';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import type { EpubBookInfo, EpubChapterContent } from '../types/epub';
import type { OfficeDocumentInfo } from '../types/office';
import type { PdfDocumentInfo } from '../types/pdf';
import { frameWindows } from './support/frames';
import { getViewportFitController } from '../utils/viewportFitRegistry';
import { PRELOAD_TIMEOUT_MS, preloadViewers } from './support/preloadViewers';

const imageTab: DocOpenResponse = {
  doc_id: 101,
  file_id: 's1-img',
  uri: 'file:///D:/s1/photo.png',
  viewer_kind: 'image',
  capabilities: {
    read: true,
    search: false,
    outline: false,
    text_extract: false,
    edit: false,
    export: false,
  },
  metadata: { title: 'photo.png', mime_or_ext: 'png', size_bytes: 1024 },
  fast_fingerprint: 'fp-s1-img',
  canonical_key: null,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 2,
};

const pdfTab: DocOpenResponse = {
  doc_id: 102,
  file_id: 's1-pdf',
  uri: 'file:///D:/s1/manual.pdf',
  viewer_kind: 'pdf',
  capabilities: {
    read: true,
    search: true,
    outline: true,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'manual.pdf', mime_or_ext: 'pdf', size_bytes: 4096 },
  fast_fingerprint: 'fp-s1-pdf',
  canonical_key: null,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 3,
};

const officeDocxTab: DocOpenResponse = {
  doc_id: 103,
  file_id: 's1-docx',
  uri: 'file:///D:/s1/spec.docx',
  viewer_kind: 'office',
  capabilities: {
    read: true,
    search: true,
    outline: true,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'spec.docx', mime_or_ext: 'docx', size_bytes: 2048 },
  fast_fingerprint: 'fp-s1-docx',
  canonical_key: null,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 4,
};

const officePptxTab: DocOpenResponse = {
  doc_id: 104,
  file_id: 's1-pptx',
  uri: 'file:///D:/s1/deck.pptx',
  viewer_kind: 'office',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'deck.pptx', mime_or_ext: 'pptx', size_bytes: 4096 },
  fast_fingerprint: 'fp-s1-pptx',
  canonical_key: null,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 4,
};

const epubTab: DocOpenResponse = {
  doc_id: 105,
  file_id: 's1-epub',
  uri: 'file:///D:/s1/book.epub',
  viewer_kind: 'epub',
  capabilities: {
    read: true,
    search: true,
    outline: true,
    text_extract: false,
    edit: false,
    export: false,
  },
  metadata: { title: 'book.epub', mime_or_ext: 'epub', size_bytes: 5000 },
  fast_fingerprint: 'fp-s1-epub',
  canonical_key: null,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 5,
};

const txtTab: DocOpenResponse = {
  doc_id: 106,
  file_id: 's1-txt',
  uri: 'file:///D:/s1/notes.txt',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'notes.txt', mime_or_ext: 'txt', size_bytes: 256 },
  fast_fingerprint: 'fp-s1-txt',
  canonical_key: null,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 2,
};

function makeOfficeInfo(overrides: Partial<OfficeDocumentInfo>): OfficeDocumentInfo {
  return {
    kind: 'docx',
    title: 'spec.docx',
    format_ext: 'docx',
    has_complex_elements: false,
    complex_element_reasons: [],
    sheets: [],
    docx_outline: [],
    docx_page_layout: null,
    slide_count: 0,
    slides: [],
    aspect_ratio: 16 / 9,
    canvas_width: 0,
    canvas_height: 0,
    ...overrides,
  };
}

function makePdfInfo(): PdfDocumentInfo {
  return {
    plugin_installed: true,
    password_required: false,
    page_count: 2,
    title: 'manual.pdf',
    pages: [
      { page_index: 0, width_pt: 612, height_pt: 792, label: null },
      { page_index: 1, width_pt: 612, height_pt: 792, label: null },
    ],
    outline: [{ title: 'Chapter 1', level: 1, page_index: 0, target_y: null }],
    metadata: {
      title: null,
      author: null,
      subject: null,
      keywords: null,
      creator: null,
      producer: null,
      creation_date: null,
      mod_date: null,
      pdf_version: null,
      permissions: 0,
      encrypted: false,
    },
    attachments: [],
  };
}

function makeEpubBook(renditionLayout: 'reflowable' | 'pre-paginated'): EpubBookInfo {
  return {
    title: 'S1 Book',
    author: 'Author',
    publisher: '',
    description: '',
    unique_identifier: '',
    language: 'en',
    page_progression: 'ltr',
    rendition_layout: renditionLayout,
    rendition_spread: 'auto',
    spine_count: 1,
    total_spine_bytes: 200,
    spine: [
      {
        index: 0,
        id: 'ch0',
        href: 'ch0.xhtml',
        media_type: 'application/xhtml+xml',
        linear: true,
        properties: '',
        byte_len: 200,
      },
    ],
    toc: [],
    landmarks: [],
    page_list: [],
    epub_version: '3.0',
    pub_date: '',
    rights: '',
    subjects: [],
    writing_mode_hint: null,
    direction_hint: null,
    cover_href: null,
  };
}

function makeEpubChapter(): EpubChapterContent {
  return {
    spine_index: 0,
    title: 'Chapter 1',
    href: 'ch0.xhtml',
    html: '<p>Sample chapter paragraph for zoom shortcuts.</p>',
    css: '',
    prev_index: null,
    next_index: null,
    is_fixed_layout: false,
    linear: true,
    fixed_viewport: null,
    root: { html: {}, body: {} },
  };
}

describe('S1 unified shortcuts, zoom fallback, editable guard, and layered Escape', () => {
  beforeAll(() => preloadViewers('text', 'image'), PRELOAD_TIMEOUT_MS);

  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      recentFiles: [],
      viewerStates: {},
      zenMode: false,
      defaultFitMode: 'fit_width',
      lastError: null,
      shellErrors: [],
      wakeErrors: {},
    });
    useImageSessionPrefs.setState({
      filmstripOpen: false,
      infoOpen: false,
      stageBg: 'auto',
      checkerMode: 'auto',
      sortMode: 'name',
    });
  });

  it('supports Ctrl++/-/0 with Numpad and defaultFitMode fallback in ImageViewer and shields <input> typing', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 1200,
      height: 800,
      format: 'PNG',
      color_space: 'Rgb8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: true,
      file_size: 1024,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 1200,
      preview_height: 800,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    });
    vi.spyOn(engineClient, 'imageListSiblings').mockResolvedValue([]);

    const slotMenu = document.createElement('div');
    document.body.appendChild(slotMenu);

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider menuSlot={slotMenu} statusSlot={null}>
          <div>
            <input data-testid="dummy-input" type="text" />
            <ImageViewer tab={imageTab} onNavigateUri={vi.fn()} />
          </div>
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    expect(await screen.findByText(/1200 × 800 · PNG/)).toBeInTheDocument();
    const parseZoomPct = () =>
      parseInt(getViewportFitController(imageTab.doc_id)?.getZoomLabel?.()?.replace(/[^\d]/g, '') ?? '0', 10);
    const layer = screen.getByTestId('image-transform-layer');
    const initialTransform = layer.style.transform;

    // Bare key or + inside editable input must NOT rotate or zoom
    const dummyInput = screen.getByTestId('dummy-input');
    fireEvent.keyDown(dummyInput, { key: 'r' });
    fireEvent.keyDown(dummyInput, { key: '+' });
    expect(layer.style.transform).toBe(initialTransform);

    // Ctrl+NumpadAdd zooms in; Ctrl+- zooms back down; Ctrl+0 obeys defaultFitMode === 'actual_size' -> 100%
    const baselinePct = parseZoomPct();
    fireEvent.keyDown(window, { key: '+', code: 'NumpadAdd', ctrlKey: true });
    expect(parseZoomPct()).toBeGreaterThan(baselinePct);

    const zoomedPct = parseZoomPct();
    fireEvent.keyDown(window, { key: '-', code: 'NumpadSubtract', ctrlKey: true });
    expect(parseZoomPct()).toBeLessThan(zoomedPct);

    useAppStore.getState().setDefaultFitMode('actual_size');
    fireEvent.keyDown(window, { key: '0', code: 'Numpad0', ctrlKey: true });
    expect(parseZoomPct()).toBe(100);

    unmount();
    document.body.removeChild(slotMenu);
  });

  it('follows defaultFitMode for Ctrl+0 and unwinds layered Escape strictly one layer at a time in PdfViewer', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(makePdfInfo());

    const slotMenu = document.createElement('div');
    document.body.appendChild(slotMenu);
    useAppStore.getState().setZenMode(true);
    useAppStore.getState().setDefaultFitMode('actual_size');

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider menuSlot={slotMenu} statusSlot={null}>
          <PdfViewer tab={pdfTab} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    await screen.findByTestId('pdf-view-menu-btn');
    const pdfCtrl = getViewportFitController(pdfTab.doc_id);

    // Ctrl+= zooms up from 100%, Ctrl+0 resets to 100% when defaultFitMode === 'actual_size'
    fireEvent.keyDown(window, { key: '=', code: 'Equal', ctrlKey: true });
    expect(pdfCtrl?.getZoomLabel?.()).not.toBe('100%');
    fireEvent.keyDown(window, { key: '0', code: 'Digit0', ctrlKey: true });
    expect(pdfCtrl?.getZoomLabel?.()).toBe('100%');

    // Open search bar (BAR=40) and view menu popover (POPOVER=60)
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(await screen.findByTestId('pdf-search-bar')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
    expect(await screen.findByTestId('pdf-view-menu')).toBeInTheDocument();

    // First Escape closes popover only (search bar and zenMode remain active)
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('pdf-view-menu')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdf-search-bar')).toBeInTheDocument();
    expect(useAppStore.getState().zenMode).toBe(true);

    // Second Escape closes search bar only
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('pdf-search-bar')).not.toBeInTheDocument();
    expect(useAppStore.getState().zenMode).toBe(true);

    unmount();
    document.body.removeChild(slotMenu);
  });

  it('adds Ctrl++/-/0 (and Numpad) in PPTX and DOCX while blocking plain keys inside search inputs', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'pptx',
        title: 'deck.pptx',
        format_ext: 'pptx',
        slide_count: 2,
        canvas_width: 960,
        canvas_height: 540,
        slides: [
          { slide_index: 0, title: 'Intro' },
          { slide_index: 1, title: 'End' },
        ],
      }),
    );
    vi.spyOn(engineClient, 'officeGetSlide').mockImplementation(async (_docId, idx) => ({
      slide_index: idx,
      title: `Slide ${idx + 1}`,
      html: `<p>Slide ${idx + 1}</p>`,
      aspect_ratio: 16 / 9,
      canvas_width: 960,
      canvas_height: 540,
      notes: null,
    }));

    const slotMenu = document.createElement('div');
    document.body.appendChild(slotMenu);

    const pptxRender = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider menuSlot={slotMenu} statusSlot={null}>
          <OfficeViewer tab={officePptxTab} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    expect(await screen.findByTestId('pptx-slide-stage')).toBeInTheDocument();
    const pptxCtrl = getViewportFitController(officePptxTab.doc_id);
    expect(pptxCtrl?.getZoomLabel?.()).toBe('100%');

    fireEvent.keyDown(window, { key: '+', code: 'NumpadAdd', ctrlKey: true });
    expect(pptxCtrl?.getZoomLabel?.()).toBe('115%');

    fireEvent.keyDown(window, { key: '0', code: 'Digit0', ctrlKey: true });
    expect(pptxCtrl?.getZoomLabel?.()).toBe('100%');

    // Typing inside search box must not zoom or trigger presentation
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = (await screen.findByTestId('office-search-bar')).querySelector('input')!;
    fireEvent.keyDown(searchInput, { key: '+' });
    expect(pptxCtrl?.getZoomLabel?.()).toBe('100%');

    // Escape closes search bar first
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('office-search-bar')).not.toBeInTheDocument();

    pptxRender.unmount();

    // DOCX Numpad zoom & reset
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({ kind: 'docx', title: 'spec.docx', format_ext: 'docx' }),
    );
    vi.spyOn(engineClient, 'officeFetchDocxHtml').mockResolvedValue('<p id="ov-p-0">Hello</p>');

    const docxRender = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider menuSlot={slotMenu} statusSlot={null}>
          <OfficeViewer tab={officeDocxTab} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    const article = await screen.findByTestId('docx-content-article');
    expect(parseFloat(article.style.fontSize)).toBeCloseTo(14, 1);

    fireEvent.keyDown(window, { key: '+', code: 'NumpadAdd', ctrlKey: true });
    expect(parseFloat(article.style.fontSize)).toBeGreaterThan(14);

    fireEvent.keyDown(window, { key: '0', code: 'Numpad0', ctrlKey: true });
    expect(parseFloat(article.style.fontSize)).toBeCloseTo(14, 1);

    docxRender.unmount();
    document.body.removeChild(slotMenu);
  });

  it('adds Ctrl++/-/0 for EPUB reflowable (including iframe origin forwarding) and fixed-layout', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(makeEpubBook('reflowable'));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(makeEpubChapter());

    const slotMenu = document.createElement('div');
    document.body.appendChild(slotMenu);

    const reflowRender = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider menuSlot={slotMenu} statusSlot={null}>
          <EpubViewer tab={epubTab} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    await waitFor(() => expect(frameWindows().length).toBeGreaterThan(0));
    const frameWin = frameWindows()[0];
    const epubCtrl = getViewportFitController(epubTab.doc_id);
    expect(epubCtrl?.getZoomLabel?.()).toBe('100%');

    fireEvent.keyDown(frameWin.document, { key: '=', code: 'Equal', ctrlKey: true });
    expect(epubCtrl?.getZoomLabel?.()).toBe(`${Math.round(((DEFAULT_EPUB_FONT_SIZE + 1) / DEFAULT_EPUB_FONT_SIZE) * 100)}%`);

    fireEvent.keyDown(frameWin.document, { key: '-', code: 'Minus', ctrlKey: true });
    expect(epubCtrl?.getZoomLabel?.()).toBe('100%');

    fireEvent.keyDown(frameWin.document, { key: '=', code: 'Equal', ctrlKey: true });
    expect(epubCtrl?.getZoomLabel?.()).toBe(`${Math.round(((DEFAULT_EPUB_FONT_SIZE + 1) / DEFAULT_EPUB_FONT_SIZE) * 100)}%`);
    fireEvent.keyDown(frameWin.document, { key: '0', code: 'Digit0', ctrlKey: true });
    expect(epubCtrl?.getZoomLabel?.()).toBe('100%');

    reflowRender.unmount();

    // Fixed-layout EPUB zoom via Ctrl+= and Ctrl+0 fallback
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(makeEpubBook('pre-paginated'));
    useAppStore.getState().setDefaultFitMode('actual_size');

    const fxlRender = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider menuSlot={slotMenu} statusSlot={null}>
          <EpubViewer tab={{ ...epubTab, doc_id: 107 }} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    await screen.findByTestId('epub-typography-btn');
    const fxlCtrl = getViewportFitController(107);
    expect(fxlCtrl?.getZoomLabel?.()).toBe('Fit');

    fireEvent.keyDown(window, { key: '=', code: 'Equal', ctrlKey: true });
    expect(fxlCtrl?.getZoomLabel?.()).not.toBe('Fit');

    fireEvent.keyDown(window, { key: '0', code: 'Digit0', ctrlKey: true });
    expect(fxlCtrl?.getZoomLabel?.()).toBe('100%');

    fxlRender.unmount();
    document.body.removeChild(slotMenu);
  });

  it('toggles global F11 Zen Mode in non-PDF viewers via App shell and exits on Escape', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      file_size: 20,
      total_lines: 1,
      is_markdown: false,
      is_csv: false,
      indexing_complete: true,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      lines: [{ line_number: 0, byte_offset: 0, text: 'S1 Hello Line', truncated: false, total_line_bytes: 13 }],
      total_lines: 1,
      indexing_complete: true,
    });

    useAppStore.setState({
      tabs: [txtTab],
      activeDocId: txtTab.doc_id,
      zenMode: false,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    expect(await screen.findByText('S1 Hello Line')).toBeInTheDocument();
    expect(useAppStore.getState().zenMode).toBe(false);

    fireEvent.keyDown(window, { key: 'F11' });
    expect(useAppStore.getState().zenMode).toBe(true);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useAppStore.getState().zenMode).toBe(false);
  });
});
