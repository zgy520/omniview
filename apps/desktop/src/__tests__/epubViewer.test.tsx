import { act, fireEvent, render, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { createRef, useState } from 'react';
import { EpubSplitPane, type SplitBookmarkSurface } from '../components/epub/EpubSplitPane';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EpubViewer } from '../components/EpubViewer';
import { mockBookmarkClient } from './support/bookmarkClient';
import {
  computeFontStack,
  parseEpubFontFamily,
  parsePersistedEpubState,
} from '../components/epub/epubPagination';
import {
  clearEpubOrphanTightening,
  scheduleEpubOrphanTightening,
} from '../components/epub/epubOrphanTighten';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import { getViewportFitController } from '../utils/viewportFitRegistry';
import type { DocOpenResponse } from '../types/engine';
import type {
  EpubBookInfo,
  EpubChapterContent,
  EpubResolvedLocation,
  EpubSearchResponse,
  EpubSpineItem,
} from '../types/epub';
// Book content is styled inside its frames (ADR-006): static checks read the frame stylesheet.
import projectCss from '../styles/epubReader.css?raw';
import {
  frameScreen,
  frameWindows,
  querySelectorWithFrames,
  textWithFrames,
} from './support/frames';

const baseEpubTab: DocOpenResponse = {
  doc_id: 20,
  file_id: 'epub-1',
  uri: 'file:///D:/epubs/standard.epub',
  viewer_kind: 'epub',
  capabilities: {
    read: true,
    search: false,
    outline: true,
    text_extract: false,
    edit: false,
    export: false,
  },
  metadata: { title: 'standard.epub', mime_or_ext: 'epub', size_bytes: 5562 },
  fast_fingerprint: 'fp-epub-1',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 3,
};

type MockEpubSpineInput = Partial<EpubSpineItem> &
  Pick<EpubSpineItem, 'index' | 'id' | 'href' | 'media_type'>;
type MockEpubBookInput = Partial<Omit<EpubBookInfo, 'spine'>> &
  Pick<EpubBookInfo, 'title' | 'author' | 'language' | 'page_progression' | 'spine_count' | 'toc'> & {
    spine: MockEpubSpineInput[];
  };
type MockEpubChapterInput = Partial<EpubChapterContent> &
  Pick<EpubChapterContent, 'spine_index' | 'title' | 'href' | 'html' | 'prev_index' | 'next_index'>;

function epubBook(book: MockEpubBookInput): EpubBookInfo {
  const spine: EpubSpineItem[] = book.spine.map((item) => ({
    linear: true,
    properties: '',
    byte_len: 256,
    ...item,
  }));
  return {
    publisher: '',
    description: '',
    unique_identifier: '',
    cover_href: null,
    rendition_layout: 'reflowable',
    rendition_spread: 'auto',
    total_spine_bytes: spine.reduce((sum, s) => sum + s.byte_len, 0),
    landmarks: [],
    page_list: [],
    epub_version: '3.0',
    pub_date: '',
    rights: '',
    subjects: [],
    writing_mode_hint: null,
    direction_hint: null,
    ...book,
    spine,
  };
}

function epubChapter(chapter: MockEpubChapterInput): EpubChapterContent {
  return {
    css: '',
    is_fixed_layout: false,
    linear: true,
    fixed_viewport: null,
    root: { html: {}, body: {} },
    ...chapter,
  };
}

function epubLoc(
  loc: Partial<EpubResolvedLocation> & Pick<EpubResolvedLocation, 'spine_index' | 'block_index'>,
): EpubResolvedLocation {
  return {
    char_offset: null,
    fragment: null,
    stale: false,
    migrated_cfi: null,
    ...loc,
  };
}

function epubSearchResult(
  res: Partial<EpubSearchResponse> &
    Pick<EpubSearchResponse, 'hits' | 'truncated' | 'scanned_chapters' | 'cancelled'>,
): EpubSearchResponse {
  return {
    regex_invalid: false,
    total_hits: res.hits.length,
    ...res,
  };
}

describe('EpubViewer component', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  it('renders TOC, rewrites embedded asset URLs without script tags, and navigates chapters on click', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'OmniView Engineering Handbook',
      author: 'QA Studio',
      language: 'en',
      page_progression: 'ltr',
      spine_count: 2,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'ch2', href: 'OEBPS/ch2.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: 'Chapter 1: Architecture', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
        { title: 'Chapter 2: Performance', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/ch2.xhtml' },
      ],
    }));
    const readSpy = vi
      .spyOn(engineClient, 'epubReadChapter')
      .mockImplementation(async (_docId, idx) =>
        idx === 0
          ? epubChapter({
              spine_index: 0,
              title: 'Chapter 1: Architecture',
              href: 'OEBPS/ch1.xhtml',
              html: '<h1 data-ov-block="0">Chapter 1 Body</h1><img src="omniview-epub://res/OEBPS/images/cover.png" alt="Cover"/>',
              prev_index: null,
              next_index: 1,
            })
          : epubChapter({
              spine_index: 1,
              title: 'Chapter 2: Performance',
              href: 'OEBPS/ch2.xhtml',
              html: '<h1 data-ov-block="0">Chapter 2 Body</h1><p data-ov-block="1">Fast zero-copy streaming.</p>',
              prev_index: 0,
              next_index: null,
            }),
      );
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={baseEpubTab} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('Chapter 1 Body')).toBeInTheDocument();
    const coverImg = frameScreen.getByAltText('Cover');
    expect(coverImg.getAttribute('src')).toContain('/20/OEBPS/images/cover.png');
    expect(frameScreen.getByTestId('epub-current-chapter')).toHaveTextContent('Chapter 1: Architecture');

    // Per reader-navigation-plan: fresh EPUB opens with TOC collapsed; edge arrow opens it
    expect(frameScreen.queryByTestId('epub-toc-sidebar')).not.toBeInTheDocument();
    fireEvent.click(frameScreen.getByTestId('epub-toc-toggle-btn'));
    expect(frameScreen.getByTestId('epub-toc-sidebar')).toBeInTheDocument();

    fireEvent.click(frameScreen.getByText('Chapter 2: Performance'));
    expect(await frameScreen.findByText('Chapter 2 Body')).toBeInTheDocument();
    // The chapter may have been prefetched; only a foreground read carries a request ID.
    expect(readSpy.mock.calls.map(([docId, spineIndex]) => [docId, spineIndex])).toContainEqual([20, 1]);

    // Back / Forward history restores Chapter 1 and Chapter 2 (inside More menu)
    fireEvent.click(frameScreen.getByTestId('epub-more-tools-btn'));
    fireEvent.click(frameScreen.getByTestId('epub-nav-back'));
    expect(await frameScreen.findByText('Chapter 1 Body')).toBeInTheDocument();
    fireEvent.click(frameScreen.getByTestId('epub-more-tools-btn'));
    fireEvent.click(frameScreen.getByTestId('epub-nav-forward'));
    expect(await frameScreen.findByText('Chapter 2 Body')).toBeInTheDocument();

    fireEvent.click(frameScreen.getByTestId('epub-typography-btn'));
    fireEvent.click(frameScreen.getByText('Single Page'));
    expect(frameScreen.getByText('Page 1 / 1')).toBeInTheDocument();
    expect(frameScreen.getByTestId('epub-current-chapter')).toHaveTextContent('Chapter 2: Performance');

    fireEvent.click(frameScreen.getByText('Two Pages'));
    const stage = frameScreen.getByTestId('epub-reading-stage');
    const article = frameScreen.getByTestId('epub-chapter-article');
    expect(stage.className).toContain('overflow-x-auto');
    expect(article.style.columnCount).toBe('2');
    expect(article.style.padding).toBe('0px');
  });

  it('uses the reading location for a cover, a shared chapter file and an unlisted appendix', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const spine = ['cover', 'body', 'notes'].map((id, index) => ({
      index, id, href: id + '.xhtml', media_type: 'application/xhtml+xml', linear: index !== 2,
    }));
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Reader', author: '', language: 'en', page_progression: 'ltr', spine_count: 3, spine,
      toc: [
        { title: 'Chapter 1', level: 1, spine_index: 1, fragment: null, href: 'body.xhtml' },
        { title: 'Chapter 2', level: 1, spine_index: 1, fragment: 'second', href: 'body.xhtml' },
      ],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) =>
      epubChapter({
        spine_index: idx, href: spine[idx].href, title: idx === 1 ? 'Chapter 1' : spine[idx].id,
        html: idx === 1
          ? '<p data-ov-block="0">Intro</p><h2 data-ov-block="1" id="second">Second heading</h2>'
          : '<p data-ov-block="0">Front matter</p>',
        prev_index: idx === 0 ? null : 0, next_index: idx === 0 ? 1 : null,
      }));
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, view_state: { tocOpen: true, layout: 'scroll' } }} />
      </I18nextProvider>,
    );
    await frameScreen.findByText('Front matter');
    const footer = () => frameScreen.getByTestId('epub-current-chapter');
    expect(footer()).toBeEmptyDOMElement();
    expect(frameScreen.getByTestId('epub-progress-percent')).toHaveTextContent('0%');
    fireEvent.click(frameScreen.getByTestId('epub-next-chapter-btn'));
    await frameScreen.findByText('Intro');
    const sidebar = frameScreen.getByTestId('epub-toc-sidebar');
    const checkLocation = (title: string) => {
      expect(footer()).toHaveTextContent(title);
      expect(frameScreen.getByTestId('epub-running-header')).toHaveTextContent('Reader · ' + title);
      expect(frameScreen.getByTestId('epub-live-status')).toHaveTextContent(title);
      expect(sidebar.querySelector('[aria-current="location"]')).toHaveTextContent(title);
    };
    checkLocation('Chapter 1');
    fireEvent.click(within(sidebar).getByText('Chapter 2'));
    checkLocation('Chapter 2');
    const stage = frameScreen.getByTestId('epub-reading-stage');
    Object.defineProperties(stage, { clientHeight: { value: 400 }, scrollHeight: { value: 1600 } });
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 400));
    vi.spyOn(frameScreen.getByText('Second heading'), 'getBoundingClientRect')
      .mockImplementation(() => new DOMRect(0, 800 - stage.scrollTop, 600, 30));
    stage.scrollTop = 100;
    fireEvent.scroll(stage);
    await waitFor(() => checkLocation('Chapter 1'));
    stage.scrollTop = 820;
    fireEvent.scroll(stage);
    await waitFor(() => checkLocation('Chapter 2'));
  });

  it('keeps continuous reading aligned with a preloaded frame and its local section coordinates', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const spine = ['one', 'two'].map((id, index) => ({
      index, id, href: id + '.xhtml', media_type: 'application/xhtml+xml',
    }));
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Book', author: '', language: 'en', page_progression: 'ltr', spine_count: 2, spine,
      toc: [
        { title: 'One', level: 1, spine_index: 0, fragment: null, href: 'one.xhtml' },
        { title: 'Two', level: 1, spine_index: 1, fragment: null, href: 'two.xhtml' },
        { title: 'Second section', level: 2, spine_index: 1, fragment: 'part', href: 'two.xhtml' },
      ],
    }));
    const read = vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_id, idx) =>
      epubChapter({
        spine_index: idx, href: spine[idx].href, title: idx ? 'Two' : 'One',
        html: idx ? '<h2 id="part" data-ov-block="1">Details</h2>' : '<p data-ov-block="0">Opening</p>',
        prev_index: idx ? 0 : null, next_index: idx ? null : 1,
      }));
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, view_state: { layout: 'scroll', continuousChapters: true } }} />
      </I18nextProvider>,
    );
    const part = await frameScreen.findByText('Details');
    const stage = frameScreen.getByTestId('epub-continuous-stage');
    const footer = frameScreen.getByTestId('epub-current-chapter');
    Object.defineProperties(stage, { clientHeight: { value: 400 }, scrollHeight: { value: 2000 } });
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 50, 600, 400));
    for (const idx of [0, 1]) {
      const rect = () => new DOMRect(0, 50 + idx * 1000 - stage.scrollTop, 600, 1000);
      vi.spyOn(frameScreen.getByTestId('epub-continuous-slot-' + idx), 'getBoundingClientRect').mockImplementation(rect);
      vi.spyOn(frameScreen.getByTestId('epub-continuous-frame-' + idx), 'getBoundingClientRect').mockImplementation(rect);
    }
    vi.spyOn(part, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 400, 600, 30));
    expect(footer).toHaveTextContent('One');
    const readCount = read.mock.calls.length;
    stage.scrollTop = 1010;
    fireEvent.scroll(stage);
    expect(footer).toHaveTextContent('Two');
    expect(stage.scrollTop).toBe(1010);
    expect(frameScreen.getByTestId('epub-next-chapter-btn')).toBeDisabled();
    stage.scrollTop = 1320;
    fireEvent.scroll(stage);
    expect(footer).toHaveTextContent('Second section');
    expect(frameScreen.getByTestId('epub-running-header')).toHaveTextContent('Book · Second section');
    stage.scrollTop = 500;
    fireEvent.scroll(stage);
    expect(footer).toHaveTextContent('One');
    expect(frameScreen.getByTestId('epub-next-chapter-btn')).toBeEnabled();
    expect(read.mock.calls).toHaveLength(readCount);
  });

  it('EPUB-01: progress slider previews on drag, commits on release, Esc cancels, history returns', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Scrub Book',
      author: 'QA Studio',
      language: 'en',
      page_progression: 'ltr',
      spine_count: 2,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'ch2', href: 'OEBPS/ch2.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) =>
      epubChapter({
        spine_index: idx,
        title: idx === 0 ? 'Chapter 1' : 'Chapter 2',
        href: idx === 0 ? 'OEBPS/ch1.xhtml' : 'OEBPS/ch2.xhtml',
        html: `<h1 data-ov-block="0">${idx === 0 ? 'Scrub Chapter One' : 'Scrub Chapter Two'}</h1>`,
        prev_index: idx === 0 ? null : 0,
        next_index: idx === 0 ? 1 : null,
      }),
    );
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={baseEpubTab} />
      </I18nextProvider>,
    );
    expect(await frameScreen.findByText('Scrub Chapter One')).toBeInTheDocument();
    const slider = frameScreen.getByTestId('epub-progress-slider') as HTMLInputElement;
    expect(slider.getAttribute('aria-label')).toBe('Book reading progress');

    // Drag to 75%: preview only, no jump yet; aria value follows the preview.
    fireEvent.pointerDown(slider);
    fireEvent.change(slider, { target: { value: '75' } });
    expect(slider.getAttribute('aria-valuetext')).toContain('75');
    expect(frameScreen.getByText('Scrub Chapter One')).toBeInTheDocument();
    // Release commits the jump into chapter 2.
    fireEvent.pointerUp(slider);
    expect(await frameScreen.findByText('Scrub Chapter Two')).toBeInTheDocument();

    // Dragging back to 0 then Esc cancels: release must not jump.
    fireEvent.pointerDown(slider);
    fireEvent.change(slider, { target: { value: '0' } });
    fireEvent.keyDown(slider, { key: 'Escape' });
    fireEvent.pointerUp(slider);
    expect(frameScreen.getByText('Scrub Chapter Two')).toBeInTheDocument();

    // The single committed scrub pushed one history entry: Back returns to chapter 1,
    // Forward re-applies chapter 2.
    fireEvent.click(frameScreen.getByTestId('epub-more-tools-btn'));
    fireEvent.click(frameScreen.getByTestId('epub-nav-back'));
    expect(await frameScreen.findByText('Scrub Chapter One')).toBeInTheDocument();
    fireEvent.click(frameScreen.getByTestId('epub-more-tools-btn'));
    fireEvent.click(frameScreen.getByTestId('epub-nav-forward'));
    expect(await frameScreen.findByText('Scrub Chapter Two')).toBeInTheDocument();

    // Keyboard adjustment (change without pointer) commits immediately.
    fireEvent.change(slider, { target: { value: '0' } });
    expect(await frameScreen.findByText('Scrub Chapter One')).toBeInTheDocument();
  });

  it('auto-activates vertical-rl mode with Ruby annotations and restores saved CFI chapter', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: '縱書注音測試集',
      author: 'CJK Team',
      language: 'ja',
      page_progression: 'rtl',
      spine_count: 2,
      spine: [
        { index: 0, id: 'v1', href: 'OEBPS/v1.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'v2', href: 'OEBPS/v2.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: '第一幕', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/v1.xhtml' },
        { title: '第二幕', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/v2.xhtml' },
      ],
    }));
    const resolveSpy = vi.spyOn(engineClient, 'epubResolveCfi').mockResolvedValue(epubLoc({
      spine_index: 1,
      block_index: 1,
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 1,
      title: '第二幕',
      href: 'OEBPS/v2.xhtml',
      html: '<h1 data-ov-block="0">第二幕</h1><p data-ov-block="1"><ruby>閱讀<rt>ㄩㄝˋ ㄉㄨˊ</rt></ruby></p>',
      prev_index: 0,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer
          tab={{
            ...baseEpubTab,
            doc_id: 21,
            last_anchor: { kind: 'epub_cfi', spine_index: 1, cfi: 'epubcfi(/6/4!/4/1)' },
          }}
        />
      </I18nextProvider>,
    );

    await waitFor(() => {
      expect(resolveSpy).toHaveBeenCalledWith(21, 'epubcfi(/6/4!/4/1)');
    });
    const article = await frameScreen.findByTestId('epub-chapter-article');
    expect(article.className).toContain('ov-epub-vertical');
    expect(article.innerHTML).toContain('<ruby>');
    const typographyBtn = frameScreen.getByTestId('epub-typography-btn');
    expect(typographyBtn.className).toContain('ov-btn-ghost-active');
    fireEvent.click(typographyBtn);
    expect(frameScreen.getByTestId('epub-writing-vertical').className).toContain('ov-seg-item-active');
  });

  it('keeps stage.scrollTop at 0 in Two Pages spread, sets exact trackWidth, and never snaps back when tab.last_anchor updates', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Spread Stability Test',
      author: 'QA Studio',
      language: 'en',
      page_progression: 'ltr',
      spine_count: 1,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
      ],
    }));
    const readSpy = vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Chapter 1',
      href: 'OEBPS/ch1.xhtml',
      html: '<h1 data-ov-block="0">Spread Heading</h1><p data-ov-block="1">Body content</p>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    const initialTab: DocOpenResponse = {
      ...baseEpubTab,
      doc_id: 22,
      last_anchor: null,
    };

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={initialTab} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('Spread Heading')).toBeInTheDocument();
    expect(readSpy).toHaveBeenCalledTimes(1);

    const stage = frameScreen.getByTestId('epub-reading-stage');
    Object.defineProperty(stage, 'clientWidth', { value: 1000, configurable: true });
    Object.defineProperty(stage, 'clientHeight', { value: 600, configurable: true });
    stage.scrollTop = 340;

    // Switch to Two Pages spread inside Appearance popover
    fireEvent.click(frameScreen.getByTestId('epub-typography-btn'));
    fireEvent.click(frameScreen.getByText('Two Pages'));

    const article = frameScreen.getByTestId('epub-chapter-article');
    Object.defineProperty(article, 'scrollWidth', { value: 2600, configurable: true });

    // Trigger re-measurement via zoom shortcut (1000 + 48 = 1048 stride -> 3 spreads)
    fireEvent.keyDown(window, { key: '=', code: 'Equal', ctrlKey: true });

    await waitFor(() => {
      expect(frameScreen.getByText('Page 1 / 3')).toBeInTheDocument();
    });

    expect(stage.scrollTop).toBe(0);
    expect(article.className).toContain('ov-epub-paginated');
    const track = frameScreen.getByTestId('epub-paginated-track');
    // 3 * (1000 + 48) - 48 = 3096px
    expect(track.style.minWidth).toBe('3096px');

    // Advance to Page 2 / 3
    fireEvent.click(frameScreen.getByTestId('epub-next-page-btn'));
    expect(frameScreen.getByText('Page 2 / 3')).toBeInTheDocument();
    expect(stage.scrollLeft).toBe(1048);
    expect(stage.scrollTop).toBe(0);

    // Simulate debounced CFI save updating tab.last_anchor on the parent tab prop
    rerender(
      <I18nextProvider i18n={i18n}>
        <EpubViewer
          tab={{
            ...initialTab,
            last_anchor: { kind: 'epub_cfi', spine_index: 0, cfi: 'epubcfi(/6/2!/4/1)' },
          }}
        />
      </I18nextProvider>,
    );

    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(frameScreen.getByText('Page 2 / 3')).toBeInTheDocument();
    expect(stage.scrollLeft).toBe(1048);
  });

  it('injects scoped publisher CSS, toggles Clean mode, and flips vertical-rl pages negatively', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Publisher CSS & Vertical Test',
      author: 'Ada Lovelace',
      language: 'ja',
      publisher: 'O’Reilly QA',
      cover_href: 'OEBPS/images/cover.png',
      page_progression: 'rtl',
      rendition_layout: 'reflowable',
      spine_count: 2,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'ch2', href: 'OEBPS/ch2.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
        { title: 'Chapter 2', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/ch2.xhtml' },
      ],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) => (epubChapter({
      spine_index: idx,
      title: `Chapter ${idx + 1}`,
      href: `OEBPS/ch${idx + 1}.xhtml`,
      html: `<div class="callout"><p data-ov-block="0">Chapter ${idx + 1} content</p></div>`,
      css: '@layer ov-epub-pub { .ov-epub-publisher .callout { border-left: 4px solid #2563eb; } }',
      is_fixed_layout: false,
      prev_index: idx > 0 ? idx - 1 : null,
      next_index: idx < 1 ? idx + 1 : null,
    })));
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 23 }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('Chapter 1 content')).toBeInTheDocument();
    const styleEl = frameScreen.getByTestId('epub-publisher-style');
    expect(styleEl.textContent).toContain('.ov-epub-publisher .callout');

    // Toggle Clean mode inside Appearance popover -> removes publisher stylesheet
    fireEvent.click(frameScreen.getByLabelText('Appearance'));
    fireEvent.click(frameScreen.getByText('Clean'));
    expect(frameScreen.queryByTestId('epub-publisher-style')).toBeNull();

    // Switch to Single Page in Vertical RTL mode and flip forward -> scrollLeft must be negative
    const stage = frameScreen.getByTestId('epub-reading-stage');
    Object.defineProperty(stage, 'clientWidth', { value: 600, configurable: true });
    Object.defineProperty(stage, 'clientHeight', { value: 600, configurable: true });
    // Popover is already open from Clean toggle above
    fireEvent.click(frameScreen.getByText('Single Page'));
    const article = frameScreen.getByTestId('epub-chapter-article');
    Object.defineProperty(article, 'scrollWidth', { value: 1800, configurable: true });
    fireEvent.keyDown(window, { key: '=', code: 'Equal', ctrlKey: true });

    await waitFor(() => {
      expect(frameScreen.getByText('Page 1 / 3')).toBeInTheDocument();
    });
    fireEvent.click(frameScreen.getByTestId('epub-next-page-btn'));
    expect(frameScreen.getByText('Page 2 / 3')).toBeInTheDocument();
    expect(stage.scrollLeft).toBe(-600);
  });

  it('lands on the last page of previous chapter when flipping backward from Page 1', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Backward Chapter Flip',
      author: 'QA Studio',
      language: 'en',
      page_progression: 'ltr',
      spine_count: 2,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'ch2', href: 'OEBPS/ch2.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
        { title: 'Chapter 2', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/ch2.xhtml' },
      ],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) => (epubChapter({
      spine_index: idx,
      title: `Chapter ${idx + 1}`,
      href: `OEBPS/ch${idx + 1}.xhtml`,
      html: `<p data-ov-block="0">Body of chapter ${idx + 1}</p>`,
      css: '',
      is_fixed_layout: false,
      prev_index: idx > 0 ? idx - 1 : null,
      next_index: idx < 1 ? idx + 1 : null,
    })));
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer
          tab={{
            ...baseEpubTab,
            doc_id: 24,
            view_state: { spineIndex: 1, layout: 'single', pageIndex: 0 },
          }}
        />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('Body of chapter 2')).toBeInTheDocument();
    const stage = frameScreen.getByTestId('epub-reading-stage');
    Object.defineProperty(stage, 'clientWidth', { value: 800, configurable: true });
    const article = frameScreen.getByTestId('epub-chapter-article');
    Object.defineProperty(article, 'scrollWidth', { value: 2400, configurable: true });

    fireEvent.click(frameScreen.getByTestId('epub-prev-page-btn'));
    expect(await frameScreen.findByText('Body of chapter 1')).toBeInTheDocument();
    await waitFor(() => {
      expect(frameScreen.getByText('Page 3 / 3')).toBeInTheDocument();
    });
  });

  it('keeps the last-page intent when the outgoing chapter re-paginates while the previous chapter loads', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Backward Flip Race',
      author: 'QA Studio',
      language: 'en',
      page_progression: 'ltr',
      spine_count: 2,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'ch2', href: 'OEBPS/ch2.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
        { title: 'Chapter 2', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/ch2.xhtml' },
      ],
    }));
    // Chapter 1 is held back until released so the outgoing chapter can re-layout mid-load;
    // the background prefetch is rejected so the flip always takes the async load path.
    const gate: { promise: Promise<void> | null; release: () => void } = {
      promise: null,
      release: () => {},
    };
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) => {
      if (idx === 0) {
        if (!gate.promise) throw new Error('prefetch disabled');
        await gate.promise;
      }
      return epubChapter({
        spine_index: idx,
        title: `Chapter ${idx + 1}`,
        href: `OEBPS/ch${idx + 1}.xhtml`,
        html: `<p data-ov-block="0">Body of chapter ${idx + 1}</p>`,
        css: '',
        is_fixed_layout: false,
        prev_index: idx > 0 ? idx - 1 : null,
        next_index: idx < 1 ? idx + 1 : null,
      });
    });
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer
          tab={{
            ...baseEpubTab,
            doc_id: 28,
            view_state: { spineIndex: 1, layout: 'single', pageIndex: 0 },
          }}
        />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('Body of chapter 2')).toBeInTheDocument();
    const stage = frameScreen.getByTestId('epub-reading-stage');
    Object.defineProperty(stage, 'clientWidth', { value: 800, configurable: true });
    const article = frameScreen.getByTestId('epub-chapter-article');
    Object.defineProperty(article, 'scrollWidth', { value: 2400, configurable: true });

    gate.promise = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    fireEvent.click(frameScreen.getByTestId('epub-prev-page-btn'));
    // An asset of the outgoing chapter finishes loading while chapter 1 is still in flight.
    fireEvent.load(article);
    await act(async () => {
      gate.release();
    });

    expect(await frameScreen.findByText('Body of chapter 1')).toBeInTheDocument();
    await waitFor(() => {
      expect(frameScreen.getByText('Page 3 / 3')).toBeInTheDocument();
    });
  });

  it('supports edge-TOC side preference, filter, footnote popup, code copy, diagram lightbox, and print', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    useAppStore.setState({ tocSide: 'right' });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Technical Reference',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      spine_count: 1,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: '1. Intro', level: 1, spine_index: 0, fragment: 's1', href: 'OEBPS/ch1.xhtml' },
        { title: '2. Streams', level: 1, spine_index: 0, fragment: 's2', href: 'OEBPS/ch1.xhtml' },
        { title: '3. Caching', level: 1, spine_index: 0, fragment: 's3', href: 'OEBPS/ch1.xhtml' },
        { title: '4. Notes', level: 1, spine_index: 0, fragment: 'fn1', href: 'OEBPS/ch1.xhtml' },
      ],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: '1. Intro',
      href: 'OEBPS/ch1.xhtml',
      html: `
        <h1 id="s1" data-ov-block="0">Intro</h1>
        <p data-ov-block="1">Details<a epub:type="noteref" role="doc-noteref" href="#fn1">[1]</a></p>
        <pre data-ov-block="2">fn main() {}</pre>
        <img src="omniview-epub://res/OEBPS/fig1.png" alt="Architecture Figure" />
        <aside id="fn1" epub:type="footnote"><p>Footnote explanation here.</p></aside>
      `,
      css: '',
      is_fixed_layout: false,
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 25 }} />
      </I18nextProvider>,
    );

    const article = await frameScreen.findByTestId('epub-chapter-article');
    expect(article).toHaveAttribute('data-ov-print-root');
    // The chapter prints from its own book frame.
    const printSpy = vi
      .spyOn(article.ownerDocument.defaultView!, 'print')
      .mockImplementation(() => {});

    // Edge-TOC reflects tocSide = 'right' and filters entries
    const toggleBtn = frameScreen.getByTestId('epub-toc-toggle-btn');
    const stageWrapper = toggleBtn.parentElement!;
    expect(stageWrapper).toHaveAttribute('data-side', 'right');
    fireEvent.click(toggleBtn);
    const filterInput = frameScreen.getByTestId('epub-toc-filter-input');
    fireEvent.change(filterInput, { target: { value: 'Caching' } });
    expect(frameScreen.getByText('3. Caching')).toBeInTheDocument();
    expect(frameScreen.queryByText('1. Intro')).not.toBeInTheDocument();
    fireEvent.keyDown(stageWrapper, { key: 'Escape' });
    expect(frameScreen.queryByTestId('epub-toc-sidebar')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(toggleBtn);

    // Footnote popup preview & Escape dismiss
    fireEvent.click(frameScreen.getByText('[1]'));
    expect(await frameScreen.findByTestId('epub-footnote-popover')).toBeInTheDocument();
    expect(textWithFrames(frameScreen.getByTestId('epub-footnote-popover'))).toContain(
      'Footnote explanation here.',
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(frameScreen.queryByTestId('epub-footnote-popover')).not.toBeInTheDocument();

    // Code copy button
    fireEvent.click(frameScreen.getByTestId('epub-code-copy-btn'));
    expect(writeText).toHaveBeenCalledWith('fn main() {}');

    // Image lightbox
    fireEvent.click(frameScreen.getByAltText('Architecture Figure'));
    expect(frameScreen.getByTestId('epub-image-lightbox')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(frameScreen.queryByTestId('epub-image-lightbox')).not.toBeInTheDocument();

    // Print via Ctrl+P (same handler as shell File menu Print) invokes window.print cleanly
    fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
    expect(printSpy).toHaveBeenCalledTimes(1);
  });

  it('supports full-book search with highlights, bookmark add/jump/delete, and selection citation copy', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Search & Study Handbook',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      spine_count: 2,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'ch2', href: 'OEBPS/ch2.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
        { title: 'Chapter 2', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/ch2.xhtml' },
      ],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) =>
      idx === 0
        ? epubChapter({
            spine_index: 0,
            title: 'Chapter 1',
            href: 'OEBPS/ch1.xhtml',
            html: '<p data-ov-block="0">First chapter paragraph for citation.</p>',
            css: '',
            is_fixed_layout: false,
            prev_index: null,
            next_index: 1,
          })
        : epubChapter({
            spine_index: 1,
            title: 'Chapter 2',
            href: 'OEBPS/ch2.xhtml',
            html: '<p data-ov-block="0">Second chapter explains Quantum indexing.</p>',
            css: '',
            is_fixed_layout: false,
            prev_index: 0,
            next_index: null,
          }),
    );
    vi.spyOn(engineClient, 'epubSearch').mockResolvedValue(epubSearchResult({
      hits: [
        {
          spine_index: 1,
          chapter_title: 'Chapter 2',
          block_index: 0,
          occurrence_in_block: 0,
          char_offset: 24,
          snippet: '…explains Quantum indexing.',
          match_text: 'Quantum',
          cfi: 'epubcfi(/6/4!/4/0:24)',
        },
      ],
      truncated: false,
      total_hits: 1,
      scanned_chapters: 2,
      cancelled: false,
    }));
    const write = mockBookmarkClient();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 26 }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('First chapter paragraph for citation.')).toBeInTheDocument();

    // Open Search bar via Ctrl+F, type query -> auto-jumps to Chapter 2 and highlights "Quantum"
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.change(frameScreen.getByTestId('epub-search-input'), { target: { value: 'Quantum' } });

    expect(await frameScreen.findByText(/Second chapter explains/)).toBeInTheDocument();
    const hitMark = await frameScreen.findByTestId('epub-search-hit');
    expect(hitMark).toHaveTextContent('Quantum');
    expect(frameScreen.getByTestId('epub-search-status')).toHaveTextContent('1 / 1');

    // Open Sidebar -> Bookmarks tab -> Add Bookmark -> Delete Bookmark
    fireEvent.click(frameScreen.getByTestId('epub-toc-toggle-btn'));
    fireEvent.click(frameScreen.getByTestId('epub-sidebar-tab-bookmarks'));
    fireEvent.click(frameScreen.getByTestId('epub-add-bookmark-btn'));
    const panel = frameScreen.getByTestId('epub-bookmarks-panel');
    expect(await within(panel).findByText('Chapter 2')).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('button', {name:/delete/i}));
    await waitFor(() => expect(within(panel).queryByRole('listitem')).toBeNull());
    expect(write.mock.calls.at(-1)?.[0].intent).toMatchObject({kind:'remove', id:'bm-test-1'});

    // Selection context menu -> Copy quote with citation (the chapter has its own document)
    const pNode = frameScreen.getByTestId('epub-chapter-article').querySelector('p')!;
    const range = pNode.ownerDocument.createRange();
    range.selectNodeContents(pNode);
    const sel = pNode.ownerDocument.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    fireEvent.contextMenu(pNode, { clientX: 120, clientY: 160 });
    expect(await frameScreen.findByTestId('epub-selection-menu')).toBeInTheDocument();
    fireEvent.click(frameScreen.getByTestId('epub-ctx-copy-citation'));
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining('Search & Study Handbook (Chapter 2)'),
    );
  });

  it('prefetches adjacent chapters, computes byte-weighted progress, and renders Book Properties modal', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Weighted Progress Book',
      author: 'Grace Hopper',
      publisher: 'O’Reilly Press',
      language: 'en',
      unique_identifier: 'urn:uuid:test-e4-1',
      rendition_layout: 'reflowable',
      total_spine_bytes: 1000,
      page_progression: 'ltr',
      spine_count: 2,
      spine: [
        {
          index: 0,
          id: 'ch1',
          href: 'OEBPS/ch1.xhtml',
          media_type: 'application/xhtml+xml',
          byte_len: 200,
        },
        {
          index: 1,
          id: 'ch2',
          href: 'OEBPS/ch2.xhtml',
          media_type: 'application/xhtml+xml',
          byte_len: 800,
        },
      ],
      toc: [
        { title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
        { title: 'Chapter 2', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/ch2.xhtml' },
      ],
    }));
    const readSpy = vi
      .spyOn(engineClient, 'epubReadChapter')
      .mockImplementation(async (_docId, idx) =>
        idx === 0
          ? epubChapter({
              spine_index: 0,
              title: 'Chapter 1',
              href: 'OEBPS/ch1.xhtml',
              html: '<p data-ov-block="0">Short intro chapter.</p>',
              prev_index: null,
              next_index: 1,
            })
          : epubChapter({
              spine_index: 1,
              title: 'Chapter 2',
              href: 'OEBPS/ch2.xhtml',
              html: '<p data-ov-block="0">Deep technical chapter.</p>',
              prev_index: 0,
              next_index: null,
            }),
      );
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 27 }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('Short intro chapter.')).toBeInTheDocument();
    expect(frameScreen.getByTestId('epub-progress-bar')).toBeInTheDocument();
    expect(frameScreen.getByTestId('epub-progress-percent')).toHaveTextContent('0%');

    // Wait for background adjacent-chapter prefetch of spine 1
    await waitFor(() => {
      // Prefetch carries a request id + abort signal so it can truly cancel (EPUB-09).
      expect(readSpy).toHaveBeenCalledWith(27, 1, expect.any(Number), expect.any(AbortSignal));
    });
    const callsAfterPrefetch = readSpy.mock.calls.length;

    // Switching to Next Ch uses frontend LRU cache (zero extra IPC!) and shows weighted 20%
    fireEvent.click(frameScreen.getByTestId('epub-next-chapter-btn'));
    expect(await frameScreen.findByText('Deep technical chapter.')).toBeInTheDocument();
    expect(readSpy.mock.calls.length).toBe(callsAfterPrefetch);
    expect(frameScreen.getByTestId('epub-progress-percent')).toHaveTextContent('20%');

    // Open Book Properties modal via Alt+Enter & dismiss via Escape
    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    const modal = await frameScreen.findByTestId('epub-properties-modal');
    expect(modal).toHaveTextContent('Weighted Progress Book');
    expect(modal).toHaveTextContent('Grace Hopper');
    expect(modal).toHaveTextContent('urn:uuid:test-e4-1');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(frameScreen.queryByTestId('epub-properties-modal')).not.toBeInTheDocument();
  });

  it('highlights search matches spanning inline tags and preserves block anchor across font reflow', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Cross-Tag & Reflow Anchor',
      author: 'QA Studio',
      language: 'en',
      page_progression: 'ltr',
      spine_count: 1,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
      ],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Chapter 1',
      href: 'OEBPS/ch1.xhtml',
      html: '<p data-ov-block="0">Intro paragraph.</p><p data-ov-block="1">Learn <code>Rust</code> programming safely.</p>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'epubSearch').mockResolvedValue(epubSearchResult({
      hits: [
        {
          spine_index: 0,
          chapter_title: 'Chapter 1',
          block_index: 1,
          occurrence_in_block: 0,
          char_offset: 6,
          snippet: 'Learn Rust programming safely.',
          match_text: 'Rust programming',
          cfi: 'epubcfi(/6/2!/4/1:6)',
        },
      ],
      truncated: false,
      total_hits: 1,
      scanned_chapters: 1,
      cancelled: false,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer
          tab={{
            ...baseEpubTab,
            doc_id: 29,
            view_state: { spineIndex: 0, layout: 'single', pageIndex: 0, blockIndex: 0 },
          }}
        />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('Intro paragraph.')).toBeInTheDocument();

    const stage = frameScreen.getByTestId('epub-reading-stage');
    const article = frameScreen.getByTestId('epub-chapter-article');
    Object.defineProperty(stage, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(stage, 'clientHeight', { value: 600, configurable: true });
    // 3 pages at stride 848 (800 + 48 gap): 3 * 848 - 48 = 2496
    Object.defineProperty(article, 'scrollWidth', { value: 2496, configurable: true });

    let block1Offset = 848;
    const block0 = article.querySelector('[data-ov-block="0"]') as HTMLElement;
    const block1 = article.querySelector('[data-ov-block="1"]') as HTMLElement;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 800,
      top: 0,
      bottom: 600,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(block0, 'getBoundingClientRect').mockImplementation(() => ({
      left: 0 - stage.scrollLeft,
      right: 600 - stage.scrollLeft,
      top: 20,
      bottom: 80,
      width: 600,
      height: 60,
      x: 0 - stage.scrollLeft,
      y: 20,
      toJSON: () => ({}),
    }));
    vi.spyOn(block1, 'getBoundingClientRect').mockImplementation(() => ({
      left: block1Offset - stage.scrollLeft,
      right: block1Offset + 600 - stage.scrollLeft,
      top: 20,
      bottom: 120,
      width: 600,
      height: 100,
      x: block1Offset - stage.scrollLeft,
      y: 20,
      toJSON: () => ({}),
    }));

    // Trigger search across <code>Rust</code> + " programming"
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.change(frameScreen.getByTestId('epub-search-input'), {
      target: { value: 'Rust programming' },
    });

    await waitFor(() => {
      const hits = frameScreen.getAllByTestId('epub-search-hit');
      expect(hits).toHaveLength(2);
      expect(hits[0]).toHaveTextContent('Rust');
      expect(hits[1].textContent).toBe(' programming');
      expect(hits[0].className).toContain('ov-epub-hit-active');
      expect(hits[1].className).toContain('ov-epub-hit-active');
    });

    // Clear search, scroll to Page 2 where block 1 resides (offset 848), then increase font size
    // which pushes block 1 to Page 3 (offset 1696) and verify viewer anchors to Page 3 / 3.
    fireEvent.keyDown(frameScreen.getByTestId('epub-search-input'), { key: 'Escape' });
    stage.scrollLeft = 848;
    fireEvent.scroll(stage);

    block1Offset = 1696;
    fireEvent.keyDown(window, { key: '=', code: 'Equal', ctrlKey: true });

    await waitFor(() => {
      expect(frameScreen.getByText('Page 3 / 3')).toBeInTheDocument();
    });
  });

  it('defaults vertical-rl to classic By Page, supports By Line stepping + PageDown fast jump, and preserves exact vertical line across By Line <-> By Page switches', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: '中文豎排雙步進測試',
      author: 'QA',
      language: 'zh-TW',
      page_progression: 'rtl',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [
        { index: 0, id: 'v1', href: 'OEBPS/v1.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: '第一卷', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/v1.xhtml' },
      ],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: '第一卷',
      href: 'OEBPS/v1.xhtml',
      html: '<p data-ov-block="0">卷首。</p><p data-ov-block="1">天地玄黃宇宙洪荒日月盈昃辰宿列張寒來暑往秋收冬藏閏餘成歲律呂調陽。</p>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 30 }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText(/天地玄黃/)).toBeInTheDocument();

    // Classic default: By Page active inside Typography popover
    fireEvent.click(frameScreen.getByLabelText('Appearance'));
    const pageModeBtn = frameScreen.getByTestId('epub-vertical-step-page');
    const lineModeBtn = frameScreen.getByTestId('epub-vertical-step-line');
    expect(pageModeBtn.className).toContain('ov-seg-item-active');
    expect(lineModeBtn.className).not.toContain('ov-seg-item-active');

    const stage = frameScreen.getByTestId('epub-reading-stage');
    const article = frameScreen.getByTestId('epub-chapter-article');
    Object.defineProperty(stage, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(stage, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(article, 'scrollWidth', { value: 3200, configurable: true });

    // Trigger re-measure (4 pages at 800px stride; popover is already open)
    fireEvent.keyDown(window, { key: '=', code: 'Equal', ctrlKey: true }); // fontSize: 18, lineHeight: 1.75 -> linePx = 32
    await waitFor(() => {
      expect(frameScreen.getByText('Page 1 / 4')).toBeInTheDocument();
    });

    // Mock geometry in vertical-rl: article occupies [800 - 3200 + absOffset, 800 + absOffset]
    // block0 occupies the first 400px on the right, block1 starts at 400px and spans 2000px leftward
    const block0 = article.querySelector('[data-ov-block="0"]') as HTMLElement;
    const block1 = article.querySelector('[data-ov-block="1"]') as HTMLElement;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 800,
      top: 0,
      bottom: 600,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(article, 'getBoundingClientRect').mockImplementation(() => {
      const abs = Math.abs(stage.scrollLeft);
      return {
        left: 800 - 3200 + abs,
        right: 800 + abs,
        top: 0,
        bottom: 600,
        width: 3200,
        height: 600,
        x: 800 - 3200 + abs,
        y: 0,
        toJSON: () => ({}),
      };
    });
    vi.spyOn(block0, 'getBoundingClientRect').mockImplementation(() => {
      const abs = Math.abs(stage.scrollLeft);
      const right = 800 + abs;
      return {
        left: right - 400,
        right,
        top: 0,
        bottom: 600,
        width: 400,
        height: 600,
        x: right - 400,
        y: 0,
        toJSON: () => ({}),
      };
    });
    vi.spyOn(block1, 'getBoundingClientRect').mockImplementation(() => {
      const abs = Math.abs(stage.scrollLeft);
      const right = 800 + abs - 400;
      return {
        left: right - 2000,
        right,
        top: 0,
        bottom: 600,
        width: 2000,
        height: 600,
        x: right - 2000,
        y: 0,
        toJSON: () => ({}),
      };
    });

    // Switch to By Line and step forward twice via ArrowLeft (2 lines = 64px per press -> -128px)
    fireEvent.click(lineModeBtn);
    expect(lineModeBtn.className).toContain('ov-seg-item-active');

    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(stage.scrollLeft).toBe(-64);
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(stage.scrollLeft).toBe(-128);

    // PageDown still performs a full-page jump even while in By Line mode
    fireEvent.keyDown(window, { key: 'PageDown' });
    expect(stage.scrollLeft).toBe(-928);

    // Fine-step 2 lines further to -992 (inside Page 2 [800..1600))
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(stage.scrollLeft).toBe(-992);

    // Switch to By Page: lands on Page 2 / 4 (-800px, containing -992)
    fireEvent.click(pageModeBtn);
    await waitFor(() => {
      expect(frameScreen.getByText('Page 2 / 4')).toBeInTheDocument();
      expect(stage.scrollLeft).toBe(-800);
    });

    // Switch back to By Line without turning pages: must restore exact -992 line!
    fireEvent.click(lineModeBtn);
    await waitFor(() => {
      expect(stage.scrollLeft).toBe(-992);
    });
  });

  it('supports collapsible TOC tree, landmarks, print page-list jump, typography controls, scroll footer nav, and Calibre-style footnotes', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Batch 2 Reader Features',
      author: 'O’Reilly QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 2,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'ch2', href: 'OEBPS/ch2.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: 'Part I', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
        { title: 'Section 1.1', level: 2, spine_index: 0, fragment: 's1', href: 'OEBPS/ch1.xhtml' },
        { title: 'Chapter 2', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/ch2.xhtml' },
      ],
      landmarks: [
        { title: 'Start Reading', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/ch2.xhtml' },
      ],
      page_list: [
        { title: '42', level: 1, spine_index: 1, fragment: 'p42', href: 'OEBPS/ch2.xhtml' },
      ],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) =>
      idx === 0
        ? epubChapter({
            spine_index: 0,
            title: 'Part I',
            href: 'OEBPS/ch1.xhtml',
            html: '<p data-ov-block="0">Body text<a href="#fn1"><sup>1</sup></a></p><p data-ov-block="1"><a id="fn1"></a>Calibre style note body</p>',
            prev_index: null,
            next_index: 1,
          })
        : epubChapter({
            spine_index: 1,
            title: 'Chapter 2',
            href: 'OEBPS/ch2.xhtml',
            html: '<p id="p42" data-ov-block="0">Printed page 42 text.</p>',
            prev_index: 0,
            next_index: null,
          }),
    );
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 31, view_state: { tocOpen: true, layout: 'scroll' } }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('Body text')).toBeInTheDocument();

    // Collapsible TOC tree hides/shows child Section 1.1
    expect(frameScreen.getByText('Section 1.1')).toBeInTheDocument();
    fireEvent.click(frameScreen.getByTestId('epub-toc-node-toggle-0'));
    expect(frameScreen.queryByText('Section 1.1')).not.toBeInTheDocument();
    fireEvent.click(frameScreen.getByTestId('epub-toc-node-toggle-0'));
    expect(frameScreen.getByText('Section 1.1')).toBeInTheDocument();

    // Landmarks expandable
    fireEvent.click(frameScreen.getByTestId('epub-landmarks-toggle'));
    expect(frameScreen.getByText('Start Reading')).toBeInTheDocument();

    // Typography align, measure & hyphens controls
    fireEvent.click(frameScreen.getByLabelText('Appearance'));
    fireEvent.click(frameScreen.getByTestId('epub-align-start'));
    fireEvent.click(frameScreen.getByTestId('epub-measure-narrow'));
    fireEvent.click(frameScreen.getByTestId('epub-hyphens-toggle'));
    const article = frameScreen.getByTestId('epub-chapter-article');
    expect(article).toHaveAttribute('data-ov-align', 'start');
    expect(article).toHaveAttribute('data-ov-measure', 'narrow');
    expect(article).toHaveAttribute('data-ov-hyphens', 'auto');

    // Calibre-style <p><a id="fn1"></a>note</p> footnote extraction
    fireEvent.click(frameScreen.getByText('1'));
    const pop = await frameScreen.findByTestId('epub-footnote-popover');
    expect(textWithFrames(pop)).toContain('Calibre style note body');
    fireEvent.keyDown(window, { key: 'Escape' });

    // Print page-list jump to page 42
    const pageInput = frameScreen.getByTestId('epub-pagelist-input');
    fireEvent.change(pageInput, { target: { value: '42' } });
    fireEvent.keyDown(pageInput, { key: 'Enter' });
    expect(await frameScreen.findByText('Printed page 42 text.')).toBeInTheDocument();

    // Scroll footer prev-chapter link returns to Chapter 1
    fireEvent.click(frameScreen.getByTestId('epub-scroll-prev-chapter'));
    expect(await frameScreen.findByText('Body text')).toBeInTheDocument();
  });

  it('scales Fixed-Layout (FXL) pages proportionally from viewport metadata and supports Space paging', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'FXL Comic Book',
      author: 'Artist',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'pre-paginated',
      spine_count: 2,
      spine: [
        { index: 0, id: 'p1', href: 'OEBPS/p1.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'p2', href: 'OEBPS/p2.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [{ title: 'Page 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/p1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) => (epubChapter({
      spine_index: idx,
      title: `Page ${idx + 1}`,
      href: `OEBPS/p${idx + 1}.xhtml`,
      html: `<p data-ov-block="0">FXL Page ${idx + 1}</p>`,
      is_fixed_layout: true,
      fixed_viewport: [1200, 1600],
      prev_index: idx > 0 ? idx - 1 : null,
      next_index: idx < 1 ? idx + 1 : null,
    })));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 32 }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('FXL Page 1')).toBeInTheDocument();
    const fxlCanvas = frameScreen.getByTestId('epub-fxl-canvas');
    expect(fxlCanvas).toBeInTheDocument();
    const article = frameScreen.getByTestId('epub-chapter-article');
    expect(article.style.transform).toContain('scale(');

    // Space flips to next FXL page. The key handler is re-registered in an effect once the page
    // is rendered; let effects run first, as they would before a real key press.
    await act(async () => {});
    fireEvent.keyDown(window, { key: ' ' });
    expect(await frameScreen.findByText('FXL Page 2')).toBeInTheDocument();
  });

  it('searches progressively in spine chunks with progress (EPUB-07)', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const spine = Array.from({ length: 40 }, (_, i) => ({
      index: i,
      id: `ch${i}`,
      href: `OEBPS/ch${i}.xhtml`,
      media_type: 'application/xhtml+xml',
    }));
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Big Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      spine_count: 40,
      spine,
      toc: [{ title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch0.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) =>
      epubChapter({
        spine_index: idx,
        title: `Chapter ${idx + 1}`,
        href: `OEBPS/ch${idx}.xhtml`,
        html: '<p data-ov-block="0">Quantum opening paragraph.</p>',
        css: '',
        is_fixed_layout: false,
        prev_index: idx > 0 ? idx - 1 : null,
        next_index: idx < 39 ? idx + 1 : null,
      }),
    );
    const hit = (spineIndex: number) => ({
      spine_index: spineIndex,
      chapter_title: `Chapter ${spineIndex + 1}`,
      block_index: 0,
      occurrence_in_block: 0,
      char_offset: 0,
      snippet: 'Quantum opening paragraph.',
      match_text: 'Quantum',
      cfi: 'epubcfi(/6/2!/4/0:0)',
    });
    let releaseSecond: (res: EpubSearchResponse) => void = () => {};
    const secondChunk = new Promise<EpubSearchResponse>((resolve) => {
      releaseSecond = resolve;
    });
    const searchSpy = vi.spyOn(engineClient, 'epubSearch').mockImplementation(
      async (_docId, _q, _cs, _max, _req, _ww, _spine, _regex, start) => {
        if (start === 0) {
          return epubSearchResult({
            hits: [hit(0)], truncated: false, total_hits: 1, scanned_chapters: 16, cancelled: false,
          });
        }
        if (start === 16) return secondChunk;
        return epubSearchResult({
          hits: [hit(33)], truncated: false, total_hits: 1, scanned_chapters: 8, cancelled: false,
        });
      },
    );
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 91 }} />
      </I18nextProvider>,
    );
    expect(await frameScreen.findByText(/Quantum opening/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.change(frameScreen.getByTestId('epub-search-input'), { target: { value: 'Quantum' } });

    // First chunk results + progress land while later chunks still scan.
    await waitFor(() => {
      expect(frameScreen.getByTestId('epub-search-status')).toHaveTextContent(
        'Searching 16/40 chapters',
      );
    });
    expect(frameScreen.getByTestId('epub-search-results-btn')).toBeInTheDocument();
    expect(searchSpy.mock.calls.map((c) => c[8])).toEqual([0, 16]);

    await act(async () => {
      releaseSecond(epubSearchResult({
        hits: [], truncated: false, total_hits: 0, scanned_chapters: 16, cancelled: false,
      }));
    });
    await waitFor(() => {
      expect(frameScreen.getByTestId('epub-search-status')).toHaveTextContent('1 / 2');
    });
    expect(searchSpy.mock.calls.map((c) => c[8])).toEqual([0, 16, 32]);
  });

  it('supports whole-word & chapter-scoped search, extended OPF metadata, TOC locate, and lightbox focus restoration', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Batch 3 Complete Edition',
      author: 'Ada',
      language: 'en',
      epub_version: '3.2',
      pub_date: '2026-05-01',
      rights: 'MIT License',
      subjects: ['Systems', 'Rust'],
      total_spine_bytes: 7200,
      page_progression: 'ltr',
      spine_count: 2,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'ch2', href: 'OEBPS/ch2.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
        { title: 'Chapter 2', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/ch2.xhtml' },
      ],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Chapter 1',
      href: 'OEBPS/ch1.xhtml',
      html: '<p data-ov-block="0">We go to good algorithms and go fast.</p><img src="omniview-epub://res/OEBPS/img.png" alt="Chart" />',
      prev_index: null,
      next_index: 1,
    }));
    const searchSpy = vi.spyOn(engineClient, 'epubSearch').mockResolvedValue(epubSearchResult({
      hits: [
        {
          spine_index: 0,
          chapter_title: 'Chapter 1',
          block_index: 0,
          occurrence_in_block: 0,
          char_offset: 3,
          snippet: 'We go to good...',
          match_text: 'go',
          cfi: 'epubcfi(/6/2!/4/0:3)',
        },
      ],
      truncated: false,
      total_hits: 1,
      scanned_chapters: 1,
      cancelled: false,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 33, view_state: { tocOpen: true, layout: 'scroll' } }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText(/We go to good/)).toBeInTheDocument();
    expect(frameScreen.getByTestId('epub-live-status')).toHaveTextContent('Chapter 1');

    // Whole-word + Chapter scope search -> only whole word "go" (2 occurrences) highlighted, NOT "good"
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(frameScreen.getByTestId('epub-search-whole-word'));
    fireEvent.click(frameScreen.getByTestId('epub-search-scope'));
    fireEvent.change(frameScreen.getByTestId('epub-search-input'), { target: { value: 'go' } });

    await waitFor(() => {
      expect(searchSpy).toHaveBeenCalledWith(33, 'go', false, 200, expect.any(Number), true, 0, false, null, null);
      expect(frameScreen.getAllByTestId('epub-search-hit')).toHaveLength(2);
    });

    // Properties modal displays EPUB version, pub_date, rights, subjects & reading time,
    // with Intl-driven list, language-name and file-size formatting.
    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    const modal = await frameScreen.findByTestId('epub-properties-modal');
    expect(modal).toHaveTextContent('EPUB 3.2');
    expect(modal).toHaveTextContent('2026-05-01');
    expect(modal).toHaveTextContent('MIT License');
    expect(modal).toHaveTextContent('Systems and Rust');
    expect(modal).toHaveTextContent('LanguageEnglish');
    expect(modal).toHaveTextContent('~4 min');
    fireEvent.keyDown(window, { key: 'Escape' });

    // Locate-current button works without errors
    fireEvent.click(frameScreen.getByTestId('epub-toc-locate-btn'));

    // Lightbox opens, focuses close button, and closes on click
    const img = frameScreen.getByAltText('Chart');
    fireEvent.click(img);
    const closeBtn = await frameScreen.findByTestId('epub-lightbox-close-btn');
    expect(document.activeElement).toBe(closeBtn);
    fireEvent.click(closeBtn);
    expect(frameScreen.queryByTestId('epub-image-lightbox')).not.toBeInTheDocument();
  });

  it('shows explicit Horizontal/Vertical segmented selector, follows the core-reported vertical-rl hint, applies ov-epub-vertical on stage without columnCount, and steps 1 line on wheel/ArrowDown', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    // The core reports the writing mode the root styling declares (see writing_mode.rs);
    // chapter CSS alone no longer flips the layout.
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'CSS Vertical Book',
      author: 'QA',
      language: 'zh-CN',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      writing_mode_hint: 'vertical-rl',
      spine_count: 1,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: '正文', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
      ],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: '正文',
      href: 'OEBPS/ch1.xhtml',
      html: '<p data-ov-block="0">繁體直排長段落測試文本。</p>',
      css: '.ov-epub-publisher { writing-mode: vertical-rl; }',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 34 }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText(/繁體直排/)).toBeInTheDocument();

    const stage = frameScreen.getByTestId('epub-reading-stage');
    const article = frameScreen.getByTestId('epub-chapter-article');
    await waitFor(() => {
      expect(stage.className).toContain('ov-epub-vertical');
    });
    // Must not inject CSS multi-column splitting in vertical-rl mode
    expect(article.style.columnCount).toBe('');

    // Popover shows explicit Horizontal | Vertical segmented controls
    fireEvent.click(frameScreen.getByLabelText('Appearance'));
    const horzBtn = frameScreen.getByTestId('epub-writing-horizontal');
    const vertBtn = frameScreen.getByTestId('epub-writing-vertical');
    expect(horzBtn).toBeInTheDocument();
    expect(vertBtn.className).toContain('ov-seg-item-active');

    Object.defineProperty(stage, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(stage, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(article, 'scrollWidth', { value: 2400, configurable: true });
    Object.defineProperty(stage, 'scrollWidth', { value: 2400, configurable: true });

    // Switch to By Line: wheel and ArrowDown each advance 1 line (17 * 1.75 = 30px)
    fireEvent.click(frameScreen.getByTestId('epub-vertical-step-line'));
    fireEvent.wheel(stage, { deltaY: 120 });
    expect(stage.scrollLeft).toBe(-30);
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(stage.scrollLeft).toBe(-60);
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    expect(stage.scrollLeft).toBe(-30);
  });

  it('tightens 1-2 char orphan tail lines non-destructively, reverts when unmergeable, and toggles cleanly in UI', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    const article = document.createElement('article');
    article.innerHTML = [
      '<p id="p-pull">这是一段测试末尾孤字收行的较长正文段落，结尾只有一两个字掉下去。</p>',
      '<p id="p-unmerge">这是一段即便微调字距也仍然无法并入上一行的长正文段落，保留自然留白。</p>',
      '<p id="p-ruby">包含<ruby>漢字<rt>かんじ</rt></ruby>注音的段落跳过不做紧缩处理，避免旁注错位。</p>',
    ].join('');
    document.body.appendChild(article);

    const pPull = article.querySelector('#p-pull') as HTMLElement;
    const pUnmerge = article.querySelector('#p-unmerge') as HTMLElement;
    const pRuby = article.querySelector('#p-ruby') as HTMLElement;

    const origGetClientRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value: function getClientRectsMock(this: Range) {
        const containerEl =
          this.startContainer.nodeType === 1
            ? (this.startContainer as Element)
            : this.startContainer.parentElement;
        const p = containerEl?.closest('p');
        if (p === pPull) {
          if (pPull.style.letterSpacing === '-0.024em' || pPull.style.letterSpacing === '-0.036em') {
            return [{ left: 0, top: 10, right: 210, bottom: 32, width: 210, height: 22 }];
          }
          return [
            { left: 0, top: 10, right: 180, bottom: 32, width: 180, height: 22 },
            { left: 0, top: 38, right: 26, bottom: 60, width: 26, height: 22 },
          ];
        }
        if (p === pUnmerge) {
          return [
            { left: 0, top: 10, right: 180, bottom: 32, width: 180, height: 22 },
            { left: 0, top: 38, right: 28, bottom: 60, width: 28, height: 22 },
          ];
        }
        return [];
      },
    });

    try {
      const adjustedSpy = vi.fn();
      scheduleEpubOrphanTightening(article, true, adjustedSpy);
      await waitFor(() => {
        expect(adjustedSpy).toHaveBeenCalledTimes(1);
      });

      expect(pPull.getAttribute('data-ov-orphan-tight')).toBe('-0.024em');
      expect(pPull.style.letterSpacing).toBe('-0.024em');
      expect(pUnmerge.hasAttribute('data-ov-orphan-tight')).toBe(false);
      expect(pUnmerge.style.letterSpacing).toBe('');
      expect(pRuby.hasAttribute('data-ov-orphan-tight')).toBe(false);

      clearEpubOrphanTightening(article);
      expect(pPull.hasAttribute('data-ov-orphan-tight')).toBe(false);
      expect(pPull.style.letterSpacing).toBe('');
    } finally {
      if (origGetClientRects) {
        Object.defineProperty(Range.prototype, 'getClientRects', origGetClientRects);
      } else {
        delete (Range.prototype as unknown as { getClientRects?: unknown }).getClientRects;
      }
      article.remove();
    }

    // Verify Typography popover exposes the Tighten Orphan toggle and updates state
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Orphan Toggle Book',
      author: 'QA',
      language: 'zh-CN',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [{ title: 'Ch1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Ch1',
      href: 'OEBPS/ch1.xhtml',
      html: '<p data-ov-block="0">Sample body paragraph text.</p>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 35 }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('Sample body paragraph text.')).toBeInTheDocument();
    fireEvent.click(frameScreen.getByLabelText('Appearance'));
    const orphanToggle = frameScreen.getByTestId('epub-orphan-tighten-toggle');
    expect(orphanToggle.className).toContain('bg-[var(--ov-accent-soft)]');
    fireEvent.click(orphanToggle);
    expect(orphanToggle.className).not.toContain('bg-[var(--ov-accent-soft)]');
  });

  it('preserves live visible block anchor across Scroll <-> Spread and Vertical <-> Horizontal switches', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Mode Switch Anchor Book',
      author: 'QA Studio',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [{ title: 'Ch1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Ch1',
      href: 'OEBPS/ch1.xhtml',
      html: '<p data-ov-block="0">Opening paragraph.</p><p data-ov-block="1">Target mid-chapter paragraph.</p>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 36 }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('Target mid-chapter paragraph.')).toBeInTheDocument();

    const stage = frameScreen.getByTestId('epub-reading-stage');
    expect(stage.className).not.toContain('ov-scrollbar-none');
    Object.defineProperty(stage, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(stage, 'clientHeight', { value: 600, configurable: true });

    // The chapter lives in a book frame with its own element classes: mock every realm.
    const realms = frameWindows().map((w) => {
      const proto = (w as typeof window).HTMLElement.prototype;
      return {
        proto,
        origGetRect: proto.getBoundingClientRect,
        origScrollWidth: Object.getOwnPropertyDescriptor(proto, 'scrollWidth'),
      };
    });
    const makeRect = (left: number, right: number, top: number, bottom: number) =>
      ({
        left,
        right,
        top,
        bottom,
        width: Math.max(0, right - left),
        height: Math.max(0, bottom - top),
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    for (const { proto, origGetRect, origScrollWidth } of realms) {
      Object.defineProperty(proto, 'scrollWidth', {
        configurable: true,
        get(this: HTMLElement) {
          if (
            this.getAttribute('data-testid') === 'epub-chapter-article' &&
            this.closest('[data-testid="epub-paginated-track"]')
          ) {
            return 2496;
          }
          return origScrollWidth?.get ? origScrollWidth.get.call(this) : 0;
        },
      });
      vi.spyOn(proto, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this === stage) {
          return makeRect(0, 800, 0, 600);
        }
        const blk = this.getAttribute('data-ov-block');
        const isPaginatedDom = Boolean(this.closest('[data-testid="epub-paginated-track"]'));
        if (blk === '0') {
          return isPaginatedDom
            ? makeRect(0 - stage.scrollLeft, 300 - stage.scrollLeft, 20, 80)
            : makeRect(0, 700, -500, -200);
        }
        if (blk === '1') {
          return isPaginatedDom
            ? makeRect(848 - stage.scrollLeft, 1200 - stage.scrollLeft, 20, 120)
            : makeRect(0, 700, 10, 120);
        }
        return origGetRect.call(this);
      });
    }

    try {
      fireEvent.click(frameScreen.getByTestId('epub-typography-btn'));
      fireEvent.click(frameScreen.getByText('Two Pages'));
      await waitFor(() => {
        expect(frameScreen.getByTestId('epub-reading-stage').className).toContain('ov-scrollbar-none');
        expect(frameScreen.getByText('Page 2 / 3')).toBeInTheDocument();
      });
      expect(stage.scrollLeft).toBe(848);

      // Clicking Next Page leaves focus on the button; ArrowRight must still advance to Page 3 / 3,
      // while ArrowRight inside the Search input must NOT turn pages.
      const nextBtn = frameScreen.getByTestId('epub-next-page-btn');
      nextBtn.focus();
      fireEvent.keyDown(nextBtn, { key: 'ArrowRight' });
      expect(frameScreen.getByText('Page 3 / 3')).toBeInTheDocument();

      fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
      const searchInput = frameScreen.getByTestId('epub-search-input');
      searchInput.focus();
      fireEvent.keyDown(searchInput, { key: 'ArrowLeft' });
      expect(frameScreen.getByText('Page 3 / 3')).toBeInTheDocument();
    } finally {
      for (const { proto, origScrollWidth } of realms) {
        if (origScrollWidth) {
          Object.defineProperty(proto, 'scrollWidth', origScrollWidth);
        } else {
          delete (proto as unknown as { scrollWidth?: unknown }).scrollWidth;
        }
      }
    }
  });

  it('skips image lightbox for inline equation images while keeping it for block equations and diagrams', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Math Eq Book',
      author: 'QA Studio',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/c01.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [{ title: 'Ch1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/c01.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Ch1',
      href: 'OEBPS/c01.xhtml',
      html: '<p data-ov-block="0">Let <img data-ov-eq-img="inline" src="omniview-epub://res/OEBPS/images/c01-i0004.png" alt="images" style="height: 1.35em;" width="83" height="23" /></p><div data-ov-block="1"><img data-ov-eq-img="block" src="omniview-epub://res/OEBPS/images/c1-disp-0001.png" alt="block equation" width="417" height="90" /></div>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 37 }} />
      </I18nextProvider>,
    );

    const inlineEq = await frameScreen.findByAltText('images');
    fireEvent.click(inlineEq);
    expect(frameScreen.queryByRole('dialog')).not.toBeInTheDocument();

    const blockEq = frameScreen.getByAltText('block equation');
    fireEvent.click(blockEq);
    expect(await frameScreen.findByRole('dialog')).toBeInTheDocument();
  });

  it('renders wide wrapped tables and non-block formulas without violating layout invariants', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Wide Formula & Matrix Table Book',
      author: 'QA Studio',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [{ title: 'Ch1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Ch1',
      href: 'OEBPS/ch1.xhtml',
      html: '<p data-ov-block="0"><math><mi>a</mi><mo>+</mo><mi>b</mi></math></p><div class="ov-epub-table-wrap"><table data-ov-block="1"><thead><tr><th>Column_Alpha_Very_Long_Unbreakable_Header_1234567890</th><th>Column_Beta_Very_Long_Header_1234567890</th></tr></thead><tbody><tr><td>10101010101010101010101010101010</td><td>01010101010101010101010101010101</td></tr></tbody></table></div>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    const { container } = render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 38 }} />
      </I18nextProvider>,
    );

    expect(
      await frameScreen.findByText('10101010101010101010101010101010'),
    ).toBeInTheDocument();
    expect(querySelectorWithFrames(container, '.ov-epub-table-wrap > table')).toBeTruthy();
  });

  it('surfaces localized error banner and retry recovery when initial or next chapter load fails', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Resilient EPUB',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 2,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'ch2', href: 'OEBPS/ch2.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
        { title: 'Chapter 2', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/ch2.xhtml' },
      ],
    }));
    let ch1Attempts = 0;
    let failCh2 = true;
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) => {
      if (idx === 0) {
        ch1Attempts += 1;
        if (ch1Attempts === 1) {
          throw { code: 'CORRUPTED_DOCUMENT', params: {} };
        }
        return epubChapter({
          spine_index: 0,
          title: 'Chapter 1',
          href: 'OEBPS/ch1.xhtml',
          html: '<p data-ov-block="0">Recovered chapter one content.</p>',
          prev_index: null,
          next_index: 1,
        });
      }
      if (failCh2) {
        throw new Error('Failed to fetch');
      }
      return epubChapter({
        spine_index: 1,
        title: 'Chapter 2',
        href: 'OEBPS/ch2.xhtml',
        html: '<p data-ov-block="0">Recovered chapter two content.</p>',
        prev_index: 0,
        next_index: null,
      });
    });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 39 }} />
      </I18nextProvider>,
    );

    const initAlert = await frameScreen.findByTestId('epub-load-error');
    expect(initAlert).toHaveAttribute('role', 'alert');
    expect(initAlert).toHaveTextContent('The document appears corrupted or unreadable');

    fireEvent.click(frameScreen.getByTestId('epub-load-retry'));
    expect(await frameScreen.findByText('Recovered chapter one content.')).toBeInTheDocument();
    expect(frameScreen.queryByTestId('epub-load-error')).not.toBeInTheDocument();

    // Navigating to chapter 2 fails first -> non-destructive banner preserves chapter 1, retry recovers chapter 2.
    fireEvent.click(frameScreen.getByTestId('epub-scroll-next-chapter'));
    const navAlert = await frameScreen.findByTestId('epub-load-error');
    expect(navAlert).toHaveAttribute('role', 'alert');
    expect(frameScreen.getByText('Recovered chapter one content.')).toBeInTheDocument();

    failCh2 = false;
    fireEvent.click(frameScreen.getByTestId('epub-load-retry'));
    expect(await frameScreen.findByText('Recovered chapter two content.')).toBeInTheDocument();
    expect(frameScreen.queryByTestId('epub-load-error')).not.toBeInTheDocument();
  });

  it('overrides monolithic break-inside and overflow-x rules in paginated EPUB mode CSS', () => {
    const preBaseIdx = projectCss.indexOf('.ov-epub-content pre {');
    const prePaginatedIdx = projectCss.indexOf('.ov-epub-paginated pre {');
    expect(preBaseIdx).toBeGreaterThan(-1);
    expect(prePaginatedIdx).toBeGreaterThan(preBaseIdx);

    const prePaginatedRule = projectCss.slice(
      prePaginatedIdx,
      projectCss.indexOf('}', prePaginatedIdx) + 1,
    );
    expect(prePaginatedRule).toContain('overflow-x: visible');
    expect(prePaginatedRule).toContain('overflow-y: visible');

    const wrapPaginatedIdx = projectCss.indexOf('.ov-epub-paginated .ov-epub-table-wrap {');
    expect(wrapPaginatedIdx).toBeGreaterThan(-1);
    const wrapPaginatedRule = projectCss.slice(
      wrapPaginatedIdx,
      projectCss.indexOf('}', wrapPaginatedIdx) + 1,
    );
    expect(wrapPaginatedRule).toContain('overflow-x: visible');

    expect(projectCss).toContain('.ov-epub-paginated video');
    expect(projectCss).toContain('.ov-epub-paginated tr');
    expect(projectCss).toContain('break-inside: auto');
  });

  it('isolates vertical-rl trackWidth from article width and enables ArrowDown/Up stepping in vertical scroll mode', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Vertical Novel',
      author: 'Soseki',
      language: 'ja',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [{ title: 'Ch1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Ch1',
      href: 'OEBPS/ch1.xhtml',
      html: '<p data-ov-block="0">縦書きの本文段落です。</p>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 40 }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('縦書きの本文段落です。')).toBeInTheDocument();

    const stage = frameScreen.getByTestId('epub-reading-stage');
    // The chapter lives in a book frame with its own element classes: mock every realm.
    const realms = frameWindows().map((w) => {
      const proto = (w as typeof window).HTMLElement.prototype;
      return {
        proto,
        origScrollWidth: Object.getOwnPropertyDescriptor(proto, 'scrollWidth'),
        origClientWidth: Object.getOwnPropertyDescriptor(proto, 'clientWidth'),
      };
    });
    for (const { proto, origScrollWidth, origClientWidth } of realms) {
      Object.defineProperty(proto, 'clientWidth', {
        configurable: true,
        get(this: HTMLElement) {
          if (this === stage) return 800;
          return origClientWidth?.get ? origClientWidth.get.call(this) : 0;
        },
      });
      Object.defineProperty(proto, 'scrollWidth', {
        configurable: true,
        get(this: HTMLElement) {
          if (this.getAttribute('data-testid') === 'epub-chapter-article') return 2000;
          if (this === stage) return 2450;
          return origScrollWidth?.get ? origScrollWidth.get.call(this) : 0;
        },
      });
    }

    try {
      // Switch to Vertical (auto-switches from scroll to single page)
      fireEvent.click(frameScreen.getByRole('button', { name: 'Appearance' }));
      fireEvent.click(frameScreen.getByTestId('epub-writing-vertical'));

      await waitFor(() => {
        expect(frameScreen.getByText('Page 1 / 3')).toBeInTheDocument();
      });
      const track = frameScreen.getByTestId('epub-paginated-track');
      const article = frameScreen.getByTestId('epub-chapter-article');
      expect(track.style.minWidth).toBe('2400px');
      expect(article.style.minWidth).toBe('');
      expect(article.style.width).toBe('fit-content');

      // Flipping left in vertical-rl advances page without altering total pages (even though stage.scrollWidth > trackWidth)
      fireEvent.keyDown(window, { key: 'ArrowLeft' });
      expect(frameScreen.getByText('Page 2 / 3')).toBeInTheDocument();
      expect(stage.scrollLeft).toBe(-800);
      fireEvent.keyDown(window, { key: 'ArrowRight' });
      expect(frameScreen.getByText('Page 1 / 3')).toBeInTheDocument();

      // Switch to Scroll while keeping Vertical: ArrowDown advances along vertical-rl flow
      fireEvent.click(frameScreen.getByText('Scroll'));
      await waitFor(() => {
        expect(frameScreen.queryByTestId('epub-paginated-track')).not.toBeInTheDocument();
      });
      fireEvent.keyDown(window, { key: 'ArrowDown' });
      expect(stage.scrollLeft).toBeLessThan(0);
    } finally {
      for (const { proto, origScrollWidth, origClientWidth } of realms) {
        if (origScrollWidth) {
          Object.defineProperty(proto, 'scrollWidth', origScrollWidth);
        } else {
          delete (proto as unknown as { scrollWidth?: unknown }).scrollWidth;
        }
        if (origClientWidth) {
          Object.defineProperty(proto, 'clientWidth', origClientWidth);
        } else {
          delete (proto as unknown as { clientWidth?: unknown }).clientWidth;
        }
      }
    }
  });

  it('opens image lightbox when clicking <img> inside non-navigable <a> wrapper', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Linked Image Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [{ title: 'Ch1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Ch1',
      href: 'OEBPS/ch1.xhtml',
      html: '<p data-ov-block="0"><a href="images/fig1.png"><img src="omniview-epub://res/OEBPS/images/fig1.png" alt="Figure 1" /></a></p>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 41 }} />
      </I18nextProvider>,
    );

    const img = await frameScreen.findByAltText('Figure 1');
    fireEvent.click(img);
    expect(await frameScreen.findByRole('dialog')).toBeInTheDocument();
  });

  it('supports Slice 5-7 OReilly code toolbar, dark contrast clamp, xref peek, figures, regex/load-more search, and >200 pagelist', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    useAppStore.getState().setTheme('dark');

    const pageList = Array.from({ length: 260 }, (_, idx) => ({
      title: `p. ${idx + 1}`,
      level: 1,
      spine_index: 0,
      fragment: null,
      href: 'OEBPS/ch1.xhtml',
    }));

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'OReilly Tech Guide',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 2,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml', linear: true },
        { index: 1, id: 'app', href: 'OEBPS/app.xhtml', media_type: 'application/xhtml+xml', linear: false },
      ],
      toc: [
        { title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
        { title: 'Appendix A', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/app.xhtml' },
      ],
      page_list: pageList,
    }));

    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) =>
      idx === 0
        ? epubChapter({
            spine_index: 0,
            title: 'Chapter 1',
            href: 'OEBPS/ch1.xhtml',
            linear: true,
            html: [
              '<p data-ov-block="0"><span data-testid="dark-inline-span" style="color:#402885">Q:</span> Question with <a data-type="xref" href="#ov-epub-link:OEBPS/app.xhtml#fig_arch">Figure A-1</a></p>',
              `<pre data-ov-block="1" data-code-language="rust">${'let very_long_identifier_name = 1234567890; '.repeat(3)}</pre>`,
              '<figure id="fig_local" data-ov-block="2"><img src="omniview-epub://res/OEBPS/fig.png" alt="Local Diagram"/><figcaption>Figure 1-1: Pipeline</figcaption></figure>',
            ].join(''),
            prev_index: null,
            next_index: null,
          })
        : epubChapter({
            spine_index: 1,
            title: 'Appendix A',
            href: 'OEBPS/app.xhtml',
            linear: false,
            html: '<figure id="fig_arch" data-ov-block="0"><figcaption>Architecture Diagram</figcaption><p>Target Figure Body</p></figure>',
            prev_index: 0,
            next_index: null,
          }),
    );

    const searchSpy = vi.spyOn(engineClient, 'epubSearch').mockResolvedValue(epubSearchResult({
      hits: [
        {
          spine_index: 0,
          chapter_title: 'Chapter 1',
          block_index: 0,
          occurrence_in_block: 0,
          char_offset: 0,
          snippet: 'Question with Figure A-1',
          match_text: 'Question',
          cfi: 'epubcfi(/6/2!/4/0:0)',
        },
        {
          spine_index: 1,
          chapter_title: 'Appendix A',
          block_index: 0,
          occurrence_in_block: 0,
          char_offset: 0,
          snippet: 'Target Figure Body',
          match_text: 'Figure',
          cfi: 'epubcfi(/6/4!/4/0:0)',
        },
      ],
      truncated: true,
      scanned_chapters: 2,
      cancelled: false,
      regex_invalid: false,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 42, view_state: { tocOpen: true, layout: 'scroll' } }} />
      </I18nextProvider>,
    );

    // 1. Running header & dark-mode inline color contrast guard
    expect(await frameScreen.findByTestId('epub-running-header')).toHaveTextContent('OReilly Tech Guide · Chapter 1');
    const inlineSpan = frameScreen.getByTestId('dark-inline-span');
    expect(inlineSpan.getAttribute('data-ov-orig-color')).toBeTruthy();

    // 2. Code block language badge + wide-code nowrap default + wrap/scroll toggle
    expect(frameScreen.getByTestId('epub-code-lang-badge')).toHaveTextContent('rust');
    const wrapBtn = frameScreen.getByTestId('epub-code-wrap-btn');
    const preEl = wrapBtn.closest('.ov-epub-code-wrap')?.querySelector('pre');
    expect(preEl).toHaveClass('ov-epub-code-nowrap');
    fireEvent.click(wrapBtn);
    expect(preEl).not.toHaveClass('ov-epub-code-nowrap');

    // 3. Figures & Tables section + >200 Print PageList accessibility
    expect(frameScreen.getByTestId('epub-figures-section')).toBeInTheDocument();
    const pageInput = frameScreen.getByTestId('epub-pagelist-input');
    fireEvent.change(pageInput, { target: { value: 'p. 255' } });
    expect(frameScreen.getByText((_c, el) => el?.tagName === 'OPTION' && el.getAttribute('value') === 'p. 255')).toBeInTheDocument();

    // 4. Alt+Click xref opens Peek popover without immediate jump; Jump moves to non-linear appendix & shows badge
    const xrefLink = frameScreen.getByText('Figure A-1');
    fireEvent.click(xrefLink, { altKey: true });
    const peekPop = await frameScreen.findByTestId('epub-xref-popover');
    expect(textWithFrames(peekPop)).toContain('Architecture Diagram');
    fireEvent.click(frameScreen.getByTestId('epub-xref-jump-btn'));
    expect(await frameScreen.findByTestId('epub-non-linear-badge')).toHaveTextContent('Appendix');

    // 5. Regex search toggle, chapter summary chips & Load More matches
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.click(frameScreen.getByTestId('epub-search-regex'));
    fireEvent.change(frameScreen.getByTestId('epub-search-input'), { target: { value: 'Fig.*' } });
    await waitFor(() => {
      expect(searchSpy).toHaveBeenCalledWith(42, 'Fig.*', false, 200, expect.any(Number), false, null, true, null, null);
    });
    fireEvent.click(frameScreen.getByText('Search'));
    expect(await frameScreen.findByTestId('epub-search-chapter-summary')).toBeInTheDocument();
    fireEvent.click(frameScreen.getByTestId('epub-search-load-more-btn'));
    await waitFor(() => {
      expect(searchSpy).toHaveBeenLastCalledWith(42, 'Fig.*', false, 1000, expect.any(Number), false, null, true, null, null);
    });

    useAppStore.getState().setTheme('paper');
  });

  it('supports FXL zoom controls and two-page spread pairing via rendition:spread', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Art Album',
      author: 'Designer',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'pre-paginated',
      rendition_spread: 'both',
      cover_href: 'OEBPS/p0.xhtml',
      spine_count: 3,
      spine: [
        { index: 0, id: 'cover', href: 'OEBPS/p0.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'p1', href: 'OEBPS/p1.xhtml', media_type: 'application/xhtml+xml' },
        { index: 2, id: 'p2', href: 'OEBPS/p2.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [{ title: 'Cover', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/p0.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) => (epubChapter({
      spine_index: idx,
      title: `Page ${idx + 1}`,
      href: `OEBPS/p${idx}.xhtml`,
      html: `<p data-ov-block="0">FXL Spread Page ${idx + 1}</p>`,
      is_fixed_layout: true,
      fixed_viewport: [800, 1000],
      prev_index: idx > 0 ? idx - 1 : null,
      next_index: idx < 2 ? idx + 1 : null,
    })));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 43 }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('FXL Spread Page 1')).toBeInTheDocument();
    // Zoom in FXL page from Fit -> 125% via shell View controller
    const fxlCtrl43 = getViewportFitController(43);
    act(() => {
      fxlCtrl43?.zoomIn?.();
    });
    expect(fxlCtrl43?.getZoomLabel?.()).toBe('125%');

    // Step from standalone Cover (0) to paired spread (1 + 2)
    await act(async () => {});
    fireEvent.keyDown(window, { key: 'PageDown' });
    expect(await frameScreen.findByText('FXL Spread Page 2')).toBeInTheDocument();
    expect(await frameScreen.findByTestId('epub-fxl-spread')).toBeInTheDocument();
    expect(frameScreen.getByText('FXL Spread Page 3')).toBeInTheDocument();
  });

  it('supports Slice 8 Split View comparison, paragraph spacing/weight, code line numbers, broken media & missing anchor hint', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Split Architecture Guide',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 2,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'ch2', href: 'OEBPS/ch2.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
        { title: 'Chapter 2', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/ch2.xhtml' },
      ],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) =>
      idx === 0
        ? epubChapter({
            spine_index: 0,
            title: 'Chapter 1',
            href: 'OEBPS/ch1.xhtml',
            html: [
              '<p data-ov-block="0">Intro paragraph with <a data-type="xref" href="#ov-epub-link:OEBPS/ch2.xhtml#sec_ref">Ch2 Ref</a> and <a href="#missing_dest">Dead Anchor</a></p>',
              '<pre data-ov-block="1">line1\nline2\nline3</pre>',
              '<video data-ov-block="2" controls></video>',
            ].join(''),
            prev_index: null,
            next_index: 1,
          })
        : epubChapter({
            spine_index: 1,
            title: 'Chapter 2',
            href: 'OEBPS/ch2.xhtml',
            html: '<section id="sec_ref" data-ov-block="0"><p>Target Answer in Chapter 2</p></section>',
            prev_index: 0,
            next_index: null,
          }),
    );
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 44 }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText(/Intro paragraph/)).toBeInTheDocument();
    // 1. Offline/broken <video> without valid source renders graceful fallback banner
    expect(frameScreen.getByTestId('epub-media-fallback')).toBeInTheDocument();

    // 2. Missing anchor triggers non-blocking status toast
    fireEvent.click(frameScreen.getByText('Dead Anchor'));
    expect(await frameScreen.findByTestId('epub-missing-anchor-toast')).toBeInTheDocument();

    // 3. Appearance popover: Paragraph Gap = Relaxed, Weight = Medium, Code Line Nos = On
    fireEvent.click(frameScreen.getByRole('button', { name: 'Appearance' }));
    fireEvent.click(frameScreen.getByTestId('epub-spacing-relaxed'));
    fireEvent.click(frameScreen.getByTestId('epub-weight-medium'));
    fireEvent.click(frameScreen.getByTestId('epub-code-linenums-toggle'));

    const article = frameScreen.getByTestId('epub-chapter-article');
    expect(article).toHaveAttribute('data-ov-spacing', 'relaxed');
    expect(article).toHaveAttribute('data-ov-weight', 'medium');
    expect(await frameScreen.findByTestId('epub-code-gutter')).toHaveTextContent('1 2 3');

    // 4. Open xref Peek -> Open in Split launches EpubSplitPane showing Chapter 2 target
    fireEvent.click(frameScreen.getByText('Ch2 Ref'), { altKey: true });
    expect(await frameScreen.findByTestId('epub-xref-popover')).toBeInTheDocument();
    fireEvent.click(frameScreen.getByTestId('epub-peek-open-split-btn'));

    const splitPane = await frameScreen.findByTestId('epub-split-pane');
    expect(splitPane).toBeInTheDocument();
    expect(await frameScreen.findByText('Target Answer in Chapter 2')).toBeInTheDocument();

    // Sync split back to main (Chapter 1) & close split
    fireEvent.click(frameScreen.getByTestId('epub-split-sync-main'));
    await waitFor(() => {
      expect(frameScreen.getByTestId('epub-split-chapter-select')).toHaveValue('0');
    });
    fireEvent.click(frameScreen.getByTestId('epub-split-close'));
    expect(frameScreen.queryByTestId('epub-split-pane')).not.toBeInTheDocument();
  });

  it('keeps right-to-left scripts horizontal with RTL content, fixes legacy auto-vertical state, and respects a hand-picked mode', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'كتاب الاختبار',
      author: 'QA',
      language: 'ar',
      page_progression: 'rtl',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [{ index: 0, id: 'c1', href: 'OEBPS/c1.xhtml', media_type: 'application/xhtml+xml' }],
      toc: [{ title: 'الفصل الأول', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/c1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'الفصل الأول',
      href: 'OEBPS/c1.xhtml',
      html: '<p data-ov-block="0">هذا نص عربي للاختبار.</p>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    const savedBase = {
      spineIndex: 0,
      blockIndex: 0,
      layout: 'single',
      writingMode: 'vertical',
      fontSize: 17,
      lineHeight: 1.75,
      marginLevel: 1,
      fontFamily: 'serif',
      tocOpen: false,
      pageIndex: 0,
    };

    // 1. Fresh open: horizontal, the book text runs right-to-left, the layout is untouched.
    const fresh = render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 61 }} />
      </I18nextProvider>,
    );
    expect(await frameScreen.findByText(/نص عربي/)).toBeInTheDocument();
    expect(frameScreen.getByTestId('epub-reading-stage').className).not.toContain('ov-epub-vertical');
    expect(frameScreen.getByTestId('epub-chapter-article')).toHaveAttribute('data-ov-dir', 'rtl');
    expect(frameScreen.queryByTestId('epub-paginated-track')).not.toBeInTheDocument();
    fresh.unmount();

    // 2. A legacy state (no source recorded) that the old detection had made vertical is fixed.
    const legacy = render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 62, view_state: savedBase }} />
      </I18nextProvider>,
    );
    expect(await frameScreen.findByText(/نص عربي/)).toBeInTheDocument();
    await waitFor(() => {
      expect(frameScreen.getByTestId('epub-reading-stage').className).not.toContain('ov-epub-vertical');
      expect(frameScreen.getByTestId('epub-chapter-article')).toHaveAttribute('data-ov-dir', 'rtl');
    });
    legacy.unmount();

    // 3. A vertical layout the reader chose by hand is respected (and has no RTL content flag).
    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer
          tab={{ ...baseEpubTab, doc_id: 63, view_state: { ...savedBase, writingModeSource: 'user' } }}
        />
      </I18nextProvider>,
    );
    expect(await frameScreen.findByText(/نص عربي/)).toBeInTheDocument();
    expect(frameScreen.getByTestId('epub-reading-stage').className).toContain('ov-epub-vertical');
    expect(frameScreen.getByTestId('epub-chapter-article')).not.toHaveAttribute('data-ov-dir');
  });

  it('keeps a declared horizontal book horizontal even when its stylesheet contains vertical rules', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: '電書協テンプレート横組みテスト',
      author: 'QA',
      language: 'ja',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      writing_mode_hint: 'horizontal-tb',
      spine_count: 1,
      spine: [{ index: 0, id: 'p1', href: 'OEBPS/p1.xhtml', media_type: 'application/xhtml+xml' }],
      toc: [{ title: '本文', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/p1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: '本文',
      href: 'OEBPS/p1.xhtml',
      html: '<p data-ov-block="0">横組みの本文です。</p>',
      css: '@layer ov-epub-pub { .ov-epub-publisher .vrtl { writing-mode: vertical-rl; } }',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 64 }} />
      </I18nextProvider>,
    );
    expect(await frameScreen.findByText('横組みの本文です。')).toBeInTheDocument();
    await act(async () => {});
    expect(frameScreen.getByTestId('epub-reading-stage').className).not.toContain('ov-epub-vertical');
    // Default font is the book's own: no reader override, so the publisher / base layer applies
    // (generic serif per `lang`, Japanese glyphs for Japanese text).
    const article = frameScreen.getByTestId('epub-chapter-article');
    expect(article).toHaveAttribute('lang', 'ja');
    expect(article.style.fontFamily).toBe('');
    expect(article).not.toHaveAttribute('data-ov-font');
  });

  it('scrolls one screen per PageDown/Space in horizontal scroll mode and crosses chapters only at the edges', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Long Scroll Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 2,
      spine: [
        { index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'ch2', href: 'OEBPS/ch2.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' },
        { title: 'Chapter 2', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/ch2.xhtml' },
      ],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) => (epubChapter({
      spine_index: idx,
      title: `Chapter ${idx + 1}`,
      href: `OEBPS/ch${idx + 1}.xhtml`,
      html: `<p data-ov-block="0">Long body of chapter ${idx + 1}</p>`,
      css: '',
      is_fixed_layout: false,
      prev_index: idx > 0 ? idx - 1 : null,
      next_index: idx < 1 ? idx + 1 : null,
    })));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 65, view_state: { tocOpen: true, layout: 'scroll' } }} />
      </I18nextProvider>,
    );
    expect(await frameScreen.findByText('Long body of chapter 1')).toBeInTheDocument();
    const stage = frameScreen.getByTestId('epub-reading-stage');
    Object.defineProperty(stage, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(stage, 'scrollHeight', { value: 2000, configurable: true });

    // One screen minus one line of overlap (17px * 1.75 ≈ 30px).
    fireEvent.keyDown(window, { key: 'PageDown' });
    expect(stage.scrollTop).toBe(570);
    fireEvent.keyDown(window, { key: ' ' });
    expect(stage.scrollTop).toBe(1140);
    fireEvent.keyDown(window, { key: 'PageUp' });
    expect(stage.scrollTop).toBe(570);
    fireEvent.keyDown(window, { key: ' ', shiftKey: true });
    expect(stage.scrollTop).toBe(0);
    expect(frameScreen.getByText('Long body of chapter 1')).toBeInTheDocument();

    // TOC entry of the current chapter returns to its top even mid-chapter.
    stage.scrollTop = 900;
    fireEvent.click(within(frameScreen.getByTestId('epub-toc-sidebar')).getByText('Chapter 1'));
    await waitFor(() => {
      expect(stage.scrollTop).toBe(0);
    });

    // At the end of the chapter, PageDown continues at the start of the next one.
    stage.scrollTop = 1400;
    fireEvent.keyDown(window, { key: 'PageDown' });
    expect(await frameScreen.findByText('Long body of chapter 2')).toBeInTheDocument();
    await waitFor(() => {
      expect(stage.scrollTop).toBe(0);
    });

    // At the top, PageUp continues at the end of the previous chapter.
    fireEvent.keyDown(window, { key: 'PageUp' });
    expect(await frameScreen.findByText('Long body of chapter 1')).toBeInTheDocument();
    await waitFor(() => {
      expect(stage.scrollTop).toBe(1400);
    });

    // Left/Right arrows keep switching chapters in scroll mode (opened at the start).
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(await frameScreen.findByText('Long body of chapter 2')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(await frameScreen.findByText('Long body of chapter 1')).toBeInTheDocument();
    await waitFor(() => {
      expect(stage.scrollTop).toBe(0);
    });
  });

  it('returns to page 1 when jumping to the current chapter start in paginated mode', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Paged Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [{ index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' }],
      toc: [{ title: 'Only Chapter', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Only Chapter',
      href: 'OEBPS/ch1.xhtml',
      html: '<h1 data-ov-block="0">Only Chapter</h1><p data-ov-block="1">Paged body text.</p>',
      css: '',
      is_fixed_layout: false,
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer
          tab={{ ...baseEpubTab, doc_id: 66, view_state: { tocOpen: true, layout: 'single', pageIndex: 0 } }}
        />
      </I18nextProvider>,
    );
    expect(await frameScreen.findByText('Paged body text.')).toBeInTheDocument();
    const stage = frameScreen.getByTestId('epub-reading-stage');
    Object.defineProperty(stage, 'clientWidth', { value: 800, configurable: true });
    const article = frameScreen.getByTestId('epub-chapter-article');
    Object.defineProperty(article, 'scrollWidth', { value: 2400, configurable: true });
    fireEvent.load(article);
    await waitFor(() => {
      expect(frameScreen.getByText('Page 1 / 3')).toBeInTheDocument();
    });

    fireEvent.click(frameScreen.getByTestId('epub-next-page-btn'));
    fireEvent.click(frameScreen.getByTestId('epub-next-page-btn'));
    expect(frameScreen.getByText('Page 3 / 3')).toBeInTheDocument();

    fireEvent.click(within(frameScreen.getByTestId('epub-toc-sidebar')).getByText('Only Chapter'));
    await waitFor(() => {
      expect(frameScreen.getByText('Page 1 / 3')).toBeInTheDocument();
      expect(stage.scrollLeft).toBe(0);
    });
  });

  it('formats reader chrome, citations and FXL zoom labels from the locale dictionaries', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Zitierbuch',
      author: 'QA',
      language: 'de',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [{ index: 0, id: 'ch1', href: 'OEBPS/ch1.xhtml', media_type: 'application/xhtml+xml' }],
      toc: [{ title: 'Kapitel Eins', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/ch1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Kapitel Eins',
      href: 'OEBPS/ch1.xhtml',
      html: '<p data-ov-block="0">Ein zitierbarer Satz.</p>',
      css: '',
      prev_index: null,
      next_index: null,
    }));

    // German: typographic quotes in citations, Intl percent with a space before "%".
    const de = await initI18nWithManifest(undefined, undefined, 'de');
    const deView = render(
      <I18nextProvider i18n={de}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 67 }} />
      </I18nextProvider>,
    );
    const pNode = await frameScreen.findByText('Ein zitierbarer Satz.');
    expect(frameScreen.getByTestId('epub-progress-percent').textContent?.replace(/\s/g, ' ')).toBe('0 %');
    // The chapter has its own document, hence its own selection.
    const range = pNode.ownerDocument.createRange();
    range.selectNodeContents(pNode);
    pNode.ownerDocument.getSelection()?.removeAllRanges();
    pNode.ownerDocument.getSelection()?.addRange(range);
    fireEvent.contextMenu(pNode, { clientX: 120, clientY: 160 });
    fireEvent.click(await frameScreen.findByTestId('epub-ctx-copy-citation'));
    expect(writeText).toHaveBeenCalledWith(
      '„Ein zitierbarer Satz.“ – Zitierbuch (Kapitel Eins) [epubcfi(/6/2!/4/0[;ov=1])]',
    );
    deView.unmount();

    // Simplified Chinese: the FXL zoom button label comes from the dictionary, not 'Fit'.
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'FXL',
      author: 'QA',
      language: 'zh-CN',
      page_progression: 'ltr',
      rendition_layout: 'pre-paginated',
      spine_count: 1,
      spine: [{ index: 0, id: 'p0', href: 'OEBPS/p0.xhtml', media_type: 'application/xhtml+xml' }],
      toc: [],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'P1',
      href: 'OEBPS/p0.xhtml',
      html: '<p data-ov-block="0">固定版式页面</p>',
      is_fixed_layout: true,
      fixed_viewport: [800, 1000],
      prev_index: null,
      next_index: null,
    }));
    const zh = await initI18nWithManifest(undefined, undefined, 'zh-CN');
    render(
      <I18nextProvider i18n={zh}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 68 }} />
      </I18nextProvider>,
    );
    expect(await frameScreen.findByText('固定版式页面')).toBeInTheDocument();
    const fxlCtrl68 = getViewportFitController(68);
    expect(fxlCtrl68?.getZoomLabel?.()).toBe('适应');
    act(() => {
      fxlCtrl68?.zoomIn?.();
    });
    expect(fxlCtrl68?.getZoomLabel?.()).toBe('125%');
  });

  it('renders chapters inside root wrappers that carry the escaped publisher root attributes', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    const saveSpy = vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Root Book',
      author: 'QA',
      language: 'ja',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [{ index: 0, id: 'p1', href: 'OEBPS/p1.xhtml', media_type: 'application/xhtml+xml' }],
      toc: [{ title: '本文', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/p1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: '本文',
      href: 'OEBPS/p1.xhtml',
      html: '<p data-ov-block="0">ルート属性の本文。</p>',
      css: '@layer ov-epub-pub { .ov-epub-publisher ov-body.p-text p { text-indent: 1em; } }',
      root: {
        html: { class: 'hltr', lang: 'ja', dir: 'ltr' },
        body: { class: 'p-text" onclick="alert(1)', style: 'line-height: 1.8;' },
      },
      prev_index: null,
      next_index: null,
    }));

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 71 }} />
      </I18nextProvider>,
    );
    const paragraph = await frameScreen.findByText('ルート属性の本文。');
    const article = frameScreen.getByTestId('epub-chapter-article');
    const htmlWrapper = article.firstElementChild as HTMLElement;
    expect(htmlWrapper.tagName.toLowerCase()).toBe('ov-html');
    expect(htmlWrapper).toHaveAttribute('data-ov-root', '');
    expect(htmlWrapper).toHaveAttribute('class', 'hltr');
    expect(htmlWrapper).toHaveAttribute('lang', 'ja');
    const bodyWrapper = htmlWrapper.firstElementChild as HTMLElement;
    expect(bodyWrapper.tagName.toLowerCase()).toBe('ov-body');
    // Attribute values are escaped: nothing breaks out into new attributes.
    expect(bodyWrapper.getAttribute('class')).toBe('p-text" onclick="alert(1)');
    expect(bodyWrapper.hasAttribute('onclick')).toBe(false);
    expect(bodyWrapper.getAttribute('style')).toBe('line-height: 1.8;');
    expect(paragraph.parentElement).toBe(bodyWrapper);

    // Reader settings reach the reader layer through attributes and custom properties.
    expect(article).toHaveAttribute('data-ov-reflow', '');
    expect(article).toHaveAttribute('data-ov-footnotes', 'popup');
    expect(article).not.toHaveAttribute('data-ov-font');
    expect(article.style.getPropertyValue('--ov-epub-fs')).toBe('17px');
    expect(article.style.getPropertyValue('--ov-epub-lh')).toBe('1.75');

    // Picking a family overrides the book's fonts; the dropdown starts on the book's own.
    fireEvent.click(frameScreen.getByLabelText('Appearance'));
    const fontSelect = frameScreen.getByTestId('epub-font-select') as HTMLSelectElement;
    expect(fontSelect.value).toBe('publisher');
    fireEvent.change(fontSelect, { target: { value: 'serif' } });
    expect(article).toHaveAttribute('data-ov-font', 'override');
    expect(article.style.getPropertyValue('--ov-epub-font')).toBe('Georgia, serif');

    // The new typography semantics are persisted with their version.
    await waitFor(() => {
      expect(saveSpy).toHaveBeenLastCalledWith(
        71,
        expect.anything(),
        expect.any(Number),
        expect.objectContaining({ fontFamily: 'serif', typographyVersion: 2, footnoteDisplay: 'popup' }),
        expect.objectContaining({ actionSeq: expect.any(Number) }),
      );
    });
  });

  it('migrates the old default serif to the book font and keeps explicit choices', () => {
    expect(parsePersistedEpubState({ fontFamily: 'serif' })?.fontFamily).toBe('publisher');
    expect(parsePersistedEpubState({ fontFamily: 'sans' })?.fontFamily).toBe('sans');
    expect(parsePersistedEpubState({ fontFamily: 'serif', typographyVersion: 2 })?.fontFamily).toBe(
      'serif',
    );
    expect(parsePersistedEpubState({})?.fontFamily).toBe('publisher');
    expect(parseEpubFontFamily('system:Georgia')).toBe('system:Georgia');
    expect(parseEpubFontFamily('system:Georgia; color: red')).toBeNull();
    expect(computeFontStack('system:Microsoft YaHei')).toBe('"Microsoft YaHei", sans-serif');
    expect(parsePersistedEpubState({ fontFamily: 'system:Cambria', typographyVersion: 2 })?.fontFamily).toBe(
      'system:Cambria',
    );
    expect(parsePersistedEpubState({})?.footnoteDisplay).toBe('popup');
    expect(parsePersistedEpubState({ footnoteDisplay: 'inline' })?.footnoteDisplay).toBe('inline');
  });

  it('anchors footnote pop-ups to their reference, manages focus, closes on outside clicks and hides hidden-note jumps', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Notes Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [{ index: 0, id: 'c1', href: 'OEBPS/c1.xhtml', media_type: 'application/xhtml+xml' }],
      toc: [{ title: 'One', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/c1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'One',
      href: 'OEBPS/c1.xhtml',
      html: [
        '<p data-ov-block="0">Top<a epub:type="noteref" href="#n1" id="r1">1</a></p>',
        '<p data-ov-block="1">Bottom<a epub:type="noteref" href="#n2" id="r2">2</a></p>',
        '<aside epub:type="footnote" id="n1"><p data-ov-block="2">Hidden note one.</p></aside>',
        '<div class="note"><p id="n2" data-ov-block="3">Visible note two.</p></div>',
      ].join(''),
      css: '',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(120);

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 72 }} />
      </I18nextProvider>,
    );
    await frameScreen.findByText('Top');
    const rect = (top: number, left: number, width: number, height: number) => ({
      top,
      left,
      right: left + width,
      bottom: top + height,
      width,
      height,
      x: left,
      y: top,
      toJSON: () => ({}),
    });
    vi.spyOn(frameScreen.getByTestId('epub-viewer-root'), 'getBoundingClientRect').mockReturnValue(
      rect(0, 0, 1000, 700),
    );
    // The references sit in the chapter's own document (its book frame).
    const chapterDoc = frameScreen.getByTestId('epub-chapter-article').ownerDocument;
    const ref1 = chapterDoc.getElementById('r1') as HTMLElement;
    const ref2 = chapterDoc.getElementById('r2') as HTMLElement;
    vi.spyOn(ref1, 'getBoundingClientRect').mockReturnValue(rect(100, 300, 10, 20));
    vi.spyOn(ref2, 'getBoundingClientRect').mockReturnValue(rect(640, 700, 10, 20));

    // 1. Room below: placed under the reference, centred on it. The note is hidden in the
    //    flow, so there is no jump button; focus moves in and Escape hands it back.
    fireEvent.click(ref1);
    const popover = await frameScreen.findByTestId('epub-footnote-popover');
    expect(textWithFrames(popover)).toContain('Hidden note one.');
    expect(popover).toHaveAttribute('data-placement', 'below');
    expect(popover.style.insetBlockStart).toBe('126px');
    expect(popover.style.insetInlineStart).toBe('17px');
    expect(popover.style.width).toBe('576px');
    expect(frameScreen.queryByTestId('epub-footnote-jump-btn')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(popover);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(frameScreen.queryByTestId('epub-footnote-popover')).not.toBeInTheDocument();
    // The reference sits in the chapter's document, where it now has focus.
    expect(ref1.ownerDocument.activeElement).toBe(ref1);

    // 2. Near the bottom: flipped above the reference; a visible note keeps its jump button.
    fireEvent.click(ref2);
    const above = await frameScreen.findByTestId('epub-footnote-popover');
    expect(above).toHaveAttribute('data-placement', 'above');
    expect(above.style.insetBlockStart).toBe('514px');
    expect(frameScreen.getByTestId('epub-footnote-jump-btn')).toBeInTheDocument();

    // 3. Clicks inside the pop-up keep it; a click elsewhere closes it without stealing focus.
    fireEvent.mouseDown(above);
    expect(frameScreen.getByTestId('epub-footnote-popover')).toBeInTheDocument();
    fireEvent.mouseDown(frameScreen.getByText('Top'));
    expect(frameScreen.queryByTestId('epub-footnote-popover')).not.toBeInTheDocument();

    // 4. Turning the page closes an open pop-up.
    fireEvent.click(ref2);
    expect(await frameScreen.findByTestId('epub-footnote-popover')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'PageDown' });
    expect(frameScreen.queryByTestId('epub-footnote-popover')).not.toBeInTheDocument();
  });

  it('never shows the whole chapter for a note target that sits directly in the body', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Bare Notes',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [{ index: 0, id: 'c1', href: 'OEBPS/c1.xhtml', media_type: 'application/xhtml+xml' }],
      toc: [{ title: 'One', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/c1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'One',
      href: 'OEBPS/c1.xhtml',
      html: '<p data-ov-block="0">Body text<a epub:type="noteref" href="#n9">9</a></p><span id="n9">Bare note nine.</span>',
      css: '',
      prev_index: null,
      next_index: null,
    }));
    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 75 }} />
      </I18nextProvider>,
    );
    fireEvent.click(await frameScreen.findByText('9'));
    const popover = await frameScreen.findByTestId('epub-footnote-popover');
    expect(textWithFrames(popover)).toContain('Bare note nine.');
    expect(textWithFrames(popover)).not.toContain('Body text');
  });

  it('closes hover peeks when the pointer leaves, unless it moves onto the peek', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Xref Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [{ index: 0, id: 'c1', href: 'OEBPS/c1.xhtml', media_type: 'application/xhtml+xml' }],
      toc: [{ title: 'One', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/c1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'One',
      href: 'OEBPS/c1.xhtml',
      html: '<p data-ov-block="0">See <a href="#fig_1">Figure 1</a>.</p><figure id="fig_1" data-ov-block="1"><figcaption>Pipeline figure</figcaption></figure>',
      css: '',
      prev_index: null,
      next_index: null,
    }));

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 73 }} />
      </I18nextProvider>,
    );
    const link = await frameScreen.findByText('Figure 1');
    fireEvent.mouseOver(link);
    const peek = await frameScreen.findByTestId('epub-xref-popover', {}, { timeout: 2000 });
    expect(textWithFrames(peek)).toContain('Pipeline figure');
    // Hover peeks do not take focus.
    expect(document.activeElement).not.toBe(peek);

    // Leaving the link for the peek keeps it open.
    fireEvent.mouseOut(link, { relatedTarget: peek });
    fireEvent.mouseEnter(peek);
    await new Promise((resolve) => window.setTimeout(resolve, 400));
    expect(frameScreen.getByTestId('epub-xref-popover')).toBeInTheDocument();

    // Leaving the peek closes it after the grace period.
    fireEvent.mouseLeave(peek);
    await waitFor(() => {
      expect(frameScreen.queryByTestId('epub-xref-popover')).not.toBeInTheDocument();
    });
  });

  it('shows a search hit inside a hidden footnote in its pop-up and lets readers show notes in the text', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    const saveSpy = vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Search Notes',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [{ index: 0, id: 'c1', href: 'OEBPS/c1.xhtml', media_type: 'application/xhtml+xml' }],
      toc: [{ title: 'One', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/c1.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'One',
      href: 'OEBPS/c1.xhtml',
      html: [
        '<p data-ov-block="0">Main text<a epub:type="noteref" href="#n1">1</a></p>',
        '<aside epub:type="footnote" id="n1"><p data-ov-block="1">Zirconium appears only here.</p></aside>',
      ].join(''),
      css: '',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'epubSearch').mockResolvedValue(epubSearchResult({
      hits: [
        {
          spine_index: 0,
          chapter_title: 'One',
          block_index: 1,
          occurrence_in_block: 0,
          char_offset: 0,
          snippet: 'Zirconium appears only here.',
          match_text: 'Zirconium',
          cfi: 'epubcfi(/6/2!/4/1)',
        },
      ],
      truncated: false,
      total_hits: 1,
      scanned_chapters: 1,
      cancelled: false,
    }));

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 74 }} />
      </I18nextProvider>,
    );
    await frameScreen.findByText('Main text');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.change(frameScreen.getByTestId('epub-search-input'), { target: { value: 'Zirconium' } });

    const popover = await frameScreen.findByTestId('epub-footnote-popover');
    const mark = querySelectorWithFrames(popover, 'mark.ov-epub-hit-active');
    expect(mark).not.toBeNull();
    expect(mark).toHaveTextContent('Zirconium');
    expect(frameScreen.queryByTestId('epub-footnote-jump-btn')).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });

    // In-text mode: notes stay in the flow and the choice is saved.
    fireEvent.click(frameScreen.getByLabelText('Appearance'));
    fireEvent.click(frameScreen.getByTestId('epub-footnotes-inline'));
    expect(frameScreen.getByTestId('epub-chapter-article')).toHaveAttribute('data-ov-footnotes', 'inline');
    expect(frameScreen.getByTestId('epub-footnotes-inline')).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => {
      expect(saveSpy).toHaveBeenLastCalledWith(
        74,
        expect.anything(),
        expect.any(Number),
        expect.objectContaining({ footnoteDisplay: 'inline' }),
        expect.objectContaining({ actionSeq: expect.any(Number) }),
      );
    });
  });

  it('declares the EPUB cascade layers first and keeps presentation defaults overridable', () => {
    const order = projectCss.indexOf('@layer ov-epub-reader, ov-epub-base, ov-epub-pub;');
    expect(order).toBeGreaterThan(-1);
    expect(order).toBeLessThan(projectCss.indexOf('@layer ov-epub-base {'));
    expect(order).toBeLessThan(projectCss.indexOf('@layer ov-epub-reader {'));
    expect(projectCss).toMatch(/@property --ov-epub-rem \{[^}]*syntax: "<length>";[^}]*inherits: true;/);

    const baseStart = projectCss.indexOf('@layer ov-epub-base {');
    const readerStart = projectCss.indexOf('@layer ov-epub-reader {');
    const base = projectCss.slice(baseStart, readerStart);
    // Lists and headings come back; paragraphs are not forced to justify any more.
    expect(base).toContain('.ov-epub-content ol { list-style: decimal outside; }');
    expect(base).toContain('.ov-epub-content h6');
    expect(base).toMatch(/\.ov-epub-content p \{[^}]*margin-block: 0\.65em/);
    expect(base).not.toContain('justify');

    // Outside the layers, nothing restyles paragraphs, headings or links any more.
    const unlayered = projectCss.slice(0, baseStart) + projectCss.slice(projectCss.indexOf('\n}\n', readerStart));
    expect(unlayered).not.toMatch(/\.ov-epub-content (p|h1|a|blockquote) \{/);

    // Reader settings are important declarations scoped to reflowable articles.
    const reader = projectCss.slice(readerStart, projectCss.indexOf('\n}\n', readerStart));
    expect(reader).toContain('line-height: var(--ov-epub-lh) !important;');
    expect(reader).toContain('[data-ov-footnotes="popup"]');
    expect(reader).toContain('@media not print');
    expect(reader).toContain('writing-mode: inherit !important;');
    expect(reader).toContain('color: inherit !important;');
    expect(reader).not.toContain('[epub\\:type~="note"]');
  });

  it('shows stale-anchor toast without mis-navigating on stale initial anchor or stale bookmark', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Stale Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      spine_count: 2,
      spine: [
        { index: 0, id: 'c0', href: 'OEBPS/c0.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'c1', href: 'OEBPS/c1.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [
        { title: 'Ch 0', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/c0.xhtml' },
        { title: 'Ch 1', level: 1, spine_index: 1, fragment: null, href: 'OEBPS/c1.xhtml' },
      ],
    }));
    const readSpy = vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Ch 0',
      href: 'OEBPS/c0.xhtml',
      html: '<p data-ov-block="0" data-ov-cfi-path="/4/2">Chapter zero opening.</p>',
      prev_index: null,
      next_index: 1,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([
      {
        id: 'bm-stale',
        title: 'Deleted Section',
        anchor: { kind: 'epub_cfi', spine_index: 99, cfi: 'epubcfi(/6/200!/4/2)' },
        preview: null,
        stale: true,
        needs_review: false,
        created_at: 1000,
      },
    ]);
    const resolveSpy = vi.spyOn(engineClient, 'epubResolveCfi').mockResolvedValue(epubLoc({
      spine_index: 0,
      block_index: 0,
      stale: true,
    }));
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer
          tab={{
            ...baseEpubTab,
            doc_id: 75,
            last_anchor: { kind: 'epub_cfi', spine_index: 1, cfi: 'epubcfi(/6/4[removed]!/4/99)' },
          }}
        />
      </I18nextProvider>,
    );

    await frameScreen.findByText('Chapter zero opening.');
    expect(frameScreen.getByTestId('epub-stale-anchor-toast')).toBeInTheDocument();
    expect(resolveSpy).toHaveBeenCalledWith(75, 'epubcfi(/6/4[removed]!/4/99)');

    // Let the adjacent-chapter prefetch (80 ms timer) land first so the
    // reload count below only measures the stale-bookmark click.
    await waitFor(() => {
      expect(readSpy).toHaveBeenCalledWith(75, 1, expect.any(Number), expect.any(AbortSignal));
    });
    // Clicking a stale bookmark shows the stale toast without triggering chapter reload.
    const callsBefore = readSpy.mock.calls.length;
    fireEvent.click(frameScreen.getByTestId('epub-toc-toggle-btn'));
    fireEvent.click(frameScreen.getByTestId('epub-sidebar-tab-bookmarks'));
    const bmBtn = await frameScreen.findByText('Deleted Section');
    fireEvent.click(bmBtn);
    expect(resolveSpy).not.toHaveBeenCalledWith(75, 'epubcfi(/6/200!/4/2)');
    expect(frameScreen.getByTestId('epub-stale-anchor-toast')).toBeInTheDocument();
    expect(readSpy.mock.calls.length).toBe(callsBefore);
  });

  it('restores character-level bookmark offsets in block 0 and re-anchors on spacing, weight, hyphen, orphan and code line changes', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Reflow Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      spine_count: 1,
      spine: [{ index: 0, id: 'c0', href: 'OEBPS/c0.xhtml', media_type: 'application/xhtml+xml' }],
      toc: [{ title: 'Ch 0', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/c0.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Ch 0',
      href: 'OEBPS/c0.xhtml',
      html: '<p id="p0" data-ov-block="0" data-ov-cfi-path="/4/2[p0]" data-ov-cfi-slots="/1:36">0123456789abcdefghijklmnopqrstuvwxyz</p><pre data-ov-block="1">const a = 1;\nconst b = 2;</pre>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([
      {
        id: 'bm-char',
        title: 'Mid-paragraph',
        anchor: { kind: 'epub_cfi', spine_index: 0, cfi: 'epubcfi(/6/2[c0]!/4/2[p0]/1:14)' },
        preview: 'efghij',
        stale: false,
        needs_review: false,
        created_at: 1000,
      },
    ]);
    vi.spyOn(engineClient, 'epubResolveCfi').mockResolvedValue(epubLoc({
      spine_index: 0,
      block_index: 0,
      char_offset: 14,
      fragment: 'p0',
      stale: false,
    }));
    const saveSpy = vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 76 }} />
      </I18nextProvider>,
    );

    const p0 = (await frameScreen.findByText(/0123456789/)).closest('[data-ov-block="0"]') as HTMLElement;
    const stage = frameScreen.getByTestId('epub-reading-stage');
    Object.defineProperty(stage, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(stage, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400 }),
      configurable: true,
    });
    Object.defineProperty(p0, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, right: 760, bottom: 900, width: 760, height: 900 }),
      configurable: true,
    });
    const scrollIntoViewSpy = vi.fn();
    p0.scrollIntoView = scrollIntoViewSpy;

    // Mock Range.getClientRects inside the chapter document so char offset 14 resolves to top=520
    const origCreateRange = p0.ownerDocument.createRange.bind(p0.ownerDocument);
    const createRangeSpy = vi.spyOn(p0.ownerDocument, 'createRange').mockImplementation(() => {
      const r = origCreateRange();
      r.getClientRects = () =>
        [{ left: 10, top: 520, right: 20, bottom: 540, width: 10, height: 20 } as DOMRect] as unknown as DOMRectList;
      return r;
    });

    fireEvent.click(frameScreen.getByTestId('epub-toc-toggle-btn'));
    fireEvent.click(frameScreen.getByTestId('epub-sidebar-tab-bookmarks'));
    const bmBtn = await frameScreen.findByText('Mid-paragraph');
    fireEvent.click(bmBtn);

    await waitFor(() => {
      // Char offset 14 -> top 520 inside 400px tall stage -> stage.scrollTop moves forward (> 300), not stuck at 0!
      expect(stage.scrollTop).toBeGreaterThan(300);
    });
    // Ensure it did not fall back to block-start scrollIntoView or page 0
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();

    // Toggling paragraphSpacing, fontWeight, footnoteDisplay, orphanTighten, codeLineNumbers all preserve block 0 + offset 14!
    stage.scrollTop = 0;
    fireEvent.click(frameScreen.getByLabelText('Appearance'));
    fireEvent.click(frameScreen.getByTestId('epub-spacing-relaxed'));
    await waitFor(() => expect(stage.scrollTop).toBeGreaterThan(300));

    stage.scrollTop = 0;
    fireEvent.click(frameScreen.getByTestId('epub-weight-medium'));
    await waitFor(() => expect(stage.scrollTop).toBeGreaterThan(300));

    stage.scrollTop = 0;
    fireEvent.click(frameScreen.getByTestId('epub-footnotes-inline'));
    await waitFor(() => expect(stage.scrollTop).toBeGreaterThan(300));

    stage.scrollTop = 0;
    fireEvent.click(frameScreen.getByTestId('epub-orphan-tighten-toggle'));
    await waitFor(() => expect(stage.scrollTop).toBeGreaterThan(300));

    stage.scrollTop = 0;
    fireEvent.click(frameScreen.getByTestId('epub-code-linenums-toggle'));
    await waitFor(() => expect(stage.scrollTop).toBeGreaterThan(300));

    await waitFor(() => {
      expect(saveSpy).toHaveBeenLastCalledWith(
        76,
        expect.objectContaining({
          kind: 'epub_cfi',
          cfi: 'epubcfi(/6/2[c0]!/4/2[p0]/1:14)',
        }),
        expect.any(Number),
        expect.objectContaining({
          blockIndex: 0,
          charOffset: 14,
          paragraphSpacing: 'relaxed',
          fontWeight: 'medium',
          footnoteDisplay: 'inline',
          orphanTighten: false,
          codeLineNumbers: true,
        }),
        expect.objectContaining({ actionSeq: expect.any(Number) }),
      );
    });
    createRangeSpy.mockRestore();
  });

  it('keeps RTL Japanese FXL manga horizontal, pairs spreads RTL with page-spread-*, and turns pages with ArrowLeft', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: '日本語漫画',
      author: 'QA',
      language: 'ja',
      page_progression: 'rtl',
      rendition_layout: 'pre-paginated',
      rendition_spread: 'both',
      spine_count: 4,
      spine: [
        { index: 0, id: 'p0', href: 'OEBPS/p0.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'p1', href: 'OEBPS/p1.xhtml', media_type: 'application/xhtml+xml', properties: 'page-spread-right' },
        { index: 2, id: 'p2', href: 'OEBPS/p2.xhtml', media_type: 'application/xhtml+xml', properties: 'page-spread-left' },
        { index: 3, id: 'p3', href: 'OEBPS/p3.xhtml', media_type: 'application/xhtml+xml', properties: 'page-spread-center' },
      ],
      toc: [{ title: 'Cover', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/p0.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) =>
      epubChapter({
        spine_index: idx,
        title: `Page ${idx + 1}`,
        href: `OEBPS/p${idx}.xhtml`,
        html: `<p data-ov-block="0">Manga Page ${idx + 1}</p>`,
        is_fixed_layout: true,
        fixed_viewport: [800, 1200],
        prev_index: idx > 0 ? idx - 1 : null,
        next_index: idx < 3 ? idx + 1 : null,
      }),
    );
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 77 }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('Manga Page 1')).toBeInTheDocument();
    expect(frameScreen.getByTestId('epub-reading-stage').className).not.toContain('ov-epub-vertical');

    // RTL manga: ArrowLeft advances from cover (0) to spread [1 (right), 2 (left)]
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(await frameScreen.findByText('Manga Page 2')).toBeInTheDocument();
    const spread = await frameScreen.findByTestId('epub-fxl-spread');
    expect(spread).toHaveAttribute('data-spread-dir', 'rtl');
    expect(spread.className).toContain('flex-row-reverse');
    expect(await frameScreen.findByText('Manga Page 3')).toBeInTheDocument();

    // ArrowLeft advances past [1, 2] to splash page 3; ArrowRight turns back to spread [1, 2]
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(await frameScreen.findByText('Manga Page 4')).toBeInTheDocument();
    expect(frameScreen.queryByTestId('epub-fxl-spread')).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(await frameScreen.findByText('Manga Page 2')).toBeInTheDocument();
  });

  it('renders vertical-lr books vertically with positive right-ward page turns and mirrors RTL Arabic arrows', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Vertical LR',
      author: 'QA',
      language: 'mn-Mong',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      writing_mode_hint: 'vertical-lr',
      spine_count: 1,
      spine: [{ index: 0, id: 'c0', href: 'OEBPS/c0.xhtml', media_type: 'application/xhtml+xml' }],
      toc: [{ title: 'Ch 0', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/c0.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Ch 0',
      href: 'OEBPS/c0.xhtml',
      html: '<p data-ov-block="0">Mongolian vertical-lr text.</p>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    const vlr = render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 78 }} />
      </I18nextProvider>,
    );
    expect(await frameScreen.findByText('Mongolian vertical-lr text.')).toBeInTheDocument();
    const stage = frameScreen.getByTestId('epub-reading-stage');
    const article = frameScreen.getByTestId('epub-chapter-article');
    expect(stage.className).toContain('ov-epub-vertical-lr');
    expect(article.className).toContain('ov-epub-vertical-lr');
    Object.defineProperty(stage, 'clientWidth', { value: 600, configurable: true });
    Object.defineProperty(article, 'scrollWidth', { value: 1800, configurable: true });
    fireEvent.keyDown(window, { key: '=', code: 'Equal', ctrlKey: true });

    // Font zoom triggers re-measurement -> 3 pages; ArrowRight advances positively (scrollLeft = +600)
    await waitFor(() => expect(frameScreen.getByText('Page 1 / 3')).toBeInTheDocument());
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => expect(frameScreen.getByText('Page 2 / 3')).toBeInTheDocument());
    expect(stage.scrollLeft).toBe(600);
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    await waitFor(() => expect(frameScreen.getByText('Page 1 / 3')).toBeInTheDocument());
    expect(stage.scrollLeft).toBe(0);
    vlr.unmount();

    // RTL Arabic reflowable chapters mirror ArrowLeft -> next chapter
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'كتاب',
      author: 'QA',
      language: 'ar',
      page_progression: 'rtl',
      rendition_layout: 'reflowable',
      spine_count: 2,
      spine: [
        { index: 0, id: 'a0', href: 'OEBPS/a0.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'a1', href: 'OEBPS/a1.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) =>
      epubChapter({
        spine_index: idx,
        title: `Ar ${idx + 1}`,
        href: `OEBPS/a${idx}.xhtml`,
        html: `<p data-ov-block="0">Arabic chapter ${idx + 1}</p>`,
        prev_index: idx > 0 ? idx - 1 : null,
        next_index: idx === 0 ? 1 : null,
      }),
    );

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer
          tab={{
            ...baseEpubTab,
            doc_id: 79,
            view_state: { spineIndex: 0, blockIndex: 0, layout: 'single', writingMode: 'horizontal' },
          }}
        />
      </I18nextProvider>,
    );
    expect(await frameScreen.findByText('Arabic chapter 1')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(await frameScreen.findByText('Arabic chapter 2')).toBeInTheDocument();
  });

  it('toggles Show Ruby visibility on reflowable chapters and persists showRuby in viewState', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Ruby Novel',
      author: 'QA',
      language: 'ja',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [{ index: 0, id: 'r0', href: 'OEBPS/r0.xhtml', media_type: 'application/xhtml+xml' }],
      toc: [{ title: 'One', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/r0.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'One',
      href: 'OEBPS/r0.xhtml',
      html: '<p data-ov-block="0"><ruby>漢字<rt>かんじ</rt></ruby></p>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    const saveSpy = vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 80 }} />
      </I18nextProvider>,
    );

    const article = await frameScreen.findByTestId('epub-chapter-article');
    expect(article).not.toHaveAttribute('data-ov-ruby');
    fireEvent.click(frameScreen.getByLabelText('Appearance'));
    const rubyBtn = frameScreen.getByTestId('epub-ruby-toggle');
    expect(rubyBtn).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(rubyBtn);

    expect(rubyBtn).toHaveAttribute('aria-pressed', 'false');
    expect(article).toHaveAttribute('data-ov-ruby', 'hidden');
    await waitFor(() => {
      expect(saveSpy).toHaveBeenLastCalledWith(
        80,
        expect.anything(),
        expect.any(Number),
        expect.objectContaining({ showRuby: false }),
        expect.objectContaining({ actionSeq: expect.any(Number) }),
      );
    });
  });

  it('pushes pre-search location to nav history, persists navBackStack, and restores Back across remount', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'History Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 3,
      spine: [
        { index: 0, id: 'c0', href: 'OEBPS/c0.xhtml', media_type: 'application/xhtml+xml', byte_len: 1800, linear: true },
        { index: 1, id: 'c1', href: 'OEBPS/c1.xhtml', media_type: 'application/xhtml+xml', byte_len: 1800, linear: true },
        { index: 2, id: 'c2', href: 'OEBPS/c2.xhtml', media_type: 'application/xhtml+xml', byte_len: 1800, linear: true },
      ],
      toc: [],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) =>
      epubChapter({
        spine_index: idx,
        title: `Ch ${idx + 1}`,
        href: `OEBPS/c${idx}.xhtml`,
        html: `<p data-ov-block="0">Chapter ${idx + 1} Needle paragraph.</p>`,
        prev_index: idx > 0 ? idx - 1 : null,
        next_index: idx < 2 ? idx + 1 : null,
      }),
    );
    vi.spyOn(engineClient, 'epubSearch').mockResolvedValue({
      hits: [
        {
          spine_index: 2,
          chapter_title: 'Ch 3',
          block_index: 0,
          occurrence_in_block: 0,
          char_offset: 10,
          snippet: 'Chapter 3 Needle paragraph.',
          match_text: 'Needle',
          cfi: 'epubcfi(/6/6!/4/2/1:10)',
        },
      ],
      truncated: false,
      total_hits: 1,
      scanned_chapters: 3,
      cancelled: false,
      regex_invalid: false,
    });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    const saveSpy = vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    const firstMount = render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 81 }} />
      </I18nextProvider>,
    );
    expect(await frameScreen.findByText('Chapter 1 Needle paragraph.')).toBeInTheDocument();

    // Jump via search to Chapter 3 -> pushes Chapter 1 onto nav history
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.change(frameScreen.getByTestId('epub-search-input'), {
      target: { value: 'Needle' },
    });
    expect(await frameScreen.findByText('Chapter 3 Needle paragraph.')).toBeInTheDocument();

    await waitFor(() => {
      expect(saveSpy).toHaveBeenLastCalledWith(
        81,
        expect.anything(),
        expect.any(Number),
        expect.objectContaining({
          spineIndex: 2,
          navBackStack: [
            expect.objectContaining({ spineIndex: 0, blockIndex: 0 }),
          ],
        }),
        expect.objectContaining({ actionSeq: expect.any(Number) }),
      );
    });

    // Grab persisted view state and remount tab -> Alt+ArrowLeft restores Chapter 1
    const lastCall = saveSpy.mock.calls[saveSpy.mock.calls.length - 1];
    const savedState = lastCall[3] as Record<string, unknown>;
    firstMount.unmount();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer
          tab={{
            ...baseEpubTab,
            doc_id: 82,
            last_anchor: { kind: 'epub_cfi', spine_index: 2, cfi: 'epubcfi(/6/6!/4/2/1:10)' },
            view_state: savedState,
          }}
        />
      </I18nextProvider>,
    );
    expect(await frameScreen.findByText('Chapter 3 Needle paragraph.')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'ArrowLeft', altKey: true });
    expect(await frameScreen.findByText('Chapter 1 Needle paragraph.')).toBeInTheDocument();
  });

  it('shows whole-book location, print page, and remaining time excluding non-linear chapters', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Metric Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 3,
      spine: [
        { index: 0, id: 'c0', href: 'OEBPS/c0.xhtml', media_type: 'application/xhtml+xml', byte_len: 9000, linear: true },
        { index: 1, id: 'c1', href: 'OEBPS/c1.xhtml', media_type: 'application/xhtml+xml', byte_len: 9000, linear: true },
        { index: 2, id: 'app', href: 'OEBPS/app.xhtml', media_type: 'application/xhtml+xml', byte_len: 18000, linear: false },
      ],
      page_list: [
        { title: '42', level: 0, spine_index: 0, fragment: 'p42', href: 'OEBPS/c0.xhtml#p42' },
      ],
      toc: [],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Part One',
      href: 'OEBPS/c0.xhtml',
      html: '<p data-ov-block="0"><span id="p42">Page 42 marker</span> body text</p>',
      prev_index: null,
      next_index: 1,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 83 }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('Page 42 marker')).toBeInTheDocument();
    expect(frameScreen.getByTestId('epub-print-page')).toHaveTextContent('p. 42');
    const locBefore = frameScreen.getByTestId('epub-book-location').textContent;
    expect(locBefore).toBe('Loc 1 / 10');
    expect(frameScreen.getByTestId('epub-remaining-time')).toHaveTextContent('~10 min left');

    // Increasing font size does not inflate total whole-book locations (non-linear chapter excluded)
    fireEvent.keyDown(window, { key: '=', code: 'Equal', ctrlKey: true });
    expect(frameScreen.getByTestId('epub-book-location').textContent).toBe(locBefore);
  });

  it('supports Home/End and Ctrl+Home/End, pointer swipe, center-click Zen toggle, and reduced-motion animation', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Nav Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 2,
      spine: [
        { index: 0, id: 'c0', href: 'OEBPS/c0.xhtml', media_type: 'application/xhtml+xml', byte_len: 3600, linear: true },
        { index: 1, id: 'c1', href: 'OEBPS/c1.xhtml', media_type: 'application/xhtml+xml', byte_len: 3600, linear: true },
      ],
      toc: [{ title: 'Ch 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/c0.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) =>
      epubChapter({
        spine_index: idx,
        title: `Chapter ${idx + 1}`,
        href: `OEBPS/c${idx}.xhtml`,
        html: `<p data-ov-block="0">Nav body ${idx + 1}</p>`,
        prev_index: idx > 0 ? idx - 1 : null,
        next_index: idx === 0 ? 1 : null,
      }),
    );
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    const origMatchMedia = window.matchMedia;
    let reduceMotion = false;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? reduceMotion : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    try {
      render(
        <I18nextProvider i18n={i18n}>
          <EpubViewer
            tab={{
              ...baseEpubTab,
              doc_id: 84,
              view_state: { spineIndex: 0, blockIndex: 0, layout: 'single', writingMode: 'horizontal' },
            }}
          />
        </I18nextProvider>,
      );

      expect(await frameScreen.findByText('Nav body 1')).toBeInTheDocument();
      const stage = frameScreen.getByTestId('epub-reading-stage');
      const article = frameScreen.getByTestId('epub-chapter-article');
      Object.defineProperty(stage, 'clientWidth', { value: 600, configurable: true });
      Object.defineProperty(stage, 'getBoundingClientRect', {
        value: () => ({ left: 0, right: 600, top: 0, bottom: 500, width: 600, height: 500 }),
        configurable: true,
      });
      Object.defineProperty(article, 'scrollWidth', { value: 1896, configurable: true });
      fireEvent.keyDown(window, { key: '=', code: 'Equal', ctrlKey: true });
      await waitFor(() => expect(frameScreen.getByText('Page 1 / 3')).toBeInTheDocument());

      // Touch swipe left -> flips to page 2 and triggers page-turn animation attribute
      const ptrDown = new MouseEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        clientX: 420,
        clientY: 200,
      });
      Object.assign(ptrDown, { pointerId: 1, pointerType: 'touch', isPrimary: true });
      fireEvent(stage, ptrDown);
      const ptrUp = new MouseEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        clientX: 220,
        clientY: 205,
      });
      Object.assign(ptrUp, { pointerId: 1, pointerType: 'touch', isPrimary: true });
      fireEvent(stage, ptrUp);
      await waitFor(() => expect(frameScreen.getByText('Page 2 / 3')).toBeInTheDocument());
      expect(stage.scrollLeft).toBe(648);
      expect(stage).toHaveAttribute('data-ov-page-turn', 'next');

      // Reduced motion suppresses animation class/attribute
      reduceMotion = true;
      stage.removeAttribute('data-ov-page-turn');
      fireEvent.keyDown(window, { key: 'ArrowRight' });
      await waitFor(() => expect(frameScreen.getByText('Page 3 / 3')).toBeInTheDocument());
      expect(stage).not.toHaveAttribute('data-ov-page-turn');

      // Home / End move within chapter
      fireEvent.keyDown(window, { key: 'Home' });
      await waitFor(() => expect(frameScreen.getByText('Page 1 / 3')).toBeInTheDocument());
      expect(stage.scrollLeft).toBe(0);
      fireEvent.keyDown(window, { key: 'End' });
      await waitFor(() => expect(frameScreen.getByText('Page 3 / 3')).toBeInTheDocument());

      // Ctrl+End jumps to last linear chapter; Ctrl+Home returns to first
      fireEvent.keyDown(window, { key: 'End', ctrlKey: true });
      expect(await frameScreen.findByText('Nav body 2')).toBeInTheDocument();
      fireEvent.keyDown(window, { key: 'Home', ctrlKey: true });
      expect(await frameScreen.findByText('Nav body 1')).toBeInTheDocument();

      // Center click toggles Zen mode and hides running header
      expect(useAppStore.getState().zenMode).toBe(false);
      expect(frameScreen.getByTestId('epub-running-header')).toBeInTheDocument();
      fireEvent.click(stage, { clientX: 300, clientY: 200 });
      expect(useAppStore.getState().zenMode).toBe(true);
      expect(frameScreen.queryByTestId('epub-running-header')).not.toBeInTheDocument();
      fireEvent.click(stage, { clientX: 300, clientY: 200 });
      expect(useAppStore.getState().zenMode).toBe(false);
    } finally {
      useAppStore.getState().setZenMode(false);
      window.matchMedia = origMatchMedia;
    }
  });

  it('highlights search snippets, windows >200 sidebar hits, and hydrates/persists search prefs', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Search Deep Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [
        { index: 0, id: 'c0', href: 'OEBPS/c0.xhtml', media_type: 'application/xhtml+xml', byte_len: 3600, linear: true },
      ],
      toc: [{ title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/c0.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Chapter 1',
      href: 'OEBPS/c0.xhtml',
      html: '<p data-ov-block="0">Rust engine powers fast EPUB rendering.</p>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) => {
      if (key === 'epub_search_prefs') {
        return {
          caseSensitive: true,
          wholeWord: false,
          useRegex: false,
          scope: 'chapter',
          recentQueries: ['PreviousTerm'],
        };
      }
      return null;
    });
    const prefsSetSpy = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();

    const hits = Array.from({ length: 240 }, (_, i) => ({
      spine_index: 0,
      chapter_title: 'Chapter 1',
      block_index: 0,
      occurrence_in_block: i,
      char_offset: i,
      snippet: `...item ${i} Rust match...`,
      match_text: 'Rust',
      cfi: `epubcfi(/6/2!/4/2/1:${i})`,
    }));
    const searchSpy = vi.spyOn(engineClient, 'epubSearch').mockResolvedValue(
      epubSearchResult({
        hits,
        truncated: false,
        total_hits: hits.length,
        scanned_chapters: 1,
        cancelled: false,
      }),
    );

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 85 }} />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText(/Rust engine powers/)).toBeInTheDocument();

    // Open search bar -> hydrated prefs (caseSensitive: true, scope: chapter) & recent query datalist
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    await waitFor(() => {
      expect(frameScreen.getByTestId('epub-search-case').className).toContain('ov-btn-ghost-active');
      expect(frameScreen.getByTestId('epub-search-scope')).toHaveTextContent('Chapter');
    });
    const searchInput = frameScreen.getByTestId('epub-search-input');
    expect(searchInput).toHaveAttribute('list', 'epub-search-history');

    // Toggle wholeWord -> persists via prefsSet
    fireEvent.click(frameScreen.getByTestId('epub-search-whole-word'));
    expect(prefsSetSpy).toHaveBeenCalledWith(
      'epub_search_prefs',
      expect.objectContaining({
        caseSensitive: true,
        wholeWord: true,
        scope: 'chapter',
      }),
    );

    // Search -> records query in recentQueries, renders 200 windowed hits with highlighted match_text
    fireEvent.change(searchInput, { target: { value: 'Rust' } });
    await waitFor(() => {
      expect(searchSpy).toHaveBeenCalledWith(85, 'Rust', true, 200, expect.any(Number), true, 0, false, null, null);
      expect(prefsSetSpy).toHaveBeenCalledWith(
        'epub_search_prefs',
        expect.objectContaining({
          recentQueries: ['Rust', 'PreviousTerm'],
        }),
      );
    });

    fireEvent.click(frameScreen.getByTestId('epub-search-results-btn'));
    const list = frameScreen.getByTestId('epub-search-hit-list');
    expect(list.querySelectorAll('li')).toHaveLength(200);
    expect(list.querySelector('[data-testid="epub-snippet-match"]')?.textContent).toBe('Rust');

    fireEvent.click(frameScreen.getByTestId('epub-search-show-more-rendered'));
    expect(list.querySelectorAll('li')).toHaveLength(240);

    // Arrow-key navigation moves focus through the long result list.
    const firstHitBtn = list.querySelector<HTMLButtonElement>('[data-search-hit-index="0"]')!;
    firstHitBtn.focus();
    fireEvent.keyDown(firstHitBtn, { key: 'ArrowDown' });
    expect(document.activeElement?.getAttribute('data-search-hit-index')).toBe('1');
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement?.getAttribute('data-search-hit-index')).toBe('239');
  });

  it('exposes ARIA semantics, keyboard tab/selection menu loops, Shift+F10 shortcut, and modal focus trap', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Accessible Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 1,
      spine: [
        { index: 0, id: 'c0', href: 'OEBPS/c0.xhtml', media_type: 'application/xhtml+xml', byte_len: 1800, linear: true },
      ],
      toc: [{ title: 'Chapter 1', level: 1, spine_index: 0, fragment: null, href: 'OEBPS/c0.xhtml' }],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Chapter 1',
      href: 'OEBPS/c0.xhtml',
      html: '<p data-ov-block="0">Accessible paragraph text.</p>',
      prev_index: null,
      next_index: null,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'epubSearch').mockResolvedValue(epubSearchResult({
      hits: [],
      truncated: true,
      scanned_chapters: 1,
      cancelled: false,
    }));

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 86 }} />
      </I18nextProvider>,
    );

    const article = await frameScreen.findByTestId('epub-chapter-article');
    expect(await frameScreen.findByText('Accessible paragraph text.')).toBeInTheDocument();

    // 1. Search bar ARIA attributes
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const caseBtn = frameScreen.getByTestId('epub-search-case');
    expect(caseBtn).toHaveAttribute('aria-pressed', 'false');
    expect(caseBtn).toHaveAttribute('aria-label', 'Match case');
    const wholeBtn = frameScreen.getByTestId('epub-search-whole-word');
    expect(wholeBtn).toHaveAttribute('aria-pressed', 'false');
    const statusEl = frameScreen.getByTestId('epub-search-status');
    expect(statusEl).toHaveAttribute('role', 'status');
    expect(statusEl).toHaveAttribute('aria-live', 'polite');
    expect(frameScreen.getByTestId('epub-search-prev')).toHaveAttribute('aria-label', 'Previous match');
    expect(frameScreen.getByTestId('epub-search-next')).toHaveAttribute('aria-label', 'Next match');
    const searchInput = frameScreen.getByTestId('epub-search-input');
    await waitFor(() => expect(document.activeElement).toBe(searchInput));
    fireEvent.keyDown(searchInput, { key: 'Escape' });

    // 2. Typography popover dialog & segmented aria-pressed
    const typoBtn = frameScreen.getByTestId('epub-typography-btn');
    expect(typoBtn).toHaveAttribute('aria-haspopup', 'dialog');
    expect(typoBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(typoBtn);
    expect(typoBtn).toHaveAttribute('aria-expanded', 'true');
    const popover = frameScreen.getByTestId('epub-typography-popover');
    expect(popover).toHaveAttribute('role', 'dialog');
    expect(frameScreen.getByTestId('epub-writing-horizontal')).toHaveAttribute('aria-pressed', 'true');
    expect(frameScreen.getByTestId('epub-writing-vertical')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(typoBtn);

    // 3. Sidebar tablist keyboard ArrowRight navigation
    fireEvent.click(frameScreen.getByTestId('epub-toc-toggle-btn'));
    const tocTab = frameScreen.getByTestId('epub-sidebar-tab-toc');
    const bmTab = frameScreen.getByTestId('epub-sidebar-tab-bookmarks');
    expect(tocTab).toHaveAttribute('role', 'tab');
    expect(tocTab).toHaveAttribute('aria-selected', 'true');
    expect(frameScreen.getByRole('tabpanel')).toBeInTheDocument();
    tocTab.focus();
    fireEvent.keyDown(tocTab, { key: 'ArrowRight' });
    expect(bmTab).toHaveAttribute('aria-selected', 'true');
    expect(frameScreen.getByTestId('epub-bookmarks-panel')).toHaveAttribute('role', 'tabpanel');

    // 4. Selection menu via Shift+F10 + keyboard navigation loop
    const textNode = article.querySelector('p')!.firstChild!;
    const frameDoc = article.ownerDocument;
    const range = frameDoc.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 10);
    const sel = frameDoc.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    fireEvent.keyDown(article, { key: 'F10', shiftKey: true });

    const selMenu = await frameScreen.findByTestId('epub-selection-menu');
    const menuItems = within(selMenu).getAllByRole('menuitem');
    expect(document.activeElement).toBe(menuItems[0]);
    fireEvent.keyDown(selMenu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(menuItems[1]);
    fireEvent.keyDown(selMenu, { key: 'End' });
    expect(document.activeElement).toBe(menuItems[menuItems.length - 1]);
    fireEvent.keyDown(selMenu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(menuItems[0]);
    fireEvent.keyDown(selMenu, { key: 'Escape' });

    // 5. Properties modal focus trap and restore
    const restoreAnchorBtn = frameScreen.getByTestId('epub-toc-toggle-btn');
    restoreAnchorBtn.focus();
    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    const propsModal = await frameScreen.findByTestId('epub-properties-modal');
    const closePropsBtn = within(propsModal).getByRole('button', { name: 'Close' });
    expect(document.activeElement).toBe(closePropsBtn);
    fireEvent.keyDown(closePropsBtn, { key: 'Tab' });
    expect(document.activeElement).toBe(closePropsBtn);
    fireEvent.click(closePropsBtn);
    expect(document.activeElement).toBe(restoreAnchorBtn);
  });

  it('hydrates and saves global typography defaults, resets typography, persists FXL zoom/spread, matches Split Pane settings, and scales footnotes', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'Slice J Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      spine_count: 2,
      spine: [
        { index: 0, id: 'c0', href: 'OEBPS/c0.xhtml', media_type: 'application/xhtml+xml', byte_len: 1800, linear: true },
        { index: 1, id: 'c1', href: 'OEBPS/c1.xhtml', media_type: 'application/xhtml+xml', byte_len: 1800, linear: true },
      ],
      toc: [],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue(epubChapter({
      spine_index: 0,
      title: 'Chapter 1',
      href: 'OEBPS/c0.xhtml',
      html: '<p data-ov-block="0">Body with <a id="fnref" epub:type="noteref" href="#fn1">1</a></p><aside id="fn1" epub:type="footnote"><p>Scaled note text</p></aside>',
      prev_index: null,
      next_index: 1,
    }));
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    const saveSpy = vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) => {
      if (key === 'epub_typography_defaults') {
        return {
          spineIndex: 0,
          blockIndex: 0,
          layout: 'single',
          writingMode: 'horizontal',
          fontSize: 22,
          lineHeight: 2.05,
          marginLevel: 2,
          fontFamily: 'sans',
          hyphens: true,
          measureWidth: 'wide',
          showRuby: false,
          tocOpen: false,
          pageIndex: 0,
        };
      }
      return null;
    });
    const prefsSetSpy = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();

    const first = render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 87 }} />
      </I18nextProvider>,
    );

    const article = await frameScreen.findByTestId('epub-chapter-article');
    // Global defaults hydrated (fontSize: 22, hyphens: true, measure: wide, showRuby: false)
    await waitFor(() => {
      expect(article.style.fontSize).toBe('22px');
      expect(article).toHaveAttribute('data-ov-hyphens', 'auto');
      expect(article).toHaveAttribute('data-ov-measure', 'wide');
      expect(article).toHaveAttribute('data-ov-ruby', 'hidden');
    });

    // Footnote pop-up scales with readerFontSize (~22 * 0.82 = 18px) instead of hardcoded 13px
    fireEvent.click(frameScreen.getByText('1'));
    const pop = await frameScreen.findByTestId('epub-footnote-popover');
    const noteBody = querySelectorWithFrames(pop, '[data-ov-reflow]') as HTMLElement;
    expect(noteBody.style.fontSize).toBe('18px');

    // Open Split View -> inherits hyphens, measureWidth, and showRuby
    fireEvent.click(frameScreen.getByTestId('epub-more-tools-btn'));
    fireEvent.click(frameScreen.getByTestId('epub-split-toggle-btn'));
    const splitArticle = await frameScreen.findByTestId('epub-split-article');
    expect(splitArticle).toHaveAttribute('data-ov-hyphens', 'auto');
    expect(splitArticle).toHaveAttribute('data-ov-measure', 'wide');
    expect(splitArticle).toHaveAttribute('data-ov-ruby', 'hidden');

    // Save as Default & Reset All
    fireEvent.click(frameScreen.getByTestId('epub-typography-btn'));
    fireEvent.click(frameScreen.getByTestId('epub-save-defaults-btn'));
    expect(prefsSetSpy).toHaveBeenCalledWith(
      'epub_typography_defaults',
      expect.objectContaining({
        fontSize: 22,
        hyphens: true,
        measureWidth: 'wide',
        showRuby: false,
      }),
    );

    fireEvent.click(frameScreen.getByTestId('epub-reset-typography-btn'));
    await waitFor(() => {
      const resetArticle = frameScreen.getByTestId('epub-chapter-article');
      expect(resetArticle.style.fontSize).toBe('17px');
      expect(resetArticle).toHaveAttribute('data-ov-hyphens', 'manual');
      expect(resetArticle).toHaveAttribute('data-ov-measure', 'normal');
      expect(resetArticle).not.toHaveAttribute('data-ov-ruby');
    });
    first.unmount();

    // FXL zoom & spread persist in viewState
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(epubBook({
      title: 'FXL Persist Book',
      author: 'QA',
      language: 'en',
      page_progression: 'ltr',
      rendition_layout: 'pre-paginated',
      rendition_spread: 'auto',
      spine_count: 2,
      spine: [
        { index: 0, id: 'f0', href: 'OEBPS/f0.xhtml', media_type: 'application/xhtml+xml' },
        { index: 1, id: 'f1', href: 'OEBPS/f1.xhtml', media_type: 'application/xhtml+xml' },
      ],
      toc: [],
    }));
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, idx) =>
      epubChapter({
        spine_index: idx,
        title: `Page ${idx + 1}`,
        href: `OEBPS/f${idx}.xhtml`,
        html: `<p data-ov-block="0">FXL ${idx + 1}</p>`,
        is_fixed_layout: true,
        fixed_viewport: [800, 1200],
        prev_index: idx > 0 ? idx - 1 : null,
        next_index: idx === 0 ? 1 : null,
      }),
    );
    saveSpy.mockClear();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 88 }} />
      </I18nextProvider>,
    );
    expect(await frameScreen.findByText('FXL 1')).toBeInTheDocument();
    fireEvent.click(frameScreen.getByTestId('epub-typography-btn'));
    fireEvent.click(frameScreen.getByTestId('epub-fxl-spread-btn'));
    fireEvent.keyDown(window, { key: '=', code: 'Equal', ctrlKey: true });

    await waitFor(() => {
      expect(saveSpy).toHaveBeenLastCalledWith(
        88,
        expect.anything(),
        expect.any(Number),
        expect.objectContaining({
          fxlZoom: 1.25,
          fxlSpreadEnabled: true,
        }),
        expect.objectContaining({ actionSeq: expect.any(Number) }),
      );
    });
  });

  it('shows clear localized DRM error message when book rejects with epub_drm_protected', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockRejectedValue({
      code: 'UNSUPPORTED_FORMAT',
      params: { reason: 'epub_drm_protected', algorithm: 'http://www.idpf.org/epub/lcp' },
      recoverable: true,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer tab={{ ...baseEpubTab, doc_id: 89 }} />
      </I18nextProvider>,
    );

    const errBanner = await frameScreen.findByTestId('epub-load-error');
    expect(errBanner).toHaveTextContent(
      'This e-book is protected by DRM. OmniView currently supports DRM-free EPUB files only.',
    );
  });

  it('R1-D: supports Ctrl+D quick bookmark and promotes prev/next chapter buttons on layer 1 in paginated mode', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue({
      title: 'R1-D Book',
      author: 'Ada',
      publisher: '',
      language: 'en',
      description: '',
      unique_identifier: 'id-r1d',
      cover_href: null,
      pub_date: '',
      rights: '',
      subjects: [],
      epub_version: '3.0',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      rendition_spread: 'auto',
      total_spine_bytes: 200,
      spine_count: 2,
      spine: [
        { index: 0, id: 'c0', href: 'c0.xhtml', media_type: 'application/xhtml+xml', linear: true, properties: '', byte_len: 100 },
        { index: 1, id: 'c1', href: 'c1.xhtml', media_type: 'application/xhtml+xml', linear: true, properties: '', byte_len: 100 },
      ],
      toc: [],
      landmarks: [],
      page_list: [],
      writing_mode_hint: 'horizontal-tb',
      direction_hint: 'ltr',
    });
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_docId, spineIndex) => ({
      spine_index: spineIndex,
      title: spineIndex === 0 ? 'Chapter One' : 'Chapter Two',
      href: `c${spineIndex}.xhtml`,
      linear: true,
      html: `<p data-ov-block="0">${spineIndex === 0 ? 'First chapter body.' : 'Second chapter body.'}</p>`,
      css: '',
      is_fixed_layout: false,
      fixed_viewport: null,
      root: { html: {}, body: {} },
      prev_index: spineIndex > 0 ? spineIndex - 1 : null,
      next_index: spineIndex < 1 ? spineIndex + 1 : null,
    }));
    const write = mockBookmarkClient();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer
          tab={{
            ...baseEpubTab,
            doc_id: 90,
            view_state: { layout: 'single', spineIndex: 0, blockIndex: 0 },
          }}
        />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('First chapter body.')).toBeInTheDocument();

    // In paginated mode, prev/next chapter buttons are directly on layer 1 (outside More menu)
    const bar = frameScreen.getByTestId('viewer-document-bar');
    expect(within(bar).getByTestId('epub-prev-chapter-btn')).toBeDisabled();
    const nextChBtn = within(bar).getByTestId('epub-next-chapter-btn');
    expect(nextChBtn).not.toBeDisabled();

    // Ctrl+D saves a bookmark at the current EPUB position
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true });
    await waitFor(() => {
      expect(write).toHaveBeenCalledWith(expect.objectContaining({docId:90,
        intent:{kind:'add', title:'Chapter One', anchor:expect.objectContaining({kind:'epub_cfi', spine_index:0})}}));
    });

    // Clicking promoted next-chapter loads Chapter Two directly
    fireEvent.click(nextChBtn);
    expect(await frameScreen.findByText('Second chapter body.')).toBeInTheDocument();
  });

  function bookmarkFixture() {
    const titles = ['Main chapter', 'Comparison chapter'];
    const book = epubBook({ title:'Two chapters', author:'QA', language:'en', page_progression:'ltr', spine_count:2,
      spine:titles.map((_,index) => ({index,id:`ch${index}`,href:`${index}.xhtml`,media_type:'application/xhtml+xml'})),
      toc:titles.map((title,spine_index) => ({title,spine_index,level:1,fragment:null,href:`${spine_index}.xhtml`})) });
    const chapter = (index: number) => epubChapter({spine_index:index,title:titles[index],href:book.spine[index].href,
      html:`<span>Unmapped excerpt ${index}</span><p data-ov-block="0">Start ${index}</p><p data-ov-block="1">Destination ${index}</p>`,
      prev_index:index ? 0 : null, next_index:index ? null : 1});
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue(book);
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_, i) => chapter(i));
    return {book, chapter};
  }

  it('BM-D reports a bookmark jump failure independently of saving', async () => {
    bookmarkFixture();
    const write = mockBookmarkClient([{id:'jump',title:'Saved destination', preview:null, stale:false, needs_review:false, created_at:1,
      anchor:{kind:'epub_cfi', spine_index:1,cfi:'epubcfi(/6/4!/4/2)'}}]);
    vi.spyOn(engineClient, 'epubResolveCfi').mockRejectedValue(new Error('read failed'));
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(<I18nextProvider i18n={i18n}><EpubViewer tab={baseEpubTab}/></I18nextProvider>);
    await frameScreen.findByText('Start 0');
    fireEvent.click(frameScreen.getByTestId('epub-toc-toggle-btn'));
    fireEvent.click(frameScreen.getByTestId('epub-sidebar-tab-bookmarks'));
    fireEvent.click(await frameScreen.findByText('Saved destination'));
    const toast = await frameScreen.findByTestId('epub-bookmark-toast');
    expect(toast).toHaveTextContent('Could not jump to this bookmark');
    expect(toast).not.toHaveTextContent('Failed to save bookmark');
    expect(write).not.toHaveBeenCalled();
    expect(frameScreen.getByText('Start 0')).toBeVisible();
  });

  it('BM-D copies an unlocated comparison excerpt without inventing a main-pane CFI', async () => {
    bookmarkFixture(); mockBookmarkClient();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {value:{writeText}, configurable:true});
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(<I18nextProvider i18n={i18n}><EpubViewer tab={{...baseEpubTab,view_state:{splitSpineIndex:1}}}/></I18nextProvider>);
    const span = await frameScreen.findByText('Unmapped excerpt 1');
    const range = span.ownerDocument.createRange(); range.selectNodeContents(span);
    const selection = span.ownerDocument.getSelection()!;
    selection.removeAllRanges(); selection.addRange(range);
    fireEvent.contextMenu(span, {clientX:30, clientY:32});
    expect(await frameScreen.findByTestId('epub-ctx-bookmark')).toBeDisabled();
    fireEvent.click(frameScreen.getByTestId('epub-ctx-copy-citation'));
    expect(writeText).toHaveBeenCalledWith('“Unmapped excerpt 1” — Two chapters (Comparison chapter)');
  });

  it('BM-D keeps an uncached split chapter at the target after every load settles', async () => {
    const {book, chapter} = bookmarkFixture();
    const surface = createRef<SplitBookmarkSurface>();
    let release!: () => void;
    const late = new Promise<void>(r => { release = r; });
    let destinationReads = 0;
    // Uncacheable chapters return a fresh object on every read. Hold any redundant
    // request until the reader has visibly reached the requested block.
    const read = async (i: number) => { if (i === 1 && ++destinationReads > 1) await late; return chapter(i); };
    function Host() {
      const [index, setIndex] = useState(0);
      return <EpubSplitPane docId={20} book={book} splitSpineIndex={index} splitFragment={null} mainSpineIndex={0}
        bookmarkRef={surface} theme="light" styleMode="publisher" fontSize={16} lineHeight={1.6} fontFamily="serif"
        textAlign="auto" paragraphSpacing="normal" fontWeight="normal" loadChapterForSplit={read}
        onChangeSplitLocation={setIndex} onSyncFromMain={vi.fn()} onJumpMainToSplit={vi.fn()} onClose={vi.fn()}/>;
    }
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(<I18nextProvider i18n={i18n}><Host/></I18nextProvider>);
    await frameScreen.findByText('Start 0');
    const stage = frameScreen.getByTestId('epub-split-stage');
    const proto = Object.getPrototypeOf(stage.ownerDocument.createElement('p')).constructor.prototype;
    vi.spyOn(proto, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, this.dataset.ovBlock === '1' ? 540 - stage.scrollTop : 0, 100, 20);
    });
    let result!: Promise<boolean>;
    await act(async () => { result = surface.current!.reveal(epubLoc({spine_index:1, block_index:1}), () => true); });
    expect(await result).toBe(true);
    expect(stage.scrollTop).toBe(540);
    await act(async () => { release(); await late; });
    expect(stage.scrollTop).toBe(540);
    expect(destinationReads).toBe(1);
  });

  it('W1: deduplicates repeated Ctrl+D bookmarks and surfaces save failures cleanly', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue({
      title: 'W1 Book',
      author: 'Ada',
      publisher: '',
      language: 'en',
      description: '',
      unique_identifier: 'id-w1',
      cover_href: null,
      pub_date: '',
      rights: '',
      subjects: [],
      epub_version: '3.0',
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      rendition_spread: 'auto',
      total_spine_bytes: 120,
      spine_count: 1,
      spine: [
        { index: 0, id: 'c0', href: 'c0.xhtml', media_type: 'application/xhtml+xml', linear: true, properties: '', byte_len: 120 },
      ],
      toc: [],
      landmarks: [],
      page_list: [],
      writing_mode_hint: 'horizontal-tb',
      direction_hint: 'ltr',
    });
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue({
      spine_index: 0,
      title: 'Only Chapter',
      href: 'c0.xhtml',
      linear: true,
      html: '<p data-ov-block="0">Body text for bookmark dedupe.</p>',
      css: '',
      is_fixed_layout: false,
      fixed_viewport: null,
      root: { html: {}, body: {} },
      prev_index: null,
      next_index: null,
    });
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    const write = mockBookmarkClient().mockRejectedValueOnce(new Error('disk full'));

    render(
      <I18nextProvider i18n={i18n}>
        <EpubViewer
          tab={{
            ...baseEpubTab,
            doc_id: 91,
            view_state: { layout: 'single', spineIndex: 0, blockIndex: 0 },
          }}
        />
      </I18nextProvider>,
    );

    expect(await frameScreen.findByText('Body text for bookmark dedupe.')).toBeInTheDocument();

    // First Ctrl+D fails -> shows failure toast, does not throw unhandled rejection
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true });
    expect(await frameScreen.findByTestId('epub-bookmark-toast')).toHaveTextContent(
      'Failed to save bookmark',
    );
    expect(write).toHaveBeenCalledTimes(1);

    // Retry Ctrl+D succeeds -> shows saved toast
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true });
    await waitFor(() => {
      expect(write).toHaveBeenCalledTimes(2);
      expect(frameScreen.getByTestId('epub-bookmark-toast')).toHaveTextContent('Bookmark saved');
    });

    // The atomic add is repeated, but the bookmark is neither deleted nor duplicated.
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true });
    await waitFor(() => {
      expect(frameScreen.getByTestId('epub-bookmark-toast')).toHaveTextContent(
        'Bookmark already exists here',
      );
    });
    expect(write).toHaveBeenCalledTimes(3);
    expect(await engineClient.docListBookmarks(91)).toHaveLength(1);
  });
});
