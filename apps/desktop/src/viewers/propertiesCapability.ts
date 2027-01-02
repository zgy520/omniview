/**
 * View-scoped document Properties capability registry (CAP-07 lightweight boundary, ADR-021).
 *
 * Replaces legacy `viewportFitRegistry.ts` by binding property modal triggers strictly
 * to the active reading surface (`viewId`) rather than shared `docId`.
 */
export interface PropertiesCapability {
  openProperties(): void;
  propertiesLabelKey?: string;
}

const surfaces = new Map<string, PropertiesCapability>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of [...listeners]) {
    fn();
  }
}

export function registerPropertiesCapability(
  viewId: string,
  capability: PropertiesCapability,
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

export function propertiesCapability(
  viewId: string | null | undefined,
): PropertiesCapability | undefined {
  if (!viewId) return undefined;
  return surfaces.get(viewId);
}

export function subscribePropertiesCapability(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Notifies shell subscribers if a view changes its properties availability without remounting. */
export function notifyPropertiesCapabilityChanged(): void {
  notify();
}
