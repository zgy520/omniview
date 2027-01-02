export interface ViewportFitController {
  openProperties?: () => void;
  propertiesLabelKey?: string;
}

const controllers = new Map<number, ViewportFitController>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) {
    fn();
  }
}

export function registerViewportFitController(
  docId: number,
  controller: ViewportFitController,
): () => void {
  controllers.set(docId, controller);
  notify();
  return () => {
    if (controllers.get(docId) === controller) {
      controllers.delete(docId);
      notify();
    }
  };
}

export function getViewportFitController(docId: number | null): ViewportFitController | null {
  if (docId === null) return null;
  return controllers.get(docId) ?? null;
}

/** Resolves a registered properties controller through a stable `viewId` binding (WS-05). */
export function getViewportFitControllerByView(
  bindings: Record<number, { viewId: string; docId: number }>,
  viewId: string | null,
): ViewportFitController | null {
  if (!viewId) return null;
  for (const binding of Object.values(bindings)) {
    if (binding.viewId === viewId) {
      return controllers.get(binding.docId) ?? null;
    }
  }
  return null;
}

export function subscribeViewportFitRegistry(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
