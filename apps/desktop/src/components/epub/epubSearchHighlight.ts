import { advancePastZeroLengthMatch } from '../../utils/userRegex';

const BLOCK_BREAK_TAGS = new Set([
  'P',
  'BR',
  'DIV',
  'LI',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'TR',
  'TD',
  'TH',
  'BLOCKQUOTE',
  'PRE',
]);

interface CharMapEntry {
  node: Text | null;
  /** Image element for alt/title text (EPUB-07); ranges select the image. */
  anchor?: HTMLElement;
  start: number;
  end: number;
}

interface NodeSliceMark {
  start: number;
  end: number;
  occIndex: number;
}

export interface EpubHighlightMatch {
  blockIndex: number;
  occIndex: number;
  ranges: Range[];
  anchorNode: Node;
}

export interface EpubSearchHighlightResult {
  mode: 'css-highlight' | 'dom-mark';
  matchCount: number;
  activeRange: Range | null;
  activeElement: HTMLElement | null;
  /** True when matches exceeded the highlight cap and some are unshown. */
  truncated: boolean;
  /** False when an active hit was requested but is beyond the cap (or
   * absent); the first match is never silently marked active instead. */
  activeFound: boolean;
}

const MAX_HIGHLIGHT_MATCHES = 10_000;
const MAX_DOM_MARKS = 500;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isCjkScriptChar(ch: string): boolean {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return false;
  return (
    (cp >= 0x3040 && cp <= 0x309f) || // Hiragana
    (cp >= 0x30a0 && cp <= 0x30ff) || // Katakana
    (cp >= 0x3100 && cp <= 0x312f) || // Bopomofo
    (cp >= 0x3130 && cp <= 0x318f) || // Hangul Compatibility Jamo
    (cp >= 0x31f0 && cp <= 0x31ff) || // Katakana Phonetic Extensions
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Unified Ideographs Extension A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
    (cp >= 0x1100 && cp <= 0x11ff) || // Hangul Jamo
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xff65 && cp <= 0xff9f) || // Halfwidth Katakana
    (cp >= 0x20000 && cp <= 0x2fa1f) // CJK Extensions B..F & Compatibility Supplement
  );
}

function isCjkJoinChar(ch: string): boolean {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return false;
  return (
    isCjkScriptChar(ch) ||
    (cp >= 0x3001 && cp <= 0x303f) ||
    (cp >= 0xff01 && cp <= 0xff60)
  );
}

/**
 * Case-insensitive search folding (EPUB-07), mirrored exactly from the
 * Rust engine (`search.rs::fold_search_char`) so occurrence indices agree:
 * fullwidth ASCII, hiragana/katakana equivalence, halfwidth katakana
 * (including voicing marks), and Latin diacritic stripping. Folding may
 * expand (ß→ss) or drop (combining marks) characters, so callers map
 * folded offsets back through the returned index map.
 */
const DIACRITIC_FOLD: Record<string, string> = {};
for (const [base, chars] of Object.entries({
  a: 'àáâãäåāăąǎȁȃạảấầẩẫậắằẳẵặ',
  ae: 'æ',
  c: 'çćĉċč',
  d: 'ďđð',
  e: 'èéêëēĕėęěȅȇẹẻẽếềểễệ',
  g: 'ĝğġģ',
  h: 'ĥħ',
  i: 'ìíîïĩīĭįıịỉ',
  j: 'ĵ',
  k: 'ķ',
  l: 'ĺļľŀł',
  n: 'ñńņňŋ',
  o: 'òóôõöøōŏőǒȍȏọỏốồổỗộớờởỡợơ',
  oe: 'œ',
  r: 'ŕŗřȑȓ',
  s: 'śŝşšș',
  ss: 'ß',
  t: 'ţťŧț',
  th: 'þ',
  u: 'ùúûüũūŭůűųǔȕȗụủứừửữựư',
  w: 'ŵ',
  y: 'ýÿŷỳỵỷỹ',
  z: 'źżž',
})) {
  for (const ch of chars) DIACRITIC_FOLD[ch] = base;
}

const HALFWIDTH_KANA =
  'をぁぃぅぇぉゃゅょっーあいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわん';
const VOICED_KANA: Record<string, string> = {
  う: 'ゔ', か: 'が', き: 'ぎ', く: 'ぐ', け: 'げ', こ: 'ご',
  さ: 'ざ', し: 'じ', す: 'ず', せ: 'ぜ', そ: 'ぞ',
  た: 'だ', ち: 'ぢ', つ: 'づ', て: 'で', と: 'ど',
  は: 'ば', ひ: 'び', ふ: 'ぶ', へ: 'べ', ほ: 'ぼ',
};
const HANDAKUTEN_KANA: Record<string, string> = {
  は: 'ぱ', ひ: 'ぴ', ふ: 'ぷ', へ: 'ぺ', ほ: 'ぽ',
};

/** Append the folded form of one already-lowercased char; false = dropped. */
function foldSearchChar(ch: string, out: string[]): boolean {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return false;
  if (cp >= 0xff01 && cp <= 0xff5e) {
    out.push(String.fromCodePoint(cp - 0xfee0));
  } else if (cp === 0x3000) {
    out.push(' ');
  } else if (cp >= 0xff66 && cp <= 0xff9d) {
    out.push(HALFWIDTH_KANA[cp - 0xff66]);
  } else if (cp === 0xff9e || cp === 0xff9f || cp === 0x3099 || cp === 0x309a) {
    const handakuten = cp === 0xff9f || cp === 0x309a;
    const table = handakuten ? HANDAKUTEN_KANA : VOICED_KANA;
    const last = out[out.length - 1];
    if (last !== undefined && table[last]) {
      out[out.length - 1] = table[last];
      return false;
    }
    out.push(handakuten ? '゜' : '゛');
  } else if (cp >= 0x30a1 && cp <= 0x30f6) {
    out.push(String.fromCodePoint(cp - 0x60));
  } else if (cp >= 0x30f7 && cp <= 0x30fa) {
    out.push(['わ', 'ゐ', 'ゑ', 'を'][cp - 0x30f7]);
  } else if (cp >= 0x0300 && cp <= 0x036f) {
    return false;
  } else if (DIACRITIC_FOLD[ch]) {
    out.push(DIACRITIC_FOLD[ch]);
  } else {
    out.push(ch);
  }
  return true;
}

/** Fold `s`, returning the folded string plus a per-UTF-16-unit index map
 * back into `s` (with a trailing sentinel of `s.length`). */
export function foldSearchString(s: string): { folded: string; map: number[] } {
  const chars: string[] = [];
  const origins: number[] = [];
  let i = 0;
  while (i < s.length) {
    const cp = s.codePointAt(i);
    const step = cp !== undefined && cp > 0xffff ? 2 : 1;
    const ch = s.slice(i, i + step);
    for (const lc of ch.toLowerCase()) {
      const before = chars.length;
      if (foldSearchChar(lc, chars)) {
        for (let k = before; k < chars.length; k += 1) origins.push(i);
      }
    }
    i += step;
  }
  let folded = '';
  const map: number[] = [];
  chars.forEach((ch, idx) => {
    folded += ch;
    for (let u = 0; u < ch.length; u += 1) map.push(origins[idx]);
  });
  map.push(s.length);
  return { folded, map };
}

function elementOfNode(node: Node | null | undefined): HTMLElement | null {
  if (!node) return null;
  if (node.nodeType === Node.ELEMENT_NODE) return node as HTMLElement;
  return node.parentElement;
}

export function supportsCssHighlights(doc: Document): boolean {
  const win = doc.defaultView as
    | (Window & {
        CSS?: { highlights?: HighlightRegistry };
        Highlight?: new (...ranges: AbstractRange[]) => Highlight;
      })
    | null;
  return Boolean(win && win.CSS && win.CSS.highlights && typeof win.Highlight === 'function');
}

export function unwrapEpubSearchMarks(root: HTMLElement): void {
  const doc = root.ownerDocument;
  for (const mark of Array.from(root.querySelectorAll('mark.ov-epub-hit'))) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parent.replaceChild(doc.createTextNode(mark.textContent ?? ''), mark);
    parent.normalize();
  }
}

export function clearEpubSearchHighlights(root: HTMLElement): void {
  const doc = root.ownerDocument;
  const win = doc.defaultView as (Window & { CSS?: { highlights?: HighlightRegistry } }) | null;
  win?.CSS?.highlights?.delete('ov-epub-hit');
  win?.CSS?.highlights?.delete('ov-epub-hit-active');
  unwrapEpubSearchMarks(root);
}

function collectBlockFlatText(blockRoot: HTMLElement, isScopedBlock: boolean) {
  let flat = '';
  const map: Array<CharMapEntry | null> = [];
  let pendingSpace: { entry: CharMapEntry | null; hard: boolean; hasNewline: boolean } | null = null;
  let lastNormChar: string | null = null;

  const scheduleSpace = (entry: CharMapEntry | null, hard: boolean, hasNewline: boolean) => {
    if (flat.length === 0 && !pendingSpace) return;
    if (!pendingSpace) {
      pendingSpace = { entry, hard, hasNewline };
    } else {
      if (hard) pendingSpace.hard = true;
      if (hasNewline) pendingSpace.hasNewline = true;
    }
  };

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text;
      const val = textNode.nodeValue ?? '';
      let i = 0;
      while (i < val.length) {
        const cp = val.codePointAt(i);
        const step = cp !== undefined && cp > 0xffff ? 2 : 1;
        const ch = val.slice(i, i + step);
        if (/\s/.test(ch)) {
          scheduleSpace(
            { node: textNode, start: i, end: i + step },
            false,
            ch === '\n' || ch === '\r',
          );
        } else {
          if (flat.length > 0 && pendingSpace) {
            const joinCjk =
              !pendingSpace.hard &&
              pendingSpace.hasNewline &&
              lastNormChar !== null &&
              isCjkJoinChar(lastNormChar) &&
              isCjkJoinChar(ch);
            if (!joinCjk) {
              flat += ' ';
              map.push(pendingSpace.entry);
            }
          }
          pendingSpace = null;
          flat += ch;
          for (let u = 0; u < step; u += 1) {
            map.push({ node: textNode, start: i, end: i + step });
          }
          lastNormChar = ch;
        }
        i += step;
      }
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const tag = el.tagName.toUpperCase();
    if (
      tag === 'BUTTON' ||
      tag === 'RT' ||
      tag === 'RP' ||
      tag === 'ANNOTATION' ||
      tag === 'SCRIPT' ||
      tag === 'STYLE' ||
      tag === 'TEMPLATE' ||
      el.hasAttribute('hidden') ||
      el.getAttribute('aria-hidden') === 'true' ||
      /display\s*:\s*none|visibility\s*:\s*hidden/i.test(el.getAttribute('style') ?? '')
    ) {
      return;
    }
    if (isScopedBlock && el !== blockRoot && el.hasAttribute('data-ov-block')) {
      return;
    }
    if (tag === 'IMG') {
      // Image alt/title joins the searchable flat text (EPUB-07), mapped
      // to the image element; mirrors the Rust index口径.
      const altRaw = el.getAttribute('alt')?.trim() ? el.getAttribute('alt') : el.getAttribute('title');
      const alt = Array.from((altRaw ?? '').trim()).slice(0, 512).join('');
      if (alt) {
        scheduleSpace(null, true, false);
        for (const ch of alt) {
          if (/\s/.test(ch)) {
            scheduleSpace(null, true, false);
          } else {
            if (flat.length > 0 && pendingSpace) {
              flat += ' ';
              map.push(pendingSpace.entry);
            }
            pendingSpace = null;
            flat += ch;
            for (let u = 0; u < ch.length; u += 1) {
              map.push({ node: null, anchor: el, start: 0, end: 0 });
            }
            lastNormChar = ch;
          }
        }
        scheduleSpace(null, true, false);
      }
      return;
    }
    const isBreak = el !== blockRoot && BLOCK_BREAK_TAGS.has(tag);
    // <br> is a soft break (CJK-joinable, like a source newline); other
    // block boundaries are hard spaces. Mirrors the Rust search口径.
    const hard = tag !== 'BR';
    if (isBreak) {
      scheduleSpace(null, hard, !hard);
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
    if (isBreak) {
      scheduleSpace(null, hard, !hard);
    }
  };

  walk(blockRoot);
  return { flat, map };
}

function isWordChar(ch: string): boolean {
  return /[\p{L}\p{N}_]/u.test(ch) && !isCjkScriptChar(ch);
}

function passesWordBoundary(text: string, query: string, start: number, end: number): boolean {
  const firstChar = Array.from(query)[0];
  const lastChars = Array.from(query);
  const lastChar = lastChars[lastChars.length - 1];
  if (firstChar && isWordChar(firstChar) && start > 0) {
    const prev = Array.from(text.slice(0, start)).pop();
    if (prev && isWordChar(prev)) return false;
  }
  if (lastChar && isWordChar(lastChar) && end < text.length) {
    const next = Array.from(text.slice(end))[0];
    if (next && isWordChar(next)) return false;
  }
  return true;
}

const MAX_REGEX_QUERY_CHARS = 512;

/** Heuristic catastrophic-backtracking guard: nested quantifiers such as
 * `(a+)+`, `(a*)*`, `(a+)*` over a group. JS RegExp has no timeout, so a
 * dangerous pattern is refused for highlighting (the Rust search, whose
 * regex engine is linear-time, still reports the hits). */
export function isDangerousHighlightRegex(source: string): boolean {
  if (source.length > MAX_REGEX_QUERY_CHARS) return true;
  return /\([^()]*[+*][^()]*\)\s*(?:[+*]|\{\d*,?\d*\})/.test(source);
}

function compileSearchRegex(query: string, caseSensitive: boolean, useRegex: boolean): RegExp | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  if (useRegex && isDangerousHighlightRegex(trimmed)) return null;
  const source = useRegex
    ? trimmed
    : escapeRegExp(caseSensitive ? trimmed : foldSearchString(trimmed).folded);
  if (!source) return null;
  try {
    return new RegExp(source, caseSensitive ? 'gu' : 'giu');
  } catch {
    return null;
  }
}

/** Search target for one block: folded text + offset map for plain
 * case-insensitive search; identity for case-sensitive/regex. */
function searchTargetFor(flat: string, caseSensitive: boolean, useRegex: boolean) {
  if (caseSensitive || useRegex) {
    return { target: flat, toFlat: (idx: number) => idx };
  }
  const { folded, map } = foldSearchString(flat);
  return { target: folded, toFlat: (idx: number) => map[Math.min(idx, map.length - 1)] };
}

function parseBlockIndex(el: HTMLElement, fallbackIndex: number): number {
  const raw = el.getAttribute('data-ov-block');
  if (raw === null) return fallbackIndex;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallbackIndex;
}

interface TextSegment {
  node: Text | null;
  anchor?: HTMLElement;
  start: number;
  end: number;
}

function buildTextSegmentsForSpan(
  map: ReadonlyArray<CharMapEntry | null>,
  start: number,
  end: number,
): TextSegment[] {
  const segments: TextSegment[] = [];
  let active: TextSegment | null = null;

  const flushSegment = () => {
    if (!active) return;
    segments.push(active);
    active = null;
  };

  for (let pos = start; pos < end; pos += 1) {
    const entry = map[pos];
    if (!entry) continue;
    if (entry.anchor) {
      if (!active || active.anchor !== entry.anchor) {
        flushSegment();
        active = { node: null, anchor: entry.anchor, start: 0, end: 0 };
      }
      continue;
    }
    if (!entry.node) continue;
    const contiguousOrWhitespaceGap =
      active !== null &&
      active.node === entry.node &&
      (entry.start <= active.end ||
        /^\s+$/.test((entry.node.nodeValue ?? '').slice(active.end, entry.start)));
    if (contiguousOrWhitespaceGap && active) {
      active.end = Math.max(active.end, entry.end);
    } else {
      flushSegment();
      active = { node: entry.node, start: entry.start, end: entry.end };
    }
  }
  flushSegment();
  return segments;
}

/**
 * Collects DOM `Range` objects for all matches of `query` within `root` without mutating the DOM.
 */
export function collectEpubSearchMatchRanges(
  root: HTMLElement,
  query: string,
  caseSensitive: boolean,
  wholeWord = false,
  useRegex = false,
  stats?: { truncated: boolean },
): EpubHighlightMatch[] {
  const re = compileSearchRegex(query, caseSensitive, useRegex);
  if (!re) return [];

  const doc = root.ownerDocument;
  const blockEls = Array.from(root.querySelectorAll<HTMLElement>('[data-ov-block]'));
  const targets =
    blockEls.length > 0
      ? blockEls.map((el, idx) => ({ el, isScopedBlock: true, blockIndex: parseBlockIndex(el, idx) }))
      : [{ el: root, isScopedBlock: false, blockIndex: 0 }];

  const matches: EpubHighlightMatch[] = [];

  for (const { el: blockEl, isScopedBlock, blockIndex } of targets) {
    if (matches.length >= MAX_HIGHLIGHT_MATCHES) {
      if (stats) stats.truncated = true;
      break;
    }
    const { flat, map } = collectBlockFlatText(blockEl, isScopedBlock);
    if (!flat) continue;

    const { target: searchTarget, toFlat } = searchTargetFor(flat, caseSensitive, useRegex);
    re.lastIndex = 0;
    let occIndex = 0;
    let m: RegExpExecArray | null;

    while ((m = re.exec(searchTarget)) !== null && matches.length < MAX_HIGHLIGHT_MATCHES) {
      if (m[0].length === 0) {
        advancePastZeroLengthMatch(re, searchTarget);
        continue;
      }
      const start = toFlat(m.index);
      const end = toFlat(m.index + m[0].length);
      if (wholeWord && !passesWordBoundary(flat, flat.slice(start, end), start, end)) {
        continue;
      }
      const segments = buildTextSegmentsForSpan(map, start, end);
      const ranges: Range[] = [];
      for (const seg of segments) {
        const range = doc.createRange();
        if (seg.anchor) {
          range.selectNode(seg.anchor);
        } else if (seg.node) {
          const maxLen = seg.node.nodeValue?.length ?? 0;
          range.setStart(seg.node, Math.min(maxLen, seg.start));
          range.setEnd(seg.node, Math.min(maxLen, seg.end));
        } else {
          continue;
        }
        ranges.push(range);
      }
      if (ranges.length > 0) {
        matches.push({
          blockIndex,
          occIndex,
          ranges,
          anchorNode: segments[0]?.anchor ?? ranges[0].startContainer,
        });
        occIndex += 1;
      }
    }
  }

  return matches;
}

/**
 * Highlights all matches of `query` across inline elements (such as `<code>`, `<b>`, `<em>`)
 * within each `[data-ov-block]` container while skipping `<rt>/<rp>` ruby annotations and buttons.
 * Uses `<mark class="ov-epub-hit">` DOM marks (used directly by footnote popups and fallback browsers).
 */
export function applyEpubSearchMarks(
  root: HTMLElement,
  query: string,
  caseSensitive: boolean,
  wholeWord = false,
  useRegex = false,
): HTMLElement[] {
  const re = compileSearchRegex(query, caseSensitive, useRegex);
  if (!re) return [];

  const blockEls = Array.from(root.querySelectorAll<HTMLElement>('[data-ov-block]'));
  const doc = root.ownerDocument;
  const targets =
    blockEls.length > 0
      ? blockEls.map((el) => ({ el, isScopedBlock: true }))
      : [{ el: root, isScopedBlock: false }];

  const allMarks: HTMLElement[] = [];

  for (const { el: blockEl, isScopedBlock } of targets) {
    if (allMarks.length >= MAX_DOM_MARKS) break;
    const { flat, map } = collectBlockFlatText(blockEl, isScopedBlock);
    if (!flat) continue;

    const { target: searchTarget, toFlat } = searchTargetFor(flat, caseSensitive, useRegex);
    re.lastIndex = 0;
    const perNode = new Map<Text, NodeSliceMark[]>();
    let occIndex = 0;
    let m: RegExpExecArray | null;

    while ((m = re.exec(searchTarget)) !== null && occIndex < MAX_DOM_MARKS) {
      if (m[0].length === 0) {
        advancePastZeroLengthMatch(re, searchTarget);
        continue;
      }
      const start = toFlat(m.index);
      const end = toFlat(m.index + m[0].length);
      if (wholeWord && !passesWordBoundary(flat, flat.slice(start, end), start, end)) {
        continue;
      }
      const segments = buildTextSegmentsForSpan(map, start, end);
      for (const seg of segments) {
        // Alt/title segments anchor to the image; no DOM mark is created,
        // but occIndex still advances so later hits stay aligned.
        if (!seg.node) continue;
        const list = perNode.get(seg.node) ?? [];
        list.push({ start: seg.start, end: seg.end, occIndex });
        perNode.set(seg.node, list);
      }
      occIndex += 1;
    }

    for (const [textNode, slices] of perNode.entries()) {
      if (allMarks.length >= MAX_DOM_MARKS) break;
      const raw = textNode.nodeValue ?? '';
      if (!textNode.parentNode || slices.length === 0) continue;
      slices.sort((a, b) => a.start - b.start);

      const frag = doc.createDocumentFragment();
      let cursor = 0;
      for (const slice of slices) {
        if (allMarks.length >= MAX_DOM_MARKS) break;
        const s = Math.max(cursor, slice.start);
        const e = Math.min(raw.length, slice.end);
        if (e <= s) continue;
        if (s > cursor) {
          frag.appendChild(doc.createTextNode(raw.slice(cursor, s)));
        }
        const mark = doc.createElement('mark');
        mark.className = 'ov-epub-hit';
        mark.setAttribute('data-testid', 'epub-search-hit');
        mark.setAttribute('data-ov-hit-occ', String(slice.occIndex));
        mark.textContent = raw.slice(s, e);
        frag.appendChild(mark);
        allMarks.push(mark);
        cursor = e;
      }
      if (cursor < raw.length) {
        frag.appendChild(doc.createTextNode(raw.slice(cursor)));
      }
      textNode.parentNode.replaceChild(frag, textNode);
    }
  }

  return allMarks;
}

/**
 * Applies search highlights to `root`: prefers non-mutating CSS Custom Highlight API inside the
 * frame window (`CSS.highlights`) when available, and falls back to `<mark.ov-epub-hit>` DOM
 * markers otherwise.
 */
export function applyEpubSearchHighlights(
  root: HTMLElement,
  query: string,
  caseSensitive: boolean,
  wholeWord = false,
  useRegex = false,
  activeHit?: { blockIndex: number; occurrenceInBlock: number } | null,
): EpubSearchHighlightResult {
  const doc = root.ownerDocument;
  if (supportsCssHighlights(doc)) {
    const win = doc.defaultView as Window & {
      CSS: { highlights: HighlightRegistry };
      Highlight: new (...ranges: AbstractRange[]) => Highlight;
    };
    const stats = { truncated: false };
    const matches = collectEpubSearchMatchRanges(
      root,
      query,
      caseSensitive,
      wholeWord,
      useRegex,
      stats,
    );
    if (matches.length === 0) {
      win.CSS.highlights.delete('ov-epub-hit');
      win.CSS.highlights.delete('ov-epub-hit-active');
      return {
        mode: 'css-highlight',
        matchCount: 0,
        activeRange: null,
        activeElement: null,
        truncated: stats.truncated,
        activeFound: !activeHit,
      };
    }

    let activeMatch: EpubHighlightMatch | undefined;
    if (activeHit) {
      activeMatch = matches.find(
        (m) => m.blockIndex === activeHit.blockIndex && m.occIndex === activeHit.occurrenceInBlock,
      );
    } else {
      activeMatch = matches[0];
    }
    const activeFound = !activeHit || activeMatch !== undefined;

    const allRanges = matches.flatMap((m) => m.ranges);
    win.CSS.highlights.set('ov-epub-hit', new win.Highlight(...allRanges));
    if (activeMatch) {
      win.CSS.highlights.set('ov-epub-hit-active', new win.Highlight(...activeMatch.ranges));
    } else {
      win.CSS.highlights.delete('ov-epub-hit-active');
    }

    return {
      mode: 'css-highlight',
      matchCount: matches.length,
      activeRange: activeMatch?.ranges[0] ?? null,
      activeElement: activeMatch ? elementOfNode(activeMatch.anchorNode) : null,
      truncated: stats.truncated,
      activeFound,
    };
  }

  const marks = applyEpubSearchMarks(root, query, caseSensitive, wholeWord, useRegex);
  if (marks.length === 0) {
    return {
      mode: 'dom-mark',
      matchCount: 0,
      activeRange: null,
      activeElement: null,
      truncated: false,
      activeFound: !activeHit,
    };
  }

  let targetMarks: HTMLElement[] = [];
  if (activeHit) {
    const blockEl = root.querySelector<HTMLElement>(`[data-ov-block="${activeHit.blockIndex}"]`);
    if (blockEl) {
      targetMarks = Array.from(
        blockEl.querySelectorAll<HTMLElement>(
          `mark.ov-epub-hit[data-ov-hit-occ="${activeHit.occurrenceInBlock}"]`,
        ),
      );
    }
  } else {
    targetMarks = [marks[0]];
  }
  const activeFound = !activeHit || targetMarks.length > 0;
  for (const tm of targetMarks) {
    tm.classList.add('ov-epub-hit-active');
  }
  return {
    mode: 'dom-mark',
    matchCount: marks.length,
    activeRange: null,
    activeElement: targetMarks[0] ?? null,
    truncated: marks.length >= MAX_DOM_MARKS,
    activeFound,
  };
}
