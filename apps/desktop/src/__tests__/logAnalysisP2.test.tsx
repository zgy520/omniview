import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { mockBookmarkClient } from './support/bookmarkClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import type { EngineEvent } from '../generated/core';

const p2LogTab: DocOpenResponse = {
  doc_id: 501,
  file_id: 'log-p2',
  uri: 'file:///D:/logs/ops.log',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'ops.log', mime_or_ext: 'log', size_bytes: 2048 },
  fast_fingerprint: 'fp-p2',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 2,
};

describe('Slice P2: Time histogram, F2 bookmarks with time delta, and sanitized excerpt export', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  it('displays time-distribution histogram, filters by clicked bar time range, and clears range', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 4,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 1024,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 4,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '2026-12-04T10:00:00.000Z INFO startup',
          truncated: false,
          total_line_bytes: 37,
        },
        {
          line_number: 1,
          byte_offset: 38,
          text: '2026-12-04T10:00:00.250Z ERROR db timeout',
          truncated: false,
          total_line_bytes: 41,
        },
        {
          line_number: 2,
          byte_offset: 80,
          text: '2026-12-04T10:00:04.750Z INFO recovered',
          truncated: false,
          total_line_bytes: 39,
        },
      ],
    });
    vi.spyOn(engineClient, 'textGetTimeHistogram').mockResolvedValue({
      has_timestamps: true,
      min_ms: 1733306400000,
      max_ms: 1733306460000,
      sampled: false,
      total_matched: 4, total_errors: 1, total_warns: 0, filtered: false,
      peak_error_bucket_idx: 0, peak_total_bucket_idx: 0,
      largest_gap_start_idx: null, largest_gap_end_idx: null,
      buckets: [
        {
          start_ms: 1733306400000,
          end_ms: 1733306430000,
          label: '10:00:00',
          start_line: 0,
          total_count: 3,
          error_count: 1,
          warn_count: 0,
        },
        {
          start_ms: 1733306430000,
          end_ms: 1733306460000,
          label: '10:00:30',
          start_line: 2,
          total_count: 1,
          error_count: 0,
          warn_count: 0,
        },
      ],
    });
    const filterApplySpy = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 2,
      scanned_lines: 4,
      level_counts: { error: 1, warn: 0, info: 1, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0, scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 2,
      total_lines: 4,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '2026-12-04T10:00:00.000Z INFO startup',
          truncated: false,
          total_line_bytes: 37,
        },
        {
          line_number: 1,
          byte_offset: 38,
          text: '2026-12-04T10:00:00.250Z ERROR db timeout',
          truncated: false,
          total_line_bytes: 41,
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={p2LogTab} />
      </I18nextProvider>,
    );

    expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    fireEvent.click(screen.getByTestId('histogram-toggle-btn'));
    const histPanel = await screen.findByTestId('log-histogram-panel');
    const bar0 = await within(histPanel).findByTestId('histogram-bar-0');
    // LOG-11: plain click jumps to the bucket; Shift+click selects its range.
    fireEvent.click(bar0, { shiftKey: true });

    await waitFor(() => {
      expect(filterApplySpy).toHaveBeenCalledWith(
        p2LogTab.doc_id,
        expect.objectContaining({
          start_ts_ms: 1733306400000,
          end_ts_ms: 1733306430000,
        }),
        expect.any(Number),
      );
    });

    // Clear range resets time filter cleanly
    filterApplySpy.mockClear();
    fireEvent.click(screen.getByTestId('histogram-clear-range'));
    await waitFor(() => {
      expect(filterApplySpy).toHaveBeenCalledWith(
        p2LogTab.doc_id,
        {
          include: '',
          exclude: '',
          case_sensitive: false,
          use_regex: false,
          levels: [],
        },
        expect.any(Number),
      );
    });
  });

  it('toggles bookmarks with F2 / gutter star, computes +ms deltas, and exports sanitized excerpt', async () => {
    mockBookmarkClient([], {
      0: '2026-12-04T10:00:00.000Z INFO startup',
      1: '2026-12-04T10:00:00.250Z ERROR Bearer secret_12345678',
      2: '2026-12-04T10:00:04.750Z INFO done',
    });
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 3,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 512,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 3,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '2026-12-04T10:00:00.000Z INFO startup',
          truncated: false,
          total_line_bytes: 37,
        },
        {
          line_number: 1,
          byte_offset: 38,
          text: '2026-12-04T10:00:00.250Z ERROR Bearer secret_12345678',
          truncated: false,
          total_line_bytes: 53,
        },
        {
          line_number: 2,
          byte_offset: 92,
          text: '2026-12-04T10:00:04.750Z INFO done',
          truncated: false,
          total_line_bytes: 34,
        },
      ],
    });
    const buildExcerptSpy = vi.spyOn(engineClient, 'textBuildExcerpt').mockResolvedValue({
      content: '2026-12-04T10:00:00.250Z ERROR Bearer [REDACTED_TOKEN]',
      line_count: 1,
      redacted_count: 1,
      truncated: false,
    });
    const saveExcerptSpy = vi.spyOn(engineClient, 'textSaveExcerptFile').mockResolvedValue({
      saved: true,
      line_count: 1,
      redacted_count: 1,
      truncated: false,
    });
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={p2LogTab} />
      </I18nextProvider>,
    );

    await screen.findByTestId('log-line-0');

    // Toggle bookmarks on lines 0, 1, 2
    const list = vi.mocked(engineClient.docListBookmarks);
    const readsBefore = list.mock.calls.length;
    fireEvent.click(screen.getByTestId('bookmark-toggle-0'));
    fireEvent.click(screen.getByTestId('bookmark-toggle-1'));
    fireEvent.click(screen.getByTestId('bookmark-toggle-2'));

    const bmPanel = await screen.findByTestId('log-bookmarks-panel');
    // The list is read back after the writes; the deltas must hold on that copy too.
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(readsBefore));
    await act(async () => { await list.mock.results.at(-1)?.value; });
    expect(within(bmPanel).getByTestId('bookmark-delta-0')).toHaveTextContent('Start');
    expect(within(bmPanel).getByTestId('bookmark-delta-1')).toHaveTextContent('+250 ms');
    expect(within(bmPanel).getByTestId('bookmark-delta-2')).toHaveTextContent('+4.50 s');

    // Open export dialog from bookmarks panel and copy sanitized excerpt
    fireEvent.click(within(bmPanel).getByTestId('bookmarks-export-btn'));
    const exportDialog = await screen.findByTestId('export-excerpt-dialog');
    fireEvent.click(within(exportDialog).getByTestId('export-preview-btn'));
    expect(await within(exportDialog).findByTestId('export-preview')).toHaveTextContent('[REDACTED_TOKEN]');
    expect(writeTextMock).not.toHaveBeenCalled();
    fireEvent.click(within(exportDialog).getByTestId('export-copy-btn'));

    await waitFor(() => {
      expect(buildExcerptSpy).toHaveBeenCalledWith(
        p2LogTab.doc_id,
        'bookmarks',
        [0, 1, 2],
        true,
        10000,
        expect.objectContaining({
          context_radius: 0,
          include_line_numbers: false,
          format: 'plain',
          title: 'ops.log',
        }),
      );
      expect(writeTextMock).toHaveBeenCalledWith(
        '2026-12-04T10:00:00.250Z ERROR Bearer [REDACTED_TOKEN]',
      );
    });
    expect(within(exportDialog).getByTestId('export-status-msg')).toHaveTextContent(
      'Copied 1 lines (1 redactions)',
    );

    // Save excerpt file
    fireEvent.click(within(exportDialog).getByTestId('export-save-btn'));
    await waitFor(() => {
      expect(saveExcerptSpy).toHaveBeenCalledWith(
        p2LogTab.doc_id,
        'bookmarks',
        [0, 1, 2],
        true,
        'ops-excerpt.log',
        10000,
        expect.objectContaining({
          context_radius: 0,
          include_line_numbers: false,
          format: 'plain',
        }),
      );
    });
    expect(within(exportDialog).getByTestId('export-status-msg')).toHaveTextContent(
      'Saved 1 lines (1 redactions)',
    );

    // Edit bookmark note inline, verify span summary, switch to ±5 context + bookmark_span + Markdown report
    fireEvent.click(within(bmPanel).getByTestId('bookmark-note-edit-1'));
    const noteInput = within(bmPanel).getByTestId('bookmark-note-input-1');
    fireEvent.change(noteInput, { target: { value: 'Secret leaked here' } });
    fireEvent.keyDown(noteInput, { key: 'Enter' });
    expect(await within(bmPanel).findByTestId('bookmark-note-text-1')).toHaveTextContent(
      'Secret leaked here',
    );
    expect(within(bmPanel).getByTestId('bookmarks-span-summary')).toHaveTextContent(
      'Span #1 ~ #3 · 3 lines',
    );

    fireEvent.click(within(exportDialog).getByTestId('export-context-5'));
    fireEvent.click(within(exportDialog).getByTestId('export-copy-btn'));
    await waitFor(() => {
      expect(buildExcerptSpy).toHaveBeenLastCalledWith(
        p2LogTab.doc_id,
        'bookmarks',
        [0, 1, 2],
        true,
        10000,
        expect.objectContaining({
          context_radius: 5,
          bookmark_meta: expect.arrayContaining([
            expect.objectContaining({ line_number: 1, note: 'Secret leaked here' }),
          ]),
        }),
      );
    });

    fireEvent.click(within(exportDialog).getByTestId('export-source-bookmark-span'));
    fireEvent.click(within(exportDialog).getByTestId('export-format-markdown'));
    fireEvent.click(within(exportDialog).getByTestId('export-linenumbers-checkbox'));
    fireEvent.click(within(exportDialog).getByTestId('export-save-btn'));
    await waitFor(() => {
      expect(saveExcerptSpy).toHaveBeenLastCalledWith(
        p2LogTab.doc_id,
        'bookmark_span',
        [0, 1, 2],
        true,
        'ops-report.md',
        10000,
        expect.objectContaining({
          format: 'markdown',
          include_line_numbers: true,
        }),
      );
    });

    // Clicking inside export dialog keeps it open; clicking outside closes it automatically
    fireEvent.mouseDown(exportDialog);
    expect(screen.getByTestId('export-excerpt-dialog')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    await waitFor(() => {
      expect(screen.queryByTestId('export-excerpt-dialog')).not.toBeInTheDocument();
    });

    // GoTo dialog also stays open on inside mousedown and closes on outside mousedown
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    const gotoDialog = await screen.findByTestId('goto-dialog');
    fireEvent.mouseDown(gotoDialog);
    expect(screen.getByTestId('goto-dialog')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    await waitFor(() => {
      expect(screen.queryByTestId('goto-dialog')).not.toBeInTheDocument();
    });
  });

  it('supports Incident Timeline focus modes, brush drag selection, zoom drill-down, anomaly chips, and filter linkage', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 100,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 4096,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 100,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '2026-12-04T10:00:05.000Z INFO startup',
          truncated: false,
          total_line_bytes: 37,
        },
      ],
    });
    const t0 = Date.parse('2026-12-04T10:00:00.000Z');
    const t1 = Date.parse('2026-12-04T10:00:40.000Z');
    const t2 = Date.parse('2026-12-04T10:01:20.000Z');
    const t3 = Date.parse('2026-12-04T10:02:00.000Z');
    const histSpy = vi.spyOn(engineClient, 'textGetTimeHistogram').mockResolvedValue({
      has_timestamps: true,
      min_ms: t0,
      max_ms: t3,
      sampled: false,
      total_matched: 20,
      total_errors: 6,
      total_warns: 2,
      filtered: true,
      peak_error_bucket_idx: 2,
      peak_total_bucket_idx: 0,
      largest_gap_start_idx: 1,
      largest_gap_end_idx: 1,
      buckets: [
        {
          start_ms: t0,
          end_ms: t1,
          label: '10:00:00',
          start_line: 0,
          total_count: 12,
          error_count: 1,
          warn_count: 1,
        },
        {
          start_ms: t1,
          end_ms: t2,
          label: '10:00:40',
          start_line: 40,
          total_count: 0,
          error_count: 0,
          warn_count: 0,
        },
        {
          start_ms: t2,
          end_ms: t3,
          label: '10:01:20',
          start_line: 80,
          total_count: 8,
          error_count: 5,
          warn_count: 1,
        },
      ],
    });
    const filterApplySpy = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 6,
      scanned_lines: 100,
      level_counts: { error: 6, warn: 2, info: 92, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0,
      scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 6,
      total_lines: 100,
      lines: [
        {
          line_number: 80,
          byte_offset: 3200,
          text: '2026-12-04T10:01:25.000Z ERROR spike',
          truncated: false,
          total_line_bytes: 36,
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={p2LogTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/INFO startup/)).toBeInTheDocument();

    // Turn on ERROR filter first so timeline opens linked to active filter
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(screen.getByTestId('level-facet-error'));
    await waitFor(() => {
      expect(filterApplySpy).toHaveBeenCalled();
    });

    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    fireEvent.click(screen.getByTestId('histogram-toggle-btn'));
    expect(await screen.findByTestId('histogram-filtered-badge')).toHaveTextContent(
      'Filter linked',
    );
    expect(histSpy).toHaveBeenLastCalledWith(p2LogTab.doc_id, 48, expect.any(Number), {
      useActiveFilter: true,
    });

    // Peak error & silence gap chips + playhead + tooltip on hover
    expect(screen.getByTestId('histogram-peak-error-chip')).toHaveTextContent('5 ERROR');
    expect(screen.getByTestId('histogram-gap-chip')).toHaveTextContent('10:00:40');
    expect(screen.getByTestId('histogram-playhead')).toBeInTheDocument();

    fireEvent.mouseEnter(screen.getByTestId('histogram-bar-2'));
    expect(screen.getByTestId('histogram-tooltip')).toHaveTextContent('E 5');

    // Focus mode switching: All -> ERROR only -> E + W
    fireEvent.click(screen.getByTestId('histogram-focus-error'));
    expect(screen.getByTestId('histogram-focus-error')).toHaveClass('ov-seg-item-active');
    fireEvent.click(screen.getByTestId('histogram-focus-error-warn'));
    expect(screen.getByTestId('histogram-focus-error-warn')).toHaveClass('ov-seg-item-active');

    // Mouse drag brush across bar 0 -> bar 1 triggers time range filter covering [bar0.start, bar1.end]
    filterApplySpy.mockClear();
    const bar0 = screen.getByTestId('histogram-bar-0');
    const bar1 = screen.getByTestId('histogram-bar-1');
    fireEvent.mouseDown(bar0, { button: 0 });
    fireEvent.mouseEnter(bar1);
    fireEvent.mouseUp(bar1);

    await waitFor(() => {
      expect(filterApplySpy).toHaveBeenCalledWith(
        p2LogTab.doc_id,
        expect.objectContaining({
          start_ts_ms: t0,
          end_ts_ms: t2,
        }),
        expect.any(Number),
      );
    });

    // Zoom In drills into selected range; Reset Zoom pops back
    histSpy.mockClear();
    fireEvent.click(await screen.findByTestId('histogram-zoom-in'));
    await waitFor(() => {
      expect(histSpy).toHaveBeenCalledWith(p2LogTab.doc_id, 48, expect.any(Number), {
        startTsMs: t0,
        endTsMs: t2,
        useActiveFilter: true,
      });
    });

    histSpy.mockClear();
    fireEvent.click(await screen.findByTestId('histogram-zoom-reset'));
    await waitFor(() => {
      expect(histSpy).toHaveBeenCalledWith(p2LogTab.doc_id, 48, expect.any(Number), {
        useActiveFilter: true,
      });
    });
  });

  it('adds and removes multiple bookmarks continuously with F2, steps with Shift+F2, and resolves visible filtered lines', async () => {
    mockBookmarkClient();
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 10,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 1024,
    });
    const vpSpy = vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 10,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '2026-12-04T10:00:00.000Z INFO startup',
          truncated: false,
          total_line_bytes: 37,
        },
        {
          line_number: 1,
          byte_offset: 38,
          text: '2026-12-04T10:00:01.000Z WARN slow query',
          truncated: false,
          total_line_bytes: 40,
        },
      ],
    });
    vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 1,
      scanned_lines: 10,
      level_counts: { error: 1, warn: 1, info: 8, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0,
      scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 1,
      total_lines: 10,
      lines: [
        {
          line_number: 7,
          byte_offset: 300,
          text: '2026-12-04T10:00:07.000Z ERROR filtered target',
          truncated: false,
          total_line_bytes: 46,
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={p2LogTab} />
      </I18nextProvider>,
    );

    const line0 = await screen.findByTestId('log-line-0');
    const line1 = screen.getByTestId('log-line-1');

    // First F2 on line 0 -> adds #1
    fireEvent.click(line0);
    fireEvent.keyDown(window, { key: 'F2' });
    const bmPanel = await screen.findByTestId('log-bookmarks-panel');
    expect(within(bmPanel).getByTestId('bookmark-jump-0')).toBeInTheDocument();

    // Second F2 on line 1 -> adds #2 (does not stall on jumping!)
    fireEvent.click(line1);
    fireEvent.keyDown(window, { key: 'F2' });
    expect(await within(bmPanel).findByTestId('bookmark-jump-1')).toBeInTheDocument();

    // Third F2 on line 1 -> toggles bookmark #2 off cleanly
    fireEvent.keyDown(window, { key: 'F2' });
    await waitFor(() => expect(within(bmPanel).queryByTestId('bookmark-jump-1')).not.toBeInTheDocument());
    expect(within(bmPanel).getByTestId('bookmark-jump-0')).toBeInTheDocument();

    // Switch into filter view; pressing F2 targets visible filtered line #8 (line_number 7)
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(screen.getByTestId('level-facet-error'));
    await screen.findByTestId('log-line-7');
    // The F2 handler picks up the filtered lines in an effect after they render; let it run first.
    await act(async () => {});
    fireEvent.keyDown(window, { key: 'F2' });
    expect(await within(bmPanel).findByTestId('bookmark-jump-7')).toBeInTheDocument();

    // Shift+F2 steps to next bookmark (#1 / line 0) and exits filter mode cleanly
    vpSpy.mockClear();
    fireEvent.keyDown(window, { key: 'F2', shiftKey: true });
    await waitFor(() => {
      expect(vpSpy).toHaveBeenCalledWith(p2LogTab.doc_id, 0, expect.any(Number), 0, 8192);
    });
  });

  it('restores persisted bookmarks, auto-opens the bookmarks panel, and syncs add/note/delete/clear to storage', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    const apply = mockBookmarkClient([
      {
        id: 'bm-persisted-1',
        title: 'Root timeout note',
        anchor: {
          kind: 'text_byte_range',
          start_byte: 38,
          end_byte: 78,
          line_hint: 1,
        },
        preview: '2026-12-04T10:00:01.000Z WARN slow query',
        stale: false,
        needs_review: false,
        created_at: 1733300000,
      },
      {
        id: 'bm-persisted-stale',
        title: 'Old rotated line',
        anchor: {
          kind: 'text_byte_range',
          start_byte: 9000,
          end_byte: 9050,
          line_hint: 99,
        },
        preview: null,
        stale: true,
        needs_review: false,
        created_at: 1733300010,
      },
    ]);

    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 10,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 1024,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 10,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '2026-12-04T10:00:00.000Z INFO startup',
          truncated: false,
          total_line_bytes: 37,
        },
        {
          line_number: 1,
          byte_offset: 38,
          text: '2026-12-04T10:00:01.000Z WARN slow query',
          truncated: false,
          total_line_bytes: 40,
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={p2LogTab} />
      </I18nextProvider>,
    );

    // Restored bookmarks automatically expand the bookmarks panel and show note + stale badge
    const bmPanel = await screen.findByTestId('log-bookmarks-panel');
    expect(within(bmPanel).getByTestId('bookmark-jump-1')).toBeInTheDocument();
    expect(within(bmPanel).getByTestId('bookmark-note-text-1')).toHaveTextContent('Root timeout note');
    expect(within(bmPanel).getByTestId('bookmark-stale-99')).toBeInTheDocument();
    expect(within(bmPanel).getByTestId('bookmark-jump-99')).toBeDisabled();

    // Add bookmark on line 0 via F2 -> persists via docUpsertBookmark
    fireEvent.click(await screen.findByTestId('log-line-0'));
    fireEvent.keyDown(window, { key: 'F2' });
    await waitFor(() => {
      expect(apply).toHaveBeenCalledWith(expect.objectContaining({docId:p2LogTab.doc_id,intent:{kind:'toggle',title:'',anchor:{
        kind: 'text_byte_range',
        start_byte: 0,
        end_byte: 37,
        line_hint: 0,
      }}}));
    });

    // Edit note on persisted line 1 -> updates with existing id
    fireEvent.click(within(bmPanel).getByTestId('bookmark-note-edit-1'));
    const noteInput = within(bmPanel).getByTestId('bookmark-note-input-1');
    fireEvent.change(noteInput, { target: { value: 'Confirmed root cause' } });
    fireEvent.keyDown(noteInput, { key: 'Enter' });
    await waitFor(() => {
      expect(apply).toHaveBeenCalledWith(expect.objectContaining({docId:p2LogTab.doc_id, intent:expect.objectContaining({
        id:'bm-persisted-1', title:'Confirmed root cause', expected_title:'Root timeout note', kind:'update', anchor:{
          kind: 'text_byte_range',
          start_byte: 38,
          end_byte: 78,
          line_hint: 1,
        }})}));
    });

    // Remove stale bookmark -> soft deletes via docDeleteBookmark
    fireEvent.click(within(bmPanel).getByTestId('bookmark-remove-99'));
    await waitFor(() => {
      expect(apply).toHaveBeenCalledWith(expect.objectContaining({docId:p2LogTab.doc_id,intent:{kind:'remove',id:'bm-persisted-stale'}}));
    });

    // Clear all -> calls docClearBookmarks
    fireEvent.click(within(bmPanel).getByTestId('bookmarks-clear-btn'));
    expect(apply.mock.calls.some(([req]) => req.intent.kind === 'clear')).toBe(false);
    fireEvent.click(within(bmPanel).getByTestId('bookmarks-clear-btn'));
    await waitFor(() => {
      expect(apply).toHaveBeenCalledWith(expect.objectContaining({docId:p2LogTab.doc_id,intent:{kind:'clear'}}));
    });
  });

  it('hydrates truncated JSON line via textReadFullLine, shows Tools active dot & click-outside dismiss, and shows 10,000+ Find cap', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    let emitEvent: ((evt: EngineEvent) => void) | undefined;
    vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async (cb) => {
      emitEvent = cb as typeof emitEvent;
      return () => {};
    });
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 10005,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 200_000,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 10005,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          // Truncated JSON missing closing brace — cannot parse as JSON until textReadFullLine resolves
          text: '{"level":"error","service":"checkout","msg":"truncated payload...',
          truncated: true,
          total_line_bytes: 45_000,
        },
      ],
    });
    const fullLineSpy = vi.spyOn(engineClient, 'textReadFullLine').mockResolvedValue({
      line_number: 0,
      byte_offset: 0,
      text: '{"level":"error","service":"checkout","tail_field":"full_ok"}',
      truncated: false,
      total_line_bytes: 45_000,
    });
    vi.spyOn(engineClient, 'textSearch').mockImplementation(async (_docId, _q, _cs, reqId) => {
      const anchors = Array.from({ length: 10_000 }, (_, i) => ({
        kind: 'text_byte_range' as const,
        start_byte: i * 10,
        end_byte: i * 10 + 4,
        line_hint: i,
      }));
      emitEvent?.({
        event: 'search_hit_batch',
        request_id: reqId,
        doc_id: p2LogTab.doc_id,
        anchors,
      });
      // Scanning ends on the search_completed event; the ack alone no longer
      // implies completion, and truncation comes from its payload.
      emitEvent?.({
        event: 'viewer_event',
        viewer_kind: 'text',
        topic: 'search_completed',
        request_id: reqId,
        doc_id: p2LogTab.doc_id,
        payload: {
          total_hits: 10_000,
          scanned_lines: 10_005,
          truncated: true,
          partial: false,
          cancelled: false,
          completed: true,
          failed: false,
        },
      });
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={p2LogTab} />
      </I18nextProvider>,
    );

    // 1. Clicking truncated line badge opens Inspector, fetches full line, and parses JSON fields
    const truncBtn = await screen.findByTestId('line-truncated-ellipsis-0');
    fireEvent.click(truncBtn);
    await waitFor(() => {
      expect(fullLineSpy).toHaveBeenCalledWith(p2LogTab.doc_id, 0, undefined, { requestId: expect.any(Number) });
    });
    const inspector = await screen.findByTestId('log-inspector-drawer');
    expect(within(inspector).getByTestId('inspector-format-badge')).toHaveTextContent('JSON');
    expect(within(inspector).getByText('tail_field')).toBeInTheDocument();
    expect(within(inspector).getByText('full_ok')).toBeInTheDocument();

    // 2. Tools dropdown opens, toggles Fold Stacks (activating dot), and dismisses on outside mousedown
    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    expect(screen.getByTestId('log-tools-popover')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('fold-stacks-toggle-btn'));
    expect(screen.queryByTestId('log-tools-popover')).not.toBeInTheDocument();
    expect(screen.getByTestId('log-tools-active-dot')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    expect(screen.getByTestId('log-tools-popover')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    await waitFor(() => {
      expect(screen.queryByTestId('log-tools-popover')).not.toBeInTheDocument();
    });

    // 3. Find search reaching 10,000 hits displays '+' suffix and truncated badge in Results Drawer
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = await screen.findByPlaceholderText('Find in document...');
    fireEvent.change(searchInput, { target: { value: 'error' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('+');
    });
    fireEvent.click(screen.getByTestId('search-results-drawer-toggle'));
    expect(await screen.findByTestId('search-hits-truncated-badge')).toBeInTheDocument();
  });
});
