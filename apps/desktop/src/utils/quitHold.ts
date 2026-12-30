/**
 * A window that agreed to quit waits here for the other windows to decide.
 *
 * The app exits as soon as the last window agrees, without asking this one again. Input is
 * therefore held until then, or until somebody cancels, which also takes discards back.
 */
let held = false;
let undo: Array<() => void> = [];
const listeners = new Set<() => void>();

function set(next: boolean): void {
  if (held === next) return;
  held = next;
  for (const listener of listeners) listener();
}

/** `undoDiscard` marks the views discarded for this quit dirty again if it is cancelled. */
export function holdForQuit(undoDiscard: () => void): void {
  undo.push(undoDiscard);
  set(true);
}

export function releaseQuitHold(): void {
  const pending = undo;
  undo = [];
  set(false);
  for (const fn of pending) fn();
}

export function isHeldForQuit(): boolean {
  return held;
}

export function subscribeQuitHold(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
