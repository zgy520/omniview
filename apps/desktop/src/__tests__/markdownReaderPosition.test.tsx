import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { MarkdownRenderUnavailableError, textClient } from '../services/textClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, TabViewState } from '../types/engine';
import { TextViewer } from '../components/TextViewer';
import { flushViewerState } from '../utils/viewerFlush';
import { MarkdownViewerPane } from '../components/text/MarkdownViewerPane';
import {
  captureReaderAnchor,
  parseReaderAnchor,
  readerTargetForLine,
  resolveTargetScrollTop,
  type SourceBlock,
} from '../components/text/utils/markdownPosition';

/** Fake layout: every tagged block is `span` source lines tall, 20 px per line. */
const PX_PER_LINE = 20;

function installFakeMarkdownLayout() {
  const original = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function fakeRect(this: Element) {
    const el = this as HTMLElement;
    const article = el.closest('[data-testid="md-article"]');
    const rect = (top: number, height: number) =>
      ({ top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top }) as DOMRect;
    if (article && el.dataset.sourceLine !== undefined) {
      const scroller = article.parentElement as HTMLElement;
      const shift = Number(article.getAttribute('data-test-shift') ?? 0);
      const span = Number(el.dataset.testSpan ?? 10);
      return rect(
        Number(el.dataset.sourceLine) * PX_PER_LINE + shift - scroller.scrollTop,
        span * PX_PER_LINE,
      );
    }
    if (Array.from(el.children).some((c) => c.getAttribute('data-testid') === 'md-article')) {
      return rect(0, 600);
    }
    return original.call(this);
  };
  return () => {
    Element.prototype.getBoundingClientRect = original;
  };
}

/** Ten paragraphs starting on lines 0, 10, ..., 90. */
const TEN_BLOCKS_HTML = Array.from(
  { length: 10 },
  (_, i) => `<p data-source-line="${i * 10}">Block ${i}</p>`,
).join('');

function blocks(...spec: Array<[line: number, top: number, height: number]>): SourceBlock[] {
  return spec.map(([line, top, height]) => ({ line, top, height }));
}

describe('markdownPosition', () => {
  const doc = blocks([0, 0, 100], [5, 100, 300], [5, 100, 100], [6, 200, 100], [20, 400, 50]);

  it('captures the innermost block at the viewport top with its ratio and source line', () => {
    expect(captureReaderAnchor(doc, 150)).toEqual({ line: 5, nth: 1, ratio: 0.5, topLine: 5 });
    expect(captureReaderAnchor(doc, 250)).toEqual({ line: 6, nth: 0, ratio: 0.5, topLine: 13 });
    expect(captureReaderAnchor(doc, -40)).toEqual({ line: 0, nth: 0, ratio: 0, topLine: 0 });
    expect(captureReaderAnchor(doc, 1000)).toEqual({ line: 20, nth: 0, ratio: 1, topLine: 20 });
    expect(captureReaderAnchor([], 10)).toBeNull();
  });

  it('restores exact anchors and interpolates plain source lines', () => {
    for (const viewTop of [0, 50, 150, 250, 420]) {
      const anchor = captureReaderAnchor(doc, viewTop);
      expect(anchor).not.toBeNull();
      expect(resolveTargetScrollTop(doc, { kind: 'anchor', anchor: anchor! })).toBe(viewTop);
    }
    expect(resolveTargetScrollTop(doc, { kind: 'line', line: 13 })).toBe(250);
    expect(resolveTargetScrollTop(doc, { kind: 'line', line: 9999 })).toBe(400);
    expect(resolveTargetScrollTop(blocks([3, 40, 10]), { kind: 'line', line: 1 })).toBe(0);
    expect(resolveTargetScrollTop([], { kind: 'line', line: 1 })).toBeNull();
    // A stale anchor (content changed) falls back to its source line.
    expect(
      resolveTargetScrollTop(doc, {
        kind: 'anchor',
        anchor: { line: 7, nth: 0, ratio: 0.3, topLine: 13 },
      }),
    ).toBe(250);
  });

  it('reuses the exact anchor only while the shared line is unchanged, and validates saved anchors', () => {
    const anchor = { line: 5, nth: 1, ratio: 0.5, topLine: 5 };
    expect(readerTargetForLine(5, anchor)).toEqual({ kind: 'anchor', anchor });
    expect(readerTargetForLine(9, anchor)).toEqual({ kind: 'line', line: 9 });
    expect(readerTargetForLine(9, null)).toEqual({ kind: 'line', line: 9 });
    expect(parseReaderAnchor({ line: 5, nth: 0, ratio: 3, topLine: 7 })).toEqual({
      line: 5,
      nth: 0,
      ratio: 1,
      topLine: 7,
    });
    expect(parseReaderAnchor({ line: -1, nth: 0, ratio: 0, topLine: 0 })).toBeUndefined();
    expect(parseReaderAnchor({ line: 1, nth: 0, ratio: 'x', topLine: 0 })).toBeUndefined();
    expect(parseReaderAnchor(null)).toBeUndefined();
  });
});

describe('rendered Markdown transport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches raw HTML from the asset protocol without caching and with a cancellable request id', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('<p>ok</p>', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    await expect(
      textClient.textRenderMarkdown(7, { requestId: 123, signal: controller.signal }),
    ).resolves.toBe('<p>ok</p>');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/omniview-asset[.:/a-z]*\/text\/7\/md-html\?req=123$/);
    expect(init).toMatchObject({ cache: 'no-store', signal: controller.signal });

    fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
    await expect(textClient.textRenderMarkdown(7)).rejects.toBeInstanceOf(
      MarkdownRenderUnavailableError,
    );
    expect(fetchMock.mock.calls[1][0]).toMatch(/\/text\/7\/md-html$/);
  });
});

function makeTab(docId: number): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `pos-${docId}`,
    uri: `file:///D:/samples/position-${docId}.md`,
    viewer_kind: 'text',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: true,
      edit: false,
      export: false,
    },
    metadata: { title: `position-${docId}.md`, mime_or_ext: 'md', size_bytes: 4096 },
    fast_fingerprint: `fp-pos-${docId}`,
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 1,
  };
}

function presetView(docId: number, patch: Partial<TabViewState>) {
  const base: TabViewState = { startLine: 0, colStart: 0, wrap: false, fontSize: 14, viewMode: 'source' };
  useAppStore.setState({ viewerStates: { [docId]: { ...base, ...patch } } });
}

function mockMarkdownDocument(html = TEN_BLOCKS_HTML) {
  vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
  vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
  const save = vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  const cancel = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
    encoding: 'UTF-8',
    detected_encoding: 'UTF-8',
    total_lines: 100,
    file_size: 4096,
    indexing_complete: true,
    is_markdown: true,
    is_csv: false,
    supported_encodings: ['UTF-8'],
  });
  const viewport = vi
    .spyOn(engineClient, 'textReadViewport')
    .mockImplementation(async (_docId, start) => ({
      start_line: start,
      total_lines: 100,
      indexing_complete: true,
      lines: Array.from({ length: 10 }, (_, i) => ({
        line_number: start + i,
        byte_offset: (start + i) * 12,
        text: `line ${start + i}`,
        truncated: false,
        total_line_bytes: 10,
      })),
    }));
  vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
    total_lines: 100,
    buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
    sampled: false,
    level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 100 },
    has_timestamps: false,
    has_stack_traces: false,
  });
  const renderMd = vi.spyOn(engineClient, 'textRenderMarkdown').mockResolvedValue(html);
  return { save, cancel, viewport, renderMd };
}

async function renderViewer(docId: number) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  return render(
    <I18nextProvider i18n={i18n}>
      <TextViewer tab={makeTab(docId)} />
    </I18nextProvider>,
  );
}

const readerScroller = () => screen.getByTestId('md-article').parentElement as HTMLElement;

/**
 * Waits for the reader and its effects (restore, listeners): the article can appear in the DOM
 * before React has run them, and a real user cannot scroll in between.
 */
async function findReader() {
  const article = await screen.findByTestId('md-article');
  await act(async () => {});
  return article;
}

/** User scroll: input first (ends a pinned restore), then the scroll itself. */
function userScrollTo(top: number) {
  const scroller = readerScroller();
  fireEvent.wheel(scroller, { deltaY: 100 });
  scroller.scrollTop = top;
  fireEvent.scroll(scroller);
}

describe('Markdown reading position', () => {
  let uninstallLayout: () => void;

  beforeEach(() => {
    uninstallLayout = installFakeMarkdownLayout();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  afterEach(() => {
    uninstallLayout();
    vi.restoreAllMocks();
  });

  it('restores the saved reader position when the viewer mounts again (tab switch, reopen)', async () => {
    mockMarkdownDocument();
    presetView(901, {
      viewMode: 'markdown',
      startLine: 45,
      mdReaderAnchor: { line: 40, nth: 0, ratio: 0.5, topLine: 45 },
    });
    await renderViewer(901);
    await findReader();
    // Block 40 starts at 800 px and is 200 px tall: halfway down is 900 px.
    await waitFor(() => expect(readerScroller().scrollTop).toBe(900));
  });

  it('saves the scrolled position as the shared start line and an exact reader anchor', async () => {
    const { save } = mockMarkdownDocument();
    presetView(902, { viewMode: 'markdown' });
    await renderViewer(902);
    await findReader();

    userScrollTo(1100); // block 50 (1000 px), halfway: source line 55
    await waitFor(
      () => {
        const state = save.mock.calls.at(-1)?.[3] as unknown as TabViewState | undefined;
        expect(state?.startLine).toBe(55);
        expect(state?.mdReaderAnchor).toEqual({ line: 50, nth: 0, ratio: 0.5, topLine: 55 });
      },
      { timeout: 3000 },
    );
    expect(useAppStore.getState().viewerStates[902]).toMatchObject({ startLine: 55 });
  });

  it('does not publish an older position when its exact source offset arrives last', async () => {
    const { save } = mockMarkdownDocument();
    const docId = 921;
    presetView(docId, { viewMode: 'markdown' });
    await renderViewer(docId);
    await findReader();
    const line = (n: number) => ({ line_number: n, byte_offset: n * 12, text: '', truncated: false, total_line_bytes: 10 });
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    const read = vi.spyOn(engineClient, 'textReadLines').mockImplementation(async (_, [n]) => {
      if (n === 25) await paused;
      return [line(n)];
    });
    userScrollTo(500);
    const earlier = flushViewerState(docId);
    expect(read).toHaveBeenCalledWith(docId, [25], 0, 1);
    userScrollTo(1100);
    await flushViewerState(docId);
    resume();
    await earlier;
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.lastCall?.[1]).toMatchObject({ line_hint: 55, start_byte: 660 });
    expect(useAppStore.getState().viewerStates[docId]).toMatchObject({ startLine: 55 });
  });

  it('bookmarks the live reader line before debounce and follows bookmarks in the current view', async () => {
    const docId = 922;
    const { viewport } = mockMarkdownDocument();
    const line = (n: number) => ({ line_number: n, text: `行 ${n}`, byte_offset: n * 12, total_line_bytes: 10, truncated: false });
    viewport.mockImplementation(async (_, start, count) => ({ start_line: start, total_lines: 100,
      indexing_complete: true, lines: Array.from({ length: Math.min(count, 100 - start) }, (_, i) => line(start + i)) }));
    const upsert = vi.spyOn(engineClient, 'docUpsertBookmark').mockImplementation(async (_, id, title, anchor) =>
      ({ id: id ?? JSON.stringify(anchor), title, anchor, created_at: 1, stale: false, preview: null }));
    vi.spyOn(engineClient, 'textReadLines').mockImplementation(async (_, [n]) => [line(n)]);
    presetView(docId, { viewMode: 'markdown' });
    await renderViewer(docId);
    await findReader();
    for (const n of [25, 55]) {
      userScrollTo(n * PX_PER_LINE);
      fireEvent.keyDown(window, { key: 'F2' });
      await waitFor(() => expect(upsert).toHaveBeenCalledWith(docId, null, '', {
        kind: 'text_byte_range', line_hint: n, start_byte: n * 12, end_byte: n * 12 + 10,
      }));
    }
    userScrollTo(50);
    fireEvent.click(screen.getByTestId('bookmark-jump-55'));
    expect(readerScroller().scrollTop).toBe(55 * PX_PER_LINE);
    fireEvent.keyDown(window, { key: 'F2', shiftKey: true, ctrlKey: true });
    expect(readerScroller().scrollTop).toBe(25 * PX_PER_LINE);
    fireEvent.keyDown(window, { key: 'F2', shiftKey: true });
    expect(readerScroller().scrollTop).toBe(55 * PX_PER_LINE);
    fireEvent.click(screen.getByRole('button', { name: 'Switch to source view' }));
    fireEvent.click(screen.getByTestId('bookmark-jump-25'));
    expect(await screen.findByTestId('log-line-25')).toHaveTextContent('行 25');
    expect(screen.queryByTestId('md-article')).not.toBeInTheDocument();
  });

  it('does not create a bookmark on the wrong line when the reader lookup fails or the view closes', async () => {
    mockMarkdownDocument();
    const upsert = vi.spyOn(engineClient, 'docUpsertBookmark');
    const lookup = vi.spyOn(engineClient, 'textReadLines').mockResolvedValue([]);
    presetView(923, { viewMode: 'markdown' });
    await renderViewer(923);
    await findReader();
    userScrollTo(500);
    fireEvent.keyDown(window, { key: 'F2' });
    expect(await screen.findByTestId('bookmarks-notice')).toBeVisible();

    let finish!: () => void;
    lookup.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return [{ line_number: 25, byte_offset: 300, text: 'line 25', truncated: false, total_line_bytes: 10 }];
    });
    fireEvent.keyDown(window, { key: 'F2' });
    fireEvent.click(screen.getByRole('button', { name: 'Switch to source view' }));
    await act(async () => finish());
    expect(upsert).not.toHaveBeenCalled();
    expect(screen.queryByTestId('bookmark-jump-25')).not.toBeInTheDocument();
  });

  it('opens the source view on the reader line, and the reader on the source line', async () => {
    const { viewport } = mockMarkdownDocument();
    presetView(903, { viewMode: 'markdown' });
    await renderViewer(903);
    await findReader();

    // Switch right away: the live position is taken even before the scroll debounce settles.
    userScrollTo(1100);
    fireEvent.click(screen.getByRole('button', { name: 'Switch to source view' }));
    await waitFor(() => expect(viewport).toHaveBeenLastCalledWith(903, 55, expect.any(Number), 0, expect.any(Number)));

    fireEvent.click(await screen.findByRole('button', { name: 'Switch to reader view' }));
    await findReader();
    // Unchanged shared line: the exact anchor comes back.
    await waitFor(() => expect(readerScroller().scrollTop).toBe(1100));
  });

  it('enters the reader at the block holding the current source line', async () => {
    mockMarkdownDocument();
    presetView(904, { viewMode: 'source', startLine: 65 });
    await renderViewer(904);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch to reader view' }));
    await findReader();
    // Line 65 is halfway through block 60 (1200 px + 100 px).
    await waitFor(() => expect(readerScroller().scrollTop).toBe(1300));
  });

  it('keeps the exact reader spot near the end, where the source view clamps its start line', async () => {
    const { viewport } = mockMarkdownDocument();
    presetView(907, {
      viewMode: 'markdown',
      startLine: 95,
      mdReaderAnchor: { line: 90, nth: 0, ratio: 0.5, topLine: 95 },
    });
    await renderViewer(907);
    await findReader();
    await waitFor(() => expect(readerScroller().scrollTop).toBe(1900));

    // The source view opens on its last page (it cannot start past it) ...
    fireEvent.click(screen.getByRole('button', { name: 'Switch to source view' }));
    await waitFor(() => expect(viewport).toHaveBeenCalled());
    const sourceStart = viewport.mock.calls.at(-1)![1];
    expect(sourceStart).toBeLessThan(95);
    // ... and coming back without moving returns to the exact reader spot.
    fireEvent.click(await screen.findByRole('button', { name: 'Switch to reader view' }));
    await findReader();
    await waitFor(() => expect(readerScroller().scrollTop).toBe(1900));
  });

  it('drops a stale reader anchor once the source position has moved elsewhere', async () => {
    const { save } = mockMarkdownDocument();
    presetView(908, {
      viewMode: 'source',
      startLine: 65,
      mdReaderAnchor: { line: 90, nth: 0, ratio: 0.5, topLine: 95 },
    });
    await renderViewer(908);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch to reader view' }));
    await findReader();
    await waitFor(() => expect(readerScroller().scrollTop).toBe(1300));
    await waitFor(
      () => {
        const state = save.mock.calls.at(-1)?.[3] as unknown as TabViewState | undefined;
        expect(state?.viewMode).toBe('markdown');
        expect(state?.startLine).toBe(65);
        expect(state?.mdReaderAnchor).toBeUndefined();
      },
      { timeout: 3000 },
    );
  });

  it('reports the time from opening to the first rendered Markdown page as the open time', async () => {
    const { renderMd, viewport } = mockMarkdownDocument();
    presetView(909, { viewMode: 'markdown' });
    useAppStore.setState({ tabs: [makeTab(909)], docStartPerf: { 909: performance.now() - 250 } });
    await renderViewer(909);
    await findReader();
    await waitFor(() =>
      expect(useAppStore.getState().tabs[0].open_ms).toBeGreaterThanOrEqual(250),
    );
    expect(useAppStore.getState().docStartPerf[909]).toBeUndefined();
    // The page was requested together with the first source page, not after it.
    expect(renderMd.mock.invocationCallOrder[0]).toBeLessThan(viewport.mock.invocationCallOrder[0]);
  });

  it('does not keep an open time for documents opened in the source view', async () => {
    const { viewport } = mockMarkdownDocument();
    presetView(910, { viewMode: 'source' });
    useAppStore.setState({ tabs: [makeTab(910)], docStartPerf: { 910: performance.now() - 250 } });
    await renderViewer(910);
    await waitFor(() => expect(viewport).toHaveBeenCalled());
    await waitFor(() => expect(useAppStore.getState().docStartPerf[910]).toBeUndefined());
    expect(useAppStore.getState().tabs[0].open_ms).toBe(1);
  });

  it('aborts and cancels a superseded render request', async () => {
    const { renderMd, cancel } = mockMarkdownDocument();
    presetView(905, { viewMode: 'source' });
    const pending: Array<{ requestId?: number; signal?: AbortSignal }> = [];
    renderMd.mockImplementationOnce((_docId, opts) => {
      pending.push(opts ?? {});
      return new Promise<string>(() => {});
    });
    await renderViewer(905);
    const toReader = await screen.findByRole('button', { name: 'Switch to reader view' });

    fireEvent.click(toReader);
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.click(toReader);

    await findReader();
    expect(pending[0].signal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledWith(pending[0].requestId);
  });
});

describe('MarkdownViewerPane restore pinning', () => {
  let uninstallLayout: () => void;

  beforeEach(() => {
    uninstallLayout = installFakeMarkdownLayout();
  });

  afterEach(() => {
    uninstallLayout();
    vi.useRealTimers();
  });

  it('re-applies the restored position while images load, until the user scrolls', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onAnchor = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <MarkdownViewerPane
          docId={906}
          html={`<p data-source-line="0"><img src="https://example.com/a.png" alt="" /></p>${TEN_BLOCKS_HTML.replace('<p data-source-line="0">Block 0</p>', '')}`}
          fontSize={14}
          widthMode="standard"
          tocOpen={false}
          restoreTarget={{ kind: 'line', line: 60 }}
          restoreKey={1}
          onReaderAnchorChange={onAnchor}
          onTocChange={vi.fn()}
          onAdjustFontSize={vi.fn()}
        />
      </I18nextProvider>,
    );
    const article = screen.getByTestId('md-article');
    const scroller = readerScroller();
    expect(scroller.scrollTop).toBe(1200);

    // An image above the position grows the page by 300 px: the position follows the content.
    article.setAttribute('data-test-shift', '300');
    act(() => {
      article.querySelector('img')!.dispatchEvent(new Event('load'));
    });
    expect(scroller.scrollTop).toBe(1500);
    // Pinned restores are not reported as user positions.
    fireEvent.scroll(scroller);
    await new Promise((r) => setTimeout(r, 200));
    expect(onAnchor).not.toHaveBeenCalled();

    // Once the user scrolls, later layout changes leave the view alone.
    userScrollTo(900);
    article.setAttribute('data-test-shift', '600');
    act(() => {
      article.querySelector('img')!.dispatchEvent(new Event('load'));
    });
    expect(scroller.scrollTop).toBe(900);
    await waitFor(() => expect(onAnchor).toHaveBeenCalledTimes(1));
  });

  it('in a long document, keeps re-applying the position when scroll anchoring moves the view', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    // Over 256 K characters of HTML: blocks take their real height only when shown.
    const filler = `<p data-source-line="99">${'lorem '.repeat(45_000)}</p>`;
    render(
      <I18nextProvider i18n={i18n}>
        <MarkdownViewerPane
          docId={907}
          html={`<p data-source-line="0"><img src="https://example.com/a.png" alt="" /></p>${TEN_BLOCKS_HTML.replace('<p data-source-line="0">Block 0</p>', '')}${filler}`}
          fontSize={14}
          widthMode="standard"
          tocOpen={false}
          restoreTarget={{ kind: 'line', line: 60 }}
          restoreKey={1}
          onTocChange={vi.fn()}
          onAdjustFontSize={vi.fn()}
        />
      </I18nextProvider>,
    );
    const article = screen.getByTestId('md-article');
    expect(article).toHaveClass('ov-md-long');
    const scroller = readerScroller();
    expect(scroller.scrollTop).toBe(1200);

    // The browser moves the view by itself (scroll anchoring while blocks above get their real
    // height), without any input from the user: the restore is not given up.
    scroller.scrollTop = 1260;
    article.setAttribute('data-test-shift', '300');
    act(() => {
      article.querySelector('img')!.dispatchEvent(new Event('load'));
    });
    expect(scroller.scrollTop).toBe(1500);

    // The user's own scrolling still ends it.
    userScrollTo(900);
    article.setAttribute('data-test-shift', '600');
    act(() => {
      article.querySelector('img')!.dispatchEvent(new Event('load'));
    });
    expect(scroller.scrollTop).toBe(900);
  });

  it('captures live Markdown scroll position immediately on flushViewerState before debounce fires', async () => {
    const docId = 908;
    mockMarkdownDocument();
    vi.spyOn(engineClient, 'textReadLines').mockResolvedValue([
      { line_number: 60, byte_offset: 720, text: 'Block 6', truncated: false, total_line_bytes: 7 },
    ]);
    useAppStore.setState({ tabs: [makeTab(docId)], activeDocId: docId });

    await renderViewer(docId);
    await screen.findByTestId('md-article');
    // Scroll to line 60 (60 * 20 px = 1200 px) and flush immediately before the 150 ms debounce expires.
    userScrollTo(1200);
    await flushViewerState(docId);

    const saved = useAppStore.getState().viewerStates[docId] as unknown as TabViewState | undefined;
    expect(saved?.startLine).toBe(60);
    expect(saved?.mdReaderAnchor?.topLine).toBe(60);
  });

  it('keeps restored line beyond initial sparse-index prefix on large text files', async () => {
    const docId = 909;
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      total_lines: 2000,
      file_size: 20 * 1024 * 1024,
      indexing_complete: false,
      is_markdown: false,
      is_csv: false,
      supported_encodings: ['UTF-8'],
    });
    const viewportSpy = vi
      .spyOn(engineClient, 'textReadViewport')
      .mockImplementation(async (_id, start) => ({
        start_line: start,
        total_lines: 8000,
        indexing_complete: true,
        lines: [
          {
            line_number: start,
            byte_offset: start * 64,
            text: `huge line ${start + 1}`,
            truncated: false,
            total_line_bytes: 20,
          },
        ],
      }));
    const bigTab: DocOpenResponse = {
      ...makeTab(docId),
      uri: 'file:///D:/logs/huge.log',
      metadata: { title: 'huge.log', mime_or_ext: 'log', size_bytes: 20 * 1024 * 1024 },
      view_state: { startLine: 5500, viewMode: 'source' },
    };
    useAppStore.setState({ tabs: [bigTab], activeDocId: docId });

    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={bigTab} />
      </I18nextProvider>,
    );

    expect(await screen.findByText('huge line 5501')).toBeInTheDocument();
    expect(viewportSpy).toHaveBeenCalledWith(
      docId,
      5500,
      expect.any(Number),
      0,
      expect.any(Number),
    );
  });
});
