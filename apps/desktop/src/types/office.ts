import type { ContentWidthMode } from './core';

export interface OfficeTabViewState {
  sheetIndex: number;
  selectedRow: number;
  selectedCol: number;
  scrollRowStart?: number;
  scrollColStart?: number;
  freezeHeader: boolean;
  slideIndex: number;
  outlineOpen: boolean;
  paragraphIndex: number;
  docxScrollTop?: number;
  docxWidthMode?: ContentWidthMode;
  docxZoom?: number;
}

export type {
  DocxBlockDescriptor,
  DocxChunkRenderResult,
  DocxOutlineItem,
  DocxPageLayout,
  OfficeDocumentInfo,
  OfficeKind,
  PptxSearchHit,
  PptxSearchResponse,
  PptxSlideContent,
  PptxSlideSummary,
  PptxTitleScanResponse,
  SheetCellStyle,
  SheetDataEdgeResponse,
  SheetFormulaCell,
  SheetMergeRange,
  SheetMeta,
  SheetRangeResponse,
  SheetSearchHit,
  SheetSearchResponse,
} from '../generated/office';
