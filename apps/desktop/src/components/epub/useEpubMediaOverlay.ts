import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { buildEpubResourceUrl } from '../../services/assets';
import { epubClient } from '../../services/epubClient';
import type { EpubMediaOverlaySegment, EpubMediaOverlayTimeline } from '../../types/epub';

/**
 * EPUB-05 SMIL media overlays: plays the book's own narration track and highlights the
 * narrated fragment. The timeline is fetched lazily on first play (opening an audiobook
 * pays nothing), audio streams from the `omniview-epub` protocol (bounded Range slices), and
 * playback pauses on window blur / tab hide / manual chapter change. Pagebreak segments
 * are skipped by default; other escapable structures play (simplified skip semantics).
 * This never synthesizes speech (EPUB-03 stays skipped).
 */

export type EpubMediaOverlayStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'error' | 'ended';

export interface EpubMediaOverlayState {
  status: EpubMediaOverlayStatus;
  /** Index into the playable segment list, -1 before first play. */
  segmentIndex: number;
  segmentCount: number;
  rate: number;
  toggle: () => void;
  stop: () => void;
  step: (delta: -1 | 1) => void;
  setRate: (rate: number) => void;
}

interface UseEpubMediaOverlayArgs {
  docId: number;
  /** Spine index currently on stage. */
  spineIndex: number;
  /** Article element of the main stage (inside its sandboxed frame). */
  contentRef: RefObject<HTMLElement | null>;
  /** Bumped when a stage frame document is (re)prepared; re-applies the highlight. */
  frameEpoch: number;
  /** Jump the reader to a segment's chapter/fragment without pushing history per segment. */
  onJumpToSegment: (spineIndex: number, fragment: string | null) => void;
  /** Called when playback starts so mutually exclusive drivers (auto-scroll) stop. */
  onPlaybackStart: () => void;
  /** Optional stage-aware reveal (e.g. paginated mode page advance); falls back to scrollIntoView. */
  onRevealElement?: (el: HTMLElement) => void;
}

const RATES = [0.75, 1, 1.25, 1.5, 2];
export const EPUB_MEDIA_OVERLAY_RATES = RATES;

export function clampMediaOverlayRate(rate: number): number {
  return RATES.includes(rate) ? rate : 1;
}

/** Segments the player will actually visit: usable audio, pagebreaks skipped. */
export function playableSegments(
  timeline: EpubMediaOverlayTimeline | null,
): EpubMediaOverlaySegment[] {
  if (!timeline) return [];
  return timeline.segments.filter(
    (s) => s.audio_href !== null && s.skip_type !== 'pagebreak',
  );
}

export function useEpubMediaOverlay({
  docId,
  spineIndex,
  contentRef,
  frameEpoch,
  onJumpToSegment,
  onPlaybackStart,
  onRevealElement,
}: UseEpubMediaOverlayArgs): EpubMediaOverlayState {
  const [status, setStatus] = useState<EpubMediaOverlayStatus>('idle');
  const [segmentIndex, setSegmentIndex] = useState(-1);
  const [rate, setRateState] = useState(1);
  const [timeline, setTimeline] = useState<EpubMediaOverlayTimeline | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const statusRef = useRef(status);
  statusRef.current = status;
  const segmentIndexRef = useRef(segmentIndex);
  segmentIndexRef.current = segmentIndex;
  const rateRef = useRef(rate);
  rateRef.current = rate;
  const timelineRef = useRef<EpubMediaOverlayTimeline | null>(null);
  const playableRef = useRef<EpubMediaOverlaySegment[]>([]);
  /** Spine the player itself jumped to; once on-stage, a later change means manual navigation. */
  const expectedSpineRef = useRef<number | null>(null);
  const jumpingToExpectedRef = useRef(false);
  const failuresRef = useRef(0);
  const handleAudioFailureRef = useRef<() => void>(() => {});
  const generationRef = useRef(0);
  const pendingReadyCleanupRef = useRef<(() => void) | null>(null);
  const argsRef = useRef({ docId, spineIndex, onJumpToSegment, onPlaybackStart, onRevealElement });
  argsRef.current = { docId, spineIndex, onJumpToSegment, onPlaybackStart, onRevealElement };

  const segments = useMemo(() => playableSegments(timeline), [timeline]);

  const clearHighlight = useCallback(() => {
    const root = contentRef.current;
    if (!root) return;
    const doc = root.ownerDocument;
    for (const el of Array.from(
      doc.querySelectorAll('.ov-epub-media-active, .-epub-media-overlay-active'),
    )) {
      el.classList.remove('ov-epub-media-active', '-epub-media-overlay-active');
      const activeClass = timelineRef.current?.active_class;
      if (activeClass) el.classList.remove(activeClass);
    }
    const playbackClass = timelineRef.current?.playback_active_class;
    if (playbackClass) root.classList.remove(playbackClass);
  }, [contentRef]);

  const applyHighlight = useCallback(() => {
    const root = contentRef.current;
    const segment = playableRef.current[segmentIndexRef.current];
    if (!root || !segment || segment.spine_index !== argsRef.current.spineIndex) return;
    clearHighlight();
    const playbackClass = timelineRef.current?.playback_active_class;
    if (playbackClass && statusRef.current === 'playing') root.classList.add(playbackClass);
    if (!segment.fragment) return;
    const target = root.querySelector<HTMLElement>(
      `[id="${CSS.escape(segment.fragment)}"]`,
    );
    if (!target) return;
    target.classList.add('ov-epub-media-active', '-epub-media-overlay-active');
    const activeClass = timelineRef.current?.active_class;
    if (activeClass) target.classList.add(activeClass);
    if (statusRef.current === 'playing') {
      if (argsRef.current.onRevealElement) {
        argsRef.current.onRevealElement(target);
      } else {
        target.scrollIntoView({ block: 'nearest', behavior: 'auto' });
      }
    }
  }, [clearHighlight, contentRef]);

  // Re-apply after chapter loads / frame preparation / segment changes.
  useEffect(() => {
    applyHighlight();
  }, [applyHighlight, frameEpoch, spineIndex, segmentIndex, status]);

  const ensureAudio = useCallback((): HTMLAudioElement => {
    if (!audioRef.current) {
      const audio = document.createElement('audio');
      audio.preload = 'auto';
      audioRef.current = audio;
    }
    return audioRef.current;
  }, []);

  const playSegment = useCallback(
    (index: number) => {
      const list = playableRef.current;
      if (index < 0 || index >= list.length) {
        setStatus('ended');
        clearHighlight();
        return;
      }
      const segment = list[index];
      setSegmentIndex(index);
      segmentIndexRef.current = index;
      expectedSpineRef.current = segment.spine_index;
      if (segment.spine_index !== argsRef.current.spineIndex) {
        jumpingToExpectedRef.current = true;
        argsRef.current.onJumpToSegment(segment.spine_index, segment.fragment);
      } else {
        jumpingToExpectedRef.current = false;
      }
      const audio = ensureAudio();
      const src = buildEpubResourceUrl(argsRef.current.docId, segment.audio_href ?? '');
      const beginSec = segment.clip_begin_ms / 1000;
      const sameSrc = audio.dataset.ovSrc === src;
      // Contiguous clips of one file keep playing without a reload/seek gap.
      const contiguous = sameSrc && Math.abs(audio.currentTime - beginSec) < 0.4 && !audio.paused;
      if (!sameSrc) {
        audio.dataset.ovSrc = src;
        audio.src = src;
      }
      audio.playbackRate = rateRef.current;
      const seekAndPlay = () => {
        if (!contiguous) {
          try {
            audio.currentTime = beginSec;
          } catch {
            // Metadata not ready yet; loadedmetadata handler below retries.
          }
        }
        void audio.play().catch(() => {
          // Autoplay policy / decode failure surfaces via the error path.
          handleAudioFailureRef.current();
        });
      };
      if (audio.readyState >= 1 || contiguous) {
        pendingReadyCleanupRef.current?.();
        pendingReadyCleanupRef.current = null;
        seekAndPlay();
      } else {
        pendingReadyCleanupRef.current?.();
        const onReady = () => {
          pendingReadyCleanupRef.current?.();
          pendingReadyCleanupRef.current = null;
          if (segmentIndexRef.current === index && statusRef.current === 'playing') {
            seekAndPlay();
          }
        };
        const cleanup = () => audio.removeEventListener('loadedmetadata', onReady);
        pendingReadyCleanupRef.current = cleanup;
        audio.addEventListener('loadedmetadata', onReady);
        if (!sameSrc || audio.networkState === 0) {
          audio.load();
        }
      }
      setStatus('playing');
      statusRef.current = 'playing';
    },
    [clearHighlight, ensureAudio],
  );

  const advance = useCallback(
    (delta: number) => {
      playSegment(segmentIndexRef.current + delta);
    },
    [playSegment],
  );

  const handleAudioFailure = useCallback(() => {
    if (statusRef.current !== 'playing') return;
    failuresRef.current += 1;
    // Missing/corrupt audio degrades by skipping; a run of failures stops cleanly
    // instead of spinning through the whole book.
    if (failuresRef.current >= 5 || segmentIndexRef.current + 1 >= playableRef.current.length) {
      setStatus('error');
      statusRef.current = 'error';
      clearHighlight();
      return;
    }
    advance(1);
  }, [advance, clearHighlight]);
  handleAudioFailureRef.current = handleAudioFailure;

  // Wire audio element events once.
  useEffect(() => {
    const audio = ensureAudio();
    const onTimeUpdate = () => {
      const segment = playableRef.current[segmentIndexRef.current];
      if (!segment || statusRef.current !== 'playing') return;
      failuresRef.current = 0;
      if (segment.clip_end_ms !== null && audio.currentTime * 1000 >= segment.clip_end_ms) {
        advance(1);
      }
    };
    const onEnded = () => {
      if (statusRef.current === 'playing') advance(1);
    };
    const onError = () => handleAudioFailure();
    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);
    return () => {
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
    };
  }, [advance, ensureAudio, handleAudioFailure]);

  const pause = useCallback(() => {
    pendingReadyCleanupRef.current?.();
    pendingReadyCleanupRef.current = null;
    audioRef.current?.pause();
    if (statusRef.current === 'loading') {
      generationRef.current += 1;
      setStatus('paused');
      statusRef.current = 'paused';
    } else if (statusRef.current === 'playing') {
      setStatus('paused');
      statusRef.current = 'paused';
    }
  }, []);

  const stop = useCallback(() => {
    generationRef.current += 1;
    pendingReadyCleanupRef.current?.();
    pendingReadyCleanupRef.current = null;
    setStatus('idle');
    statusRef.current = 'idle';
    setSegmentIndex(-1);
    segmentIndexRef.current = -1;
    expectedSpineRef.current = null;
    jumpingToExpectedRef.current = false;
    clearHighlight();
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      delete audio.dataset.ovSrc;
      audio.load();
    }
  }, [clearHighlight]);

  const start = useCallback(async () => {
    argsRef.current.onPlaybackStart();
    failuresRef.current = 0;
    let current = timelineRef.current;
    if (!current) {
      setStatus('loading');
      statusRef.current = 'loading';
      const generation = generationRef.current;
      try {
        current = await epubClient.epubGetMediaOverlay(argsRef.current.docId);
      } catch {
        if (generationRef.current === generation) {
          setStatus('error');
          statusRef.current = 'error';
        }
        return;
      }
      if (generationRef.current !== generation) return;
      timelineRef.current = current;
      playableRef.current = playableSegments(current);
      setTimeline(current);
    }
    const list = playableRef.current;
    if (list.length === 0) {
      setStatus('error');
      statusRef.current = 'error';
      return;
    }
    // Resume where paused; otherwise start at the first segment of (or after)
    // the chapter on stage, falling back to the book start.
    let index = segmentIndexRef.current;
    if (index < 0 || index >= list.length || statusRef.current === 'ended') {
      index = list.findIndex((s) => s.spine_index >= argsRef.current.spineIndex);
      if (index < 0) index = 0;
    }
    playSegment(index);
  }, [playSegment]);

  const toggle = useCallback(() => {
    if (statusRef.current === 'playing' || statusRef.current === 'loading') {
      pause();
    } else if (statusRef.current === 'paused' && segmentIndexRef.current >= 0) {
      argsRef.current.onPlaybackStart();
      const audio = ensureAudio();
      audio.playbackRate = rateRef.current;
      setStatus('playing');
      statusRef.current = 'playing';
      void audio.play().catch(() => handleAudioFailure());
    } else {
      void start();
    }
  }, [ensureAudio, handleAudioFailure, pause, start]);

  const step = useCallback(
    (delta: -1 | 1) => {
      if (segmentIndexRef.current < 0) {
        void start();
        return;
      }
      failuresRef.current = 0;
      playSegment(segmentIndexRef.current + delta);
    },
    [playSegment, start],
  );

  const setRate = useCallback((next: number) => {
    const clamped = clampMediaOverlayRate(next);
    setRateState(clamped);
    rateRef.current = clamped;
    if (audioRef.current) audioRef.current.playbackRate = clamped;
  }, []);

  // Manual chapter change (not the player's own jump) pauses narration and
  // clears the stale segment anchor so resuming starts from the new chapter.
  useEffect(() => {
    if (expectedSpineRef.current === null) return;
    if (spineIndex === expectedSpineRef.current) {
      jumpingToExpectedRef.current = false;
      return;
    }
    if (jumpingToExpectedRef.current) return;
    if (statusRef.current === 'playing' || statusRef.current === 'loading') {
      pause();
    }
    segmentIndexRef.current = -1;
    setSegmentIndex(-1);
    expectedSpineRef.current = null;
  }, [pause, spineIndex]);

  // Blur / hide pauses; unmount and document switch stop and release the track.
  // Clicking inside the chapter's own sandboxed iframe blurs the parent window
  // in WebView2/Chromium, so ignore blur when focus moved into an iframe.
  useEffect(() => {
    const onBlur = () => {
      if (document.activeElement?.tagName === 'IFRAME') return;
      pause();
    };
    const onVisibility = () => {
      if (document.hidden) pause();
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [pause]);

  useEffect(() => {
    return () => {
      generationRef.current += 1;
      pendingReadyCleanupRef.current?.();
      pendingReadyCleanupRef.current = null;
      statusRef.current = 'idle';
      const audio = audioRef.current;
      if (audio) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
    };
  }, [docId]);

  // A different book in the same viewer instance resets the player.
  const docIdRef = useRef(docId);
  useEffect(() => {
    if (docIdRef.current !== docId) {
      docIdRef.current = docId;
      timelineRef.current = null;
      playableRef.current = [];
      setTimeline(null);
      stop();
    }
  }, [docId, stop]);

  return {
    status,
    segmentIndex,
    segmentCount: segments.length,
    rate,
    toggle,
    stop,
    step,
    setRate,
  };
}
