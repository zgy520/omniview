import { useEffect, useState, type RefObject } from 'react';
import { measureTextSelection, readSourceSelection, type TextSelectionStats } from './utils/textSelectionStats';

/** Mounted only by the status item, so dragging never re-renders the line viewport. */
export function useTextSelectionStats(scroller: RefObject<HTMLDivElement | null>, filtered: boolean) {
  const [stats, setStats] = useState<TextSelectionStats | null>(null);
  useEffect(() => {
    const root = scroller.current;
    if (!root) return;
    const doc = root.ownerDocument;
    let frame: number | undefined;
    let work: ReturnType<typeof measureTextSelection> | undefined;
    let last: TextSelectionStats | null = null;

    function publish(next: TextSelectionStats | null) {
      if (last?.line === next?.line && last?.column === next?.column && last?.lines === next?.lines &&
          last?.characters === next?.characters && last?.partial === next?.partial) return;
      last = next;
      setStats(next);
    }

    // Selection ranges are live: removing a virtual row may move an endpoint to
    // its parent without a new pointer event. Watch mutations only while needed.
    const observer = new MutationObserver(schedule);
    const run = () => {
      frame = undefined;
      if (!work) {
        const selection = readSourceSelection(root);
        if (!selection) {
          observer.disconnect();
          publish(null);
          return;
        }
        observer.observe(root, {
          subtree: true, childList: true, characterData: true,
          attributeFilter: ['data-source-content', 'data-truncated', 'data-clipped-start', 'data-gap-after'],
        });
        work = measureTextSelection(root, selection, filtered);
      }
      const deadline = performance.now() + 2;
      do {
        const step = work.next();
        if (step.done) {
          work = undefined;
          publish(step.value);
          return;
        }
      } while (performance.now() < deadline);
      publish(null);
      frame = requestAnimationFrame(run);
    };

    function schedule() {
      work = undefined;
      frame ??= requestAnimationFrame(run);
    }
    doc.addEventListener('selectionchange', schedule);
    root.addEventListener('mouseup', schedule);
    return () => {
      doc.removeEventListener('selectionchange', schedule);
      root.removeEventListener('mouseup', schedule);
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [scroller, filtered]);
  return stats;
}
