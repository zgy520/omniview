import type { ImageSiblingItem } from '../../types/image';

const MAX_DIR_CACHE_ENTRIES = 16;
const MAX_THUMB_CACHE_ENTRIES = 160;
/** Hard byte budget for cached thumbnail blobs (entry count alone allowed
 * 160 full-size AVIF/SVG payloads to reach GB scale). */
export const MAX_THUMB_CACHE_BYTES = 24 * 1024 * 1024;
export const MAX_SINGLE_THUMB_BYTES = 8 * 1024 * 1024;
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

export function clearImageDirectoryCache(): void {
  dirCache.clear();
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    for (const entry of thumbUrlCache.values()) {
      URL.revokeObjectURL(entry.url);
    }
  }
  thumbUrlCache.clear();
  thumbCacheBytes = 0;
  for (const entry of inFlightThumbs.values()) {
    entry.controller.abort();
  }
  inFlightThumbs.clear();
  thumbFetchQueue.length = 0;
  activeThumbFetches = 0;
}
