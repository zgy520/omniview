import { useCallback, useEffect, useMemo, useState } from 'react';
import { engineClient, nextEngineRequestId } from '../services/engineClient';
import { chunkOffsets, chunkWindowAt, EpochChunkCache, type ChunkLayoutItem } from '../utils/docChunkWindow';

// Reuse prefix heights across scroll events. Only mounted chunks are observed.
export function useChunkLayout(
  blocks: readonly ChunkLayoutItem[],
  scrollTop: number,
  viewport: number,
  layoutEpoch = 0,
) {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const measured = useMemo(() => new Map<number, number>(), [blocks, layoutEpoch]);
  const [revision, invalidate] = useState(0);
  const offsets = useMemo(() => chunkOffsets(blocks, measured), [blocks, measured, revision]);
  const measure = useCallback((el: HTMLDivElement | null) => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const id = Number(el.dataset.chunkId);
    const observer = new ResizeObserver(([entry]) => {
      const height = entry?.contentRect.height;
      if (!height || measured.get(id) === height) return;
      measured.set(id, height);
      invalidate((n) => n + 1);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [measured]);
  return { offsets, measure, windowRange: chunkWindowAt(offsets, scrollTop, viewport) };
}

type FetchBlock = (index: number, requestId: number) => Promise<string>;

export interface ChunkWindowOptions {
  /** Byte budget of the rendered-chunk LRU cache (injectable for tests). */
  cacheBudgetBytes?: number;
  /**
   * Classifies a fetch failure as a stale-epoch rejection (the document changed under
   * the index). Stale blocks never enter the permanent failed set; fetching pauses for
   * this index and `onStale` asks the owner to re-index instead.
   */
  isStaleError?: (error: unknown) => boolean;
  onStale?: (epoch: number) => void;
}

// A window move only cancels work outside the next window. Replacing the
// document, its index or its revision retires every outstanding request.
export function useChunkWindow(
  blocks: readonly ChunkLayoutItem[],
  epoch: number,
  start: number,
  end: number,
  fetchBlock: FetchBlock,
  options?: ChunkWindowOptions,
) {
  const [version, update] = useState(0);
  const [retryNonce, restart] = useState(0);
  const cacheBudgetBytes = options?.cacheBudgetBytes;
  const state = useMemo(() => ({
    cache: new EpochChunkCache(epoch, cacheBudgetBytes),
    pending: new Map<number, number>(),
    failed: new Set<number>(),
    stale: false,
  }), [blocks, epoch, fetchBlock, cacheBudgetBytes]);
  const isStaleError = options?.isStaleError;
  const onStale = options?.onStale;

  useEffect(() => () => {
    for (const id of state.pending.values()) void engineClient.requestCancel(id).catch(() => {});
    state.pending.clear();
  }, [state]);

  // `version` is a dependency so a block evicted while visible (or otherwise missing
  // after a fetch settled) is refetched instead of staying a blank placeholder; the
  // pinned window plus oversize residency guarantee that refetch terminates.
  useEffect(() => {
    // Pin the mounted window before fetching: eviction must not blank a visible block,
    // and blocks the window left behind become evictable again.
    state.cache.pin(blocks.slice(start, end).map((block) => block.block_id));
    state.cache.trim();
    for (const [i, id] of state.pending) {
      if (i >= start && i < end) continue;
      state.pending.delete(i);
      void engineClient.requestCancel(id).catch(() => {});
    }
    if (state.stale) return;
    for (let i = start; i < end; i++) {
      const blockId = blocks[i].block_id;
      if (state.pending.has(i) || state.failed.has(blockId) || state.cache.get(blockId) !== null) continue;
      const id = nextEngineRequestId();
      state.pending.set(i, id);
      const markStale = () => {
        if (state.stale) return;
        state.stale = true;
        onStale?.(epoch);
      };
      void fetchBlock(i, id).then((html) => {
        if (state.pending.get(i) !== id) return;
        // A rejected write means the epoch moved on; it is stale, not a block failure.
        if (!state.cache.set(blockId, html, epoch)) markStale();
      }).catch((error: unknown) => {
        if (state.pending.get(i) !== id) return;
        if (isStaleError?.(error)) markStale();
        else state.failed.add(blockId);
      }).finally(() => {
        if (state.pending.get(i) !== id) return;
        state.pending.delete(i);
        update((n) => n + 1);
      });
    }
  }, [state, blocks, start, end, fetchBlock, epoch, retryNonce, version, isStaleError, onStale]);

  return {
    version, cache: state.cache, failed: state.failed,
    retry: (id: number) => {
      state.failed.delete(id);
      restart((n) => n + 1);
    },
  };
}
