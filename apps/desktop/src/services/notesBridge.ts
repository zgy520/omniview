import { invoke } from '@tauri-apps/api/core';
import type { AnchorCoordinate, DocOpenResponse } from '../types/core';
import { useAppStore } from '../store/appStore';
import { notesClient } from './notesClient';
import { isTauriRuntime } from './transport';

const ACTIVE_NOTES_PAGE_KEY = 'omniview:active-notes-page-id';
const ACTIVE_EXPLORER_DIR_KEY = 'omniview:active-explorer-dir-uri';

type AppendDocRefRequest = Parameters<typeof notesClient.appendDocRef>[0];

/** Where an excerpt went, and what is needed to put it on another page instead. */
export interface ExcerptReceipt {
  pageId: string;
  blockId: string;
  request: AppendDocRefRequest;
}

export interface NotesToastPayload {
  kind: 'success' | 'error';
  messageKey: 'notes.excerpt_sent' | 'notes.excerpt_failed' | 'notes.snapshot_sent' | 'notes.record_failed';
  /** Present for a stored excerpt, which gets a notice of its own instead of a plain toast. */
  excerpt?: ExcerptReceipt;
}

export interface NotesDefaultTitles {
  defaultNotebookTitle: string;
  defaultSectionTitle: string;
  defaultPageTitle: string;
}

let activeNotesPageId: string | null = null;
let activeExplorerDirUri: string | null = null;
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

export function emitNotesToast(payload: NotesToastPayload): void {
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
 * What an excerpt records about the file it came from. An unverified key may belong to an
 * earlier version of the file, so it is left out and the engine fills it in once known.
 */
export function excerptSource(tab: DocOpenResponse | undefined): {
  fileId: string | null;
  canonicalKey: string | null;
} {
  // Viewers are not rendered again when the background hash arrives, so ask the store.
  const live = useAppStore.getState().tabs.find((item) => item.doc_id === tab?.doc_id) ?? tab;
  return {
    fileId: live?.file_id ?? null,
    canonicalKey: live?.identity_verified ? live.canonical_key : null,
  };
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
  anchor?: AnchorCoordinate | null;
  defaults: NotesDefaultTitles;
}): Promise<string> {
  try {
    const receipt = await storeExcerpt({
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
      anchor: args.anchor ?? null,
    });
    emitNotesToast({ kind: 'success', messageKey: 'notes.excerpt_sent', excerpt: receipt });
    return receipt.pageId;
  } catch (err) {
    emitNotesToast({ kind: 'error', messageKey: 'notes.excerpt_failed' });
    throw err;
  }
}

async function storeExcerpt(request: AppendDocRefRequest): Promise<ExcerptReceipt> {
  const res = await notesClient.appendDocRef(request);
  setActiveNotesPageId(res.page_id);
  if (!isTauriRuntime()) publishNotesPageChanged(res.page_id);
  return { pageId: res.page_id, blockId: res.block.id, request };
}

/**
 * Puts a stored excerpt on another page, which also receives the next ones. The new card is
 * written first, so a failure never loses the excerpt. A card that has been connected, or that
 * changes meanwhile, stays where it is: `removed` tells whether the first one is gone.
 */
export async function moveExcerpt(
  from: ExcerptReceipt,
  pageId: string,
): Promise<{ receipt: ExcerptReceipt; removed: boolean }> {
  const receipt = await storeExcerpt({ ...from.request, pageId });
  try {
    const page = await notesClient.loadPage(from.pageId);
    const card = page.blocks.find((block) => block.id === from.blockId);
    if (!card) return { receipt, removed: true };
    if (page.edges.some((edge) => edge.from_block_id === card.id || edge.to_block_id === card.id)) {
      return { receipt, removed: false };
    }
    await notesClient.savePagePatch({
      pageId: from.pageId,
      viewport: null,
      upsertBlocks: [],
      deleteBlockIds: [card.id],
      upsertEdges: [],
      deleteEdgeIds: [],
      expectedDeletes: { blocks: { [card.id]: card.updated_at }, edges: {} },
      sourceViewId: null,
    });
    if (!isTauriRuntime()) publishNotesPageChanged(from.pageId);
    return { receipt, removed: true };
  } catch {
    return { receipt, removed: false };
  }
}

/** Shows a block on a canvas. Returns whether that canvas displays the page. */
type NotesBlockListener = (pageId: string, blockId: string) => boolean;
const blockListeners = new Set<NotesBlockListener>();
let pendingBlock: { pageId: string; blockId: string } | null = null;

/** Centers a block on every canvas showing its page, or on the next one to open it. */
export function requestNotesBlock(pageId: string, blockId: string): void {
  let shown = false;
  for (const listener of blockListeners) shown = listener(pageId, blockId) || shown;
  pendingBlock = shown ? null : { pageId, blockId };
}

export function takePendingNotesBlock(pageId: string): string | null {
  if (pendingBlock?.pageId !== pageId) return null;
  const { blockId } = pendingBlock;
  pendingBlock = null;
  return blockId;
}

export function subscribeNotesBlock(listener: NotesBlockListener): () => void {
  blockListeners.add(listener);
  return () => {
    blockListeners.delete(listener);
  };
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
  // Page changes also follow a rename, deletion or excerpt. Only the writer knows the origin.
  emitNotesToast({ kind: 'success', messageKey: 'notes.snapshot_sent' });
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
