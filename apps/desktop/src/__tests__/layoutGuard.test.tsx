import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { pointerDrag } from './support/pointerDrag';
import type { ReactElement } from 'react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { deferDialog, deferPanel } from '../components/DeferredPanel';
import { DocumentPropertiesModal } from '../components/DocumentPropertiesModal';
import { SettingsModal } from '../components/SettingsModal';
import { UpdateToast } from '../components/UpdateToast';
import { AboutSection } from '../components/AboutSection';
import { WakeErrorPlaceholder } from '../components/ShellErrorBanner';
import { EpubViewer } from '../components/EpubViewer';
import { ImageViewer } from '../components/ImageViewer';
import { ImageCompareBar } from '../components/image/ImageCompareBar';
import { useImageCompareStore } from '../store/imageCompareStore';
import * as imageDirectoryCache from '../components/image/imageDirectoryCache';
import { MarkdownChunkedView } from '../components/text/MarkdownChunkedView';
import { TextPrintModal } from '../components/text/TextPrintModal';
import { DocxChunkedView } from '../components/office/DocxChunkedView';
import { OfficeViewer } from '../components/OfficeViewer';
import { PdfViewer } from '../components/PdfViewer';
import { PdfPropertiesModal } from '../components/pdf/PdfPropertiesModal';
import { PdfViewerControls } from '../components/pdf/PdfViewerControls';
import { ShellSlotsProvider } from '../components/ShellSlots';
import type { SnapshotFrame } from '../components/snapshot/model/frame';
import { SnapshotStudio } from '../components/snapshot/SnapshotStudio';
import { TextViewer } from '../components/TextViewer';
import { LogHistogramPanel } from '../components/text/LogHistogramPanel';
import { CsvTableView } from '../components/text/CsvTableView';
import { TextDiffView } from '../components/text/TextDiffView';
import { CodeOutlinePanel } from '../components/text/CodeOutlinePanel';
import { PdfSidebarPanel } from '../components/pdf/PdfSidebarPanel';
import { BookmarkList } from '../features/bookmarks/BookmarkList';
import { resetRemoteImageConsent } from '../components/text/utils/remoteImages';
import { zoomFitCapability } from '../viewers/zoomFitCapability';
import { flushViewerState } from '../utils/viewerFlush';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { ExplorerView } from '../components/explorer/ExplorerView';
import { ExplorerViewport } from '../components/explorer/ExplorerViewport';
import { SplitPaneChooser } from '../components/explorer/SplitPaneChooser';
import { ExplorerWindowCache } from '../components/explorer/windowCache';
import { LightweightTextEditor } from '../components/editor/LightweightTextEditor';
import { EditorFormatBar } from '../components/editor/EditorFormatBar';
import { EditorRecoveryBanner } from '../components/EditorRecoveryBanner';
import { NotesCanvasWorkspace } from '../components/canvas/NotesCanvasWorkspace';
import { RichTextBlock } from '../components/canvas/blocks/RichTextBlock';
import { editorClient } from '../services/editorClient';
import { notesClient } from '../services/notesClient';
import { clearAllEditorSessionCaches } from '../services/editorSessionCache';
import { addToCollection, clearCollection } from '../components/explorer/collection';
import { explorerClient } from '../services/explorerClient';
import { systemClient } from '../services/systemClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, EngineEventPayload, TabViewState } from '../types/engine';
import { assertNoLayoutViolations } from './support/layoutInvariants';
import { mockCsvWindow } from './support/csvWindow';
import { frameScreen } from './support/frames';
import { mockImageSiblings } from './support/imageSiblings';
import { noteJson } from './support/noteEditor';

/**
 * Real-browser overflow regressions (rows wider than the window, panels pushed off-screen,
 * truncate not truncating, centered content cut off) cannot be measured in jsdom. These tests
 * feed every viewer deliberately long, unbreakable real-world data — Codex rollout JSONL rows,
 * long JSON keys/values, percent-encoded URIs, long sheet/slide/TOC titles — and assert the
 * structural layout invariants in each interactive state. See support/layoutInvariants.ts.
 */

const LONG_ID = `rollout-${'01a11e4e944d72b1'.repeat(10)}`;
const LONG_KEY = `very_long_configuration_key_${'segment_'.repeat(12)}end`;
const LONG_VALUE = 'v'.repeat(420);
const LONG_WORDS = Array.from({ length: 40 }, (_, i) => `token${i}`).join(' ');
const LONG_FILE = `rollout-2026-10-08T18-37-08-${'01a11e4e-944d-72b1-b85b-e108427cd24c-'.repeat(3)}session.jsonl`;
const LONG_URI = `file:///D:/${'%E6%8A%80%E6%9C%AF%E6%96%87%E6%A1%A3'.repeat(8)}/${LONG_FILE}`;

function textTab(docId: number, title: string, ext: string, sizeBytes = 4096): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `layout-${docId}`,
    uri: `file:///D:/samples/${encodeURIComponent(title)}`,
    viewer_kind: 'text',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: true,
      edit: false,
      export: false,
    },
    metadata: { title, mime_or_ext: ext, size_bytes: sizeBytes },
    fast_fingerprint: `fp-layout-${docId}`,
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 1,
  };
}

function mockTextDocument(
  lines: Array<string | { text: string; truncated: true; totalBytes: number }>,
  opts: { fileSize?: number; isMarkdown?: boolean; isCsv?: boolean } = {},
) {
  const slices = lines.map((entry, idx) =>
    typeof entry === 'string'
      ? { line_number: idx, byte_offset: idx * 1000, text: entry, truncated: false, total_line_bytes: entry.length }
      : {
          line_number: idx,
          byte_offset: idx * 1000,
          text: entry.text,
          truncated: true,
          total_line_bytes: entry.totalBytes,
        },
  );
  vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
    encoding: 'UTF-8',
    detected_encoding: 'UTF-8',
    supported_encodings: ['UTF-8'],
    total_lines: slices.length,
    indexing_complete: true,
    is_markdown: Boolean(opts.isMarkdown),
    is_csv: Boolean(opts.isCsv),
    file_size: opts.fileSize ?? lines.reduce<number>((n, l) => n + (typeof l === 'string' ? l.length : l.totalBytes) + 1, 0),
  });
  vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
    start_line: 0,
    total_lines: slices.length,
    indexing_complete: true,
    lines: slices,
  });
  vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
    total_lines: slices.length,
    buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
    sampled: false,
    level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: slices.length },
    has_timestamps: false,
    has_stack_traces: false,
  });
}

function presetTextView(docId: number, patch: Partial<TabViewState>) {
  const base: TabViewState = { startLine: 0, colStart: 0, wrap: false, fontSize: 14, viewMode: 'source' };
  const state: Record<string, unknown> = { ...base, ...patch };
  useAppStore.setState({ viewerStates: { [docId]: state } });
}

async function renderWithI18n(ui: ReactElement, locale = 'en') {
  const i18n = await initI18nWithManifest(undefined, undefined, locale);
  return render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>);
}

describe('layout guard: viewers keep over-long real-world content inside the window', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {}, lastError: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('contains an estimated deep viewport with a long log row while restoring', async () => {
    const tab = textTab(598, LONG_FILE, 'log', 1_100_000_000);
    presetTextView(tab.doc_id, { startLine: 270_000, wrap: true });
    mockTextDocument([LONG_WORDS]);
    vi.mocked(engineClient.textGetInfo).mockResolvedValue({
      encoding: 'UTF-8', detected_encoding: 'UTF-8', supported_encodings: ['UTF-8'],
      total_lines: 2000, indexing_complete: false, is_markdown: false, is_csv: false,
      estimated_total_lines: 300_000, file_size: 1_100_000_000,
    });
    vi.mocked(engineClient.textReadViewport).mockResolvedValue({
      start_line: 270_000, total_lines: 2000, indexing_complete: false, approximate: true, locating: true,
      lines: [{ line_number: 270_000, text: LONG_ID, byte_offset: 9216000, truncated: false, total_line_bytes: LONG_ID.length }],
    });
    await renderWithI18n(<TextViewer tab={tab} />);
    expect(await screen.findByTestId('viewport-approximate')).toBeVisible();
    expect(screen.getByTestId('log-line-270000')).toHaveTextContent(LONG_ID);
  });

  it('fits first-level file shortcuts with a long local file name', async () => {
    const tab = textTab(530, LONG_FILE, 'log');
    mockTextDocument([LONG_WORDS]);
    await renderWithI18n(<TextViewer tab={tab} onReloadTab={vi.fn()} />);
    fireEvent.contextMenu(await screen.findByTestId('log-line-0'));
    expect(screen.getByTestId('log-context-menu')).not.toHaveTextContent('Ctrl+');
    expect(screen.getByTestId('text-ctx-copy-path')).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+P');
    expect(screen.getByTestId('ctx-copy-name')).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+N');
    assertNoLayoutViolations();
  });

  it('keeps clipboard text actions local even with long names and content', async () => {
    const tab = { ...textTab(529, LONG_FILE, 'log'), uri: 'memory://ephemeral/qa/clipboard.log' };
    mockTextDocument([LONG_WORDS]);
    await renderWithI18n(<TextViewer tab={tab} onReloadTab={vi.fn()} onCloseTab={vi.fn()} />);
    fireEvent.contextMenu(await screen.findByTestId('log-line-0'));
    expect(await screen.findByTestId('ctx-find')).toBeVisible();
    expect(screen.queryByTestId('ctx-copy-name')).not.toBeInTheDocument();
    for (const action of ['reload', 'reveal-folder', 'copy-path', 'open-default-app']) {
      expect(screen.queryByTestId(`text-ctx-${action}`)).not.toBeInTheDocument();
    }
  });

  it('keeps long document locations and verified hashes within the properties dialog', async () => {
    const tab = { ...textTab(528, LONG_FILE, 'txt'), uri: LONG_URI, identity_verified: true, canonical_key: LONG_VALUE };
    await renderWithI18n(<DocumentPropertiesModal open tab={tab} encoding={null} onClose={vi.fn()} />);
    expect(screen.getByTestId('doc-properties-baseline')).toHaveTextContent(LONG_VALUE);
  });

  it.each(['budget', 'truncated', 'invalid'] as const)('keeps a partial gzip notice visible with long lines (%s)', async (gzip) => {
    mockTextDocument([LONG_VALUE, LONG_KEY]);
    vi.mocked(engineClient.textGetInfo).mockResolvedValue({
      encoding: 'UTF-8', detected_encoding: 'UTF-8', supported_encodings: ['UTF-8'],
      total_lines: 2, indexing_complete: true, is_markdown: false, is_csv: false,
      line_ending: 'cr', file_size: 1024, gzip,
    });
    presetTextView(529, { tailEnabled: true });
    await renderWithI18n(<TextViewer tab={textTab(529, `${LONG_ID}.log.gz`, 'gz')} />);
    expect(await screen.findByTestId('gzip-incomplete')).toHaveTextContent('Only the recovered portion');
    expect(screen.getByTestId('status-line-ending')).toHaveTextContent(/^CR$/);
    expect(screen.queryByTestId('tail-toggle-btn')).toBeNull();
    fireEvent.click(screen.getByTestId('docbar-find-btn'));
    expect(screen.getByTestId('gzip-incomplete')).toBeVisible();
    assertNoLayoutViolations();
  });

  it('keeps the verified long bookmark when the initial empty list arrives last', async () => {
    const tab = textTab(530, LONG_FILE, 'log');
    useAppStore.getState().openTab(tab);
    presetTextView(tab.doc_id, { bookmarksOpen: true });
    mockTextDocument([LONG_VALUE]);
    let release!: () => void;
    const stale = new Promise<void>(resolve => { release = resolve; });
    const list = vi.spyOn(engineClient, 'docListBookmarks')
      .mockImplementationOnce(async () => { await stale; return []; })
      .mockResolvedValue([{ id: 'merged', title: LONG_ID, preview: LONG_VALUE, stale: false, needs_review: false,
        created_at: 1, anchor: { kind: 'text_byte_range', start_byte: 0, end_byte: 1, line_hint: 0 } }]);
    await renderWithI18n(<TextViewer tab={tab} />);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    const identity = { doc_id: tab.doc_id, file_id: 'merged', canonical_key: 'blake3:verified' };
    act(() => useAppStore.getState().confirmIdentity(identity));
    expect(await screen.findByTestId('bookmark-jump-0')).toBeVisible();
    await act(async () => { release(); useAppStore.getState().confirmIdentity(identity); });
    expect(await screen.findByTestId('log-line-0')).toBeVisible();
    expect(screen.getByTestId('bookmark-jump-0')).toBeVisible();
    expect(list).toHaveBeenCalledTimes(2);
    expect(engineClient.docSaveReadingState).not.toHaveBeenCalled();
    assertNoLayoutViolations();
  });

  it('traces an exact long correlation ID, protects the clipboard and returns to source', async () => {
    const lines = [
      'INFO unrelated',
      JSON.stringify({ context: { traceId: LONG_ID }, level: 'INFO', message: LONG_VALUE }),
      `2026-12-04T10:00:01Z ERROR trace_id=${LONG_ID} msg=end`,
    ];
    mockTextDocument(lines);
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    const apply = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true, matched_lines: 2, scanned_lines: 3, attached_stack_lines: 0,
      level_counts: { error: 1, warn: 0, info: 1, debug: 0, other: 0 },
      truncated: false, scanning: false, trace_elapsed_ms: 215,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0, total_matched: 2, total_lines: 3,
      lines: lines.slice(1).map((text, i) => ({
        line_number: i + 1, byte_offset: i + 20, text, truncated: false, total_line_bytes: text.length,
      })),
    });
    const excerpt = { content: lines.slice(1).join('\n'), line_count: 2, redacted_count: 0, truncated: false };
    vi.spyOn(engineClient, 'textBuildExcerpt')
      .mockResolvedValueOnce({ ...excerpt, partial_lines: 1 }).mockResolvedValue(excerpt);
    const copy = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
    try {
      await renderWithI18n(<TextViewer tab={textTab(507, 'trace.log', 'log')} />);
      fireEvent.contextMenu(await screen.findByTestId('log-line-1'));
      fireEvent.click(await screen.findByTestId('ctx-inspect-line'));
      fireEvent.click(await screen.findByTestId('trace-context.traceId'));
      const bar = await screen.findByTestId('log-trace-bar');
      await waitFor(() => expect(bar).toHaveTextContent('215 ms'));
      expect(apply.mock.lastCall?.[1]).toMatchObject({ correlation: ['traceId', LONG_ID], include: '', levels: [] });
      await waitFor(() => expect(screen.getByTestId('log-line-1').querySelector('[data-highlight-slot]')).toHaveTextContent(LONG_ID));
      expect(screen.queryByTestId('log-line-0')).toBeNull();
      assertNoLayoutViolations();
      fireEvent.click(screen.getByTestId('trace-copy'));
      await waitFor(() => expect(bar).toHaveTextContent('Nothing copied'));
      expect(copy).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('trace-copy'));
      await waitFor(() => expect(copy).toHaveBeenCalledWith(excerpt.content));
      fireEvent.click(screen.getByTestId('trace-return'));
      expect(screen.queryByTestId('log-trace-bar')).toBeNull();
      expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
      assertNoLayoutViolations();
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('refreshes a long Tail row after rotation without widening the viewport', async () => {
    const text = `ERROR ${LONG_ID}`;
    mockTextDocument([`DEBUG ${LONG_ID}`]);
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'textPollTail').mockImplementation(async () => {
      vi.mocked(engineClient.textReadViewport).mockResolvedValue({
        start_line: 0, total_lines: 1, indexing_complete: true,
        lines: [{ line_number: 0, byte_offset: 0, text, truncated: false, total_line_bytes: text.length }],
      });
      return { kind: 'rotated', total_lines: 1, added_lines: 1, file_size: text.length + 1,
        indexing_complete: true, filtered_total_lines: null };
    });
    await renderWithI18n(<TextViewer tab={textTab(506, 'tail.log', 'log')} />);
    await screen.findByTestId('log-line-0');
    fireEvent.click(screen.getByTestId('tail-toggle-btn'));
    await waitFor(() => expect(screen.getByTestId('log-line-0')).toHaveTextContent('ERROR'));
    assertNoLayoutViolations();
  });

  it('keeps newest-first controls and long log rows within the viewport', async () => {
    const text = '2026-12-04T10:00:00Z ERROR ' + LONG_ID;
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
      return this.getAttribute('data-testid') === 'text-virtual-scroller' ? 960 : 0;
    });
    presetTextView(505, { logFixedPrefix: { mode: 'level', field: 'service' } });
    mockTextDocument([text]);
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    const apply = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true, matched_lines: 1, scanned_lines: 1, attached_stack_lines: 0,
      level_counts: { error: 1, warn: 0, info: 0, debug: 0, other: 0 },
      truncated: false, scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0, total_matched: 1, total_lines: 1,
      lines: [{ line_number: 0, byte_offset: 0, text, truncated: false, total_line_bytes: text.length }],
    });
    await renderWithI18n(<TextViewer tab={textTab(505, 'server.log', 'log')} />);
    const row = await screen.findByTestId('log-line-0');
    await waitFor(() => expect(row.querySelector('[data-log-fixed-prefix]')).toHaveTextContent('ERROR'));
    expect(row.querySelector('[data-source-content]')?.textContent).toBe(text);
    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    const select = await screen.findByTestId('log-window');
    assertNoLayoutViolations();
    fireEvent.change(select, { target: { value: '4' } });
    await waitFor(() => expect(apply.mock.lastCall?.[1]).toMatchObject({ newest_first: true, recent_lines: 10000 }));
    expect(await screen.findByTestId('log-window-active')).toBeInTheDocument();
    vi.spyOn(engineClient, 'textReadContextLines').mockResolvedValue([
      { line_number: 0, byte_offset: 0, text, truncated: false, total_line_bytes: text.length },
    ]);
    fireEvent.click(await screen.findByTestId('context-toggle-0'));
    const context = await screen.findByTestId('context-rows-0');
    expect(context.querySelector('[data-log-fixed-prefix]')).toHaveTextContent('ERROR');
    expect(context.querySelector('[data-log-copy-content]')?.textContent).toBe(text);
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    fireEvent.click(await screen.findByTestId('log-last_error'));
    await waitFor(() => expect(apply.mock.lastCall?.[1]).toMatchObject({ last_only: true, levels: ['error'] }));
    await waitFor(() => expect(screen.queryByTestId('results-stale-badge')).not.toBeInTheDocument());
    const total = screen.getByTestId('text-total-lines');
    expect(total).toHaveAccessibleName(total.textContent ?? '');
    total.focus();
    assertNoLayoutViolations();
  });

  it('source view: Codex rollout rows, inspector, highlight chips, bookmarks panel and wrap mode', async () => {
    const fullRow = JSON.stringify({
      timestamp: '2026-10-08T10:37:08.799Z',
      type: 'response_item',
      payload: { id: LONG_ID, [LONG_KEY]: LONG_VALUE, text: `${LONG_ID}${LONG_VALUE}` },
    });
    const viewportRow = `${fullRow}${'x'.repeat(8192)}`.slice(0, 8150);
    mockTextDocument([
      { text: viewportRow, truncated: true, totalBytes: 59_000 },
      '{"type":"event_msg"}',
    ]);
    vi.spyOn(engineClient, 'textReadFullLine').mockResolvedValue({
      line_number: 0,
      byte_offset: 0,
      text: fullRow,
      truncated: false,
      total_line_bytes: fullRow.length,
    });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([
      {
        id: 'bm-long',
        title: `${LONG_ID} ${LONG_WORDS}`,
        anchor: { kind: 'text_byte_range', start_byte: 0, end_byte: 40, line_hint: 0 },
        preview: viewportRow.slice(0, 2000),
        stale: false,
        needs_review: true,
        created_at: 1733300000,
      },
    ]);
    vi.spyOn(engineClient, 'docUpsertBookmark').mockImplementation(async (_d, id, title, anchor) => ({
      id: id ?? 'bm-new',
      title,
      anchor,
      preview: viewportRow.slice(0, 200),
      stale: false,
      needs_review: false,
      created_at: 1733300010,
    }));

    await renderWithI18n(<TextViewer tab={textTab(501, LONG_FILE, 'jsonl', 59_000)} />);

    const row = await screen.findByTestId('log-line-0');
    expect(row.textContent!.length).toBeGreaterThan(8000);
    expect(await screen.findByTestId('log-bookmarks-panel')).toBeInTheDocument();
    const first = row.querySelector('[data-source-content]')!;
    const second = screen.getByTestId('log-line-1').querySelector('[data-source-content]')!;
    document.getSelection()!.setBaseAndExtent(first, 0, second, second.childNodes.length);
    fireEvent(document, new Event('selectionchange'));
    await waitFor(() => expect(screen.getByTestId('text-source-position')).toHaveAccessibleName(/Visible part only · 2 lines · 8,171 characters selected/));
    assertNoLayoutViolations();
    document.getSelection()!.removeAllRanges();

    fireEvent.contextMenu(row, { clientX: 40, clientY: 40 });
    fireEvent.click(await screen.findByTestId('ctx-inspect-line'));
    const inspector = await screen.findByTestId('log-inspector-drawer');
    await waitFor(() => {
      expect(within(inspector).getByTestId('inspector-format-badge')).toHaveTextContent('JSON');
    });
    assertNoLayoutViolations();

    fireEvent.change(within(inspector).getByTestId('inspector-field-search'), { target: { value: LONG_KEY } });
    expect(within(inspector).getByTestId(`inspector-copy-field-payload.${LONG_KEY}`)).toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.change(within(inspector).getByTestId('inspector-field-search'), { target: { value: '' } });
    fireEvent.click(within(inspector).getByTestId('inspector-highlight-payload.text'));
    expect(await screen.findByTestId('highlight-chip-0')).toHaveTextContent(LONG_ID);
    assertNoLayoutViolations();

    fireEvent.click(screen.getByLabelText('Wrap Off'));
    expect(await screen.findByLabelText('Wrap On')).toBeInTheDocument();
    vi.spyOn(engineClient, 'textBuildExcerpt').mockResolvedValue({ content: viewportRow.repeat(3), line_count: 1, redacted_count: 0, truncated: true });
    fireEvent.click(screen.getByTestId('bookmarks-export-btn'));
    expect(screen.getByTestId('export-preview-btn')).toBeDisabled();
    expect(screen.getByTestId('export-blocked-msg')).toBeVisible();
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('export-source-filtered'));
    expect(screen.getByTestId('export-review-excluded-msg')).toBeVisible();
    fireEvent.click(screen.getByTestId('export-preview-btn'));
    expect(await screen.findByTestId('export-preview')).toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.mouseDown(document.body);
    await flushViewerState(501);
    expect(vi.mocked(engineClient.docSaveReadingState).mock.lastCall?.[3]).toMatchObject({ wrap: true });
    assertNoLayoutViolations();
  });

  it('JSON tree, JSON array table and selected-cell bar with long keys and values', async () => {
    // Values on both sides of the default 2,000-character inline limit.
    const overLimit = `${LONG_ID}${'w'.repeat(2600)}`;
    const records = Array.from({ length: 3 }, (_, i) => ({
      id: `${LONG_ID}-${i}`,
      [LONG_KEY]: LONG_VALUE,
      output: overLimit,
      nested: { deep: { path: LONG_ID, blob: overLimit } },
    }));
    mockTextDocument(JSON.stringify(records, null, 2).split('\n'));

    await renderWithI18n(<TextViewer tab={textTab(502, 'records.json', 'json')} />);

    fireEvent.click(await screen.findByTestId('json-tree-toggle-btn'));
    const tree = await screen.findByTestId('json-tree-view');
    // Wait for the record's own rows. The tree text is not a usable signal: a collapsed record
    // already shows LONG_VALUE in its one-line preview, i.e. before the default depth-2
    // expansion (applied in an effect after the first render) has produced these rows.
    const longValueCell = await screen.findByTestId(`json-value-$[0].${LONG_KEY}`);
    fireEvent.click(longValueCell);
    expect(longValueCell.closest('[data-bm-line]')).toHaveAttribute('data-bm-active', 'true');
    expect(screen.getByTestId('text-rich-stage')).toContainElement(tree);
    // Within the limit: shown in full. Beyond it: cut, with a size badge.
    expect(longValueCell.textContent).toBe(`"${LONG_VALUE}"`);
    expect(screen.getByTestId('json-value-$[0].output').textContent).toBe(
      `"${overLimit.slice(0, 2000)}…`,
    );
    expect(screen.getByTestId('json-size-$[0].output')).toBeInTheDocument();
    // Collapsed containers carry a one-line content preview that is cut the same way.
    expect(screen.getByTestId('json-preview-$[0].nested').textContent!.length).toBe(2000);
    expect(screen.getByTestId('inline-limit-control')).toBeInTheDocument();
    assertNoLayoutViolations();

    fireEvent.click(screen.getByTestId('json-table-toggle-btn'));
    const table = await screen.findByTestId('json-array-table');
    // Cells are full-length up to the limit instead of being clipped at a fixed width.
    expect(within(table).getByTestId(`json-table-cell-0-${LONG_KEY}`).textContent).toBe(LONG_VALUE);
    expect(within(table).getByTestId('json-table-size-0-output')).toBeInTheDocument();
    assertNoLayoutViolations();

    fireEvent.click(within(table).getByTestId(`json-table-cell-0-${LONG_KEY}`));
    expect(await screen.findByTestId('json-table-cell-value')).toHaveTextContent(LONG_VALUE);
    assertNoLayoutViolations();

    fireEvent.click(screen.getByTestId('text-mode-source-btn'));
    expect(await screen.findByTestId('text-virtual-scroller')).toBeVisible();
    expect(screen.queryByTestId('json-tree-view')).not.toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('json-tree-toggle-btn'));
    expect(await screen.findByTestId(`json-value-$[0].${LONG_KEY}`)).toHaveTextContent(LONG_VALUE);
    assertNoLayoutViolations();
  });

  it('streaming large JSON tree with long keys, previews and selected path', async () => {
    mockTextDocument(['{'], { fileSize: 64 * 1024 * 1024 });
    const recordsPreview = `[{"id":"${LONG_ID}","text":"${'r'.repeat(2400)}`.slice(0, 2000);
    const inspect = vi.spyOn(engineClient, 'textJsonInspectChildren').mockResolvedValue({
      container_kind: 'object',
      start_byte: 0,
      end_byte: 64 * 1024 * 1024,
      offset: 0,
      is_jsonl: false,
      has_more: true,
      error: null,
      children: [
        {
          key: LONG_KEY,
          index: 0,
          kind: 'string',
          start_byte: 10,
          end_byte: 500,
          preview: LONG_VALUE,
          preview_truncated: false,
        },
        {
          key: `${LONG_ID}_records`,
          index: 1,
          kind: 'array',
          start_byte: 600,
          end_byte: 9_000_000,
          preview: recordsPreview,
          preview_truncated: true,
        },
        {
          key: 'cut_string',
          index: 2,
          kind: 'string',
          start_byte: 9_000_010,
          end_byte: 9_400_000,
          preview: `${LONG_ID}${'s'.repeat(2000)}`.slice(0, 2000),
          preview_truncated: true,
        },
      ],
    });

    await renderWithI18n(<TextViewer tab={textTab(503, 'huge.json', 'json', 64 * 1024 * 1024)} />);

    fireEvent.click(await screen.findByTestId('json-tree-toggle-btn'));
    expect(await screen.findByTestId('large-json-tree-view')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`lazy-json-node-$.${LONG_KEY}`));
    expect(screen.getByTestId(`lazy-json-node-$.${LONG_KEY}`)).toHaveAttribute('data-bm-active', 'true');
    expect(screen.getByTestId('large-json-selected-path')).toHaveTextContent(LONG_KEY);
    // Single-line rows: full value within the limit, cut + size badge beyond it.
    // (A key that is not an identifier is addressed with bracket notation.)
    const recordsPath = `$[${JSON.stringify(`${LONG_ID}_records`)}]`;
    expect(screen.getByTestId(`lazy-json-value-$.${LONG_KEY}`).textContent).toBe(`"${LONG_VALUE}"`);
    expect(screen.getByTestId(`lazy-json-value-${recordsPath}`).textContent).toBe(
      `${recordsPreview}…`,
    );
    expect(screen.getByTestId(`lazy-json-size-${recordsPath}`)).toHaveTextContent('8.6 MB');
    expect(screen.getByTestId('lazy-json-size-$.cut_string')).toHaveTextContent('391 KB');
    expect(screen.getByTestId('inline-limit-control')).toBeInTheDocument();
    assertNoLayoutViolations();

    // A sparse page keeps the long key/value readable and previous-page
    // navigation visible without widening the surrounding viewer.
    inspect.mockResolvedValueOnce({
      container_kind: 'object', start_byte: 0, end_byte: 64 * 1024 * 1024,
      offset: 3, is_jsonl: false, has_more: false, error: null,
      children: [{
        key: `${LONG_KEY}_later`, index: 3, kind: 'string',
        start_byte: 9_400_010, end_byte: 9_401_000, preview: LONG_VALUE,
        preview_truncated: false,
      }],
    });
    fireEvent.click(screen.getByTestId('lazy-load-more-$'));
    expect(await screen.findByTestId(`lazy-json-node-$.${LONG_KEY}_later`)).toBeInTheDocument();
    expect(screen.getByTestId('lazy-load-previous-$')).toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('lazy-load-previous-$'));
    expect(await screen.findByTestId(`lazy-json-node-$.${LONG_KEY}`)).toBeInTheDocument();
  });

  it('keeps long content within both segmented readers', async () => {
    const blocks = [{ block_id: 0, estimated_height_px: 500, line_start: 0, line_end: 1,
      byte_start: 0, byte_end: 420, heading_offset: 0, elem_start: 0, elem_end: 1,
      para_start: 0, para_end: 1 }];
    const chunk = { block_start: 0, block_count: 1, render_epoch: 1, truncated: false,
      html: '<pre>' + LONG_VALUE + '</pre>' };
    vi.spyOn(engineClient, 'textMdIndex').mockResolvedValue({
      blocks, headings: [], anchors: [], total_bytes: 420, total_lines: 1, render_epoch: 1, truncated: false,
    });
    vi.spyOn(engineClient, 'textMdRenderChunk').mockResolvedValue(chunk);
    vi.spyOn(engineClient, 'officeRenderDocxChunk').mockResolvedValue(chunk);
    await renderWithI18n(<div className="flex min-w-0">
      <MarkdownChunkedView docId={1} />
      <DocxChunkedView docId={2} blocks={blocks} />
    </div>);
    expect(await screen.findByTestId('md-chunk-0')).toHaveTextContent(LONG_VALUE);
    expect(await screen.findByTestId('docx-chunk-0')).toHaveTextContent(LONG_VALUE);
    assertNoLayoutViolations();
  });

  it('keeps unwrapped 10k-character lines bounded inside TextPrintModal', async () => {
    const ultraLong = 'X'.repeat(10_000);
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, byte_len: ultraLong.length, text: ultraLong, ending: 'lf', truncated: false },
      ],
    } as never);
    vi.spyOn(window, 'print').mockImplementation(() => {});
    await renderWithI18n(
      <TextPrintModal
        open
        onClose={() => {}}
        docId={505}
        title={`${LONG_ID}.log`}
        totalLines={1}
      />,
    );
    fireEvent.click(screen.getByTestId('text-print-wrap'));
    fireEvent.click(screen.getByTestId('text-print-confirm'));
    expect(await screen.findByTestId('text-print-surface')).toBeInTheDocument();
    assertNoLayoutViolations();
  });

  it('keeps the Markdown source selection inside the viewport for a long link and code line', async () => {
    mockTextDocument([`[${LONG_KEY}](${LONG_URI})`, `\t${LONG_ID.repeat(12)}`], { isMarkdown: true });
    presetTextView(580, { viewMode: 'source' });
    await renderWithI18n(<TextViewer tab={textTab(580, 'copy.md', 'md')} />);
    const scroller = await screen.findByTestId('text-virtual-scroller');
    await screen.findByTestId('log-line-1');
    scroller.focus();
    fireEvent.keyDown(scroller, { key: 'a', ctrlKey: true });
    const selection = document.getSelection()!;
    expect(scroller.contains(selection.anchorNode)).toBe(true);
    expect(selection.toString()).toContain(LONG_URI);
    expect(selection.toString()).toContain(LONG_ID.repeat(12));
    assertNoLayoutViolations();
  });

  it('Markdown reader in full width with TOC, bookmarks panel, long code, wide table and long URLs', async () => {
    mockTextDocument(['# Release notes'], { isMarkdown: true });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([{ id: 'md', title: LONG_ID,
      preview: LONG_VALUE, created_at: 1, stale: false, needs_review: true,
      anchor: { kind: 'text_byte_range', line_hint: 0, start_byte: 0, end_byte: 15 } }]);
    vi.spyOn(engineClient, 'textRenderMarkdown').mockResolvedValue(
      [
        '<h1 id="ov-md-h-0">Release notes</h1>',
        '<h2 id="ov-md-h-1">Payload</h2>',
        `<pre><code>${LONG_VALUE}${LONG_ID}</code></pre>`,
        `<table><thead><tr><th>${LONG_KEY}</th></tr></thead><tbody><tr><td>${LONG_ID}</td></tr></tbody></table>`,
        `<p>See ${LONG_URI}</p>`,
        `<h2 id="ov-md-h-2">${LONG_KEY}</h2>`,
      ].join(''),
    );
    presetTextView(504, { viewMode: 'markdown', mdTocOpen: true, mdWidthMode: 'full', bookmarksOpen: true });

    await renderWithI18n(<TextViewer tab={textTab(504, 'NOTES.md', 'md')} />);

    expect(await screen.findByTestId('md-article')).toBeInTheDocument();
    // The article shell mounts before the rendered HTML arrives.
    await waitFor(() => expect(screen.getByTestId('md-article')).toHaveTextContent(LONG_ID));
    expect(await screen.findByTestId('markdown-toc-panel')).toBeInTheDocument();
    expect(screen.getByTestId('log-bookmarks-panel')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('bookmark-jump-0'));
    expect(screen.getByTestId('md-article')).toHaveTextContent(LONG_ID);
    assertNoLayoutViolations();
    fireEvent.click(screen.getByRole('button', { name: 'Hide table of contents' }));
    expect(screen.queryByTestId('markdown-toc-panel')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More' })).not.toBeInTheDocument();
    expect(screen.getByTestId('bookmarks-toggle-btn')).toBeInTheDocument();
    assertNoLayoutViolations();
  });

  it('Markdown reader in long-document mode with long code, wide table, wide inline formula and long words', async () => {
    const wideRow = Array.from({ length: 120 }, (_, i) => `<mi>x</mi><mo>+</mo><mn>${i}</mn>`).join('');
    mockTextDocument(['# Long'], { isMarkdown: true });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'textRenderMarkdown').mockResolvedValue(
      [
        `<h1 id="ov-md-h-0" data-source-line="0">${LONG_KEY}</h1>`,
        `<pre data-source-line="2"><code>${LONG_VALUE}${LONG_ID}</code></pre>`,
        `<div class="ov-md-table-wrap" data-source-line="6"><table><thead><tr><th>${LONG_KEY}</th></tr></thead><tbody><tr><td>${LONG_ID}</td></tr></tbody></table></div>`,
        `<p data-source-line="9">${LONG_WORDS} <span class="ov-md-math"><math><mrow>${wideRow}</mrow></math></span> ${LONG_URI}</p>`,
        `<ol data-source-line="11">${Array.from({ length: 12 }, (_, i) => `<li>${LONG_ID} ${i}</li>`).join('')}</ol>`,
        `<ul data-source-line="24"><li><input type="checkbox" disabled=""> ${LONG_FILE}</li></ul>`,
        // Over 256 K characters of HTML: the reader switches to its long-document mode.
        `<p data-source-line="26">${LONG_WORDS.repeat(1200)}</p>`,
        `<h2 id="ov-md-h-1" data-source-line="28">${LONG_KEY}</h2>`,
      ].join(''),
    );
    presetTextView(505, { viewMode: 'markdown', mdTocOpen: true, mdWidthMode: 'full' });

    await renderWithI18n(<TextViewer tab={textTab(505, 'LONG.md', 'md')} />);

    const article = await screen.findByTestId('md-article');
    await waitFor(() => expect(article).toHaveClass('ov-md-long'));
    expect(await screen.findByTestId('markdown-toc-panel')).toBeInTheDocument();
    assertNoLayoutViolations();
  });

  it('Markdown reader: frontmatter, alerts, task list, footnotes and truncation banner with long German labels', async () => {
    mockTextDocument(['# Lang'], { isMarkdown: true });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    const kinds = ['note', 'tip', 'important', 'warning', 'caution'];
    vi.spyOn(engineClient, 'textRenderMarkdown').mockResolvedValue(
      [
        `<aside class="ov-md-frontmatter" data-testid="md-frontmatter"><span class="ov-md-fm-item"><span class="ov-md-fm-key">${LONG_KEY}</span><span class="ov-md-fm-val">${LONG_VALUE}</span></span></aside>`,
        `<h1 id="ov-md-h-0" data-md-slug="lang">${LONG_KEY}</h1>`,
        `<p>${LONG_ID}<sup class="ov-md-fnref"><a href="#ov-md-fn-1" id="ov-md-fnref-1" data-md-fnref="1">1</a></sup></p>`,
        ...kinds.map(
          (kind) =>
            `<div class="ov-md-alert ov-md-alert-${kind}" data-testid="md-alert-${kind}" data-md-alert="${kind}" role="note"><div class="ov-md-alert-title" data-md-alert-title="${kind}"></div><p>${LONG_URI}</p></div>`,
        ),
        `<ul><li><input disabled="" type="checkbox"/>\n${LONG_VALUE}</li><li><input disabled="" type="checkbox" checked=""/>\n${LONG_WORDS}</li></ul>`,
        `<pre><code>${LONG_VALUE}${LONG_ID}</code></pre>`,
        `<section class="ov-md-footnotes" data-testid="md-footnotes"><ol><li id="ov-md-fn-1"><p>${LONG_URI} <a href="#ov-md-fnref-1" class="ov-md-fn-backref" data-md-fn-backref="">↩&#xFE0E;</a></p></li></ol></section>`,
        '<div data-testid="md-large-truncated-marker" data-md-truncated="true" data-md-preview-lines="2000"></div>',
      ].join(''),
    );
    presetTextView(526, { viewMode: 'markdown', mdTocOpen: true });
    const i18n = await initI18nWithManifest(undefined, undefined, 'de');
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={textTab(526, LONG_FILE.replace(/\.jsonl$/, '.md'), 'md')} />
      </I18nextProvider>,
    );

    const article = await screen.findByTestId('md-article');
    expect(await screen.findByTestId('md-truncated-banner')).toBeInTheDocument();
    expect(await screen.findByTestId('markdown-toc-panel')).toBeInTheDocument();
    expect(within(screen.getByTestId('md-alert-caution')).getByText('Vorsicht')).toBeInTheDocument();
    expect(screen.getByTestId('md-footnotes')).toHaveAttribute('aria-label', 'Fußnoten');
    expect(screen.getByTestId('md-code-lang-badge')).toHaveTextContent('Nur Text');
    assertNoLayoutViolations();

    // The footnote target flash is a separate visual state; the layout must hold there too.
    fireEvent.click(within(article).getByRole('link', { name: '1' }));
    expect(article.querySelector('#ov-md-fn-1')).toHaveClass('ov-md-target-flash');
    assertNoLayoutViolations();
  });

  it('Markdown reader: remote image placeholders, privacy banner and raw HTML with long German labels', async () => {
    resetRemoteImageConsent();
    const longHost = `${'cdn-'.repeat(20)}images.example.com`;
    mockTextDocument(['# Remote'], { isMarkdown: true });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'textRenderMarkdown').mockResolvedValue(
      [
        `<h1 id="ov-md-h-0" data-md-slug="remote">${LONG_KEY}</h1>`,
        `<p align="center"><a href="https://github.com/${LONG_ID}"><img data-md-remote-src="https://${longHost}/${LONG_ID}.svg" alt=""></a> `,
        `<img data-md-remote-src="https://${longHost}/badge.svg" alt="${LONG_WORDS}"> `,
        `<img data-md-remote-src="http://${longHost}/insecure.png" alt="${LONG_KEY}"></p>`,
        `<details open=""><summary>${LONG_WORDS} <kbd>${LONG_KEY}</kbd></summary><p>${LONG_VALUE}</p></details>`,
        `<table><tbody><tr><td width="50%">${LONG_ID}</td><td>${LONG_URI}</td></tr></tbody></table>`,
      ].join(''),
    );
    presetTextView(528, { viewMode: 'markdown', mdTocOpen: true });
    const i18n = await initI18nWithManifest(undefined, undefined, 'de');
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={textTab(528, 'remote.md', 'md')} />
      </I18nextProvider>,
    );

    const banner = await screen.findByTestId('md-remote-images-banner');
    expect(banner).toHaveTextContent(
      `3 externe Bilder von ${longHost} wurden zum Schutz Ihrer Privatsphäre blockiert`,
    );
    await waitFor(() => expect(screen.getAllByTestId('md-remote-image')).toHaveLength(3));
    expect(screen.getAllByTestId('md-remote-image')[0]).toHaveTextContent(longHost);
    assertNoLayoutViolations();

    fireEvent.click(screen.getByRole('button', { name: 'Externe Bilder laden' }));
    await waitFor(() =>
      expect(screen.queryByTestId('md-remote-images-banner')).not.toBeInTheDocument(),
    );
    const [insecure] = screen
      .getAllByTestId('md-remote-image')
      .filter((el) => el.dataset.state === 'insecure');
    expect(insecure).toHaveAttribute('title', `Unsicheres (HTTP-)Bild nicht geladen: ${longHost}`);
    assertNoLayoutViolations();
  });

  it('Markdown reader: wide display and numbered formulas, long inline formula and a failed long formula', async () => {
    const wideRow = Array.from({ length: 120 }, (_, i) => `<mi>x</mi><mo>+</mo><mn>${i}</mn>`).join('');
    const longTex = `\\badcmd{${LONG_KEY}}${LONG_VALUE}`;
    // A numbered equation as the converter writes it: a full-width table, number at the end.
    const numbered =
      `<math display="block"><mtable displaystyle="true" scriptlevel="0" style="width: 100%"><mtr>` +
      `<mtd style="width: 50%"></mtd><mtd><mrow>${wideRow}</mrow></mtd>` +
      `<mtd style="width: 50%; text-align: right; justify-items: end" id="ov-md-math-${LONG_KEY}">` +
      `<mtext>(${LONG_ID})</mtext></mtd></mtr></mtable></math>`;
    mockTextDocument(['# Formulas'], { isMarkdown: true });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'textRenderMarkdown').mockResolvedValue(
      [
        `<h1 id="ov-md-h-0" data-md-slug="formulas">${LONG_KEY}</h1>`,
        `<div class="ov-md-math ov-md-math-display" data-source-line="2" data-md-tex="${LONG_ID}"><math display="block"><mrow>${wideRow}</mrow></math></div>`,
        `<p data-source-line="4">${LONG_WORDS} <span class="ov-md-math" data-md-tex="${LONG_ID}"><math><mrow>${wideRow}</mrow></math></span></p>`,
        `<p data-source-line="6"><span class="ov-md-math" data-md-tex="${longTex}" data-md-math-error=""><code>${longTex}</code></span></p>`,
        `<div class="ov-md-math ov-md-math-display ov-md-math-numbered" data-source-line="8" data-md-tex="${LONG_ID}">${numbered}</div>`,
        `<p data-source-line="10">${LONG_WORDS} <span class="ov-md-math"><math><mtext><a href="#ov-md-math-${LONG_KEY}">(${LONG_ID})</a></mtext></math></span></p>`,
        `<div class="ov-md-math ov-md-math-display ov-md-math-defs" data-source-line="12" data-md-tex="\\newcommand{\\v}{x}"><math display="block"></math></div>`,
      ].join(''),
    );
    presetTextView(529, { viewMode: 'markdown', mdTocOpen: true });
    const i18n = await initI18nWithManifest(undefined, undefined, 'de');
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={textTab(529, 'formulas.md', 'md')} />
      </I18nextProvider>,
    );

    const article = await screen.findByTestId('md-article');
    await waitFor(() =>
      expect(article.querySelector('[data-md-math-error]')).toHaveAttribute(
        'title',
        'Diese Formel kann nicht dargestellt werden; ihr LaTeX-Quelltext wird angezeigt',
      ),
    );
    expect(article.querySelectorAll('math')).toHaveLength(5);
    assertNoLayoutViolations();
  });

  it('Markdown reader: long link targets in the status bar and reader entries in the app context menu', async () => {
    const longTarget = `${'%E6%8A%80%E6%9C%AF%E6%96%87%E6%A1%A3/'.repeat(8)}${LONG_FILE.replace(/\.jsonl$/, '.md')}#${LONG_KEY}`;
    mockTextDocument(['# Links'], { isMarkdown: true });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'textRenderMarkdown').mockResolvedValue(
      `<h1 id="ov-md-h-0" data-source-line="0">Links</h1><p data-source-line="2"><a href="${longTarget}">${LONG_WORDS}</a></p>`,
    );
    const tab = textTab(527, 'links.md', 'md');
    presetTextView(527, { viewMode: 'markdown' });
    useAppStore.setState({ tabs: [tab], activeDocId: tab.doc_id });
    await renderWithI18n(<App />);

    const link = await screen.findByRole('link', { name: LONG_WORDS });
    fireEvent.mouseOver(link);
    expect(screen.getByTestId('md-link-target').textContent).toContain(LONG_KEY);
    assertNoLayoutViolations();

    fireEvent.contextMenu(link, { clientX: 40, clientY: 60 });
    const menu = await screen.findByTestId('file-context-menu');
    expect(within(menu).getByTestId('ctx-viewer-md-copy-link')).toBeInTheDocument();
    expect(within(menu).queryByTestId('ctx-copy-name')).not.toBeInTheDocument();
    assertNoLayoutViolations();
  });

  it('uses Ctrl+wheel for font size only inside the Markdown reading viewport', async () => {
    mockTextDocument(['# Heading'], { isMarkdown: true });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'textRenderMarkdown').mockResolvedValue(`<h1>${LONG_KEY}</h1><pre>${LONG_ID}</pre>`);
    presetTextView(524, { viewMode: 'markdown', mdTocOpen: true, fontSize: 25 });
    await renderWithI18n(<TextViewer tab={textTab(524, 'wheel.md', 'md')} />);

    const article = await screen.findByTestId('md-article');
    const wheel = (el: Element, deltaY: number, options: WheelEventInit = {}) =>
      fireEvent.wheel(el, { cancelable: true, ctrlKey: true, deltaY, ...options });
    expect(wheel(article, 100, { ctrlKey: false })).toBe(true);
    expect(wheel(article, 0, { deltaX: 100 })).toBe(true);
    expect(wheel(await screen.findByTestId('markdown-toc-panel'), -100)).toBe(true);
    expect(article.style.fontSize).toBe('25px');

    // The wheel listener is attached in an effect that may still be pending (see below).
    await waitFor(() => expect(wheel(article, -100)).toBe(false));
    expect(article.style.fontSize).toBe('26px');
    expect(wheel(article, -100)).toBe(false); // Do not fall through to browser zoom at the limit.
    expect(article.style.fontSize).toBe('26px');
    assertNoLayoutViolations();
    // Registry exposes the clamped zoom percentage at the 26px upper bound.
    expect(zoomFitCapability('document:524')?.getZoomLabel?.()).toBe('186%');

    for (let i = 0; i < 16; i++) expect(wheel(article, 3, { deltaMode: 1 })).toBe(false);
    expect(article.style.fontSize).toBe('11px');
    fireEvent.click(screen.getByRole('button', { name: 'Switch to source view' }));
    expect(wheel(await screen.findByTestId('text-virtual-scroller'), -100)).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Switch to reader view' }));
    const reopened = await screen.findByTestId('md-article');
    expect(reopened.style.fontSize).toBe('11px');
    // The reader attaches its wheel listener in an effect, which may not have run yet right
    // after the remount. An unhandled Ctrl+wheel changes nothing, so retry until it is handled.
    await waitFor(() => expect(wheel(reopened, -100)).toBe(false));
    expect(reopened.style.fontSize).toBe('12px');
  });

  it('text diff view truncates unbreakable long lines in both modes', async () => {
    const longLine = `${LONG_ID}${LONG_VALUE}`;
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textDiffWindow').mockImplementation(async (_docId, args) => ({
      status: 'too_large' as const,
      start: args.start ?? 0,
      total_rows: 2,
      left_lines: 2,
      right_lines: 2,
      edit_distance: 2,
      added: 1,
      removed: 1,
      unchanged: 1,
      truncated_left: true,
      truncated_right: false,
      partial_fallback: false,
      asset_id: args.close ? '' : '1',
      change_starts: [0],
      inline_spans: [],
      rows: args.close
        ? []
        : [
            {
              kind: 'change' as const,
              left_line_no: 0,
              right_line_no: 0,
              left_text: longLine,
              right_text: `${longLine}tail`,
              left_truncated: true,
              right_truncated: true,
            },
            {
              kind: 'equal' as const,
              left_line_no: 1,
              right_line_no: 1,
              left_text: LONG_WORDS,
              right_text: LONG_WORDS,
              left_truncated: false,
              right_truncated: false,
            },
          ],
    }));
    await renderWithI18n(
      <TextDiffView
        docId={506}
        leftTitle={LONG_FILE}
        rightUri={LONG_URI}
        rightTitle={LONG_FILE}
        onExit={() => {}}
      />,
    );
    expect(await screen.findByTestId('diff-too-large-banner')).toBeInTheDocument();
    expect(screen.getAllByTestId('diff-row')).toHaveLength(2);
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('diff-mode-unified-btn'));
    expect(screen.getAllByTestId('diff-row')).toHaveLength(3);
    assertNoLayoutViolations();
  });

  it.each([',', ';'])('CSV table view (%j) caps cells and pins the toolbar to the scroller width', async (delimiter) => {
    const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute('data-testid') === 'text-virtual-scroller' ? 900 : 0;
      },
    });
    try {
      mockTextDocument([['id', LONG_KEY, 'note'], ['1', LONG_VALUE, 'short'], ['2', LONG_ID, 'tail']]
        .map((row) => row.join(delimiter)), { isCsv: true });
      const multiline = `${LONG_VALUE}\r\n${LONG_ID}`;
      mockCsvWindow([['id', LONG_KEY, 'note'], ['1', LONG_VALUE, multiline], ['2',LONG_ID,'tail']], [0,1,3]);
      vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);

      await renderWithI18n(<TextViewer tab={textTab(505, 'export.csv', 'csv')} />);

      expect(await screen.findByText(/short/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Table View' }));
      expect(await screen.findByTestId('csv-table-view')).toBeInTheDocument();
      fireEvent.click(await screen.findByTestId('csv-cell-1-1'));
      expect(screen.getByTestId('csv-cell-1-1').closest('tr')).toHaveAttribute('data-bm-active', 'true');
      expect(screen.getByTestId('csv-cell-full-value')).toHaveTextContent(LONG_VALUE);
      // A long selected value must truncate inside the visible toolbar instead of widening the table.
      expect(screen.getByTestId('csv-toolbar').style.width).toBe('900px');
      assertNoLayoutViolations();
      const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      const copy = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{writeText:copy}});
      try {
        fireEvent.click(screen.getByTestId('csv-cell-1-2'));
        fireEvent.click(screen.getByTestId('csv-cell-copy-btn'));
        expect(copy).toHaveBeenCalledWith(multiline);
        assertNoLayoutViolations();
      } finally {
        if (clipboard) Object.defineProperty(navigator,'clipboard',clipboard);
        else Reflect.deleteProperty(navigator,'clipboard');
      }
    } finally {
      if (clientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', clientWidth);
    }
  });

  it('CSV table toolbar: number format, sort and statistics notices with long German labels', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'de');
    const header = { record: 0, line: 0, byte_offset: 0, cells: ['id', LONG_KEY], incomplete: false };
    const rows = [
      { record: 1, line: 1, byte_offset: 16, cells: ['1', '1,234'], incomplete: false },
      { record: 2, line: 2, byte_offset: 32, cells: ['2', LONG_VALUE], incomplete: false },
    ];
    const table = (props: Partial<Parameters<typeof CsvTableView>[0]>) => (
      <I18nextProvider i18n={i18n}>
        <CsvTableView
          records={{ header, rows }}
          totalLines={1_000_001}
          viewportWidth={420}
          sortState={{ colIndex: 1, dir: 'asc' }}
          onSortChange={() => {}}
          onSelectStatsCol={() => {}}
          numberFormat="auto"
          onNumberFormatChange={() => {}}
          skippedOversizedRecords={3}
          {...props}
        />
      </I18nextProvider>
    );
    const stats = {
      col_index: 1,
      non_empty: 1_000_000,
      unique: 100_000,
      unique_capped: true,
      is_numeric: false,
      sum: 123_456_789.25,
      avg: 123.46,
      min: -999_999,
      max: 999_999,
      number_format: 'dot_decimal' as const,
      ambiguous: 987_654,
      mixed: false,
    };

    // Sorting and summarizing in the background: both waits are shown next to the window figures.
    const { rerender } = render(table({ sortStatus: 'pending', statsStatus: 'pending' }));
    fireEvent.click(screen.getByTestId('csv-cell-2-1'));
    expect(screen.getByTestId('csv-stats-pending')).toBeInTheDocument();
    expect(screen.getByTestId('csv-sort-status-badge')).toBeInTheDocument();
    expect(screen.getByTestId('csv-number-format-notice')).toBeInTheDocument();
    assertNoLayoutViolations();

    // Everything at once: fallback collation, values the engine would not guess, capped uniques.
    rerender(
      table({
        sortStatus: 'applied',
        collation: 'fallback',
        statsStatus: 'ready',
        externalColStats: stats,
      }),
    );
    expect(screen.getByTestId('csv-sort-collation-badge')).toBeInTheDocument();
    expect(screen.getByTestId('csv-number-format-notice')).toHaveTextContent('987.654');
    assertNoLayoutViolations();

    rerender(
      table({
        sortStatus: 'budget_exceeded',
        statsStatus: 'ready',
        externalColStats: { ...stats, mixed: true, is_numeric: true },
      }),
    );
    expect(screen.getByTestId('csv-number-format-notice')).toHaveTextContent('1.234,56');
    assertNoLayoutViolations();
  });

  it('config, XML, prose and ignore-rule views with unbreakable keys, values, paths and words', async () => {
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([{id:'cfg', title:LONG_KEY, preview:LONG_ID,
      created_at:1, stale:false, needs_review:false, anchor:{kind:'text_byte_range',line_hint:2,start_byte:10,end_byte:12}}]);

    mockTextDocument([`[${LONG_KEY}]`, `${LONG_KEY} = "${LONG_VALUE}"`, `api_token = "${LONG_ID}"`]);
    const cfg = await renderWithI18n(<TextViewer tab={textTab(506, 'settings.toml', 'toml')} />);
    fireEvent.click(await screen.findByTestId('config-view-toggle-btn'));
    expect(await screen.findByTestId('config-structured-view')).toHaveTextContent(LONG_KEY);
    fireEvent.click(await screen.findByTestId('bookmark-jump-2'));
    await waitFor(() => expect(screen.getByTestId('cfg-entry-2')).toHaveAttribute('data-bm-active', 'true'));
    expect(screen.getByTestId('log-bookmarks-panel')).not.toHaveTextContent(LONG_ID);
    assertNoLayoutViolations();
    cfg.unmount();

    mockTextDocument([
      '<?xml version="1.0"?>',
      `<root ${LONG_KEY}="${LONG_VALUE}"><item id="${LONG_ID}">${LONG_VALUE}</item></root>`,
    ]);
    const xml = await renderWithI18n(<TextViewer tab={textTab(507, 'feed.xml', 'xml')} />);
    fireEvent.click(await screen.findByTestId('xml-tree-toggle-btn'));
    await waitFor(() => {
      expect(document.body.textContent).toContain(LONG_ID);
    });
    fireEvent.click(await screen.findByTestId('xml-node-item'));
    expect(screen.getByTestId('xml-node-item')).toHaveAttribute('data-bm-active', 'true');
    assertNoLayoutViolations();
    xml.unmount();

    mockTextDocument([
      'Chapter One',
      '',
      `The protocol identifier ${LONG_ID} appeared again in the ${LONG_WORDS}.`,
      '',
      `Footnote: ${LONG_URI}`,
    ]);
    const prose = await renderWithI18n(<TextViewer tab={textTab(508, 'story.txt', 'txt')} />);
    fireEvent.click(await screen.findByTestId('prose-reader-toggle-btn'));
    await waitFor(() => {
      expect(document.body.textContent).toContain('Footnote');
    });
    fireEvent.click(await screen.findByTestId('bookmark-jump-2'));
    await waitFor(() => expect(prose.container.querySelector('[data-bm-active]')).toHaveTextContent(LONG_ID));
    assertNoLayoutViolations();
    prose.unmount();

    mockTextDocument([`# ${LONG_WORDS}`, `/${LONG_ID}/`, `!${LONG_KEY}/keep.txt`, `${LONG_KEY}/`]);
    await renderWithI18n(<TextViewer tab={textTab(509, '.gitignore', 'gitignore')} />);
    expect(await screen.findByTestId('ignore-rules-view')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('bookmark-jump-2'));
    await waitFor(() => expect(screen.getByTestId('ignore-rule-row-2')).toHaveAttribute('data-bm-active', 'true'));
    fireEvent.change(screen.getByTestId('ignore-tester-input'), {
      target: { value: `${LONG_KEY}/keep.txt` },
    });
    expect(await screen.findByTestId('ignore-tester-verdict')).toBeInTheDocument();
    assertNoLayoutViolations();
  });

  it('Office spreadsheet, DOCX and PPTX with long sheet names, outline titles and slide titles', async () => {
    const officeTab: DocOpenResponse = {
      ...textTab(510, LONG_FILE.replace('.jsonl', '.xlsx'), 'xlsx'),
      viewer_kind: 'office',
    };
    const officeBase = {
      title: officeTab.metadata.title,
      format_ext: 'xlsx',
      has_complex_elements: false,
      complex_element_reasons: [] as string[],
      docx_outline: [],
      docx_page_layout: null,
      slide_count: 0,
      slides: [],
      aspect_ratio: 16 / 9,
      canvas_width: 0,
      canvas_height: 0,
    };

    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue({
      ...officeBase,
      kind: 'spreadsheet',
      sheets: [
        { index: 0, name: LONG_KEY, row_count: 2, col_count: 2, hidden: false },
        { index: 1, name: `${LONG_ID} ${LONG_WORDS}`, row_count: 2, col_count: 2, hidden: false },
      ],
    });
    vi.spyOn(engineClient, 'officeSheetRange').mockResolvedValue({
      sheet_index: 0,
      sheet_name: LONG_KEY,
      total_rows: 2,
      total_cols: 2,
      row_start: 0,
      col_start: 0,
      rows: [
        [LONG_VALUE, LONG_ID],
        ['b', 'c'],
      ],
      cell_types: [
        [1, 1],
        [1, 1],
      ],
      cell_styles: [
        [0, 0],
        [0, 0],
      ],
      styles: [],
      formulas: [],
      merges: [],
      col_widths: [120, 120],
      row_heights: [24, 24],
      freeze_rows: 0,
      freeze_cols: 0,
    });
    vi.spyOn(engineClient, 'officeCellFormula').mockResolvedValue(`=SUM(${LONG_KEY})`);
    const saveProgress = vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    const sheet = await renderWithI18n(<OfficeViewer tab={officeTab} />);
    await waitFor(() => {
      expect(screen.getByTestId('office-cell-value')).toHaveTextContent(LONG_VALUE);
    });
    expect(await screen.findByTestId('office-cell-formula')).toHaveTextContent(LONG_KEY);
    fireEvent.click(screen.getByTestId('office-cell-ref'));
    expect(screen.getByTestId('office-name-box-input')).toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.keyDown(screen.getByTestId('office-name-box-input'), { key: 'Escape' });
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await flushViewerState(officeTab.doc_id);
    expect(saveProgress.mock.lastCall?.[1]).toMatchObject({ kind: 'spreadsheet_cell', sheet: LONG_KEY, col: 1 });
    assertNoLayoutViolations();
    sheet.unmount();

    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue({
      ...officeBase,
      kind: 'docx',
      format_ext: 'docx',
      has_complex_elements: true,
      complex_element_reasons: ['charts', 'comments', 'tracked_changes'],
      sheets: [],
      docx_outline: [{ title: `${LONG_KEY} ${LONG_ID}`, level: 1, paragraph_index: 0 }],
    });
    vi.spyOn(engineClient, 'officeFetchDocxHtml').mockResolvedValue(
      `<h1 id="ov-p-0">${LONG_KEY}</h1><p id="ov-p-1">${LONG_VALUE}</p><table><tr><td>${LONG_ID}</td></tr></table>`,
    );
    const docx = await renderWithI18n(<OfficeViewer tab={{ ...officeTab, doc_id: 511 }} />);
    expect(await screen.findByTestId('docx-content-article')).toHaveTextContent(LONG_VALUE);
    expect(await screen.findByTestId('office-complex-notice')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('docx-toc-toggle-btn'));
    expect(await screen.findByTestId('docx-outline-sidebar')).toHaveTextContent(LONG_KEY);
    await flushViewerState(511);
    expect(saveProgress.mock.lastCall?.[3]).toMatchObject({ outlineOpen: true });
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(await screen.findByTestId('office-search-bar')).toBeInTheDocument();
    assertNoLayoutViolations();
    docx.unmount();

    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue({
      ...officeBase,
      kind: 'pptx',
      format_ext: 'pptx',
      sheets: [],
      slide_count: 2,
      canvas_width: 960,
      canvas_height: 540,
      slides: [
        { slide_index: 0, title: `${LONG_KEY}${LONG_ID}` },
        { slide_index: 1, title: LONG_WORDS },
      ],
    });
    vi.spyOn(engineClient, 'officeGetSlide').mockImplementation(async (_d, idx) => ({
      slide_index: idx,
      title: LONG_KEY,
      html: `<h2 class="ov-slide-title">${LONG_KEY}</h2><p>${LONG_VALUE}</p>`,
      aspect_ratio: 16 / 9,
      canvas_width: 960,
      canvas_height: 540,
      notes: `${LONG_KEY} ${LONG_VALUE}`,
    }));
    const pptx = await renderWithI18n(<OfficeViewer tab={{ ...officeTab, doc_id: 512 }} />);
    const slide = await screen.findByTestId('pptx-slide-stage');
    await waitFor(() => {
      expect(slide).toHaveTextContent(LONG_KEY);
    });
    expect(screen.getByText(`${LONG_KEY}${LONG_ID}`)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByText(LONG_WORDS)).toBeInTheDocument());
    await flushViewerState(512);
    expect(saveProgress.mock.lastCall?.[3]).toMatchObject({ slideIndex: 1 });
    fireEvent.click(screen.getByTestId('pptx-notes-btn'));
    expect(await screen.findByTestId('pptx-speaker-notes')).toHaveTextContent(LONG_VALUE);
    assertNoLayoutViolations();
    pptx.unmount();

    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue({
      ...officeBase,
      kind: 'legacy_unsupported',
      format_ext: 'doc',
      has_complex_elements: true,
      sheets: [],
    });
    await renderWithI18n(<OfficeViewer tab={{ ...officeTab, doc_id: 513 }} />);
    expect(await screen.findByTestId('office-legacy-card')).toBeInTheDocument();
    assertNoLayoutViolations();
  });

  it('EPUB TOC, image EXIF sidebar and PDF outline with long titles', async () => {
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([{id:'epub-long', title:LONG_URI,
      anchor:{kind:'epub_cfi',spine_index:0,cfi:'epubcfi(/6/2!/4/2)'}, preview:LONG_ID, stale:false, needs_review:true, created_at:1}]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue({
      title: `${LONG_KEY} ${LONG_WORDS}`,
      author: LONG_ID,
      language: 'en',
      publisher: '',
      description: '',
      unique_identifier: '',
      cover_href: null,
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      rendition_spread: 'auto',
      total_spine_bytes: 256,
      spine_count: 1,
      spine: [{ index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml', linear: true, properties: '', byte_len: 256 }],
      toc: [{ title: `${LONG_KEY}${LONG_ID}`, level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' }],
      landmarks: [],
      page_list: [],
      epub_version: '3.0',
      pub_date: '',
      rights: '',
      subjects: [],
      writing_mode_hint: null,
      direction_hint: null,
    });
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue({
      spine_index: 0,
      title: `${LONG_KEY}${LONG_ID}`,
      href: 'OEBPS/ch1.xhtml',
      html: `<h1 data-ov-block="0">Body</h1><p data-ov-block="1">${LONG_VALUE}</p><pre data-ov-block="2">${LONG_KEY}${LONG_VALUE}</pre>`,
      css: '',
      is_fixed_layout: false,
      linear: true,
      fixed_viewport: null,
      root: { html: {}, body: {} },
      prev_index: null,
      next_index: null,
    });
    const epubTab: DocOpenResponse = { ...textTab(520, `${LONG_KEY}.epub`, 'epub'), viewer_kind: 'epub' };
    const epub = await renderWithI18n(<EpubViewer tab={epubTab} />);
    expect(await screen.findByTestId('epub-current-chapter')).toHaveAttribute('title', `${LONG_KEY}${LONG_ID}`);
    expect(screen.getByTestId('epub-current-chapter')).toHaveClass('truncate');
    expect(screen.getByTestId('epub-running-header')).toHaveTextContent(LONG_KEY);
    assertNoLayoutViolations();
    fireEvent.click(await screen.findByTestId('epub-continuous-toggle'));
    expect(await screen.findByTestId('epub-continuous-frame-0')).toBeInTheDocument();
    expect(await frameScreen.findByText('Body')).toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('epub-continuous-toggle'));
    // Book content renders in its own frame (ADR-006); the guard audits frame documents too.
    expect(await frameScreen.findByText('Body')).toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('epub-toc-toggle-btn'));
    expect(await screen.findByTestId('epub-toc-sidebar')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('epub-sidebar-tab-bookmarks'));
    const bookmarkPanel = await screen.findByTestId('epub-bookmarks-panel');
    expect(await within(bookmarkPanel).findByText(LONG_URI)).toBeVisible();
    expect(within(bookmarkPanel).getByText(LONG_ID)).toBeVisible();
    assertNoLayoutViolations();
    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    expect(await screen.findByTestId('epub-properties-modal')).toBeInTheDocument();
    assertNoLayoutViolations();
    epub.unmount();

    // Footnote pop-up anchored to its reference, with an over-long note and root wrappers.
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue({
      spine_index: 0,
      title: `${LONG_KEY}${LONG_ID}`,
      href: 'OEBPS/ch1.xhtml',
      html: `<p data-ov-block="0">${LONG_WORDS}<a epub:type="noteref" href="#fn-long" id="ref-long">1</a></p><aside epub:type="footnote" id="fn-long"><p data-ov-block="1">${LONG_KEY}${LONG_VALUE}</p><pre>${LONG_KEY}${LONG_VALUE}</pre></aside>`,
      css: '',
      is_fixed_layout: false,
      linear: true,
      fixed_viewport: null,
      root: { html: { class: LONG_ID, lang: 'en' }, body: { class: LONG_KEY } },
      prev_index: null,
      next_index: null,
    });
    const notes = await renderWithI18n(
      <EpubViewer tab={{ ...textTab(522, `${LONG_KEY}-notes.epub`, 'epub'), viewer_kind: 'epub' }} />,
    );
    const noteRef = await frameScreen.findByText('1');
    vi.spyOn(screen.getByTestId('epub-viewer-root'), 'getBoundingClientRect').mockReturnValue({
      top: 0, left: 0, right: 420, bottom: 600, width: 420, height: 600, x: 0, y: 0, toJSON: () => ({}),
    });
    vi.spyOn(noteRef, 'getBoundingClientRect').mockReturnValue({
      top: 80, left: 400, right: 410, bottom: 96, width: 10, height: 16, x: 400, y: 80, toJSON: () => ({}),
    });
    fireEvent.click(noteRef);
    const notePopover = await screen.findByTestId('epub-footnote-popover');
    expect(notePopover).toHaveAttribute('data-placement', 'below');
    assertNoLayoutViolations();
    notes.unmount();

    // Right-to-left horizontal book (content direction flag) in scroll and paginated layouts.
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue({
      title: `كتاب ${LONG_KEY} ${LONG_WORDS}`,
      author: LONG_ID,
      language: 'ar',
      publisher: '',
      description: '',
      unique_identifier: '',
      cover_href: null,
      page_progression: 'rtl',
      rendition_layout: 'reflowable',
      rendition_spread: 'auto',
      total_spine_bytes: 256,
      writing_mode_hint: null,
      direction_hint: 'rtl',
      spine_count: 1,
      spine: [{ index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml', linear: true, properties: '', byte_len: 256 }],
      toc: [{ title: `الفصل ${LONG_KEY}${LONG_ID}`, level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' }],
      landmarks: [],
      page_list: [],
      epub_version: '3.0',
      pub_date: '',
      rights: '',
      subjects: [],
    });
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue({
      spine_index: 0,
      title: `الفصل ${LONG_KEY}${LONG_ID}`,
      href: 'OEBPS/ch1.xhtml',
      html: `<h1 data-ov-block="0">عنوان طويل ${LONG_KEY}</h1><p data-ov-block="1">نص عربي ${LONG_VALUE}</p><pre data-ov-block="2">${LONG_KEY}${LONG_VALUE}</pre><p dir="ltr" data-ov-block="3">${LONG_WORDS}</p>`,
      css: '',
      is_fixed_layout: false,
      linear: true,
      fixed_viewport: null,
      root: { html: {}, body: {} },
      prev_index: null,
      next_index: null,
    });
    const rtl = await renderWithI18n(
      <EpubViewer tab={{ ...textTab(521, `${LONG_KEY}-rtl.epub`, 'epub'), viewer_kind: 'epub' }} />,
    );
    expect(await frameScreen.findByText(/عنوان طويل/)).toBeInTheDocument();
    expect(frameScreen.getByTestId('epub-chapter-article')).toHaveAttribute('data-ov-dir', 'rtl');
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('epub-typography-btn'));
    fireEvent.click(screen.getByText('Single Page'));
    expect(await frameScreen.findByTestId('epub-paginated-track')).toBeInTheDocument();
    await flushViewerState(521);
    expect(vi.mocked(engineClient.docSaveReadingState).mock.lastCall?.[3]).toMatchObject({ layout: 'single' });
    expect(frameScreen.getByTestId('epub-chapter-article')).toHaveAttribute('data-ov-dir', 'rtl');
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('epub-toc-toggle-btn'));
    expect(await screen.findByTestId('epub-toc-sidebar')).toBeInTheDocument();
    assertNoLayoutViolations();
    rtl.unmount();

    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 1600,
      height: 1200,
      format: 'JPEG',
      color_space: 'Rgb8',
      color_profile: `Display_P3_${LONG_ID}`,
      bit_depth: 10,
      has_alpha: true,
      file_size: 102400,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 1600,
      preview_height: 1200,
      exif: {
        orientation: 1,
        camera_make: LONG_KEY,
        camera_model: LONG_ID,
        lens_model: `Lens_${LONG_KEY}`,
        date_time: '2026:12:01 12:00:00',
        exposure_time: '1/125 s',
        f_number: 'f/2.8',
        iso: '200',
        focal_length: '35 mm',
        gps_coords: '31.23042, 121.47370',
      },
    });
    const imageTab: DocOpenResponse = {
      ...textTab(521, `${LONG_ID}.png`, 'png'),
      uri: 'file:///D:/images/a.png',
      viewer_kind: 'image',
    };
    // An album far larger than the window a viewer holds, in a folder too large to scan whole
    // and ordered without the rules of a language: the counter, both notices and the "more
    // images" ends of the filmstrip are all on screen, with over-long names.
    const album = Array.from({ length: 1200 }, (_, i) => ({
      uri: i === 600 ? imageTab.uri : `file:///D:/images/${LONG_KEY}_${i}.png`,
      display_name: `${String(i).padStart(5, '0')}_${i % 2 === 0 ? LONG_ID : LONG_KEY}.png`,
      size_bytes: 1024,
      modified_at: 10,
    }));
    mockImageSiblings(album, imageTab.uri, { scanTruncated: true, collation: 'fallback' });
    vi.spyOn(engineClient, 'imagePrefetch').mockResolvedValue();
    const previewImage = new Image();
    Object.defineProperties(previewImage, { naturalWidth: { value: 800 }, naturalHeight: { value: 600 } });
    imageDirectoryCache.storePredecodedViewEntry(
      imageDirectoryCache.thumbCacheKey(imageTab.uri, 1024, 10), 'blob:layout-preview', 1024, previewImage,
    );
    const image = await renderWithI18n(<ImageViewer tab={imageTab} onNavigateUri={() => {}} />);
    expect(await screen.findByText(/1600 × 1200 · JPEG/)).toBeInTheDocument();
    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('601 / 1,200');
    expect(screen.getByTestId('image-siblings-truncated')).toBeInTheDocument();
    expect(screen.getByTestId('image-sort-collation-badge')).toBeInTheDocument();
    // The info inspector, filmstrip, and context menu stay within layout bounds under over-long data.
    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    expect(await screen.findByTestId('image-exif-sidebar')).toHaveTextContent(LONG_ID);
    fireEvent.click(screen.getByTestId('image-filmstrip-toggle'));
    expect(await screen.findByTestId('image-filmstrip')).toBeInTheDocument();
    expect(screen.getByTestId('image-filmstrip-more-before')).toHaveTextContent('+400');
    expect(screen.getByTestId('image-filmstrip-more-after')).toHaveTextContent('+399');
    fireEvent.contextMenu(screen.getByTestId('image-stage'), { clientX: 180, clientY: 160 });
    expect(await screen.findByTestId('image-context-menu')).toBeInTheDocument();
    assertNoLayoutViolations();
    expect(screen.getByTestId('image-transform-layer').querySelector('img')).toHaveAttribute('src', 'blob:layout-preview');
    const original = screen.getByTestId('image-original');
    Object.defineProperties(original, { naturalWidth: { value: 1600 }, naturalHeight: { value: 1200 } });
    fireEvent.load(original);
    await waitFor(() => expect(original).not.toHaveClass('invisible'));
    expect(screen.getByTestId('image-transform-layer').querySelectorAll('img')).toHaveLength(1);
    fireEvent.wheel(screen.getByTestId('image-stage'), { deltaY: -120, ctrlKey: true });
    await flushViewerState(imageTab.doc_id);
    expect(vi.mocked(engineClient.docSaveReadingState).mock.lastCall?.[3]).toMatchObject({ fitKind: 'custom' });
    assertNoLayoutViolations();
    image.unmount();
    imageDirectoryCache.clearImageDirectoryCache();

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue({
      plugin_installed: true,
      password_required: false,
      page_count: 2,
      title: `${LONG_ID}.pdf`,
      pages: [
        { page_index: 0, width_pt: 595, height_pt: 842, label: LONG_ID },
        { page_index: 1, width_pt: 595, height_pt: 842, label: '2' },
      ],
      outline: [
        { title: `${LONG_KEY}${LONG_ID}`, level: 1, page_index: 0, target_y: null },
        { title: LONG_WORDS, level: 2, page_index: 1, target_y: null },
      ],
      metadata: {
        title: LONG_KEY,
        author: LONG_ID,
        subject: null,
        keywords: null,
        creator: null,
        producer: null,
        creation_date: null,
        mod_date: null,
        pdf_version: '1.7',
        permissions: 0,
        encrypted: false,
      },
      attachments: [],
    });
    const pdfTab: DocOpenResponse = { ...textTab(522, `${LONG_ID}.pdf`, 'pdf'), viewer_kind: 'pdf' };
    await renderWithI18n(<PdfViewer tab={pdfTab} />);
    const tocToggle = await screen.findByTestId('pdf-toc-toggle-btn');
    fireEvent.click(screen.getByTestId('pdf-overview-btn'));
    expect(await screen.findByTestId('pdf-overview-page-0')).toHaveTextContent(LONG_ID);
    assertNoLayoutViolations();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('pdf-overview')).toBeNull();
    expect(screen.queryByTestId('pdf-sidebar')).toBeNull();
    fireEvent.click(tocToggle);
    expect(await screen.findByTestId('pdf-outline-item-0')).toHaveTextContent(LONG_KEY);
    const pdfZoom = zoomFitCapability(`document:${pdfTab.doc_id}`)!;
    act(() => { for (let n = 0; n < 16; n++) pdfZoom.zoomIn?.(); });
    expect(pdfZoom.getZoomLabel?.()).toBe('600%');
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('pdf-outline-item-1'));
    expect(await screen.findByTestId('pdf-nav-pill')).toBeInTheDocument();
    await flushViewerState(pdfTab.doc_id);
    expect(vi.mocked(engineClient.docSaveReadingState).mock.lastCall?.[1])
      .toMatchObject({ kind: 'pdf_page_rect', page_index: 1 });
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(await screen.findByTestId('pdf-search-bar')).toBeInTheDocument();
    assertNoLayoutViolations();
  });

  it('GB long-line reveal keeps the full CJK context in bounds and cancels on encoding change or unmount', async () => {
    const prefix = '中文𠮷'.repeat(1536) + LONG_ID;
    const marker = '关键错误';
    const slice = { line_number: 0, byte_offset: 65535, text: prefix + marker + LONG_VALUE,
      highlight_range: [prefix.length, prefix.length + marker.length] as [number, number],
      total_line_bytes: 180000, truncated: true, clipped_start: true };
    mockTextDocument([{ text: LONG_KEY, truncated: true, totalBytes: slice.total_line_bytes }]);
    const info = { encoding: 'GBK', detected_encoding: 'GBK', supported_encodings: ['GBK', 'GB18030'],
      is_markdown: false, is_csv: false, file_size: slice.total_line_bytes, total_lines: 1, indexing_complete: true };
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue(info);
    vi.spyOn(engineClient, 'textSetEncoding').mockImplementation(async (_docId, encoding) => ({ ...info, encoding }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    let emit!: (event: EngineEventPayload) => void;
    vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async cb => { emit = cb; return () => {}; });
    vi.spyOn(engineClient, 'textSearch').mockImplementation(async (_d, _q, _cs, requestId) => {
      emit({event: 'search_hit_batch', doc_id: 541, request_id: requestId, anchors: [
        {kind: 'text_byte_range', line_hint: 0, start_byte: 73729, end_byte: 73737},
      ]});
    });
    let late!: (result: typeof slice) => void;
    const reveal = vi.spyOn(engineClient, 'textReadFullLine').mockResolvedValue(slice)
      .mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
    const view = await renderWithI18n(<TextViewer tab={textTab(541, LONG_FILE, 'txt')} />);
    await screen.findByTestId('log-line-0');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const input = await screen.findByPlaceholderText('Find in document...');
    fireEvent.change(input, { target: { value: marker } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(reveal).toHaveBeenCalledTimes(1));
    const select = screen.getByTestId('status-encoding-select');
    fireEvent.change(select, { target: { value: 'GB18030' } });
    await waitFor(() => expect(engineClient.requestCancel).toHaveBeenCalledWith(reveal.mock.calls[0][3]?.requestId));
    await act(async () => { late({ ...slice, text: 'STALE_ENCODING_REVEAL' }); });
    const row = screen.getByTestId('log-line-0');
    await waitFor(() => expect(row).toHaveTextContent(prefix));
    expect(row.querySelector('[data-active-hit="true"]')?.textContent).toBe(marker);
    expect(row).not.toHaveTextContent('STALE_ENCODING_REVEAL');
    assertNoLayoutViolations();
    reveal.mockImplementationOnce(() => new Promise(() => {}));
    fireEvent.change(select, { target: { value: 'GBK' } });
    await waitFor(() => expect(reveal).toHaveBeenCalledTimes(3));
    view.unmount();
    expect(engineClient.requestCancel).toHaveBeenCalledWith(reveal.mock.calls[2][3]?.requestId);
  });

  it('source view chrome: code outline, find results drawer and long-selection highlight / filter chips', async () => {
    const lines = [
      `export function ${LONG_KEY}(input: string) {`,
      `  return "${LONG_VALUE}_segment";`,
      '}',
      `export class ${LONG_KEY}Controller {}`,
    ];
    const slice = (n: number) => ({
      line_number: n,
      byte_offset: n * 1000,
      text: lines[n] ?? '',
      truncated: false,
      total_line_bytes: (lines[n] ?? '').length,
    });
    mockTextDocument(lines);
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    let emit: ((evt: EngineEventPayload) => void) | undefined;
    vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async (cb) => {
      emit = cb as typeof emit;
      return () => {};
    });
    vi.spyOn(engineClient, 'textSearch').mockImplementation(async (_d, _q, _cs, reqId) => {
      emit?.({
        event: 'search_hit_batch',
        request_id: reqId,
        doc_id: 540,
        anchors: [
          { kind: 'text_byte_range', start_byte: 0, end_byte: 7, line_hint: 0 },
          { kind: 'text_byte_range', start_byte: 1000, end_byte: 1007, line_hint: 1 },
        ],
      });
    });
    vi.spyOn(engineClient, 'textReadLines').mockImplementation(async (_d, nums) => nums.map(slice));
    vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 2,
      scanned_lines: lines.length,
      level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: lines.length },
      truncated: true,
      attached_stack_lines: 0, scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 2,
      total_lines: lines.length,
      lines: [slice(0), slice(3)],
    });

    await renderWithI18n(<TextViewer tab={textTab(540, 'service.ts', 'ts')} />);
    const row = await screen.findByTestId('log-line-0');

    fireEvent.click(screen.getByTestId('code-outline-toggle-btn'));
    expect(await screen.findByTestId('code-outline-panel')).toHaveTextContent(LONG_KEY);
    assertNoLayoutViolations();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = await screen.findByPlaceholderText('Find in document...');
    fireEvent.change(searchInput, { target: { value: 'segment' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('search-results-count-trigger')).toHaveTextContent('2');
    });
    fireEvent.click(screen.getByTestId('search-results-drawer-toggle'));
    const drawer = await screen.findByTestId('search-results-drawer');
    await waitFor(() => {
      expect(drawer).toHaveTextContent(LONG_VALUE);
    });
    assertNoLayoutViolations();

    vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => LONG_KEY } as Selection);
    fireEvent.contextMenu(row);
    expect(screen.getByTestId('ctx-copy-selection')).toHaveFocus();
    expect(screen.queryByTestId('ctx-inspect-line')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ctx-filter')).not.toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    fireEvent.click(screen.getByTestId('log-mode-toggle-btn'));
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.contextMenu(row, { clientX: 100, clientY: 100 });
    fireEvent.click(
      within(await screen.findByTestId('log-context-menu')).getByTestId('ctx-highlight-selection'),
    );
    expect(await screen.findByTestId('highlight-chip-0')).toHaveTextContent(LONG_KEY);
    assertNoLayoutViolations();

    fireEvent.contextMenu(screen.getByTestId('log-line-0'), { clientX: 100, clientY: 100 });
    fireEvent.click(await screen.findByTestId('ctx-filter'));
    fireEvent.click(
      within(await screen.findByTestId('log-context-menu')).getByTestId('ctx-filter-include'),
    );
    await waitFor(() => {
      expect(screen.getByTestId('filter-chips-bar')).toHaveTextContent(LONG_KEY);
      expect(screen.getByTestId('filter-truncated-badge')).toBeVisible();
    });
    assertNoLayoutViolations();
  });

  it('PDF properties modal with long unbreakable metadata', async () => {
    await renderWithI18n(
      <PdfPropertiesModal
        open
        info={{
          plugin_installed: true,
          password_required: false,
          page_count: 2,
          title: `${LONG_ID}.pdf`,
          pages: [{ page_index: 0, width_pt: 595, height_pt: 842, label: '1' }],
          outline: [],
          metadata: {
            title: `${LONG_KEY}${LONG_ID}`,
            author: LONG_VALUE,
            subject: LONG_URI,
            keywords: LONG_WORDS,
            creator: LONG_ID,
            producer: LONG_KEY,
            creation_date: null,
            mod_date: null,
            pdf_version: '1.7',
            permissions: 0,
            encrypted: false,
          },
          attachments: [],
        }}
        currentPageMetric={{ page_index: 0, width_pt: 595, height_pt: 842, label: '1' }}
        fileSizeBytes={123456}
        signatures={{
          signatures: [
            {
              index: 0,
              signer_name: LONG_VALUE,
              signing_time: "D:20261220120000+08'00'",
              reason: LONG_KEY,
              location: LONG_URI,
              contact_info: LONG_ID,
              sub_filter: 'adbe.pkcs7.detached',
              byte_range: [0, 1000, 9194, 2000],
              contents_len: 4096,
              covers_file_end: false,
              has_appearance: true,
              field_name: LONG_KEY,
            },
          ],
          sig_flags: 3,
          scan_truncated: true,
        }}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByTestId('pdf-properties-modal')).toHaveTextContent(LONG_VALUE);
    assertNoLayoutViolations();
  });

  it('a failed directory chunk stays in its pane; retry preserves the other pane', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'de');
    const load = vi.fn(async () => () => <div className="min-w-0 break-all">{LONG_URI}</div>);
    load.mockRejectedValueOnce(new Error(LONG_URI));
    const Pane = deferPanel(load);
    render(
      <I18nextProvider i18n={i18n}>
        <div className="flex min-w-0">
          <input defaultValue={LONG_FILE} className="min-w-0" />
          <Pane />
        </div>
      </I18nextProvider>,
    );
    const sibling = screen.getByDisplayValue(LONG_FILE);
    const retry = await screen.findByRole('button', { name: i18n.t('explorer.retry') });
    expect(screen.queryByText(LONG_URI)).toBeNull();
    assertNoLayoutViolations();
    fireEvent.click(retry);
    await screen.findByText(LONG_URI);
    expect(screen.getByDisplayValue(LONG_FILE)).toBe(sibling);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('an unopened dialog stays unloaded and Escape cancels a pending open without losing the chunk', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const Content = ({ open }: { open: boolean; onClose: () => void }) =>
      open ? <div role="dialog" className="break-all">{LONG_FILE}</div> : null;
    let finish!: (value: typeof Content) => void;
    const load = vi.fn(() => new Promise<typeof Content>(resolve => { finish = resolve; }));
    const Dialog = deferDialog(load);
    const close = vi.fn();
    const view = (open: boolean) => (
      <I18nextProvider i18n={i18n}><Dialog open={open} onClose={close} /></I18nextProvider>
    );
    const { rerender } = render(view(false));
    expect(load).not.toHaveBeenCalled();
    rerender(view(true));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(close).toHaveBeenCalledOnce();
    rerender(view(false));
    await act(async () => finish(Content));
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(view(true));
    expect(await screen.findByRole('dialog')).toHaveTextContent(LONG_FILE);
    expect(load).toHaveBeenCalledOnce();
  });

  it('settings modal keeps navigation outside the scrolling category with long German content', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'de');
    render(
      <I18nextProvider i18n={i18n}>
        <SettingsModal
          open
          onClose={() => {}}
          entitlement={{ tier: 'pro', offline_grace_active: true }}
          adPrivacyConsent
          onToggleAdPrivacy={async () => {}}
          onApplyToken={async () => {}}
          onClearToken={async () => {}}
          snapshotHotkey={{
            shortcut: 'Ctrl+Shift+A',
            enabled: true,
            registered: false,
            conflict: true,
            supported: true,
          }}
          onChangeSnapshotHotkey={async () => {}}
          allowOfflineToken
          closeToTray
          onToggleCloseToTray={async () => {}}
          recordRecentFiles
          onToggleRecordRecentFiles={async () => {}}
          restoreSession={false}
          onToggleRestoreSession={async () => {}}
          onClearRecentFiles={async () => {}}
          defaultFitMode="auto"
          tocSide="left"
          onChangeTocSide={async () => {}}
          onChangeDefaultFitMode={async () => {}}
        />
      </I18nextProvider>,
    );

    const modal = await screen.findByTestId('settings-modal');
    expect(within(modal).getByTestId('default-fit-section')).toBeInTheDocument();
    expect(within(modal).queryByTestId('about-section')).toBeNull();
    fireEvent.click(within(modal).getByTestId('settings-category-desktop'));
    const traySection = within(modal).getByTestId('close-to-tray-section');
    expect(traySection).toHaveTextContent('Beim Schließen des Fensters im Infobereich weiterlaufen');
    expect(traySection).toHaveTextContent('„Beenden“');
    assertNoLayoutViolations();
    fireEvent.click(within(modal).getByTestId('settings-category-shortcuts'));
    expect(within(modal).queryByTestId('close-to-tray-section')).toBeNull();
    expect(within(modal).getByTestId('snapshot-hotkey-status')).toHaveTextContent(
      'Ctrl+Shift+A wird bereits von einer anderen App verwendet',
    );
    assertNoLayoutViolations();
    fireEvent.click(within(modal).getByTestId('settings-category-subscription'));
    fireEvent.change(within(modal).getByRole('textbox'), { target: { value: LONG_VALUE } });
    assertNoLayoutViolations();
    fireEvent.change(within(modal).getByTestId('settings-category-select'), { target: { value: 'about' } });
    expect(within(modal).getByTestId('about-section')).toBeInTheDocument();
    expect(within(modal).getByTestId('settings-category-about')).toHaveAttribute('aria-current', 'page');
    expect(modal).toHaveClass('max-h-full', 'overflow-hidden');
    const content = within(modal).getByTestId('settings-content');
    expect(content).toHaveClass('overflow-y-auto');
    expect(content).not.toContainElement(within(modal).getByRole('navigation'));
    assertNoLayoutViolations();
    fireEvent.click(within(modal).getByTestId('settings-category-subscription'));
    expect(within(modal).getByRole('textbox')).toHaveValue(LONG_VALUE);
  });

  it('snapshot capture UI: magnifier, size label and toolbar with German labels', async () => {
    const frame: SnapshotFrame = {
      width: 1400,
      height: 600,
      rgba: new Uint8ClampedArray(1400 * 600 * 4),
      origin: { x: 0, y: 0 },
      monitors: [
        { rect: { left: 0, top: 0, right: 600, bottom: 400 }, scale: 1.5, primary: true },
        { rect: { left: 600, top: 0, right: 1400, bottom: 600 }, scale: 1, primary: false },
      ],
      windows: [{ rect: { left: 700, top: 100, right: 1100, bottom: 420 }, children: [] }],
      cursor: { x: 710, y: 110 },
    };
    const i18n = await initI18nWithManifest(undefined, undefined, 'de');
    render(
      <I18nextProvider i18n={i18n}>
        <SnapshotStudio frame={frame} onClose={() => {}} onCopied={() => {}} onSaved={() => {}} />
      </I18nextProvider>,
    );
    const dispatch = async (type: string, target: EventTarget, x: number, y: number) => {
      await act(async () => {
        target.dispatchEvent(
          new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y }),
        );
      });
    };

    // Aiming: both magnifier hints and size label; mode bar and shortcut panel are absent.
    expect(screen.queryByTestId('snapshot-mode-bar')).toBeNull();
    expect(screen.queryByTestId('snapshot-shortcut-panel')).toBeNull();
    expect(screen.getByTestId('snapshot-magnifier')).toHaveTextContent('C kopiert die Farbe');
    expect(screen.getByTestId('snapshot-magnifier')).toHaveTextContent('SHIFT für RGB/HEX');
    expect(screen.getByTestId('snapshot-size-label')).toHaveTextContent('400×320');
    assertNoLayoutViolations();

    // The same widgets on the 150 % monitor.
    await dispatch('pointermove', window, 100, 20);
    expect(screen.getByTestId('snapshot-magnifier')).toHaveAttribute('data-scale', '1.5');
    assertNoLayoutViolations();

    // Selected: the editable label and the toolbar.
    const overlay = screen.getByTestId('snapshot-studio-overlay');
    await dispatch('pointerdown', overlay, 720, 150);
    await dispatch('pointermove', window, 1300, 500);
    await dispatch('pointerup', window, 1300, 500);
    expect(screen.getByLabelText('Breite')).toHaveValue('581');
    expect(screen.getByRole('toolbar', { name: 'Screenshot-Werkzeugleiste' })).toBeInTheDocument();
    assertNoLayoutViolations();

    // The longest tooltip of the toolbar.
    const pin = screen.getByRole('button', { name: 'An den Bildschirm anheften' });
    fireEvent.pointerOver(pin);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('An den Bildschirm anheften (Ctrl+T)');
    assertNoLayoutViolations();
    fireEvent.pointerOut(pin);

    // A drawing tool: its settings bar with an open list.
    fireEvent.click(screen.getByRole('button', { name: 'Pfeil' }));
    expect(screen.getByRole('group', { name: 'Werkzeugeinstellungen' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Pfeilstil' }));
    expect(screen.getByRole('option', { name: 'Wellenlinie' })).toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.click(screen.getByRole('option', { name: 'Breiter Pfeil' }));

    // Text: the size list, and a box holding one long word that cannot be broken.
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    fireEvent.click(screen.getByRole('button', { name: 'Schriftgröße' }));
    expect(screen.getAllByRole('option')).toHaveLength(8);
    fireEvent.click(screen.getByRole('option', { name: '72' }));
    fireEvent.click(screen.getByRole('button', { name: 'Text mit Füllung' }));
    const selBox = screen.getByTestId('snapshot-selection-box');
    await dispatch('pointerdown', selBox, 800, 300);
    await dispatch('pointerup', window, 800, 300);
    const longWord = 'Donaudampfschifffahrtsgesellschaftskapitänsmützenabzeichen'.repeat(4);
    fireEvent.change(screen.getByRole('textbox', { name: 'Text' }), { target: { value: longWord } });
    assertNoLayoutViolations();
    // Written: the text stands on the capture, drawn rather than laid out.
    await dispatch('pointerdown', selBox, 760, 460);
    await dispatch('pointerup', window, 760, 460);
    expect(screen.getByTestId('snapshot-element-text')).toHaveTextContent(longWord);
    assertNoLayoutViolations();
    vi.spyOn(engineClient,'startScroll').mockResolvedValue({state:'paused',manual:false,width:581,height:0,revision:0});
    vi.spyOn(engineClient,'scrollNotice').mockResolvedValue();
    fireEvent.click(screen.getByTestId('snapshot-action-scroll'));
    expect(screen.getByTestId('scroll-toolbar')).toHaveTextContent('Scrollen starten');
    fireEvent.click(screen.getByText('Scrollen starten'));
    expect(await screen.findByRole('status')).toHaveTextContent('Zum automatischen Scrollen den Mauszeiger in den ausgewählten Bereich bewegen');
    assertNoLayoutViolations();
  });

  it('snapshot effect tools: pixelation, highlight and watermark bars and the menu with German labels', async () => {
    const frame: SnapshotFrame = {
      width: 1400,
      height: 600,
      rgba: new Uint8ClampedArray(1400 * 600 * 4),
      origin: { x: 0, y: 0 },
      monitors: [
        { rect: { left: 0, top: 0, right: 600, bottom: 400 }, scale: 1.5, primary: true },
        { rect: { left: 600, top: 0, right: 1400, bottom: 600 }, scale: 1, primary: false },
      ],
      windows: [],
      cursor: { x: 710, y: 110 },
    };
    const i18n = await initI18nWithManifest(undefined, undefined, 'de');
    render(
      <I18nextProvider i18n={i18n}>
        <SnapshotStudio frame={frame} onClose={() => {}} onCopied={() => {}} onSaved={() => {}} />
      </I18nextProvider>,
    );
    const dispatch = async (type: string, target: EventTarget, x: number, y: number) => {
      await act(async () => {
        target.dispatchEvent(
          new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y }),
        );
      });
    };
    const overlay = await screen.findByTestId('snapshot-studio-overlay');
    await dispatch('pointerdown', overlay, 720, 100);
    await dispatch('pointermove', window, 1300, 400);
    await dispatch('pointerup', window, 1300, 400);
    const bar = () => screen.getByRole('group', { name: 'Werkzeugeinstellungen' });
    /** Where a slider starts in its bar: the left edge of its track. */
    const sliderLeft = (name: string) =>
      Number.parseFloat(screen.getByRole('slider', { name }).parentElement?.style.left ?? '');

    // Pixelation: the block size and the two ways to apply it.
    fireEvent.click(screen.getByRole('button', { name: 'Mosaik' }));
    expect(screen.getByRole('slider', { name: 'Blockgröße' })).toBeInTheDocument();
    const modes = screen.getByRole('group', { name: 'Mosaik-Modus' });
    expect(within(modes).getByRole('button', { name: 'Verwischen' })).toBeInTheDocument();
    expect(within(modes).getByRole('button', { name: 'Bereich aufziehen' })).toBeInTheDocument();
    expect(bar().style.width).toBe('242px');
    assertNoLayoutViolations();

    // Highlight: "Deckkraft" is longer than the word the bar was measured with. The slider
    // moves right by the difference and the bar grows, instead of the word running into it.
    fireEvent.click(screen.getByRole('button', { name: 'Hervorheben' }));
    const shapes = screen.getByRole('group', { name: 'Form der Hervorhebung' });
    expect(within(shapes).getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual([
      'Rechteck',
      'Ellipse',
    ]);
    expect(bar()).toHaveTextContent('Deckkraft');
    expect(sliderLeft('Deckkraft')).toBe(196);
    expect(bar().style.width).toBe('282px');
    assertNoLayoutViolations();

    // Watermark: the field with the widest sixteen characters there are, its clear button,
    // the slider behind the longer word, the colors behind the slider.
    fireEvent.click(screen.getByRole('button', { name: 'Wasserzeichen' }));
    const field = screen.getByRole('textbox', { name: 'Text des Wasserzeichens' });
    fireEvent.change(field, { target: { value: 'W'.repeat(40) } });
    expect(field).toHaveValue('W'.repeat(16));
    expect(screen.getByRole('button', { name: 'Leeren' })).toBeInTheDocument();
    expect(screen.getByTestId('snapshot-element-watermark')).toHaveTextContent('W'.repeat(16));
    expect(sliderLeft('Deckkraft')).toBe(328);
    expect(screen.getByTestId('snapshot-color-0').style.left).toBe('420px');
    expect(bar().style.width).toBe('680px');
    assertNoLayoutViolations();

    // The menu: as wide as its longest entry needs, and still on the monitor at its edge.
    const selBox = screen.getByTestId('snapshot-selection-box');
    fireEvent.contextMenu(selBox, { clientX: 1295, clientY: 200 });
    const menu = screen.getByRole('menu', { name: 'Screenshot-Menü' });
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Kopieren',
      'Speichern unter...',
      'An den Bildschirm anheften',
      'An Canvas senden',
      'Beenden',
    ]);
    expect((menu.parentElement as HTMLElement).style.width).toBe('265px');
    expect(screen.getByTestId('snapshot-context-menu').style.left).toBe('1135px');
    assertNoLayoutViolations();
  });

  it('app shell: long active file name, percent-encoded error URI and unavailable-viewer card', async () => {
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    const tab: DocOpenResponse = {
      ...textTab(530, LONG_FILE, 'jsonl'),
      uri: LONG_URI,
      viewer_kind: 'layout-guard-unregistered',
    };
    const siblings = [531, 532, 533, 534, 535].map((id) => ({
      ...tab,
      uri: `file:///D:/${'技术文档'.repeat(18)}-${id}/src/docs/${id === 534 ? '' : `${id}-`}${LONG_FILE}`,
      doc_id: id,
      file_id: `layout-${id}`,
      metadata: { ...tab.metadata, title: id === 534 ? LONG_FILE : `${id}-${LONG_FILE}` },
    }));
    useAppStore.setState({
      tabs: [tab, ...siblings],
      activeDocId: tab.doc_id,
      lastError: { id: 1, code: 'INVALID_RESOURCE_URI', params: { uri: LONG_URI }, recoverable: true },
      shellErrors: [
        { id: 1, code: 'INVALID_RESOURCE_URI', params: { uri: LONG_URI }, recoverable: true },
      ],
    });

    await renderWithI18n(<App />);

    expect(await screen.findByTestId('titlebar-filename')).toHaveTextContent(LONG_FILE);
    // File name keeps priority over the directory: both may truncate, but the directory carries
    // the large shrink factor so it collapses first (verified in a real Chromium layout).
    expect(screen.getByTestId('titlebar-filename')).toHaveClass('min-w-0', 'truncate');
    expect(screen.getByTestId('titlebar-filename')).not.toHaveClass('shrink-0');
    expect(screen.getByTestId('titlebar-filepath')).toHaveClass('min-w-0', 'shrink-[999]', 'truncate');
    expect(screen.getByTestId('titlebar-filename').nextElementSibling).toBe(screen.getByTestId('shell-locate-btn'));
    expect(screen.getByTestId('shell-navigation')).toContainElement(screen.getByTestId('shell-open-file-btn'));
    expect(screen.getByTestId('open-tabs-container')).toContainElement(screen.getByTestId('shell-split-toggle-btn'));
    expect(screen.getByTestId('tab-bar')).not.toContainElement(screen.getByTestId('shell-split-toggle-btn'));
    // The error shows only the leaf name, never the percent-encoded directory path.
    expect(screen.getByRole('alert')).toHaveTextContent('rollout-2026');
    expect(screen.getByRole('alert')).not.toHaveTextContent('%E6%8A%80');
    expect(screen.getByTestId('viewer-unavailable-card')).toHaveTextContent(LONG_FILE);
    expect(screen.getByTestId('open-tab-535')).toHaveTextContent(LONG_FILE);
    expect(screen.getByTestId('open-tab-535').querySelector('.ov-tab-suffix')).toBeInTheDocument();
    assertNoLayoutViolations();

    const tabBar = screen.getByTestId('tab-bar');
    Object.defineProperties(tabBar, { clientWidth: { value: 800 }, scrollWidth: { value: 960 } });
    fireEvent.scroll(tabBar);
    const right = screen.getByTestId('tab-scroll-right-btn');
    const left = screen.getByTestId('tab-scroll-left-btn');
    expect(tabBar).not.toContainElement(left);
    expect(tabBar).not.toContainElement(right);
    fireEvent.click(right);
    await waitFor(() => expect(right).toBeDisabled());
    expect(left).toBeEnabled();
    assertNoLayoutViolations();
    fireEvent.click(left);
    await waitFor(() => expect(tabBar.scrollLeft).toBe(0));

    // Dragging a long-filename tab past threshold shows drop indicator without layout violations
    const tab530 = screen.getByTestId('open-tab-530');
    const tab531 = screen.getByTestId('open-tab-531');
    const tab532 = screen.getByTestId('open-tab-532');
    const makeRect = (left: number, right: number): DOMRect => ({
      left,
      right,
      top: 0,
      bottom: 36,
      width: right - left,
      height: 36,
      x: left,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(tabBar, 'getBoundingClientRect').mockReturnValue(makeRect(0, 800));
    [530, 531, 532, 533, 534, 535].forEach((id, idx) => {
      vi.spyOn(screen.getByTestId(`open-tab-${id}`), 'getBoundingClientRect').mockReturnValue(
        makeRect(idx * 160, (idx + 1) * 160),
      );
    });
    expect(tab531).toBeInTheDocument();
    expect(tab532).toBeInTheDocument();
    fireEvent(
      tab530,
      new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 40, clientY: 16 }),
    );
    fireEvent(
      window,
      new MouseEvent('pointermove', { bubbles: true, cancelable: true, button: 0, clientX: 400, clientY: 16 }),
    );
    expect(screen.getByTestId('tab-drop-indicator')).toBeInTheDocument();
    expect(tab530).toHaveAttribute('data-dragging', 'true');
    assertNoLayoutViolations();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent(
      window,
      new MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 400, clientY: 16 }),
    );

    // All-tabs switcher lists every long title + directory
    fireEvent.click(screen.getByTestId('tab-list-menu-btn'));
    expect(await screen.findByTestId('tab-overflow-popover')).toHaveTextContent(LONG_FILE);
    expect(screen.getByTestId('tab-list-item-534').querySelector('.ov-picker-directory .font-semibold')).toHaveTextContent('docs');
    const tabFilter = screen.getByTestId('tab-list-filter-input');
    fireEvent.change(tabFilter, { target: { value: `535 ${LONG_FILE}` } });
    expect(screen.getByTestId('tab-list-item-535')).toHaveAttribute('data-highlighted', 'true');
    assertNoLayoutViolations();
    fireEvent.change(tabFilter, { target: { value: '技术文档-534 rollout' } });
    expect(screen.getByTestId('tab-list-item-534').querySelector('.ov-picker-directory .font-semibold')).toHaveTextContent('技术文档-534');
    assertNoLayoutViolations();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.contextMenu(tab531);
    fireEvent.click(screen.getByTestId('ctx-toggle-pin-tab-btn'));
    expect(screen.getByTestId('open-tab-pin-531')).toBeInTheDocument();
    expect(screen.getByTestId('pinned-tab-zone').firstElementChild).toBe(screen.getByTestId('open-tab-531'));
    expect(tabBar).not.toContainElement(screen.getByTestId('open-tab-531'));
    fireEvent.keyDown(window, { key: 'Tab', ctrlKey: true });
    expect(screen.getByTestId('recent-tabs-switcher')).toBeVisible();
    assertNoLayoutViolations();
    fireEvent.keyDown(window, { key: 'Escape', ctrlKey: true });
    fireEvent.keyUp(window, { key: 'Control' });
    fireEvent.keyDown(window, { key: '/', ctrlKey: true });
    expect(await screen.findByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeInTheDocument();
    assertNoLayoutViolations();
  });

  it('home: recent files with long names stay inside the launchpad column', async () => {
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([
      {
        file_id: 'recent-long-1',
        display_name: LONG_FILE,
        local_uri: LONG_URI,
        mime_or_ext: 'jsonl',
        file_size: 31_606_618,
        last_opened_at: 1733300000,
      },
      {
        file_id: 'recent-long-2',
        display_name: `${LONG_KEY}${LONG_ID}.pdf`,
        local_uri: `${LONG_URI}.pdf`,
        mime_or_ext: 'pdf',
        file_size: null,
        last_opened_at: 1733300001,
      },
    ]);

    await renderWithI18n(<App />);

    expect(await screen.findByText(LONG_FILE)).toBeInTheDocument();
    assertNoLayoutViolations();
  });

  it('PDF pilot toolbar: long filename, 5-group menu controls, chapter breadcrumb, and open popovers stay free of overflow', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const statusSlot = document.createElement('div');
    statusSlot.className = 'flex min-w-0 items-center gap-1.5';

    const wrapper = render(
      <I18nextProvider i18n={i18n}>
        <div className="flex h-screen w-[520px] flex-col overflow-hidden">
          <header className="flex min-w-0 shrink-0 items-center gap-2 px-2 py-1">
            <div className="min-w-0 flex-1 truncate">{LONG_FILE}</div>
          </header>
          <ShellSlotsProvider statusSlot={statusSlot}>
            <PdfViewerControls
              interactionMode="select"
              onSetInteractionMode={() => {}}
              layout="continuous"
              isSpreadLayout={false}
              onSetLayout={() => {}}
              coverPage={false}
              onToggleCoverPage={() => {}}
              paperTone="original"
              onSetPaperTone={() => {}}
              trimMargins
              onToggleTrimMargins={() => {}}
              losslessRender={false}
              onToggleLosslessRender={() => {}}
              canGoBack
              canGoForward
              onGoBack={() => {}}
              onGoForward={() => {}}
              onRotateBy={() => {}}
              splitOpen
              onToggleSplit={() => {}}
              readingGuideOpen
              onToggleReadingGuide={() => {}}
              readingGuideBandPx={96}
              onCycleReadingGuideBand={() => {}}
              onOpenPresentation={() => {}}
              currentPage={3}
              pageCount={120}
              currentPageLabel="iv"
              hasDistinctLabel
              canStepPrev
              canStepNext
              onStepPage={() => {}}
              onToggleGoto={() => {}}
              onOpenOutline={() => {}}
              onResetRotation={() => {}}
              activeChapterTitle={LONG_WORDS}
              rotation={90}
            />
          </ShellSlotsProvider>
          <main className="min-h-0 flex-1" />
          <footer className="flex min-w-0 shrink-0 items-center justify-between gap-2 px-2 py-1">
            <div className="shrink-0 font-mono text-[11px]">PDF · 4.2 MB · 12 ms</div>
            <div ref={(el) => { if (el && !el.contains(statusSlot)) el.appendChild(statusSlot); }} className="min-w-0 flex-1" />
          </footer>
        </div>
      </I18nextProvider>,
    );

    expect(screen.getByTestId('pdf-chapter-breadcrumb')).toHaveTextContent('token0');
    assertNoLayoutViolations();

    fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
    expect(await screen.findByTestId('pdf-view-menu')).toBeInTheDocument();
    assertNoLayoutViolations();

    fireEvent.click(screen.getByTestId('pdf-more-tools-btn'));
    expect(await screen.findByTestId('pdf-more-tools-menu')).toBeInTheDocument();
    assertNoLayoutViolations();

    wrapper.unmount();
  });

  it('Home recent controls and Settings privacy/hotkey controls stay free of overflow', async () => {
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([
      {
        file_id: 'f-long-1',
        display_name: LONG_FILE,
        local_uri: LONG_URI,
        mime_or_ext: 'log',
        file_size: 4096,
        last_opened_at: 1733300001,
      },
    ]);
    await renderWithI18n(<App />);
    expect(await screen.findByTestId('recent-clear-btn')).toBeInTheDocument();
    expect(screen.getByTestId('recent-remove-btn')).toBeInTheDocument();
    const previousDir = document.documentElement.dir;
    try {
      document.documentElement.dir = 'rtl';
      fireEvent.click(screen.getByRole('menuitem', { name: 'File' }));
      const trigger = screen.getByTestId('file-menu-recent-btn');
      fireEvent.keyDown(trigger, { key: 'ArrowLeft' });
      const recent = screen.getByTestId('file-menu-recent-submenu');
      expect(within(recent).getByText(LONG_FILE)).toBeVisible();
      assertNoLayoutViolations();
      fireEvent.keyDown(recent, { key: 'ArrowRight' });
      expect(trigger).toHaveFocus();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('file-menu-popover')).toBeNull();
    } finally {
      document.documentElement.dir = previousDir;
    }
    assertNoLayoutViolations();
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: LONG_FILE } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by file format' }), { target: { value: 'log' } });
    expect(screen.getByTestId('recent-remove-btn')).toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.change(search, { target: { value: LONG_VALUE } });
    expect(screen.queryByTestId('recent-remove-btn')).not.toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.getByTestId('recent-remove-btn')).toBeInTheDocument();

    const i18n = await initI18nWithManifest(undefined, undefined, 'de');
    render(
      <I18nextProvider i18n={i18n}>
        <SettingsModal
          open
          onClose={() => {}}
          entitlement={{ tier: 'free', offline_grace_active: false }}
          adPrivacyConsent={false}
          onToggleAdPrivacy={async () => {}}
          onApplyToken={async () => {}}
          onClearToken={async () => {}}
          snapshotHotkey={{
            shortcut: '',
            enabled: false,
            registered: false,
            conflict: false,
            supported: true,
          }}
          onChangeSnapshotHotkey={async () => {}}
          closeToTray={false}
          onToggleCloseToTray={async () => {}}
          recordRecentFiles
          onToggleRecordRecentFiles={async () => {}}
          restoreSession
          onToggleRestoreSession={async () => {}}
          onClearRecentFiles={async () => {}}
        />
      </I18nextProvider>,
    );
    fireEvent.click(await screen.findByTestId('settings-category-privacy'));
    expect(await screen.findByTestId('history-privacy-section')).toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('settings-category-shortcuts'));
    expect(screen.getByTestId('snapshot-hotkey-enable-btn')).toBeInTheDocument();
    assertNoLayoutViolations();
  });

  it('keeps WakeErrorPlaceholder bounded with an overlong filename and error detail', async () => {
    await renderWithI18n(
      <div className="flex min-h-0 flex-1 flex-col">
        <WakeErrorPlaceholder
          fileName={LONG_FILE}
          error={{
            code: 'FILE_NOT_FOUND',
            params: { detail: LONG_VALUE, path: LONG_URI },
            recoverable: true,
          }}
          onRetry={() => {}}
          onReveal={() => {}}
          onOpenWithDefaultApp={() => {}}
          onRemove={() => {}}
        />
      </div>,
    );
    expect(screen.getByTestId('wake-error-placeholder')).toBeInTheDocument();
    assertNoLayoutViolations();
  });

  it('IMG-03 compare bar: long file names and EXIF values in German and RTL', async () => {
    const longName = `${LONG_ID}_${LONG_KEY}.jpg`;
    const pane = (docId: number, uri: string, profile: string) => ({
      docId,
      uri,
      title: longName,
      width: 6000,
      height: 4000,
      focalLength: `35 mm ${LONG_KEY}`,
      fNumber: 'f/2.8',
      exposureTime: '1/250',
      iso: '100',
      colorGamut: profile,
      hasSiblings: true,
      onStep: () => {},
    });
    useImageCompareStore.setState({
      enabled: true,
      zoomMode: 'fit',
      viewport: null,
      cursor: { x: 5999, y: 3999, originDocId: 601 },
      cullMarks: { 'file:///D:/photos/a.jpg': 'pick' },
      lockedPane: 'primary',
      panes: {
        primary: pane(601, 'file:///D:/photos/a.jpg', `sRGB ${LONG_VALUE}`),
        secondary: pane(602, 'file:///D:/photos/b.jpg', `Adobe RGB ${LONG_VALUE}`),
      },
    });
    try {
      const i18n = await initI18nWithManifest(undefined, undefined, 'de');
      render(
        <I18nextProvider i18n={i18n}>
          <div dir="rtl" className="flex w-[720px] min-w-0 flex-col overflow-hidden">
            <ImageCompareBar
              primaryTitle={longName}
              secondaryTitle={longName}
              primaryUri="file:///D:/photos/a.jpg"
              secondaryUri="file:///D:/photos/b.jpg"
            />
          </div>
        </I18nextProvider>,
      );
      expect(screen.getByTestId('image-compare-bar')).toBeInTheDocument();
      expect(screen.getByTestId('image-compare-field-primary-color')).toHaveAttribute(
        'data-diff',
        'true',
      );
      assertNoLayoutViolations();
    } finally {
      useImageCompareStore.setState({
        cursor: null,
        cullMarks: {},
        lockedPane: null,
        panes: {},
      });
    }
  });

  it('BM-B: default PDF bookmark list keeps long page labels and bookmark titles inside a narrow RTL sidebar', async () => {
    const item = { id:'long', title:LONG_URI, preview:null, stale:false, needs_review:false, created_at:0,
      anchor:{ kind:'pdf_page_rect' as const, page_index:1, x:0, y:0, w:1, h:1 } };
    const reveal = vi.fn();
    const review = { confirm:vi.fn(), clear:vi.fn() };
    await renderWithI18n(<div dir="rtl" className="flex min-h-0 min-w-0 flex-col"><BookmarkList prefix="pdf" detail={() => LONG_KEY}
      actions={{items:[item, {...item, id:'old', title:LONG_ID, needs_review:true}], available:true, add:vi.fn(), clear:vi.fn(), remove:vi.fn(), reveal, review}} /></div>);
    fireEvent.click(screen.getByText(LONG_URI));
    expect(reveal).toHaveBeenCalledWith(item);
    // ADR-022: a carried bookmark can be opened, confirmed, or cleared with its group only.
    fireEvent.click(screen.getByText(LONG_ID));
    expect(reveal).toHaveBeenLastCalledWith(expect.objectContaining({ id:'old' }));
    expect(screen.queryByTestId('bookmark-confirm-long')).toBeNull();
    fireEvent.click(screen.getByTestId('bookmark-confirm-old'));
    expect(review.confirm).toHaveBeenCalledWith('old');
    fireEvent.click(screen.getByTestId('bookmark-review-clear-btn'));
    expect(review.clear).not.toHaveBeenCalled();
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('bookmark-review-clear-btn'));
    expect(review.clear).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId('pdf-bookmark-clear-btn'));
    assertNoLayoutViolations();
  });

  it.each(['de', 'fr'])(
    'UI-01 sidebars: plain chapter outline and PDF sidebar with unbreakable titles in %s and RTL',
    async (lang) => {
      const i18n = await initI18nWithManifest(undefined, undefined, lang);
      const longTitle = `Kapitel_${LONG_KEY}`;
      render(
        <I18nextProvider i18n={i18n}>
          <div dir="rtl" className="ov-md-stage relative flex min-w-0 overflow-hidden">
            <CodeOutlinePanel
              variant="plain"
              status="ready"
              truncated
              activeLine={0}
              onJumpLine={() => {}}
              onClose={() => {}}
              items={[
                { id: 'a', lineNumber: 0, kind: 'section', name: longTitle, depth: 0 },
                { id: 'b', lineNumber: 9, kind: 'section', name: LONG_VALUE, depth: 2 },
              ]}
            />
            <PdfSidebarPanel
              docId={608}
              mode="outline"
              onModeChange={() => {}}
              pages={[]}
              outline={[
                { title: longTitle, level: 1, page_index: 0, target_y: null },
                { title: LONG_VALUE, level: 2, page_index: 1, target_y: null },
              ]}
              currentPage={0}
              rotation={0}
              bookmarks={[]}
              bookmarkAvailable onRevealBookmark={() => {}}
              searchQuery=""
              searching={false}
              searchMatches={[]}
              searchTruncated={false}
              activeMatchIdx={0}
              onJumpPage={() => {}}
              onAddCurrentBookmark={() => {}}
              onDeleteBookmark={() => {}}
              onClearBookmarks={() => {}}
              bookmarkReview={{ confirm: () => {}, clear: () => {} }}
              onSelectSearchMatch={() => {}}
            />
          </div>
        </I18nextProvider>,
      );
      expect(screen.getByTestId('code-outline-panel')).toBeInTheDocument();
      expect(screen.getByTestId('pdf-sidebar')).toBeInTheDocument();
      assertNoLayoutViolations();
    },
  );

  it.each(['de', 'fr'])(
    'UI-01 diff view: long titles and unbreakable lines in %s and RTL',
    async (lang) => {
      const longLine = `${LONG_ID}${LONG_VALUE}`;
      vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
      vi.spyOn(engineClient, 'textDiffWindow').mockImplementation(async (_docId, args) => ({
        status: 'ok' as const,
        start: args.start ?? 0,
        total_rows: 1,
        left_lines: 1,
        right_lines: 1,
        edit_distance: 1,
        added: 1,
        removed: 1,
        unchanged: 0,
        truncated_left: true,
        truncated_right: true,
        partial_fallback: false,
        asset_id: args.close ? '' : '1',
        change_starts: [0],
        inline_spans: [],
        rows: args.close
          ? []
          : [
              {
                kind: 'change' as const,
                left_line_no: 0,
                right_line_no: 0,
                left_text: longLine,
                right_text: `${longLine}tail`,
                left_truncated: true,
                right_truncated: true,
              },
            ],
      }));
      const i18n = await initI18nWithManifest(undefined, undefined, lang);
      render(
        <I18nextProvider i18n={i18n}>
          <div dir="rtl" className="flex min-w-0 flex-col overflow-hidden">
            <TextDiffView
              docId={609}
              leftTitle={LONG_FILE}
              rightUri={LONG_URI}
              rightTitle={LONG_FILE}
              onExit={() => {}}
            />
          </div>
        </I18nextProvider>,
      );
      expect(await screen.findByTestId('text-diff-toolbar')).toBeInTheDocument();
      expect(screen.getAllByTestId('diff-row')).toHaveLength(1);
      assertNoLayoutViolations();
      fireEvent.click(screen.getByTestId('diff-mode-unified-btn'));
      assertNoLayoutViolations();
    },
  );

  it('UI-01 compare bar: long file names and EXIF values in French and RTL', async () => {
    const longName = `${LONG_ID}_${LONG_KEY}.jpg`;
    const pane = (docId: number, uri: string, profile: string) => ({
      docId,
      uri,
      title: longName,
      width: 6000,
      height: 4000,
      focalLength: `35 mm ${LONG_KEY}`,
      fNumber: 'f/2.8',
      exposureTime: '1/250',
      iso: '100',
      colorGamut: profile,
      hasSiblings: true,
      onStep: () => {},
    });
    useImageCompareStore.setState({
      enabled: true,
      zoomMode: 'fit',
      viewport: null,
      cursor: { x: 5999, y: 3999, originDocId: 611 },
      cullMarks: { 'file:///D:/photos/a.jpg': 'reject' },
      lockedPane: 'secondary',
      panes: {
        primary: pane(611, 'file:///D:/photos/a.jpg', `sRGB ${LONG_VALUE}`),
        secondary: pane(612, 'file:///D:/photos/b.jpg', `Adobe RGB ${LONG_VALUE}`),
      },
    });
    try {
      const i18n = await initI18nWithManifest(undefined, undefined, 'fr');
      render(
        <I18nextProvider i18n={i18n}>
          <div dir="rtl" className="flex w-[720px] min-w-0 flex-col overflow-hidden">
            <ImageCompareBar
              primaryTitle={longName}
              secondaryTitle={longName}
              primaryUri="file:///D:/photos/a.jpg"
              secondaryUri="file:///D:/photos/b.jpg"
            />
          </div>
        </I18nextProvider>,
      );
      expect(screen.getByTestId('image-compare-bar')).toBeInTheDocument();
      assertNoLayoutViolations();
    } finally {
      useImageCompareStore.setState({
        cursor: null,
        cullMarks: {},
        lockedPane: null,
        panes: {},
      });
    }
  });

  it.each(['de', 'fr'] as const)(
    'keeps UpdateToast and AboutSection update card within bounds (%s)',
    async (lng) => {
      vi.spyOn(engineClient, 'pluginStatus').mockRejectedValue(new Error('no bridge'));
      const i18n = await initI18nWithManifest(undefined, undefined, lng);
      render(
        <I18nextProvider i18n={i18n}>
          <div dir={lng === 'de' ? 'ltr' : 'rtl'} className="flex w-[420px] min-w-0 flex-col gap-3">
            <AboutSection
              version="0.3.0"
              update={{
                autoCheckEnabled: true,
                onToggleAutoCheck: () => {},
                status: 'available',
                checking: false,
                lastCheckedDate: '2026-12-20',
                availableUpdate: {
                  version: `9.9.9-${LONG_ID.slice(0, 24)}`,
                  releaseUrl: 'https://github.com/zgy520/omniview/releases/tag/v9.9.9',
                  publishedAt: '2026-12-20T10:00:00Z',
                  notesExcerpt: `${LONG_VALUE}\n\n${LONG_KEY}`,
                },
                ignoredVersion: null,
                onCheckNow: () => {},
                onDownload: () => {},
                onIgnoreVersion: () => {},
                onOpenReleasesPage: () => {},
              }}
            />
            <UpdateToast
              version={`9.9.9-${LONG_ID.slice(0, 24)}`}
              publishedAt="2026-12-20T10:00:00Z"
              onDownload={() => {}}
              onLater={() => {}}
              onIgnore={() => {}}
            />
          </div>
        </I18nextProvider>,
      );
      expect(screen.getByTestId('about-update-available-card')).toBeInTheDocument();
      expect(screen.getByTestId('update-toast')).toBeInTheDocument();
      assertNoLayoutViolations();
    },
  );
  it('explorer: over-long directory and file names stay inside the list', async () => {
    const longDir = `dir-${'segment-'.repeat(30)}end`;
    vi.spyOn(explorerClient, 'snapshotOpen').mockResolvedValue({
      requestId: 1,
      meta: {
        snapshot_id: 3, uri: `file:///D:/${longDir}/`, status: 'complete',
        total_known: 1, examined: 1, skipped: 0, can_continue: false, bytes_estimate: 0,
        view_total: 1, sort_state: 'stable', sort_key: 'name', sort_desc: false,
      },
    });
    vi.spyOn(explorerClient, 'snapshotWindow').mockResolvedValue({
      snapshot_id: 3, offset: 0, total_known: 1, view_total: 1, status: 'complete', sort_state: 'stable',
      items: [{
        name: LONG_FILE, uri: 'file:///D:/x/long.jsonl', kind: 'file', is_link: false,
        size_bytes: 123456789, modified_at: 1700000000,
        attrs: { hidden: false, system: false, reparse: false, cloud_placeholder: true, offline: false, unknown: false },
      }],
    });
    vi.spyOn(explorerClient, 'locations').mockResolvedValue({
      locations: [{ kind: 'documents', uri: 'file:///D:/docs/' }],
      volumes: [{ uri: 'file:///D:/', label: LONG_VALUE, total_bytes: null, free_bytes: null }], volume_generation: 0,
    });
    await renderWithI18n(
      <div className="flex h-[480px] w-[560px] min-w-0 flex-col overflow-hidden">
        <ExplorerView
          viewId="dir-layout"
          uri={`file:///D:/${longDir}/`}
          locale="en"
          onNavigate={() => {}}
          onOpenDocument={() => {}}
        />
      </div>,
    );
    // List row + preview header both carry the (truncated) name.
    expect((await screen.findAllByText(LONG_FILE)).length).toBeGreaterThan(0);
    assertNoLayoutViolations();
    vi.mocked(explorerClient.snapshotOpen).mockRejectedValueOnce(new Error('offline'));
    expect(screen.getByTestId('explorer-focus')).toHaveTextContent(longDir);
    fireEvent.change(screen.getByTestId('explorer-focus-find'), { target: { value: longDir } });
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('explorer-mode-tree'));
    fireEvent.click(await screen.findByTestId('explorer-tree-toggle-file:///D:/docs/'));
    await screen.findByTestId('explorer-tree-retry');
    assertNoLayoutViolations();
  });

  it.each(['list', 'grid'] as const)('explorer %s keeps gaps inert beside long loaded rows', async mode => {
    const cache = new ExplorerWindowCache();
    cache.store(0, [{
      name: LONG_FILE, uri: null, kind: 'file', is_link: false, size_bytes: 1, modified_at: null,
      attrs: { hidden: false, system: false, reparse: false, cloud_placeholder: false, offline: false, unknown: false },
    }], 0);
    await renderWithI18n(
      <div dir="rtl" className="flex h-80 w-80 min-w-0 flex-col overflow-hidden">
        <ExplorerViewport mode={mode} surfaceRef={{ current: null }} cache={cache} meta={null}
          viewId="loading" viewTotal={4} focusIndex={1} selectedKeys={new Set()} locale="de"
          detailed rowHeight={mode === 'grid' ? 164 : 32} columns={mode === 'grid' ? 2 : 1}
          viewportHeight={320} ensureRange={vi.fn()} onListFocus={vi.fn()} onRowClick={vi.fn()}
          onItemContextMenu={vi.fn()} onOpenItem={vi.fn()} onOpenBackground={vi.fn()} />
      </div>, 'de');
    expect(screen.getByRole('option')).toHaveTextContent(LONG_FILE);
    expect(screen.getByRole('listbox')).not.toHaveAttribute('aria-activedescendant');
    expect(screen.getAllByTestId(/explorer-(row|card)-placeholder/)).toHaveLength(3);
    assertNoLayoutViolations();
  });

  it('explorer: columns, grid, recursive, collection, properties, preview, RTL, and DE/FR stay inside the window', async () => {
    // A background poll in a long layout run must see the same valid sandbox
    // directory instead of falling through to a missing desktop host.
    vi.spyOn(explorerClient, 'snapshotRevalidate').mockResolvedValue({ valid: true, changed: false, volume_generation: 0 });
    vi.spyOn(explorerClient, 'snapshotClose').mockResolvedValue(undefined);
    const longDir = `dir-${'segment-'.repeat(20)}end`;
    const attrs = { hidden: false, system: false, reparse: false, cloud_placeholder: false, offline: false, unknown: false };
    vi.spyOn(explorerClient, 'snapshotOpen').mockImplementation(async args => ({
      requestId: args.requestId ?? 1,
      meta: {
        snapshot_id: args.foldersOnly ? 10 : 9, uri: args.uri, status: 'complete' as const,
        total_known: 2, examined: 2, skipped: 0, can_continue: false, bytes_estimate: 0,
        view_total: 2, sort_state: 'stable' as const, sort_key: 'name' as const, sort_desc: false,
      },
    }));
    const longItem = {
      name: LONG_FILE, uri: 'file:///D:/x/long.png', kind: 'file' as const, is_link: false,
      size_bytes: 123456789, modified_at: 1700000000, attrs, item_index: 0,
    };
    vi.spyOn(explorerClient, 'snapshotLocate').mockResolvedValue({ index: 0, view_total: 2, sort_state: 'stable' });
    vi.spyOn(explorerClient, 'snapshotResolve').mockResolvedValue({ found: true, item: longItem });
    const longFolder = {
      name: `sub-${LONG_FILE}`, uri: 'file:///D:/x/sub/', kind: 'directory' as const, is_link: true,
      size_bytes: null, modified_at: null, attrs, item_index: 1,
    };
    vi.spyOn(explorerClient, 'snapshotWindow').mockImplementation(async id => ({
      snapshot_id: id, offset: 0, total_known: 2, view_total: id === 10 ? 1 : 2,
      status: 'complete' as const, sort_state: 'stable' as const,
      items: id === 10 ? [longFolder] : [longItem, longFolder],
    }));
    vi.spyOn(explorerClient, 'locations').mockResolvedValue({
      locations: [{ kind: 'documents', uri: 'file:///D:/docs/' }],
      volumes: [{ uri: 'file:///D:/', label: LONG_VALUE, total_bytes: null, free_bytes: null }], volume_generation: 0,
    });
    vi.spyOn(explorerClient, 'searchStart').mockResolvedValue({ search_id: 5, root_uri: `file:///D:/${longDir}/` });
    vi.spyOn(explorerClient, 'searchStep').mockResolvedValue({
      search_id: 5,
      hits: [{ dir_uri: `file:///D:/${longDir}/`, item: { name: LONG_FILE, uri: 'file:///D:/x/long.png', kind: 'file', is_link: false, size_bytes: 100, modified_at: 1700000000, attrs } }],
      dirs_scanned: 1, examined: 2, matched: 1, skipped: 0, done: true, complete: true, cancelled: false,
    });

    for (const [locale, dir] of [['de', 'ltr'], ['fr', 'ltr'], ['en', 'rtl']] as const) {
      document.documentElement.dir = dir;
      const { unmount } = await renderWithI18n(
        <div dir={dir} className="flex h-[520px] w-[640px] min-w-0 flex-col overflow-hidden">
          <ExplorerView
            viewId={`dir-guard-${locale}-${dir}`}
            columnsView
            uri={`file:///D:/${longDir}/`}
            locale={locale}
            onNavigate={() => {}}
            onOpenDocument={() => {}}
          />
        </div>,
        locale,
      );
      await screen.findAllByText(LONG_FILE);
      const list = screen.getByTestId('explorer-list');
      vi.spyOn(systemClient, 'copySystemPath').mockRejectedValue(new Error());
      fireEvent.contextMenu(list);
      fireEvent.click(await screen.findByTestId('explorer-folder-copy_path'));
      const notice = await screen.findByTestId('explorer-system-error');
      assertNoLayoutViolations();
      fireEvent.click(notice.querySelector('button')!);
      fireEvent.click(screen.getByTestId('explorer-view-options-btn'));
      const options = screen.getByTestId('explorer-view-options-menu');
      expect(options.parentElement).toBe(document.body);
      expect(options.contains(document.activeElement)).toBe(true);
      assertNoLayoutViolations();
      fireEvent.pointerDown(document.body);
      expect(options).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('explorer-mode-tree'));
      const expand = screen.getByTestId('explorer-tree-toggle-file:///D:/docs/');
      fireEvent.click(expand);
      await waitFor(() => expect(screen.getByRole('navigation')).toHaveTextContent(LONG_FILE));
      assertNoLayoutViolations();
      fireEvent.click(expand);
      list.focus();
      fireEvent.keyDown(list, { key: 'd', altKey: true });
      const address = await screen.findByTestId('explorer-address-input');
      fireEvent.change(address, { target: { value: 'sub-' } });
      const suggestions = await screen.findByTestId('explorer-address-suggestions');
      expect(suggestions).toHaveTextContent(LONG_FILE);
      expect(suggestions.parentElement).toBe(document.body);
      assertNoLayoutViolations();
      fireEvent.keyDown(address, { key: 'Escape' });
      list.focus();
      vi.mocked(explorerClient.snapshotWindow).mockClear();
      fireEvent.keyDown(list, { key: 'r' });
      await waitFor(() => expect(list.querySelector('[aria-selected=true]')).toHaveTextContent(LONG_FILE));
      expect(explorerClient.snapshotLocate).toHaveBeenLastCalledWith(9, '', expect.objectContaining({
        prefix: 'r', filterQuery: '',
      }));
      // Only independent sidebar reads are allowed; locating must not pull list rows.
      expect(vi.mocked(explorerClient.snapshotWindow).mock.calls.every(([id]) => id === 10)).toBe(true);
      assertNoLayoutViolations();
      const input = screen.getByTestId('explorer-filter-input');
      fireEvent.change(input, { target: { value: LONG_FILE } });
      expect(list.closest('.ov-explorer-results')).toHaveAttribute('aria-busy', 'true');
      expect(list).toHaveTextContent(LONG_FILE);
      assertNoLayoutViolations();
      await waitFor(() => expect(list.closest('.ov-explorer-results')).not.toHaveAttribute('aria-busy'));
      fireEvent.change(input, { target: { value: '' } });
      await waitFor(() => expect(list.closest('.ov-explorer-results')).not.toHaveAttribute('aria-busy'));
      fireEvent.click(screen.getAllByTestId('explorer-item')[0]);
      await screen.findByTestId('explorer-preview');
      fireEvent.scroll(screen.getByTestId('explorer-list'), { target: { scrollTop: 32 } });
      expect(screen.getAllByTestId('explorer-item')[0]).toHaveAttribute('aria-selected', 'true');
      fireEvent.click(screen.getByTestId('explorer-refresh-now'));
      await waitFor(() => expect(explorerClient.snapshotOpen).toHaveBeenCalledWith(
        expect.objectContaining({ viewId: expect.stringContaining(`dir-guard-${locale}-${dir}\nfile:///D:/${longDir}/\nlive9`) }),
      ));
      expect(screen.getAllByTestId('explorer-item')[0]).toHaveTextContent(LONG_FILE);
      assertNoLayoutViolations();

      fireEvent.click(screen.getByTestId('explorer-view-columns'));
      await screen.findByTestId('explorer-columns');
      assertNoLayoutViolations();

      fireEvent.click(screen.getByTestId('explorer-view-grid'));
      const grid = await screen.findByTestId('explorer-grid');
      expect(grid.querySelector('[aria-selected=true]')).toHaveTextContent(LONG_FILE);
      assertNoLayoutViolations();

      // Closing the file pane would reflow the grid. While the pointer gesture
      // settles, the long selected directory and previous file share the pane.
      const directoryCard = screen.getAllByTestId('explorer-grid-item')[1];
      expect(pointerDrag(screen.getAllByTestId('explorer-grid-item')[0], directoryCard, 'escape')).toBe(directoryCard);
      fireEvent.click(directoryCard, { detail: 1 });
      expect(directoryCard).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByTestId('explorer-preview')).toHaveTextContent(LONG_FILE);
      assertNoLayoutViolations();

      fireEvent.click(screen.getByTestId('explorer-view-list'));
      expect(screen.queryByTestId('explorer-condition-builder')).toBeNull();
      fireEvent.change(screen.getByTestId('explorer-filter-input'), { target: { value: LONG_FILE } });
      fireEvent.click(screen.getByTestId('explorer-recursive-toggle'));
      fireEvent.click(screen.getByTestId('explorer-search-stop'));
      expect(screen.getByTestId('explorer-search-results').querySelector('[role=listbox]')).toBeEmptyDOMElement();
      assertNoLayoutViolations();
      fireEvent.change(screen.getByTestId('explorer-filter-input'), { target: { value: 'png' } });
      expect(await screen.findByTestId('explorer-search-hit')).toHaveTextContent(LONG_FILE);
      const searchList = screen.getByTestId('explorer-search-results').querySelector('[role=listbox]')!;
      fireEvent.keyDown(searchList, { key: 'End' });
      expect(screen.getByTestId('explorer-search-hit')).toHaveAttribute('aria-posinset', '1');
      assertNoLayoutViolations();

      act(() => {
        clearCollection();
        addToCollection([{ name: LONG_FILE, uri: longItem.uri, dirUri: `file:///D:/${longDir}/` }]);
      });
      fireEvent.click(screen.getByTestId('explorer-collection-toggle'));
      const collection = await screen.findByTestId('explorer-collection');
      expect(collection).toHaveTextContent(longDir);
      expect(collection.parentElement).toBe(document.body);
      assertNoLayoutViolations();
      fireEvent.keyDown(collection, { key: 'Escape' });
      expect(screen.getByTestId('explorer-collection-toggle')).toHaveFocus();
      act(() => clearCollection());

      fireEvent.click(screen.getByTestId('explorer-view-options-btn'));
      await screen.findByTestId('explorer-view-options-menu');
      assertNoLayoutViolations();

      fireEvent.click(screen.getByTestId('explorer-advanced-filter-btn'));
      const filters = await screen.findByTestId('explorer-condition-builder');
      expect(filters.parentElement).toBe(document.body);
      expect(filters.contains(document.activeElement)).toBe(true);
      fireEvent.pointerDown(filters);
      expect(filters).toBeVisible();
      assertNoLayoutViolations();
      fireEvent.pointerDown(document.body);
      expect(filters).not.toBeInTheDocument();

      const rows = await screen.findAllByTestId('explorer-search-hit');
      fireEvent.contextMenu(rows[0], { clientX: 600, clientY: 500 });
      expect(rows[0]).toHaveAttribute('aria-selected', 'true');
      expect(document.querySelector('.ov-statusbar')).toHaveTextContent('100');
      assertNoLayoutViolations();
      const propBtn = await screen.findByTestId('explorer-context-properties');
      const menu = screen.getByTestId('explorer-context-menu');
      expect(menu.contains(document.activeElement)).toBe(true);
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
      expect(menu.contains(document.activeElement)).toBe(true);
      assertNoLayoutViolations();
      fireEvent.click(propBtn);
      await screen.findByTestId('explorer-properties');
      assertNoLayoutViolations();

      unmount();
    }
    document.documentElement.dir = 'ltr';
  });

  it.each([['de', 'ltr'], ['fr', 'rtl']])('LOG-34 narrow histogram with long localized dates and large counts (%s, %s)', async (locale, dir) => {
    document.documentElement.dir = dir;
    const start = Date.parse('2026-12-31T23:59:59.999Z');
    const end = start + 4_920_000 - 1;
    const bucket = { start_ms: start, end_ms: end, label: '12-31 23:59', start_line: 6_475_000,
      first_error_line: 6_478_737, total_count: 4_294_967_295, error_count: 1_894_281_994, warn_count: 9_712 };
    await renderWithI18n(
      <div className="min-w-0" style={{ width: 340 }}>
        <LogHistogramPanel histogram={{ has_timestamps: true, min_ms: start, max_ms: end,
          buckets: [bucket], sampled: false, partial: false, filtered: true,
          total_matched: bucket.total_count, total_errors: bucket.error_count, total_warns: bucket.warn_count,
          peak_error_bucket_idx: 0, peak_total_bucket_idx: 0, largest_gap_start_idx: null, largest_gap_end_idx: null }}
          selectedRange={{ startMs: start, endMs: end }} scanStartedAt={Date.now()} recentPopulation
          onSelectBucket={vi.fn()} onSelectRange={vi.fn()} onJumpToBucket={vi.fn()}
          onZoomIn={vi.fn()} onZoomOut={vi.fn()} canZoomOut onClearRange={vi.fn()} onClose={vi.fn()} />
      </div>, locale);
    fireEvent.mouseEnter(screen.getByTestId('histogram-bar-0'));
    expect(screen.getByTestId('histogram-tooltip')).toBeVisible();
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('histogram-focus-error'));
    assertNoLayoutViolations();
    document.documentElement.dir = 'ltr';
  });

  it.each([['de', 'ltr'], ['fr', 'rtl']])('EXP-61 split pane chooser keeps long titles inside (%s, %s)', async (locale, dir) => {
    document.documentElement.dir = dir;
    await renderWithI18n(
      <SplitPaneChooser titles={{ primary: LONG_FILE, secondary: LONG_ID }} onChoose={vi.fn()} onClose={vi.fn()} />,
      locale,
    );
    expect(screen.getByTestId('explorer-split-target-primary')).toHaveTextContent(LONG_FILE);
    assertNoLayoutViolations();
    document.documentElement.dir = 'ltr';
  });

  it.each([['de', 'ltr'], ['fr', 'rtl']])('P2-F lightweight editor keeps diagnostics and markdown preview inside (%s, %s)', async (locale, dir) => {
    document.documentElement.dir = dir;
    clearAllEditorSessionCaches();
    vi.spyOn(editorClient, 'validateConfig').mockResolvedValue({
      valid: false,
      diagnostics: [
        { line: 1, column: 1, severity: 'error', code: 'toml_table', message: LONG_VALUE },
      ],
    });
    vi.spyOn(editorClient, 'renderMarkdownPreview').mockResolvedValue({
      html: `<h1 data-source-line="1">${LONG_ID}</h1><p data-source-line="3">${LONG_WORDS}</p>`,
      block_count: 2,
    });
    const { unmount } = await renderWithI18n(
      <div className="flex h-[600px] w-[900px] min-w-0 flex-col overflow-hidden">
        <LightweightTextEditor
          viewId={`lg-ed-${locale}`}
          draftId={`lg-draft-${locale}`}
          initialUri={`file:///D:/samples/${LONG_FILE}.md`}
          initialTitle={`${LONG_FILE}.md`}
          initialContent={`# ${LONG_ID}\n\n${LONG_WORDS}\n`}
          initialEncoding="utf8"
          initialLineEnding="lf"
        />
      </div>,
      locale,
    );
    await screen.findByTestId('lightweight-text-editor');
    fireEvent.click(screen.getByTestId('editor-find-btn'));
    await screen.findByTestId('editor-search-panel');
    fireEvent.click(screen.getByTestId('editor-md-preview-toggle'));
    await screen.findByTestId('editor-md-preview');
    fireEvent.click(screen.getByTestId('editor-more-menu-btn'));
    fireEvent.click(screen.getByTestId('editor-transforms-toggle'));
    await screen.findByTestId('editor-transforms-list');
    assertNoLayoutViolations();
    const target = `copy #1-${LONG_FILE}.md`;
    const uri = `file:///D:/samples/${encodeURIComponent(target)}`;
    vi.spyOn(editorClient, 'pickSaveUri').mockResolvedValue(uri);
    vi.spyOn(editorClient, 'saveAs').mockResolvedValue({
      status: 'conflict', title: target, uri, size_bytes: 20, baseline: null,
      conflict_diff: [], conflict_truncated: false,
    });
    fireEvent.click(screen.getByTestId('editor-save-as-btn'));
    expect(await screen.findByTestId('editor-conflict-modal')).toHaveTextContent(target);
    assertNoLayoutViolations();
    unmount();
    clearAllEditorSessionCaches();
    document.documentElement.dir = 'ltr';
  });

  it.each([true, false])('keeps long nested list items inside a narrow canvas block (editing=%s)', async editing => {
    await renderWithI18n(
      <div dir="rtl" className="flex w-[180px] min-w-0 flex-col">
        <RichTextBlock pageId="list" editing={editing} onChangePayload={vi.fn()} onExitEdit={vi.fn()}
          payloadJson={noteJson(`1. ${LONG_FILE}\n    1. ${LONG_KEY}\n        - ${LONG_ID}\n2. ${LONG_WORDS}`)} />
      </div>,
    );
    const root = await screen.findByTestId(editing ? 'canvas-block-textarea' : 'canvas-richtext-rendered');
    expect(root.querySelector('ol ol ul li')?.textContent).toBe(LONG_ID);
    assertNoLayoutViolations();
  });

  it.each([['de', 'ltr'], ['fr', 'rtl']])('P2-F notes canvas keeps long tree titles, cards and search bar inside (%s, %s)', async (locale, dir) => {
    document.documentElement.dir = dir;
    const longPage = {
      id: 'pg-lg-1',
      section_id: 'sec-lg-1',
      title: LONG_FILE,
      sort_order: 0,
      updated_at: 1,
    };
    const tree = {
      notebooks: [{ id: 'nb-lg-1', title: LONG_ID, sort_order: 0, updated_at: 1 }],
      sections: [{ id: 'sec-lg-1', notebook_id: 'nb-lg-1', title: LONG_KEY, sort_order: 0, updated_at: 1 }],
      pages: [longPage],
    };
    const snapshot = {
      page: longPage,
      viewport: { x: 0, y: 0, zoom: 1 },
      blocks: [
        {
          id: 'b-fill', page_id: longPage.id, block_type: 'text',
          x: 330, y: 210, w: 220, h: 140, z_index: 4,
          payload_json: JSON.stringify({ text: LONG_FILE, bg: '#12abef' }),
          source_uri: null, anchor_json: null, fallback_text: null, attachment_ids: [],
          source_missing: false, schema_version: 1, updated_at: 1,
        },
        {
          id: 'b-ref',
          page_id: longPage.id,
          block_type: 'doc_ref',
          x: 24,
          y: 24,
          w: 280,
          h: 160,
          z_index: 1,
          payload_json: JSON.stringify({
            title: LONG_FILE,
            sourceUri: LONG_URI,
            viewerKind: 'text',
            excerpt: LONG_VALUE,
            lineHint: 42,
            sourceMissing: true,
          }),
          source_uri: LONG_URI,
          anchor_json: null,
          fallback_text: null,
          attachment_ids: [],
          source_missing: false,
          schema_version: 1,
          updated_at: 1,
        },
        {
          id: 'b-file',
          page_id: longPage.id,
          block_type: 'file',
          x: 328,
          y: 24,
          w: 260,
          h: 140,
          z_index: 2,
          payload_json: JSON.stringify({
            title: LONG_FILE,
            ext: 'jsonl',
            sizeBytes: 9_876_543,
            uri: LONG_URI,
          }),
          source_uri: LONG_URI,
          anchor_json: null,
          fallback_text: null,
          attachment_ids: [],
          source_missing: false,
          schema_version: 1,
          updated_at: 1,
        },
        {
          id: 'b-link',
          page_id: longPage.id,
          block_type: 'link',
          x: 24,
          y: 210,
          w: 280,
          h: 140,
          z_index: 3,
          payload_json: JSON.stringify({
            url: `https://example.com/${LONG_ID}`,
            title: LONG_KEY,
            note: LONG_WORDS,
          }),
          source_uri: null,
          anchor_json: null,
          fallback_text: null,
          attachment_ids: [],
          source_missing: false,
          schema_version: 1,
          updated_at: 1,
        },
      ],
      edges: [],
    };
    vi.spyOn(notesClient, 'listTree').mockResolvedValue(tree);
    vi.spyOn(notesClient, 'loadPage').mockResolvedValue(snapshot);
    vi.spyOn(notesClient, 'savePagePatch').mockResolvedValue();
    const { unmount } = await renderWithI18n(
      <div className="flex h-[600px] w-[960px] min-w-0 flex-col overflow-hidden">
        <NotesCanvasWorkspace viewId={`lg-canvas-${locale}`} initialPageId={longPage.id} />
      </div>,
      locale,
    );
    await screen.findByTestId('notes-canvas-stage');
    const block = await screen.findByTestId('canvas-block-text');
    fireEvent.mouseDown(block, { button: 0, clientX: 344, clientY: 228 });
    fireEvent.mouseUp(block, { button: 0, clientX: 344, clientY: 228 });
    fireEvent.click(await screen.findByTestId('richtext-bg-custom'));
    expect(screen.getByTestId('richtext-bg-hex')).toHaveValue('#12ABEF');
    assertNoLayoutViolations();
    fireEvent.keyDown(screen.getByTestId('canvas-block-textarea'), { key: 'Escape' });
    expect(screen.queryByTestId('richtext-bg-menu')).toBeNull();
    fireEvent.blur(screen.getByTestId('canvas-block-textarea'));
    fireEvent.click(screen.getByTestId('canvas-add-table-btn'));
    const firstCell = await screen.findByTestId('canvas-table-cell-0-0');
    fireEvent.paste(firstCell, { clipboardData: { getData: () => Array(27).fill(LONG_VALUE).join('\t') } });
    expect(await screen.findByTestId('canvas-notice-error')).toBeInTheDocument();
    fireEvent.change(firstCell, { target: { value: LONG_VALUE } });
    for (let row = 0; row < 3; row++) {
      fireEvent.keyDown(screen.getByTestId(`canvas-table-cell-${row}-0`), { key: 'Enter' });
    }
    const fourthCell = await screen.findByTestId('canvas-table-cell-3-0');
    expect(fourthCell).toHaveFocus();
    assertNoLayoutViolations();
    fireEvent.keyDown(fourthCell, { key: 'Escape' });
    fireEvent.click(screen.getByTestId('canvas-search-btn'));
    await screen.findByTestId('canvas-search-bar');
    fireEvent.change(screen.getByTestId('canvas-search-input'), { target: { value: LONG_URI } });
    fireEvent.click(screen.getByTestId('canvas-minimap-toggle'));
    expect(screen.getByTestId('canvas-minimap')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('canvas-zoom-reset-btn'));
    expect(screen.getByTestId('canvas-zoom-reset-btn')).toHaveAttribute('aria-expanded', 'true');
    assertNoLayoutViolations();
    unmount();
    document.documentElement.dir = 'ltr';
  });

  it.each([
    { locale: 'de', dir: 'ltr' as const },
    { locale: 'fr', dir: 'rtl' as const },
  ])('EditorRecoveryBanner multi-draft list with long titles and previews ($locale / $dir)', async ({ locale, dir }) => {
    document.documentElement.dir = dir;
    const { unmount } = await renderWithI18n(
      <div className="flex w-[640px] min-w-0 flex-col overflow-hidden">
        <EditorRecoveryBanner
          recoveries={[
            {
              draft_id: 'rec-lg-1',
              title: LONG_FILE,
              updated_at_ms: 1735478400000,
              preview: LONG_WORDS,
            },
            {
              draft_id: 'rec-lg-2',
              title: `${LONG_KEY}.md`,
              updated_at_ms: 1735474800000,
              preview: LONG_VALUE,
            },
          ]}
          busy={false}
          locale={locale}
          onRestore={vi.fn()}
          onDiscard={vi.fn()}
        />
      </div>,
      locale,
    );
    expect(screen.getByTestId('editor-recovery-banner')).toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('editor-recovery-list-toggle'));
    expect(screen.getAllByTestId('editor-recovery-item')).toHaveLength(2);
    assertNoLayoutViolations();
    unmount();
    document.documentElement.dir = 'ltr';
  });

  it.each([
    { locale: 'de', dir: 'ltr' as const },
    { locale: 'fr', dir: 'rtl' as const },
  ])('EditorFormatBar and table picker stay bounded in narrow viewports ($locale / $dir)', async ({ locale, dir }) => {
    document.documentElement.dir = dir;
    const { unmount } = await renderWithI18n(
      <div className="flex w-[420px] min-w-0 flex-col overflow-hidden">
        <EditorFormatBar
          activeFormat={{
            blockStyle: 'h2',
            listKind: 'bullet',
            bold: true,
            italic: false,
            strike: true,
            code: false,
          }}
          onBlockStyle={vi.fn()}
          onList={vi.fn()}
          onIndent={vi.fn()}
          onOutdent={vi.fn()}
          onBold={vi.fn()}
          onItalic={vi.fn()}
          onStrike={vi.fn()}
          onInsertLink={vi.fn()}
          onInsertTable={vi.fn()}
          onClearFormatting={vi.fn()}
        />
      </div>,
      locale,
    );
    expect(screen.getByTestId('editor-format-bar')).toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('editor-fmt-link-btn'));
    expect(screen.getByTestId('editor-fmt-link-popover')).toBeInTheDocument();
    assertNoLayoutViolations();
    fireEvent.click(screen.getByTestId('editor-fmt-table-btn'));
    expect(screen.getByTestId('editor-fmt-table-popover')).toBeInTheDocument();
    assertNoLayoutViolations();
    unmount();
    document.documentElement.dir = 'ltr';
  });
});
