import { act, renderHook } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  useTextTimeline,
  type TextTimelineActions,
  type UseTextTimelineParams,
} from '../components/text/useTextTimeline';
import { engineClient } from '../services/engineClient';
import type { TextDocumentInfo, TextFilterSummary, TextTimeHistogramResponse } from '../types/text';

function info(totalLines: number): TextDocumentInfo {
  return {
    encoding: 'utf-8',
    detected_encoding: 'utf-8',
    supported_encodings: ['utf-8'],
    total_lines: totalLines,
    indexing_complete: true,
    is_markdown: false,
    is_csv: false,
    file_size: totalLines * 100,
    indexed_bytes: totalLines * 100,
    line_ending: 'lf',
  } as TextDocumentInfo;
}

function useHarness(totalLines: number, isFilterActive = false, options: { docId?: number; recent?: string; scanning?: boolean; query?: string } = {}) {
  const actionsRef = useRef<TextTimelineActions>({
    clearFilterViewState: () => {},
    cancelPendingSearchTimers: () => {},
    jumpToLine: () => {},
    applyTimeRangeFilter: () => {},
    jumpFilterToAnchor: () => {},
    openFilterWithTimeRange: () => {},
  });
  const params: UseTextTimelineParams = {
    docId: options.docId ?? 7,
    contentEpoch: 0,
    info: info(totalLines),
    totalLines,
    viewMode: 'source',
    setViewMode: () => {},
    setSearchMode: () => {},
    needsScrollSyncRef: { current: false },
    isFilterActive,
    filterSummary: options.scanning ? { scanning: true } as TextFilterSummary : null,
    recentScope: options.recent,
    searchQuery: options.query ?? '',
    excludeQuery: '',
    includeChips: [],
    excludeChips: [],
    includeMode: 'all',
    selectedLevels: [],
    caseSensitive: false,
    useRegex: false,
    actionsRef,
  };
  return useTextTimeline(params);
}

describe('useTextTimeline tail-growth debounce (LOG-19)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('coalesces 10 tail append rounds into one minimap + one histogram fetch', async () => {
    vi.useFakeTimers();
    const minimapSpy = vi
      .spyOn(engineClient, 'textGetMinimap')
      .mockResolvedValue({ total_lines: 1000, buckets: [{ errors: 1, warns: 0, matches: 0 }], sampled: false } as never);
    const histogramSpy = vi
      .spyOn(engineClient, 'textGetTimeHistogram')
      .mockResolvedValue({ has_timestamps: true, buckets: [] } as never);
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue(undefined as never);

    const { result, rerender } = renderHook(({ total }) => useHarness(total), {
      initialProps: { total: 1000 },
    });
    // Identity change (open) fetches minimap immediately.
    expect(minimapSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      result.current.setHistogramOpen(true);
    });
    expect(histogramSpy).toHaveBeenCalledTimes(1);

    // 10 tail rounds, 500ms apart: growth-only, must not refetch.
    for (let round = 1; round <= 10; round += 1) {
      rerender({ total: 1000 + round * 37 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
    }
    expect(minimapSpy).toHaveBeenCalledTimes(1);
    expect(histogramSpy).toHaveBeenCalledTimes(1);

    // After appends pause past the debounce, exactly one refresh each.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(minimapSpy).toHaveBeenCalledTimes(2);
    expect(histogramSpy).toHaveBeenCalledTimes(2);
  });

  it('refetches immediately when identity changes (filter clear / histogram reopen)', async () => {
    vi.useFakeTimers();
    const minimapSpy = vi
      .spyOn(engineClient, 'textGetMinimap')
      .mockResolvedValue({ total_lines: 1000, buckets: [{ errors: 1, warns: 0, matches: 0 }], sampled: false } as never);
    const histogramSpy = vi
      .spyOn(engineClient, 'textGetTimeHistogram')
      .mockResolvedValue({ has_timestamps: true, buckets: [] } as never);
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue(undefined as never);

    const { result, rerender } = renderHook(
      ({ total, active }) => useHarness(total, active),
      { initialProps: { total: 1000, active: false } },
    );
    expect(minimapSpy).toHaveBeenCalledTimes(1);
    await act(async () => {});
    // Entering a filter skips the minimap scan; leaving it is an identity
    // change and must fetch now, not after the 2.5s growth debounce.
    rerender({ total: 1000, active: true });
    expect(minimapSpy).toHaveBeenCalledTimes(1);
    rerender({ total: 1000, active: false });
    expect(minimapSpy).toHaveBeenCalledTimes(2);

    await act(async () => {
      result.current.setHistogramOpen(true);
    });
    expect(histogramSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      result.current.setHistogramOpen(false);
    });
    await act(async () => {
      result.current.setHistogramOpen(true);
    });
    // Reopening the panel is an identity change, not a growth-only refresh.
    expect(histogramSpy).toHaveBeenCalledTimes(2);
  });

  it('LOG-41 refreshes during sustained growth, then settles at the newest version', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-02T00:00:00Z'));
    const minimapSpy = vi.spyOn(engineClient, 'textGetMinimap')
      .mockResolvedValue({ total_lines: 1000, buckets: [{ total_count: 1 }], sampled: false } as never);
    const histogramSpy = vi.spyOn(engineClient, 'textGetTimeHistogram')
      .mockResolvedValue({ has_timestamps: true, total_matched: 10, buckets: [] } as never);
    const cancel = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue(undefined as never);
    const { result, rerender } = renderHook(({ total, scanning, query }) =>
      useHarness(total, true, { query, scanning }),
      { initialProps: { total: 1000, scanning: false, query: 'ERROR' } });
    await act(async () => { result.current.setHistogramOpen(true); });
    expect(histogramSpy).toHaveBeenCalledTimes(1);
    const firstStart = result.current.histogramScanStartedAt!;
    // Ordinary linked filters can aggregate independently of the Tail catch-up
    // scan. It keeps growing every 500ms, never going quiet for the debounce.
    for (let round = 1; round <= 26; round += 1) {
      rerender({ total: 1000 + round, scanning: true, query: 'ERROR' });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    }
    expect(histogramSpy).toHaveBeenCalledTimes(2);
    expect(histogramSpy).toHaveBeenLastCalledWith(7, 48, expect.any(Number), { useActiveFilter: true });
    expect(result.current.histogramScanStartedAt).toBeGreaterThan(firstStart);
    expect(result.current.histogramLoading).toBe(true); // a newer version arrived
    expect(result.current.histogramSnapshotJumpMaxLine).toBeGreaterThan(998); // append-only prefix still exact
    expect(cancel).not.toHaveBeenCalled();
    expect(minimapSpy).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(histogramSpy).toHaveBeenCalledTimes(3);
    expect(result.current.histogramLoading).toBe(false);
    // The previous successful snapshot remains visible during a new query,
    // but it cannot navigate because the queried population changed.
    histogramSpy.mockImplementationOnce(() => new Promise(() => {}));
    rerender({ total: 1026, scanning: false, query: 'WARN' });
    expect(histogramSpy).toHaveBeenCalledTimes(4);
    expect(result.current.histogram).not.toBeNull();
    expect(result.current.histogramLoading).toBe(true);
    expect(result.current.histogramSnapshotJumpMaxLine).toBeNull();
  });

  it('LOG-41 never overlaps growth scans and fences obsolete recent scopes', async () => {
    vi.useFakeTimers();
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({ total_lines: 1000, buckets: [] } as never);
    let resolveFirst!: (value: TextTimeHistogramResponse) => void;
    const first = new Promise<TextTimeHistogramResponse>((resolve) => { resolveFirst = resolve; });
    const histogramSpy = vi.spyOn(engineClient, 'textGetTimeHistogram')
      .mockImplementationOnce(() => first)
      .mockResolvedValue({ has_timestamps: true, total_matched: 22, buckets: [], filtered: true } as never);
    const cancel = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue(undefined as never);
    const { result, rerender } = renderHook(({ total, scope }) => useHarness(total, true, { recent: scope }),
      { initialProps: { total: 1000, scope: 'lines-100' } });
    await act(async () => { result.current.setHistogramOpen(true); });
    const requestId = histogramSpy.mock.calls[0][2];
    for (let round = 1; round <= 24; round += 1) {
      rerender({ total: 1000 + round, scope: 'lines-100' });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    }
    expect(histogramSpy).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
    rerender({ total: 1024, scope: 'lines-200' });
    expect(cancel).toHaveBeenCalledWith(requestId);
    expect(histogramSpy).toHaveBeenCalledTimes(1);
    expect(result.current.histogramLoading).toBe(true);
    expect(result.current.histogramSnapshotJumpMaxLine).toBeNull(); // different recent scope
    await act(async () => { resolveFirst({ has_timestamps: true, total_matched: 111, buckets: [] } as never); });
    expect(histogramSpy).toHaveBeenCalledTimes(2);
    expect(result.current.histogram?.total_matched).toBe(22);
    expect(result.current.histogramRecentPopulation).toBe(true);
    expect(result.current.histogramLoading).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('LOG-41 coalesces versions during a slow scan without cancelling it', async () => {
    vi.useFakeTimers();
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({ buckets: [] } as never);
    let finish!: (value: TextTimeHistogramResponse) => void;
    const histogramSpy = vi.spyOn(engineClient, 'textGetTimeHistogram')
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue({ has_timestamps: true, total_matched: 2, buckets: [] } as never);
    const cancel = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue(undefined as never);
    const { result, rerender } = renderHook(({ total }) => useHarness(total), {
      initialProps: { total: 1000 },
    });
    await act(async () => { result.current.setHistogramOpen(true); });
    for (let i = 1; i <= 22; i++) {
      rerender({ total: 1000 + i });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    }
    expect(histogramSpy).toHaveBeenCalledTimes(1);
    // The minimap may finish/restart, but the histogram hasn't been cancelled.
    expect(cancel).not.toHaveBeenCalledWith(histogramSpy.mock.calls[0][2]);
    await act(async () => { finish({ has_timestamps: true, total_matched: 1, buckets: [] } as never); });
    expect(result.current.histogram?.total_matched).toBe(1);
    expect(result.current.histogramLoading).toBe(true);
    expect(result.current.histogramSnapshotJumpMaxLine).toBe(998); // before the last possibly mutable line
    await act(async () => { await vi.advanceTimersByTimeAsync(2_999); });
    expect(histogramSpy).toHaveBeenCalledTimes(1); // cooldown protects reading from back-to-back scans
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(histogramSpy).toHaveBeenCalledTimes(2);
    expect(result.current.histogram?.total_matched).toBe(2);
    expect(result.current.histogramLoading).toBe(false);
  });
});
