import {
  useCallback,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { engineClient } from '../../services/engineClient';
import { useBoundedTimelineScan } from './useBoundedTimelineScan';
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
import type { HistogramFocusMode } from './LogHistogramPanel';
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
  openFilterWithTimeRange: (range: TextTimeRange, focusMode?: HistogramFocusMode) => boolean | void;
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
  filterUpdating?: boolean;
  filterFailed?: boolean;
  traceIdentity?: string;
  recentScope?: string;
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
  filterUpdating = false,
  filterFailed = false,
  traceIdentity,
  recentScope,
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
  const [histogramOpen, setHistogramOpen] = useState<boolean>(false);
  const [histogramRetry, setHistogramRetry] = useState(0);
  const [histogramZoomStack, setHistogramZoomStack] = useState<TextTimeRange[]>([]);
  const [selectedTimeRange, setSelectedTimeRange] = useState<TextTimeRange | null>(null);

  // LOG-41: one coalesced scan per surface, refresh on identity changes or
  // after a bounded append interval rather than cancelling on every Tail poll.
  const version = `${info?.total_lines}|${info?.file_size}`;
  const minimapSource = info && info.total_lines > 0
    ? `${docId}|${contentEpoch}|${info.indexing_complete}` : null;
  const minimapIdentity = !isFilterActive ? minimapSource : null;
  const minimapScan = useBoundedTimelineScan<TextMinimapResponse>({
    identity: minimapIdentity,
    version,
    request: (id) => engineClient.textGetMinimap(docId, 96, id),
    debounceMs: 2_500,
    maxWaitMs: 10_000,
  });
  const minimap = minimapScan.snapshot?.identity === minimapSource && minimapScan.snapshot.data.buckets.length > 0
    ? minimapScan.snapshot.data : null;

  const activeHistogramZoom =
    histogramZoomStack.length > 0 ? histogramZoomStack[histogramZoomStack.length - 1] : null;
  const hasNonTimeFilterCriteria =
    isFilterActive &&
    Boolean(
      recentScope || traceIdentity || searchQuery.trim() ||
        excludeQuery.trim() ||
        includeChips.some((c) => c.enabled && c.term.trim().length > 0) ||
        excludeChips.some((c) => c.enabled && c.term.trim().length > 0) ||
        selectedLevels.length > 0,
    );
  const filterHistogramKey = filterFailed ? 'failed' : filterUpdating || (hasNonTimeFilterCriteria && Boolean(recentScope) && filterSummary?.scanning)
    ? 'pending'
    : !hasNonTimeFilterCriteria
      ? 'unfiltered'
      : JSON.stringify({
          trace: traceIdentity,
          recent: recentScope,
          q: searchQuery,
          ex: excludeQuery,
          ic: includeChips.filter((c) => c.enabled).map((c) => [c.term, c.field]),
          ec: excludeChips.filter((c) => c.enabled).map((c) => [c.term, c.field]),
          m: includeMode,
          lv: selectedLevels,
          cs: caseSensitive,
          re: useRegex,
        });

  // Lazy-fetch exact & filter-linked histogram only when opened. Unlike a
  // recent-scope query, a compiled ordinary non-time filter can aggregate
  // independently of Tail's append scan once the current filter was applied.
  const histogramEnabled = histogramOpen && !!info && info.total_lines > 0 &&
    filterHistogramKey !== 'failed' && filterHistogramKey !== 'pending';
  const histogramIdentity = histogramEnabled ? [
    docId, contentEpoch, histogramRetry, info.indexing_complete, filterHistogramKey,
    activeHistogramZoom?.startMs ?? '', activeHistogramZoom?.endMs ?? '',
    hasNonTimeFilterCriteria,
  ].join('|') : null;
  const histogramScan = useBoundedTimelineScan<{ response: TextTimeHistogramResponse; recent: boolean; sourceLines: number; fileSize: number }>({
    identity: histogramIdentity,
    version,
    request: async (id) => {
      const hasCustomOpts = Boolean(activeHistogramZoom) || hasNonTimeFilterCriteria;
      const response = await (hasCustomOpts
        ? engineClient.textGetTimeHistogram(docId, 48, id, {
            ...(activeHistogramZoom ? {
              startTsMs: activeHistogramZoom.startMs,
              endTsMs: activeHistogramZoom.endMs,
            } : {}),
            ...(hasNonTimeFilterCriteria ? { useActiveFilter: true } : {}),
          })
        : engineClient.textGetTimeHistogram(docId, 48, id));
      return { response, recent: Boolean(recentScope), sourceLines: info?.total_lines ?? 0, fileSize: info?.file_size ?? 0 };
    },
    debounceMs: 3_000,
    maxWaitMs: 10_000,
  });
  const emptyFile = histogramOpen && info?.indexing_complete && info.total_lines === 0;
  const histogram: TextTimeHistogramResponse | null = emptyFile ? {
    has_timestamps: false, min_ms: null, max_ms: null, buckets: [], sampled: false,
    partial: false, total_matched: 0, total_errors: 0, total_warns: 0, filtered: false,
    peak_error_bucket_idx: null, peak_total_bucket_idx: null,
    largest_gap_start_idx: null, largest_gap_end_idx: null,
  } : histogramScan.snapshot?.data.response ?? null;
  const histogramLoading = !emptyFile && histogramOpen &&
    (filterHistogramKey === 'pending' || histogramScan.pending || !info || (!info.indexing_complete && info.total_lines === 0));
  const histogramError = histogramOpen && (filterHistogramKey === 'failed' || histogramScan.error);
  const histogramScanStartedAt = emptyFile ? null : histogramScan.snapshot?.startedAt ?? null;
  const histogramRecentPopulation = !emptyFile && (histogramScan.snapshot?.data.recent ?? false);
  // During append-only growth, known prefix coordinates remain valid even
  // if the counts are from an older scan. Do not permit navigation from a
  // previous query/zoom/rotation, moving recent range, or the prior last line
  // (which may have been incomplete and changed when appended).
  const stableSnapshot = histogramScan.snapshot;
  const histogramSnapshotJumpMaxLine = histogramLoading && !histogramError &&
    histogramIdentity !== null && stableSnapshot?.identity === histogramIdentity &&
    !stableSnapshot.data.recent && info?.indexing_complete &&
    stableSnapshot.data.sourceLines > 1 &&
    info.total_lines >= stableSnapshot.data.sourceLines && info.file_size >= stableSnapshot.data.fileSize
    ? stableSnapshot.data.sourceLines - 2 : null;

  const resetTimelineForDocSwitch = useCallback(
    (
      restoredHistogramOpen: boolean,
      restoredZoomStack: TextTimeRange[],
      restoredTimeRange: TextTimeRange | null,
    ) => {
      minimapScan.reset();
      setHistogramOpen(restoredHistogramOpen);
      histogramScan.reset();
      setHistogramZoomStack(restoredZoomStack);
      setSelectedTimeRange(restoredTimeRange);
    },
    [minimapScan.reset, histogramScan.reset],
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
    (nextRange: TextTimeRange, focusMode?: HistogramFocusMode) => {
      if (actionsRef.current.openFilterWithTimeRange(nextRange, focusMode) !== false) {
        setSelectedTimeRange(nextRange);
      }
    },
    [actionsRef],
  );

  const handleSelectHistogramBucket = useCallback(
    (bucket: TimeHistogramBucket, extendRange: boolean, focusMode?: HistogramFocusMode) => {
      const nextRange =
        extendRange && selectedTimeRange
          ? {
              startMs: Math.min(selectedTimeRange.startMs, bucket.start_ms),
              endMs: Math.max(selectedTimeRange.endMs, bucket.end_ms),
            }
          : { startMs: bucket.start_ms, endMs: bucket.end_ms };
      applyHistogramTimeRange(nextRange, focusMode);
    },
    [applyHistogramTimeRange, selectedTimeRange],
  );

  const handleSelectHistogramRange = useCallback(
    (range: TextTimeRange, focusMode?: HistogramFocusMode) => {
      applyHistogramTimeRange(range, focusMode);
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
      _startLine: number,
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
      return null;
    },
    [histogram],
  );

  return {
    minimap,
    histogramOpen,
    setHistogramOpen,
    histogram,
    histogramLoading,
    histogramError,
    histogramScanStartedAt,
    histogramRecentPopulation,
    histogramSnapshotJumpMaxLine,
    retryHistogram: () => setHistogramRetry((v) => v + 1),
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
