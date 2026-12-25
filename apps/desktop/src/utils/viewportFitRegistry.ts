export type ViewportFitAction = 'fit_width' | 'fit_page' | 'actual_size';

export interface ViewportFitController {
  fitWidth?: () => void;
  fitPage?: () => void;
  actualSize?: () => void;
  /** Some readers use the fit controls for line wrapping or column width. */
  fitLabelKeys?: Partial<Record<ViewportFitAction, string>>;
  getActiveMode?: () => ViewportFitAction | 'custom';
  zoomIn?: () => void;
  zoomOut?: () => void;
  resetZoom?: () => void;
  getZoomLabel?: () => string;
  toggleFind?: () => void;
  print?: () => void;
  isPrinting?: () => boolean;
  openProperties?: () => void;
  propertiesLabelKey?: string;
  /** Presentation policy only: expose zoom, print and properties in the app menus instead of this viewer’s toolbar. */
  documentActionsInMenu?: boolean;
}

const controllers = new Map<number, ViewportFitController>();
const listeners = new Set<() => void>();
const zoomFeedbackListeners = new Set<(label: string) => void>();

function notify(): void {
  for (const fn of listeners) {
    fn();
  }
}

export function emitZoomFeedback(label: string): void {
  for (const fn of zoomFeedbackListeners) {
    fn(label);
  }
}

export function subscribeZoomFeedback(listener: (label: string) => void): () => void {
  zoomFeedbackListeners.add(listener);
  return () => {
    zoomFeedbackListeners.delete(listener);
  };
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

/** Resolves a registered viewport-fit controller through a stable `viewId` binding (WS-05). */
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

export function invokeViewportFitAction(
  docId: number | null,
  action: ViewportFitAction,
): boolean {
  const ctrl = getViewportFitController(docId);
  if (!ctrl) return false;
  if (action === 'fit_width' && ctrl.fitWidth) {
    ctrl.fitWidth();
    return true;
  }
  if (action === 'fit_page' && ctrl.fitPage) {
    ctrl.fitPage();
    return true;
  }
  if (action === 'actual_size' && ctrl.actualSize) {
    ctrl.actualSize();
    return true;
  }
  return false;
}

export function subscribeViewportFitRegistry(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
