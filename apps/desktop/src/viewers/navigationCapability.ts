/**
 * View-scoped in-document Navigation history capability registry (CAP-04, ADR-021 pattern).
 *
 * Covers intra-document jump back/forward stacks (PDF links/outline/GoTo, EPUB chapters/TOC/links,
 * Markdown headings/anchors), independent from Explorer directory browsing history and workspace
 * tab switching. Bound per `viewId` so dual-open split panes keep isolated history stacks.
 */
export interface NavigationCapability {
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
}

const surfaces = new Map<string, NavigationCapability>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of [...listeners]) {
    fn();
  }
}

export function registerNavigationCapability(
  viewId: string,
  capability: NavigationCapability,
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

export function navigationCapability(
  viewId: string | null | undefined,
): NavigationCapability | undefined {
  if (!viewId) return undefined;
  return surfaces.get(viewId);
}

export function subscribeNavigationCapability(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Notifies shell subscribers (Command Palette / Cheatsheet / UI) when history availability changes. */
export function notifyNavigationCapabilityChanged(): void {
  notify();
}

export const navigationCommands = {
  back: { id: 'navigation.back', shortcut: 'Alt+←', label: 'pdf_viewer.nav_back_short' },
  forward: { id: 'navigation.forward', shortcut: 'Alt+→', label: 'pdf_viewer.nav_forward_short' },
} as const;

export function commandsForNavigationCapability(adapter: NavigationCapability | undefined) {
  if (!adapter) return [];
  return [navigationCommands.back, navigationCommands.forward];
}
