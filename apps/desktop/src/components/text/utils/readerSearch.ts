/**
 * Page search of the Markdown reader. Hits are highlighted with the CSS Custom Highlight API:
 * ranges over the document's text, so nothing in the DOM changes (no relayout, no text node
 * splitting and merging, nothing for code highlighting to work around). A WebView without the
 * API gets `<mark>` elements instead.
 *
 * The text is walked natively (text nodes only, no filter callback per element, which made the
 * walk ten times slower on large documents); a match inside a skipped subtree is dropped when
 * found.
 */
import { scrollAndSettle } from './settleScroll';
import {
  advancePastZeroLengthMatch,
  compileUserRegex,
  isValidUserRegex,
} from '../../../utils/userRegex';
import { smoothScrollBehavior } from '../../../utils/motion';

/** Upper bound of in-reader search highlights; the search bar shows `N+` once reached. */
export const MD_READER_MAX_HITS = 2000;

/** Subtrees search never looks into: UI added by the reader, and formulas (a `<mark>` inside
 *  MathML would break the formula's layout). */
const SEARCH_SKIP_SELECTOR = '.ov-md-code-header, button, math';

/** Highlight names, styled with `::highlight(…)`. */
export const HIT_HIGHLIGHT = 'ov-md-hit';
export const ACTIVE_HIT_HIGHLIGHT = 'ov-md-hit-active';

/** `<mark>` fallback classes. */
const MARK_CLASS = 'ov-md-hit';
const ACTIVE_MARK_CLASS = 'ov-md-hit-active';

export interface ReaderSearchHits {
  readonly count: number;
  /** Makes hit `index` (wrapping around) the current one; with `scroll`, brings it into view. */
  activate(index: number, scroll: boolean): void;
  /** Activates the `blockHitIndex`-th hit inside `[data-chunk-id="${blockId}"]` (falling back to first hit in chunk). */
  activateInChunk(blockId: number, blockHitIndex: number, scroll: boolean): boolean;
  /** Whether a hit lies inside `element` (code highlighting leaves such blocks alone). */
  touches(element: Element): boolean;
  /** Removes every highlight. */
  clear(): void;
}

const NO_HITS: ReaderSearchHits = {
  count: 0,
  activate: () => {},
  activateInChunk: () => false,
  touches: () => false,
  clear: () => {},
};

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function searchRegExp(query: string, caseSensitive: boolean, useRegex: boolean): RegExp | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  return compileUserRegex(useRegex ? trimmed : escapeRegExp(trimmed), caseSensitive);
}

/** Whether `query` is a pattern the reader can search with (its search runs in JavaScript). */
export function isValidReaderRegex(query: string): boolean {
  return isValidUserRegex(query.trim());
}

/** Whether this WebView highlights ranges (`CSS.highlights`); otherwise `<mark>` is used. */
export function supportsHighlightApi(): boolean {
  return (
    typeof Highlight === 'function' &&
    typeof CSS !== 'undefined' &&
    typeof (CSS as { highlights?: unknown }).highlights === 'object'
  );
}

/** Matches of `re` in the text under `root`, in document order, at most the hit cap. */
function findMatches(root: HTMLElement, re: RegExp): Array<{ node: Text; start: number; end: number }> {
  const matches: Array<{ node: Text; start: number; end: number }> = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const text = node.nodeValue ?? '';
    if (!text) continue;
    re.lastIndex = 0;
    let m = re.exec(text);
    if (m === null || node.parentElement?.closest(SEARCH_SKIP_SELECTOR)) continue;
    for (; m !== null; m = re.exec(text)) {
      if (m[0].length === 0) {
        advancePastZeroLengthMatch(re, text);
        continue;
      }
      matches.push({ node, start: m.index, end: m.index + m[0].length });
      if (matches.length >= MD_READER_MAX_HITS) return matches;
    }
  }
  return matches;
}

/**
 * Scrolls `scroller` (and any scrolling area inside it, such as a wide code block or table) so
 * that `rect()` sits in the middle: smoothly, or with `settle` (a long document, whose blocks get
 * their real height only when shown) instantly and corrected until it holds. Returns a function
 * cancelling those corrections, if any.
 */
function reveal(
  target: Element,
  rect: () => DOMRect,
  scroller: HTMLElement | null,
  settle: boolean,
): (() => void) | null {
  if (!scroller) {
    target.scrollIntoView?.({ behavior: smoothScrollBehavior(), block: 'center' });
    return null;
  }
  for (let el = target.parentElement; el && el !== scroller; el = el.parentElement) {
    if (el.scrollWidth <= el.clientWidth) continue;
    const box = el.getBoundingClientRect();
    const hit = rect();
    if (hit.left < box.left || hit.right > box.right) {
      el.scrollLeft += hit.left - box.left - (el.clientWidth - hit.width) / 2;
    }
  }
  const centeredTop = () => {
    const hit = rect();
    const box = scroller.getBoundingClientRect();
    return scroller.scrollTop + hit.top - box.top - (scroller.clientHeight - hit.height) / 2;
  };
  if (settle) return scrollAndSettle(scroller, () => (target.isConnected ? centeredTop() : null));
  const top = Math.max(0, centeredTop());
  if (typeof scroller.scrollTo === 'function') {
    scroller.scrollTo({ top, behavior: smoothScrollBehavior() });
  } else {
    scroller.scrollTop = top;
  }
  return null;
}

/** Ancestors of the hits that matter to `touches` (code blocks). */
function hitBlocks(nodes: Iterable<Node>): Set<Element> {
  const blocks = new Set<Element>();
  for (const node of nodes) {
    const pre = node.parentElement?.closest('pre');
    if (pre) blocks.add(pre);
  }
  return blocks;
}

function matchIndexForChunk(
  nodes: ReadonlyArray<Node>,
  blockId: number,
  blockHitIndex: number,
): number {
  const key = String(blockId);
  let firstInChunk = -1;
  let seen = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    const owner = nodes[i].parentElement?.closest('[data-chunk-id]')?.getAttribute('data-chunk-id');
    if (owner !== key) continue;
    if (firstInChunk < 0) firstInChunk = i;
    if (seen === blockHitIndex) return i;
    seen += 1;
  }
  return firstInChunk;
}

function highlightHits(
  matches: ReadonlyArray<{ node: Text; start: number; end: number }>,
  scroller: HTMLElement | null,
  settle: boolean,
): ReaderSearchHits {
  const ranges = matches.map(({ node, start, end }) => {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    return range;
  });
  const all = new Highlight(...ranges);
  const current = new Highlight();
  current.priority = 1;
  CSS.highlights.set(HIT_HIGHLIGHT, all);
  CSS.highlights.set(ACTIVE_HIT_HIGHLIGHT, current);
  const blocks = hitBlocks(matches.map((m) => m.node));
  let stopReveal: (() => void) | null = null;
  const activate = (index: number, scroll: boolean) => {
    stopReveal?.();
    stopReveal = null;
    current.clear();
    if (ranges.length === 0) return;
    const range = ranges[((index % ranges.length) + ranges.length) % ranges.length];
    current.add(range);
    const anchor = range.startContainer.parentElement;
    if (scroll && anchor) {
      stopReveal = reveal(anchor, () => range.getBoundingClientRect(), scroller, settle);
    }
  };
  return {
    count: ranges.length,
    activate,
    activateInChunk(blockId, blockHitIndex, scroll) {
      const idx = matchIndexForChunk(
        matches.map((m) => m.node),
        blockId,
        blockHitIndex,
      );
      if (idx < 0) return false;
      activate(idx, scroll);
      return true;
    },
    touches: (element) => blocks.has(element),
    clear() {
      stopReveal?.();
      stopReveal = null;
      // Only our own highlights: another reader may have registered newer ones.
      if (CSS.highlights.get(HIT_HIGHLIGHT) === all) CSS.highlights.delete(HIT_HIGHLIGHT);
      if (CSS.highlights.get(ACTIVE_HIT_HIGHLIGHT) === current) {
        CSS.highlights.delete(ACTIVE_HIT_HIGHLIGHT);
      }
    },
  };
}

function markHits(
  root: HTMLElement,
  matches: ReadonlyArray<{ node: Text; start: number; end: number }>,
  scroller: HTMLElement | null,
  settle: boolean,
): ReaderSearchHits {
  const marks: HTMLElement[] = [];
  // Matches of one text node are consecutive: each node is rebuilt once.
  for (let i = 0; i < matches.length; ) {
    const { node } = matches[i];
    const text = node.nodeValue ?? '';
    const frag = document.createDocumentFragment();
    let last = 0;
    for (; i < matches.length && matches[i].node === node; i += 1) {
      const { start, end } = matches[i];
      if (start > last) frag.appendChild(document.createTextNode(text.slice(last, start)));
      const mark = document.createElement('mark');
      mark.className = MARK_CLASS;
      mark.setAttribute('data-testid', 'md-search-hit');
      mark.textContent = text.slice(start, end);
      frag.appendChild(mark);
      marks.push(mark);
      last = end;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    node.parentNode?.replaceChild(frag, node);
  }
  let active: HTMLElement | null = null;
  let stopReveal: (() => void) | null = null;
  const activate = (index: number, scroll: boolean) => {
    stopReveal?.();
    stopReveal = null;
    active?.classList.remove(ACTIVE_MARK_CLASS);
    active = null;
    if (marks.length === 0) return;
    const mark = marks[((index % marks.length) + marks.length) % marks.length];
    mark.classList.add(ACTIVE_MARK_CLASS);
    active = mark;
    if (!scroll) return;
    if (settle) stopReveal = reveal(mark, () => mark.getBoundingClientRect(), scroller, true);
    else mark.scrollIntoView?.({ behavior: smoothScrollBehavior(), block: 'center' });
  };
  return {
    count: marks.length,
    activate,
    activateInChunk(blockId, blockHitIndex, scroll) {
      const idx = matchIndexForChunk(marks, blockId, blockHitIndex);
      if (idx < 0) return false;
      activate(idx, scroll);
      return true;
    },
    touches: (element) => element.querySelector(`mark.${MARK_CLASS}`) !== null,
    clear() {
      stopReveal?.();
      stopReveal = null;
      const parents = new Set<Node>();
      for (const mark of Array.from(root.querySelectorAll(`mark.${MARK_CLASS}`))) {
        const parent = mark.parentNode;
        if (!parent) continue;
        parent.replaceChild(document.createTextNode(mark.textContent ?? ''), mark);
        parents.add(parent);
      }
      // Once per parent: merging text nodes walks the whole parent.
      for (const parent of parents) parent.normalize();
    },
  };
}

export interface ReaderSearchOptions {
  /** A long document: hits are brought into view instantly and corrected (settleScroll.ts). */
  settle?: boolean;
}

/**
 * Finds `query` in the text under `root` and highlights the hits (at most
 * {@link MD_READER_MAX_HITS}). `scroller` is the reader's scroll container, used to bring the
 * current hit into view. Call `clear()` on the result before searching again.
 */
export function searchReader(
  root: HTMLElement,
  scroller: HTMLElement | null,
  query: string,
  caseSensitive: boolean,
  useRegex: boolean,
  { settle = false }: ReaderSearchOptions = {},
): ReaderSearchHits {
  const re = searchRegExp(query, caseSensitive, useRegex);
  if (!re) return NO_HITS;
  const matches = findMatches(root, re);
  if (matches.length === 0) return NO_HITS;
  return supportsHighlightApi()
    ? highlightHits(matches, scroller, settle)
    : markHits(root, matches, scroller, settle);
}
