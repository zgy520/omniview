import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultManifest, initI18nWithManifest, loadDefaultDictionaries } from '../i18n';
import {
  DEFAULT_SNAPSHOT_SHORTCUT,
  DISMISS_PRIORITY,
  isEditableTargetElement,
  isZoomInShortcut,
  isZoomOutShortcut,
  isZoomResetShortcut,
  markForwardedEventOrigin,
  matchesShortcut,
  originalTargetOf,
  parseShortcut,
  registerDismissible,
  registerShellKeyHandlers,
  registerViewerKeyHandler,
} from '../utils/shortcut';

function keyEvent(init: Partial<KeyboardEventInit>) {
  return new KeyboardEvent('keydown', init);
}

describe('snapshot shortcut parsing and matching', () => {
  it('uses Alt+Shift+S as the default snapshot shortcut', () => {
    expect(DEFAULT_SNAPSHOT_SHORTCUT).toBe('Alt+Shift+S');
    expect(parseShortcut(DEFAULT_SNAPSHOT_SHORTCUT)).toEqual({
      ctrl: false,
      alt: true,
      shift: true,
      meta: false,
      key: 'S',
      code: 'KeyS',
    });
  });

  it('parses every form the desktop shell reports and rejects disabled or malformed input', () => {
    expect(parseShortcut('Ctrl+Alt+A')).toMatchObject({ ctrl: true, alt: true, key: 'A', code: 'KeyA' });
    expect(parseShortcut('ctrl + shift + 5')).toMatchObject({ ctrl: true, shift: true, key: '5', code: 'Digit5' });
    expect(parseShortcut('Win+Shift+S')).toMatchObject({ meta: true, shift: true, key: 'S' });
    expect(parseShortcut('F1')).toMatchObject({ ctrl: false, alt: false, key: 'F1', code: 'F1' });
    expect(parseShortcut('F12')).toMatchObject({ key: 'F12', code: 'F12' });
    expect(parseShortcut('PrintScreen')).toMatchObject({ key: 'PrintScreen', code: 'PrintScreen' });

    for (const raw of ['', 'off', 'Ctrl+Shift', 'Ctrl+A+B', 'F13', 'Ctrl+Space']) {
      expect(parseShortcut(raw)).toBeNull();
    }
  });

  it('matches the exact combination only', () => {
    const shortcut = parseShortcut('Alt+Shift+S')!;
    expect(matchesShortcut(keyEvent({ key: 'S', code: 'KeyS', altKey: true, shiftKey: true }), shortcut)).toBe(true);
    // Caps Lock flips the reported case.
    expect(matchesShortcut(keyEvent({ key: 's', code: 'KeyS', altKey: true, shiftKey: true }), shortcut)).toBe(true);

    expect(matchesShortcut(keyEvent({ key: 'S', code: 'KeyS', altKey: true }), shortcut)).toBe(false);
    expect(matchesShortcut(keyEvent({ key: 'S', code: 'KeyS', shiftKey: true }), shortcut)).toBe(false);
    expect(
      matchesShortcut(keyEvent({ key: 'S', code: 'KeyS', altKey: true, shiftKey: true, ctrlKey: true }), shortcut),
    ).toBe(false);
    expect(matchesShortcut(keyEvent({ key: 'A', code: 'KeyA', altKey: true, shiftKey: true }), shortcut)).toBe(false);

    const f1 = parseShortcut('F1')!;
    expect(matchesShortcut(keyEvent({ key: 'F1', code: 'F1' }), f1)).toBe(true);
    expect(matchesShortcut(keyEvent({ key: 'F1', code: 'F1', shiftKey: true }), f1)).toBe(false);
  });

  it('follows the layout letter, and the physical key once the character was replaced', () => {
    const shortcut = parseShortcut('Ctrl+Shift+A')!;
    const mods = { ctrlKey: true, shiftKey: true };
    // AZERTY: the key labelled A sits where QWERTY has Q, and is the one the system hotkey uses.
    expect(matchesShortcut(keyEvent({ key: 'A', code: 'KeyQ', ...mods }), shortcut)).toBe(true);
    expect(matchesShortcut(keyEvent({ key: 'Q', code: 'KeyA', ...mods }), shortcut)).toBe(false);
    // An input method or a Cyrillic layout reports no Latin letter at all.
    expect(matchesShortcut(keyEvent({ key: 'Process', code: 'KeyA', ...mods }), shortcut)).toBe(true);
    expect(matchesShortcut(keyEvent({ key: 'ф', code: 'KeyA', ...mods }), shortcut)).toBe(true);

    // Shift turns a digit into a symbol.
    const digit = parseShortcut('Ctrl+Shift+5')!;
    expect(matchesShortcut(keyEvent({ key: '%', code: 'Digit5', ...mods }), digit)).toBe(true);
    expect(matchesShortcut(keyEvent({ key: '^', code: 'Digit6', ...mods }), digit)).toBe(false);
  });

  it('renders the shortcut into the snapshot labels of every registered locale', async () => {
    const dictionaries = await loadDefaultDictionaries();
    for (const { code } of defaultManifest.locales) {
      const i18n = await initI18nWithManifest(defaultManifest, dictionaries, code);
      for (const key of ['snapshot.trigger_tooltip', 'palette.action_snapshot']) {
        const text = i18n.t(key, { shortcut: 'Ctrl+Alt+A' });
        expect(text, `${code} ${key}`).toContain('(Ctrl+Alt+A)');
        expect(text, `${code} ${key}`).not.toContain('Ctrl+Shift+A');
      }
    }
  });
});

describe('S1 shortcut dispatcher & dismiss stack', () => {
  const cleanups: Array<() => void> = [];

  function track(unreg: () => void): void {
    cleanups.push(unreg);
  }

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    document.body.innerHTML = '';
  });

  it('matches unified zoom in/out/reset keys across main keyboard, numpad, and Cmd', () => {
    expect(isZoomInShortcut(keyEvent({ key: '=', code: 'Equal', ctrlKey: true }))).toBe(true);
    expect(isZoomInShortcut(keyEvent({ key: '+', code: 'Equal', ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(isZoomInShortcut(keyEvent({ key: '+', code: 'NumpadAdd', ctrlKey: true }))).toBe(true);
    expect(isZoomInShortcut(keyEvent({ key: '=', code: 'Equal', metaKey: true }))).toBe(true);
    expect(isZoomInShortcut(keyEvent({ key: '=', code: 'Equal', ctrlKey: true, altKey: true }))).toBe(false);

    expect(isZoomOutShortcut(keyEvent({ key: '-', code: 'Minus', ctrlKey: true }))).toBe(true);
    expect(isZoomOutShortcut(keyEvent({ key: '-', code: 'NumpadSubtract', ctrlKey: true }))).toBe(true);
    expect(isZoomOutShortcut(keyEvent({ key: '-', code: 'Minus', metaKey: true }))).toBe(true);
    expect(isZoomOutShortcut(keyEvent({ key: '_', code: 'Minus', ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isZoomOutShortcut(keyEvent({ key: '-', code: 'Minus', ctrlKey: true, altKey: true }))).toBe(false);

    expect(isZoomResetShortcut(keyEvent({ key: '0', code: 'Digit0', ctrlKey: true }))).toBe(true);
    expect(isZoomResetShortcut(keyEvent({ key: '0', code: 'Numpad0', ctrlKey: true }))).toBe(true);
    expect(isZoomResetShortcut(keyEvent({ key: '0', code: 'Digit0', metaKey: true }))).toBe(true);
    expect(isZoomResetShortcut(keyEvent({ key: ')', code: 'Digit0', ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isZoomResetShortcut(keyEvent({ key: '0', code: 'Digit0', ctrlKey: true, altKey: true }))).toBe(false);
  });

  it('Layer 1: ignores IME composition events (isComposing or keyCode 229)', () => {
    const reserved = vi.fn(() => true);
    const viewer = vi.fn(() => true);
    const fallback = vi.fn(() => true);
    track(registerShellKeyHandlers({ reserved, fallback }));
    track(registerViewerKeyHandler(viewer));

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11', isComposing: true, cancelable: true, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', keyCode: 229, cancelable: true, bubbles: true }));

    expect(reserved).not.toHaveBeenCalled();
    expect(viewer).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
  });

  it('Layer 2: dismisses strictly one layer per Escape by priority and LIFO order', () => {
    const closed: string[] = [];
    let modeOpen = true;
    let barOpen = true;
    let popoverAOpen = true;
    let popoverBOpen = true;
    let contextOpen = true;
    let modalOpen = true;

    track(registerDismissible(DISMISS_PRIORITY.MODE, () => {
      if (!modeOpen) return false;
      modeOpen = false;
      closed.push('mode');
      return true;
    }));
    track(registerDismissible(DISMISS_PRIORITY.BAR, () => {
      if (!barOpen) return false;
      barOpen = false;
      closed.push('bar');
      return true;
    }));
    track(registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      if (!popoverAOpen) return false;
      popoverAOpen = false;
      closed.push('popoverA');
      return true;
    }));
    track(registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      if (!popoverBOpen) return false;
      popoverBOpen = false;
      closed.push('popoverB');
      return true;
    }));
    track(registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => {
      if (!contextOpen) return false;
      contextOpen = false;
      closed.push('contextMenu');
      return true;
    }));
    track(registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      if (!modalOpen) return false;
      modalOpen = false;
      closed.push('modal');
      return true;
    }));

    const pressEscape = () => {
      const evt = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
      window.dispatchEvent(evt);
      return evt.defaultPrevented;
    };

    expect(pressEscape()).toBe(true);
    expect(closed).toEqual(['modal']);

    expect(pressEscape()).toBe(true);
    expect(closed).toEqual(['modal', 'contextMenu']);

    expect(pressEscape()).toBe(true);
    expect(closed).toEqual(['modal', 'contextMenu', 'popoverB']);

    expect(pressEscape()).toBe(true);
    expect(closed).toEqual(['modal', 'contextMenu', 'popoverB', 'popoverA']);

    expect(pressEscape()).toBe(true);
    expect(closed).toEqual(['modal', 'contextMenu', 'popoverB', 'popoverA', 'bar']);

    expect(pressEscape()).toBe(true);
    expect(closed).toEqual(['modal', 'contextMenu', 'popoverB', 'popoverA', 'bar', 'mode']);
  });

  it('Layer 2b: modal/context-menu blocking shields shell reserved and viewer keys while reaching modal controls', () => {
    const reserved = vi.fn(() => true);
    const viewer = vi.fn(() => true);
    const modalBtn = document.createElement('button');
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.appendChild(modalBtn);
    document.body.appendChild(modal);

    const onModalBtnKey = vi.fn();
    modalBtn.addEventListener('keydown', onModalBtnKey);

    track(registerShellKeyHandlers({ reserved }));
    track(registerViewerKeyHandler(viewer));

    modalBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11', bubbles: true, cancelable: true }));
    modalBtn.dispatchEvent(new KeyboardEvent('keydown', { key: '+', ctrlKey: true, bubbles: true, cancelable: true }));

    expect(onModalBtnKey).toHaveBeenCalledTimes(2);
    expect(reserved).not.toHaveBeenCalled();
    expect(viewer).not.toHaveBeenCalled();
  });

  it('Layer 3: shell reserved keys override viewer handlers even when dispatched on window', () => {
    const order: string[] = [];
    track(
      registerShellKeyHandlers({
        reserved: (e, ctx) => {
          if (ctx.mod && e.key === '1') {
            order.push('shell-reserved');
            e.preventDefault();
            return true;
          }
          return false;
        },
        fallback: () => {
          order.push('shell-fallback');
          return true;
        },
      }),
    );
    track(
      registerViewerKeyHandler((e, ctx) => {
        if (ctx.mod && e.key === '1') {
          order.push('viewer');
          return true;
        }
        return false;
      }),
    );

    const evt = new KeyboardEvent('keydown', { key: '1', ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(evt);
    expect(order).toEqual(['shell-reserved']);
    expect(evt.defaultPrevented).toBe(true);
  });

  it('Layer 4: lets focused sub-widgets claim ArrowDown before viewer LIFO handlers and runs shell fallback last', () => {
    const calls: string[] = [];
    track(
      registerShellKeyHandlers({
        reserved: () => false,
        fallback: (e) => {
          if (e.key === 'F5') {
            calls.push('shell-fallback-F5');
            return true;
          }
          return false;
        },
      }),
    );
    track(
      registerViewerKeyHandler((e) => {
        if (e.key === 'ArrowDown') {
          calls.push('viewer-parent-ArrowDown');
          return true;
        }
        if (e.key === 'F5') {
          calls.push('viewer-F5');
          return true;
        }
        return false;
      }),
    );
    track(
      registerViewerKeyHandler((e) => {
        if (e.key === 'F6') {
          calls.push('viewer-child-F6');
          return true;
        }
        return false;
      }),
    );

    const subWidget = document.createElement('div');
    document.body.appendChild(subWidget);
    subWidget.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        calls.push('subwidget-ArrowDown');
        e.preventDefault();
        e.stopPropagation();
      }
    });

    subWidget.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true }));
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6', bubbles: true, cancelable: true }));

    expect(calls).toEqual(['subwidget-ArrowDown', 'viewer-F5', 'viewer-child-F6']);
  });

  it('Layer 4: blocks bare keys on editable targets & forwarded iframe inputs while allowing Ctrl+F / F3 / Escape', () => {
    const received: string[] = [];
    track(
      registerViewerKeyHandler((e, ctx) => {
        if (!ctx.isEditable && (e.key === 'r' || e.key === '+')) {
          received.push(`viewer:${e.key}`);
          return true;
        }
        if ((ctx.mod && e.key.toLowerCase() === 'f') || e.key === 'F3') {
          received.push(`allowed:${e.key}`);
          return true;
        }
        return false;
      }),
    );

    const input = document.createElement('input');
    document.body.appendChild(input);
    expect(isEditableTargetElement(input)).toBe(true);

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', bubbles: true, cancelable: true }));

    // Simulated cross-realm forwarded input element (EPUB iframe scenario)
    const fakeFrameInput = { tagName: 'textarea', isContentEditable: false } as unknown as EventTarget;
    expect(isEditableTargetElement(fakeFrameInput)).toBe(true);
    const forwardedEvt = new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true });
    markForwardedEventOrigin(forwardedEvt, fakeFrameInput);
    expect(originalTargetOf(forwardedEvt)).toBe(fakeFrameInput);
    document.dispatchEvent(forwardedEvt);

    expect(received).toEqual(['allowed:f', 'allowed:F3']);
  });
});
