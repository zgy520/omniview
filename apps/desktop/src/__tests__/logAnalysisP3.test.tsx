import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, EngineEventPayload } from '../types/engine';
import { loadSearchHistory } from '../components/text/utils/searchHistory';

const logTab: DocOpenResponse = {
  doc_id: 501,
  file_id: 'log-p3',
  uri: 'file:///D:/logs/p3_service.log',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'p3_service.log', mime_or_ext: 'log', size_bytes: 8192 },
  fast_fingerprint: 'fp-log-p3',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 2,
};

function mockBaseLogDoc() {
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
    total_lines: 40,
    buckets: [],
    sampled: false,
    level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 0 },
    has_timestamps: false, has_stack_traces: false,
  });
  vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
    encoding: 'UTF-8',
    detected_encoding: 'UTF-8',
    supported_encodings: ['UTF-8'],
    total_lines: 40,
    indexing_complete: true,
    is_markdown: false,
    is_csv: false,
    file_size: 8192,
  });
  return vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_docId, startLine) => ({
    start_line: startLine,
    total_lines: 40,
    indexing_complete: true,
    lines: [
      {
        line_number: startLine,
        byte_offset: startLine * 80,
        text: `2026-12-04T10:00:00Z INFO line-${startLine}`,
        truncated: false,
        total_line_bytes: 34,
      },
    ],
  }));
}

describe('Slice P3: Stack-preserving filter, streaming results drawer, debounce & history/presets', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('toggles +Stacks in Filter mode and displays attached stack line counts', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    mockBaseLogDoc();

    const filterSpy = vi
      .spyOn(engineClient, 'textFilterApply')
      .mockResolvedValueOnce({
        active: true,
        matched_lines: 16,
        scanned_lines: 40,
        level_counts: { error: 2, warn: 1, info: 35, debug: 2, other: 0 },
        truncated: false,
        attached_stack_lines: 14,
        scanning: false,
      })
      .mockResolvedValueOnce({
        active: true,
        matched_lines: 2,
        scanned_lines: 40,
        level_counts: { error: 2, warn: 1, info: 35, debug: 2, other: 0 },
        truncated: false,
        attached_stack_lines: 0,
        scanning: false,
      });

    const rows = Array.from({ length: 16 }, (_, i) => {
      const text = i === 0 || i === 15
        ? '2026-12-04T10:00:05Z ERROR RuntimeException'
        : '    at com.acme.App.run(App.java:18)';
      return { line_number: i + 5, byte_offset: 300 + i * 64, text, truncated: false, total_line_bytes: text.length };
    });
    const viewport = vi.spyOn(engineClient, 'textReadFilteredViewport').mockImplementation(async (_, start, count) => {
      const matched = filterSpy.mock.lastCall?.[1].include_stack_traces === false ? [rows[0], rows[15]] : rows;
      return { start_index: start, total_matched: matched.length, total_lines: 40, lines: matched.slice(start, start + count) };
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={logTab} />
      </I18nextProvider>,
    );

    expect(await screen.findByText(/INFO line-0/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(screen.getByTestId('level-facet-error'));

    expect(await screen.findByTestId('filter-attached-stacks-count')).toHaveTextContent(
      '(+14 stack)',
    );
    expect(screen.getByTestId('filter-match-count')).toHaveTextContent('2 / 40 lines');
    expect(screen.getByTestId('level-facet-error')).toHaveTextContent('2');
    expect(filterSpy).toHaveBeenNthCalledWith(
      1,
      logTab.doc_id,
      expect.not.objectContaining({ include_stack_traces: false }),
      expect.any(Number),
    );

    expect(screen.getByTestId('log-line-6')).toBeInTheDocument();
    viewport.mockClear();
    fireEvent.click(screen.getByTestId('filter-keep-stacks-toggle'));

    await waitFor(() => {
      expect(filterSpy).toHaveBeenNthCalledWith(
        2,
        logTab.doc_id,
        expect.objectContaining({ include_stack_traces: false }),
        expect.any(Number),
      );
    });
    await waitFor(() => expect(screen.queryByTestId('log-line-6')).not.toBeInTheDocument());
    expect(screen.getByTestId('log-line-20')).toBeInTheDocument();
    expect(screen.queryByTestId('filter-attached-stacks-count')).not.toBeInTheDocument();
    expect(screen.getByTestId('filter-match-count')).toHaveTextContent('2 / 40 lines');
    // Single-row probes resolve the anchor. Only one page read should follow.
    expect(viewport.mock.calls.filter(([, , count]) => count > 1)).toHaveLength(1);
  });

  it('aggregates streaming hits into SearchResultsDrawer, fetches snippets, highlights centered matches, and jumps cleanly', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    let emitEngineEvent: ((evt: EngineEventPayload) => void) | undefined;
    vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async (cb) => {
      emitEngineEvent = cb;
      return () => {};
    });
    const viewportSpy = mockBaseLogDoc();
    vi.spyOn(engineClient, 'textSearch').mockImplementation(async (_docId, _q, _cs, reqId) => {
      emitEngineEvent?.({
        event: 'search_hit_batch',
        doc_id: logTab.doc_id,
        request_id: reqId,
        anchors: [
          { kind: 'text_byte_range', start_byte: 400, end_byte: 407, line_hint: 12 },
          { kind: 'text_byte_range', start_byte: 440, end_byte: 447, line_hint: 12 },
          { kind: 'text_byte_range', start_byte: 900, end_byte: 907, line_hint: 25 },
        ],
      });
    });

    const longPrefix = '2026-12-04T10:12:00Z INFO '.padEnd(110, '.');
    const readLinesSpy = vi.spyOn(engineClient, 'textReadLines').mockResolvedValue([
      {
        line_number: 12,
        byte_offset: 380,
        text: `${longPrefix} timeout on upstream-node-A while waiting for timeout ack`,
        truncated: false,
        total_line_bytes: 170,
      },
      {
        line_number: 25,
        byte_offset: 880,
        text: '2026-12-04T10:25:00Z ERROR timeout final',
        truncated: false,
        total_line_bytes: 40,
      },
    ]);

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={logTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/INFO line-0/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const input = await screen.findByPlaceholderText('Find in document...');
    fireEvent.change(input, { target: { value: 'timeout' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    fireEvent.click(screen.getByTestId('search-results-drawer-toggle'));
    const drawer = await screen.findByTestId('search-results-drawer');
    // Streamed hits arrive asynchronously after the drawer opens.
    await waitFor(() => expect(drawer).toHaveTextContent('2 lines · 3 hits'));

    await waitFor(() => {
      expect(readLinesSpy).toHaveBeenCalled();
    });

    const row12 = await screen.findByTestId('search-result-row-12');
    expect(within(row12).getByTestId('search-result-hits-12')).toHaveTextContent('×2');
    expect(row12.querySelector('mark')).toHaveTextContent('timeout');

    viewportSpy.mockClear();
    const row25 = screen.getByTestId('search-result-row-25');
    fireEvent.click(row25);
    await waitFor(() => {
      expect(viewportSpy).toHaveBeenCalledWith(logTab.doc_id, 25, expect.any(Number), 0, 8192);
    });
  });

  it('debounces rapid typing, saves queries to history on Enter, applies presets, and pins/removes entries', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    mockBaseLogDoc();

    const searchSpy = vi.spyOn(engineClient, 'textSearch').mockResolvedValue();
    const filterSpy = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 3,
      scanned_lines: 40,
      level_counts: { error: 3, warn: 0, info: 37, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0,
      scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 3,
      total_lines: 40,
      lines: [],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={logTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/INFO line-0/)).toBeInTheDocument();

    vi.useFakeTimers();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const input = screen.getByPlaceholderText('Find in document...');

    // Rapid typing should coalesce via 180ms debounce into 1 call
    fireEvent.change(input, { target: { value: 'c' } });
    fireEvent.change(input, { target: { value: 'co' } });
    fireEvent.change(input, { target: { value: 'conn' } });
    expect(searchSpy).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(searchSpy).toHaveBeenCalledTimes(1);
    expect(searchSpy).toHaveBeenLastCalledWith(
      logTab.doc_id,
      'conn',
      false,
      expect.any(Number),
      false,
      '',
    );

    // Pressing Enter records complete query into history immediately
    fireEvent.keyDown(input, { key: 'Enter' });
    vi.useRealTimers();

    expect(loadSearchHistory().map((h) => h.query)).toContain('conn');

    // Open history & preset popover -> apply HTTP 5xx preset -> switches to Filter + regex
    fireEvent.click(screen.getByTestId('search-history-toggle'));
    const popover = await screen.findByTestId('search-history-popover');
    expect(popover).toHaveTextContent('conn');

    fireEvent.click(screen.getByTestId('search-preset-http_5xx'));
    await waitFor(() => {
      expect(filterSpy).toHaveBeenLastCalledWith(
        logTab.doc_id,
        expect.objectContaining({
          include: '\\b5\\d{2}\\b',
          use_regex: true,
        }),
        expect.any(Number),
      );
    });

    // Re-open popover and test pinning + clear unpinned
    fireEvent.click(screen.getByTestId('search-history-toggle'));
    const saved = loadSearchHistory();
    expect(saved.length).toBe(2);
    const connItem = saved.find((i) => i.query === 'conn')!;
    fireEvent.click(screen.getByTestId(`history-pin-${connItem.id}`));
    fireEvent.click(screen.getByTestId('history-clear-btn'));

    const remaining = loadSearchHistory();
    expect(remaining.map((i) => i.query)).toEqual(['conn']);
    expect(remaining[0].pinned).toBe(true);
  });

  it('clears search input, exclude input, and active filters via clear buttons and Escape/Close', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    const viewportSpy = mockBaseLogDoc();

    const filterSpy = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 1,
      scanned_lines: 40,
      level_counts: { error: 1, warn: 0, info: 39, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0,
      scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 1,
      total_lines: 40,
      lines: [
        {
          line_number: 9,
          byte_offset: 720,
          text: '2026-12-04T10:09:00Z ERROR filtered-line',
          truncated: false,
          total_line_bytes: 40,
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={logTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/INFO line-0/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(screen.getByTestId('search-mode-filter'));

    const searchInput = screen.getByPlaceholderText('Find in document...');
    const excludeInput = screen.getByTestId('search-exclude-input');
    fireEvent.change(searchInput, { target: { value: 'timeout' } });
    fireEvent.change(excludeInput, { target: { value: 'health' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    expect(await screen.findByText(/ERROR filtered-line/)).toBeInTheDocument();
    expect(screen.getByTestId('include-chip-toggle-0')).toHaveTextContent('timeout');

    // Type draft text and verify explicit clear buttons remain unobstructed by '+' and history toggle
    fireEvent.change(searchInput, { target: { value: 'draft' } });
    fireEvent.click(screen.getByTestId('search-query-clear'));
    expect(searchInput).toHaveValue('');
    fireEvent.click(screen.getByTestId('search-exclude-clear'));
    expect(excludeInput).toHaveValue('');

    // Re-apply level filter then test one-click Clear Filter button
    fireEvent.click(screen.getByTestId('level-facet-error'));
    expect(await screen.findByText(/ERROR filtered-line/)).toBeInTheDocument();

    viewportSpy.mockClear();
    filterSpy.mockClear();
    fireEvent.click(screen.getByTestId('filter-clear-all-btn'));

    // LOG-16: clear-all keeps the anchor (filtered row was source line 9),
    // it no longer returns to the top of the file.
    expect(await screen.findByText(/INFO line-9/)).toBeInTheDocument();
    expect(screen.queryByText(/INFO line-0/)).not.toBeInTheDocument();
    expect(filterSpy).toHaveBeenCalledWith(
      logTab.doc_id,
      {
        include: '',
        exclude: '',
        case_sensitive: false,
        use_regex: false,
        levels: [],
      },
      expect.any(Number),
    );
    expect(viewportSpy).toHaveBeenCalled();

    // Apply filter again, then press Escape -> closes bar AND exits filtered view cleanly
    fireEvent.click(screen.getByTestId('level-facet-error'));
    expect(await screen.findByText(/ERROR filtered-line/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('text-search-filter-bar')).not.toBeInTheDocument();
    // Escape/close shares the clear-all anchor semantics (LOG-16).
    expect(await screen.findByText(/INFO line-9/)).toBeInTheDocument();
  });

  it.each([false, true])('distinguishes zero matches from an incomplete filter (partial=%s)', async (partial) => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    mockBaseLogDoc();

    vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 0,
      scanned_lines: 40,
      level_counts: { error: 0, warn: 0, info: 40, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0,
      scanning: false,
      partial,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 0,
      total_lines: 40,
      lines: [],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={logTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/INFO line-0/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(screen.getByTestId('level-facet-error'));

    const emptyState = await screen.findByTestId('filter-empty-state');
    expect(emptyState).toHaveTextContent(partial ? 'Incomplete scan' : 'No log lines match the current filter');

    fireEvent.click(screen.getByTestId('filter-empty-clear-btn'));
    expect(await screen.findByText(/INFO line-0/)).toBeInTheDocument();
    expect(screen.queryByTestId('filter-empty-state')).not.toBeInTheDocument();
  });

  it('streams progressive filter without premature empty state or redundant minimap rescans', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    mockBaseLogDoc();
    const minimapSpy = vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 40,
      buckets: [],
      sampled: false,
      level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 0 },
      has_timestamps: false, has_stack_traces: false,
    });

    vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 0,
      scanned_lines: 10,
      level_counts: { error: 0, warn: 0, info: 10, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0,
      scanning: true,
    });

    const filteredVpSpy = vi
      .spyOn(engineClient, 'textReadFilteredViewport')
      .mockResolvedValueOnce({
        start_index: 0,
        total_matched: 0,
        total_lines: 40,
        lines: [],
      })
      .mockResolvedValue({
        start_index: 0,
        total_matched: 2,
        total_lines: 40,
        lines: [
          {
            line_number: 25,
            byte_offset: 1200,
            text: '2026-12-05T01:05:00Z ERROR bg-matched-1',
            truncated: false,
            total_line_bytes: 39,
          },
          {
            line_number: 26,
            byte_offset: 1250,
            text: '2026-12-05T01:05:01Z ERROR bg-matched-2',
            truncated: false,
            total_line_bytes: 39,
          },
        ],
      });

    const statusSpy = vi
      .spyOn(engineClient, 'textFilterStatus')
      .mockResolvedValueOnce({
        active: true,
        matched_lines: 2,
        scanned_lines: 30,
        level_counts: { error: 2, warn: 0, info: 28, debug: 0, other: 0 },
        truncated: false,
        attached_stack_lines: 0,
        scanning: true,
      })
      .mockResolvedValue({
        active: true,
        matched_lines: 2,
        scanned_lines: 40,
        level_counts: { error: 2, warn: 0, info: 38, debug: 0, other: 0 },
        truncated: false,
        attached_stack_lines: 0,
        scanning: false,
      });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={logTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/INFO line-0/)).toBeInTheDocument();
    await waitFor(() => {
      expect(minimapSpy).toHaveBeenCalled();
    });
    const minimapCallsBeforeFilter = minimapSpy.mock.calls.length;

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(screen.getByTestId('level-facet-error'));

    // Scanning badge renders while empty state stays hidden during Stage 1
    expect(await screen.findByTestId('filter-scanning-badge')).toBeInTheDocument();
    expect(screen.queryByTestId('filter-empty-state')).not.toBeInTheDocument();

    // Background polling delivers matched lines and ends scanning without extra minimap scans
    expect(await screen.findByText(/ERROR bg-matched-1/)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByTestId('filter-scanning-badge')).not.toBeInTheDocument();
    });
    expect(statusSpy).toHaveBeenCalled();
    expect(filteredVpSpy).toHaveBeenCalled();
    expect(minimapSpy.mock.calls.length).toBe(minimapCallsBeforeFilter);
  });

  it('aligns primary filter count with level facet counts and formats numbers consistently', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    mockBaseLogDoc();

    vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 180236,
      scanned_lines: 6097048,
      level_counts: { error: 45062, warn: 171375, info: 456854, debug: 81023, other: 0 },
      truncated: false,
      attached_stack_lines: 135174,
      scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 180236,
      total_lines: 40,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '2026-12-03 00:00:03.407 ERROR [payment-svc] upstream_request_failed',
          truncated: false,
          total_line_bytes: 67,
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={logTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/INFO line-0/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(screen.getByTestId('level-facet-error'));

    expect(await screen.findByTestId('filter-attached-stacks-count')).toHaveTextContent(
      '(+135.17K stack)',
    );
    expect(screen.getByTestId('filter-match-count')).toHaveTextContent('45.06K / 40 lines');
    expect(screen.getByTestId('filter-match-count')).toHaveAccessibleName(/45,062 \/ 40 lines/);
    expect(screen.getByTestId('filter-match-count')).toHaveAccessibleName(/135,174 stack/);
    expect(screen.getByTestId('level-facet-error')).toHaveTextContent('ERROR45.06K');
    expect(screen.getByTestId('level-facet-error')).toHaveAccessibleName('ERROR: 45,062');
    expect(screen.getByTestId('level-facet-warn')).toHaveTextContent('WARN171.38K');
    expect(screen.getByTestId('level-facet-warn')).toHaveAccessibleName('WARN: 171,375');
  });

  it('supports multi-term include chips (AND/OR), multi-exclude chips, toggle/remove, and clear all', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    mockBaseLogDoc();

    const filterSpy = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 1,
      scanned_lines: 40,
      level_counts: { error: 0, warn: 0, info: 40, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0,
      scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 1,
      total_lines: 40,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '2026-12-05T01:00:00Z INFO [search-engine] [worker-01] ok',
          truncated: false,
          total_line_bytes: 56,
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={logTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/INFO line-0/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(screen.getByTestId('search-mode-filter'));

    const includeInput = screen.getByPlaceholderText('Find in document...');
    const excludeInput = screen.getByTestId('search-exclude-input');

    // Commit two include terms via Enter
    fireEvent.change(includeInput, { target: { value: 'search-engine' } });
    fireEvent.keyDown(includeInput, { key: 'Enter' });
    fireEvent.change(includeInput, { target: { value: 'worker-01' } });
    fireEvent.keyDown(includeInput, { key: 'Enter' });

    await waitFor(() => {
      expect(filterSpy).toHaveBeenLastCalledWith(
        logTab.doc_id,
        expect.objectContaining({
          include: '',
          include_terms: ['search-engine', 'worker-01'],
        }),
        expect.any(Number),
      );
    });
    expect(screen.getByTestId('filter-chips-bar')).toBeInTheDocument();
    expect(screen.getByTestId('filter-include-mode-toggle')).toHaveTextContent('ALL (AND)');

    // Toggle AND -> OR
    fireEvent.click(screen.getByTestId('filter-include-mode-toggle'));
    await waitFor(() => {
      expect(filterSpy).toHaveBeenLastCalledWith(
        logTab.doc_id,
        expect.objectContaining({
          include_terms: ['search-engine', 'worker-01'],
          include_mode: 'any',
        }),
        expect.any(Number),
      );
    });
    expect(screen.getByTestId('filter-include-mode-toggle')).toHaveTextContent('ANY (OR)');

    // Commit two exclude terms via Enter & '+' button
    fireEvent.change(excludeInput, { target: { value: '10.21.15.100' } });
    fireEvent.keyDown(excludeInput, { key: 'Enter' });
    fireEvent.change(excludeInput, { target: { value: 'healthcheck' } });
    fireEvent.click(screen.getByTestId('filter-add-exclude-btn'));

    await waitFor(() => {
      expect(filterSpy).toHaveBeenLastCalledWith(
        logTab.doc_id,
        expect.objectContaining({
          include_terms: ['search-engine', 'worker-01'],
          include_mode: 'any',
          exclude_terms: ['10.21.15.100', 'healthcheck'],
        }),
        expect.any(Number),
      );
    });

    // Temporarily disable first exclude chip -> only second exclude remains active
    fireEvent.click(screen.getByTestId('exclude-chip-toggle-0'));
    await waitFor(() => {
      expect(filterSpy).toHaveBeenLastCalledWith(
        logTab.doc_id,
        expect.objectContaining({
          exclude_terms: ['healthcheck'],
        }),
        expect.any(Number),
      );
    });

    // Backspace on empty exclude input removes last exclude chip
    fireEvent.keyDown(excludeInput, { key: 'Backspace' });
    await waitFor(() => {
      expect(screen.queryByTestId('exclude-chip-toggle-1')).not.toBeInTheDocument();
    });

    // Clear all removes chip bar completely
    fireEvent.click(screen.getByTestId('filter-clear-all-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('filter-chips-bar')).not.toBeInTheDocument();
    });
  });

  it('links multi-term include (AND/OR) and exclude chips seamlessly between Find and Filter modes', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    mockBaseLogDoc();

    const searchSpy = vi.spyOn(engineClient, 'textSearch').mockResolvedValue();
    const filterSpy = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 1,
      scanned_lines: 40,
      level_counts: { error: 0, warn: 0, info: 40, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0,
      scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 1,
      total_lines: 40,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '2026-12-05T01:00:00Z INFO [search-engine] [worker-01] ok',
          truncated: false,
          total_line_bytes: 56,
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={logTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/INFO line-0/)).toBeInTheDocument();

    // Start directly in Find mode
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const includeInput = screen.getByPlaceholderText('Find in document...');
    const excludeInput = screen.getByTestId('search-exclude-input');

    // Add include chips in Find mode via '+' button and Ctrl+Enter
    fireEvent.change(includeInput, { target: { value: 'search-engine' } });
    fireEvent.click(screen.getByTestId('filter-add-include-btn'));
    fireEvent.change(includeInput, { target: { value: 'worker-01' } });
    fireEvent.keyDown(includeInput, { key: 'Enter', ctrlKey: true });

    // Add multiple exclude chips in Find mode via Enter
    fireEvent.change(excludeInput, { target: { value: '10.21.15.100' } });
    fireEvent.keyDown(excludeInput, { key: 'Enter' });
    fireEvent.change(excludeInput, { target: { value: 'healthcheck' } });
    fireEvent.keyDown(excludeInput, { key: 'Enter' });

    await waitFor(() => {
      expect(searchSpy).toHaveBeenLastCalledWith(
        logTab.doc_id,
        '',
        false,
        expect.any(Number),
        false,
        '',
        {
          includeTerms: ['search-engine', 'worker-01'],
          excludeTerms: ['10.21.15.100', 'healthcheck'],
          includeMode: 'all',
        },
      );
    });

    // Toggle AND -> OR directly in Find mode
    fireEvent.click(screen.getByTestId('filter-include-mode-toggle'));
    await waitFor(() => {
      expect(searchSpy).toHaveBeenLastCalledWith(
        logTab.doc_id,
        '',
        false,
        expect.any(Number),
        false,
        '',
        {
          includeTerms: ['search-engine', 'worker-01'],
          excludeTerms: ['10.21.15.100', 'healthcheck'],
          includeMode: 'any',
        },
      );
    });

    // Switch Find -> Filter: all 4 chips + 'any' mode remain intact and immediately apply
    fireEvent.click(screen.getByTestId('search-mode-filter'));
    await waitFor(() => {
      expect(filterSpy).toHaveBeenLastCalledWith(
        logTab.doc_id,
        expect.objectContaining({
          include: '',
          exclude: '',
          include_terms: ['search-engine', 'worker-01'],
          exclude_terms: ['10.21.15.100', 'healthcheck'],
          include_mode: 'any',
        }),
        expect.any(Number),
      );
    });
    expect(screen.getByTestId('filter-chips-bar')).toBeInTheDocument();

    // Disable second include chip in Filter mode, then switch back to Find mode
    fireEvent.click(screen.getByTestId('include-chip-toggle-1'));
    searchSpy.mockClear();
    fireEvent.click(screen.getByTestId('search-mode-find'));
    await waitFor(() => {
      expect(searchSpy).toHaveBeenLastCalledWith(
        logTab.doc_id,
        '',
        false,
        expect.any(Number),
        false,
        '',
        {
          includeTerms: ['search-engine'],
          excludeTerms: ['10.21.15.100', 'healthcheck'],
          includeMode: 'any',
        },
      );
    });

    // Clear all works in Find mode when chips are present
    fireEvent.click(screen.getByTestId('filter-clear-all-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('filter-chips-bar')).not.toBeInTheDocument();
    });
  });
});
