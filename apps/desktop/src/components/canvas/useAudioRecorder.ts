import { useCallback, useEffect, useRef, useState } from 'react';

export type AudioRecorderError = 'unsupported' | 'permission_denied' | 'failed' | null;

export interface UseAudioRecorderResult {
  recording: boolean;
  elapsedSec: number;
  error: AudioRecorderError;
  clearError: () => void;
  start: () => Promise<void>;
  stop: () => void;
}

/**
 * Zero-dependency browser-native `MediaRecorder` hook (ADR-025).
 * Microphone access is requested ONLY on explicit user click (`start()`).
 */
export function useAudioRecorder(
  onRecorded: (bytes: Uint8Array, mime: string) => void | Promise<void>,
): UseAudioRecorderResult {
  const [recording, setRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [error, setError] = useState<AudioRecorderError>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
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
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      const preferredTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'];
      const mimeType =
        typeof MediaRecorder.isTypeSupported === 'function'
          ? preferredTypes.find((t) => MediaRecorder.isTypeSupported(t)) ?? ''
          : '';
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      recorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        if (unmountedRef.current) {
          chunksRef.current = [];
          releaseTracks();
          return;
        }
        const finalMime = recorder.mimeType || mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type: finalMime });
        chunksRef.current = [];
        releaseTracks();
        setRecording(false);
        setElapsedSec(0);
        if (blob.size > 0) {
          void blob
            .arrayBuffer()
            .then((buf) => {
              if (!unmountedRef.current) {
                return onRecordedRef.current(new Uint8Array(buf), finalMime);
              }
            })
            .catch(() => {
              if (!unmountedRef.current) setError('failed');
            });
        }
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

  return {
    recording,
    elapsedSec,
    error,
    clearError: () => setError(null),
    start,
    stop,
  };
}
