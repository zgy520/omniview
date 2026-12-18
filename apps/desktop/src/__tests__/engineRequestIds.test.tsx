import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient, nextEngineRequestId } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';

const logTab: DocOpenResponse = {
  doc_id: 611,
  file_id: 'log-request-ids',
  uri: 'file:///D:/logs/request_ids.log',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'request_ids.log', mime_or_ext: 'log', size_bytes: 4096 },
  fast_fingerprint: 'fp-request-ids',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 2,
};

// The engine keeps one request ID registry for the whole app: a reused ID cancels the task that
// holds it. Text requests used to draw from their own counters (1.., 900_001.., 950_001..) and
// could collide with Markdown, PDF and EPUB requests drawing from the shared sequence.
describe('engine request IDs', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  it('draws text search, filter and minimap request IDs from the shared engine sequence', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    const cancelSpy = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 40,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 4096,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_docId, startLine) => ({
      start_line: startLine,
      total_lines: 40,
      indexing_complete: true,
      lines: [
        {
          line_number: startLine,
          byte_offset: startLine * 80,
          text: `2026-12-04T10:00:00Z ERROR timeout line-${startLine}`,
          truncated: false,
          total_line_bytes: 46,
        },
      ],
    }));
    const minimapSpy = vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 40,
      buckets: [],
      sampled: false,
      level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 0 },
      has_timestamps: false,
      has_stack_traces: false,
    });
    const searchSpy = vi.spyOn(engineClient, 'textSearch').mockResolvedValue();
    const filterSpy = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 1,
      scanned_lines: 40,
      level_counts: { error: 1, warn: 0, info: 39, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0,
      scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 1,
      total_lines: 40,
      lines: [],
    });

    const before = nextEngineRequestId();
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={logTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/timeout line-0/)).toBeInTheDocument();
    await waitFor(() => expect(minimapSpy).toHaveBeenCalled());

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const input = await screen.findByPlaceholderText('Find in document...');
    fireEvent.change(input, { target: { value: 'timeout' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(searchSpy).toHaveBeenCalled());

    // A level facet switches Find to Filter, which cancels the search and starts a filter.
    fireEvent.click(screen.getByTestId('level-facet-error'));
    await waitFor(() => expect(filterSpy).toHaveBeenCalled());
    const after = nextEngineRequestId();

    const started = [
      ...minimapSpy.mock.calls.map((call) => call[2] ?? 0),
      ...searchSpy.mock.calls.map((call) => call[3]),
      ...filterSpy.mock.calls.map((call) => call[2]),
    ];
    expect(started.length).toBeGreaterThanOrEqual(3);
    expect(new Set(started).size).toBe(started.length);
    // Cancels must target IDs from the same sequence, or they could cancel another viewer's task.
    const cancelled = cancelSpy.mock.calls.map((call) => call[0]);
    expect(cancelled.length).toBeGreaterThan(0);
    for (const id of [...started, ...cancelled]) {
      expect(id).toBeGreaterThan(before);
      expect(id).toBeLessThan(after);
    }
  });
});
