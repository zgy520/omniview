import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buildNotesAssetUrl } from '../../../services/assets';
import {
  formatTimestampMs,
  parseAudioPayload,
  type MediaTimestampNote,
} from '../blockSchemas';

import { IconClose } from '../../Icons';
import { MissingSource } from './MissingSource';

export interface AudioBlockProps {
  pageId: string;
  payloadJson: string;
  sourceUri?: string | null;
  sourceMissing?: boolean;
  onChangePayload: (nextJson: string) => void;
  onOpenWithDefaultApp?: (uri: string) => void;
  onRelink?: () => void;
  onPlayingChange?: (playing: boolean) => void;
}

const SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;

function makeNoteId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `ts-${crypto.randomUUID()}`;
  }
  return `ts-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export function AudioBlock({
  pageId,
  payloadJson,
  sourceUri,
  sourceMissing,
  onChangePayload,
  onOpenWithDefaultApp,
  onRelink,
  onPlayingChange,
}: AudioBlockProps) {
  const { t } = useTranslation('common');
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pendingSeekMsRef = useRef<number | null>(null);
  const [speed, setSpeed] = useState<number>(1);
  const [noteDraft, setNoteDraft] = useState('');
  const [decodeError, setDecodeError] = useState(false);
  const payload = parseAudioPayload(payloadJson);
  const onPlayingChangeRef = useRef(onPlayingChange);
  onPlayingChangeRef.current = onPlayingChange;

  // The file came back, or the card points at another one: try again.
  useEffect(() => setDecodeError(false), [sourceUri, sourceMissing]);

  useEffect(() => {
    const el = audioRef.current;
    const onVisibility = () => {
      if (document.hidden) {
        audioRef.current?.pause();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      onPlayingChangeRef.current?.(false);
      if (el) {
        el.pause();
        el.removeAttribute('src');
        el.load();
      }
    };
  }, []);

  if (!payload) {
    return (
      <div className="flex flex-1 items-center justify-center p-2 text-xs text-[var(--ov-muted)]">
        {t('notes.unknown_block_desc')}
      </div>
    );
  }

  const src = buildNotesAssetUrl(pageId, payload.attachmentId);
  const timestamps = payload.timestamps ?? [];
  const effectiveLocalUri = sourceUri ?? payload.localUri ?? null;
  const missing = Boolean(sourceMissing);

  const handleAddTimestamp = () => {
    const el = audioRef.current;
    const timeMs = Math.round((el?.currentTime ?? 0) * 1000);
    const next: MediaTimestampNote[] = [
      ...timestamps,
      {
        id: makeNoteId(),
        timeMs,
        text: noteDraft.trim(),
      },
    ].sort((a, b) => a.timeMs - b.timeMs);
    setNoteDraft('');
    onChangePayload(JSON.stringify({ ...payload, timestamps: next }));
  };

  const handleSeek = (timeMs: number) => {
    const el = audioRef.current;
    if (!el) {
      pendingSeekMsRef.current = timeMs;
      return;
    }
    if (el.readyState === 0) {
      pendingSeekMsRef.current = timeMs;
    }
    el.currentTime = timeMs / 1000;
    const p = el.play?.();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  };

  const handleDeleteNote = (id: string) => {
    const next = timestamps.filter((item) => item.id !== id);
    onChangePayload(JSON.stringify({ ...payload, timestamps: next }));
  };

  return (
    <div
      data-testid="canvas-block-audio-inner"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 overflow-hidden p-2.5 text-xs"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 flex-1 truncate font-medium text-[var(--ov-fg)]" title={payload.title}>
          {payload.title}
        </span>
        <select
          aria-label={t('notes.media_speed')}
          value={speed}
          onMouseDown={(ev) => ev.stopPropagation()}
          onChange={(ev) => {
            const val = Number(ev.target.value);
            setSpeed(val);
            if (audioRef.current) audioRef.current.playbackRate = val;
          }}
          className="h-5 shrink-0 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1 text-[10px] text-[var(--ov-fg)]"
        >
          {SPEEDS.map((sp) => (
            <option key={sp} value={sp}>
              {sp}x
            </option>
          ))}
        </select>
      </div>

      {missing && <MissingSource testId="canvas-audio-missing-badge" onRelink={onRelink} />}

      {decodeError ? (
        <div
          data-testid="canvas-audio-unsupported"
          className="flex shrink-0 flex-col items-center justify-center gap-1.5 rounded bg-[var(--ov-chrome)] p-2 text-center text-[11px] text-[var(--ov-muted)]"
        >
          <span className="wrap-anywhere">{t('notes.audio_unsupported')}</span>
          {effectiveLocalUri && onOpenWithDefaultApp && (
            <button
              type="button"
              onMouseDown={(ev) => ev.stopPropagation()}
              onClick={() => onOpenWithDefaultApp(effectiveLocalUri)}
              className="rounded bg-[var(--ov-fg)] px-2 py-0.5 text-[10px] font-medium text-[var(--ov-bg)]"
            >
              {t('notes.open_default_app')}
            </button>
          )}
        </div>
      ) : missing ? null : (
        <audio
          ref={audioRef}
          data-testid="canvas-audio-element"
          controls
          preload="metadata"
          src={src}
          onLoadedMetadata={(ev) => {
            const el = ev.currentTarget;
            el.playbackRate = speed;
            if (pendingSeekMsRef.current !== null) {
              el.currentTime = pendingSeekMsRef.current / 1000;
              pendingSeekMsRef.current = null;
            }
          }}
          onPlay={() => onPlayingChangeRef.current?.(true)}
          onPause={() => onPlayingChangeRef.current?.(false)}
          onEnded={() => onPlayingChangeRef.current?.(false)}
          onMouseDown={(ev) => ev.stopPropagation()}
          onError={() => {
            onPlayingChangeRef.current?.(false);
            setDecodeError(true);
          }}
          className="h-8 w-full shrink-0"
        />
      )}

      <div className="flex min-w-0 shrink-0 items-center gap-1">
        <input
          type="text"
          aria-label={t('notes.media_timestamp_placeholder')}
          data-testid="canvas-audio-timestamp-input"
          value={noteDraft}
          placeholder={t('notes.media_timestamp_placeholder')}
          onMouseDown={(ev) => ev.stopPropagation()}
          onChange={(ev) => setNoteDraft(ev.target.value)}
          onKeyDown={(ev) => {
            if (ev.nativeEvent.isComposing) return;
            if (ev.key === 'Enter') handleAddTimestamp();
          }}
          className="min-w-0 flex-1 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1.5 py-0.5 text-[11px] text-[var(--ov-fg)] outline-none"
        />
        <button
          type="button"
          data-testid="canvas-audio-add-timestamp-btn"
          onMouseDown={(ev) => ev.stopPropagation()}
          onClick={handleAddTimestamp}
          className="ov-btn-ghost h-6 shrink-0 px-2 text-[10px]"
        >
          {t('notes.media_add_timestamp')}
        </button>
      </div>

      {timestamps.length > 0 && (
        <ul className="min-h-0 flex-1 space-y-0.5 overflow-auto text-[11px]">
          {timestamps.map((item) => (
            <li key={item.id} className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                data-testid="canvas-media-timestamp-seek"
                onMouseDown={(ev) => ev.stopPropagation()}
                onClick={() => handleSeek(item.timeMs)}
                className="ov-num shrink-0 rounded bg-[var(--ov-chrome)] px-1 py-0.5 font-mono text-[10px] text-[var(--ov-log-info)] hover:underline"
              >
                {formatTimestampMs(item.timeMs)}
              </button>
              <span className="min-w-0 flex-1 truncate text-[var(--ov-fg)]" title={item.text}>
                {item.text || '—'}
              </span>
              <button
                type="button"
                aria-label={t('notes.delete')}
                onMouseDown={(ev) => ev.stopPropagation()}
                onClick={() => handleDeleteNote(item.id)}
                className="ov-btn-ghost h-4 shrink-0 px-1 text-[10px] text-[var(--ov-muted)]"
              >
                <IconClose size={11} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
