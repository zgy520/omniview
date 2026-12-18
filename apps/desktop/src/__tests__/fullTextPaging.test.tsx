import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, TextLineSlice } from '../types/engine';
import { TextViewer } from '../components/TextViewer';
import { MarkdownViewerPane } from '../components/text/MarkdownViewerPane';
import {
  ENGINE_VIEWPORT_MAX_LINES,
  FullTextStaleError,
  loadFullDocumentText,
} from '../components/text/utils/fullTextLoader';
import { MAX_OUTLINE_ITEMS } from '../components/text/utils/codeOutline';
import { HEAVY_TEST_TIMEOUT_MS } from './support/budgets';
import { mockCsvWindow } from './support/csvWindow';

afterEach(() => {
  vi.restoreAllMocks();
  useAppStore.setState({
    tabs: [],
    activeDocId: null,
    viewerStates: {},
  });
});

function makeTab(docId: number, title: string, ext: string, sizeBytes: number): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `paging-${docId}`,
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
    metadata: { title, mime_or_ext: ext, size_bytes: sizeBytes },
    fast_fingerprint: `fp-paging-${docId}`,
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 1,
  };
}

/**
 * Installs a realistic engine mock whose `textReadViewport` enforces the real Rust
 * 500-line clamp (`clamped_count = line_count.clamp(1, 500)`).
 */
function mockCappedEngine(rawLines: string[], opts?: { isCsv?: boolean; isMarkdown?: boolean }) {
  const bytesPerLine = rawLines.map((l) => l.length + 1);
  const offsets: number[] = [];
  let acc = 0;
  for (const b of bytesPerLine) {
    offsets.push(acc);
    acc += b;
  }

  let activeFilterIndices: number[] = [];

  vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
  vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
    encoding: 'UTF-8',
    detected_encoding: 'UTF-8',
    total_lines: rawLines.length,
    file_size: acc,
    indexing_complete: true,
    is_markdown: Boolean(opts?.isMarkdown),
    is_csv: Boolean(opts?.isCsv),
    supported_encodings: ['UTF-8'],
  });

  const makeSlice = (idx: number): TextLineSlice => ({
    line_number: idx,
    byte_offset: offsets[idx] ?? 0,
    text: rawLines[idx] ?? '',
    truncated: false,
    total_line_bytes: rawLines[idx]?.length ?? 0,
  });

  const viewportSpy = vi
    .spyOn(engineClient, 'textReadViewport')
    .mockImplementation(async (_docId, startLine, lineCount) => {
      const clamped = Math.max(1, Math.min(lineCount, ENGINE_VIEWPORT_MAX_LINES));
      const end = Math.min(rawLines.length, startLine + clamped);
      const lines: TextLineSlice[] = [];
      for (let i = startLine; i < end; i += 1) {
        lines.push(makeSlice(i));
      }
      return {
        start_line: startLine,
        total_lines: rawLines.length,
        indexing_complete: true,
        lines,
      };
    });

  const filterApplySpy = vi
    .spyOn(engineClient, 'textFilterApply')
    .mockImplementation(async (_docId, query) => {
      const needle = (query.include ?? '').trim().toLowerCase();
      if (!needle) {
        activeFilterIndices = [];
        return {
          active: false,
          matched_lines: rawLines.length,
          total_lines: rawLines.length,
          scanned_lines: rawLines.length,
          level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 0 },
          truncated: false,
          attached_stack_lines: 0,
          scanning: false,
        };
      }
      activeFilterIndices = [];
      for (let i = 0; i < rawLines.length; i += 1) {
        if (rawLines[i].toLowerCase().includes(needle)) {
          activeFilterIndices.push(i);
        }
      }
      return {
        active: true,
        matched_lines: activeFilterIndices.length,
        total_lines: rawLines.length,
        scanned_lines: rawLines.length,
        level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 0 },
        truncated: false,
        attached_stack_lines: 0,
        scanning: false,
      };
    });

  vi.spyOn(engineClient, 'textReadFilteredViewport').mockImplementation(
    async (_docId, startIndex, lineCount) => {
      const clamped = Math.max(1, Math.min(lineCount, ENGINE_VIEWPORT_MAX_LINES));
      const slice = activeFilterIndices.slice(startIndex, startIndex + clamped);
      return {
        start_index: startIndex,
        total_matched: activeFilterIndices.length,
        total_lines: rawLines.length,
        lines: slice.map((idx) => makeSlice(idx)),
      };
    },
  );

  return { fileSize: acc, viewportSpy, filterApplySpy };
}

describe('Full-text views past the 500-line viewport cap (no silent truncation)', () => {
  it('pages a 602-line valid JSON without false repair and exposes JSON_TAIL_MARKER', async () => {
    const jsonLines: string[] = ['['];
    for (let i = 0; i < 599; i += 1) {
      jsonLines.push(`  {"id": ${i}, "label": "row-${i}"},`);
    }
    jsonLines.push('  {"id": 599, "label": "JSON_TAIL_MARKER"}');
    jsonLines.push(']');
    expect(jsonLines.length).toBe(602);

    const { fileSize } = mockCappedEngine(jsonLines);
    const i18n = await initI18nWithManifest(undefined, undefined, 'zh-CN');

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(901, 'data.json', 'json', fileSize)} />
      </I18nextProvider>,
    );

    const toggleBtn = await screen.findByTestId('json-tree-toggle-btn');
    fireEvent.click(toggleBtn);

    await waitFor(() => {
      expect(screen.getByTestId('json-tree-view')).toBeInTheDocument();
    });
    // Must parse cleanly without any bogus repair banner
    expect(screen.queryByTestId('json-repair-banner')).not.toBeInTheDocument();

    // Filter the tree for JSON_TAIL_MARKER at line 601 -> must be found in the parsed AST
    fireEvent.change(screen.getByTestId('json-tree-filter-input'), {
      target: { value: 'JSON_TAIL_MARKER' },
    });
    await waitFor(() => {
      expect(screen.getByTestId('json-tree-view')).toHaveTextContent('JSON_TAIL_MARKER');
    });
  });

  it('pages a 703-line valid XML cleanly and localizes real XML parse errors without raw English', async () => {
    const xmlLines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', '<catalog>'];
    for (let i = 0; i < 699; i += 1) {
      xmlLines.push(`  <item id="${i}">entry-${i}</item>`);
    }
    xmlLines.push('  <item id="tail">XML_TAIL_MARKER</item>');
    xmlLines.push('</catalog>');
    expect(xmlLines.length).toBe(703);

    const { fileSize } = mockCappedEngine(xmlLines);
    const i18n = await initI18nWithManifest(undefined, undefined, 'zh-CN');

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(902, 'catalog.xml', 'xml', fileSize)} />
      </I18nextProvider>,
    );

    fireEvent.click(await screen.findByTestId('xml-tree-toggle-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('xml-tree-view')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('xml-parse-error')).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId('xml-filter-input'), {
      target: { value: 'XML_TAIL_MARKER' },
    });
    await waitFor(() => {
      expect(screen.getByTestId('xml-tree-view')).toHaveTextContent('XML_TAIL_MARKER');
    });
    unmount();

    // Now test a genuinely malformed XML in zh-CN: error must come from locale dictionary, not browser DOMParser English
    const brokenXml = ['<root>', '  <broken>', '</root>'];
    const brokenMock = mockCappedEngine(brokenXml);
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(903, 'broken.xml', 'xml', brokenMock.fileSize)} />
      </I18nextProvider>,
    );
    fireEvent.click(await screen.findByTestId('xml-tree-toggle-btn'));
    const errBox = await screen.findByTestId('xml-parse-error');
    const detail = screen.getByTestId('xml-parse-error-detail').textContent ?? '';
    expect(errBox).toHaveTextContent('XML 格式解析失败');
    expect(detail).not.toMatch(/Unexpected end of stream|error on line|parsererror/i);
    expect(detail).toMatch(/源码视图/);
    // Two full XML tree renders (~3 s normally): give a busy machine room.
  }, HEAVY_TEST_TIMEOUT_MS);

  it('pages a 2,809-line Rust file for Code Outline, reaches past line 500, and flags symbol cap honestly', async () => {
    // 700 functions across 2,809 lines (1 function every 4 lines, plus tail lines)
    const rustLines: string[] = [];
    for (let i = 0; i < 700; i += 1) {
      rustLines.push(`pub fn sym_${i}() -> usize {`);
      rustLines.push(`    let v = ${i};`);
      rustLines.push('    v + 1');
      rustLines.push('}');
    }
    while (rustLines.length < 2809) {
      rustLines.push('// trailing comment');
    }
    expect(rustLines.length).toBe(2809);

    const { fileSize } = mockCappedEngine(rustLines);
    const i18n = await initI18nWithManifest(undefined, undefined, 'zh-CN');

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(904, 'big.rs', 'rs', fileSize)} />
      </I18nextProvider>,
    );

    fireEvent.click(await screen.findByTestId('code-outline-toggle-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('code-outline-panel')).toBeInTheDocument();
      // Must have scanned far beyond the first 500 lines (where only 125 functions lived)
      expect(screen.getByTestId('code-outline-item-2396')).toHaveTextContent('sym_599');
    });
    // Because 700 > MAX_OUTLINE_ITEMS (600), the truncation disclosure banner must appear
    expect(screen.getByTestId('code-outline-truncated')).toHaveTextContent(String(MAX_OUTLINE_ITEMS));
  });

  it('pages an 850-line prose file so line 820 marker and full-document word count are accurate', async () => {
    const proseLines: string[] = [];
    for (let i = 0; i < 850; i += 1) {
      if (i === 819) {
        proseLines.push('PROSE_TAIL_MARKER 这是位于第 820 行的文末段落。');
      } else {
        proseLines.push(`第 ${i + 1} 段正文内容用于验证全文分页加载不会被五百行视口截断。`);
      }
    }
    expect(proseLines.length).toBe(850);

    const { fileSize } = mockCappedEngine(proseLines);
    const i18n = await initI18nWithManifest(undefined, undefined, 'zh-CN');

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(905, 'novel.txt', 'txt', fileSize)} />
      </I18nextProvider>,
    );

    fireEvent.click(await screen.findByTestId('prose-reader-toggle-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('prose-reader-view')).toHaveTextContent('PROSE_TAIL_MARKER');
    });
    // Total non-whitespace chars across 850 lines is > 25,000; first 500 lines alone would be < 16,500
    const statsText = screen.getByTestId('prose-reader-view').textContent ?? '';
    const charMatch = /([\d,]+)\s*字/.exec(statsText);
    expect(charMatch).not.toBeNull();
    const reportedChars = Number((charMatch?.[1] ?? '0').replace(/,/g, ''));
    expect(reportedChars).toBeGreaterThan(22_000);
  });

  it.each([[906, ','], [907, ';']] as const)('filters 801-line CSV document %i (%j) across the entire file and shows an explicit empty state on 0 matches', async (docId, delimiter) => {
    const csvLines: string[] = [['id', 'name', 'note'].join(delimiter)];
    for (let i = 1; i <= 799; i += 1) {
      csvLines.push([i, `row-${i}`, 'normal'].join(delimiter));
    }
    csvLines.push(['800', 'tail-row', 'CSV_TAIL_MARKER'].join(delimiter));
    expect(csvLines.length).toBe(801);

    const { fileSize } = mockCappedEngine(csvLines, { isCsv: true });
    mockCsvWindow(csvLines.map(line=>line.split(delimiter)));
    const prefixRead = vi.spyOn(engineClient, 'textReadLines');
    const i18n = await initI18nWithManifest(undefined, undefined, 'zh-CN');

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(docId, `records-${docId}.csv`, 'csv', fileSize)} />
      </I18nextProvider>,
    );

    // Switch to CSV table view
    expect(await screen.findByText('row-1')).toHaveAttribute('data-csv-col', '1');
    const csvBtn = await screen.findByRole('button', { name: i18n.t('text_viewer.mode_csv_table') });
    fireEvent.click(csvBtn);
    await screen.findByTestId('csv-table-view');

    // Filter for line 800 (well outside the initial viewport)
    fireEvent.change(screen.getByTestId('csv-filter-input'), {
      target: { value: 'CSV_TAIL_MARKER' },
    });
    await waitFor(() => {
      expect(screen.getByTestId('csv-cell-800-2')).toHaveTextContent('CSV_TAIL_MARKER');
    });
    expect(screen.getByTestId('csv-filter-status')).toHaveTextContent('1 / 800');

    // Filter for a non-existent string -> must render explicit empty state, never a blank table
    fireEvent.change(screen.getByTestId('csv-filter-input'), {
      target: { value: 'ABSOLUTELY_NOT_FOUND_999' },
    });
    await waitFor(() => {
      expect(screen.getByTestId('csv-filter-empty')).toBeInTheDocument();
    });
    expect(screen.getByTestId('csv-filter-status')).toHaveTextContent('0 / 800');
    expect(prefixRead).not.toHaveBeenCalled();
  });

  it('shows the real preview line count from data-md-preview-lines on Markdown truncation banner', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'zh-CN');
    render(
      <I18nextProvider i18n={i18n}>
        <MarkdownViewerPane
          docId={907}
          html={
            '<h1>EarlyBig</h1><h1>MID400</h1><div data-testid="md-large-truncated-marker" data-md-truncated="true" data-md-preview-lines="1850"></div>'
          }
          fontSize={14}
          widthMode="standard"
          tocOpen={true}
          onTocChange={() => {}}
          onAdjustFontSize={() => {}}
        />
      </I18nextProvider>,
    );
    const banner = await screen.findByTestId('md-truncated-banner');
    expect(banner).toHaveTextContent('1,850');
  });

  it('loadFullDocumentText enforces line budget, resolves truncated lines, and respects staleness', async () => {
    // 1) Over line budget -> too_large without fetching any page
    const vpSpy = vi.spyOn(engineClient, 'textReadViewport');
    const overBudget = await loadFullDocumentText(1, 60_000, {
      maxLines: 50_000,
      maxLineBytes: 1024,
      maxCols: 8192,
    });
    expect(overBudget).toEqual({ status: 'too_large', totalLines: 60_000 });
    expect(vpSpy).not.toHaveBeenCalled();

    // 2) Truncated single line resolved cleanly via textReadFullLine
    vpSpy.mockResolvedValueOnce({
      start_line: 0,
      total_lines: 2,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, text: 'short', truncated: false, total_line_bytes: 5 },
        { line_number: 1, byte_offset: 6, text: 'cut', truncated: true, total_line_bytes: 120 },
      ],
    });
    vi.spyOn(engineClient, 'textReadFullLine').mockResolvedValueOnce({
      line_number: 1,
      byte_offset: 6,
      text: 'full-long-line',
      truncated: false,
      total_line_bytes: 14,
    });
    const resolved = await loadFullDocumentText(2, 2, {
      maxLines: 100,
      maxLineBytes: 1024,
      maxCols: 8192,
    });
    expect(resolved).toEqual({
      status: 'complete',
      text: 'short\nfull-long-line',
      totalLines: 2,
    });

    // 3) Stale guard aborts cleanly
    vpSpy.mockResolvedValueOnce({
      start_line: 0,
      total_lines: 2,
      indexing_complete: true,
      lines: [],
    });
    await expect(
      loadFullDocumentText(3, 2, {
        maxLines: 100,
        maxLineBytes: 1024,
        maxCols: 8192,
        isStale: () => true,
      }),
    ).rejects.toBeInstanceOf(FullTextStaleError);
  });
});
