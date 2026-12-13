import { useEffect, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.getAttribute('aria-hidden') !== 'true',
  );
}

/**
 * Keeps Tab / Shift+Tab focus cycling inside an open modal dialog.
 */
export function trapModalFocusKeyDown(
  container: HTMLElement | null,
  e: KeyboardEvent | ReactKeyboardEvent,
): void {
  if (!container || e.key !== 'Tab') return;
  const items = getFocusableElements(container);
  if (items.length === 0) {
    e.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = container.ownerDocument.activeElement as HTMLElement | null;
  if (e.shiftKey) {
    if (!active || active === container || active === first || !container.contains(active)) {
      e.preventDefault();
      last.focus({ preventScroll: true });
    }
  } else if (!active || active === last || !container.contains(active)) {
    e.preventDefault();
    first.focus({ preventScroll: true });
  }
}

/**
 * Modal focus lifecycle: on open, remember the previously focused element and
 * move focus inside (the given element, else the first focusable, else the
 * dialog itself); while open, Tab cycles inside; on close, focus returns to
 * where it was. Used by the settings dialog, command palette and lightboxes.
 */
export function useModalFocusTrap(
  open: boolean,
  containerRef: RefObject<HTMLElement | null>,
  initialFocusRef?: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    if (!container) return;
    const previouslyFocused = container.ownerDocument.activeElement as HTMLElement | null;
    const initial =
      initialFocusRef?.current ?? getFocusableElements(container)[0] ?? container;
    initial.focus({ preventScroll: true });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Tab') trapModalFocusKeyDown(containerRef.current, e);
    };
    container.ownerDocument.addEventListener('keydown', onKeyDown, true);
    return () => {
      container.ownerDocument.removeEventListener('keydown', onKeyDown, true);
      if (
        previouslyFocused &&
        previouslyFocused !== container.ownerDocument.body &&
        container.ownerDocument.contains(previouslyFocused)
      ) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
    // The refs are stable; re-running on `open` alone is the lifecycle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
}

const MENU_ITEM_SELECTOR = '[role="menuitem"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])';

export function getMenuItems(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR));
}

export function focusFirstMenuItem(container: HTMLElement | null): void {
  if (!container) return;
  getMenuItems(container)[0]?.focus({ preventScroll: true });
}

/**
 * Arrow-key navigation for `role="menu"` popovers: Up/Down cycle through the
 * menu items, Home/End jump to the ends. Returns true when the key was handled.
 */
export function handleMenuKeyDown(
  container: HTMLElement | null,
  e: KeyboardEvent | ReactKeyboardEvent,
): boolean {
  if (!container) return false;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return false;
  const items = getMenuItems(container);
  if (items.length === 0) return false;
  const active = container.ownerDocument.activeElement as HTMLElement | null;
  const idx = active ? items.indexOf(active) : -1;
  let next: HTMLElement;
  if (e.key === 'Home') next = items[0];
  else if (e.key === 'End') next = items[items.length - 1];
  else if (e.key === 'ArrowDown') next = items[(idx + 1) % items.length];
  else next = items[(idx - 1 + items.length) % items.length];
  e.preventDefault();
  next.focus({ preventScroll: true });
  return true;
}
