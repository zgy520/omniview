export type ViewportFitAction = 'fit_width' | 'fit_page' | 'actual_size';

export interface ZoomFitCapability {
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
  /** Presentation policy only: expose zoom, print and properties in the app menus instead of this viewer’s toolbar. */
  documentActionsInMenu?: boolean;
}

const surfaces = new Map<string, ZoomFitCapability>();
const listeners = new Set<() => void>();
const feedbackListeners = new Set<(label: string) => void>();

function notify() {
  for (const listener of [...listeners]) {
    listener();
  }
}

export function registerZoomFitCapability(viewId: string, capability: ZoomFitCapability): () => void {
  surfaces.set(viewId, capability);
  notify();
  return () => {
    if (surfaces.get(viewId) === capability) {
      surfaces.delete(viewId);
      notify();
    }
  };
}

export function zoomFitCapability(viewId: string | null | undefined): ZoomFitCapability | null {
  if (!viewId) return null;
  return surfaces.get(viewId) ?? null;
}

export function subscribeZoomFitCapability(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyZoomFitCapabilityChanged(): void {
  notify();
}

export function emitZoomFeedback(label: string): void {
  for (const listener of [...feedbackListeners]) {
    listener(label);
  }
}

export function subscribeZoomFeedback(listener: (label: string) => void): () => void {
  feedbackListeners.add(listener);
  return () => {
    feedbackListeners.delete(listener);
  };
}

export function invokeZoomFitAction(viewId: string | null | undefined, action: ViewportFitAction): boolean {
  const cap = zoomFitCapability(viewId);
  if (!cap) return false;
  const handler =
    action === 'fit_width'
      ? cap.fitWidth
      : action === 'fit_page'
        ? cap.fitPage
        : cap.actualSize;
  if (!handler) return false;
  handler();
  const label = cap.getZoomLabel?.();
  if (label) emitZoomFeedback(label);
  return true;
}
