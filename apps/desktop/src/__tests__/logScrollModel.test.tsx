import { describe, expect, it, vi } from 'vitest';
import {
  advanceWrapSubline,
  createRafCoalescer,
  mapRowToScrollTop,
  mapScrollTopToRow,
} from '../components/text/utils/scrollModel';

describe('LOG-23 scroll model', () => {
  it('maps scrollTop to rows monotonically with reachable ends at the 4M cap', () => {
    const maxScrollTop = 4_000_000 - 900;
    const maxStartLine = 14_000_000;
    expect(mapScrollTopToRow(0, maxScrollTop, maxStartLine)).toBe(0);
    expect(mapScrollTopToRow(maxScrollTop, maxScrollTop, maxStartLine)).toBe(maxStartLine);
    expect(mapScrollTopToRow(-50, maxScrollTop, maxStartLine)).toBe(0);
    expect(mapScrollTopToRow(maxScrollTop + 50, maxScrollTop, maxStartLine)).toBe(maxStartLine);
    let prev = -1;
    for (let top = 0; top <= maxScrollTop; top += 9973) {
      const row = mapScrollTopToRow(top, maxScrollTop, maxStartLine);
      expect(row).toBeGreaterThanOrEqual(prev);
      prev = row;
    }
    // Inverse mapping is monotonic too and round-trips the ends.
    expect(mapRowToScrollTop(0, maxScrollTop, maxStartLine)).toBe(0);
    expect(mapRowToScrollTop(maxStartLine, maxScrollTop, maxStartLine)).toBe(maxScrollTop);
    let prevTop = -1;
    for (let row = 0; row <= maxStartLine; row += 123_457) {
      const top = mapRowToScrollTop(row, maxScrollTop, maxStartLine);
      expect(top).toBeGreaterThanOrEqual(prevTop);
      prevTop = top;
    }
  });

  it('coalesces 60 scroll pushes into one commit per frame with the latest value', () => {
    const frames: Array<() => void> = [];
    const commit = vi.fn();
    const coalescer = createRafCoalescer<number>((cb) => {
      frames.push(cb);
      return frames.length;
    }, commit);
    for (let i = 0; i < 60; i += 1) coalescer.push(i);
    expect(commit).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);
    frames[0]();
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith(59);
    // Next frame can commit again; cancel drops a pending value.
    coalescer.push(100);
    expect(frames).toHaveLength(2);
    frames[1]();
    expect(commit).toHaveBeenCalledTimes(2);
    expect(commit).toHaveBeenLastCalledWith(100);
    coalescer.push(200);
    coalescer.cancel();
    frames[2]();
    expect(commit).toHaveBeenCalledTimes(2);
  });

  it('walks every screen of a wrap row taller than 3 viewports before advancing rows', () => {
    const viewportHeightPx = 300;
    const rowHeightPx = 1000; // > 3 viewports
    const stepPx = 100;
    let offsetPx = 0;
    const seen: number[] = [0];
    for (let i = 0; i < 20; i += 1) {
      const next = advanceWrapSubline({
        offsetPx,
        deltaPx: stepPx,
        rowHeightPx,
        viewportHeightPx,
      });
      if (next.rowDelta !== 0) {
        expect(next.rowDelta).toBe(1);
        expect(offsetPx).toBe(rowHeightPx - viewportHeightPx);
        break;
      }
      offsetPx = next.offsetPx;
      seen.push(offsetPx);
    }
    // Every screen of the row is reachable: offsets cover [0, 700] in steps.
    expect(seen).toEqual([0, 100, 200, 300, 400, 500, 600, 700]);
    // Scrolling back up retraces the same screens, then leaves the row upward.
    let up = advanceWrapSubline({ offsetPx: 700, deltaPx: -100, rowHeightPx, viewportHeightPx });
    expect(up).toEqual({ offsetPx: 600, rowDelta: 0 });
    up = advanceWrapSubline({ offsetPx: 0, deltaPx: -100, rowHeightPx, viewportHeightPx });
    expect(up.rowDelta).toBe(-1);
    // A row that fits the viewport never engages sub-line offset.
    expect(
      advanceWrapSubline({ offsetPx: 0, deltaPx: 100, rowHeightPx: 280, viewportHeightPx }),
    ).toEqual({ offsetPx: 0, rowDelta: 1 });
  });

  it('treats zero deltas as a no-op and clamps stale over-sized offsets', () => {
    const params = { rowHeightPx: 1000, viewportHeightPx: 300 };
    expect(advanceWrapSubline({ ...params, offsetPx: 300, deltaPx: 0 }))
      .toEqual({ offsetPx: 300, rowDelta: 0 });
    // A row that shrank under a stale offset must scroll up, not flip down.
    expect(advanceWrapSubline({ ...params, offsetPx: 900, deltaPx: -100 }))
      .toEqual({ offsetPx: 600, rowDelta: 0 });
    expect(advanceWrapSubline({ ...params, offsetPx: 900, deltaPx: 100 }))
      .toEqual({ offsetPx: 0, rowDelta: 1 });
  });
});

import { act, fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';

const tab: DocOpenResponse = {
  doc_id: 423,
  file_id: 'log-scroll-model',
  uri: 'file:///D:/logs/big.log',
  viewer_kind: 'text',
  capabilities: {
    read: true, search: true, outline: false, text_extract: true, edit: false, export: false,
  },
  metadata: { title: 'big.log', mime_or_ext: 'log', size_bytes: 3_200_000 },
  fast_fingerprint: 'fp',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 3,
};

async function renderLog(total = 100_000) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
    encoding: 'UTF-8', detected_encoding: 'UTF-8', supported_encodings: ['UTF-8'],
    total_lines: total, indexing_complete: true, is_markdown: false, is_csv: false,
    file_size: 3_200_000,
  });
  vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_doc, start, count) => ({
    start_line: start, total_lines: total, indexing_complete: true,
    lines: Array.from({ length: Math.min(count, Math.max(0, total - start)) }, (_, i) => ({
      line_number: start + i, byte_offset: (start + i) * 32,
      text: `2026-12-04T10:00:00Z INFO line-${start + i + 1}`,
      truncated: false, total_line_bytes: 32,
    })),
  }));
  render(
    <I18nextProvider i18n={i18n}>
      <TextViewer tab={tab} />
    </I18nextProvider>,
  );
  expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
}

describe('LOG-23 TextViewer wiring', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  it('coalesces a 60-event scrollbar drag into one frame commit with target hint', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    await renderLog();
    const scroller = screen.getByTestId('text-virtual-scroller');
    frames.length = 0;
    for (let i = 1; i <= 60; i += 1) {
      fireEvent.scroll(scroller, { target: { scrollTop: i * 1000 } });
    }
    // Nothing committed before the frame runs.
    expect(screen.queryByTestId('scroll-drag-target')).toBeNull();
    expect(frames.length).toBeGreaterThanOrEqual(1);
    await act(async () => {
      for (const cb of frames.splice(0)) cb(performance.now());
    });
    const hint = await screen.findByTestId('scroll-drag-target');
    expect(hint.textContent).toMatch(/Line [\d,]+/);
    vi.unstubAllGlobals();
  });

  it('LOG-24 preserves an exact deep jump through horizontal scroll events', async () => {
    await renderLog(6_478_737);
    const scroller = screen.getByTestId('text-virtual-scroller');
    // jsdom does not quantize scrollTop like a browser; emulate its pixel rounding.
    let top = 0;
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true, get: () => top, set: (v: number) => { top = Math.round(v); },
    });
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    fireEvent.change(await screen.findByTestId('goto-input'), { target: { value: '3587252' } });
    fireEvent.click(screen.getByTestId('goto-submit-btn'));
    expect(await screen.findByTestId('log-line-3587251')).toBeInTheDocument();
    const initialTop = scroller.scrollTop;
    // Consume the programmatic event, then a pure horizontal event.
    fireEvent.scroll(scroller);
    await act(async () => {
      fireEvent.scroll(scroller, { target: { scrollLeft: 1200 } });
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(scroller.scrollTop).toBe(initialTop);
    expect(screen.getByTestId('log-line-3587251')).toBeInTheDocument();
    expect(screen.queryByTestId('scroll-drag-target')).not.toBeInTheDocument();
    // A vertical move and return within the same frame is also a no-op.
    await act(async () => {
      fireEvent.scroll(scroller, { target: { scrollTop: initialTop + 10 } });
      fireEvent.scroll(scroller, { target: { scrollTop: initialTop } });
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(screen.getByTestId('log-line-3587251')).toBeInTheDocument();
    expect(screen.queryByTestId('scroll-drag-target')).not.toBeInTheDocument();
  });

  it('walks sub-line screens of a tall wrap row before advancing the start row', async () => {
    await renderLog();
    await act(async () => {
      fireEvent.keyDown(window, { key: 'z', altKey: true });
    });
    const restoreHeight = mockTallFirstRow();
    try {
      const offsetEl = () => screen.getByTestId('text-viewport-offset');
      expect(offsetEl().dataset.offsetPx).toBe('0');
      for (let i = 0; i < 10; i += 1) {
        await act(async () => {
          fireEvent.keyDown(window, { key: 'ArrowDown' });
        });
      }
      // Still on row 0, but scrolled into its middle screens.
      expect(screen.getByTestId('log-line-0')).toBeInTheDocument();
      expect(Number(offsetEl().dataset.offsetPx)).toBeGreaterThan(0);
      // Keep going: offset caps at rowHeight-viewport, then row advances.
      for (let i = 0; i < 200 && screen.queryByTestId('log-line-0'); i += 1) {
        await act(async () => {
          fireEvent.keyDown(window, { key: 'ArrowDown' });
        });
      }
      expect(screen.queryByTestId('log-line-0')).toBeNull();
      expect(screen.getByTestId('log-line-1')).toBeInTheDocument();
    } finally {
      restoreHeight();
    }
  });

  it('drops the wrap sub-line offset when wrap is toggled off and on', async () => {
    await renderLog();
    await act(async () => {
      fireEvent.keyDown(window, { key: 'z', altKey: true });
    });
    const restoreHeight = mockTallFirstRow();
    try {
      for (let i = 0; i < 5; i += 1) {
        await act(async () => {
          fireEvent.keyDown(window, { key: 'ArrowDown' });
        });
      }
      expect(Number(screen.getByTestId('text-viewport-offset').dataset.offsetPx)).toBeGreaterThan(0);
      await act(async () => {
        fireEvent.keyDown(window, { key: 'z', altKey: true });
      });
      await act(async () => {
        fireEvent.keyDown(window, { key: 'z', altKey: true });
      });
      expect(Number(screen.getByTestId('text-viewport-offset').dataset.offsetPx)).toBe(0);
    } finally {
      restoreHeight();
    }
  });

  it('leaves a tall wrap row on Ctrl+End instead of stopping at its bottom', async () => {
    await renderLog();
    await act(async () => {
      fireEvent.keyDown(window, { key: 'z', altKey: true });
    });
    const restoreHeight = mockTallFirstRow();
    try {
      for (let i = 0; i < 3; i += 1) {
        await act(async () => {
          fireEvent.keyDown(window, { key: 'ArrowDown' });
        });
      }
      expect(Number(screen.getByTestId('text-viewport-offset').dataset.offsetPx)).toBeGreaterThan(0);
      await act(async () => {
        fireEvent.keyDown(window, { key: 'End', ctrlKey: true });
      });
      expect(await screen.findByTestId('log-line-99999')).toBeInTheDocument();
      expect(Number(screen.getByTestId('text-viewport-offset').dataset.offsetPx)).toBe(0);
    } finally {
      restoreHeight();
    }
  });

  it('re-enters a tall wrap row from below at its bottom screen and walks upward', async () => {
    await renderLog(3);
    await act(async () => {
      fireEvent.keyDown(window, { key: 'z', altKey: true });
    });
    const restoreHeight = mockTallFirstRow();
    try {
      for (let i = 0; i < 200 && screen.queryByTestId('log-line-0'); i += 1) {
        await act(async () => {
          fireEvent.keyDown(window, { key: 'ArrowDown' });
        });
      }
      expect(await screen.findByTestId('log-line-1')).toBeInTheDocument();
      expect(Number(screen.getByTestId('text-viewport-offset').dataset.offsetPx)).toBe(0);
      await act(async () => {
        fireEvent.keyDown(window, { key: 'ArrowUp' });
      });
      expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
      // 2000px row - 600px viewport, not the row top.
      expect(Number(screen.getByTestId('text-viewport-offset').dataset.offsetPx)).toBe(1400);
      await act(async () => {
        fireEvent.keyDown(window, { key: 'ArrowUp' });
      });
      expect(Number(screen.getByTestId('text-viewport-offset').dataset.offsetPx)).toBe(1378);
    } finally {
      restoreHeight();
    }
  });

  it('walks a tall wrap row even when the file has fewer rows than the viewport', async () => {
    await renderLog(2);
    await act(async () => {
      fireEvent.keyDown(window, { key: 'z', altKey: true });
    });
    const restoreHeight = mockTallFirstRow();
    try {
      await act(async () => {
        fireEvent.keyDown(window, { key: 'ArrowDown' });
      });
      expect(Number(screen.getByTestId('text-viewport-offset').dataset.offsetPx)).toBe(22);
      for (let i = 0; i < 200 && screen.queryByTestId('log-line-0'); i += 1) {
        await act(async () => {
          fireEvent.keyDown(window, { key: 'ArrowDown' });
        });
      }
      expect(await screen.findByTestId('log-line-1')).toBeInTheDocument();
      await act(async () => {
        fireEvent.keyDown(window, { key: 'ArrowUp' });
      });
      expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
      expect(Number(screen.getByTestId('text-viewport-offset').dataset.offsetPx)).toBe(1400);
    } finally {
      restoreHeight();
    }
  });

  it('keeps the bottom screen of a single tall wrapped row instead of snapping to top', async () => {
    await renderLog(1);
    await act(async () => {
      fireEvent.keyDown(window, { key: 'z', altKey: true });
    });
    const restoreHeight = mockTallFirstRow();
    try {
      for (let i = 0; i < 120; i += 1) {
        await act(async () => {
          fireEvent.keyDown(window, { key: 'ArrowDown' });
        });
      }
      expect(Number(screen.getByTestId('text-viewport-offset').dataset.offsetPx)).toBe(1400);
      await act(async () => {
        fireEvent.keyDown(window, { key: 'ArrowDown' });
      });
      expect(screen.getByTestId('log-line-0')).toBeInTheDocument();
      expect(Number(screen.getByTestId('text-viewport-offset').dataset.offsetPx)).toBe(1400);
    } finally {
      restoreHeight();
    }
  });

  it('cancels a pending coalesced drag commit when a keyboard scroll lands first', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    try {
      await renderLog();
      const scroller = screen.getByTestId('text-virtual-scroller');
      frames.length = 0;
      fireEvent.scroll(scroller, { target: { scrollTop: 2_000_000 } });
      expect(frames.length).toBe(1);
      const pendingFrame = frames.splice(0);
      await act(async () => {
        fireEvent.keyDown(window, { key: 'ArrowDown' });
      });
      await act(async () => {
        for (const cb of pendingFrame) cb(performance.now());
      });
      expect(await screen.findByTestId('log-line-1')).toBeInTheDocument();
      expect(screen.queryByTestId('log-line-1000')).toBeNull();
      expect(screen.queryByTestId('scroll-drag-target')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// jsdom has no layout: report the first row as 2000px tall (>3x the 600px
// default viewport) so the sub-line model engages, then restore the prototype.
function mockTallFirstRow() {
  const proto = HTMLElement.prototype;
  const original = Object.getOwnPropertyDescriptor(proto, 'offsetHeight');
  Object.defineProperty(proto, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.dataset.testid === 'log-line-0' ? 2000 : 0;
    },
  });
  return () => {
    if (original) Object.defineProperty(proto, 'offsetHeight', original);
    else delete (proto as unknown as Record<string, unknown>).offsetHeight;
  };
}
