import { useEffect, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { canvasColor, canvasTint, isLineShape, parseShapePayload, patchJson } from '../blockSchemas';

export interface ShapeBlockProps {
  blockId: string;
  payloadJson: string;
  width: number;
  height: number;
  editing: boolean;
  onChangePayload: (nextJson: string) => void;
  onExitEdit: () => void;
}

export function ShapeBlock({
  blockId,
  payloadJson,
  width,
  height,
  editing,
  onChangePayload,
  onExitEdit,
}: ShapeBlockProps) {
  const { t } = useTranslation('common');
  const scopeId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const shape = parseShapePayload(payloadJson);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    if (!editing) return;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [editing]);

  const stroke = canvasColor(shape.color, 'var(--ov-fg)');
  const common = {
    fill: shape.filled ? canvasTint(shape.color, 18) : 'transparent',
    stroke,
    strokeWidth: 1.75,
  };
  const line = isLineShape(shape.kind);
  const arrowId = `ov-shape-arrow-${scopeId}-${blockId}`;

  return (
    <div className="relative min-h-0 min-w-0 flex-1" data-shape-kind={shape.kind}>
      <svg
        aria-hidden="true"
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="pointer-events-none absolute inset-0 overflow-visible"
      >
        {shape.kind === 'rect' && (
          <rect x={1} y={1} width={Math.max(1, width - 2)} height={Math.max(1, height - 2)} rx={8} {...common} />
        )}
        {shape.kind === 'ellipse' && (
          <ellipse
            cx={width / 2}
            cy={height / 2}
            rx={Math.max(1, width / 2 - 1)}
            ry={Math.max(1, height / 2 - 1)}
            {...common}
          />
        )}
        {shape.kind === 'diamond' && (
          <polygon
            points={`${width / 2},1 ${width - 1},${height / 2} ${width / 2},${height - 1} 1,${height / 2}`}
            strokeLinejoin="round"
            {...common}
          />
        )}
        {line && (
          <>
            {shape.kind === 'arrow' && (
              <marker
                id={arrowId}
                markerUnits="userSpaceOnUse"
                markerWidth="14"
                markerHeight="10"
                viewBox="0 0 10 7"
                refX="9"
                refY="3.5"
                orient="auto"
              >
                <polygon points="0 0, 10 3.5, 0 7" fill={stroke} />
              </marker>
            )}
            <line
              x1={shape.from.x * width}
              y1={shape.from.y * height}
              x2={shape.to.x * width}
              y2={shape.to.y * height}
              stroke="transparent"
              strokeWidth={14}
              style={{ pointerEvents: 'stroke', cursor: 'move' }}
              data-shape-hit=""
            />
            <line
              data-shape-line=""
              x1={shape.from.x * width}
              y1={shape.from.y * height}
              x2={shape.to.x * width}
              y2={shape.to.y * height}
              stroke={stroke}
              strokeWidth={2}
              strokeLinecap="round"
              markerEnd={shape.kind === 'arrow' ? `url(#${arrowId})` : undefined}
            />
          </>
        )}
      </svg>
      {!line && (
        <div
          className={`absolute inset-0 flex items-center justify-center overflow-hidden text-sm ${
            shape.kind === 'rect' ? 'p-2' : 'px-[16%] py-[14%]'
          }`}
        >
          {editing ? (
            <textarea
              ref={inputRef}
              data-testid="canvas-shape-text-input"
              aria-label={t('notes.shape_text_placeholder')}
              placeholder={t('notes.shape_text_placeholder')}
              value={shape.text}
              rows={Math.min(8, shape.text.split('\n').length)}
              onMouseDown={(ev) => ev.stopPropagation()}
              onChange={(ev) => onChangePayload(patchJson(payloadJson, { text: ev.target.value }))}
              onBlur={onExitEdit}
              onKeyDown={(ev) => {
                if (ev.nativeEvent.isComposing || ev.key !== 'Escape') return;
                ev.preventDefault();
                ev.stopPropagation();
                onExitEdit();
              }}
              className="max-h-full w-full min-w-0 resize-none bg-transparent text-center text-[var(--ov-fg)] outline-none"
            />
          ) : (
            <span className="max-h-full min-w-0 text-center wrap-anywhere whitespace-pre-wrap text-[var(--ov-fg)]">
              {shape.text}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
