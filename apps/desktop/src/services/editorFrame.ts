import { invoke } from '@tauri-apps/api/core';
import { CORE_COMMANDS, EDITOR_FRAME, type CoreCommandMap, type EditorFrameCommand } from '../generated/core';
import { utf8ByteLength } from '../utils/utf8';

type Request = CoreCommandMap[EditorFrameCommand]['request'];
type Reply<K extends EditorFrameCommand> = CoreCommandMap[K]['response'];

function invalid(): never {
  throw new Error('invalid_editor_frame');
}

function checkSize(bytes: number, limit: number) {
  if (bytes > limit) {
    throw { code: 'INTERNAL_ERROR', params: { reason: 'file_too_large', size_bytes: bytes, limit_bytes: limit }, recoverable: true };
  }
}

// Encode into the final buffer: in particular, never stringify the source or
// allocate a separate encoded copy of a multi-megabyte draft.
function encodeRequest(args: Request): Uint8Array {
  const { content, initialText, ...metadata } = args as Request & { content?: string; initialText?: string | null };
  const text = content ?? initialText ?? '';
  checkSize(text.length, EDITOR_FRAME.maxInput);
  // TextEncoder would silently replace an unpaired UTF-16 surrogate with U+FFFD.
  if (/[\ud800-\udfff]/u.test(text)) invalid();
  const size = utf8ByteLength(text);
  checkSize(size, EDITOR_FRAME.maxInput);
  const encoder = new TextEncoder();
  const meta = encoder.encode(JSON.stringify(metadata));
  checkSize(meta.length, EDITOR_FRAME.maxMetadata);
  const frame = new Uint8Array(12 + meta.length + size);
  const view = new DataView(frame.buffer);
  encoder.encodeInto(EDITOR_FRAME.magic, frame);
  view.setUint32(4, meta.length, true);
  frame.set(meta, 8);
  view.setUint32(8 + meta.length, size, true);
  const result = encoder.encodeInto(text, frame.subarray(12 + meta.length));
  if (result.read !== text.length || result.written !== size) invalid();
  return frame;
}

export function decodeEditorReply<K extends EditorFrameCommand>(command: K, buffer: ArrayBuffer): Reply<K> {
  const bytes = new Uint8Array(buffer);
  checkSize(bytes.length, EDITOR_FRAME.maxOutput);
  const view = new DataView(bytes.buffer);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  if (decoder.decode(bytes.subarray(0, 4)) !== EDITOR_FRAME.magic) invalid();
  let offset = 4;
  function segment(limit: number = EDITOR_FRAME.maxOutput) {
    if (offset + 4 > bytes.length) invalid();
    const length = view.getUint32(offset, true);
    offset += 4;
    if (length > limit || offset + length > bytes.length) invalid();
    const start = offset;
    offset += length;
    return decoder.decode(bytes.subarray(start, offset));
  }
  const result = JSON.parse(segment(EDITOR_FRAME.maxMetadata));
  function fill(target: Record<string, unknown>, key: string) {
    if (target?.[key] !== '') invalid();
    target[key] = segment();
  }
  switch (command) {
    case CORE_COMMANDS.editorOpenFile:
    case CORE_COMMANDS.editorCreateDraft:
      if (typeof result?.draft_id !== 'string' || !result.draft_id) invalid();
      fill(result, 'content');
      break;
    case CORE_COMMANDS.editorSave:
    case CORE_COMMANDS.editorSaveAs:
      if (!Array.isArray(result?.conflict_diff) || !['saved', 'conflict'].includes(result.status)) invalid();
      for (const row of result.conflict_diff) fill(row, 'text');
      break;
    case CORE_COMMANDS.editorDiffWithDisk:
      if (!Array.isArray(result?.rows)) invalid();
      for (const row of result.rows) fill(row, 'text');
      break;
    case CORE_COMMANDS.editorValidateConfig:
      if (!Array.isArray(result?.diagnostics)) invalid();
      for (const diagnostic of result.diagnostics) fill(diagnostic, 'message');
      break;
    case CORE_COMMANDS.editorFormatJson:
      fill(result, 'formatted');
      break;
    case CORE_COMMANDS.editorRenderMarkdownPreview:
      fill(result, 'html');
      break;
    case CORE_COMMANDS.editorWriteRecovery:
      if (result !== null) invalid();
      break;
    default: invalid();
  }
  if (offset !== bytes.length) invalid();
  return result;
}

export async function invokeEditorFrame<K extends EditorFrameCommand>(
  command: K, args: CoreCommandMap[K]['request'],
): Promise<Reply<K>> {
  const reply = await invoke<ArrayBuffer>(command, encodeRequest(args));
  return decodeEditorReply(command, reply);
}
