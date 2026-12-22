import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import type { EngineEvent } from '../generated/core';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';

const logTab: DocOpenResponse = {
  doc_id: 701,
  file_id: 'log-feedback',
  uri: 'file:///D:/logs/feedback.log',
  viewer_kind: 'text',
  capabilities: {
    read: true, search: true, outline: false, text_extract: true, edit: false, export: false,
  },
  metadata: { title: 'feedback.log', mime_or_ext: 'log', size_bytes: 64_000 },
  fast_fingerprint: 'fp-log-feedback',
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
  return `2026-12-04T10:00:00Z ${level} line-${n}`;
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

interface HarnessOptions {
  pollImpl?: () => Promise<never> | Promise<Record<string, unknown>>;
  searchImpl?: (query: string, reqId: number, emit: (e: EngineEvent) => void) => Promise<void>;
  viewportImpl?: (start: number, count: number) => Promise<Record<string, unknown>>;
}

async function renderLog(opts: HarnessOptions = {}) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  let emitEvent: ((evt: EngineEvent) => void) | undefined;
  vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async (cb) => {
    emitEvent = cb as typeof emitEvent;
    return () => {};
  });
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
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
  const viewportSpy = vi
    .spyOn(engineClient, 'textReadViewport')
    .mockImplementation(async (_doc, start, count) => {
      if (opts.viewportImpl) return opts.viewportImpl(start, count) as never;
      return {
        start_line: start,
        total_lines: TOTAL,
        indexing_complete: true,
        lines: Array.from(
          { length: Math.min(count, Math.max(0, TOTAL - start)) },
          (_, i) => slice(start + i),
        ),
      };
    });
  vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
    active: false,
    matched_lines: 0,
    scanned_lines: TOTAL,
    level_counts: { error: 100, warn: 100, info: 800, debug: 0, other: 0 },
    truncated: false,
    attached_stack_lines: 0,
    scanning: false,
  });
  vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
    start_index: 0,
    total_matched: 0,
    total_lines: TOTAL,
    lines: [],
  });
  const searchSpy = vi
    .spyOn(engineClient, 'textSearch')
    .mockImplementation(async (_doc, query, _cs, reqId) => {
      if (opts.searchImpl) {
        await opts.searchImpl(query, reqId, (e) => emitEvent?.(e));
        return;
      }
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
      } as EngineEvent);
    });
  const pollSpy = vi.spyOn(engineClient, 'textPollTail').mockImplementation(async () => {
    if (opts.pollImpl) return opts.pollImpl() as never;
    return {
      kind: 'unchanged',
      total_lines: TOTAL,
      added_lines: 0,
      file_size: 64_000,
      filtered_total_lines: null,
      indexing_complete: true,
    };
  });
  vi.spyOn(engineClient, 'textGetTimeHistogram').mockResolvedValue({
    buckets: [],
    has_timestamps: false,
    min_ms: 0,
    max_ms: 0,
    total_lines: TOTAL,
    filtered: false,
    partial: false,
  } as never);
  vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
    buckets: Array.from({ length: 96 }, (_, i) => ({
      start_line: i * 10,
      end_line: i * 10 + 10,
      total_count: 10,
      error_count: i % 10 === 0 ? 1 : 0,
      warn_count: 0,
      match_count: 0,
    })),
    sampled: false,
    partial: false,
    total_lines: TOTAL,
  } as never);
  render(
    <I18nextProvider i18n={i18n}>
      <TextViewer tab={logTab} />
    </I18nextProvider>,
  );
  expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
  return { searchSpy, pollSpy, viewportSpy };
}

async function openFind() {
  fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
  return screen.findByPlaceholderText('Find in document...');
}

describe('LOG-15 feedback honesty', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('marks counts stale immediately when the query changes, until the new round lands', async () => {
    await renderLog();
    const input = await openFind();
    fireEvent.change(input, { target: { value: 'ERROR' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('1 / 100');
    });
    expect(screen.queryByTestId('results-stale-badge')).not.toBeInTheDocument();

    // Typing a new query: old count stays visible but labelled previous.
    fireEvent.change(input, { target: { value: 'WARN' } });
    expect(screen.getByTestId('results-stale-badge')).toHaveTextContent('Previous results');
    expect(screen.getByTestId('search-results-count-trigger')).toHaveAttribute('data-stale', 'true');
    expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('1 / 100');

    // After the debounce round completes the badge clears with new counts.
    await waitFor(
      () => {
        expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('1 / 100');
        expect(screen.queryByTestId('results-stale-badge')).not.toBeInTheDocument();
      },
      { timeout: 3000 },
    );
  });
  it('backs off tail polling while unchanged instead of polling every 250ms forever', async () => {
    const { pollSpy } = await renderLog();
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    // 250 + 500 + 1000 + 2000 schedule: ~4 polls in 4s, not 16.
    expect(pollSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(pollSpy.mock.calls.length).toBeLessThanOrEqual(5);
    vi.useRealTimers();
  });

  it('paused error counting uses large chunks and stops at the budget with a lower bound', async () => {
    let polls = 0;
    const { viewportSpy } = await renderLog({
      pollImpl: async () => {
        polls += 1;
        if (polls === 1) {
          return {
            kind: 'appended',
            total_lines: 250_000,
            added_lines: 249_000,
            file_size: 16_000_000,
            filtered_total_lines: null,
            indexing_complete: true,
          };
        }
        return {
          kind: 'unchanged',
          total_lines: 250_000,
          added_lines: 0,
          file_size: 16_000_000,
          filtered_total_lines: null,
          indexing_complete: true,
        };
      },
      viewportImpl: async (start, count) => ({
        start_line: start,
        total_lines: 250_000,
        indexing_complete: true,
        lines: Array.from({ length: count }, (_, i) => slice(start + i)),
      }),
    });
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    const banner = await screen.findByTestId('tail-paused-banner', {}, { timeout: 5000 });
    await waitFor(
      () => {
        expect(banner.textContent).toContain('≥');
      },
      { timeout: 8000 },
    );
    const countReads = viewportSpy.mock.calls.filter((c) => c[2] === 1024);
    expect(countReads.length).toBeLessThanOrEqual(197);
    expect(countReads.length).toBeGreaterThan(100);
  });
  it('labels level filters as filter-only while in find mode', async () => {
    await renderLog();
    await openFind();
    const facets = screen.getByTestId('log-level-facets');
    expect(facets).toHaveAttribute('data-filter-only', 'true');
    expect(screen.getByTestId('level-facet-error')).toHaveAttribute(
      'title',
      'Level and time filters apply in Filter mode',
    );
    // Clicking a level explicitly switches to filter (existing flow).
    fireEvent.click(screen.getByTestId('level-facet-error'));
    await waitFor(() => {
      expect(screen.getByTestId('log-level-facets')).not.toHaveAttribute('data-filter-only');
    });
    // Back in find with a level still selected, the inactive state is shown.
    fireEvent.click(screen.getByTestId('search-mode-find'));
    await waitFor(() => {
      expect(screen.getByTestId('find-filter-only-badge')).toHaveTextContent(
        'Level and time filters apply in Filter mode',
      );
    });
  });

  it('reports the real engine error instead of always blaming the regex', async () => {
    await renderLog({
      searchImpl: async () => {
        throw { code: 'FILE_NOT_FOUND', params: { uri: 'feedback.log' }, recoverable: true };
      },
    });
    const input = await openFind();
    fireEvent.change(input, { target: { value: 'ERROR' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('File not found: feedback.log');
  });

  it('still reports a genuine invalid regex as such', async () => {
    await renderLog({
      searchImpl: async () => {
        throw { code: 'INTERNAL_ERROR', params: { detail: 'INVALID_REGEX' }, recoverable: true };
      },
    });
    const input = await openFind();
    fireEvent.change(input, { target: { value: '[' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid regular expression');
  });
});
