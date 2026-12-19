import type { ProjectSheetArgs, ProjectedRangeArgs, SheetProjection } from '../generated/office';
import type {
  DocxBlockDescriptor,
  DocxChunkRenderResult,
  OfficeDocumentInfo,
  PptxSearchResponse,
  PptxSlideContent,
  PptxTitleScanResponse,
  SheetDataEdgeResponse,
  SheetRangeResponse,
  SheetSearchResponse,
} from '../types/office';
import { buildOfficeDocxHtmlUrl } from './assets';
import { notifyBlockedSourceFromResponse } from './externalChangeRegistry';
import { invokeDocumentAction } from './contractClient';

export class OfficeRenderUnavailableError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`docx-html ${status}`);
    this.name = 'OfficeRenderUnavailableError';
    this.status = status;
  }
}

export const officeClient = {
  async officeGetInfo(docId: number): Promise<OfficeDocumentInfo> {
    return invokeDocumentAction(docId, 'office.get_info', null);
  },

  async officeFetchDocxHtml(
    docId: number,
    opts: { requestId?: number; signal?: AbortSignal } = {},
  ): Promise<string> {
    const resp = await fetch(buildOfficeDocxHtmlUrl(docId, opts.requestId ?? 0), {
      cache: 'no-store',
      signal: opts.signal,
    });
    if (!resp.ok) {
      notifyBlockedSourceFromResponse(docId, resp, opts.signal);
      throw new OfficeRenderUnavailableError(resp.status);
    }
    return resp.text();
  },

  async officeProjectSheet(docId: number, args: ProjectSheetArgs, requestId: number): Promise<SheetProjection> {
    return invokeDocumentAction(docId, 'office.project_sheet', args, requestId);
  },

  async officeProjectedRange(docId: number, args: ProjectedRangeArgs): Promise<SheetRangeResponse> {
    return invokeDocumentAction(docId, 'office.projected_range', args);
  },

  async officeSheetRange(
    docId: number,
    sheetIndex: number,
    rowStart: number,
    rowCount: number,
    colStart: number,
    colCount: number,
    includeFormulas?: boolean,
    requestId = 0,
  ): Promise<SheetRangeResponse> {
    return invokeDocumentAction(docId, 'office.sheet_range', {
      sheet_index: sheetIndex,
      row_start: rowStart,
      row_count: rowCount,
      col_start: colStart,
      col_count: colCount,
      ...(includeFormulas === undefined ? {} : { include_formulas: includeFormulas }),
    }, requestId);
  },

  async officeCellFormula(docId: number, sheet: number, row: number, col: number, requestId: number): Promise<string | null> {
    const window = await officeClient.officeSheetRange(docId, sheet, row, 1, col, 1, true, requestId);
    return window.formulas.find((f) => f.row === row && f.col === col)?.formula ?? null;
  },

  async officeGetSlide(docId: number, slideIndex: number): Promise<PptxSlideContent> {
    return invokeDocumentAction(docId, 'office.get_slide', {
      slide_index: slideIndex,
    });
  },

  async officeSearchSheet(
    docId: number,
    sheetIndex: number,
    query: string,
    caseSensitive = false,
    maxHits = 500,
    requestId = 0,
  ): Promise<SheetSearchResponse> {
    return invokeDocumentAction(
      docId,
      'office.search_sheet',
      {
        sheet_index: sheetIndex,
        query,
        case_sensitive: caseSensitive,
        max_hits: maxHits,
      },
      requestId,
    );
  },

  async officeSheetDataEdge(
    docId: number,
    sheetIndex: number,
    row: number,
    col: number,
    dr: -1 | 0 | 1,
    dc: -1 | 0 | 1,
    requestId = 0,
  ): Promise<SheetDataEdgeResponse> {
    return invokeDocumentAction(
      docId,
      'office.sheet_data_edge',
      {
        sheet_index: sheetIndex,
        row,
        col,
        dr,
        dc,
      },
      requestId,
    );
  },

  async officeSearchPptx(
    docId: number,
    query: string,
    caseSensitive = false,
    maxHits = 200,
    requestId = 0,
  ): Promise<PptxSearchResponse> {
    return invokeDocumentAction(
      docId,
      'office.search_pptx',
      {
        query,
        case_sensitive: caseSensitive,
        max_hits: maxHits,
      },
      requestId,
    );
  },

  async officeScanPptxTitles(
    docId: number,
    startSlide = 1,
    maxSlides = 50,
    requestId = 0,
  ): Promise<PptxTitleScanResponse> {
    return invokeDocumentAction(
      docId,
      'office.scan_pptx_titles',
      {
        start_slide: startSlide,
        max_slides: maxSlides,
      },
      requestId,
    );
  },

  async officeGetDocxBlocks(docId: number, requestId = 0): Promise<DocxBlockDescriptor[]> {
    return invokeDocumentAction(docId, 'office.docx_blocks', null, requestId);
  },

  async officeRenderDocxChunk(
    docId: number,
    blockStart: number,
    blockCount: number,
    requestId = 0,
  ): Promise<DocxChunkRenderResult> {
    return invokeDocumentAction(
      docId,
      'office.docx_render_chunk',
      {
        block_start: blockStart,
        block_count: blockCount,
      },
      requestId,
    );
  },
};
