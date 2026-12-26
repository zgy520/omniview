import { isPreviewDocId } from '../viewers/ViewerHostModeContext';

export interface ViewerPaletteCommand {
  id: string;
  label: string;
  shortcut?: string;
  keywords?: string;
  /** Also offer this command on the document surface, outside a selection. */
  inContextMenu?: boolean;
  run: () => void;
}

type ViewerCommandProvider = () => ViewerPaletteCommand[];

const providers = new Map<number, ViewerCommandProvider>();
// Independent capabilities contribute commands without replacing a viewer's own provider.
const contributions = new Map<number, Set<ViewerCommandProvider>>();
export function contributeViewerCommands(docId: number, provider: ViewerCommandProvider): () => void {
  if (isPreviewDocId(docId)) return () => {};
  const set = contributions.get(docId) ?? new Set<ViewerCommandProvider>();
  contributions.set(docId, set);
  set.add(provider);
  return () => {
    set.delete(provider);
    if (!set.size && contributions.get(docId) === set) contributions.delete(docId);
  };
}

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
  // Preview sessions register no document-level commands (EXP-08a).
  if (isPreviewDocId(docId)) return () => {};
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
  return [...(provider ? [provider] : []), ...(contributions.get(docId) ?? [])].flatMap(get => {
    try { return get(); } catch { return []; }
  });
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

/**
 * View-keyed command providers (EXP-02): directory views register under their
 * own viewId + mode (`mode:explorer`) instead of a doc_id, so commands never
 * need a fabricated document session.
 */
const viewProviders = new Map<string, ViewerCommandProvider>();

export function registerViewCommandProvider(
  viewId: string,
  mode: string,
  provider: ViewerCommandProvider,
): () => void {
  const key = `${mode}:${viewId}`;
  viewProviders.set(key, provider);
  return () => {
    if (viewProviders.get(key) === provider) viewProviders.delete(key);
  };
}

export function collectViewCommands(
  viewId: string | null,
  mode = 'mode:explorer',
): ViewerPaletteCommand[] {
  if (!viewId) return [];
  const provider = viewProviders.get(`${mode}:${viewId}`);
  if (!provider) return [];
  try {
    return provider();
  } catch {
    return [];
  }
}
