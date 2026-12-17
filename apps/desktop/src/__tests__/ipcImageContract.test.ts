import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { docClient } from '../services/docClient';
import { imageClient } from '../services/imageClient';
import { buildImageAssetUrl } from '../services/assets';
import { samples } from '../generated/fixtures';
import { startRustContractBridge, type RustContractBridge } from './support/rustContractBridge.mjs';

describe('Rust-owned Image + Provider IPC contracts (M4)', () => {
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
  });

  afterEach(() => clearMocks());
  afterAll(async () => {
    await bridge?.close();
  });

  it('decodes PNG, EXIF JPEG, animated GIF, and SVG via image.get_info with exact Rust fields', async () => {
    const pngDoc = await docClient.docOpen(fixtures.imagePng);
    expect(pngDoc.viewer_kind).toBe('image');
    const pngInfo = await imageClient.imageGetInfo(pngDoc.doc_id);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: { docId: pngDoc.doc_id, action: 'image.get_info', payload: null, requestId: 0 },
    });
    expect(pngInfo).toMatchObject({
      width: 2,
      height: 2,
      format: 'PNG',
      has_alpha: true,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
    });
    expect(pngInfo).toHaveProperty('color_profile');
    expect(pngInfo).toHaveProperty('bit_depth');
    expect(pngInfo.exif).toEqual({
      orientation: 1,
      camera_make: null,
      camera_model: null,
      lens_model: null,
      date_time: null,
      exposure_time: null,
      f_number: null,
      iso: null,
      focal_length: null,
      gps_coords: null,
    });
    await docClient.docClose(pngDoc.doc_id);

    const jpgDoc = await docClient.docOpen(fixtures.imageExifJpg);
    const jpgInfo = await imageClient.imageGetInfo(jpgDoc.doc_id);
    expect(jpgInfo).toMatchObject({
      width: 8,
      height: 16,
      format: 'JPEG',
      is_animated: false,
      is_svg: false,
    });
    expect(jpgInfo.exif).toEqual({
      orientation: 6,
      camera_make: 'OmniCam',
      camera_model: 'OV-1',
      lens_model: null,
      date_time: '2026-12-01 12:00:00',
      exposure_time: '1/125 s',
      f_number: 'f/2.8',
      iso: '200',
      focal_length: '35 mm',
      gps_coords: null,
    });
    await docClient.docClose(jpgDoc.doc_id);

    const gifDoc = await docClient.docOpen(fixtures.imageGif);
    const gifInfo = await imageClient.imageGetInfo(gifDoc.doc_id);
    expect(gifInfo).toMatchObject({
      width: 4,
      height: 4,
      format: 'GIF',
      is_animated: true,
      is_svg: false,
    });
    await docClient.docClose(gifDoc.doc_id);

    const svgDoc = await docClient.docOpen(fixtures.imageSvg);
    const svgInfo = await imageClient.imageGetInfo(svgDoc.doc_id);
    expect(svgInfo).toMatchObject({
      width: 32,
      height: 16,
      format: 'SVG',
      color_profile: 'sRGB',
      bit_depth: null,
      has_alpha: true,
      is_animated: false,
      is_svg: true,
    });
    await docClient.docClose(svgDoc.doc_id);
  });

  it('lists image siblings in the directory while filtering non-image files', async () => {
    const pngDoc = await docClient.docOpen(fixtures.imagePng);
    const siblings = await imageClient.imageListSiblings(pngDoc.doc_id);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: { docId: pngDoc.doc_id, action: 'image.list_siblings', payload: null, requestId: 0 },
    });

    expect(siblings.map((item) => item.display_name).sort()).toEqual([
      'alpha.png',
      'anim.gif',
      'photo.jpg',
      'vector.svg',
    ]);
    for (const sibling of siblings) {
      expect(sibling.uri.startsWith('file://')).toBe(true);
      expect(typeof sibling.size_bytes).toBe('number');
      expect(sibling.size_bytes).toBeGreaterThan(0);
      expect(sibling).toHaveProperty('modified_at');
      expect(sibling.modified_at === null || typeof sibling.modified_at === 'number').toBe(true);
    }
    await docClient.docClose(pngDoc.doc_id);
  });

  it('cuts windows of the sibling order through image.sibling_window and keeps the one held', async () => {
    const pngDoc = await docClient.docOpen(fixtures.imagePng);
    try {
      const asked = { sort: 'name' as const, locale: 'en', radius: 200, refresh: false };
      const first = await imageClient.imageSiblingWindow(pngDoc.doc_id, asked);
      expect(requests.at(-1)).toEqual({
        command: 'doc_invoke',
        args: { docId: pngDoc.doc_id, action: 'image.sibling_window', payload: asked, requestId: 0 },
      });
      // The whole order, with the open image at its place and under the URI it was opened with.
      expect(first.items.map((item) => item.display_name)).toEqual([
        'alpha.png',
        'anim.gif',
        'photo.jpg',
        'vector.svg',
      ]);
      expect(first).toMatchObject({
        start: 0,
        count: 4,
        total: 4,
        current: 0,
        unchanged: false,
        scan_truncated: false,
        // The host of the contract bridge has no collation of its own.
        collation: 'fallback',
      });
      expect(first.items[0].uri).toBe(pngDoc.uri);
      expect(first.version).toBeGreaterThan(0);

      // Told which window is held, the engine sends nothing a second time.
      const held = { version: first.version, start: first.start, count: first.count };
      const again = await imageClient.imageSiblingWindow(pngDoc.doc_id, { ...asked, held });
      expect(again).toMatchObject({ ...held, total: 4, current: 0, unchanged: true, items: [] });

      // Another order is another version; a window by position need not hold the open image.
      const largest = await imageClient.imageSiblingWindow(pngDoc.doc_id, {
        ...asked,
        sort: 'size_desc',
        center: 0,
        radius: 1,
        held,
      });
      expect(largest.unchanged).toBe(false);
      expect(largest.version).not.toBe(first.version);
      expect(largest).toMatchObject({ start: 0, count: 2, total: 4 });
      expect(largest.items[0].display_name).toBe('photo.jpg');
      expect(largest.items[0].size_bytes).toBeGreaterThanOrEqual(largest.items[1].size_bytes ?? 0);
      expect(largest.current).toBeGreaterThanOrEqual(0);

      // A request without its required fields, or with a language tag that is none, is refused.
      await expect(
        invoke('doc_invoke', {
          docId: pngDoc.doc_id,
          action: 'image.sibling_window',
          payload: { sort: 'name' },
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      await expect(
        imageClient.imageSiblingWindow(pngDoc.doc_id, { ...asked, locale: 'en_US.UTF-8' }),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    } finally {
      await docClient.docClose(pngDoc.doc_id);
    }
  });

  it('routes the optional sibling pixel budget through the real image asset provider', async () => {
    const doc = await docClient.docOpen(fixtures.imagePng);
    try {
      const read = (uri: string, suffix = '') => {
        const url = new URL(buildImageAssetUrl(doc.doc_id, `sibling-view?uri=${encodeURIComponent(uri)}${suffix}`));
        return invoke<{ ok: boolean; mime: string; magicHex: string; byteLen: number; error?: { code: string } }>('contract.read_asset_uri', {
          path: url.pathname, query: url.search.slice(1),
        });
      };
      const raw = await read(fixtures.imageExifJpg);
      expect(raw).toMatchObject({ ok: true, mime: 'image/jpeg' });
      const fit = await read(fixtures.imageExifJpg, '&max_px=128');
      expect(fit).toEqual(raw);
      const bounded = await read(fixtures.imageExifJpg, '&max_px=32');
      expect(bounded).toMatchObject({ ok: true, mime: 'image/jpeg' });
      expect(bounded.magicHex.startsWith('ffd8')).toBe(true);
      expect(bounded.byteLen).not.toBe(raw.byteLen);
      expect(await read(fixtures.imageGif, '&max_px=1')).toMatchObject({ ok: true, mime: 'image/gif' });
      expect(await read(fixtures.imageSvg, '&max_px=1')).toMatchObject({ ok: true, mime: 'image/svg+xml' });
      for (const invalid of ['0', '-1', 'abc']) {
        expect(await read(fixtures.imageExifJpg, `&max_px=${invalid}`)).toMatchObject({ ok: false, error: { code: 'INVALID_RESOURCE_URI' } });
      }
      await docClient.requestCancel(84531);
      expect(await read(fixtures.imageExifJpg, '&max_px=32&req=84531')).toMatchObject({ ok: false });
      expect(await read(fixtures.imageExifJpg, '&max_px=32')).toMatchObject({ ok: true });
    } finally { await docClient.docClose(doc.doc_id); }
  });

  it('dispatches provider_invoke for image.prefetch, skips empty lists, and validates errors', async () => {
    await imageClient.imagePrefetch([]);
    expect(requests).toHaveLength(0);

    await imageClient.imagePrefetch([fixtures.imageExifJpg, fixtures.imageSvg]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual({
      command: 'provider_invoke',
      args: {
        viewerKind: 'image',
        action: 'image.prefetch',
        payload: { uris: [fixtures.imageExifJpg, fixtures.imageSvg] },
        requestId: 0,
      },
    });

    // Optional requestId/payload omitted directly against ProviderInvokeArgs wire format
    const omittedResp = await invoke('provider_invoke', {
      viewerKind: 'image',
      action: 'image.prefetch',
      payload: { uris: [] },
    });
    expect(omittedResp).toBeNull();

    // Opening a prefetched sibling succeeds cleanly
    const prefetchedDoc = await docClient.docOpen(fixtures.imageExifJpg);
    expect(prefetchedDoc.viewer_kind).toBe('image');
    await docClient.docClose(prefetchedDoc.doc_id);

    // Malformed payload
    await expect(
      invoke('provider_invoke', {
        viewerKind: 'image',
        action: 'image.prefetch',
        payload: {},
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    // Unknown provider
    await expect(
      docClient.providerInvoke('unknown-viewer', 'image.prefetch', { uris: [] }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' });

    // Unknown action on image provider
    await expect(
      docClient.providerInvoke('image', 'image.unknown_action', null),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' });
  });

  it('keeps browser fallback safe for imagePrefetch and validates Rust fixture samples', async () => {
    clearMocks();
    const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
    const prevTauri = win.__TAURI_INTERNALS__;
    delete win.__TAURI_INTERNALS__;
    try {
      await expect(imageClient.imagePrefetch([fixtures.imagePng])).resolves.toBeUndefined();
    } finally {
      if (prevTauri !== undefined) {
        win.__TAURI_INTERNALS__ = prevTauri;
      }
    }

    expect(samples.imageInfo.exif).toHaveProperty('lens_model');
    expect(samples.imageInfo.exif).toHaveProperty('gps_coords');
    expect(samples.imageInfo).toHaveProperty('color_profile');
    expect(samples.imageInfo).toHaveProperty('bit_depth');
    expect(samples.imageInfo).toHaveProperty('has_alpha');
    expect(samples.imageSiblings[0]).toHaveProperty('size_bytes');
    expect(samples.imageSiblings[0]).toHaveProperty('modified_at');
    expect(samples.imageSiblingWindow).toMatchObject({
      start: 0,
      count: 3,
      total: 60_000,
      current: 1,
      unchanged: false,
      scan_truncated: false,
      collation: 'platform',
    });
    expect(samples.imageSiblingWindow.items).toHaveLength(samples.imageSiblingWindow.count);
  });
});
