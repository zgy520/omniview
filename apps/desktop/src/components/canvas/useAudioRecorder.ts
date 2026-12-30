import { useCallback, useEffect, useRef, useState } from 'react';

export type AudioRecorderError = 'unsupported' | 'permission_denied' | 'failed' | null;

export interface UseAudioRecorderResult {
  recording: boolean;
  elapsedSec: number;
  error: AudioRecorderError;
  clearError: () => void;
  start: () => Promise<void>;
  stop: () => void;
  /** Stops and waits until the recording was handed over. True when it is safe. */
  finish: () => Promise<boolean>;
  /** Stops and throws the recording away. */
  discard: () => void;
}

const MAX_RECORDING_BYTES = 60 * 1024 * 1024;
const STOP_FALLBACK_MS = 3000;

/**
 * Zero-dependency browser-native `MediaRecorder` hook (ADR-025).
 * Microphone access is requested ONLY on explicit user click (`start()`).
 * `onRecorded` also runs for a recording that was cut short by the canvas unmounting, and
 * reports whether the recording was stored.
 */
export function useAudioRecorder(
  onRecorded: (bytes: Uint8Array, mime: string) => Promise<boolean>,
): UseAudioRecorderResult {
  const [recording, setRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [error, setError] = useState<AudioRecorderError>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const stopFallbackTimerRef = useRef<number | null>(null);
  const startingRef = useRef(false);
  const startTokenRef = useRef(0);
  const discardedRef = useRef(false);
  const deliveredRef = useRef<Promise<boolean>>(Promise.resolve(true));
  const settleActiveRef = useRef<(safe: boolean) => void>(() => {});
  const onRecordedRef = useRef(onRecorded);
  onRecordedRef.current = onRecorded;

  const clearStopFallback = useCallback(() => {
    if (stopFallbackTimerRef.current !== null) {
      window.clearTimeout(stopFallbackTimerRef.current);
      stopFallbackTimerRef.current = null;
    }
  }, []);

  const releaseTracks = useCallback(() => {
    clearStopFallback();
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
    }
    recorderRef.current = null;
  }, [clearStopFallback]);

  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      startTokenRef.current += 1;
      startingRef.current = false;
      if (timerRef.current !== null) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
      const rec = recorderRef.current;
      if (rec && rec.state !== 'inactive') {
        try {
          rec.stop();
          // Let `onstop`/`onerror` release tracks after final chunks flush; fall back if silent.
          clearStopFallback();
          stopFallbackTimerRef.current = window.setTimeout(() => {
            releaseTracks();
            settleActiveRef.current(false);
          }, STOP_FALLBACK_MS);
          return;
        } catch {
          // fall through to immediate cleanup
        }
      }
      releaseTracks();
    };
  }, [clearStopFallback, releaseTracks]);

  const start = useCallback(async () => {
    if (startingRef.current || recorderRef.current) return;
    setError(null);
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function' ||
      typeof MediaRecorder === 'undefined'
    ) {
      setError('unsupported');
      return;
    }
    const token = ++startTokenRef.current;
    startingRef.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (unmountedRef.current || token !== startTokenRef.current) {
        // The page was left or recording was cancelled while permission was pending.
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      streamRef.current = stream;
      const chunks: Blob[] = [];
      let totalBytes = 0;
      const preferredTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'];
      const mimeType =
        typeof MediaRecorder.isTypeSupported === 'function'
          ? preferredTypes.find((t) => MediaRecorder.isTypeSupported(t)) ?? ''
          : '';
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      recorderRef.current = recorder;
      discardedRef.current = false;
      let settled = false;
      let settle: (safe: boolean) => void = () => {};
      const settleOnce = (safe: boolean) => {
        if (!settled) {
          settled = true;
          settle(safe);
        }
      };
      settleActiveRef.current = settleOnce;
      deliveredRef.current = new Promise((resolve) => { settle = resolve; });

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunks.push(ev.data);
          totalBytes += ev.data.size;
          if (totalBytes >= MAX_RECORDING_BYTES && recorder.state !== 'inactive') {
            try {
              recorder.stop();
            } catch {
              // ignore concurrent stop
            }
          }
        }
      };
      recorder.onstop = () => {
        releaseTracks();
        if (!unmountedRef.current) {
          setRecording(false);
          setElapsedSec(0);
        }
        const finalMime = recorder.mimeType || mimeType || 'audio/webm';
        const blob = new Blob(chunks, { type: finalMime });
        if (discardedRef.current || blob.size === 0) {
          settleOnce(true);
          return;
        }
        blob
          .arrayBuffer()
          .then((buf) => onRecordedRef.current(new Uint8Array(buf), finalMime))
          .then(settleOnce)
          .catch(() => {
            if (!unmountedRef.current) setError('failed');
            settleOnce(false);
          });
      };
      recorder.onerror = () => {
        releaseTracks();
        if (!unmountedRef.current) {
          setRecording(false);
          setElapsedSec(0);
          setError('failed');
        }
        settleOnce(false);
      };

      recorder.start(1000);
      setRecording(true);
      setElapsedSec(0);
      timerRef.current = window.setInterval(() => {
        setElapsedSec((s) => s + 1);
      }, 1000);
    } catch (err) {
      releaseTracks();
      if (!unmountedRef.current) {
        setRecording(false);
        const name = err instanceof Error ? err.name : '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          setError('permission_denied');
        } else {
          setError('failed');
        }
      }
    } finally {
      if (token === startTokenRef.current) {
        startingRef.current = false;
      }
    }
  }, [releaseTracks]);

  const stop = useCallback(() => {
    if (startingRef.current && !recorderRef.current) {
      startTokenRef.current += 1;
      startingRef.current = false;
    }
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') {
      rec.stop();
    } else {
      releaseTracks();
      setRecording(false);
    }
  }, [releaseTracks]);

  const finish = useCallback(() => {
    stop();
    return deliveredRef.current;
  }, [stop]);

  const discard = useCallback(() => {
    discardedRef.current = true;
    if (startingRef.current && !recorderRef.current) {
      startTokenRef.current += 1;
      startingRef.current = false;
    }
    stop();
  }, [stop]);

  return {
    recording,
    elapsedSec,
    error,
    clearError: () => setError(null),
    start,
    stop,
    finish,
    discard,
  };
}
