import { memo, useId, type MouseEvent } from 'react';
import type { CanvasBlockDto, CanvasEdgeDto } from '../../generated/core';
import { canvasColor, parseEdgeStyle, strokeWidthToPx, svgDashArray } from './blockSchemas';
import { buildEdgePath, portPoint } from './canvasGeometry';

export interface CanvasEdgePreview {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export type EdgeEnd = 'from' | 'to';

export interface CanvasEdgeLayerProps {
  pageId: string;
  edges: CanvasEdgeDto[];
  blockMap: Map<string, CanvasBlockDto>;
  selectedEdgeId: string | null;
  edgePreview: CanvasEdgePreview | null;
  onSelectEdge: (edgeId: string) => void;
}

interface EdgeProps {
  edge: CanvasEdgeDto;
  from: CanvasBlockDto;
  to: CanvasBlockDto;
  selected: boolean;
  arrowId: string;
  onSelect: (edgeId: string) => void;
}

/** One connector. Moving a block only redraws those attached to it. */
const CanvasEdge = memo(function CanvasEdge({ edge, from, to, selected, arrowId, onSelect }: EdgeProps) {
  const p1 = portPoint(from, edge.from_port);
  const p2 = portPoint(to, edge.to_port);
  const style = parseEdgeStyle(edge.style_json);
  const { d, midX, midY } = buildEdgePath(
    p1,
    p2,
    style.curve ?? 'bezier',
    edge.from_port,
    edge.to_port,
  );
  const stroke = selected
    ? 'var(--ov-log-info)'
    : canvasColor(style.color ?? 'default', 'var(--ov-muted)');
  const baseWidth = strokeWidthToPx(style.strokeWidth ?? 'thin', 'line');
  const width = baseWidth + (selected ? 1 : 0);
  const dashArray = svgDashArray(style.strokeStyle ?? 'solid', width);
  return (
    <g data-edge-id={edge.id}>
      {style.arrows !== 'none' && (
        <marker
          id={arrowId}
          markerUnits="userSpaceOnUse"
          markerWidth={baseWidth >= 3.5 ? 18 : baseWidth >= 2.2 ? 16 : 14}
          markerHeight={baseWidth >= 3.5 ? 13 : baseWidth >= 2.2 ? 11.5 : 10}
          viewBox="0 0 10 7"
          refX="9"
          refY="3.5"
          orient="auto-start-reverse"
        >
          <polygon points="0 0, 10 3.5, 0 7" fill={stroke} />
        </marker>
      )}
      <path
        d={d}
        fill="none"
        stroke="transparent"
        strokeWidth={12}
        style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
        onClick={(ev) => {
          ev.stopPropagation();
          onSelect(edge.id);
        }}
      />
      <path
        data-testid="canvas-edge-path"
        d={d}
        fill="none"
        stroke={stroke}
        strokeWidth={width}
        strokeDasharray={dashArray}
        strokeLinecap={style.strokeStyle === 'dotted' ? 'round' : undefined}
        markerStart={style.arrows === 'both' ? `url(#${arrowId})` : undefined}
        markerEnd={style.arrows === 'none' ? undefined : `url(#${arrowId})`}
        style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
        onClick={(ev) => {
          ev.stopPropagation();
          onSelect(edge.id);
        }}
      />
      {edge.label && (
        <text
          x={midX}
          y={midY - 6}
          textAnchor="middle"
          fontSize="11"
          fill="var(--ov-fg)"
          // An outline in the page color keeps the text legible where the line runs through it.
          stroke="var(--ov-bg)"
          strokeWidth="4"
          strokeLinejoin="round"
          paintOrder="stroke"
          style={{ pointerEvents: 'auto', cursor: 'pointer' }}
          onClick={(ev) => {
            ev.stopPropagation();
            onSelect(edge.id);
          }}
        >
          {edge.label}
        </text>
      )}
    </g>
  );
});

export const CanvasEdgeLayer = memo(function CanvasEdgeLayer({
  pageId,
  edges,
  blockMap,
  selectedEdgeId,
  edgePreview,
  onSelectEdge,
}: CanvasEdgeLayerProps) {
  const scopeId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  return (
    <svg
      width="1"
      height="1"
      style={{ overflow: 'visible' }}
      className="pointer-events-none absolute inset-0"
    >
      {edges.map((edge) => {
        const from = blockMap.get(edge.from_block_id);
        const to = blockMap.get(edge.to_block_id);
        if (!from || !to) return null;
        return (
          <CanvasEdge
            key={edge.id}
            edge={edge}
            from={from}
            to={to}
            selected={selectedEdgeId === edge.id}
            arrowId={`ov-arrow-${scopeId}-${pageId}-${edge.id}`}
            onSelect={onSelectEdge}
          />
        );
      })}
      {edgePreview && (
        <line
          x1={edgePreview.x1}
          y1={edgePreview.y1}
          x2={edgePreview.x2}
          y2={edgePreview.y2}
          stroke="var(--ov-log-info)"
          strokeWidth="1.5"
          strokeDasharray="5 4"
        />
      )}
    </svg>
  );
});

export interface CanvasEdgeHandlesProps {
  edge: CanvasEdgeDto;
  blockMap: Map<string, CanvasBlockDto>;
  onStart: (ev: MouseEvent, end: EdgeEnd) => void;
}

/** Dots on both ends of the selected connector, above the blocks, to attach it elsewhere. */
export function CanvasEdgeHandles({ edge, blockMap, onStart }: CanvasEdgeHandlesProps) {
  const from = blockMap.get(edge.from_block_id);
  const to = blockMap.get(edge.to_block_id);
  if (!from || !to) return null;
  const ends: Array<[EdgeEnd, { x: number; y: number }]> = [
    ['from', portPoint(from, edge.from_port)],
    ['to', portPoint(to, edge.to_port)],
  ];
  return ends.map(([end, p]) => (
    <div
      key={end}
      role="presentation"
      data-testid={`canvas-edge-end-${end}`}
      onMouseDown={(ev) => onStart(ev, end)}
      style={{ left: p.x - 7, top: p.y - 7, zIndex: 1_000_000, transform: 'scale(var(--canvas-grip-scale, 1))' }}
      className="pointer-events-auto absolute h-3.5 w-3.5 cursor-crosshair rounded-full border-2 border-[var(--ov-log-info)] bg-[var(--ov-bg)]"
    />
  ));
}
