import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { buildMarkdownLocalImageUrl } from '../services/assets';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, TabViewState } from '../types/engine';
import { TextViewer } from '../components/TextViewer';
import { MarkdownViewerPane } from '../components/text/MarkdownViewerPane';
import {
  classifyMarkdownLink,
  displayMarkdownLink,
  markdownLinkAddress,
} from '../components/text/utils/markdownLinks';
import { takeContextMenuContributions } from '../utils/contextMenuContributions';
import {
  clearPendingFragment,
  peekPendingFragment,
  setPendingFragment,
} from '../utils/pendingFragments';

const DOC_URI = 'file:///D:/repo/docs/guide.md';
const PX_PER_LINE = 20;

/** Fake layout: tagged blocks sit at `line * 20 px` in the reader's scroll content. */
function installFakeLayout() {
  const originalRect = Element.prototype.getBoundingClientRect;
  const originalScroll = Element.prototype.scrollIntoView;
  const scrollerOf = (el: Element) =>
    el.closest('[data-testid="md-article"]')?.parentElement as HTMLElement | undefined;
  Element.prototype.getBoundingClientRect = function fakeRect(this: Element) {
    const el = this as HTMLElement;
    const rect = (top: number, height: number) =>
      ({ top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top }) as DOMRect;
    const scroller = scrollerOf(el);
    if (scroller && el.dataset.sourceLine !== undefined) {
      return rect(Number(el.dataset.sourceLine) * PX_PER_LINE - scroller.scrollTop, 10 * PX_PER_LINE);
    }
    if (Array.from(el.children).some((c) => c.getAttribute('data-testid') === 'md-article')) {
      return rect(0, 600);
    }
    return originalRect.call(this);
  };
  // jsdom has no scrolling: jump straight to the top of the tagged block holding the target.
  Element.prototype.scrollIntoView = function fakeScrollIntoView(this: Element) {
    const scroller = scrollerOf(this);
    const line = (this.closest('[data-source-line]') as HTMLElement | null)?.dataset.sourceLine;
    if (scroller && line !== undefined) scroller.scrollTop = Number(line) * PX_PER_LINE;
  };
  return () => {
    Element.prototype.getBoundingClientRect = originalRect;
    Element.prototype.scrollIntoView = originalScroll;
  };
}

const LINKS_HTML = [
  '<p data-source-line="0"><a href="#target">jump</a> <a href="other.md#setup">other</a> ',
  '<a href="../README.zh-CN.md">parent</a> <a href="assets/">folder</a> <a href="/root.md">root</a> ',
  '<a href="has%20space.md">spaced</a></p>',
  ...Array.from({ length: 7 }, (_, i) => `<p data-source-line="${(i + 1) * 10}">Block ${i + 1}</p>`),
  '<h2 id="ov-md-h-0" data-md-slug="target" data-source-line="80">Target</h2>',
  '<p data-source-line="90"><img src="omniview-md-rel://img/arch.png" alt="arch" />',
  '<img src="omniview-md-rel://../../shared/logo%20one.png" alt="parent logo" /></p>',
].join('');

async function renderPane(props: Partial<Parameters<typeof MarkdownViewerPane>[0]> = {}) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const handlers = {
    onOpenUri: vi.fn(),
    onRevealUri: vi.fn(),
    onFindText: vi.fn(),
  };
  render(
    <I18nextProvider i18n={i18n}>
      <MarkdownViewerPane
        docId={950}
        html={LINKS_HTML}
        fontSize={14}
        widthMode="standard"
        tocOpen={false}
        docUri={DOC_URI}
        onTocChange={vi.fn()}
        onAdjustFontSize={vi.fn()}
        {...handlers}
        {...props}
      />
    </I18nextProvider>,
  );
  return handlers;
}

const scroller = () => screen.getByTestId('md-article').parentElement as HTMLElement;

/** Numbered equations and `\eqref` links as the renderer writes them. */
const EQUATIONS_HTML = [
  '<p data-source-line="0">See <span class="ov-md-math" data-md-tex="\\eqref{eq:e}"><math><mtext>',
  '<a href="#ov-md-math-eq:e">(1)</a></mtext></math></span> and <span class="ov-md-math">',
  '<math><mtext><a href="#ov-md-math-a%20b">(2)</a></mtext></math></span>.</p>',
  ...Array.from({ length: 5 }, (_, i) => `<p data-source-line="${(i + 1) * 10}">Block ${i + 1}</p>`),
  '<p data-source-line="60"><span class="ov-md-math ov-md-math-display ov-md-math-numbered">',
  '<math display="block"><mtable><mtr><mtd></mtd><mtd><mi>E</mi></mtd>',
  '<mtd id="ov-md-math-eq:e"><mtext>(1)</mtext></mtd></mtr></mtable></math></span></p>',
  '<p data-source-line="70"><span class="ov-md-math ov-md-math-display ov-md-math-numbered">',
  '<math display="block"><mtable><mtr><mtd></mtd><mtd><mi>x</mi></mtd>',
  '<mtd id="ov-md-math-a%20b"><mtext>(2)</mtext></mtd></mtr></mtable></math></span></p>',
].join('');

describe('Markdown link targets', () => {
  it('classifies links relative to the document', () => {
    expect(classifyMarkdownLink('#x', DOC_URI)).toEqual({ kind: 'fragment', href: '#x' });
    expect(classifyMarkdownLink('#blocked-unsafe-url', DOC_URI)).toEqual({ kind: 'unsupported' });
    expect(classifyMarkdownLink('https://a.example/b', DOC_URI)).toEqual({
      kind: 'external',
      url: 'https://a.example/b',
    });
    expect(classifyMarkdownLink('mailto:a@b.c', DOC_URI).kind).toBe('external');
    expect(classifyMarkdownLink('/root.md', DOC_URI)).toEqual({ kind: 'unsupported' });
    expect(classifyMarkdownLink('ftp://x/y', DOC_URI)).toEqual({ kind: 'unsupported' });
    expect(classifyMarkdownLink('other.md', DOC_URI)).toEqual({
      kind: 'document',
      uri: 'file:///D:/repo/docs/other.md',
      fragment: null,
    });
    expect(classifyMarkdownLink('../README.zh-CN.md#%E5%AE%89%E8%A3%85', DOC_URI)).toEqual({
      kind: 'document',
      uri: 'file:///D:/repo/README.zh-CN.md',
      fragment: '安装',
    });
    expect(classifyMarkdownLink('..\\AGENTS.md', DOC_URI)).toMatchObject({
      kind: 'document',
      uri: 'file:///D:/repo/AGENTS.md',
    });
    expect(classifyMarkdownLink('has%20space.md?x=1', DOC_URI)).toMatchObject({
      uri: 'file:///D:/repo/docs/has%20space.md',
    });
    expect(classifyMarkdownLink('assets/', DOC_URI)).toEqual({
      kind: 'directory',
      uri: 'file:///D:/repo/docs/assets/',
    });
    // A link back to this same file is an in-document jump.
    expect(classifyMarkdownLink('guide.md#usage', DOC_URI)).toEqual({ kind: 'fragment', href: '#usage' });
    expect(classifyMarkdownLink('./guide.md', DOC_URI)).toEqual({ kind: 'fragment', href: '#' });
    expect(classifyMarkdownLink('other.md', 'https://site.example/a.md')).toEqual({ kind: 'unsupported' });
  });

  it('builds local image URLs with leading parent folders as ?up=N', () => {
    expect(buildMarkdownLocalImageUrl(7, 'omniview-md-rel://img/a b.png')).toMatch(/\/md-img\/7\/img\/a%20b\.png$/);
    expect(buildMarkdownLocalImageUrl(7, 'omniview-md-rel://../../img/100%.png')).toMatch(
      /\/md-img\/7\/img\/100%25\.png\?up=2$/,
    );
    expect(buildMarkdownLocalImageUrl(7, '../a.png')).toMatch(/\/md-img\/7\/a\.png\?up=1$/);
  });

  it('builds copyable addresses and display text, and keeps pending fragments until cleared', () => {
    expect(markdownLinkAddress('other.md#setup', DOC_URI)).toBe('file:///D:/repo/docs/other.md#setup');
    expect(markdownLinkAddress('#usage', DOC_URI)).toBe(`${DOC_URI}#usage`);
    expect(markdownLinkAddress('https://a.example', DOC_URI)).toBe('https://a.example');
    expect(markdownLinkAddress('/root.md', DOC_URI)).toBeNull();
    expect(displayMarkdownLink(' has%20space.md ')).toBe('has space.md');
    expect(displayMarkdownLink('100%.md')).toBe('100%.md');

    setPendingFragment(DOC_URI, 'setup');
    expect(peekPendingFragment(DOC_URI)).toBe('setup');
    expect(peekPendingFragment(DOC_URI)).toBe('setup');
    clearPendingFragment(DOC_URI);
    expect(peekPendingFragment(DOC_URI)).toBeNull();
  });
});

describe('Markdown reader links, history, shortcuts and context menu', () => {
  let uninstall: () => void;

  beforeEach(() => {
    uninstall = installFakeLayout();
  });

  afterEach(() => {
    uninstall();
    vi.restoreAllMocks();
    takeContextMenuContributions();
  });

  it('opens local links as tabs, folders in the file manager, and ignores root links', async () => {
    const { onOpenUri, onRevealUri } = await renderPane();
    const click = (name: string) => fireEvent.click(screen.getByRole('link', { name }));

    expect(click('other')).toBe(false);
    expect(onOpenUri).toHaveBeenLastCalledWith('file:///D:/repo/docs/other.md', { fragment: 'setup' });
    click('parent');
    expect(onOpenUri).toHaveBeenLastCalledWith('file:///D:/repo/README.zh-CN.md', { fragment: null });
    // Middle-click follows the link as well.
    fireEvent(screen.getByRole('link', { name: 'spaced' }), new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    expect(onOpenUri).toHaveBeenLastCalledWith('file:///D:/repo/docs/has%20space.md', { fragment: null });
    click('folder');
    expect(onRevealUri).toHaveBeenCalledWith('file:///D:/repo/docs/assets/');

    onOpenUri.mockClear();
    expect(click('root')).toBe(false);
    expect(onOpenUri).not.toHaveBeenCalled();
  });

  it('shows the hovered link target in the status bar', async () => {
    await renderPane();
    fireEvent.mouseOver(screen.getByRole('link', { name: 'spaced' }));
    expect(screen.getByTestId('md-link-target')).toHaveTextContent('has space.md');
    fireEvent.mouseOver(screen.getByText('Block 3'));
    expect(screen.queryByTestId('md-link-target')).not.toBeInTheDocument();
    fireEvent.mouseOver(screen.getByRole('link', { name: 'root' }));
    expect(screen.queryByTestId('md-link-target')).not.toBeInTheDocument();
  });

  it('steps back and forward through in-document jumps with Alt+arrows and the mouse side buttons', async () => {
    await renderPane();
    scroller().scrollTop = 200;
    fireEvent.click(screen.getByRole('link', { name: 'jump' }));
    expect(scroller().scrollTop).toBe(1600);

    const altLeft = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, cancelable: true });
    window.dispatchEvent(altLeft);
    expect(altLeft.defaultPrevented).toBe(true);
    expect(scroller().scrollTop).toBe(200);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true }));
    expect(scroller().scrollTop).toBe(1600);

    const back = new MouseEvent('mouseup', { button: 3, bubbles: true, cancelable: true });
    window.dispatchEvent(back);
    expect(back.defaultPrevented).toBe(true);
    expect(scroller().scrollTop).toBe(200);
    window.dispatchEvent(new MouseEvent('mouseup', { button: 4, bubbles: true }));
    expect(scroller().scrollTop).toBe(1600);
  });

  it('jumps from equation references to the numbered row, flashes it and steps back', async () => {
    await renderPane({ html: EQUATIONS_HTML });
    const flashed = (id: string) =>
      document.getElementById(id)?.closest('mtr')?.classList.contains('ov-md-target-flash');
    // Role queries would make jsdom compute styles of MathML ancestors, which it can not do.
    const link = (href: string) => document.querySelector(`a[href="${href}"]`) as HTMLElement;

    fireEvent.click(link('#ov-md-math-eq:e'));
    expect(scroller().scrollTop).toBe(1200);
    expect(flashed('ov-md-math-eq:e')).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true }));
    expect(scroller().scrollTop).toBe(0);

    // A label with a space keeps its escape in both the id and the link to it.
    fireEvent.click(link('#ov-md-math-a%20b'));
    expect(scroller().scrollTop).toBe(1400);
    expect(flashed('ov-md-math-a%20b')).toBe(true);
  });

  it('marks long documents and jumps there at once, corrected, instead of scrolling smoothly', async () => {
    // Over 256 K characters of HTML: off-screen blocks skip layout (ov-md-long in index.css).
    const longHtml = `${LINKS_HTML}<p data-source-line="100">${'lorem '.repeat(45_000)}</p>`;
    const smooth = vi.spyOn(Element.prototype, 'scrollIntoView');
    await renderPane({ html: longHtml, tocOpen: true });
    expect(screen.getByTestId('md-article')).toHaveClass('ov-md-long');

    scroller().scrollTop = 200;
    fireEvent.click(screen.getByRole('link', { name: 'jump' }));
    // Set right away (and re-checked on the next frames), not left to a smooth scroll that would
    // aim at estimated block heights.
    expect(scroller().scrollTop).toBe(1600);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true }));
    expect(scroller().scrollTop).toBe(200);

    fireEvent.click(screen.getByTestId('md-toc-item-ov-md-h-0'));
    expect(scroller().scrollTop).toBe(1600);
    expect(smooth).not.toHaveBeenCalled();
  });

  it('keeps short documents as they were: no long-document mode, smooth jumps', async () => {
    const smooth = vi.spyOn(Element.prototype, 'scrollIntoView');
    await renderPane();
    expect(screen.getByTestId('md-article')).not.toHaveClass('ov-md-long');
    fireEvent.click(screen.getByRole('link', { name: 'jump' }));
    expect(smooth).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
  });

  it('selects only the article with Ctrl+A and prints only the article with Ctrl+P', async () => {
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});
    await renderPane();
    const ctrlA = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, cancelable: true });
    window.dispatchEvent(ctrlA);
    expect(ctrlA.defaultPrevented).toBe(true);
    const selection = window.getSelection();
    expect(selection?.rangeCount).toBe(1);
    expect(selection?.getRangeAt(0).commonAncestorContainer).toBe(screen.getByTestId('md-article'));

    const ctrlP = new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, cancelable: true });
    window.dispatchEvent(ctrlP);
    expect(ctrlP.defaultPrevented).toBe(true);
    expect(printSpy).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.ovPrint).toBe('markdown');
    window.dispatchEvent(new Event('afterprint'));
  });

  it('contributes reader entries to the shell context menu for links, images and selections', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { onOpenUri, onFindText } = await renderPane();

    fireEvent.contextMenu(screen.getByRole('link', { name: 'other' }));
    let items = takeContextMenuContributions();
    expect(items.map((i) => i.id)).toEqual(['md-select-all', 'md-open-link', 'md-copy-link']);
    expect(items.map((i) => i.label)).toEqual(['Select All', 'Open Link', 'Copy Link Address']);
    items.find((i) => i.id === 'md-copy-link')!.run();
    expect(writeText).toHaveBeenCalledWith('file:///D:/repo/docs/other.md#setup');
    items.find((i) => i.id === 'md-open-link')!.run();
    expect(onOpenUri).toHaveBeenLastCalledWith('file:///D:/repo/docs/other.md', { fragment: 'setup' });

    fireEvent.contextMenu(screen.getByAltText('arch'));
    items = takeContextMenuContributions();
    expect(items.map((i) => i.id)).toEqual(['md-select-all', 'md-open-image']);
    items[1].run();
    expect(onOpenUri).toHaveBeenLastCalledWith('file:///D:/repo/docs/img/arch.png');

    const range = document.createRange();
    range.selectNodeContents(screen.getByText('Block 2'));
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.contextMenu(screen.getByText('Block 2'));
    items = takeContextMenuContributions();
    expect(items.map((i) => i.id)).toEqual(['md-copy', 'md-select-all', 'md-find-selection']);
    items[0].run();
    expect(writeText).toHaveBeenLastCalledWith('Block 2');
    items[2].run();
    expect(onFindText).toHaveBeenCalledWith('Block 2');
    window.getSelection()!.removeAllRanges();
  });

  it('loads images from parent folders through ?up=N and opens them as files', async () => {
    const { onOpenUri } = await renderPane();
    const img = screen.getByAltText('parent logo');
    // `..` would be dropped from a URL path, so the parent count travels in the query.
    expect(img.getAttribute('src')).toMatch(/\/md-img\/950\/shared\/logo%20one\.png\?up=2$/);
    expect(img.getAttribute('data-md-src')).toBe('../../shared/logo%20one.png');

    fireEvent.contextMenu(img);
    const items = takeContextMenuContributions();
    expect(items.map((i) => i.id)).toEqual(['md-select-all', 'md-open-image']);
    items[1].run();
    expect(onOpenUri).toHaveBeenLastCalledWith('file:///D:/shared/logo%20one.png');
  });
});

function makeTab(docId: number, uri = DOC_URI): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `link-${docId}`,
    uri,
    viewer_kind: 'text',
    capabilities: { read: true, search: true, outline: false, text_extract: true, edit: false, export: false },
    metadata: { title: 'guide.md', mime_or_ext: 'md', size_bytes: 2048 },
    fast_fingerprint: `fp-link-${docId}`,
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 1,
  };
}

function mockTextViewerDocument() {
  vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
  vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
    encoding: 'UTF-8',
    detected_encoding: 'UTF-8',
    total_lines: 100,
    file_size: 2048,
    indexing_complete: true,
    is_markdown: true,
    is_csv: false,
    supported_encodings: ['UTF-8'],
  });
  vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_d, start) => ({
    start_line: start,
    total_lines: 100,
    indexing_complete: true,
    lines: [{ line_number: start, byte_offset: 0, text: 'line', truncated: false, total_line_bytes: 4 }],
  }));
  vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
    total_lines: 100,
    buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
    sampled: false,
    level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 100 },
    has_timestamps: false,
    has_stack_traces: false,
  });
  return vi.spyOn(engineClient, 'textRenderMarkdown').mockResolvedValue(LINKS_HTML);
}

function presetView(docId: number, patch: Partial<TabViewState>) {
  const base: TabViewState = { startLine: 0, colStart: 0, wrap: false, fontSize: 14, viewMode: 'source' };
  useAppStore.setState({ viewerStates: { [docId]: { ...base, ...patch } } });
}

async function renderViewer(tab: DocOpenResponse) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  render(
    <I18nextProvider i18n={i18n}>
      <TextViewer tab={tab} />
    </I18nextProvider>,
  );
  const article = await screen.findByTestId('md-article');
  await act(async () => {});
  return article;
}

describe('Markdown reader opened from a link, and refreshed after edits on disk', () => {
  let uninstall: () => void;

  beforeEach(() => {
    uninstall = installFakeLayout();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  afterEach(() => {
    uninstall();
    vi.restoreAllMocks();
  });

  it('shows the linked heading in the rendered view, even when the file was last read as source', async () => {
    mockTextViewerDocument();
    presetView(960, { viewMode: 'source', startLine: 10 });
    setPendingFragment(DOC_URI, 'target');
    await renderViewer(makeTab(960));
    await waitFor(() => expect(scroller().scrollTop).toBe(1600));
    expect(peekPendingFragment(DOC_URI)).toBeNull();
  });

  it('re-renders after the file changes on disk, keeping the position, and checks only while reading', async () => {
    const renderMd = mockTextViewerDocument();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const poll = vi.spyOn(engineClient, 'textPollTail').mockResolvedValue({
      kind: 'unchanged',
      total_lines: 100,
      added_lines: 0,
      file_size: 2048,
      filtered_total_lines: null,
    });
    presetView(961, {
      viewMode: 'markdown',
      startLine: 45,
      mdReaderAnchor: { line: 40, nth: 0, ratio: 0.5, topLine: 45 },
    });
    await renderViewer(makeTab(961));
    await waitFor(() => expect(scroller().scrollTop).toBe(900));

    // Unchanged file: nothing is fetched again.
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(poll).toHaveBeenCalledTimes(1));
    expect(renderMd).toHaveBeenCalledTimes(1);

    // Saved again with the same content: the HTML is identical, so the page is left alone and
    // no restore re-applies the old position over where the view is now.
    poll.mockResolvedValueOnce({
      kind: 'rotated',
      total_lines: 100,
      added_lines: 100,
      file_size: 2048,
      filtered_total_lines: null,
    });
    scroller().scrollTop = 1300;
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(renderMd).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(scroller().scrollTop).toBe(1300);

    // Saved by an editor: the new HTML comes in and the reader stays at the same spot.
    poll.mockResolvedValueOnce({
      kind: 'rotated',
      total_lines: 101,
      added_lines: 101,
      file_size: 2050,
      filtered_total_lines: null,
    });
    renderMd.mockResolvedValueOnce(LINKS_HTML.replace('Block 3', 'Block 3 (edited)'));
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(await screen.findByText('Block 3 (edited)')).toBeInTheDocument();
    await waitFor(() => expect(scroller().scrollTop).toBe(900));

    // The source view does not poll.
    fireEvent.click(screen.getByRole('button', { name: 'Switch to source view' }));
    await screen.findByRole('button', { name: 'Switch to reader view' });
    poll.mockClear();
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(poll).not.toHaveBeenCalled();
  });
});
