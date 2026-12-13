import type { MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { TextMinimapResponse } from '../../types/engine';

interface LogMinimapRulerProps {
  minimap: TextMinimapResponse | null;
  currentStartLine: number;
  visibleRows: number;
  totalLines: number;
  onJumpRatio: (ratio: number) => void;
}

export function LogMinimapRuler({
  minimap,
  currentStartLine,
  visibleRows,
  totalLines,
  onJumpRatio,
}: LogMinimapRulerProps) {
  const { t } = useTranslation('common');
  const buckets = minimap?.buckets ?? [];
  const sampled = Boolean(minimap?.sampled || minimap?.partial);
  const label = sampled
    ? `${t('text_viewer.minimap_label')} · ${t('text_viewer.minimap_sampled_hint')}`
    : t('text_viewer.minimap_label');
  if (totalLines <= 0) return null;

  const viewportTopPct =
    totalLines > 0 ? Math.min(100, Math.max(0, (currentStartLine / totalLines) * 100)) : 0;
  const viewportHeightPct =
    totalLines > 0 ? Math.min(100, Math.max(4, (visibleRows / totalLines) * 100)) : 100;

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
