import type { ImageSiblingItem } from '../../types/image';

const MAX_DIR_CACHE_ENTRIES = 16;
const MAX_THUMB_CACHE_ENTRIES = 160;
const MAX_CONCURRENT_THUMB_FETCHES = 4;

interface CachedDirEntry {
  items: ImageSiblingItem[];
  scrollLeft: number;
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
const thumbUrlCache = new Map<string, string>();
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
  if (!hit || !hit.items.some((item) => item.uri === docUri)) {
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
  return hit;
}

export function canUseThumbBlobCache(): boolean {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return false;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return false;
  return true;
}

function storeThumbObjectUrl(itemUri: string, objectUrl: string): void {
  const prev = thumbUrlCache.get(itemUri);
  if (prev) {
    thumbUrlCache.delete(itemUri);
    if (prev !== objectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(prev);
    }
  } else if (thumbUrlCache.size >= MAX_THUMB_CACHE_ENTRIES) {
    const oldestKey = thumbUrlCache.keys().next().value;
    if (oldestKey !== undefined) {
      const oldestUrl = thumbUrlCache.get(oldestKey);
      thumbUrlCache.delete(oldestKey);
      if (oldestUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(oldestUrl);
      }
    }
  }
  thumbUrlCache.set(itemUri, objectUrl);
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
            const objUrl = URL.createObjectURL(blob);
            storeThumbObjectUrl(itemUri, objUrl);
            return objUrl;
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
    for (const url of thumbUrlCache.values()) {
      URL.revokeObjectURL(url);
    }
  }
  thumbUrlCache.clear();
  for (const entry of inFlightThumbs.values()) {
    entry.controller.abort();
  }
  inFlightThumbs.clear();
  thumbFetchQueue.length = 0;
  activeThumbFetches = 0;
}
