import { memo, useEffect, useId, useRef, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { CanvasBlockDto, CanvasEdgeDto } from '../../generated/core';
import { canvasColor, parseEdgeStyle, strokeWidthToPx, svgDashArray, type EdgeCurveKind } from './blockSchemas';
import { buildEdgePath, PORT_SIDES, portPoint, type PortSide } from './canvasGeometry';

export interface CanvasEdgePreview {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  fromPort: PortSide;
  toPort?: PortSide;
  curve?: EdgeCurveKind;
  target?: { block: CanvasBlockDto; port: PortSide };
  reconnectEdgeId?: string;
}

export type EdgeEnd = 'from' | 'to';

export interface CanvasEdgeLayerProps {
  pageId: string;
  edges: CanvasEdgeDto[];
  blockMap: Map<string, CanvasBlockDto>;
  selectedEdgeId: string | null;
  reconnectingEdgeId?: string | null;
  searchMatchEdgeIds?: ReadonlySet<string> | null;
  activeSearchEdgeId?: string | null;
  onSelectEdge: (edgeId: string) => void;
  onEditEdgeLabel?: (edgeId: string) => void;
}

interface EdgeProps {
  edge: CanvasEdgeDto;
  from: CanvasBlockDto;
  to: CanvasBlockDto;
  selected: boolean;
  reconnecting: boolean;
  searchMatch?: 'active' | 'match';
  arrowId: string;
  onSelect: (edgeId: string) => void;
  onEditLabel?: (edgeId: string) => void;
}

/** One connector. Moving a block only redraws those attached to it. */
const CanvasEdge = memo(function CanvasEdge({
  edge,
  from,
  to,
  selected,
  reconnecting,
  searchMatch,
  arrowId,
  onSelect,
  onEditLabel,
}: EdgeProps) {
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
    : searchMatch
      ? 'var(--ov-log-warn)'
      : canvasColor(style.color ?? 'default', 'var(--ov-muted)');
  const baseWidth = strokeWidthToPx(style.strokeWidth ?? 'thin', 'line');
  const width = baseWidth + (selected || searchMatch === 'active' ? 1 : 0);
  const dashArray = svgDashArray(style.strokeStyle ?? 'solid', width);
  return (
    <g
      data-edge-id={edge.id}
      data-edge-from={edge.from_block_id}
      data-edge-to={edge.to_block_id}
      opacity={reconnecting ? 0.25 : undefined}
      data-reconnecting={reconnecting ? 'true' : undefined}
      data-search-match={searchMatch}
    >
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
        onMouseDown={(ev) => {
          if (ev.button === 0) ev.stopPropagation();
        }}
        onClick={(ev) => {
          ev.stopPropagation();
          onSelect(edge.id);
        }}
        onDoubleClick={(ev) => {
          ev.stopPropagation();
          onEditLabel?.(edge.id);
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
        onMouseDown={(ev) => {
          if (ev.button === 0) ev.stopPropagation();
        }}
        onClick={(ev) => {
          ev.stopPropagation();
          onSelect(edge.id);
        }}
        onDoubleClick={(ev) => {
          ev.stopPropagation();
          onEditLabel?.(edge.id);
        }}
      />
      {edge.label && (
        <text
          x={midX}
          y={midY - 6}
          textAnchor="middle"
          fontSize="11"
          fill={searchMatch ? 'var(--ov-log-warn)' : 'var(--ov-fg)'}
          // An outline in the page color keeps the text legible where the line runs through it.
          stroke="var(--ov-bg)"
          strokeWidth="4"
          strokeLinejoin="round"
          paintOrder="stroke"
          style={{ pointerEvents: 'auto', cursor: 'pointer' }}
          onMouseDown={(ev) => {
            if (ev.button === 0) ev.stopPropagation();
          }}
          onClick={(ev) => {
            ev.stopPropagation();
            onSelect(edge.id);
          }}
          onDoubleClick={(ev) => {
            ev.stopPropagation();
            onEditLabel?.(edge.id);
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
  reconnectingEdgeId,
  searchMatchEdgeIds,
  activeSearchEdgeId,
  onSelectEdge,
  onEditEdgeLabel,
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
        const searchMatch = !searchMatchEdgeIds?.has(edge.id)
          ? undefined
          : activeSearchEdgeId === edge.id
            ? 'active'
            : 'match';
        return (
          <CanvasEdge
            key={edge.id}
            edge={edge}
            from={from}
            to={to}
            selected={selectedEdgeId === edge.id}
            reconnecting={reconnectingEdgeId === edge.id}
            searchMatch={searchMatch}
            arrowId={`ov-arrow-${scopeId}-${pageId}-${edge.id}`}
            onSelect={onSelectEdge}
            onEditLabel={onEditEdgeLabel}
          />
        );
      })}
    </svg>
  );
});

export interface CanvasEdgePreviewLayerProps {
  edgePreview: CanvasEdgePreview;
}

/** Top-level overlay SVG so dragged connector previews stay visible above all blocks. */
export function CanvasEdgePreviewLayer({ edgePreview }: CanvasEdgePreviewLayerProps) {
  const scopeId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  if (Math.hypot(edgePreview.x2 - edgePreview.x1, edgePreview.y2 - edgePreview.y1) < 4) return null;
  const previewArrowId = `ov-preview-arrow-${scopeId}`;
  const snapped = Boolean(edgePreview.target);
  const d = edgePreview.target
    ? buildEdgePath(
        { x: edgePreview.x1, y: edgePreview.y1 },
        { x: edgePreview.x2, y: edgePreview.y2 },
        edgePreview.curve ?? 'bezier',
        edgePreview.fromPort,
        edgePreview.toPort ?? 'left',
      ).d
    : `M ${edgePreview.x1} ${edgePreview.y1} L ${edgePreview.x2} ${edgePreview.y2}`;
  return (
    <svg
      width="1"
      height="1"
      style={{ overflow: 'visible', zIndex: 1_000_000 }}
      className="pointer-events-none absolute inset-0"
    >
      <g>
        <marker
          id={previewArrowId}
          markerUnits="userSpaceOnUse"
          markerWidth="14"
          markerHeight="10"
          viewBox="0 0 10 7"
          refX="9"
          refY="3.5"
          orient="auto"
        >
          <polygon points="0 0, 10 3.5, 0 7" fill="var(--ov-log-info)" />
        </marker>
        <path
          data-testid="canvas-edge-preview"
          data-snapped={snapped ? 'true' : 'false'}
          d={d}
          fill="none"
          stroke="var(--ov-log-info)"
          strokeWidth={snapped ? 2 : 1.5}
          strokeDasharray={snapped ? '6 3' : '5 4'}
          markerEnd={`url(#${previewArrowId})`}
        />
      </g>
    </svg>
  );
}

export interface CanvasEdgeInlineLabelEditorProps {
  edge: CanvasEdgeDto;
  blockMap: Map<string, CanvasBlockDto>;
  onChange: (label: string) => void;
  onClose: () => void;
}

/** Inline label editor positioned at the connector curve midpoint on double-click. */
export function CanvasEdgeInlineLabelEditor({
  edge,
  blockMap,
  onChange,
  onClose,
}: CanvasEdgeInlineLabelEditorProps) {
  const { t } = useTranslation('common');
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [edge.id]);
  const from = blockMap.get(edge.from_block_id);
  const to = blockMap.get(edge.to_block_id);
  if (!from || !to) return null;
  const style = parseEdgeStyle(edge.style_json);
  const { midX, midY } = buildEdgePath(
    portPoint(from, edge.from_port),
    portPoint(to, edge.to_port),
    style.curve ?? 'bezier',
    edge.from_port,
    edge.to_port,
  );
  return (
    <input
      ref={inputRef}
      type="text"
      data-testid="canvas-edge-inline-label-input"
      aria-label={t('notes.edge_label_placeholder')}
      placeholder={t('notes.edge_label_placeholder')}
      value={edge.label ?? ''}
      onChange={(ev) => onChange(ev.target.value)}
      onMouseDown={(ev) => ev.stopPropagation()}
      onClick={(ev) => ev.stopPropagation()}
      onDoubleClick={(ev) => ev.stopPropagation()}
      onBlur={onClose}
      onKeyDown={(ev) => {
        if (ev.nativeEvent.isComposing) return;
        if (ev.key === 'Enter' || ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          onClose();
        }
      }}
      style={{
        left: midX,
        top: midY,
        zIndex: 1_000_002,
        transform: 'translate(-50%, -50%) scale(var(--canvas-grip-scale, 1))',
      }}
      className="pointer-events-auto absolute h-6 w-36 rounded-full border border-[var(--ov-log-info)] bg-[var(--ov-popover-bg)] px-2.5 text-center text-[11px] text-[var(--ov-fg)] shadow-md outline-none"
    />
  );
}

export interface CanvasEdgeTargetOverlayProps {
  target: { block: CanvasBlockDto; port: PortSide };
}

/** Highlight ring and four circular anchors drawn over the approached target during connector drag. */
export function CanvasEdgeTargetOverlay({ target }: CanvasEdgeTargetOverlayProps) {
  const { block, port } = target;
  return (
    <>
      <div
        role="presentation"
        data-testid="canvas-edge-target-ring"
        data-target-block-id={block.id}
        style={{ left: block.x, top: block.y, width: block.w, height: block.h, zIndex: 1_000_000 }}
        className="pointer-events-none absolute rounded-xl border-2 border-[var(--ov-log-info)]/55"
      />
      {PORT_SIDES.map((side) => {
        const p = portPoint(block, side);
        const active = side === port;
        return (
          <div
            key={side}
            role="presentation"
            data-testid={`canvas-edge-target-port-${side}`}
            data-active={active ? 'true' : 'false'}
            style={{
              left: p.x,
              top: p.y,
              zIndex: 1_000_001,
              transform: 'translate(-50%, -50%) scale(var(--canvas-grip-scale, 1))',
            }}
            className={
              active
                ? 'pointer-events-none absolute h-4 w-4 rounded-full border-2 border-[var(--ov-bg)] bg-[var(--ov-log-info)] shadow-[0_0_0_4px_color-mix(in_srgb,var(--ov-log-info)_28%,transparent)]'
                : 'pointer-events-none absolute h-3.5 w-3.5 rounded-full border-2 border-[var(--ov-log-info)]/80 bg-[var(--ov-bg)] shadow-xs'
            }
          />
        );
      })}
    </>
  );
}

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
