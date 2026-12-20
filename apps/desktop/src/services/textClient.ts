import type {
  FilterCombineMode,
  TextDocumentInfo,
  TextExcerptOptions,
  TextExcerptSource,
  TextExportExcerptResponse,
  TextFilterQuery,
  TextFilterSummary,
  TextFilteredViewportResponse,
  TextJsonChildrenResponse,
  TextJsonNodeSliceResponse,
  TextJsonSearchResponse,
  TextLineSlice,
  TextMinimapResponse,
  TextSaveExcerptResponse,
  TextTailPollResponse,
  TextTimeHistogramResponse,
  TextTimestampJumpResponse,
  TextViewportResponse,
  MdDocumentIndexResponse,
  MdChunkRenderResult,
  MdSearchResponse,
} from '../types/text';
import { buildCsvWindowUrl, buildDiffWindowUrl, buildMarkdownHtmlUrl } from './assets';
import { notifyBlockedSourceFromResponse } from './externalChangeRegistry';
import type { CsvWindowArgs, CsvWindowBody, DiffWindowArgs, DiffWindowBody } from '../generated/text';
import { invokeDesktopCommand, invokeDocumentAction } from './contractClient';
import { DESKTOP_COMMANDS } from '../generated/desktop/text';
import { isTauriRuntime } from './transport';
import { TEXT_EVENT_TOPICS, type TextIndexCompleted, type TextSearchCompleted } from '../generated/text';
import type { EngineEvent } from '../generated/core';

export function decodeTextIndexCompleted(event: EngineEvent): TextIndexCompleted | null {
  if (event.event !== 'viewer_event' || event.viewer_kind !== 'text' || event.topic !== TEXT_EVENT_TOPICS.indexCompleted) return null;
  const payload = event.payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const total = payload.total_lines;
  return typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? { total_lines: total } : null;
}

export function decodeTextSearchCompleted(
  event: EngineEvent,
): { requestId: number; payload: TextSearchCompleted } | null {
  if (event.event !== 'viewer_event' || event.viewer_kind !== 'text' || event.topic !== TEXT_EVENT_TOPICS.searchCompleted) return null;
  if (typeof event.request_id !== 'number') return null;
  const payload = event.payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const num = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
  const totalHits = num(payload.total_hits);
  const scannedLines = num(payload.scanned_lines);
  if (totalHits === null || scannedLines === null) return null;
  return {
    requestId: event.request_id,
    payload: {
      total_hits: totalHits,
      scanned_lines: scannedLines,
      truncated: payload.truncated === true,
      partial: payload.partial === true,
      cancelled: payload.cancelled === true,
      completed: payload.completed === true,
      failed: payload.failed === true,
    },
  };
}

/** The engine answered the rendered-Markdown request without content (cancelled or failed). */
export class MarkdownRenderUnavailableError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`md-html ${status}`);
    this.name = 'MarkdownRenderUnavailableError';
    this.status = status;
  }
}

export const textClient = {
  async textCsvWindow(docId: number, args: CsvWindowArgs, requestId: number, signal: AbortSignal) {
    const meta = await invokeDocumentAction(docId, 'text.csv_window', args, requestId);
    const response = await fetch(buildCsvWindowUrl(docId, meta.asset_id), { cache: 'no-store', signal });
    if (!response.ok) {
      notifyBlockedSourceFromResponse(docId, response, signal);
      throw new Error(`csv-window ${response.status}`);
    }
    const body: CsvWindowBody = await response.json();
    return { ...meta, ...body };
  },
  /**
   * Read-only diff window (TXT-04): metadata + inline spans via
   * `text.diff_window`, row text via the `diff-window/` asset (never JSON IPC
   * for the body). `close: true` releases the session's cached index and
   * returns no rows.
   */
  async textDiffWindow(docId: number, args: DiffWindowArgs, requestId: number, signal: AbortSignal) {
    const meta = await invokeDocumentAction(docId, 'text.diff_window', args, requestId);
    if (!meta.asset_id) return { ...meta, rows: [] as DiffWindowBody['rows'] };
    const response = await fetch(buildDiffWindowUrl(docId, meta.asset_id), { cache: 'no-store', signal });
    if (!response.ok) {
      notifyBlockedSourceFromResponse(docId, response, signal);
      throw new Error(`diff-window ${response.status}`);
    }
    const body: DiffWindowBody = await response.json();
    return { ...meta, ...body };
  },
  async textGetInfo(docId: number): Promise<TextDocumentInfo> {
    return invokeDocumentAction(docId, 'text.get_info', null);
  },

  async textReadViewport(
    docId: number,
    startLine: number,
    lineCount: number,
    colStart = 0,
    maxCols = 240,
  ): Promise<TextViewportResponse> {
    return invokeDocumentAction(docId, 'text.read_viewport', {
      start_line: startLine,
      line_count: lineCount,
      col_start: colStart,
      max_cols: maxCols,
    });
  },

  async textSetEncoding(docId: number, encodingName: string): Promise<TextDocumentInfo> {
    return invokeDocumentAction(docId, 'text.set_encoding', {
      encoding_name: encodingName,
    });
  },

  /**
   * Rendered, sanitized Markdown HTML, fetched as raw bytes from the asset protocol (the HTML of
   * a large document must not travel through JSON IPC). The engine renders once per content
   * revision; pass `requestId` to make an in-flight render cancellable via `requestCancel`.
   */
  async textRenderMarkdown(
    docId: number,
    opts: { requestId?: number; signal?: AbortSignal } = {},
  ): Promise<string> {
    const resp = await fetch(buildMarkdownHtmlUrl(docId, opts.requestId ?? 0), {
      cache: 'no-store',
      signal: opts.signal,
    });
    if (!resp.ok) {
      notifyBlockedSourceFromResponse(docId, resp, opts.signal);
      throw new MarkdownRenderUnavailableError(resp.status);
    }
    return resp.text();
  },

  async textSearch(
    docId: number,
    query: string,
    caseSensitive: boolean,
    requestId: number,
    useRegex = false,
    exclude = '',
    multi?: {
      includeTerms?: string[];
      excludeTerms?: string[];
      includeMode?: FilterCombineMode;
    },
  ): Promise<void> {
    await invokeDocumentAction(
      docId,
      'text.search',
      {
        query,
        include_terms: multi?.includeTerms ?? [],
        exclude,
        exclude_terms: multi?.excludeTerms ?? [],
        ...(multi?.includeMode === 'any' ? { include_mode: 'any' } : {}),
        case_sensitive: caseSensitive,
        use_regex: useRegex,
      },
      requestId,
    );
  },

  async textFilterApply(
    docId: number,
    query: TextFilterQuery,
    requestId: number,
  ): Promise<TextFilterSummary> {
    return invokeDocumentAction(
      docId,
      'text.filter_apply',
      { query },
      requestId,
    );
  },

  async textFilterStatus(docId: number): Promise<TextFilterSummary> {
    if (!isTauriRuntime()) {
      return {
        active: false,
        matched_lines: 0,
        scanned_lines: 0,
        level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 0 },
        truncated: false,
        attached_stack_lines: 0,
        scanning: false,
      };
    }
    return invokeDocumentAction(docId, 'text.filter_status', null);
  },

  async textReadFilteredViewport(
    docId: number,
    startIndex: number,
    lineCount: number,
    colStart = 0,
    maxCols = 240,
  ): Promise<TextFilteredViewportResponse> {
    return invokeDocumentAction(docId, 'text.read_filtered_viewport', {
      start_index: startIndex,
      line_count: lineCount,
      col_start: colStart,
      max_cols: maxCols,
    });
  },

  async textReadContextLines(
    docId: number,
    centerLine: number,
    before = 5,
    after = 5,
    colStart = 0,
    maxCols = 240,
  ): Promise<TextLineSlice[]> {
    return invokeDocumentAction(docId, 'text.read_context_lines', {
      center_line: centerLine,
      before,
      after,
      col_start: colStart,
      max_cols: maxCols,
    });
  },

  async textReadLines(
    docId: number,
    lineNumbers: number[],
    colStart = 0,
    maxCols = 320,
  ): Promise<TextLineSlice[]> {
    if (!isTauriRuntime() || lineNumbers.length === 0) return [];
    return invokeDocumentAction(docId, 'text.read_lines', {
      line_numbers: lineNumbers,
      col_start: colStart,
      max_cols: maxCols,
    });
  },

  async textReadFullLine(
    docId: number,
    lineNumber: number,
    maxBytes = 512 * 1024,
    options?: { aroundByte?: number; aroundEndByte?: number; requestId?: number },
  ): Promise<TextLineSlice | null> {
    if (!isTauriRuntime()) return null;
    return invokeDocumentAction(docId, 'text.read_full_line', {
      line_number: lineNumber,
      max_bytes: maxBytes,
      ...(options?.aroundByte !== undefined ? { around_byte: options.aroundByte } : {}),
      ...(options?.aroundEndByte !== undefined ? { around_end_byte: options.aroundEndByte } : {}),
    }, options?.requestId ?? 0);
  },

  /**
   * Lists the children of the JSON container at `[startByte, endByte)`.
   * `previewChars` opts into character-budget row previews (unescaped strings, compact
   * container text, `preview_truncated` flags); omit it for the legacy fixed previews.
   */
  async textJsonInspectChildren(
    docId: number,
    startByte = 0,
    endByte = 0,
    offset = 0,
    limit = 200,
    previewChars?: number,
  ): Promise<TextJsonChildrenResponse> {
    return invokeDocumentAction(docId, 'text.json_inspect_children', {
      start_byte: startByte,
      end_byte: endByte,
      offset,
      limit,
      ...(previewChars !== undefined ? { preview_chars: previewChars } : {}),
    });
  },

  async textJsonReadNode(
    docId: number,
    startByte: number,
    endByte: number,
    maxBytes = 512 * 1024,
  ): Promise<TextJsonNodeSliceResponse> {
    return invokeDocumentAction(docId, 'text.json_read_node', {
      start_byte: startByte,
      end_byte: endByte,
      max_bytes: maxBytes,
    });
  },

  async textJsonSearch(
    docId: number,
    query: string,
    caseSensitive = false,
    limit = 500,
    requestId = 0,
  ): Promise<TextJsonSearchResponse> {
    return invokeDocumentAction(
      docId,
      'text.json_search',
      {
        query,
        case_sensitive: caseSensitive,
        limit,
      },
      requestId,
    );
  },

  async textPollTail(docId: number): Promise<TextTailPollResponse> {
    return invokeDocumentAction(docId, 'text.poll_tail', null);
  },

  async textJumpTimestamp(docId: number, query: string): Promise<TextTimestampJumpResponse> {
    if (!isTauriRuntime()) {
      return { found: false, line_number: 0, matched_timestamp: null, exact: false };
    }
    return invokeDocumentAction(docId, 'text.jump_timestamp', { query });
  },

  async textGetMinimap(
    docId: number,
    bucketCount = 96,
    requestId = 0,
  ): Promise<TextMinimapResponse> {
    if (!isTauriRuntime()) {
      return { total_lines: 0, buckets: [], sampled: false,
        level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 0 }, has_timestamps: false, has_stack_traces: false };
    }
    return invokeDocumentAction(
      docId,
      'text.get_minimap',
      { bucket_count: bucketCount },
      requestId,
    );
  },

  async textGetTimeHistogram(
    docId: number,
    bucketCount = 48,
    requestId = 0,
    opts?: {
      startTsMs?: number | null;
      endTsMs?: number | null;
      useActiveFilter?: boolean;
    },
  ): Promise<TextTimeHistogramResponse> {
    if (!isTauriRuntime()) {
      return {
        has_timestamps: false,
        min_ms: null,
        max_ms: null,
        buckets: [],
        sampled: false,
        total_matched: 0,
        total_errors: 0,
        total_warns: 0,
        filtered: false,
        peak_error_bucket_idx: null,
        peak_total_bucket_idx: null,
        largest_gap_start_idx: null,
        largest_gap_end_idx: null,
      };
    }
    return invokeDocumentAction(
      docId,
      'text.get_time_histogram',
      {
        bucket_count: bucketCount,
        start_ts_ms: opts?.startTsMs ?? null,
        end_ts_ms: opts?.endTsMs ?? null,
        use_active_filter: Boolean(opts?.useActiveFilter),
      },
      requestId,
    );
  },

  async textBuildExcerpt(
    docId: number,
    source: TextExcerptSource,
    bookmarkLines: number[],
    sanitize: boolean,
    maxLines = 10000,
    options?: TextExcerptOptions,
  ): Promise<TextExportExcerptResponse> {
    if (!isTauriRuntime()) {
      return { content: '', line_count: 0, redacted_count: 0, truncated: false };
    }
    return invokeDocumentAction(docId, 'text.build_excerpt', {
      source,
      bookmark_lines: bookmarkLines,
      sanitize,
      max_lines: maxLines,
      ...(options ? { options } : {}),
    });
  },

  async textFindNext(
    docId: number,
    query: string,
    fromLine: number,
    backward = false,
    caseSensitive = false,
    requestId?: number,
  ): Promise<number | null> {
    if (!isTauriRuntime()) {
      return null;
    }
    return invokeDocumentAction(
      docId,
      'text.find_next',
      {
        query,
        from_line: fromLine,
        backward,
        case_sensitive: caseSensitive,
      },
      requestId,
    );
  },

  async textSaveExcerptFile(
    docId: number,
    source: TextExcerptSource,
    bookmarkLines: number[],
    sanitize: boolean,
    defaultName: string,
    maxLines = 10000,
    options?: TextExcerptOptions,
  ): Promise<TextSaveExcerptResponse> {
    if (!isTauriRuntime()) {
      return { saved: false, line_count: 0, redacted_count: 0, truncated: false };
    }
    return invokeDesktopCommand(DESKTOP_COMMANDS.textSaveExcerpt, {
      docId,
      source,
      bookmarkLines,
      sanitize,
      maxLines,
      defaultName,
      ...(options ? { options } : {}),
    });
  },

  async textMdIndex(
    docId: number,
    targetChunkBytes?: number,
    requestId = 0,
  ): Promise<MdDocumentIndexResponse> {
    return invokeDocumentAction(
      docId,
      'text.md_index',
      { target_chunk_bytes: targetChunkBytes ?? null },
      requestId,
    );
  },

  async textMdRenderChunk(
    docId: number,
    blockStart: number,
    blockCount: number,
    renderEpoch: number,
    requestId = 0,
  ): Promise<MdChunkRenderResult> {
    return invokeDocumentAction(
      docId,
      'text.md_render_chunk',
      {
        block_start: blockStart,
        block_count: blockCount,
        render_epoch: renderEpoch,
      },
      requestId,
    );
  },

  async textMdSearch(
    docId: number,
    query: string,
    caseSensitive: boolean,
    useRegex: boolean,
    renderEpoch: number,
    requestId = 0,
  ): Promise<MdSearchResponse> {
    return invokeDocumentAction(
      docId,
      'text.md_search',
      {
        query,
        case_sensitive: caseSensitive,
        use_regex: useRegex,
        render_epoch: renderEpoch,
      },
      requestId,
    );
  },
};
