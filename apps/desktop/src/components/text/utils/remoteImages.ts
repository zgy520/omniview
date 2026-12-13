/**
 * Remote images in rendered Markdown. The Rust renderer never writes a `src` for them: the URL
 * travels in {@link REMOTE_IMAGE_ATTR} and is only loaded after the reader opts in for the
 * document. The choice lasts for this opening of the document (document ids are never reused
 * within a session) and is never persisted.
 */

/** Attribute carrying a remote image URL in place of `src`. */
export const REMOTE_IMAGE_ATTR = 'data-md-remote-src';
/** Loading state written on remote images; only `loaded` ones are visible. */
export const REMOTE_IMAGE_STATE_ATTR = 'data-md-remote-state';
/** Class of the placeholder shown instead of a remote image. */
export const REMOTE_IMAGE_PLACEHOLDER_CLASS = 'ov-md-remote-img';

export type RemoteImageState = 'blocked' | 'loading' | 'loaded' | 'failed' | 'insecure';

const consentedHostsByDoc = new Map<number, Set<string>>();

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

export function revokeRemoteImageConsent(docId: number): void {
  consentedHostsByDoc.delete(docId);
}

/**
 * Reloading a tab reopens the same file under a new document id; it is still the same opening,
 * so the choice moves along.
 */
export function transferRemoteImageConsent(fromDocId: number, toDocId: number): void {
  const existing = consentedHostsByDoc.get(fromDocId);
  if (!existing || existing.size === 0) return;
  consentedHostsByDoc.delete(fromDocId);
  consentedHostsByDoc.set(toDocId, new Set(existing));
}

/** Test helper: forgets every consent. */
export function resetRemoteImageConsent(): void {
  consentedHostsByDoc.clear();
}

/** Only `https:` images can be loaded; the content security policy allows no other remote origin. */
export function isLoadableRemoteImage(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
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
