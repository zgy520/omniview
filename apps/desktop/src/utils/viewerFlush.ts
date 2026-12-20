import { isPreviewDocId } from '../viewers/ViewerHostModeContext';

const viewerFlushers = new Map<number, () => Promise<void>>();

export function registerViewerFlusher(docId: number, flusher: () => Promise<void>): () => void {
  // Preview sessions never persist reading state (EXP-08a).
  if (isPreviewDocId(docId)) return () => {};
  viewerFlushers.set(docId, flusher);
  return () => {
    if (viewerFlushers.get(docId) === flusher) {
      viewerFlushers.delete(docId);
    }
  };
}

export async function flushViewerState(docId: number): Promise<void> {
  const flusher = viewerFlushers.get(docId);
  if (!flusher) return;
  try {
    await flusher();
  } catch {
    // Closing flow must never block on persistence errors
  }
}

export async function flushAllViewerStates(): Promise<void> {
  const entries = Array.from(viewerFlushers.values());
  await Promise.all(
    entries.map(async (flusher) => {
      try {
        await flusher();
      } catch {
        // Closing flow must never block on persistence errors
      }
    }),
  );
}
