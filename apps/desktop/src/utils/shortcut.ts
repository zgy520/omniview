import { matchesActionShortcut } from './customShortcuts';
import { focusedView, useAppStore } from '../store/appStore';
import { isPreviewBodyFocused, isPreviewDocId } from '../viewers/ViewerHostModeContext';

/** Default snapshot shortcut; the desktop shell holds the same value as its hotkey default. */
export const DEFAULT_SNAPSHOT_SHORTCUT = 'Alt+Shift+S';

export interface ParsedShortcut {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  /** The trigger as `KeyboardEvent.key` reports it: `S`, `5`, `F1`, `PrintScreen`. */
  key: string;
  /** The trigger as `KeyboardEvent.code` reports it: `KeyS`, `Digit5`, `F1`, `PrintScreen`. */
  code: string;
}

type ShortcutKeyEvent = Pick<
  KeyboardEvent,
  'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey' | 'key' | 'code'
>;

/**
 * Parses a shortcut in the form the desktop shell reports it, such as `Alt+Shift+S`, `Ctrl+Alt+A`
 * or `F1`. Returns `null` for a disabled (`off`, empty) or unrecognized shortcut.
 */
export function parseShortcut(raw: string): ParsedShortcut | null {
  const parsed: ParsedShortcut = {
    ctrl: false,
    alt: false,
    shift: false,
    meta: false,
    key: '',
    code: '',
  };
  for (const part of raw.split('+')) {
    const token = part.trim().toLowerCase();
    if (token === 'ctrl') parsed.ctrl = true;
    else if (token === 'alt') parsed.alt = true;
    else if (token === 'shift') parsed.shift = true;
    else if (token === 'win') parsed.meta = true;
    else if (parsed.key !== '') return null;
    else if (/^[a-z]$/.test(token)) {
      parsed.key = token.toUpperCase();
      parsed.code = `Key${parsed.key}`;
    } else if (/^[0-9]$/.test(token)) {
      parsed.key = token;
      parsed.code = `Digit${token}`;
    } else if (/^f([1-9]|1[0-2])$/.test(token)) {
      parsed.key = token.toUpperCase();
      parsed.code = parsed.key;
    } else if (token === 'printscreen') {
      parsed.key = 'PrintScreen';
      parsed.code = 'PrintScreen';
    } else {
      return null;
    }
  }
  return parsed.key === '' ? null : parsed;
}

/** Whether a key event is exactly this shortcut: same trigger key, same modifiers, no extras. */
export function matchesShortcut(event: ShortcutKeyEvent, shortcut: ParsedShortcut): boolean {
  if (
    event.ctrlKey !== shortcut.ctrl ||
    event.altKey !== shortcut.alt ||
    event.shiftKey !== shortcut.shift ||
    event.metaKey !== shortcut.meta
  ) {
    return false;
  }
  const { key } = event;
  // A plain letter or digit names the key in the active layout, as the system-wide hotkey does.
  if (/^[a-z0-9]$/i.test(key)) return key.toUpperCase() === shortcut.key;
  if (key === shortcut.key) return true;
  // Shift, an input method or a non-Latin layout replaced the character (`%`, `Process`, `ы`):
  // fall back to the physical key.
  return event.code === shortcut.code;
}

// ---------------------------------------------------------------------------
// Forwarded event origin tracking (cross-realm safe, e.g. EPUB sandbox iframe)
// ---------------------------------------------------------------------------

const forwardedOrigins = new WeakMap<Event, EventTarget | null>();

/** Records the original event target when re-dispatching a frame event onto the parent document. */
export function markForwardedEventOrigin(event: Event, origin: EventTarget | null): void {
  forwardedOrigins.set(event, origin);
}

/**
 * The target an event really had: for events forwarded out of a book frame (dispatched on the
 * parent document), the element inside the frame; otherwise `event.target`.
 */
export function originalTargetOf(event: Event): EventTarget | null {
  return forwardedOrigins.has(event) ? (forwardedOrigins.get(event) ?? null) : event.target;
}

/** Cross-realm safe check for form fields and content-editable elements. */
export function isEditableTargetElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    Boolean(el.isContentEditable)
  );
}

// ---------------------------------------------------------------------------
// Unified zoom shortcut helpers (main keyboard =/+, numpad, macOS Cmd)
// ---------------------------------------------------------------------------

export function isZoomInShortcut(e: KeyboardEvent): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
  return e.key === '+' || e.key === '=' || e.code === 'Equal' || e.code === 'NumpadAdd';
}

export function isZoomOutShortcut(e: KeyboardEvent): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return false;
  return e.key === '-' || e.code === 'Minus' || e.code === 'NumpadSubtract';
}

export function isZoomResetShortcut(e: KeyboardEvent): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return false;
  return e.key === '0' || e.code === 'Digit0' || e.code === 'Numpad0';
}

// ---------------------------------------------------------------------------
// 4-Layer Capture-Phase Dispatcher & 5-Layer Escape Dismiss Stack
// ---------------------------------------------------------------------------

export const DISMISS_PRIORITY = {
  MODAL: 100,
  CONTEXT_MENU: 80,
  POPOVER: 60,
  BAR: 40,
  MODE: 20,
} as const;

export type DismissPriority = (typeof DISMISS_PRIORITY)[keyof typeof DISMISS_PRIORITY];

export interface ShortcutDispatchContext {
  readonly mod: boolean;
  readonly originTarget: EventTarget | null;
  readonly isEditable: boolean;
}

export function isPropertiesShortcut(e: KeyboardEvent, ctx: ShortcutDispatchContext): boolean {
  return !ctx.isEditable && !e.repeat &&
    matchesActionShortcut(e, 'properties', useAppStore.getState().shortcutOverrides);
}

export type KeyHandler = (e: KeyboardEvent, ctx: ShortcutDispatchContext) => boolean;

export interface ShellKeyHandlers {
  reserved: KeyHandler;
  fallback?: KeyHandler;
}

interface DismissibleEntry {
  seq: number;
  priority: DismissPriority;
  dismiss: () => boolean;
}

interface ViewerHandlerEntry {
  seq: number;
  handler: KeyHandler;
}

interface ModeHandlerEntry {
  seq: number;
  mode: string;
  viewId: string;
  handler: KeyHandler;
}

let nextSeq = 1;
let shellRegistration: ShellKeyHandlers | null = null;
const viewerHandlers: ViewerHandlerEntry[] = [];
const modeHandlers: ModeHandlerEntry[] = [];
let activeMode: { mode: string; viewId: string } | null = null;
const dismissibles: DismissibleEntry[] = [];
const handledInCapture = new WeakSet<Event>();
let listenersAttached = false;

function hasAnyRegistration(): boolean {
  return shellRegistration !== null || viewerHandlers.length > 0 || modeHandlers.length > 0 || dismissibles.length > 0;
}

function hasOpenAriaModal(): boolean {
  return (
    typeof document !== 'undefined' &&
    Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'))
  );
}

function hasBlockingDismissible(): boolean {
  return dismissibles.some((entry) => entry.priority >= DISMISS_PRIORITY.CONTEXT_MENU);
}

function isFunctionOrEscapeKey(e: KeyboardEvent): boolean {
  return e.key === 'Escape' || /^F([1-9]|1[0-2])$/.test(e.key);
}

function buildDispatchContext(e: KeyboardEvent): ShortcutDispatchContext {
  const originTarget = originalTargetOf(e);
  return {
    mod: e.ctrlKey || e.metaKey,
    originTarget,
    isEditable: isEditableTargetElement(originTarget),
  };
}

function dispatchKeyDownCapture(e: KeyboardEvent): void {
  // Layer 1: IME composition guard
  if (e.isComposing || e.keyCode === 229) {
    handledInCapture.add(e);
    return;
  }

  // Layer 2: Strict single-layer Escape dismiss stack
  if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    const ordered = [...dismissibles].sort((a, b) => b.priority - a.priority || b.seq - a.seq);
    for (const entry of ordered) {
      if (entry.dismiss()) {
        e.preventDefault();
        e.stopPropagation();
        handledInCapture.add(e);
        return;
      }
    }
  }

  // Layer 2b: Modal/context-menu blocking guard (let keys still reach controls inside the modal)
  if (hasBlockingDismissible() || hasOpenAriaModal()) {
    handledInCapture.add(e);
    return;
  }

  // Layer 3: Shell reserved keys whitelist (never hijackable by viewers)
  const ctx = buildDispatchContext(e);
  if (shellRegistration?.reserved(e, ctx)) {
    e.stopPropagation();
    handledInCapture.add(e);
    return;
  }
}

function dispatchKeyDownBubble(e: KeyboardEvent): void {
  if (handledInCapture.has(e) || e.defaultPrevented) {
    return;
  }
  if (hasBlockingDismissible() || hasOpenAriaModal()) {
    return;
  }

  const ctx = buildDispatchContext(e);

  // Layer 4: Editable guard (let plain typing reach inputs) + LIFO viewer handlers + shell fallback
  if (ctx.isEditable && !ctx.mod && !e.altKey && !isFunctionOrEscapeKey(e)) {
    return;
  }

  // Mode dimension (EXP-02, ADR-011 `mode:explorer`): only the active mode's
  // handler for the active view may consume, ahead of viewer LIFO. Bare
  // characters reach it only outside editable targets (guard above) and
  // outside IME composition (capture layer).
  if (activeMode) {
    for (let i = modeHandlers.length - 1; i >= 0; i -= 1) {
      const entry = modeHandlers[i];
      if (entry.mode !== activeMode.mode || entry.viewId !== activeMode.viewId) continue;
      if (entry.handler(e, ctx)) {
        // A handled mode key replaces the browser action (scroll, select all, reload).
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }
  }

  for (let i = viewerHandlers.length - 1; i >= 0; i -= 1) {
    if (viewerHandlers[i].handler(e, ctx)) {
      e.stopPropagation();
      return;
    }
  }

  if (shellRegistration?.fallback?.(e, ctx)) {
    e.stopPropagation();
  }
}

function syncDispatcherListeners(): void {
  if (typeof window === 'undefined') return;
  const needed = hasAnyRegistration();
  if (needed && !listenersAttached) {
    window.addEventListener('keydown', dispatchKeyDownCapture, true);
    window.addEventListener('keydown', dispatchKeyDownBubble, false);
    listenersAttached = true;
  } else if (!needed && listenersAttached) {
    window.removeEventListener('keydown', dispatchKeyDownCapture, true);
    window.removeEventListener('keydown', dispatchKeyDownBubble, false);
    listenersAttached = false;
  }
}

/** Registers the desktop shell's reserved & fallback key handlers. */
export function registerShellKeyHandlers(handlers: ShellKeyHandlers): () => void {
  shellRegistration = handlers;
  syncDispatcherListeners();
  return () => {
    if (shellRegistration === handlers) {
      shellRegistration = null;
      syncDispatcherListeners();
    }
  };
}

// Sections within a viewer retain their LIFO order. Only the focused
// document may consume a viewer command when two panes are mounted.
export function registerDocumentKeyHandler(docId: number | undefined, handler: KeyHandler): () => void {
  return registerViewerKeyHandler((event, ctx) => {
    // Preview viewers only consume keys while their body has focus;
    // they never register document-level global shortcuts (EXP-08a).
    if (docId !== undefined && isPreviewDocId(docId)) {
      return isPreviewBodyFocused(docId) && handler(event, ctx);
    }
    const state = useAppStore.getState();
    if (docId !== undefined && (state.secondaryDocId !== null || state.secondaryDirectoryViewId)) {
      const focused = focusedView(state);
      if (focused?.kind !== 'document' || docId !== focused.docId) return false;
    }
    return handler(event, ctx);
  });
}

/**
 * Registers a focused viewer (or active sub-view) key handler on the bubble-phase dispatcher.
 * Multiple active handlers (e.g. parent viewer + child pane) are queried LIFO after Layer 1-3 capture.
 */
export function registerViewerKeyHandler(handler: KeyHandler): () => void {
  const entry: ViewerHandlerEntry = { seq: nextSeq++, handler };
  viewerHandlers.push(entry);
  syncDispatcherListeners();
  return () => {
    const idx = viewerHandlers.indexOf(entry);
    if (idx >= 0) {
      viewerHandlers.splice(idx, 1);
      syncDispatcherListeners();
    }
  };
}

/**
 * Registers an Escape-dismissible layer without touching React state.
 * Higher `priority` closes first; within the same priority, most-recently-mounted closes first.
 */
export function registerDismissible(
  priority: DismissPriority,
  dismiss: () => boolean,
): () => void {
  const entry: DismissibleEntry = { seq: nextSeq++, priority, dismiss };
  dismissibles.push(entry);
  syncDispatcherListeners();
  return () => {
    const idx = dismissibles.indexOf(entry);
    if (idx >= 0) {
      dismissibles.splice(idx, 1);
      syncDispatcherListeners();
    }
  };
}

/** Marks the active keyboard mode (e.g. `mode:explorer` + directory viewId), or clears it. */
export function setActiveKeyMode(mode: string | null, viewId?: string): void {
  activeMode = mode && viewId ? { mode, viewId } : null;
}

export function getActiveKeyMode(): { mode: string; viewId: string } | null {
  return activeMode;
}

/** Registers a mode-scoped key handler; consumed only while that mode+view is active. */
export function registerModeKeyHandler(
  mode: string,
  viewId: string,
  handler: KeyHandler,
): () => void {
  const entry: ModeHandlerEntry = { seq: nextSeq++, mode, viewId, handler };
  modeHandlers.push(entry);
  syncDispatcherListeners();
  return () => {
    const idx = modeHandlers.indexOf(entry);
    if (idx >= 0) {
      modeHandlers.splice(idx, 1);
      syncDispatcherListeners();
    }
  };
}
