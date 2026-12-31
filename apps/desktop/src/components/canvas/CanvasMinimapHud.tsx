import { useCallback, useEffect, useMemo, useRef, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { CanvasBlockDto, CanvasEdgeDto, CanvasViewport } from '../../generated/core';
import { ViewerZoomCapsule } from '../ViewerZoomCapsule';
import { isFrame } from './canvasFrames';
import { portPoint } from './canvasGeometry';

export interface CanvasMinimapHudProps {
  blocks: CanvasBlockDto[];
  edges?: readonly CanvasEdgeDto[];
  viewport: CanvasViewport;
  stageSize: { w: number; h: number };
  minimapOpen: boolean;
  stackedTools: boolean;
  onToggleMinimap: () => void;
  onPanToWorld: (wx: number, wy: number) => void;
  zoomWrapRef: RefObject<HTMLDivElement | null>;
  zoomMenuOpen: boolean;
  onToggleZoomMenu: () => void;
  onCloseZoomMenu: () => void;
  onZoomTo: (zoom: number) => void;
  onFitView: () => void;
  onFitSelection?: () => void;
}

const MAP_W = 160;
const MAP_H = 104;

function blockColor(type: string): string {
  switch (type) {
    case 'image':
      return '#60a5fa';
    case 'doc_ref':
      return '#f59e0b';
    case 'audio':
    case 'video':
      return '#a78bfa';
    case 'link':
      return '#34d399';
    case 'file':
      return '#94a3b8';
    case 'shape':
      return '#38bdf8';
    case 'table':
      return '#2dd4bf';
    case 'frame':
      return '#94a3b8';
    default:
      return '#64748b';
  }
}

export function CanvasMinimapHud({
  blocks,
  edges,
  viewport,
  stageSize,
  minimapOpen,
  stackedTools,
  onToggleMinimap,
  onPanToWorld,
  zoomWrapRef,
  zoomMenuOpen,
  onToggleZoomMenu,
  onCloseZoomMenu,
  onZoomTo,
  onFitView,
  onFitSelection,
}: CanvasMinimapHudProps) {
  const { t } = useTranslation('common');
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draggingRef = useRef(false);
  const dragBoundsRef = useRef<typeof bounds | null>(null);

  const bounds = useMemo(() => {
    const viewX = -viewport.x / viewport.zoom;
    const viewY = -viewport.y / viewport.zoom;
    const viewW = stageSize.w / viewport.zoom;
    const viewH = stageSize.h / viewport.zoom;

    let minX = viewX;
    let minY = viewY;
    let maxX = viewX + viewW;
    let maxY = viewY + viewH;

    for (const b of blocks) {
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w);
      maxY = Math.max(maxY, b.y + b.h);
    }

    const pad = 120;
    minX -= pad;
    minY -= pad;
    maxX += pad;
    maxY += pad;

    const worldW = Math.max(400, maxX - minX);
    const worldH = Math.max(260, maxY - minY);
    const scale = Math.min(MAP_W / worldW, MAP_H / worldH);
    const offsetX = (MAP_W - worldW * scale) / 2;
    const offsetY = (MAP_H - worldH * scale) / 2;

    return { minX, minY, scale, offsetX, offsetY, viewX, viewY, viewW, viewH };
  }, [blocks, stageSize.h, stageSize.w, viewport.x, viewport.y, viewport.zoom]);

  useEffect(() => {
    if (!minimapOpen) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      return;
    }
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    canvas.width = MAP_W * dpr;
    canvas.height = MAP_H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, MAP_W, MAP_H);

    if (edges && edges.length > 0) {
      const byId = new Map(blocks.map((b) => [b.id, b]));
      ctx.strokeStyle = '#94a3b8';
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 1;
      for (const ed of edges) {
        const from = byId.get(ed.from_block_id);
        const to = byId.get(ed.to_block_id);
        if (!from || !to) continue;
        const p1 = portPoint(from, ed.from_port);
        const p2 = portPoint(to, ed.to_port);
        ctx.beginPath();
        ctx.moveTo(
          bounds.offsetX + (p1.x - bounds.minX) * bounds.scale,
          bounds.offsetY + (p1.y - bounds.minY) * bounds.scale,
        );
        ctx.lineTo(
          bounds.offsetX + (p2.x - bounds.minX) * bounds.scale,
          bounds.offsetY + (p2.y - bounds.minY) * bounds.scale,
        );
        ctx.stroke();
      }
    }

    for (const b of blocks) {
      const mx = bounds.offsetX + (b.x - bounds.minX) * bounds.scale;
      const my = bounds.offsetY + (b.y - bounds.minY) * bounds.scale;
      const mw = Math.max(3, b.w * bounds.scale);
      const mh = Math.max(2.5, b.h * bounds.scale);
      if (isFrame(b)) {
        ctx.globalAlpha = 0.8;
        ctx.strokeStyle = blockColor(b.block_type);
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 2]);
        ctx.strokeRect(mx, my, mw, mh);
        ctx.setLineDash([]);
        continue;
      }
      ctx.fillStyle = blockColor(b.block_type);
      ctx.globalAlpha = 0.55;
      ctx.fillRect(mx, my, mw, mh);
    }

    ctx.globalAlpha = 1;
    const style = getComputedStyle(canvas);
    const accent = style.getPropertyValue('--ov-log-info').trim() || '#3b82f6';
    const vx = bounds.offsetX + (bounds.viewX - bounds.minX) * bounds.scale;
    const vy = bounds.offsetY + (bounds.viewY - bounds.minY) * bounds.scale;
    const vw = bounds.viewW * bounds.scale;
    const vh = bounds.viewH * bounds.scale;
    ctx.fillStyle = 'rgba(59, 130, 246, 0.12)';
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.5;
    ctx.fillRect(vx, vy, vw, vh);
    ctx.strokeRect(vx, vy, vw, vh);
  }, [blocks, bounds, edges, minimapOpen]);

  const panFromPointer = useCallback(
    (clientX: number, clientY: number) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const activeBounds = dragBoundsRef.current ?? bounds;
      const mx = ((clientX - rect.left) / rect.width) * MAP_W;
      const my = ((clientY - rect.top) / rect.height) * MAP_H;
      const wx = activeBounds.minX + (mx - activeBounds.offsetX) / activeBounds.scale;
      const wy = activeBounds.minY + (my - activeBounds.offsetY) / activeBounds.scale;
      onPanToWorld(wx, wy);
    },
    [bounds, onPanToWorld],
  );

  return (
    <div
      data-canvas-ui-overlay="true"
      onMouseDown={(ev) => ev.stopPropagation()}
      onDoubleClick={(ev) => ev.stopPropagation()}
      onWheel={(ev) => ev.stopPropagation()}
      style={{
        ['--canvas-menu-width' as string]: `${Math.max(0, stageSize.w - 72)}px`,
        ['--canvas-menu-height' as string]: `${Math.max(0, stageSize.h - 72)}px`,
      }}
      className="pointer-events-none absolute bottom-4 end-4 z-20 flex flex-col items-end gap-2"
    >
      {minimapOpen && (
        <div
          data-testid="canvas-minimap"
          className={`pointer-events-auto rounded-xl border border-[var(--ov-border)]/80 bg-[var(--ov-popover-bg)]/92 p-1.5 shadow-lg backdrop-blur-md ${stackedTools ? 'mb-16' : ''}`}
        >
          <canvas
            ref={canvasRef}
            style={{ width: MAP_W, height: MAP_H }}
            onPointerDown={(ev) => {
              draggingRef.current = true;
              dragBoundsRef.current = bounds;
              ev.currentTarget.setPointerCapture?.(ev.pointerId);
              panFromPointer(ev.clientX, ev.clientY);
            }}
            onPointerMove={(ev) => {
              if (!draggingRef.current) return;
              panFromPointer(ev.clientX, ev.clientY);
            }}
            onPointerUp={() => {
              draggingRef.current = false;
              dragBoundsRef.current = null;
            }}
            onPointerCancel={() => {
              draggingRef.current = false;
              dragBoundsRef.current = null;
            }}
            className="block cursor-pointer rounded-md"
          />
        </div>
      )}

      <div className="pointer-events-auto flex items-center gap-0.5 rounded-xl border border-[var(--ov-border)]/80 bg-[var(--ov-popover-bg)]/92 px-1 py-0.5 shadow-md backdrop-blur-md">
        <ViewerZoomCapsule
          wrapRef={zoomWrapRef}
          open={zoomMenuOpen}
          onToggle={onToggleZoomMenu}
          onClose={onCloseZoomMenu}
          zoomLabel={`${Math.round(viewport.zoom * 100)}%`}
          zoomInLabel={t('notes.zoom_in')}
          zoomOutLabel={t('notes.zoom_out')}
          zoomPresetsLabel={t('notes.zoom_reset')}
          onZoomIn={() => onZoomTo(viewport.zoom * 1.2)}
          onZoomOut={() => onZoomTo(viewport.zoom / 1.2)}
          triggerTestId="canvas-zoom-reset-btn"
          menuWidthClass="w-64 max-w-[var(--canvas-menu-width)] top-auto! bottom-full mb-1 max-h-[var(--canvas-menu-height)] overflow-y-auto"
          fitOptions={[
            {
              id: 'fit',
              label: t('notes.fit_view'),
              shortcut: 'Shift+1',
              onSelect: onFitView,
            },
            ...(onFitSelection ? [{
              id: 'selection',
              label: t('notes.zoom_to_selection'),
              testId: 'canvas-zoom-selection',
              shortcut: 'Shift+2',
              onSelect: onFitSelection,
            }] : []),
            {
              id: 'reset',
              label: t('notes.zoom_reset'),
              shortcut: 'Ctrl+0',
              onSelect: () => onZoomTo(1),
            },
          ]}
          presets={[0.5, 0.75, 1, 1.25, 1.5, 2].map((p) => ({
            key: p,
            label: `${Math.round(p * 100)}%`,
            active: Math.abs(viewport.zoom - p) < 0.01,
            onSelect: () => onZoomTo(p),
          }))}
        />
        <span className="mx-0.5 h-4 w-px bg-[var(--ov-border-subtle)]" aria-hidden="true" />
        <button
          type="button"
          data-testid="canvas-minimap-toggle"
          aria-label={t('notes.minimap_toggle')}
          title={t('notes.minimap_toggle')}
          aria-pressed={minimapOpen}
          onClick={onToggleMinimap}
          className={`ov-btn-ghost inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg px-0! ${
            minimapOpen ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''
          }`}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="2" y="3" width="12" height="10" rx="1.5" />
            <rect x="7.5" y="7" width="4.5" height="3.5" rx="0.6" />
          </svg>
        </button>
      </div>
    </div>
  );
}
