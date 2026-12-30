import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { TextTimeHistogramResponse, TimeHistogramBucket } from '../../types/engine';

import { IconClose } from '../Icons';

export type HistogramFocusMode = 'all' | 'error' | 'error_warn';

interface LogHistogramPanelProps {
  histogram: TextTimeHistogramResponse | null;
  loading?: boolean;
  error?: boolean;
  scopeBlocked?: boolean;
  scanStartedAt?: number | null;
  recentPopulation?: boolean;
  snapshotJumpMaxLine?: number | null;
  onRetry?: () => void;
  selectedRange: { startMs: number; endMs: number } | null;
  canZoomOut?: boolean;
  currentViewportRatio?: number | null;
  onSelectBucket: (bucket: TimeHistogramBucket, extendRange: boolean, focusMode?: HistogramFocusMode) => void;
  onSelectRange: (range: { startMs: number; endMs: number }, focusMode?: HistogramFocusMode) => void;
  onJumpToBucket?: (bucket: TimeHistogramBucket) => void;
  onZoomIn?: (range: { startMs: number; endMs: number }) => void;
  onZoomOut?: () => void;
  onResetZoom?: () => void;
  onClearRange: () => void;
  onClose: () => void;
}

function focusMetricValue(b: TimeHistogramBucket, mode: HistogramFocusMode): number {
  if (mode === 'error') return b.error_count;
  if (mode === 'error_warn') return b.error_count + b.warn_count;
  return b.total_count;
}

const DAY_MS = 86_400_000;

function formatters(language: string, dated: boolean) {
  const clockOptions: Intl.DateTimeFormatOptions = {
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', timeZone: 'UTC',
  };
  const full = new Intl.DateTimeFormat(language, {
    ...clockOptions, fractionalSecondDigits: 3,
    ...(dated ? { year: 'numeric', month: '2-digit', day: '2-digit' } : {}),
  });
  const axis = new Intl.DateTimeFormat(language, {
    ...clockOptions,
    ...(dated ? { month: '2-digit', day: '2-digit' } : {}),
  });
  const durations = new Intl.ListFormat(language, { type: 'unit', style: 'short' });
  const units = [
    ['day', DAY_MS], ['hour', 3_600_000], ['minute', 60_000],
    ['second', 1_000], ['millisecond', 1],
  ] as const;
  const unitFmt = units.map(([unit, size]) => ({
    size, fmt: new Intl.NumberFormat(language, { style: 'unit', unit, unitDisplay: 'short' }),
  }));
  return {
    full: (ms: number) => full.format(ms),
    axis: (ms: number) => axis.format(ms),
    duration: (ms: number) => {
      const parts: string[] = [];
      for (const { size, fmt } of unitFmt) {
        const count = Math.floor(ms / size);
        if (count > 0) parts.push(fmt.format(count));
        ms %= size;
      }
      return durations.format(parts.length > 0 ? parts : [unitFmt[4].fmt.format(0)]);
    },
  };
}

// Engine filter endpoints are inclusive millisecond coordinates. Do not
// infer a duration from the label or divide a total span by bar count.
function bucketDuration(bucket: TimeHistogramBucket): number {
  return Math.max(0, bucket.end_ms - bucket.start_ms + 1);
}

export const LogHistogramPanel = memo(function LogHistogramPanel({
  histogram,
  loading = false,
  error = false,
  scopeBlocked = false,
  scanStartedAt = null,
  recentPopulation = false,
  snapshotJumpMaxLine = null,
  onRetry,
  selectedRange,
  canZoomOut = false,
  currentViewportRatio = null,
  onSelectBucket,
  onSelectRange,
  onJumpToBucket,
  onZoomIn,
  onZoomOut,
  onResetZoom,
  onClearRange,
  onClose,
}: LogHistogramPanelProps) {
  const { t, i18n } = useTranslation('common');
  const [focusMode, setFocusMode] = useState<HistogramFocusMode>('all');
  const [dragStartIdx, setDragStartIdx] = useState<number | null>(null);
  const [dragCurIdx, setDragCurIdx] = useState<number | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const justBrushedRef = useRef<boolean>(false);

  const buckets = histogram?.buckets ?? [];
  const busy = loading || (!histogram && !error && !scopeBlocked);
  const canInteract = !busy && !error && !scopeBlocked;
  const canJumpSnapshot = busy && !error && !scopeBlocked && !recentPopulation && snapshotJumpMaxLine !== null;
  const jumpTo = useCallback((bucket: TimeHistogramBucket, mode: HistogramFocusMode) => {
    if ((!canInteract && !canJumpSnapshot) || !onJumpToBucket || focusMetricValue(bucket, mode) === 0) return;
    const line = mode === 'all' ? bucket.start_line
      : mode === 'error' ? bucket.first_error_line
      : Math.min(bucket.first_error_line ?? Infinity, bucket.first_warn_line ?? Infinity);
    // A placeholder/empty bucket is not an exact source anchor.
    if (line == null || !Number.isFinite(line) || (!canInteract && (snapshotJumpMaxLine === null || line > snapshotJumpMaxLine))) return;
    onJumpToBucket({ ...bucket, start_line: line });
  }, [canInteract, canJumpSnapshot, snapshotJumpMaxLine, onJumpToBucket]);
  const numFmt = new Intl.NumberFormat(i18n.language);
  const maxCount = Math.max(1, ...buckets.map((b) => focusMetricValue(b, focusMode)));
  // Time-only logs use a day-relative coordinate. For dated values the
  // engine uses normalized UTC-like coordinates (without inferring a zone for
  // source timestamps that don't declare one).
  const dated = histogram?.min_ms != null && histogram?.max_ms != null &&
    (histogram.min_ms < 0 || histogram.max_ms >= DAY_MS);
  const fmt = useMemo(() => formatters(i18n.language, dated), [i18n.language, dated]);
  const scanClock = useMemo(() => new Intl.DateTimeFormat(i18n.language, {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }), [i18n.language]);
  const rangeLabel = (start: number, end: number) => t('text_viewer.histogram_range_label', {
    start: fmt.full(start), end: fmt.full(end),
  });
  const durations = buckets.map(bucketDuration);
  const minBucketDuration = durations.length > 0 ? Math.min(...durations) : 0;
  const maxBucketDuration = durations.length > 0 ? Math.max(...durations) : 0;

  const dragRangeIdx =
    dragStartIdx !== null && dragCurIdx !== null
      ? {
          lo: Math.min(dragStartIdx, dragCurIdx),
          hi: Math.max(dragStartIdx, dragCurIdx),
        }
      : null;

  const brushFinishedRef = useRef(false);
  function finishBrush() {
    // LOG-15: plot mouseup and window mouseup can both fire for one
    // gesture; only the first may emit the range filter.
    if (brushFinishedRef.current) return;
    brushFinishedRef.current = true;
    if (dragStartIdx === null || dragCurIdx === null) {
      setDragStartIdx(null);
      setDragCurIdx(null);
      return;
    }
    if (canInteract && dragStartIdx !== dragCurIdx && buckets.length > 0) {
      const lo = Math.min(dragStartIdx, dragCurIdx);
      const hi = Math.max(dragStartIdx, dragCurIdx);
      if (buckets[lo] && buckets[hi]) {
        justBrushedRef.current = true;
        // The click that ends this gesture fires synchronously after
        // mouseup; if the pointer was released outside, no click follows
        // and the flag must not swallow the next genuine bar click.
        window.setTimeout(() => {
          justBrushedRef.current = false;
        }, 0);
        onSelectRange({
          startMs: buckets[lo].start_ms,
          endMs: buckets[hi].end_ms,
        }, focusMode);
      }
    }
    setDragStartIdx(null);
    setDragCurIdx(null);
  }

  useEffect(() => {
    if (dragStartIdx === null) return;
    const onWinUp = () => finishBrush();
    window.addEventListener('mouseup', onWinUp);
    return () => window.removeEventListener('mouseup', onWinUp);
  });

  useEffect(() => {
    setHoverIdx(null);
    setDragStartIdx(null);
    setDragCurIdx(null);
    brushFinishedRef.current = true;
  }, [histogram]);

  const dragStartRef = useRef<number | null>(null);
  dragStartRef.current = dragStartIdx;
  const handleBarDown = useCallback((idx: number) => {
    if (!canInteract) return;
    brushFinishedRef.current = false;
    setDragStartIdx(idx);
    setDragCurIdx(idx);
  }, [canInteract]);
  const handleBarEnter = useCallback((idx: number) => {
    setHoverIdx(idx);
    if (dragStartRef.current !== null) {
      setDragCurIdx(idx);
    }
  }, []);
  const handleBarClick = useCallback((e: MouseEvent<HTMLButtonElement>, bucket: TimeHistogramBucket) => {
    if (justBrushedRef.current) {
      justBrushedRef.current = false;
      return;
    }
    if (!canInteract) {
      // An as-of prefix can still be read while a same-identity append is
      // being aggregated. Selection/filtering stays blocked until current.
      if (!e.shiftKey && canJumpSnapshot) jumpTo(bucket, focusMode);
      return;
    }
    // LOG-11: a plain click jumps to the bucket's first line; Shift+click
    // extends the selected range and dragging brushes a range filter.
    if (e.shiftKey || !onJumpToBucket) {
      onSelectBucket(bucket, e.shiftKey, focusMode);
    } else {
      jumpTo(bucket, focusMode);
    }
  }, [canInteract, canJumpSnapshot, jumpTo, focusMode, onJumpToBucket, onSelectBucket]);

  const peakErrIdx = histogram?.peak_error_bucket_idx ?? null;
  const peakErrBucket = peakErrIdx != null ? buckets[peakErrIdx] : undefined;
  const gapStartIdx = histogram?.largest_gap_start_idx ?? null;
  const gapEndIdx = histogram?.largest_gap_end_idx ?? null;
  const gapStartBucket = gapStartIdx != null ? buckets[gapStartIdx] : undefined;
  const gapEndBucket = gapEndIdx != null ? buckets[gapEndIdx] : undefined;
  const hoveredBucket = hoverIdx != null ? buckets[hoverIdx] : undefined;

  return (
    <div
      data-testid="log-histogram-panel"
      className="flex flex-col gap-1.5 border-b border-[var(--ov-border)] bg-[var(--ov-chrome)] px-3 py-2 text-xs select-none"
    >
      {/* Top Row: Title, Linked/Loading Badges, Focus Switcher, Zoom & Clear Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-[var(--ov-fg)]">
            {t('text_viewer.histogram_title')}
          </span>
          {histogram?.filtered && (
            <span
              data-testid="histogram-filtered-badge"
              className="rounded border border-[var(--ov-border)] bg-[var(--ov-accent-soft)] px-1.5 py-0 text-[10px] font-medium text-[var(--ov-fg)]"
            >
              {t('text_viewer.histogram_filtered_linked')}
            </span>
          )}
          {histogram?.partial && (
            <span
              data-testid="histogram-partial-badge"
              className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 py-0 font-mono text-[10px] text-[var(--ov-log-warn)]"
            >
              {t('text_viewer.filter_long_line_partial')}
            </span>
          )}
          {histogram?.sampled && (
            <span className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 py-0 font-mono text-[10px] text-[var(--ov-muted)]">
              {t('text_viewer.histogram_sampled')}
            </span>
          )}
          {busy && !scopeBlocked && (
            <span
              data-testid="histogram-loading-badge"
              className="font-mono text-[10px] text-[var(--ov-muted)]"
            >
              {t('text_viewer.histogram_loading')}
            </span>
          )}

          {/* Focus Perspective Switcher */}
          <div className="ov-segmented shrink-0">
            <button
              type="button"
              data-testid="histogram-focus-all"
              onClick={() => setFocusMode('all')}
              aria-pressed={focusMode === 'all'}
              title={t('text_viewer.histogram_focus_hint')}
              className={`ov-seg-item text-[10px] ${
                focusMode === 'all' ? 'ov-seg-item-active' : ''
              }`}
            >
              {t('text_viewer.histogram_focus_all')}
            </button>
            <button
              type="button"
              data-testid="histogram-focus-error"
              onClick={() => setFocusMode('error')}
              aria-pressed={focusMode === 'error'}
              title={t('text_viewer.histogram_focus_hint')}
              className={`ov-seg-item text-[10px] ${
                focusMode === 'error' ? 'ov-seg-item-active' : ''
              }`}
            >
              {t('text_viewer.histogram_focus_error')}
            </button>
            <button
              type="button"
              data-testid="histogram-focus-error-warn"
              onClick={() => setFocusMode('error_warn')}
              aria-pressed={focusMode === 'error_warn'}
              title={t('text_viewer.histogram_focus_hint')}
              className={`ov-seg-item text-[10px] ${
                focusMode === 'error_warn' ? 'ov-seg-item-active' : ''
              }`}
            >
              {t('text_viewer.histogram_focus_error_warn')}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {selectedRange && onZoomIn && selectedRange.endMs > selectedRange.startMs && (
            <button
              type="button"
              data-testid="histogram-zoom-in"
              title={t('text_viewer.histogram_zoom_hint')}
              onClick={() => onZoomIn(selectedRange)}
              className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--ov-fg)] hover:bg-[var(--ov-accent-soft)]"
            >
              {t('text_viewer.histogram_zoom_in')}
            </button>
          )}
          {canZoomOut && onZoomOut && (
            <button
              type="button"
              data-testid="histogram-zoom-out"
              onClick={onZoomOut}
              className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2 py-0.5 text-[11px] text-[var(--ov-fg)] hover:bg-[var(--ov-accent-soft)]"
            >
              {t('text_viewer.histogram_zoom_out')}
            </button>
          )}
          {canZoomOut && onResetZoom && (
            <button
              type="button"
              data-testid="histogram-zoom-reset"
              onClick={onResetZoom}
              className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2 py-0.5 text-[11px] text-[var(--ov-fg)] hover:bg-[var(--ov-accent-soft)]"
            >
              {t('text_viewer.histogram_zoom_reset')}
            </button>
          )}
          {selectedRange && (
            <button
              type="button"
              data-testid="histogram-clear-range"
              onClick={onClearRange}
              className="rounded-full border border-[var(--ov-border)] bg-[var(--ov-accent-soft)] px-2 py-0.5 text-[11px] text-[var(--ov-fg)] hover:opacity-85"
            >
              <span className="inline-flex items-center gap-1">{t('text_viewer.histogram_clear_range')} <IconClose size={10} /></span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label={t('text_viewer.search_close')}
            className="ov-btn-ghost px-1.5 text-sm leading-none"
          >
            <IconClose size={12} />
          </button>
        </div>
      </div>

      {!scopeBlocked && histogram && (
        <div className="min-w-0 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-[var(--ov-muted)]">
          <span data-testid="histogram-population">
            {t(recentPopulation ? 'text_viewer.histogram_population_recent' : histogram.filtered
              ? 'text_viewer.histogram_population_filter' : 'text_viewer.histogram_population_file')}
          </span>
          {histogram.min_ms != null && histogram.max_ms != null && (
            <span data-testid="histogram-time-range" className="min-w-0 break-words">
              {t('text_viewer.histogram_display_range', { range: rangeLabel(histogram.min_ms, histogram.max_ms) })}
            </span>
          )}
          {minBucketDuration > 0 && (
            <span data-testid="histogram-bucket-width">
              {t('text_viewer.histogram_bucket_width', {
                duration: minBucketDuration === maxBucketDuration ? fmt.duration(minBucketDuration)
                  : t('text_viewer.histogram_range_label', { start: fmt.duration(minBucketDuration), end: fmt.duration(maxBucketDuration) }),
              })}
            </span>
          )}
          <span data-testid="histogram-count-summary">
            {t('text_viewer.histogram_tooltip_counts', { total: histogram.total_matched, error: histogram.total_errors, warn: histogram.total_warns })}
          </span>
          {scanStartedAt !== null && (
            <span data-testid="histogram-scan-start">
              {t('text_viewer.histogram_scan_started', { time: scanClock.format(scanStartedAt) })}
            </span>
          )}
          {/* Swap the explanation for the refresh hint without moving the paused log. */}
          <div className="grid min-w-0 basis-full grid-cols-[minmax(0,1fr)] break-words">
            {(recentPopulation || loading || error) && (
              <span data-testid={loading || error ? 'histogram-previous-hint' : undefined}
                className={`col-start-1 row-start-1 ${loading || error ? '' : 'invisible'}`}>
                {t(canJumpSnapshot ? 'text_viewer.histogram_snapshot_prefix' : 'text_viewer.histogram_previous_snapshot')}
              </span>
            )}
            <span className={`col-start-1 row-start-1 ${loading || error ? 'invisible' : ''}`}>
              {t('text_viewer.histogram_count_explainer')} {t(histogram.filtered ? 'text_viewer.histogram_timestamped_counts' : 'text_viewer.histogram_inherited_counts')} {!dated && t('text_viewer.histogram_clock_counts')} {t('text_viewer.histogram_focus_hint')}
            </span>
          </div>
        </div>
      )}

      {/* Anomaly Insight & Legend Strip */}
      {!scopeBlocked && histogram?.has_timestamps && buckets.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
          <div className="flex flex-wrap items-center gap-1.5">
            {peakErrBucket && peakErrBucket.error_count > 0 && (
              <button
                type="button"
                data-testid="histogram-peak-error-chip"
                title={t('text_viewer.histogram_peak_filter_hint')}
                disabled={!canInteract}
                onClick={() => {
                  onSelectRange({
                    startMs: peakErrBucket.start_ms,
                    endMs: peakErrBucket.end_ms,
                  }, 'error');
                }}
                className="inline-flex min-w-0 max-w-full items-center gap-1 whitespace-normal break-words text-start rounded-full border border-[var(--ov-log-error)]/45 bg-[var(--ov-log-error)]/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--ov-log-error)] hover:bg-[var(--ov-log-error)]/20"
              >
                {t('text_viewer.histogram_peak_error', {
                  label: rangeLabel(peakErrBucket.start_ms, peakErrBucket.end_ms),
                  count: peakErrBucket.error_count,
                })}
              </button>
            )}
            {peakErrBucket && peakErrBucket.error_count > 0 && peakErrBucket.first_error_line != null && onJumpToBucket && (
              <button
                type="button"
                data-testid="histogram-peak-jump"
                disabled={!canInteract && (!canJumpSnapshot || snapshotJumpMaxLine === null || peakErrBucket.first_error_line > snapshotJumpMaxLine)}
                onClick={() => jumpTo(peakErrBucket, 'error')}
                className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 py-0.5 text-[var(--ov-fg)]"
              >
                {t('text_viewer.histogram_peak_jump')}
              </button>
            )}
            {gapStartBucket && gapEndBucket && gapStartIdx !== null && (
              <button
                type="button"
                data-testid="histogram-gap-chip"
                disabled={!canInteract}
                onClick={() => {
                  const targetIdx = Math.max(0, gapStartIdx - 1);
                  const anchorBucket = buckets[targetIdx] ?? gapStartBucket;
                  jumpTo(anchorBucket, 'all');
                }}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--ov-log-warn)]/45 bg-[var(--ov-log-warn)]/10 px-2 py-0.5 font-mono text-[10px] text-[var(--ov-log-warn)] hover:bg-[var(--ov-log-warn)]/20"
              >
                {t('text_viewer.histogram_silence_gap', {
                  start: fmt.full(gapStartBucket.start_ms),
                  end: fmt.full(gapEndBucket.end_ms),
                })}
              </button>
            )}
            {selectedRange && (
              <span className="font-mono text-[var(--ov-fg)]">
                {t('text_viewer.histogram_range_active')}: {rangeLabel(selectedRange.startMs, selectedRange.endMs)}
              </span>
            )}
          </div>

          <div className="flex items-center gap-3 text-[var(--ov-muted)]">
            <span className="inline-flex items-center gap-1">
              <span
                className="inline-block h-2 w-2 rounded-xs"
                style={{ backgroundColor: 'var(--ov-log-error)' }}
              />
              {t('text_viewer.level_error')}
            </span>
            <span className="inline-flex items-center gap-1">
              <span
                className="inline-block h-2 w-2 rounded-xs"
                style={{ backgroundColor: 'var(--ov-log-warn)' }}
              />
              {t('text_viewer.level_warn')}
            </span>
            {focusMode === 'all' && (
              <span className="inline-flex items-center gap-1">
                <span className="inline-block h-2 w-2 rounded-xs bg-[var(--ov-log-info)]/60" />
                {t('text_viewer.histogram_legend_other')}
              </span>
            )}
          </div>
        </div>
      )}

      {!busy && !error && !scopeBlocked && histogram?.filtered && !histogram.partial &&
        histogram.has_timestamps && buckets.length > 0 && histogram.total_matched === 0 && (
          <div role="status" className="text-[11px] text-[var(--ov-muted)]">{t('text_viewer.histogram_no_matches')}</div>
        )}
      {/* Main Chart Body */}
      {scopeBlocked ? (
        <div role="status" className="py-2 text-[11px] text-[var(--ov-muted)]">{t('text_viewer.histogram_scope_blocked')}</div>
      ) : error ? (
        <div role="alert" className="py-2 text-[11px] text-[var(--ov-log-warn)]">
          {t('text_viewer.histogram_failed')}
          {onRetry && <button type="button" className="ov-btn-ghost ms-2" onClick={onRetry}>{t('text_viewer.histogram_retry')}</button>}
        </div>
      ) : !histogram || !histogram.has_timestamps || buckets.length === 0 ? (
        !busy && <div role="status" className="py-2 text-[11px] text-[var(--ov-muted)]">
          {t(histogram?.partial ? 'text_viewer.filter_long_line_partial'
            : histogram?.filtered ? 'text_viewer.histogram_no_matches' : 'text_viewer.histogram_empty')}
        </div>
      ) : (
        <div
          data-testid="histogram-chart"
          data-loading={loading || undefined}
          className={`relative flex flex-col gap-1 ${loading ? 'opacity-50' : ''}`}
        >
          {/* A stable wrapped detail row stays readable even in a narrow split. */}
          <div className="min-w-0 flex flex-wrap gap-x-2 gap-y-0.5 text-[10px] text-[var(--ov-muted)]"
            data-testid={hoveredBucket ? 'histogram-tooltip' : undefined}>
            {hoveredBucket ? (
              <>
                <span className="min-w-0 break-words">{rangeLabel(hoveredBucket.start_ms, hoveredBucket.end_ms)}</span>
                <span>{t('text_viewer.histogram_bucket_width', { duration: fmt.duration(bucketDuration(hoveredBucket)) })}</span>
                <span>{t('text_viewer.histogram_tooltip_counts', {
                  total: hoveredBucket.total_count, error: hoveredBucket.error_count, warn: hoveredBucket.warn_count,
                })}</span>
              </>
            ) : t('text_viewer.histogram_brush_hint')}
          </div>

          <div className="flex min-w-0 items-stretch gap-1">
            {/* Y-Axis Scale */}
            <div className="flex shrink-0 flex-col justify-between py-0.5 text-end font-mono text-[10px] text-[var(--ov-muted)]">
              <span className="ov-num">{numFmt.format(maxCount)}</span>
              <span className="ov-num">{numFmt.format(Math.round(maxCount / 2))}</span>
              <span>0</span>
            </div>

            {/* Bars Plot */}
            <div
              onMouseLeave={() => setHoverIdx(null)}
              onMouseUp={() => finishBrush()}
              className="relative flex h-24 min-w-0 flex-1 items-end gap-0.5 rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] px-1.5 pt-1.5"
            >
              {/* Mid horizontal grid guideline */}
              <div className="pointer-events-none absolute inset-x-0 top-1/2 border-b border-dashed border-[var(--ov-border-subtle)]/70" />

              {/* Current Viewport Playhead */}
              {currentViewportRatio != null &&
                currentViewportRatio >= 0 &&
                currentViewportRatio <= 1 && (
                  <div
                    data-testid="histogram-playhead"
                    style={{ insetInlineStart: `${(currentViewportRatio * 100).toFixed(2)}%` }}
                    className="pointer-events-none absolute inset-y-0 z-10 w-[1.5px] bg-sky-500/85"
                  />
                )}

              {buckets.map((bucket, idx) => {
                const metricVal = focusMetricValue(bucket, focusMode);
                const inSelected =
                  selectedRange !== null &&
                  bucket.end_ms >= selectedRange.startMs &&
                  bucket.start_ms <= selectedRange.endMs;
                return (
                  <HistogramBar
                    key={`${bucket.start_ms}-${idx}`}
                    idx={idx}
                    bucket={bucket}
                    totalPct={metricVal > 0 ? Math.max(6, Math.round((metricVal / maxCount) * 100)) : 0}
                    errorPct={metricVal > 0 ? Math.round((bucket.error_count / metricVal) * 100) : 0}
                    warnPct={
                      focusMode !== 'error' && metricVal > 0
                        ? Math.round((bucket.warn_count / metricVal) * 100)
                        : 0
                    }
                    inBrush={dragRangeIdx !== null && idx >= dragRangeIdx.lo && idx <= dragRangeIdx.hi}
                    dimmed={Boolean(selectedRange && !inSelected)}
                    isPeakErr={peakErrIdx === idx && bucket.error_count > 0}
                    barContainerBg={focusMode === 'all' ? 'bg-[var(--ov-log-info)]/55' : 'bg-transparent'}
                    ariaLabel={t('text_viewer.histogram_bar_aria', {
                      label: rangeLabel(bucket.start_ms, bucket.end_ms),
                      total: bucket.total_count,
                      errors: bucket.error_count,
                      warns: bucket.warn_count,
                    })}
                    onBarDown={handleBarDown}
                    onBarEnter={handleBarEnter}
                    onBarClick={handleBarClick}
                  />
                );
              })}
            </div>
          </div>

          {/* Full range is printed above; shorten only the axis ticks. */}
          <div className="grid min-w-0 grid-cols-3 gap-1 ps-10 font-mono text-[10px] text-[var(--ov-muted)]">
            <span className="min-w-0 truncate" title={fmt.full(buckets[0].start_ms)}>{fmt.axis(buckets[0].start_ms)}</span>
            <span className="min-w-0 truncate text-center" title={fmt.full(buckets[Math.floor(buckets.length / 2)].start_ms)}>{fmt.axis(buckets[Math.floor(buckets.length / 2)].start_ms)}</span>
            <span className="min-w-0 truncate text-end" title={fmt.full(buckets[buckets.length - 1].end_ms)}>{fmt.axis(buckets[buckets.length - 1].end_ms)}</span>
          </div>
        </div>
      )}
    </div>
  );
});

// LOG-15: memoized bar so hover (tooltip state) does not re-render every
// bar; only brush/selection changes touch the affected bars.
const HistogramBar = memo(function HistogramBar({
  idx,
  bucket,
  totalPct,
  errorPct,
  warnPct,
  inBrush,
  dimmed,
  isPeakErr,
  barContainerBg,
  ariaLabel,
  onBarDown,
  onBarEnter,
  onBarClick,
}: {
  idx: number;
  bucket: TimeHistogramBucket;
  totalPct: number;
  errorPct: number;
  warnPct: number;
  inBrush: boolean;
  dimmed: boolean;
  isPeakErr: boolean;
  barContainerBg: string;
  ariaLabel: string;
  onBarDown: (idx: number) => void;
  onBarEnter: (idx: number) => void;
  onBarClick: (e: MouseEvent<HTMLButtonElement>, bucket: TimeHistogramBucket) => void;
}) {
  return (
    <button
      type="button"
      data-testid={`histogram-bar-${idx}`}
      aria-label={ariaLabel}
      title={ariaLabel}
      onMouseDown={(e) => {
        if (e.button !== 0) return;
        onBarDown(idx);
      }}
      onMouseEnter={() => onBarEnter(idx)}
      onFocus={() => onBarEnter(idx)}
      onClick={(e) => onBarClick(e, bucket)}
      className={`relative flex h-full flex-1 flex-col justify-end rounded-t-xs transition-opacity hover:opacity-100 ${
        inBrush
          ? 'bg-[var(--ov-accent-soft)] opacity-100 ring-1 ring-[var(--ov-fg)]/45'
          : dimmed
            ? 'opacity-30'
            : 'opacity-95'
      }`}
    >
      {isPeakErr && (
        <span
          style={{ backgroundColor: 'var(--ov-log-error)' }}
          className="mx-auto mb-0.5 h-1 w-1 shrink-0 rounded-full"
        />
      )}
      {totalPct > 0 && (
        <div
          className={`flex w-full flex-col justify-end overflow-hidden rounded-t-xs ${barContainerBg}`}
          style={{ height: `${totalPct}%` }}
        >
          {warnPct > 0 && (
            <div
              style={{ height: `${warnPct}%`, backgroundColor: 'var(--ov-log-warn)' }}
              className="w-full"
            />
          )}
          {errorPct > 0 && (
            <div
              style={{
                height: `${errorPct}%`,
                minHeight: '2px',
                backgroundColor: 'var(--ov-log-error)',
              }}
              className="w-full"
            />
          )}
        </div>
      )}
    </button>
  );
});
