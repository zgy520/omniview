import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import {
  highlightTextSegments,
  highlightTextSegmentsMulti,
} from '../components/text/utils/logHighlight';
import { isValidReaderRegex } from '../components/text/utils/readerSearch';
import { buildCenteredSnippet } from '../components/text/utils/searchHistory';
import { compileUserRegex } from '../utils/userRegex';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, EngineEventPayload } from '../types/engine';

const baseTxtTab: DocOpenResponse = {
  doc_id: 401,
  file_id: 'file-t1',
  uri: 'file:///D:/data/huge.json',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'huge.json', mime_or_ext: 'json', size_bytes: 10_485_760 },
  fast_fingerprint: 'fp-t1',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 3,
};

describe('T1 Unicode highlight parity & active hit targeting', () => {
  it('matches STRASSE against Straße with exact original UTF-16 slice', () => {
    const segs = highlightTextSegments('Hauptstraße 12', 'STRASSE', false, false);
    const hits = segs.filter((s) => s.hit);
    expect(hits).toHaveLength(1);
    expect(hits[0].text).toBe('straße');
  });

  it('keeps exact highlight offsets when Turkish dotted İ precedes the match', () => {
    const segs = highlightTextSegments('İ prefix target_word suffix', 'TARGET_WORD', false, false);
    const hits = segs.filter((s) => s.hit);
    expect(hits).toHaveLength(1);
    expect(hits[0].text).toBe('target_word');
  });

  it('highlights 60 occurrences on a single line without clipping at 48', () => {
    const line = Array.from({ length: 60 }, () => 'needle').join(' ');
    const segs = highlightTextSegmentsMulti(line, 'needle', false, false, []);
    const hits = (segs ?? []).filter((s) => s.kind === 'search');
    expect(hits).toHaveLength(60);
    expect(hits[59].searchIndex).toBe(59);
  });

  it('marks only the targeted occurrenceIndex or explicit range as active', () => {
    const line = 'foo bar foo baz foo';
    const byOcc = highlightTextSegmentsMulti(line, 'foo', false, false, [], {
      occurrenceIndex: 1,
    });
    const occHits = (byOcc ?? []).filter((s) => s.kind === 'search');
    expect(occHits).toHaveLength(3);
    expect(occHits.map((h) => Boolean(h.active))).toEqual([false, true, false]);

    const byRange = highlightTextSegmentsMulti(line, 'foo', false, false, [], {
      range: [16, 19],
    });
    const rangeHits = (byRange ?? []).filter((s) => s.kind === 'search');
    expect(rangeHits.map((h) => Boolean(h.active))).toEqual([false, false, true]);
  });

  it('TXT-05: Unicode property escapes work in JS-side search and highlight', () => {
    const segs = highlightTextSegmentsMulti('世界 abc 123 ひらがな', String.raw`\p{L}+`, true, true, []);
    const hits = (segs ?? []).filter((s) => s.kind === 'search');
    expect(hits.map((h) => h.text)).toEqual(['世界', 'abc', 'ひらがな']);

    const han = compileUserRegex(String.raw`\p{Script=Han}+`, true);
    expect('a世界b'.match(han as RegExp)).toEqual(['世界']);
    expect(compileUserRegex(String.raw`\p{InvalidProp}+`, true)).toBeNull();
    expect(isValidReaderRegex(String.raw`\p{L}+`)).toBe(true);
    expect(isValidReaderRegex('[unclosed')).toBe(false);

    const snippet = buildCenteredSnippet('abc ١٢٣ def', String.raw`\p{Nd}+`, true, true);
    expect(snippet.snippet.slice(snippet.matchStart, snippet.matchEnd)).toBe('١٢٣');
  });

  it('TXT-05: Rust-only constructs never highlight wrong spans via the JS fallback', () => {
    // `[[:alpha:]]` is a POSIX class in the engine but a character set of
    // `:alph` in non-Unicode JS; `\A` is an anchor in the engine but a
    // literal `A` in JS. Both must produce no highlight, not wrong spans.
    for (const pattern of [String.raw`[[:alpha:]]+`, String.raw`\Afoo`]) {
      const segs = highlightTextSegmentsMulti('alpha foo', pattern, true, true, []);
      expect((segs ?? []).filter((s) => s.kind === 'search')).toHaveLength(0);
      expect(isValidReaderRegex(pattern)).toBe(false);
    }
    // Identity escapes the engine accepts keep their meaning via fallback.
    const segs = highlightTextSegmentsMulti('a-b', String.raw`a\-b`, true, true, []);
    expect((segs ?? []).filter((s) => s.kind === 'search').map((h) => h.text)).toEqual(['a-b']);
  });

  it('TXT-05: zero-length matches before astral characters terminate', () => {
    // Regression: `lastIndex += 1` inside a surrogate pair made Unicode-mode
    // exec return the same zero-length match forever.
    const segs = highlightTextSegmentsMulti('😀x😀x', 'x*', true, true, []);
    expect((segs ?? []).filter((s) => s.kind === 'search').map((h) => h.text)).toEqual([
      'x',
      'x',
    ]);
    const lookahead = highlightTextSegmentsMulti('😀a😀', String.raw`(?=😀)`, true, true, []);
    expect((lookahead ?? []).filter((s) => s.kind === 'search')).toHaveLength(0);
  });
});

describe('T1 TextViewer search precision, deep around_byte reveal, minimap ticks & EOL badge', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  it('shows EOL badge, flushes first hit immediately, steps same-line hits, reveals deep truncated hit, and renders scrollbar hit ticks', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const eventHandlers: Array<(payload: EngineEventPayload) => void> = [];

    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8', 'UTF-16LE', 'UTF-16BE'],
      total_lines: 200,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 10_485_760,
      line_ending: 'crlf',
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 200,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '{"a":"needle","b":"needle","pad":"' + 'x'.repeat(200),
          truncated: true,
          total_line_bytes: 10_000_000,
        },
        {
          line_number: 1,
          byte_offset: 10_000_002,
          text: 'plain second line',
          truncated: false,
          total_line_bytes: 17,
        },
      ],
    });
    const fullLineSpy = vi.spyOn(engineClient, 'textReadFullLine').mockResolvedValue({
      line_number: 0,
      byte_offset: 0,
      text: ',"tail":"needle","end":true}',
      truncated: false,
      total_line_bytes: 10_000_000,
      clipped_start: true,
      highlight_range: [9, 15],
    });
    let capturedRequestId = 0;
    const searchSpy = vi
      .spyOn(engineClient, 'textSearch')
      .mockImplementation(async (_docId, _query, _cs, reqId) => {
        capturedRequestId = reqId;
      });
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 200,
      sampled: false,
      buckets: [],
    } as unknown as Awaited<ReturnType<typeof engineClient.textGetMinimap>>);
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async (cb) => {
      eventHandlers.push(cb);
      return () => {
        const idx = eventHandlers.indexOf(cb);
        if (idx >= 0) eventHandlers.splice(idx, 1);
      };
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={baseTxtTab} />
      </I18nextProvider>,
    );

    // 1. Status bar EOL badge renders CRLF
    const eolBadge = await screen.findByTestId('status-line-ending');
    expect(eolBadge).toHaveTextContent('CRLF');
    expect(eolBadge).toHaveAttribute('data-line-ending', 'crlf');

    // 2. Open search bar and submit query
    fireEvent.click(screen.getByTestId('docbar-find-btn'));
    const searchBar = await screen.findByTestId('text-search-filter-bar');
    const searchInput = searchBar.querySelector('input[type="text"]') as HTMLInputElement;
    expect(searchInput).not.toBeNull();
    fireEvent.change(searchInput, { target: { value: 'needle' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    await waitFor(() => {
      expect(searchSpy).toHaveBeenCalled();
      expect(capturedRequestId).toBeGreaterThan(0);
    });

    // 3. Emit first sparse hit batch — must flush immediately (0ms, no 50ms timer wait)
    act(() => {
      const payload = {
        event: 'search_hit_batch',
        doc_id: 401,
        request_id: capturedRequestId,
        anchors: [
          {
            kind: 'text_byte_range',
            start_byte: 6,
            end_byte: 12,
            line_hint: 0,
          },
          {
            kind: 'text_byte_range',
            start_byte: 19,
            end_byte: 25,
            line_hint: 0,
          },
          {
            kind: 'text_byte_range',
            start_byte: 9_999_980,
            end_byte: 9_999_986,
            line_hint: 0,
          },
        ],
      } as unknown as EngineEventPayload;
      for (const h of eventHandlers) h(payload);
    });

    // Scrollbar search hit ticks appear immediately even without log minimap data
    expect(screen.getByTestId('minimap-search-hit-ticks')).toBeInTheDocument();
    expect(screen.getByTestId('minimap-active-hit-tick')).toBeInTheDocument();

    // First occurrence on line 0 is active
    const row0 = screen.getByTestId('log-line-0');
    const active0 = row0.querySelector('[data-active-hit="true"]');
    expect(active0).not.toBeNull();
    expect(active0?.getAttribute('data-search-hit-idx')).toBe('0');

    // 4. Step to second hit on the SAME line -> active mark moves to occurrence index 1
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => {
      const active1 = screen.getByTestId('log-line-0').querySelector('[data-active-hit="true"]');
      expect(active1?.getAttribute('data-search-hit-idx')).toBe('1');
    });
    expect(fullLineSpy).not.toHaveBeenCalled();

    // 5. Step to third hit deep at byte 9,999,980 -> automatically requests around_byte window
    let late!: (slice: Awaited<ReturnType<typeof engineClient.textReadFullLine>>) => void;
    const cancel = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    fullLineSpy.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => {
      expect(fullLineSpy).toHaveBeenCalledWith(401, 0, 16 * 1024, {
        aroundByte: 9_999_980,
        aroundEndByte: 9_999_986,
        requestId: expect.any(Number),
      });
    });

    // Leave the deep hit before its prefix scan finishes. The stale result must not
    // repaint the short hit or prevent requesting the same deep hit again later.
    const firstId = fullLineSpy.mock.calls[0][3]!.requestId!;
    expect(firstId).toBeGreaterThan(0);
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => expect(cancel).toHaveBeenCalledWith(firstId));
    await act(async () => { late({ line_number: 0, byte_offset: 9000, text: 'STALE_REVEAL',
      total_line_bytes: 10000, truncated: true, clipped_start: true }); });
    expect(screen.getByTestId('log-line-0')).not.toHaveTextContent('STALE_REVEAL');
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => expect(fullLineSpy).toHaveBeenCalledTimes(2));
    expect(fullLineSpy.mock.calls[1][3]?.requestId).not.toBe(firstId);

    expect(await screen.findByTestId('line-clipped-start-0')).toBeInTheDocument();
    const deepActive = screen.getByTestId('log-line-0').querySelector('[data-active-hit="true"]');
    expect(deepActive?.textContent).toBe('needle');
  });
});
