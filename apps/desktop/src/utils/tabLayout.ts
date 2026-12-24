import { tabViewKey, type ViewRef } from '../store/appStore';

/** Keep pinned tabs outside the scroller. The reserved budget includes the
 * overflow control, and never consumes the ordinary active tab's space. */
export function planPinnedTabs(
  pinned: readonly ViewRef[], availableWidth: number, active: ViewRef | null,
): { visible: ViewRef[]; hidden: ViewRef[]; width: number } {
  if (!pinned.length) return { visible: [], hidden: [], width: 0 };
  // Width is unknown until the bar is attached (also the jsdom fallback).
  const total = availableWidth > 0 ? availableWidth : 1200;
  const budget = Math.max(0, Math.floor(Math.min(total * 0.4 - 3, total - 180)));
  const min = 72;
  const overflowWidth = 48;
  const gap = 2;
  const allFit = pinned.length * (min + gap) <= budget;
  let count = allFit ? pinned.length : Math.max(0, Math.floor((budget - overflowWidth - gap) / (min + gap)));
  count = Math.min(count, pinned.length);
  const visible = pinned.slice(0, count);
  const activeKey = active && tabViewKey(active);
  const activePinned = pinned.find(ref => tabViewKey(ref) === activeKey);
  if (count > 0 && activePinned && !visible.some(ref => tabViewKey(ref) === activeKey)) {
    visible[count - 1] = activePinned;
  }
  const keys = new Set(visible.map(tabViewKey));
  return {
    visible,
    hidden: pinned.filter(ref => !keys.has(tabViewKey(ref))),
    width: count > 0 ? Math.min(128, Math.max(min, Math.floor((budget - (allFit ? 0 : overflowWidth + gap)) / count) - gap)) : 0,
  };
}
