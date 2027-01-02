import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OfficeViewer } from '../components/OfficeViewer';
import { ShellSlotsProvider } from '../components/ShellSlots';
import {
  findDataEdgeCell,
  parseA1Reference,
  wrapCanvasTextLines,
} from '../components/office/officeHelpers';
import {
  CHUNK_COLS,
  CHUNK_ROWS,
  SpreadsheetChunkCache,
  computeRequiredSpreadsheetChunks,
} from '../components/office/spreadsheetCache';
import { initI18nWithManifest } from '../i18n';
import { docClient } from '../services/docClient';
import { engineClient } from '../services/engineClient';
import {
  notifySourceChangedBlocked,
  resetExternalChangeRegistryForTests,
} from '../services/externalChangeRegistry';
import { useAppStore } from '../store/appStore';
import { printCapability } from '../viewers/printCapability';
import type { DocOpenResponse } from '../types/engine';
import type { OfficeDocumentInfo, SheetRangeResponse } from '../types/office';
import { zoomFitCapability } from '../viewers/zoomFitCapability';
import { flushViewerState } from '../utils/viewerFlush';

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
  identity_verified: false,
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
    vi.spyOn(engineClient, 'officeCellFormula').mockResolvedValue(null);
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      viewerStates: {},
    });
  });

  it('FILE-03: Alt+Enter opens generic properties for Office, respecting editable targets', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'legacy_unsupported',
        title: 'legacy_sample.doc',
        format_ext: 'doc',
        has_complex_elements: true,
      }),
    );
    const statusSpy = vi.spyOn(docClient, 'docGetResourceStatus').mockResolvedValue({
      doc_id: 40,
      content_generation: 1,
      availability: 'available',
      read_access: 'available',
      size_bytes: 2093,
      modified_at: null,
      created_at: null,
      capabilities: {
        live_stat: true,
        immutable_snapshot: false,
        bounded_sampling: true,
        object_identity: true,
        source_revision: false,
      },
      change: 'no_change_observed',
      continuity_verified: true,
    });
    vi.spyOn(docClient, 'requestCancel').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={baseOfficeTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByTestId('office-legacy-card')).toBeInTheDocument();

    const input = document.createElement('input');
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: 'Enter', altKey: true, bubbles: true });
    expect(screen.queryByTestId('doc-properties-modal')).not.toBeInTheDocument();
    input.remove();

    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    expect(await screen.findByTestId('doc-properties-modal')).toBeInTheDocument();
    await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByTestId('doc-properties-modal')).not.toBeInTheDocument(),
    );
  });

  it('shows values while formulas are pending and cancels stale cell, sheet and unmount requests', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(makeOfficeInfo({ sheets: ['One','Two'].map((name, index) => ({ name, index, row_count: 2, col_count: 2, hidden: false })) }));
    vi.spyOn(engineClient, 'officeSheetRange').mockImplementation(async (_d, sheet) => makeSheetRange({
      sheet_index: sheet, rows: sheet ? [['Next', 'Sheet2']] : [['First', 'Second']],
    }));
    const pending: Array<(s: string) => void> = [];
    const formula = vi.mocked(engineClient.officeCellFormula).mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    const cancel = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    const { unmount } = render(<I18nextProvider i18n={i18n}><OfficeViewer tab={baseOfficeTab} /></I18nextProvider>);
    await waitFor(() => expect(formula).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('office-cell-value')).toHaveTextContent('First');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(screen.getByTestId('office-cell-value')).toHaveTextContent('Second');
    await waitFor(() => expect(formula).toHaveBeenCalledTimes(2));
    expect(cancel).toHaveBeenCalledWith(formula.mock.calls[0][4]);
    await act(async () => pending[0]('=OLD_CELL'));
    expect(screen.queryByTestId('office-cell-formula')).toBeNull();
    fireEvent.click(screen.getByText('Two'));
    await waitFor(() => expect(formula).toHaveBeenCalledTimes(3));
    expect(cancel).toHaveBeenCalledWith(formula.mock.calls[1][4]);
    await act(async () => pending[2]('=CURRENT'));
    await act(async () => pending[1]('=OLD_SHEET'));
    expect(screen.getByTestId('office-cell-formula')).toHaveTextContent('=CURRENT');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => expect(formula).toHaveBeenCalledTimes(4));
    unmount();
    expect(cancel).toHaveBeenCalledWith(formula.mock.calls[3][4]);
    await act(async () => pending[3]('=CLOSED'));
  });

  it('copies and summarizes projected rows beyond the initial sheet cache in display order', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(makeOfficeInfo({
      sheets: [{ name: 'Sheet1', index: 0, row_count: 402, col_count: 1, hidden: false }],
    }));
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'officeSheetRange').mockResolvedValue(makeSheetRange({
      total_rows: 402, rows: [['20'], ['30']],
    }));
    const project = vi.spyOn(engineClient, 'officeProjectSheet').mockResolvedValue({
      row_map: [401, 0, 1], blocked_by_merge: false,
    });
    const range = vi.spyOn(engineClient, 'officeProjectedRange').mockResolvedValue(makeSheetRange({
      total_rows: 402, rows: [['10'], ['20'], ['30']],
    }));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<I18nextProvider i18n={i18n}><OfficeViewer tab={baseOfficeTab} /></I18nextProvider>);
    await waitFor(() => expect(screen.getByTestId('office-cell-value')).toHaveTextContent('20'));
    fireEvent.click(screen.getByTestId('office-sort-asc-btn'));
    await waitFor(() => expect(range).toHaveBeenCalled());
    expect(project.mock.calls[0][1]).toMatchObject({ sort_col: 0, descending: false });
    expect(range.mock.calls[0][1].physical_rows).toEqual([401, 0, 1]);
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('A402');
    expect(screen.getByTestId('office-cell-value')).toHaveTextContent('10');
    fireEvent.keyDown(window, { key: 'ArrowDown', shiftKey: true });
    expect(await screen.findByTestId('office-selection-stats')).toHaveTextContent('30');
    fireEvent.click(screen.getByTestId('xlsx-copy-cell-btn'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('10\n20'));
    fireEvent.click(screen.getByTestId('office-sort-reset-btn'));
    await waitFor(() => expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('A402'));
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
    vi.mocked(engineClient.officeCellFormula).mockImplementation(async (_doc, sheet, r, c) =>
      sheet === 0 && r === 2 && c === 2 ? '=SUM(C2:C2)' : null);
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
        <ShellSlotsProvider statusSlot={slotStatus}>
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
      expect(searchSpy).toHaveBeenCalledWith(40, 0, '1280', false, 500, expect.any(Number));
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
    expect(rangeSpy).toHaveBeenCalledWith(40, 1, 0, expect.any(Number), 0, expect.any(Number), false);
    expect(screen.queryByTestId('office-open-default-btn')).not.toBeInTheDocument();
    expect(openDefaultSpy).not.toHaveBeenCalled();

    unmount();
    document.body.removeChild(slotMenu);
    document.body.removeChild(slotStatus);
  });

  it.each(['search', 'print'])('loads offscreen DOCX paragraphs on demand for %s', async (action) => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(makeOfficeInfo({
      kind: 'docx', format_ext: 'docx', title: 'large.docx',
    }));
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'officeGetDocxBlocks').mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => ({
        block_id: i, elem_start: i, elem_end: i + 1, para_start: i, para_end: i + 1, estimated_height_px: 800,
      })),
    );
    vi.spyOn(engineClient, 'officeRenderDocxChunk').mockImplementation(async (_, i) => ({
      block_start: i, block_count: 1, html: '<p>First window</p>',
    }));
    const fetchFull = vi.spyOn(engineClient, 'officeFetchDocxHtml').mockResolvedValue(
      '<p id="ov-p-0">First window</p><p id="ov-p-9">LastParagraph</p>',
    );
    const print = vi.spyOn(window, 'print').mockImplementation(() => {
      expect(document.querySelector('[data-ov-print-root]')).toHaveTextContent('LastParagraph');
    });
    render(<I18nextProvider i18n={i18n}><OfficeViewer tab={{ ...baseOfficeTab, doc_id: 41 }} /></I18nextProvider>);
    expect(await screen.findByTestId('docx-chunk-0')).toHaveTextContent('First window');
    expect(screen.queryByTestId('docx-chunk-9')).toBeNull();
    expect(fetchFull).not.toHaveBeenCalled();
    if (action === 'search') {
      fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
      const bar = await screen.findByTestId('office-search-bar');
      fireEvent.change(bar.querySelector('input')!, { target: { value: 'LastParagraph' } });
      await waitFor(() => expect(bar).toHaveTextContent('1 / 1'));
    } else {
      act(() => printCapability('document:41')?.print());
      await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
    }
    expect(fetchFull).toHaveBeenCalledTimes(1);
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
        <ShellSlotsProvider statusSlot={null}>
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
    await waitFor(() => {
      expect(screen.getByTestId('docx-toc-toggle-btn')).toHaveFocus();
    });

    // Font zoom in via Ctrl+= and shell View controller reset
    fireEvent.keyDown(window, { key: '=', ctrlKey: true });
    expect(parseFloat(article.style.fontSize)).toBeCloseTo(15.4, 2);
    const docxCtrl = zoomFitCapability('document:41');
    expect(docxCtrl?.getZoomLabel?.()).toBe('110%');
    act(() => {
      docxCtrl?.resetZoom?.();
    });
    expect(parseFloat(article.style.fontSize)).toBeCloseTo(14, 2);

    // Print via shell File controller invokes printReaderArticle('office')
    printCapability('document:41')?.print();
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
        <ShellSlotsProvider statusSlot={null}>
          <OfficeViewer
            tab={{ ...baseOfficeTab, doc_id: 42, uri: 'file:///D:/offices/slides.pptx' }}
          />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    expect(await screen.findByTestId('pptx-slide-stage')).toBeInTheDocument();
    expect(screen.getByText('Slide 1 / 2')).toBeInTheDocument();

    // Shell zoom controller & zoom shortcut
    const pptxCtrl = zoomFitCapability('document:42');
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
    let allowSecondSuccess = false;
    vi.spyOn(engineClient, 'officeGetSlide').mockImplementation(async (_docId, idx) => {
      if (idx === 1 && !allowSecondSuccess) {
        throw new Error('slide failed');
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
    allowSecondSuccess = true;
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
    await waitFor(() =>
      expect(searchSpy).toHaveBeenCalledWith(63, 0, 'first', false, 500, expect.any(Number)),
    );
    // Edit query and press Enter: must run a new search, not jump old hits.
    fireEvent.change(input, { target: { value: 'second' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(searchSpy).toHaveBeenCalledWith(63, 0, 'second', false, 500, expect.any(Number)),
    );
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
        <ShellSlotsProvider statusSlot={null}>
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

  it('spreadsheetCache plans cross-chunk, frozen-pane, and bounded selection chunks with LRU lookup states', () => {
    const reqs = computeRequiredSpreadsheetChunks({
      rowStart: 62,
      colStart: 22,
      visibleRows: 26,
      visibleCols: 8,
      totalRows: 10000,
      totalCols: 30,
      freezeRows: 1,
      freezeCols: 1,
      selectedRow: 64,
      selectedCol: 24,
    });
    expect(reqs).toEqual([
      { cr: 0, cc: 0 },
      { cr: 0, cc: 1 },
      { cr: 1, cc: 0 },
      { cr: 1, cc: 1 },
    ]);

    const cache = new SpreadsheetChunkCache(2);
    cache.reset(1, 0);
    expect(cache.lookupCell(64, 0)).toEqual({ loaded: false, text: '', cellType: 0 });

    const chunk00 = makeSheetRange({
      total_rows: 200,
      total_cols: 30,
      row_start: 0,
      col_start: 0,
      rows: Array.from({ length: CHUNK_ROWS }, (_, r) =>
        Array.from({ length: CHUNK_COLS }, (__, c) => (r === 1 && c === 1 ? '' : `R${r + 1}C${c + 1}`)),
      ),
      cell_types: Array.from({ length: CHUNK_ROWS }, (_, r) =>
        Array.from({ length: CHUNK_COLS }, (__, c) => (r === 1 && c === 1 ? 0 : 1)),
      ),
    });
    const chunk10 = makeSheetRange({
      total_rows: 200,
      total_cols: 30,
      row_start: CHUNK_ROWS,
      col_start: 0,
      rows: Array.from({ length: CHUNK_ROWS }, (_, r) =>
        Array.from({ length: CHUNK_COLS }, (__, c) => `R${CHUNK_ROWS + r + 1}C${c + 1}`),
      ),
    });
    const chunk20 = makeSheetRange({
      total_rows: 200,
      total_cols: 30,
      row_start: CHUNK_ROWS * 2,
      col_start: 0,
      rows: Array.from({ length: CHUNK_ROWS }, (_, r) =>
        Array.from({ length: CHUNK_COLS }, (__, c) => `R${CHUNK_ROWS * 2 + r + 1}C${c + 1}`),
      ),
    });

    cache.put(chunk00);
    expect(cache.lookupCell(1, 1)).toEqual({
      loaded: true,
      text: '',
      cellType: 0,
      style: undefined,
      formula: undefined,
    });
    expect(cache.lookupCell(0, 0).text).toBe('R1C1');

    cache.put(chunk10);
    expect(cache.isRangeLoaded({ r0: 63, c0: 0, r1: 65, c1: 0 }, 200, 30)).toBe(true);

    // Touch chunk00 then insert chunk20 -> chunk10 is evicted by LRU
    expect(cache.getChunk(0, 0)).toBeDefined();
    cache.put(chunk20);
    expect(cache.hasChunk(0, 0)).toBe(true);
    expect(cache.hasChunk(1, 0)).toBe(false);
    expect(cache.hasChunk(2, 0)).toBe(true);
    expect(cache.lookupCell(64, 0)).toEqual({ loaded: false, text: '', cellType: 0 });
    expect(cache.isRangeLoaded({ r0: 63, c0: 0, r1: 65, c1: 0 }, 200, 30)).toBe(false);
  });

  it('S2: fixes A65 cross-chunk read/copy, true empty cell B65, X-Z horizontal chunk, and cross-chunk stats/TSV', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const TOTAL_ROWS = 10000;
    const TOTAL_COLS = 30;
    const cellValueAt = (r: number, c: number): string => {
      if (r === 64 && c === 1) return ''; // B65 is truly empty
      if (c === 2 && r >= 62 && r <= 65) return String((r - 61) * 10); // C63..C66 = 10, 20, 30, 40
      return `R${r + 1}C${c + 1}`;
    };

    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'spreadsheet',
        sheets: [{ index: 0, name: 'Big', row_count: TOTAL_ROWS, col_count: TOTAL_COLS, hidden: false }],
      }),
    );

    const rangeSpy = vi
      .spyOn(engineClient, 'officeSheetRange')
      .mockImplementation(async (_docId, _sheetIdx, rStart, rCount, cStart, cCount) => {
        const rEnd = Math.min(TOTAL_ROWS, rStart + rCount);
        const cEnd = Math.min(TOTAL_COLS, cStart + cCount);
        const rows: string[][] = [];
        const cellTypes: number[][] = [];
        for (let r = rStart; r < rEnd; r += 1) {
          const rowVals: string[] = [];
          const rowTypes: number[] = [];
          for (let c = cStart; c < cEnd; c += 1) {
            const val = cellValueAt(r, c);
            rowVals.push(val);
            rowTypes.push(val === '' ? 0 : c === 2 && r >= 62 && r <= 65 ? 2 : 1);
          }
          rows.push(rowVals);
          cellTypes.push(rowTypes);
        }
        return makeSheetRange({
          sheet_index: 0,
          sheet_name: 'Big',
          total_rows: TOTAL_ROWS,
          total_cols: TOTAL_COLS,
          row_start: rStart,
          col_start: cStart,
          rows,
          cell_types: cellTypes,
          cell_styles: rows.map((row) => row.map(() => 0)),
        });
      });

    vi.spyOn(engineClient, 'officeSearchSheet').mockImplementation(async (_docId, _sheet, q) => {
      if (q === 'R65C1') {
        return { hits: [{ row: 64, col: 0, value: 'R65C1' }], total_hits: 1, truncated: false };
      }
      if (q === 'R1C25') {
        return { hits: [{ row: 0, col: 24, value: 'R1C25' }], total_hits: 1, truncated: false };
      }
      if (q === 'C63') {
        return { hits: [{ row: 62, col: 2, value: '10' }], total_hits: 1, truncated: false };
      }
      return { hits: [], total_hits: 0, truncated: false };
    });

    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const slotMenu = document.createElement('div');
    const slotStatus = document.createElement('div');
    document.body.appendChild(slotMenu);
    document.body.appendChild(slotStatus);

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider statusSlot={slotStatus}>
          <OfficeViewer tab={{ ...baseOfficeTab, doc_id: 70 }} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('office-cell-value')).toHaveTextContent('R1C1');
    });
    expect(rangeSpy).toHaveBeenCalledTimes(1);
    expect(rangeSpy).toHaveBeenLastCalledWith(70, 0, 0, CHUNK_ROWS, 0, CHUNK_COLS, false);

    // Search R65C1 -> jumps to A65 (row 64, rowStart 62 -> spans chunks (0,0) and (1,0))
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchBar = await screen.findByTestId('office-search-bar');
    const searchInput = searchBar.querySelector('input')!;
    fireEvent.change(searchInput, { target: { value: 'R65C1' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('A65');
      expect(screen.getByTestId('office-cell-value')).toHaveTextContent('R65C1');
    });
    // Chunk (0,0) was already cached: only (1,0) should have been fetched.
    expect(rangeSpy).toHaveBeenCalledTimes(2);
    expect(rangeSpy).toHaveBeenLastCalledWith(70, 0, CHUNK_ROWS, CHUNK_ROWS, 0, CHUNK_COLS, false);

    fireEvent.click(screen.getByTestId('xlsx-copy-cell-btn'));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith('R65C1'));
    expect(await screen.findByTestId('office-copy-notice')).toHaveTextContent('Copied');

    // Close search bar, move right to truly empty B65 -> displays (Empty) and copies ''
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    searchInput.blur();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('B65');
      expect(screen.getByTestId('office-cell-value')).toHaveAttribute('data-loaded', 'true');
      expect(screen.getByTestId('office-cell-value')).toHaveTextContent('(Empty)');
    });
    fireEvent.click(screen.getByTestId('xlsx-copy-cell-btn'));
    await waitFor(() => expect(writeTextMock).toHaveBeenLastCalledWith(''));

    // Cross-chunk vertical selection C63:C66 (rows 62..65 across chunk 0 and chunk 1)
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput2 = (await screen.findByTestId('office-search-bar')).querySelector('input')!;
    fireEvent.change(searchInput2, { target: { value: 'C63' } });
    fireEvent.keyDown(searchInput2, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('C63');
    });
    fireEvent.keyDown(searchInput2, { key: 'Escape' });
    searchInput2.blur();
    fireEvent.keyDown(window, { key: 'ArrowDown', shiftKey: true });
    fireEvent.keyDown(window, { key: 'ArrowDown', shiftKey: true });
    fireEvent.keyDown(window, { key: 'ArrowDown', shiftKey: true });
    expect(await screen.findByTestId('office-selection-stats')).toHaveTextContent('4 cells · Sum 100 · Avg 25');
    fireEvent.click(screen.getByTestId('xlsx-copy-cell-btn'));
    await waitFor(() => expect(writeTextMock).toHaveBeenLastCalledWith('10\n20\n30\n40'));

    // Horizontal X-Z boundary: jump to Y1 (row 0, col 24, colStart 23 -> spans chunk (0,0) and (0,1))
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput3 = (await screen.findByTestId('office-search-bar')).querySelector('input')!;
    fireEvent.change(searchInput3, { target: { value: 'R1C25' } });
    fireEvent.keyDown(searchInput3, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('Y1');
      expect(screen.getByTestId('office-cell-value')).toHaveTextContent('R1C25');
    });
    expect(
      rangeSpy.mock.calls.some(
        ([, , rStart, rCnt, cStart, cCnt]) =>
          rStart === 0 && rCnt === CHUNK_ROWS && cStart === CHUNK_COLS && cCnt === CHUNK_COLS,
      ),
    ).toBe(true);

    unmount();
    document.body.removeChild(slotMenu);
    document.body.removeChild(slotStatus);
  });

  it('S2: deduplicates 10 consecutive row scrolls inside chunk 0 and preserves frozen headers past chunk 2', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const TOTAL_ROWS = 10000;
    const TOTAL_COLS = 10;

    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'spreadsheet',
        sheets: [{ index: 0, name: 'Frozen', row_count: TOTAL_ROWS, col_count: TOTAL_COLS, hidden: false }],
      }),
    );

    const rangeSpy = vi
      .spyOn(engineClient, 'officeSheetRange')
      .mockImplementation(async (_docId, _sheetIdx, rStart, rCount, cStart, cCount) => {
        const rEnd = Math.min(TOTAL_ROWS, rStart + rCount);
        const cEnd = Math.min(TOTAL_COLS, cStart + cCount);
        const rows = Array.from({ length: rEnd - rStart }, (_, r) =>
          Array.from({ length: cEnd - cStart }, (__, c) => `V_${rStart + r}_${cStart + c}`),
        );
        return makeSheetRange({
          sheet_index: 0,
          sheet_name: 'Frozen',
          total_rows: TOTAL_ROWS,
          total_cols: TOTAL_COLS,
          row_start: rStart,
          col_start: cStart,
          rows,
          freeze_rows: 1,
          freeze_cols: 1,
        });
      });

    vi.spyOn(engineClient, 'officeSearchSheet').mockImplementation(async (_docId, _sheet, q) => {
      if (q === 'row140') {
        return { hits: [{ row: 140, col: 2, value: 'V_140_2' }], total_hits: 1, truncated: false };
      }
      if (q === 'row10') {
        return { hits: [{ row: 10, col: 0, value: 'V_10_0' }], total_hits: 1, truncated: false };
      }
      return { hits: [], total_hits: 0, truncated: false };
    });

    render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={{ ...baseOfficeTab, doc_id: 71 }} />
      </I18nextProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('office-cell-value')).toHaveTextContent('V_0_0');
    });
    expect(rangeSpy).toHaveBeenCalledTimes(1);

    const scroller = screen.getByTestId('office-sheet-scroller');
    Object.defineProperty(scroller, 'clientHeight', { value: 520, configurable: true });
    // Scroll 10 consecutive steps moving rowStart across rows 1..10 (all within chunk 0)
    const maxScrollTop = TOTAL_ROWS * 26 + 26 - 520;
    const maxRowStart = TOTAL_ROWS - 21;
    for (let r = 1; r <= 10; r += 1) {
      scroller.scrollTop = Math.round((r / maxRowStart) * maxScrollTop);
      fireEvent.scroll(scroller);
    }
    await waitFor(() => {
      expect(rangeSpy).toHaveBeenCalledTimes(1);
    });

    // Jump past chunk 2 (row 140): chunk (0,0) must NEVER be overwritten by a 4-row partial request
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = (await screen.findByTestId('office-search-bar')).querySelector('input')!;
    fireEvent.change(searchInput, { target: { value: 'row140' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('C141');
      expect(screen.getByTestId('office-cell-value')).toHaveTextContent('V_140_2');
    });
    for (const call of rangeSpy.mock.calls) {
      expect(call[3]).toBe(CHUNK_ROWS);
      expect(call[5]).toBe(CHUNK_COLS);
    }
    const callsBeforeBack = rangeSpy.mock.calls.length;

    // Jump back to row 10: chunk (0,0) is intact in cache -> 0 new IPC calls
    fireEvent.change(searchInput, { target: { value: 'row10' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('A11');
      expect(screen.getByTestId('office-cell-value')).toHaveTextContent('V_10_0');
    });
    expect(rangeSpy).toHaveBeenCalledTimes(callsBeforeBack);
  });

  it('S2: copy dedupes in-flight chunk read and never writes to clipboard when chunk fetch fails', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const TOTAL_ROWS = 1000;
    const TOTAL_COLS = 10;

    let resolveChunk2: ((res: SheetRangeResponse) => void) | null = null;
    const rangeSpy = vi
      .spyOn(engineClient, 'officeSheetRange')
      .mockImplementation((_docId, _sheetIdx, rStart, rCount, cStart, cCount) => {
        if (rStart === CHUNK_ROWS * 2) {
          return new Promise<SheetRangeResponse>((resolve) => {
            resolveChunk2 = resolve;
          });
        }
        if (rStart === CHUNK_ROWS * 3) {
          return Promise.reject(new Error('chunk 3 failed'));
        }
        const rEnd = Math.min(TOTAL_ROWS, rStart + rCount);
        const cEnd = Math.min(TOTAL_COLS, cStart + cCount);
        const rows = Array.from({ length: rEnd - rStart }, (_, r) =>
          Array.from({ length: cEnd - cStart }, (__, c) => `K_${rStart + r}_${cStart + c}`),
        );
        return Promise.resolve(
          makeSheetRange({
            sheet_index: 0,
            sheet_name: 'S1',
            total_rows: TOTAL_ROWS,
            total_cols: TOTAL_COLS,
            row_start: rStart,
            col_start: cStart,
            rows,
          }),
        );
      });

    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'spreadsheet',
        sheets: [{ index: 0, name: 'S1', row_count: TOTAL_ROWS, col_count: TOTAL_COLS, hidden: false }],
      }),
    );
    vi.spyOn(engineClient, 'officeSearchSheet').mockImplementation(async (_docId, _sheet, q) => {
      if (q === 'chunk2') {
        return { hits: [{ row: CHUNK_ROWS * 2 + 2, col: 0, value: 'K_130_0' }], total_hits: 1, truncated: false };
      }
      if (q === 'chunk3') {
        return { hits: [{ row: CHUNK_ROWS * 3 + 2, col: 0, value: 'K_194_0' }], total_hits: 1, truncated: false };
      }
      return { hits: [], total_hits: 0, truncated: false };
    });

    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const slotMenu = document.createElement('div');
    document.body.appendChild(slotMenu);

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider statusSlot={null}>
          <OfficeViewer tab={{ ...baseOfficeTab, doc_id: 72 }} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('office-cell-value')).toHaveTextContent('K_0_0');
    });

    // Jump to chunk 2 (row 130) while chunk 2 fetch is still pending, then click Copy
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = (await screen.findByTestId('office-search-bar')).querySelector('input')!;
    fireEvent.change(searchInput, { target: { value: 'chunk2' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('A131');
      expect(screen.getByTestId('office-cell-value')).toHaveAttribute('data-loaded', 'false');
    });

    fireEvent.click(screen.getByTestId('xlsx-copy-cell-btn'));
    const chunk2Calls = rangeSpy.mock.calls.filter((c) => c[2] === CHUNK_ROWS * 2);
    expect(chunk2Calls).toHaveLength(1);
    expect(writeTextMock).not.toHaveBeenCalled();

    // Resolve chunk 2 -> clipboard receives real cell text (not '')
    await act(async () => {
      const rows = Array.from({ length: CHUNK_ROWS }, (_, r) =>
        Array.from({ length: CHUNK_COLS }, (__, c) => `K_${CHUNK_ROWS * 2 + r}_${c}`),
      );
      resolveChunk2?.(
        makeSheetRange({
          sheet_index: 0,
          sheet_name: 'S1',
          total_rows: TOTAL_ROWS,
          total_cols: TOTAL_COLS,
          row_start: CHUNK_ROWS * 2,
          col_start: 0,
          rows,
        }),
      );
    });
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith('K_130_0'));
    expect(await screen.findByTestId('office-copy-notice')).toHaveTextContent('Copied');
    writeTextMock.mockClear();

    // Jump to chunk 3 (failing chunk): Copy must NOT overwrite clipboard, must report Copy failed
    fireEvent.change(searchInput, { target: { value: 'chunk3' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(await screen.findByTestId('office-range-error')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('xlsx-copy-cell-btn'));
    expect(await screen.findByTestId('office-copy-notice')).toHaveTextContent('Copy failed');
    expect(writeTextMock).not.toHaveBeenCalled();

    unmount();
    document.body.removeChild(slotMenu);
  });

  it('persists and restores DOCX scroll position across reload', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'docx',
        title: 'report.docx',
        format_ext: 'docx',
        docx_outline: [
          { title: 'Intro', level: 1, paragraph_index: 0 },
          { title: 'Details', level: 1, paragraph_index: 12 },
        ],
      }),
    );
    vi.spyOn(engineClient, 'officeFetchDocxHtml').mockResolvedValue(
      '<h1 id="ov-p-0">Intro</h1><p id="ov-p-12">Details paragraph</p>',
    );

    const docxTab: DocOpenResponse = {
      ...baseOfficeTab,
      doc_id: 81,
      uri: 'file:///D:/offices/report.docx',
      metadata: { title: 'report.docx', mime_or_ext: 'docx', size_bytes: 4096 },
    };
    useAppStore.setState({ tabs: [docxTab], activeDocId: docxTab.doc_id });

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={docxTab} />
      </I18nextProvider>,
    );

    const article = await screen.findByTestId('docx-content-article');
    const scroller = article.parentElement as HTMLDivElement;
    scroller.scrollTop = 420;
    fireEvent.scroll(scroller);

    await flushViewerState(docxTab.doc_id);
    const persisted = useAppStore.getState().viewerStates[docxTab.doc_id] as
      | Record<string, unknown>
      | undefined;
    expect(persisted?.docxScrollTop).toBe(420);
    unmount();

    const reloadedDocxTab: DocOpenResponse = {
      ...docxTab,
      doc_id: 82,
      file_id: 'off-docx-v2',
      view_state: persisted ?? null,
    };
    useAppStore.setState({
      tabs: [reloadedDocxTab],
      activeDocId: reloadedDocxTab.doc_id,
      viewerStates: persisted ? { [reloadedDocxTab.doc_id]: persisted } : {},
    });

    const { unmount: unmount2 } = render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={reloadedDocxTab} />
      </I18nextProvider>,
    );

    const reloadedArticle = await screen.findByTestId('docx-content-article');
    const reloadedScroller = reloadedArticle.parentElement as HTMLDivElement;
    expect(reloadedScroller.scrollTop).toBe(420);
    unmount2();
  });

  it('persists and restores spreadsheet scroll row across reload', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'spreadsheet',
        sheets: [{ index: 0, name: 'Big', row_count: 500, col_count: 10, hidden: false }],
      }),
    );
    const rangeSpy = vi
      .spyOn(engineClient, 'officeSheetRange')
      .mockImplementation(async (_docId, _sheetIdx, rowStart, rowCount, colStart, colCount) =>
        makeSheetRange({
          sheet_index: 0,
          sheet_name: 'Big',
          total_rows: 500,
          total_cols: 10,
          row_start: rowStart,
          col_start: colStart,
          rows: Array.from({ length: Math.min(rowCount, 500 - rowStart) }, (_, r) =>
            Array.from({ length: Math.min(colCount, 10 - colStart) }, (__, c) => `R${rowStart + r}C${colStart + c}`),
          ),
        }),
      );

    const sheetTab: DocOpenResponse = {
      ...baseOfficeTab,
      doc_id: 83,
      uri: 'file:///D:/offices/big.xlsx',
      metadata: { title: 'big.xlsx', mime_or_ext: 'xlsx', size_bytes: 8192 },
    };
    useAppStore.setState({ tabs: [sheetTab], activeDocId: sheetTab.doc_id });

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={sheetTab} />
      </I18nextProvider>,
    );

    const scroller = await screen.findByTestId('office-sheet-scroller');
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 });
    scroller.scrollTop = 5000;
    fireEvent.scroll(scroller);

    await flushViewerState(sheetTab.doc_id);
    const persisted = useAppStore.getState().viewerStates[sheetTab.doc_id] as
      | Record<string, unknown>
      | undefined;
    expect(typeof persisted?.scrollRowStart).toBe('number');
    expect((persisted?.scrollRowStart as number) > 100).toBe(true);
    unmount();

    rangeSpy.mockClear();
    const reloadedSheetTab: DocOpenResponse = {
      ...sheetTab,
      doc_id: 84,
      file_id: 'off-sheet-v2',
      view_state: persisted ?? null,
    };
    useAppStore.setState({
      tabs: [reloadedSheetTab],
      activeDocId: reloadedSheetTab.doc_id,
      viewerStates: persisted ? { [reloadedSheetTab.doc_id]: persisted } : {},
    });

    const { unmount: unmount2 } = render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={reloadedSheetTab} />
      </I18nextProvider>,
    );

    await screen.findByTestId('office-sheet-scroller');
    await waitFor(() => {
      expect(
        rangeSpy.mock.calls.some(
          (call) => call[0] === reloadedSheetTab.doc_id && call[2] >= CHUNK_ROWS,
        ),
      ).toBe(true);
    });
    unmount2();
  });

  it('DOCX coalesces scroll events via rAF with binary search and debounces DOM search by 150ms', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'docx',
        title: 'long.docx',
        format_ext: 'docx',
        docx_outline: [
          { title: 'Intro', level: 1, paragraph_index: 0 },
          { title: 'Middle', level: 1, paragraph_index: 2 },
          { title: 'End', level: 1, paragraph_index: 4 },
        ],
      }),
    );
    vi.spyOn(engineClient, 'officeFetchDocxHtml').mockResolvedValue(
      [0, 1, 2, 3, 4]
        .map((i) => `<p id="ov-p-${i}">Paragraph ${i} contains needle_${i} text.</p>`)
        .join(''),
    );

    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={{ ...baseOfficeTab, doc_id: 85, uri: 'file:///D:/offices/long.docx' }} />
      </I18nextProvider>,
    );

    const article = await screen.findByTestId('docx-content-article');
    const scroller = article.parentElement as HTMLDivElement;

    // Mock layout geometry: scroller top=0, paragraphs spaced 100px apart, scrolled to paragraph 2
    const scrollerRectSpy = vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 400,
      left: 0,
      right: 600,
      width: 600,
      height: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    for (let i = 0; i < 5; i += 1) {
      const p = article.querySelector(`#ov-p-${i}`) as HTMLElement;
      vi.spyOn(p, 'getBoundingClientRect').mockReturnValue({
        top: (i - 2) * 100,
        bottom: (i - 2) * 100 + 80,
        left: 0,
        right: 600,
        width: 600,
        height: 80,
        x: 0,
        y: (i - 2) * 100,
        toJSON: () => ({}),
      });
    }

    const qsaSpy = vi.spyOn(article, 'querySelectorAll');
    rafCallbacks.length = 0;
    scrollerRectSpy.mockClear();

    // Burst of 5 scroll events in one frame: 1 leading measurement + 1 trailing rAF coalescing the rest,
    // and zero per-scroll querySelectorAll calls.
    for (let k = 0; k < 5; k += 1) {
      scroller.scrollTop = 200 + k;
      fireEvent.scroll(scroller);
    }
    expect(scrollerRectSpy).toHaveBeenCalledTimes(1);
    expect(rafCallbacks).toHaveLength(1);
    act(() => {
      rafCallbacks[0](16);
    });
    expect(scrollerRectSpy).toHaveBeenCalledTimes(2);
    expect(qsaSpy).not.toHaveBeenCalled();

    // Open outline to confirm active paragraph moved to paragraph 2 ("Middle")
    fireEvent.click(screen.getByTestId('docx-toc-toggle-btn'));
    const outline = await screen.findByTestId('docx-outline-sidebar');
    const activeBtn = outline.querySelector('button[aria-current="location"]');
    expect(activeBtn).toHaveTextContent('Middle');

    // Search debounce: typing does not immediately compute matches before 150ms, Enter flushes immediately
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchBar = await screen.findByTestId('office-search-bar');
    const input = searchBar.querySelector('input')!;
    fireEvent.change(input, { target: { value: 'needle_3' } });
    expect(searchBar).toHaveTextContent('0');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(searchBar).toHaveTextContent('1 / 1');
    });

    rafSpy.mockRestore();
    cancelRafSpy.mockRestore();
    unmount();
  });

  it('R1-B: PPTX double-buffers slide switches, prefetches next slide, uses true fullscreen, and highlights in-slide search hits', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'pptx',
        title: 'deck-r1b.pptx',
        format_ext: 'pptx',
        slide_count: 3,
        canvas_width: 960,
        canvas_height: 540,
        slides: [
          { slide_index: 0, title: 'Slide One' },
          { slide_index: 1, title: 'Slide Two' },
          { slide_index: 2, title: 'Slide Three' },
        ],
        aspect_ratio: 16 / 9,
      }),
    );

    let resolveSlide2!: (val: {
      slide_index: number;
      title: string;
      html: string;
      aspect_ratio: number;
      canvas_width: number;
      canvas_height: number;
      notes: string | null;
    }) => void;
    const getSlideSpy = vi
      .spyOn(engineClient, 'officeGetSlide')
      .mockImplementation((_docId, idx) => {
        if (idx === 2) {
          return new Promise((resolve) => {
            resolveSlide2 = resolve;
          });
        }
        return Promise.resolve({
          slide_index: idx,
          title: idx === 0 ? 'Slide One' : 'Slide Two',
          html:
            idx === 0
              ? '<h2>Slide One Body</h2>'
              : '<h2>Slide Two Body</h2><p>Target OmniKeyword match here</p>',
          aspect_ratio: 16 / 9,
          canvas_width: 960,
          canvas_height: 540,
          notes: null,
        });
      });

    vi.spyOn(engineClient, 'officeSearchPptx').mockResolvedValue({
      hits: [{ slide_index: 1, title: 'Slide Two', snippet: 'Target OmniKeyword match here' }],
      total_hits: 1,
      truncated: false,
    });

    // Stub CSS Custom Highlight API for jsdom
    const highlightMap = new Map<string, { ranges: Range[] }>();
    const origCss = (globalThis as Record<string, unknown>).CSS;
    const origHighlight = (globalThis as Record<string, unknown>).Highlight;
    class FakeHighlight {
      ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    (globalThis as Record<string, unknown>).CSS = {
      highlights: {
        set: (name: string, val: { ranges: Range[] }) => highlightMap.set(name, val),
        delete: (name: string) => highlightMap.delete(name),
      },
    };
    (globalThis as Record<string, unknown>).Highlight = FakeHighlight;

    const origReqFs = HTMLElement.prototype.requestFullscreen;
    const reqFsSpy = vi.fn().mockResolvedValue(undefined);
    HTMLElement.prototype.requestFullscreen = reqFsSpy;

    try {
      const { unmount } = render(
        <I18nextProvider i18n={i18n}>
          <OfficeViewer
            tab={{ ...baseOfficeTab, doc_id: 86, uri: 'file:///D:/offices/deck-r1b.pptx' }}
          />
        </I18nextProvider>,
      );

      expect(await screen.findByText('Slide One Body')).toBeInTheDocument();

      // Next slide (index 1) prefetches automatically after 60ms settle delay
      await waitFor(() => {
        expect(getSlideSpy).toHaveBeenCalledWith(86, 1);
      });
      const callsBeforeClickSlide1 = getSlideSpy.mock.calls.filter((c) => c[1] === 1).length;
      expect(callsBeforeClickSlide1).toBe(1);

      // Stepping to prefetched Slide 1 hits cache immediately without extra IPC or loading overlay
      fireEvent.click(screen.getByText('Slide Two'));
      expect(screen.getByText('Slide Two Body')).toBeInTheDocument();
      expect(screen.queryByTestId('office-slide-loading')).not.toBeInTheDocument();
      expect(getSlideSpy.mock.calls.filter((c) => c[1] === 1).length).toBe(1);

      // Wait briefly for Slide 2 prefetch request to register, then click Slide 2 while still pending
      fireEvent.click(screen.getByText('Slide Three'));
      // Double-buffering keeps Slide Two visible while Slide Three is loading (zero white flash)
      expect(screen.getByText('Slide Two Body')).toBeInTheDocument();
      expect(screen.queryByTestId('office-slide-loading')).not.toBeInTheDocument();

      await act(async () => {
        resolveSlide2({
          slide_index: 2,
          title: 'Slide Three',
          html: '<h2>Slide Three Body</h2>',
          aspect_ratio: 16 / 9,
          canvas_width: 960,
          canvas_height: 540,
          notes: null,
        });
      });
      expect(await screen.findByText('Slide Three Body')).toBeInTheDocument();

      // Search jumps back to Slide Two and highlights matched text via CSS.highlights
      fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
      const searchBar = await screen.findByTestId('office-search-bar');
      const input = searchBar.querySelector('input')!;
      fireEvent.change(input, { target: { value: 'OmniKeyword' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      await waitFor(() => {
        expect(screen.getByText('Slide Two Body')).toBeInTheDocument();
        expect(highlightMap.has('ov-office-hit')).toBe(true);
        expect(highlightMap.has('ov-office-hit-active')).toBe(true);
      });
      const hitRange = highlightMap.get('ov-office-hit')?.ranges[0];
      expect(hitRange?.toString()).toBe('OmniKeyword');

      // Closing search clears CSS highlights
      fireEvent.keyDown(input, { key: 'Escape' });
      await waitFor(() => {
        expect(highlightMap.has('ov-office-hit')).toBe(false);
        expect(highlightMap.has('ov-office-hit-active')).toBe(false);
      });

      // Presentation mode requests native Web Fullscreen and exits on fullscreenchange(null)
      fireEvent.click(screen.getByTestId('pptx-present-btn'));
      expect(await screen.findByTestId('pptx-presentation-overlay')).toBeInTheDocument();
      expect(reqFsSpy).toHaveBeenCalledTimes(1);

      act(() => {
        document.dispatchEvent(new Event('fullscreenchange'));
      });
      expect(screen.queryByTestId('pptx-presentation-overlay')).not.toBeInTheDocument();

      unmount();
    } finally {
      HTMLElement.prototype.requestFullscreen = origReqFs;
      (globalThis as Record<string, unknown>).CSS = origCss;
      (globalThis as Record<string, unknown>).Highlight = origHighlight;
    }
  });

  it('R1-C: parseA1Reference, wrapCanvasTextLines, and findDataEdgeCell handle boundaries and hidden tracks', () => {
    expect(parseA1Reference('C15', 100, 26)).toEqual({
      startRow: 14,
      startCol: 2,
      endRow: 14,
      endCol: 2,
    });
    expect(parseA1Reference('$B$2:$D$5', 100, 26)).toEqual({
      startRow: 1,
      startCol: 1,
      endRow: 4,
      endCol: 3,
    });
    expect(parseA1Reference('ZZ999', 20, 10)).toEqual({
      startRow: 19,
      startCol: 9,
      endRow: 19,
      endCol: 9,
    });
    expect(parseA1Reference('invalid-ref', 20, 10)).toBeNull();

    const monoWidth = (s: string) => s.length * 8;
    expect(wrapCanvasTextLines('hello world test', 80, monoWidth, 4)).toEqual([
      'hello',
      'world test',
    ]);
    expect(wrapCanvasTextLines('Line1\nLine2', 200, monoWidth, 4)).toEqual(['Line1', 'Line2']);
    expect(wrapCanvasTextLines('中文字段测试超长文本', 32, monoWidth, 3)).toEqual([
      '中文字段',
      '测试超长',
      '文本',
    ]);

    // Data edge: rows 0,1,2 filled, row 3,4 empty, row 5 filled; row 1 hidden
    const filled = new Set(['0:0', '1:0', '2:0', '5:0']);
    const isNonEmpty = (r: number, c: number) => filled.has(`${r}:${c}`);
    const hiddenRows = new Set([1]);
    const hiddenCols = new Set<number>();
    expect(findDataEdgeCell(isNonEmpty, 0, 0, 1, 0, 10, 4, hiddenRows, hiddenCols)).toEqual({
      row: 2,
      col: 0,
    });
    expect(findDataEdgeCell(isNonEmpty, 2, 0, 1, 0, 10, 4, hiddenRows, hiddenCols)).toEqual({
      row: 5,
      col: 0,
    });
    expect(findDataEdgeCell(isNonEmpty, 5, 0, 1, 0, 10, 4, hiddenRows, hiddenCols)).toEqual({
      row: 9,
      col: 0,
    });
  });

  it('R1-C: Spreadsheet supports 50-200% zoom, Name Box jump, Ctrl+Arrow data edge, and skips hidden rows/cols', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'spreadsheet',
        title: 'r1c.xlsx',
        format_ext: 'xlsx',
        sheets: [{ index: 0, name: 'Main', row_count: 10, col_count: 6, hidden: false }],
      }),
    );

    const gridRows: string[][] = Array.from({ length: 10 }, (_, r) => {
      if (r === 0) return ['H1', 'HiddenB', 'H3', 'H4', '', ''];
      if (r === 1) return ['HiddenRow', '', '', '', '', ''];
      if (r === 2) return ['BlockEnd', '', 'Target', '', '', ''];
      if (r === 5) return ['NextBlock', '', '', '', '', ''];
      return ['', '', '', '', '', ''];
    });
    vi.spyOn(engineClient, 'officeSheetRange').mockResolvedValue({
      sheet_index: 0,
      sheet_name: 'Main',
      total_rows: 10,
      total_cols: 6,
      row_start: 0,
      col_start: 0,
      rows: gridRows,
      cell_types: gridRows.map((row) => row.map((v) => (v ? 1 : 0))),
      cell_styles: gridRows.map((row) => row.map(() => 0)),
      styles: [
        {
          wrap: true,
          bold: false,
          italic: false,
          color: null,
          bg_color: null,
          align: null,
          valign: null,
          border_mask: 0,
          font_size: null,
        },
      ],
      formulas: [],
      merges: [],
      col_widths: [140, 0, 140, 140, 140, 140],
      row_heights: [26, 0, 48, 26, 26, 26, 26, 26, 26, 26],
      hidden_cols: [1],
      hidden_rows: [1],
      freeze_rows: 0,
      freeze_cols: 0,
    });

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={{ ...baseOfficeTab, doc_id: 87, uri: 'file:///D:/offices/r1c.xlsx' }} />
      </I18nextProvider>,
    );

    await screen.findByTestId('office-sheet-canvas');
    await waitFor(() => {
      expect(screen.getByTestId('office-cell-value')).toHaveTextContent('H1');
    });

    // Zoom via Ctrl+=, Ctrl+wheel, and Ctrl+0 reset (50% - 200%)
    const ctrl = zoomFitCapability('document:87');
    expect(ctrl?.getZoomLabel?.()).toBe('100%');
    fireEvent.keyDown(window, { key: '=', ctrlKey: true });
    expect(ctrl?.getZoomLabel?.()).toBe('110%');
    fireEvent.wheel(screen.getByTestId('office-sheet-scroller'), { deltaY: -120, ctrlKey: true });
    expect(ctrl?.getZoomLabel?.()).toBe('120%');
    fireEvent.keyDown(window, { key: '0', ctrlKey: true });
    expect(ctrl?.getZoomLabel?.()).toBe('100%');

    // ArrowRight from A1 skips hidden column B (index 1) directly to C1
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('C1');
    // ArrowLeft returns to A1, skipping hidden column B
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('A1');

    // ArrowDown from A1 skips hidden row 2 (index 1) directly to A3
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('A3');

    // Ctrl+ArrowDown from A3 jumps across empty rows 4-5 to A6 (next data block), not A10
    fireEvent.keyDown(window, { key: 'ArrowDown', ctrlKey: true });
    expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('A6');

    // Name Box jump: click A6 -> type C3 -> Enter jumps to C3 ("Target")
    fireEvent.click(screen.getByTestId('office-cell-ref'));
    const nameInput = await screen.findByTestId('office-name-box-input');
    fireEvent.change(nameInput, { target: { value: 'C3' } });
    fireEvent.keyDown(nameInput, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('C3');
      expect(screen.getByTestId('office-cell-value')).toHaveTextContent('Target');
    });

    unmount();
  });

  it('W1: resolves Ctrl+Arrow across unloaded spreadsheet chunks via officeSheetDataEdge', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'spreadsheet',
        title: 'large.xlsx',
        format_ext: 'xlsx',
        sheets: [{ index: 0, name: 'Big', row_count: 200, col_count: 4, hidden: false }],
      }),
    );

    vi.spyOn(engineClient, 'officeSheetRange').mockImplementation(
      async (_docId, _sheet, rowStart, rowCount, colStart, colCount) => {
        const rows = Array.from({ length: Math.min(rowCount, Math.max(0, 200 - rowStart)) }, (_, i) => {
          const r = rowStart + i;
          return Array.from({ length: Math.min(colCount, Math.max(0, 4 - colStart)) }, (_, j) => {
            const c = colStart + j;
            if (c === 0 && r === 0) return 'Top';
            if (c === 0 && r === 149) return 'FarBottom';
            return '';
          });
        });
        return {
          sheet_index: 0,
          sheet_name: 'Big',
          total_rows: 200,
          total_cols: 4,
          row_start: rowStart,
          col_start: colStart,
          rows,
          cell_types: rows.map((row) => row.map((v) => (v ? 1 : 0))),
          cell_styles: rows.map((row) => row.map(() => 0)),
          styles: [
            {
              wrap: false,
              bold: false,
              italic: false,
              color: null,
              bg_color: null,
              align: null,
              valign: null,
              border_mask: 0,
              font_size: null,
            },
          ],
          formulas: [],
          merges: [],
          col_widths: [120, 120, 120, 120],
          row_heights: rows.map(() => 24),
          hidden_cols: [],
          hidden_rows: [],
          freeze_rows: 0,
          freeze_cols: 0,
        };
      },
    );

    const edgeSpy = vi
      .spyOn(engineClient, 'officeSheetDataEdge')
      .mockResolvedValue({ row: 149, col: 0 });

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={{ ...baseOfficeTab, doc_id: 88, uri: 'file:///D:/offices/large.xlsx' }} />
      </I18nextProvider>,
    );

    await screen.findByTestId('office-sheet-canvas');
    await waitFor(() => {
      expect(screen.getByTestId('office-cell-value')).toHaveTextContent('Top');
    });

    // Chunk (0,0) only holds rows 0..63; Ctrl+ArrowDown must consult backend across chunk boundary.
    fireEvent.keyDown(window, { key: 'ArrowDown', ctrlKey: true });
    await waitFor(() => {
      expect(edgeSpy).toHaveBeenCalledWith(88, 0, 0, 0, 1, 0, expect.any(Number));
      expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('A150');
    });

    unmount();
  });

  it('W1: reuses an in-flight PPTX prefetch when stepping into the next slide instead of re-parsing', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'pptx',
        title: 'deck.pptx',
        format_ext: 'pptx',
        slide_count: 2,
        slides: [
          { slide_index: 0, title: 'Slide 1' },
          { slide_index: 1, title: 'Slide 2' },
        ],
      }),
    );

    type SlidePayload = Awaited<ReturnType<typeof engineClient.officeGetSlide>>;
    let resolveSlide1!: (slide: SlidePayload) => void;
    const slide1Promise = new Promise<SlidePayload>((resolve) => {
      resolveSlide1 = resolve;
    });

    const getSlideSpy = vi
      .spyOn(engineClient, 'officeGetSlide')
      .mockImplementation(async (_docId, idx) => {
        if (idx === 0) {
          return {
            slide_index: 0,
            title: 'Slide 1',
            html: '<p>First Slide Body</p>',
            aspect_ratio: 16 / 9,
            canvas_width: 960,
            canvas_height: 540,
            notes: null,
          };
        }
        return slide1Promise;
      });

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <OfficeViewer tab={{ ...baseOfficeTab, doc_id: 89, uri: 'file:///D:/offices/deck.pptx' }} />
      </I18nextProvider>,
    );

    expect(await screen.findByText('First Slide Body')).toBeInTheDocument();

    // Wait for the background prefetch of slide 1 to start.
    await waitFor(() => {
      expect(getSlideSpy).toHaveBeenCalledWith(89, 1);
    });
    expect(getSlideSpy).toHaveBeenCalledTimes(2);

    // Step to slide 1 while its prefetch promise is still in flight.
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    // Must reuse the in-flight prefetch, never firing a second officeGetSlide(89, 1).
    expect(getSlideSpy).toHaveBeenCalledTimes(2);

    resolveSlide1({
      slide_index: 1,
      title: 'Slide 2',
      html: '<p>Prefetched Slide Body</p>',
      aspect_ratio: 16 / 9,
      canvas_width: 960,
      canvas_height: 540,
      notes: null,
    });

    expect(await screen.findByText('Prefetched Slide Body')).toBeInTheDocument();
    expect(getSlideSpy).toHaveBeenCalledTimes(2);

    unmount();
  });

  it('XLS-01: supports cross-sheet search across visible sheets, preserves results on tab switch, handles partial failures, cancellation, truncation, and source_changed', async () => {
    resetExternalChangeRegistryForTests();
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const longSheetName = 'Metrics_' + 'LongSegment'.repeat(8);
    const longValue = 'ColdStartMs_' + 'v'.repeat(160);

    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue({
      kind: 'spreadsheet',
      title: 'workbook_sample.xlsx',
      format_ext: 'xlsx',
      has_complex_elements: false,
      complex_element_reasons: [],
      sheets: [
        { index: 0, name: 'Summary', row_count: 10, col_count: 4, hidden: false },
        { index: 1, name: 'HiddenSecret', row_count: 10, col_count: 4, hidden: true },
        { index: 2, name: longSheetName, row_count: 20, col_count: 4, hidden: false },
        { index: 3, name: 'BrokenSheet', row_count: 10, col_count: 4, hidden: false },
      ],
      docx_outline: [],
      docx_page_layout: null,
      slide_count: 0,
      slides: [],
      aspect_ratio: 16 / 9,
      canvas_width: 0,
      canvas_height: 0,
    });
    vi.spyOn(engineClient, 'officeSheetRange').mockImplementation(
      async (_docId, sheetIndex, rowStart, _rowCount, colStart) => ({
        sheet_index: sheetIndex,
        sheet_name: sheetIndex === 0 ? 'Summary' : longSheetName,
        total_rows: 20,
        total_cols: 4,
        row_start: rowStart,
        col_start: colStart,
        rows: [['Header', 'Val']],
        cell_types: [[1, 1]],
        cell_styles: [[0, 0]],
        styles: [],
        formulas: [],
        merges: [],
        col_widths: [],
        row_heights: [],
        hidden_cols: [],
        hidden_rows: [],
        freeze_rows: 0,
        freeze_cols: 0,
      }),
    );

    const searchSpy = vi
      .spyOn(engineClient, 'officeSearchSheet')
      .mockImplementation(async (_docId, sheetIndex, query) => {
        if (query === 'ColdStartMs') {
          if (sheetIndex === 0) return { hits: [], total_hits: 0, truncated: false };
          if (sheetIndex === 2) {
            return {
              hits: [{ row: 1, col: 0, value: longValue }],
              total_hits: 1,
              truncated: false,
            };
          }
          if (sheetIndex === 3) {
            throw new Error('corrupted sheet');
          }
        }
        return { hits: [], total_hits: 0, truncated: false };
      });
    const cancelSpy = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue(undefined);

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider statusSlot={null}>
          <OfficeViewer
            tab={{
              ...baseOfficeTab,
              doc_id: 95,
              file_id: 'f-xls01',
              uri: 'file:///D:/samples/workbook_sample.xlsx',
              last_anchor: null,
              view_state: null,
            }}
          />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    expect(await screen.findByTestId('office-sheet-canvas')).toBeInTheDocument();

    // Default scope is Current sheet: Summary has 0 matches.
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchBar = await screen.findByTestId('office-search-bar');
    const searchInput = searchBar.querySelector('input')!;
    fireEvent.change(searchInput, { target: { value: 'ColdStartMs' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByTestId('office-search-empty')).toBeInTheDocument();
    });
    expect(searchSpy).toHaveBeenCalledTimes(1);
    expect(searchSpy.mock.calls[0][1]).toBe(0);

    // Switch scope to All visible sheets: skips hidden sheet (index 1), finds Metrics!A2, reports partial failure on BrokenSheet.
    fireEvent.click(screen.getByTestId('office-search-scope-all'));
    await waitFor(() => {
      expect(screen.getByTestId('office-search-results')).toBeInTheDocument();
      expect(screen.getByTestId('office-search-partial-failure')).toBeInTheDocument();
    });
    const scannedSheets = searchSpy.mock.calls.slice(1).map((c) => c[1]);
    expect(scannedSheets).toEqual([0, 2, 3]);
    expect(screen.getByTestId('office-search-result-item')).toHaveTextContent(
      `${longSheetName}!A2`,
    );
    expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('A2');

    // Manual tab switch back to Summary preserves workbook search results.
    fireEvent.click(screen.getByRole('button', { name: 'Summary' }));
    expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('A1');
    expect(screen.getByTestId('office-search-results')).toBeInTheDocument();

    // F3 jumps cross-sheet back to A2 on the target sheet.
    fireEvent.keyDown(window, { key: 'F3' });
    await waitFor(() => {
      expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('A2');
    });

    // source_changed invalidates cached hits immediately.
    act(() => {
      notifySourceChangedBlocked(95);
    });
    await waitFor(() => {
      expect(screen.getByTestId('office-search-stale')).toBeInTheDocument();
      expect(screen.queryByTestId('office-search-results')).not.toBeInTheDocument();
    });

    // Editing query cancels an in-flight request via requestCancel and drops late reply.
    let resolveSlow: ((v: { hits: { row: number; col: number; value: string }[]; total_hits: number; truncated: boolean }) => void) | null = null;
    searchSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSlow = resolve;
        }),
    );
    fireEvent.change(searchInput, { target: { value: 'SlowNeedle' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('office-search-progress')).toBeInTheDocument();
    });
    fireEvent.change(searchInput, { target: { value: 'NewNeedle' } });
    expect(cancelSpy).toHaveBeenCalled();
    await act(async () => {
      resolveSlow?.({ hits: [{ row: 5, col: 2, value: 'StaleHit' }], total_hits: 1, truncated: false });
    });
    expect(screen.queryByText('StaleHit')).not.toBeInTheDocument();

    // Truncation at 500 hits stops scanning remaining sheets.
    searchSpy.mockReset();
    searchSpy.mockImplementation(async (_docId, sheetIndex) => {
      if (sheetIndex === 0) {
        return {
          hits: Array.from({ length: 500 }, (_, i) => ({
            row: i,
            col: 0,
            value: `Hit-${i}`,
          })),
          total_hits: 650,
          truncated: true,
        };
      }
      return { hits: [{ row: 0, col: 0, value: 'ShouldNotScan' }], total_hits: 1, truncated: false };
    });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('office-search-truncated')).toBeInTheDocument();
    });
    expect(searchSpy).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId('office-search-result-item')).toHaveLength(500);

    resetExternalChangeRegistryForTests();
    unmount();
  });

  it('XLS-01: rolls back failed cross-sheet jump, clears edited results, distinguishes blocked reasons, and Esc cancels', async () => {
    resetExternalChangeRegistryForTests();
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue(
      makeOfficeInfo({
        kind: 'spreadsheet',
        sheets: [
          { index: 0, name: 'Summary', row_count: 10, col_count: 4, hidden: false },
          { index: 1, name: 'Metrics', row_count: 10, col_count: 4, hidden: false },
          { index: 2, name: 'Tail', row_count: 10, col_count: 4, hidden: false },
        ],
      }),
    );
    vi.spyOn(engineClient, 'officeSheetRange').mockImplementation(
      async (_docId, sheetIndex, rowStart, _rowCount, colStart) => {
        if (sheetIndex === 1) throw new Error('target sheet unreadable');
        return makeSheetRange({
          sheet_index: sheetIndex,
          sheet_name: sheetIndex === 0 ? 'Summary' : 'Tail',
          total_rows: 10,
          total_cols: 4,
          row_start: rowStart,
          col_start: colStart,
          rows: [['Header', 'Val']],
        });
      },
    );
    const searchSpy = vi
      .spyOn(engineClient, 'officeSearchSheet')
      .mockImplementation(async (_docId, sheetIndex, query) => {
        if (query === 'ColdStartMs' && sheetIndex === 1) {
          return { hits: [{ row: 1, col: 0, value: 'ColdStartMs' }], total_hits: 1, truncated: false };
        }
        if (query === 'Many') {
          return {
            hits: Array.from({ length: sheetIndex === 0 ? 500 : 1 }, (_, i) => ({
              row: i,
              col: 0,
              value: `Many-${i}`,
            })),
            total_hits: sheetIndex === 0 ? 500 : 1,
            truncated: false,
          };
        }
        return { hits: [], total_hits: 0, truncated: false };
      });
    const cancelSpy = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue(undefined);

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider statusSlot={null}>
          <OfficeViewer tab={{ ...baseOfficeTab, doc_id: 96 }} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );
    await screen.findByTestId('office-sheet-canvas');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const input = (await screen.findByTestId('office-search-bar')).querySelector('input')!;
    fireEvent.click(screen.getByTestId('office-search-scope-all'));
    fireEvent.change(input, { target: { value: 'ColdStartMs' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    // Auto-jump to Metrics fails to load: roll back to Summary A1, keep error visible.
    await waitFor(() => expect(screen.getByTestId('office-search-error')).toBeInTheDocument());
    expect(screen.getByTestId('office-cell-ref')).toHaveTextContent('A1');
    expect(screen.getByTestId('office-search-results')).toBeInTheDocument();

    // Editing the query invalidates old hits immediately (not navigable).
    fireEvent.change(input, { target: { value: 'Other' } });
    expect(screen.queryByTestId('office-search-results')).not.toBeInTheDocument();

    // Blocked reason is distinguished, not flattened to "source changed".
    fireEvent.change(input, { target: { value: 'ColdStartMs' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('office-search-results')).toBeInTheDocument());
    act(() => notifySourceChangedBlocked(96, 'missing'));
    await waitFor(() =>
      expect(screen.getByTestId('office-search-stale')).toHaveTextContent('no longer available'),
    );

    // Exactly 500 on the first sheet with unscanned sheets left: total is a lower bound.
    fireEvent.change(input, { target: { value: 'Many' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(screen.getByTestId('office-search-truncated')).toHaveTextContent('at least 500'),
    );
    expect(searchSpy.mock.calls.filter((c) => c[2] === 'Many')).toHaveLength(1);

    // Global Esc (focus outside input) cancels the in-flight search.
    let resolveSlow: ((v: { hits: never[]; total_hits: number; truncated: boolean }) => void) | null = null;
    searchSpy.mockImplementationOnce(
      () => new Promise((resolve) => { resolveSlow = resolve; }),
    );
    fireEvent.change(input, { target: { value: 'Slow' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('office-search-progress')).toBeInTheDocument());
    const cancelsBefore = cancelSpy.mock.calls.length;
    input.blur();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('office-search-bar')).not.toBeInTheDocument());
    expect(cancelSpy.mock.calls.length).toBeGreaterThan(cancelsBefore);
    await act(async () => resolveSlow?.({ hits: [], total_hits: 0, truncated: false }));

    resetExternalChangeRegistryForTests();
    unmount();
  });

});
