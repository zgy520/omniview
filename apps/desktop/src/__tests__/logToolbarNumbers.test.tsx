import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest, defaultManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { docClient } from '../services/docClient';
import { useAppStore } from '../store/appStore';
import { zoomFitCapability } from '../viewers/zoomFitCapability';
import { createLogNumberFormat } from '../components/text/utils/logNumbers';
import type { DocOpenResponse, TextFilterSummary } from '../types/engine';
import { PRELOAD_TIMEOUT_MS, preloadViewers } from './support/preloadViewers';

const TOTAL = 6_478_737;
const MATCHED = 130_170;
const SOURCE = 2_111_545;
const logTab: DocOpenResponse = {
  doc_id: 441,
  file_id: 'large-log',
  uri: 'file:///D:/logs/all.log',
  viewer_kind: 'text',
  capabilities: { read: true, search: true, outline: false, text_extract: true, edit: false, export: false },
  metadata: { title: 'all.log', mime_or_ext: 'log', size_bytes: 480_000_000 },
  fast_fingerprint: 'fp-log',
  canonical_key: null, identity_verified: false, last_anchor: null, zoom_scale: 1, view_state: null, open_ms: 2,
};
const plainTab: DocOpenResponse = {
  ...logTab, doc_id: 442, file_id: 'plain',
  uri: 'file:///D:/docs/plain.txt', metadata: { title: 'plain.txt', mime_or_ext: 'txt', size_bytes: 100 },
};

function row(n: number, log = true) {
  return { line_number: n, byte_offset: n * 32, text: log ? `2026-12-24 INFO line-${n}` : `plain-${n}`, truncated: false, total_line_bytes: 32 };
}
function mockDocs() {
  vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
  vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
  vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
  vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
  vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  vi.spyOn(engineClient, 'textGetInfo').mockImplementation(async (doc) => ({
    encoding: 'UTF-8', detected_encoding: 'UTF-8', supported_encodings: ['UTF-8'],
    total_lines: doc === logTab.doc_id ? TOTAL : 3, indexing_complete: true,
    is_markdown: false, is_csv: false, file_size: doc === logTab.doc_id ? 480_000_000 : 100,
  }));
  vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (doc, start, count) => ({
    start_line: start, total_lines: doc === logTab.doc_id ? TOTAL : 3, indexing_complete: true,
    lines: Array.from({ length: Math.min(count, Math.max(0, (doc === logTab.doc_id ? TOTAL : 3) - start)) },
      (_, index) => row(start + index, doc === logTab.doc_id)),
  }));
  vi.spyOn(engineClient, 'textGetMinimap').mockImplementation(async doc => ({
    total_lines: doc === logTab.doc_id ? TOTAL : 3, sampled: false, buckets: [],
    level_counts: { error: 0, warn: 0, info: doc === logTab.doc_id ? TOTAL : 0, debug: 0, other: 0 },
    has_timestamps: doc === logTab.doc_id, has_stack_traces: false,
  }));
}
function mockFilter(overrides: Partial<TextFilterSummary> = {}) {
  const summary: TextFilterSummary = {
    active: true, matched_lines: MATCHED + 2, scanned_lines: TOTAL, truncated: false, scanning: false,
    attached_stack_lines: 2, level_counts: { error: 0, warn: 0, info: MATCHED, debug: 0, other: 0 }, ...overrides,
  };
  const apply = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue(summary);
  vi.spyOn(engineClient, 'textFilterStatus').mockResolvedValue(summary);
  vi.spyOn(engineClient, 'textReadFilteredViewport').mockImplementation(async (_, index, count) => ({
    start_index: index, total_matched: summary.matched_lines, total_lines: TOTAL,
    lines: Array.from({ length: Math.min(count, Math.max(0, summary.matched_lines - index)) }, (_, n) => row(SOURCE + index + n)),
    scanning: summary.scanning, partial: summary.partial,
  }));
  return apply;
}
function clickTopMenu(name: string) {
  fireEvent.click(within(screen.getByTestId('common-menu-group')).getByRole('menuitem', { name }));
}

describe('LOG-32: menu placement and wheel zoom', () => {
  beforeAll(() => preloadViewers('text'), PRELOAD_TIMEOUT_MS);
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [], activeDocId: null, secondaryDocId: null, focusedPane: 'primary',
      viewerStates: {}, hibernatedDocIds: [], recentFiles: [], shellErrors: [], wakeErrors: {}, lastError: null, zenMode: false,
    });
  });

  it('relocates only log actions, scrolling/zooming one pane without changing another', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    mockDocs();
    const status = vi.spyOn(docClient, 'docGetResourceStatus').mockResolvedValue({
      doc_id: logTab.doc_id, content_generation: 1, availability: 'available', read_access: 'available',
      size_bytes: 480_000_000, modified_at: null, created_at: null,
      capabilities: { live_stat: true, immutable_snapshot: false, bounded_sampling: true, object_identity: true, source_revision: false },
      change: 'no_change_observed', continuity_verified: true,
    });
    useAppStore.setState({
      tabs: [logTab, plainTab], activeDocId: logTab.doc_id, secondaryDocId: plainTab.doc_id, focusedPane: 'primary',
    });
    render(<I18nextProvider i18n={i18n}><App /></I18nextProvider>);
    await waitFor(() => expect(screen.getAllByTestId('log-line-0')).toHaveLength(2));
    const [logBar, plainBar] = screen.getAllByTestId('viewer-document-bar');
    expect(within(logBar).getByTestId('docbar-find-btn')).toBeInTheDocument();
    expect(within(logBar).getByTestId('tail-toggle-btn')).toBeInTheDocument();
    expect(within(logBar).getByTestId('text-wrap-toggle-btn')).toBeInTheDocument();
    expect(within(logBar).queryByTestId('docbar-print-btn')).toBeNull();
    expect(within(logBar).queryByTestId('docbar-properties-btn')).toBeNull();
    expect(within(logBar).queryByTestId('docbar-zoom-trigger')).toBeNull();
    expect(within(plainBar).getByTestId('docbar-zoom-trigger')).toBeInTheDocument();
    expect(within(plainBar).getByTestId('docbar-print-btn')).toBeInTheDocument();
    expect(within(plainBar).getByTestId('docbar-properties-btn')).toBeInTheDocument();

    const [logScroller, plainScroller] = screen.getAllByTestId('text-virtual-scroller');
    const logZoom = () => zoomFitCapability(`document:${logTab.doc_id}`)?.getZoomLabel?.();
    const plainZoom = () => zoomFitCapability(`document:${plainTab.doc_id}`)?.getZoomLabel?.();
    expect(logZoom()).toBe('100%');
    expect(plainZoom()).toBe('100%');

    fireEvent.wheel(logScroller, { deltaY: 3, deltaMode: 1 });
    await screen.findByTestId('log-line-3');
    // Prevent WebView/global zoom; one wheel step, one viewer.
    expect(fireEvent.wheel(logScroller, { ctrlKey: true, deltaY: -120 })).toBe(false);
    expect(logZoom()).toBe('107%');
    expect(plainZoom()).toBe('100%');
    expect(await screen.findByTestId('shell-zoom-toast')).toHaveTextContent('107%');
    expect(within(logScroller).getByTestId('log-line-3')).toBeInTheDocument();
    expect(fireEvent.wheel(logScroller, { deltaX: 150, deltaY: 0 })).toBe(true);
    expect(logZoom()).toBe('107%');
    expect(plainScroller).toBeInTheDocument();

    clickTopMenu('View');
    fireEvent.click(await screen.findByTestId('view-menu-zoom-reset-btn'));
    expect(logZoom()).toBe('100%');
    clickTopMenu('View');
    fireEvent.click(await screen.findByTestId('view-menu-zoom-in-btn'));
    expect(logZoom()).toBe('107%');
    clickTopMenu('File');
    fireEvent.click(await screen.findByTestId('file-menu-properties-btn'));
    expect(await screen.findByTestId('doc-properties-modal')).toBeInTheDocument();
    expect(status).toHaveBeenCalledWith(logTab.doc_id, expect.any(Number));
    fireEvent.keyDown(window, { key: 'Escape' });
    clickTopMenu('File');
    fireEvent.click(await screen.findByTestId('file-menu-print-btn'));
    expect(await screen.findByTestId('text-print-modal')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });

    // Split focus retargets unified View menu zoom actions to the focused pane without touching the other viewer.
    act(() => useAppStore.setState({ focusedPane: 'secondary' }));
    clickTopMenu('View');
    fireEvent.click(await screen.findByTestId('view-menu-zoom-in-btn'));
    expect(plainZoom()).toBe('107%');
    expect(logZoom()).toBe('107%');
    clickTopMenu('View');
    fireEvent.click(await screen.findByTestId('view-menu-zoom-reset-btn'));
    expect(plainZoom()).toBe('100%');
    expect(logZoom()).toBe('107%');
  });
});

describe('LOG-37: localized counts are labels, not coordinates', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, secondaryDocId: null, focusedPane: 'primary', viewerStates: {}, zenMode: false });
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(defaultManifest.locales.map(locale => locale.code))('uses Intl compact, grouped and percent formats for %s', (locale) => {
    const numbers = createLogNumberFormat(locale);
    for (const count of [0, 9_999, 10_000, MATCHED, TOTAL, 99_999_999, 100_000_000]) {
      expect(numbers.exact(count)).toBe(new Intl.NumberFormat(locale).format(count));
      expect(numbers.count(count)).toBe(new Intl.NumberFormat(locale,
        count < 10_000 ? {} : { notation: 'compact', maximumFractionDigits: 2 }).format(count));
    }
    const below = (limit: string) => `<${limit}`;
    expect(numbers.ratio(MATCHED, TOTAL, below)).toBe(new Intl.NumberFormat(locale, {
      style: 'percent', maximumFractionDigits: 2,
    }).format(MATCHED / TOTAL));
    const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 });
    expect(numbers.ratio(0, 0, below)).toBeNull();
    expect(numbers.ratio(TOTAL + 1, TOTAL, below)).toBeNull();
    expect(numbers.ratio(0, TOTAL, below)).toBe(percent.format(0));
    expect(numbers.ratio(38, TOTAL, below)).toBe(below(percent.format(0.0001)));
    expect(numbers.ratio(1, 10001, below)).toBe(below(percent.format(0.0001)));
    expect(numbers.ratio(1, 10000, below)).toBe(percent.format(0.0001));
  });

  it('LOG-52 distinguishes sparse results from zero in both the compact label and its exact description', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'zh-CN');
    mockDocs();
    const apply = mockFilter({ matched_lines: 38, attached_stack_lines: 0 });
    render(<I18nextProvider i18n={i18n}><TextViewer tab={logTab} /></I18nextProvider>);
    await screen.findByTestId('log-line-0');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('level-facet-info'));
    await screen.findByTestId(`log-line-${SOURCE}`);
    const matches = screen.getByTestId('filter-match-count');
    const calls = apply.mock.calls.length;
    for (const { code } of defaultManifest.locales) {
      await act(() => i18n.changeLanguage(code));
      const threshold = new Intl.NumberFormat(code, { style: 'percent', maximumFractionDigits: 2 }).format(0.0001);
      const label = i18n.t('text_viewer.filter_ratio_below', { threshold });
      expect(label).toContain(threshold);
      expect(matches.textContent).toContain(label);
      expect(matches.getAttribute('title')).toContain(label);
      expect(matches.getAttribute('aria-label')).toContain(label);
    }
    expect(apply).toHaveBeenCalledTimes(calls);
  });

  it('shows original row and exact count, switches locale immediately without re-applying the filter', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'zh-CN');
    mockDocs();
    const apply = mockFilter();
    render(<I18nextProvider i18n={i18n}><TextViewer tab={logTab} /></I18nextProvider>);
    await screen.findByTestId('log-line-0');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('level-facet-info'));
    await screen.findByTestId(`log-line-${SOURCE}`);
    const matches = screen.getByTestId('filter-match-count');
    expect(matches).toHaveTextContent('匹配 13.02万 / 647.87万 行（2.01%）');
    expect(matches).toHaveAccessibleName(/匹配 130,170 \/ 6,478,737 行/);
    expect(matches).toHaveAttribute('title', expect.stringContaining('130,170'));
    expect(matches).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('text-total-lines')).toHaveAccessibleName('共 6,478,737 行');
    expect(screen.getByTestId('text-total-lines')).toHaveTextContent('647.87万');
    expect(screen.getByTestId('text-source-position')).toHaveAccessibleName(/原文第 2,111,546 行/);
    // Locale changes re-render the existing labels only.
    const calls = apply.mock.calls.length;
    await act(() => i18n.changeLanguage('en'));
    await waitFor(() => expect(matches).toHaveAccessibleName(/130,170 \/ 6,478,737 lines/));
    expect(matches).toHaveTextContent('130.17K / 6.48M lines (2.01%)');
    expect(apply).toHaveBeenCalledTimes(calls);
  });

  it.each([{ truncated: true }, { partial: true }])('does not claim a final ratio when filter is %j', async (overrides) => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    mockDocs();
    mockFilter(overrides);
    render(<I18nextProvider i18n={i18n}><TextViewer tab={logTab} /></I18nextProvider>);
    await screen.findByTestId('log-line-0');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('level-facet-info'));
    await screen.findByTestId(`log-line-${SOURCE}`);
    expect(screen.getByTestId('filter-match-count')).not.toHaveTextContent('%');
    expect(screen.getByTestId('filter-match-count')).not.toHaveAccessibleName(/%/);
    expect(screen.getByTestId(overrides.truncated ? 'filter-truncated-badge' : 'filter-partial-badge')).toBeInTheDocument();
  });

  it('does not substitute a result index when no source row matches', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    mockDocs();
    mockFilter({ matched_lines: 0, attached_stack_lines: 0 });
    render(<I18nextProvider i18n={i18n}><TextViewer tab={logTab} /></I18nextProvider>);
    await screen.findByTestId('log-line-0');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('level-facet-info'));
    await waitFor(() => expect(screen.getByTestId('text-source-position')).toHaveAccessibleName(/Source · no row/));
  });
});
