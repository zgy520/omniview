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
  const startingRef = useRef(false);
  const discardedRef = useRef(false);
  const deliveredRef = useRef<Promise<boolean>>(Promise.resolve(true));
  const onRecordedRef = useRef(onRecorded);
  onRecordedRef.current = onRecorded;

  const releaseTracks = useCallback(() => {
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
  }, []);

  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        try {
          recorderRef.current.stop();
        } catch {
          // ignore unmount race
        }
      }
      releaseTracks();
    };
  }, [releaseTracks]);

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
    startingRef.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (unmountedRef.current) {
        // The page was left while the permission prompt was open: do not keep listening.
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      streamRef.current = stream;
      const chunks: Blob[] = [];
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
      let settle: (safe: boolean) => void = () => {};
      deliveredRef.current = new Promise((resolve) => { settle = resolve; });

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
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
          settle(true);
          return;
        }
        blob
          .arrayBuffer()
          .then((buf) => onRecordedRef.current(new Uint8Array(buf), finalMime))
          .then(settle)
          .catch(() => {
            if (!unmountedRef.current) setError('failed');
            settle(false);
          });
      };
      recorder.onerror = () => {
        releaseTracks();
        setRecording(false);
        setError('failed');
      };

      recorder.start();
      setRecording(true);
      setElapsedSec(0);
      timerRef.current = window.setInterval(() => {
        setElapsedSec((s) => s + 1);
      }, 1000);
    } catch (err) {
      releaseTracks();
      setRecording(false);
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setError('permission_denied');
      } else {
        setError('failed');
      }
    } finally {
      startingRef.current = false;
    }
  }, [releaseTracks]);

  const stop = useCallback(() => {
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
