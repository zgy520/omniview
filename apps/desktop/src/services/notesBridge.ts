import { invoke } from '@tauri-apps/api/core';
import { notesClient } from './notesClient';
import { isTauriRuntime } from './transport';

const ACTIVE_NOTES_PAGE_KEY = 'omniview:active-notes-page-id';
const ACTIVE_EXPLORER_DIR_KEY = 'omniview:active-explorer-dir-uri';

export interface NotesToastPayload {
  kind: 'success' | 'error';
  messageKey: 'notes.excerpt_sent' | 'notes.excerpt_failed' | 'notes.snapshot_sent';
}

export interface NotesDefaultTitles {
  defaultNotebookTitle: string;
  defaultSectionTitle: string;
  defaultPageTitle: string;
}

let activeNotesPageId: string | null = null;
let activeExplorerDirUri: string | null = null;
let lastLocalDocRefAt = 0;
type NotesPageChangeListener = (pageId: string, sourceViewId?: string) => void;
type NotesTreeChangeListener = (reason: string) => void;
const pageChangeListeners = new Set<NotesPageChangeListener>();
const treeChangeListeners = new Set<NotesTreeChangeListener>();
const toastListeners = new Set<(payload: NotesToastPayload) => void>();

function readSharedKey(key: string): string | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const value = window.localStorage.getItem(key);
      return value && value.length > 0 ? value : null;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function writeSharedKey(key: string, value: string | null): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      if (value && value.length > 0) {
        window.localStorage.setItem(key, value);
      } else {
        window.localStorage.removeItem(key);
      }
    }
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

export function getActiveNotesPageId(): string | null {
  return activeNotesPageId ?? readSharedKey(ACTIVE_NOTES_PAGE_KEY);
}

export function setActiveNotesPageId(pageId: string | null): void {
  activeNotesPageId = pageId;
  writeSharedKey(ACTIVE_NOTES_PAGE_KEY, pageId);
}

export function getActiveExplorerDirUri(): string | null {
  return activeExplorerDirUri ?? readSharedKey(ACTIVE_EXPLORER_DIR_KEY);
}

export function setActiveExplorerDirUri(dirUri: string | null): void {
  activeExplorerDirUri = dirUri;
  writeSharedKey(ACTIVE_EXPLORER_DIR_KEY, dirUri);
}

export function subscribeNotesToast(listener: (payload: NotesToastPayload) => void): () => void {
  toastListeners.add(listener);
  return () => {
    toastListeners.delete(listener);
  };
}

function emitNotesToast(payload: NotesToastPayload): void {
  for (const listener of toastListeners) {
    listener(payload);
  }
}

/**
 * In-process fan-out fed by `EngineEvent::NotesPageChanged` from the Rust engine
 * (replacing the legacy `localStorage` cross-window event hack).
 */
export function publishNotesPageChanged(pageId: string, sourceViewId?: string): void {
  for (const listener of pageChangeListeners) {
    listener(pageId, sourceViewId);
  }
}

export function subscribeNotesPageChanged(listener: NotesPageChangeListener): () => void {
  pageChangeListeners.add(listener);
  return () => {
    pageChangeListeners.delete(listener);
  };
}

export function publishNotesTreeChanged(reason: string): void {
  for (const listener of treeChangeListeners) {
    listener(reason);
  }
}

export function subscribeNotesTreeChanged(listener: NotesTreeChangeListener): () => void {
  treeChangeListeners.add(listener);
  return () => {
    treeChangeListeners.delete(listener);
  };
}

/**
 * Emits a toast when a cross-window Snapshot Studio `send_to_canvas` lands in
 * this window's engine (`source_view_id == null`). Calls made locally by
 * `appendDocRefToCanvas` suppress this duplicate notification for 1.5 s.
 */
export function notifyExternalNotesAppend(): void {
  if (Date.now() - lastLocalDocRefAt < 1500) return;
  emitNotesToast({ kind: 'success', messageKey: 'notes.snapshot_sent' });
}

/**
 * Thin shell bridge delegating `doc_ref` creation & placement to headless `omniview-notes`.
 */
export async function appendDocRefToCanvas(args: {
  title: string;
  sourceUri: string;
  viewerKind?: string;
  excerpt: string;
  lineHint?: number | null;
  fileId?: string | null;
  canonicalKey?: string | null;
  anchorJson?: string | null;
  defaults: NotesDefaultTitles;
}): Promise<string> {
  lastLocalDocRefAt = Date.now();
  try {
    const res = await notesClient.appendDocRef({
      pageId: getActiveNotesPageId(),
      defaultNotebookTitle: args.defaults.defaultNotebookTitle,
      defaultSectionTitle: args.defaults.defaultSectionTitle,
      defaultPageTitle: args.defaults.defaultPageTitle,
      title: args.title,
      sourceUri: args.sourceUri,
      viewerKind: args.viewerKind ?? 'text',
      excerpt: args.excerpt,
      lineHint: args.lineHint ?? null,
      fileId: args.fileId ?? null,
      canonicalKey: args.canonicalKey ?? null,
      anchorJson: args.anchorJson ?? null,
    });
    setActiveNotesPageId(res.page_id);
    if (!isTauriRuntime()) {
      publishNotesPageChanged(res.page_id);
    }
    emitNotesToast({ kind: 'success', messageKey: 'notes.excerpt_sent' });
    return res.page_id;
  } catch (err) {
    emitNotesToast({ kind: 'error', messageKey: 'notes.excerpt_failed' });
    throw err;
  }
}

/**
 * Sends raw PNG bytes (ZERO JSON Base64) directly to headless `notes_append_image_block`.
 */
export async function appendSnapshotToCanvas(args: {
  pngBytes: Uint8Array;
  defaults: NotesDefaultTitles;
}): Promise<string> {
  const res = await notesClient.appendImageBlock({
    pageId: getActiveNotesPageId(),
    defaultNotebookTitle: args.defaults.defaultNotebookTitle,
    defaultSectionTitle: args.defaults.defaultSectionTitle,
    defaultPageTitle: args.defaults.defaultPageTitle,
    mime: 'image/png',
    bytes: args.pngBytes,
  });
  setActiveNotesPageId(res.page_id);
  if (!isTauriRuntime()) {
    publishNotesPageChanged(res.page_id);
  }
  return res.page_id;
}

/**
 * Saves raw PNG bytes directly into an Explorer directory URI (ZERO JSON Base64).
 */
export async function saveSnapshotToActiveDir(
  dirUri: string,
  fileName: string,
  pngBytes: Uint8Array,
): Promise<string> {
  return invoke<string>('snapshot_save_to_dir_uri', pngBytes, {
    headers: {
      'x-omniview-dir-uri': encodeURIComponent(dirUri),
      'x-omniview-file-name': encodeURIComponent(fileName),
    },
  });
}

export interface CanvasOsDropHandler {
  containsPoint: (clientX: number, clientY: number) => boolean;
  handleDrop: (uris: string[], clientX: number, clientY: number) => void;
}

const canvasOsDropHandlers = new Set<CanvasOsDropHandler>();

/**
 * Registers an active Infinite Canvas viewport so OS-level Tauri `DragDrop`
 * events dropped over it import media/files as blocks instead of opening tabs.
 */
export function registerCanvasOsDropHandler(handler: CanvasOsDropHandler): () => void {
  canvasOsDropHandlers.add(handler);
  return () => {
    canvasOsDropHandlers.delete(handler);
  };
}

export function tryDispatchCanvasOsDrop(
  uris: string[],
  clientX: number,
  clientY: number,
): boolean {
  if (uris.length === 0) return false;
  for (const handler of canvasOsDropHandlers) {
    if (handler.containsPoint(clientX, clientY)) {
      handler.handleDrop(uris, clientX, clientY);
      return true;
    }
  }
  return false;
}
