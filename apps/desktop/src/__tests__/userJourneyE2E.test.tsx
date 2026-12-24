import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PdfViewer } from '../components/PdfViewer';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { mockBookmarkClient } from './support/bookmarkClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, EngineEventPayload } from '../types/engine';

const e2eLogTab: DocOpenResponse = {
  doc_id: 701,
  file_id: 'e2e-log',
  uri: 'file:///D:/logs/e2e.log',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: true,
  },
  metadata: { title: 'e2e.log', mime_or_ext: 'log', size_bytes: 5_242_880 },
  fast_fingerprint: 'fp-e2e-log',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 4,
};

const e2ePdfTab: DocOpenResponse = {
  doc_id: 702,
  file_id: 'e2e-pdf',
  uri: 'file:///D:/pdfs/e2e.pdf',
  viewer_kind: 'pdf',
  capabilities: {
    read: true,
    search: true,
    outline: true,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'e2e.pdf', mime_or_ext: 'pdf', size_bytes: 4096 },
  fast_fingerprint: 'fp-e2e-pdf',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 3,
};

function setupCommonLogMocks(opts?: { indexingComplete?: boolean }) {
  const indexingComplete = opts?.indexingComplete ?? true;
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
    total_lines: 6000,
    buckets: [],
    sampled: false,
    level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 0 },
    has_timestamps: false, has_stack_traces: false,
  });
  vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
    encoding: 'UTF-8',
    detected_encoding: 'UTF-8',
    supported_encodings: ['UTF-8'],
    total_lines: indexingComplete ? 6000 : 2000,
    indexing_complete: indexingComplete,
    is_markdown: false,
    is_csv: false,
    file_size: 5_242_880,
  });
  return vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_docId, startLine) => ({
    start_line: startLine,
    total_lines: 6000,
    indexing_complete: indexingComplete,
    lines: [
      {
        line_number: startLine,
        byte_offset: startLine * 80,
        text:
          startLine === 0
            ? '2026-12-04T10:00:00Z INFO startup ready'
            : `2026-12-04T10:45:00Z ERROR late error at ${startLine}`,
        truncated: false,
        total_line_bytes: 45,
      },
      {
        line_number: startLine + 1,
        byte_offset: (startLine + 1) * 80,
        text: '{"level":"error","service":"billing","trace_id":"tr-777"}',
        truncated: false,
        total_line_bytes: 58,
      },
    ],
  }));
}

describe('E2E User Journeys across all log & viewer controls', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  it('1) Large log !indexing_complete: Filter ERROR + Stack Fold + GoTo past 2000 does not clamp and exits Filter', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    const viewportSpy = setupCommonLogMocks({ indexingComplete: false });

    vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 2,
      scanned_lines: 6000,
      level_counts: { error: 1, warn: 0, info: 5999, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 1,
      scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 2,
      total_lines: 6000,
      lines: [
        {
          line_number: 3500,
          byte_offset: 280000,
          text: '2026-12-04T10:45:00Z ERROR late error at 3500',
          truncated: false,
          total_line_bytes: 45,
        },
        {
          line_number: 3501,
          byte_offset: 280046,
          text: '    at com.acme.Late.fail(Late.java:9)',
          truncated: false,
          total_line_bytes: 38,
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={e2eLogTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/INFO startup ready/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(screen.getByTestId('level-facet-error'));
    expect(await screen.findByText(/ERROR late error at 3500/)).toBeInTheDocument();
    expect(screen.getByText(/Late\.java:9/)).toBeInTheDocument();

    // Fold stacks via Tools menu collapses the continuation line
    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    fireEvent.click(screen.getByTestId('fold-stacks-toggle-btn'));
    expect(await screen.findByTestId('stack-folded-badge-3500')).toBeInTheDocument();
    expect(screen.queryByText(/Late\.java:9/)).not.toBeInTheDocument();

    // GoTo line 4200 (1-indexed) while indexingComplete === false -> must NOT clamp to 2000!
    viewportSpy.mockClear();
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    fireEvent.change(screen.getByTestId('goto-input'), { target: { value: '4200' } });
    fireEvent.click(screen.getByTestId('goto-submit-btn'));

    await waitFor(() => {
      expect(viewportSpy).toHaveBeenCalledWith(e2eLogTab.doc_id, 4199, expect.any(Number), 0, 8192);
    });
  });

  it('2) Regex preset -> Inspector Include preserves the regex and matches the field exactly -> F2 bookmark jump exits filter', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    const viewportSpy = setupCommonLogMocks({ indexingComplete: true });
    mockBookmarkClient();
    const filterSpy = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 1,
      scanned_lines: 6000,
      level_counts: { error: 1, warn: 0, info: 5999, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0,
      scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 1,
      total_lines: 6000,
      lines: [
        {
          line_number: 1,
          byte_offset: 80,
          text: '{"level":"error","service": "billing","trace_id":"tr-777","status":503}',
          truncated: false,
          total_line_bytes: 71,
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={e2eLogTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/INFO startup ready/)).toBeInTheDocument();

    // Open search, apply regex preset (.* becomes active)
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(screen.getByTestId('search-history-toggle'));
    fireEvent.click(await screen.findByTestId('search-preset-http_5xx'));
    expect(screen.getByTestId('search-regex-toggle')).toHaveClass('ov-btn-ghost-active');

    // An inspector field must not replace the active HTTP 5xx preset.
    const jsonLine = await screen.findByTestId('log-line-1');
    fireEvent.doubleClick(jsonLine);
    expect(screen.queryByTestId('log-inspector-drawer')).not.toBeInTheDocument();
    fireEvent.contextMenu(jsonLine);
    fireEvent.click(await screen.findByTestId('ctx-inspect-line'));
    const drawer = await screen.findByTestId('log-inspector-drawer');
    fireEvent.click(within(drawer).getByTestId('inspector-include-service'));

    await waitFor(() => {
      expect(filterSpy).toHaveBeenLastCalledWith(
        e2eLogTab.doc_id,
        expect.objectContaining({
          include: '',
          include_terms: ['\\b5\\d{2}\\b', '"service":"billing"'],
          field_terms: ['"service":"billing"'],
          use_regex: true,
        }),
        expect.any(Number),
      );
    });
    expect(screen.getByTestId('search-regex-toggle')).toHaveClass('ov-btn-ghost-active');

    // Toggle bookmark on filtered line 1 -> click bookmark in Bookmarks panel -> exits filter & jumps
    fireEvent.click(screen.getByTestId('bookmark-toggle-1'));
    const bmPanel = await screen.findByTestId('log-bookmarks-panel');
    viewportSpy.mockClear();
    fireEvent.click(within(bmPanel).getByTestId('bookmark-jump-1'));
    await waitFor(() => {
      expect(viewportSpy).toHaveBeenCalledWith(e2eLogTab.doc_id, 1, expect.any(Number), 0, 8192);
    });
  });

  it('3) Histogram time-range -> Clear range -> Export Excerpt Copy', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    setupCommonLogMocks({ indexingComplete: true });
    Object.assign(navigator, {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });

    vi.spyOn(engineClient, 'textGetTimeHistogram').mockResolvedValue({
      has_timestamps: true,
      min_ms: 1_700_000_000_000,
      max_ms: 1_700_000_600_000,
      sampled: false,
      total_matched: 10, total_errors: 2, total_warns: 1, filtered: false,
      peak_error_bucket_idx: 0, peak_total_bucket_idx: 0,
      largest_gap_start_idx: null, largest_gap_end_idx: null,
      buckets: [
        {
          start_ms: 1_700_000_000_000,
          end_ms: 1_700_000_059_999,
          label: '10:00',
          start_line: 0,
          total_count: 10,
          error_count: 2,
          warn_count: 1,
        },
      ],
    });
    const filterSpy = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 10,
      scanned_lines: 6000,
      level_counts: { error: 2, warn: 1, info: 7, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0,
      scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 10,
      total_lines: 6000,
      lines: [],
    });
    vi.spyOn(engineClient, 'textBuildExcerpt').mockResolvedValue({
      content: '2026-12-04T10:00:00Z ERROR [REDACTED_TOKEN]',
      line_count: 1,
      redacted_count: 1,
      truncated: false,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={e2eLogTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/INFO startup ready/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    fireEvent.click(screen.getByTestId('histogram-toggle-btn'));
    fireEvent.click(await screen.findByTestId('histogram-bar-0'), { shiftKey: true }); // LOG-11: Shift+click selects range, plain click jumps
    await waitFor(() => {
      expect(filterSpy).toHaveBeenLastCalledWith(
        e2eLogTab.doc_id,
        expect.objectContaining({
          start_ts_ms: 1_700_000_000_000,
          end_ts_ms: 1_700_000_059_999,
        }),
        expect.any(Number),
      );
    });

    fireEvent.click(screen.getByTestId('histogram-clear-range'));
    await waitFor(() => {
      expect(filterSpy).toHaveBeenLastCalledWith(
        e2eLogTab.doc_id,
        {
          include: '',
          exclude: '',
          case_sensitive: false,
          use_regex: false,
          levels: [],
        },
        expect.any(Number),
      );
    });

    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    fireEvent.click(screen.getByTestId('export-toggle-btn'));
    fireEvent.click(await screen.findByTestId('export-copy-btn'));
    expect(await screen.findByTestId('export-status-msg')).toHaveTextContent('Copied 1 lines');
  });

  it('4) Find -> Alt+L Drawer auto-focuses -> ArrowDown/Enter -> Esc cascade clears everything', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    let emitEvent: ((evt: EngineEventPayload) => void) | undefined;
    vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async (cb) => {
      emitEvent = cb;
      return () => {};
    });
    const viewportSpy = setupCommonLogMocks({ indexingComplete: true });
    vi.spyOn(engineClient, 'textSearch').mockImplementation(async (_docId, _q, _cs, reqId) => {
      emitEvent?.({
        event: 'search_hit_batch',
        doc_id: e2eLogTab.doc_id,
        request_id: reqId,
        anchors: [
          { kind: 'text_byte_range', start_byte: 0, end_byte: 5, line_hint: 10 },
          { kind: 'text_byte_range', start_byte: 80, end_byte: 85, line_hint: 20 },
        ],
      });
    });
    vi.spyOn(engineClient, 'textReadLines').mockResolvedValue([
      { line_number: 10, byte_offset: 0, text: 'line 10 error', truncated: false, total_line_bytes: 13 },
      { line_number: 20, byte_offset: 80, text: 'line 20 error', truncated: false, total_line_bytes: 13 },
    ]);

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={e2eLogTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/INFO startup ready/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = screen.getByPlaceholderText('Find in document...');
    fireEvent.change(searchInput, { target: { value: 'error' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    fireEvent.keyDown(window, { key: 'l', altKey: true });
    const drawer = await screen.findByTestId('search-results-drawer');
    await screen.findByTestId('search-result-row-10');
    const listScroller = drawer.querySelector('[data-testid="search-results-list"]') as HTMLElement;
    expect(listScroller).toBeTruthy();

    viewportSpy.mockClear();
    fireEvent.keyDown(listScroller, { key: 'ArrowDown' });
    await waitFor(() => {
      expect(viewportSpy).toHaveBeenCalledWith(e2eLogTab.doc_id, 20, expect.any(Number), 0, 8192);
    });

    // First Esc closes drawer; second Esc closes & resets search bar
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('search-results-drawer')).not.toBeInTheDocument();
    expect(screen.getByTestId('text-search-filter-bar')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('text-search-filter-bar')).not.toBeInTheDocument();
  });

  it('5) PdfViewer closes search cleanly and clears search hit highlights on Escape', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue({
      plugin_installed: true,
      password_required: false,
      page_count: 1,
      title: 'e2e.pdf',
      pages: [{ page_index: 0, width_pt: 612, height_pt: 792, label: null }],
      outline: [],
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
    });
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'pdfSearchDetailed').mockResolvedValue({
      total_matches: 1,
      truncated: false,
      scanned_no_text: false,
      matches: [
        {
          page_index: 0,
          rects: [{ x: 0.1, y: 0.2, w: 0.15, h: 0.04 }],
          snippet_before: 'Sample ',
          snippet_match: 'invoice',
          snippet_after: ' total',
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={e2ePdfTab} />
      </I18nextProvider>,
    );

    const page0 = await screen.findByTestId('pdf-page-0');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const pdfInput = screen.getByPlaceholderText('Find in PDF...');
    fireEvent.change(pdfInput, { target: { value: 'invoice' } });

    await waitFor(() => {
      expect(page0.querySelectorAll('[data-testid="pdf-active-hit-0"]').length).toBe(1);
    });

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByPlaceholderText('Find in PDF...')).not.toBeInTheDocument();
    expect(page0.querySelectorAll('[data-testid="pdf-active-hit-0"]').length).toBe(0);
  });
});
