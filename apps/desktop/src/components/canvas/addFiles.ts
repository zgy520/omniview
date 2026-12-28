import type { CanvasBlockDto, NotePageSnapshot } from '../../generated/core';
import {
  emitNotesToast,
  getActiveNotesPageId,
  publishNotesPageChanged,
  setActiveNotesPageId,
  type ExcerptReceipt,
  type NotesDefaultTitles,
} from '../../services/notesBridge';
import { notesClient } from '../../services/notesClient';
import { getLargeMediaThresholdBytes } from '../../services/phase2Prefs';
import { isTauriRuntime } from '../../services/transport';
import { classifyMediaKind } from './blockSchemas';
import { makeId } from './canvasGeometry';
import { fileBlockContent, type FileBlockContent } from './fileBlocks';

/** Every picture is copied into the library, so one click must not take in a whole photo archive. */
export const MAX_FILES_AT_ONCE = 100;
const COLUMNS = 4;
const GAP = 32;
/** Pictures take their own shape once loaded, up to this size. */
const PICTURE_SLOT = { w: 480, h: 420 };

async function openPage(pageId: string | null, defaults: NotesDefaultTitles): Promise<NotePageSnapshot> {
  if (pageId) {
    const tree = await notesClient.listTree();
    if (tree.pages.some((page) => page.id === pageId)) return notesClient.loadPage(pageId);
  }
  return notesClient.ensureDefaultPage(defaults);
}

async function readFile(pageId: string, uri: string): Promise<FileBlockContent & { uri: string }> {
  const probe = await notesClient.probeFileUri(uri);
  const kind = classifyMediaKind(probe.mime, probe.title);
  if (kind === 'file') return { ...fileBlockContent(probe, null), uri: probe.uri };
  const large = kind !== 'image' && probe.size_bytes > getLargeMediaThresholdBytes();
  // A picture the library refuses, such as a very large one, still gets a card.
  const stored = await notesClient
    .ingestFileUri({ pageId, uri: probe.uri, mode: large ? 'linked' : 'managed', mime: probe.mime })
    .catch(() => null);
  return { ...fileBlockContent(probe, stored?.attachment ?? null), uri: probe.uri };
}

async function place(
  uris: readonly string[], skipped: number, defaults: NotesDefaultTitles, target: string | null,
): Promise<ExcerptReceipt | null> {
  const page = await openPage(target, defaults);
  const pageId = page.page.id;
  let zIndex = page.blocks.reduce((max, block) => Math.max(max, block.z_index), 0);
  let x = 80;
  let y = page.blocks.length ? Math.ceil((Math.max(...page.blocks.map((b) => b.y + b.h)) + GAP) / 8) * 8 : 80;
  let rowHeight = 0;
  const blocks: CanvasBlockDto[] = [];
  let failed = 0;
  for (const uri of uris) {
    let file: Awaited<ReturnType<typeof readFile>>;
    try {
      file = await readFile(pageId, uri);
    } catch {
      failed += 1;
      continue;
    }
    if (blocks.length > 0 && blocks.length % COLUMNS === 0) {
      x = 80;
      y += rowHeight + GAP;
      rowHeight = 0;
    }
    const slot = file.type === 'image' ? PICTURE_SLOT : file;
    blocks.push({
      id: makeId('blk'), page_id: pageId, block_type: file.type, x, y, w: file.w, h: file.h, z_index: ++zIndex,
      payload_json: JSON.stringify(file.payload), attachment_ids: file.attachmentIds,
      file_id: null, canonical_key: null, source_uri: file.uri, anchor_json: null, source_missing: false,
      fallback_text: null, schema_version: 1, updated_at: Date.now(),
    });
    x += slot.w + GAP;
    rowHeight = Math.max(rowHeight, slot.h);
  }
  if (blocks.length === 0) return null;
  await notesClient.savePagePatch({
    pageId, viewport: null, upsertBlocks: blocks, deleteBlockIds: [], upsertEdges: [], deleteEdgeIds: [], sourceViewId: null,
  });
  setActiveNotesPageId(pageId);
  if (!isTauriRuntime()) publishNotesPageChanged(pageId);
  return {
    pageId,
    blockIds: blocks.map((block) => block.id),
    files: { added: blocks.length, skipped: skipped + failed },
    again: async (nextPage) => {
      const receipt = await place(uris, skipped, defaults, nextPage);
      if (!receipt) throw new Error('files_unavailable');
      return receipt;
    },
  };
}

/**
 * Adds files to the page that receives excerpts, below what is there, by the same rules as
 * dropping them on a canvas. Large audio and video are linked instead of asking. Returns false
 * when nothing could be added.
 */
export async function addFilesToCanvas(
  entries: readonly { uri: string; isDir: boolean }[], defaults: NotesDefaultTitles,
): Promise<boolean> {
  const files = entries.filter((entry) => !entry.isDir).slice(0, MAX_FILES_AT_ONCE);
  const receipt = files.length === 0 ? null
    : await place(files.map((file) => file.uri), entries.length - files.length, defaults, getActiveNotesPageId());
  if (receipt) emitNotesToast({ kind: 'success', messageKey: 'notes.excerpt_sent', excerpt: receipt });
  return receipt !== null;
}
