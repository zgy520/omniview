import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { EpubViewer } from '../components/EpubViewer';
import {
  bridgeEpubFrameEvents,
  buildEpubFrameCsp,
  EPUB_FRAME_SANDBOX,
  originalTargetOf,
  prepareEpubFrameDocument,
} from '../components/epub/epubFrameDocument';
import { initI18nWithManifest } from '../i18n';
import projectCss from '../index.css?raw';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, EpubBookInfo, EpubChapterContent } from '../types/engine';
import { getViewportFitController } from '../utils/viewportFitRegistry';
import { frameScreen } from './support/frames';
import { PRELOAD_TIMEOUT_MS, preloadViewers } from './support/preloadViewers';

/**
 * Book frames (ADR-006): every chapter document on screen lives in its own sandboxed, script-less
 * iframe. These tests pin the isolation and the bridges back to the app.
 */

const baseTab: DocOpenResponse = {
  doc_id: 90,
  file_id: 'epub-frame',
  uri: 'file:///D:/epubs/frame.epub',
  viewer_kind: 'epub',
  capabilities: {
    read: true,
    search: false,
    outline: true,
    text_extract: false,
    edit: false,
    export: false,
  },
  metadata: { title: 'frame.epub', mime_or_ext: 'epub', size_bytes: 4096 },
  fast_fingerprint: 'fp-epub-frame',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 1,
};

function bookOf(chapters: number): EpubBookInfo {
  const spine = Array.from({ length: chapters }, (_, i) => ({
    index: i,
    id: `c${i + 1}`,
    href: `OEBPS/c${i + 1}.xhtml`,
    media_type: 'application/xhtml+xml',
    linear: true,
    properties: '',
    byte_len: 256,
  }));
  return {
    title: 'Frame Book',
    author: 'QA',
    language: 'en',
    publisher: '',
    description: '',
    unique_identifier: '',
    cover_href: null,
    page_progression: 'ltr',
    rendition_layout: 'reflowable',
    rendition_spread: 'auto',
    total_spine_bytes: chapters * 256,
    spine_count: chapters,
    spine,
    toc: spine.map((s) => ({
      title: `Chapter ${s.index + 1}`,
      level: 1,
      spine_index: s.index,
      fragment: null,
      href: s.href,
    })),
    landmarks: [],
    page_list: [],
    epub_version: '3.0',
    pub_date: '',
    rights: '',
    subjects: [],
    writing_mode_hint: null,
    direction_hint: null,
  };
}

function mockBook(chapters: Array<Partial<EpubChapterContent> & { html: string }>) {
  vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(bookOf(chapters.length));
  vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) => ({
    spine_index: idx,
    title: `Chapter ${idx + 1}`,
    href: `OEBPS/c${idx + 1}.xhtml`,
    css: '',
    is_fixed_layout: false,
    linear: true,
    fixed_viewport: null,
    root: { html: {}, body: {} },
    prev_index: idx > 0 ? idx - 1 : null,
    next_index: idx + 1 < chapters.length ? idx + 1 : null,
    ...chapters[idx],
  }));
  vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
}

async function renderViewer(tab: DocOpenResponse = baseTab) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  return render(
    <I18nextProvider i18n={i18n}>
      <EpubViewer tab={tab} />
    </I18nextProvider>,
  );
}

function stageFrame(): HTMLIFrameElement {
  return frameScreen.getByTestId('epub-stage-frame') as HTMLIFrameElement;
}

const originalUserAgent = navigator.userAgent;

describe('EPUB book frames', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    // Pin the Windows WebView2 origin form (QA-05) for the *.localhost URLs.
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      configurable: true,
    });
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'userAgent', {
      value: originalUserAgent,
      configurable: true,
    });
  });

  it('keeps book markup, publisher styles and resources inside a sandboxed, script-less frame', async () => {
    mockBook([
      {
        html: [
          '<p data-ov-block="0">Opening words.</p>',
          // Class names that are app utilities must not reach the app.
          '<div class="contents hidden grid" data-ov-block="1"><p>Table of contents</p></div>',
          '<a class="fixed inset-0 z-50 opacity-0" href="https://tracker.example/x">overlay</a>',
          '<img src="omniview-epub://res/OEBPS/fig.png" alt="Figure" />',
        ].join(''),
        css: '@layer ov-epub-pub { .ov-epub-publisher p { color: #123456; } }',
      },
    ]);
    await renderViewer();

    const paragraph = await frameScreen.findByText('Opening words.');
    const frame = stageFrame();
    const frameDoc = frame.contentDocument!;

    // The book's elements belong to the frame document, not to the app.
    expect(paragraph.ownerDocument).toBe(frameDoc);
    expect(frameScreen.getByText('Table of contents').ownerDocument).toBe(frameDoc);
    expect(frameScreen.getByText('overlay').ownerDocument).toBe(frameDoc);
    expect(document.body.contains(paragraph)).toBe(false);

    // Sandbox: same origin (the app works on the DOM) and modals (printing); never scripts,
    // pop-ups, forms or top navigation.
    expect(frame.getAttribute('sandbox')).toBe(EPUB_FRAME_SANDBOX);
    expect(EPUB_FRAME_SANDBOX.split(' ').sort()).toEqual(['allow-modals', 'allow-same-origin']);
    expect(frame.getAttribute('title')).toBe('Chapter 1');

    // Book policy: nothing loads but this book's resources and data: URLs; no scripts.
    const csp = frameDoc.head
      .querySelector('meta[http-equiv="Content-Security-Policy"]')
      ?.getAttribute('content');
    expect(csp).toBe(buildEpubFrameCsp('http://omniview-epub.localhost/90/'));
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('img-src http://omniview-epub.localhost/90/ data:');
    expect(csp).not.toContain('https:');
    expect(csp).not.toContain('script-src');
    expect(frameScreen.getByAltText('Figure').getAttribute('src')).toBe(
      'http://omniview-epub.localhost/90/OEBPS/fig.png',
    );

    // Standards mode, left-to-right root, the frame's role, the reader styles and the
    // publisher's stylesheet in the frame head; none of them in the app document.
    expect(frameDoc.compatMode).toBe('CSS1Compat');
    expect(frameDoc.documentElement.getAttribute('dir')).toBe('ltr');
    expect(frameDoc.documentElement.getAttribute('data-ov-frame')).toBe('stage');
    const readerStyle = frameDoc.head.querySelector('style[data-ov-frame-style="reader"]');
    expect(readerStyle?.textContent).toContain('@layer ov-epub-reader, ov-epub-base, ov-epub-pub;');
    expect(frameDoc.head.querySelector('style[data-ov-frame-style="theme"]')?.textContent).toContain(
      '[data-theme="dark"]',
    );
    const publisherStyle = frameScreen.getByTestId('epub-publisher-style');
    expect(publisherStyle.ownerDocument).toBe(frameDoc);
    expect(publisherStyle.textContent).toContain('#123456');
    expect(document.querySelector('[data-testid="epub-publisher-style"]')).toBeNull();
    expect(projectCss).not.toContain('@layer ov-epub-base');
    expect(frameDoc.querySelectorAll('link, script')).toHaveLength(0);
  });

  it('follows the app theme', async () => {
    const previous = useAppStore.getState().theme;
    mockBook([{ html: '<p data-ov-block="0">Themed text.</p>' }]);
    await renderViewer();
    await frameScreen.findByText('Themed text.');
    const root = stageFrame().contentDocument!.documentElement;
    try {
      act(() => useAppStore.getState().setTheme('dark'));
      expect(root.getAttribute('data-theme')).toBe('dark');
      act(() => useAppStore.getState().setTheme('sepia'));
      expect(root.getAttribute('data-theme')).toBe('sepia');
    } finally {
      act(() => useAppStore.getState().setTheme(previous));
    }
  });

  it('opens external links in the system browser and lets no link navigate the frame', async () => {
    const openSpy = vi.spyOn(engineClient, 'openExternalUrl').mockResolvedValue();
    mockBook([
      {
        html: '<p data-ov-block="0"><a href="https://example.com/a">Site</a> <a href="missing.xhtml">Raw link</a></p>',
      },
    ]);
    await renderViewer();

    // `fireEvent` returns false when the default action was cancelled.
    expect(fireEvent.click(await frameScreen.findByText('Site'))).toBe(false);
    expect(openSpy).toHaveBeenCalledWith('https://example.com/a');
    expect(fireEvent.click(frameScreen.getByText('Raw link'))).toBe(false);
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it('forwards keys typed in the book to the reader and app shortcuts', async () => {
    mockBook([
      { html: '<p data-ov-block="0">First chapter body.</p>' },
      { html: '<p data-ov-block="0">Second chapter body.</p>' },
    ]);
    await renderViewer();
    const body = (await frameScreen.findByText('First chapter body.')).ownerDocument.body;

    // Ctrl+F in the book opens the search bar; the shortcut cancels the key in the book.
    expect(fireEvent.keyDown(body, { key: 'f', ctrlKey: true })).toBe(false);
    expect(await frameScreen.findByTestId('epub-search-input')).toBeInTheDocument();
    fireEvent.keyDown(frameScreen.getByTestId('epub-search-input'), { key: 'Escape' });

    // ArrowRight in the book turns to the next chapter (continuous scroll).
    fireEvent.keyDown(body, { key: 'ArrowRight' });
    expect(await frameScreen.findByText('Second chapter body.')).toBeInTheDocument();
  });

  it('places the selection menu in app coordinates and closes it on a press inside the book', async () => {
    mockBook([{ html: '<p data-ov-block="0">Quotable sentence here.</p>' }]);
    await renderViewer();
    const p = await frameScreen.findByText('Quotable sentence here.');
    vi.spyOn(stageFrame(), 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 50,
      right: 900,
      bottom: 650,
      width: 800,
      height: 600,
      x: 100,
      y: 50,
      toJSON: () => ({}),
    });

    const range = p.ownerDocument.createRange();
    range.selectNodeContents(p);
    p.ownerDocument.getSelection()!.removeAllRanges();
    p.ownerDocument.getSelection()!.addRange(range);
    fireEvent.contextMenu(p, { clientX: 20, clientY: 30 });

    const menu = await frameScreen.findByTestId('epub-selection-menu');
    expect(menu.ownerDocument).toBe(document);
    expect(menu.style.insetInlineStart).toBe('120px');
    expect(menu.style.top).toBe('80px');

    fireEvent.mouseDown(p);
    await waitFor(() => {
      expect(frameScreen.queryByTestId('epub-selection-menu')).not.toBeInTheDocument();
    });
  });

  it('shows notes, the split view and drawn figures in frames of their own', async () => {
    mockBook([
      {
        html: [
          '<p data-ov-block="0">See<a epub:type="noteref" href="#n1">1</a> and <a data-type="xref" href="#ov-epub-link:OEBPS/c2.xhtml#target">Chapter two</a>.</p>',
          '<aside epub:type="footnote" id="n1"><p data-ov-block="1">The note text.</p></aside>',
          '<svg data-ov-block="2" viewBox="0 0 10 10"><title>Drawn diagram</title><rect width="10" height="10"/></svg>',
        ].join(''),
        css: '@layer ov-epub-pub { .ov-epub-publisher aside p { font-style: italic; } }',
      },
      {
        html: '<section id="target" data-ov-block="0"><p>Split target text.</p></section>',
        css: '@layer ov-epub-pub { .ov-epub-publisher section { margin: 0; } }',
      },
    ]);
    await renderViewer();
    const mainDoc = (await frameScreen.findByText('The note text.')).ownerDocument;

    // Note pop-up: its body sits in a note frame with the source chapter's publisher CSS.
    fireEvent.click(frameScreen.getByText('1'));
    const popover = await frameScreen.findByTestId('epub-footnote-popover');
    const noteFrame = popover.querySelector('iframe') as HTMLIFrameElement;
    expect(noteFrame).toHaveAttribute('data-testid', 'epub-note-frame');
    expect(noteFrame.getAttribute('sandbox')).toBe(EPUB_FRAME_SANDBOX);
    const noteDoc = noteFrame.contentDocument!;
    expect(noteDoc.documentElement.getAttribute('data-ov-frame')).toBe('note');
    expect(noteDoc.body.textContent).toContain('The note text.');
    expect(Array.from(noteDoc.head.querySelectorAll('style')).map((s) => s.textContent).join('')).toContain(
      'font-style: italic',
    );
    fireEvent.keyDown(window, { key: 'Escape' });

    // Drawn figure: the lightbox shows the SVG in a media frame, never in the app document.
    fireEvent.click(frameScreen.getByText('Drawn diagram').closest('svg')!);
    const lightbox = await frameScreen.findByTestId('epub-image-lightbox');
    const mediaFrame = frameScreen.getByTestId('epub-lightbox-frame') as HTMLIFrameElement;
    expect(lightbox.contains(mediaFrame)).toBe(true);
    expect(lightbox.querySelector('svg:not([data-icon="close"])')).toBeNull();
    expect(mediaFrame.contentDocument!.querySelector('svg title')?.textContent).toBe('Drawn diagram');
    expect(mediaFrame.contentDocument!.documentElement.getAttribute('data-ov-frame')).toBe('media');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(frameScreen.queryByTestId('epub-image-lightbox')).not.toBeInTheDocument();

    // Split view: a second stage frame, styled by its own chapter's CSS only.
    fireEvent.click(frameScreen.getByText('Chapter two'), { altKey: true });
    await frameScreen.findByTestId('epub-xref-popover');
    fireEvent.click(frameScreen.getByTestId('epub-peek-open-split-btn'));
    const splitText = await frameScreen.findByText('Split target text.');
    const splitDoc = splitText.ownerDocument;
    expect(splitDoc).not.toBe(mainDoc);
    expect(splitDoc).not.toBe(document);
    expect(frameScreen.getByTestId('epub-split-frame')).toHaveAttribute('sandbox', EPUB_FRAME_SANDBOX);
    const splitStyle = frameScreen.getByTestId('epub-split-publisher-style');
    expect(splitStyle.ownerDocument).toBe(splitDoc);
    expect(splitStyle.textContent).toContain('margin: 0');
    expect(frameScreen.getByTestId('epub-publisher-style').ownerDocument).toBe(mainDoc);
    expect(frameScreen.getByTestId('epub-publisher-style').textContent).not.toContain('margin: 0');
  });

  it('prints the chapter from its frame, not the app window', async () => {
    mockBook([{ html: '<p data-ov-block="0">Printable chapter.</p>' }]);
    await renderViewer();
    const frameWin = (await frameScreen.findByText('Printable chapter.')).ownerDocument.defaultView!;
    const framePrint = vi.spyOn(frameWin, 'print').mockImplementation(() => {});
    const appPrint = vi.spyOn(window, 'print').mockImplementation(() => {});

    getViewportFitController(90)?.print?.();
    expect(framePrint).toHaveBeenCalledTimes(1);
    expect(appPrint).not.toHaveBeenCalled();
  });

  it('keeps chapter decorations working when the article is re-decorated or rendered anew', async () => {
    const previous = useAppStore.getState().theme;
    useAppStore.getState().setTheme('dark');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    mockBook([
      {
        html: [
          '<p data-ov-block="0"><span data-testid="dim-span" style="color:#402885">Dim words</span></p>',
          '<pre data-ov-block="1">let answer = 42;</pre>',
          '<video data-ov-block="2" controls></video>',
        ].join(''),
      },
    ]);
    try {
      await renderViewer();
      await frameScreen.findByText('Dim words');
      fireEvent.click(frameScreen.getByTestId('epub-code-copy-btn'));
      expect(writeText).toHaveBeenCalledTimes(1);

      // Re-decorating the same article (line numbers on) keeps the toolbar buttons working.
      fireEvent.click(frameScreen.getByRole('button', { name: 'Appearance' }));
      fireEvent.click(frameScreen.getByTestId('epub-code-linenums-toggle'));
      expect(await frameScreen.findByTestId('epub-code-gutter')).toBeInTheDocument();
      fireEvent.click(frameScreen.getByTestId('epub-code-copy-btn'));
      expect(writeText).toHaveBeenCalledTimes(2);
      expect(writeText).toHaveBeenLastCalledWith('let answer = 42;');

      // A paged layout renders a new article: contrast fix, media notice and code toolbar return (Appearance popover is already open).
      const before = frameScreen.getByTestId('epub-chapter-article');
      fireEvent.click(frameScreen.getByText('Single Page'));
      await waitFor(() => {
        expect(frameScreen.getByTestId('epub-chapter-article')).not.toBe(before);
      });
      await waitFor(() => {
        expect(frameScreen.getByTestId('dim-span')).toHaveAttribute('data-ov-orig-color');
        expect(frameScreen.getByTestId('epub-media-fallback')).toBeInTheDocument();
        expect(frameScreen.getByTestId('epub-code-copy-btn')).toBeInTheDocument();
      });
      fireEvent.click(frameScreen.getByTestId('epub-code-copy-btn'));
      expect(writeText).toHaveBeenCalledTimes(3);
      await waitFor(() => expect(frameScreen.getByTestId('epub-code-copy-btn')).toHaveTextContent('Copied'));
      writeText.mockRejectedValueOnce(new Error('denied'));
      fireEvent.click(frameScreen.getByTestId('epub-code-copy-btn'));
      await waitFor(() => expect(frameScreen.getByTestId('epub-code-copy-btn')).toHaveTextContent('Copy failed'));
    } finally {
      act(() => useAppStore.getState().setTheme(previous));
    }
  });
});

describe('EPUB book frames in the app shell', () => {
  beforeAll(() => preloadViewers('epub'), PRELOAD_TIMEOUT_MS);

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('opens the file context menu for a right click in the book, at the app position', async () => {
    mockBook([{ html: '<p data-ov-block="0">Shell hosted words.</p>' }]);
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    useAppStore.setState({ tabs: [baseTab], activeDocId: baseTab.doc_id, lastError: null });
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );
    const words = await frameScreen.findByText('Shell hosted words.');
    vi.spyOn(stageFrame(), 'getBoundingClientRect').mockReturnValue({
      left: 40,
      top: 70,
      right: 840,
      bottom: 670,
      width: 800,
      height: 600,
      x: 40,
      y: 70,
      toJSON: () => ({}),
    });

    // No selection: the app's file menu, placed where the pointer is in the app.
    expect(fireEvent.contextMenu(words, { clientX: 10, clientY: 20 })).toBe(false);
    const menu = await frameScreen.findByTestId('file-context-menu');
    expect(menu.style.insetInlineStart).toBe('50px');
    expect(menu.style.top).toBe('90px');
  });
});

describe('book frame document', () => {
  it('writes the skeleton once and bridges keys, presses and links', () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const doc = frame.contentDocument!;
    prepareEpubFrameDocument(doc, 'note', 'omniview-epub:');
    const head = doc.head.innerHTML;
    prepareEpubFrameDocument(doc, 'note', 'omniview-epub:');
    expect(doc.head.innerHTML).toBe(head);
    expect(buildEpubFrameCsp('omniview-epub:')).toBe(
      "default-src 'none'; img-src omniview-epub: data:; media-src omniview-epub: data:; font-src omniview-epub: data:; style-src 'unsafe-inline' omniview-epub:",
    );

    const external = vi.fn();
    const unbridge = bridgeEpubFrameEvents(frame, doc, { onExternalLink: external });
    doc.body.innerHTML = '<p id="p"><a href="mailto:a@b.c">mail</a></p>';
    const p = doc.getElementById('p')!;

    // Keys reach the app document; the element focused in the book stays known.
    const seen: KeyboardEvent[] = [];
    const onKey = (e: KeyboardEvent) => {
      seen.push(e);
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    expect(fireEvent.keyDown(p, { key: 'PageDown' })).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0].target).toBe(document);
    expect(originalTargetOf(seen[0])).toBe(p);
    window.removeEventListener('keydown', onKey);

    // Presses reach the app on the frame element, for outside-click handling.
    const presses: MouseEvent[] = [];
    const onPress = (e: MouseEvent) => presses.push(e);
    window.addEventListener('mousedown', onPress);
    fireEvent.mouseDown(p, { clientX: 3, clientY: 4 });
    expect(presses).toHaveLength(1);
    expect(presses[0].target).toBe(frame);
    expect(originalTargetOf(presses[0])).toBe(p);
    window.removeEventListener('mousedown', onPress);

    // Pointer gestures (for touch swipe) reach the app on the frame element in app coordinates.
    const pointers: Array<Event & { pointerType?: string; pointerId?: number }> = [];
    const onPtr = (e: Event) => pointers.push(e as Event & { pointerType?: string; pointerId?: number });
    window.addEventListener('pointerdown', onPtr);
    const ptrDown = new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      clientX: 20,
      clientY: 40,
    });
    Object.assign(ptrDown, { pointerId: 7, pointerType: 'touch', isPrimary: true });
    fireEvent(p, ptrDown);
    expect(pointers).toHaveLength(1);
    expect(pointers[0].target).toBe(frame);
    expect(pointers[0].pointerId).toBe(7);
    expect(pointers[0].pointerType).toBe('touch');
    expect(originalTargetOf(pointers[0])).toBe(p);
    window.removeEventListener('pointerdown', onPtr);

    expect(fireEvent.click(doc.querySelector('a')!)).toBe(false);
    expect(external).toHaveBeenCalledWith('mailto:a@b.c');

    unbridge();
    expect(fireEvent.click(doc.querySelector('a')!)).toBe(true);
    expect(external).toHaveBeenCalledTimes(1);
    frame.remove();
  });
});
