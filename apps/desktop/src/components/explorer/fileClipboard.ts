import {
  isAncestorDirectoryUri,
  normalizeResourceUriKey,
  parentOfFileUri,
  sameDirectoryUri,
  VOLUMES_URI,
} from './directoryUri';

export const EXPLORER_DRAG_MIME = 'application/x-omniview-explorer-uris';

export interface FileClipboardEntry {
  mode: 'cut' | 'copy';
  uris: string[];
  names: string[];
  sourceDirUri: string;
}

export interface ExplorerDragPayload {
  uris: string[];
  names: string[];
  sourceDirUri: string;
}

let clipboard: FileClipboardEntry | null = null;
let activeDrag: ExplorerDragPayload | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getFileClipboard(): FileClipboardEntry | null {
  return clipboard;
}

export function setFileClipboard(entry: FileClipboardEntry | null): void {
  clipboard = entry && entry.uris.length > 0 ? entry : null;
  notify();
}

export function clearFileClipboard(): void {
  if (clipboard === null) return;
  clipboard = null;
  notify();
}

export function subscribeFileClipboard(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getActiveExplorerDrag(): ExplorerDragPayload | null {
  return activeDrag;
}

export function setActiveExplorerDrag(payload: ExplorerDragPayload | null): void {
  activeDrag = payload && payload.uris.length > 0 ? payload : null;
}

/** True when `destDirUri` is a writable local directory URI (not volumes root). */
export function isWritableDirUri(uri: string): boolean {
  if (!uri || sameDirectoryUri(uri, VOLUMES_URI)) return false;
  return uri.toLowerCase().startsWith('file://');
}

/**
 * Validates whether dragging or pasting `payload` into `destDirUri` with
 * `mode` is permitted. Rejects non-writable targets, self/descendant cycles,
 * and no-op moves where every source item already lives in `destDirUri`.
 */
export function canDropExplorerItems(
  payload: ExplorerDragPayload | null,
  destDirUri: string,
  mode: 'move' | 'copy',
): boolean {
  if (!payload || payload.uris.length === 0) return false;
  if (!isWritableDirUri(destDirUri)) return false;
  let allSameParent = true;
  for (const srcUri of payload.uris) {
    const isDir = srcUri.split(/[?#]/)[0].endsWith('/');
    if (isDir) {
      if (sameDirectoryUri(srcUri, destDirUri) || isAncestorDirectoryUri(srcUri, destDirUri)) {
        return false;
      }
    } else if (normalizeResourceUriKey(srcUri) === normalizeResourceUriKey(destDirUri)) {
      return false;
    }
    const parent = parentOfFileUri(srcUri);
    if (!parent || !sameDirectoryUri(parent, destDirUri)) {
      allSameParent = false;
    }
  }
  if (mode === 'move' && allSameParent) return false;
  return true;
}

/** Builds a normalized key set for visual dimming of cut items. */
export function cutUriKeySet(entry: FileClipboardEntry | null): ReadonlySet<string> {
  if (!entry || entry.mode !== 'cut') return EMPTY_SET;
  const set = new Set<string>();
  for (const uri of entry.uris) {
    set.add(normalizeResourceUriKey(uri));
  }
  return set;
}

const EMPTY_SET: ReadonlySet<string> = new Set();
