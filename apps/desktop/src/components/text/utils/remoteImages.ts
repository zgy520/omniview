/**
 * Remote images in rendered Markdown. The Rust renderer never writes a `src` for them: the URL
 * travels in {@link REMOTE_IMAGE_ATTR} and is only loaded after the reader opts in for the
 * document. The choice lasts for this opening of the document (document ids are never reused
 * within a session) and is never persisted.
 *
 * Two layers are tracked separately: the reader's consent (this module) and the Rust proxy's
 * per-document allowlist, which is keyed by doc_id and revoked when the document closes. After
 * a reload/hibernation wake the document gets a new id: consent carries over, but the Rust side
 * must be re-authorized for the new id before any image URL is handed to the proxy. Consent is
 * only recorded after the Rust authorization succeeds, so a failed grant never shows as allowed.
 */

/** Attribute carrying a remote image URL in place of `src`. */
export const REMOTE_IMAGE_ATTR = 'data-md-remote-src';
/** Loading state written on remote images; only `loaded` ones are visible. */
export const REMOTE_IMAGE_STATE_ATTR = 'data-md-remote-state';
/** Class of the placeholder shown instead of a remote image. */
export const REMOTE_IMAGE_PLACEHOLDER_CLASS = 'ov-md-remote-img';

export type RemoteImageState = 'blocked' | 'loading' | 'loaded' | 'failed' | 'insecure';

const consentedHostsByDoc = new Map<number, Set<string>>();
/** Hosts whose Rust allowlist entry is confirmed for this exact doc_id. */
const authorizedHostsByDoc = new Map<number, Set<string>>();

function normalizeConsentHost(host: string): string {
  return host.trim().replace(/\.$/, '').toLowerCase();
}

export function remoteImageHostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/\.$/, '').toLowerCase();
  } catch {
    return '';
  }
}

export function hasRemoteImageConsent(docId: number, host?: string): boolean {
  const hosts = consentedHostsByDoc.get(docId);
  if (!hosts || hosts.size === 0) return false;
  if (!host) return true;
  const normalized = normalizeConsentHost(host);
  return hosts.has('*') || (normalized.length > 0 && hosts.has(normalized));
}

export function grantRemoteImageConsent(docId: number, host?: string): void {
  let hosts = consentedHostsByDoc.get(docId);
  if (!hosts) {
    hosts = new Set<string>();
    consentedHostsByDoc.set(docId, hosts);
  }
  if (!host) {
    hosts.add('*');
    return;
  }
  const normalized = normalizeConsentHost(host);
  if (normalized) {
    hosts.add(normalized);
  }
}

/** Records that the Rust proxy confirmed the allowlist entry for this doc_id and host. */
export function markRemoteImageHostAuthorized(docId: number, host: string): void {
  let hosts = authorizedHostsByDoc.get(docId);
  if (!hosts) {
    hosts = new Set<string>();
    authorizedHostsByDoc.set(docId, hosts);
  }
  const normalized = normalizeConsentHost(host);
  if (normalized) {
    hosts.add(normalized);
  }
}

export function isRemoteImageHostAuthorized(docId: number, host: string): boolean {
  const hosts = authorizedHostsByDoc.get(docId);
  if (!hosts) return false;
  const normalized = normalizeConsentHost(host);
  return normalized.length > 0 && hosts.has(normalized);
}

export function revokeRemoteImageConsent(docId: number): void {
  consentedHostsByDoc.delete(docId);
  authorizedHostsByDoc.delete(docId);
}

/**
 * Reloading a tab reopens the same file under a new document id; it is still the same opening,
 * so the reader's choice moves along. The Rust allowlist does not move (it is revoked with the
 * old document), so the new id starts unauthorized and the pane re-authorizes each host.
 */
export function transferRemoteImageConsent(fromDocId: number, toDocId: number): void {
  const existing = consentedHostsByDoc.get(fromDocId);
  authorizedHostsByDoc.delete(fromDocId);
  if (!existing || existing.size === 0) return;
  consentedHostsByDoc.delete(fromDocId);
  consentedHostsByDoc.set(toDocId, new Set(existing));
}

/** Test helper: forgets every consent and authorization. */
export function resetRemoteImageConsent(): void {
  consentedHostsByDoc.clear();
  authorizedHostsByDoc.clear();
}

/**
 * Only `https:` images on the default port can be loaded; the Rust proxy rejects every other
 * scheme and any non-443 port, so those stay placeholders instead of failing in the proxy.
 */
export function isLoadableRemoteImage(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && (parsed.port === '' || parsed.port === '443');
  } catch {
    return false;
  }
}

/** Host shown for a remote image without alt text (the raw value if it is not a URL). */
export function remoteImageHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}
