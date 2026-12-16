import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearImageDirectoryCache,
  getPredecodedView,
  getPredecodedViewUrl,
  MAX_SINGLE_PREDECODED_VIEW_BYTES,
  predecodedViewStats,
  predecodeSiblingView,
  thumbCacheKey,
} from '../components/image/imageDirectoryCache';

/**
 * Stand-in for a browser `Image`: like WebView2 it reports the intrinsic size with `load`
 * (header parsed) and only produces the raster when `decode()` is called.
 */
class HeaderFirstImage {
  static sizes = new Map<string, [number, number]>();
  static decodeCalls: string[] = [];
  static instances: HeaderFirstImage[] = [];

  decoding = '';
  complete = false;
  naturalWidth = 0;
  naturalHeight = 0;
  private current = '';
  private listeners = new Map<string, Set<() => void>>();

  constructor() {
    HeaderFirstImage.instances.push(this);
  }

  get src(): string {
    return this.current;
  }

  set src(value: string) {
    this.current = value;
    if (!value) return;
    queueMicrotask(() => {
      if (this.current !== value) return;
      const size = HeaderFirstImage.sizes.get(value);
      this.complete = true;
      if (size) {
        [this.naturalWidth, this.naturalHeight] = size;
        this.emit('load');
      } else {
        this.emit('error');
      }
    });
  }

  addEventListener(type: string, listener: () => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  async decode(): Promise<void> {
    HeaderFirstImage.decodeCalls.push(this.current);
    await Promise.resolve();
    return this.naturalWidth > 0 ? Promise.resolve() : Promise.reject(new Error('broken image'));
  }

  private emit(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }
}

describe('neighbor image predecode', () => {
  const originals = {
    Image: globalThis.Image,
    fetch: globalThis.fetch,
    createObjectURL: URL.createObjectURL,
    revokeObjectURL: URL.revokeObjectURL,
  };
  let fetchMock: ReturnType<typeof vi.fn>;
  let revoked: string[];
  let nextUrl = 0;

  /** Registers a neighbor whose file is `fileBytes` large and decodes to `width` x `height`. */
  function neighbor(name: string, fileBytes: number, width: number, height: number) {
    const uri = `file:///D:/album/${name}`;
    return {
      key: thumbCacheKey(uri, fileBytes, 1),
      url: `omniview-asset://localhost/image/1/sibling-view?uri=${encodeURIComponent(uri)}`,
      fileBytes,
      size: [width, height] as [number, number],
    };
  }

  beforeEach(() => {
    clearImageDirectoryCache();
    HeaderFirstImage.sizes.clear();
    HeaderFirstImage.decodeCalls = [];
    HeaderFirstImage.instances = [];
    revoked = [];
    nextUrl = 0;
    const pending = new Map<string, { fileBytes: number; size: [number, number] }>();
    fetchMock = vi.fn(async (input: string) => {
      const item = pending.get(input);
      if (!item) return { ok: false, blob: async () => new Blob([]) };
      // Only the size matters; the mock Image never reads the bytes.
      const blob = { size: item.fileBytes } as Blob;
      (blob as unknown as { __size: [number, number] }).__size = item.size;
      return { ok: true, blob: async () => blob };
    });
    (fetchMock as unknown as { register: unknown }).register = (
      url: string,
      fileBytes: number,
      size: [number, number],
    ) => pending.set(url, { fileBytes, size });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    URL.createObjectURL = ((blob: Blob) => {
      nextUrl += 1;
      const url = `blob:predecode-${nextUrl}`;
      HeaderFirstImage.sizes.set(url, (blob as unknown as { __size: [number, number] }).__size);
      return url;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((url: string) => {
      revoked.push(url);
    }) as typeof URL.revokeObjectURL;
    (globalThis as unknown as { Image: unknown }).Image = HeaderFirstImage;
  });

  afterEach(() => {
    clearImageDirectoryCache();
    (globalThis as unknown as { Image: unknown }).Image = originals.Image;
    globalThis.fetch = originals.fetch;
    URL.createObjectURL = originals.createObjectURL;
    URL.revokeObjectURL = originals.revokeObjectURL;
  });

  function register(item: ReturnType<typeof neighbor>) {
    (
      fetchMock as unknown as {
        register: (url: string, bytes: number, size: [number, number]) => void;
      }
    ).register(item.url, item.fileBytes, item.size);
    return item;
  }

  it('decodes and keeps a neighbor whose raster fits the budget', async () => {
    const hd = register(neighbor('hd.jpg', 600 * 1024, 1920, 1080));

    const url = await predecodeSiblingView(hd.key, hd.url);
    expect(url).toBe('blob:predecode-1');
    expect(HeaderFirstImage.decodeCalls).toEqual(['blob:predecode-1']);
    expect(getPredecodedViewUrl(hd.key)).toBe('blob:predecode-1');
    expect(getPredecodedView(hd.key)).toMatchObject({ width: 1920, height: 1080 });
    expect(predecodedViewStats()).toEqual({ entries: 1, bytes: 1920 * 1080 * 4 });
    expect(revoked).toEqual([]);

    // A second request is served from the cache.
    expect(await predecodeSiblingView(hd.key, hd.url)).toBe('blob:predecode-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retains bounded preview dimensions for the viewer to request its original separately', async () => {
    const preview = register(neighbor('preview.png', 100_000, 1600, 1200));
    await predecodeSiblingView(preview.key, preview.url);
    expect(getPredecodedView(preview.key)).toMatchObject({ width: 1600, height: 1200 });
    expect(predecodedViewStats()).toEqual({ entries: 1, bytes: 1600 * 1200 * 4 });
  });

  it('never decodes a neighbor that cannot be cached and does not fetch it again', async () => {
    // A 12 MP phone photo: 4 MiB on disk, 46.5 MiB as RGBA, above the single-entry budget.
    const photo = register(neighbor('IMG_0001.JPG', 4 * 1024 * 1024, 4032, 3024));
    expect(4032 * 3024 * 4).toBeGreaterThan(MAX_SINGLE_PREDECODED_VIEW_BYTES);

    expect(await predecodeSiblingView(photo.key, photo.url)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The budget is checked on the header: the raster was never produced.
    expect(HeaderFirstImage.decodeCalls).toEqual([]);
    expect(revoked).toEqual(['blob:predecode-1']);
    expect(HeaderFirstImage.instances[0].src).toBe('');
    expect(predecodedViewStats()).toEqual({ entries: 0, bytes: 0 });

    // Stepping past the same photo again costs nothing.
    expect(await predecodeSiblingView(photo.key, photo.url)).toBeNull();
    expect(await predecodeSiblingView(photo.key, photo.url)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A replaced file has a different size/mtime in its key and is judged afresh.
    const replaced = register({
      ...neighbor('IMG_0001.JPG', 300 * 1024, 1280, 720),
      url: photo.url,
    });
    expect(replaced.key).not.toBe(photo.key);
    expect(await predecodeSiblingView(replaced.key, replaced.url)).toBe('blob:predecode-2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(HeaderFirstImage.decodeCalls).toEqual(['blob:predecode-2']);
  });

  it('remembers oversized files without creating an image, and forgets them on cache clear', async () => {
    const big = register(
      neighbor('scan.png', MAX_SINGLE_PREDECODED_VIEW_BYTES + 1, 9000, 9000),
    );

    expect(await predecodeSiblingView(big.key, big.url)).toBeNull();
    expect(await predecodeSiblingView(big.key, big.url)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(HeaderFirstImage.instances).toHaveLength(0);

    clearImageDirectoryCache();
    expect(await predecodeSiblingView(big.key, big.url)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stores nothing for an aborted request and does not mark the neighbor as oversized', async () => {
    const hd = register(neighbor('abort.jpg', 600 * 1024, 1920, 1080));
    const controller = new AbortController();

    const pending = predecodeSiblingView(hd.key, hd.url, controller.signal);
    controller.abort();
    expect(await pending).toBeNull();
    expect(HeaderFirstImage.decodeCalls).toEqual([]);
    expect(predecodedViewStats().entries).toBe(0);

    // Nothing was remembered as oversized: the neighbor can be predecoded later.
    expect(await predecodeSiblingView(hd.key, hd.url)).not.toBeNull();
  });

  it('restarts a neighbor after a directory refresh aborts its still-unwinding request', async () => {
    const item = register(neighbor('next.png', 5000, 1600, 1200));
    let rejectOld!: (error: Error) => void;
    fetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }));
    const old = new AbortController();
    const first = predecodeSiblingView(item.key, item.url, old.signal);
    old.abort();
    const replacement = predecodeSiblingView(item.key, item.url, new AbortController().signal);
    rejectOld(new Error('aborted'));
    expect(await first).toBeNull();
    expect(await replacement).toBe('blob:predecode-1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getPredecodedView(item.key)).toMatchObject({ width: 1600, height: 1200 });
  });

  it('keeps a broken image out of the decode path without hanging', async () => {
    const broken = register(neighbor('broken.png', 2048, 0, 0));
    HeaderFirstImage.sizes.clear();
    const url = await predecodeSiblingView(broken.key, broken.url);
    // Unknown dimensions fall back to the file size, as before.
    expect(url).toBe('blob:predecode-1');
    expect(predecodedViewStats()).toEqual({ entries: 1, bytes: 2048 });
  });
});
