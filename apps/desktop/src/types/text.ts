import type { ContentWidthMode } from './core';
export type {
  TextDocumentInfo,
  TailPollKind,
  TextTailPollResponse,
  TextLineSlice,
  TextViewportResponse,
  MdBlockDescriptor,
  MdHeadingIndex,
  MdAnchorTarget,
  MdDocumentIndexResponse,
  MdChunkRenderResult,
  MdSearchArgs,
  MdSearchHit,
  MdSearchResponse,
} from '../generated/text';
export type { FilterCombineMode } from '../generated/text';
export type {
  LogLevelCounts, TextFilterQuery, TextFilterSummary, TextFilteredViewportResponse,
  TextTimestampJumpResponse, MinimapBucket, TextMinimapResponse, TimeHistogramBucket,
  TextTimeHistogramResponse, TextExcerptSource, TextExcerptFormat, ExcerptBookmarkMeta,
  TextExcerptOptions, TextExportExcerptResponse, JsonLazyKind, JsonLazyChild,
  TextJsonChildrenResponse, TextJsonNodeSliceResponse, JsonSearchMatchIn,
  JsonSearchPathSegment, JsonSearchHit, TextJsonSearchResponse,
} from '../generated/insights';

export type TextViewMode =
  | 'source'
  | 'markdown'
  | 'csv_table'
  | 'json_tree'
  | 'ignore_rules'
  | 'config_view'
  | 'xml_tree'
  | 'prose_reader';

export type MarkdownWidthMode = ContentWidthMode;

export interface LogFixedPrefix {
  mode: 'off' | 'line' | 'time' | 'level' | 'field';
  field: string;
}

export interface TabViewState {
  startLine: number;
  colStart: number;
  wrap: boolean;
  showWhitespace?: boolean;
  logFixedPrefix?: LogFixedPrefix;
  fontSize: number;
  viewMode: TextViewMode;
  encodingOverride?: string | null;
  foldAllStacks?: boolean;
  collapsedStackHeads?: number[];
  expandedStackHeads?: number[];
  highlightRules?: Array<{
    id: string;
    pattern: string;
    slot: 0 | 1 | 2 | 3 | 4;
    enabled: boolean;
    caseSensitive: boolean;
  }>;
  searchOpen?: boolean;
  searchMode?: 'find' | 'filter';
  searchQuery?: string;
  excludeQuery?: string;
  includeChips?: Array<{ id: string; term: string; enabled: boolean; field?: boolean }>;
  excludeChips?: Array<{ id: string; term: string; enabled: boolean; field?: boolean }>;
  includeMode?: 'all' | 'any';
  selectedLevels?: string[];
  includeStackTraces?: boolean;
  caseSensitive?: boolean;
  useRegex?: boolean;
  selectedTimeRange?: { startMs: number; endMs: number } | null;
  histogramZoomStack?: Array<{ startMs: number; endMs: number }>;
  histogramOpen?: boolean;
  bookmarksOpen?: boolean;
  resultsDrawerOpen?: boolean;
  filterStartIndex?: number;
  focusedLineNumber?: number | null;
  tailEnabled?: boolean;
  forceLogMode?: boolean;
  mdTocOpen?: boolean;
  /** Code/plain-text outline panel open, remembered per document. */
  codeOutlineOpen?: boolean;
  mdWidthMode?: MarkdownWidthMode;
  mdChunkedMode?: boolean;
  /** Exact rendered-Markdown position; `startLine` holds the shared source line. */
  mdReaderAnchor?: {
    line: number;
    nth: number;
    ratio: number;
    topLine: number;
  };
}

export type { TextSaveExcerptResponse } from '../generated/desktop/text';
