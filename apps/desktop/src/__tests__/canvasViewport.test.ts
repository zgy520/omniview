import { afterEach, describe, expect, it } from 'vitest';
import { edgePanSpeed, scrollerUnder, wheelZoomFactor } from '../components/canvas/canvasViewport';

describe('wheel zoom', () => {
  it('takes a notch of a mouse wheel as a fifth, whatever the display scale reports', () => {
    for (const notch of [80, 100, 120]) {
      expect(wheelZoomFactor(-notch)).toBeGreaterThan(1.15);
      expect(wheelZoomFactor(-notch)).toBeLessThan(1.25);
      expect(wheelZoomFactor(notch) * wheelZoomFactor(-notch)).toBeCloseTo(1);
    }
  });

  it('adds up notches that arrive together and never leaps', () => {
    expect(wheelZoomFactor(-200)).toBeCloseTo(wheelZoomFactor(-100) ** 2);
    expect(wheelZoomFactor(-5000)).toBeLessThan(1.6);
  });

  it('follows the small steps of a pinch', () => {
    expect(wheelZoomFactor(-4)).toBeCloseTo(Math.exp(0.02));
    expect(wheelZoomFactor(-0.5)).toBeGreaterThan(1);
    expect(wheelZoomFactor(0)).toBe(1);
  });
});

describe('what a wheel scrolls', () => {
  afterEach(() => document.body.replaceChildren());

  function box(size: { w?: number; h?: number }, css: string, at: { left?: number; top?: number } = {}) {
    const el = document.createElement('div');
    el.style.cssText = css;
    Object.defineProperties(el, {
      clientWidth: { value: 100 }, clientHeight: { value: 100 },
      scrollWidth: { value: size.w ?? 100 }, scrollHeight: { value: size.h ?? 100 },
      scrollLeft: { value: at.left ?? 0 }, scrollTop: { value: at.top ?? 0 },
    });
    return el;
  }
  const inside = (el: HTMLElement) => {
    const stage = document.createElement('div');
    const leaf = document.createElement('span');
    el.append(leaf);
    stage.append(el);
    document.body.append(stage);
    return [leaf, stage] as const;
  };

  it('is a card only while it can go further that way', () => {
    const card = box({ h: 300 }, 'overflow-y: auto', { top: 200 });
    const [leaf, stage] = inside(card);
    expect(scrollerUnder(leaf, stage, 0, 40)).toBeNull();
    expect(scrollerUnder(leaf, stage, 0, -40)).toBe(card);
    expect(scrollerUnder(leaf, stage, 40, 0)).toBeNull();
    expect(scrollerUnder(stage, stage, 0, -40)).toBeNull();
  });

  it('is wide code for sideways movement only, also from right to left', () => {
    const code = box({ w: 400 }, 'overflow-x: auto; overflow-y: hidden');
    const [leaf, stage] = inside(code);
    expect(scrollerUnder(leaf, stage, 40, 0)).toBe(code);
    expect(scrollerUnder(leaf, stage, 0, 40)).toBeNull();
    const rtl = box({ w: 400 }, 'overflow-x: auto; direction: rtl');
    const [inner, outer] = inside(rtl);
    expect(scrollerUnder(inner, outer, 40, 0)).toBeNull();
    expect(scrollerUnder(inner, outer, -40, 0)).toBe(rtl);
  });

  it('is never something that merely hides what does not fit', () => {
    const [leaf, stage] = inside(box({ h: 300 }, 'overflow: hidden'));
    expect(scrollerUnder(leaf, stage, 0, 40)).toBeNull();
  });
});

describe('panning at the edge during a drag', () => {
  const area = { left: 100, top: 50, right: 1100, bottom: 650 };
  const middle = { x: 600, y: 300 };

  it('goes towards the edge, faster the closer, and no faster outside', () => {
    expect(edgePanSpeed(area, middle, { x: 700, y: 400 })).toEqual({ x: 0, y: 0 });
    const near = edgePanSpeed(area, middle, { x: 1070, y: 300 }).x;
    const nearer = edgePanSpeed(area, middle, { x: 1095, y: 300 }).x;
    expect(near).toBeGreaterThan(0);
    expect(nearer).toBeGreaterThan(near);
    expect(edgePanSpeed(area, middle, { x: 5000, y: 300 }).x).toBe(edgePanSpeed(area, middle, { x: 1100, y: 300 }).x);
    expect(edgePanSpeed(area, middle, { x: 105, y: 645 })).toEqual({ x: expect.any(Number), y: expect.any(Number) });
    expect(edgePanSpeed(area, middle, { x: 105, y: 300 }).x).toBeLessThan(0);
  });

  it('leaves the page alone when a drag starts at the edge and goes elsewhere', () => {
    const start = { x: 1090, y: 300 };
    expect(edgePanSpeed(area, start, { x: 1094, y: 300 }).x).toBe(0);
    expect(edgePanSpeed(area, start, { x: 1075, y: 300 }).x).toBe(0);
    expect(edgePanSpeed(area, start, { x: 1099, y: 300 }).x).toBeGreaterThan(0);
  });

  it('does nothing before the page has a size', () => {
    expect(edgePanSpeed({ left: 0, top: 0, right: 0, bottom: 0 }, middle, { x: 900, y: 900 })).toEqual({ x: 0, y: 0 });
  });
});
