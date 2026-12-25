import { safeDecodeURIComponent } from '../../utils/resourceUri';

export const VOLUMES_URI = 'disk://volumes/';

/** Keep the requested parent (including junctions). URL path serialization matches
 * the VFS for punctuation such as & and +; literal percent signs are not escapes. */
export function logicalChildUri(parent: string, name: string, directory = true): string {
  const url = new URL(parent);
  const segment = name.replace(/[%/\\\t\r\n]/g, char => encodeURIComponent(char));
  url.pathname += segment + (directory ? '/' : '');
  return url.href;
}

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
export function directoryDisplayName(uri: string, volumesLabel = ''): string {
  if (uri === VOLUMES_URI) return volumesLabel;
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

/** Parent directory URI of a file URI (for explorer.locate), or null. */
export function parentOfFileUri(uri: string): string | null {
  const path = uri.split(/[?#]/)[0];
  if (isDirectoryUri(path)) return parentDirectoryUri(path);
  const slash = path.lastIndexOf('/');
  if (slash < 0) return null;
  const parent = `${path.slice(0, slash + 1)}`;
  return isDirectoryUri(parent) ? parent : null;
}

/** Last segment name of a file URI, decoded (position key for locate). */
export function fileDisplayName(uri: string): string {
  const path = uri.split(/[?#]/)[0].replace(/\/+$/, '');
  return safeDecodeURIComponent(path.slice(path.lastIndexOf('/') + 1));
}

/** Canonical comparison key: strips query/hash, normalizes trailing slash,
 *  and lowercases scheme + Windows drive letter (`file:///D:/` == `file:///d:/`). */
export function normalizeDirectoryKey(uri: string): string {
  const path = uri.split(/[?#]/)[0];
  if (!path) return '';
  const withSlash = path.endsWith('/') ? path : `${path}/`;
  const schemeEnd = withSlash.indexOf('://');
  if (schemeEnd < 0) return withSlash;
  const scheme = withSlash.slice(0, schemeEnd).toLowerCase();
  const rest = withSlash.slice(schemeEnd + 3);
  const normalizedRest = rest.replace(/^\/([A-Za-z]:\/)/, (_, drive: string) => `/${drive.toLowerCase()}`);
  return `${scheme}://${normalizedRest}`;
}

export function sameDirectoryUri(a: string, b: string): boolean {
  const ka = normalizeDirectoryKey(a);
  const kb = normalizeDirectoryKey(b);
  return ka !== '' && ka === kb;
}

export function isAncestorDirectoryUri(ancestor: string, target: string): boolean {
  const ka = normalizeDirectoryKey(ancestor);
  const kt = normalizeDirectoryKey(target);
  if (!ka || !kt || ka === 'disk://volumes/' || ka === kt) return false;
  return kt.startsWith(ka);
}

/** Path of `dir` below `root` for display, starting with the name of `root` itself. */
export function relativeLocation(root: string, dir: string): string {
  const names = [directoryDisplayName(root)];
  const base = normalizeDirectoryKey(root);
  const target = normalizeDirectoryKey(dir);
  if (target.startsWith(base)) {
    for (const segment of target.slice(base.length).split('/')) {
      if (segment) names.push(safeDecodeURIComponent(segment));
    }
  }
  return names.join(' › ');
}

/** Name of the folder directly inside `ancestor` on the way to `from`, or null. */
export function childOnPath(ancestor: string, from: string | null): string | null {
  if (from === null || !isAncestorDirectoryUri(ancestor, from)) return null;
  let current = from;
  for (let parent = parentDirectoryUri(current); parent; parent = parentDirectoryUri(current)) {
    if (sameDirectoryUri(parent, ancestor)) return directoryDisplayName(current);
    current = parent;
  }
  return null;
}

/**
 * Tab label with parent disambiguation (EXP-05): when another open
 * directory shares the display name, prefix the parent segment.
 */
export function directoryTabLabel(uri: string, allUris: readonly string[], volumesLabel = ''): string {
  const name = directoryDisplayName(uri, volumesLabel);
  const clash = allUris.some(
    (other) => other !== uri && directoryDisplayName(other) === name && name !== '',
  );
  if (!clash) return name;
  const parent = parentDirectoryUri(uri);
  const parentName = parent ? directoryDisplayName(parent) : '';
  return parentName ? `${parentName} / ${name}` : name;
}

/**
 * Canonical comparison key for both files and directories: strips query/hash,
 * lowercases scheme and Windows drive letter, and preserves whether a trailing
 * slash is present so file URIs stay distinct from directory prefixes.
 */
export function normalizeResourceUriKey(uri: string): string {
  const path = uri.split(/[?#]/)[0];
  if (!path) return '';
  const schemeEnd = path.indexOf('://');
  if (schemeEnd < 0) return path;
  const scheme = path.slice(0, schemeEnd).toLowerCase();
  const rest = path.slice(schemeEnd + 3);
  const normalizedRest = rest.replace(/^\/([A-Za-z]:\/)/, (_, drive: string) => `/${drive.toLowerCase()}`);
  return `${scheme}://${normalizedRest}`;
}

/** True when `candidateUri` equals `targetUri` or (when `isDir`) lies beneath it. */
export function uriMatchesMutation(candidateUri: string, targetUri: string, isDir: boolean): boolean {
  if (!candidateUri || !targetUri) return false;
  if (isDir) {
    return sameDirectoryUri(candidateUri, targetUri) || isAncestorDirectoryUri(targetUri, candidateUri);
  }
  return normalizeResourceUriKey(candidateUri) === normalizeResourceUriKey(targetUri);
}

/**
 * Computes the relocated URI for `candidateUri` after `oldUri` is renamed or
 * moved to `newUri`. Returns `null` when unaffected.
 */
export function relocateUriOnMutation(
  candidateUri: string,
  oldUri: string,
  newUri: string,
  isDir: boolean,
): string | null {
  if (!candidateUri || !oldUri || !newUri) return null;
  if (!isDir) {
    return normalizeResourceUriKey(candidateUri) === normalizeResourceUriKey(oldUri) ? newUri : null;
  }
  if (sameDirectoryUri(candidateUri, oldUri)) {
    const newBase = newUri.split(/[?#]/)[0];
    return newBase.endsWith('/') ? newBase : `${newBase}/`;
  }
  const candBase = candidateUri.split(/[?#]/)[0];
  const candNorm = normalizeResourceUriKey(candBase);
  const oldPrefix = normalizeDirectoryKey(oldUri);
  if (!oldPrefix || !candNorm.startsWith(oldPrefix)) return null;
  const newPrefix = newUri.split(/[?#]/)[0].replace(/\/+$/, '') + '/';
  const suffix = candBase.slice(oldPrefix.length);
  return `${newPrefix}${suffix}`;
}
