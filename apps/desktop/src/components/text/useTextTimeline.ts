import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import type {
  FilterCombineMode,
  TextDocumentInfo,
  TextFilterSummary,
  TextLineSlice,
  TextMinimapResponse,
  TextTimeHistogramResponse,
  TextViewMode,
  TimeHistogramBucket,
} from '../../types/text';
import { extractJsTimestampMs } from './utils/logTime';
import type { FilterChipItem } from './utils/textViewerHelpers';

export interface TextTimeRange {
  startMs: number;
  endMs: number;
}

export interface TextTimelineActions {
  clearFilterViewState: () => void;
  cancelPendingSearchTimers: () => void;
  jumpToLine: (lineNum: number) => void;
  applyTimeRangeFilter: (range: TextTimeRange | null) => void;
  jumpFilterToAnchor: (lineNum: number) => void;
  openFilterWithTimeRange: (range: TextTimeRange) => void;
}

export interface UseTextTimelineParams {
  docId: number;
  contentEpoch: number;
  info: TextDocumentInfo | null;
  totalLines: number;
  viewMode: TextViewMode;
  setViewMode: Dispatch<SetStateAction<TextViewMode>>;
  setSearchMode: Dispatch<SetStateAction<'find' | 'filter'>>;
  needsScrollSyncRef: MutableRefObject<boolean>;
  isFilterActive: boolean;
  filterSummary: TextFilterSummary | null;
  searchQuery: string;
  excludeQuery: string;
  includeChips: FilterChipItem[];
  excludeChips: FilterChipItem[];
  includeMode: FilterCombineMode;
  selectedLevels: string[];
  caseSensitive: boolean;
  useRegex: boolean;
  actionsRef: MutableRefObject<TextTimelineActions>;
}

export function useTextTimeline({
  docId,
  contentEpoch,
  info,
  totalLines,
  viewMode,
  setViewMode,
  setSearchMode,
  needsScrollSyncRef,
  isFilterActive,
  filterSummary,
  searchQuery,
  excludeQuery,
  includeChips,
  excludeChips,
  includeMode,
  selectedLevels,
  caseSensitive,
  useRegex,
  actionsRef,
}: UseTextTimelineParams) {
  const [minimap, setMinimap] = useState<TextMinimapResponse | null>(null);

  const [histogramOpen, setHistogramOpen] = useState<boolean>(false);
  const [histogram, setHistogram] = useState<TextTimeHistogramResponse | null>(null);
  const [histogramLoading, setHistogramLoading] = useState<boolean>(false);
  const [histogramZoomStack, setHistogramZoomStack] = useState<TextTimeRange[]>([]);
  const [selectedTimeRange, setSelectedTimeRange] = useState<TextTimeRange | null>(null);

  // LOG-19: tail appends change total_lines/file_size every poll.
  // Refetching minimap/histogram per poll is a full-scan-class IPC per
  // round; only identity changes (doc, epoch, filter, zoom, open) fetch
  // immediately, pure growth is trailing-debounced past the maximum
  // tail poll interval (2s) so continuous appends coalesce into one
  // refresh after they pause.
  const minimapIdentityRef = useRef<string | null>(null);
  const histogramIdentityRef = useRef<string | null>(null);

  // Fetch minimap density ticks on document index/mode updates (skip during active filter to avoid redundant disk scan)
  useEffect(() => {
    if (!info || info.total_lines === 0 || isFilterActive) {
      // LOG-19 review: an identity change (clear filter, reopen doc) must
      // fetch immediately; leaving the old ref would misclassify it as
      // growth-only and delay the refresh behind the trailing debounce.
      minimapIdentityRef.current = null;
      return;
    }
    const identity = `${docId}|${contentEpoch}|${info.indexing_complete}|${isFilterActive}`;
    const growthOnly = minimapIdentityRef.current === identity;
    minimapIdentityRef.current = identity;
    let cancelled = false;
    let reqId: number | null = null;
    const fetchMinimap = () => {
      reqId = nextEngineRequestId();
      void engineClient
        .textGetMinimap(docId, 96, reqId)
        .then((res) => {
          if (!cancelled && res.buckets.length > 0) {
            setMinimap(res);
          }
        })
        .catch(() => {});
    };
    const timer = growthOnly ? window.setTimeout(fetchMinimap, 2_500) : null;
    if (!growthOnly) fetchMinimap();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      if (reqId !== null) void engineClient.requestCancel(reqId).catch(() => {});
    };
  }, [docId, contentEpoch, info?.total_lines, info?.file_size, info?.indexing_complete, isFilterActive]);

  const activeHistogramZoom =
    histogramZoomStack.length > 0 ? histogramZoomStack[histogramZoomStack.length - 1] : null;
  const hasNonTimeFilterCriteria =
    isFilterActive &&
    Boolean(
      searchQuery.trim() ||
        excludeQuery.trim() ||
        includeChips.some((c) => c.enabled && c.term.trim().length > 0) ||
        excludeChips.some((c) => c.enabled && c.term.trim().length > 0) ||
        selectedLevels.length > 0,
    );
  const filterHistogramKey = !hasNonTimeFilterCriteria
    ? 'unfiltered'
    : filterSummary?.scanning
      ? 'pending'
      : JSON.stringify({
          q: searchQuery,
          ex: excludeQuery,
          ic: includeChips.filter((c) => c.enabled).map((c) => c.term),
          ec: excludeChips.filter((c) => c.enabled).map((c) => c.term),
          m: includeMode,
          lv: selectedLevels,
          cs: caseSensitive,
          re: useRegex,
        });

  // Lazy-fetch exact & filter-linked time distribution histogram when panel is opened
  useEffect(() => {
    if (!histogramOpen || !info || info.total_lines === 0) {
      // LOG-19 review: reopen/append-after-close is an identity change and
      // fetches immediately instead of waiting behind the 3s debounce.
      histogramIdentityRef.current = null;
      setHistogramLoading(false);
      return;
    }
    if (filterHistogramKey === 'pending') {
      // Filter still scanning: the visible chart is the previous round.
      histogramIdentityRef.current = null;
      setHistogramLoading(true);
      return;
    }
    const identity = [
      docId,
      contentEpoch,
      info.indexing_complete,
      filterHistogramKey,
      activeHistogramZoom?.startMs ?? '',
      activeHistogramZoom?.endMs ?? '',
      hasNonTimeFilterCriteria,
    ].join('|');
    const growthOnly = histogramIdentityRef.current === identity;
    histogramIdentityRef.current = identity;
    let cancelled = false;
    let reqId: number | null = null;
    const fetchHistogram = () => {
      reqId = nextEngineRequestId();
      setHistogramLoading(true);
      const hasCustomOpts = Boolean(activeHistogramZoom) || hasNonTimeFilterCriteria;
      const fetchPromise = hasCustomOpts
        ? engineClient.textGetTimeHistogram(docId, 48, reqId, {
            ...(activeHistogramZoom
              ? {
                  startTsMs: activeHistogramZoom.startMs,
                  endTsMs: activeHistogramZoom.endMs,
                }
              : {}),
            ...(hasNonTimeFilterCriteria ? { useActiveFilter: true } : {}),
          })
        : engineClient.textGetTimeHistogram(docId, 48, reqId);
      void fetchPromise
        .then((res) => {
          if (!cancelled) {
            setHistogram(res);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) {
            setHistogramLoading(false);
          }
        });
    };
    // LOG-19: see minimap note — growth-only changes debounce 3s so
    // 10 tail rounds cost at most one histogram scan, after the pause.
    const timer = growthOnly ? window.setTimeout(fetchHistogram, 3_000) : null;
    if (!growthOnly) fetchHistogram();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      if (reqId !== null) void engineClient.requestCancel(reqId).catch(() => {});
    };
  }, [
    histogramOpen,
    docId,
    contentEpoch,
    info?.indexing_complete,
    info?.total_lines,
    info?.file_size,
    filterHistogramKey,
    activeHistogramZoom?.startMs,
    activeHistogramZoom?.endMs,
    hasNonTimeFilterCriteria,
  ]);

  const resetTimelineForDocSwitch = useCallback(
    (
      restoredHistogramOpen: boolean,
      restoredZoomStack: TextTimeRange[],
      restoredTimeRange: TextTimeRange | null,
    ) => {
      setMinimap(null);
      setHistogramOpen(restoredHistogramOpen);
      setHistogram(null);
      setHistogramLoading(false);
      setHistogramZoomStack(restoredZoomStack);
      setSelectedTimeRange(restoredTimeRange);
    },
    [],
  );

  const clearTimelineSelection = useCallback(() => {
    setSelectedTimeRange(null);
    setHistogramZoomStack([]);
  }, []);

  const handleMinimapJumpRatio = useCallback(
    (ratio: number) => {
      if (totalLines <= 0) return;
      const targetLine = Math.round(ratio * Math.max(0, totalLines - 1));
      actionsRef.current.clearFilterViewState();
      setSearchMode('find');
      if (viewMode !== 'source') {
        needsScrollSyncRef.current = true;
      }
      setViewMode('source');
      actionsRef.current.jumpToLine(targetLine);
    },
    [actionsRef, needsScrollSyncRef, setSearchMode, setViewMode, totalLines, viewMode],
  );

  const applyHistogramTimeRange = useCallback(
    (nextRange: TextTimeRange) => {
      setSelectedTimeRange(nextRange);
      actionsRef.current.openFilterWithTimeRange(nextRange);
    },
    [actionsRef],
  );

  const handleSelectHistogramBucket = useCallback(
    (bucket: TimeHistogramBucket, extendRange: boolean) => {
      const nextRange =
        extendRange && selectedTimeRange
          ? {
              startMs: Math.min(selectedTimeRange.startMs, bucket.start_ms),
              endMs: Math.max(selectedTimeRange.endMs, bucket.end_ms),
            }
          : { startMs: bucket.start_ms, endMs: bucket.end_ms };
      applyHistogramTimeRange(nextRange);
    },
    [applyHistogramTimeRange, selectedTimeRange],
  );

  const handleSelectHistogramRange = useCallback(
    (range: TextTimeRange) => {
      applyHistogramTimeRange(range);
    },
    [applyHistogramTimeRange],
  );

  const handleJumpToHistogramBucket = useCallback(
    (bucket: TimeHistogramBucket) => {
      setViewMode('source');
      if (isFilterActive) {
        // LOG-11: jump within the current results to the bucket's first
        // line instead of replacing the filter with a time range.
        actionsRef.current.jumpFilterToAnchor(bucket.start_line);
        return;
      }
      actionsRef.current.jumpToLine(bucket.start_line);
    },
    [actionsRef, isFilterActive, setViewMode],
  );

  const handleZoomInHistogram = useCallback((range: TextTimeRange) => {
    if (range.endMs <= range.startMs) return;
    setHistogramZoomStack((prev) => [...prev, range]);
  }, []);

  const handleZoomOutHistogram = useCallback(() => {
    setHistogramZoomStack((prev) => prev.slice(0, -1));
  }, []);

  const handleResetHistogramZoom = useCallback(() => {
    setHistogramZoomStack([]);
  }, []);

  const handleClearHistogramRange = useCallback(() => {
    actionsRef.current.cancelPendingSearchTimers();
    setSelectedTimeRange(null);
    actionsRef.current.applyTimeRangeFilter(null);
  }, [actionsRef]);

  const computeCurrentViewportRatio = useCallback(
    (
      displayLines: TextLineSlice[],
      focusedLine: TextLineSlice | null,
      startLine: number,
    ): number | null => {
      if (!histogram?.has_timestamps || histogram.min_ms == null || histogram.max_ms == null) {
        return null;
      }
      const span = histogram.max_ms - histogram.min_ms;
      if (span > 0) {
        const firstVisible = displayLines[0]?.text ?? focusedLine?.text ?? '';
        const ts = firstVisible ? extractJsTimestampMs(firstVisible) : null;
        if (ts != null) {
          const ratio = (ts - histogram.min_ms) / span;
          if (ratio >= 0 && ratio <= 1) return ratio;
        }
      }
      if (!isFilterActive && histogramZoomStack.length === 0 && totalLines > 1) {
        return Math.min(1, Math.max(0, startLine / (totalLines - 1)));
      }
      return null;
    },
    [histogram, histogramZoomStack.length, isFilterActive, totalLines],
  );

  return {
    minimap,
    histogramOpen,
    setHistogramOpen,
    histogram,
    histogramLoading,
    histogramZoomStack,
    selectedTimeRange,
    setSelectedTimeRange,
    resetTimelineForDocSwitch,
    clearTimelineSelection,
    handleMinimapJumpRatio,
    handleSelectHistogramBucket,
    handleSelectHistogramRange,
    handleJumpToHistogramBucket,
    handleZoomInHistogram,
    handleZoomOutHistogram,
    handleResetHistogramZoom,
    handleClearHistogramRange,
    computeCurrentViewportRatio,
  };
}
