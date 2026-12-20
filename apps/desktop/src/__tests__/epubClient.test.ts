import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildEpubChapterPartUrl } from '../services/assets';
import { docClient } from '../services/docClient';
import { EpubChapterPartUnavailableError, epubClient } from '../services/epubClient';
import type { EpubBookInfo, EpubChapterMeta } from '../types/epub';

const meta = (href: string): EpubChapterMeta => ({
  spine_index: 1,
  title: 'Chapter',
  href,
  is_fixed_layout: false,
  linear: true,
  fixed_viewport: null,
  root: { html: { lang: 'ja' }, body: {} },
  prev_index: 0,
  next_index: null,
});

const bookWith = (hrefs: string[]): EpubBookInfo => ({
  title: 'Book',
  author: 'QA',
  language: 'ja',
  publisher: '',
  description: '',
  unique_identifier: '',
  cover_href: null,
  page_progression: 'ltr',
  rendition_layout: 'reflowable',
  rendition_spread: 'auto',
  total_spine_bytes: hrefs.length * 100,
  spine_count: hrefs.length,
  spine: hrefs.map((href, index) => ({
    index,
    id: `c${index}`,
    href,
    media_type: 'application/xhtml+xml',
    linear: true,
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
});

function textResponse(body: string, status = 200): Response {
  return new Response(body, { status });
}

const originalUserAgent = navigator.userAgent;

describe('epubClient chapter transport (ADR-006)', () => {
  beforeEach(() => {
    // Pin the Windows WebView2 origin form (QA-05): on macOS/Linux the same
    // URLs use the omniview-epub:// scheme instead of *.localhost.
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      configurable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'userAgent', {
      value: originalUserAgent,
      configurable: true,
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('percent-encodes chapter paths and asks for the body or CSS part', () => {
    expect(buildEpubChapterPartUrl(7, 'OEBPS/text/章 1#x.xhtml', 'body')).toBe(
      'http://omniview-epub.localhost/7/OEBPS/text/%E7%AB%A0%201%23x.xhtml?ov=body',
    );
    expect(buildEpubChapterPartUrl(7, '/OEBPS/a.xhtml', 'css')).toBe(
      'http://omniview-epub.localhost/7/OEBPS/a.xhtml?ov=css',
    );
  });

  it('fetches body and CSS from the protocol in parallel with the metadata IPC', async () => {
    const invoke = vi.spyOn(docClient, 'docInvoke');
    invoke.mockResolvedValueOnce(bookWith(['OEBPS/c0.xhtml', 'OEBPS/text/章 1.xhtml']));
    await epubClient.epubGetBookInfo(41);

    let resolveMeta: (value: EpubChapterMeta) => void = () => {};
    invoke.mockReturnValueOnce(
      new Promise<EpubChapterMeta>((resolve) => {
        resolveMeta = resolve;
      }),
    );
    const fetchSpy = vi.fn(async (url: string) =>
      textResponse(url.endsWith('?ov=body') ? '<p data-ov-block="0">本文</p>' : 'p{}'),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const pending = epubClient.epubReadChapter(41, 1);
    await Promise.resolve();
    // Both parts are requested before the metadata answer arrives.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://omniview-epub.localhost/41/OEBPS/text/%E7%AB%A0%201.xhtml?ov=body',
      { cache: 'no-store' },
    );
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://omniview-epub.localhost/41/OEBPS/text/%E7%AB%A0%201.xhtml?ov=css',
      { cache: 'no-store' },
    );
    resolveMeta(meta('OEBPS/text/章 1.xhtml'));

    await expect(pending).resolves.toEqual({
      ...meta('OEBPS/text/章 1.xhtml'),
      html: '<p data-ov-block="0">本文</p>',
      css: 'p{}',
    });
    expect(invoke).toHaveBeenLastCalledWith(41, 'epub.read_chapter', { spine_index: 1 }, 0);
  });

  it('falls back to the href from the metadata when the spine is not known yet', async () => {
    vi.spyOn(docClient, 'docInvoke').mockResolvedValueOnce(meta('OEBPS/late.xhtml'));
    const fetchSpy = vi.fn(async () => textResponse('x'));
    vi.stubGlobal('fetch', fetchSpy);

    const chapter = await epubClient.epubReadChapter(42, 1);
    expect(chapter.href).toBe('OEBPS/late.xhtml');
    expect(fetchSpy).toHaveBeenCalledWith('http://omniview-epub.localhost/42/OEBPS/late.xhtml?ov=body', {
      cache: 'no-store',
    });
  });

  it('fails the whole chapter when a part is unavailable', async () => {
    vi.spyOn(docClient, 'docInvoke').mockResolvedValueOnce(meta('OEBPS/gone.xhtml'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (url.endsWith('?ov=css') ? textResponse('', 404) : textResponse('ok'))),
    );

    const error = await epubClient.epubReadChapter(43, 1).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EpubChapterPartUnavailableError);
    expect(error).toMatchObject({ part: 'css', status: 404 });
  });
});
