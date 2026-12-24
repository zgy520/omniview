import { act, renderHook } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  useTextTimeline,
  type TextTimelineActions,
  type UseTextTimelineParams,
} from '../components/text/useTextTimeline';
import { engineClient } from '../services/engineClient';
import type { TextDocumentInfo } from '../types/text';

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

function useHarness(totalLines: number, isFilterActive = false) {
  const actionsRef = useRef<TextTimelineActions>({
    clearFilterViewState: () => {},
    cancelPendingSearchTimers: () => {},
    jumpToLine: () => {},
    applyTimeRangeFilter: () => {},
    jumpFilterToAnchor: () => {},
    openFilterWithTimeRange: () => {},
  });
  const params: UseTextTimelineParams = {
    docId: 7,
    contentEpoch: 0,
    info: info(totalLines),
    totalLines,
    viewMode: 'source',
    setViewMode: () => {},
    setSearchMode: () => {},
    needsScrollSyncRef: { current: false },
    isFilterActive,
    filterSummary: null,
    searchQuery: '',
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
    act(() => {
      result.current.setHistogramOpen(true);
    });
    expect(histogramSpy).toHaveBeenCalledTimes(1);

    // 10 tail rounds, 500ms apart: growth-only, must not refetch.
    for (let round = 1; round <= 10; round += 1) {
      rerender({ total: 1000 + round * 37 });
      act(() => {
        vi.advanceTimersByTime(500);
      });
    }
    expect(minimapSpy).toHaveBeenCalledTimes(1);
    expect(histogramSpy).toHaveBeenCalledTimes(1);

    // After appends pause past the debounce, exactly one refresh each.
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(minimapSpy).toHaveBeenCalledTimes(2);
    expect(histogramSpy).toHaveBeenCalledTimes(2);
  });

  it('refetches immediately when identity changes (filter clear / histogram reopen)', () => {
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
    // Entering a filter skips the minimap scan; leaving it is an identity
    // change and must fetch now, not after the 2.5s growth debounce.
    rerender({ total: 1000, active: true });
    expect(minimapSpy).toHaveBeenCalledTimes(1);
    rerender({ total: 1000, active: false });
    expect(minimapSpy).toHaveBeenCalledTimes(2);

    act(() => {
      result.current.setHistogramOpen(true);
    });
    expect(histogramSpy).toHaveBeenCalledTimes(1);
    act(() => {
      result.current.setHistogramOpen(false);
    });
    act(() => {
      result.current.setHistogramOpen(true);
    });
    // Reopening the panel is an identity change, not a growth-only refresh.
    expect(histogramSpy).toHaveBeenCalledTimes(2);
  });
});
