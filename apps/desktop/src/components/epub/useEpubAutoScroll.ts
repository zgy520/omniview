import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { engineClient } from '../../services/engineClient';
import { EPUB_FRAME_WHEEL_EVENT } from './epubFrameDocument';

/**
 * EPUB-02 auto-scroll reading.
 *
 * Drives the reading stage's scrollTop from requestAnimationFrame at a fixed
 * pixels-per-second rate per speed step. Any manual input (wheel, pointer,
 * key, touch via pointerdown), window blur / hidden, reduced-motion, chapter
 * end, or leaving the eligible layout stops it immediately; the reader
 * restarts it explicitly. The chosen speed is a global reader preference.
 */

export const EPUB_AUTOSCROLL_PREFS_KEY = 'epub_autoscroll_prefs';
export const EPUB_AUTOSCROLL_SPEEDS = [1, 2, 3, 4, 5] as const;
export const EPUB_AUTOSCROLL_DEFAULT_SPEED = 2;
/** Base rate at 1x; step n scrolls at n times this. */
export const EPUB_AUTOSCROLL_BASE_PX_PER_SEC = 24;

export function clampAutoScrollSpeed(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return EPUB_AUTOSCROLL_DEFAULT_SPEED;
  return Math.min(5, Math.max(1, Math.round(n)));
}

export function autoScrollPxPerSec(speed: number): number {
  return EPUB_AUTOSCROLL_BASE_PX_PER_SEC * clampAutoScrollSpeed(speed);
}

interface UseEpubAutoScrollOptions {
  stageRef: RefObject<HTMLDivElement | null>;
  /** Layout guard: horizontal scroll layout of a reflowable chapter only. */
  enabled: boolean;
  docId: number;
  spineIndex: number;
  /**
   * Stop when the chapter changes. False in continuous-chapters mode, where
   * passive chapter crossings are the point and only the book end stops;
   * explicit jumps there are preceded by manual input, which stops anyway.
   */
  stopOnSpineChange: boolean;
}

const MODIFIER_ONLY_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);

function isAutoScrollControl(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('[data-testid="epub-autoscroll-toggle"],[data-testid="epub-autoscroll-speed"]') !==
      null
  );
}

export function useEpubAutoScroll({
  stageRef,
  enabled,
  docId,
  spineIndex,
  stopOnSpineChange,
}: UseEpubAutoScrollOptions) {
  const [active, setActive] = useState(false);
  const [speed, setSpeedState] = useState<number>(EPUB_AUTOSCROLL_DEFAULT_SPEED);
  const rafRef = useRef<number | null>(null);
  const speedTouchedRef = useRef(false);

  const stop = useCallback(() => {
    setActive(false);
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const toggle = useCallback(() => {
    setActive((prev) => !prev);
  }, []);

  const setSpeed = useCallback((next: number) => {
    const clamped = clampAutoScrollSpeed(next);
    speedTouchedRef.current = true;
    setSpeedState(clamped);
    const maybeSet = engineClient.prefsSet?.(EPUB_AUTOSCROLL_PREFS_KEY, { speed: clamped });
    if (maybeSet && typeof maybeSet.catch === 'function') {
      void maybeSet.catch(() => {});
    }
  }, []);

  // Hydrate the persisted speed once; a choice made before the read resolves wins.
  useEffect(() => {
    let cancelled = false;
    const maybePromise = engineClient.prefsGet?.(EPUB_AUTOSCROLL_PREFS_KEY);
    if (!maybePromise || typeof maybePromise.then !== 'function') return undefined;
    void maybePromise
      .then((raw) => {
        if (cancelled || speedTouchedRef.current) return;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          setSpeedState(clampAutoScrollSpeed((raw as { speed?: unknown }).speed));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Leaving the document, the chapter (single-chapter mode), or the eligible
  // layout stops auto-scroll; it never resumes on its own.
  useEffect(() => {
    stop();
  }, [docId, enabled, stop]);
  useEffect(() => {
    if (stopOnSpineChange) stop();
  }, [spineIndex, stopOnSpineChange, stop]);

  useEffect(() => {
    if (!active || !enabled) return undefined;

    const motionQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    if (motionQuery?.matches) {
      stop();
      return undefined;
    }
    const onMotionChange = (e: MediaQueryListEvent) => {
      if (e.matches) stop();
    };
    motionQuery?.addEventListener?.('change', onMotionChange);

    const stopOnUser = (e: Event) => {
      // The toggle/speed controls themselves must stay usable while running:
      // a keyboard Space on the focused toggle would otherwise stop on
      // keydown and the click would immediately restart it.
      if (isAutoScrollControl(e.target)) return;
      if (e instanceof KeyboardEvent && MODIFIER_ONLY_KEYS.has(e.key)) return;
      stop();
    };
    const stopOnHidden = () => {
      if (document.hidden) stop();
    };
    window.addEventListener('wheel', stopOnUser, { passive: true, capture: true });
    window.addEventListener(EPUB_FRAME_WHEEL_EVENT, stopOnUser);
    window.addEventListener('pointerdown', stopOnUser, { passive: true, capture: true });
    window.addEventListener('keydown', stopOnUser, true);
    window.addEventListener('blur', stop);
    document.addEventListener('visibilitychange', stopOnHidden);

    const pxPerSec = autoScrollPxPerSec(speed);
    let lastTs = 0;
    // Sub-pixel remainder: at 1x a frame moves 0.4px, and assigning fractional
    // scrollTop can round away entirely, so accumulate and apply whole pixels.
    let carry = 0;
    const step = (ts: number) => {
      const stage = stageRef.current;
      if (!stage) {
        rafRef.current = null;
        return;
      }
      const dt = lastTs > 0 ? Math.min(64, ts - lastTs) : 16;
      lastTs = ts;
      const maxTop = Math.max(0, stage.scrollHeight - stage.clientHeight);
      if (maxTop <= 0 || stage.scrollTop >= maxTop) {
        stop();
        return;
      }
      carry += pxPerSec * (dt / 1000);
      const whole = Math.floor(carry);
      if (whole > 0) {
        carry -= whole;
        const next = Math.min(maxTop, stage.scrollTop + whole);
        stage.scrollTop = next;
        // Stop on the computed landing, not the read-back: fractional
        // scrollTop can round down and would otherwise spin at the end.
        if (next >= maxTop) {
          stop();
          return;
        }
      }
      rafRef.current = window.requestAnimationFrame(step);
    };
    rafRef.current = window.requestAnimationFrame(step);
    return () => {
      window.removeEventListener('wheel', stopOnUser, true);
      window.removeEventListener(EPUB_FRAME_WHEEL_EVENT, stopOnUser);
      window.removeEventListener('pointerdown', stopOnUser, true);
      window.removeEventListener('keydown', stopOnUser, true);
      window.removeEventListener('blur', stop);
      document.removeEventListener('visibilitychange', stopOnHidden);
      motionQuery?.removeEventListener?.('change', onMotionChange);
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [active, enabled, speed, stageRef, stop]);

  return { active, speed, toggle, stop, setSpeed };
}
