import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OfficeViewer } from '../components/OfficeViewer';
import { ShellSlotsProvider } from '../components/ShellSlots';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import type { OfficeDocumentInfo, SheetRangeResponse } from '../types/office';
import { getViewportFitController } from '../utils/viewportFitRegistry';

const baseOfficeTab: DocOpenResponse = {
  doc_id: 40,
  file_id: 'off-1',
  uri: 'file:///D:/offices/workbook_sample.xlsx',
  viewer_kind: 'office',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: {
    title: 'workbook_sample.xlsx',
    mime_or_ext: 'xlsx',
    size_bytes: 2093,
  },
  fast_fingerprint: 'fp-office',
  canonical_key: null,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 8,
};

function makeOfficeInfo(overrides: Partial<OfficeDocumentInfo>): OfficeDocumentInfo {
  return {
    kind: 'spreadsheet',
    title: 'workbook_sample.xlsx',
    format_ext: 'xlsx',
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

function makeSheetRange(overrides: Partial<SheetRangeResponse>): SheetRangeResponse {
  const rows = overrides.rows ?? [];
  return {
    sheet_index: 0,
    sheet_name: 'Sheet1',
    total_rows: rows.length,
    total_cols: rows[0]?.length ?? 0,
    row_start: 0,
    col_start: 0,
    rows,
    cell_types: rows.map((r) => r.map(() => 1)),
    cell_styles: rows.map((r) => r.map(() => 0)),
    styles: [],
    formulas: [],
    merges: [],
    col_widths: [],
    row_heights: [],
    freeze_rows: 0,
    freeze_cols: 0,
    ...overrides,
  };
}

describe('OfficeViewer component', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      viewerStates: {},
    });
  });

  it('renders spreadsheet Canvas grid, multi-sheet switching, formulas, sheet search, selection stats, and copy', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'spreadsheet',
        sheets: [
          { index: 0, name: 'Summary', row_count: 3, col_count: 4, hidden: false },
          { index: 1, name: 'Metrics', row_count: 3, col_count: 2, hidden: false },
          { index: 2, name: 'Hidden', row_count: 1, col_count: 1, hidden: true },
        ],
      }),
    );
    const openDefaultSpy = vi
      .spyOn(engineClient, 'openWithDefaultApp')
      .mockResolvedValue(undefined);
    const rangeSpy = vi
      .spyOn(engineClient, 'officeSheetRange')
      .mockImplementation(async (_docId, sheetIdx) =>
        sheetIdx === 0
          ? makeSheetRange({
              sheet_index: 0,
              sheet_name: 'Summary',
              total_rows: 3,
              total_cols: 4,
              rows: [
                ['Category', 'Title', 'Count', 'Ratio'],
                ['Finance', '财务概览', '1280', '96.0%'],
                ['Total', 'All', '1280', '96.0%'],
              ],
              cell_types: [
                [1, 1, 1, 1],
                [1, 1, 2, 2],
                [1, 1, 2, 2],
              ],
              formulas: [{ row: 2, col: 2, formula: 'SUM(C2:C2)' }],
              freeze_rows: 1,
            })
          : makeSheetRange({
              sheet_index: 1,
              sheet_name: 'Metrics',
              total_rows: 3,
              total_cols: 2,
              rows: [
                ['Metric', 'Value'],
                ['ColdStartMs', '180'],
              ],
            }),
      );
    const searchSpy = vi.spyOn(engineClient, 'officeSearchSheet').mockResolvedValue({
      hits: [{ row: 1, col: 2, value: '1280' }],
      total_hits: 1,
      truncated: false,
    });

    const slotMenu = document.createElement('div');
    const slotStatus = document.createElement('div');
    document.body.appendChild(slotMenu);
    document.body.appendChild(slotStatus);

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider menuSlot={slotMenu} statusSlot={slotStatus}>
          <OfficeViewer
            tab={{
              ...baseOfficeTab,
              last_anchor: { kind: 'spreadsheet_cell', sheet: 'Summary', row: 1, col: 1 },
            }}
          />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    expect(await screen.findByTestId('office-sheet-canvas')).toBeInTheDocument();
    expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('B2');
    expect(await screen.findByText('财务概览')).toBeInTheDocument();

    // Open search bar (Ctrl+F / shell Find) and search inside active sheet
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchBar = await screen.findByTestId('office-search-bar');
    const searchInput = searchBar.querySelector('input')!;
    fireEvent.change(searchInput, { target: { value: '1280' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => {
      expect(searchSpy).toHaveBeenCalledWith(40, 0, '1280', false, 500);
    });
    expect(searchBar).toHaveTextContent('1 / 1');
    expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('C2');

    // Close search bar so focus returns from <input>, then ArrowDown moves to C3 (formula cell), Shift+ArrowUp selects C2:C3 (multi-cell stats)
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    searchInput.blur();
    const rangeCallsBeforeSelect = rangeSpy.mock.calls.length;
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(await screen.findByTestId('office-cell-formula')).toHaveTextContent('SUM(C2:C2)');
    expect(rangeSpy.mock.calls.length).toBe(rangeCallsBeforeSelect);
    fireEvent.keyDown(window, { key: 'ArrowUp', shiftKey: true });
    expect(await screen.findByTestId('office-selection-stats')).toHaveTextContent('2,560');
    expect(rangeSpy.mock.calls.length).toBe(rangeCallsBeforeSelect);

    // Switch sheet; default app action lives in shell File/Context menus, not in Spreadsheet toolbar
    fireEvent.click(screen.getByText('Metrics'));
    expect(await screen.findByText('Metric')).toBeInTheDocument();
    expect(rangeSpy).toHaveBeenCalledWith(40, 1, 0, expect.any(Number), 0, expect.any(Number));
    expect(screen.queryByTestId('office-open-default-btn')).not.toBeInTheDocument();
    expect(openDefaultSpy).not.toHaveBeenCalled();

    unmount();
    document.body.removeChild(slotMenu);
    document.body.removeChild(slotStatus);
  });

  it('renders DOCX with collapsed edge-arrow TOC toggle, search, zoom, print button, and default app', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'docx',
        title: 'document_sample.docx',
        format_ext: 'docx',
        has_complex_elements: true,
        docx_outline: [{ title: 'Overview Heading', level: 1, paragraph_index: 0 }],
        docx_page_layout: {
          width_px: 794,
          height_px: 1123,
          margin_top_px: 96,
          margin_right_px: 96,
          margin_bottom_px: 96,
          margin_left_px: 96,
          landscape: false,
        },
      }),
    );
    const fetchDocxSpy = vi
      .spyOn(engineClient, 'officeFetchDocxHtml')
      .mockResolvedValue(
        '<h1 id="ov-p-0">Overview Heading</h1><p id="ov-p-1">Rich paragraph <img data-ov-media="img_rIdImg1" alt=""/></p>',
      );
    const openDefaultSpy = vi
      .spyOn(engineClient, 'openWithDefaultApp')
      .mockResolvedValue(undefined);
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});

    const slotMenu = document.createElement('div');
    document.body.appendChild(slotMenu);

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider menuSlot={slotMenu} statusSlot={null}>
          <OfficeViewer
            tab={{ ...baseOfficeTab, doc_id: 41, uri: 'file:///D:/offices/document.docx' }}
          />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    const article = await screen.findByTestId('docx-content-article');
    expect(screen.queryByTestId('docx-outline-sidebar')).not.toBeInTheDocument();
    expect(screen.getByTestId('office-complex-notice')).toBeInTheDocument();
    expect(fetchDocxSpy).toHaveBeenCalledWith(41, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    const img = article.querySelector('img');
    expect(img?.getAttribute('src')).toMatch(/\/office\/41\/media\/img_rIdImg1\?s=/);

    // Edge-arrow toggle opens TOC sidebar; Escape closes it
    fireEvent.click(screen.getByTestId('docx-toc-toggle-btn'));
    expect(await screen.findByTestId('docx-outline-sidebar')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('docx-outline-sidebar').parentElement!, { key: 'Escape' });
    expect(screen.queryByTestId('docx-outline-sidebar')).not.toBeInTheDocument();

    // Font zoom in via Ctrl+= and shell View controller reset
    fireEvent.keyDown(window, { key: '=', ctrlKey: true });
    expect(parseFloat(article.style.fontSize)).toBeCloseTo(15.4, 2);
    const docxCtrl = getViewportFitController(41);
    expect(docxCtrl?.getZoomLabel?.()).toBe('110%');
    act(() => {
      docxCtrl?.resetZoom?.();
    });
    expect(parseFloat(article.style.fontSize)).toBeCloseTo(14, 2);

    // Print via shell File controller invokes printReaderArticle('office')
    docxCtrl?.print?.();
    expect(printSpy).toHaveBeenCalled();

    // DOCX DOM search (via Ctrl+F / shell Find)
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const docxSearchBar = await screen.findByTestId('office-search-bar');
    const docxInput = docxSearchBar.querySelector('input')!;
    fireEvent.change(docxInput, { target: { value: 'Rich' } });
    await waitFor(() => {
      expect(docxSearchBar).toHaveTextContent('1 / 1');
    });

    expect(screen.queryByTestId('office-open-default-btn')).not.toBeInTheDocument();
    expect(openDefaultSpy).not.toHaveBeenCalled();

    unmount();
    document.body.removeChild(slotMenu);
  });

  it('renders PPTX scaled canvas, notes, search, F5 presentation mode, and legacy .doc boundary card', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'pptx',
        title: 'slides_sample.pptx',
        format_ext: 'pptx',
        slide_count: 2,
        canvas_width: 960,
        canvas_height: 540,
        slides: [
          { slide_index: 0, title: 'Deck Intro' },
          { slide_index: 1, title: 'Summary Slide' },
        ],
        aspect_ratio: 16 / 9,
      }),
    );
    vi.spyOn(engineClient, 'officeGetSlide').mockImplementation(async (_docId, idx) => ({
      slide_index: idx,
      title: idx === 0 ? 'Deck Intro' : 'Summary Slide',
      html: `<h2 class="ov-slide-title">${idx === 0 ? 'Deck Intro' : 'Summary Slide'}</h2>`,
      aspect_ratio: 16 / 9,
      canvas_width: 960,
      canvas_height: 540,
      notes: idx === 0 ? 'Speaker hint slide 1' : null,
    }));
    const searchPptxSpy = vi.spyOn(engineClient, 'officeSearchPptx').mockResolvedValue({
      hits: [{ slide_index: 1, title: 'Summary Slide', snippet: 'Summary Slide' }],
      total_hits: 1,
      truncated: false,
    });
    const openDefaultSpy = vi
      .spyOn(engineClient, 'openWithDefaultApp')
      .mockResolvedValue(undefined);

    const slotMenu = document.createElement('div');
    document.body.appendChild(slotMenu);

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider menuSlot={slotMenu} statusSlot={null}>
          <OfficeViewer
            tab={{ ...baseOfficeTab, doc_id: 42, uri: 'file:///D:/offices/slides.pptx' }}
          />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    expect(await screen.findByTestId('pptx-slide-stage')).toBeInTheDocument();
    expect(screen.getByText('Slide 1 / 2')).toBeInTheDocument();

    // Shell zoom controller & zoom shortcut
    const pptxCtrl = getViewportFitController(42);
    expect(pptxCtrl?.getZoomLabel?.()).toBe('100%');
    act(() => {
      pptxCtrl?.zoomIn?.();
    });
    expect(pptxCtrl?.getZoomLabel?.()).toBe('115%');
    act(() => {
      pptxCtrl?.fitPage?.();
    });
    expect(pptxCtrl?.getZoomLabel?.()).toBe('100%');

    // Notes drawer
    fireEvent.click(screen.getByTestId('pptx-notes-btn'));
    expect(await screen.findByTestId('pptx-speaker-notes')).toHaveTextContent('Speaker hint slide 1');

    // Presentation overlay (direct toolbar icon) & Esc exit
    fireEvent.click(screen.getByTestId('pptx-present-btn'));
    expect(await screen.findByTestId('pptx-presentation-overlay')).toBeInTheDocument();
    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(screen.queryByTestId('pptx-presentation-overlay')).not.toBeInTheDocument();

    // Slide search jumps to Slide 2 (via Ctrl+F / shell Find)
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const pptxSearchBar = await screen.findByTestId('office-search-bar');
    const pptxInput = pptxSearchBar.querySelector('input')!;
    fireEvent.change(pptxInput, { target: { value: 'Summary' } });
    fireEvent.keyDown(pptxInput, { key: 'Enter' });
    await waitFor(() => {
      expect(searchPptxSpy).toHaveBeenCalledWith(42, 'Summary', false, 200);
    });
    expect(await screen.findByText('Slide 2 / 2')).toBeInTheDocument();

    expect(screen.queryByTestId('office-open-default-btn')).not.toBeInTheDocument();
    expect(openDefaultSpy).not.toHaveBeenCalled();
    unmount();
    document.body.removeChild(slotMenu);

    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'legacy_unsupported',
        title: 'legacy_sample.doc',
        format_ext: 'doc',
        has_complex_elements: true,
      }),
    );

    render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer
          tab={{ ...baseOfficeTab, doc_id: 43, uri: 'file:///D:/offices/legacy.doc' }}
        />
      </I18nextProvider>,
    );
    expect(await screen.findByTestId('office-legacy-card')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('office-open-default-btn'));
    expect(openDefaultSpy).toHaveBeenCalledWith('file:///D:/offices/legacy.doc');
  });

  it('displays honest truncated search badge in both SpreadsheetCanvasView and PptxStageView', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    // 1) Spreadsheet truncated search
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'spreadsheet',
        sheets: [{ index: 0, name: 'BigSheet', row_count: 500, col_count: 2, hidden: false }],
      }),
    );
    vi.spyOn(engineClient, 'officeSheetRange').mockResolvedValue({
      sheet_index: 0,
      sheet_name: 'BigSheet',
      total_rows: 500,
      total_cols: 2,
      row_start: 0,
      col_start: 0,
      rows: [['Item 1', '10']],
      cell_types: [[1, 2]],
      cell_styles: [[0, 0]],
      styles: [],
      formulas: [],
      merges: [],
      col_widths: [100, 80],
      row_heights: [24],
      freeze_rows: 0,
      freeze_cols: 0,
    });
    vi.spyOn(engineClient, 'officeSearchSheet').mockResolvedValue({
      hits: [
        { row: 0, col: 0, value: 'Item 1' },
        { row: 1, col: 0, value: 'Item 2' },
      ],
      total_hits: 840,
      truncated: true,
    });

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={{ ...baseOfficeTab, doc_id: 51 }} />
      </I18nextProvider>,
    );
    await screen.findByTestId('office-sheet-scroller');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const sheetSearchBar = await screen.findByTestId('office-search-bar');
    const sheetInput = sheetSearchBar.querySelector('input')!;
    fireEvent.change(sheetInput, { target: { value: 'Item' } });
    fireEvent.keyDown(sheetInput, { key: 'Enter' });
    const sheetBadge = await screen.findByTestId('office-search-truncated');
    expect(sheetBadge).toHaveTextContent('2 of 840 shown');
    unmount();

    // 2) PPTX truncated search
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'pptx',
        title: 'big_deck.pptx',
        format_ext: 'pptx',
        slide_count: 1,
        slides: [{ slide_index: 0, title: 'Slide 1' }],
      }),
    );
    vi.spyOn(engineClient, 'officeGetSlide').mockResolvedValue({
      slide_index: 0,
      title: 'Slide 1',
      html: '<p>Deck match</p>',
      aspect_ratio: 16 / 9,
      canvas_width: 960,
      canvas_height: 540,
      notes: null,
    });
    vi.spyOn(engineClient, 'officeSearchPptx').mockResolvedValue({
      hits: [{ slide_index: 0, title: 'Slide 1', snippet: 'Deck match' }],
      total_hits: 320,
      truncated: true,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer
          tab={{ ...baseOfficeTab, doc_id: 52, uri: 'file:///D:/offices/big_deck.pptx' }}
        />
      </I18nextProvider>,
    );
    await screen.findByTestId('pptx-slide-stage');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const pptxBar = await screen.findByTestId('office-search-bar');
    const pptxInput = pptxBar.querySelector('input')!;
    fireEvent.change(pptxInput, { target: { value: 'Deck' } });
    fireEvent.keyDown(pptxInput, { key: 'Enter' });
    const pptxBadge = await screen.findByTestId('office-search-truncated');
    expect(pptxBadge).toHaveTextContent('1 of 320 shown');
  });
  it('shows info error with retry instead of infinite loading', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const infoSpy = vi
      .spyOn(engineClient, 'officeGetInfo')
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(
        makeOfficeInfo({
          kind: 'legacy_unsupported',
          title: 'legacy_sample.doc',
          format_ext: 'doc',
          has_complex_elements: true,
        }),
      );
    render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={{ ...baseOfficeTab, doc_id: 61 }} />
      </I18nextProvider>,
    );
    expect(await screen.findByTestId('office-info-error')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('office-info-retry'));
    expect(await screen.findByTestId('office-legacy-card')).toBeInTheDocument();
    expect(infoSpy).toHaveBeenCalledTimes(2);
  });

  it('clears stale slide and shows slide error with retry on failure', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'pptx',
        slide_count: 2,
        canvas_width: 960,
        canvas_height: 540,
        slides: [
          { slide_index: 0, title: 'First' },
          { slide_index: 1, title: 'Second' },
        ],
      }),
    );
    let secondAttempts = 0;
    vi.spyOn(engineClient, 'officeGetSlide').mockImplementation(async (_docId, idx) => {
      if (idx === 1) {
        secondAttempts += 1;
        if (secondAttempts === 1) throw new Error('slide failed');
      }
      return {
        slide_index: idx,
        title: idx === 0 ? 'First' : 'Second',
        html: `<p>${idx === 0 ? 'FirstBody' : 'SecondBody'}</p>`,
        aspect_ratio: 16 / 9,
        canvas_width: 960,
        canvas_height: 540,
        notes: null,
      };
    });
    render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={{ ...baseOfficeTab, doc_id: 62 }} />
      </I18nextProvider>,
    );
    expect(await screen.findByText('FirstBody')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Second'));
    expect(await screen.findByTestId('office-slide-error')).toBeInTheDocument();
    expect(screen.queryByText('FirstBody')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('office-slide-retry'));
    expect(await screen.findByText('SecondBody')).toBeInTheDocument();
  });

  it('sheet search race: stale response cannot overwrite newer query; Enter after editing re-searches', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'spreadsheet',
        sheets: [{ index: 0, name: 'S1', row_count: 5, col_count: 2, hidden: false }],
      }),
    );
    vi.spyOn(engineClient, 'officeSheetRange').mockResolvedValue(
      makeSheetRange({ total_rows: 5, total_cols: 2, rows: [['A', 'B']] }),
    );
    let resolveFirst: ((v: { hits: { row: number; col: number; value: string }[]; total_hits: number; truncated: boolean }) => void) | null =
      null;
    const searchSpy = vi
      .spyOn(engineClient, 'officeSearchSheet')
      .mockImplementation((_docId, _sheet, q) => {
        if (q === 'first') {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({
          hits: [{ row: 3, col: 1, value: 'second-hit' }],
          total_hits: 1,
          truncated: false,
        });
      });
    render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={{ ...baseOfficeTab, doc_id: 63 }} />
      </I18nextProvider>,
    );
    await screen.findByTestId('office-sheet-scroller');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const bar = await screen.findByTestId('office-search-bar');
    const input = bar.querySelector('input')!;
    fireEvent.change(input, { target: { value: 'first' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(searchSpy).toHaveBeenCalledWith(63, 0, 'first', false, 500));
    // Edit query and press Enter: must run a new search, not jump old hits.
    fireEvent.change(input, { target: { value: 'second' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(searchSpy).toHaveBeenCalledWith(63, 0, 'second', false, 500));
    await waitFor(() => expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('B4'));
    // Late first response must not overwrite the second query's result.
    await act(async () => {
      resolveFirst?.({
        hits: [{ row: 0, col: 0, value: 'first-hit' }],
        total_hits: 1,
        truncated: false,
      });
    });
    expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('B4');
  });

  it('sheet range and search failures surface errors; copy failure is not reported as copied', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'spreadsheet',
        sheets: [{ index: 0, name: 'S1', row_count: 5, col_count: 2, hidden: false }],
      }),
    );
    const rangeSpy = vi
      .spyOn(engineClient, 'officeSheetRange')
      .mockRejectedValueOnce(new Error('range failed'))
      .mockResolvedValue(makeSheetRange({ total_rows: 5, total_cols: 2, rows: [['A', 'B']] }));
    vi.spyOn(engineClient, 'officeSearchSheet').mockRejectedValue(new Error('search failed'));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    });
    const slotMenu = document.createElement('div');
    document.body.appendChild(slotMenu);
    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider menuSlot={slotMenu} statusSlot={null}>
          <OfficeViewer tab={{ ...baseOfficeTab, doc_id: 64 }} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );
    expect(await screen.findByTestId('office-range-error')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('office-range-retry'));
    await waitFor(() => expect(rangeSpy.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() =>
      expect(screen.queryByTestId('office-range-error')).not.toBeInTheDocument(),
    );

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const bar = await screen.findByTestId('office-search-bar');
    const input = bar.querySelector('input')!;
    fireEvent.change(input, { target: { value: 'nope' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByTestId('office-search-error')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('xlsx-copy-cell-btn'));
    expect(await screen.findByTestId('office-copy-notice')).toHaveTextContent('Copy failed');
    unmount();
    document.body.removeChild(slotMenu);
  });

  it('pptx search failure surfaces an error in the search bar', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'pptx',
        slide_count: 1,
        canvas_width: 960,
        canvas_height: 540,
        slides: [{ slide_index: 0, title: '' }],
      }),
    );
    vi.spyOn(engineClient, 'officeGetSlide').mockResolvedValue({
      slide_index: 0,
      title: '',
      html: '<p>Body</p>',
      aspect_ratio: 16 / 9,
      canvas_width: 960,
      canvas_height: 540,
      notes: null,
    });
    vi.spyOn(engineClient, 'officeSearchPptx').mockRejectedValue(new Error('nope'));
    render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={{ ...baseOfficeTab, doc_id: 65 }} />
      </I18nextProvider>,
    );
    await screen.findByTestId('pptx-slide-stage');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const bar = await screen.findByTestId('office-search-bar');
    const input = bar.querySelector('input')!;
    fireEvent.change(input, { target: { value: 'x' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByTestId('office-search-error')).toBeInTheDocument();
  });

});
