import {
  isAncestorDirectoryUri,
  normalizeResourceUriKey,
  parentOfFileUri,
  sameDirectoryUri,
  VOLUMES_URI,
} from '../utils/directoryUri';

export const EXPLORER_DRAG_MIME = 'application/x-omniview-explorer-uris';

export interface FileClipboardEntry {
  mode: 'cut' | 'copy';
  uris: string[];
  names: string[];
  sourceDirUri: string;
}

export interface ExplorerDragPayload {
  /** What each row opens. For a link that is its target. */
  uris: string[];
  /** The rows themselves, for moving. Differs from `uris` only for links. */
  moveUris?: string[];
  names: string[];
  sourceDirUri: string;
}

export function dragUrisFor(payload: ExplorerDragPayload, mode: 'move' | 'copy'): string[] {
  return mode === 'move' ? payload.moveUris ?? payload.uris : payload.uris;
}

const FILE_CLIPBOARD_STORAGE_KEY = 'omniview:explorer-file-clipboard';

let clipboard: FileClipboardEntry | null = null;
let activeDrag: ExplorerDragPayload | null = null;
let storageBound = false;
const listeners = new Set<() => void>();

function readPersistedClipboard(): FileClipboardEntry | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(FILE_CLIPBOARD_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<FileClipboardEntry>;
    if (
      (parsed.mode === 'cut' || parsed.mode === 'copy') &&
      Array.isArray(parsed.uris) &&
      parsed.uris.length > 0 &&
      Array.isArray(parsed.names) &&
      typeof parsed.sourceDirUri === 'string'
    ) {
      return {
        mode: parsed.mode,
        uris: parsed.uris.filter((u): u is string => typeof u === 'string'),
        names: parsed.names.filter((n): n is string => typeof n === 'string'),
        sourceDirUri: parsed.sourceDirUri,
      };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function writePersistedClipboard(entry: FileClipboardEntry | null): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (entry && entry.uris.length > 0) {
      window.localStorage.setItem(FILE_CLIPBOARD_STORAGE_KEY, JSON.stringify(entry));
    } else {
      window.localStorage.removeItem(FILE_CLIPBOARD_STORAGE_KEY);
    }
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

function ensureStorageListener(): void {
  if (storageBound || typeof window === 'undefined') return;
  storageBound = true;
  window.addEventListener('storage', (evt) => {
    if (evt.key !== FILE_CLIPBOARD_STORAGE_KEY) return;
    clipboard = readPersistedClipboard();
    notify();
  });
}

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getFileClipboard(): FileClipboardEntry | null {
  ensureStorageListener();
  if (clipboard === null) {
    clipboard = readPersistedClipboard();
  }
  return clipboard;
}

export function setFileClipboard(entry: FileClipboardEntry | null): void {
  ensureStorageListener();
  clipboard = entry && entry.uris.length > 0 ? entry : null;
  writePersistedClipboard(clipboard);
  notify();
}

export function clearFileClipboard(): void {
  ensureStorageListener();
  const persisted = readPersistedClipboard();
  if (clipboard === null && persisted === null) return;
  clipboard = null;
  writePersistedClipboard(null);
  notify();
}

export function subscribeFileClipboard(listener: () => void): () => void {
  ensureStorageListener();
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
  for (const srcUri of dragUrisFor(payload, mode)) {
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
