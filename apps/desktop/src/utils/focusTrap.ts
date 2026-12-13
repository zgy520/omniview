import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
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
    if (!active || active === first || !container.contains(active)) {
      e.preventDefault();
      last.focus({ preventScroll: true });
    }
  } else if (!active || active === last || !container.contains(active)) {
    e.preventDefault();
    first.focus({ preventScroll: true });
  }
}
