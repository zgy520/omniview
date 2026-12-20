import { safeDecodeURIComponent } from '../../utils/resourceUri';

/**
 * Directory URI helpers for the resource explorer (EXP-02). Only canonical
 * URIs ever live in frontend state; these helpers classify and navigate them
 * without materializing bare OS paths.
 */

/** True for canonical directory URIs: file/disk scheme with a trailing slash. */
export function isDirectoryUri(uri: string): boolean {
  const lower = uri.toLowerCase();
  if (!lower.startsWith('file:') && !lower.startsWith('disk:')) return false;
  const path = uri.split(/[?#]/)[0];
  return path.endsWith('/');
}

/** Splits an incoming URI batch into directories and documents (three-entry routing). */
export function partitionDirectoryUris(uris: readonly string[]): {
  directories: string[];
  documents: string[];
} {
  const directories: string[] = [];
  const documents: string[] = [];
  for (const uri of uris) {
    if (isDirectoryUri(uri)) directories.push(uri);
    else documents.push(uri);
  }
  return { directories, documents };
}

/** Display name of a directory URI (last segment), '' at a root. */
export function directoryDisplayName(uri: string): string {
  if (uri === 'disk://volumes/') return '';
  const trimmed = uri.replace(/\/+$/, '');
  const seg = trimmed.slice(trimmed.lastIndexOf('/') + 1);
  return safeDecodeURIComponent(seg);
}

/**
 * Logical parent directory URI, mirroring core `parent_directory`:
 * null at `file:///`, a drive root, a UNC share root, and `disk://volumes/`.
 */
export function parentDirectoryUri(uri: string): string | null {
  if (uri === 'disk://volumes/' || uri === 'file:///') return null;
  const trimmed = uri.replace(/\/+$/, '');
  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd < 0) return null;
  const rest = trimmed.slice(schemeEnd + 3); // after ://
  const segments = rest.split('/').filter((s) => s.length > 0);
  // file:///D:/docs -> rest=/D:/docs, segments=[D:, docs]; parent is the drive root.
  // file://server/share/dir -> segments=[server, share, dir]; share root has no parent.
  const isUnc = !rest.startsWith('/');
  const minSegments = isUnc ? 2 : 1;
  if (segments.length <= minSegments) return null;
  const parentSegments = segments.slice(0, -1);
  const prefix = trimmed.slice(0, schemeEnd + 3);
  return isUnc
    ? `${prefix}${parentSegments.join('/')}/`
    : `${prefix}/${parentSegments.join('/')}/`;
}

export interface BreadcrumbSegment {
  label: string;
  uri: string;
}

/** Clickable breadcrumb chain for a directory URI (address text input is not offered). */
export function breadcrumbSegments(uri: string): BreadcrumbSegment[] {
  if (uri === 'disk://volumes/') return [];
  const chain: BreadcrumbSegment[] = [];
  let current: string | null = uri;
  while (current) {
    chain.unshift({ label: directoryDisplayName(current), uri: current });
    current = parentDirectoryUri(current);
  }
  return chain.filter((seg) => seg.label.length > 0);
}
