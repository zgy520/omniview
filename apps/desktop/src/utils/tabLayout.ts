import { tabViewKey, type ViewRef } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import { formatResourceUriLocation } from './resourceUri';

/** Match literal names before ordered abbreviations; every term must match.
 * The caller omits the directory entirely in privacy mode. */
export function tabMatchScore(terms: readonly string[], title: string, directory?: string, pathTerms?: string[]): number {
  const name = title.normalize('NFC').toLowerCase();
  const path = directory?.normalize('NFC').toLowerCase().replaceAll('\\', '/');
  let score = 0;
  for (const term of terms) {
    if (name === term) continue;
    if (name.startsWith(term)) score += 1;
    else if (name.includes(term)) score += 2;
    else if (path?.includes(term)) { score += 3; pathTerms?.push(term); }
    else if (subsequence(name, term)) score += 4;
    else if (path && subsequence(path, term)) { score += 5; pathTerms?.push(term); }
    else return Infinity;
  }
  return score;
}

function subsequence(value: string, term: string, hit?: (index: number) => void): boolean {
  let start = 0;
  for (const char of term) {
    const index = value.indexOf(char, start);
    if (index < 0) return false;
    hit?.(index);
    start = index + char.length;
  }
  return true;
}

export interface TabDirectoryHint {
  suffix: string;
  /** First distinguishing character, even inside a long directory name. */
  difference: number;
}

/** Only colliding names need directory hints. Count each directory once, even for duplicate views. */
export function tabDirectoryHints(tabs: readonly DocOpenResponse[]): Map<string, TabDirectoryHint> {
  const byTitle = new Map<string, Set<string>>();
  for (const { uri, metadata } of tabs) {
    const title = metadata.title;
    if (!byTitle.has(title)) byTitle.set(title, new Set());
    byTitle.get(title)!.add(uri);
  }
  const hints = new Map<string, TabDirectoryHint>();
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
        hints.set(uri, { suffix, difference: 0 });
        counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
      }
      pending = pending.filter(uri => depth < parts.get(uri)!.length && counts.get(hints.get(uri)!.suffix)! > 1);
    }
    // In prefix order the longest shared prefix is always with an adjacent string.
    // This is a character comparison, not the display order of the tabs.
    const peers = [...parts.keys()].map(uri => hints.get(uri)!).sort((a, b) =>
      a.suffix < b.suffix ? -1 : a.suffix > b.suffix ? 1 : 0);
    for (let i = 1; i < peers.length; i++) {
      const a = peers[i - 1], b = peers[i];
      let n = 0;
      while (n < a.suffix.length && a.suffix[n] !== '/' && a.suffix[n] === b.suffix[n]) n++;
      a.difference = Math.max(a.difference, n);
      b.difference = n;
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
  // Too little in front to stand for the name: leave it whole.
  return split > 3 ? [name.slice(0, split), name.slice(split)] : [name, ''];
}

interface PathPart {
  text: string;
  difference?: number;
  match?: number;
}

/** Keep both ends of a long component, plus context around an internal match or difference. */
function shortenPart(part: PathPart, chars: string[], limit: number): string {
  if (chars.length <= limit) return part.text;
  const keep = new Set([0, chars.length - 1]);
  // Spend the first few characters on the surrounding token (e.g. Q100), rather
  // than the common ends of the component. Then expand both ends as well.
  const targets = [part.match, part.difference].filter((i): i is number => i !== undefined);
  for (let radius = 0; keep.size < limit; radius++) {
    for (const i of targets) {
      if (i - radius >= 0 && keep.size < limit) keep.add(i - radius);
      if (i + radius < chars.length && keep.size < limit) keep.add(i + radius);
    }
    const edge = radius - (targets.length ? 3 : 0);
    if (edge >= 1 && keep.size < limit) keep.add(edge);
    if (edge >= 1 && keep.size < limit) keep.add(chars.length - edge - 1);
  }
  let previous = -1, text = '';
  for (const index of [...keep].sort((a, b) => a - b)) {
    if (index > previous + 1) text += '…';
    text += chars[index];
    previous = index;
  }
  return text;
}

/** Fit whole directory levels first. Keep the matching and distinguishing levels even
 * when a shared suffix alone is wider than the row. Only the picker uses this projection. */
export function pickerPath(directory: string, hint: TabDirectoryHint | undefined, terms: readonly string[],
  fits: (text: string) => boolean): PathPart[] {
  const separator = directory.includes('\\') ? '\\' : '/';
  const parts: PathPart[] = directory.split(separator).map(text => ({ text }));
  const last = parts.length - 1;
  if (hint) {
    const depth = hint.suffix.split('/').length;
    const index = parts.length - depth - (parts[last].text ? 0 : 1);
    if (parts[index]?.text) parts[index].difference = hint.difference;
  }
  if (terms.length) {
    const folded = parts.map(p => p.text.normalize('NFC').toLowerCase());
    const path = folded.join('/');
    const mark = (offset: number) => {
      for (let i = 0; offset >= 0 && i < folded.length; i++) {
        if (offset < folded[i].length) {
          parts[i].match ??= offset;
          return;
        }
        offset -= folded[i].length + 1;
      }
    };
    for (const term of terms) {
      const start = path.lastIndexOf(term);
      if (start < 0) subsequence(path, term, mark);
      else {
        let offset = start;
        for (const level of term.split('/')) {
          if (level) mark(offset + Math.floor(level.length / 2));
          offset += level.length + 1;
        }
      }
    }
  }

  const join = (items: PathPart[]) => items.map(p => p.text).join(separator);
  const display = (items: PathPart[]) => items.map(({ text, match, difference }, i) => ({
    text: (i ? separator : '') + text, match, difference,
  }));
  if (fits(directory)) return display(parts);

  const tail = (start: number) => {
    const result: PathPart[] = [];
    let skipped = false;
    parts.forEach((part, i) => {
      if (i < start && part.difference === undefined && part.match === undefined) {
        if (!skipped) result.push({ text: '…' });
        skipped = true;
      } else {
        skipped = false;
        result.push(part);
      }
    });
    return result;
  };
  const required = tail(last);
  if (fits(join(required))) {
    let start = last;
    while (start > 1 && fits(join(tail(start - 1)))) start--;
    return display(tail(start));
  }

  // Switch from UTF-16 offsets to graphemes only for overlong mandatory levels.
  if (Intl.Segmenter) graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const split = required.map(part => {
    const chars = graphemes ? Array.from(graphemes.segment(part.text), g => g.segment) : Array.from(part.text);
    const index = (offset?: number) => {
      if (offset === undefined) return;
      let i = 0;
      while (i < chars.length - 1 && offset >= chars[i].length) offset -= chars[i++].length;
      return i;
    };
    return { ...part, chars, match: index(part.match), difference: index(part.difference) };
  });
  const compact = (limit: number) => split.map(p => ({ ...p, text: shortenPart(p, p.chars, limit) }));
  let low = 3, high = Math.max(...split.map(p => p.chars.length));
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(join(compact(mid)))) low = mid;
    else high = mid - 1;
  }
  return display(compact(low));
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
