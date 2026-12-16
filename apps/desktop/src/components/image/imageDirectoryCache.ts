import type { ImageSiblingItem } from '../../types/image';

const MAX_DIR_CACHE_ENTRIES = 16;
const MAX_THUMB_CACHE_ENTRIES = 160;
/** Hard byte budget for cached thumbnail blobs (entry count alone allowed
 * 160 full-size AVIF/SVG payloads to reach GB scale). */
export const MAX_THUMB_CACHE_BYTES = 24 * 1024 * 1024;
export const MAX_SINGLE_THUMB_BYTES = 8 * 1024 * 1024;
/** Bounded LRU for full/preview neighbor images predecoded off-thread for instant stepping.
 *  Budgets track decoded RGBA raster bytes (`naturalWidth * naturalHeight * 4`), not compressed blob size. */
export const MAX_PREDECODED_VIEW_ENTRIES = 3;
export const MAX_PREDECODED_VIEW_BYTES = 48 * 1024 * 1024;
export const MAX_SINGLE_PREDECODED_VIEW_BYTES = 24 * 1024 * 1024;
export const MAX_PREDECODED_VIEW_PIXELS = MAX_SINGLE_PREDECODED_VIEW_BYTES / 4;

export function estimatePredecodedRasterBytes(
  blobBytes: number,
  img: Pick<HTMLImageElement, 'naturalWidth' | 'naturalHeight'> | null,
): number {
  if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
    return Math.max(blobBytes, img.naturalWidth * img.naturalHeight * 4);
  }
  return blobBytes;
}
const DIR_CACHE_TTL_MS = 60_000;
const MAX_CONCURRENT_THUMB_FETCHES = 4;

interface CachedDirEntry {
  items: ImageSiblingItem[];
  scrollLeft: number;
  storedAt: number;
}

interface CachedThumbEntry {
  url: string;
  bytes: number;
}

interface CachedPredecodedViewEntry {
  url: string;
  bytes: number;
  width: number;
  height: number;
  /** Retain decoded Image object so WebView2 keeps the raster warm in memory until evicted. */
  decodedImage: HTMLImageElement | null;
}

interface InFlightThumbEntry {
  promise: Promise<string | null>;
  controller: AbortController;
  subscribers: number;
  started: boolean;
}

interface QueuedThumbTask {
  itemUri: string;
  start: () => void;
}

const dirCache = new Map<string, CachedDirEntry>();
const thumbUrlCache = new Map<string, CachedThumbEntry>();
let thumbCacheBytes = 0;
const predecodedViewCache = new Map<string, CachedPredecodedViewEntry>();
let predecodedViewBytes = 0;
const inFlightPredecodes = new Map<string, { controller: AbortController; done: Promise<void> }>();
/** Neighbors whose raster cannot fit the single-entry budget. Remembered (bounded, oldest
 *  first out) so stepping past them does not fetch the whole file again just to reject it.
 *  Keys carry size + mtime, so a replaced file is judged afresh. */
const MAX_OVERSIZED_PREDECODE_KEYS = 256;
const oversizedPredecodeKeys = new Set<string>();

function rememberOversizedPredecode(cacheKey: string): void {
  oversizedPredecodeKeys.delete(cacheKey);
  oversizedPredecodeKeys.add(cacheKey);
  while (oversizedPredecodeKeys.size > MAX_OVERSIZED_PREDECODE_KEYS) {
    const oldest = oversizedPredecodeKeys.values().next().value;
    if (oldest === undefined) break;
    oversizedPredecodeKeys.delete(oldest);
  }
}

/** Resolves once the image header is in (`naturalWidth` known), the load failed, or the
 *  request was aborted. The header arrives with `load`, well before the raster is decoded. */
function waitForImageHeader(img: HTMLImageElement, signal: AbortSignal): Promise<void> {
  if (img.complete || img.naturalWidth > 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      img.removeEventListener('load', done);
      img.removeEventListener('error', done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    img.addEventListener('load', done);
    img.addEventListener('error', done);
    signal.addEventListener('abort', done);
  });
}

export function predecodedViewStats(): { entries: number; bytes: number } {
  return { entries: predecodedViewCache.size, bytes: predecodedViewBytes };
}

export function thumbCacheStats(): { entries: number; bytes: number } {
  return { entries: thumbUrlCache.size, bytes: thumbCacheBytes };
}

/** Cache key carrying file identity so a replaced file is not served stale. */
export function thumbCacheKey(
  itemUri: string,
  sizeBytes: number | null | undefined,
  modifiedAt: number | null | undefined,
): string {
  return `${itemUri}|${sizeBytes ?? 0}|${modifiedAt ?? 0}`;
}
const inFlightThumbs = new Map<string, InFlightThumbEntry>();
const thumbFetchQueue: QueuedThumbTask[] = [];
let activeThumbFetches = 0;

function pumpThumbQueue(): void {
  while (activeThumbFetches < MAX_CONCURRENT_THUMB_FETCHES && thumbFetchQueue.length > 0) {
    const next = thumbFetchQueue.shift();
    if (!next) break;
    const entry = inFlightThumbs.get(next.itemUri);
    if (!entry || entry.subscribers === 0 || entry.controller.signal.aborted) {
      inFlightThumbs.delete(next.itemUri);
      continue;
    }
    entry.started = true;
    activeThumbFetches += 1;
    next.start();
  }
}

export function getParentDirKey(uri: string): string {
  const base = uri.split(/[?#]/)[0] ?? uri;
  const idx = base.lastIndexOf('/');
  return idx >= 0 ? base.slice(0, idx + 1) : base;
}

export function getCachedImageSiblings(docUri: string): {
  items: ImageSiblingItem[];
  scrollLeft: number;
} | null {
  const dirKey = getParentDirKey(docUri);
  const hit = dirCache.get(dirKey);
  if (!hit || Date.now() - hit.storedAt > DIR_CACHE_TTL_MS) {
    if (hit) dirCache.delete(dirKey);
    return null;
  }
  if (!hit.items.some((item) => item.uri === docUri)) {
    return null;
  }
  dirCache.delete(dirKey);
  dirCache.set(dirKey, hit);
  return { items: hit.items, scrollLeft: hit.scrollLeft };
}

export function setCachedImageSiblings(docUri: string, items: ImageSiblingItem[]): void {
  const dirKey = getParentDirKey(docUri);
  const prev = dirCache.get(dirKey);
  if (prev) {
    dirCache.delete(dirKey);
  } else if (dirCache.size >= MAX_DIR_CACHE_ENTRIES) {
    const oldest = dirCache.keys().next().value;
    if (oldest !== undefined) {
      dirCache.delete(oldest);
    }
  }
  dirCache.set(dirKey, {
    items,
    scrollLeft: prev?.scrollLeft ?? 0,
    storedAt: Date.now(),
  });
}

export function setCachedFilmstripScroll(docUri: string, scrollLeft: number): void {
  const dirKey = getParentDirKey(docUri);
  const entry = dirCache.get(dirKey);
  if (entry) {
    entry.scrollLeft = Math.max(0, scrollLeft);
  }
}

export function getCachedThumbObjectUrl(itemUri: string): string | null {
  const hit = thumbUrlCache.get(itemUri);
  if (!hit) return null;
  thumbUrlCache.delete(itemUri);
  thumbUrlCache.set(itemUri, hit);
  return hit.url;
}

export function canUseThumbBlobCache(): boolean {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return false;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return false;
  return true;
}

function evictThumbEntry(key: string): void {
  const entry = thumbUrlCache.get(key);
  if (!entry) return;
  thumbUrlCache.delete(key);
  thumbCacheBytes = Math.max(0, thumbCacheBytes - entry.bytes);
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(entry.url);
  }
}

function storeThumbObjectUrl(itemUri: string, objectUrl: string, bytes: number): boolean {
  if (bytes > MAX_SINGLE_THUMB_BYTES) {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(objectUrl);
    }
    return false;
  }
  if (thumbUrlCache.has(itemUri)) {
    evictThumbEntry(itemUri);
  }
  while (
    thumbUrlCache.size >= MAX_THUMB_CACHE_ENTRIES ||
    thumbCacheBytes + bytes > MAX_THUMB_CACHE_BYTES
  ) {
    const oldestKey = thumbUrlCache.keys().next().value;
    if (oldestKey === undefined) break;
    evictThumbEntry(oldestKey);
  }
  thumbUrlCache.set(itemUri, { url: objectUrl, bytes });
  thumbCacheBytes += bytes;
  return true;
}

export function loadCachedThumbObjectUrl(
  itemUri: string,
  fetchUrl: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const existing = getCachedThumbObjectUrl(itemUri);
  if (existing) {
    return Promise.resolve(existing);
  }
  if (signal?.aborted) {
    return Promise.resolve(null);
  }

  let entry = inFlightThumbs.get(itemUri);
  let shouldPump = false;
  if (!entry) {
    const controller = new AbortController();
    let resolveFn!: (val: string | null) => void;
    const promise = new Promise<string | null>((resolve) => {
      resolveFn = resolve;
    });
    entry = {
      promise,
      controller,
      subscribers: 0,
      started: false,
    };
    const capturedEntry = entry;
    inFlightThumbs.set(itemUri, capturedEntry);

    thumbFetchQueue.push({
      itemUri,
      start: () => {
        fetch(fetchUrl, { signal: controller.signal })
          .then(async (resp) => {
            if (!resp.ok) return null;
            const blob = await resp.blob();
            if (controller.signal.aborted) return null;
            if (blob.size > MAX_SINGLE_THUMB_BYTES) return null;
            const objUrl = URL.createObjectURL(blob);
            return storeThumbObjectUrl(itemUri, objUrl, blob.size) ? objUrl : null;
          })
          .catch(() => null)
          .then((result) => {
            activeThumbFetches = Math.max(0, activeThumbFetches - 1);
            inFlightThumbs.delete(itemUri);
            resolveFn(result);
            pumpThumbQueue();
          });
      },
    });
    shouldPump = true;
  }

  entry.subscribers += 1;
  if (shouldPump) {
    pumpThumbQueue();
  }
  if (!signal) {
    return entry.promise;
  }

  return new Promise<string | null>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry!.subscribers = Math.max(0, entry!.subscribers - 1);
      if (entry!.subscribers === 0) {
        entry!.controller.abort();
        if (!entry!.started) {
          inFlightThumbs.delete(itemUri);
        }
      }
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void entry!.promise.then((res) => {
      signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      resolve(res);
    });
  });
}

export function getPredecodedView(
  cacheKey: string,
): Readonly<Pick<CachedPredecodedViewEntry, 'url' | 'width' | 'height'>> | null {
  const hit = predecodedViewCache.get(cacheKey);
  if (!hit) return null;
  predecodedViewCache.delete(cacheKey);
  predecodedViewCache.set(cacheKey, hit);
  return hit;
}

export function getPredecodedViewUrl(cacheKey: string): string | null {
  return getPredecodedView(cacheKey)?.url ?? null;
}

function evictPredecodedViewEntry(key: string): void {
  const entry = predecodedViewCache.get(key);
  if (!entry) return;
  predecodedViewCache.delete(key);
  predecodedViewBytes = Math.max(0, predecodedViewBytes - entry.bytes);
  if (entry.decodedImage) {
    entry.decodedImage.src = '';
    entry.decodedImage = null;
  }
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(entry.url);
  }
}

export function storePredecodedViewEntry(
  cacheKey: string,
  objectUrl: string,
  bytes: number,
  decodedImage: HTMLImageElement | null = null,
): boolean {
  const effectiveBytes = estimatePredecodedRasterBytes(bytes, decodedImage);
  if (effectiveBytes <= 0 || effectiveBytes > MAX_SINGLE_PREDECODED_VIEW_BYTES) {
    if (decodedImage) decodedImage.src = '';
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(objectUrl);
    }
    return false;
  }
  if (predecodedViewCache.has(cacheKey)) {
    evictPredecodedViewEntry(cacheKey);
  }
  while (
    predecodedViewCache.size >= MAX_PREDECODED_VIEW_ENTRIES ||
    predecodedViewBytes + effectiveBytes > MAX_PREDECODED_VIEW_BYTES
  ) {
    const oldestKey = predecodedViewCache.keys().next().value;
    if (oldestKey === undefined) break;
    evictPredecodedViewEntry(oldestKey);
  }
  predecodedViewCache.set(cacheKey, {
    url: objectUrl,
    bytes: effectiveBytes,
    width: decodedImage?.naturalWidth ?? 0,
    height: decodedImage?.naturalHeight ?? 0,
    decodedImage,
  });
  predecodedViewBytes += effectiveBytes;
  return true;
}

export async function predecodeSiblingView(
  cacheKey: string,
  fetchUrl: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const existing = getPredecodedViewUrl(cacheKey);
  if (existing) return existing;
  if (oversizedPredecodeKeys.has(cacheKey)) return null;
  if (signal?.aborted) return null;
  const previous = inFlightPredecodes.get(cacheKey);
  if (previous) {
    if (!previous.controller.signal.aborted) return null;
    // A refreshed directory list restarts the effect while its old fetch is still unwinding.
    // Wait for that abort, then retry; otherwise the next neighbor is silently never warmed.
    await previous.done;
    return predecodeSiblingView(cacheKey, fetchUrl, signal);
  }

  const controller = new AbortController();
  let finished!: () => void;
  const entry = { controller, done: new Promise<void>((resolve) => { finished = resolve; }) };
  inFlightPredecodes.set(cacheKey, entry);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const resp = await fetch(fetchUrl, { signal: controller.signal });
    if (!resp.ok || controller.signal.aborted) return null;
    const blob = await resp.blob();
    if (controller.signal.aborted || blob.size <= 0) return null;
    if (blob.size > MAX_SINGLE_PREDECODED_VIEW_BYTES) {
      rememberOversizedPredecode(cacheKey);
      return null;
    }
    const objUrl = URL.createObjectURL(blob);
    const discard = (img: HTMLImageElement | null): null => {
      if (img) img.src = '';
      URL.revokeObjectURL(objUrl);
      return null;
    };
    let img: HTMLImageElement | null = null;
    if (typeof Image !== 'undefined') {
      img = new Image();
      img.decoding = 'async';
      img.src = objUrl;
      if (typeof img.decode === 'function') {
        // Budget check on the header, before the expensive part: an image that cannot be
        // cached must not be fully decoded only to be thrown away on every step.
        await waitForImageHeader(img, controller.signal);
        if (controller.signal.aborted) return discard(img);
        if (estimatePredecodedRasterBytes(blob.size, img) > MAX_SINGLE_PREDECODED_VIEW_BYTES) {
          rememberOversizedPredecode(cacheKey);
          return discard(img);
        }
        await img.decode().catch(() => {});
      }
    }
    if (controller.signal.aborted) return discard(img);
    const effectiveBytes = estimatePredecodedRasterBytes(blob.size, img);
    if (effectiveBytes > MAX_SINGLE_PREDECODED_VIEW_BYTES) {
      rememberOversizedPredecode(cacheKey);
      return discard(img);
    }
    return storePredecodedViewEntry(cacheKey, objUrl, effectiveBytes, img) ? objUrl : null;
  } catch {
    return null;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (inFlightPredecodes.get(cacheKey) === entry) inFlightPredecodes.delete(cacheKey);
    finished();
  }
}

export function clearImageDirectoryCache(): void {
  dirCache.clear();
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    for (const entry of thumbUrlCache.values()) {
      URL.revokeObjectURL(entry.url);
    }
    for (const entry of predecodedViewCache.values()) {
      if (entry.decodedImage) entry.decodedImage.src = '';
      URL.revokeObjectURL(entry.url);
    }
  }
  thumbUrlCache.clear();
  thumbCacheBytes = 0;
  predecodedViewCache.clear();
  predecodedViewBytes = 0;
  oversizedPredecodeKeys.clear();
  for (const { controller } of inFlightPredecodes.values()) {
    controller.abort();
  }
  inFlightPredecodes.clear();
  for (const entry of inFlightThumbs.values()) {
    entry.controller.abort();
  }
  inFlightThumbs.clear();
  thumbFetchQueue.length = 0;
  activeThumbFetches = 0;
}
