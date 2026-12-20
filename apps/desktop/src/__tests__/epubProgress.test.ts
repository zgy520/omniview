import { describe, expect, it } from 'vitest';
import {
  computeLinearBookProgress,
  estimateBookLocation,
  estimateRemainingMinutes,
  resolveCurrentPrintPage,
  resolveLinearBookRatio,
  resolveReadingTocItem,
} from '../components/epub/epubProgress';
import type { EpubTocItem } from '../types/epub';

describe('epubProgress', () => {
  it('tracks page turns in both writing directions without keeping an offscreen TOC target', () => {
    const entries: EpubTocItem[] = [
      { title: 'Part', level: 1, spine_index: 0, fragment: null, href: 'body.xhtml' },
      { title: 'Opening', level: 2, spine_index: 0, fragment: null, href: 'body.xhtml' },
      { title: 'Next', level: 2, spine_index: 0, fragment: 'next', href: 'body.xhtml' },
      { title: 'Missing', level: 2, spine_index: 0, fragment: 'gone', href: 'body.xhtml' },
    ];
    const stage = document.createElement('div');
    const article = document.createElement('article');
    const next = document.createElement('h2');
    next.id = 'next';
    article.append(next);
    stage.append(article);
    document.body.append(stage);
    stage.getBoundingClientRect = () => new DOMRect(0, 0, 600, 400);
    const resolve = (left: number, vertical: boolean) => {
      next.getBoundingClientRect = () => new DOMRect(left, 0, 40, 32);
      return resolveReadingTocItem(entries, article, stage, 'next', vertical ? 'vertical' : 'horizontal', true, 'rl');
    };
    try {
      expect(resolve(600, false)).toBe(entries[1]);
      expect(resolve(40, false)).toBe(entries[2]);
      expect(resolve(-800, false)).toBe(entries[2]);
      expect(resolve(-40, true)).toBe(entries[1]);
      expect(resolve(500, true)).toBe(entries[2]);
      expect(resolve(700, true)).toBe(entries[2]);
      expect(resolveReadingTocItem(entries, article, stage, 'gone', 'vertical', true, 'lr')).toBe(entries[1]);
    } finally {
      stage.remove();
    }
  });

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
  it('EPUB-01: resolveLinearBookRatio is the exact inverse across weights and boundaries', () => {
    // Empty / single chapter / non-finite targets.
    expect(resolveLinearBookRatio([], 0.5)).toEqual({ spineIndex: 0, intraRatio: 0 });
    expect(resolveLinearBookRatio([{ byte_len: 10 }], 0)).toEqual({ spineIndex: 0, intraRatio: 0 });
    expect(resolveLinearBookRatio([{ byte_len: 10 }], 1)).toEqual({ spineIndex: 0, intraRatio: 1 });
    expect(resolveLinearBookRatio([{ byte_len: 10 }], Number.NaN)).toEqual({
      spineIndex: 0,
      intraRatio: 0,
    });
    expect(computeLinearBookProgress([{ byte_len: 10 }], 0, Number.NaN).ratio).toBe(0);

    // Extreme weights: a 1-byte chapter beside a 10 MB chapter, non-linear head/tail.
    const spine = [
      { byte_len: 5000, linear: false },
      { byte_len: 1, linear: true },
      { byte_len: 10_000_000, linear: true },
      { byte_len: 5000, linear: false },
    ];
    expect(resolveLinearBookRatio(spine, 0)).toEqual({ spineIndex: 1, intraRatio: 0 });
    expect(resolveLinearBookRatio(spine, 1)).toEqual({ spineIndex: 2, intraRatio: 1 });
    const mid = resolveLinearBookRatio(spine, 0.5);
    expect(mid.spineIndex).toBe(2);
    expect(mid.intraRatio).toBeCloseTo(0.5, 5);

    // Round-trip: progress -> ratio -> progress is stable for sampled positions,
    // including zero-weight linear chapters (unreachable by scrub, ratio-preserving).
    const mixed = [
      { byte_len: 0, linear: true },
      { byte_len: 300, linear: true },
      { byte_len: 999, linear: false },
      { byte_len: 700, linear: true },
    ];
    for (const ratio of [0, 0.1, 0.3, 0.31, 0.65, 0.99, 1]) {
      const target = resolveLinearBookRatio(mixed, ratio);
      const back = computeLinearBookProgress(mixed, target.spineIndex, target.intraRatio);
      expect(back.ratio).toBeCloseTo(ratio, 10);
      expect(mixed[target.spineIndex].linear).not.toBe(false);
    }
    // All non-linear falls back to uniform weights in both directions.
    const allNonLinear = [{ linear: false }, { linear: false }, { linear: false }];
    expect(resolveLinearBookRatio(allNonLinear, 0.5)).toEqual({ spineIndex: 1, intraRatio: 0.5 });
    expect(computeLinearBookProgress(allNonLinear, 1, 0.5).ratio).toBeCloseTo(0.5, 10);
  });

});
