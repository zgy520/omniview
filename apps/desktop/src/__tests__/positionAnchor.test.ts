import { describe, expect, it } from 'vitest';
import {
  currentAnchorLine,
  nearestFilterIndex,
  nearestHitIndex,
} from '../components/text/utils/positionAnchor';

describe('LOG-11 position anchor', () => {
  it('uses the first filtered row source line in filter mode', () => {
    expect(currentAnchorLine({ isFilterActive: true, filteredFirstLine: 500, startLine: 12 })).toBe(500);
    expect(currentAnchorLine({ isFilterActive: true, filteredFirstLine: null, startLine: 12 })).toBe(12);
    expect(currentAnchorLine({ isFilterActive: false, filteredFirstLine: 500, startLine: 12 })).toBe(12);
  });

  it('finds the first hit at or after the anchor, else the last', () => {
    const hits = [0, 10, 20, 30];
    expect(nearestHitIndex(hits, 0)).toBe(0);
    expect(nearestHitIndex(hits, 10)).toBe(1);
    expect(nearestHitIndex(hits, 11)).toBe(2);
    expect(nearestHitIndex(hits, 99)).toBe(3);
    expect(nearestHitIndex([], 5)).toBe(-1);
  });

  it('binary-searches ascending filter results for the nearest row', async () => {
    const lines = [0, 10, 20, 30, 40];
    const lineAt = async (i: number) => lines[i];
    await expect(nearestFilterIndex(5, 25, 'ascending', lineAt, () => true)).resolves.toBe(3);
    await expect(nearestFilterIndex(5, 20, 'ascending', lineAt, () => true)).resolves.toBe(2);
    await expect(nearestFilterIndex(5, 99, 'ascending', lineAt, () => true)).resolves.toBe(4);
    await expect(nearestFilterIndex(5, 0, 'ascending', lineAt, () => true)).resolves.toBe(0);
  });

  it('binary-searches descending (newest-first) results', async () => {
    const lines = [40, 30, 20, 10, 0];
    const lineAt = async (i: number) => lines[i];
    await expect(nearestFilterIndex(5, 25, 'descending', lineAt, () => true)).resolves.toBe(2);
    await expect(nearestFilterIndex(5, 99, 'descending', lineAt, () => true)).resolves.toBe(0);
    await expect(nearestFilterIndex(5, 0, 'descending', lineAt, () => true)).resolves.toBe(4);
  });

  it('aborts when superseded and handles empty results', async () => {
    await expect(
      nearestFilterIndex(5, 25, 'ascending', async (i) => i * 10, () => false),
    ).resolves.toBeNull();
    await expect(
      nearestFilterIndex(0, 25, 'ascending', async () => null, () => true),
    ).resolves.toBeNull();
  });
});
