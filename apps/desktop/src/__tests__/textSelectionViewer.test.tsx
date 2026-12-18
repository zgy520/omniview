import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, TextDocumentInfo, TextLineSlice } from '../types/engine';

function line(n: number, text: string, options?: Partial<TextLineSlice>): TextLineSlice {
  return { line_number: n, byte_offset: n * 100, text, truncated: false, total_line_bytes: text.length, ...options };
}

function content(n: number) {
  return screen.getByTestId(`log-line-${n}`).querySelector<HTMLElement>('[data-source-content]')!;
}

function select(a: Node, start: number, b: Node, end: number) {
  document.getSelection()!.setBaseAndExtent(a, start, b, end);
  fireEvent(document, new Event('selectionchange'));
}

async function setup(rows: TextLineSlice[], ext = 'txt', ending: TextDocumentInfo['line_ending'] = 'lf') {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const tab: DocOpenResponse = {
    doc_id: 740, file_id: 'test-740', uri: `file:///sample.${ext}`, viewer_kind: 'text',
    capabilities: { read: true, search: true, outline: false, text_extract: true, edit: false, export: false },
    metadata: { title: `sample.${ext}`, mime_or_ext: ext, size_bytes: 104857600 },
    fast_fingerprint: 'test', canonical_key: null, identity_verified: false, last_anchor: null, zoom_scale: 1, view_state: null, open_ms: 1,
  };
  const info: TextDocumentInfo = {
    encoding: 'UTF-8', detected_encoding: 'UTF-8', supported_encodings: ['UTF-8', 'GB18030'],
    total_lines: 1000000, indexing_complete: true, is_markdown: false, is_csv: false,
    file_size: 104857600, line_ending: ending,
  };
  vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue(info);
  vi.spyOn(engineClient, 'textSetEncoding').mockResolvedValue({ ...info, encoding: 'GB18030' });
  const read = vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_, start) => ({
    start_line: start, total_lines: info.total_lines, indexing_complete: true,
    lines: start ? [line(start, 'another page')] : rows,
  }));
  vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
  vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
    total_lines: info.total_lines, sampled: false, buckets: [],
    level_counts: { error: ext === 'log' ? 2 : 0, warn: 0, info: 0, debug: 0, other: 0 },
    has_timestamps: false, has_stack_traces: ext === 'log',
  });
  render(<I18nextProvider i18n={i18n}><TextViewer tab={tab} /></I18nextProvider>);
  await screen.findByTestId('log-line-0');
  return { read, status: () => screen.getByTestId('text-source-position') };
}

describe('source selection in the viewer status bar', () => {
  beforeEach(() => {
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {}, lastError: null });
  });
  afterEach(() => {
    document.getSelection()?.removeAllRanges();
    vi.restoreAllMocks();
  });

  it.each(['lf', 'crlf', 'cr'] as const)('treats %s as one logical break and preserves counts across soft wraps', async (ending) => {
    const { read, status } = await setup([line(0, 'ABC'), line(1, 'DEF')], 'txt', ending);
    const calls = read.mock.calls.length;
    select(content(0), 0, content(1), 1);
    await waitFor(() => expect(status()).toHaveAccessibleName(/Ln 2, Col 4 · 2 lines · 7 characters selected/));
    expect(read).toHaveBeenCalledTimes(calls);
    fireEvent.click(screen.getByTestId('text-wrap-toggle-btn'));
    select(content(1), 1, content(0), 0);
    await waitFor(() => expect(status()).toHaveAccessibleName(/Ln 1, Col 1 · 2 lines · 7 characters selected/));
    select(content(1).firstChild!, 2, content(1).firstChild!, 2);
    await waitFor(() => expect(status()).toHaveAccessibleName(/Ln 2, Col 3 · Columns/));
    expect(status()).not.toHaveTextContent('selected');
    const gutter = screen.getByTestId('bookmark-toggle-0');
    select(gutter, 0, gutter, 1);
    await waitFor(() => expect(status()).toHaveAccessibleName(/^Ln 1 · Columns/));
  });

  it('keeps the native selection and active end when occurrence highlighting rewrites the tokens', async () => {
    const { status } = await setup([line(0, 'hello hello')]);
    const leaf = content(0).firstChild!;
    select(leaf, 11, leaf, 6);
    fireEvent.mouseUp(leaf.parentElement!);
    expect(screen.getAllByTestId('word-occurrence-hit')).toHaveLength(2);
    expect(document.getSelection()?.toString()).toBe('hello');
    await waitFor(() => expect(status()).toHaveAccessibleName(/Ln 1, Col 7 · 5 characters selected/));
    select(content(0), 0, content(0), content(0).childNodes.length);
    fireEvent.mouseUp(content(0));
    expect(document.getSelection()?.toString()).toBe('hello hello');
    await waitFor(() => expect(status()).toHaveAccessibleName(/Ln 1, Col 12 · 11 characters selected/));
  });

  it('drops virtualized endpoints, even without another pointer event', async () => {
    const { status } = await setup([line(0, 'A中😀'), line(1, 'abc')]);
    select(content(0), 0, content(0), 1);
    await waitFor(() => expect(status()).toHaveTextContent('3 characters selected'));
    fireEvent.wheel(screen.getByTestId('text-virtual-scroller'), { deltaY: 100, deltaMode: 0 });
    await screen.findByText('another page');
    await waitFor(() => expect(status()).not.toHaveTextContent('selected'));
  });

  it('coalesces drag events and cancels an unfinished count when the range changes', async () => {
    const { status } = await setup([line(0, 'a'.repeat(100000)), line(1, '中')]);
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((fn) => frames.push(fn));
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock += 3);
    select(content(0), 0, content(0), 1);
    select(content(0), 0, content(1), 1);
    expect(frames).toHaveLength(1);
    act(() => frames.shift()!(0));
    expect(frames).toHaveLength(1);
    expect(status()).not.toHaveTextContent('selected');
    select(content(1), 0, content(1), 1);
    act(() => frames.shift()!(16));
    expect(frames).toHaveLength(0);
    expect(status()).toHaveAccessibleName(/Ln 2, Col 2 · 1 character selected/);
  });

  it('uses the newly loaded tail and skips the load-more button and syntax markup', async () => {
    const { status } = await setup([line(0, '  const a', { truncated: true }), line(1, 'ok')], 'ts');
    vi.spyOn(engineClient, 'textReadLines').mockResolvedValue([line(0, ' = 1;')]);
    select(content(0), 0, content(1), content(1).childNodes.length);
    await waitFor(() => expect(status()).toHaveAccessibleName(/Visible part only · 2 lines · 12 characters selected/));
    fireEvent.click(screen.getByTestId('line-load-more-0'));
    await waitFor(() => expect(content(0)).toHaveTextContent('const a = 1;'));
    select(content(0), 0, content(1), content(1).childNodes.length);
    await waitFor(() => expect(status()).toHaveAccessibleName(/Ln 2, Col 3 · 2 lines · 17 characters selected/));
  });

  it('omits absolute columns inside a clipped line and clears counts on encoding change', async () => {
    const { status } = await setup([line(0, 'abc', { truncated: true }), line(1, '中😀', { clipped_start: true })]);
    select(content(0), 0, content(1), 1);
    await waitFor(() => expect(status()).toHaveAccessibleName(/Ln 2 · Visible part only · 2 lines · 6 characters selected/));
    select(content(1), 0, content(1), 1);
    await waitFor(() => expect(status()).toHaveAccessibleName(/Ln 2 · 2 characters selected/));
    fireEvent.change(screen.getByTestId('status-encoding-select'), { target: { value: 'GB18030' } });
    await waitFor(() => expect(screen.getByTestId('status-encoding-select')).toHaveValue('GB18030'));
    expect(status()).not.toHaveTextContent('selected');
  });

  it('counts only filtered records using original line numbers and excludes hidden stack members', async () => {
    const rows = [line(0, 'ERROR'), line(1, '  at example.run()'), line(5, 'ERROR')];
    vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true, matched_lines: 3, scanned_lines: 6, truncated: false, scanning: false,
      attached_stack_lines: 1, level_counts: { error: 2, warn: 0, info: 0, debug: 0, other: 1 },
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0, total_matched: 3, total_lines: 6, lines: rows,
    });
    const { status } = await setup(rows, 'log');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(await screen.findByTestId('level-facet-error'));
    await screen.findByTestId('jump-source-5');
    select(content(0), 0, content(5), 1);
    await waitFor(() => expect(status()).toHaveAccessibleName(/Ln 6, Col 6 · Filtered · 3 lines/));
    fireEvent.click(screen.getByTestId('stack-fold-toggle-0'));
    await screen.findByTestId('stack-folded-badge-0');
    await waitFor(() => expect(status()).toHaveAccessibleName(/Visible part only · Filtered · 2 lines · 11 characters selected/));
  });
});
