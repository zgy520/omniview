import type { ResourceStatus } from '../generated/core';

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

const ownerMap = new Map<number, Map<ExternalChangeOwner, Set<symbol>>>();
const blockedListeners = new Set<
  (docId: number, reason: BlockedSourceReason | null) => void
>();
type StatusOrigin = 'properties' | 'monitor';
const statusListeners = new Set<(status: ResourceStatus, origin: StatusOrigin) => void>();

export interface TextTailPollNotice {
  kind: 'unchanged' | 'appended' | 'truncated' | 'rotated';
  total_lines: number;
  added_lines: number;
  file_size: number;
  filtered_total_lines: number | null;
  indexing_complete?: boolean;
}
const tailPollListeners = new Set<
  (docId: number, resp: TextTailPollNotice, origin: symbol | null) => void
>();

/**
 * Registers an in-viewer handler responsible for polling normal content
 * modifications of `docId` (log tail or rendered Markdown auto-refresh).
 * Tail and Markdown may coexist; each registration is reference-counted so
 * unregistering one never removes the other.
 */
export function registerExternalChangeOwner(
  docId: number,
  owner: ExternalChangeOwner,
): () => void {
  const token = Symbol(owner);
  let owners = ownerMap.get(docId);
  if (!owners) {
    owners = new Map();
    ownerMap.set(docId, owners);
  }
  let tokens = owners.get(owner);
  if (!tokens) {
    tokens = new Set();
    owners.set(owner, tokens);
  }
  tokens.add(token);
  return () => {
    const currentOwners = ownerMap.get(docId);
    const currentTokens = currentOwners?.get(owner);
    if (!currentOwners || !currentTokens) return;
    currentTokens.delete(token);
    if (currentTokens.size === 0) currentOwners.delete(owner);
    if (currentOwners.size === 0) ownerMap.delete(docId);
  };
}

export function getExternalChangeOwners(docId: number): ReadonlySet<ExternalChangeOwner> {
  return new Set(ownerMap.get(docId)?.keys() ?? []);
}

export function getExternalChangeOwner(docId: number): ExternalChangeOwner | null {
  const owners = getExternalChangeOwners(docId);
  if (owners.has('tail')) return 'tail';
  if (owners.has('markdown_refresh')) return 'markdown_refresh';
  return null;
}

/**
 * Notifies subscribers that a document read/action was rejected because the
 * adopted source could not be verified as the same readable object. The
 * structured reason is preserved; `null` means an `<img>` asset failed and
 * only a status probe can classify it.
 */
export function notifySourceChangedBlocked(
  docId: number,
  reason: BlockedSourceReason | null = null,
): void {
  for (const listener of blockedListeners) {
    listener(docId, reason);
  }
}

/** Notify from a structured invoke error; returns whether it was blocked-source. */
export function notifyBlockedSourceFromError(docId: number, err: unknown): boolean {
  const reason = blockedSourceReasonFromError(err);
  if (!reason) return false;
  notifySourceChangedBlocked(docId, reason);
  return true;
}

/** Notify from an asset-protocol response carrying the allow-listed reason header. */
export function notifyBlockedSourceFromResponse(
  docId: number,
  resp: Response,
  signal?: AbortSignal,
): boolean {
  if (signal?.aborted || resp.ok) return false;
  const reason = blockedSourceReason(resp.headers.get(ASSET_ERROR_REASON_HEADER));
  if (!reason) return false;
  notifySourceChangedBlocked(docId, reason);
  return true;
}

export function subscribeSourceChangedBlocked(
  listener: (docId: number, reason: BlockedSourceReason | null) => void,
): () => void {
  blockedListeners.add(listener);
  return () => {
    blockedListeners.delete(listener);
  };
}

export function publishResourceStatus(status: ResourceStatus, origin: StatusOrigin = 'properties'): void {
  for (const listener of statusListeners) listener(status, origin);
}

export function subscribeResourceStatus(
  listener: (status: ResourceStatus, origin: StatusOrigin) => void,
): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

/**
 * Broadcasts one consumed Tail poll result. Tail and Markdown poll the same
 * engine session; whoever consumes an append/rotation shares it so the other
 * view does not wait for a second change that will never arrive.
 */
export function publishTextTailPoll(
  docId: number,
  resp: TextTailPollNotice,
  origin: symbol | null = null,
): void {
  for (const listener of tailPollListeners) listener(docId, resp, origin);
}

export function subscribeTextTailPoll(
  listener: (docId: number, resp: TextTailPollNotice, origin: symbol | null) => void,
): () => void {
  tailPollListeners.add(listener);
  return () => {
    tailPollListeners.delete(listener);
  };
}

/** Test-only helper to clear module-level registries between test cases. */
export function resetExternalChangeRegistryForTests(): void {
  ownerMap.clear();
  blockedListeners.clear();
  statusListeners.clear();
  tailPollListeners.clear();
}
