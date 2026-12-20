import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EpubContinuousStage } from '../components/epub/EpubContinuousStage';
import {
  computeMountedChapterWindow,
  estimateChapterPlaceholderHeight,
} from '../components/epub/epubContinuousWindow';
import { parsePersistedEpubState } from '../components/epub/epubPagination';
import { engineClient } from '../services/engineClient';
import type { EpubBookInfo, EpubChapterContent } from '../types/engine';
import type { EpubViewState } from '../components/epub/useEpubViewState';

const VIEW = {
  fontSize: 16,
  lineHeight: 1.6,
  padPx: 24,
  fontFamily: 'publisher',
  measureWidth: 'normal',
  styleMode: 'publisher',
  textAlign: 'auto',
  hyphens: false,
  paragraphSpacing: 'normal',
  fontWeight: 'normal',
  footnoteDisplay: 'popup',
  showRuby: true,
  textDirection: 'ltr',
} as unknown as EpubViewState;

function makeBook(count: number, linear: boolean[] = []): EpubBookInfo {
  return {
    title: 'Book',
    author: '',
    language: 'en',
    publisher: '',
    description: '',
    unique_identifier: 'book-x',
    cover_href: null,
    page_progression: 'ltr',
    rendition_layout: 'reflowable',
    rendition_spread: 'auto',
    total_spine_bytes: count * 100,
    spine_count: count,
    spine: Array.from({ length: count }, (_, i) => ({
      index: i,
      id: `ch${i}`,
      href: `ch${i}.xhtml`,
      media_type: 'application/xhtml+xml',
      linear: linear[i] ?? true,
      properties: '',
      byte_len: 100,
    })),
    toc: [],
    landmarks: [],
    page_list: [],
    epub_version: '3.0',
    pub_date: '',
    rights: '',
    subjects: [],
    writing_mode_hint: null,
    direction_hint: null,
  } as EpubBookInfo;
}

function chapter(idx: number): EpubChapterContent {
  return {
    spine_index: idx,
    href: `ch${idx}.xhtml`,
    title: `Chapter ${idx + 1}`,
    html: `<p data-ov-block="0">Chapter ${idx + 1} body</p>`,
    css: '.x { color: red; }',
    is_fixed_layout: false,
    linear: true,
    fixed_viewport: null,
    root: { html: {}, body: {} },
    prev_index: idx > 0 ? idx - 1 : null,
    next_index: idx < 9 ? idx + 1 : null,
  } as EpubChapterContent;
}

/** Slot i occupies [i*1000, (i+1)*1000) in stage coordinates. */
function mockGeometry() {
  const original = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function rect() {
    const testId = this.getAttribute?.('data-testid') ?? '';
    const slot = /^epub-continuous-slot-(\d+)$/.exec(testId);
    const stage = document.querySelector('[data-testid="epub-continuous-stage"]');
    const scrollTop = stage ? (stage as HTMLElement).scrollTop : 0;
    if (slot) {
      const top = Number(slot[1]) * 1000 - scrollTop;
      return { top, bottom: top + 1000, left: 0, right: 800, width: 800, height: 1000, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    }
    if (testId === 'epub-continuous-stage') {
      return { top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    }
    return original.call(this);
  };
  return () => {
    HTMLElement.prototype.getBoundingClientRect = original;
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('EPUB-04 continuous chapters', () => {
  it('window follows the linear sequence and placeholder includes slot chrome', () => {
    expect(computeMountedChapterWindow([0, 2, 3, 5], 3)).toEqual([2, 3, 5]);
    expect(computeMountedChapterWindow([0, 2, 3, 5], 0)).toEqual([0, 2]);
    expect(computeMountedChapterWindow(6, 2)).toEqual([1, 2, 3]);
    expect(estimateChapterPlaceholderHeight(100)).toBe(320);
    expect(estimateChapterPlaceholderHeight(100_000)).toBe(6000);
    expect(estimateChapterPlaceholderHeight(undefined)).toBe(640);
  });

  it('persisted continuous flag round-trips and rejects non-booleans', () => {
    expect(parsePersistedEpubState({ continuousChapters: true })?.continuousChapters).toBe(true);
    expect(parsePersistedEpubState({ continuousChapters: 'yes' })?.continuousChapters).toBeUndefined();
    expect(parsePersistedEpubState({})?.continuousChapters).toBeUndefined();
  });

  it('locate positions the stage on the target chapter instead of the book top', async () => {
    const restore = mockGeometry();
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_d, idx) => chapter(idx));
    try {
      render(
        <EpubContinuousStage
          docId={11}
          book={makeBook(10)}
          activeSpineIndex={4}
          view={VIEW}
          locate={{ seq: 1, spineIndex: 4, ratio: 0, blockIndex: 0, fragment: null }}
          onActiveChapterChange={() => {}}
        />,
      );
      const stage = screen.getByTestId('epub-continuous-stage') as HTMLElement;
      Object.defineProperty(stage, 'clientHeight', { value: 400, configurable: true });
      await waitFor(() => expect(stage.scrollTop).toBe(4000));
      expect(screen.getByTestId('epub-continuous-slot-0').style.minHeight).toBe('337px');
    } finally {
      restore();
    }
  });

  it('scrollbar jump lands in one step, reports position, and dedupes chapter notice', async () => {
    const restore = mockGeometry();
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_d, idx) => chapter(idx));
    const onActive = vi.fn();
    const onPosition = vi.fn();
    try {
      const stageAt = (index: number) => (
        <EpubContinuousStage
          docId={12}
          book={makeBook(10)}
          activeSpineIndex={index}
          view={VIEW}
          locate={{ seq: 1, spineIndex: 0, ratio: 0, blockIndex: 0, fragment: null }}
          onActiveChapterChange={onActive}
          onReadingPosition={onPosition}
        />
      );
      const { rerender } = render(stageAt(0));
      const stage = screen.getByTestId('epub-continuous-stage') as HTMLElement;
      Object.defineProperty(stage, 'clientHeight', { value: 400, configurable: true });
      await screen.findByTestId('epub-continuous-frame-1');
      stage.scrollTop = 5500;
      fireEvent.scroll(stage);
      expect(onActive).toHaveBeenCalledTimes(1);
      expect(onActive).toHaveBeenCalledWith(5);
      expect(onPosition).toHaveBeenCalledWith(
        expect.objectContaining({ spineIndex: 5, intraRatio: expect.closeTo(0.6, 5) }),
      );
      fireEvent.scroll(stage);
      expect(onActive).toHaveBeenCalledTimes(1);
      // Evicting the original target must not replay the consumed locate request.
      rerender(stageAt(5));
      await screen.findByTestId('epub-continuous-frame-5');
      expect(stage.scrollTop).toBe(5500);
    } finally {
      restore();
    }
  });

  it('failed chapter shows retry and recovers; publisher css is applied per chapter', async () => {
    let attempts = 0;
    vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(async (_d, idx) => {
      if (idx === 1 && attempts++ === 0) throw new Error('boom');
      return chapter(idx);
    });
    render(
      <EpubContinuousStage
        docId={13}
        book={makeBook(4)}
        activeSpineIndex={1}
        view={VIEW}
        onActiveChapterChange={() => {}}
      />,
    );
    const retry = await screen.findByTestId('epub-continuous-retry-1');
    fireEvent.click(retry);
    await screen.findByTestId('epub-continuous-frame-1');
    await waitFor(() => {
      const frame = screen.getByTestId('epub-continuous-frame-1') as HTMLIFrameElement;
      const article = frame.contentDocument?.querySelector('[data-testid="epub-continuous-article-1"]');
      expect(article?.className).toContain('ov-epub-content');
      expect(frame.contentDocument?.querySelector('[data-testid="epub-continuous-publisher-style-1"]')).toBeTruthy();
    });
  });
});
