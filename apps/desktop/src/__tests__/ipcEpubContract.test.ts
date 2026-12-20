import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { docClient } from '../services/docClient';
import { EpubChapterPartUnavailableError, epubClient } from '../services/epubClient';
import { samples } from '../generated/fixtures';
import { startRustContractBridge, type RustContractBridge } from './support/rustContractBridge.mjs';

interface AssetBridgeResponse {
  mime: string;
  text: string;
  byteLen: number;
}

describe('Rust-owned EPUB IPC contracts (M6)', () => {
  let bridge: RustContractBridge;
  let fixtures: Record<string, string>;
  const requests: Array<{ command: string; args: unknown }> = [];

  beforeAll(async () => {
    bridge = await startRustContractBridge();
    fixtures = bridge.fixtures;
  }, 180_000);

  beforeEach(() => {
    requests.length = 0;
    mockIPC((command, args) => {
      requests.push({ command, args });
      return bridge.request(command, args);
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const raw = typeof input === 'string' ? input : input.toString();
        const url = new URL(raw);
        const parts = url.pathname.replace(/^\/+/, '').split('/');
        const docId = Number(parts[0]);
        const subPath = decodeURIComponent(parts.slice(1).join('/'));
        const query = url.search.replace(/^\?/, '');
        try {
          const res = (await bridge.request('contract.read_doc_asset', {
            docId,
            subPath,
            query: query || null,
            requestId: 0,
          })) as AssetBridgeResponse;
          return new Response(res.text, {
            status: 200,
            headers: { 'content-type': res.mime },
          });
        } catch {
          return new Response('Not Found', { status: 404 });
        }
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearMocks();
  });

  afterAll(async () => {
    await bridge?.close();
  });

  it('reads rich EPUB info, linear/non-linear chapters, root attrs, and protocol HTML/CSS', async () => {
    const doc = await docClient.docOpen(fixtures.epubRich);
    expect(doc.viewer_kind).toBe('epub');

    const info = await epubClient.epubGetBookInfo(doc.doc_id);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: { docId: doc.doc_id, action: 'epub.get_book_info', payload: null, requestId: 0 },
    });
    expect(info.title).toBe('Contract EPUB Book');
    expect(info.author).toBe('OmniView QA');
    expect(info.language).toBe('zh-CN');
    expect(info.publisher).toBe('OmniPress');
    expect(info.description).toBe('M6 Contract EPUB');
    expect(info.rendition_spread).toBe('both');
    expect(info.cover_href).toBe('OEBPS/cover.png');
    expect(info.writing_mode_hint).toBeNull();
    expect(info.direction_hint).toBe('ltr');
    expect(info.spine_count).toBe(3);
    expect(info.spine.map((s) => s.linear)).toEqual([true, false, true]);
    expect(info.toc).toHaveLength(2);
    expect(info.toc[0]).toMatchObject({ title: '第一章', fragment: 'sec1', spine_index: 0 });
    expect(info.landmarks).toHaveLength(1);
    expect(info.page_list).toHaveLength(1);

    // Raw epub.read_chapter IPC wire metadata omits html & css (ADR-006)
    const rawMeta = (await invoke('doc_invoke', {
      docId: doc.doc_id,
      action: 'epub.read_chapter',
      payload: { spine_index: 0 },
      requestId: 0,
    })) as Record<string, unknown>;
    expect(rawMeta).not.toHaveProperty('html');
    expect(rawMeta).not.toHaveProperty('css');
    expect(rawMeta.root).toEqual({
      html: { class: 'book-root', lang: 'zh-CN', dir: 'ltr' },
      body: { class: 'body-main' },
    });

    const ch0 = await epubClient.epubReadChapter(doc.doc_id, 0);
    expect(ch0.spine_index).toBe(0);
    expect(ch0.linear).toBe(true);
    expect(ch0.prev_index).toBeNull();
    expect(ch0.next_index).toBe(2); // skips non-linear spine_index 1
    expect(ch0.html).toContain('Hello needle and 中文🙂 world!');
    expect(ch0.html).toContain('omniview-epub://res/OEBPS/cover.png');
    expect(ch0.css).toContain('text-indent: 1em');

    const nonLinear = await epubClient.epubReadChapter(doc.doc_id, 1);
    expect(nonLinear.linear).toBe(false);
    expect(nonLinear.prev_index).toBe(0);
    expect(nonLinear.next_index).toBe(2);
    expect(nonLinear.html).toContain('Hidden footnote popup');

    await expect(epubClient.epubReadChapter(doc.doc_id, 99)).rejects.toMatchObject({
      code: 'INVALID_RESOURCE_URI',
    });

    // Protocol failure turns into EpubChapterPartUnavailableError
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('?ov=css') ? new Response('missing', { status: 404 }) : new Response('ok', { status: 200 }),
      ),
    );
    await expect(epubClient.epubReadChapter(doc.doc_id, 0)).rejects.toBeInstanceOf(
      EpubChapterPartUnavailableError,
    );

    // Direct asset protocol queries: resource passes, invalid ov part & CSS-as-chapter fail
    const imgAsset = (await bridge.request('contract.read_doc_asset', {
      docId: doc.doc_id,
      subPath: 'OEBPS/cover.png',
      query: null,
      requestId: 0,
    })) as AssetBridgeResponse;
    expect(imgAsset.mime).toBe('image/png');
    expect(imgAsset.byteLen).toBeGreaterThan(0);

    await expect(
      bridge.request('contract.read_doc_asset', {
        docId: doc.doc_id,
        subPath: 'OEBPS/ch0.xhtml',
        query: 'ov=script',
        requestId: 0,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_RESOURCE_URI' });

    await docClient.docClose(doc.doc_id);
  });

  it('loads fixed-layout RTL EPUB with viewport tuple', async () => {
    const doc = await docClient.docOpen(fixtures.epubFixedLayout);
    const info = await epubClient.epubGetBookInfo(doc.doc_id);
    expect(info.rendition_layout).toBe('pre-paginated');
    expect(info.page_progression).toBe('rtl');
    expect(info.direction_hint).toBeNull();

    const page0 = await epubClient.epubReadChapter(doc.doc_id, 0);
    expect(page0.is_fixed_layout).toBe(true);
    expect(page0.fixed_viewport).toEqual([1200, 1600]);
    expect(page0.html).toContain('Fixed page');
    await docClient.docClose(doc.doc_id);
  });

  it('searches across chapters, handles regex/scope/cancellation, and resolves returned CFIs', async () => {
    const doc = await docClient.docOpen(fixtures.epubRich);

    const allHits = await epubClient.epubSearch(doc.doc_id, 'needle');
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: {
        docId: doc.doc_id,
        action: 'epub.search',
        payload: {
          query: 'needle',
          case_sensitive: false,
          whole_word: false,
          use_regex: false,
          max_hits: 200,
          spine_index: null,
          spine_start: null,
          spine_end: null,
        },
        requestId: 0,
      },
    });
    expect(allHits.regex_invalid).toBe(false);
    expect(allHits.cancelled).toBe(false);
    expect(allHits.hits).toHaveLength(2);
    expect(allHits.hits.map((h) => h.spine_index)).toEqual([0, 2]);

    const cjkHits = await epubClient.epubSearch(doc.doc_id, '中文');
    expect(cjkHits.hits).toHaveLength(1);
    const hit = cjkHits.hits[0];
    const resolved = await epubClient.epubResolveCfi(doc.doc_id, hit.cfi);
    expect(resolved.spine_index).toBe(hit.spine_index);
    expect(resolved.block_index).toBe(hit.block_index);
    expect(resolved.char_offset).toBe(hit.char_offset);
    expect(hit.cfi).toMatch(/\[[^\]]+\]!/);
    // Unified landing: block + char offset are authoritative, fragment stays null
    // so the shell never re-lands on the id element.
    expect(resolved.fragment).toBeNull();
    expect(resolved.stale).toBe(false);
    expect(resolved.migrated_cfi).toBeNull();

    const staleResolved = await epubClient.epubResolveCfi(doc.doc_id, 'epubcfi(/6/99!/4/2)');
    expect(staleResolved.stale).toBe(true);

    const scoped = await epubClient.epubSearch(doc.doc_id, 'AlphaWord', true, 50, 0, true, 0, false);
    expect(scoped.scanned_chapters).toBe(1);
    expect(scoped.hits).toHaveLength(0);

    const whole = await epubClient.epubSearch(doc.doc_id, 'Alpha', false, 50, 0, true, 2, false);
    expect(whole.hits).toHaveLength(0);

    const badRegex = await epubClient.epubSearch(doc.doc_id, '[unclosed', false, 50, 0, false, null, true);
    expect(badRegex.regex_invalid).toBe(true);
    expect(badRegex.hits).toEqual([]);

    await docClient.requestCancel(55);
    const cancelled = await epubClient.epubSearch(doc.doc_id, 'needle', false, 50, 55);
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.hits).toEqual([]);

    await docClient.docClose(doc.doc_id);
  });

  it('rejects malformed payloads and validates Rust EPUB fixture samples', async () => {
    const doc = await docClient.docOpen(fixtures.epubRich);

    await expect(
      invoke('doc_invoke', {
        docId: doc.doc_id,
        action: 'epub.read_chapter',
        payload: {},
        requestId: 0,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    await expect(
      invoke('doc_invoke', {
        docId: doc.doc_id,
        action: 'epub.resolve_cfi',
        payload: { cfi: null },
        requestId: 0,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    await expect(
      invoke('doc_invoke', {
        docId: doc.doc_id,
        action: 'epub.search',
        payload: { query: 'needle', case_sensitive: null },
        requestId: 0,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    await docClient.docClose(doc.doc_id);

    expect(samples.epubInfo.cover_href).toBe('OEBPS/cover.png');
    expect(samples.epubChapterMeta.fixed_viewport).toEqual([1200, 1600]);
    expect(samples.epubChapterMeta.root.body).toEqual({});
    expect(samples.epubResolvedLocation.fragment).toBeNull();
    expect(samples.epubSearch.regex_invalid).toBe(false);
  });
});
