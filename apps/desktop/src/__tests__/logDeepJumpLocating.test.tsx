import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import type { EngineEvent } from '../generated/core';
import { flushViewerState } from '../utils/viewerFlush';
import { mockBookmarkClient } from './support/bookmarkClient';

// LOG-22: deep jump beyond the indexed prefix shows a locating /
// approximate banner instead of a blank viewport, and the status bar
// labels the sampled total as estimated while indexing.
const tab: DocOpenResponse = {
  doc_id: 902,
  file_id: 'log-deep-jump',
  uri: 'file:///D:/logs/huge.log',
  viewer_kind: 'text',
  capabilities: {
    read: true, search: true, outline: false, text_extract: true, edit: false, export: false,
  },
  metadata: { title: 'huge.log', mime_or_ext: 'log', size_bytes: 1_100_000_000 },
  fast_fingerprint: 'fp-huge',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 3,
};

function slice(n: number) {
  return {
    line_number: n,
    byte_offset: n * 64,
    text: `2026-12-22T20:00:00 INFO line-${n}`,
    truncated: false,
    total_line_bytes: 64,
  };
}

describe('LOG-22 deep jump locating semantics', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  it.each(['jump', 'restore'])('keeps a %s preview out of bookmarks, progress and the exact cache', async (mode) => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const target = 270_000;
    let indexed = false;
    let emit!: (event: EngineEvent) => void;
    vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async cb => { emit = cb; return () => {}; });
    vi.spyOn(engineClient, 'docBeginReadingEpoch').mockResolvedValue(1);
    const save = vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    const apply = mockBookmarkClient();
    vi.spyOn(engineClient, 'textGetInfo').mockImplementation(async () => ({
      encoding: 'UTF-8', detected_encoding: 'UTF-8', supported_encodings: ['UTF-8'],
      total_lines: indexed ? 300_000 : 2000, indexing_complete: indexed,
      is_markdown: false, is_csv: false, file_size: 1_100_000_000, estimated_total_lines: 300_000,
    }));
    vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_doc, start, count) => {
      const approximate = !indexed && start >= 2000;
      return {
        start_line: start, total_lines: indexed ? 300_000 : 2000, indexing_complete: indexed,
        approximate, locating: approximate,
        lines: Array.from({ length: count }, (_, i) => approximate
          ? { ...slice(start + i), byte_offset: 12345, text: 'nearby preview' } : slice(start + i)),
      };
    });
    const doc = mode === 'restore' ? { ...tab, view_state: { startLine: target, viewMode: 'source' } } : tab;
    render(<I18nextProvider i18n={i18n}><TextViewer tab={doc} /></I18nextProvider>);
    if (mode === 'jump') {
      await screen.findByTestId('log-line-0');
      fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
      fireEvent.change(await screen.findByTestId('goto-input'), { target: { value: '270001' } });
      fireEvent.click(screen.getByTestId('goto-submit-btn'));
    }
    expect(await screen.findByTestId('viewport-approximate')).toBeVisible();
    expect(screen.getByTestId('log-line-270000')).toHaveTextContent('nearby preview');
    fireEvent.keyDown(window, { key: 'F2' });
    await act(async () => flushViewerState(tab.doc_id));
    expect(save).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(screen.queryByTestId('bookmark-toggle-270000')).toBeNull();
    indexed = true;
    act(() => emit({ event: 'viewer_event', viewer_kind: 'text', doc_id: tab.doc_id,
      topic: 'index_completed', request_id: null, payload: { total_lines: 300_000 } }));
    await waitFor(() => expect(screen.getByTestId('log-line-270000')).toHaveTextContent('line-270000'));
    expect(screen.queryByTestId('viewport-approximate')).toBeNull();
    fireEvent.keyDown(window, { key: 'F2' });
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    const anchor = { kind: 'text_byte_range', start_byte: target * 64, line_hint: target };
    expect(apply.mock.calls[0][0].intent).toMatchObject({ anchor });
    if (mode === 'jump') {
      await act(async () => flushViewerState(tab.doc_id));
      expect(save.mock.calls.at(-1)?.[1]).toMatchObject(anchor);
    }
  });

  it('shows approximate banner and estimated total on a deep jump while indexing', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 2000,
      indexing_complete: false,
      is_markdown: false,
      is_csv: false,
      file_size: 1_100_000_000,
      estimated_total_lines: 300_000,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_doc, start, count) => {
      if (start >= 2000) {
        return {
          start_line: start,
          total_lines: 2000,
          indexing_complete: false,
          locating: true,
          approximate: true,
          estimated_total_lines: 300_000,
          lines: Array.from({ length: count }, (_, i) => slice(start + i)),
        };
      }
      return {
        start_line: start,
        total_lines: 2000,
        indexing_complete: false,
        estimated_total_lines: 300_000,
        lines: Array.from({ length: Math.min(count, 2000 - start) }, (_, i) => slice(start + i)),
      };
    });
    vi.spyOn(engineClient, 'textPollTail').mockResolvedValue({
      kind: 'unchanged',
      total_lines: 2000,
      added_lines: 0,
      file_size: 1_100_000_000,
      filtered_total_lines: null,
      indexing_complete: false,
    });
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={tab} />
      </I18nextProvider>,
    );
    expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
    expect(screen.getByText(/300,000 lines \(estimated\)/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    const gotoInput = await screen.findByTestId('goto-input');
    fireEvent.change(gotoInput, { target: { value: '270001' } });
    fireEvent.click(screen.getByTestId('goto-submit-btn'));

    expect(await screen.findByTestId('viewport-approximate')).toBeInTheDocument();
    expect(await screen.findByTestId('log-line-270000')).toBeInTheDocument();
  });

  it('localizes the estimated line count and locating banner line number', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'de');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 2000,
      indexing_complete: false,
      is_markdown: false,
      is_csv: false,
      file_size: 1_100_000_000,
      estimated_total_lines: 300_000,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_doc, start, count) => {
      if (start >= 2000) {
        return {
          start_line: start,
          total_lines: 2000,
          indexing_complete: false,
          locating: true,
          approximate: true,
          estimated_total_lines: 300_000,
          lines: Array.from({ length: count }, (_, i) => slice(start + i)),
        };
      }
      return {
        start_line: start,
        total_lines: 2000,
        indexing_complete: false,
        estimated_total_lines: 300_000,
        lines: Array.from({ length: Math.min(count, 2000 - start) }, (_, i) => slice(start + i)),
      };
    });
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={tab} />
      </I18nextProvider>,
    );
    expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
    expect(screen.getByText(/≈300\.000 Zeilen \(geschätzt\)/)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    const gotoInput = await screen.findByTestId('goto-input');
    fireEvent.change(gotoInput, { target: { value: '270001' } });
    fireEvent.click(screen.getByTestId('goto-submit-btn'));
    expect(await screen.findByTestId('viewport-approximate')).toHaveTextContent(
      /Zeile 270\.001/,
    );
  });
});
