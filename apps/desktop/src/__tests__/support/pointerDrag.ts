import { fireEvent } from '@testing-library/react';
import { expect } from 'vitest';

// jsdom has neither pointer capture nor hit testing. Keep events on the
// captured source while the hit point moves over a different element.
export function pointerDrag(source: Element, target: Element, end: 'up' | 'escape' | 'blur' | 'cancel' = 'up', ctrlKey = false) {
  const previous = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => target });
  const pointer = (type: string, x: number) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0,
      buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: 20, ctrlKey });
    Object.defineProperty(event, 'pointerId', { value: 3 });
    fireEvent(source, event);
  };
  try {
    pointer('pointerdown', 10);
    pointer('pointermove', 12);
    expect(target.closest('[data-drop-target]')).toBeNull();
    pointer('pointermove', 80);
    const hovered = target.closest('[data-drop-target]');
    if (end === 'escape') fireEvent.keyDown(source, { key: 'Escape' });
    if (end === 'blur') fireEvent(window, new Event('blur'));
    if (end === 'cancel') pointer('pointercancel', 80);
    pointer('pointerup', 80);
    expect(document.querySelector('[data-drop-target]')).toBeNull();
    return hovered;
  } finally {
    if (previous) Object.defineProperty(document, 'elementFromPoint', previous);
    else Reflect.deleteProperty(document, 'elementFromPoint');
  }
}
