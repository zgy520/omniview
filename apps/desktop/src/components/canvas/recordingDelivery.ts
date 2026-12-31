import type { CanvasBlockDto, NotesIngestAttachmentResult } from '../../generated/core';
import { notesClient } from '../../services/notesClient';
import {
  emitNotesToast,
  getActiveNotesPageId,
  publishNotesPageChanged,
  type ExcerptReceipt,
  type NotesDefaultTitles,
} from '../../services/notesBridge';
import { isTauriRuntime } from '../../services/transport';
import { registerDirtyGuard } from '../../utils/dirtyGuardRegistry';
import { notesErrorDetail } from './canvasConflict';
import { makeId, SNAP_GRID } from './canvasGeometry';

export interface FinishedRecording {
  pageId: string;
  pageTitle: string;
  title: string;
  bytes: Uint8Array;
  mime: string;
  x: number;
  y: number;
  zIndex: number;
  /** Names for a page made because none is left to put the recording on. */
  defaults: NotesDefaultTitles;
  /** Places the block on the open canvas. Returns false once that canvas is gone. */
  insert: (block: CanvasBlockDto) => boolean;
}

const undelivered = new Map<string, Set<() => Promise<boolean>>>();
const MAX_MANAGED_BYTES = 64 * 1024 * 1024;
const GAP = 32;

function isPermanentRecordingError(err: unknown): boolean {
  const detail = notesErrorDetail(err);
  return (
    detail.includes('attachment_exceeds_managed_limit') ||
    detail.includes('empty_attachment_payload')
  );
}

function recordingBlock(
  rec: FinishedRecording,
  { attachment }: NotesIngestAttachmentResult,
  at: { id: string; pageId: string; x: number; y: number; zIndex: number },
): CanvasBlockDto {
  return {
    id: at.id,
    page_id: at.pageId,
    block_type: 'audio',
    x: at.x,
    y: at.y,
    w: 300,
    h: 170,
    z_index: at.zIndex,
    payload_json: JSON.stringify({
      attachmentId: attachment.id,
      title: rec.title,
      mime: attachment.mime,
      storageMode: attachment.storage_mode,
      sizeBytes: attachment.size_bytes,
      timestamps: [],
    }),
    attachment_ids: [attachment.id],
    file_id: null,
    canonical_key: null,
    source_uri: null,
    anchor_json: null,
    source_missing: false,
    fallback_text: null,
    schema_version: 1,
    updated_at: Date.now(),
  };
}

async function writeBlock(block: CanvasBlockDto): Promise<void> {
  await notesClient.savePagePatch({
    pageId: block.page_id,
    viewport: null,
    upsertBlocks: [block],
    deleteBlockIds: [],
    upsertEdges: [],
    deleteEdgeIds: [],
    sourceViewId: null,
  });
  if (!isTauriRuntime()) publishNotesPageChanged(block.page_id);
}

/** Puts the recording below what is on another page. */
async function storeOnPage(rec: FinishedRecording, pageId: string): Promise<ExcerptReceipt> {
  const stored = await notesClient.ingestAttachment(pageId, rec.mime, rec.bytes);
  const { blocks } = await notesClient.loadPage(pageId);
  const bottom = Math.max(...blocks.map((b) => b.y + b.h));
  const block = recordingBlock(rec, stored, {
    id: makeId('blk'),
    pageId,
    x: blocks.length ? Math.min(...blocks.map((b) => b.x)) : 80,
    y: blocks.length ? Math.ceil((bottom + GAP) / SNAP_GRID) * SNAP_GRID : 80,
    zIndex: blocks.reduce((m, b) => Math.max(m, b.z_index), 0) + 1,
  });
  await writeBlock(block);
  return {
    pageId,
    blockIds: [block.id],
    files: { added: 1, skipped: 0 },
    again: (next) => storeOnPage(rec, next),
  };
}

/** The page the user is on, unless that is the deleted one. */
async function remainingPage(rec: FinishedRecording): Promise<string> {
  const active = getActiveNotesPageId();
  if (active && active !== rec.pageId) {
    const { pages } = await notesClient.listTree();
    if (pages.some((page) => page.id === active)) return active;
  }
  return (await notesClient.ensureDefaultPage(rec.defaults)).page.id;
}

/**
 * Stores a finished recording on the page it was made on, even if the user has moved on. Once
 * that page is deleted it goes to the page now open, and a notice says so.
 * A recording cannot be repeated: if storing fails it stays in memory, quitting asks about
 * it, and opening the page again retries.
 */
export async function deliverRecording(rec: FinishedRecording): Promise<boolean> {
  if (rec.bytes.byteLength === 0 || rec.bytes.byteLength > MAX_MANAGED_BYTES) {
    emitNotesToast({ kind: 'error', messageKey: 'notes.record_failed' });
    return false;
  }
  const id = makeId('blk');
  let stored: NotesIngestAttachmentResult | null = null;
  let running: Promise<boolean> | null = null;

  const storeOnOwnPage = async () => {
    stored ??= await notesClient.ingestAttachment(rec.pageId, rec.mime, rec.bytes);
    const block = recordingBlock(rec, stored, { id, ...rec });
    if (!rec.insert(block)) await writeBlock(block);
  };

  const attempt = async (): Promise<boolean> => {
    try {
      try {
        await storeOnOwnPage();
      } catch (err) {
        if (notesErrorDetail(err) !== 'note_page_not_found') throw err;
        const receipt = await storeOnPage(rec, await remainingPage(rec));
        emitNotesToast({ kind: 'success', messageKey: 'notes.excerpt_sent', excerpt: receipt });
      }
      release();
      return true;
    } catch (err) {
      emitNotesToast({ kind: 'error', messageKey: 'notes.record_failed' });
      if (isPermanentRecordingError(err)) {
        release();
      }
      return false;
    }
  };
  const deliver = (): Promise<boolean> =>
    (running ??= attempt().finally(() => { running = null; }));

  const waiting = undelivered.get(rec.pageId) ?? new Set();
  waiting.add(deliver);
  undelivered.set(rec.pageId, waiting);
  // Its own guard: the canvas view may already show another page, or be closed.
  const unregister = registerDirtyGuard({
    viewId: `recording:${id}`,
    isDirty: () => true,
    getTitle: () => rec.pageTitle,
    save: deliver,
    discard: () => release(),
  });
  function release() {
    waiting.delete(deliver);
    if (waiting.size === 0) undelivered.delete(rec.pageId);
    unregister();
  }
  return deliver();
}

export function retryRecordings(pageId: string): void {
  for (const deliver of [...(undelivered.get(pageId) ?? [])]) void deliver();
}
