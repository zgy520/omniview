import { useId, useLayoutEffect, useRef, type RefObject } from 'react';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';

export function useExplorerPlacement(open: boolean | string | undefined,
  triggerRef: RefObject<HTMLElement | null>, panelRef: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!open || !trigger || !panel) return;
    // The preview has its own toolbar stacking context. Anchor outside both toolbars.
    const position = () => {
      const rect = trigger.getBoundingClientRect();
      const edge = 8;
      const rtl = getComputedStyle(trigger).direction === 'rtl';
      const end = rtl ? window.innerWidth - rect.left : rect.right;
      const start = Math.max(edge, Math.min(end - panel.offsetWidth, window.innerWidth - panel.offsetWidth - edge));
      const below = window.innerHeight - rect.bottom - edge - 4;
      const above = rect.top - edge - 4;
      const up = below < panel.scrollHeight && above > below;
      panel.style.insetInlineStart = `${start}px`;
      panel.style.maxBlockSize = `${Math.max(0, up ? above : below)}px`;
      // A late collection row can resize the panel between layout and ResizeObserver.
      // Anchor its near edge so hit testing and the painted position stay in sync.
      panel.style.insetBlockStart = up ? 'auto' : `${rect.bottom + 4}px`;
      panel.style.insetBlockEnd = up ? `${window.innerHeight - rect.top + 4}px` : 'auto';
    };
    position();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(position);
    observer?.observe(panel);
    if (trigger.parentElement) observer?.observe(trigger.parentElement);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [open, triggerRef, panelRef]);
}

/** Toolbar panels live outside the clipping pane and belong to their own trigger. */
export function useExplorerPopover(open: boolean | string | undefined, close: () => void) {
  const closeRef = useRef(close);
  closeRef.current = close;
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useExplorerPlacement(open, triggerRef, panelRef);
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!open || !trigger || !panel) return;
    const initial = panel.querySelector<HTMLElement>('button[aria-pressed=true], [role=menuitem]');
    (initial ?? panel).focus({ preventScroll: true });
    const unregister = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      closeRef.current();
      trigger.focus({ preventScroll: true });
      return true;
    });
    return unregister;
  }, [open]);
  return { panelId, triggerRef, panelRef };
}
