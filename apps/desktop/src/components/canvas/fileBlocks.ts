import type { NotesIngestAttachmentResult, NotesProbeFileResult } from '../../generated/core';
import { classifyMediaKind } from './blockSchemas';

export interface FileBlockContent {
  type: 'image' | 'audio' | 'video' | 'file';
  payload: Record<string, unknown>;
  w: number;
  h: number;
  attachmentIds: string[];
}

/** The block for a file on disk: a picture or player if it was stored or linked, else a file card. */
export function fileBlockContent(
  probe: NotesProbeFileResult,
  stored: NotesIngestAttachmentResult['attachment'] | null,
): FileBlockContent {
  const kind = stored ? classifyMediaKind(probe.mime, probe.title) : 'file';
  if (!stored || kind === 'file') {
    const dot = probe.title.lastIndexOf('.');
    const ext = dot > 0 ? probe.title.slice(dot + 1).toLowerCase() : '';
    return {
      type: 'file', payload: { title: probe.title, ext, sizeBytes: probe.size_bytes }, w: 260, h: 120, attachmentIds: [],
    };
  }
  const attachmentIds = [stored.id];
  if (kind === 'image') {
    const payload = { attachmentId: stored.id, mime: stored.mime, caption: '', rotation: 0, autoSizePending: true };
    return { type: kind, payload, w: 360, h: 240, attachmentIds };
  }
  const payload = {
    attachmentId: stored.id, title: probe.title, mime: stored.mime, storageMode: stored.storage_mode,
    sizeBytes: probe.size_bytes, timestamps: [],
  };
  return kind === 'audio'
    ? { type: kind, payload, w: 300, h: 180, attachmentIds }
    : { type: kind, payload, w: 340, h: 260, attachmentIds };
}
