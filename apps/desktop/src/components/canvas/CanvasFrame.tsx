import { useEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CanvasBlockDto } from '../../generated/core';
import { IconLock } from '../Icons';
import { canvasColor, canvasTint, parseFramePayload, strokeWidthToPx } from './blockSchemas';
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
  'inset-x-3 -top-1.5 h-3.5',
  'inset-x-3 -bottom-1.5 h-3.5',
  'inset-y-3 -left-1.5 w-3.5',
  'inset-y-3 -right-1.5 w-3.5',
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
  const { title, color, strokeStyle, strokeWidth, cornerStyle, filled } = parseFramePayload(block.payload_json);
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
        borderStyle: strokeStyle,
        borderWidth: strokeWidthToPx(strokeWidth),
        backgroundColor: filled ? canvasTint(color, 8) : 'transparent',
      }}
      className={`pointer-events-none absolute ${cornerStyle === 'sharp' ? 'rounded-none' : 'rounded-xl'}`}
    >
      {BORDER_STRIPS.map((strip) => (
        <div
          key={strip}
          role="presentation"
          onMouseDown={onDragStart}
          onDoubleClick={(ev) => ev.stopPropagation()}
          className={`pointer-events-auto absolute ${locked ? 'cursor-default' : 'cursor-grab active:cursor-grabbing'} ${strip}`}
        />
      ))}
      <div
        onMouseDown={onDragStart}
        onDoubleClick={(ev) => {
          ev.stopPropagation();
          if (!locked) onStartEdit();
        }}
        style={{ color: canvasColor(color, 'var(--ov-muted)') }}
        className={`pointer-events-auto absolute bottom-full start-0 mb-1 flex max-w-full min-w-0 ${locked ? 'cursor-default' : 'cursor-grab active:cursor-grabbing'} items-center gap-1 px-1 text-[13px] font-semibold`}
      >
        {!locked && (
          <button
            type="button"
            data-testid="canvas-frame-drag-handle"
            aria-label={t('notes.drag_container')}
            title={t('notes.drag_container')}
            onMouseDown={(ev) => {
              ev.preventDefault();
              onDragStart(ev);
            }}
            className="inline-flex h-5 w-5 shrink-0 cursor-grab items-center justify-center rounded border border-[var(--ov-border)] bg-[var(--ov-bg)]/95 text-[var(--ov-muted)] shadow-xs hover:border-[var(--ov-log-info)]/60 hover:text-[var(--ov-fg)] active:cursor-grabbing"
          >
            <svg width="10" height="8" viewBox="0 0 14 8" fill="currentColor" aria-hidden="true">
              <circle cx="2" cy="2" r="1.2" />
              <circle cx="7" cy="2" r="1.2" />
              <circle cx="12" cy="2" r="1.2" />
              <circle cx="2" cy="6" r="1.2" />
              <circle cx="7" cy="6" r="1.2" />
              <circle cx="12" cy="6" r="1.2" />
            </svg>
          </button>
        )}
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
            onMouseDown={(ev) => ev.stopPropagation()}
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
