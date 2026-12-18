import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, EngineEventPayload, TextLineSlice } from '../types/engine';
import { TextViewer } from '../components/TextViewer';
import { resolveTextAdaptiveCapabilities } from '../components/text/utils/textDocumentProfile';

afterEach(() => {
  vi.restoreAllMocks();
  useAppStore.setState({
    tabs: [],
    activeDocId: null,
    viewerStates: {},
  });
});

function makeTab(docId: number, title: string, ext: string): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `file-${docId}`,
    uri: `file:///D:/samples/${title}`,
    viewer_kind: 'text',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: true,
      edit: false,
      export: false,
    },
    metadata: {
      title,
      mime_or_ext: ext,
      size_bytes: 2048,
    },
    fast_fingerprint: `fp-${docId}`,
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 2,
  };
}

describe('Text adaptive UI profile & full-line search results drawer', () => {
  it('resolves capabilities cleanly across plain, markdown, csv, code, and log profiles', () => {
    const base = {
      info: null,
      minimap: {
        total_lines: 50,
        buckets: [],
        sampled: false,
        level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 50 },
        has_timestamps: false,
        has_stack_traces: false,
      },
      filterSummary: null,
      selectedLevels: [],
      forceLogMode: false,
      tailEnabled: false,
      foldAllStacks: false,
      includeStackTraces: true,
      histogramOpen: false,
      hasSelectedTimeRange: false,
      hasSearchHits: false,
    };

    const plain = resolveTextAdaptiveCapabilities({
      ...base,
      mimeOrExt: 'txt',
      title: 'novel.txt',
    });
    expect(plain.profile).toBe('plain');
    expect(plain.showLevelFacets).toBe(false);
    expect(plain.showTail).toBe(false);
    expect(plain.showFoldStacks).toBe(false);
    expect(plain.showTimeline).toBe(false);
    expect(plain.showLogRowTinting).toBe(false);
    expect(plain.showLogModeToggleInTools).toBe(true);

    const code = resolveTextAdaptiveCapabilities({
      ...base,
      mimeOrExt: 'ts',
      title: 'service.ts',
      minimap: {
        ...base.minimap,
        level_counts: { error: 3, warn: 1, info: 0, debug: 0, other: 46 },
      },
    });
    expect(code.profile).toBe('code');
    expect(code.showLevelFacets).toBe(false);
    expect(code.showTail).toBe(false);
    expect(code.showLogRowTinting).toBe(false);

    const txtAsLog = resolveTextAdaptiveCapabilities({
      ...base,
      mimeOrExt: 'txt',
      title: 'stdout.txt',
      minimap: {
        ...base.minimap,
        level_counts: { error: 2, warn: 0, info: 10, debug: 0, other: 38 },
        has_timestamps: true,
        has_stack_traces: false,
      },
    });
    expect(txtAsLog.profile).toBe('log');
    expect(txtAsLog.visibleLevels).toEqual(['error', 'info']);
    expect(txtAsLog.showTail).toBe(true);
    expect(txtAsLog.showTimeline).toBe(true);
    expect(txtAsLog.showFoldStacks).toBe(false);

    const sampledBigLog = resolveTextAdaptiveCapabilities({
      ...base,
      mimeOrExt: 'log',
      title: 'huge.log',
      minimap: {
        total_lines: 5_000_000,
        buckets: [],
        sampled: true,
        level_counts: { error: 0, warn: 0, info: 400, debug: 0, other: 100 },
        has_timestamps: true,
        has_stack_traces: false,
      },
    });
    expect(sampledBigLog.profile).toBe('log');
    expect(sampledBigLog.visibleLevels).toEqual(['error', 'warn', 'info', 'debug']);
    expect(sampledBigLog.showLogModeToggleInTools).toBe(false);
  });

  it('hides log-specific controls on plain txt and unlocks them via manual Log Analysis Mode toggle', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      total_lines: 3,
      file_size: 120,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      supported_encodings: ['UTF-8'],
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 3,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, text: 'Chapter 1: Morning', truncated: false, total_line_bytes: 18 },
        { line_number: 1, byte_offset: 19, text: 'A peaceful plain text story.', truncated: false, total_line_bytes: 28 },
        { line_number: 2, byte_offset: 48, text: 'Nothing log-related here.', truncated: false, total_line_bytes: 25 },
      ],
    });
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 3,
      buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
      sampled: false,
      level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 3 },
      has_timestamps: false,
      has_stack_traces: false,
    });

    const plainTab = makeTab(701, 'story.txt', 'txt');
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={plainTab} />
      </I18nextProvider>,
    );

    expect(await screen.findByText('Chapter 1: Morning')).toBeInTheDocument();

    // Plain text hides Tail -F
    expect(screen.queryByTestId('tail-toggle-btn')).not.toBeInTheDocument();

    // Open search bar: level facets must be hidden
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    await screen.findByPlaceholderText('Find in document...');
    expect(screen.queryByTestId('log-level-facets')).not.toBeInTheDocument();
    expect(screen.queryByTestId('level-facet-error')).not.toBeInTheDocument();

    // Open More popover: Go To and manual Log Analysis Mode visible; log-only controls hidden on plain txt
    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    expect(screen.getByTestId('goto-toggle-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('export-toggle-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('fold-stacks-toggle-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('histogram-toggle-btn')).not.toBeInTheDocument();

    // Manually enable Log Analysis Mode -> unlocks Tail -F, Timeline & Export Excerpt
    fireEvent.click(screen.getByTestId('log-mode-toggle-btn'));
    expect(await screen.findByTestId('tail-toggle-btn')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    expect(screen.getByTestId('histogram-toggle-btn')).toBeInTheDocument();
    expect(screen.getByTestId('export-toggle-btn')).toBeInTheDocument();
  });

  it('shows only present log level buttons and renders full untruncated lines in SearchResultsDrawer', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    let eventHandler: ((evt: EngineEventPayload) => void) | null = null;
    vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async (cb) => {
      eventHandler = cb;
      return () => {};
    });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    const longLine = `2026-12-05T10:00:01Z ERROR ${'alpha-segment-'.repeat(12)}NEEDLE_ONE middle-part ${'beta-segment-'.repeat(8)}NEEDLE_END_MARKER`;
    expect(longLine.length).toBeGreaterThan(220);

    const sampleLines: TextLineSlice[] = [
      { line_number: 0, byte_offset: 0, text: '2026-12-05T10:00:00Z INFO boot ok', truncated: false, total_line_bytes: 33 },
      { line_number: 1, byte_offset: 34, text: longLine, truncated: false, total_line_bytes: longLine.length },
    ];

    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      total_lines: sampleLines.length,
      file_size: 400,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      supported_encodings: ['UTF-8'],
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: sampleLines.length,
      indexing_complete: true,
      lines: sampleLines,
    });
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: sampleLines.length,
      buckets: [{ start_line: 0, error_count: 1, warn_count: 0, match_count: 0 }],
      sampled: false,
      level_counts: { error: 1, warn: 0, info: 1, debug: 0, other: 0 },
      has_timestamps: true,
      has_stack_traces: false,
    });
    const readLinesSpy = vi.spyOn(engineClient, 'textReadLines').mockResolvedValue([sampleLines[1]]);
    vi.spyOn(engineClient, 'textSearch').mockImplementation(
      async (docId, _q, _caseSens, requestId) => {
        eventHandler?.({
          event: 'search_hit_batch',
          doc_id: docId,
          request_id: requestId,
          anchors: [
            { kind: 'text_byte_range', start_byte: 34, end_byte: 44, line_hint: 1 },
            { kind: 'text_byte_range', start_byte: 220, end_byte: 230, line_hint: 1 },
          ],
        });
      },
    );

    const logTab = makeTab(702, 'service.log', 'log');
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={logTab} />
      </I18nextProvider>,
    );

    expect(await screen.findByText(/INFO boot ok/)).toBeInTheDocument();

    // Open search bar: only ERROR and INFO buttons are rendered (WARN & DEBUG absent in file)
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const input = await screen.findByPlaceholderText('Find in document...');
    await waitFor(() => {
      expect(screen.getByTestId('level-facet-error')).toBeInTheDocument();
      expect(screen.getByTestId('level-facet-info')).toBeInTheDocument();
      expect(screen.queryByTestId('level-facet-warn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('level-facet-debug')).not.toBeInTheDocument();
    });

    // Search for NEEDLE and open SearchResultsDrawer -> entire 220+ char line rendered without truncation
    fireEvent.change(input, { target: { value: 'NEEDLE' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    fireEvent.click(await screen.findByTestId('search-results-drawer-toggle'));
    const row1 = await screen.findByTestId('search-result-row-1');
    await waitFor(() => {
      expect(readLinesSpy).toHaveBeenCalledWith(logTab.doc_id, [1], 0, 8192);
      expect(row1).toHaveTextContent('2026-12-05T10:00:01Z ERROR');
      expect(row1).toHaveTextContent('NEEDLE_END_MARKER');
    });
    expect(row1.textContent).not.toContain('…');
    expect(row1.querySelectorAll('mark')).toHaveLength(2);
  });
});
