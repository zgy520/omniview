import { memo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CanvasBlockDto } from '../../generated/core';
import { IconLock } from '../Icons';
import { blockSupportsInlineEdit } from './blockRegistry';
import {
  canvasColor,
  isBlockLocked,
  isLineShape,
  parseShapePayload,
  patchJson,
  strokeWidthToPx,
} from './blockSchemas';
import { isFrame } from './canvasFrames';
import { analyzeEmptyTextClearance, type PortSide } from './canvasGeometry';
import { CanvasFrame } from './CanvasFrame';
import { CanvasPorts } from './CanvasPorts';
import { CanvasResizeHandles } from './CanvasResizeHandles';
import { RESIZE_HANDLES, type ResizeHandle } from './canvasTransform';
import { effectiveTextBorderStyle, isBlankNote, parseTextPayload } from './textPayload';

export const TEXT_RESIZE_HANDLES: readonly ResizeHandle[] = ['w'];
export const BOX_RESIZE_HANDLES: readonly ResizeHandle[] = ['n', 'e', 's', 'w', 'ne', 'sw', 'nw'];
export const TABLE_RESIZE_HANDLES: readonly ResizeHandle[] = ['w', 'e'];
export const KNOWN_BLOCK_TYPES = new Set([
  'text',
  'image',
  'link',
  'audio',
  'video',
  'file',
  'doc_ref',
  'shape',
  'table',
]);

export interface CanvasBlockRenderState {
  selected: boolean;
  alone: boolean;
  editing: boolean;
  connecting: boolean;
  connected: boolean;
  searchMatch?: 'active' | 'match';
  mediaKey: string;
  lowDetail?: boolean;
}

export type CanvasBlockRenderer = (
  block: CanvasBlockDto,
  state: CanvasBlockRenderState,
  hovered: boolean,
  onHover: (hovered: boolean) => void,
) => ReactNode;

export const CanvasBlockItem = memo(function CanvasBlockItem({
  block,
  render,
  ...state
}: CanvasBlockRenderState & {
  block: CanvasBlockDto;
  render: CanvasBlockRenderer;
}) {
  const [hovered, setHovered] = useState(false);
  return render(block, state, hovered, setHovered);
});

export interface CanvasBlockContentProps {
  block: CanvasBlockDto;
  selected: boolean;
  editing: boolean;
  isEphemeralEmpty: boolean;
  suppressPlaceholder: boolean;
  render: (props: Omit<CanvasBlockContentProps, 'render'>) => ReactNode;
}

function sameContent(a: CanvasBlockContentProps, b: CanvasBlockContentProps): boolean {
  if (
    a.render !== b.render ||
    a.selected !== b.selected ||
    a.editing !== b.editing ||
    a.isEphemeralEmpty !== b.isEphemeralEmpty ||
    a.suppressPlaceholder !== b.suppressPlaceholder
  ) {
    return false;
  }
  const [p, q] = [a.block, b.block];
  return (
    p === q ||
    (p.id === q.id &&
      p.block_type === q.block_type &&
      p.payload_json === q.payload_json &&
      p.w === q.w &&
      p.h === q.h &&
      p.source_uri === q.source_uri &&
      p.source_missing === q.source_missing &&
      p.canonical_key === q.canonical_key &&
      p.file_id === q.file_id &&
      p.anchor_json === q.anchor_json &&
      p.fallback_text === q.fallback_text &&
      p.schema_version === q.schema_version)
  );
}

export const CanvasBlockContent = memo(function CanvasBlockContent({
  render,
  ...props
}: CanvasBlockContentProps) {
  return render(props);
}, sameContent);

export interface CanvasStageBlockProps {
  block: CanvasBlockDto;
  allBlocks: readonly CanvasBlockDto[];
  state: CanvasBlockRenderState;
  hovered: boolean;
  isEphemeralEmpty: boolean;
  /** Low-zoom overview LOD: renders compact outline card instead of full rich block DOM. */
  lowDetail?: boolean;
  onHover: (hovered: boolean) => void;
  onBeginDrag: (e: React.MouseEvent, block: CanvasBlockDto, opts?: { forceMove?: boolean }) => void;
  onBeginResize: (e: React.MouseEvent, block: CanvasBlockDto, handle: ResizeHandle) => void;
  onBeginLineEndDrag: (e: React.MouseEvent, block: CanvasBlockDto, end: 'from' | 'to') => void;
  onBeginConnect: (e: React.MouseEvent, block: CanvasBlockDto, side: PortSide) => void;
  onSelectForEdit: (blockId: string) => void;
  onExitEdit: (blockId: string) => void;
  onUpdatePayload: (blockId: string, nextPayloadJson: string) => void;
  renderContent: CanvasBlockContentProps['render'];
}

export function CanvasStageBlock({
  block,
  allBlocks,
  state,
  hovered,
  isEphemeralEmpty,
  lowDetail = false,
  onHover,
  onBeginDrag,
  onBeginResize,
  onBeginLineEndDrag,
  onBeginConnect,
  onSelectForEdit,
  onExitEdit,
  onUpdatePayload,
  renderContent,
}: CanvasStageBlockProps) {
  const { t } = useTranslation('common');
  const { selected, alone, editing, connecting, connected, searchMatch, mediaKey } = state;
  const locked = isBlockLocked(block.payload_json);
  const isTextBlock = block.block_type === 'text';
  const isImageBlock = block.block_type === 'image';
  const textPayload = isTextBlock ? parseTextPayload(block.payload_json) : null;
  const textBg = textPayload?.bg ?? 'default';
  const effectiveBorderStyle = textPayload
    ? effectiveTextBorderStyle(textPayload, connected)
    : 'none';
  const hasTextBorder = Boolean(isTextBlock && effectiveBorderStyle !== 'none');
  const textSharp = Boolean(isTextBlock && textPayload?.cornerStyle === 'sharp');
  const isEmptyBlankNote = Boolean(
    isTextBlock &&
      editing &&
      textBg === 'default' &&
      !hasTextBorder &&
      textPayload?.doc.content.length === 0,
  );
  const emptyClearance = isEmptyBlankNote
    ? analyzeEmptyTextClearance(block, allBlocks as CanvasBlockDto[])
    : null;
  const isShapeBlock = block.block_type === 'shape';
  const isTableBlock = block.block_type === 'table';
  const isLine = isShapeBlock && isLineShape(parseShapePayload(block.payload_json).kind);
  const borderlessRest =
    (isTextBlock && textBg === 'default' && !hasTextBorder) || isImageBlock || isShapeBlock;
  // Hovering a picture must not cover it with grips.
  const grips = !locked && (selected || editing || (hovered && !isImageBlock));
  const ports = (selected && !editing) || connecting;
  if (isFrame(block)) {
    return (
      <CanvasFrame
        key={block.id}
        block={block}
        selected={selected}
        editing={editing}
        locked={locked}
        searchMatch={searchMatch}
        onDragStart={(ev) => onBeginDrag(ev, block)}
        onStartEdit={() => onSelectForEdit(block.id)}
        onChangeTitle={(title) =>
          onUpdatePayload(block.id, patchJson(block.payload_json, { title }))
        }
        onExitEdit={() => onExitEdit(block.id)}
      >
        {alone && !locked && (
          <CanvasResizeHandles
            handles={RESIZE_HANDLES}
            onStart={(ev, handle) => onBeginResize(ev, block, handle)}
          />
        )}
        {ports && <CanvasPorts block={block} onStart={(ev, side) => onBeginConnect(ev, block, side)} />}
      </CanvasFrame>
    );
  }
  const testId = KNOWN_BLOCK_TYPES.has(block.block_type)
    ? `canvas-block-${block.block_type}`
    : 'canvas-block-unknown';

  return (
    <div
      key={block.id}
      data-testid={testId}
      data-block-id={block.id}
      data-search-match={searchMatch}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
      onMouseDown={(ev) => onBeginDrag(ev, block)}
      onDoubleClick={(ev) => {
        ev.stopPropagation();
        if (!isLine && !locked && blockSupportsInlineEdit(block.block_type)) {
          onSelectForEdit(block.id);
        }
      }}
      style={
        isTextBlock
          ? {
              position: 'absolute',
              left: block.x,
              top: block.y,
              width: emptyClearance ? emptyClearance.visualWidth : block.w,
              minHeight:
                textPayload?.verticalAlign && textPayload.verticalAlign !== 'top'
                  ? Math.max(36, block.h)
                  : 36,
              height: 'auto',
              zIndex: editing ? Math.max(block.z_index, 999) : block.z_index,
              ...(hasTextBorder && !isEmptyBlankNote
                ? {
                    borderStyle: effectiveBorderStyle,
                    borderWidth: strokeWidthToPx(textPayload!.borderWidth ?? 'thin'),
                    borderColor: selected
                      ? 'var(--ov-log-info)'
                      : canvasColor(textPayload!.borderColor ?? 'default', 'var(--ov-border)'),
                  }
                : {}),
            }
          : {
              position: 'absolute',
              left: block.x,
              top: block.y,
              width: block.w,
              height: block.h,
              zIndex: block.z_index,
            }
      }
      className={`group flex flex-col border ${
        // Only the line itself or the visible picture takes the mouse, not transparent margins around it.
        isLine || isImageBlock ? 'pointer-events-none' : 'pointer-events-auto'
      } ${isImageBlock ? 'select-none' : ''} ${
        !editing && !locked && !isLine && !isImageBlock ? 'cursor-grab active:cursor-grabbing' : ''
      } ${
        isEmptyBlankNote
          ? 'rounded-lg border-transparent bg-transparent shadow-none'
          : isTextBlock && editing
            ? textBg === 'default' && !hasTextBorder
              ? `${textSharp ? 'rounded-none' : 'rounded-lg'} border-[var(--ov-border-subtle)] bg-transparent shadow-none`
              : `${textSharp ? 'rounded-none' : 'rounded-xl'} ${hasTextBorder ? 'border-[var(--ov-border)]/80 bg-[var(--ov-surface)]/95' : 'border-[var(--ov-border)]/60 bg-[var(--ov-surface)]/40'} shadow-xs`
            : selected
              ? isLine
                ? 'border-transparent bg-transparent shadow-none'
                : isImageBlock || isShapeBlock
                  ? 'rounded-lg border-[var(--ov-log-info)]/70 bg-transparent shadow-none'
                  : `${textSharp ? 'rounded-none' : 'rounded-xl'} border-[var(--ov-log-info)]/70 bg-[var(--ov-surface)]/95 shadow-sm`
              : searchMatch
                ? `${textSharp ? 'rounded-none' : 'rounded-xl'} border-[var(--ov-log-warn)] bg-[var(--ov-surface)] shadow-sm ring-1 ring-[var(--ov-log-warn)]`
                : borderlessRest
                  ? isTextBlock
                    ? `${textSharp ? 'rounded-none' : 'rounded-lg'} border-transparent bg-transparent shadow-none hover:border-[var(--ov-border-subtle)]`
                    : 'rounded-lg border-transparent bg-transparent shadow-none hover:border-[var(--ov-border)]/60'
                  : `${textSharp ? 'rounded-none' : 'rounded-xl'} border-[var(--ov-border)]/80 bg-[var(--ov-surface)] shadow-xs`
      }`}
    >
      {locked && (
        <span
          data-testid="canvas-block-lock-badge"
          aria-label={t('notes.locked_badge')}
          title={t('notes.locked_badge')}
          className={`pointer-events-none absolute -top-2.5 end-1.5 z-10 inline-flex h-5 w-5 items-center justify-center rounded-full border border-[var(--ov-border)] bg-[var(--ov-bg)] text-[var(--ov-muted)] shadow-xs transition-opacity ${
            selected ? 'opacity-100' : 'opacity-70 group-hover:opacity-100'
          }`}
        >
          <IconLock size={11} />
        </span>
      )}
      {!isLine && grips && (
        <button
          type="button"
          data-testid="canvas-block-drag-handle"
          aria-label={t('notes.drag_container')}
          title={t('notes.drag_container')}
          style={{ transformOrigin: '0% 100%', scale: 'var(--canvas-grip-scale, 1)' }}
          onMouseDown={(ev) => {
            ev.preventDefault();
            onBeginDrag(ev, block, { forceMove: true });
          }}
          // While it only shows on hover, an invisible strip bridges the gap to the block and the
          // rounded corners. Without it the handle vanished on the way there.
          className={`pointer-events-auto absolute start-1.5 bottom-full mb-1.5 z-10 inline-flex h-5 w-9 cursor-grab items-center justify-center rounded-md border border-[var(--ov-border)] bg-[var(--ov-bg)]/95 text-[var(--ov-muted)] shadow-xs hover:border-[var(--ov-log-info)]/60 hover:text-[var(--ov-fg)] active:cursor-grabbing ${
            selected || editing
              ? ''
              : "before:absolute before:-inset-x-px before:top-[calc(100%-6px)] before:h-[calc(6px+8px/var(--canvas-grip-scale,1))] before:content-['']"
          }`}
        >
          <svg width="14" height="8" viewBox="0 0 14 8" fill="currentColor" aria-hidden="true">
            <circle cx="2" cy="2" r="1.2" />
            <circle cx="7" cy="2" r="1.2" />
            <circle cx="12" cy="2" r="1.2" />
            <circle cx="2" cy="6" r="1.2" />
            <circle cx="7" cy="6" r="1.2" />
            <circle cx="12" cy="6" r="1.2" />
          </svg>
        </button>
      )}
      <div
        key={mediaKey}
        className={
          isTextBlock
            ? 'flex min-h-[32px] min-w-0 flex-1 flex-col rounded-xl'
            : isShapeBlock
              ? 'flex min-h-0 min-w-0 flex-1 flex-col'
              : 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl'
        }
      >
        {(lowDetail || Boolean(state.lowDetail)) && !selected && !editing && !isLine ? (
          <div
            data-testid="canvas-block-lod"
            className="flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden p-2 text-center"
          >
            <span className="truncate text-[11px] font-medium uppercase tracking-wide text-[var(--ov-muted)]">
              {block.block_type}
            </span>
          </div>
        ) : (
          <CanvasBlockContent
            block={block}
            selected={selected}
            editing={editing}
            isEphemeralEmpty={isEphemeralEmpty && isBlankNote(block.payload_json)}
            suppressPlaceholder={Boolean(emptyClearance?.suppressPlaceholder)}
            render={renderContent}
          />
        )}
      </div>

      {alone && !editing && !locked && !isLine && (
        <CanvasResizeHandles
          handles={
            isTextBlock
              ? TEXT_RESIZE_HANDLES
              : isTableBlock
                ? TABLE_RESIZE_HANDLES
                : BOX_RESIZE_HANDLES
          }
          onStart={(ev, handle) => onBeginResize(ev, block, handle)}
        />
      )}

      {isLine && alone && !locked && (() => {
        const sp = parseShapePayload(block.payload_json);
        return (['from', 'to'] as const).map((end) => {
          const pt = sp[end];
          return (
            <div
              key={end}
              role="presentation"
              data-testid={`canvas-line-end-${end}`}
              onMouseDown={(ev) => onBeginLineEndDrag(ev, block, end)}
              style={{
                left: pt.x * block.w,
                top: pt.y * block.h,
                transform: 'translate(-50%, -50%) scale(var(--canvas-grip-scale, 1))',
              }}
              className="pointer-events-auto absolute h-3.5 w-3.5 cursor-crosshair rounded-full border-2 border-[var(--ov-log-info)] bg-[var(--ov-bg)] shadow-xs"
            />
          );
        });
      })()}

      {isTextBlock && !isEmptyBlankNote && grips && (
        <div
          role="presentation"
          aria-label={t('notes.resize_width')}
          title={t('notes.resize_width')}
          style={{ scale: 'var(--canvas-grip-scale, 1) 1' }}
          onMouseDown={(ev) => onBeginResize(ev, block, 'e')}
          className="group/resize-w absolute top-1 bottom-1 -end-1.5 flex w-3 cursor-ew-resize items-center justify-center"
        >
          <span
            aria-hidden="true"
            className={`h-6 w-[3px] rounded-full bg-[var(--ov-border)] group-hover/resize-w:bg-[var(--ov-log-info)] ${
              editing || selected ? 'opacity-70' : 'opacity-60'
            }`}
          />
        </div>
      )}

      {!isLine && (!isTextBlock || (Boolean(textPayload?.verticalAlign && textPayload.verticalAlign !== 'top') && !editing)) && !isTableBlock && grips && (
        <div
          role="presentation"
          aria-label={t('notes.resize_block')}
          data-testid="canvas-block-resize"
          style={{ transformOrigin: '100% 100%', scale: 'var(--canvas-grip-scale, 1)' }}
          onMouseDown={(ev) => onBeginResize(ev, block, 'se')}
          className={`pointer-events-auto absolute bottom-0 end-0 flex h-4 w-4 cursor-nwse-resize items-end justify-end p-0.5 text-[var(--ov-muted)] hover:text-[var(--ov-fg)] ${
            selected ? 'opacity-90' : 'opacity-60'
          }`}
        >
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" aria-hidden="true">
            <path d="M9 3 3 9M9 6.5 6.5 9" />
          </svg>
        </div>
      )}

      {/* The middle of each edge starts a connector, even over the text width grip. */}
      {!isLine && ports && <CanvasPorts block={block} onStart={(ev, side) => onBeginConnect(ev, block, side)} />}
    </div>
  );
}
