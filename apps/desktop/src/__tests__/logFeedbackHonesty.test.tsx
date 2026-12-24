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
  const histSpy = vi.spyOn(engineClient, 'textGetTimeHistogram').mockResolvedValue({
    buckets: Array.from({ length: 4 }, (_, i) => ({
      start_ms: i * 60_000,
      end_ms: (i + 1) * 60_000,
      label: `10:0${i}:00`,
      total_count: 250,
      error_count: 25,
      warn_count: 25,
      start_line: i * 250,
    })),
    has_timestamps: true,
    min_ms: 0,
    max_ms: 240_000,
    total_lines: TOTAL,
    filtered: false,
    partial: false,
    peak_error_bucket_idx: 0,
    largest_gap_start_idx: null,
    largest_gap_end_idx: null,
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
  return { searchSpy, pollSpy, viewportSpy, histSpy };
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

  it.each(['appended', 'truncated', 'rotated'] as const)('invalidates visible find evidence on Tail %s, including a pending copy', async (kind) => {
    let settlePoll!: (value: Record<string, unknown>) => void;
    const pending = new Promise<Record<string, unknown>>(resolve => { settlePoll = resolve; });
    const { searchSpy, pollSpy } = await renderLog({ pollImpl: () => new Promise(() => {}) });
    pollSpy.mockImplementationOnce(() => pending as never);
    const read = vi.spyOn(engineClient, 'textReadLines').mockResolvedValue([slice(0)]);
    const input = await openFind();
    fireEvent.change(input, { target: { value: 'ERROR' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('1 / 100'));
    fireEvent.click(screen.getByTestId('search-results-drawer-toggle'));
    const result = await screen.findByTestId('search-result-row-0');
    await waitFor(() => expect(result.querySelector('mark')).toHaveTextContent('ERROR'));
    fireEvent.click(screen.getByTestId('search-evidence-select-0'));
    let settleCopy!: (value: { content: string; line_count: number; truncated: boolean; redacted_count: number }) => void;
    const copyResponse = new Promise<{ content: string; line_count: number; truncated: boolean; redacted_count: number }>(resolve => { settleCopy = resolve; });
    const copy = vi.spyOn(engineClient, 'textBuildExcerpt').mockReturnValue(copyResponse);
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } });
    try {
      fireEvent.click(screen.getByTestId('search-copy-evidence'));
      expect(copy).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByTestId('tail-toggle-btn'));
      await waitFor(() => expect(pollSpy).toHaveBeenCalled());
      // Rotation may preserve the exact size; an ordinary append must not
      // make the previous find count (or evidence line offsets) current.
      await act(async () => settlePoll({
        kind, total_lines: kind === 'appended' ? TOTAL + 1 : TOTAL,
        added_lines: 1, file_size: kind === 'appended' ? 64_064 : kind === 'truncated' ? 32_000 : 64_000,
        filtered_total_lines: null, indexing_complete: true,
      }));
      expect(screen.getByTestId('drawer-stale-badge')).toBeInTheDocument();
      expect(result).toBeDisabled();
      expect(result.querySelector('mark')).toBeNull();
      expect(searchSpy).toHaveBeenCalledTimes(1);
      const reads = read.mock.calls.length;
      await act(async () => settleCopy({ content: 'replaced bytes', line_count: 1, truncated: false, redacted_count: 0 }));
      expect(write).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledTimes(reads);
      fireEvent.click(screen.getByTestId('tail-toggle-btn'));
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(searchSpy).toHaveBeenCalledTimes(2));
      expect(screen.queryByTestId('drawer-stale-badge')).not.toBeInTheDocument();
      expect(screen.getByTestId('search-result-row-0')).not.toBeDisabled();
    } finally {
      if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('closes an old inspector after same-size rotation while Tail is following', async () => {
    let settle!: (value: Record<string, unknown>) => void;
    const pending = new Promise<Record<string, unknown>>(resolve => { settle = resolve; });
    const { pollSpy } = await renderLog({ pollImpl: () => new Promise(() => {}) });
    pollSpy.mockImplementationOnce(() => pending as never);
    fireEvent.contextMenu(screen.getByTestId('log-line-0'));
    fireEvent.click(await screen.findByTestId('ctx-inspect-line'));
    expect(await screen.findByTestId('log-inspector-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('inspector-copy-evidence')).not.toBeDisabled();
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    await waitFor(() => expect(pollSpy).toHaveBeenCalled());
    await act(async () => settle({
      kind: 'rotated', total_lines: TOTAL, added_lines: TOTAL, file_size: 64_000,
      filtered_total_lines: null, indexing_complete: true,
    }));
    expect(screen.queryByTestId('log-inspector-drawer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('inspector-copy-evidence')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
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
  it('LOG-36 marks old rows and counts stale while a replacement filter waits', async () => {
    await renderLog();
    await openFind();
    const summary = { active: true, matched_lines: 800, scanned_lines: TOTAL,
      level_counts: { error: 100, warn: 100, info: 800, debug: 0, other: 0 },
      truncated: true, attached_stack_lines: 0, scanning: false };
    const filterSpy = vi.mocked(engineClient.textFilterApply);
    filterSpy.mockResolvedValue(summary);
    vi.mocked(engineClient.textReadFilteredViewport).mockResolvedValue({
      start_index: 0, total_matched: 800, total_lines: TOTAL, lines: [slice(1)],
    });
    fireEvent.click(screen.getByTestId('level-facet-info'));
    await waitFor(() => expect(screen.getByTestId('filter-match-count')).toHaveTextContent('800'));
    let finish!: (value: typeof summary) => void;
    filterSpy.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    fireEvent.click(screen.getByTestId('level-facet-error'));
    await waitFor(() => expect(typeof finish).toBe('function'));
    expect(screen.getByTestId('filter-match-count')).toHaveAttribute('data-stale', 'true');
    expect(screen.getByTestId('filter-match-count')).toHaveTextContent('800');
    expect(screen.queryByTestId('filter-truncated-badge')).not.toBeInTheDocument();
    expect(screen.getByTestId('filter-scanning-badge')).toBeInTheDocument();
    vi.mocked(engineClient.textReadFilteredViewport).mockResolvedValue({
      start_index: 0, total_matched: 100, total_lines: TOTAL, lines: [slice(10)],
    });
    await act(async () => finish({ ...summary, matched_lines: 100, truncated: false }));
    await waitFor(() => {
      expect(screen.getByTestId('filter-match-count')).toHaveTextContent('100');
      expect(screen.getByTestId('filter-match-count')).not.toHaveAttribute('data-stale', 'true');
    });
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

  it('does not flush a previous pause into the next error count', async () => {
    let total = TOTAL;
    let release!: () => void;
    const { pollSpy } = await renderLog({
      pollImpl: async () => {
        const added = total === TOTAL ? 1025 : 1;
        total += added;
        return { kind: 'appended', total_lines: total, added_lines: added,
          file_size: total * 64, filtered_total_lines: null, indexing_complete: true };
      },
      viewportImpl: async (start, count) => {
        if (start === TOTAL + 1024 && count === 1) {
          await new Promise<void>((resolve) => { release = resolve; });
        }
        return { start_line: start, total_lines: total, indexing_complete: true,
          lines: Array.from({ length: Math.min(count, total - start) }, (_, i) => slice(start + i)) };
      },
    });
    vi.useFakeTimers();
    const pause = () => {
      fireEvent.click(screen.getByTestId('tail-toggle-btn'));
      fireEvent.keyDown(window, { key: 'ArrowUp' });
    };
    pause();
    await act(async () => { await vi.advanceTimersByTimeAsync(260); });
    expect(release).toBeDefined();
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    pause();
    await act(async () => { await vi.advanceTimersByTimeAsync(260); });
    expect(pollSpy).toHaveBeenCalledTimes(2);
    await act(async () => release());
    expect(screen.getByTestId('tail-paused-banner')).toHaveTextContent(/· 0 ERROR/);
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
  it('minimap supports drag scrub and keyboard, indicator reaches track bottom', async () => {
    await renderLog();
    const ruler = await screen.findByTestId('log-minimap-ruler');
    vi.spyOn(ruler, 'getBoundingClientRect').mockReturnValue({
      top: 0, height: 200, left: 0, right: 14, bottom: 200, width: 14, x: 0, y: 0,
      toJSON: () => ({}),
    });
    fireEvent(ruler, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientY: 100 }));
    await waitFor(() => {
      expect(screen.getByTestId('log-line-500')).toBeInTheDocument();
    });
    fireEvent(ruler, new MouseEvent('pointermove', { bubbles: true, clientY: 190 }));
    await waitFor(() => {
      expect(screen.getByTestId('log-line-949')).toBeInTheDocument();
    });
    fireEvent(ruler, new MouseEvent('pointerup', { bubbles: true }));
    // Keyboard: End jumps to the last line, indicator bottom aligns.
    ruler.focus();
    fireEvent.keyDown(ruler, { key: 'End' });
    await waitFor(() => {
      expect(screen.getByTestId('log-line-999')).toBeInTheDocument();
    });
    const indicator = screen.getByTestId('minimap-viewport-indicator');
    const top = parseFloat(indicator.style.top);
    const height = parseFloat(indicator.style.height);
    expect(top + height).toBeCloseTo(100, 0);
    fireEvent.keyDown(ruler, { key: 'Home' });
    await waitFor(() => {
      expect(screen.getByTestId('log-line-0')).toBeInTheDocument();
    });
  });

  it('histogram brush emits once and an outside release does not swallow the next click', async () => {
    await renderLog();
    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    fireEvent.click(screen.getByTestId('histogram-toggle-btn'));
    const bar0 = await screen.findByTestId('histogram-bar-0');
    const bar1 = screen.getByTestId('histogram-bar-1');
    const filterSpy = vi.mocked(engineClient.textFilterApply);
    filterSpy.mockClear();
    // Brush 0 -> 1, release on the plot (plot + window mouseup both fire).
    fireEvent.mouseDown(bar0, { button: 0 });
    fireEvent.mouseEnter(bar1);
    fireEvent.mouseUp(bar1);
    fireEvent.mouseUp(window);
    await waitFor(() => {
      expect(filterSpy).toHaveBeenCalledTimes(1);
    });
    // Brush again but release outside: no click follows, next plain
    // click must still jump instead of being swallowed.
    fireEvent.mouseDown(bar0, { button: 0 });
    fireEvent.mouseEnter(bar1);
    fireEvent.mouseUp(window);
    await waitFor(() => {
      expect(filterSpy).toHaveBeenCalledTimes(2);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    fireEvent.click(screen.getByTestId('histogram-bar-2'));
    await waitFor(() => {
      expect(screen.getByTestId('log-line-500')).toBeInTheDocument();
    });
  });
  it('LOG-38 empty-query level click does not trap document navigation in the input', async () => {
    await renderLog();
    const input = await openFind();
    expect(input).toHaveValue('');
    const level = screen.getByTestId('level-facet-error');
    fireEvent.click(level);
    expect(document.activeElement).toBe(level);
  });

  it('returns focus to the query input after mode/level/preset clicks and Ctrl+F selects', async () => {
    await renderLog();
    const input = await openFind();
    fireEvent.change(input, { target: { value: 'ERROR' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('1 / 100');
    });
    // Mode switch keeps typing in the query box.
    fireEvent.click(screen.getByTestId('search-mode-filter'));
    expect(document.activeElement).toBe(input);
    fireEvent.click(screen.getByTestId('level-facet-warn'));
    expect(document.activeElement).toBe(input);
    // Applying a preset from the popover does not drop focus to body.
    fireEvent.click(screen.getByTestId('search-history-toggle'));
    fireEvent.click(await screen.findByTestId('search-preset-errors_only'));
    await waitFor(() => {
      expect(document.activeElement).toBe(input);
    });
    // Ctrl+F selects the existing query for overtyping.
    fireEvent.change(input, { target: { value: 'WARN' } });
    (input as HTMLInputElement).blur();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    await waitFor(() => {
      const el = input as HTMLInputElement;
      expect(document.activeElement).toBe(el);
      expect(el.selectionStart).toBe(0);
      expect([el.value, el.selectionStart, el.selectionEnd, document.activeElement === el]).toEqual(['WARN',0,4,true]);
    });
    expect(input).toHaveAttribute(
      'title',
      'Ctrl+Enter: add term · Alt+ArrowUp/Down: history',
    );
  });
});
