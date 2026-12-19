export type ExternalChangeOwner = 'tail' | 'markdown_refresh';

/** Allow-listed reasons for a blocked on-demand source read (FILE-04). */
export const BLOCKED_SOURCE_REASONS = [
  'source_changed',
  'missing',
  'sharing_violation',
  'access_denied',
] as const;
export type BlockedSourceReason = (typeof BLOCKED_SOURCE_REASONS)[number];
export const ASSET_ERROR_REASON_HEADER = 'x-omniview-error-reason';

export function blockedSourceReason(value: unknown): BlockedSourceReason | null {
  return typeof value === 'string' &&
    (BLOCKED_SOURCE_REASONS as readonly string[]).includes(value)
    ? (value as BlockedSourceReason)
    : null;
}

export function blockedSourceReasonFromError(err: unknown): BlockedSourceReason | null {
  if (!err || typeof err !== 'object') return null;
  const params = (err as { params?: unknown }).params;
  if (!params || typeof params !== 'object') return null;
  return blockedSourceReason((params as Record<string, unknown>).reason);
}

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
 * adopted source could not be verified as the same readable object.
 */
export function notifySourceChangedBlocked(docId: number): void {
  for (const listener of blockedListeners) {
    listener(docId);
  }
}

/** Notify from a structured invoke error; returns whether it was blocked-source. */
export function notifyBlockedSourceFromError(docId: number, err: unknown): boolean {
  if (!blockedSourceReasonFromError(err)) return false;
  notifySourceChangedBlocked(docId);
  return true;
}

/** Notify from an asset-protocol response carrying the allow-listed reason header. */
export function notifyBlockedSourceFromResponse(docId: number, resp: Response): boolean {
  if (resp.ok || !blockedSourceReason(resp.headers.get(ASSET_ERROR_REASON_HEADER))) {
    return false;
  }
  notifySourceChangedBlocked(docId);
  return true;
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
