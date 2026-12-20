import { createContext, useContext, useEffect, type ReactNode } from 'react';
import { docClient } from '../services/docClient';

/**
 * Explicit viewer host mode (EXP-08a, design §4.1). A viewer mounted in
 * `preview` mode (directory reselection preview) must not write the
 * shell status slots, register document-level global shortcuts or
 * palette commands, register a reading-state flusher, or start
 * neighbour prefetch. The gates live at those boundaries and consult
 * this context / the preview doc registry, instead of scattering
 * per-viewer conditionals.
 */
export type ViewerHostMode = 'formal' | 'preview';

export const ViewerHostModeContext = createContext<ViewerHostMode>('formal');

export function useViewerHostMode(): ViewerHostMode {
  return useContext(ViewerHostModeContext);
}

const previewDocIds = new Set<number>();
const previewBodyFocused = new Set<number>();
const viewPreviewDocs = new Map<string, number>();

/** Aggregates active preview doc IDs across all mounted directory panes. */
export function reportViewPreviewDoc(viewId: string, docId: number | null): void {
  const prev = viewPreviewDocs.get(viewId) ?? null;
  if (prev === docId) return;
  if (docId === null) viewPreviewDocs.delete(viewId);
  else viewPreviewDocs.set(viewId, docId);
  const aggregated = [...new Set(viewPreviewDocs.values())];
  void docClient.docSetActive(null, undefined, aggregated).catch(() => {});
}

export function markPreviewDoc(docId: number): void {
  previewDocIds.add(docId);
}

export function unmarkPreviewDoc(docId: number): void {
  previewDocIds.delete(docId);
  previewBodyFocused.delete(docId);
}

export function isPreviewDocId(docId: number | null | undefined): boolean {
  return docId !== null && docId !== undefined && previewDocIds.has(docId);
}

/** Preview body focus gates viewer key handling (EXP-08a). */
export function setPreviewBodyFocused(docId: number, focused: boolean): void {
  if (focused) previewBodyFocused.add(docId);
  else previewBodyFocused.delete(docId);
}

export function isPreviewBodyFocused(docId: number): boolean {
  return previewBodyFocused.has(docId);
}

export function ViewerHostModeProvider({
  mode,
  docId,
  children,
}: {
  mode: ViewerHostMode;
  docId?: number;
  children: ReactNode;
}) {
  useEffect(() => {
    if (mode !== 'preview' || docId === undefined) return;
    markPreviewDoc(docId);
    return () => unmarkPreviewDoc(docId);
  }, [mode, docId]);
  return (
    <ViewerHostModeContext.Provider value={mode}>{children}</ViewerHostModeContext.Provider>
  );
}
