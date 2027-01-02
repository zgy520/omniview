import type { MouseEvent } from 'react';
import type { ResizeHandle } from './canvasTransform';

const HANDLE_CLASS: Record<ResizeHandle, string> = {
  n: 'inset-x-3 -top-1.5 h-2 cursor-ns-resize',
  s: 'inset-x-3 -bottom-1.5 h-2 cursor-ns-resize',
  e: 'inset-y-3 -right-1.5 w-2 cursor-ew-resize',
  w: 'inset-y-3 -left-1.5 w-2 cursor-ew-resize',
  ne: '-right-1.5 -top-1.5 h-3 w-3 cursor-nesw-resize',
  sw: '-left-1.5 -bottom-1.5 h-3 w-3 cursor-nesw-resize',
  nw: '-left-1.5 -top-1.5 h-3 w-3 cursor-nwse-resize',
  se: '-right-1.5 -bottom-1.5 h-3 w-3 cursor-nwse-resize',
};

export interface CanvasResizeHandlesProps {
  handles: readonly ResizeHandle[];
  onStart: (ev: MouseEvent, handle: ResizeHandle) => void;
}

/** Invisible grips along the border of a selected block. The cursor shows what they do. */
export function CanvasResizeHandles({ handles, onStart }: CanvasResizeHandlesProps) {
  const loneWest = !handles.includes('nw') && !handles.includes('sw');
  const loneEast = !handles.includes('ne') && !handles.includes('se');
  return handles.map((handle) => {
    // On single-line text blocks without corner handles, span the full vertical
    // edge so the grip clears the centered 16px connector port dot.
    const posClass =
      handle === 'w' && loneWest
        ? 'inset-y-0.5 -left-1.5 w-2 cursor-ew-resize'
        : handle === 'e' && loneEast
          ? 'inset-y-0.5 -right-1.5 w-2 cursor-ew-resize'
          : HANDLE_CLASS[handle];
    return (
      <div
        key={handle}
        role="presentation"
        data-testid={`canvas-resize-${handle}`}
        style={{
          scale: handle === 'n' || handle === 's'
            ? '1 var(--canvas-grip-scale, 1)'
            : handle === 'e' || handle === 'w'
              ? 'var(--canvas-grip-scale, 1) 1'
              : 'var(--canvas-grip-scale, 1)',
        }}
        onMouseDown={(ev) => onStart(ev, handle)}
        className={`pointer-events-auto absolute ${posClass}`}
      />
    );
  });
}
