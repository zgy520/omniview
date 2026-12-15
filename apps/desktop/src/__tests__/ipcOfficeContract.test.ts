import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { docClient } from '../services/docClient';
import { officeClient } from '../services/officeClient';
import { samples } from '../generated/fixtures';
import { startRustContractBridge, type RustContractBridge } from './support/rustContractBridge.mjs';

describe('Rust-owned Office IPC contracts (M5)', () => {
  let bridge: RustContractBridge;
  let fixtures: Record<string, string>;
  const requests: Array<{ command: string; args: unknown }> = [];

  beforeAll(async () => {
    bridge = await startRustContractBridge();
    fixtures = bridge.fixtures;
  }, 180_000);

  beforeEach(() => {
    requests.length = 0;
    mockIPC((command, args) => {
      requests.push({ command, args });
      return bridge.request(command, args);
    });
  });

  afterEach(() => clearMocks());
  afterAll(async () => {
    await bridge?.close();
  });

  it('reads multi-sheet XLSX metadata, virtual ranges, formulas, booleans, dates, and bounds', async () => {
    const doc = await docClient.docOpen(fixtures.officeXlsx);
    expect(doc.viewer_kind).toBe('office');

    const info = await officeClient.officeGetInfo(doc.doc_id);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: { docId: doc.doc_id, action: 'office.get_info', payload: null, requestId: 0 },
    });
    expect(info.kind).toBe('spreadsheet');
    expect(info.format_ext).toBe('xlsx');
    expect(info.has_complex_elements).toBe(false);
    expect(info.sheets).toEqual([
      { index: 0, name: 'Summary', row_count: 3, col_count: 4, hidden: false },
      { index: 1, name: 'Metrics', row_count: 0, col_count: 0, hidden: false },
    ]);

    const values = await officeClient.officeSheetRange(doc.doc_id, 0, 0, 10, 0, 10, false);
    expect(values.formulas).toEqual([]);
    const r0 = await officeClient.officeSheetRange(doc.doc_id, 0, 0, 10, 0, 10);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: {
        docId: doc.doc_id,
        action: 'office.sheet_range',
        payload: { sheet_index: 0, row_start: 0, row_count: 10, col_start: 0, col_count: 10 },
        requestId: 0,
      },
    });
    expect(r0.sheet_name).toBe('Summary');
    expect(r0.formulas).toContainEqual({ row: 1, col: 1, formula: '=10+20' });
    expect(values).toEqual({ ...r0, formulas: [] });
    expect(await officeClient.officeCellFormula(doc.doc_id, 0, 1, 1, 37)).toBe('=10+20');
    expect(requests.at(-1)).toEqual({ command: 'doc_invoke', args: {
      docId: doc.doc_id, requestId: 37, action: 'office.sheet_range',
      payload: { sheet_index: 0, row_start: 1, row_count: 1, col_start: 1, col_count: 1, include_formulas: true },
    } });
    await expect(invoke('doc_invoke', { docId: doc.doc_id, requestId: 0, action: 'office.sheet_range',
      payload: { sheet_index: 0, row_start: 1, row_count: 1, col_start: 1, col_count: 1, include_formulas: null },
    })).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(r0.total_rows).toBe(3);
    expect(r0.total_cols).toBe(4);
    expect(r0.rows[0]).toEqual(['Item', 'Value', 'Flag', 'Date']);
    expect(r0.rows[1]).toEqual(['财务概览', '30', 'TRUE', '2025-01-01']);
    expect(r0.rows[2][0]).toBe('3.5');
    expect(r0.rows[2][1]).toBe('');
    expect(r0.rows[2][2]).toBe('');
    expect(r0.rows[2][3]).toContain('Div0');

    const sub = await officeClient.officeSheetRange(doc.doc_id, 0, 1, 1, 1, 2);
    expect(sub.row_start).toBe(1);
    expect(sub.col_start).toBe(1);
    expect(sub.rows).toEqual([['30', 'TRUE']]);

    const beyond = await officeClient.officeSheetRange(doc.doc_id, 0, 50, 10, 0, 10);
    expect(beyond.rows).toEqual([]);

    const sheetSearch = await officeClient.officeSearchSheet(doc.doc_id, 0, '财务', false, 10);
    expect(sheetSearch.hits).toEqual([
      { row: 1, col: 0, value: '财务概览' },
    ]);

    const edgeDown = await officeClient.officeSheetDataEdge(doc.doc_id, 0, 0, 0, 1, 0);
    expect(edgeDown).toEqual({ row: 2, col: 0 });
    await expect(
      officeClient.officeSheetDataEdge(doc.doc_id, 0, 0, 0, 1, 1),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    const r1 = await officeClient.officeSheetRange(doc.doc_id, 1, 0, 10, 0, 10);
    expect(r1.sheet_name).toBe('Metrics');
    expect(r1.rows).toEqual([
      ['KPI', 'Score'],
      ['Throughput', '180'],
    ]);

    await expect(officeClient.officeSheetRange(doc.doc_id, 9, 0, 10, 0, 10)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    await expect(officeClient.officeGetSlide(doc.doc_id, 0)).rejects.toMatchObject({
      code: 'UNSUPPORTED_FORMAT',
    });

    await docClient.docClose(doc.doc_id);
  });

  it('parses DOCX outline and serves sanitized HTML, links, tables, and media via asset routes', async () => {
    const doc = await docClient.docOpen(fixtures.officeDocx);
    const info = await officeClient.officeGetInfo(doc.doc_id);
    expect(info.kind).toBe('docx');
    expect(info.format_ext).toBe('docx');
    expect(info.has_complex_elements).toBe(false);
    expect('docx_html' in info).toBe(false);
    expect(info.docx_outline).toEqual([
      { title: 'Overview', level: 1, paragraph_index: 0 },
      { title: 'Details', level: 2, paragraph_index: 1 },
    ]);

    const htmlAsset = await invoke<{
      matched: boolean;
      ok?: boolean;
      mime?: string;
      text?: string;
    }>('contract.read_asset_uri', { path: `/office/${doc.doc_id}/docx-html`, query: null });
    expect(htmlAsset).toMatchObject({
      matched: true,
      ok: true,
      mime: 'text/html; charset=utf-8',
    });
    expect(htmlAsset.text).toContain('<h1 id="ov-p-0">Overview</h1>');
    expect(htmlAsset.text).toContain('https://example.com/docs');
    expect(htmlAsset.text).toContain('data-ov-media="img_rIdImg1"');
    expect(htmlAsset.text).toContain('Cell 1');
    expect(htmlAsset.text).not.toContain('<script>');

    const mediaAsset = await invoke<{
      matched: boolean;
      ok?: boolean;
      mime?: string;
      magicHex?: string;
    }>('contract.read_asset_uri', { path: `/office/${doc.doc_id}/media/img_rIdImg1`, query: null });
    expect(mediaAsset).toMatchObject({
      matched: true,
      ok: true,
      mime: 'image/png',
      magicHex: '89504e47',
    });

    await expect(officeClient.officeSheetRange(doc.doc_id, 0, 0, 10, 0, 10)).rejects.toMatchObject({
      code: 'UNSUPPORTED_FORMAT',
    });
    await docClient.docClose(doc.doc_id);
  });

  it('loads PPTX metadata, aspect ratio, slides, and rejects out-of-bounds slides', async () => {
    const doc = await docClient.docOpen(fixtures.officePptx);
    const info = await officeClient.officeGetInfo(doc.doc_id);
    expect(info.kind).toBe('pptx');
    expect(info.has_complex_elements).toBe(true);
    expect(info.slide_count).toBe(2);
    expect(info.aspect_ratio).toBeCloseTo(16 / 9, 4);
    expect(info.slides).toEqual([
      { slide_index: 0, title: 'Architecture Deck' },
      // No title placeholder: empty title, UI falls back to a localized counter.
      { slide_index: 1, title: '' },
    ]);

    const slide0 = await officeClient.officeGetSlide(doc.doc_id, 0);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: { docId: doc.doc_id, action: 'office.get_slide', payload: { slide_index: 0 }, requestId: 0 },
    });
    expect(slide0.slide_index).toBe(0);
    expect(slide0.title).toBe('Architecture Deck');
    expect(slide0.html).toContain('Slide one summary');
    expect(slide0.html).toContain('data-ov-media="slide_0_rIdSlideImg1"');
    expect(slide0.aspect_ratio).toBeCloseTo(16 / 9, 4);

    const slide1 = await officeClient.officeGetSlide(doc.doc_id, 1);
    expect(slide1.title).toBe('');
    expect(slide1.html).toContain('Second slide body');
    expect(slide1.canvas_width).toBeGreaterThan(0);
    expect(slide1.canvas_height).toBeGreaterThan(0);

    const pptxSearch = await officeClient.officeSearchPptx(doc.doc_id, 'Second slide', false, 10);
    expect(pptxSearch.hits.length).toBe(1);
    expect(pptxSearch.hits[0].slide_index).toBe(1);

    await expect(officeClient.officeGetSlide(doc.doc_id, 99)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    await docClient.docClose(doc.doc_id);
  });

  it('handles legacy .doc boundary, corrupted files, malformed payloads, and fixture samples', async () => {
    const legacyDoc = await docClient.docOpen(fixtures.officeLegacyDoc);
    const legacyInfo = await officeClient.officeGetInfo(legacyDoc.doc_id);
    expect(legacyInfo.kind).toBe('legacy_unsupported');
    expect(legacyInfo.has_complex_elements).toBe(true);
    expect(legacyInfo.sheets).toEqual([]);
    expect(legacyInfo.slides).toEqual([]);

    await expect(
      invoke('doc_invoke', {
        docId: legacyDoc.doc_id,
        action: 'office.sheet_range',
        payload: { sheet_index: 0 },
        requestId: 0,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    await expect(
      invoke('doc_invoke', {
        docId: legacyDoc.doc_id,
        action: 'office.get_slide',
        payload: { slide_index: null },
        requestId: 0,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    await docClient.docClose(legacyDoc.doc_id);

    await expect(docClient.docOpen(fixtures.officeCorruptedXlsx)).rejects.toMatchObject({
      code: 'CORRUPTED_DOCUMENT',
    });

    expect(samples.officeInfos.map((entry) => entry.kind)).toEqual([
      'spreadsheet',
      'docx',
      'pptx',
      'legacy_unsupported',
    ]);
    expect(samples.officeInfos[0].sheets.length).toBe(1);
    expect(samples.officeSheetRange.rows[1]).toEqual(['总额', '']);
    expect(samples.officeSlide.slide_index).toBe(0);
  });
});
