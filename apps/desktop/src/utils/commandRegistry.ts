export interface ViewerPaletteCommand {
  id: string;
  label: string;
  shortcut?: string;
  keywords?: string;
  run: () => void;
}

type ViewerCommandProvider = () => ViewerPaletteCommand[];

const providers = new Map<number, ViewerCommandProvider>();

/**
 * Registers a lazy command getter for the active document.
 *
 * Intentionally has no subscriber list: the shell must never re-render when a viewer updates
 * internal state. Commands are evaluated strictly on demand at the moment `CommandPalette` opens.
 */
export function registerViewerCommandProvider(
  docId: number,
  provider: ViewerCommandProvider,
): () => void {
  providers.set(docId, provider);
  return () => {
    if (providers.get(docId) === provider) {
      providers.delete(docId);
    }
  };
}

/** Evaluates and returns commands registered for `docId`, or an empty list if none. */
export function collectViewerCommands(docId: number | null): ViewerPaletteCommand[] {
  if (docId === null) return [];
  const provider = providers.get(docId);
  if (!provider) return [];
  try {
    return provider();
  } catch {
    return [];
  }
}

/** Collects commands for a stable pane `viewId` regardless of session reloads (WS-05). */
export function collectViewerCommandsByView(
  bindings: Record<number, { viewId: string; docId: number }>,
  viewId: string | null,
): ViewerPaletteCommand[] {
  if (!viewId) return [];
  for (const binding of Object.values(bindings)) {
    if (binding.viewId === viewId) {
      return collectViewerCommands(binding.docId);
    }
  }
  return [];
}
