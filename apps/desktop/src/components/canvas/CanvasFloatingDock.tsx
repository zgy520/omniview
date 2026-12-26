import { useTranslation } from 'react-i18next';
import {
  IconAlignLeft,
  IconConnect,
  IconHand,
  IconImage,
  IconLink,
  IconMic,
} from '../Icons';

export type CanvasToolMode = 'select' | 'pan' | 'connect' | 'insert_space';

export interface CanvasFloatingDockProps {
  toolMode: CanvasToolMode;
  onChangeToolMode: (mode: CanvasToolMode) => void;
  onAddText: () => void;
  onAddMedia: () => void;
  onAddLink: () => void;
  recording: boolean;
  recordingElapsedSec: number;
  onToggleRecording: () => void;
}

export function CanvasFloatingDock({
  toolMode,
  onChangeToolMode,
  onAddText,
  onAddMedia,
  onAddLink,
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
      className="pointer-events-auto absolute bottom-4 start-1/2 z-20 flex max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-0.5 overflow-x-auto rounded-2xl border border-[var(--ov-border)]/80 bg-[var(--ov-popover-bg)]/92 px-1.5 py-1 shadow-lg backdrop-blur-md"
    >
      <button
        type="button"
        data-testid="canvas-tool-select-btn"
        aria-label={t('notes.tool_select')}
        title={`${t('notes.tool_select')} (V)`}
        aria-pressed={toolMode === 'select'}
        onClick={() => onChangeToolMode('select')}
        className={`ov-btn-ghost inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl px-0! ${
          toolMode === 'select' ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''
        }`}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 2.2 12.6 8 8.2 9.1 6.7 13.6 3 2.2Z" />
        </svg>
      </button>

      <button
        type="button"
        data-testid="canvas-tool-pan-btn"
        aria-label={t('notes.tool_pan')}
        title={`${t('notes.tool_pan')} (H)`}
        aria-pressed={toolMode === 'pan'}
        onClick={() => onChangeToolMode(toolMode === 'pan' ? 'select' : 'pan')}
        className={`ov-btn-ghost inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl px-0! ${
          toolMode === 'pan' ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''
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

      <button
        type="button"
        data-testid="canvas-connect-toggle"
        aria-label={t('notes.connect_blocks')}
        title={`${t('notes.connect_blocks')} (C)`}
        aria-pressed={toolMode === 'connect'}
        onClick={() => onChangeToolMode(toolMode === 'connect' ? 'select' : 'connect')}
        className={`ov-btn-ghost inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl px-0! ${
          toolMode === 'connect' ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''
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
          toolMode === 'insert_space' ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''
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
