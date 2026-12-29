import { act, fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { TAIL_POLL_BASE_MS } from '../components/text/useTextTail';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';

const logTab: DocOpenResponse = {
  doc_id: 401,
  file_id: 'log-scroll',
  uri: 'file:///D:/logs/big.log',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'big.log', mime_or_ext: 'log', size_bytes: 3_200_000 },
  fast_fingerprint: 'fp-log-scroll',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 3,
};

const TOTAL = 100_000;

async function renderBigLog(total = TOTAL) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
    encoding: 'UTF-8',
    detected_encoding: 'UTF-8',
    supported_encodings: ['UTF-8'],
    total_lines: total,
    indexing_complete: true,
    is_markdown: false,
    is_csv: false,
    file_size: 3_200_000,
  });
  const viewportSpy = vi
    .spyOn(engineClient, 'textReadViewport')
    .mockImplementation(async (_doc, start, count) => ({
      start_line: start,
      total_lines: total,
      indexing_complete: true,
      lines: Array.from(
        { length: Math.min(count, Math.max(0, total - start)) },
        (_, i) => ({
          line_number: start + i,
          byte_offset: (start + i) * 32,
          text: `2026-12-04T10:00:00Z INFO line-${start + i + 1}`,
          truncated: false,
          total_line_bytes: 32,
        }),
      ),
    }));
  render(
    <I18nextProvider i18n={i18n}>
      <TextViewer tab={logTab} />
    </I18nextProvider>,
  );
  expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
  return viewportSpy;
}

describe('LOG-10 scroll smoothness', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  it('keeps Home visible when an older End read resolves after a cache hit', async () => {
    const spy = await renderBigLog();
    const read = spy.getMockImplementation()!;
    let release!: () => void;
    spy.mockImplementationOnce((...args) => new Promise((resolve) => {
      release = () => resolve(read(...args));
    }));
    fireEvent.keyDown(window, { ctrlKey: true, key: 'End' });
    fireEvent.keyDown(window, { ctrlKey: true, key: 'Home' });
    await act(async () => release());
    expect(screen.getByTestId('log-line-0')).toBeVisible();
    expect(screen.queryByTestId('log-line-99999')).toBeNull();
  });

  it.each(['appended', 'rotated'] as const)('refreshes an unchanged row count on Tail %s', async (kind) => {
    const spy = await renderBigLog(6);
    const read = spy.getMockImplementation()!;
    vi.spyOn(engineClient, 'textPollTail').mockImplementation(async () => {
      spy.mockImplementation(async (...args) => {
        const resp = await read(...args);
        resp.lines[resp.lines.length - 1].text = 'ERROR updated';
        return resp;
      });
      return { kind, total_lines: 6, added_lines: kind === 'rotated' ? 6 : 0,
        file_size: kind === 'rotated' ? 3_200_000 : 3_200_005, filtered_total_lines: null, indexing_complete: true };
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByTestId('tail-toggle-btn'));
      await act(async () => { await vi.advanceTimersByTimeAsync(TAIL_POLL_BASE_MS); });
      expect(engineClient.textPollTail).toHaveBeenCalledExactlyOnceWith(logTab.doc_id);
      expect(screen.getByText('ERROR updated')).toBeVisible();
      fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('scrolls 100 lines with single-digit viewport IPC calls', async () => {
    const viewportSpy = await renderBigLog();
    viewportSpy.mockClear();
    for (let i = 0; i < 100; i += 1) {
      await act(async () => {
        fireEvent.keyDown(window, { key: 'ArrowDown' });
      });
    }
    // The window cache slices locally; only runway prefetches hit IPC.
    // Before LOG-10 this was ~100 calls.
    expect(viewportSpy.mock.calls.length).toBeLessThanOrEqual(5);
    expect(viewportSpy.mock.calls[0][1]).toBe(60);
    expect(await screen.findByTestId('log-line-100')).toBeInTheDocument();
  });

  it('rewrites scrollTop on wrap toggle so the next scroll does not drift', async () => {
    await renderBigLog();
    for (let i = 0; i < 100; i += 1) {
      await act(async () => {
        fireEvent.keyDown(window, { key: 'ArrowDown' });
      });
    }
    expect(await screen.findByTestId('log-line-100')).toBeInTheDocument();
    const scroller = screen.getByTestId('text-virtual-scroller');
    const topBefore = scroller.scrollTop;
    expect(topBefore).toBeGreaterThan(0);
    // Simulate the stale offset a metrics change would leave behind, then
    // toggle wrap (Alt+Z): scrollTop must be rewritten from startLine.
    scroller.scrollTop = 0;
    await act(async () => {
      fireEvent.keyDown(window, { key: 'z', altKey: true });
    });
    expect(scroller.scrollTop).toBeGreaterThan(0);
    // One more step moves exactly one line, not a ratio jump.
    await act(async () => {
      fireEvent.keyDown(window, { key: 'ArrowDown' });
    });
    expect(await screen.findByTestId('log-line-101')).toBeInTheDocument();
    expect(screen.queryByTestId('log-line-1000')).not.toBeInTheDocument();
  });
});
