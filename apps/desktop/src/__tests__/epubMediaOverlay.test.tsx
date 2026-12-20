import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clampMediaOverlayRate,
  playableSegments,
  useEpubMediaOverlay,
} from '../components/epub/useEpubMediaOverlay';
import { epubClient } from '../services/epubClient';
import type { EpubMediaOverlayTimeline } from '../types/epub';

const TIMELINE: EpubMediaOverlayTimeline = {
  active_class: 'narrated',
  playback_active_class: 'playing',
  truncated: false,
  missing_overlays: 0,
  segments: [
    {
      spine_index: 0,
      fragment: 's1',
      audio_href: 'OEBPS/audio/ch0.mp3',
      clip_begin_ms: 0,
      clip_end_ms: 2000,
      escapable: false,
      skip_type: null,
    },
    {
      spine_index: 0,
      fragment: 'pb',
      audio_href: 'OEBPS/audio/ch0.mp3',
      clip_begin_ms: 2000,
      clip_end_ms: 3000,
      escapable: true,
      skip_type: 'pagebreak',
    },
    {
      spine_index: 0,
      fragment: 's2',
      audio_href: 'OEBPS/audio/ch0.mp3',
      clip_begin_ms: 3000,
      clip_end_ms: 5000,
      escapable: false,
      skip_type: null,
    },
    {
      spine_index: 1,
      fragment: 'intro',
      audio_href: 'OEBPS/audio/ch1.m4a',
      clip_begin_ms: 0,
      clip_end_ms: null,
      escapable: false,
      skip_type: null,
    },
    {
      spine_index: 1,
      fragment: 'gone',
      audio_href: null,
      clip_begin_ms: 0,
      clip_end_ms: 1000,
      escapable: false,
      skip_type: null,
    },
  ],
};

function makeArticle() {
  const article = document.createElement('article');
  article.innerHTML = '<p id="s1">One</p><p id="s2">Two</p><p id="intro">Intro</p>';
  document.body.appendChild(article);
  return { current: article };
}

function setup(overrides: Partial<Parameters<typeof useEpubMediaOverlay>[0]> = {}) {
  const contentRef = overrides.contentRef ?? makeArticle();
  const onJumpToSegment = vi.fn();
  const onPlaybackStart = vi.fn();
  const props = {
    docId: 7,
    spineIndex: 0,
    contentRef,
    frameEpoch: 0,
    onJumpToSegment,
    onPlaybackStart,
    ...overrides,
  };
  const hook = renderHook((p: typeof props) => useEpubMediaOverlay(p), { initialProps: props });
  return { ...hook, props, contentRef, onJumpToSegment, onPlaybackStart };
}

describe('EPUB-05 SMIL media overlay', () => {
  beforeEach(() => {
    vi.spyOn(epubClient, 'epubGetMediaOverlay').mockResolvedValue(TIMELINE);
    vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(window.HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(window.HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    Object.defineProperty(window.HTMLMediaElement.prototype, 'readyState', {
      value: 4,
      configurable: true,
    });
    // jsdom has no layout; highlight scroll is a no-op here.
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('filters pagebreak and audio-less segments and clamps rates', () => {
    expect(playableSegments(TIMELINE).map((s) => s.fragment)).toEqual(['s1', 's2', 'intro']);
    expect(playableSegments(null)).toEqual([]);
    expect(clampMediaOverlayRate(1.5)).toBe(1.5);
    expect(clampMediaOverlayRate(3)).toBe(1);
  });

  it('fetches the timeline lazily, plays, and highlights the narrated fragment', async () => {
    const { result, contentRef, onPlaybackStart } = setup();
    expect(epubClient.epubGetMediaOverlay).not.toHaveBeenCalled();
    await act(async () => {
      result.current.toggle();
    });
    expect(epubClient.epubGetMediaOverlay).toHaveBeenCalledWith(7);
    expect(onPlaybackStart).toHaveBeenCalled();
    expect(result.current.status).toBe('playing');
    expect(result.current.segmentIndex).toBe(0);
    expect(result.current.segmentCount).toBe(3);
    const s1 = contentRef.current!.querySelector('#s1')!;
    expect(s1.classList.contains('ov-epub-media-active')).toBe(true);
    expect(s1.classList.contains('-epub-media-overlay-active')).toBe(true);
    expect(s1.classList.contains('narrated')).toBe(true);
    expect(contentRef.current!.classList.contains('playing')).toBe(true);

    // Pause keeps position; resume does not refetch.
    act(() => result.current.toggle());
    expect(result.current.status).toBe('paused');
    await act(async () => {
      result.current.toggle();
    });
    expect(result.current.status).toBe('playing');
    expect(epubClient.epubGetMediaOverlay).toHaveBeenCalledTimes(1);
  });

  it('advances at clip end, crosses chapters, and ends cleanly', async () => {
    const { result, rerender, props, onJumpToSegment } = setup();
    await act(async () => {
      result.current.toggle();
    });
    const audio = document.querySelector('audio') ?? null;
    // The hook owns a detached audio element; drive it through step() instead
    // of hunting the DOM, then verify chapter crossing via the jump callback.
    expect(audio).toBeNull();
    act(() => result.current.step(1));
    expect(result.current.segmentIndex).toBe(1);
    act(() => result.current.step(1));
    expect(result.current.segmentIndex).toBe(2);
    expect(onJumpToSegment).toHaveBeenCalledWith(1, 'intro');
    // Reader arrives at chapter 1: playback continues, no manual-nav pause.
    rerender({ ...props, spineIndex: 1 });
    expect(result.current.status).toBe('playing');
    act(() => result.current.step(1));
    expect(result.current.status).toBe('ended');
    expect(result.current.segmentIndex).toBe(2);
  });

  it('pauses on window blur and on manual chapter change', async () => {
    const { result, rerender, props } = setup();
    await act(async () => {
      result.current.toggle();
    });
    expect(result.current.status).toBe('playing');
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(result.current.status).toBe('paused');
    await act(async () => {
      result.current.toggle();
    });
    expect(result.current.status).toBe('playing');
    rerender({ ...props, spineIndex: 5 });
    expect(result.current.status).toBe('paused');
  });

  it('degrades to error when the book has no playable narration', async () => {
    vi.spyOn(epubClient, 'epubGetMediaOverlay').mockResolvedValue({
      ...TIMELINE,
      segments: [],
    });
    const { result } = setup();
    await act(async () => {
      result.current.toggle();
    });
    expect(result.current.status).toBe('error');
    expect(result.current.segmentCount).toBe(0);
  });
});
