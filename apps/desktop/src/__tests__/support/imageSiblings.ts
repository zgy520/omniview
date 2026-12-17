import { vi } from 'vitest';
import type { HeldSiblingWindow } from '../../components/image/imageDirectoryCache';
import type { CollationKind } from '../../generated/core';
import { engineClient } from '../../services/engineClient';
import { useAppStore } from '../../store/appStore';
import type {
  ImageSiblingItem,
  ImageSiblingSortMode,
  ImageSiblingWindow,
  ImageSiblingWindowArgs,
} from '../../types/image';

/** A window holding every image of a small directory, in the order given, as a viewer holds it. */
export function wholeDirectory(
  items: ImageSiblingItem[],
  sort: ImageSiblingSortMode = 'name',
  locale = 'en',
): HeldSiblingWindow {
  return {
    version: 1,
    sort,
    locale,
    start: 0,
    total: items.length,
    items,
    scanTruncated: false,
    collation: 'platform',
  };
}

/**
 * The order the engine puts images in: by name in the order of a language, or most recently
 * modified / largest first, images without that value last and ties by name. The engine has
 * its own tests for it; this stands in for it where a viewer is tested.
 */
export function orderSiblings(
  items: ImageSiblingItem[],
  sort: ImageSiblingSortMode,
  locale: string,
): ImageSiblingItem[] {
  const collator = new Intl.Collator(locale || undefined, { numeric: true, sensitivity: 'base' });
  const value = (item: ImageSiblingItem): number | null => {
    if (sort === 'mtime_desc') return item.modified_at;
    if (sort === 'size_desc') return item.size_bytes;
    return 0;
  };
  return [...items].sort((a, b) => {
    const [va, vb] = [value(a), value(b)];
    if (va !== vb) {
      if (va === null) return 1;
      if (vb === null) return -1;
      return vb - va;
    }
    return collator.compare(a.display_name, b.display_name);
  });
}

type CurrentUri = string | Record<number, string> | ((docId: number) => string | undefined);

export interface SiblingDirectoryOptions {
  scanTruncated?: boolean;
  collation?: CollationKind;
}

/**
 * Answers `image.sibling_window` as the engine does for a directory holding `items`: a window
 * of the order asked for, around the open image or a position, `unchanged` when the caller
 * holds the window that would be sent.
 *
 * `current` tells which image a document is: its URI, a map or a function from document id.
 * Without it the open tabs of the app store are looked up.
 */
export function mockImageSiblings(
  items: ImageSiblingItem[],
  current?: CurrentUri,
  options: SiblingDirectoryOptions = {},
) {
  let listed = items;
  let generation = 0;
  const versions = new Map<string, number>();
  const uriOf = (docId: number): string | undefined => {
    const told =
      typeof current === 'string'
        ? current
        : typeof current === 'function'
          ? current(docId)
          : current?.[docId];
    return told ?? useAppStore.getState().tabs.find((tab) => tab.doc_id === docId)?.uri;
  };

  const answer = (docId: number, args: ImageSiblingWindowArgs): ImageSiblingWindow => {
    const locale = args.locale ?? '';
    const sort = args.sort ?? 'name';
    const orderKey = `${generation}:${sort}:${locale}`;
    if (!versions.has(orderKey)) versions.set(orderKey, versions.size + 1);
    const version = versions.get(orderKey)!;
    const order = orderSiblings(listed, sort, locale);
    const total = order.length;
    const found = order.findIndex((item) => item.uri === uriOf(docId));
    const position = found >= 0 ? found : null;
    const radius = Math.min(args.radius, 200);

    const held =
      args.held &&
      args.held.version === version &&
      args.held.count > 0 &&
      args.held.start + args.held.count <= total
        ? args.held
        : null;
    let start: number;
    let end: number;
    const margin = Math.floor(radius / 4);
    const keepsHeld =
      args.center === undefined &&
      position !== null &&
      held !== null &&
      position >= held.start &&
      position < held.start + held.count &&
      (held.start === 0 || position >= held.start + margin) &&
      (held.start + held.count === total || position + margin < held.start + held.count);
    if (keepsHeld && held) {
      start = held.start;
      end = held.start + held.count;
    } else {
      const center = Math.min(args.center ?? position ?? 0, Math.max(0, total - 1));
      start = Math.max(0, center - radius);
      end = Math.min(total, center + radius + 1);
    }
    const unchanged =
      args.held !== undefined &&
      args.held.version === version &&
      args.held.start === start &&
      args.held.count === end - start;
    return {
      version,
      start,
      count: end - start,
      total,
      current: position,
      unchanged,
      items: unchanged ? [] : order.slice(start, end),
      scan_truncated: options.scanTruncated ?? false,
      collation: options.collation ?? 'platform',
    };
  };

  const spy = vi
    .spyOn(engineClient, 'imageSiblingWindow')
    .mockImplementation(async (docId, args) => answer(docId, args));
  return {
    spy,
    /** What the engine answers a request with, for a test that delays an answer itself. */
    answer,
    /** The directory holds other images from now on, as after a change on disk. */
    setItems(next: ImageSiblingItem[]) {
      listed = next;
      generation += 1;
    },
  };
}
