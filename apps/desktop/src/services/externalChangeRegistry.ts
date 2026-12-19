export type ExternalChangeOwner = 'tail' | 'markdown_refresh';

const ownerMap = new Map<number, { owner: ExternalChangeOwner; token: symbol }>();
const blockedListeners = new Set<(docId: number) => void>();

/**
 * Registers the active in-viewer handler responsible for polling normal content
 * modifications of `docId` (log tail or rendered Markdown auto-refresh).
 * Returning the unregister callback ensures ownership is released cleanly on
 * mode exit, document switch, or unmount without clobbering a newer owner.
 */
export function registerExternalChangeOwner(
  docId: number,
  owner: ExternalChangeOwner,
): () => void {
  const token = Symbol(owner);
  ownerMap.set(docId, { owner, token });
  return () => {
    const current = ownerMap.get(docId);
    if (current?.token === token) {
      ownerMap.delete(docId);
    }
  };
}

export function getExternalChangeOwner(docId: number): ExternalChangeOwner | null {
  return ownerMap.get(docId)?.owner ?? null;
}

/**
 * Notifies subscribers that a document read/action was rejected because the
 * underlying source could no longer be verified as unchanged (`source_changed`).
 */
export function notifySourceChangedBlocked(docId: number): void {
  for (const listener of blockedListeners) {
    listener(docId);
  }
}

export function subscribeSourceChangedBlocked(
  listener: (docId: number) => void,
): () => void {
  blockedListeners.add(listener);
  return () => {
    blockedListeners.delete(listener);
  };
}

/** Test-only helper to clear module-level registries between test cases. */
export function resetExternalChangeRegistryForTests(): void {
  ownerMap.clear();
  blockedListeners.clear();
}
