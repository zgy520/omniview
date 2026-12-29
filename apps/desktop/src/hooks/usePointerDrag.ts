import { useCallback, useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';

type Drop = { target: HTMLElement; destination?: string; effect: 'move' | 'copy'; commit: () => void };
type HitTest = (hit: Element, event: PointerEvent) => Drop | null;

// WebView2's OS file handler takes over native HTML drags. Track one primary
// pointer instead, and hit-test the actual element under it even while captured.
export function usePointerDrag() {
  const cancel = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => cancel.current?.(), []);

  return useCallback((down: ReactPointerEvent<HTMLElement>, start: () => HitTest | null) => {
    if (down.button !== 0 || down.isPrimary === false || down.pointerType === 'touch') return;
    cancel.current?.();
    const { currentTarget: source, pointerId, clientX, clientY } = down;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    let hitTest: HitTest | null = null;
    let hovered: HTMLElement | undefined;
    let destination: string | undefined;
    const stop = () => {
      controller.abort();
      cancel.current = null;
      if (source.hasPointerCapture?.(pointerId)) source.releasePointerCapture(pointerId);
      hovered?.removeAttribute('data-drop-target');
      if (hitTest) {
        delete document.body.dataset.ovDrag;
        // A mouseup over the captured row also synthesizes a click. Don't let
        // that select/open the source or collapse a multi-selection.
        const swallow = (event: MouseEvent) => {
          if (!source.contains(event.target as Node)) return;
          event.preventDefault();
          event.stopImmediatePropagation();
        };
        window.addEventListener('click', swallow, true);
        setTimeout(() => window.removeEventListener('click', swallow, true), 0);
      }
    };
    cancel.current = stop;
    const locate = (event: PointerEvent) => {
      const hit = document.elementFromPoint(event.clientX, event.clientY);
      return hit && source.isConnected ? hitTest?.(hit, event) : null;
    };
    window.addEventListener('pointermove', event => {
      if (event.pointerId !== pointerId) return;
      if (!(event.buttons & 1) || !source.isConnected) return stop();
      if (!hitTest) {
        if (Math.hypot(event.clientX - clientX, event.clientY - clientY) < 6) return;
        hitTest = start();
        if (!hitTest) return stop();
        source.setPointerCapture?.(pointerId);
      }
      event.preventDefault();
      const drop = locate(event);
      destination = drop?.destination;
      if (hovered !== drop?.target) {
        hovered?.removeAttribute('data-drop-target');
        hovered = drop?.target;
        if (hovered) hovered.dataset.dropTarget = 'true';
      }
      const effect = drop?.effect ?? 'none';
      if (document.body.dataset.ovDrag !== effect) document.body.dataset.ovDrag = effect;
    }, options);
    window.addEventListener('pointerup', event => {
      if (event.pointerId !== pointerId) return;
      const drop = hitTest && event.button === 0 ? locate(event) : null;
      stop();
      // A refresh, popup or reflow must not redirect a write to another folder.
      if (drop && drop.target === hovered && drop.destination === destination) drop.commit();
    }, options);
    const lost = (event: PointerEvent) => { if (event.pointerId === pointerId) stop(); };
    window.addEventListener('pointercancel', lost, options);
    source.addEventListener('lostpointercapture', lost, options);
    window.addEventListener('blur', stop, { signal: controller.signal });
    window.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      if (hitTest) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      stop();
    }, options);
  }, []);
}
