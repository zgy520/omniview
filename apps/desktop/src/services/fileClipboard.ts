import {
  isAncestorDirectoryUri,
  logicalChildUri,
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
  /** The rows themselves, for moving and copying. Differs from `uris` only for links. */
  entryUris?: string[];
  names: string[];
  sourceDirUri: string;
}

export function dragUrisFor(payload: ExplorerDragPayload): string[] {
  return payload.entryUris ?? payload.uris;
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

type ClipboardFiles = { mode: string; uris: string[] } | null;

/** A cut being pasted, with what both clipboards held when the paste began. */
export interface CutPaste {
  clip: FileClipboardEntry;
  inApp: FileClipboardEntry | null;
  os: ClipboardFiles;
}

function sameFiles(a: ClipboardFiles, b: ClipboardFiles): boolean {
  if (!a || !b) return a === b;
  if (a.mode !== b.mode || a.uris.length !== b.uris.length) return false;
  const keys = new Set(a.uris.map(normalizeResourceUriKey));
  return b.uris.every((uri) => keys.has(normalizeResourceUriKey(uri)));
}

/**
 * What the clipboards should hold once a cut was pasted: the items not dealt with yet. Null when
 * nothing was dealt with, or when other files were copied here meanwhile. `osNow` is undefined if
 * the system clipboard could not be read, and is then left alone.
 */
export function settleCutPaste(
  { clip, inApp, os }: CutPaste,
  doneUris: readonly string[],
  osNow: ClipboardFiles | undefined,
): { rest: FileClipboardEntry | null; writeOs: boolean } | null {
  const done = new Set(doneUris.map(normalizeResourceUriKey));
  const left = clip.uris.flatMap((uri, i) => (done.has(normalizeResourceUriKey(uri)) ? [] : [i]));
  if (left.length === clip.uris.length) return null;
  const now = getFileClipboard();
  if (!sameFiles(now, inApp) && !sameFiles(now, clip)) return null;
  const rest = left.length === 0 ? null : {
    ...clip,
    uris: left.map((i) => clip.uris[i]!),
    names: left.map((i) => clip.names[i] ?? ''),
  };
  // Without files it may hold text by now, which only clearing leaves alone.
  if (!osNow) return { rest, writeOs: osNow === null && !rest };
  // Reading leaves out files that are gone, so the pasted cut shows up as a part of itself.
  const cut = new Set(clip.uris.map(normalizeResourceUriKey));
  if (osNow.mode === 'cut' && osNow.uris.every((uri) => cut.has(normalizeResourceUriKey(uri)))) {
    return { rest, writeOs: true };
  }
  // Files copied in another program win. A rest kept here would come back once those are gone.
  return { rest: sameFiles(osNow, os) ? rest : null, writeOs: false };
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
  for (const srcUri of dragUrisFor(payload)) {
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

/**
 * Whether a row is cut, and whether it is the folder being dropped on. Listings leave out the
 * address of ordinary rows, and a link row carries that of its target, which is not what was cut.
 */
export function rowMarks(
  dirUri: string | undefined,
  item: { name: string; uri: string | null; kind: string; is_link: boolean },
  cutUris: ReadonlySet<string> | undefined,
  dropTargetUri: string | null | undefined,
): { isCut: boolean; isDropTarget: boolean } {
  if (!cutUris?.size && !dropTargetUri) return { isCut: false, isDropTarget: false };
  const own = dirUri && item.kind !== 'volume'
    ? logicalChildUri(dirUri, item.name, item.kind === 'directory')
    : item.uri;
  const row = item.is_link ? own : item.uri ?? own;
  const target = item.uri ?? own;
  return {
    isCut: Boolean(row && cutUris?.has(normalizeResourceUriKey(row))),
    isDropTarget: Boolean(
      target && dropTargetUri && normalizeResourceUriKey(dropTargetUri) === normalizeResourceUriKey(target),
    ),
  };
}
