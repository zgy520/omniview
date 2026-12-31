import type { MutableRefObject, ReactNode } from 'react';
import type { CanvasBlockDto } from '../../generated/core';
import type { ImageCrop } from './blockSchemas';
import { AudioBlock } from './blocks/AudioBlock';
import { DocRefBlock } from './blocks/DocRefBlock';
import { FileCardBlock } from './blocks/FileCardBlock';
import { ImageBlock } from './blocks/ImageBlock';
import { LinkBlock } from './blocks/LinkBlock';
import {
  RichTextBlock,
  type ActiveTextFormats,
  type RichTextEditorHandle,
} from './blocks/RichTextBlock';
import { ShapeBlock } from './blocks/ShapeBlock';
import { TableBlock, type TableUndoHandle } from './blocks/TableBlock';
import { VideoBlock } from './blocks/VideoBlock';
import { fileDisplayName } from '../../utils/directoryUri';
import { parseTablePayload } from './blockSchemas';
import { stripWysiwygInternalMarkup } from './wysiwygMarkdown';

export interface CanvasBlockRenderContext {
  pageId: string;
  block: CanvasBlockDto;
  selected: boolean;
  editing: boolean;
  editorHandleRef?: MutableRefObject<RichTextEditorHandle | null>;
  tableUndoHandleRef?: MutableRefObject<TableUndoHandle | null>;
  isEphemeralEmpty?: boolean;
  suppressPlaceholder?: boolean;
  initialClickPoint?: { x: number; y: number } | null;
  onActiveFormatsChange?: (formats: ActiveTextFormats) => void;
  onCanvasUndo?: () => void;
  onCanvasRedo?: () => void;
  onLocalHistoryChange?: (state: { canUndo: boolean; canRedo: boolean }) => void;
  onChangePayload: (nextJson: string, coalesceKey?: string) => void;
  onExitEdit: () => void;
  onExportTextToFile: (text: string) => void;
  onOpenLightbox: (
    url: string,
    caption: string,
    rotation?: number,
    crop?: ImageCrop,
    naturalWidth?: number,
    naturalHeight?: number,
  ) => void;
  onMediaPlayingChange?: (playing: boolean) => void;
  /** Reports where the caret is on screen after typing or moving it with the keyboard. */
  onRevealCaret?: (caret: { left: number; top: number; right: number; bottom: number }) => void;
  onTablePasteRejected?: () => void;
  onTextTooLarge?: () => void;
  onAutoHeight?: (neededHeight: number) => void;
  onAutoSize?: (width: number, height: number, anchorCenter?: boolean) => void;
  onNaturalImageSize?: (naturalW: number, naturalH: number) => void;
  onPasteInlineImage?: (
    bytes: Uint8Array,
    mime: string,
    title: string,
  ) => Promise<{ attachmentId: string } | null>;
  /** A pasted picture that was stored only after the text edit had ended. */
  onInlineImageAfterEdit?: (attachmentId: string) => void;
  /** Work that a page switch or close has to wait for. */
  onTrackImport?: (work: Promise<void>) => void;
  onRequestInsertMedia?: () => void;
  onRequestInsertLink?: () => void;
  onOpenUri?: (uri: string) => void;
  onOpenWithDefaultApp?: (uri: string) => void;
  onLocateInExplorer?: (uri: string) => void;
  onEditUri?: (uri: string, line?: number) => void;
  onJumpToRef?: (uri: string, anchorJson?: string | null, source?: { canonicalKey?: string | null; excerpt?: string }) => void;
  /** Absent when the card has no address to replace. */
  onRelinkSource?: () => void;
}

export interface CanvasBlockDescriptor {
  type: string;
  supportsInlineEdit?: boolean;
  extractSearchText?: (block: CanvasBlockDto) => string;
  render: (ctx: CanvasBlockRenderContext) => ReactNode;
}

const registry = new Map<string, CanvasBlockDescriptor>();

/**
 * Registers a built-in or plugin canvas block type. Returns an unregister
 * callback so plugins and tests can cleanly detach their block handler.
 */
export function registerCanvasBlock(descriptor: CanvasBlockDescriptor): () => void {
  const prev = registry.get(descriptor.type);
  registry.set(descriptor.type, descriptor);
  return () => {
    if (registry.get(descriptor.type) !== descriptor) return;
    if (prev) {
      registry.set(descriptor.type, prev);
    } else {
      registry.delete(descriptor.type);
    }
  };
}

export function getCanvasBlockDescriptor(blockType: string): CanvasBlockDescriptor | undefined {
  return registry.get(blockType);
}

export function blockSupportsInlineEdit(blockType: string): boolean {
  return Boolean(registry.get(blockType)?.supportsInlineEdit);
}

function readJsonFields(block: CanvasBlockDto, keys: readonly string[]): string {
  try {
    const obj = JSON.parse(block.payload_json) as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of keys) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) parts.push(val);
    }
    return parts.join('\n');
  } catch {
    return '';
  }
}

function readMediaSearchText(block: CanvasBlockDto): string {
  try {
    const obj = JSON.parse(block.payload_json) as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof obj.title === 'string' && obj.title.trim()) parts.push(obj.title);
    if (Array.isArray(obj.timestamps)) {
      for (const ts of obj.timestamps) {
        if (ts && typeof ts === 'object') {
          const rec = ts as Record<string, unknown>;
          if (typeof rec.text === 'string' && rec.text.trim()) parts.push(rec.text);
          if (typeof rec.label === 'string' && rec.label.trim()) parts.push(rec.label);
        }
      }
    }
    return parts.join('\n');
  } catch {
    return '';
  }
}

function genericFallbackSearchText(block: CanvasBlockDto): string {
  try {
    const obj = JSON.parse(block.payload_json) as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ['text', 'title', 'excerpt', 'url', 'note', 'uri', 'caption']) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) {
        parts.push(key === 'text' ? stripWysiwygInternalMarkup(val) : val);
      }
    }
    return parts.join('\n');
  } catch {
    return '';
  }
}

export function extractBlockSearchText(block: CanvasBlockDto): string {
  const parts: string[] = [];
  if (block.fallback_text) parts.push(block.fallback_text);
  // Cards show the name of their file. Its address would match "file" on every one of them.
  if (block.source_uri) parts.push(fileDisplayName(block.source_uri));
  const descriptor = registry.get(block.block_type);
  const extracted = descriptor?.extractSearchText
    ? descriptor.extractSearchText(block)
    : genericFallbackSearchText(block);
  if (extracted) parts.push(extracted);
  return parts.join('\n').toLowerCase();
}

export function renderCanvasBlockContent(
  ctx: CanvasBlockRenderContext,
  unknownFallback: (block: CanvasBlockDto) => ReactNode,
): ReactNode {
  const descriptor = registry.get(ctx.block.block_type);
  if (!descriptor) {
    return unknownFallback(ctx.block);
  }
  return descriptor.render(ctx);
}

// Built-in Phase 2 block registrations
registerCanvasBlock({
  type: 'text',
  supportsInlineEdit: true,
  extractSearchText: (block) => stripWysiwygInternalMarkup(readJsonFields(block, ['text'])),
  render: (ctx) => (
    <RichTextBlock
      pageId={ctx.pageId}
      payloadJson={ctx.block.payload_json}
      editing={ctx.editing}
      isEphemeralEmpty={ctx.isEphemeralEmpty}
      suppressPlaceholder={ctx.suppressPlaceholder}
      editorHandleRef={ctx.editorHandleRef}
      initialClickPoint={ctx.initialClickPoint}
      onActiveFormatsChange={ctx.onActiveFormatsChange}
      onCanvasUndo={ctx.onCanvasUndo}
      onCanvasRedo={ctx.onCanvasRedo}
      onLocalHistoryChange={ctx.onLocalHistoryChange}
      onChangePayload={(next) => ctx.onChangePayload(next)}
      onExitEdit={ctx.onExitEdit}
      onExportToFile={ctx.onExportTextToFile}
      onAutoHeight={ctx.onAutoHeight}
      onRevealCaret={ctx.onRevealCaret}
      onPasteInlineImage={ctx.onPasteInlineImage}
      onInlineImageAfterEdit={ctx.onInlineImageAfterEdit}
      onTrackImport={ctx.onTrackImport}
      onTextTooLarge={ctx.onTextTooLarge}
      onOpenLightbox={(url, caption) => ctx.onOpenLightbox(url, caption, 0)}
      onRequestInsertMedia={ctx.onRequestInsertMedia}
      onRequestInsertLink={ctx.onRequestInsertLink}
    />
  ),
});

// Frames are drawn by the stage: their inside must let the mouse through to the page.
registerCanvasBlock({
  type: 'frame',
  supportsInlineEdit: true,
  extractSearchText: (block) => readJsonFields(block, ['title']),
  render: () => null,
});

registerCanvasBlock({
  type: 'shape',
  supportsInlineEdit: true,
  extractSearchText: (block) => readJsonFields(block, ['text']),
  render: (ctx) => (
    <ShapeBlock
      blockId={ctx.block.id}
      payloadJson={ctx.block.payload_json}
      width={ctx.block.w}
      height={ctx.block.h}
      editing={ctx.editing}
      onChangePayload={(next) => ctx.onChangePayload(next)}
      onExitEdit={ctx.onExitEdit}
    />
  ),
});

registerCanvasBlock({
  type: 'table',
  supportsInlineEdit: true,
  extractSearchText: (block) =>
    parseTablePayload(block.payload_json).rows.map((r) => r.join(' ')).join('\n'),
  render: (ctx) => (
    <TableBlock
      onPasteRejected={ctx.onTablePasteRejected}
      payloadJson={ctx.block.payload_json}
      editing={ctx.editing}
      undoHandleRef={ctx.tableUndoHandleRef}
      onLocalHistoryChange={ctx.onLocalHistoryChange}
      onCanvasUndo={ctx.onCanvasUndo}
      onCanvasRedo={ctx.onCanvasRedo}
      onChangePayload={(next) => ctx.onChangePayload(next)}
      onExitEdit={ctx.onExitEdit}
      onAutoHeight={ctx.onAutoHeight}
    />
  ),
});

registerCanvasBlock({
  type: 'image',
  extractSearchText: (block) => readJsonFields(block, ['caption']),
  render: (ctx) => (
    <ImageBlock
      pageId={ctx.pageId}
      payloadJson={ctx.block.payload_json}
      width={ctx.block.w}
      height={ctx.block.h}
      onSetHeight={ctx.onAutoHeight}
      onSetSize={ctx.onAutoSize}
      selected={ctx.selected}
      sourceMissing={ctx.block.source_missing}
      onRelink={ctx.onRelinkSource}
      onChangePayload={ctx.onChangePayload}
      onOpenLightbox={ctx.onOpenLightbox}
      onNaturalSize={ctx.onNaturalImageSize}
    />
  ),
});

registerCanvasBlock({
  type: 'link',
  supportsInlineEdit: true,
  extractSearchText: (block) => readJsonFields(block, ['title', 'url', 'note']),
  render: (ctx) => (
    <LinkBlock
      payloadJson={ctx.block.payload_json}
      editing={ctx.editing}
      onChangePayload={(next) => ctx.onChangePayload(next)}
      onExitEdit={ctx.onExitEdit}
    />
  ),
});

registerCanvasBlock({
  type: 'audio',
  extractSearchText: readMediaSearchText,
  render: (ctx) => (
    <AudioBlock
      pageId={ctx.pageId}
      payloadJson={ctx.block.payload_json}
      sourceUri={ctx.block.source_uri}
      sourceMissing={ctx.block.source_missing}
      onRelink={ctx.onRelinkSource}
      onChangePayload={(next) => ctx.onChangePayload(next)}
      onOpenWithDefaultApp={ctx.onOpenWithDefaultApp}
      onPlayingChange={ctx.onMediaPlayingChange}
    />
  ),
});

registerCanvasBlock({
  type: 'video',
  extractSearchText: readMediaSearchText,
  render: (ctx) => (
    <VideoBlock
      pageId={ctx.pageId}
      payloadJson={ctx.block.payload_json}
      sourceUri={ctx.block.source_uri}
      sourceMissing={ctx.block.source_missing}
      onRelink={ctx.onRelinkSource}
      onChangePayload={(next) => ctx.onChangePayload(next)}
      onOpenWithDefaultApp={ctx.onOpenWithDefaultApp}
      onPlayingChange={ctx.onMediaPlayingChange}
    />
  ),
});

registerCanvasBlock({
  type: 'file',
  extractSearchText: (block) => readJsonFields(block, ['title']),
  render: (ctx) => (
    <FileCardBlock
      payloadJson={ctx.block.payload_json}
      sourceUri={ctx.block.source_uri}
      sourceMissing={ctx.block.source_missing}
      onRelink={ctx.onRelinkSource}
      onOpenUri={ctx.onOpenUri}
      onOpenWithDefaultApp={ctx.onOpenWithDefaultApp}
      onLocateInExplorer={ctx.onLocateInExplorer}
      onEditUri={(uri) => ctx.onEditUri?.(uri)}
    />
  ),
});

registerCanvasBlock({
  type: 'doc_ref',
  extractSearchText: (block) => readJsonFields(block, ['title', 'excerpt']),
  render: (ctx) => (
    <DocRefBlock
      pageId={ctx.pageId}
      payloadJson={ctx.block.payload_json}
      sourceUri={ctx.block.source_uri}
      sourceMissing={ctx.block.source_missing}
      onRelink={ctx.onRelinkSource}
      anchorJson={ctx.block.anchor_json}
      onJumpToRef={ctx.onJumpToRef && ((uri, anchor) => {
        const excerpt = readJsonFields(ctx.block, ['excerpt']);
        ctx.onJumpToRef?.(uri, anchor, { canonicalKey: ctx.block.canonical_key, excerpt });
      })}
      onLocateInExplorer={ctx.onLocateInExplorer}
      onEditUri={ctx.onEditUri}
    />
  ),
});
