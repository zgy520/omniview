import { invoke } from '@tauri-apps/api/core';
import type { CanvasBlockDto } from '../generated/core';
import { notesClient } from './notesClient';

const NOTES_CHANGED_STORAGE_KEY = 'omniview:notes-page-changed';
const ACTIVE_NOTES_PAGE_KEY = 'omniview:active-notes-page-id';
const ACTIVE_EXPLORER_DIR_KEY = 'omniview:active-explorer-dir-uri';

export interface NotesToastPayload {
  kind: 'success' | 'error';
  messageKey: 'notes.excerpt_sent' | 'notes.excerpt_failed';
}

export interface NotesDefaultTitles {
  defaultNotebookTitle: string;
  defaultSectionTitle: string;
  defaultPageTitle: string;
}

let activeNotesPageId: string | null = null;
let activeExplorerDirUri: string | null = null;
type NotesPageChangeListener = (pageId: string, sourceViewId?: string) => void;
const pageChangeListeners = new Set<NotesPageChangeListener>();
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

export function publishNotesPageChanged(pageId: string, sourceViewId?: string): void {
  for (const listener of pageChangeListeners) {
    listener(pageId, sourceViewId);
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(
        NOTES_CHANGED_STORAGE_KEY,
        JSON.stringify({ pageId, sourceViewId: sourceViewId ?? null, ts: Date.now() }),
      );
    }
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

export function subscribeNotesPageChanged(listener: NotesPageChangeListener): () => void {
  pageChangeListeners.add(listener);
  const onStorage = (ev: StorageEvent) => {
    if (ev.key !== NOTES_CHANGED_STORAGE_KEY || !ev.newValue) return;
    try {
      const parsed = JSON.parse(ev.newValue) as { pageId?: unknown; sourceViewId?: unknown };
      if (typeof parsed.pageId === 'string' && parsed.pageId) {
        listener(
          parsed.pageId,
          typeof parsed.sourceViewId === 'string' ? parsed.sourceViewId : undefined,
        );
      }
    } catch {
      // ignore malformed event payload
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage);
  }
  return () => {
    pageChangeListeners.delete(listener);
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', onStorage);
    }
  };
}

function makeBlockId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function nextSlotPosition(existing: readonly CanvasBlockDto[]): { x: number; y: number; z: number } {
  const maxZ = existing.reduce((m, b) => Math.max(m, b.z_index), 0);
  if (existing.length === 0) return { x: 80, y: 80, z: maxZ + 1 };
  const maxY = existing.reduce((m, b) => Math.max(m, b.y + b.h), 0);
  return { x: 80, y: Math.round((maxY + 32) / 8) * 8, z: maxZ + 1 };
}

export async function resolveTargetPageId(defaults: NotesDefaultTitles): Promise<string> {
  const shared = getActiveNotesPageId();
  if (shared) {
    try {
      await notesClient.loadPage(shared);
      return shared;
    } catch {
      setActiveNotesPageId(null);
    }
  }
  const ensured = await notesClient.ensureDefaultPage(defaults);
  setActiveNotesPageId(ensured.page.id);
  return ensured.page.id;
}

/**
 * Low-coupling cross-pillar helper (zero static imports of `components/canvas/`).
 * Appends an `AnchorCoordinate`-backed `doc_ref` excerpt card to the active or default canvas page.
 */
export async function appendDocRefToCanvas(args: {
  title: string;
  sourceUri: string;
  viewerKind?: string;
  excerpt: string;
  lineHint?: number | null;
  anchorJson?: string | null;
  defaults: NotesDefaultTitles;
}): Promise<string> {
  try {
    const pageId = await resolveTargetPageId(args.defaults);
    const snap = await notesClient.loadPage(pageId);
    const pos = nextSlotPosition(snap.blocks);
    const block: CanvasBlockDto = {
      id: makeBlockId('ref'),
      page_id: pageId,
      block_type: 'doc_ref',
      x: pos.x,
      y: pos.y,
      w: 300,
      h: 156,
      z_index: pos.z,
      payload_json: JSON.stringify({
        title: args.title,
        sourceUri: args.sourceUri,
        viewerKind: args.viewerKind ?? 'text',
        excerpt: args.excerpt,
        lineHint: args.lineHint ?? null,
      }),
      source_uri: args.sourceUri,
      anchor_json: args.anchorJson ?? null,
      fallback_text: args.excerpt,
      schema_version: 1,
      updated_at: Date.now(),
    };
    await notesClient.savePagePatch({
      pageId,
      viewport: null,
      upsertBlocks: [block],
      deleteBlockIds: [],
      upsertEdges: [],
      deleteEdgeIds: [],
    });
    publishNotesPageChanged(pageId);
    emitNotesToast({ kind: 'success', messageKey: 'notes.excerpt_sent' });
    return pageId;
  } catch (err) {
    emitNotesToast({ kind: 'error', messageKey: 'notes.excerpt_failed' });
    throw err;
  }
}

/**
 * Sends raw PNG bytes (ZERO JSON Base64) from Snapshot Studio straight into
 * the BLAKE3 CAS store and appends an `image` block to the active/default canvas page.
 */
export async function appendSnapshotToCanvas(args: {
  pngBytes: Uint8Array;
  defaults: NotesDefaultTitles;
}): Promise<string> {
  const pageId = await resolveTargetPageId(args.defaults);
  const snap = await notesClient.loadPage(pageId);
  const pos = nextSlotPosition(snap.blocks);
  const res = await notesClient.ingestAttachment(pageId, 'image/png', args.pngBytes);
  const block: CanvasBlockDto = {
    id: makeBlockId('img'),
    page_id: pageId,
    block_type: 'image',
    x: pos.x,
    y: pos.y,
    w: 340,
    h: 260,
    z_index: pos.z,
    payload_json: JSON.stringify({
      attachmentId: res.attachment.id,
      mime: res.attachment.mime,
      caption: '',
      rotation: 0,
    }),
    source_uri: null,
    anchor_json: null,
    fallback_text: null,
    schema_version: 1,
    updated_at: Date.now(),
  };
  await notesClient.savePagePatch({
    pageId,
    viewport: null,
    upsertBlocks: [block],
    deleteBlockIds: [],
    upsertEdges: [],
    deleteEdgeIds: [],
  });
  publishNotesPageChanged(pageId);
  return pageId;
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
