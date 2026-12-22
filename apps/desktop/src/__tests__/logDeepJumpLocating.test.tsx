import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';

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
