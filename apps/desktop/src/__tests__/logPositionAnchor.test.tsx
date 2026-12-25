import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import type { EngineEvent } from '../generated/core';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import type { TextFilterQuery } from '../types/text';
import { mockBookmarkClient } from './support/bookmarkClient';

const logTab: DocOpenResponse = {
  doc_id: 501,
  file_id: 'log-anchor',
  uri: 'file:///D:/logs/anchor.log',
  viewer_kind: 'text',
  capabilities: {
    read: true, search: true, outline: false, text_extract: true, edit: false, export: false,
  },
  metadata: { title: 'anchor.log', mime_or_ext: 'log', size_bytes: 64_000 },
  fast_fingerprint: 'fp-log-anchor',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 3,
};

const TOTAL = 1000;

function lineText(n: number): string {
  const level = n % 10 === 0 ? 'ERROR' : n % 5 === 0 ? 'WARN' : 'INFO';
  const trace = n === 300 || n === 100 || n === 500 ? ' trace_id=req-1' : '';
  return `2026-12-04T10:00:00Z ${level} line-${n}${trace}`;
}

function slice(n: number) {
  return {
    line_number: n,
    byte_offset: n * 64,
    text: lineText(n),
    truncated: false,
    total_line_bytes: 64,
  };
}

function matchedFor(payload: TextFilterQuery, total = TOTAL): number[] {
  if (payload.correlation) return [100, 300, 500];
  let lines = Array.from({ length: total }, (_, i) => i);
  if (payload.recent_lines) lines = lines.slice(-payload.recent_lines);
  if (payload.levels.length > 0) {
    lines = lines.filter((n) => {
      const level = n % 10 === 0 ? 'error' : n % 5 === 0 ? 'warn' : 'info';
      return payload.levels.includes(level);
    });
  }
  if (payload.include) {
    const needle = payload.include.toLowerCase();
    lines = lines.filter((n) => lineText(n).toLowerCase().includes(needle));
  }
  if (payload.newest_first) lines = [...lines].reverse();
  if (payload.last_only) lines = lines.slice(0, 1);
  if (payload.last_matches) lines = lines.slice(0, payload.last_matches);
  return lines;
}

async function renderAnchorLog() {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  let emitEvent: ((evt: EngineEvent) => void) | undefined;
  vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async (cb) => {
    emitEvent = cb as typeof emitEvent;
    return () => {};
  });
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  mockBookmarkClient([], { 0: lineText(0) });
  vi.spyOn(engineClient, 'textReadContextLines').mockImplementation(
    async (_doc, line, before = 5, after = 5) =>
      Array.from(
        { length: before + after + 1 },
        (_, i) => line - before + i,
      )
        .filter((n) => n >= 0 && n < TOTAL)
        .map(slice),
  );
  vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
    encoding: 'UTF-8',
    detected_encoding: 'UTF-8',
    supported_encodings: ['UTF-8'],
    total_lines: TOTAL,
    indexing_complete: true,
    is_markdown: false,
    is_csv: false,
    file_size: 64_000,
  });
  vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_doc, start, count) => ({
    start_line: start,
    total_lines: TOTAL,
    indexing_complete: true,
    lines: Array.from(
      { length: Math.min(count, Math.max(0, TOTAL - start)) },
      (_, i) => slice(start + i),
    ),
  }));
  let currentMatched: number[] = [];
  let currentQuery: TextFilterQuery | undefined;
  let currentTotal = TOTAL;
  const appendTo = (total: number) => {
    currentTotal = total;
    if (currentQuery) currentMatched = matchedFor(currentQuery, currentTotal);
  };
  vi.spyOn(engineClient, 'textFilterStatus').mockImplementation(async () => ({
    active: Boolean(currentQuery), matched_lines: currentMatched.length,
    scanned_lines: currentTotal,
    level_counts: { error: 100, warn: 100, info: 800, debug: 0, other: 0 },
    truncated: false, attached_stack_lines: 0, scanning: false,
  }));
  const filterApplySpy = vi
    .spyOn(engineClient, 'textFilterApply')
    .mockImplementation(async (_doc, payload) => {
      currentQuery = payload;
      currentMatched = matchedFor(payload, currentTotal);
      const active = Boolean(
        payload.correlation || payload.include || payload.levels.length > 0 || payload.newest_first,
      );
      return {
        active,
        matched_lines: active ? currentMatched.length : 0,
        scanned_lines: currentTotal,
        level_counts: { error: 100, warn: 100, info: 800, debug: 0, other: 0 },
        truncated: false,
        attached_stack_lines: 0,
        scanning: false,
        ...(payload.recent_ms ? { partial: true, resolved_recent_range: [-60_000, 60_000] as [number, number] } : {}),
      };
    });
  vi.spyOn(engineClient, 'textReadFilteredViewport').mockImplementation(
    async (_doc, start, count) => ({
      start_index: start,
      total_matched: currentMatched.length,
      total_lines: currentTotal,
      lines: currentMatched.slice(start, start + count).map(slice),
    }),
  );
  vi.spyOn(engineClient, 'textSearch').mockImplementation(async (_doc, query, _cs, reqId) => {
    const hits = Array.from({ length: TOTAL }, (_, i) => i)
      .filter((n) => lineText(n).toLowerCase().includes(query.toLowerCase()))
      .map((n) => ({
        kind: 'text_byte_range' as const,
        start_byte: n * 64,
        end_byte: n * 64 + 5,
        line_hint: n,
      }));
    emitEvent?.({
      event: 'search_hit_batch',
      request_id: reqId,
      doc_id: logTab.doc_id,
      anchors: hits,
    });
    emitEvent?.({
      event: 'viewer_event',
      viewer_kind: 'text',
      topic: 'search_completed',
      request_id: reqId,
      doc_id: logTab.doc_id,
      payload: {
        total_hits: hits.length,
        scanned_lines: TOTAL,
        truncated: false,
        partial: false,
        cancelled: false,
        completed: true,
        failed: false,
      },
    });
  });
  vi.spyOn(engineClient, 'textPollTail').mockResolvedValue({
    kind: 'unchanged',
    total_lines: TOTAL,
    added_lines: 0,
    file_size: 64_000,
    filtered_total_lines: null,
    indexing_complete: true,
  });
  vi.spyOn(engineClient, 'textGetTimeHistogram').mockResolvedValue({
    buckets: [0, 250, 500, 750].map((startLine, i) => ({
      start_ms: i * 1000,
      end_ms: (i + 1) * 1000,
      label: `10:0${i}`,
      total_count: 250,
      error_count: 25,
      warn_count: 25,
      start_line: startLine,
    })),
    has_timestamps: true,
    min_ms: 0,
    max_ms: 4000,
    total_lines: TOTAL,
    filtered: false,
    partial: false,
  } as never);
  render(
    <I18nextProvider i18n={i18n}>
      <TextViewer tab={logTab} />
    </I18nextProvider>,
  );
  expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
  return { filterApplySpy, appendTo };
}

async function scrollUp(rows: number) {
  for (let i = 0; i < rows; i += 1) {
    await act(async () => {
      fireEvent.keyDown(window, { key: 'ArrowUp' });
    });
  }
}

async function scrollDown(rows: number) {
  for (let i = 0; i < rows; i += 1) {
    await act(async () => {
      fireEvent.keyDown(window, { key: 'ArrowDown' });
    });
  }
}

describe('LOG-11 position anchor round trips', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the cached filtered row when a late End read resolves', async () => {
    await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('level-facet-info'));
    await screen.findByTestId('filter-match-count');
    await scrollDown(1);
    await waitFor(() => expect(screen.queryByTestId('log-line-1')).toBeNull());
    expect(screen.getByTestId('log-line-2')).toBeVisible();
    const spy = vi.mocked(engineClient.textReadFilteredViewport);
    spy.mockClear();
    const read = spy.getMockImplementation()!;
    let release!: () => void;
    spy.mockImplementationOnce((...args) => new Promise((resolve) => {
      release = () => resolve(read(...args));
    }));
    fireEvent.keyDown(window, { ctrlKey: true, key: 'End' });
    fireEvent.keyDown(window, { ctrlKey: true, key: 'Home' });
    await scrollDown(1);
    await act(async () => release());
    expect(spy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('log-line-2')).toBeVisible();
    expect(screen.queryByTestId('log-line-999')).toBeNull();
  });

  it('keeps position across filter tweak and find/filter switches', async () => {
    await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const input = await screen.findByPlaceholderText('Find in document...');
    // ERROR level facet activates the filter (100 matched, every 10 lines).
    fireEvent.click(screen.getByTestId('level-facet-error'));
    expect(await screen.findByTestId('filter-match-count')).toHaveTextContent('100 / 1,000');

    // Scroll the filtered view to row 50 (source line 500).
    await scrollDown(50);
    expect(await screen.findByTestId('log-line-500')).toBeInTheDocument();

    // Tweak conditions: add WARN. Nearest row at/after line 500 is line 500
    // itself, not the top of the new result set.
    fireEvent.click(screen.getByTestId('level-facet-warn'));
    await waitFor(() => {
      expect(screen.getByTestId('filter-match-count')).toHaveTextContent('200 / 1,000');
    });
    expect(await screen.findByTestId('log-line-500')).toBeInTheDocument();
    expect(screen.queryByTestId('log-line-0')).not.toBeInTheDocument();

    // Typing a query in filter mode also keeps the anchor.
    fireEvent.change(input, { target: { value: 'ERROR' } });
    await waitFor(() => {
      expect(screen.getByTestId('filter-match-count')).toHaveTextContent('100 / 1,000');
    });
    expect(await screen.findByTestId('log-line-500')).toBeInTheDocument();

    // Switch to find: the hit nearest the anchor (line 500) is revealed.
    fireEvent.click(screen.getByTestId('search-mode-find'));
    await waitFor(() => {
      expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('51 / 100');
    });
    expect(await screen.findByTestId('log-line-500')).toBeInTheDocument();

    // First Enter after the reveal steps to the next hit, not past it.
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('52 / 100');
    });

    // Back to filter: lands near line 510, not the top.
    fireEvent.click(screen.getByTestId('search-mode-filter'));
    await waitFor(() => {
      expect(screen.getByTestId('filter-match-count')).toHaveTextContent('100 / 1,000');
    });
    expect(await screen.findByTestId('log-line-510')).toBeInTheDocument();
    expect(screen.queryByTestId('log-line-0')).not.toBeInTheDocument();
  });

  it('clear-all keeps the anchor line instead of returning to the top (LOG-16)', async () => {
    await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    await screen.findByPlaceholderText('Find in document...');
    fireEvent.click(screen.getByTestId('level-facet-error'));
    expect(await screen.findByTestId('filter-match-count')).toHaveTextContent('100 / 1,000');

    // Filtered row 50 is source line 500.
    await scrollDown(50);
    expect(await screen.findByTestId('log-line-500')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('filter-clear-all-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('filter-match-count')).toHaveTextContent('1,000 / 1,000');
    });
    // Source view lands on the anchor line, not the top of the file.
    expect(await screen.findByTestId('log-line-500')).toBeInTheDocument();
    expect(screen.queryByTestId('log-line-0')).not.toBeInTheDocument();
  });

  it('reveals the first hit on Enter during debounce instead of skipping it', async () => {
    await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const input = await screen.findByPlaceholderText('Find in document...');
    fireEvent.change(input, { target: { value: 'ERROR' } });
    // Enter while the debounce is still pending: search runs and hit 1 shows.
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('1 / 100');
    });
    expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
    // Next Enter steps to hit 2.
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('2 / 100');
    });
    expect(await screen.findByTestId('log-line-10')).toBeInTheDocument();
  });

  it('restores filter, drawer and paused Tail after a trace round trip', async () => {
    await renderAnchorLog();
    // Filter to ERROR and scroll to source line 300 (trace origin).
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const input = await screen.findByPlaceholderText('Find in document...');
    fireEvent.change(input, { target: { value: 'ERROR' } });
    fireEvent.click(screen.getByTestId('level-facet-error'));
    expect(await screen.findByTestId('filter-match-count')).toHaveTextContent('100 / 1,000');
    await scrollDown(30);
    expect(await screen.findByTestId('log-line-300')).toBeInTheDocument();

    // Enable Tail (jumps to the filtered end), pause, scroll back to 300.
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    expect(await screen.findByTestId('log-line-990')).toBeInTheDocument();
    await scrollUp(69);
    expect(await screen.findByTestId('log-line-300')).toBeInTheDocument();

    // Inspect line 300 and start the trace.
    fireEvent.contextMenu(screen.getByTestId('log-line-300'));
    fireEvent.click(await screen.findByTestId('ctx-inspect-line'));
    const drawer = await screen.findByTestId('log-inspector-drawer');
    fireEvent.click(within(drawer).getByTestId('trace-trace_id'));
    expect(await screen.findByTestId('log-trace-bar')).toBeInTheDocument();
    expect(await screen.findByTestId('log-line-300')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    fireEvent.click(await screen.findByTestId('histogram-toggle-btn'));
    expect(await screen.findByTestId('histogram-bar-2')).toBeInTheDocument();
    expect(engineClient.textGetTimeHistogram).toHaveBeenCalledWith(
      logTab.doc_id, 48, expect.any(Number), { useActiveFilter: true },
    );

    // Return: original ERROR filter, drawer and position come back.
    fireEvent.click(screen.getByTestId('trace-return'));
    await waitFor(() => {
      expect(screen.queryByTestId('log-trace-bar')).not.toBeInTheDocument();
      expect(screen.getByTestId('filter-match-count')).toHaveTextContent('100 / 1,000');
    });
    expect(await screen.findByTestId('log-line-290')).toBeInTheDocument();
    expect(await screen.findByTestId('log-inspector-drawer')).toBeInTheDocument();
    // Tail is back on (paused state preserved, no jump to the end).
    expect(screen.getByTestId('tail-toggle-btn')).toHaveClass('ov-btn-ghost-active');
    expect(screen.queryByTestId('log-line-990')).not.toBeInTheDocument();
  });

  it('exiting a newest-first window returns to the original line and Tail state', async () => {
    const { filterApplySpy } = await renderAnchorLog();
    // Tail on (jumps to end), pause, then go back to line 120.
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    await act(async () => {
      fireEvent.keyDown(window, { key: 'ArrowUp' });
    });
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    const gotoInput = await screen.findByTestId('goto-input');
    fireEvent.change(gotoInput, { target: { value: '121' } });
    fireEvent.click(screen.getByTestId('goto-submit-btn'));
    expect(await screen.findByTestId('log-line-120')).toBeInTheDocument();

    // Open tools menu and enter the newest-first window.
    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    const newest = await screen.findByTestId('log-newest');
    fireEvent.click(newest);
    expect(await screen.findByTestId('log-window-active')).toBeInTheDocument();
    expect(await screen.findByTestId('log-line-999')).toBeInTheDocument();
    // LOG-21: the reverse window attaches stacks under the user's switch
    // (on here) instead of forcing include_stack_traces off.
    expect(filterApplySpy.mock.lastCall?.[1]).toMatchObject({ newest_first: true });
    expect(filterApplySpy.mock.lastCall?.[1]).not.toMatchObject({
      include_stack_traces: false,
    });

    // Exit: back at line 120 with Tail restored, not thrown to the oldest end.
    fireEvent.click(screen.getByTestId('log-window-active'));
    await waitFor(() => {
      expect(screen.queryByTestId('log-window-active')).not.toBeInTheDocument();
    });
    expect(await screen.findByTestId('log-line-120')).toBeInTheDocument();
    expect(screen.getByTestId('tail-toggle-btn')).toHaveClass('ov-btn-ghost-active');
  });

  it('LOG-40 commits the last ERROR preset and restores the original multi-level filter', async () => {
    const { filterApplySpy } = await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('level-facet-error'));
    await waitFor(() => expect(screen.getByTestId('filter-match-count')).toHaveTextContent('100 / 1,000'));
    fireEvent.click(screen.getByTestId('level-facet-info'));
    await waitFor(() => expect(screen.getByTestId('filter-match-count')).toHaveTextContent('900 / 1,000'));

    fireEvent.click(screen.getByTestId('log-window-custom-toggle'));
    fireEvent.change(screen.getByTestId('log-window-custom-preset'), { target: { value: '1' } });
    expect(await screen.findByTestId('log-line-990')).toBeInTheDocument();
    expect(filterApplySpy.mock.lastCall?.[1]).toMatchObject({ levels: ['error'], last_only: true });
    expect(screen.getByTestId('filter-match-count')).toHaveTextContent('1 / 1,000');
    expect(screen.queryByTestId('results-stale-badge')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('log-window-active'));
    await waitFor(() => expect(screen.getByTestId('filter-match-count')).toHaveTextContent('900 / 1,000'));
    expect(filterApplySpy.mock.lastCall?.[1].levels).toEqual(['error', 'info']);
    expect(screen.queryByTestId('results-stale-badge')).not.toBeInTheDocument();
  });

  it('LOG-31 switches current and whole-file recent scopes, then restores the pre-window filter', async () => {
    const { filterApplySpy } = await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('level-facet-error'));
    await waitFor(() => expect(screen.getByTestId('filter-match-count')).toHaveTextContent('100 / 1,000'));
    await scrollDown(20);
    expect(await screen.findByTestId('log-line-200')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('log-window-custom-toggle'));
    fireEvent.change(screen.getByTestId('log-window-kind'), { target: { value: 'matches' } });
    fireEvent.change(screen.getByTestId('log-window-quantity'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('log-window-apply'));
    await waitFor(() => expect(filterApplySpy.mock.lastCall?.[1]).toMatchObject({
      levels: ['error'], newest_first: true, last_matches: 2,
    }));
    expect(await screen.findByTestId('log-line-990')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('log-window-custom-toggle'));
    fireEvent.change(screen.getByTestId('log-window-scope'), { target: { value: 'file' } });
    fireEvent.click(screen.getByTestId('log-window-apply'));
    await waitFor(() => expect(filterApplySpy.mock.lastCall?.[1]).toMatchObject({
      levels: [], newest_first: true, last_matches: 2,
    }));
    expect(await screen.findByTestId('log-line-999')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('log-window-custom-toggle'));
    fireEvent.change(screen.getByTestId('log-window-scope'), { target: { value: 'current' } });
    fireEvent.click(screen.getByTestId('log-window-apply'));
    await waitFor(() => expect(filterApplySpy.mock.lastCall?.[1]).toMatchObject({
      levels: ['error'], newest_first: true, last_matches: 2,
    }));
    expect(await screen.findByTestId('log-line-990')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('log-window-active'));
    await waitFor(() => expect(screen.queryByTestId('log-window-active')).not.toBeInTheDocument());
    expect(await screen.findByTestId('log-line-200')).toBeInTheDocument();
    expect(screen.getByTestId('filter-match-count')).toHaveTextContent('100 / 1,000');
  });

  it('keeps the current ERROR window and returns to the pre-window filter when Tail is enabled', async () => {
    const { filterApplySpy, appendTo } = await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('level-facet-error'));
    await waitFor(() => expect(screen.getByTestId('filter-match-count')).toHaveTextContent('100 / 1,000'));
    await scrollDown(20);
    expect(await screen.findByTestId('log-line-200')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('log-window-custom-toggle'));
    fireEvent.change(screen.getByTestId('log-window-kind'), { target: { value: 'matches' } });
    fireEvent.change(screen.getByTestId('log-window-quantity'), { target: { value: '80' } });
    fireEvent.click(screen.getByTestId('log-window-apply'));
    await waitFor(() => expect(filterApplySpy.mock.lastCall?.[1]).toMatchObject({
      levels: ['error'], newest_first: true, last_matches: 80,
    }));
    expect(await screen.findByTestId('log-line-990')).toBeInTheDocument();

    // Enabling Tail must not close the current query or snap to the oldest end.
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    expect(screen.getByTestId('log-window-active')).toBeInTheDocument();
    expect(screen.getByTestId('tail-toggle-btn')).toHaveClass('ov-btn-ghost-active');
    expect(screen.getByTestId('log-line-990')).toBeInTheDocument();
    expect(filterApplySpy.mock.lastCall?.[1]).toMatchObject({
      levels: ['error'], newest_first: true, last_matches: 80,
    });

    // A new matching line replaces the oldest row while the count stays 80.
    const applyCount = filterApplySpy.mock.calls.length;
    vi.mocked(engineClient.textPollTail).mockImplementationOnce(async () => {
      appendTo(1001);
      return { kind: 'appended', total_lines: 1001, added_lines: 1,
        file_size: 64_064, filtered_total_lines: 80, indexing_complete: true };
    }).mockResolvedValue({ kind: 'unchanged', total_lines: 1001, added_lines: 0,
      file_size: 64_064, filtered_total_lines: null, indexing_complete: true });
    expect(await screen.findByTestId('log-line-1000', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(filterApplySpy.mock.calls.length).toBe(applyCount);

    // Moving downward in a reverse result means moving away from the newest row.
    await scrollDown(15);
    expect(await screen.findByTestId('tail-paused-banner')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tail-resume-btn'));
    expect(await screen.findByTestId('log-line-1000')).toBeInTheDocument();
    expect(screen.queryByTestId('tail-paused-banner')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('log-window-active'));
    await waitFor(() => expect(screen.queryByTestId('log-window-active')).not.toBeInTheDocument());
    expect(await screen.findByTestId('log-line-200')).toBeInTheDocument();
    expect(screen.getByTestId('filter-match-count')).toHaveTextContent('101 / 1,001');
  }, 40_000);

  it('LOG-51 keeps the paused source row during a reverse refresh, then reports eviction', async () => {
    const { appendTo } = await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('level-facet-error'));
    await screen.findByTestId('log-line-0');
    fireEvent.click(screen.getByTestId('log-window-custom-toggle'));
    fireEvent.change(screen.getByTestId('log-window-kind'), { target: { value: 'matches' } });
    fireEvent.change(screen.getByTestId('log-window-quantity'), { target: { value: '80' } });
    fireEvent.click(screen.getByTestId('log-window-apply'));
    await screen.findByTestId('log-line-990');
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    await scrollDown(5);
    const first = () => screen.getByTestId('text-viewport-layer').querySelector('[data-testid^="log-line-"]')?.getAttribute('data-testid');
    await waitFor(() => expect(first()).toBe('log-line-940'));
    const append = (from: number, total: number) => {
      vi.mocked(engineClient.textPollTail).mockImplementationOnce(async () => {
        appendTo(total);
        return { kind: 'appended', total_lines: total, added_lines: total - from,
          file_size: total * 64, filtered_total_lines: 0, indexing_complete: true };
      }).mockResolvedValue({ kind: 'unchanged', total_lines: total, added_lines: 0,
        file_size: total * 64, filtered_total_lines: null, indexing_complete: true });
    };
    const status = vi.mocked(engineClient.textFilterStatus);
    const read = status.getMockImplementation()!;
    let pending = true;
    status.mockImplementation(async (...args) => {
      const result = await read(...args);
      return pending ? { ...result, matched_lines: 0, scanning: true } : result;
    });
    append(1000, 1040);
    await waitFor(() => expect(status).toHaveBeenCalled(), { timeout: 5000 });
    expect(first()).toBe('log-line-940');
    pending = false;
    await waitFor(() => expect(screen.queryByTestId('filter-scanning-badge')).toBeNull());
    expect(first()).toBe('log-line-940');
    await scrollDown(1);
    await waitFor(() => expect(first()).toBe('log-line-930'));
    append(1040, 2000);
    await waitFor(() => expect(first()).toBe('log-line-1200'), { timeout: 5000 });
    expect(screen.getByTestId('filter-recovery-notice')).toHaveTextContent(/outside/i);
    fireEvent.click(screen.getByTestId('tail-resume-btn'));
    await waitFor(() => expect(first()).toBe('log-line-1990'));
    expect(screen.queryByTestId('filter-recovery-notice')).toBeNull();
  }, 20_000);

  it('LOG-51 closing Tail mid-refresh still lands rows, count and eviction notice together', async () => {
    const { appendTo } = await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('level-facet-error'));
    await screen.findByTestId('log-line-0');
    fireEvent.click(screen.getByTestId('log-window-custom-toggle'));
    fireEvent.change(screen.getByTestId('log-window-kind'), { target: { value: 'matches' } });
    fireEvent.change(screen.getByTestId('log-window-quantity'), { target: { value: '80' } });
    fireEvent.click(screen.getByTestId('log-window-apply'));
    await screen.findByTestId('log-line-990');
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    await scrollDown(5);
    const first = () => screen.getByTestId('text-viewport-layer').querySelector('[data-testid^="log-line-"]')?.getAttribute('data-testid');
    await waitFor(() => expect(first()).toBe('log-line-940'));
    const status = vi.mocked(engineClient.textFilterStatus);
    const read = status.getMockImplementation()!;
    let pending = true;
    status.mockImplementation(async (...args) => {
      const result = await read(...args);
      return pending ? { ...result, matched_lines: 0, scanning: true } : result;
    });
    vi.mocked(engineClient.textPollTail).mockImplementationOnce(async () => {
      appendTo(2000);
      return { kind: 'appended', total_lines: 2000, added_lines: 1000,
        file_size: 128_000, filtered_total_lines: 0, indexing_complete: true };
    }).mockResolvedValue({ kind: 'unchanged', total_lines: 2000, added_lines: 0,
      file_size: 128_000, filtered_total_lines: null, indexing_complete: true });
    // Refresh is in flight (anchor 940 already evicted from the window);
    // switching Tail off must not strand the old rows under the new count.
    await waitFor(() => expect(status).toHaveBeenCalled(), { timeout: 5000 });
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    pending = false;
    await waitFor(() => expect(first()).toBe('log-line-1200'), { timeout: 5000 });
    expect(screen.getByTestId('filter-match-count')).toHaveTextContent('80 / 2,000');
    expect(screen.getByTestId('filter-recovery-notice')).toHaveTextContent(/outside/i);
  }, 20_000);

  it('commits the live filter once even when an append overtakes its first response', async () => {
    const { filterApplySpy, appendTo } = await renderAnchorLog();
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    const impl = filterApplySpy.getMockImplementation()!;
    let finish: (() => void) | undefined;
    filterApplySpy.mockImplementationOnce(async (...args) => {
      const initial = await impl(...args);
      await new Promise<void>((resolve) => { finish = resolve; });
      return initial;
    });
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('level-facet-error'));
    await waitFor(() => expect(finish).toBeTypeOf('function'));

    let didAppend = false;
    vi.mocked(engineClient.textPollTail).mockImplementationOnce(async () => {
      didAppend = true;
      appendTo(1001);
      return { kind: 'appended', total_lines: 1001, added_lines: 1,
        file_size: 64_064, filtered_total_lines: 101, indexing_complete: true };
    }).mockResolvedValue({ kind: 'unchanged', total_lines: 1001, added_lines: 0,
      file_size: 64_064, filtered_total_lines: null, indexing_complete: true });
    await waitFor(() => {
      expect(didAppend).toBe(true);
      expect(screen.getByTestId('tail-toggle-btn')).toHaveClass('ov-btn-ghost-active');
    }, { timeout: 5000 });
    // Wait for the size change to commit before finishing the initial response.
    await act(async () => { await Promise.resolve(); });
    await act(async () => { finish!(); });
    await waitFor(() => expect(screen.getByTestId('filter-match-count')).toHaveTextContent('101 / 1,001'), { timeout: 5000 });
    expect(filterApplySpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('tail-toggle-btn')).toHaveClass('ov-btn-ghost-active');
  }, 40_000);
  it('renders a midnight-spanning clock-only recent window without inventing a calendar date', async () => {
    const { filterApplySpy } = await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('log-window-custom-toggle'));
    fireEvent.change(screen.getByTestId('log-window-kind'), { target: { value: 'duration' } });
    fireEvent.change(screen.getByTestId('log-window-quantity'), { target: { value: '2' } });
    fireEvent.change(screen.getByTestId('log-window-unit'), { target: { value: 'minutes' } });
    fireEvent.click(screen.getByTestId('log-window-apply'));
    await waitFor(() => expect(filterApplySpy.mock.lastCall?.[1]).toMatchObject({ recent_ms: 120_000 }));
    const range = await screen.findByTestId('log-window-relative-range');
    expect(range).toHaveTextContent('23:59:00.000');
    expect(range).toHaveTextContent('00:01:00.000');
    expect(range).not.toHaveTextContent('1969');
    expect(range).toHaveTextContent('different days');
    expect(screen.getByTestId('filter-partial-badge')).toBeVisible();
  });

  it('histogram plain click jumps to the bucket first line without filtering', async () => {
    const { filterApplySpy } = await renderAnchorLog();
    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    const histogramToggle = await screen.findByTestId('histogram-toggle-btn');
    fireEvent.click(histogramToggle);
    const bar = await screen.findByTestId('histogram-bar-2');
    filterApplySpy.mockClear();
    fireEvent.click(bar);
    expect(await screen.findByTestId('log-line-500')).toBeInTheDocument();
    expect(filterApplySpy).not.toHaveBeenCalled();
  });

  it('empty-query switch to find lands on the filter anchor line (LOG-21 P1-11)', async () => {
    await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    await screen.findByPlaceholderText('Find in document...');
    // Level-only filter: the query and chips stay empty.
    fireEvent.click(screen.getByTestId('level-facet-error'));
    expect(await screen.findByTestId('filter-match-count')).toHaveTextContent('100 / 1,000');

    // Filtered row 50 is source line 500; the source view still sits at 0.
    await scrollDown(50);
    expect(await screen.findByTestId('log-line-500')).toBeInTheDocument();

    // Switching to find with an empty query has no hit to reveal, but the
    // source view must land on the anchor instead of staying at the top.
    fireEvent.click(screen.getByTestId('search-mode-find'));
    expect(await screen.findByTestId('log-line-500')).toBeInTheDocument();
    expect(screen.queryByTestId('log-line-0')).not.toBeInTheDocument();
  });

  it('histogram range intersected with the find query is labelled, query kept', async () => {
    const { filterApplySpy } = await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const input = await screen.findByPlaceholderText('Find in document...');
    fireEvent.change(input, { target: { value: 'trace_id=req-1' } });
    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    fireEvent.click(await screen.findByTestId('histogram-toggle-btn'));
    const bar = await screen.findByTestId('histogram-bar-2');
    fireEvent.click(bar, { shiftKey: true });
    // The range filter inherits the find query; the count must say so
    // instead of reading as missing lines, and the query stays put.
    const notice = await screen.findByTestId('filter-intersection-notice');
    expect(notice).toHaveTextContent('trace_id=req-1');
    expect(filterApplySpy.mock.lastCall?.[1]).toMatchObject({
      include: 'trace_id=req-1',
      start_ts_ms: expect.any(Number),
      end_ts_ms: expect.any(Number),
    });
    expect(input).toHaveValue('trace_id=req-1');
  });

  it('trace round trip restores expanded contexts and focus (LOG-21 P2-11)', async () => {
    const { filterApplySpy } = await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const input = await screen.findByPlaceholderText('Find in document...');
    fireEvent.change(input, { target: { value: 'ERROR' } });
    fireEvent.click(screen.getByTestId('level-facet-error'));
    expect(await screen.findByTestId('filter-match-count')).toHaveTextContent('100 / 1,000');
    await scrollDown(30);
    expect(await screen.findByTestId('log-line-300')).toBeInTheDocument();

    // Expand the ±5 context of line 300 and focus it.
    fireEvent.click(screen.getByTestId('context-toggle-300'));
    const drawer = await screen.findByTestId('context-drawer-300');
    expect(within(drawer).getByText(/line-298/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('log-line-300'));
    expect(screen.getByTestId('log-line-300').className).toContain('ring-1');

    // Start the trace from the inspector; the scene is captured here.
    fireEvent.contextMenu(screen.getByTestId('log-line-300'));
    fireEvent.click(await screen.findByTestId('ctx-inspect-line'));
    const inspector = await screen.findByTestId('log-inspector-drawer');
    fireEvent.click(within(inspector).getByTestId('trace-trace_id'));
    expect(await screen.findByTestId('log-trace-bar')).toBeInTheDocument();
    // LOG-21: trace attaches stacks under the user's switch (on here),
    // instead of forcing include_stack_traces off.
    expect(filterApplySpy.mock.lastCall?.[1]).toMatchObject({
      correlation: ['trace_id', 'req-1'],
    });
    expect(filterApplySpy.mock.lastCall?.[1]).not.toMatchObject({
      include_stack_traces: false,
    });
    // The trace result set has no expanded context, and focus moves away.
    expect(screen.queryByTestId('context-drawer-300')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('log-line-500'));
    expect(screen.getByTestId('log-line-500').className).toContain('ring-1');

    // Return: expanded context and focus are back as captured.
    fireEvent.click(screen.getByTestId('trace-return'));
    await waitFor(() => {
      expect(screen.queryByTestId('log-trace-bar')).not.toBeInTheDocument();
      expect(screen.getByTestId('filter-match-count')).toHaveTextContent('100 / 1,000');
    });
    const restoredDrawer = await screen.findByTestId('context-drawer-300');
    expect(within(restoredDrawer).getByText(/line-298/)).toBeInTheDocument();
    expect(screen.getByTestId('log-line-300').className).toContain('ring-1');
  });

  it('LOG-30 appends only contiguous original rows in newest-first, handles EOF, and restores the context on return', async () => {
    const { filterApplySpy } = await renderAnchorLog();
    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    fireEvent.click(await screen.findByTestId('log-newest'));
    expect(await screen.findByTestId('log-line-999')).toBeInTheDocument();
    expect(await screen.findByTestId('log-line-960')).toBeInTheDocument();
    const calls = vi.mocked(engineClient.textReadContextLines);
    fireEvent.click(screen.getByTestId('context-toggle-960'));
    const drawer = await screen.findByTestId('context-drawer-960');
    const sourceRows = () => Array.from(drawer.querySelectorAll('[data-context-line]'))
      .map((el) => Number(el.getAttribute('data-context-line')));
    await waitFor(() => expect(sourceRows()).toEqual(Array.from({ length: 11 }, (_, i) => 955 + i)));
    expect(calls).toHaveBeenLastCalledWith(logTab.doc_id, 960, 5, 5, 0, 8192);
    // A second open drawer has independent paging state.
    fireEvent.click(screen.getByTestId('context-toggle-959'));
    await waitFor(() => expect(screen.getByTestId('context-rows-959').querySelectorAll('[data-context-line]')).toHaveLength(11));
    const filterCalls = filterApplySpy.mock.calls.length;
    fireEvent.click(within(drawer).getByTestId('context-more-960'));
    await waitFor(() => expect(sourceRows()).toHaveLength(31));
    expect(calls).toHaveBeenLastCalledWith(logTab.doc_id, 966, 0, 19, 0, 8192);
    fireEvent.click(within(drawer).getByTestId('context-more-960'));
    await waitFor(() => expect(sourceRows()).toHaveLength(45));
    expect(calls).toHaveBeenLastCalledWith(logTab.doc_id, 986, 0, 19, 0, 8192);
    expect(await within(drawer).findByTestId('context-end-960')).toHaveTextContent('End of file');
    expect(sourceRows()).toEqual(Array.from({ length: 45 }, (_, i) => i + 955));
    expect(screen.getByTestId('context-rows-959').querySelectorAll('[data-context-line]')).toHaveLength(11);
    expect(filterApplySpy).toHaveBeenCalledTimes(filterCalls);
    fireEvent.click(screen.getByTestId('jump-source-960'));
    expect(await screen.findByTestId('log-line-960')).toBeInTheDocument();
    // Returning to the same filter preserves all loaded pages and match count.
    fireEvent.click(await screen.findByTestId('search-mode-filter'));
    const restored = await screen.findByTestId('context-drawer-960');
    expect(Array.from(restored.querySelectorAll('[data-context-line]'))
      .map((el) => Number(el.getAttribute('data-context-line')))).toEqual(Array.from({ length: 45 }, (_, i) => i + 955));
    expect(filterApplySpy).toHaveBeenCalledTimes(filterCalls);
  });

  it('LOG-30 errors retry the same next line, and collapsing a pending page discards its response', async () => {
    await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('level-facet-error'));
    const button = await screen.findByTestId('context-toggle-10');
    fireEvent.click(button);
    const drawer = await screen.findByTestId('context-drawer-10');
    await waitFor(() => expect(drawer.querySelectorAll('[data-context-line]')).toHaveLength(11));
    const calls = vi.mocked(engineClient.textReadContextLines);
    calls.mockRejectedValueOnce(new Error('read failure'));
    fireEvent.click(await within(drawer).findByTestId('context-more-10'));
    expect(await within(drawer).findByRole('alert')).toHaveTextContent('Context read failed');
    expect(drawer.querySelectorAll('[data-context-line]')).toHaveLength(11);
    expect(calls).toHaveBeenLastCalledWith(logTab.doc_id, 16, 0, 19, 0, 8192);
    fireEvent.click(within(drawer).getByTestId('context-more-10'));
    await waitFor(() => expect(drawer.querySelectorAll('[data-context-line]')).toHaveLength(31));
    expect(calls).toHaveBeenLastCalledWith(logTab.doc_id, 16, 0, 19, 0, 8192);

    let release!: () => void;
    calls.mockImplementationOnce(async () => new Promise((resolve) => {
      release = () => resolve(Array.from({ length: 20 }, (_, i) => slice(36 + i)));
    }));
    fireEvent.click(within(drawer).getByTestId('context-more-10'));
    expect(await within(drawer).findByRole('status')).toHaveTextContent('Loading context');
    expect(within(drawer).queryByTestId('context-more-10')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('context-toggle-10'));
    await act(async () => release());
    expect(screen.queryByTestId('context-drawer-10')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('context-toggle-10'));
    await waitFor(() => expect(screen.getByTestId('context-drawer-10').querySelectorAll('[data-context-line]')).toHaveLength(11));
  });

  it('LOG-30 explicitly offers continuation in source when a drawer reaches its bounded line budget', async () => {
    await renderAnchorLog();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('level-facet-error'));
    fireEvent.click(await screen.findByTestId('context-toggle-10'));
    const drawer = await screen.findByTestId('context-drawer-10');
    await waitFor(() => expect(drawer.querySelectorAll('[data-context-line]')).toHaveLength(11));
    for (let page = 1; page <= 10; page++) {
      fireEvent.click(within(drawer).getByTestId('context-more-10'));
      await waitFor(() => expect(drawer.querySelectorAll('[data-context-line]')).toHaveLength(11 + page * 20));
    }
    expect(within(drawer).queryByTestId('context-more-10')).not.toBeInTheDocument();
    const continuation = within(drawer).getByRole('button', { name: 'Continue in original source' });
    fireEvent.click(continuation);
    expect(await screen.findByTestId('log-line-216')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('search-mode-filter'));
    expect((await screen.findByTestId('context-drawer-10')).querySelectorAll('[data-context-line]')).toHaveLength(211);
  }, 90_000); // Ten sequential pages; preserve all row/count assertions.

  it('bookmark jump from an active filter offers return-to-filter (LOG-21 P2-11)', async () => {
    await renderAnchorLog();
    // Bookmark line 0 before filtering; the panel opens on add.
    fireEvent.click(screen.getByTestId('bookmark-toggle-0'));
    const panel = await screen.findByTestId('log-bookmarks-panel');
    expect(await within(panel).findByTestId('bookmark-jump-0')).toBeInTheDocument();

    // Filter to ERROR and scroll to source line 300.
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const input = await screen.findByPlaceholderText('Find in document...');
    fireEvent.change(input, { target: { value: 'ERROR' } });
    fireEvent.click(screen.getByTestId('level-facet-error'));
    expect(await screen.findByTestId('filter-match-count')).toHaveTextContent('100 / 1,000');
    await scrollDown(30);
    expect(await screen.findByTestId('log-line-300')).toBeInTheDocument();
    expect(screen.queryByTestId('return-to-filter')).not.toBeInTheDocument();

    // Jump to the bookmark: filter clears, source lands on line 0, and the
    // return-to-filter entry appears.
    fireEvent.click(within(panel).getByTestId('bookmark-jump-0'));
    expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
    const returnBtn = await screen.findByTestId('return-to-filter');
    expect(returnBtn).toHaveTextContent('Return to filter');

    // Clicking it restores the filter conditions and position.
    fireEvent.click(returnBtn);
    await waitFor(() => {
      expect(screen.queryByTestId('return-to-filter')).not.toBeInTheDocument();
      expect(screen.getByTestId('filter-match-count')).toHaveTextContent('100 / 1,000');
    });
    expect(screen.getByPlaceholderText('Find in document...')).toHaveValue('ERROR');
    expect(await screen.findByTestId('log-line-300')).toBeInTheDocument();

    // Stepping to a bookmark (Shift+F2) clears the filter the same way and
    // also offers the return entry.
    fireEvent.keyDown(window, { key: 'F2', shiftKey: true });
    expect(await screen.findByTestId('return-to-filter')).toBeInTheDocument();
    expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('return-to-filter'));
    await waitFor(() => {
      expect(screen.getByTestId('filter-match-count')).toHaveTextContent('100 / 1,000');
    });
    expect(await screen.findByTestId('log-line-300')).toBeInTheDocument();

    // Jump again and dismiss the entry with ×: it stays gone.
    fireEvent.click(within(panel).getByTestId('bookmark-jump-0'));
    expect(await screen.findByTestId('return-to-filter')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('return-to-filter-dismiss'));
    await waitFor(() => {
      expect(screen.queryByTestId('return-to-filter')).not.toBeInTheDocument();
    });
    expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
  });
});
