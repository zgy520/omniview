import { tabViewKey, type ViewRef } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import { formatResourceUriLocation } from './resourceUri';

/** Match literal names before ordered abbreviations; every term must match.
 * The caller omits the directory entirely in privacy mode. */
export function tabMatchScore(terms: readonly string[], title: string, directory?: string): number {
  const name = title.normalize('NFC').toLowerCase();
  const path = directory?.normalize('NFC').toLowerCase().replaceAll('\\', '/');
  let score = 0;
  for (const term of terms) {
    if (name === term) continue;
    if (name.startsWith(term)) score += 1;
    else if (name.includes(term)) score += 2;
    else if (path?.includes(term)) score += 3;
    else if (subsequence(name, term)) score += 4;
    else if (path && subsequence(path, term)) score += 5;
    else return Infinity;
  }
  return score;
}

function subsequence(value: string, term: string): boolean {
  let start = 0;
  for (const char of term) {
    const index = value.indexOf(char, start);
    if (index < 0) return false;
    start = index + char.length;
  }
  return true;
}

/** Only colliding names need directory hints. Count each directory once, even for duplicate views. */
export function tabDirectoryHints(tabs: readonly DocOpenResponse[]): Map<string, string> {
  const byTitle = new Map<string, Set<string>>();
  for (const { uri, metadata } of tabs) {
    const title = metadata.title;
    if (!byTitle.has(title)) byTitle.set(title, new Set());
    byTitle.get(title)!.add(uri);
  }
  const hints = new Map<string, string>();
  for (const uris of byTitle.values()) {
    if (uris.size < 2) continue;
    const parts = new Map<string, string[]>();
    for (const uri of uris) {
      const { directory } = formatResourceUriLocation(uri);
      if (directory) parts.set(uri, directory.split(/[\\/]/).filter(Boolean));
    }
    // Work from the leaf towards the root until each suffix is unique.
    let pending = [...parts.keys()];
    for (let depth = 1; pending.length; depth++) {
      const counts = new Map<string, number>();
      for (const uri of pending) {
        const path = parts.get(uri)!;
        const suffix = path.slice(-depth).join('/') || '/';
        hints.set(uri, suffix);
        counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
      }
      pending = pending.filter(uri => depth < parts.get(uri)!.length && counts.get(hints.get(uri)!)! > 1);
    }
  }
  return hints;
}

/** A CSS ellipsis on the prefix preserves the date/version and extension at the end.
 * Split at a grapheme boundary; a name that fits still displays in full. */
let graphemes: Intl.Segmenter | undefined;
export function tabNameParts(name: string): [string, string] {
  if (name.length < 10) return [name, ''];
  const ext = name.lastIndexOf('.');
  const length = ext > 0 ? Math.min(10, Math.max(6, name.length - ext + 5)) : 7;
  if (!Intl.Segmenter) return [name, ''];
  graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const split = graphemes.segment(name).containing(name.length - length)?.index ?? 0;
  return split > 1 ? [name.slice(0, split), name.slice(split)] : [name, ''];
}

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
