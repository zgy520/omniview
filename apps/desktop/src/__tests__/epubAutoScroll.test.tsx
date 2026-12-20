import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { EpubViewer } from '../components/EpubViewer';
import { initI18nWithManifest } from '../i18n';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, EpubBookInfo, EpubChapterContent } from '../types/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EPUB_AUTOSCROLL_PREFS_KEY,
  autoScrollPxPerSec,
  clampAutoScrollSpeed,
  useEpubAutoScroll,
} from '../components/epub/useEpubAutoScroll';
import { EPUB_FRAME_WHEEL_EVENT } from '../components/epub/epubFrameDocument';
import { engineClient } from '../services/engineClient';
import { frameScreen } from './support/frames';

/** Manual rAF clock: callbacks queue up and `pump` runs one frame at a timestamp. */
let rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
let rafSeq = 0;
function pump(ts: number) {
  const due = rafQueue;
  rafQueue = [];
  act(() => {
    for (const { cb } of due) cb(ts);
  });
}

function makeStage(scrollHeight = 2000, clientHeight = 500) {
  const stage = document.createElement('div');
  Object.defineProperty(stage, 'scrollHeight', { value: scrollHeight, configurable: true });
  Object.defineProperty(stage, 'clientHeight', { value: clientHeight, configurable: true });
  stage.scrollTop = 0;
  return { current: stage };
}

function mockReducedMotion(matches: boolean) {
  const listeners = new Set<(e: MediaQueryListEvent) => void>();
  const mql = {
    matches,
    media: '(prefers-reduced-motion: reduce)',
    addEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => listeners.delete(fn),
  };
  vi.stubGlobal('matchMedia', vi.fn(() => mql));
  return {
    setMatches(next: boolean) {
      mql.matches = next;
      act(() => {
        for (const fn of listeners) fn({ matches: next } as MediaQueryListEvent);
      });
    },
  };
}

function setup(overrides: Partial<Parameters<typeof useEpubAutoScroll>[0]> = {}) {
  const stageRef = overrides.stageRef ?? makeStage();
  const props = {
    stageRef,
    enabled: true,
    docId: 20,
    spineIndex: 0,
    stopOnSpineChange: true,
    ...overrides,
  };
  const hook = renderHook((p: typeof props) => useEpubAutoScroll(p), { initialProps: props });
  return { ...hook, stageRef, props };
}

describe('EPUB-02 auto-scroll', () => {
  beforeEach(() => {
    rafQueue = [];
    rafSeq = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafSeq += 1;
      rafQueue.push({ id: rafSeq, cb });
      return rafSeq;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue = rafQueue.filter((entry) => entry.id !== id);
    });
    mockReducedMotion(false);
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('maps speed steps to px/s and clamps persisted values', () => {
    expect([1, 2, 3, 4, 5].map(autoScrollPxPerSec)).toEqual([24, 48, 72, 96, 120]);
    expect(clampAutoScrollSpeed(0)).toBe(1);
    expect(clampAutoScrollSpeed(99)).toBe(5);
    expect(clampAutoScrollSpeed('junk')).toBe(2);
    expect(clampAutoScrollSpeed(undefined)).toBe(2);
  });

  it('scrolls at the chosen rate, accumulating sub-pixel frames at 1x', () => {
    const { result, stageRef } = setup();
    act(() => result.current.setSpeed(1));
    act(() => result.current.toggle());
    expect(result.current.active).toBe(true);
    // 60fps frames for one second: 24px/s must not round away to nothing.
    for (let frame = 0; frame <= 60; frame += 1) pump(frame * (1000 / 60));
    expect(stageRef.current!.scrollTop).toBeGreaterThanOrEqual(22);
    expect(stageRef.current!.scrollTop).toBeLessThanOrEqual(26);
    expect(result.current.active).toBe(true);
  });

  it('stops at chapter end and does not restart by itself', () => {
    const stageRef = makeStage(600, 500); // maxTop = 100
    stageRef.current!.scrollTop = 90;
    const { result } = setup({ stageRef });
    act(() => result.current.setSpeed(5));
    act(() => result.current.toggle());
    for (let frame = 0; frame <= 30 && result.current.active; frame += 1) {
      pump(frame * (1000 / 60));
    }
    expect(stageRef.current!.scrollTop).toBe(100);
    expect(result.current.active).toBe(false);
    pump(5000);
    expect(stageRef.current!.scrollTop).toBe(100);
  });

  it('stops immediately on manual wheel, frame wheel, pointer and key input', () => {
    for (const fire of [
      () => fireEvent.wheel(window),
      () => act(() => window.dispatchEvent(new Event(EPUB_FRAME_WHEEL_EVENT))),
      () => fireEvent.pointerDown(window),
      () => fireEvent.keyDown(window, { key: 'ArrowDown' }),
    ]) {
      const { result, unmount } = setup();
      act(() => result.current.toggle());
      pump(0);
      expect(result.current.active).toBe(true);
      fire();
      expect(result.current.active).toBe(false);
      unmount();
    }
  });

  it('keeps running for modifier-only keys and for its own controls (keyboard pause works)', () => {
    const { result } = setup();
    render(
      <div>
        <button type="button" data-testid="epub-autoscroll-toggle" onClick={result.current.toggle}>
          toggle
        </button>
        <select data-testid="epub-autoscroll-speed" aria-label="speed">
          <option value={2}>2x</option>
        </select>
      </div>,
    );
    act(() => result.current.toggle());
    pump(0);
    fireEvent.keyDown(window, { key: 'Shift' });
    expect(result.current.active).toBe(true);
    // Space on the focused toggle: keydown must not stop, the click pauses.
    const toggleBtn = document.querySelector('[data-testid="epub-autoscroll-toggle"]')!;
    fireEvent.keyDown(toggleBtn, { key: ' ' });
    expect(result.current.active).toBe(true);
    fireEvent.click(toggleBtn);
    expect(result.current.active).toBe(false);
    // Restart and change speed by keyboard on the select: must not stop.
    act(() => result.current.toggle());
    pump(100);
    const select = document.querySelector('[data-testid="epub-autoscroll-speed"]')!;
    fireEvent.keyDown(select, { key: 'ArrowDown' });
    fireEvent.pointerDown(select);
    expect(result.current.active).toBe(true);
  });

  it('stops on window blur and on document hidden', () => {
    const { result } = setup();
    act(() => result.current.toggle());
    pump(0);
    fireEvent.blur(window);
    expect(result.current.active).toBe(false);

    act(() => result.current.toggle());
    pump(100);
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    expect(result.current.active).toBe(false);
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  });

  it('keeps a user-started scroll running across changes to the system motion preference', () => {
    const motion = mockReducedMotion(false);
    const { result, stageRef } = setup();
    act(() => result.current.toggle());
    pump(16);
    pump(48);
    const before = stageRef.current!.scrollTop;
    motion.setMatches(true);
    pump(80);
    expect(result.current.active).toBe(true);
    expect(stageRef.current!.scrollTop).toBeGreaterThan(before);
    fireEvent.wheel(window);
    motion.setMatches(false);
    pump(112);
    expect(result.current.active).toBe(false);
  });

  it('stops on chapter/document/layout change, but crosses chapters in continuous mode', () => {
    const single = setup();
    act(() => single.result.current.toggle());
    pump(0);
    single.rerender({ ...single.props, spineIndex: 1 });
    expect(single.result.current.active).toBe(false);
    single.unmount();

    const continuous = setup({ stopOnSpineChange: false });
    act(() => continuous.result.current.toggle());
    pump(0);
    continuous.rerender({ ...continuous.props, spineIndex: 1 });
    expect(continuous.result.current.active).toBe(true);
    continuous.rerender({ ...continuous.props, spineIndex: 1, docId: 21 });
    expect(continuous.result.current.active).toBe(false);
    continuous.unmount();

    const layout = setup();
    act(() => layout.result.current.toggle());
    pump(0);
    layout.rerender({ ...layout.props, enabled: false });
    expect(layout.result.current.active).toBe(false);
  });

  it('persists speed as a global preference and hydrates it on mount', async () => {
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue({ speed: 4 });
    const { result } = setup();
    await act(async () => {});
    expect(result.current.speed).toBe(4);
    act(() => result.current.setSpeed(3));
    expect(engineClient.prefsSet).toHaveBeenCalledWith(EPUB_AUTOSCROLL_PREFS_KEY, { speed: 3 });
  });

  it('a speed chosen before hydration resolves is not overwritten', async () => {
    let resolveGet: (value: { speed: number }) => void = () => {};
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(
      () => new Promise<{ speed: number }>((resolve) => { resolveGet = resolve; }),
    );
    const { result } = setup();
    act(() => result.current.setSpeed(5));
    await act(async () => {
      resolveGet({ speed: 1 });
    });
    expect(result.current.speed).toBe(5);
  });

  it('cancels the animation frame and listeners on unmount', () => {
    const { result, stageRef, unmount } = setup();
    act(() => result.current.toggle());
    pump(0);
    const before = stageRef.current!.scrollTop;
    unmount();
    expect(rafQueue).toHaveLength(0);
    pump(1000);
    expect(stageRef.current!.scrollTop).toBe(before);
  });
});

describe('EPUB-02 auto-scroll controls in EpubViewer', () => {
  beforeEach(() => {
    rafQueue = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafSeq += 1;
      rafQueue.push({ id: rafSeq, cb });
      return rafSeq;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue = rafQueue.filter((entry) => entry.id !== id);
    });
    mockReducedMotion(false);
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue(undefined);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue(undefined);
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue({
      title: 'Auto Book', author: '', language: 'en', publisher: '', description: '',
      unique_identifier: 'auto-1', cover_href: null, rendition_layout: 'reflowable',
      rendition_spread: 'auto', total_spine_bytes: 512, landmarks: [], page_list: [],
      epub_version: '3.0', pub_date: '', rights: '', subjects: [],
      writing_mode_hint: null, direction_hint: null,
      page_progression: 'ltr', spine_count: 2,
      spine: [0, 1].map((i) => ({
        index: i, id: `ch${i}`, href: `ch${i}.xhtml`,
        media_type: 'application/xhtml+xml', linear: true, properties: '', byte_len: 256,
      })),
      toc: [],
    } as EpubBookInfo);
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) => ({
      spine_index: idx, title: `Chapter ${idx + 1}`, href: `ch${idx}.xhtml`,
      html: `<p data-ov-block="0">Chapter ${idx + 1} body</p>`, css: '',
      is_fixed_layout: false, linear: true, fixed_viewport: null,
      root: { html: {}, body: {} },
      prev_index: idx > 0 ? idx - 1 : null, next_index: idx < 1 ? idx + 1 : null,
    } as EpubChapterContent));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderViewer(viewState: Record<string, unknown> | null) {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const tab = {
      doc_id: 20, file_id: 'epub-auto', uri: 'file:///D:/epubs/auto.epub',
      viewer_kind: 'epub',
      capabilities: { read: true, search: false, outline: true, text_extract: false, edit: false, export: false },
      metadata: { title: 'auto.epub', mime_or_ext: 'epub', size_bytes: 1024 },
      fast_fingerprint: 'fp', canonical_key: null, identity_verified: false,
      last_anchor: null, zoom_scale: 1, view_state: viewState, open_ms: 1,
    } as unknown as DocOpenResponse;
    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={tab} />
      </I18nextProvider>,
    );
    await screen.findByTestId('epub-progress-bar');
  }

  it('shows toggle+speed in scroll mode, starts/stops, and stays available in continuous mode', async () => {
    await renderViewer(null);
    const toggle = screen.getByTestId('epub-autoscroll-toggle');
    expect(screen.getByTestId('epub-autoscroll-speed')).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    // Entering continuous mode stops the run but keeps the control available.
    fireEvent.click(screen.getByTestId('epub-continuous-toggle'));
    expect(screen.getByTestId('epub-autoscroll-toggle')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByTestId('epub-autoscroll-toggle'));
    expect(screen.getByTestId('epub-autoscroll-toggle')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.wheel(window);
    expect(screen.getByTestId('epub-autoscroll-toggle')).toHaveAttribute('aria-pressed', 'false');
  });

  it('scrolls the reading frame only on request with reduced motion enabled', async () => {
    mockReducedMotion(true);
    await renderViewer(null);
    const stage = await frameScreen.findByTestId('epub-reading-stage');
    Object.defineProperties(stage, {
      scrollHeight: { value: 2000, configurable: true },
      clientHeight: { value: 500, configurable: true },
    });
    const toggle = screen.getByTestId('epub-autoscroll-toggle');
    fireEvent.change(screen.getByTestId('epub-autoscroll-speed'), { target: { value: '5' } });
    pump(16);
    expect(stage.scrollTop).toBe(0);
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toggle);
    for (let frame = 1; frame <= 60; frame += 1) pump(16 + frame * (1000 / 60));
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(stage.scrollTop).toBeGreaterThanOrEqual(119);
    expect(stage.scrollTop).toBeLessThanOrEqual(121);
    fireEvent.click(toggle);
    const pausedAt = stage.scrollTop;
    pump(1080);
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(stage.scrollTop).toBe(pausedAt);
  });

  it('hides controls in paginated and vertical-writing layouts', async () => {
    await renderViewer({ layout: 'single' });
    expect(screen.queryByTestId('epub-autoscroll-toggle')).not.toBeInTheDocument();
  });

  it('hides controls in vertical scroll layout (horizontal scroll axis)', async () => {
    await renderViewer({ layout: 'scroll', writingMode: 'vertical', writingModeSource: 'user' });
    expect(screen.queryByTestId('epub-autoscroll-toggle')).not.toBeInTheDocument();
  });
});
