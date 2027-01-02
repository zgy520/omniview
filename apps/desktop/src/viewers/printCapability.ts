/**
 * View-scoped document Print capability registry (CAP-02, ADR-021 pattern).
 *
 * A registration belongs to a live reading surface (`viewId`), never to a file
 * extension or shared `docId`, so dual-open split views isolate print state.
 */
export interface PrintCapability {
  print(): void;
  isPrinting?(): boolean;
}

const surfaces = new Map<string, PrintCapability>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) {
    fn();
  }
}

export function registerPrintCapability(
  viewId: string,
  capability: PrintCapability,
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

export function printCapability(
  viewId: string | null | undefined,
): PrintCapability | undefined {
  if (!viewId) return undefined;
  return surfaces.get(viewId);
}

export function subscribePrintCapability(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Notifies shell subscribers (e.g. disabled state on print buttons) when `isPrinting()` changes. */
export function notifyPrintCapabilityChanged(): void {
  notify();
}

export const printCommand = {
  id: 'print',
  shortcut: 'Ctrl+P',
  label: 'menu.print',
} as const;

export function commandsForPrintCapability(adapter: PrintCapability | undefined) {
  if (!adapter) return [];
  return [printCommand];
}
