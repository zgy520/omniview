import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { prefersReducedMotion } from '../utils/motion';

type Direction = 'left' | 'right';
type Motion = { kind: 'page'; target: number; from: number; start: number; duration: number }
  | { kind: 'hold'; sign: number; start: number; last: number; position: number };

/** Physical coordinates throughout: WebView2 scrollLeft runs from -limit to 0 in RTL. */
export function useTabStripScroll(activeKey: string | null, count: number, rtl: boolean) {
  const stripRef = useRef<HTMLDivElement>(null);
  const regularZoneRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState({ canStart: false, canEnd: false });
  const edges = useRef(overflow);
  const hasOverflow = overflow.canStart || overflow.canEnd;
  const motion = useRef<Motion | null>(null);
  const frame = useRef<number | null>(null);
  const revealFrame = useRef<number | null>(null);
  const browsing = useRef(false);
  const closeWidths = useRef<Map<Element, number> | null>(null);
  const closeOffset = useRef(0);
  const releaseWidths = useCallback(() => {
    if (!closeWidths.current) return;
    for (const node of closeWidths.current.keys()) {
      if (node instanceof HTMLElement) node.style.removeProperty('flex');
    }
    closeWidths.current = null;
    stripRef.current?.style.removeProperty('--ov-tab-close-space');
  }, []);

  const recomputeOverflow = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const { scrollLeft, clientWidth, scrollWidth } = el;
    // Include both arrows: they must not keep themselves visible when the tabs fit.
    const overflowing = scrollWidth > (regularZoneRef.current?.clientWidth || clientWidth) + 1;
    const x = Math.abs(scrollLeft);
    const limit = scrollWidth - clientWidth;
    const canStart = overflowing && x > 1;
    const canEnd = overflowing && x < limit - 1;
    if (edges.current.canStart !== canStart || edges.current.canEnd !== canEnd) {
      edges.current = { canStart, canEnd };
      setOverflow(edges.current);
    }
    // The thumb is the only per-frame visual update. Don't reconcile the tab tree.
    if (thumbRef.current && limit > 0) {
      const fraction = Math.max(0.1, clientWidth / scrollWidth);
      thumbRef.current.style.width = `${fraction * 100}%`;
      thumbRef.current.style.transform = `translateX(${scrollLeft / limit * (1 / fraction - 1) * 100}%)`;
    }
  }, []);

  const stop = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    motion.current = null;
  }, []);

  const takeOver = useCallback(() => {
    browsing.current = true;
    if (revealFrame.current !== null) cancelAnimationFrame(revealFrame.current);
    revealFrame.current = null;
    stop();
  }, [stop]);

  const move = useCallback((position: number) => {
    const strip = stripRef.current;
    if (!strip) return false;
    const limit = Math.max(0, strip.scrollWidth - strip.clientWidth);
    const next = rtl ? Math.max(-limit, Math.min(0, position)) : Math.min(limit, Math.max(0, position));
    strip.scrollLeft = next;
    recomputeOverflow();
    return next === position;
  }, [recomputeOverflow, rtl]);

  const run = useCallback((next: Motion) => {
    motion.current = next;
    const tick = () => {
      const now = performance.now();
      const current = motion.current;
      if (!current) return;
      const elapsed = Math.max(0, now - current.start);
      if (current.kind === 'hold') {
        const speed = Math.min(1200, 450 + elapsed);
        current.position += current.sign * speed * Math.max(0, Math.min(40, now - current.last)) / 1000;
        current.last = now;
        if (!move(current.position)) return stop();
      } else {
        const t = Math.min(1, elapsed / current.duration);
        const x = current.target + (current.from - current.target) * (1 - t) ** 3;
        if (!move(x) || t === 1) return stop();
      }
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  }, [move, stop]);

  const scrollBy = useCallback((delta: number, duration: number) => {
    const strip = stripRef.current;
    if (!strip) return;
    releaseWidths();
    const from = strip.scrollLeft;
    const prev = motion.current;
    // Consecutive clicks accumulate; reversing starts at the visible position.
    const base = prev?.kind === 'page' && (prev.target - from) * delta > 0 ? prev.target : from;
    takeOver();
    const limit = strip.scrollWidth - strip.clientWidth;
    const target = rtl ? Math.max(-limit, Math.min(0, base + delta)) : Math.min(limit, Math.max(0, base + delta));
    if (!duration || prefersReducedMotion()) move(target);
    else if (target !== from) run({ kind: 'page', from, target, start: performance.now(), duration });
  }, [move, rtl, run, takeOver, releaseWidths]);

  const scrollTabs = useCallback((direction: Direction, holding: boolean) => {
    const strip = stripRef.current;
    if (!strip) return;
    const sign = direction === 'left' ? -1 : 1;
    releaseWidths();
    if (holding) {
      takeOver();
      const now = performance.now();
      run({ kind: 'hold', sign, start: now, last: now, position: strip.scrollLeft });
    } else {
      const width = strip.clientWidth;
      const tab = strip.scrollWidth / Math.max(1, strip.childElementCount);
      const step = Math.round(Math.max(width / 2, (Math.floor(width / tab) - 1) * tab));
      scrollBy(sign * step, 160);
    }
  }, [run, scrollBy, takeOver, releaseWidths]);

  const releaseHold = useCallback(() => {
    if (motion.current?.kind === 'hold') stop();
  }, [stop]);

  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const wheel = (e: WheelEvent) => {
      if (closeWidths.current) {
        releaseWidths();
        recomputeOverflow();
      }
      if (e.ctrlKey || e.metaKey || strip.scrollWidth <= strip.clientWidth + 1) return;
      if (Math.abs(e.deltaX) >= Math.abs(e.deltaY)) {
        takeOver(); // Native horizontal trackpad scrolling, including inertia.
        return;
      }
      e.preventDefault();
      const pixels = e.deltaY * (e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? strip.clientWidth : 1);
      // Fine pixel input already comes in a continuous stream, unlike wheel detents.
      scrollBy(rtl ? -pixels : pixels, e.deltaMode === 0 && Math.abs(pixels) < 48 ? 0 : 110);
    };
    strip.addEventListener('wheel', wheel, { passive: false });
    strip.addEventListener('pointerdown', takeOver);
    window.addEventListener('blur', stop);
    return () => {
      strip.removeEventListener('wheel', wheel);
      strip.removeEventListener('pointerdown', takeOver);
      window.removeEventListener('blur', stop);
      stop();
    };
  }, [rtl, scrollBy, stop, takeOver, releaseWidths, recomputeOverflow]);

  // During a run of pointer closes keep the next close target under the cursor,
  // even at the end where the browser would otherwise clamp scrollLeft immediately.
  const prepareClose = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const strip = stripRef.current;
    if (!strip || !(event.target instanceof Element)) return;
    const tab = event.target.closest('.ov-tab');
    if (!tab || (event.button !== 1 && (event.button !== 0 || !event.target.closest('[data-tab-no-drag]')))) return;
    if (!tab.nextElementSibling) {
      releaseWidths();
      return;
    }
    takeOver();
    if (closeWidths.current) return;
    closeOffset.current = strip.scrollLeft;
    const widths = new Map(Array.from(strip.children, child => [child, child.getBoundingClientRect().width]));
    for (const [node, width] of widths) {
      if (width && node instanceof HTMLElement) node.style.flex = `0 0 ${width}px`;
    }
    closeWidths.current = widths;
  }, [takeOver, releaseWidths]);

  useLayoutEffect(() => {
    const strip = stripRef.current;
    const widths = closeWidths.current;
    if (!strip || !widths) return;
    if (!count || Array.from(strip.children).some(node => !widths.has(node))) {
      releaseWidths();
      return;
    }
    // Preserve slots, not file widths: a short name may follow a long one.
    const slots = Array.from(widths.values());
    Array.from(strip.children).forEach((node, index) => {
      if (node instanceof HTMLElement && slots[index]) node.style.flex = `0 0 ${slots[index]}px`;
    });
    // Reserve only the space necessary to prevent the current viewport from clamping.
    const remaining = slots.slice(0, count).reduce((sum, width) => sum + width, 0);
    const space = Math.max(0, Math.abs(closeOffset.current) + strip.clientWidth - remaining);
    strip.style.setProperty('--ov-tab-close-space', `${space}px`);
    strip.scrollLeft = closeOffset.current;
  }, [count, releaseWidths]);

  const reveal = useCallback(() => {
    const strip = stripRef.current;
    // UI-05: during a run of pointer closes the strip position is owned by
    // the close sequence; aligning the newly active tab here made closing
    // the active tab jump. finishClose/revealSelection release first.
    if (!strip || browsing.current || closeWidths.current) return;
    const target = strip.querySelector<HTMLElement>('[data-active="true"]');
    if (!target) return;
    const viewport = strip.getBoundingClientRect(), tab = target.getBoundingClientRect();
    if (viewport.width <= 0 || tab.width <= 0) return;
    if (tab.right > viewport.right + 0.5) strip.scrollLeft += Math.ceil(tab.right - viewport.right);
    else if (tab.left < viewport.left - 0.5) strip.scrollLeft -= Math.ceil(viewport.left - tab.left);
    recomputeOverflow();
  }, [recomputeOverflow]);

  const finishClose = useCallback(() => {
    if (!closeWidths.current) return;
    releaseWidths();
    browsing.current = false;
    recomputeOverflow();
    reveal();
  }, [releaseWidths, recomputeOverflow, reveal]);

  const revealSelection = useCallback(() => {
    stop();
    releaseWidths();
    browsing.current = false;
    reveal();
  }, [stop, reveal, releaseWidths]);

  useLayoutEffect(() => {
    window.addEventListener('blur', finishClose);
    window.addEventListener('resize', finishClose);
    return () => {
      window.removeEventListener('blur', finishClose);
      window.removeEventListener('resize', finishClose);
    };
  }, [finishClose]);

  // A new selection owns the viewport. Background changes never reclaim it from the user.
  // Exception: closing the active tab mid-run must not reclaim it either —
  // the next close target stays under the cursor until finishClose. That
  // passive switch arrives in the same commit as the tab count dropping;
  // an active switch (shortcut, Ctrl+Tab, search pick, click) during a close
  // run changes the selection without shrinking the strip, and must end the
  // run and reveal its target immediately.
  const prevCommit = useRef({ activeKey, count });
  useLayoutEffect(() => {
    // Count-only change (background close/open): selection did not move.
    if (activeKey === prevCommit.current.activeKey) {
      if (closeWidths.current) browsing.current = true;
      return;
    }
    stop();
    const passiveCloseSwitch = count < prevCommit.current.count;
    if (closeWidths.current && passiveCloseSwitch) {
      browsing.current = true;
      return;
    }
    if (closeWidths.current) releaseWidths();
    browsing.current = !activeKey;
    if (!activeKey) return;
    reveal();
    revealFrame.current = requestAnimationFrame(reveal);
    return () => {
      if (revealFrame.current !== null) cancelAnimationFrame(revealFrame.current);
    };
  }, [activeKey, count, reveal, stop, releaseWidths]);

  // Recorded after the selection effect so it always compares against the
  // previous commit, including count-only changes (background closes).
  useLayoutEffect(() => {
    prevCommit.current = { activeKey, count };
  });

  useLayoutEffect(() => {
    const strip = stripRef.current;
    recomputeOverflow();
    if (!strip || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      recomputeOverflow();
      reveal();
    });
    observer.observe(strip);
    return () => observer.disconnect();
  }, [count, hasOverflow, recomputeOverflow, reveal]);

  return { stripRef, regularZoneRef, thumbRef, overflow, hasOverflow, recomputeOverflow,
    scrollTabs, releaseHold, takeOver, prepareClose, finishClose, revealSelection };
}
