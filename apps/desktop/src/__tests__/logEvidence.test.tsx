import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initI18nWithManifest } from '../i18n';
import { LogInspectorDrawer } from '../components/text/LogInspectorDrawer';
import { SearchResultsDrawer } from '../components/text/SearchResultsDrawer';
import { ExportExcerptDialog } from '../components/text/ExportExcerptDialog';
import { buildExcerptPayload } from '../components/text/excerptPayload';
import { engineClient } from '../services/engineClient';
import type { TextLineSlice } from '../types/engine';

const line = (line_number: number, text: string, truncated = false): TextLineSlice => ({
  line_number, text, truncated, byte_offset: 0, total_line_bytes: text.length,
});
const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
function mockClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  return writeText;
}
afterEach(() => {
  vi.restoreAllMocks();
  if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
  else Reflect.deleteProperty(navigator, 'clipboard');
});

describe('LOG-25/26 evidence and long-line investigation', () => {
  it('finds a field without horizontal scrolling and copies the exact value rather than a rounded JSON number', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const write = mockClipboard();
    const raw = '{"payId":90071992547409931234,"details":{"amount":0.12000000000000000001},"note":"exact \\n value","longArray":[90071992547409931234, 2]}';
    render(<I18nextProvider i18n={i18n}><LogInspectorDrawer docId={5} line={line(900, raw)} sourceTitle="payments.log" sourceUri="file:///D:/payments.log"
      onClose={vi.fn()} onIncludeField={vi.fn()} onExcludeField={vi.fn()} onHighlightField={vi.fn()} /></I18nextProvider>);
    fireEvent.change(screen.getByTestId('inspector-field-search'), { target: { value: 'payId' } });
    expect(screen.queryByText('details.amount')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('inspector-copy-field-payId'));
    await waitFor(() => expect(write).toHaveBeenLastCalledWith('90071992547409931234'));
    fireEvent.change(screen.getByTestId('inspector-field-search'), { target: { value: 'amount' } });
    fireEvent.click(screen.getByTestId('inspector-copy-field-details.amount'));
    await waitFor(() => expect(write).toHaveBeenLastCalledWith('0.12000000000000000001'));
    fireEvent.change(screen.getByTestId('inspector-field-search'), { target: { value: 'longArray' } });
    fireEvent.click(screen.getByTestId('inspector-copy-field-longArray'));
    await waitFor(() => expect(write).toHaveBeenLastCalledWith('[90071992547409931234, 2]'));
    fireEvent.click(screen.getByTestId('inspector-copy-evidence'));
    await waitFor(() => expect(write).toHaveBeenLastCalledWith('file:///D:/payments.log\nL901 | ' + raw));
  });

  it('disables field and source evidence actions while the truncated line is not complete', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const write = mockClipboard();
    vi.spyOn(engineClient, 'textReadFullLine').mockResolvedValue(line(4, 'traceId=A payId=B', true));
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue(undefined);
    render(<I18nextProvider i18n={i18n}><LogInspectorDrawer docId={5} line={line(4, 'traceId=A payId=B', true)}
      onTrace={vi.fn()} onClose={vi.fn()} onIncludeField={vi.fn()} onExcludeField={vi.fn()} onHighlightField={vi.fn()} /></I18nextProvider>);
    await screen.findByTestId('inspector-incomplete');
    expect(screen.getByTestId('inspector-copy-field-payId')).toBeDisabled();
    expect(screen.getByTestId('trace-traceId')).toBeDisabled();
    expect(screen.getByTestId('inspector-copy-evidence')).toBeDisabled();
    fireEvent.click(screen.getByTestId('inspector-copy-field-payId'));
    expect(write).not.toHaveBeenCalled();
  });

  it('fetches a deep hit by exact byte anchor, shows a bounded excerpt, and copies selected evidence only if complete', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'textReadLines').mockResolvedValue([
      line(10, 'prefix '.repeat(2000), true),
      line(20, '2026-12-04T10:25:00Z hit'),
    ]);
    const around = 'near hit end';
    const full = vi.spyOn(engineClient, 'textReadFullLine').mockResolvedValue({
      ...line(10, around, true), clipped_start: true, highlight_range: [5, 8],
    });
    const write = mockClipboard();
    const excerpt = vi.spyOn(engineClient, 'textBuildExcerpt')
      .mockResolvedValueOnce({ content: 'incomplete', line_count: 2, redacted_count: 0, truncated: true })
      .mockResolvedValueOnce({ content: 'L11 | hit\nL21 | hit', line_count: 2, redacted_count: 0, truncated: false });
    const jump = vi.fn();
    render(<I18nextProvider i18n={i18n}><SearchResultsDrawer open docId={7} sourceTitle="logs.log" sourceUri="file:///D:/logs.log" cacheResetKey="a"
      groupedHits={[{ lineNumber: 10, hitCount: 1, firstHitIndex: 0, firstHitStartByte: 45000, firstHitEndByte: 45003 },
        { lineNumber: 20, hitCount: 1, firstHitIndex: 1, firstHitStartByte: 90000, firstHitEndByte: 90003 }]}
      totalRawHits={2} activeLineNumber={10} scanning={false} query="hit" caseSensitive useRegex={false}
      onJumpLine={jump} onFocusEditor={vi.fn()} onStopScan={vi.fn()} onClose={vi.fn()} /></I18nextProvider>);
    const row = await screen.findByTestId('search-result-row-10');
    await waitFor(() => expect(row.querySelector('mark')).toHaveTextContent('hit'));
    expect(row).toHaveTextContent('…near hit end…');
    expect(full).toHaveBeenCalledWith(7, 10, 768, expect.objectContaining({ aroundByte: 45000, aroundEndByte: 45003 }));
    fireEvent.click(row);
    expect(jump).toHaveBeenCalledWith(10, 0);
    fireEvent.click(screen.getByTestId('search-evidence-select-10'));
    fireEvent.click(screen.getByTestId('search-evidence-select-20'));
    expect(jump).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('search-copy-evidence'));
    expect(await screen.findByTestId('search-evidence-status')).toHaveTextContent('nothing copied');
    expect(write).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('search-copy-evidence'));
    await waitFor(() => expect(write).toHaveBeenCalledWith('file:///D:/logs.log\nL11 | hit\nL21 | hit'));
    expect(excerpt).toHaveBeenLastCalledWith(7, 'bookmarks', [10, 20], false, 10000,
      expect.objectContaining({ include_line_numbers: true, context_radius: 0 }));
  });

  it('explains bookmark and span scope, previews actual output and discards outdated previews', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const preview = vi.fn().mockResolvedValue({ content: 'L1 | line', line_count: 1, redacted_count: 0, truncated: true, partial_lines: 1 });
    const props = { open: true, defaultSource: 'bookmarks' as const, bookmarkCount: 2,
      bookmarkLines: [0, 140340], totalLines: 200000, indexingComplete: true,
      bookmarkSpanRange: '#1 ~ #140341', bookmarkSpanLines: 140341, statusMessage: null,
      bookmarkPreviewVersion: Symbol(), onPreview: preview, onCopy: vi.fn(), onSave: vi.fn(), onClose: vi.fn() };
    const { rerender } = render(<I18nextProvider i18n={i18n}><ExportExcerptDialog {...props}/></I18nextProvider>);
    const dialog = screen.getByTestId('export-excerpt-dialog');
    expect(within(dialog).getByTestId('export-scope-description')).toHaveTextContent('2 source lines');
    fireEvent.click(within(dialog).getByTestId('export-context-5'));
    expect(within(dialog).getByTestId('export-scope-description')).toHaveTextContent('17 source lines');
    fireEvent.click(within(dialog).getByTestId('export-source-bookmark-span'));
    expect(within(dialog).getByTestId('export-scope-limit-warning')).toHaveTextContent('later marked evidence may be omitted');
    fireEvent.click(within(dialog).getByTestId('export-preview-btn'));
    expect(await within(dialog).findByTestId('export-preview')).toHaveTextContent('L1 | line');
    expect(within(dialog).getByTestId('export-preview-limit')).toHaveTextContent('1 lines truncated');
    fireEvent.click(within(dialog).getByTestId('export-format-markdown'));
    expect(within(dialog).queryByTestId('export-preview')).not.toBeInTheDocument();
    let resolve!: (v: Awaited<ReturnType<typeof preview>>) => void;
    preview.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    fireEvent.click(within(dialog).getByTestId('export-preview-btn'));
    rerender(<I18nextProvider i18n={i18n}><ExportExcerptDialog {...props} bookmarkPreviewVersion={Symbol()}/></I18nextProvider>);
    await act(async () => resolve({ content: 'stale', line_count: 1, redacted_count: 0, truncated: false }));
    expect(within(dialog).queryByText('stale')).not.toBeInTheDocument();
  });

  it('LOG-47: blocks bookmark evidence export while carried bookmarks need review', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onPreview = vi.fn(); const onCopy = vi.fn(); const onSave = vi.fn();
    render(<I18nextProvider i18n={i18n}><ExportExcerptDialog open defaultSource="bookmarks" bookmarkCount={2}
      bookmarkLines={[0, 10]} bookmarkSpanRange="#1 ~ #11" bookmarkSpanLines={11} bookmarksNeedReview={1}
      statusMessage={null} onPreview={onPreview} onCopy={onCopy} onSave={onSave} onClose={vi.fn()} /></I18nextProvider>);
    const dialog = screen.getByTestId('export-excerpt-dialog');
    expect(within(dialog).getByTestId('export-blocked-msg')).toHaveTextContent('need review');
    for (const id of ['export-preview-btn', 'export-copy-btn', 'export-save-btn'])
      expect(within(dialog).getByTestId(id)).toBeDisabled();
    fireEvent.click(within(dialog).getByTestId('export-source-bookmark-span'));
    expect(within(dialog).getByTestId('export-copy-btn')).toBeDisabled();
    expect(within(dialog).getByTestId('export-blocked-msg')).toHaveTextContent('need review');
    // Filtered source stays available, but the excluded unreviewed
    // bookmarks are announced rather than skipped silently.
    fireEvent.click(within(dialog).getByTestId('export-source-filtered'));
    expect(within(dialog).getByTestId('export-copy-btn')).not.toBeDisabled();
    expect(within(dialog).getByTestId('export-review-excluded-msg')).toHaveTextContent('excluded from this export');
    expect(onPreview).not.toHaveBeenCalled(); expect(onCopy).not.toHaveBeenCalled(); expect(onSave).not.toHaveBeenCalled();
  });
});

describe('LOG-47 unified excerpt assembly', () => {
  it('never assembles unreviewed bookmark lines or notes, for any source', () => {
    const bookmarks = [
      { lineNumber: 2, note: 'confirmed fault', tsMs: 1_000 },
      { lineNumber: 7, note: 'old fault description', tsMs: 2_000, needsReview: true },
      { lineNumber: 9, note: 'later confirmed', tsMs: 4_000 },
    ];
    for (const source of ['filtered', 'bookmarks', 'bookmark_span'] as const) {
      const payload = buildExcerptPayload(bookmarks, {
        source, sanitize: true, contextRadius: 0, includeLineNumbers: true, format: 'markdown',
      }, 'live.log', 'base');
      expect(payload.lines).toEqual([2, 9]);
      expect(payload.options.bookmark_meta).toEqual([
        { line_number: 2, note: 'confirmed fault', delta_label: 'base' },
        expect.objectContaining({ line_number: 9, note: 'later confirmed' }),
      ]);
      expect(JSON.stringify(payload)).not.toContain('old fault description');
    }
  });
});
