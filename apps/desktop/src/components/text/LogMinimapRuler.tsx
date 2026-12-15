import { useMemo, type MouseEvent } from 'react';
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

  const viewportTopPct =
    totalLines > 0 ? Math.min(100, Math.max(0, (currentStartLine / totalLines) * 100)) : 0;
  const viewportHeightPct =
    totalLines > 0 ? Math.min(100, Math.max(4, (visibleRows / totalLines) * 100)) : 100;
  const activeHitTopPct =
    activeHitLine !== null && activeHitLine !== undefined && totalLines > 0
      ? Math.min(99, Math.max(0, (activeHitLine / totalLines) * 100))
      : null;

  function handleClick(e: MouseEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const height = rect.height > 0 ? rect.height : 200;
    const relY = e.clientY - rect.top;
    const ratio = Math.min(1, Math.max(0, relY / height));
    onJumpRatio(ratio);
  }

  return (
    <div
      data-testid="log-minimap-ruler"
      role="slider"
      aria-label={label}
      aria-valuemin={1}
      aria-valuemax={Math.max(1, totalLines)}
      aria-valuenow={Math.min(Math.max(1, totalLines), currentStartLine + 1)}
      title={label}
      onClick={handleClick}
      className="relative w-3.5 shrink-0 cursor-pointer border-s border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] select-none"
    >
      {buckets.length > 0 && (
        <svg
          viewBox={`0 0 14 ${Math.max(1, buckets.length)}`}
          preserveAspectRatio="none"
          className="block h-full w-full"
          aria-hidden="true"
        >
          {buckets.map((bucket, idx) => (
            <g key={idx}>
              {bucket.match_count > 0 && (
                <rect
                  x={1}
                  y={idx}
                  width={4}
                  height={1}
                  fill="var(--ov-log-info)"
                  opacity={0.85}
                />
              )}
              {bucket.warn_count > 0 && (
                <rect
                  x={5}
                  y={idx}
                  width={4}
                  height={1}
                  fill="var(--ov-log-warn)"
                  opacity={0.85}
                />
              )}
              {bucket.error_count > 0 && (
                <rect
                  x={9}
                  y={idx}
                  width={4}
                  height={1}
                  fill="var(--ov-log-error)"
                  opacity={0.95}
                />
              )}
            </g>
          ))}
        </svg>
      )}
      {hitBucketIndices.length > 0 && (
        <svg
          data-testid="minimap-search-hit-ticks"
          viewBox={`0 0 14 ${SEARCH_TICK_BUCKETS}`}
          preserveAspectRatio="none"
          className="pointer-events-none absolute inset-0 block h-full w-full"
          aria-hidden="true"
        >
          {hitBucketIndices.map((b) => (
            <rect
              key={b}
              x={2}
              y={b}
              width={10}
              height={1.4}
              fill="var(--ov-log-warn)"
              opacity={0.95}
            />
          ))}
        </svg>
      )}
      {activeHitTopPct !== null && hitBucketIndices.length > 0 && (
        <div
          data-testid="minimap-active-hit-tick"
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 h-0.5 bg-[var(--ov-log-info)]"
          style={{ top: `${activeHitTopPct}%` }}
        />
      )}
      <div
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
