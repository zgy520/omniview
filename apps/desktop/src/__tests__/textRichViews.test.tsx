import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import { TextViewer } from '../components/TextViewer';
import { MarkdownViewerPane } from '../components/text/MarkdownViewerPane';
import { MD_READER_MAX_HITS } from '../components/text/utils/readerSearch';
import { BLOCKED_MARKDOWN_HREF, resolveMarkdownAnchor } from '../components/text/utils/markdownAnchors';
import { detectCsvDelimiter } from '../components/text/utils/csv';
import { resolveSyntaxLanguage, tokenizeSyntaxLine } from '../components/text/utils/syntaxHighlight';
import { assertNoLayoutViolations } from './support/layoutInvariants';
import { mockCsvWindow } from './support/csvWindow';
import { getViewportFitController } from '../utils/viewportFitRegistry';
import { HEAVY_TEST_TIMEOUT_MS } from './support/budgets';
import { activeReaderHitIndex, readerHitTexts } from './support/highlightApi';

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
    file_id: `rich-${docId}`,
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
    metadata: { title, mime_or_ext: ext, size_bytes: 1024 },
    fast_fingerprint: `fp-rich-${docId}`,
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 1,
  };
}

function mockClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });
  return writeText;
}

function csvLine(text: string, line_number: number, truncated = false) {
  return { line_number, text, truncated, total_line_bytes: text.length, byte_offset: 0 };
}

it('only infers semicolons from consistent complete rows in the bounded file prefix', () => {
  const detect = (...rows: string[]) => detectCsvDelimiter(rows.map((s, i) => csvLine(s, i)));
  expect(detect('Name;City;Note', 'Alice;"Tokyo, JP";"a;""b"""')).toBe(';');
  expect(detect(' ', 'a;b', '"unfinished,c', '1;2')).toBe(','); // no second complete record
  expect(detect('a;b', '1;"x,', 'y"')).toBe(';');
  expect(detect('a;b')).toBe(',');
  expect(detect('a;b;c', '1;2')).toBe(',');
  expect(detect('a,b;c', '1,2;3')).toBe(',');
  expect(detect('"a;b",c', '"1;2",3')).toBe(',');
  expect(detect('a;b', 'x'.repeat(1023) + ';b')).toBe(',');
  expect(detect('a;b', '🌍'.repeat(1022) + ';b')).toBe(';');
  expect(detectCsvDelimiter([csvLine('a;b', 0), csvLine('1;2', 1, true)])).toBe(',');
  expect(detect('a;b', ...Array<string>(7).fill(''), '1;2')).toBe(',');
});

describe('TextViewer Rich Views: Syntax Highlight, JSON Tree, CSV Sticky Header, Markdown TOC', () => {
  it('does not show an empty outline for Markdown without headings, even with saved open state', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(<I18nextProvider i18n={i18n}>
      <MarkdownViewerPane docId={810} html="<p>Just a paragraph.</p>" fontSize={14}
        widthMode="standard" tocOpen onTocChange={vi.fn()} onAdjustFontSize={vi.fn()} />
    </I18nextProvider>);
    expect(screen.getByText('Just a paragraph.')).toBeVisible();
    expect(screen.queryByTestId('md-toc-toggle-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('markdown-toc-panel')).not.toBeInTheDocument();
  });
  it('tokenizes code languages cleanly and highlights Rust viewport lines in TextViewer', async () => {
    expect(resolveSyntaxLanguage('rs', 'main.rs')).toBe('rust');
    expect(resolveSyntaxLanguage('json', 'pkg.json')).toBe('json');
    expect(resolveSyntaxLanguage('sql', 'query.sql')).toBe('sql');

    const jsonTokens = tokenizeSyntaxLine('  "count": 42, // items', 'json');
    expect(jsonTokens.some((t) => t.kind === 'type' && t.text === '"count"')).toBe(true);
    expect(jsonTokens.some((t) => t.kind === 'number' && t.text === '42')).toBe(true);
    expect(jsonTokens.some((t) => t.kind === 'comment')).toBe(true);

    const sqlTokens = tokenizeSyntaxLine("select id from users where id = 7 -- ok", 'sql');
    expect(sqlTokens.some((t) => t.kind === 'keyword' && t.text === 'select')).toBe(true);
    expect(sqlTokens.some((t) => t.kind === 'number' && t.text === '7')).toBe(true);
    expect(sqlTokens.some((t) => t.kind === 'comment')).toBe(true);

    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      total_lines: 2,
      file_size: 96,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      supported_encodings: ['UTF-8'],
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 2,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: 'pub fn hello() -> usize { 42 } // answer',
          truncated: false,
          total_line_bytes: 40,
        },
        {
          line_number: 1,
          byte_offset: 41,
          text: 'const MSG: &str = "OmniView";',
          truncated: false,
          total_line_bytes: 29,
        },
      ],
    });
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 2,
      buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
      sampled: false,
      level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 2 },
      has_timestamps: false,
      has_stack_traces: false,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(801, 'lib.rs', 'rs')} />
      </I18nextProvider>,
    );

    const row0 = await screen.findByTestId('log-line-0');
    expect(row0.querySelector('[data-syn="keyword"]')).toHaveTextContent('pub');
    expect(row0.querySelector('[data-syn="number"]')).toHaveTextContent('42');
    expect(row0.querySelector('[data-syn="comment"]')).toHaveTextContent('// answer');

    const row1 = screen.getByTestId('log-line-1');
    expect(row1.querySelector('[data-syn="string"]')).toHaveTextContent('"OmniView"');
  });

  it('toggles JSON Tree view, hydrates truncated single-line JSON, filters nodes, and copies path & formatted JSON', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const writeText = mockClipboard();
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    const fullJson = JSON.stringify({
      service: 'billing',
      retries: 3,
      endpoints: [{ host: 'api.internal', active: true }],
    });

    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      total_lines: 1,
      file_size: fullJson.length,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      supported_encodings: ['UTF-8'],
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: fullJson.slice(0, 24),
          truncated: true,
          total_line_bytes: fullJson.length,
        },
      ],
    });
    const fullLineSpy = vi.spyOn(engineClient, 'textReadFullLine').mockResolvedValue({
      line_number: 0,
      byte_offset: 0,
      text: fullJson,
      truncated: false,
      total_line_bytes: fullJson.length,
    });
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 1,
      buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
      sampled: false,
      level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 1 },
      has_timestamps: false,
      has_stack_traces: false,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(802, 'config.json', 'json')} />
      </I18nextProvider>,
    );

    const toggleBtn = await screen.findByTestId('json-tree-toggle-btn');
    fireEvent.click(toggleBtn);

    expect(await screen.findByTestId('json-tree-view')).toBeInTheDocument();
    expect(fullLineSpy).toHaveBeenCalled();
    expect(screen.getByText('"billing"')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('json-copy-path-$.service'));
    expect(writeText).toHaveBeenCalledWith('$.service');

    fireEvent.click(screen.getByTestId('json-pretty-copy-btn'));
    expect(writeText).toHaveBeenCalledWith(JSON.stringify(JSON.parse(fullJson), null, 2));

    fireEvent.change(screen.getByTestId('json-tree-filter-input'), {
      target: { value: 'api.internal' },
    });
    expect(screen.getByText('"api.internal"')).toBeInTheDocument();
    expect(screen.queryByText('"billing"')).not.toBeInTheDocument();
  });

  it.each([['csv', ','], ['csv', ';'], ['tsv', '\t']])('renders sticky %s columns with delimiter %j and copies the selected field', async (ext, delimiter) => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const writeText = mockClipboard();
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
      is_csv: true,
      supported_encodings: ['UTF-8'],
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 3,
      indexing_complete: true,
      lines: [
        csvLine(['Name','City','Note'].join(delimiter), 0),
        csvLine(['Alice','"Tokyo, JP"','VIP customer'].join(delimiter), 1),
        csvLine(['Bob','Berlin','Standard'].join(delimiter), 2),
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

    const windows = mockCsvWindow([['Name','City','Note'], ['Alice','Tokyo, JP','VIP customer'], ['Bob','Berlin','Standard']]);
    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(803, `users.${ext}`, ext)} />
      </I18nextProvider>,
    );

    expect(await screen.findByText(/Alice/)).toBeInTheDocument();
    expect(screen.getByText('"Tokyo, JP"')).toHaveAttribute('data-csv-col', '1');
    fireEvent.click(screen.getByRole('button', { name: 'Table View' }));

    expect(await screen.findByTestId('csv-sticky-thead')).toBeInTheDocument();
    expect(await screen.findByTestId('csv-th-0')).toHaveTextContent('Name');
    expect(windows.mock.lastCall?.[1].delimiter).toBe(delimiter);
    expect(screen.getByTestId('csv-th-1')).toHaveTextContent('City');
    expect(screen.queryByTestId('csv-cell-0-0')).not.toBeInTheDocument();

    // Click cell (row 1, col 1) -> shows full value in formula bar and copies
    fireEvent.click(screen.getByTestId('csv-cell-1-1'));
    expect(screen.getByTestId('csv-cell-full-value')).toHaveTextContent('Tokyo, JP');
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout');
    fireEvent.click(screen.getByTestId('csv-cell-copy-btn'));
    expect(writeText).toHaveBeenCalledWith('Tokyo, JP');
    // The "copied" feedback starts once the clipboard has answered and ends on a timer of its own.
    expect(await screen.findByText('Copied')).toBe(screen.getByTestId('csv-cell-copy-btn'));
    const feedbackCall = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 1200);
    expect(feedbackCall).toBeGreaterThanOrEqual(0);
    const feedbackTimer = setTimeoutSpy.mock.results[feedbackCall]?.value;
    setTimeoutSpy.mockRestore();

    // Uncheck "First row as header" -> falls back to Col 1/Col 2 and renders row 0 as data
    fireEvent.click(screen.getByTestId('csv-header-toggle'));
    expect(screen.getByTestId('csv-th-0')).toHaveTextContent('Col 1');
    expect(screen.getByTestId('csv-cell-0-0')).toHaveTextContent('Name');

    // Closing the view drops that timer: left pending, it would fire into a view that is gone
    // (and, once the test file is done, into a torn-down test environment). The layout audit
    // that normally follows the test runs here, while the table is still mounted.
    assertNoLayoutViolations();
    const clearTimeoutSpy = vi.spyOn(window, 'clearTimeout');
    unmount();
    expect(clearTimeoutSpy).toHaveBeenCalledWith(feedbackTimer);
  });

  it('samples the CSV prefix on middle restore and rejects a late prefix after re-decoding', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const tab = { ...makeTab(811, 'restored.csv', 'csv'), view_state: { startLine: 100, viewMode: 'csv_table' } };
    const info = {
      encoding: 'UTF-8', detected_encoding: 'UTF-8', supported_encodings: ['UTF-8', 'UTF-16LE'],
      total_lines: 200, file_size: 10000, indexing_complete: true, is_csv: true, is_markdown: false,
    };
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue(info);
    vi.spyOn(engineClient, 'textSetEncoding').mockImplementation(async (_, encoding) => ({ ...info, encoding }));
    vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_, start) => ({
      start_line: start, total_lines: 200, indexing_complete: true, lines: [csvLine('record;Tokyo, JP;VIP', start)],
    }));

    const longHeader = 'A'.repeat(1400);
    const windows = mockCsvWindow([[longHeader, 'City','Note'], ...Array.from({length:199},()=>['record','Tokyo, JP','VIP'])]);
    let releaseStale!: (lines: ReturnType<typeof csvLine>[]) => void;
    const stale = new Promise<ReturnType<typeof csvLine>[]>((resolve) => { releaseStale = resolve; });
    const prefixRead = vi.spyOn(engineClient, 'textReadLines')
      .mockResolvedValueOnce([csvLine('Old,City,Note', 0)])
      .mockReturnValueOnce(stale)
      .mockResolvedValueOnce([csvLine(`${longHeader};City;Note`, 0)])
      .mockResolvedValueOnce([csvLine('Alice;Tokyo;VIP', 1), csvLine('Bob;Berlin;Standard', 2)]);

    render(<I18nextProvider i18n={i18n}><TextViewer tab={tab} /></I18nextProvider>);
    await screen.findByTestId('status-encoding-select');
    expect(prefixRead).toHaveBeenNthCalledWith(1, tab.doc_id, [0], 0, 8192);
    expect(prefixRead).toHaveBeenNthCalledWith(2, tab.doc_id, [1, 2, 3, 4, 5, 6, 7], 0, 1024);
    fireEvent.change(screen.getByTestId('status-encoding-select'), { target: { value: 'UTF-16LE' } });
    await waitFor(() => expect(screen.getByTestId('csv-th-1')).toHaveTextContent('City'));
    expect(screen.getByTestId('csv-th-0')).toHaveTextContent(longHeader);
    expect(screen.getByTestId('csv-cell-100-1')).toHaveTextContent('Tokyo, JP');
    expect(windows.mock.lastCall?.[1]).toMatchObject({source_line:100,delimiter:';'});
    await act(async () => { releaseStale([csvLine('Alice,Paris,foo', 1), csvLine('Bob,Berlin,bar', 2)]); });
    expect(screen.getByTestId('csv-th-0')).toHaveTextContent(longHeader);

    const scroller = screen.getByTestId('text-virtual-scroller');
    scroller.scrollTop = 300;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(windows.mock.lastCall?.[1].source_line).toBeNull());
    expect(windows.mock.lastCall?.[1].start).not.toBe(100);
    expect(prefixRead).toHaveBeenCalledTimes(4);
    expect(screen.getByTestId('csv-th-1')).toHaveTextContent('City');
  });

  it('renders Markdown TOC sidebar, jumps to headings, and copies fenced code blocks', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const writeText = mockClipboard();
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      total_lines: 4,
      file_size: 160,
      indexing_complete: true,
      is_markdown: true,
      is_csv: false,
      supported_encodings: ['UTF-8'],
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 4,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, text: '# Architecture', truncated: false, total_line_bytes: 14 },
        { line_number: 1, byte_offset: 15, text: '## Storage', truncated: false, total_line_bytes: 10 },
      ],
    });
    vi.spyOn(engineClient, 'textRenderMarkdown').mockResolvedValue(
      '<h1 id="ov-md-h-0">Architecture</h1><h2 id="ov-md-h-1">Storage</h2><pre><code class="language-ts">const x = 1;\n</code></pre>',
    );
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 4,
      buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
      sampled: false,
      level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 4 },
      has_timestamps: false,
      has_stack_traces: false,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(804, 'README.md', 'md')} />
      </I18nextProvider>,
    );

    const toggle = await screen.findByRole('button', { name: 'Show table of contents' });
    fireEvent.mouseOver(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('markdown-toc-panel')).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(await screen.findByTestId('markdown-toc-panel')).toBeInTheDocument();
    expect(screen.getByTestId('md-toc-item-ov-md-h-0')).toHaveTextContent('Architecture');
    expect(screen.getByTestId('md-toc-item-ov-md-h-1')).toHaveTextContent('Storage');
    const heading = screen.getByRole('heading', { name: 'Storage' });
    heading.scrollIntoView = vi.fn();
    fireEvent.click(screen.getByTestId('md-toc-item-ov-md-h-1'));
    expect(heading.scrollIntoView).toHaveBeenCalledOnce();
    expect(toggle).toHaveAccessibleName('Hide table of contents');

    // Toggle TOC closed and back open
    fireEvent.click(screen.getByTestId('md-toc-toggle-btn'));
    expect(screen.queryByTestId('markdown-toc-panel')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('md-toc-toggle-btn'));
    expect(await screen.findByTestId('markdown-toc-panel')).toBeInTheDocument();

    fireEvent.keyDown(screen.getByTestId('md-toc-item-ov-md-h-1'), { key: 'Escape' });
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    // Code block header shows language badge and copy button copies raw fenced code
    await waitFor(() => {
      expect(screen.getByTestId('md-code-copy-btn')).toBeInTheDocument();
    });
    expect(screen.getByTestId('md-code-lang-badge')).toHaveTextContent('ts');
    fireEvent.click(screen.getByTestId('md-code-copy-btn'));
    expect(writeText).toHaveBeenCalledWith('const x = 1;\n');
    await waitFor(() => expect(screen.getByTestId('md-code-copy-btn')).toHaveTextContent('Copied'));
    writeText.mockRejectedValueOnce(new Error('denied'));
    fireEvent.click(screen.getByTestId('md-code-copy-btn'));
    await waitFor(() => expect(screen.getByTestId('md-code-copy-btn')).toHaveTextContent('Copy failed'));
  });

  it('supports Markdown P0+P1 reader features: frontmatter, alerts, local image lightbox, width modes, TOC filter, in-reader search, print, and truncation banner', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    const searchSpy = vi.spyOn(engineClient, 'textSearch').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      total_lines: 2500,
      file_size: 120_000,
      indexing_complete: true,
      is_markdown: true,
      is_csv: false,
      supported_encodings: ['UTF-8'],
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 2500,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, text: '---', truncated: false, total_line_bytes: 3 },
      ],
    });
    vi.spyOn(engineClient, 'textRenderMarkdown').mockResolvedValue(
      [
        '<div class="ov-md-frontmatter"><dl><div class="ov-md-fm-row"><dt>title</dt><dd>Design Spec</dd></div></dl></div>',
        '<h1 id="ov-md-h-0">Overview</h1>',
        '<p>OmniView supports fast Markdown search and OmniView reader mode.</p>',
        '<div class="ov-md-alert ov-md-alert-tip" data-testid="md-alert-tip" data-md-alert="tip" role="note"><div class="ov-md-alert-title" data-md-alert-title="tip"></div><p>Use Ctrl+F in reader view.</p></div>',
        '<h2 id="ov-md-h-1">Architecture</h2>',
        '<p><img src="omniview-md-rel://images/arch.png" alt="Architecture Diagram" /></p>',
        '<h2 id="ov-md-h-2">Performance</h2>',
        '<table><thead><tr><th>Metric</th><th>Target</th></tr></thead><tbody><tr><td>Cold start</td><td>&lt;300ms</td></tr></tbody></table>',
        '<h2 id="ov-md-h-3">Security</h2>',
        '<div data-testid="md-large-truncated-marker" data-md-truncated="true"></div>',
      ].join(''),
    );
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 2500,
      buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
      sampled: false,
      level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 2500 },
      has_timestamps: false,
      has_stack_traces: false,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(805, 'spec.md', 'md')} />
      </I18nextProvider>,
    );

    // Opens directly in Reader View with reading progress bar, frontmatter card, alert, and truncation banner
    const article = await screen.findByTestId('md-article');
    expect(screen.getByTestId('md-progress-bar')).toBeInTheDocument();
    expect(screen.getByText('Design Spec')).toBeInTheDocument();
    expect(screen.getByText('Use Ctrl+F in reader view.')).toBeInTheDocument();
    // Titles are filled by the hydration effect, which may run just after the article appears.
    await waitFor(() => {
      expect(screen.getByRole('note')).toHaveTextContent(/^TipUse Ctrl\+F/);
    });
    expect(await screen.findByTestId('md-truncated-banner')).toBeInTheDocument();

    // Local relative image hydrated to omniview-asset:// and opens/closes click-to-zoom lightbox
    await waitFor(() => {
      const img = article.querySelector('img');
      expect(img).not.toBeNull();
      expect(img?.getAttribute('src')).toContain('/md-img/805/images/arch.png');
    });
    const imgEl = article.querySelector('img') as HTMLImageElement;
    fireEvent.click(imgEl);
    const lightbox = await screen.findByTestId('md-image-lightbox');
    expect(lightbox).toBeInTheDocument();
    fireEvent.click(lightbox);
    expect(screen.queryByTestId('md-image-lightbox')).not.toBeInTheDocument();

    // Reading width mode toggles cleanly between Standard (768px centered) and Full (100%) with distinct state icons
    const widthBtn = screen.getByTestId('md-width-toggle-btn');
    expect(widthBtn).toHaveAccessibleName('Reading width: Standard (switch to Full)');
    expect(widthBtn).toHaveAttribute('data-width-mode', 'standard');
    expect(widthBtn).toHaveAttribute('aria-pressed', 'false');
    const standardSvgHtml = widthBtn.innerHTML;
    expect(article).toHaveClass('max-w-3xl');

    fireEvent.click(widthBtn);
    expect(article).toHaveClass('max-w-none');
    expect(widthBtn).toHaveAccessibleName('Reading width: Full (switch to Standard)');
    expect(widthBtn).toHaveAttribute('data-width-mode', 'full');
    expect(widthBtn).toHaveAttribute('aria-pressed', 'true');
    expect(widthBtn.innerHTML).not.toBe(standardSvgHtml);

    fireEvent.click(widthBtn);
    expect(article).toHaveClass('max-w-3xl');
    expect(widthBtn).toHaveAttribute('data-width-mode', 'standard');
    expect(widthBtn).toHaveAttribute('aria-pressed', 'false');
    expect(widthBtn.innerHTML).toBe(standardSvgHtml);

    // Print / PDF invokes bounded chunked assembly on truncated large docs (`MD-03`)
    expect(article).toHaveAttribute('data-ov-print-root');
    vi.spyOn(engineClient, 'textMdIndex').mockResolvedValue({
      blocks: [
        {
          block_id: 0,
          byte_start: 0,
          byte_end: 24,
          line_start: 0,
          line_end: 2499,
          estimated_height_px: 400,
          heading_offset: 0,
        },
      ],
      headings: [],
      anchors: [],
      total_lines: 2500,
      total_bytes: 24,
      truncated: false,
      render_epoch: 1,
    });
    vi.spyOn(engineClient, 'textMdRenderChunk').mockResolvedValue({
      block_start: 0,
      block_count: 1,
      render_epoch: 1,
      html: '<p>Full Markdown Print</p>',
      truncated: false,
    });
    let ovPrintDuringPrint: string | undefined;
    printSpy.mockImplementation(() => {
      ovPrintDuringPrint = document.documentElement.dataset.ovPrint;
    });
    getViewportFitController(805)?.print?.();
    await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1));
    expect(ovPrintDuringPrint).toBe('markdown');
    window.dispatchEvent(new Event('afterprint'));
    expect(document.documentElement.dataset.ovPrint).toBeUndefined();

    // TOC filter appears for >= 4 headings and filters items live
    fireEvent.click(screen.getByRole('button', { name: 'Show table of contents' }));
    const tocFilter = screen.getByTestId('md-toc-filter-input');
    fireEvent.change(tocFilter, { target: { value: 'Secur' } });
    expect(screen.getByTestId('md-toc-item-ov-md-h-3')).toBeInTheDocument();
    expect(screen.queryByTestId('md-toc-item-ov-md-h-1')).not.toBeInTheDocument();
    fireEvent.change(tocFilter, { target: { value: '' } });

    // In-reader search highlights matches without leaving Reader View and steps hits on Enter
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = await screen.findByPlaceholderText('Find in document...');
    fireEvent.change(searchInput, { target: { value: 'OmniView' } });
    await waitFor(() => {
      expect(readerHitTexts()).toEqual(['OmniView', 'OmniView']);
      expect(activeReaderHitIndex()).toBe(0);
    });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => expect(activeReaderHitIndex()).toBe(1));
    // Still in Reader View!
    expect(screen.getByTestId('md-article')).toBeInTheDocument();

    // The engine's line hits are only fetched for what shows them: the results drawer and the
    // source view; typing in the reader never starts a full-file search.
    const pause = () => act(() => new Promise((resolve) => setTimeout(resolve, 250)));
    await pause();
    expect(searchSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('search-results-drawer-toggle'));
    await waitFor(() => expect(searchSpy).toHaveBeenCalledTimes(1));
    expect(searchSpy.mock.calls[0][1]).toBe('OmniView');
    fireEvent.click(screen.getByTestId('search-results-drawer-toggle'));
    fireEvent.change(searchInput, { target: { value: 'reader' } });
    await waitFor(() => expect(readerHitTexts()).toEqual(['reader', 'reader']));
    await pause();
    expect(searchSpy).toHaveBeenCalledTimes(1);

    // Clicking "Source" inside the large-file truncation banner switches cleanly to Source view
    fireEvent.click(screen.getByTestId('md-truncated-switch-source-btn'));
    expect(await screen.findByText('---')).toBeInTheDocument();
    // …where the deferred search runs for the current query.
    await waitFor(() => expect(searchSpy).toHaveBeenCalledTimes(2));
    expect(searchSpy.mock.calls[1][1]).toBe('reader');
  });
});

const ALERT_KINDS = ['note', 'tip', 'important', 'warning', 'caution'] as const;

/** Mirrors the structure `render_markdown_safe` emits (see markdown.rs tests). */
const RENDERED_DEFECTS_HTML = [
  '<h1 id="ov-md-h-0" data-md-slug="guide">Guide</h1>',
  '<p>See <a href="#my_section">underscore</a>, <a href="#user-content-usage-1">prefixed</a>, ',
  '<a href="#USAGE">upper</a>, <a href="#blocked-unsafe-url">blocked</a>, <a href="#nowhere">missing</a>, ',
  '<a href="#100%">bad escape</a>, <a href="#root">app id</a>. ',
  'Claim<sup class="ov-md-fnref"><a href="#ov-md-fn-1" id="ov-md-fnref-1" data-md-fnref="1">1</a></sup>.</p>',
  ...ALERT_KINDS.map(
    (kind) =>
      `<div class="ov-md-alert ov-md-alert-${kind}" data-testid="md-alert-${kind}" data-md-alert="${kind}" role="note"><div class="ov-md-alert-title" data-md-alert-title="${kind}"></div><p>${kind} body</p></div>`,
  ),
  '<h2 id="ov-md-h-1" data-md-slug="my_section">my_section</h2>',
  '<h2 id="ov-md-h-2" data-md-slug="usage">Usage</h2>',
  '<h2 id="ov-md-h-3" data-md-slug="usage-1">Usage</h2>',
  '<ul><li><input disabled="" type="checkbox"/>\nTask item</li></ul>',
  '<pre><code>plain block\n</code></pre>',
  '<p><img src="omniview-md-rel://img/100%.png" alt="percent" /></p>',
  '<table><thead><tr><th>Metric</th></tr></thead><tbody><tr><td>value</td></tr></tbody></table>',
  '<section class="ov-md-footnotes" data-testid="md-footnotes"><ol><li id="ov-md-fn-1"><p>Footnote body. ',
  '<a href="#ov-md-fnref-1" class="ov-md-fn-backref" data-md-fn-backref="">↩&#xFE0E;</a></p></li></ol></section>',
].join('');

function renderDefectsPane(i18n: Awaited<ReturnType<typeof initI18nWithManifest>>, docId = 820) {
  return render(
    <I18nextProvider i18n={i18n}>
      <MarkdownViewerPane
        docId={docId}
        html={RENDERED_DEFECTS_HTML}
        fontSize={14}
        widthMode="standard"
        tocOpen={false}
        onTocChange={vi.fn()}
        onAdjustFontSize={vi.fn()}
      />
    </I18nextProvider>,
  );
}

describe('Markdown reader defect fixes', () => {
  it('localizes alert titles, plain-text code badge and footnote labels, and keeps code copy working after a language switch', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const writeText = mockClipboard();
    renderDefectsPane(i18n);

    const titles = ['Note', 'Tip', 'Important', 'Warning', 'Caution'];
    ALERT_KINDS.forEach((kind, idx) => {
      const title = screen.getByTestId(`md-alert-${kind}`).querySelector('.ov-md-alert-title');
      expect(title).toHaveTextContent(titles[idx]);
    });
    expect(screen.getByTestId('md-code-lang-badge')).toHaveTextContent('Plain text');
    expect(screen.getByTestId('md-footnotes')).toHaveAttribute('aria-label', 'Footnotes');
    const backref = screen.getByRole('link', { name: 'Back to reference' });
    expect(backref).toHaveAttribute('title', 'Back to reference');

    await act(async () => {
      await i18n.changeLanguage('zh-CN');
    });
    const zhTitles = ['备注', '提示', '重要', '警告', '注意'];
    ALERT_KINDS.forEach((kind, idx) => {
      const title = screen.getByTestId(`md-alert-${kind}`).querySelector('.ov-md-alert-title');
      expect(title).toHaveTextContent(zhTitles[idx]);
    });
    expect(screen.getByTestId('md-code-lang-badge')).toHaveTextContent('纯文本');
    expect(screen.getByTestId('md-footnotes')).toHaveAttribute('aria-label', '脚注');
    expect(screen.getByRole('link', { name: '返回引用处' })).toBe(backref);

    // The re-run reuses the one existing code header and its copy button still works.
    expect(screen.getAllByTestId('md-code-copy-btn')).toHaveLength(1);
    const copyBtn = screen.getByTestId('md-code-copy-btn');
    expect(copyBtn).toHaveTextContent('复制');
    fireEvent.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith('plain block\n');
  });

  it('follows footnotes, back-links and GitHub-style anchors inside the article without navigating the WebView', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const scrolled: Array<{ el: Element; block: ScrollLogicalPosition | undefined }> = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scrollIntoView(arg?: boolean | ScrollIntoViewOptions) {
      scrolled.push({ el: this, block: typeof arg === 'object' ? arg.block : undefined });
    };
    vi.useFakeTimers();
    const appRoot = document.createElement('div');
    appRoot.id = 'root';
    document.body.appendChild(appRoot);
    try {
      renderDefectsPane(i18n);
      const article = screen.getByTestId('md-article');
      const hashBefore = window.location.hash;
      const clickLink = (name: string) => fireEvent.click(screen.getByRole('link', { name }));

      // Footnote reference -> definition at the end, highlighted until the flash times out.
      expect(clickLink('1')).toBe(false);
      const footnote = article.querySelector('#ov-md-fn-1');
      expect(scrolled.at(-1)).toEqual({ el: footnote, block: 'center' });
      expect(footnote).toHaveClass('ov-md-target-flash');
      act(() => {
        vi.advanceTimersByTime(1700);
      });
      expect(footnote).not.toHaveClass('ov-md-target-flash');

      // Back-link -> the reference it came from.
      expect(clickLink('Back to reference')).toBe(false);
      const reference = article.querySelector('#ov-md-fnref-1');
      expect(scrolled.at(-1)?.el).toBe(reference);
      expect(reference).toHaveClass('ov-md-target-flash');

      // GitHub slugs: underscore, `user-content-` prefix, and case-insensitive fallback.
      clickLink('underscore');
      expect(scrolled.at(-1)).toEqual({ el: article.querySelector('#ov-md-h-1'), block: 'start' });
      clickLink('prefixed');
      expect(scrolled.at(-1)?.el).toBe(article.querySelector('#ov-md-h-3'));
      clickLink('upper');
      expect(scrolled.at(-1)?.el).toBe(article.querySelector('#ov-md-h-2'));

      // Blocked, missing, malformed and out-of-article targets do nothing and never throw.
      const count = scrolled.length;
      for (const name of ['blocked', 'missing', 'bad escape', 'app id']) {
        expect(clickLink(name)).toBe(false);
      }
      expect(scrolled).toHaveLength(count);
      expect(window.location.hash).toBe(hashBefore);
    } finally {
      vi.useRealTimers();
      Element.prototype.scrollIntoView = original;
      appRoot.remove();
    }
  });

  it('keeps enhancing the article when an image path contains a malformed percent escape', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    renderDefectsPane(i18n, 821);
    const article = screen.getByTestId('md-article');
    expect(article.querySelector('img')?.getAttribute('src')).toMatch(/\/md-img\/821\/img\/100%25\.png$/);
    expect(article.querySelector('.ov-md-table-wrap > table')).not.toBeNull();
    expect(article.querySelector('.ov-md-code-wrap > .ov-md-code-header')).not.toBeNull();
  });

  it('resolves anchors only inside the article', () => {
    document.body.innerHTML =
      '<div id="outside"></div><article><h2 id="ov-md-h-0" data-md-slug="caf\u00e9-\u00fcber">Café über</h2><li id="ov-md-fn-2"></li></article>';
    const article = document.querySelector('article') as HTMLElement;
    expect(resolveMarkdownAnchor(article, '#outside')).toBeNull();
    expect(resolveMarkdownAnchor(article, '#ov-md-fn-2')?.id).toBe('ov-md-fn-2');
    expect(resolveMarkdownAnchor(article, '#caf%C3%A9-%C3%BCber')?.id).toBe('ov-md-h-0');
    expect(resolveMarkdownAnchor(article, '#user-content-caf%C3%A9-%C3%BCber')?.id).toBe('ov-md-h-0');
    expect(resolveMarkdownAnchor(article, '#%E4%B8%AD%')).toBeNull();
    expect(resolveMarkdownAnchor(article, BLOCKED_MARKDOWN_HREF)).toBeNull();
    expect(resolveMarkdownAnchor(article, '#')).toBeNull();
    document.body.innerHTML = '';
  });

  it('shows the in-reader highlight cap as N+ with a reader-specific hint', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textSearch').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      total_lines: 1,
      file_size: 12_000,
      indexing_complete: true,
      is_markdown: true,
      is_csv: false,
      supported_encodings: ['UTF-8'],
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [{ line_number: 0, byte_offset: 0, text: 'hit', truncated: false, total_line_bytes: 3 }],
    });
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 1,
      buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
      sampled: false,
      level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 1 },
      has_timestamps: false,
      has_stack_traces: false,
    });
    vi.spyOn(engineClient, 'textRenderMarkdown').mockResolvedValue(
      `<p>${'hit '.repeat(MD_READER_MAX_HITS + 1)}</p>`,
    );

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(822, 'hits.md', 'md')} />
      </I18nextProvider>,
    );
    await screen.findByTestId('md-article');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.change(await screen.findByPlaceholderText('Find in document...'), {
      target: { value: 'hit' },
    });
    await waitFor(() => {
      expect(readerHitTexts()).toHaveLength(MD_READER_MAX_HITS);
    });
    const counter = screen.getByTestId('search-results-count-trigger');
    expect(counter).toHaveTextContent('1 / 2,000 matches+');
    expect(counter).toHaveAttribute(
      'title',
      'Highlighting the first 2,000 matches — refine the search',
    );
    // A heavy page for jsdom: give a busy machine room.
  }, HEAVY_TEST_TIMEOUT_MS);

  it('delegates full-file CSV sort and column stats via text.csv_window for large CSVs', async () => {
    const csvSpy = mockCsvWindow([['Name','Score'],['Bob','20'],['Alice','95']], [0,1,2],5000);
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      total_lines: 5000,
      file_size: 250_000,
      indexing_complete: true,
      is_markdown: false,
      is_csv: true,
      supported_encodings: ['UTF-8'],
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 5000,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, text: 'Name,Score', truncated: false, total_line_bytes: 10 },
        { line_number: 1, byte_offset: 11, text: 'Bob,20', truncated: false, total_line_bytes: 6 },
        { line_number: 2, byte_offset: 18, text: 'Alice,95', truncated: false, total_line_bytes: 8 },
      ],
    });
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 5000,
      buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
      sampled: true,
      level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 5000 },
      has_timestamps: false,
      has_stack_traces: false,
    });

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(823, 'huge.csv', 'csv')} />
      </I18nextProvider>,
    );

    expect(await screen.findByText(/Bob/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Table View' }));
    expect(await screen.findByTestId('csv-sticky-thead')).toBeInTheDocument();
    expect(screen.queryByTestId('csv-sort-window-badge')).not.toBeInTheDocument();

    // Sort by Score ascending -> delegates full-file sort & column stats to engine (no partial-window badge)
    fireEvent.click(await screen.findByTestId('csv-th-1'));
    await waitFor(() => {
      expect(csvSpy).toHaveBeenCalledWith(
        823,
        expect.objectContaining({ sort_col: 1, sort_dir: 'asc', stats_col: 1, has_header: true }),
        expect.any(Number),
        expect.any(AbortSignal),
      );
    });
    expect(screen.queryByTestId('csv-sort-window-badge')).not.toBeInTheDocument();
    expect(screen.getByTestId('csv-col-stats')).toHaveTextContent('Sum 115');
    expect(screen.queryByTestId('csv-col-stats-scope')).not.toBeInTheDocument();

    // Click twice more (desc -> clear) -> engine receives desc then unsorted request
    fireEvent.click(screen.getByTestId('csv-th-1'));
    await waitFor(() => {
      expect(csvSpy).toHaveBeenCalledWith(
        823,
        expect.objectContaining({ sort_col: 1, sort_dir: 'desc', stats_col: 1 }),
        expect.any(Number),
        expect.any(AbortSignal),
      );
    });
    fireEvent.click(screen.getByTestId('csv-th-1'));
    await waitFor(() => {
      const lastArgs = csvSpy.mock.calls.at(-1)?.[1];
      expect(lastArgs?.sort_col).toBeUndefined();
      expect(lastArgs?.sort_dir).toBeUndefined();
    });
    expect(screen.queryByTestId('csv-sort-window-badge')).not.toBeInTheDocument();

    assertNoLayoutViolations();
    unmount();
  });
});
