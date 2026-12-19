import { useCallback, useEffect, useMemo, useState } from 'react';
import { engineClient, nextEngineRequestId } from '../services/engineClient';
import { chunkOffsets, chunkWindowAt, EpochChunkCache, type ChunkLayoutItem } from '../utils/docChunkWindow';

// Reuse prefix heights across scroll events. Only mounted chunks are observed.
export function useChunkLayout(blocks: readonly ChunkLayoutItem[], scrollTop: number, viewport: number) {
  const measured = useMemo(() => new Map<number, number>(), [blocks]);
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

// A window move only cancels work outside the next window. Replacing the
// document, its index or its revision retires every outstanding request.
export function useChunkWindow(
  blocks: readonly ChunkLayoutItem[],
  epoch: number,
  start: number,
  end: number,
  fetchBlock: FetchBlock,
) {
  const [version, update] = useState(0);
  const [retryNonce, restart] = useState(0);
  const state = useMemo(() => ({
    cache: new EpochChunkCache(epoch),
    pending: new Map<number, number>(),
    failed: new Set<number>(),
  }), [blocks, epoch, fetchBlock]);

  useEffect(() => () => {
    for (const id of state.pending.values()) void engineClient.requestCancel(id).catch(() => {});
    state.pending.clear();
  }, [state]);

  useEffect(() => {
    for (const [i, id] of state.pending) {
      if (i >= start && i < end) continue;
      state.pending.delete(i);
      void engineClient.requestCancel(id).catch(() => {});
    }
    for (let i = start; i < end; i++) {
      const blockId = blocks[i].block_id;
      if (state.pending.has(i) || state.failed.has(blockId) || state.cache.get(blockId) !== null) continue;
      const id = nextEngineRequestId();
      state.pending.set(i, id);
      void fetchBlock(i, id).then((html) => {
        if (state.pending.get(i) !== id) return;
        if (!state.cache.set(blockId, html, epoch)) state.failed.add(blockId);
      }).catch(() => {
        if (state.pending.get(i) === id) state.failed.add(blockId);
      }).finally(() => {
        if (state.pending.get(i) !== id) return;
        state.pending.delete(i);
        update((n) => n + 1);
      });
    }
  }, [state, blocks, start, end, fetchBlock, epoch, retryNonce]);

  return {
    version, cache: state.cache, failed: state.failed,
    retry: (id: number) => {
      state.failed.delete(id);
      restart((n) => n + 1);
    },
  };
}
