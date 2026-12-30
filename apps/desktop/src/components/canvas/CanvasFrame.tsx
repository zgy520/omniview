import { useEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CanvasBlockDto } from '../../generated/core';
import { IconLock } from '../Icons';
import { canvasColor, canvasTint, parseFramePayload } from './blockSchemas';
import { stackOrder } from './canvasFrames';

export interface CanvasFrameProps {
  block: CanvasBlockDto;
  selected: boolean;
  editing: boolean;
  locked: boolean;
  searchMatch?: 'active' | 'match';
  onDragStart: (ev: MouseEvent) => void;
  onStartEdit: () => void;
  onChangeTitle: (title: string) => void;
  onExitEdit: () => void;
  /** Resize grips and connector dots. */
  children?: ReactNode;
}

const BORDER_STRIPS = [
  'inset-x-3 top-0.5 h-2',
  'inset-x-3 bottom-0.5 h-2',
  'inset-y-3 left-0.5 w-2',
  'inset-y-3 right-0.5 w-2',
];

/**
 * A titled area that carries what lies inside it. Only the title and the border take the
 * mouse, so dragging inside marquee-selects contents and double-clicking adds text (single-click
 * inside does not spawn an empty text box).
 */
export function CanvasFrame({
  block,
  selected,
  editing,
  locked,
  searchMatch,
  onDragStart,
  onStartEdit,
  onChangeTitle,
  onExitEdit,
  children,
}: CanvasFrameProps) {
  const { t } = useTranslation('common');
  const { title, color } = parseFramePayload(block.payload_json);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!editing) return;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [editing]);

  const stroke = selected
    ? 'var(--ov-log-info)'
    : searchMatch
      ? 'var(--ov-log-warn)'
      : canvasColor(color, 'var(--ov-border)');

  return (
    <div
      data-testid="canvas-block-frame"
      data-block-id={block.id}
      data-search-match={searchMatch}
      style={{
        left: block.x,
        top: block.y,
        width: block.w,
        height: block.h,
        zIndex: stackOrder(block),
        borderColor: stroke,
        backgroundColor: canvasTint(color, 8),
      }}
      className="pointer-events-none absolute rounded-xl border-[1.5px]"
    >
      {BORDER_STRIPS.map((strip) => (
        <div
          key={strip}
          role="presentation"
          onMouseDown={onDragStart}
          onDoubleClick={(ev) => ev.stopPropagation()}
          className={`pointer-events-auto absolute cursor-move ${strip}`}
        />
      ))}
      <div
        onMouseDown={editing ? (ev) => ev.stopPropagation() : onDragStart}
        onDoubleClick={(ev) => {
          ev.stopPropagation();
          if (!locked) onStartEdit();
        }}
        style={{ color: canvasColor(color, 'var(--ov-muted)') }}
        className="pointer-events-auto absolute bottom-full start-0 mb-1 flex max-w-full min-w-0 cursor-move items-center gap-1 px-1 text-[13px] font-semibold"
      >
        {locked && (
          <span
            data-testid="canvas-block-lock-badge"
            aria-label={t('notes.locked_badge')}
            title={t('notes.locked_badge')}
            className="shrink-0"
          >
            <IconLock size={11} />
          </span>
        )}
        {editing ? (
          <input
            ref={inputRef}
            type="text"
            data-testid="canvas-frame-title-input"
            aria-label={t('notes.frame_title_placeholder')}
            placeholder={t('notes.frame_title_placeholder')}
            value={title}
            onChange={(ev) => onChangeTitle(ev.target.value)}
            onBlur={onExitEdit}
            onKeyDown={(ev) => {
              if (ev.nativeEvent.isComposing) return;
              if (ev.key !== 'Enter' && ev.key !== 'Escape') return;
              ev.preventDefault();
              ev.stopPropagation();
              onExitEdit();
            }}
            className="ov-input h-6 w-52 min-w-0 max-w-full px-1.5 text-[13px]"
          />
        ) : (
          <span data-testid="canvas-frame-title" title={title} className="min-w-0 truncate">
            {title || t('notes.frame_title_placeholder')}
          </span>
        )}
      </div>
      {children}
    </div>
  );
}
