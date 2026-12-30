import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  canvasColor,
  TEXT_COLOR_KEYS,
  type CornerStyle,
  type EdgeArrows,
  type EdgeStylePayload,
  type StrokeStyle,
  type StrokeWidthPreset,
  type TextBorderStyle,
  type TextColorValue,
} from './blockSchemas';

const ARROWS: ReadonlyArray<{ value: EdgeArrows; path: string }> = [
  { value: 'none', path: 'M2.5 8h11' },
  { value: 'end', path: 'M2.5 8h11M10.5 5l3 3-3 3' },
  { value: 'both', path: 'M2.5 8h11M10.5 5l3 3-3 3M5.5 5l-3 3 3 3' },
];

const WIDTH_OPTIONS: ReadonlyArray<{ value: StrokeWidthPreset; strokeWidth: number; edgeTestId: string }> = [
  { value: 'thin', strokeWidth: 1.5, edgeTestId: 'canvas-edge-width-thin' },
  { value: 'medium', strokeWidth: 2.6, edgeTestId: 'canvas-edge-width-medium' },
  { value: 'thick', strokeWidth: 4.0, edgeTestId: 'canvas-edge-thick' },
];

function strokeIcon(style: TextBorderStyle): ReactNode {
  if (style === 'none') {
    return (
      <>
        <rect x="3" y="3" width="10" height="10" rx="1.5" strokeOpacity="0.35" strokeDasharray="2 2" />
        <path d="M3 13 13 3" />
      </>
    );
  }
  if (style === 'dashed') return <path d="M2 8h3M6.5 8h3M11 8h3" />;
  if (style === 'dotted') return <path d="M2.5 8h.01M6.2 8h.01M9.8 8h.01M13.5 8h.01" strokeWidth="2.4" />;
  return <path d="M2.5 8h11" />;
}

export interface CanvasStyleBarProps {
  color: TextColorValue;
  onChangeColor: (color: TextColorValue) => void;
  /** Present when a connector is selected. */
  edge?: EdgeStylePayload;
  onChangeEdge?: (patch: Partial<EdgeStylePayload>) => void;
  /** Present when a closed shape or frame is selected. */
  filled?: boolean;
  onChangeFilled?: (filled: boolean) => void;
  /** Present when a frame, shape or non-editing text block is selected. */
  strokeStyle?: TextBorderStyle;
  allowNoBorder?: boolean;
  onChangeStrokeStyle?: (style: TextBorderStyle) => void;
  strokeWidth?: StrokeWidthPreset;
  onChangeStrokeWidth?: (width: StrokeWidthPreset) => void;
  cornerStyle?: CornerStyle;
  onChangeCornerStyle?: (corner: CornerStyle) => void;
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
  strokeStyle,
  allowNoBorder,
  onChangeStrokeStyle,
  strokeWidth,
  onChangeStrokeWidth,
  cornerStyle,
  onChangeCornerStyle,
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
      className="pointer-events-auto absolute top-[var(--canvas-tools-top)] left-1/2 z-20 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-1 overflow-x-auto rounded-xl border border-[var(--ov-border)]/80 bg-[var(--ov-popover-bg)]/95 px-2 py-1 shadow-lg backdrop-blur-md"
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
      {onChangeStrokeStyle && (
        <>
          {divider}
          {(allowNoBorder
            ? (['none', 'solid', 'dashed', 'dotted'] as const)
            : (['solid', 'dashed', 'dotted'] as const)
          ).map((value) => (
            <Toggle
              key={value}
              label={t(`notes.stroke_${value}`)}
              testId={`canvas-style-stroke-${value}`}
              active={(strokeStyle ?? (allowNoBorder ? 'none' : 'solid')) === value}
              onClick={() => onChangeStrokeStyle(value)}
            >
              {strokeIcon(value)}
            </Toggle>
          ))}
        </>
      )}
      {onChangeStrokeWidth && (
        <>
          {divider}
          {WIDTH_OPTIONS.map(({ value, strokeWidth: iconWidth }) => (
            <Toggle
              key={value}
              label={t(`notes.stroke_${value}`)}
              testId={`canvas-style-width-${value}`}
              active={(strokeWidth ?? 'thin') === value}
              onClick={() => onChangeStrokeWidth(value)}
            >
              <path d="M2.5 8h11" strokeWidth={iconWidth} />
            </Toggle>
          ))}
        </>
      )}
      {onChangeCornerStyle && (
        <>
          {divider}
          <Toggle
            label={t('notes.corner_rounded')}
            testId="canvas-style-corner-rounded"
            active={(cornerStyle ?? 'rounded') === 'rounded'}
            onClick={() => onChangeCornerStyle('rounded')}
          >
            <path d="M3 12V7.5A4.5 4.5 0 0 1 7.5 3H13" />
          </Toggle>
          <Toggle
            label={t('notes.corner_sharp')}
            testId="canvas-style-corner-sharp"
            active={cornerStyle === 'sharp'}
            onClick={() => onChangeCornerStyle('sharp')}
          >
            <path d="M3 12V3H13" />
          </Toggle>
        </>
      )}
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
          {(['solid', 'dashed', 'dotted'] as const).map((value: StrokeStyle) => {
            const current = edge.strokeStyle ?? (edge.dashed ? 'dashed' : 'solid');
            const handleClick = () => {
              if (value === 'dashed') {
                const nextDashed = current !== 'dashed';
                onChangeEdge({
                  strokeStyle: nextDashed ? 'dashed' : 'solid',
                  dashed: nextDashed,
                });
              } else {
                onChangeEdge({ strokeStyle: value, dashed: false });
              }
            };
            return (
              <Toggle
                key={value}
                label={value === 'dashed' ? t('notes.edge_dashed') : t(`notes.stroke_${value}`)}
                testId={`canvas-edge-${value}`}
                active={current === value}
                onClick={handleClick}
              >
                {strokeIcon(value)}
              </Toggle>
            );
          })}
          {divider}
          {WIDTH_OPTIONS.map(({ value, strokeWidth: iconWidth, edgeTestId }) => {
            const current = edge.strokeWidth ?? (edge.thick ? 'thick' : 'thin');
            return (
              <Toggle
                key={value}
                label={value === 'thick' ? t('notes.edge_thick') : t(`notes.stroke_${value}`)}
                testId={edgeTestId}
                active={current === value}
                onClick={() => onChangeEdge({ strokeWidth: value, thick: value === 'thick' })}
              >
                <path d="M2.5 8h11" strokeWidth={iconWidth} />
              </Toggle>
            );
          })}
        </>
      )}
    </div>
  );
}
