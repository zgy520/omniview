/**
 * View-scoped document Find capability registry (CAP-01, ADR-021 pattern).
 *
 * A registration belongs to a live reading surface (`viewId`), never to a file
 * extension. All find-capable viewers register here directly.
 */
export interface FindCapability {
  open(): void;
  toggle(): void;
  close(): void;
  step?(delta: -1 | 1): void;
  isOpen?(): boolean;
}

const surfaces = new Map<string, FindCapability>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) {
    fn();
  }
}

export function registerFindCapability(
  viewId: string,
  capability: FindCapability,
): () => void {
  surfaces.set(viewId, capability);
  notify();
  return () => {
    if (surfaces.get(viewId) === capability) {
      surfaces.delete(viewId);
      notify();
    }
  };
}

export function findCapability(
  viewId: string | null | undefined,
): FindCapability | undefined {
  if (!viewId) return undefined;
  return surfaces.get(viewId);
}

export function subscribeFindCapability(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Notifies shell subscribers (e.g. `docbar-find-btn` `aria-expanded`) when `isOpen()` changes. */
export function notifyFindCapabilityChanged(): void {
  notify();
}

export const findCommands = {
  open: { id: 'find.open', shortcut: 'Ctrl+F', label: 'menu.find' },
  step: { id: 'find.step', shortcut: 'F3 / Shift+F3', label: 'shortcuts.action_find_step' },
} as const;

export function commandsForFindCapability(adapter: FindCapability | undefined) {
  if (!adapter) return [];
  return [findCommands.open, ...(adapter.step ? [findCommands.step] : [])];
}
