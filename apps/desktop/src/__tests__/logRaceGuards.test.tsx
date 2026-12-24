import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { mockBookmarkClient } from './support/bookmarkClient';
import type { EngineEvent } from '../generated/core';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';

const logTab: DocOpenResponse = {
  doc_id: 601,
  file_id: 'log-race',
  uri: 'file:///D:/logs/race.log',
  viewer_kind: 'text',
  capabilities: {
    read: true, search: true, outline: false, text_extract: true, edit: false, export: false,
  },
  metadata: { title: 'race.log', mime_or_ext: 'log', size_bytes: 64_000 },
  fast_fingerprint: 'fp-log-race',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 3,
};

const TOTAL = 1000;

function lineText(n: number): string {
  const level = n % 10 === 0 ? 'ERROR' : n % 5 === 0 ? 'WARN' : 'INFO';
  return `2026-12-04T10:00:00Z ${level} line-${n}`;
}

function slice(n: number) {
  return {
    line_number: n,
    byte_offset: n * 64,
    text: lineText(n),
    truncated: false,
    total_line_bytes: 64,
  };
}

interface Harness {
  emit: (evt: EngineEvent) => void;
  searchSpy: { mock: { calls: unknown[][] } };
}

async function renderRaceLog(
  cancelImpl?: (requestId: number) => Promise<void>,
  initialList?: Promise<[]>,
): Promise<Harness> {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  let emitEvent: ((evt: EngineEvent) => void) | undefined;
  vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async (cb) => {
    emitEvent = cb as typeof emitEvent;
    return () => {};
  });
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'requestCancel').mockImplementation(
    cancelImpl ?? (async () => {}),
  );
  const list = vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
  if (initialList) list.mockReturnValueOnce(initialList);
  vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
    encoding: 'UTF-8',
    detected_encoding: 'UTF-8',
    supported_encodings: ['UTF-8'],
    total_lines: TOTAL,
    indexing_complete: true,
    is_markdown: false,
    is_csv: false,
    file_size: 64_000,
  });
  vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_doc, start, count) => ({
    start_line: start,
    total_lines: TOTAL,
    indexing_complete: true,
    lines: Array.from(
      { length: Math.min(count, Math.max(0, TOTAL - start)) },
      (_, i) => slice(start + i),
    ),
  }));
  vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
    active: false,
    matched_lines: 0,
    scanned_lines: TOTAL,
    level_counts: { error: 100, warn: 100, info: 800, debug: 0, other: 0 },
    truncated: false,
    attached_stack_lines: 0,
    scanning: false,
  });
  vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
    start_index: 0,
    total_matched: 0,
    total_lines: TOTAL,
    lines: [],
  });
  const searchSpy = vi
    .spyOn(engineClient, 'textSearch')
    .mockImplementation(async (_doc, query, _cs, reqId) => {
      const hits = Array.from({ length: TOTAL }, (_, i) => i)
        .filter((n) => lineText(n).toLowerCase().includes(query.toLowerCase()))
        .map((n) => ({
          kind: 'text_byte_range' as const,
          start_byte: n * 64,
          end_byte: n * 64 + 5,
          line_hint: n,
        }));
      emitEvent?.({
        event: 'search_hit_batch',
        request_id: reqId,
        doc_id: logTab.doc_id,
        anchors: hits,
      });
      emitEvent?.({
        event: 'viewer_event',
        viewer_kind: 'text',
        topic: 'search_completed',
        request_id: reqId,
        doc_id: logTab.doc_id,
        payload: {
          total_hits: hits.length,
          scanned_lines: TOTAL,
          truncated: false,
          partial: false,
          cancelled: false,
          completed: true,
          failed: false,
        },
      } as EngineEvent);
    });
  vi.spyOn(engineClient, 'textPollTail').mockResolvedValue({
    kind: 'unchanged',
    total_lines: TOTAL,
    added_lines: 0,
    file_size: 64_000,
    filtered_total_lines: null,
    indexing_complete: true,
  });
  vi.spyOn(engineClient, 'textGetTimeHistogram').mockResolvedValue({
    buckets: [],
    has_timestamps: false,
    min_ms: 0,
    max_ms: 0,
    total_lines: TOTAL,
    filtered: false,
    partial: false,
  } as never);
  render(
    <I18nextProvider i18n={i18n}>
      <TextViewer tab={logTab} />
    </I18nextProvider>,
  );
  expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
  return {
    emit: (evt) => emitEvent?.(evt),
    searchSpy: searchSpy as unknown as Harness['searchSpy'],
  };
}

async function openFind() {
  fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
  return screen.findByPlaceholderText('Find in document...');
}

describe('LOG-12 race guards', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('discards a filtered excerpt if the query changes before the clipboard write', async () => {
    await renderRaceLog();
    const input = await openFind();
    vi.mocked(engineClient.textFilterApply).mockResolvedValue({
      active: true, matched_lines: 1, scanned_lines: TOTAL, scanning: false,
      level_counts: { error: 1, warn: 0, info: 0, debug: 0, other: 0 },
      truncated: false, attached_stack_lines: 0,
    });
    vi.mocked(engineClient.textReadFilteredViewport).mockResolvedValue({
      start_index: 0, total_matched: 1, total_lines: TOTAL, lines: [slice(0)],
    });
    fireEvent.click(screen.getByTestId('level-facet-error'));
    await waitFor(() => expect(engineClient.textReadFilteredViewport).toHaveBeenCalled());
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      let finish!: () => void;
      vi.spyOn(engineClient, 'textBuildExcerpt').mockImplementation(() => new Promise((resolve) => {
        finish = () => resolve({ content: 'ERROR old', line_count: 1, redacted_count: 0, truncated: false });
      }));
      fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
      fireEvent.click(screen.getByTestId('export-toggle-btn'));
      fireEvent.click(await screen.findByTestId('export-source-filtered'));
      fireEvent.click(screen.getByTestId('export-copy-btn'));
      fireEvent.change(input, { target: { value: 'replacement' } });
      await act(async () => finish());
      expect(writeText).not.toHaveBeenCalled();
      expect(screen.queryByTestId('export-status-msg')).toBeNull();
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('a slow cancel ack cannot let an older find query win over the newer one', async () => {
    let releaseFirstCancel: (() => void) | undefined;
    let cancelCalls = 0;
    // Call 1 cancels the placeholder id rotated in on restore; call 2 is
    // the WARN query cancelling the baseline search — delay that one.
    const { searchSpy } = await renderRaceLog(async () => {
      cancelCalls += 1;
      if (cancelCalls === 2) {
        await new Promise<void>((resolve) => {
          releaseFirstCancel = resolve;
        });
      }
    });
    const input = await openFind();

    // Baseline search completes (100 ERROR hits).
    fireEvent.change(input, { target: { value: 'ERROR' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('1 / 100');
    });

    // Older query WARN starts but its cancel acknowledgement is delayed.
    fireEvent.change(input, { target: { value: 'WARN' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    // Newer query INFO runs to completion meanwhile (800 hits).
    fireEvent.change(input, { target: { value: 'INFO' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('1 / 800');
    });

    // The delayed acknowledgement finally lands: WARN must never start.
    await act(async () => {
      releaseFirstCancel?.();
    });
    const queries = searchSpy.mock.calls.map((call) => call[1]);
    expect(queries).toEqual(['ERROR', 'INFO']);
    expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('1 / 800');
  });
  it('stopping a scan invalidates its id so late batches cannot revive it', async () => {
    const { emit } = await renderRaceLog();
    let stoppedRequestId = 0;
    vi.spyOn(engineClient, 'textSearch').mockImplementation(async (_doc, _q, _cs, reqId) => {
      stoppedRequestId = reqId;
      emit({
        event: 'search_hit_batch',
        request_id: reqId,
        doc_id: logTab.doc_id,
        anchors: Array.from({ length: 10 }, (_, i) => ({
          kind: 'text_byte_range' as const,
          start_byte: i * 640,
          end_byte: i * 640 + 5,
          line_hint: i * 10,
        })),
      });
      emit({
        event: 'viewer_event',
        viewer_kind: 'text',
        topic: 'search_completed',
        request_id: reqId,
        doc_id: logTab.doc_id,
        payload: {
          total_hits: 10, scanned_lines: 100, truncated: false,
          partial: false, cancelled: false, completed: false, failed: false,
        },
      } as EngineEvent);
    });
    const input = await openFind();
    fireEvent.change(input, { target: { value: 'ERROR' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('1 / 10');
    }).catch((e) => { console.log('DEBUG count=', screen.queryByTestId('search-results-count-trigger')?.textContent, 'input=', (input as HTMLInputElement).value); throw e; });
    fireEvent.click(screen.getByTestId('search-results-drawer-toggle'));
    const stopBtn = await screen.findByTestId('search-results-stop-btn');
    fireEvent.click(stopBtn);
    await waitFor(() => {
      expect(screen.queryByTestId('search-results-stop-btn')).not.toBeInTheDocument();
    });

    // Batches and progress already in flight for the stopped id arrive late.
    await act(async () => {
      emit({
        event: 'search_hit_batch',
        request_id: stoppedRequestId,
        doc_id: logTab.doc_id,
        anchors: Array.from({ length: 5 }, (_, i) => ({
          kind: 'text_byte_range' as const,
          start_byte: (100 + i) * 640,
          end_byte: (100 + i) * 640 + 5,
          line_hint: (100 + i) * 10,
        })),
      });
      emit({
        event: 'viewer_event',
        viewer_kind: 'text',
        topic: 'search_completed',
        request_id: stoppedRequestId,
        doc_id: logTab.doc_id,
        payload: {
          total_hits: 15, scanned_lines: 200, truncated: false,
          partial: false, cancelled: false, completed: false, failed: false,
        },
      } as EngineEvent);
    });
    expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('1 / 10');
    expect(screen.queryByTestId('search-results-scanning')).not.toBeInTheDocument();
    expect(screen.queryByTestId('search-results-stop-btn')).not.toBeInTheDocument();
  });
  it('a delayed initial list cannot hide a confirmed bookmark', async () => {
    let release!: () => void;
    const oldList = new Promise<[]>((resolve) => { release = () => resolve([]); });
    await renderRaceLog(undefined, oldList);
    expect(engineClient.docListBookmarks).toHaveBeenCalledTimes(1);
    const apply = mockBookmarkClient();
    fireEvent.click(screen.getByTestId('bookmark-toggle-0'));
    expect(await screen.findByTestId('bookmark-jump-0')).toBeVisible();
    await act(async () => release());
    expect(screen.getByTestId('bookmark-jump-0')).toBeVisible();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(engineClient.docListBookmarks).toHaveBeenCalled();
  });

  it('re-reads rather than toggling again if a committed write loses its reply', async () => {
    await renderRaceLog();
    const apply = mockBookmarkClient();
    const commit = apply.getMockImplementation()!;
    apply.mockImplementationOnce(async args => { await commit(args); throw new Error('lost reply'); });
    fireEvent.click(screen.getByTestId('bookmark-toggle-0'));
    expect(await screen.findByTestId('bookmarks-notice')).toBeVisible();
    expect(await screen.findByTestId('bookmark-jump-0')).toBeVisible();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('a failed bookmark add leaves no row and shows a notice', async () => {
    await renderRaceLog();
    mockBookmarkClient().mockRejectedValue(new Error('io'));
    fireEvent.click(screen.getByTestId('bookmark-toggle-0'));
    const panel = await screen.findByTestId('log-bookmarks-panel');
    await waitFor(() => {
      expect(within(panel).getByTestId('bookmarks-notice')).toHaveTextContent(
        'Could not confirm the bookmark change. Check the list before retrying.',
      );
    });
    expect(within(panel).queryByTestId('bookmark-jump-0')).not.toBeInTheDocument();
  });

  it('a failed bookmark note save rolls the note back and keeps the anchor', async () => {
    await renderRaceLog();
    const upsertSpy = mockBookmarkClient();
    fireEvent.click(screen.getByTestId('bookmark-toggle-0'));
    const panel = await screen.findByTestId('log-bookmarks-panel');
    await waitFor(() => expect(upsertSpy).toHaveBeenCalledTimes(1));
    upsertSpy.mockRejectedValueOnce(new Error('io'));
    fireEvent.click(within(panel).getByTestId('bookmark-note-edit-0'));
    const noteInput = within(panel).getByTestId('bookmark-note-input-0');
    fireEvent.change(noteInput, { target: { value: 'root cause' } });
    fireEvent.keyDown(noteInput, { key: 'Enter' });
    await waitFor(() => {
      expect(within(panel).getByTestId('bookmarks-notice')).toHaveTextContent(
        'Could not confirm the bookmark change. Check the list before retrying.',
      );
    });
    // Note rolled back, bookmark itself and its anchor untouched.
    expect(within(panel).queryByTestId('bookmark-note-text-0')).not.toBeInTheDocument();
    expect(within(panel).getByTestId('bookmark-jump-0')).toBeInTheDocument();
    const noteCall = upsertSpy.mock.calls[1];
    expect(noteCall[0].intent).toMatchObject({ kind:'update', id:'bm-test-1', anchor:{ start_byte: 0, line_hint: 0 } });
  });
  it('a context fetch that lands after a condition change does not reappear', async () => {
    await renderRaceLog();
    let matched: number[] = [];
    vi.spyOn(engineClient, 'textFilterApply').mockImplementation(async (_doc, payload) => {
      matched = Array.from({ length: TOTAL }, (_, i) => i).filter((n) => {
        const level = n % 10 === 0 ? 'error' : n % 5 === 0 ? 'warn' : 'info';
        return payload.levels.length === 0 || payload.levels.includes(level);
      });
      return {
        active: payload.levels.length > 0,
        matched_lines: matched.length,
        scanned_lines: TOTAL,
        level_counts: { error: 100, warn: 100, info: 800, debug: 0, other: 0 },
        truncated: false,
        attached_stack_lines: 0,
        scanning: false,
      };
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockImplementation(
      async (_doc, start, count) => ({
        start_index: start,
        total_matched: matched.length,
        total_lines: TOTAL,
        lines: matched.slice(start, start + count).map(slice),
      }),
    );
    let releaseContext: (() => void) | undefined;
    vi.spyOn(engineClient, 'textReadContextLines').mockImplementation(
      async (_doc, lineNum) => {
        await new Promise<void>((resolve) => {
          releaseContext = resolve;
        });
        return [slice(Math.max(0, lineNum - 1)), slice(lineNum), slice(lineNum + 1)];
      },
    );
    await openFind();
    fireEvent.click(screen.getByTestId('level-facet-error'));
    expect(await screen.findByTestId('filter-match-count')).toHaveTextContent('100 / 1,000');
    fireEvent.click(await screen.findByTestId('context-toggle-0'));
    // Condition change while the context fetch is in flight.
    fireEvent.click(screen.getByTestId('level-facet-warn'));
    await waitFor(() => {
      expect(screen.getByTestId('filter-match-count')).toHaveTextContent('200 / 1,000');
    });
    await act(async () => {
      releaseContext?.();
    });
    expect(screen.queryByTestId('context-drawer-0')).not.toBeInTheDocument();
  });
});
