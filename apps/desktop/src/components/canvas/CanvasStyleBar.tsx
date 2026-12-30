import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  canvasColor,
  TEXT_COLOR_KEYS,
  type EdgeArrows,
  type EdgeStylePayload,
  type TextColorValue,
} from './blockSchemas';

const ARROWS: ReadonlyArray<{ value: EdgeArrows; path: string }> = [
  { value: 'none', path: 'M2.5 8h11' },
  { value: 'end', path: 'M2.5 8h11M10.5 5l3 3-3 3' },
  { value: 'both', path: 'M2.5 8h11M10.5 5l3 3-3 3M5.5 5l-3 3 3 3' },
];

export interface CanvasStyleBarProps {
  color: TextColorValue;
  onChangeColor: (color: TextColorValue) => void;
  /** Present when a connector is selected. */
  edge?: EdgeStylePayload;
  onChangeEdge?: (patch: Partial<EdgeStylePayload>) => void;
  /** Present when a closed shape is selected. */
  filled?: boolean;
  onChangeFilled?: (filled: boolean) => void;
}

function Toggle({
  label,
  testId,
  active,
  onClick,
  children,
}: {
  label: string;
  testId: string;
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={label}
      title={label}
      aria-pressed={active}
      onClick={onClick}
      className={`ov-btn-ghost inline-flex h-6 w-7 shrink-0 items-center justify-center px-0! ${
        active ? 'ov-btn-ghost-active' : ''
      }`}
    >
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {children}
      </svg>
    </button>
  );
}

/** Colors and line styles for the selected frame, shape or connector. */
export function CanvasStyleBar({
  color,
  onChangeColor,
  edge,
  onChangeEdge,
  filled,
  onChangeFilled,
}: CanvasStyleBarProps) {
  const { t } = useTranslation('common');
  const divider = (
    <span className="mx-1 h-4 w-px shrink-0 bg-[var(--ov-border-subtle)]" aria-hidden="true" />
  );
  return (
    <div
      role="toolbar"
      aria-label={t('notes.style_bar')}
      data-testid="canvas-style-bar"
      data-canvas-ui-overlay="true"
      onMouseDown={(ev) => ev.stopPropagation()}
      onDoubleClick={(ev) => ev.stopPropagation()}
      className="pointer-events-auto absolute top-[var(--canvas-tools-top)] start-1/2 z-20 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-1 overflow-x-auto rounded-xl border border-[var(--ov-border)]/80 bg-[var(--ov-popover-bg)]/95 px-2 py-1 shadow-lg backdrop-blur-md"
    >
      {TEXT_COLOR_KEYS.map((key) => (
        <button
          key={key}
          type="button"
          data-testid={`canvas-style-color-${key}`}
          aria-label={t(`notes.text_color_${key}`)}
          title={t(`notes.text_color_${key}`)}
          aria-pressed={color === key}
          onClick={() => onChangeColor(key)}
          style={{ backgroundColor: canvasColor(key, 'var(--ov-muted)') }}
          className="h-4 w-4 shrink-0 rounded-full border border-[var(--ov-border)] aria-pressed:border-[var(--ov-fg)] aria-pressed:ring-2 aria-pressed:ring-[var(--ov-fg)]/35"
        />
      ))}
      {onChangeFilled && (
        <>
          {divider}
          <Toggle
            label={t('notes.shape_filled')}
            testId="canvas-style-filled"
            active={Boolean(filled)}
            onClick={() => onChangeFilled(!filled)}
          >
            <rect x="2.5" y="3.5" width="11" height="9" rx="1.5" fill="currentColor" fillOpacity="0.45" />
          </Toggle>
        </>
      )}
      {edge && onChangeEdge && (
        <>
          {divider}
          {ARROWS.map(({ value, path }) => (
            <Toggle
              key={value}
              label={t(`notes.edge_arrows_${value}`)}
              testId={`canvas-edge-arrows-${value}`}
              active={(edge.arrows ?? 'end') === value}
              onClick={() => onChangeEdge({ arrows: value })}
            >
              <path d={path} />
            </Toggle>
          ))}
          {divider}
          <Toggle
            label={t('notes.edge_dashed')}
            testId="canvas-edge-dashed"
            active={Boolean(edge.dashed)}
            onClick={() => onChangeEdge({ dashed: !edge.dashed })}
          >
            <path d="M2 8h3M6.5 8h3M11 8h3" />
          </Toggle>
          <Toggle
            label={t('notes.edge_thick')}
            testId="canvas-edge-thick"
            active={Boolean(edge.thick)}
            onClick={() => onChangeEdge({ thick: !edge.thick })}
          >
            <path d="M2.5 8h11" strokeWidth="3.4" />
          </Toggle>
        </>
      )}
    </div>
  );
}
