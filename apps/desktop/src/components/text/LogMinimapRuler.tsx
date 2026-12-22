import { memo, useMemo, useRef, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { TextMinimapResponse } from '../../types/engine';

interface LogMinimapRulerProps {
  minimap: TextMinimapResponse | null;
  currentStartLine: number;
  visibleRows: number;
  totalLines: number;
  onJumpRatio: (ratio: number) => void;
  /** Optional 0-based line numbers containing search matches to render scrollbar hit ticks. */
  searchHitLines?: number[];
  /** Optional 0-based active search hit line for emphasized ruler marker. */
  activeHitLine?: number | null;
}

const SEARCH_TICK_BUCKETS = 200;

export function LogMinimapRuler({
  minimap,
  currentStartLine,
  visibleRows,
  totalLines,
  onJumpRatio,
  searchHitLines,
  activeHitLine = null,
}: LogMinimapRulerProps) {
  const { t } = useTranslation('common');
  const draggingRef = useRef(false);
  const buckets = minimap?.buckets ?? [];
  const sampled = Boolean(minimap?.sampled || minimap?.partial);
  const label = sampled
    ? `${t('text_viewer.minimap_label')} · ${t('text_viewer.minimap_sampled_hint')}`
    : t('text_viewer.minimap_label');

  const hitBucketIndices = useMemo(() => {
    if (!searchHitLines || searchHitLines.length === 0 || totalLines <= 0) return [];
    const seen = new Set<number>();
    const denom = Math.max(1, totalLines);
    for (const ln of searchHitLines) {
      const b = Math.min(SEARCH_TICK_BUCKETS - 1, Math.max(0, Math.floor((ln / denom) * SEARCH_TICK_BUCKETS)));
      seen.add(b);
    }
    return Array.from(seen);
  }, [searchHitLines, totalLines]);

  if (totalLines <= 0) return null;

  // LOG-15: indicator uses the scrollbar's denominator (max start line),
  // so the thumb reaches the track bottom exactly at the last page.
  const viewportHeightPct =
    totalLines > 0 ? Math.min(100, Math.max(4, (visibleRows / totalLines) * 100)) : 100;
  const maxStartLine = Math.max(1, totalLines - visibleRows);
  const viewportTopPct =
    totalLines > 0
      ? Math.min(100 - viewportHeightPct, Math.max(0, (currentStartLine / maxStartLine) * (100 - viewportHeightPct)))
      : 0;
  const activeHitTopPct =
    activeHitLine !== null && activeHitLine !== undefined && totalLines > 0
      ? Math.min(99, Math.max(0, (activeHitLine / totalLines) * 100))
      : null;

  function ratioFromClientY(el: HTMLDivElement, clientY: number): number {
    const rect = el.getBoundingClientRect();
    const height = rect.height > 0 ? rect.height : 200;
    return Math.min(1, Math.max(0, (clientY - rect.top) / height));
  }
  function handleClick(e: MouseEvent<HTMLDivElement>) {
    onJumpRatio(ratioFromClientY(e.currentTarget, e.clientY));
  }
  function handlePointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    draggingRef.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    onJumpRatio(ratioFromClientY(e.currentTarget, e.clientY));
  }
  function handlePointerMove(e: PointerEvent<HTMLDivElement>) {
    if (!draggingRef.current) return;
    onJumpRatio(ratioFromClientY(e.currentTarget, e.clientY));
  }
  function endDrag() {
    draggingRef.current = false;
  }
  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const page = Math.max(1, visibleRows);
    let target: number | null = null;
    if (e.key === 'ArrowDown') target = currentStartLine + 1;
    else if (e.key === 'ArrowUp') target = currentStartLine - 1;
    else if (e.key === 'PageDown') target = currentStartLine + page;
    else if (e.key === 'PageUp') target = currentStartLine - page;
    else if (e.key === 'Home') target = 0;
    else if (e.key === 'End') target = totalLines - 1;
    if (target === null) return;
    e.preventDefault();
    const clamped = Math.min(totalLines - 1, Math.max(0, target));
    onJumpRatio(totalLines > 1 ? clamped / (totalLines - 1) : 0);
  }

  return (
    <div
      data-testid="log-minimap-ruler"
      role="slider"
      aria-label={label}
      aria-valuemin={1}
      aria-valuemax={Math.max(1, totalLines)}
      aria-valuenow={Math.min(Math.max(1, totalLines), currentStartLine + 1)}
      title={`${label} · ${t('text_viewer.minimap_keyboard_hint')}`}
      tabIndex={0}
      onClick={handleClick}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={handleKeyDown}
      className="relative w-3.5 shrink-0 cursor-pointer border-s border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] select-none"
    >
      {buckets.length > 0 && <MinimapBuckets buckets={buckets} />}
      {hitBucketIndices.length > 0 && <MinimapHitTicks indices={hitBucketIndices} />}
      {activeHitTopPct !== null && hitBucketIndices.length > 0 && (
        <div
          data-testid="minimap-active-hit-tick"
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 h-0.5 bg-[var(--ov-log-info)]"
          style={{ top: `${activeHitTopPct}%` }}
        />
      )}
      <div
        data-testid="minimap-viewport-indicator"
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 border-y border-[var(--ov-fg)]/45 bg-[var(--ov-accent-soft)]"
        style={{
          top: `${viewportTopPct}%`,
          height: `${viewportHeightPct}%`,
        }}
      />
    </div>
  );
}

type MinimapBucket = NonNullable<TextMinimapResponse['buckets']>[number];

/** Bucket layer, memoized: scrolling only moves the viewport indicator. */
const MinimapBuckets = memo(function MinimapBuckets({ buckets }: { buckets: MinimapBucket[] }) {
  return (
    <svg
      viewBox={`0 0 14 ${Math.max(1, buckets.length)}`}
      preserveAspectRatio="none"
      className="block h-full w-full"
      aria-hidden="true"
    >
      {buckets.map((bucket, idx) => (
        <g key={idx}>
          {bucket.match_count > 0 && (
            <rect x={1} y={idx} width={4} height={1} fill="var(--ov-log-info)" opacity={0.85} />
          )}
          {bucket.warn_count > 0 && (
            <rect x={5} y={idx} width={4} height={1} fill="var(--ov-log-warn)" opacity={0.85} />
          )}
          {bucket.error_count > 0 && (
            <rect x={9} y={idx} width={4} height={1} fill="var(--ov-log-error)" opacity={0.95} />
          )}
        </g>
      ))}
    </svg>
  );
});

const MinimapHitTicks = memo(function MinimapHitTicks({ indices }: { indices: number[] }) {
  return (
    <svg
      data-testid="minimap-search-hit-ticks"
      viewBox={`0 0 14 ${SEARCH_TICK_BUCKETS}`}
      preserveAspectRatio="none"
      className="pointer-events-none absolute inset-0 block h-full w-full"
      aria-hidden="true"
    >
      {indices.map((b) => (
        <rect key={b} x={2} y={b} width={10} height={1.4} fill="var(--ov-log-warn)" opacity={0.95} />
      ))}
    </svg>
  );
});
