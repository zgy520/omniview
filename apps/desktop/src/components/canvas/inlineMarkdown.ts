/**
 * Inline Markdown of canvas notes, shared by the editor DOM, the static reader and
 * plain-text export so that all three agree on what a stored line means.
 *
 * Bold and italic are read as a set of formats per piece of text rather than as
 * nested tags: `***a***`, `**a*b*c**` and overlapping runs all have one meaning.
 */

export type EmphasisKind = 'strong' | 'em';

export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'br' }
  | { kind: 'link'; href: string; children: InlineToken[] }
  | { kind: 'color'; color: string; children: InlineToken[] }
  | { kind: EmphasisKind | 'strike' | 'mark' | 'underline'; children: InlineToken[] };

export const ITALIC = 1;
export const BOLD = 2;

export interface EmphasisPiece<T> {
  value: T;
  mask: number;
}

/** Nests pieces by format; the format that reaches further is the outer one. */
export function groupEmphasis<T, R>(
  pieces: readonly EmphasisPiece<T>[],
  leaf: (value: T) => R,
  wrap: (kind: EmphasisKind, children: R[]) => R,
): R[] {
  const endsOf = (bit: number) => {
    const ends = new Array<number>(pieces.length);
    for (let i = pieces.length - 1; i >= 0; i -= 1) {
      if (!(pieces[i]!.mask & bit)) ends[i] = i;
      else ends[i] = i + 1 < pieces.length && pieces[i + 1]!.mask & bit ? ends[i + 1]! : i + 1;
    }
    return ends;
  };
  const boldEnds = endsOf(BOLD);
  const italicEnds = endsOf(ITALIC);
  const build = (from: number, to: number, allowed: number): R[] => {
    const out: R[] = [];
    let i = from;
    while (i < to) {
      const mask = pieces[i]!.mask & allowed;
      if (!mask) {
        out.push(leaf(pieces[i]!.value));
        i += 1;
        continue;
      }
      const boldEnd = mask & BOLD ? Math.min(to, boldEnds[i]!) : i;
      const italicEnd = mask & ITALIC ? Math.min(to, italicEnds[i]!) : i;
      const isBold = boldEnd >= italicEnd;
      const end = isBold ? boldEnd : italicEnd;
      out.push(wrap(isBold ? 'strong' : 'em', build(i, end, allowed & ~(isBold ? BOLD : ITALIC))));
      i = end;
    }
    return out;
  };
  return build(0, pieces.length, BOLD | ITALIC);
}

/** What a run of asterisks can do in a given state: close some formats, then open others. */
interface StarStep {
  length: number;
  between: number;
  next: number;
  cost: number;
}

const LITERAL_COST = 1e6;
const starLength = (mask: number) => (mask & BOLD ? 2 : 0) + (mask & ITALIC ? 1 : 0);
const STAR_STEPS: StarStep[][] = [0, 1, 2, 3].map((state) => {
  const steps: StarStep[] = [];
  for (let close = 0; close < 4; close += 1) {
    if (close & ~state) continue;
    const between = state & ~close;
    for (let open = 0; open < 4; open += 1) {
      if (open & between || !(close | open)) continue;
      steps.push({
        length: starLength(close) + starLength(open),
        between,
        next: between | open,
        // Closing and reopening the same format is valid but never the first choice.
        cost: starLength(close & open),
      });
    }
  }
  return steps.sort((a, b) => b.length - a.length);
});

interface StarRun {
  stars: number;
  spaced: boolean;
}

type Item = InlineToken | StarRun;

/** Prefer literal operators between spaces, but allow a selection including
 * whitespace to close an otherwise unmatched format, e.g. `**bold ** and`. */
function resolveStars(items: Item[]): { tokens: InlineToken[]; literalStars: boolean } {
  const runs = items.filter((item): item is StarRun => 'stars' in item);

  const best = new Float64Array((runs.length + 1) * 4).fill(Infinity);
  const chosen = new Int8Array(runs.length * 4).fill(-1);
  best[runs.length * 4] = 0;
  for (let r = runs.length - 1; r >= 0; r -= 1) {
    const { stars, spaced } = runs[r]!;
    for (let state = 0; state < 4; state += 1) {
      const at = r * 4 + state;
      let min = Infinity;
      STAR_STEPS[state]!.forEach((step, index) => {
        if (step.length > stars) return;
        const penalty = spaced ? step.length : (stars - step.length) * LITERAL_COST;
        const cost = best[(r + 1) * 4 + step.next]! + step.cost + penalty;
        if (cost < min) {
          min = cost;
          chosen[at] = index;
        }
      });
      const literal = best[(r + 1) * 4 + state]! + (spaced ? 0 : stars * LITERAL_COST);
      if (literal < min) {
        min = literal;
        chosen[at] = -1;
      }
      best[at] = min;
    }
  }

  const pieces: EmphasisPiece<InlineToken>[] = [];
  const push = (token: InlineToken, mask: number) => {
    const last = pieces.at(-1);
    if (token.kind === 'text' && last?.value.kind === 'text' && last.mask === mask) {
      last.value = { kind: 'text', text: last.value.text + token.text };
    } else {
      pieces.push({ value: token, mask });
    }
  };
  let state = 0;
  let r = 0;
  for (const item of items) {
    if (!('stars' in item)) {
      push(item, state);
      continue;
    }
    const step = STAR_STEPS[state]![chosen[r * 4 + state]!];
    const left = item.stars - (step?.length ?? 0);
    if (left > 0) push({ kind: 'text', text: '*'.repeat(left) }, step ? step.between : state);
    if (step) state = step.next;
    r += 1;
  }
  return {
    tokens: groupEmphasis<InlineToken, InlineToken>(
      pieces,
      (token) => token,
      (kind, children) => ({ kind, children }),
    ),
    literalStars: best[0]! >= LITERAL_COST,
  };
}

export function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** A bare address: balanced parentheses belong to it, sentence punctuation does not. */
function scanBareUrl(text: string, from: number, stopAtStar: boolean): string {
  const re = /https?:\/\/[^\s<>]+/y;
  re.lastIndex = from;
  let url = re.exec(text)?.[0] ?? '';
  let depth = 0;
  for (let i = 0; i < url.length; i += 1) {
    const ch = url[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (depth < 0 || (ch === '*' && stopAtStar)) {
      url = url.slice(0, i);
      break;
    }
  }
  return url.replace(/[.,;:!?'"，。；：！？、]+$/, '');
}

const MAX_LINK_TARGET = 8192;

/** End index (exclusive) of the address in `](address)`, or -1. */
function scanLinkTarget(text: string, from: number): number {
  if (!text.startsWith('https://', from) && !text.startsWith('http://', from)) return -1;
  let depth = 0;
  let firstClose = -1;
  const limit = Math.min(text.length, from + MAX_LINK_TARGET);
  for (let i = from; i < limit; i += 1) {
    const ch = text[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      if (depth === 0) return i;
      if (firstClose < 0) firstClose = i;
      depth -= 1;
    } else if (/\s/.test(ch)) break;
  }
  // An address with a lone "(" ends at the first ")".
  return firstClose;
}

/** Index of the `]` that closes each `[` on the same line. */
function matchBrackets(text: string): Map<number, number> {
  const pairs = new Map<number, number>();
  if (!text.includes('](')) return pairs;
  let open: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    // Only a label interprets escapes. Backslashes in ordinary text stay literal.
    if (open.length && ch === '\\' && /[\\[\]]/.test(text[i + 1] ?? '')) i += 1;
    else if (ch === '\n') open = [];
    else if (ch === '[') open.push(i);
    else if (ch === ']') {
      const start = open.pop();
      if (start !== undefined) pairs.set(start, i);
    }
  }
  return pairs;
}

const CANDIDATE_RE = /\*+|\[|https?:\/\/|`+|~~|==|<br\s*\/?>|<u>|<span data-ov-color="/gi;
const COLOR_OPEN_RE = /<span data-ov-color="(red|orange|amber|green|blue|purple|gray|#[0-9a-fA-F]{6})">/y;

function findClosingBackticks(text: string, from: number, tickLen: number): number {
  let i = from;
  while (i < text.length && text[i] !== '\n') {
    if (text[i] === '`') {
      let end = i;
      while (end < text.length && text[end] === '`') end += 1;
      if (end - i === tickLen) return i;
      i = end;
      continue;
    }
    i += 1;
  }
  return -1;
}

function parse(text: string, links: boolean): { tokens: InlineToken[]; literalStars: boolean } {
  const items: Item[] = [];
  const brackets = links ? matchBrackets(text) : new Map<number, number>();
  const candidate = new RegExp(CANDIDATE_RE.source, 'gi');
  const missing = new Set<string>();
  const find = (needle: string, from: number) => {
    if (missing.has(needle)) return -1;
    const at = text.indexOf(needle, from);
    if (at < 0) missing.add(needle);
    return at;
  };
  let flushed = 0;
  let sawStars = false;
  const take = (item: Item, from: number, to: number) => {
    if (from > flushed) items.push({ kind: 'text', text: text.slice(flushed, from) });
    items.push(item);
    flushed = to;
    candidate.lastIndex = to;
  };

  let match: RegExpExecArray | null;
  while ((match = candidate.exec(text)) !== null) {
    const at = match.index;
    const found = match[0];
    // Anything not taken below stays literal; look again from the next character.
    candidate.lastIndex = at + 1;

    if (found[0] === '*') {
      const end = at + found.length;
      const spaced = /\s/.test(text[at - 1] ?? '') && /\s/.test(text[end] ?? '');
      take({ stars: found.length, spaced }, at, end);
      if (!spaced) sawStars = true;
    } else if (found === '[') {
      const close = brackets.get(at);
      if (close === undefined || close === at + 1 || text[close + 1] !== '(') continue;
      const end = scanLinkTarget(text, close + 2);
      const href = end < 0 ? '' : text.slice(close + 2, end);
      if (!isSafeHttpUrl(href)) continue;
      const label = text.slice(at + 1, close).replace(/\\([\\[\]])/g, '$1');
      const children = parse(label, false).tokens;
      take({ kind: 'link', href, children }, at, end + 1);
    } else if (found.startsWith('http')) {
      const href = links ? scanBareUrl(text, at, sawStars) : '';
      if (!isSafeHttpUrl(href)) continue;
      take({ kind: 'link', href, children: [{ kind: 'text', text: href }] }, at, at + href.length);
    } else if (found[0] === '`') {
      const tickLen = found.length;
      const close = findClosingBackticks(text, at + tickLen, tickLen);
      if (close < 0) {
        // Skip past the entire unmatched run so shorter sub-runs cannot mis-pair.
        candidate.lastIndex = at + tickLen;
        continue;
      }
      let inner = text.slice(at + tickLen, close);
      if (
        inner.length >= 2 &&
        inner.startsWith(' ') &&
        inner.endsWith(' ') &&
        !/^ +$/.test(inner)
      ) {
        inner = inner.slice(1, -1);
      }
      if (inner.length > 0) take({ kind: 'code', text: inner }, at, close + tickLen);
    } else if (found[0] === '<' && /^<br\s*\/?>$/i.test(found)) {
      take({ kind: 'br' }, at, at + found.length);
    } else if (found === '~~' || found === '==') {
      const pair = found === '~~' ? /~~([^~\n]+)~~/y : /==([^=\n]+)==/y;
      pair.lastIndex = at;
      const hit = pair.exec(text);
      if (!hit) continue;
      const inner = parse(hit[1]!, links);
      // `**a == b** and c == d`: the emphasis that started earlier wins.
      if (sawStars && inner.literalStars) continue;
      take({ kind: found === '~~' ? 'strike' : 'mark', children: inner.tokens }, at, pair.lastIndex);
    } else if (found === '<u>') {
      const end = find('</u>', at);
      if (end <= at + 3) continue;
      take({ kind: 'underline', children: parse(text.slice(at + 3, end), links).tokens }, at, end + 4);
    } else {
      COLOR_OPEN_RE.lastIndex = at;
      const open = COLOR_OPEN_RE.exec(text);
      const end = open ? find('</span>', at) : -1;
      if (!open || end <= at + open[0].length) continue;
      take(
        {
          kind: 'color',
          color: open[1]!.toLowerCase(),
          children: parse(text.slice(at + open[0].length, end), links).tokens,
        },
        at,
        end + 7,
      );
    }
  }
  if (flushed < text.length) items.push({ kind: 'text', text: text.slice(flushed) });
  return resolveStars(items);
}

export function parseInlineMarkdown(text: string): InlineToken[] {
  return parse(text, true).tokens;
}

/** Serializes a link so that reading it back gives the same address and label. */
export function inlineLinkMarkdown(label: string, href: string, following: string): string {
  if (label === href && !href.includes('*') && scanBareUrl(href + following, 0, false) === href) {
    return href;
  }
  let target = href.trim().replace(/\s/g, (ch) => encodeURIComponent(ch));
  let depth = 0;
  for (const ch of target) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (depth < 0) break;
  }
  if (depth !== 0) target = target.replace(/\(/g, '%28').replace(/\)/g, '%29');
  const escapedLabel = label.replace(/[\\[\]]/g, '\\$&');
  return `[${escapedLabel}](${target})`;
}

/** The text of a line without emphasis marks; links and code keep their notation. */
export function inlinePlainText(tokens: readonly InlineToken[]): string {
  return tokens
    .map((token) => {
      if (token.kind === 'text') return token.text;
      if (token.kind === 'br') return '\n';
      if (token.kind === 'code') {
        let maxRun = 0;
        let run = 0;
        for (const ch of token.text) {
          if (ch === '`') {
            run += 1;
            if (run > maxRun) maxRun = run;
          } else {
            run = 0;
          }
        }
        const delim = '`'.repeat(maxRun + 1);
        const pad = token.text.startsWith('`') || token.text.endsWith('`') ? ' ' : '';
        return `${delim}${pad}${token.text}${pad}${delim}`;
      }
      const inner = inlinePlainText(token.children);
      if (token.kind !== 'link') return inner;
      return inner === token.href ? inner : `[${inner}](${token.href})`;
    })
    .join('');
}
