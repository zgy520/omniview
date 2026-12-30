import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buildNotesAssetUrl } from '../../../services/assets';
import {
  formatByteSize,
  formatTimestampMs,
  parseVideoPayload,
  type MediaTimestampNote,
} from '../blockSchemas';

import { IconClose, IconPlay } from '../../Icons';
import { MissingSource } from './MissingSource';

export interface VideoBlockProps {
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
    return `vts-${crypto.randomUUID()}`;
  }
  return `vts-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Video block with strict memory hygiene (ADR-025 §2.3):
 * - Renders a lightweight static poster by default (NO `<video>` mounted).
 * - Mounts `<video>` lazily only after explicit Play click.
 * - Unloads `<video>` automatically when tab becomes hidden or block unmounts/culls.
 * - Falls back honestly to "Open with default app" on unsupported codecs.
 */
export function VideoBlock({
  pageId,
  payloadJson,
  sourceUri,
  sourceMissing,
  onChangePayload,
  onOpenWithDefaultApp,
  onRelink,
  onPlayingChange,
}: VideoBlockProps) {
  const { t } = useTranslation('common');
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pendingSeekMsRef = useRef<number | null>(null);
  const onPlayingChangeRef = useRef(onPlayingChange);
  onPlayingChangeRef.current = onPlayingChange;
  const [playing, setPlaying] = useState(false);
  const [decodeError, setDecodeError] = useState(false);
  const [speed, setSpeed] = useState<number>(1);
  const [noteDraft, setNoteDraft] = useState('');
  const payload = parseVideoPayload(payloadJson);

  // The file came back, or the card points at another one: try again.
  useEffect(() => setDecodeError(false), [sourceUri, sourceMissing]);

  useEffect(() => {
    onPlayingChangeRef.current?.(playing);
    return () => {
      onPlayingChangeRef.current?.(false);
    };
  }, [playing]);

  useEffect(() => {
    const el = videoRef.current;
    return () => {
      if (el) {
        el.pause();
        el.removeAttribute('src');
        el.load();
      }
    };
  }, [playing]);

  useEffect(() => {
    if (!playing) return;
    if (videoRef.current) {
      videoRef.current.playbackRate = speed;
    }
    const onVisibility = () => {
      if (document.hidden) {
        videoRef.current?.pause();
        setPlaying(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [playing, speed]);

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
    const timeMs = Math.round((videoRef.current?.currentTime ?? 0) * 1000);
    const next: MediaTimestampNote[] = [
      ...timestamps,
      { id: makeNoteId(), timeMs, text: noteDraft.trim() },
    ].sort((a, b) => a.timeMs - b.timeMs);
    setNoteDraft('');
    onChangePayload(JSON.stringify({ ...payload, timestamps: next }));
  };

  const handleSeek = (timeMs: number) => {
    if (!playing) {
      pendingSeekMsRef.current = timeMs;
      setPlaying(true);
      return;
    }
    if (videoRef.current) {
      videoRef.current.currentTime = timeMs / 1000;
      const p = videoRef.current.play?.();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  };

  const handleRemoveTimestamp = (id: string) => {
    const next = timestamps.filter((item) => item.id !== id);
    onChangePayload(JSON.stringify({ ...payload, timestamps: next }));
  };

  return (
    <div
      data-testid="canvas-block-video-inner"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 overflow-hidden p-2 text-xs"
    >
      <div className="flex min-w-0 shrink-0 items-center justify-between gap-2">
        <span className="min-w-0 flex-1 truncate font-medium text-[var(--ov-fg)]" title={payload.title}>
          {payload.title}
        </span>
        <span className="shrink-0 rounded bg-[var(--ov-chrome)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
          {payload.storageMode === 'linked' ? t('notes.mode_linked') : t('notes.mode_managed')}
        </span>
      </div>

      {missing && <MissingSource testId="canvas-video-missing-badge" onRelink={onRelink} />}

      {decodeError ? (
        <div
          data-testid="canvas-video-unsupported"
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 rounded bg-[var(--ov-chrome)] p-3 text-center text-[11px] text-[var(--ov-muted)]"
        >
          <span className="wrap-anywhere">{t('notes.video_unsupported')}</span>
          {effectiveLocalUri && onOpenWithDefaultApp && (
            <button
              type="button"
              data-testid="canvas-video-open-default-btn"
              onMouseDown={(ev) => ev.stopPropagation()}
              onClick={() => onOpenWithDefaultApp(effectiveLocalUri)}
              className="rounded bg-[var(--ov-fg)] px-2.5 py-1 text-[11px] font-medium text-[var(--ov-bg)]"
            >
              {t('notes.open_default_app')}
            </button>
          )}
        </div>
      ) : playing ? (
        <div className="relative flex min-h-0 flex-1 flex-col gap-1 overflow-hidden">
          <video
            ref={videoRef}
            data-testid="canvas-video-element"
            controls
            autoPlay
            preload="metadata"
            src={src}
            onLoadedMetadata={(ev) => {
              const el = ev.currentTarget;
              el.playbackRate = speed;
              if (pendingSeekMsRef.current !== null) {
                el.currentTime = pendingSeekMsRef.current / 1000;
                pendingSeekMsRef.current = null;
                const p = el.play?.();
                if (p && typeof p.catch === 'function') p.catch(() => {});
              }
            }}
            onMouseDown={(ev) => ev.stopPropagation()}
            onError={() => {
              setPlaying(false);
              setDecodeError(true);
            }}
            className="min-h-0 w-full flex-1 rounded bg-black object-contain"
          />
          <div className="flex shrink-0 items-center gap-1.5">
            <select
              aria-label={t('notes.media_speed')}
              value={speed}
              onMouseDown={(ev) => ev.stopPropagation()}
              onChange={(ev) => {
                const val = Number(ev.target.value);
                setSpeed(val);
                if (videoRef.current) videoRef.current.playbackRate = val;
              }}
              className="h-5 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1 text-[10px]"
            >
              {SPEEDS.map((sp) => (
                <option key={sp} value={sp}>
                  {sp}x
                </option>
              ))}
            </select>
            <button
              type="button"
              data-testid="canvas-video-unload-btn"
              onMouseDown={(ev) => ev.stopPropagation()}
              onClick={() => {
                videoRef.current?.pause();
                setPlaying(false);
              }}
              className="ov-btn-ghost ms-auto h-5 px-1.5 text-[10px]"
            >
              {t('notes.video_unload')}
            </button>
          </div>
        </div>
      ) : (
        <div
          data-testid="canvas-video-poster"
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 rounded bg-[var(--ov-img-stage-bg)] p-3 text-center"
        >
          <button
            type="button"
            data-testid="canvas-video-play-btn"
            onMouseDown={(ev) => ev.stopPropagation()}
            onClick={() => setPlaying(true)}
            className="inline-flex items-center gap-1.5 rounded-full bg-[var(--ov-fg)] px-4 py-1.5 text-xs font-medium text-[var(--ov-bg)] hover:opacity-90"
          >
            <IconPlay size={12} />
            <span>{t('notes.video_play')}</span>
          </button>
          {typeof payload.sizeBytes === 'number' && (
            <span className="ov-num text-[10px] text-[var(--ov-muted)]">
              {formatByteSize(payload.sizeBytes)}
            </span>
          )}
        </div>
      )}

      <div className="flex min-w-0 shrink-0 items-center gap-1">
        <input
          type="text"
          aria-label={t('notes.media_timestamp_placeholder')}
          value={noteDraft}
          placeholder={t('notes.media_timestamp_placeholder')}
          onMouseDown={(ev) => ev.stopPropagation()}
          onChange={(ev) => setNoteDraft(ev.target.value)}
          onKeyDown={(ev) => {
            if (ev.nativeEvent.isComposing) return;
            if (ev.key === 'Enter') handleAddTimestamp();
          }}
          className="min-w-0 flex-1 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1.5 py-0.5 text-[10px] outline-none"
        />
        <button
          type="button"
          onMouseDown={(ev) => ev.stopPropagation()}
          onClick={handleAddTimestamp}
          className="ov-btn-ghost h-5 shrink-0 px-1.5 text-[10px]"
        >
          {t('notes.media_add_timestamp')}
        </button>
      </div>

      {timestamps.length > 0 && (
        <ul className="max-h-14 space-y-0.5 overflow-auto text-[10px]">
          {timestamps.map((item) => (
            <li key={item.id} className="flex min-w-0 items-center gap-1">
              <button
                type="button"
                onMouseDown={(ev) => ev.stopPropagation()}
                onClick={() => handleSeek(item.timeMs)}
                className="ov-num shrink-0 rounded bg-[var(--ov-chrome)] px-1 font-mono text-[var(--ov-log-info)] hover:underline"
              >
                {formatTimestampMs(item.timeMs)}
              </button>
              <span className="min-w-0 flex-1 truncate">{item.text || '—'}</span>
              <button
                type="button"
                aria-label={t('notes.delete')}
                onMouseDown={(ev) => ev.stopPropagation()}
                onClick={() => handleRemoveTimestamp(item.id)}
                className="shrink-0 text-[var(--ov-muted)] hover:text-[var(--ov-danger)]"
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
