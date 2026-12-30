import { useTranslation } from 'react-i18next';
import type { ReactNode } from 'react';
import {
  IconAlignLeft,
  IconConnect,
  IconHand,
  IconImage,
  IconLink,
  IconMic,
} from '../Icons';
import { SHAPE_KINDS, type ShapeKind } from './blockSchemas';

export type CanvasToolMode = 'select' | 'pan' | 'connect' | 'insert_space' | 'shape';

const activeTool = 'bg-[var(--ov-accent-soft)]! text-[var(--ov-fg)] ring-1 ring-inset ring-[var(--ov-log-info)]';

const SHAPE_ICONS: Record<ShapeKind, ReactNode> = {
  rect: <rect x="2.5" y="3.5" width="11" height="9" rx="1.5" />,
  pill: <rect x="2" y="4" width="12" height="8" rx="4" />,
  ellipse: <ellipse cx="8" cy="8" rx="5.8" ry="4.6" />,
  diamond: <path d="M8 2.2 13.8 8 8 13.8 2.2 8Z" />,
  triangle: <path d="M8 2.4 14 13.2H2Z" />,
  parallelogram: <path d="M4.5 3.2h9.2l-2.2 9.6H2.3Z" />,
  line: <path d="M3 13 13 3" />,
  arrow: <path d="M3 13 13 3M7.5 3H13v5.5" />,
  double_arrow: <path d="M3 13 13 3M7.5 3H13v5.5M3 7.5V13h5.5" />,
};

function DockIcon({ children }: { children: ReactNode }) {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

export interface CanvasFloatingDockProps {
  /** Sits one row higher, clear of the zoom controls, where the page is narrow. */
  raised: boolean;
  toolMode: CanvasToolMode;
  onChangeToolMode: (mode: CanvasToolMode) => void;
  shapeKind: ShapeKind;
  onPickShape: (kind: ShapeKind) => void;
  onAddText: () => void;
  onAddMedia: () => void;
  onAddLink: () => void;
  onAddFrame: () => void;
  onAddTable: () => void;
  recording: boolean;
  recordingElapsedSec: number;
  onToggleRecording: () => void;
}

export function CanvasFloatingDock({
  raised,
  toolMode,
  onChangeToolMode,
  shapeKind,
  onPickShape,
  onAddText,
  onAddMedia,
  onAddLink,
  onAddFrame,
  onAddTable,
  recording,
  recordingElapsedSec,
  onToggleRecording,
}: CanvasFloatingDockProps) {
  const { t } = useTranslation('common');

  return (
    <div
      role="toolbar"
      aria-label={t('shortcuts.group_canvas')}
      data-testid="canvas-floating-dock"
      data-canvas-ui-overlay="true"
      onMouseDown={(ev) => ev.stopPropagation()}
      onDoubleClick={(ev) => ev.stopPropagation()}
      onWheel={(ev) => ev.stopPropagation()}
      className={`pointer-events-auto absolute ${
        raised ? 'bottom-16' : 'bottom-4'
      } left-1/2 z-20 flex max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-0.5 overflow-x-auto rounded-2xl border border-[var(--ov-border)]/80 bg-[var(--ov-popover-bg)]/92 px-1.5 py-1 shadow-lg backdrop-blur-md`}
    >
      <button
        type="button"
        data-testid="canvas-tool-select-btn"
        aria-keyshortcuts="V"
        aria-label={t('notes.tool_select')}
        title={`${t('notes.tool_select')} (V)`}
        aria-pressed={toolMode === 'select'}
        onClick={() => onChangeToolMode('select')}
        className={`ov-btn-ghost inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl px-0! ${
          toolMode === 'select' ? activeTool : ''
        }`}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 2.2 12.6 8 8.2 9.1 6.7 13.6 3 2.2Z" />
        </svg>
      </button>

      <button
        type="button"
        data-testid="canvas-tool-pan-btn"
        aria-keyshortcuts="H"
        aria-label={t('notes.tool_pan')}
        title={`${t('notes.tool_pan')} (H)`}
        aria-pressed={toolMode === 'pan'}
        onClick={() => onChangeToolMode(toolMode === 'pan' ? 'select' : 'pan')}
        className={`ov-btn-ghost inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl px-0! ${
          toolMode === 'pan' ? activeTool : ''
        }`}
      >
        <IconHand size={14} />
      </button>

      <span className="mx-0.5 h-5 w-px shrink-0 bg-[var(--ov-border-subtle)]" aria-hidden="true" />

      <button
        type="button"
        data-testid="canvas-add-text-btn"
        aria-label={t('notes.new_text_block')}
        title={t('notes.new_text_block')}
        onClick={onAddText}
        className="ov-btn-ghost inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl px-0!"
      >
        <IconAlignLeft size={15} />
      </button>

      <button
        type="button"
        data-testid="canvas-add-media-btn"
        aria-label={t('notes.insert_media')}
        title={t('notes.insert_media')}
        onClick={onAddMedia}
        className="ov-btn-ghost inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl px-0!"
      >
        <IconImage size={15} />
      </button>

      <button
        type="button"
        data-testid="canvas-add-link-btn"
        aria-label={t('notes.insert_link')}
        title={t('notes.insert_link')}
        onClick={onAddLink}
        className="ov-btn-ghost inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl px-0!"
      >
        <IconLink size={15} />
      </button>

      <button
        type="button"
        data-testid="canvas-add-table-btn"
        aria-label={t('notes.add_table')}
        title={t('notes.add_table')}
        onClick={onAddTable}
        className="ov-btn-ghost inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl px-0!"
      >
        <DockIcon>
          <rect x="2.2" y="3" width="11.6" height="10" rx="1.2" />
          <path d="M2.2 6.4h11.6M2.2 9.7h11.6M8 3v10" />
        </DockIcon>
      </button>

      <button
        type="button"
        data-testid="canvas-add-frame-btn"
        aria-label={t('notes.add_frame')}
        title={t('notes.add_frame')}
        onClick={onAddFrame}
        className="ov-btn-ghost inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl px-0!"
      >
        <DockIcon>
          <path d="M4.5 2v12M11.5 2v12M2 4.5h12M2 11.5h12" />
        </DockIcon>
      </button>

      <button
        type="button"
        data-testid="canvas-record-audio-btn"
        aria-label={
          recording
            ? t('notes.record_stop', { sec: recordingElapsedSec })
            : t('notes.record_start')
        }
        title={
          recording
            ? t('notes.record_stop', { sec: recordingElapsedSec })
            : t('notes.record_start')
        }
        onClick={onToggleRecording}
        className={`ov-btn-ghost inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-xl ${
          recording
            ? 'bg-[var(--ov-log-error-bg)] px-2.5 font-medium text-[var(--ov-danger)]'
            : 'w-8 px-0!'
        }`}
      >
        <IconMic size={15} />
        {recording && (
          <span className="ov-num text-[11px]">
            {t('notes.recording_elapsed', { seconds: recordingElapsedSec })}
          </span>
        )}
      </button>

      <span className="mx-0.5 h-5 w-px shrink-0 bg-[var(--ov-border-subtle)]" aria-hidden="true" />

      {SHAPE_KINDS.map((kind) => {
        const active = toolMode === 'shape' && shapeKind === kind;
        return (
          <button
            key={kind}
            type="button"
            data-testid={`canvas-shape-${kind}-btn`}
            aria-label={t(`notes.shape_${kind}`)}
            title={t(`notes.shape_${kind}`)}
            aria-pressed={active}
            onClick={() => (active ? onChangeToolMode('select') : onPickShape(kind))}
            className={`ov-btn-ghost inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl px-0! ${
              active ? activeTool : ''
            }`}
          >
            <DockIcon>{SHAPE_ICONS[kind]}</DockIcon>
          </button>
        );
      })}

      <span className="mx-0.5 h-5 w-px shrink-0 bg-[var(--ov-border-subtle)]" aria-hidden="true" />

      <button
        type="button"
        data-testid="canvas-connect-toggle"
        aria-keyshortcuts="C"
        aria-label={t('notes.connect_blocks')}
        title={`${t('notes.connect_blocks')} (C)`}
        aria-pressed={toolMode === 'connect'}
        onClick={() => onChangeToolMode(toolMode === 'connect' ? 'select' : 'connect')}
        className={`ov-btn-ghost inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl px-0! ${
          toolMode === 'connect' ? activeTool : ''
        }`}
      >
        <IconConnect size={15} />
      </button>

      <button
        type="button"
        data-testid="canvas-insert-space-toggle"
        aria-label={t('notes.tool_insert_space')}
        title={t('notes.tool_insert_space')}
        aria-pressed={toolMode === 'insert_space'}
        onClick={() => onChangeToolMode(toolMode === 'insert_space' ? 'select' : 'insert_space')}
        className={`ov-btn-ghost inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl px-0! ${
          toolMode === 'insert_space' ? activeTool : ''
        }`}
      >
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2.5 8h11" />
          <path d="M8 2.2v3.6M6.3 3.9 8 2.2l1.7 1.7" />
          <path d="M8 13.8v-3.6M6.3 12.1 8 13.8l1.7-1.7" />
        </svg>
      </button>
    </div>
  );
}
