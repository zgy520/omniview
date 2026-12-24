import { describe, expect, it } from 'vitest';
import { WindowCache, windowFetchRows } from '../components/text/utils/windowCache';
import type { TextLineSlice } from '../types/engine';

function lines(start: number, count: number): TextLineSlice[] {
  return Array.from({ length: count }, (_, i) => ({
    line_number: start + i,
    byte_offset: (start + i) * 10,
    text: `line ${start + i}`,
    truncated: false,
    total_line_bytes: 9,
  }));
}

describe('WindowCache (LOG-10 scroll window reuse)', () => {
  it('serves 100 single-line scroll steps with single-digit fetches', () => {
    const fetchRows = 60;
    const total = 100_000;
    const cache = new WindowCache();
    let fetches = 0;
    // Mirror TextViewer.loadViewport: slice locally when covered, prefetch
    // near the trailing edge, otherwise fetch a runway window.
    const load = (start: number) => {
      const cached = cache.slice('e', start, fetchRows, total);
      if (cached) {
        const prefetchStart = cache.nearEdge('e', start, fetchRows, total);
        if (prefetchStart !== null) {
          fetches += 1;
          cache.extend('e', prefetchStart, lines(prefetchStart, windowFetchRows(fetchRows)), total);
        }
        return cached;
      }
      fetches += 1;
      cache.store({ epoch: 'e', start, lines: lines(start, windowFetchRows(fetchRows)), total });
      return cache.slice('e', start, fetchRows, total)!;
    };
    for (let start = 0; start <= 100; start += 1) {
      const rows = load(start);
      expect(rows[0].line_number).toBe(start);
      expect(rows).toHaveLength(fetchRows);
    }
    // Before LOG-10 this was ~101 IPC calls.
    expect(fetches).toBeLessThanOrEqual(3);
  });

  it('never serves a stale window after epoch changes or total shrink', () => {
    const cache = new WindowCache();
    cache.store({ epoch: 'doc|utf8|0', start: 0, lines: lines(0, 260), total: 500 });
    expect(cache.slice('doc|utf8|0', 10, 60, 500)).not.toBeNull();
    // Rotation / encoding bump the epoch.
    expect(cache.slice('doc|utf8|1', 10, 60, 500)).toBeNull();
    // Encoding switch changes the epoch.
    expect(cache.slice('doc|gb18030|0', 10, 60, 500)).toBeNull();
    // Total shrink (truncation without an epoch bump) is never served.
    expect(cache.slice('doc|utf8|0', 10, 60, 499)).toBeNull();
  });

  it('serves a paused reader from cache across tail appends (LOG-19)', () => {
    const cache = new WindowCache();
    cache.store({ epoch: 'e', start: 1000, lines: lines(1000, 260), total: 5000 });
    // 10 append rounds: total grows, viewport rows already cached.
    let fetches = 0;
    for (let round = 1; round <= 10; round += 1) {
      const total = 5000 + round * 37;
      const rows = cache.slice('e', 1010, 60, total);
      if (!rows) fetches += 1;
      expect(rows?.[0].line_number).toBe(1010);
      expect(cache.nearEdge('e', 1010, 60, total)).toBeNull();
    }
    expect(fetches).toBe(0);
    // A short slice at the old EOF must not hide newly appended rows.
    const eof = new WindowCache();
    eof.store({ epoch: 'e', start: 940, lines: lines(940, 60), total: 1000 });
    expect(eof.slice('e', 970, 60, 1000)).toHaveLength(30);
    expect(eof.slice('e', 970, 60, 1050)).toBeNull();
    // Near the old EOF, prefetch targets the newly appended rows instead of
    // returning null because the cached total has not caught up yet.
    expect(eof.nearEdge('e', 952, 40, 1050)).toBe(1000);
    expect(eof.nearEdge('e', 952, 40, 1000)).toBeNull();
    // Same total, file grew: the old last line may have been completed
    // in place, so a slice including it must refetch — rows before it
    // stay cached.
    const tail = new WindowCache();
    tail.store({ epoch: 'e', start: 0, lines: lines(0, 6), total: 6, fileSize: 1000 });
    expect(tail.slice('e', 0, 6, 6, 1005)).toBeNull();
    expect(tail.slice('e', 0, 5, 6, 1005)).toHaveLength(5);
    expect(tail.slice('e', 0, 6, 6, 1000)).toHaveLength(6);
  });

  it('refetches the unfinished last line when a prefetch crosses the old EOF', () => {
    const cache = new WindowCache();
    const old = lines(940, 60);
    old[59].text = 'ERR';
    cache.store({ epoch: 'e', start: 940, lines: old, total: 1000, fileSize: 4096 });
    expect(cache.slice('e', 952, 40, 1001, 4104)).toHaveLength(40);
    // A prefetch that skipped the mutable row must not relabel it as current.
    expect(cache.extend('e', 1000, lines(1000, 1), 1001, 4104)).toBe(false);
    expect(cache.slice('e', 999, 1, 1001, 4104)).toBeNull();
    const next = cache.nearEdge('e', 952, 40, 1001, 4104);
    expect(next).toBe(999);
    const fresh = lines(999, 2);
    fresh[0].text = 'ERROR';
    expect(cache.extend('e', next!, fresh, 1001, 4104)).toBe(true);
    expect(cache.slice('e', 998, 3, 1001, 4104)?.map(row => row.text))
      .toEqual(['line 998', 'ERROR', 'line 1000']);
  });

  it('prefetches while the viewport is still covered and evicts distant rows', () => {
    const cache = new WindowCache();
    cache.store({ epoch: 'e', start: 0, lines: lines(0, 260), total: 10000 });
    for (let end = 260; end <= 2600; end += 260) {
      expect(cache.slice('e', end - 65, 60, 10000)).toHaveLength(60);
      expect(cache.nearEdge('e', end - 65, 60, 10000)).toBe(end);
      cache.extend('e', end, lines(end, 260), 10000);
      expect(cache.slice('e', end - 1, 60, 10000)?.[1].line_number).toBe(end);
      expect(cache.slice('e', end - 261, 1, 10000)).toBeNull();
    }
  });

  it('covers EOF with a short final window and refuses gaps', () => {
    const cache = new WindowCache();
    cache.store({ epoch: 'e', start: 940, lines: lines(940, 60), total: 1000 });
    expect(cache.slice('e', 970, 60, 1000)).toHaveLength(30);
    expect(cache.prefetchStart('e')).toBeNull();
    expect(cache.slice('e', 900, 60, 1000)).toBeNull();
    expect(cache.extend('e', 2000, lines(2000, 10), 1000)).toBe(false);
  });

  it('extend merges overlapping prefetch without duplicates', () => {
    const cache = new WindowCache();
    cache.store({ epoch: 'e', start: 0, lines: lines(0, 260), total: 1000 });
    expect(cache.extend('e', 260, lines(260, 260), 1000)).toBe(true);
    const rows = cache.slice('e', 300, 60, 1000)!;
    expect(rows[0].line_number).toBe(300);
    expect(rows[59].line_number).toBe(359);
  });

  it('extend never regresses the window total on a stale prefetch (LOG-16)', () => {
    const cache = new WindowCache();
    cache.store({ epoch: 'e', start: 0, lines: lines(0, 260), total: 1000 });
    // Prefetch dispatched before indexing completed reports the old total.
    expect(cache.extend('e', 260, lines(260, 260), 500)).toBe(true);
    expect(cache.slice('e', 300, 60, 1000)).not.toBeNull();
    expect(cache.slice('e', 300, 60, 500)).toBeNull();
  });
});
