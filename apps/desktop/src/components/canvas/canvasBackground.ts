import type { CanvasViewport } from '../../generated/core';
import type { PaperStyle } from './CanvasToolbar';
import type { SnapGuide } from './canvasTransform';

export interface CanvasBackgroundOptions {
  stageSize: { w: number; h: number };
  viewport: CanvasViewport;
  paperStyle: PaperStyle;
  spaceGuide: { y: number; dy: number } | null;
  guides: SnapGuide[];
  marquee: { x: number; y: number; w: number; h: number } | null;
}

/** Layer 1: viewport-sized <canvas> paper grid, insert-space guide, snap guides, and marquee box. */
export function paintCanvasBackground(
  canvas: HTMLCanvasElement,
  { stageSize, viewport, paperStyle, spaceGuide, guides, marquee }: CanvasBackgroundOptions,
): void {
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const width = Math.floor(stageSize.w * dpr);
  const height = Math.floor(stageSize.h * dpr);
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, stageSize.w, stageSize.h);

  const style = getComputedStyle(canvas);
  const gridColor = style.getPropertyValue('--ov-border').trim() || 'rgba(128,128,128,0.25)';
  if (paperStyle === 'dots') {
    const step = 24 * viewport.zoom;
    if (step >= 10) {
      ctx.fillStyle = gridColor;
      ctx.globalAlpha = 0.55;
      const offsetX = ((viewport.x % step) + step) % step;
      const offsetY = ((viewport.y % step) + step) % step;
      ctx.beginPath();
      for (let y = offsetY; y < stageSize.h; y += step) {
        for (let x = offsetX; x < stageSize.w; x += step) {
          ctx.moveTo(x + 0.9, y);
          ctx.arc(x, y, 0.9, 0, Math.PI * 2);
        }
      }
      ctx.fill();
      ctx.globalAlpha = 1;
    }
  } else if (paperStyle === 'lines') {
    const step = 28 * viewport.zoom;
    if (step >= 10) {
      ctx.strokeStyle = gridColor;
      ctx.globalAlpha = 0.4;
      ctx.lineWidth = 1;
      const offsetY = ((viewport.y % step) + step) % step;
      ctx.beginPath();
      for (let y = offsetY; y < stageSize.h; y += step) {
        ctx.moveTo(0, Math.round(y) + 0.5);
        ctx.lineTo(stageSize.w, Math.round(y) + 0.5);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  } else if (paperStyle === 'grid') {
    const step = 28 * viewport.zoom;
    if (step >= 10) {
      ctx.strokeStyle = gridColor;
      ctx.globalAlpha = 0.35;
      ctx.lineWidth = 1;
      const offsetX = ((viewport.x % step) + step) % step;
      const offsetY = ((viewport.y % step) + step) % step;
      ctx.beginPath();
      for (let x = offsetX; x < stageSize.w; x += step) {
        ctx.moveTo(Math.round(x) + 0.5, 0);
        ctx.lineTo(Math.round(x) + 0.5, stageSize.h);
      }
      for (let y = offsetY; y < stageSize.h; y += step) {
        ctx.moveTo(0, Math.round(y) + 0.5);
        ctx.lineTo(stageSize.w, Math.round(y) + 0.5);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  if (spaceGuide) {
    const sy = spaceGuide.y * viewport.zoom + viewport.y;
    const sh = spaceGuide.dy * viewport.zoom;
    if (Math.abs(sh) > 1) {
      ctx.fillStyle = 'rgba(59, 130, 246, 0.1)';
      ctx.fillRect(0, Math.min(sy, sy + sh), stageSize.w, Math.abs(sh));
    }
    ctx.strokeStyle = style.getPropertyValue('--ov-log-info').trim() || '#3b82f6';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(0, sy);
    ctx.lineTo(stageSize.w, sy);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  if (guides.length > 0) {
    const guideColor = style.getPropertyValue('--ov-log-info').trim() || '#3b82f6';
    ctx.strokeStyle = guideColor;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    for (const g of guides) {
      ctx.beginPath();
      if (g.axis === 'x') {
        const sx = g.pos * viewport.zoom + viewport.x;
        ctx.moveTo(sx, 0);
        ctx.lineTo(sx, stageSize.h);
      } else {
        const sy = g.pos * viewport.zoom + viewport.y;
        ctx.moveTo(0, sy);
        ctx.lineTo(stageSize.w, sy);
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  if (marquee) {
    const accent = style.getPropertyValue('--ov-log-info').trim() || '#3b82f6';
    ctx.fillStyle = 'rgba(59, 130, 246, 0.12)';
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1;
    ctx.fillRect(marquee.x, marquee.y, marquee.w, marquee.h);
    ctx.strokeRect(marquee.x, marquee.y, marquee.w, marquee.h);
  }
}
