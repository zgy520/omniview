import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { MarkdownChunkedView } from '../components/text/MarkdownChunkedView';
import { MarkdownViewerPane } from '../components/text/MarkdownViewerPane';
import type { MdDocumentIndexResponse } from '../types/text';

function makeBlocks(count: number, height = 400) {
  return Array.from({ length: count }, (_, i) => ({
    block_id: i,
    byte_start: i * 100,
    byte_end: i * 100 + 90,
    line_start: i * 10,
    line_end: i * 10 + 9,
    estimated_height_px: height,
    heading_offset: 0,
  }));
}

function indexResponse(
  blocks: ReturnType<typeof makeBlocks>,
  epoch: number,
  headings: MdDocumentIndexResponse['headings'] = [],
  anchors: MdDocumentIndexResponse['anchors'] = [],
): MdDocumentIndexResponse {
  return {
    blocks,
    headings,
    anchors,
    total_lines: blocks.length * 10,
    total_bytes: blocks.length * 100,
    truncated: false,
    render_epoch: epoch,
  };
}

async function renderChunked(props: Partial<Parameters<typeof MarkdownChunkedView>[0]> = {}) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const utils = render(
    <I18nextProvider i18n={i18n}>
      <div className="flex min-h-0 min-w-0 flex-col">
        <MarkdownChunkedView docId={3} {...props} />
      </div>
    </I18nextProvider>,
  );
  const rerenderChunked = (next: Partial<Parameters<typeof MarkdownChunkedView>[0]>) =>
    utils.rerender(
      <I18nextProvider i18n={i18n}>
        <div className="flex min-h-0 min-w-0 flex-col">
          <MarkdownChunkedView docId={3} {...props} {...next} />
        </div>
      </I18nextProvider>,
    );
  return { ...utils, rerenderChunked };
}

describe('MD-02 chunked Markdown reader', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  });

  it('banner -> chunked -> back rehydrates the preview and keeps TOC/banner/position', async () => {
    // Fake layout: tagged blocks sit at `line * 20px` in the preview scroll content.
    const originalRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function fakeRect(this: Element) {
      const el = this as HTMLElement;
      const rect = (top: number, height: number) =>
        ({ top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top }) as DOMRect;
      const article = el.closest('[data-testid="md-article"]');
      if (article && el.dataset.sourceLine !== undefined) {
        const scroller = article.parentElement as HTMLElement;
        return rect(Number(el.dataset.sourceLine) * 20 - scroller.scrollTop, 200);
      }
      if (Array.from(el.children).some((c) => c.getAttribute('data-testid') === 'md-article')) {
        return rect(0, 600);
      }
      return originalRect.call(this);
    };
    try {
      const blocks = makeBlocks(3);
      const indexSpy = vi
        .spyOn(engineClient, 'textMdIndex')
        .mockResolvedValue(
          indexResponse(blocks, 1, [
            { heading_index: 0, level: 1, title: 'Title', slug: 'title', line: 0, block_id: 0 },
          ]),
        );
      vi.spyOn(engineClient, 'textMdRenderChunk').mockImplementation(
        async (_docId, blockStart, _count, epoch) => ({
          block_start: blockStart,
          block_count: 1,
          render_epoch: epoch,
          html:
            blockStart === 0
              ? '<p><img src="omniview-md-rel://images/a.png" alt="A" /></p>' +
                '<div class="ov-md-alert" data-md-alert="note"><div data-md-alert-title="note"></div><p>Chunk note</p></div>'
              : `<p>Chunk ${blockStart}</p>`,
          truncated: false,
        }),
      );
      const onOpenUri = vi.fn();
      const onAdjustFontSize = vi.fn();
      const html = [
        '<h1 id="ov-md-h-0" data-source-line="0">Title</h1>',
        '<div class="ov-md-alert" data-md-alert="note" data-source-line="10"><div data-md-alert-title="note"></div><p>Preview note</p></div>',
        '<pre data-source-line="20"><code class="language-ts">const x = 1;\n</code></pre>',
        '<table data-source-line="30"><tbody><tr><td>cell</td></tr></tbody></table>',
        '<p data-source-line="40"><img src="omniview-md-rel://images/a.png" alt="A" /></p>',
        '<p data-source-line="50"><img data-md-remote-src="https://example.com/r.png" alt="R" /></p>',
        '<p data-source-line="60"><a href="other.md">other</a></p>',
        '<div data-md-truncated="true" data-md-preview-lines="2000"></div>',
      ].join('');
      const i18n = await initI18nWithManifest(undefined, undefined, 'en');
      const pane = (contentRevision: number, nextHtml: string) => (
        <I18nextProvider i18n={i18n}>
          <MarkdownViewerPane
            docId={7}
            html={nextHtml}
            contentRevision={contentRevision}
            fontSize={14}
            widthMode="standard"
            tocOpen={false}
            docUri="file:///D:/repo/docs/guide.md"
            onOpenUri={onOpenUri}
            onTocChange={vi.fn()}
            onAdjustFontSize={onAdjustFontSize}
          />
        </I18nextProvider>
      );
      const { rerender } = render(pane(0, html));

      const article = await screen.findByTestId('md-article');
      await waitFor(() =>
        expect(article.querySelector('img')?.getAttribute('src')).toContain('/md-img/7/images/a.png'),
      );
      expect(screen.getByTestId('md-truncated-banner')).toBeInTheDocument();
      expect(screen.getByTestId('md-remote-images-banner')).toBeInTheDocument();
      const scroller = article.parentElement as HTMLElement;
      scroller.scrollTop = 500;

      // Enter chunked mode: blocks hydrate like the preview (image, alert title).
      fireEvent.click(screen.getByTestId('md-open-chunked-btn'));
      const chunk0 = await screen.findByTestId('md-chunk-0');
      await waitFor(() =>
        expect(chunk0.querySelector('img')?.getAttribute('src')).toContain('/md-img/7/images/a.png'),
      );
      expect(chunk0.querySelector('[data-md-alert-title]')).toHaveTextContent('Note');
      expect(screen.getByTestId('md-toc-toggle-btn')).toBeInTheDocument();

      // External change while chunked: re-indexes, TOC and banners are not cleared.
      rerender(pane(1, html.replace('Title', 'Title v2')));
      await waitFor(() => expect(indexSpy).toHaveBeenCalledTimes(2));
      expect(screen.getByTestId('md-toc-toggle-btn')).toBeInTheDocument();
      expect(screen.getByTestId('md-truncated-banner')).toBeInTheDocument();
      expect(screen.getByTestId('md-remote-images-banner')).toBeInTheDocument();

      // Back to the preview: full rehydration on the fresh article.
      fireEvent.click(screen.getByTestId('md-open-chunked-btn'));
      const back = await screen.findByTestId('md-article');
      await waitFor(() =>
        expect(back.querySelector('img')?.getAttribute('src')).toContain('/md-img/7/images/a.png'),
      );
      expect(screen.getByTestId('md-code-copy-btn')).toBeInTheDocument();
      expect(back.querySelector('table')?.parentElement).toHaveClass('ov-md-table-wrap');
      expect(back.querySelector('[data-md-alert-title]')).toHaveTextContent('Note');
      expect(screen.getByTestId('md-remote-images-banner')).toBeInTheDocument();
      // Reading position and Ctrl+wheel zoom survive the round trip.
      expect((back.parentElement as HTMLElement).scrollTop).toBe(500);
      fireEvent.wheel(back.parentElement as HTMLElement, { ctrlKey: true, deltaY: -100 });
      expect(onAdjustFontSize).toHaveBeenCalledWith(1);
      // Link interception is live again.
      fireEvent.click(screen.getByText('other'));
      expect(onOpenUri).toHaveBeenCalledWith(
        expect.stringContaining('other.md'),
        expect.objectContaining({ fragment: null }),
      );
    } finally {
      Element.prototype.getBoundingClientRect = originalRect;
    }
  });

  it('re-indexes on content revision, preserving the block anchor', async () => {
    const blocks = makeBlocks(10);
    const indexSpy = vi
      .spyOn(engineClient, 'textMdIndex')
      .mockResolvedValueOnce(indexResponse(blocks, 1))
      .mockResolvedValue(indexResponse(blocks, 2));
    vi.spyOn(engineClient, 'textMdRenderChunk').mockImplementation(
      async (_docId, blockStart, _count, epoch) => ({
        block_start: blockStart,
        block_count: 1,
        render_epoch: epoch,
        html: `<p>Chunk ${blockStart} v${epoch}</p>`,
        truncated: false,
      }),
    );
    const { rerenderChunked } = await renderChunked({ contentRevision: 0 });
    expect(await screen.findByTestId('md-chunk-0')).toHaveTextContent('Chunk 0 v1');
    const scroller = screen.getByTestId('md-chunked-scroller');
    fireEvent.scroll(scroller, { target: { scrollTop: 1700 } });
    expect(await screen.findByTestId('md-chunk-4')).toHaveTextContent('Chunk 4 v1');

    rerenderChunked({ contentRevision: 1 });
    await waitFor(() => expect(indexSpy).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('md-chunk-4')).toHaveTextContent('Chunk 4 v2');
    expect(scroller.scrollTop).toBe(1700);
  });

  it('first screen of a large index mounts only the window; stepping to the end releases it', async () => {
    const blocks = makeBlocks(60);
    vi.spyOn(engineClient, 'textMdIndex').mockResolvedValue(indexResponse(blocks, 1));
    const renderSpy = vi
      .spyOn(engineClient, 'textMdRenderChunk')
      .mockImplementation(async (_docId, blockStart, _count, epoch) => ({
        block_start: blockStart,
        block_count: 1,
        render_epoch: epoch,
        html: `<p>Chunk ${blockStart}</p>`,
        truncated: false,
      }));
    await renderChunked();
    expect(await screen.findByTestId('md-chunk-0')).toBeInTheDocument();
    expect(screen.queryByTestId('md-chunk-59')).not.toBeInTheDocument();
    expect(renderSpy.mock.calls.length).toBeLessThanOrEqual(4);
    expect(renderSpy.mock.calls.every((call) => (call[1] as number) < 4)).toBe(true);

    const scroller = screen.getByTestId('md-chunked-scroller');
    for (const top of [4000, 8000, 12000, 16000, 20000, 23200]) {
      fireEvent.scroll(scroller, { target: { scrollTop: top } });
      const near = Math.min(59, Math.floor(top / 400));
      expect(await screen.findByTestId(`md-chunk-${near}`)).toBeInTheDocument();
    }
    expect(screen.getByTestId('md-chunk-59')).toBeInTheDocument();
    expect(screen.queryByTestId('md-chunk-0')).not.toBeInTheDocument();
    expect(screen.queryByTestId('md-chunk-placeholder-0')).not.toBeInTheDocument();
  });

  it('stale epoch responses never mount; the view re-indexes and recovers', async () => {
    const blocks = makeBlocks(3);
    const indexSpy = vi
      .spyOn(engineClient, 'textMdIndex')
      .mockResolvedValueOnce(indexResponse(blocks, 1))
      .mockResolvedValue(indexResponse(blocks, 2));
    vi.spyOn(engineClient, 'textMdRenderChunk').mockImplementation(
      async (_docId, blockStart, _count, epoch) => ({
        block_start: blockStart,
        block_count: 1,
        // Epoch 1 answers with a superseded epoch: fenced out, never mounted.
        render_epoch: epoch === 1 ? 999 : epoch,
        html: epoch === 1 ? '<p>Stale</p>' : `<p>Fresh ${blockStart}</p>`,
        truncated: false,
      }),
    );
    await renderChunked();
    expect(await screen.findByTestId('md-chunk-0')).toHaveTextContent('Fresh 0');
    expect(screen.queryByText('Stale')).not.toBeInTheDocument();
    expect(indexSpy).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('md-chunk-failed-0')).not.toBeInTheDocument();
  });

  it('persistently stale epoch surfaces a stale error instead of looping', async () => {
    const blocks = makeBlocks(2);
    const indexSpy = vi
      .spyOn(engineClient, 'textMdIndex')
      .mockResolvedValue(indexResponse(blocks, 1));
    vi.spyOn(engineClient, 'textMdRenderChunk').mockRejectedValue({
      code: 'INTERNAL_ERROR',
      recoverable: true,
      params: { detail: 'markdown_stale_epoch' },
    });
    await renderChunked();
    const error = await screen.findByTestId('md-chunk-error');
    expect(error).toHaveAttribute('data-error-kind', 'stale');
    expect(screen.getByTestId('md-chunk-error-retry-btn')).toBeInTheDocument();
    // Initial index + capped auto re-indexes, then it stops.
    expect(indexSpy.mock.calls.length).toBeLessThanOrEqual(4);
    expect(screen.queryByTestId('md-chunk-failed-0')).not.toBeInTheDocument();
  });

  it('LRU eviction never blanks the visible window and revisits refetch', async () => {
    const blocks = makeBlocks(8);
    vi.spyOn(engineClient, 'textMdIndex').mockResolvedValue(indexResponse(blocks, 1));
    const renderSpy = vi
      .spyOn(engineClient, 'textMdRenderChunk')
      .mockImplementation(async (_docId, blockStart, _count, epoch) => ({
        block_start: blockStart,
        block_count: 1,
        render_epoch: epoch,
        html: `<p>${blockStart}${'x'.repeat(600)}</p>`,
        truncated: false,
      }));
    // Budget holds roughly one block; the mounted window is pinned regardless.
    await renderChunked({ cacheBudgetBytes: 2048 });
    for (let i = 0; i < 4; i++) {
      expect(await screen.findByTestId(`md-chunk-${i}`)).toBeInTheDocument();
    }
    const scroller = screen.getByTestId('md-chunked-scroller');
    fireEvent.scroll(scroller, { target: { scrollTop: 2400 } });
    expect(await screen.findByTestId('md-chunk-7')).toBeInTheDocument();
    // Back to the top: evicted blocks are refetched, not left blank.
    fireEvent.scroll(scroller, { target: { scrollTop: 0 } });
    expect(await screen.findByTestId('md-chunk-0')).toBeInTheDocument();
    expect(screen.queryByTestId('md-chunk-placeholder-0')).not.toBeInTheDocument();
    expect(renderSpy.mock.calls.filter((call) => call[1] === 0)).toHaveLength(2);
  });

  it('a single block larger than the cache budget stays resident without retry looping', async () => {
    const blocks = makeBlocks(2);
    vi.spyOn(engineClient, 'textMdIndex').mockResolvedValue(indexResponse(blocks, 1));
    const renderSpy = vi
      .spyOn(engineClient, 'textMdRenderChunk')
      .mockImplementation(async (_docId, blockStart, _count, epoch) => ({
        block_start: blockStart,
        block_count: 1,
        render_epoch: epoch,
        html: blockStart === 0 ? `<p>${'y'.repeat(5000)}</p>` : '<p>small</p>',
        truncated: false,
      }));
    await renderChunked({ cacheBudgetBytes: 1024 });
    expect(await screen.findByTestId('md-chunk-0')).toBeInTheDocument();
    expect(await screen.findByTestId('md-chunk-1')).toBeInTheDocument();
    await waitFor(() => expect(renderSpy.mock.calls.filter((c) => c[1] === 0)).toHaveLength(1));
    expect(screen.queryByTestId('md-chunk-failed-0')).not.toBeInTheDocument();
  });

  it('shows index loading, then a load error with retry', async () => {
    const blocks = makeBlocks(2);
    let rejectIndex: (error: Error) => void = () => {};
    const indexSpy = vi
      .spyOn(engineClient, 'textMdIndex')
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectIndex = reject;
          }),
      )
      .mockResolvedValue(indexResponse(blocks, 1));
    vi.spyOn(engineClient, 'textMdRenderChunk').mockImplementation(
      async (_docId, blockStart, _count, epoch) => ({
        block_start: blockStart,
        block_count: 1,
        render_epoch: epoch,
        html: `<p>Chunk ${blockStart}</p>`,
        truncated: false,
      }),
    );
    await renderChunked();
    expect(await screen.findByTestId('md-chunk-loading')).toBeInTheDocument();
    rejectIndex(new Error('boom'));
    const error = await screen.findByTestId('md-chunk-error');
    expect(error).toHaveAttribute('data-error-kind', 'load');
    expect(error).toHaveTextContent('Could not load this part of the document.');
    fireEvent.click(screen.getByTestId('md-chunk-error-retry-btn'));
    expect(await screen.findByTestId('md-chunk-0')).toHaveTextContent('Chunk 0');
    expect(indexSpy).toHaveBeenCalledTimes(2);
  });

  it('failed blocks keep their height and retry in place', async () => {
    const blocks = makeBlocks(2);
    vi.spyOn(engineClient, 'textMdIndex').mockResolvedValue(indexResponse(blocks, 1));
    let failFirst = true;
    vi.spyOn(engineClient, 'textMdRenderChunk').mockImplementation(
      async (_docId, blockStart, _count, epoch) => {
        if (blockStart === 0 && failFirst) throw new Error('boom');
        return {
          block_start: blockStart,
          block_count: 1,
          render_epoch: epoch,
          html: `<p>Chunk ${blockStart}</p>`,
          truncated: false,
        };
      },
    );
    await renderChunked();
    const failed = await screen.findByTestId('md-chunk-failed-0');
    expect(failed.style.minHeight).toBe('400px');
    failFirst = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('md-chunk-0')).toHaveTextContent('Chunk 0');
  });

  it('chunked blocks use preview styling, font size, width, hydration and link interception', async () => {
    const blocks = makeBlocks(8);
    const headings = [
      { heading_index: 0, level: 1, title: 'Target', slug: 'target', line: 50, block_id: 5 },
    ];
    vi.spyOn(engineClient, 'textMdIndex').mockResolvedValue(indexResponse(blocks, 1, headings));
    vi.spyOn(engineClient, 'textMdRenderChunk').mockImplementation(
      async (_docId, blockStart, _count, epoch) => ({
        block_start: blockStart,
        block_count: 1,
        render_epoch: epoch,
        html:
          blockStart === 0
            ? '<p><img src="omniview-md-rel://img/a.png" alt="A" /></p>' +
              '<div class="ov-md-alert" data-md-alert="note"><div data-md-alert-title="note"></div><p>n</p></div>' +
              '<table><tbody><tr><td>c</td></tr></tbody></table>' +
              '<p><a href="other.md">other</a> <a href="#target">jump</a></p>'
            : `<p>Chunk ${blockStart}</p>`,
        truncated: false,
      }),
    );
    const onOpenUri = vi.fn();
    await renderChunked({
      fontSize: 18,
      widthMode: 'full',
      alertTitles: { note: 'Note' },
      docUri: 'file:///D:/repo/docs/guide.md',
      onOpenUri,
    });
    const chunk0 = await screen.findByTestId('md-chunk-0');
    const article = chunk0.parentElement as HTMLElement;
    expect(article).toHaveClass('ov-markdown');
    expect(article).toHaveClass('max-w-none');
    expect(article.style.fontSize).toBe('18px');
    await waitFor(() =>
      expect(chunk0.querySelector('img')?.getAttribute('src')).toContain('/md-img/3/img/a.png'),
    );
    expect(chunk0.querySelector('[data-md-alert-title]')).toHaveTextContent('Note');
    expect(chunk0.querySelector('table')?.parentElement).toHaveClass('ov-md-table-wrap');
    fireEvent.click(screen.getByText('other'));
    expect(onOpenUri).toHaveBeenCalledWith(
      expect.stringContaining('other.md'),
      expect.objectContaining({ fragment: null }),
    );
    // Fragment links jump through the index headings to the target block.
    fireEvent.click(screen.getByText('jump'));
    expect(screen.getByTestId('md-chunked-scroller').scrollTop).toBe(2000);
    expect(await screen.findByTestId('md-chunk-5')).toBeInTheDocument();
  });

  it('MD-03: whole-doc TOC jumps past preview cap and Alt+ArrowLeft returns to origin chunk', async () => {
    const blocks = makeBlocks(10);
    const headings = [
      { heading_index: 0, level: 1, title: 'Intro', slug: 'intro', line: 0, block_id: 0 },
      { heading_index: 1, level: 2, title: 'TailChapter', slug: 'tailchapter', line: 80, block_id: 8 },
    ];
    vi.spyOn(engineClient, 'textMdIndex').mockResolvedValue(indexResponse(blocks, 1, headings));
    vi.spyOn(engineClient, 'textMdRenderChunk').mockImplementation(
      async (_docId, blockStart, _count, epoch) => ({
        block_start: blockStart,
        block_count: 1,
        render_epoch: epoch,
        html:
          blockStart === 0
            ? '<h1 id="ov-md-h-0" data-source-line="0">Intro</h1>'
            : blockStart === 8
              ? '<h2 id="ov-md-h-1" data-source-line="80">TailChapter</h2>'
              : `<p data-source-line="${blockStart * 10}">Chunk ${blockStart}</p>`,
        truncated: false,
      }),
    );
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <MarkdownViewerPane
          docId={42}
          html={'<h1 id="ov-md-h-0" data-source-line="0">Intro</h1><div data-md-truncated="true" data-md-preview-lines="2000"></div>'}
          fontSize={14}
          widthMode="standard"
          tocOpen
          chunkedMode
          onTocChange={vi.fn()}
          onAdjustFontSize={vi.fn()}
        />
      </I18nextProvider>,
    );
    await screen.findByTestId('md-chunk-0');
    const tocBtn = await screen.findByRole('button', { name: 'TailChapter' });
    fireEvent.click(tocBtn);
    await screen.findByTestId('md-chunk-8');
    expect(screen.getByTestId('md-chunked-scroller').scrollTop).toBeGreaterThanOrEqual(3000);

    // Alt+ArrowLeft steps back to the origin block 0.
    fireEvent.keyDown(window, { key: 'ArrowLeft', altKey: true });
    await waitFor(() => expect(screen.getByTestId('md-chunked-scroller').scrollTop).toBe(0));
  });

  it('MD-03: cross-chunk fragment resolves non-heading anchors (equations/footnotes)', async () => {
    const blocks = makeBlocks(8);
    const anchors = [
      { id: 'ov-md-math-eq:a', block_id: 6, line: 60 },
      { id: 'ov-md-fnref-1', block_id: 5, line: 50 },
    ];
    vi.spyOn(engineClient, 'textMdIndex').mockResolvedValue(indexResponse(blocks, 1, [], anchors));
    vi.spyOn(engineClient, 'textMdRenderChunk').mockImplementation(
      async (_docId, blockStart, _count, epoch) => ({
        block_start: blockStart,
        block_count: 1,
        render_epoch: epoch,
        html:
          blockStart === 0
            ? '<p><a href="#ov-md-math-eq:a">eq-link</a></p>'
            : blockStart === 6
              ? '<div id="ov-md-math-eq:a" data-source-line="60">E=mc^2</div>'
              : `<p>Chunk ${blockStart}</p>`,
        truncated: false,
      }),
    );
    await renderChunked();
    await screen.findByTestId('md-chunk-0');
    fireEvent.click(screen.getByText('eq-link'));
    expect(screen.getByTestId('md-chunked-scroller').scrollTop).toBe(2400);
    expect(await screen.findByTestId('md-chunk-6')).toHaveTextContent('E=mc^2');
  });

  it('MD-03: cross-chunk search calls textMdSearch, mounts target chunk on F3 step, and cancels on query clear', async () => {
    const blocks = makeBlocks(10);
    vi.spyOn(engineClient, 'textMdIndex').mockResolvedValue(indexResponse(blocks, 3));
    vi.spyOn(engineClient, 'textMdRenderChunk').mockImplementation(
      async (_docId, blockStart, _count, epoch) => ({
        block_start: blockStart,
        block_count: 1,
        render_epoch: epoch,
        html: blockStart === 7 ? '<p data-source-line="70">Found needle here</p>' : `<p>Chunk ${blockStart}</p>`,
        truncated: false,
      }),
    );
    const searchSpy = vi.spyOn(engineClient, 'textMdSearch').mockResolvedValue({
      hits: [
        { block_id: 0, block_hit_index: 0, line: 0 },
        { block_id: 7, block_hit_index: 0, line: 70 },
      ],
      total_hits: 2,
      truncated: false,
      render_epoch: 3,
    });
    const onCount = vi.fn();
    const { rerenderChunked } = await renderChunked({
      searchQuery: 'needle',
      readerHitIndex: 0,
      onReaderSearchCountChange: onCount,
    });
    await screen.findByTestId('md-chunk-0');
    await waitFor(() => expect(searchSpy).toHaveBeenCalledWith(3, 'needle', false, false, 3, expect.any(Number)));
    await waitFor(() => expect(onCount).toHaveBeenCalledWith(2));

    // Step to hit index 1 (in unmounted block 7) -> mounts block 7 and highlights.
    rerenderChunked({ searchQuery: 'needle', readerHitIndex: 1, onReaderSearchCountChange: onCount });
    await screen.findByTestId('md-chunk-7');
    expect(screen.getByTestId('md-chunked-scroller').scrollTop).toBeGreaterThanOrEqual(2400);

    // Clearing query resets hit count to 0.
    rerenderChunked({ searchQuery: '', readerHitIndex: 0, onReaderSearchCountChange: onCount });
    await waitFor(() => expect(onCount).toHaveBeenCalledWith(0));
  });

  it('MD-03: auto-enters chunked mode for deep restoreTarget past preview cap and reflows cleanly', async () => {
    const blocks = makeBlocks(8);
    vi.spyOn(engineClient, 'textMdIndex').mockResolvedValue(indexResponse(blocks, 1));
    vi.spyOn(engineClient, 'textMdRenderChunk').mockImplementation(
      async (_docId, blockStart, _count, epoch) => ({
        block_start: blockStart,
        block_count: 1,
        render_epoch: epoch,
        html: `<p data-source-line="${blockStart * 10}">Deep ${blockStart}</p>`,
        truncated: false,
      }),
    );
    const onChunkedChange = vi.fn();
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <MarkdownViewerPane
          docId={43}
          html={'<p data-source-line="0">Head</p><div data-md-truncated="true" data-md-preview-lines="2000"></div>'}
          fontSize={14}
          widthMode="standard"
          tocOpen={false}
          restoreTarget={{ kind: 'line', line: 2500 }}
          onChunkedModeChange={onChunkedChange}
          onTocChange={vi.fn()}
          onAdjustFontSize={vi.fn()}
        />
      </I18nextProvider>,
    );
    await waitFor(() => expect(onChunkedChange).toHaveBeenCalledWith(true));
    expect(await screen.findByTestId('md-chunked-scroller')).toBeInTheDocument();
  });

  it('MD-03: bounded full print assembles chunks from block 0, shows truncation banner when capped, and cleans up afterprint', async () => {
    const blocks = makeBlocks(3);
    vi.spyOn(engineClient, 'textMdIndex').mockResolvedValue({
      ...indexResponse(blocks, 2),
      truncated: true,
      total_lines: 5000,
    });
    const renderSpy = vi.spyOn(engineClient, 'textMdRenderChunk').mockImplementation(
      async (_docId, blockStart, _count, epoch) => ({
        block_start: blockStart,
        block_count: 1,
        render_epoch: epoch,
        html: `<p>PRINT_CHUNK_${blockStart}</p>`,
        truncated: true,
      }),
    );
    let sawAllChunks = false;
    let sawTruncatedBanner = false;
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {
      const surface = document.querySelector('[data-testid="md-chunk-print-surface"]');
      sawAllChunks =
        Boolean(surface?.textContent?.includes('PRINT_CHUNK_0')) &&
        Boolean(surface?.textContent?.includes('PRINT_CHUNK_1')) &&
        Boolean(surface?.textContent?.includes('PRINT_CHUNK_2'));
      sawTruncatedBanner = Boolean(surface?.querySelector('[data-testid="md-print-truncated-banner"]'));
      window.dispatchEvent(new Event('afterprint'));
    });

    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const printRef = { current: null as (() => void) | null };
    render(
      <I18nextProvider i18n={i18n}>
        <MarkdownViewerPane
          docId={44}
          html={'<p>Head</p><div data-md-truncated="true" data-md-preview-lines="2000"></div>'}
          fontSize={14}
          widthMode="standard"
          tocOpen={false}
          chunkedMode
          printRef={printRef}
          onTocChange={vi.fn()}
          onAdjustFontSize={vi.fn()}
        />
      </I18nextProvider>,
    );
    await screen.findByTestId('md-chunk-0');
    await waitFor(() => expect(printRef.current).not.toBeNull());
    printRef.current!();
    await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1));
    expect(renderSpy).toHaveBeenCalledWith(44, 0, 1, 2, expect.any(Number));
    expect(renderSpy).toHaveBeenCalledWith(44, 1, 1, 2, expect.any(Number));
    expect(renderSpy).toHaveBeenCalledWith(44, 2, 1, 2, expect.any(Number));
    expect(sawAllChunks).toBe(true);
    expect(sawTruncatedBanner).toBe(true);
    await waitFor(() => expect(screen.queryByTestId('md-chunk-print-surface')).not.toBeInTheDocument());
  });
});
