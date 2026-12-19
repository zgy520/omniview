import { describe, expect, it } from 'vitest';
import {
  chunkOffsets,
  chunkWindowAt,
  computeChunkWindow,
  EpochChunkCache,
} from '../utils/docChunkWindow';
import {
  projectSheetRows,
  resetSheetViewTransform,
} from '../components/office/spreadsheetViewTransform';

describe('C1 core utilities (MD-02, DOC-01, XLS-02, XLS-03)', () => {
  it('computes viewport chunk window with overscan and spacers for large docs', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({
      block_id: i,
      estimated_height_px: 100,
    }));
    const top = computeChunkWindow(items, 0, 250, 1);
    expect(top).toEqual({
      start: 0,
      end: 4, // visible 0,1,2 + 1 overscan
      topSpacerPx: 0,
      bottomSpacerPx: 600,
    });

    const mid = computeChunkWindow(items, 450, 200, 1);
    expect(mid.start).toBe(3);
    expect(mid.end).toBe(8);
    expect(mid.topSpacerPx).toBe(300);
    expect(mid.bottomSpacerPx).toBe(200);

    const end = computeChunkWindow(items, 950, 200, 1);
    expect(end.end).toBe(10);
    expect(end.bottomSpacerPx).toBe(0);
  });

  it('uses measured heights at exact block boundaries and clamps after the end', () => {
    const items = [5, 9, 16].map((block_id) => ({ block_id, estimated_height_px: 100 }));
    const offsets = chunkOffsets(items, new Map([[5, 330], [9, 40]]));
    expect(chunkWindowAt(offsets, 330, 39, 0)).toEqual({
      start: 1, end: 2, topSpacerPx: 330, bottomSpacerPx: 100,
    });
    expect(chunkWindowAt(offsets, 900, 10, 0)).toEqual({
      start: 2, end: 3, topSpacerPx: 370, bottomSpacerPx: 0,
    });
    expect(computeChunkWindow([], 10, 10).end).toBe(0);
  });

  it('evicts oldest chunks under LRU byte budget and fences stale render_epoch writes', () => {
    const cache = new EpochChunkCache(1, 2048);
    const chunkA = 'a'.repeat(500); // 1000 bytes (UTF-16 estimate)
    const chunkB = 'b'.repeat(500); // 1000 bytes
    const chunkC = 'c'.repeat(500); // 1000 bytes -> evicts A

    expect(cache.set(0, chunkA, 1)).toBe(true);
    expect(cache.set(1, chunkB, 1)).toBe(true);
    expect(cache.get(0, 1)).toBe(chunkA); // touch 0 -> 1 is oldest now
    expect(cache.set(2, chunkC, 1)).toBe(true);
    expect(cache.get(1, 1)).toBeNull();
    expect(cache.get(0, 1)).toBe(chunkA);
    expect(cache.get(2, 1)).toBe(chunkC);

    // Stale epoch write rejected; epoch reset clears cache.
    expect(cache.set(3, 'stale', 0)).toBe(false);
    cache.resetEpoch(2);
    expect(cache.size).toBe(0);
    expect(cache.get(0, 1)).toBeNull();
    expect(cache.get(0, 2)).toBeNull();
    expect(cache.set(0, 'fresh', 2)).toBe(true);
    expect(cache.get(0, 2)).toBe('fresh');
  });

  it('pins the visible window against LRU eviction and keeps oversize blocks resident', () => {
    const cache = new EpochChunkCache(1, 2048);
    const chunk = (ch: string) => ch.repeat(500); // 1000 bytes each
    cache.pin([0, 1]);
    expect(cache.set(0, chunk('a'), 1)).toBe(true);
    expect(cache.set(1, chunk('b'), 1)).toBe(true);
    // Over budget, but both entries are pinned (visible): neither is evicted.
    expect(cache.set(2, chunk('c'), 1)).toBe(true);
    expect(cache.get(0, 1)).toBe(chunk('a'));
    expect(cache.get(1, 1)).toBe(chunk('b'));
    // Once the window moves on, trim releases the unpinned entries.
    cache.pin([2]);
    cache.trim();
    expect(cache.get(0, 1)).toBeNull();
    expect(cache.get(2, 1)).toBe(chunk('c'));

    // A single block larger than the whole budget is resident, not rejected:
    // rejecting it would blank the window and refetch in a loop.
    const oversize = 'z'.repeat(5000);
    expect(cache.set(3, oversize, 1)).toBe(true);
    expect(cache.get(3, 1)).toBe(oversize);
  });

  it('projects spreadsheet physical_row <-> view_row with frozen header, stable sort, filters, merge guard, and reset', () => {
    const rows = [
      ['Team', 'City', 'Score'], // frozen header row 0
      ['Alpha', 'Tokyo', '10'],
      ['Beta', 'Tokyo', '2'],
      ['Alpha', 'Berlin', ''],
      ['Alpha', 'Tokyo', '10'],
      ['Gamma', 'Paris', '99'], // hidden
    ];
    const hidden = new Set<number>([5]);
    const getCell = (r: number, c: number) => rows[r][c];

    // Numeric Asc with frozen header pinned, empties last, ties keep original order (1 before 4).
    const sorted = projectSheetRows(
      rows.length,
      { sortCol: 2, sortDir: 'asc', filters: {}, freezeRows: 1 },
      hidden,
      [],
      getCell,
    );
    expect(sorted.blockedByMerge).toBe(false);
    expect(sorted.rowMap).toEqual([0, 2, 1, 4, 3]);
    expect(sorted.physicalToView.get(5)).toBeUndefined();
    expect(sorted.physicalToView.get(2)).toBe(1);

    // Multi-condition AND filter.
    const filtered = projectSheetRows(
      rows.length,
      {
        sortCol: null,
        sortDir: 'none',
        filters: {
          0: { allowedValues: new Set(['Alpha']) },
          1: { contains: 'tok' },
        },
        freezeRows: 1,
      },
      hidden,
      [],
      getCell,
    );
    expect(filtered.rowMap).toEqual([0, 1, 4]);
    expect(filtered.physicalToView.get(2)).toBeUndefined();
    expect(filtered.physicalToView.get(3)).toBeUndefined();

    // Multi-row merge spanning data rows blocks sort cleanly without altering order.
    const blocked = projectSheetRows(
      rows.length,
      { sortCol: 2, sortDir: 'desc', filters: {}, freezeRows: 1 },
      hidden,
      [{ start_row: 1, end_row: 2 }],
      getCell,
    );
    expect(blocked.blockedByMerge).toBe(true);
    expect(blocked.rowMap).toEqual([0, 1, 2, 3, 4, 5]);

    // Reset restores clean original state.
    const reset = resetSheetViewTransform(1);
    expect(reset).toEqual({ sortCol: null, sortDir: 'none', filters: {}, freezeRows: 1 });
  });
});
