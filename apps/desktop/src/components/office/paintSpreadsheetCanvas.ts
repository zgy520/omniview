import type { SheetCellStyle, SheetMergeRange } from '../../types/engine';
import { recordViewerFirstContentPaint } from '../../utils/perfTrace';
import { colIndexToLetters, readCssVar, wrapCanvasTextLines } from './officeHelpers';
import type { NormalizedSelection } from './spreadsheetCache';

export interface PaintVisibleRow {
  row: number;
  y: number;
  h: number;
  frozen: boolean;
}

export interface PaintVisibleCol {
  col: number;
  x: number;
  w: number;
  frozen: boolean;
}

export interface PaintSpreadsheetGridParams {
  docId: number;
  canvas: HTMLCanvasElement;
  container: HTMLElement | null;
  viewportSize: { w: number; h: number };
  headerH: number;
  rowGutter: number;
  zoom: number;
  visCols: readonly PaintVisibleCol[];
  visRows: readonly PaintVisibleRow[];
  activeMergeList: readonly SheetMergeRange[];
  normSel: NormalizedSelection;
  selectedRow: number;
  selectedCol: number;
  freezeRows: number;
  freezeCols: number;
  activeHit: { row: number; col: number } | undefined;
  sheetMetaPresent: boolean;
  textWidthCache: Map<string, number>;
  physicalRow: (row: number) => number;
  getColWidth: (col: number) => number;
  getRowHeight: (row: number) => number;
  lookupCell: (row: number, col: number) => {
    text: string;
    cellType: number;
    style?: SheetCellStyle | null;
  };
}

/** Paints the frozen headers, row gutter, gridlines, merges, selections and cell text. */
export function paintSpreadsheetGrid({
  docId,
  canvas,
  container,
  viewportSize,
  headerH,
  rowGutter,
  zoom,
  visCols,
  visRows,
  activeMergeList,
  normSel,
  selectedRow,
  selectedCol,
  freezeRows,
  freezeCols,
  activeHit,
  sheetMetaPresent,
  textWidthCache,
  physicalRow,
  getColWidth,
  getRowHeight,
  lookupCell,
}: PaintSpreadsheetGridParams): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const w = Math.max(300, viewportSize.w);
  const h = Math.max(200, viewportSize.h);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const bg = readCssVar(container, '--ov-bg', '#ffffff');
  const surface = readCssVar(container, '--ov-surface', '#f4f5f7');
  const fg = readCssVar(container, '--ov-fg', '#111827');
  const muted = readCssVar(container, '--ov-muted', '#6b7280');
  const border = readCssVar(container, '--ov-border', '#e5e7eb');
  const accent = readCssVar(container, '--ov-accent', '#2563eb');

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // Column header strip
  ctx.fillStyle = surface;
  ctx.fillRect(0, 0, w, headerH);
  const headerFontPx = Math.max(8, Math.round(12 * zoom));
  ctx.font = `600 ${headerFontPx}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = muted;
  ctx.textAlign = 'center';
  for (const vc of visCols) {
    ctx.fillText(colIndexToLetters(vc.col), vc.x + vc.w / 2, headerH / 2);
  }

  // Row number gutter
  for (const vr of visRows) {
    ctx.fillStyle = surface;
    ctx.fillRect(0, vr.y, rowGutter, vr.h);
    ctx.fillStyle = muted;
    ctx.textAlign = 'center';
    ctx.fillText(String(physicalRow(vr.row) + 1), rowGutter / 2, vr.y + vr.h / 2);
  }

  // Batched gridlines
  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, headerH);
  ctx.lineTo(w, headerH);
  ctx.moveTo(rowGutter, 0);
  ctx.lineTo(rowGutter, h);
  for (const vc of visCols) {
    ctx.moveTo(vc.x + vc.w, 0);
    ctx.lineTo(vc.x + vc.w, h);
  }
  for (const vr of visRows) {
    ctx.moveTo(0, vr.y + vr.h);
    ctx.lineTo(w, vr.y + vr.h);
  }
  ctx.stroke();

  // Merge lookup bounded by visible cells, not merge count x cells.
  const mergeStartByCell = new Map<string, SheetMergeRange>();
  const mergeCoveredCells = new Set<string>();
  const visRowSet = new Set(visRows.map((r) => r.row));
  const visColSet = new Set(visCols.map((c) => c.col));
  for (const m of activeMergeList) {
    if (visRowSet.has(m.start_row) && visColSet.has(m.start_col)) {
      mergeStartByCell.set(`${m.start_row}:${m.start_col}`, m);
    }
    for (const vr of visRows) {
      if (vr.row < m.start_row || vr.row > m.end_row) continue;
      for (const vc of visCols) {
        if (vc.col < m.start_col || vc.col > m.end_col) continue;
        if (vr.row !== m.start_row || vc.col !== m.start_col) {
          mergeCoveredCells.add(`${vr.row}:${vc.col}`);
        }
      }
    }
  }

  const measureText = (font: string, txt: string): number => {
    const key = `${font}|${txt.length}|${txt.slice(0, 24)}`;
    const cached = textWidthCache.get(key);
    if (cached !== undefined) return cached;
    if (textWidthCache.size > 4000) textWidthCache.clear();
    const width = ctx.measureText(txt).width;
    textWidthCache.set(key, width);
    return width;
  };

  for (const vr of visRows) {
    for (const vc of visCols) {
      if (mergeCoveredCells.has(`${vr.row}:${vc.col}`)) {
        continue;
      }
      const merge = mergeStartByCell.get(`${vr.row}:${vc.col}`);

      let cellW = vc.w;
      let cellH = vr.h;
      if (merge) {
        cellW = 0;
        for (let mc = merge.start_col; mc <= merge.end_col && cellW <= viewportSize.w; mc += 1) {
          cellW += getColWidth(mc);
        }
        cellH = 0;
        for (let mr = merge.start_row; mr <= merge.end_row && cellH <= viewportSize.h; mr += 1) {
          cellH += getRowHeight(mr);
        }
      }

      const { text, cellType, style } = lookupCell(vr.row, vc.col);
      const bgColor = style?.bg_color ?? (vr.frozen ? surface : null);
      if (bgColor) {
        ctx.fillStyle = bgColor;
        ctx.fillRect(vc.x + 1, vr.y + 1, Math.max(0, cellW - 2), Math.max(0, cellH - 2));
      } else if (merge) {
        ctx.fillStyle = bg;
        ctx.fillRect(vc.x + 1, vr.y + 1, Math.max(0, cellW - 2), Math.max(0, cellH - 2));
      }

      const inSelection =
        vr.row >= normSel.r0 &&
        vr.row <= normSel.r1 &&
        vc.col >= normSel.c0 &&
        vc.col <= normSel.c1;
      if (inSelection) {
        ctx.fillStyle = 'rgba(37, 99, 235, 0.14)';
        ctx.fillRect(vc.x, vr.y, cellW, cellH);
      }
      if (activeHit && activeHit.row === physicalRow(vr.row) && activeHit.col === vc.col) {
        ctx.fillStyle = 'rgba(250, 204, 21, 0.35)';
        ctx.fillRect(vc.x, vr.y, cellW, cellH);
      }
      if (vr.row === selectedRow && vc.col === selectedCol) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2;
        ctx.strokeRect(vc.x + 1, vr.y + 1, Math.max(0, cellW - 2), Math.max(0, cellH - 2));
        ctx.lineWidth = 1;
      }

      if (style && style.border_mask > 0) {
        ctx.strokeStyle = muted;
        ctx.beginPath();
        if (style.border_mask & 1) {
          ctx.moveTo(vc.x, vr.y);
          ctx.lineTo(vc.x + cellW, vr.y);
        }
        if (style.border_mask & 2) {
          ctx.moveTo(vc.x + cellW, vr.y);
          ctx.lineTo(vc.x + cellW, vr.y + cellH);
        }
        if (style.border_mask & 4) {
          ctx.moveTo(vc.x, vr.y + cellH);
          ctx.lineTo(vc.x + cellW, vr.y + cellH);
        }
        if (style.border_mask & 8) {
          ctx.moveTo(vc.x, vr.y);
          ctx.lineTo(vc.x, vr.y + cellH);
        }
        ctx.stroke();
      }

      if (text) {
        const baseFontPx = style?.font_size ? Math.min(18, Math.max(10, style.font_size)) : 12;
        const fontPx = Math.max(8, Math.round(baseFontPx * zoom));
        const fontSpec = `${style?.italic ? 'italic ' : ''}${style?.bold ? '600 ' : ''}${fontPx}px system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif`;
        ctx.font = fontSpec;
        ctx.fillStyle = style?.color ?? fg;

        const align =
          style?.align ?? (cellType === 2 ? 'right' : cellType === 3 ? 'center' : 'left');
        const padX = Math.max(4, Math.round(8 * zoom));
        const availW = Math.max(0, cellW - padX * 2);
        ctx.textAlign = align === 'right' ? 'right' : align === 'center' ? 'center' : 'left';
        const textX =
          align === 'right'
            ? vc.x + cellW - padX
            : align === 'center'
              ? vc.x + cellW / 2
              : vc.x + padX;

        const shouldWrap = Boolean(style?.wrap) || text.includes('\n');
        if (shouldWrap && availW > 8) {
          const lineH = Math.max(10, Math.round(fontPx * 1.3));
          const maxLines = Math.max(1, Math.floor(Math.max(lineH, cellH - 4) / lineH));
          const wrappedLines = wrapCanvasTextLines(
            text,
            availW,
            (seg) => measureText(fontSpec, seg),
            maxLines,
          );
          ctx.save();
          ctx.beginPath();
          ctx.rect(vc.x + 3, vr.y + 1, Math.max(0, cellW - 6), Math.max(0, cellH - 2));
          ctx.clip();
          const blockH = wrappedLines.length * lineH;
          const startY =
            blockH < cellH - 4
              ? vr.y + (cellH - blockH) / 2 + lineH / 2
              : vr.y + 2 + lineH / 2;
          for (let li = 0; li < wrappedLines.length; li += 1) {
            ctx.fillText(wrappedLines[li], textX, startY + li * lineH);
          }
          ctx.restore();
        } else {
          const fits = measureText(fontSpec, text) <= availW;
          if (!fits) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(vc.x + 4, vr.y, Math.max(0, cellW - 8), cellH);
            ctx.clip();
          }
          ctx.fillText(text, textX, vr.y + cellH / 2);
          if (!fits) {
            ctx.restore();
          }
        }
      }
    }
  }

  // Frozen pane divider accent lines
  if (freezeRows > 0) {
    const divY = visRows.filter((r) => r.frozen).reduce((acc, r) => acc + r.h, headerH);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, divY);
    ctx.lineTo(w, divY);
    ctx.stroke();
  }
  if (freezeCols > 0) {
    const divX = visCols.filter((c) => c.frozen).reduce((acc, c) => acc + c.w, rowGutter);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(divX, 0);
    ctx.lineTo(divX, h);
    ctx.stroke();
  }
  if (sheetMetaPresent) {
    recordViewerFirstContentPaint(docId);
  }
}
