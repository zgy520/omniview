import { useEffect, type RefObject } from 'react';

/**
 * Ctrl+wheel font zoom on a scroll viewport, shared by the Markdown preview and the
 * chunked reader. Handled here (including at the size limits) before WebView2 can
 * zoom the shell; `deps` re-attaches the listener when the viewport element is
 * replaced (preview/chunked toggle, document switch).
 */
export function useCtrlWheelZoom(
  viewportRef: RefObject<HTMLElement | null>,
  onAdjustFontSize: ((step: -1 | 1) => void) | undefined,
  deps: readonly unknown[],
): void {
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !onAdjustFontSize) return;
    let pixels = 0;
    let lastTime = 0;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || event.shiftKey || event.altKey || event.metaKey ||
          Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
        pixels = 0;
        return;
      }
      event.preventDefault();
      if (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL) {
        // Smooth wheels may send a burst of tiny deltas for a single notch.
        if (pixels * event.deltaY < 0 || event.timeStamp - lastTime > 250) pixels = 0;
        pixels += event.deltaY;
        lastTime = event.timeStamp;
        if (Math.abs(pixels) < 24) return;
      }
      pixels = 0;
      onAdjustFontSize(event.deltaY < 0 ? 1 : -1);
    };
    viewport.addEventListener('wheel', onWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}
