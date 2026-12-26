import type { CanvasBlockDto, CanvasEdgeDto } from '../../generated/core';
import { parseEdgeStyle } from './blockSchemas';
import { buildEdgePath, portPoint } from './canvasGeometry';

export interface CanvasEdgePreview {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface CanvasEdgeLayerProps {
  pageId: string;
  edges: CanvasEdgeDto[];
  blockMap: Map<string, CanvasBlockDto>;
  selectedEdgeId: string | null;
  edgePreview: CanvasEdgePreview | null;
  onSelectEdge: (edgeId: string) => void;
}

export function CanvasEdgeLayer({
  pageId,
  edges,
  blockMap,
  selectedEdgeId,
  edgePreview,
  onSelectEdge,
}: CanvasEdgeLayerProps) {
  return (
    <svg
      width="1"
      height="1"
      style={{ overflow: 'visible' }}
      className="pointer-events-none absolute inset-0"
    >
      <defs>
        <marker
          id={`ov-arrow-${pageId}`}
          markerWidth="10"
          markerHeight="7"
          refX="9"
          refY="3.5"
          orient="auto"
        >
          <polygon points="0 0, 10 3.5, 0 7" fill="var(--ov-muted)" />
        </marker>
      </defs>
      {edges.map((edge) => {
        const from = blockMap.get(edge.from_block_id);
        const to = blockMap.get(edge.to_block_id);
        if (!from || !to) return null;
        const p1 = portPoint(from, edge.from_port);
        const p2 = portPoint(to, edge.to_port);
        const curve = parseEdgeStyle(edge.style_json).curve ?? 'bezier';
        const { d, midX, midY } = buildEdgePath(p1, p2, curve, edge.from_port, edge.to_port);
        const selected = selectedEdgeId === edge.id;
        return (
          <g key={edge.id} data-edge-id={edge.id}>
            <path
              d={d}
              fill="none"
              stroke="transparent"
              strokeWidth={12}
              style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
              onClick={(ev) => {
                ev.stopPropagation();
                onSelectEdge(edge.id);
              }}
            />
            <path
              data-testid="canvas-edge-path"
              d={d}
              fill="none"
              stroke={selected ? 'var(--ov-log-info)' : 'var(--ov-muted)'}
              strokeWidth={selected ? 2.5 : 1.5}
              markerEnd={`url(#ov-arrow-${pageId})`}
              style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
              onClick={(ev) => {
                ev.stopPropagation();
                onSelectEdge(edge.id);
              }}
            />
            {edge.label && (
              <text
                x={midX}
                y={midY - 6}
                textAnchor="middle"
                fontSize="11"
                fill="var(--ov-fg)"
              >
                {edge.label}
              </text>
            )}
          </g>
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
}
