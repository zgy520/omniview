import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { EpubViewer } from '../components/EpubViewer';
import { ImageViewer } from '../components/ImageViewer';
import { OfficeViewer } from '../components/OfficeViewer';
import { PdfViewer } from '../components/PdfViewer';
import { ShellSlotsProvider } from '../components/ShellSlots';
import { TextViewer } from '../components/TextViewer';
import { useImageSessionPrefs } from '../components/image/imageSessionPrefs';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, EngineEventPayload } from '../types/engine';
import type { EpubBookInfo, EpubChapterContent } from '../types/epub';
import type { OfficeDocumentInfo } from '../types/office';
import type { PdfDocumentInfo } from '../types/pdf';
import { frameScreen } from './support/frames';
import { mockImageSiblings } from './support/imageSiblings';
import { PRELOAD_TIMEOUT_MS, preloadViewers } from './support/preloadViewers';

const txtTab: DocOpenResponse = {
  doc_id: 301,
  file_id: 's4-txt',
  uri: 'file:///D:/s4/service.log',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'service.log', mime_or_ext: 'log', size_bytes: 2048 },
  fast_fingerprint: 'fp-s4-txt',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 9,
};

const imageTab: DocOpenResponse = {
  doc_id: 302,
  file_id: 's4-img',
  uri: 'file:///D:/s4/photo.jpg',
  viewer_kind: 'image',
  capabilities: {
    read: true,
    search: false,
    outline: false,
    text_extract: false,
    edit: false,
    export: false,
  },
  metadata: { title: 'photo.jpg', mime_or_ext: 'jpg', size_bytes: 4096 },
  fast_fingerprint: 'fp-s4-img',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 4,
};

const pdfTab: DocOpenResponse = {
  doc_id: 303,
  file_id: 's4-pdf',
  uri: 'file:///D:/s4/manual.pdf',
  viewer_kind: 'pdf',
  capabilities: {
    read: true,
    search: true,
    outline: true,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'manual.pdf', mime_or_ext: 'pdf', size_bytes: 8192 },
  fast_fingerprint: 'fp-s4-pdf',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 6,
};

const officeDocxTab: DocOpenResponse = {
  doc_id: 304,
  file_id: 's4-docx',
  uri: 'file:///D:/s4/spec.docx',
  viewer_kind: 'office',
  capabilities: {
    read: true,
    search: true,
    outline: true,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'spec.docx', mime_or_ext: 'docx', size_bytes: 3072 },
  fast_fingerprint: 'fp-s4-docx',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 5,
};

const officePptxTab: DocOpenResponse = {
  doc_id: 305,
  file_id: 's4-pptx',
  uri: 'file:///D:/s4/deck.pptx',
  viewer_kind: 'office',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'deck.pptx', mime_or_ext: 'pptx', size_bytes: 6144 },
  fast_fingerprint: 'fp-s4-pptx',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 7,
};

const epubTab: DocOpenResponse = {
  doc_id: 306,
  file_id: 's4-epub',
  uri: 'file:///D:/s4/book.epub',
  viewer_kind: 'epub',
  capabilities: {
    read: true,
    search: true,
    outline: true,
    text_extract: false,
    edit: false,
    export: false,
  },
  metadata: { title: 'book.epub', mime_or_ext: 'epub', size_bytes: 9000 },
  fast_fingerprint: 'fp-s4-epub',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 8,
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
    outline: [],
    metadata: {
      title: 'S4 Manual',
      author: 'OmniView',
      subject: null,
      keywords: null,
      creator: null,
      producer: null,
      creation_date: null,
      mod_date: null,
      pdf_version: '1.7',
      permissions: 0,
      encrypted: false,
    },
    attachments: [],
  };
}

function makeEpubBook(): EpubBookInfo {
  return {
    title: 'S4 Book',
    author: 'Author',
    publisher: '',
    description: '',
    unique_identifier: '',
    language: 'en',
    page_progression: 'ltr',
    rendition_layout: 'reflowable',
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
    html: '<p>OmniView S4 search keyword alpha and beta alpha.</p>',
    css: '',
    prev_index: null,
    next_index: null,
    is_fixed_layout: false,
    linear: true,
    fixed_viewport: null,
    root: { html: {}, body: {} },
  };
}

describe('S4 unified F3/Shift+F3, Ctrl+P print, Alt+Enter properties/EXIF, and status bar division', () => {
  beforeAll(() => preloadViewers('text'), PRELOAD_TIMEOUT_MS);

  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      recentFiles: [],
      viewerStates: {},
      zenMode: false,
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

  it('DOCX & PPTX: supports F3/Shift+F3 (focus empty -> reopen with history -> step hits) and Ctrl+P print in DOCX', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({ kind: 'docx', title: 'spec.docx', format_ext: 'docx' }),
    );
    vi.spyOn(engineClient, 'officeFetchDocxHtml').mockResolvedValue(
      '<p id="ov-p-0">alpha beta alpha</p>',
    );
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});

    const slotMenu = document.createElement('div');
    document.body.appendChild(slotMenu);

    const docx = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider statusSlot={null}>
          <OfficeViewer tab={officeDocxTab} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    await screen.findByTestId('docx-content-article');

    // Ctrl+P triggers reader print and prevents default browser shell print
    const printEvt = new KeyboardEvent('keydown', {
      key: 'p',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(printEvt);
    expect(printEvt.defaultPrevented).toBe(true);
    expect(printSpy).toHaveBeenCalledTimes(1);

    // F3 when closed & empty behaves like Ctrl+F (opens search bar)
    fireEvent.keyDown(window, { key: 'F3' });
    const docxBar = await screen.findByTestId('office-search-bar');
    const docxInput = docxBar.querySelector('input')!;

    fireEvent.change(docxInput, { target: { value: 'alpha' } });
    await waitFor(() => {
      expect(docxBar).toHaveTextContent('1 / 2');
    });

    // Escape closes search bar while retaining search query; F3 reopens & steps to 2 / 2
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('office-search-bar')).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'F3' });
    const reopenedBar = await screen.findByTestId('office-search-bar');
    expect(reopenedBar).toHaveTextContent('2 / 2');

    fireEvent.keyDown(window, { key: 'F3', shiftKey: true });
    expect(reopenedBar).toHaveTextContent('1 / 2');

    docx.unmount();

    // PPTX F3 reopen & step hits
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'pptx',
        title: 'deck.pptx',
        format_ext: 'pptx',
        slide_count: 2,
        canvas_width: 960,
        canvas_height: 540,
        slides: [
          { slide_index: 0, title: 'S1' },
          { slide_index: 1, title: 'S2' },
        ],
      }),
    );
    vi.spyOn(engineClient, 'officeGetSlide').mockImplementation(async (_docId, idx) => ({
      slide_index: idx,
      title: `S${idx + 1}`,
      html: `<p>Slide ${idx + 1}</p>`,
      aspect_ratio: 16 / 9,
      canvas_width: 960,
      canvas_height: 540,
      notes: null,
    }));
    vi.spyOn(engineClient, 'officeSearchPptx').mockResolvedValue({
      hits: [
        { slide_index: 0, title: 'S1', snippet: 'Slide 1' },
        { slide_index: 1, title: 'S2', snippet: 'Slide 2' },
      ],
      total_hits: 2,
      truncated: false,
    });

    const pptx = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider statusSlot={null}>
          <OfficeViewer tab={officePptxTab} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    await screen.findByTestId('pptx-slide-stage');
    fireEvent.keyDown(window, { key: 'F3' });
    const pptxBar = await screen.findByTestId('office-search-bar');
    const pptxInput = pptxBar.querySelector('input')!;
    fireEvent.change(pptxInput, { target: { value: 'Slide' } });
    fireEvent.keyDown(pptxInput, { key: 'Enter' });
    await waitFor(() => {
      expect(pptxBar).toHaveTextContent('1 / 2');
    });

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('office-search-bar')).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'F3' });
    const reopenedPptxBar = await screen.findByTestId('office-search-bar');
    expect(reopenedPptxBar).toHaveTextContent('2 / 2');

    pptx.unmount();
    document.body.removeChild(slotMenu);
  });

  it('TextViewer: F3 reopens search bar and re-runs history query after Escape', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    let emitEvent: ((evt: EngineEventPayload) => void) | undefined;
    vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async (cb) => {
      emitEvent = cb;
      return () => {};
    });
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 2,
      buckets: [],
      sampled: false,
      level_counts: { error: 1, warn: 0, info: 1, debug: 0, other: 0 },
      has_timestamps: false,
      has_stack_traces: false,
    });
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      file_size: 2048,
      total_lines: 2,
      is_markdown: false,
      is_csv: false,
      indexing_complete: true,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 2,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, text: 'ERROR first issue', truncated: false, total_line_bytes: 17 },
        { line_number: 1, byte_offset: 18, text: 'ERROR second issue', truncated: false, total_line_bytes: 18 },
      ],
    });
    const textSearchSpy = vi.spyOn(engineClient, 'textSearch').mockImplementation(async (_docId, _q, _cs, reqId) => {
      emitEvent?.({
        event: 'search_hit_batch',
        doc_id: txtTab.doc_id,
        request_id: reqId,
        anchors: [
          { kind: 'text_byte_range', start_byte: 0, end_byte: 5, line_hint: 0 },
          { kind: 'text_byte_range', start_byte: 18, end_byte: 23, line_hint: 1 },
        ],
      });
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={txtTab} />
      </I18nextProvider>,
    );

    await screen.findByText('ERROR first issue');

    // Empty search -> F3 opens search bar
    fireEvent.keyDown(window, { key: 'F3' });
    const input = await screen.findByPlaceholderText('Find in document...');
    fireEvent.change(input, { target: { value: 'ERROR' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(textSearchSpy).toHaveBeenCalledTimes(1));

    // Close search bar with Escape -> press F3 -> reopens and restores 'ERROR'
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('text-search-filter-bar')).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'F3' });
    expect(await screen.findByTestId('text-search-filter-bar')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Find in document...')).toHaveValue('ERROR');
    await waitFor(() => expect(textSearchSpy).toHaveBeenCalledTimes(2));
  });

  it('PDF: supports F3 reopening with history query and Alt+Enter toggling PdfPropertiesModal', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(makePdfInfo());
    const pdfSearchSpy = vi.spyOn(engineClient, 'pdfSearchDetailed').mockResolvedValue({
      total_matches: 2,
      matches: [
        {
          page_index: 0,
          rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.05 }],
          snippet_before: '',
          snippet_match: 'alpha',
          snippet_after: ' 1',
        },
        {
          page_index: 1,
          rects: [{ x: 0.1, y: 0.2, w: 0.2, h: 0.05 }],
          snippet_before: '',
          snippet_match: 'alpha',
          snippet_after: ' 2',
        },
      ],
      truncated: false,
      scanned_no_text: false,
    });

    const slotMenu = document.createElement('div');
    document.body.appendChild(slotMenu);

    const pdf = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider statusSlot={null}>
          <PdfViewer tab={pdfTab} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    await screen.findByTestId('pdf-view-menu-btn');

    // Alt+Enter opens & closes PdfPropertiesModal
    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    expect(await screen.findByTestId('pdf-properties-modal')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('pdf-properties-modal')).not.toBeInTheDocument();

    // F3 opens bar, searches, closes via Escape, then F3 reopens & re-runs query
    fireEvent.keyDown(window, { key: 'F3' });
    const searchInput = (await screen.findByTestId('pdf-search-bar')).querySelector('input')!;
    fireEvent.change(searchInput, { target: { value: 'alpha' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => expect(pdfSearchSpy).toHaveBeenCalledTimes(1));

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('pdf-search-bar')).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'F3' });
    expect(await screen.findByTestId('pdf-search-bar')).toBeInTheDocument();
    await waitFor(() => expect(pdfSearchSpy).toHaveBeenCalledTimes(2));

    pdf.unmount();
    document.body.removeChild(slotMenu);
  });

  it('EPUB: supports F3/Shift+F3, Ctrl+P frame print, and Alt+Enter properties modal from inside iframe', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(makeEpubBook());
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(makeEpubChapter());
    const epubSearchSpy = vi.spyOn(engineClient, 'epubSearch').mockResolvedValue({
      hits: [
        {
          spine_index: 0,
          chapter_title: 'Chapter 1',
          block_index: 0,
          occurrence_in_block: 0,
          char_offset: 20,
          snippet: 'alpha 1',
          match_text: 'alpha',
          cfi: 'epubcfi(/6/2!/4/2/1:20)',
        },
        {
          spine_index: 0,
          chapter_title: 'Chapter 1',
          block_index: 0,
          occurrence_in_block: 1,
          char_offset: 34,
          snippet: 'alpha 2',
          match_text: 'alpha',
          cfi: 'epubcfi(/6/2!/4/2/1:34)',
        },
      ],
      truncated: false,
      total_hits: 1,
      scanned_chapters: 1,
      cancelled: false,
      regex_invalid: false,
    });

    const slotMenu = document.createElement('div');
    document.body.appendChild(slotMenu);

    const epub = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider statusSlot={null}>
          <EpubViewer tab={epubTab} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    const article = await frameScreen.findByTestId('epub-chapter-article');
    const frameWin = article.ownerDocument.defaultView!;
    const framePrintSpy = vi.spyOn(frameWin, 'print').mockImplementation(() => {});

    // Ctrl+P inside iframe triggers reader print
    const printEvt = new KeyboardEvent('keydown', {
      key: 'p',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    frameWin.document.dispatchEvent(printEvt);
    expect(printEvt.defaultPrevented).toBe(true);
    expect(framePrintSpy).toHaveBeenCalledTimes(1);

    // Alt+Enter inside iframe opens EpubPropertiesModal
    fireEvent.keyDown(frameWin.document, { key: 'Enter', altKey: true });
    expect(await screen.findByTestId('epub-properties-modal')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('epub-properties-modal')).not.toBeInTheDocument();

    // F3 opens bar, searches, closes via Escape, then F3 restores & re-runs query
    fireEvent.keyDown(frameWin.document, { key: 'F3' });
    const epubSearchInput = await screen.findByTestId('epub-search-input');
    fireEvent.change(epubSearchInput, { target: { value: 'alpha' } });
    await waitFor(() => expect(epubSearchSpy).toHaveBeenCalledTimes(1));

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('epub-search-bar')).not.toBeInTheDocument();

    fireEvent.keyDown(frameWin.document, { key: 'F3' });
    expect(await screen.findByTestId('epub-search-bar')).toBeInTheDocument();
    expect(screen.getByTestId('epub-search-input')).toHaveValue('alpha');
    await waitFor(() => expect(epubSearchSpy).toHaveBeenCalledTimes(2));

    epub.unmount();
    document.body.removeChild(slotMenu);
  });

  it('ImageViewer: Alt+Enter toggles EXIF sidebar without leaving alt-eyedropper pill active', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 1000,
      height: 800,
      format: 'JPEG',
      color_space: 'Rgb8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: false,
      file_size: 4096,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 1000,
      preview_height: 800,
      exif: {
        orientation: 1,
        camera_make: 'OmniCam',
        camera_model: 'S4',
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    });
    mockImageSiblings([]);

    render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer tab={imageTab} onNavigateUri={vi.fn()} />
      </I18nextProvider>,
    );

    await screen.findByText(/1000 × 800 · JPEG/);
    expect(screen.queryByTestId('image-exif-sidebar')).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    expect(await screen.findByTestId('image-exif-sidebar')).toBeInTheDocument();
    expect(screen.queryByTestId('image-eyedropper-pill')).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    expect(screen.queryByTestId('image-exif-sidebar')).not.toBeInTheDocument();
  });

  it('App statusbar enforces fixed left metadata (Format | Size | Open ms) with responsive narrow-window degradation classes', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 1,
      buckets: [],
      sampled: false,
      level_counts: { error: 0, warn: 0, info: 1, debug: 0, other: 0 },
      has_timestamps: false,
      has_stack_traces: false,
    });
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      file_size: 2048,
      total_lines: 1,
      is_markdown: false,
      is_csv: false,
      indexing_complete: true,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [{ line_number: 0, byte_offset: 0, text: 'status row', truncated: false, total_line_bytes: 10 }],
    });

    useAppStore.setState({ tabs: [txtTab], activeDocId: txtTab.doc_id });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    const statusBar = await screen.findByTestId('app-statusbar');
    await screen.findByText('status row');

    expect(statusBar).toHaveTextContent('LOG');
    const openMs = screen.getByTestId('status-open-ms');
    expect(openMs).toHaveClass('hidden', 'sm:inline');
    expect(screen.getByTestId('contextual-status-slot')).toHaveClass('min-w-0');
  });
});
