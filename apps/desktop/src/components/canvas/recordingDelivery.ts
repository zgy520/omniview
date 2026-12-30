import type { CanvasBlockDto, NotesIngestAttachmentResult } from '../../generated/core';
import { notesClient } from '../../services/notesClient';
import { emitNotesToast, publishNotesPageChanged } from '../../services/notesBridge';
import { isTauriRuntime } from '../../services/transport';
import { registerDirtyGuard } from '../../utils/dirtyGuardRegistry';
import { makeId } from './canvasGeometry';

export interface FinishedRecording {
  pageId: string;
  pageTitle: string;
  title: string;
  bytes: Uint8Array;
  mime: string;
  x: number;
  y: number;
  zIndex: number;
  /** Places the block on the open canvas. Returns false once that canvas is gone. */
  insert: (block: CanvasBlockDto) => boolean;
}

const undelivered = new Map<string, Set<() => Promise<boolean>>>();
const MAX_MANAGED_BYTES = 64 * 1024 * 1024;

function isPermanentRecordingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    msg.includes('attachment_exceeds_managed_limit') ||
    msg.includes('empty_attachment_payload')
  );
}

/**
 * Stores a finished recording on the page it was made on, even if the user has moved on.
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

  const attempt = async (): Promise<boolean> => {
    try {
      stored ??= await notesClient.ingestAttachment(rec.pageId, rec.mime, rec.bytes);
      const { attachment } = stored;
      const block: CanvasBlockDto = {
        id,
        page_id: rec.pageId,
        block_type: 'audio',
        x: rec.x,
        y: rec.y,
        w: 300,
        h: 170,
        z_index: rec.zIndex,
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
      if (!rec.insert(block)) {
        await notesClient.savePagePatch({
          pageId: rec.pageId,
          viewport: null,
          upsertBlocks: [block],
          deleteBlockIds: [],
          upsertEdges: [],
          deleteEdgeIds: [],
          sourceViewId: null,
        });
        if (!isTauriRuntime()) publishNotesPageChanged(rec.pageId);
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
