import type {
  EpubBookInfo,
  EpubChapterContent,
  EpubMediaOverlayTimeline,
  EpubResolvedLocation,
  EpubSearchResponse,
} from '../types/epub';
import { buildEpubChapterPartUrl, type EpubChapterPart } from './assets';
import { notifyBlockedSourceFromResponse } from './externalChangeRegistry';
import { invokeDocumentAction } from './contractClient';

/** A chapter part could not be read from the `omniview-epub` protocol. */
export class EpubChapterPartUnavailableError extends Error {
  constructor(
    readonly part: EpubChapterPart,
    readonly status: number,
  ) {
    super(`epub chapter ${part} unavailable (${status})`);
    this.name = 'EpubChapterPartUnavailableError';
  }
}

async function fetchChapterPart(
  docId: number,
  href: string,
  part: EpubChapterPart,
  signal?: AbortSignal,
): Promise<string> {
  const resp = await fetch(buildEpubChapterPartUrl(docId, href, part), { cache: 'no-store', signal });
  if (!resp.ok) {
    notifyBlockedSourceFromResponse(docId, resp, signal);
    throw new EpubChapterPartUnavailableError(part, resp.status);
  }
  return resp.text();
}

/**
 * Spine hrefs per open document, recorded from `epubGetBookInfo`, so a chapter's protocol
 * requests can start together with its metadata request. Document ids are never reused within
 * a run; a missing entry only costs one sequential round trip.
 */
const spineHrefsByDoc = new Map<number, string[]>();

export function clearEpubSpineCache(docId?: number): void {
  if (docId === undefined) {
    spineHrefsByDoc.clear();
  } else {
    spineHrefsByDoc.delete(docId);
  }
}

export const epubClient = {
  async epubGetBookInfo(docId: number): Promise<EpubBookInfo> {
    const info = await invokeDocumentAction(docId, 'epub.get_book_info', null);
    spineHrefsByDoc.set(
      docId,
      info.spine.map((item) => item.href),
    );
    return info;
  },

  /**
   * One chapter: metadata over IPC, body HTML and publisher CSS as raw bytes from the protocol
   * (ADR-006). The result keeps the shape viewers use.
   */
  async epubReadChapter(
    docId: number,
    spineIndex: number,
    requestId = 0,
    signal?: AbortSignal,
  ): Promise<EpubChapterContent> {
    const metaPromise = invokeDocumentAction(
      docId,
      'epub.read_chapter',
      {
        spine_index: spineIndex,
      },
      requestId,
    );
    const partsFor = (path: string) =>
      Promise.all([fetchChapterPart(docId, path, 'body', signal), fetchChapterPart(docId, path, 'css', signal)]);
    const knownHref = spineHrefsByDoc.get(docId)?.[spineIndex];
    if (knownHref) {
      const [meta, [html, css]] = await Promise.all([metaPromise, partsFor(knownHref)]);
      return { ...meta, html, css };
    }
    const meta = await metaPromise;
    const [html, css] = await partsFor(meta.href);
    return { ...meta, html, css };
  },

  /** SMIL narration timeline (EPUB-05); fetched lazily on first play. */
  async epubGetMediaOverlay(docId: number): Promise<EpubMediaOverlayTimeline> {
    return invokeDocumentAction(docId, 'epub.get_media_overlay', null);
  },

  async epubResolveCfi(docId: number, cfi: string): Promise<EpubResolvedLocation> {
    return invokeDocumentAction(docId, 'epub.resolve_cfi', { cfi });
  },

  async epubSearch(
    docId: number,
    query: string,
    caseSensitive = false,
    maxHits = 200,
    requestId = 0,
    wholeWord = false,
    spineIndex: number | null = null,
    useRegex = false,
    spineStart: number | null = null,
    spineEnd: number | null = null,
  ): Promise<EpubSearchResponse> {
    return invokeDocumentAction(
      docId,
      'epub.search',
      {
        query,
        case_sensitive: caseSensitive,
        whole_word: wholeWord,
        use_regex: useRegex,
        max_hits: maxHits,
        spine_index: spineIndex,
        spine_start: spineStart,
        spine_end: spineEnd,
      },
      requestId,
    );
  },
};
