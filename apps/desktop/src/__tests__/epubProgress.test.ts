import { describe, expect, it } from 'vitest';
import {
  computeLinearBookProgress,
  estimateBookLocation,
  estimateRemainingMinutes,
  resolveCurrentPrintPage,
} from '../components/epub/epubProgress';
import type { EpubTocItem } from '../types/epub';

describe('epubProgress', () => {
  it('excludes non-linear spine chapters from byte-weighted progress and falls back gracefully', () => {
    const spine = [
      { byte_len: 1800, linear: true },
      { byte_len: 3600, linear: true },
      { byte_len: 9000, linear: false },
    ];
    // At start of chapter 1 (50% of 5400 total linear bytes -> 1800/5400 = 33%)
    const ch1Start = computeLinearBookProgress(spine, 1, 0);
    expect(ch1Start.totalBytes).toBe(5400);
    expect(ch1Start.linearCount).toBe(2);
    expect(ch1Start.completedBytes).toBe(1800);
    expect(ch1Start.percent).toBe(33);

    // Non-linear appendix after all linear chapters still caps at 100% of linear weight
    const appendix = computeLinearBookProgress(spine, 2, 0.5);
    expect(appendix.completedBytes).toBe(5400);
    expect(appendix.percent).toBe(100);

    // All non-linear spine falls back to all entries uniformly when byte_len is 0
    const fallback = computeLinearBookProgress(
      [{ linear: false }, { linear: false }],
      1,
      0.5,
    );
    expect(fallback.percent).toBe(75);
  });

  it('estimates whole-book location monotonically and independent of font zoom', () => {
    const spine = [
      { byte_len: 9000, linear: true },
      { byte_len: 9000, linear: true },
    ];
    const start = estimateBookLocation(spine, 0, 0);
    const mid = estimateBookLocation(spine, 1, 0);
    const end = estimateBookLocation(spine, 1, 1);

    expect(start).toEqual({ currentPage: 1, totalPages: 10 });
    expect(mid.currentPage).toBeGreaterThan(start.currentPage);
    expect(mid.currentPage).toBeLessThan(end.currentPage);
    expect(end).toEqual({ currentPage: 10, totalPages: 10 });
  });

  it('estimates remaining reading minutes with <1 min threshold and null for unknown size', () => {
    expect(estimateRemainingMinutes(0, 0)).toBeNull();
    expect(estimateRemainingMinutes(10_800, 0)).toBe(6);
    expect(estimateRemainingMinutes(10_800, 5_400)).toBe(3);
    expect(estimateRemainingMinutes(10_800, 10_780)).toBe(0);
    expect(estimateRemainingMinutes(10_800, 10_800)).toBe(0);
  });

  it('resolves current print page from page-list markers in paginated and scroll stages', () => {
    const pageList: EpubTocItem[] = [
      { title: '1', level: 0, spine_index: 0, fragment: 'pg1', href: 'ch1.xhtml#pg1' },
      { title: '2', level: 0, spine_index: 0, fragment: 'pg2', href: 'ch1.xhtml#pg2' },
      { title: '15', level: 0, spine_index: 2, fragment: 'pg15', href: 'ch3.xhtml#pg15' },
    ];

    const stage = document.createElement('div');
    Object.defineProperty(stage, 'getBoundingClientRect', {
      value: () => ({ left: 0, right: 600, top: 0, bottom: 500, width: 600, height: 500 }),
      configurable: true,
    });
    const article = document.createElement('article');
    const p1 = document.createElement('span');
    p1.id = 'pg1';
    Object.defineProperty(p1, 'getBoundingClientRect', {
      value: () => ({ left: -400, right: -390, top: 20, bottom: 36, width: 10, height: 16 }),
      configurable: true,
    });
    const p2 = document.createElement('span');
    p2.id = 'pg2';
    Object.defineProperty(p2, 'getBoundingClientRect', {
      value: () => ({ left: 120, right: 130, top: 20, bottom: 36, width: 10, height: 16 }),
      configurable: true,
    });
    article.append(p1, p2);

    expect(
      resolveCurrentPrintPage(pageList, 0, article, stage, 'horizontal', true, 'rl'),
    ).toBe('2');

    // Scroll mode: pg2 is far below viewport, so pg1 wins
    Object.defineProperty(p1, 'getBoundingClientRect', {
      value: () => ({ left: 20, right: 30, top: 40, bottom: 56, width: 10, height: 16 }),
      configurable: true,
    });
    Object.defineProperty(p2, 'getBoundingClientRect', {
      value: () => ({ left: 20, right: 30, top: 900, bottom: 916, width: 10, height: 16 }),
      configurable: true,
    });
    expect(
      resolveCurrentPrintPage(pageList, 0, article, stage, 'horizontal', false, 'rl'),
    ).toBe('1');

    // Chapter without direct page-list entries inherits preceding chapter print page
    expect(
      resolveCurrentPrintPage(pageList, 1, article, stage, 'horizontal', false, 'rl'),
    ).toBe('2');
  });
});
