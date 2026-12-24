import { memo, useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { TextTimeHistogramResponse, TimeHistogramBucket } from '../../types/engine';

export type HistogramFocusMode = 'all' | 'error' | 'error_warn';

interface LogHistogramPanelProps {
  histogram: TextTimeHistogramResponse | null;
  loading?: boolean;
  error?: boolean;
  scopeBlocked?: boolean;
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

function formatAxisLabel(tsMs: number, spanMs: number): string {
  const dayMs = 86_400_000;
  const modMs = ((tsMs % dayMs) + dayMs) % dayMs;
  const secs = Math.floor(modMs / 1000);
  const hh = String(Math.floor(secs / 3600) % 24).padStart(2, '0');
  const mm = String(Math.floor((secs % 3600) / 60)).padStart(2, '0');
  const ss = String(secs % 60).padStart(2, '0');
  if (spanMs > dayMs && tsMs > dayMs) {
    const d = new Date(tsMs);
    const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
    const da = String(d.getUTCDate()).padStart(2, '0');
    return `${mo}-${da} ${hh}:${mm}`;
  }
  return `${hh}:${mm}:${ss}`;
}

export const LogHistogramPanel = memo(function LogHistogramPanel({
  histogram,
  loading = false,
  error = false,
  scopeBlocked = false,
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
  const jumpTo = useCallback((bucket: TimeHistogramBucket, mode: HistogramFocusMode) => {
    if (!canInteract || !onJumpToBucket || focusMetricValue(bucket, mode) === 0) return;
    const line = mode === 'all' ? bucket.start_line
      : mode === 'error' ? bucket.first_error_line
      : Math.min(bucket.first_error_line ?? Infinity, bucket.first_warn_line ?? Infinity);
    // A placeholder/empty bucket is not an exact source anchor.
    if (line == null || !Number.isFinite(line)) return;
    onJumpToBucket({ ...bucket, start_line: line });
  }, [canInteract, onJumpToBucket]);
  const numFmt = new Intl.NumberFormat(i18n.language);
  const maxCount = Math.max(1, ...buckets.map((b) => focusMetricValue(b, focusMode)));
  const spanMs =
    histogram?.min_ms != null && histogram?.max_ms != null
      ? Math.max(0, histogram.max_ms - histogram.min_ms)
      : 0;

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
    if (!canInteract) return;
    if (justBrushedRef.current) {
      justBrushedRef.current = false;
      return;
    }
    // LOG-11: a plain click jumps to the bucket's first line; Shift+click
    // extends the selected range and dragging brushes a range filter.
    if (e.shiftKey || !onJumpToBucket) {
      onSelectBucket(bucket, e.shiftKey, focusMode);
    } else {
      jumpTo(bucket, focusMode);
    }
  }, [canInteract, jumpTo, focusMode, onJumpToBucket, onSelectBucket]);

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
              {t('text_viewer.long_line_partial_hint')}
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
              {t('text_viewer.histogram_clear_range')} ×
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label={t('text_viewer.search_close')}
            className="ov-btn-ghost px-1.5 text-sm leading-none"
          >
            ×
          </button>
        </div>
      </div>

      {/* Anomaly Insight & Legend Strip */}
      {!scopeBlocked && histogram?.has_timestamps && buckets.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
          <div className="flex flex-wrap items-center gap-1.5">
            {peakErrBucket && peakErrBucket.error_count > 0 && (
              <button
                type="button"
                data-testid="histogram-peak-error-chip"
                disabled={!canInteract}
                onClick={() => {
                  onSelectRange({
                    startMs: peakErrBucket.start_ms,
                    endMs: peakErrBucket.end_ms,
                  }, 'error');
                }}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--ov-log-error)]/45 bg-[var(--ov-log-error)]/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--ov-log-error)] hover:bg-[var(--ov-log-error)]/20"
              >
                {t('text_viewer.histogram_peak_error', {
                  label: peakErrBucket.label,
                  count: peakErrBucket.error_count,
                })}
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
                  start: gapStartBucket.label,
                  end: formatAxisLabel(gapEndBucket.end_ms, spanMs),
                })}
              </button>
            )}
            {selectedRange && (
              <span className="font-mono text-[var(--ov-fg)]">
                {formatAxisLabel(selectedRange.startMs, spanMs)} ~{' '}
                {formatAxisLabel(selectedRange.endMs, spanMs)}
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
          {t(histogram?.partial ? 'text_viewer.long_line_partial_hint'
            : histogram?.filtered ? 'text_viewer.histogram_no_matches' : 'text_viewer.histogram_empty')}
        </div>
      ) : (
        <div
          data-testid="histogram-chart"
          data-loading={loading || undefined}
          className={`relative flex flex-col gap-1 ${loading ? 'opacity-50' : ''}`}
        >
          {/* Instant Hover Tooltip */}
          {hoveredBucket && hoverIdx !== null && (
            <div
              data-testid="histogram-tooltip"
              style={{
                insetInlineStart: `${Math.min(72, Math.max(4, ((hoverIdx + 0.5) / buckets.length) * 100 - 12))}%`,
              }}
              className="pointer-events-none absolute -top-7 z-20 whitespace-nowrap rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--ov-fg)] shadow-sm"
            >
              <span>
                {hoveredBucket.label} ~ {formatAxisLabel(hoveredBucket.end_ms, spanMs)}
              </span>
              <span className="ms-2 text-[var(--ov-muted)]">
                {t('text_viewer.histogram_tooltip_counts', {
                  total: hoveredBucket.total_count,
                  error: hoveredBucket.error_count,
                  pct:
                    hoveredBucket.total_count > 0
                      ? ((hoveredBucket.error_count / hoveredBucket.total_count) * 100).toFixed(1)
                      : '0.0',
                  warn: hoveredBucket.warn_count,
                })}
              </span>
            </div>
          )}

          <div className="flex items-stretch gap-1">
            {/* Y-Axis Scale */}
            <div className="flex w-12 shrink-0 flex-col justify-between py-0.5 text-end font-mono text-[10px] text-[var(--ov-muted)]">
              <span className="ov-num">{numFmt.format(maxCount)}</span>
              <span className="ov-num">{numFmt.format(Math.round(maxCount / 2))}</span>
              <span>0</span>
            </div>

            {/* Bars Plot */}
            <div
              onMouseLeave={() => setHoverIdx(null)}
              onMouseUp={() => finishBrush()}
              className="relative flex h-24 flex-1 items-end gap-0.5 rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] px-1.5 pt-1.5"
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
                      label: bucket.label,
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

          {/* X-Axis Labels + Brush Hint */}
          <div className="flex items-center justify-between gap-2 ps-13 font-mono text-[10px] text-[var(--ov-muted)]">
            <div className="flex flex-1 justify-between">
              <span>{buckets[0]?.label}</span>
              <span>{buckets[Math.floor(buckets.length * 0.25)]?.label}</span>
              <span>{buckets[Math.floor(buckets.length * 0.5)]?.label}</span>
              <span>{buckets[Math.floor(buckets.length * 0.75)]?.label}</span>
              <span>{formatAxisLabel(buckets[buckets.length - 1]?.end_ms ?? 0, spanMs)}</span>
            </div>
            <span className="hidden font-sans text-[10px] opacity-80 sm:inline">
              {t('text_viewer.histogram_brush_hint')}
            </span>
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
