import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, TextTailPollResponse } from '../types/engine';

const logTab: DocOpenResponse = {
  doc_id: 301,
  file_id: 'log-1',
  uri: 'file:///D:/logs/service.log',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'service.log', mime_or_ext: 'log', size_bytes: 2048 },
  fast_fingerprint: 'fp-log-1',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 3,
};

describe('Slice P0: Log filter view, context expansion, level facets, and Smart Tail -F', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('switches Find -> Filter with regex/exclude/level facets, expands ±5 context, and jumps back to source line', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textSearch').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8', 'GB18030'],
      total_lines: 6,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 2048,
    });
    const viewportSpy = vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 6,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '2026-12-04T10:00:00Z INFO startup',
          truncated: false,
          total_line_bytes: 33,
        },
        {
          line_number: 3,
          byte_offset: 120,
          text: '2026-12-04T10:00:03Z ERROR timeout trace=t-9',
          truncated: false,
          total_line_bytes: 44,
        },
      ],
    });
    const filterApplySpy = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 1,
      scanned_lines: 6,
      level_counts: { error: 1, warn: 1, info: 3, debug: 1, other: 0 },
      truncated: false,
      attached_stack_lines: 0, scanning: false,
    });
    const filteredVpSpy = vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 1,
      total_lines: 6,
      lines: [
        {
          line_number: 3,
          byte_offset: 120,
          text: '2026-12-04T10:00:03Z ERROR timeout trace=t-9',
          truncated: false,
          total_line_bytes: 44,
        },
      ],
    });
    const contextSpy = vi.spyOn(engineClient, 'textReadContextLines').mockResolvedValue([
      { line_number: 0, byte_offset: 0, text: '2026-12-04T10:00:00Z INFO startup', truncated: false, total_line_bytes: 33 },
      { line_number: 1, byte_offset: 40, text: '2026-12-04T10:00:01Z INFO dispatch', truncated: false, total_line_bytes: 35 },
      {
        line_number: 2,
        byte_offset: 80,
        text: '2026-12-04T10:00:02Z WARN retrying upstream',
        truncated: false,
        total_line_bytes: 43,
      },
      {
        line_number: 3,
        byte_offset: 120,
        text: '2026-12-04T10:00:03Z ERROR timeout trace=t-9',
        truncated: false,
        total_line_bytes: 44,
      },
      {
        line_number: 4,
        byte_offset: 165,
        text: '2026-12-04T10:00:04Z INFO fallback succeeded',
        truncated: false,
        total_line_bytes: 44,
      },
      { line_number: 5, byte_offset: 210, text: '2026-12-04T10:00:05Z DEBUG done', truncated: false, total_line_bytes: 32 },
    ]);

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={logTab} />
      </I18nextProvider>,
    );

    expect(await screen.findByText('2026-12-04T10:00:00Z INFO startup')).toBeInTheDocument();

    // Open search/filter bar via Ctrl+F
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(await screen.findByTestId('text-search-filter-bar')).toBeInTheDocument();

    // Toggle regex, case-sensitivity, exclude, and ERROR level facet (auto-activates Filter)
    fireEvent.click(screen.getByTestId('search-regex-toggle'));
    fireEvent.click(screen.getByTestId('search-case-toggle'));
    fireEvent.change(screen.getByTestId('search-exclude-input'), {
      target: { value: 'health' },
    });
    fireEvent.change(screen.getByPlaceholderText('Find in document...'), {
      target: { value: 'timeout.*t-9' },
    });
    fireEvent.click(screen.getByTestId('level-facet-error'));

    await waitFor(() => {
      expect(filterApplySpy).toHaveBeenLastCalledWith(
        logTab.doc_id,
        {
          include: 'timeout.*t-9',
          exclude: 'health',
          case_sensitive: true,
          use_regex: true,
          levels: ['error'],
        },
        expect.any(Number),
      );
      expect(filteredVpSpy).toHaveBeenCalled();
    });

    expect(screen.getByTestId('filter-match-count')).toHaveTextContent('1 / 6 lines');

    // Expand ±5 context inline
    fireEvent.click(screen.getByTestId('context-toggle-3'));
    await waitFor(() => {
      expect(contextSpy).toHaveBeenCalledWith(logTab.doc_id, 3, 5, 5, 0, 8192);
    });
    const drawer = await screen.findByTestId('context-drawer-3');
    expect(within(drawer).getByText(/WARN retrying upstream/)).toBeInTheDocument();

    // Jump back to full source view at line 4 (0-indexed 3)
    viewportSpy.mockClear();
    fireEvent.click(screen.getByTestId('jump-source-3'));
    await waitFor(() => {
      expect(viewportSpy).toHaveBeenCalledWith(logTab.doc_id, 3, expect.any(Number), 0, 8192);
    });
    const applied = filterApplySpy.mock.calls.length;
    filteredVpSpy.mockClear();
    fireEvent.click(screen.getByTestId('search-mode-filter'));
    expect(await screen.findByTestId('context-drawer-3')).toHaveTextContent('WARN retrying upstream');
    expect(filterApplySpy).toHaveBeenCalledTimes(applied);
    expect(filteredVpSpy).toHaveBeenCalled();
    expect(screen.getByTestId('search-exclude-input')).toHaveValue('health');
  });

  async function renderTailLog(atEnd = false) {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 120,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 6400,
    });
    let totalLines = 120;
    vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_doc, start, count) => ({
      start_line: start,
      total_lines: totalLines,
      indexing_complete: true,
      lines: Array.from({ length: Math.min(count, Math.max(0, totalLines - start)) }, (_, i) => ({
        line_number: start + i,
        byte_offset: (start + i) * 32,
        text: `2026-12-04T10:00:00Z ${start + i === 121 ? "ERROR" : "INFO"} line-${start + i + 1}`,
        truncated: false,
        total_line_bytes: 32,
      })),
    }));

    const viewer = (tab: DocOpenResponse) => (
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={tab} />
      </I18nextProvider>
    );
    const { rerender } = render(viewer(logTab));
    expect(await screen.findByText(`2026-12-04T10:00:00Z INFO line-${atEnd ? 120 : 1}`)).toBeInTheDocument();
    vi.useFakeTimers();
    return {
      setTotalLines: (n: number) => { totalLines = n; },
      switchDoc: (tab: DocOpenResponse) => rerender(viewer(tab)),
    };
  }

  it('opens a log at its last viewport on opt-in without starting live Tail', async () => {
    localStorage.setItem('omniview.log.openEnd', '1');
    try {
      await renderTailLog(true);
      expect(vi.mocked(engineClient.textReadViewport).mock.calls[0][1]).toBeGreaterThan(0);
      expect(screen.queryByTestId('tail-paused-banner')).not.toBeInTheDocument();
    } finally {
      localStorage.removeItem('omniview.log.openEnd');
    }
  });

  function pendingPoll() {
    let resolve!: (response: TextTailPollResponse) => void;
    const promise = new Promise<TextTailPollResponse>((done) => { resolve = done; });
    return { promise, resolve };
  }

  const appended: TextTailPollResponse = {
    kind: 'appended', total_lines: 125, added_lines: 5, file_size: 6700, filtered_total_lines: null,
  };
  const rotated: TextTailPollResponse = {
    kind: 'rotated', total_lines: 2, added_lines: 2, file_size: 120, filtered_total_lines: null,
  };
  const tick = (ms = 250) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('supports Smart Tail -F auto-follow, auto-pause on upward scroll, resume, and rotation notice', async () => {
    const { setTotalLines } = await renderTailLog();
    const first = pendingPoll();
    const nextAppend = pendingPoll();
    const pollSpy = vi.spyOn(engineClient, 'textPollTail')
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ ...appended, kind: 'unchanged', added_lines: 0 })
      .mockReturnValueOnce(nextAppend.promise)
      .mockResolvedValueOnce(rotated);
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    await tick(249);
    expect(pollSpy).not.toHaveBeenCalled();
    await tick(1);
    expect(pollSpy).toHaveBeenCalledTimes(1);

    // Scroll into history while the first poll is still reading the file.
    const scroller = screen.getByTestId('text-virtual-scroller');
    scroller.scrollTop = 10;
    fireEvent.scroll(scroller);
    await tick(500);
    expect(pollSpy).toHaveBeenCalledTimes(1);
    setTotalLines(125);
    await act(async () => { first.resolve(appended); });
    const pausedBanner = screen.getByTestId('tail-paused-banner');
    expect(pausedBanner).toHaveTextContent('Paused');
    expect(pausedBanner).toHaveTextContent('+5 lines');
    expect(pausedBanner).toHaveTextContent('1 ERROR');
    expect(scroller.scrollTop).toBe(10);
    await tick();
    expect(pollSpy).toHaveBeenCalledTimes(2);
    expect(pausedBanner).toHaveTextContent('+5 lines');

    // Resume while the next append is in flight: apply it as following, not paused.
    // LOG-15: the unchanged poll above backed the interval off to 500ms.
    await tick(500);
    expect(pollSpy).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByTestId('tail-resume-btn'));
    expect(screen.queryByTestId('tail-paused-banner')).not.toBeInTheDocument();
    const resumedTop = scroller.scrollTop;
    expect(resumedTop).toBeGreaterThan(10);
    setTotalLines(126);
    await act(async () => { nextAppend.resolve({ ...appended, total_lines: 126, added_lines: 1 }); });
    expect(scroller.scrollTop).toBeGreaterThan(resumedTop);
    expect(screen.getByText('2026-12-04T10:00:00Z INFO line-126')).toBeInTheDocument();

    setTotalLines(2);
    await tick();
    expect(pollSpy).toHaveBeenCalledTimes(4);
    expect(screen.getByTestId('tail-event-notice')).toHaveTextContent('Log file rotated');
  });


  it('LOG-49: rotation racing a filter apply re-applies the intent on the new file', async () => {
    const { setTotalLines } = await renderTailLog();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    let resolveFirst!: (v: unknown) => void;
    const summary = (matched: number, total: number) => ({
      active: true, matched_lines: matched, scanned_lines: total,
      level_counts: { error: matched, warn: 0, info: total - matched, debug: 0, other: 0 },
      truncated: false, attached_stack_lines: 0, scanning: false,
    });
    const applySpy = vi.spyOn(engineClient, 'textFilterApply')
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r as typeof resolveFirst; }))
      .mockResolvedValue(summary(2, 11) as never);
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0, total_matched: 2, total_lines: 11,
      lines: [3, 7].map((n) => ({
        line_number: n, byte_offset: n * 32,
        text: `2026-12-04T10:00:00Z ERROR new-${n + 1}`, truncated: false, total_line_bytes: 32,
      })),
    });
    const pollSpy = vi.spyOn(engineClient, 'textPollTail')
      .mockResolvedValueOnce({ kind: 'unchanged', total_lines: 120, added_lines: 0, file_size: 6400, filtered_total_lines: null, indexing_complete: true })
      .mockResolvedValue({ kind: 'rotated', total_lines: 11, added_lines: 11, file_size: 352, filtered_total_lines: null, indexing_complete: true });
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(screen.getByTestId('text-search-filter-bar')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('level-facet-error'));
    await tick(180);
    expect(applySpy).toHaveBeenCalledTimes(1);
    // Rotation lands while the first apply is still in flight.
    setTotalLines(11);
    await tick(1000);
    expect(pollSpy).toHaveBeenCalled();
    expect(screen.getByTestId('tail-event-notice')).toHaveTextContent('Log file rotated');
    await act(async () => { resolveFirst(summary(12, 120)); });
    await tick(0);
    await tick(0);
    expect(applySpy).toHaveBeenCalledTimes(2);
    expect(applySpy.mock.calls[1][1]).toMatchObject({ levels: ['error'] });
    expect(screen.getByText(/re-filtered against the new content/)).toBeInTheDocument();
    expect(screen.getByTestId('filter-match-count')).toHaveTextContent('2 / 11 lines');
    expect(screen.getByText('2026-12-04T10:00:00Z ERROR new-4')).toBeInTheDocument();
    expect(screen.queryByText('2026-12-04T10:00:00Z INFO line-1')).not.toBeInTheDocument();
  });

  it.each(['disable', 'switch document'])('ignores a late poll after %s, even with following enabled again', async (endSession) => {
    const { switchDoc } = await renderTailLog();
    const stale = pendingPoll();
    const pollSpy = vi.spyOn(engineClient, 'textPollTail')
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(rotated);
    const toggle = () => fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    toggle();
    await tick();
    expect(pollSpy).toHaveBeenNthCalledWith(1, logTab.doc_id);
    const nextDocId = endSession === 'disable' ? logTab.doc_id : logTab.doc_id + 1;
    if (endSession === 'disable') toggle();
    else await act(async () => { switchDoc({ ...logTab, doc_id: nextDocId, file_id: 'log-2', uri: 'file:///D:/logs/other.log' }); });
    toggle();
    await act(async () => { stale.resolve(rotated); });
    expect(screen.queryByTestId('tail-event-notice')).not.toBeInTheDocument();
    await tick();
    expect(pollSpy).toHaveBeenCalledTimes(2);
    expect(pollSpy).toHaveBeenNthCalledWith(2, nextDocId);
    expect(screen.getByTestId('tail-event-notice')).toHaveTextContent('Log file rotated');
  });

  it('W1: surfaces tail poll errors visibly and clears them once polling recovers', async () => {
    await renderTailLog();
    const pollSpy = vi
      .spyOn(engineClient, 'textPollTail')
      .mockRejectedValueOnce(new Error('permission denied'))
      .mockResolvedValueOnce({
        kind: 'unchanged',
        total_lines: 120,
        added_lines: 0,
        file_size: 4096,
        filtered_total_lines: null,
        indexing_complete: true,
      });

    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    await tick();
    expect(pollSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('tail-event-notice')).toHaveTextContent('Tail update failed');

    // LOG-15: errors back off too; recovery poll lands after 500ms.
    await tick(500);
    expect(pollSpy).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('tail-event-notice')).not.toBeInTheDocument();
  });
});
