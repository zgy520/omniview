import type { EngineEvent } from '../generated/core';
import { DESKTOP_PDF_COMMANDS } from '../generated/desktop/pdf';
import { PDF_EVENT_TOPICS, type PdfSearchProgress } from '../generated/pdf';
import type {
  PdfContentBox,
  PdfDocumentAnnotationItem,
  PdfDocumentDetails,
  PdfDocumentInfo,
  PdfInitialInfo,
  PdfPageAnnotation,
  PdfPageLink,
  PdfPrintResult,
  PdfSearchMatch,
  PdfSearchMatchRect,
  PdfSearchResponse,
  PdfSignatureInfo,
  PdfTextSpan,
} from '../types/pdf';
import { invokeDesktopCommand, invokeDocumentAction } from './contractClient';
import { isTauriRuntime } from './transport';

function isPdfSearchRect(value: unknown): value is PdfSearchMatchRect {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.x === 'number' &&
    typeof r.y === 'number' &&
    typeof r.w === 'number' &&
    typeof r.h === 'number'
  );
}

function isPdfSearchMatch(value: unknown): value is PdfSearchMatch {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  return (
    typeof m.page_index === 'number' &&
    Number.isSafeInteger(m.page_index) &&
    m.page_index >= 0 &&
    Array.isArray(m.rects) &&
    m.rects.every(isPdfSearchRect) &&
    typeof m.snippet_before === 'string' &&
    typeof m.snippet_match === 'string' &&
    typeof m.snippet_after === 'string'
  );
}

export function decodePdfSearchProgress(
  event: EngineEvent,
): { doc_id: number; request_id: number; progress: PdfSearchProgress } | null {
  if (
    event.event !== 'viewer_event' ||
    event.viewer_kind !== 'pdf' ||
    event.topic !== PDF_EVENT_TOPICS.searchProgress
  ) {
    return null;
  }
  const payload = event.payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  if (
    typeof p.scanned_pages !== 'number' ||
    !Number.isSafeInteger(p.scanned_pages) ||
    p.scanned_pages < 0 ||
    typeof p.total_pages !== 'number' ||
    !Number.isSafeInteger(p.total_pages) ||
    p.total_pages < 0 ||
    typeof p.truncated !== 'boolean' ||
    typeof p.done !== 'boolean' ||
    !Array.isArray(p.matches) ||
    !p.matches.every(isPdfSearchMatch)
  ) {
    return null;
  }
  return {
    doc_id: event.doc_id,
    request_id: event.request_id ?? 0,
    progress: {
      scanned_pages: p.scanned_pages,
      total_pages: p.total_pages,
      matches: p.matches,
      truncated: p.truncated,
      done: p.done,
    },
  };
}

export const pdfClient = {
  async pdfGetInfo(docId: number): Promise<PdfDocumentInfo> {
    return invokeDocumentAction(docId, 'pdf.get_info', null);
  },

  async pdfGetInitialInfo(docId: number): Promise<PdfInitialInfo> {
    return invokeDocumentAction(docId, 'pdf.get_initial_info', null);
  },

  async pdfGetDocumentDetails(docId: number, requestId: number): Promise<PdfDocumentDetails> {
    return invokeDocumentAction(docId, 'pdf.get_document_details', null, requestId);
  },

  async pdfUnlock(docId: number, password: string): Promise<PdfDocumentInfo> {
    return invokeDocumentAction(docId, 'pdf.unlock', { password });
  },

  async pdfPrefetchPages(
    docId: number,
    pageIndices: number[],
    scale: number,
    rotationDeg = 0,
    lossless = false,
  ): Promise<void> {
    if (!isTauriRuntime() || pageIndices.length === 0) return;
    await invokeDocumentAction(docId, 'pdf.prefetch_pages', {
      page_indices: pageIndices,
      scale,
      rotation_deg: rotationDeg,
      ...(lossless ? { lossless: true } : {}),
    });
  },

  async pdfGetPageText(docId: number, pageIndex: number): Promise<PdfTextSpan[]> {
    return invokeDocumentAction(docId, 'pdf.get_page_text', {
      page_index: pageIndex,
    });
  },

  async pdfGetPageContentBox(docId: number, pageIndex: number): Promise<PdfContentBox> {
    if (!isTauriRuntime()) {
      return { x: 0, y: 0, w: 1, h: 1 };
    }
    return invokeDocumentAction(docId, 'pdf.get_page_content_box', {
      page_index: pageIndex,
    });
  },

  async pdfGetPageLinks(docId: number, pageIndex: number): Promise<PdfPageLink[]> {
    if (!isTauriRuntime()) return [];
    return invokeDocumentAction(docId, 'pdf.get_page_links', {
      page_index: pageIndex,
    });
  },

  async pdfGetPageAnnotations(docId: number, pageIndex: number): Promise<PdfPageAnnotation[]> {
    if (!isTauriRuntime()) return [];
    return invokeDocumentAction(docId, 'pdf.get_page_annotations', {
      page_index: pageIndex,
    });
  },

  async pdfListAllAnnotations(
    docId: number,
    requestId: number,
  ): Promise<PdfDocumentAnnotationItem[]> {
    if (!isTauriRuntime()) return [];
    return invokeDocumentAction(
      docId,
      'pdf.list_all_annotations',
      null,
      requestId,
    );
  },

  async pdfGetSignatures(
    docId: number,
    requestId: number,
  ): Promise<PdfSignatureInfo | null> {
    if (!isTauriRuntime()) return null;
    return invokeDocumentAction(docId, 'pdf.get_signatures', null, requestId);
  },

  async pdfSaveAttachment(docId: number, index: number): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invokeDesktopCommand(DESKTOP_PDF_COMMANDS.saveAttachment, { docId, index });
  },

  async pdfOpenAttachment(docId: number, index: number): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invokeDesktopCommand(DESKTOP_PDF_COMMANDS.openAttachment, { docId, index });
  },

  async pdfPrintDocument(docId: number, currentPage: number): Promise<PdfPrintResult> {
    if (!isTauriRuntime()) {
      return { printed: false, pages_printed: 0, restricted: false };
    }
    return invokeDesktopCommand(DESKTOP_PDF_COMMANDS.printDocument, { docId, currentPage });
  },

  async pdfSearch(
    docId: number,
    query: string,
    caseSensitive: boolean,
    requestId: number,
  ): Promise<void> {
    await invokeDocumentAction(
      docId,
      'pdf.search',
      { query, case_sensitive: caseSensitive },
      requestId,
    );
  },

  async pdfSearchDetailed(
    docId: number,
    query: string,
    caseSensitive: boolean,
    wholeWord: boolean,
    requestId: number,
  ): Promise<PdfSearchResponse> {
    if (!isTauriRuntime()) {
      return { total_matches: 0, truncated: false, matches: [], scanned_no_text: false };
    }
    return invokeDocumentAction(
      docId,
      'pdf.search_detailed',
      {
        query,
        case_sensitive: caseSensitive,
        whole_word: wholeWord,
      },
      requestId,
    );
  },
};
