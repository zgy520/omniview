import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CsvTableView } from '../components/text/CsvTableView';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import { extractCodeOutline } from '../components/text/utils/codeOutline';
import { detectConfigFormat, parseConfigDocument } from '../components/text/utils/configParser';
import { parseProseDocument } from '../components/text/utils/proseChapters';
import { parseXmlDocument } from '../components/text/utils/xmlParser';

function makeTab(docId: number, title: string, ext: string, sizeBytes = 512): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `suite-${docId}`,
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
      size_bytes: sizeBytes,
    },
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    fast_fingerprint: `fp-${docId}`,
    canonical_key: `key-${docId}`,
    identity_verified: true,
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

function mockBasicTextEngine(lines: string[], extra?: { isCsv?: boolean }) {
  vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
  vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
    encoding: 'UTF-8',
    detected_encoding: 'UTF-8',
    total_lines: lines.length,
    file_size: lines.join('\n').length,
    indexing_complete: true,
    is_markdown: false,
    is_csv: Boolean(extra?.isCsv),
    supported_encodings: ['UTF-8'],
  });
  vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
    start_line: 0,
    total_lines: lines.length,
    indexing_complete: true,
    lines: lines.map((text, idx) => ({
      line_number: idx,
      byte_offset: idx * 32,
      text,
      truncated: false,
      total_line_bytes: text.length,
    })),
  });
  vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
    total_lines: lines.length,
    buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
    sampled: false,
    level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: lines.length },
    has_timestamps: false,
    has_stack_traces: false,
  });
}

describe('Text Reading Experience Suite (T1–T4)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      viewerStates: {},
    });
  });

  it('T1: extracts multi-language symbol outlines, renders indent guides, diff tinting, and outline sidebar', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const rustSrc = [
      'pub struct Engine {',
      '    id: u64,',
      '}',
      'impl Engine {',
      '    pub fn run(&self) {',
      '        println!("ok");',
      '    }',
      '}',
    ];
    const syms = extractCodeOutline(rustSrc.join('\n'), 'rust');
    expect(syms.map((s) => `${s.kind}:${s.name}`)).toEqual([
      'struct:Engine',
      'impl:Engine',
      'fn:run',
    ]);

    const diffSyms = extractCodeOutline(
      ['diff --git a/src/app.rs b/src/app.rs', '@@ -1,3 +1,4 @@ fn main()', '-old', '+new'].join(
        '\n',
      ),
      'diff',
    );
    expect(diffSyms.map((s) => s.kind)).toEqual(['file', 'hunk']);

    mockBasicTextEngine(rustSrc);
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(910, 'engine.rs', 'rs')} />
      </I18nextProvider>,
    );

    expect(await screen.findByTestId('code-outline-toggle-btn')).toBeInTheDocument();
    // Indent guide present on indented Rust line. The toolbar renders before the first lines
    // have arrived, so wait for them instead of assuming they are already on screen.
    await waitFor(() => {
      expect(document.querySelector('[data-indent-guide="1"]')).not.toBeNull();
    });

    // Open Symbol Outline sidebar and jump to `run`
    fireEvent.click(screen.getByTestId('code-outline-toggle-btn'));
    expect(await screen.findByTestId('code-outline-panel')).toBeInTheDocument();
    expect(screen.getByTestId('code-outline-item-0')).toHaveTextContent('Engine');
    expect(screen.getByTestId('code-outline-item-4')).toHaveTextContent('run');
  });

  it('T2: parses TOML/YAML/.env configs with lint diagnostics and masks .env secrets by default', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const writeText = mockClipboard();

    expect(detectConfigFormat('toml', 'Cargo.toml')).toBe('toml');
    expect(detectConfigFormat('yml', 'deploy.yml')).toBe('yaml');
    expect(detectConfigFormat('env', '.env.local')).toBe('env');

    const yamlModel = parseConfigDocument(
      ['server:', '  port: 8080', '\thost: localhost', '  port: 9090'].join('\n'),
      'yaml',
    );
    const yamlCodes = yamlModel.diagnostics.map((d) => d.code);
    expect(yamlCodes).toContain('yaml_tab_indent');
    expect(yamlCodes).toContain('duplicate_key');

    const envLines = [
      '# App Settings',
      'APP_ENV=production',
      'OPENAI_API_KEY=sk-live-supersecret-999',
      'DATABASE_PASSWORD="my-db-password"',
    ];
    mockBasicTextEngine(envLines);

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(911, '.env', 'env')} />
      </I18nextProvider>,
    );

    fireEvent.click(await screen.findByTestId('config-view-toggle-btn'));
    expect(await screen.findByTestId('config-structured-view')).toBeInTheDocument();

    // Secret values masked by default, non-secret visible
    expect(screen.getByTestId('cfg-val-1')).toHaveTextContent('production');
    expect(screen.getByTestId('cfg-val-2')).toHaveTextContent('••••••••');
    expect(screen.getByTestId('cfg-val-3')).toHaveTextContent('••••••••');

    // Reveal single secret
    fireEvent.click(screen.getByTestId('cfg-secret-toggle-2'));
    expect(screen.getByTestId('cfg-val-2')).toHaveTextContent('sk-live-supersecret-999');
    expect(screen.getByTestId('cfg-val-3')).toHaveTextContent('••••••••');

    // Copy path
    fireEvent.click(screen.getByTestId('cfg-copy-path-2'));
    expect(writeText).toHaveBeenCalledWith('OPENAI_API_KEY');
  });

  it('T3: parses minified XML into DOM tree with XPath inspector and formatted XML view', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const writeText = mockClipboard();
    const minified =
      '<project><dependencies><dependency><version>1.0</version></dependency><dependency><version>2.5</version></dependency></dependencies></project>';

    const parsed = parseXmlDocument(minified);
    expect(parsed.error).toBeNull();
    expect(parsed.root?.name).toBe('project');
    expect(parsed.prettyXml).toContain('  <dependencies>');
    const secondVersion = parsed.root?.children[0]?.children[1]?.children[0];
    expect(secondVersion?.xpath).toBe('/project/dependencies/dependency[2]/version');
    expect(secondVersion?.source).toEqual({line:0, column:minified.lastIndexOf('<version>')});

    const mixed = parseXmlDocument('<?xml version="1.0"?>\n<!--before--><r>text &amp; more<a/>\n' +
      '<!--<a/>--><![CDATA[<a/>]]><?skip x?>\n  <a attr=">"/></r>');
    const children = mixed.root!.children;
    expect(children.find(node => node.kind === 'text')?.source).toEqual({line:1, column:16});
    expect(children.find(node => node.kind === 'comment')?.source).toEqual({line:2, column:0});
    expect(children.find(node => node.kind === 'cdata')?.source).toEqual({line:2, column:11});
    expect(children.filter(node => node.name === 'a').at(-1)?.source).toEqual({line:3, column:2});
    expect(parseXmlDocument('<!DOCTYPE r><r><a/></r>').root?.source).toBeUndefined();

    const broken = parseXmlDocument('<root><unclosed></root>');
    expect(broken.error).not.toBeNull();

    mockBasicTextEngine([minified]);
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(912, 'pom.xml', 'xml')} />
      </I18nextProvider>,
    );

    fireEvent.click(await screen.findByTestId('xml-tree-toggle-btn'));
    expect(await screen.findByTestId('xml-tree-view')).toBeInTheDocument();
    expect(screen.getByTestId('xml-xpath-value')).toHaveTextContent('/project');

    // Switch to Formatted XML view and copy
    fireEvent.click(screen.getByTestId('xml-submode-formatted'));
    expect(await screen.findByTestId('xml-formatted-pre')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('xml-copy-formatted-btn'));
    expect(writeText).toHaveBeenCalledWith(parsed.prettyXml);
  });

  it('T4: renders plain-text Prose Reader with chapter TOC and upgraded CSV table sort, filter, and column stats', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    const txtLines = [
      '第一章 序幕',
      '　　这是一个宁静的夜晚，星光洒在古老的图书馆屋顶上。',
      '',
      '第二章 出发',
      '　　天亮时分，旅人收拾行囊踏上了新的征途。',
      '',
      'Chapter 3 Horizon',
      'The road stretched far beyond the misty mountains.',
    ];
    const prose = parseProseDocument(txtLines.join('\n'));
    expect(prose.chapters.map((c) => c.title)).toEqual([
      '第一章 序幕',
      '第二章 出发',
      'Chapter 3 Horizon',
    ]);

    mockBasicTextEngine(txtLines);
    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(913, 'story.txt', 'txt')} />
      </I18nextProvider>,
    );

    fireEvent.click(await screen.findByTestId('prose-reader-toggle-btn'));
    expect(await screen.findByTestId('prose-reader-view')).toBeInTheDocument();
    expect(screen.getByTestId('prose-toc-panel')).toBeInTheDocument();
    expect(screen.getByTestId('prose-toc-item-prose-ch-0')).toHaveTextContent('第一章 序幕');
    fireEvent.click(screen.getByTestId('prose-font-toggle'));
    expect(screen.getByTestId('prose-font-toggle')).toHaveTextContent('Sans');
    unmount();

    // CSV Table Upgrade: sorting, filtering, numeric column stats
    const csvLines = [
      { line_number: 0, byte_offset: 0, text: 'Name,Score', truncated: false, total_line_bytes: 10 },
      { line_number: 1, byte_offset: 11, text: 'Bob,10', truncated: false, total_line_bytes: 6 },
      { line_number: 2, byte_offset: 18, text: 'Alice,30', truncated: false, total_line_bytes: 8 },
      { line_number: 3, byte_offset: 27, text: 'Cara,20', truncated: false, total_line_bytes: 7 },
    ];
    render(
      <I18nextProvider i18n={i18n}>
        <CsvTableView records={{rows:csvLines.map((l, i) => ({record:i,line:i,byte_offset:l.byte_offset,cells:l.text.split(','),incomplete:false})),
          header:{record:0,line:0,byte_offset:0,cells:['Name','Score'],incomplete:false}}} />
      </I18nextProvider>,
    );

    // Click Score header -> sorts ascending (10, 20, 30) and shows numeric column stats (Sum 60, Avg 20)
    fireEvent.click(screen.getByTestId('csv-th-1'));
    await waitFor(() => {
      expect(screen.getByTestId('csv-col-stats')).toHaveTextContent('Sum 60');
      expect(screen.getByTestId('csv-col-stats')).toHaveTextContent('Avg 20');
    });

    // Quick row filter narrows rows live
    fireEvent.change(screen.getByTestId('csv-filter-input'), { target: { value: 'Alice' } });
    expect(screen.getByTestId('csv-cell-2-0')).toHaveTextContent('Alice');
    expect(screen.queryByTestId('csv-cell-1-0')).not.toBeInTheDocument();
  });

  it('W4: renders full-file CSV sort status, whole-file column stats with range, budget refusal, and oversized skip badge', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onSortChange = vi.fn();
    const onSelectStatsCol = vi.fn();
    const header = { record: 0, line: 0, byte_offset: 0, cells: ['id', 'score'], incomplete: false };
    const sortedRows = [
      { record: 999_999, line: 999_999, byte_offset: 50_000_000, cells: ['999999', '-42'], incomplete: false },
      { record: 2, line: 2, byte_offset: 32, cells: ['2', '100'], incomplete: false },
    ];

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <CsvTableView
          records={{ header, rows: sortedRows }}
          totalLines={1_000_000}
          skippedOversizedRecords={3}
          sortState={{ colIndex: 1, dir: 'asc' }}
          onSortChange={onSortChange}
          sortStatus="applied"
          externalColStats={{
            col_index: 1,
            non_empty: 999_999,
            unique: 100_000,
            unique_capped: true,
            is_numeric: true,
            sum: 12_345_678,
            avg: 12.35,
            min: -42,
            max: 99_999,
            number_format: 'dot_decimal',
            ambiguous: 0,
            mixed: false,
          }}
          onSelectStatsCol={onSelectStatsCol}
        />
      </I18nextProvider>,
    );

    // Oversized skip warning is shown explicitly
    expect(screen.getByTestId('csv-oversized-skipped')).toHaveTextContent('3 oversized record');
    // Full-file sort does NOT show the old partial-window sort warning
    expect(screen.queryByTestId('csv-sort-window-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('csv-sort-status-badge')).not.toBeInTheDocument();

    // Clicking score header requests full-file stats & toggles sort asc -> desc
    fireEvent.click(screen.getByTestId('csv-th-1'));
    expect(onSelectStatsCol).toHaveBeenCalledWith(1);
    expect(onSortChange).toHaveBeenCalledWith({ colIndex: 1, dir: 'desc' });

    // Whole-file column stats show min/max range, capped unique+, and NO partial-window suffix
    expect(screen.getByTestId('csv-col-stats')).toHaveTextContent('100,000+');
    expect(screen.getByTestId('csv-col-stats-range')).toHaveTextContent('-42');
    expect(screen.getByTestId('csv-col-stats-range')).toHaveTextContent('99,999');
    expect(screen.queryByTestId('csv-col-stats-scope')).not.toBeInTheDocument();

    // Budget exceeded refusal is rendered honestly
    rerender(
      <I18nextProvider i18n={i18n}>
        <CsvTableView
          records={{ header, rows: sortedRows }}
          totalLines={2_000_000}
          sortState={{ colIndex: 1, dir: 'asc' }}
          onSortChange={onSortChange}
          sortStatus="budget_exceeded"
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('csv-sort-status-badge')).toHaveTextContent('budget');
  });
});
