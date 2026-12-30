/**
 * Zero-dependency, XSS-safe clipboard HTML -> OmniView WYSIWYG Markdown converter.
 *
 * Security invariant: Parses clipboard HTML strictly inside an inert `DOMParser`
 * document (never attaches to the live DOM, never runs scripts, never assigns
 * `innerHTML`) and emits only the strict Markdown + allowlisted tag subset
 * understood by `inlineMarkdown.ts` and `wysiwygMarkdown.ts`.
 */

import { inlineLinkMarkdown, isSafeHttpUrl } from '../inlineMarkdown';
import type { LineAlignKind } from '../wysiwygMarkdown';

const MAX_HTML_LENGTH = 2 * 1024 * 1024;
const VALID_ALIGN_SET = new Set<LineAlignKind>(['left', 'center', 'right', 'justify']);
const VALID_NAMED_OV_COLORS = new Set(['red', 'orange', 'amber', 'green', 'blue', 'purple', 'gray']);
const SAFE_LANG_RE = /^[a-zA-Z0-9_+-]{1,24}$/;

const REMOVED_TAGS =
  'script, style, meta, link, title, noscript, iframe, object, embed, svg, canvas, template, head';

const BLOCK_ELEMENTS = new Set([
  'P',
  'DIV',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'BLOCKQUOTE',
  'UL',
  'OL',
  'LI',
  'PRE',
  'HR',
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
  'TR',
  'SECTION',
  'ARTICLE',
  'HEADER',
  'FOOTER',
  'MAIN',
  'ASIDE',
  'FIGURE',
  'FIGCAPTION',
  'DL',
  'DT',
  'DD',
]);

const INLINE_HIGHLIGHT_TAGS = new Set([
  'MARK',
  'SPAN',
  'FONT',
  'B',
  'STRONG',
  'EM',
  'I',
  'U',
  'S',
  'DEL',
  'STRIKE',
  'A',
]);

const NAMED_COLORS: Record<string, string> = {
  red: '#ff0000',
  crimson: '#dc143c',
  darkred: '#8b0000',
  firebrick: '#b22222',
  orangered: '#ff4500',
  orange: '#ffa500',
  darkorange: '#ff8c00',
  coral: '#ff7f50',
  tomato: '#ff6347',
  gold: '#ffd700',
  yellow: '#ffff00',
  green: '#008000',
  darkgreen: '#006400',
  forestgreen: '#228b22',
  seagreen: '#2e8b57',
  limegreen: '#32cd32',
  olive: '#808000',
  teal: '#008080',
  cyan: '#00ffff',
  darkcyan: '#008b8b',
  deepskyblue: '#00bfff',
  dodgerblue: '#1e90ff',
  blue: '#0000ff',
  mediumblue: '#0000cd',
  darkblue: '#00008b',
  navy: '#000080',
  royalblue: '#4169e1',
  steelblue: '#4682b4',
  indigo: '#4b0082',
  purple: '#800080',
  rebeccapurple: '#663399',
  blueviolet: '#8a2be2',
  darkviolet: '#9400d3',
  violet: '#ee82ee',
  magenta: '#ff00ff',
  fuchsia: '#ff00ff',
  deeppink: '#ff1493',
  hotpink: '#ff69b4',
  pink: '#ffc0cb',
  brown: '#a52a2a',
  maroon: '#800000',
  sienna: '#a0522d',
  chocolate: '#d2691e',
  gray: '#808080',
  grey: '#808080',
  dimgray: '#696969',
  dimgrey: '#696969',
  darkgray: '#a9a9a9',
  darkgrey: '#a9a9a9',
  slategray: '#708090',
  slategrey: '#708090',
  silver: '#c0c0c0',
  black: '#000000',
  white: '#ffffff',
};

export interface ParsedCssColor {
  hex: string;
  r: number;
  g: number;
  b: number;
  a: number;
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHex2(n: number): string {
  return clampByte(n).toString(16).padStart(2, '0');
}

function parseChannel(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (s.endsWith('%')) {
    const num = Number.parseFloat(s.slice(0, -1));
    return Number.isFinite(num) ? clampByte((num / 100) * 255) : null;
  }
  const num = Number.parseFloat(s);
  return Number.isFinite(num) ? clampByte(num) : null;
}

function parseAlpha(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (s.endsWith('%')) {
    const num = Number.parseFloat(s.slice(0, -1));
    return Number.isFinite(num) ? Math.max(0, Math.min(1, num / 100)) : null;
  }
  const num = Number.parseFloat(s);
  return Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : null;
}

function makeParsedColor(r: number, g: number, b: number, a = 1): ParsedCssColor {
  const cr = clampByte(r);
  const cg = clampByte(g);
  const cb = clampByte(b);
  return { hex: `#${toHex2(cr)}${toHex2(cg)}${toHex2(cb)}`, r: cr, g: cg, b: cb, a };
}

function parseHexLiteral(s: string): ParsedCssColor | null {
  if (/^#[0-9a-f]{3}$/.test(s)) {
    const r = Number.parseInt(s[1]! + s[1]!, 16);
    const g = Number.parseInt(s[2]! + s[2]!, 16);
    const b = Number.parseInt(s[3]! + s[3]!, 16);
    return makeParsedColor(r, g, b, 1);
  }
  if (/^#[0-9a-f]{4}$/.test(s)) {
    const r = Number.parseInt(s[1]! + s[1]!, 16);
    const g = Number.parseInt(s[2]! + s[2]!, 16);
    const b = Number.parseInt(s[3]! + s[3]!, 16);
    const a = Number.parseInt(s[4]! + s[4]!, 16) / 255;
    if (a < 0.2) return null;
    return makeParsedColor(r, g, b, a);
  }
  if (/^#[0-9a-f]{6}$/.test(s)) {
    const r = Number.parseInt(s.slice(1, 3), 16);
    const g = Number.parseInt(s.slice(3, 5), 16);
    const b = Number.parseInt(s.slice(5, 7), 16);
    return makeParsedColor(r, g, b, 1);
  }
  if (/^#[0-9a-f]{8}$/.test(s)) {
    const r = Number.parseInt(s.slice(1, 3), 16);
    const g = Number.parseInt(s.slice(3, 5), 16);
    const b = Number.parseInt(s.slice(5, 7), 16);
    const a = Number.parseInt(s.slice(7, 9), 16) / 255;
    if (a < 0.2) return null;
    return makeParsedColor(r, g, b, a);
  }
  return null;
}

export function parseCssColorToHex(raw: string, minAlpha = 0.2): ParsedCssColor | null {
  const s = raw.trim().toLowerCase();
  if (
    !s ||
    s === 'inherit' ||
    s === 'initial' ||
    s === 'unset' ||
    s === 'revert' ||
    s === 'currentcolor' ||
    s === 'transparent' ||
    s === 'windowtext' ||
    s.startsWith('var(')
  ) {
    return null;
  }

  if (s.startsWith('#')) {
    const parsed = parseHexLiteral(s);
    return parsed && parsed.a >= minAlpha ? parsed : null;
  }

  const rgbMatch = /^rgba?\(([^)]+)\)$/.exec(s);
  if (rgbMatch) {
    const inner = rgbMatch[1]!.trim();
    let rRaw: string | undefined;
    let gRaw: string | undefined;
    let bRaw: string | undefined;
    let aRaw: string | undefined;

    if (inner.includes(',')) {
      const parts = inner.split(',');
      if (parts.length !== 3 && parts.length !== 4) return null;
      [rRaw, gRaw, bRaw, aRaw] = parts;
    } else {
      const [rgbPart, alphaPart] = inner.split('/');
      const parts = (rgbPart ?? '').trim().split(/\s+/);
      if (parts.length !== 3) return null;
      [rRaw, gRaw, bRaw] = parts;
      aRaw = alphaPart;
    }

    const r = rRaw !== undefined ? parseChannel(rRaw) : null;
    const g = gRaw !== undefined ? parseChannel(gRaw) : null;
    const b = bRaw !== undefined ? parseChannel(bRaw) : null;
    const a = aRaw !== undefined ? parseAlpha(aRaw) : 1;
    if (r === null || g === null || b === null || a === null || a < minAlpha) return null;
    return makeParsedColor(r, g, b, a);
  }

  const named = NAMED_COLORS[s];
  if (named) {
    const parsed = parseHexLiteral(named);
    return parsed && parsed.a >= minAlpha ? parsed : null;
  }

  return null;
}

function colorChroma(c: ParsedCssColor): number {
  return Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b);
}

function colorLuma(c: ParsedCssColor): number {
  return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
}

function isNeutralDefaultTextColor(c: ParsedCssColor): boolean {
  const chroma = colorChroma(c);
  const luma = colorLuma(c);
  return chroma <= 22 && (luma < 75 || luma > 200);
}

function parseBackgroundColor(el: HTMLElement): ParsedCssColor | null {
  const direct = el.style?.backgroundColor ?? '';
  if (direct) {
    return parseCssColorToHex(direct, 0.15);
  }
  const shorthand = el.style?.background ?? '';
  if (!shorthand || shorthand.includes('url(') || shorthand.includes('gradient(')) return null;
  const colorToken = shorthand.match(/rgba?\([^)]+\)|#[0-9a-fA-F]{3,8}\b|[a-zA-Z]+/g);
  if (!colorToken) return null;
  for (const token of colorToken) {
    const parsed = parseCssColorToHex(token, 0.15);
    if (parsed) return parsed;
  }
  return null;
}

function isHidden(el: HTMLElement): boolean {
  if (el.hasAttribute('hidden')) return true;
  const display = (el.style?.display ?? '').trim().toLowerCase();
  if (display === 'none') return true;
  const visibility = (el.style?.visibility ?? '').trim().toLowerCase();
  if (visibility === 'hidden') return true;
  return false;
}

function getAlign(el: HTMLElement): LineAlignKind | null {
  const ov = (el.getAttribute('data-ov-align') ?? '').trim().toLowerCase() as LineAlignKind;
  if (VALID_ALIGN_SET.has(ov) && ov !== 'left') return ov;
  const css = (el.style?.textAlign ?? '').trim().toLowerCase();
  if (css === 'center' || css === 'right' || css === 'justify') return css;
  return null;
}

function wrapAlign(lines: string[], align: LineAlignKind | null): string[] {
  if (!align) return lines;
  return lines.map((line) => (line.length > 0 ? `<div data-ov-align="${align}">${line}</div>` : line));
}

function maxBacktickRun(raw: string): number {
  let maxRun = 0;
  let cur = 0;
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '`') {
      cur += 1;
      if (cur > maxRun) maxRun = cur;
    } else {
      cur = 0;
    }
  }
  return maxRun;
}

function formatInlineCode(raw: string): string {
  if (!raw) return '';
  const delim = '`'.repeat(maxBacktickRun(raw) + 1);
  const pad =
    raw.startsWith('`') ||
    raw.endsWith('`') ||
    (raw.startsWith(' ') && raw.endsWith(' ') && !/^ +$/.test(raw))
      ? ' '
      : '';
  return `${delim}${pad}${raw}${pad}${delim}`;
}

interface InlineState {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  mark: boolean;
  color: string | null;
  inLink: boolean;
  preserveSpace: boolean;
}

const DEFAULT_INLINE_STATE: InlineState = {
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  mark: false,
  color: null,
  inLink: false,
  preserveSpace: false,
};

interface TextRun {
  kind: 'text';
  text: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  mark: boolean;
  color: string | null;
}

interface RawRun {
  kind: 'raw';
  text: string;
}

interface BreakRun {
  kind: 'br';
}

type InlineRun = TextRun | RawRun | BreakRun;

function sameFormat(a: TextRun, b: TextRun): boolean {
  return (
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.strike === b.strike &&
    a.mark === b.mark &&
    a.color === b.color
  );
}

function pushTextRun(out: InlineRun[], text: string, state: InlineState): void {
  if (!text) return;
  let normalized = text;
  const prev = out.at(-1);
  if (
    !state.preserveSpace &&
    prev &&
    prev.kind === 'text' &&
    prev.text.endsWith(' ') &&
    normalized.startsWith(' ')
  ) {
    normalized = normalized.replace(/^ +/, '');
    if (!normalized) return;
  }
  const next: TextRun = {
    kind: 'text',
    text: normalized,
    bold: state.bold,
    italic: state.italic,
    underline: state.underline,
    strike: state.strike,
    mark: state.mark,
    color: state.color,
  };
  if (prev && prev.kind === 'text' && sameFormat(prev, next)) {
    prev.text += normalized;
  } else {
    out.push(next);
  }
}

function hasFormatting(run: TextRun): boolean {
  return run.bold || run.italic || run.underline || run.strike || run.mark || run.color !== null;
}

function escapePlainMarks(text: string): string {
  // Keep pasted literal characters intact; only neutralise accidental unpaired formatting
  // is unnecessary here because inlineMarkdown handles common literal punctuation cleanly.
  return text;
}

function formatTextRun(run: TextRun): string {
  if (!run.text) return '';
  if (!hasFormatting(run)) return escapePlainMarks(run.text);
  const leading = /^\s*/.exec(run.text)?.[0] ?? '';
  const trailing = /\s*$/.exec(run.text)?.[0] ?? '';
  if (leading.length + trailing.length >= run.text.length) return run.text;
  let core = run.text.slice(leading.length, run.text.length - trailing.length);
  // Outermost-to-innermost: color -> mark -> strike -> underline -> bold -> italic
  if (run.italic) core = `*${core}*`;
  if (run.bold) core = `**${core}**`;
  if (run.underline) core = `<u>${core}</u>`;
  if (run.strike) core = `~~${core}~~`;
  if (run.mark) core = `==${core}==`;
  if (run.color) core = `<span data-ov-color="${run.color}">${core}</span>`;
  return `${leading}${core}${trailing}`;
}

function runsToMarkdown(runs: readonly InlineRun[], brToken: '\n' | '<br>'): string {
  // Group contiguous segments between explicit line breaks and format each segment cleanly.
  const segments: InlineRun[][] = [[]];
  for (const run of runs) {
    if (run.kind === 'br') {
      segments.push([]);
    } else {
      segments.at(-1)!.push(run);
    }
  }

  return segments
    .map((seg) => {
      let line = seg
        .map((r) => (r.kind === 'raw' ? r.text : r.kind === 'text' ? formatTextRun(r) : ''))
        .join('');
      line = line.replace(/^[ \t]+|[ \t]+$/g, '');
      return line;
    })
    .join(brToken);
}

function applyElementInlineStyle(el: HTMLElement, parent: InlineState, isValidLink: boolean): InlineState {
  const tag = el.tagName.toLowerCase();
  let { bold, italic, underline, strike, mark, color, inLink, preserveSpace } = parent;

  const fw = (el.style?.fontWeight ?? '').trim().toLowerCase();
  const fwNum = /^\d+$/.test(fw) ? Number.parseInt(fw, 10) : NaN;
  const explicitlyNotBold = fw === 'normal' || fw === 'lighter' || (Number.isFinite(fwNum) && fwNum < 500);
  const explicitlyBold = fw === 'bold' || fw === 'bolder' || (Number.isFinite(fwNum) && fwNum >= 600);
  if (tag === 'strong' || tag === 'b') {
    bold = !explicitlyNotBold;
  } else if (explicitlyBold) {
    bold = true;
  } else if (explicitlyNotBold) {
    bold = false;
  }

  const fs = (el.style?.fontStyle ?? '').trim().toLowerCase();
  const explicitlyNotItalic = fs === 'normal';
  const explicitlyItalic = fs === 'italic' || fs === 'oblique';
  if (tag === 'em' || tag === 'i') {
    italic = !explicitlyNotItalic;
  } else if (explicitlyItalic) {
    italic = true;
  } else if (explicitlyNotItalic) {
    italic = false;
  }

  const td = `${el.style?.textDecoration ?? ''} ${el.style?.textDecorationLine ?? ''}`.toLowerCase();
  if (!isValidLink && (tag === 'u' || tag === 'ins' || td.includes('underline'))) {
    underline = true;
  } else if (td.includes('none') && tag !== 'u' && tag !== 'ins') {
    underline = false;
  }
  if (tag === 's' || tag === 'del' || tag === 'strike' || td.includes('line-through')) {
    strike = true;
  }

  if (tag === 'mark') {
    mark = true;
  } else if (INLINE_HIGHLIGHT_TAGS.has(el.tagName)) {
    const bg = parseBackgroundColor(el);
    if (bg && colorChroma(bg) > 24) {
      mark = true;
    }
  }

  if (!isValidLink) {
    const ovColor = (el.getAttribute('data-ov-color') ?? '').trim().toLowerCase();
    if (ovColor && (VALID_NAMED_OV_COLORS.has(ovColor) || /^#[0-9a-f]{6}$/.test(ovColor))) {
      color = ovColor;
    } else {
      const rawColor = el.style?.color || (tag === 'font' ? el.getAttribute('color') ?? '' : '');
      if (rawColor) {
        const parsed = parseCssColorToHex(rawColor);
        if (parsed) {
          color = isNeutralDefaultTextColor(parsed) ? null : parsed.hex;
        }
      }
    }
  }

  const ws = (el.style?.whiteSpace ?? '').trim().toLowerCase();
  if (tag === 'pre' || ws === 'pre' || ws === 'pre-wrap' || ws === 'break-spaces') {
    preserveSpace = true;
  }

  if (isValidLink) inLink = true;
  return { bold, italic, underline, strike, mark, color, inLink, preserveSpace };
}

function collectInlineRuns(node: Node, state: InlineState, out: InlineRun[]): void {
  if (node.nodeType === 3 /* TEXT_NODE */) {
    const raw = (node.textContent ?? '').replace(/\u00a0/g, ' ');
    const text = state.preserveSpace ? raw : raw.replace(/[\t\n\r ]+/g, ' ');
    pushTextRun(out, text, state);
    return;
  }
  if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
  const el = node as HTMLElement;
  if (isHidden(el)) return;
  const tag = el.tagName.toLowerCase();
  if (tag === 'br') {
    out.push({ kind: 'br' });
    return;
  }
  if (tag === 'input' || tag === 'button' || tag === 'img') return;

  if (tag === 'code' || tag === 'kbd' || tag === 'samp') {
    const rawCode = (el.textContent ?? '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
    if (rawCode) {
      const parts = rawCode.split('\n');
      parts.forEach((part, idx) => {
        if (idx > 0) out.push({ kind: 'br' });
        if (part) out.push({ kind: 'raw', text: formatInlineCode(part) });
      });
    }
    return;
  }

  if (tag === 'a' && !state.inLink) {
    const href = (el.getAttribute('href') ?? '').trim();
    if (href && isSafeHttpUrl(href)) {
      const childState = applyElementInlineStyle(el, state, true);
      const childRuns: InlineRun[] = [];
      for (const child of el.childNodes) {
        collectInlineRuns(child, childState, childRuns);
      }
      const label = runsToMarkdown(childRuns, '<br>');
      if (label) {
        out.push({ kind: 'raw', text: inlineLinkMarkdown(label, href, '') });
      }
      return;
    }
  }

  const nextState = applyElementInlineStyle(el, state, false);
  for (const child of el.childNodes) {
    collectInlineRuns(child, nextState, out);
  }
}

function serializeNodesInline(
  nodes: readonly Node[],
  state: InlineState,
  brToken: '\n' | '<br>',
): string {
  const runs: InlineRun[] = [];
  for (const node of nodes) {
    collectInlineRuns(node, state, runs);
  }
  return runsToMarkdown(runs, brToken);
}

function extractPreLanguage(el: HTMLElement): string {
  const code = el.querySelector('code');
  const candidates = [el.getAttribute('data-lang') ?? '', code?.className ?? '', el.className ?? ''];
  for (const c of candidates) {
    const direct = c.trim();
    if (direct && SAFE_LANG_RE.test(direct) && !direct.includes('language-')) return direct;
    const match = /(?:^|\s)language-([a-zA-Z0-9_+-]{1,24})(?:\s|$)/.exec(c);
    if (match?.[1]) return match[1];
  }
  return '';
}

function hasBlockChild(el: HTMLElement): boolean {
  for (const child of el.children) {
    if (BLOCK_ELEMENTS.has(child.tagName)) return true;
  }
  return false;
}

function serializeList(list: HTMLElement, parentState: InlineState, indent: string): string[] {
  const isOrdered = list.tagName === 'OL';
  const startAttr = Number(list.getAttribute('start'));
  let index = Number.isSafeInteger(startAttr) && startAttr > 0 ? startAttr : 1;
  const lines: string[] = [];

  for (const child of list.children) {
    if (child.tagName !== 'LI') continue;
    const li = child as HTMLElement;
    if (isHidden(li)) continue;
    const liState = applyElementInlineStyle(li, parentState, false);
    const liAlign = getAlign(li);

    const inlineNodes: Node[] = [];
    const nestedLists: HTMLElement[] = [];
    let todoChecked: boolean | null = null;

    for (let node = li.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === 1) {
        const childEl = node as HTMLElement;
        if (childEl.tagName === 'UL' || childEl.tagName === 'OL') {
          nestedLists.push(childEl);
          continue;
        }
        if (
          todoChecked === null &&
          inlineNodes.every((n) => (n.textContent ?? '').trim() === '') &&
          childEl.tagName === 'INPUT' &&
          (childEl as HTMLInputElement).type === 'checkbox'
        ) {
          todoChecked = (childEl as HTMLInputElement).checked || childEl.hasAttribute('checked');
          continue;
        }
      }
      inlineNodes.push(node);
    }

    const text = serializeNodesInline(inlineNodes, liState, '<br>');
    const marker =
      todoChecked !== null
        ? `- [${todoChecked ? 'x' : ' '}]`
        : isOrdered
          ? `${index++}.`
          : '-';
    if (text || nestedLists.length === 0) {
      lines.push(...wrapAlign([`${indent}${marker} ${text}`], liAlign));
    }
    for (const nested of nestedLists) {
      lines.push(...serializeList(nested, liState, indent + '    '));
    }
  }
  return lines;
}

function serializeMixedTable(table: HTMLElement, parentState: InlineState): string[] {
  const lines: string[] = [];
  const rows = table.querySelectorAll('tr');
  for (const tr of rows) {
    if (isHidden(tr as HTMLElement)) continue;
    const cells: string[] = [];
    for (const cell of tr.children) {
      if (cell.tagName !== 'TD' && cell.tagName !== 'TH') continue;
      const cellEl = cell as HTMLElement;
      const cellState = applyElementInlineStyle(cellEl, parentState, false);
      const text = serializeNodesInline(Array.from(cellEl.childNodes), cellState, '<br>');
      if (text) cells.push(text);
    }
    if (cells.length > 0) lines.push(cells.join(' | '));
  }
  return lines;
}

function serializeBlock(el: HTMLElement, parentState: InlineState): string[] {
  if (isHidden(el)) return [];
  const tag = el.tagName.toLowerCase();
  const state = applyElementInlineStyle(el, parentState, false);
  const align = getAlign(el);

  if (tag === 'hr') return ['---'];

  if (tag === 'pre') {
    const code = el.querySelector('code') as HTMLElement | null;
    const raw = ((code ?? el).textContent ?? '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
    const lang = extractPreLanguage(el);
    const fence = '`'.repeat(Math.max(3, maxBacktickRun(raw) + 1));
    return [`${fence}${lang}\n${raw}\n${fence}`];
  }

  if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') {
    const level = tag === 'h1' ? '#' : tag === 'h2' ? '##' : '###';
    const text = serializeNodesInline(Array.from(el.childNodes), state, '<br>');
    return text ? wrapAlign([`${level} ${text}`], align) : [];
  }

  if (tag === 'blockquote') {
    const inner = hasBlockChild(el)
      ? serializeChildren(el, state, '<br>')
      : serializeNodesInline(Array.from(el.childNodes), state, '<br>').split('<br>');
    const nonEmpty = inner.filter((ln) => ln.trim().length > 0);
    return nonEmpty.length > 0 ? wrapAlign(nonEmpty.map((ln) => `> ${ln}`), align) : [];
  }

  if (tag === 'ul' || tag === 'ol') {
    return serializeList(el, state, '');
  }

  if (tag === 'table') {
    return serializeMixedTable(el, state);
  }

  if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot' || tag === 'tr') {
    return serializeChildren(el, state, '<br>');
  }

  if (hasBlockChild(el)) {
    return wrapAlign(serializeChildren(el, state, '\n'), align);
  }

  const text = serializeNodesInline(Array.from(el.childNodes), state, '\n');
  if (!text) return [];
  return wrapAlign(text.split('\n'), align);
}

function serializeChildren(
  parent: HTMLElement,
  parentState: InlineState,
  brToken: '\n' | '<br>',
): string[] {
  const lines: string[] = [];
  let loose: Node[] = [];

  const flushLoose = () => {
    if (loose.length === 0) return;
    const text = serializeNodesInline(loose, parentState, brToken);
    loose = [];
    if (text.trim().length > 0) {
      for (const part of text.split('\n')) {
        if (part.trim().length > 0 || lines.length > 0) lines.push(part);
      }
    }
  };

  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1 && BLOCK_ELEMENTS.has((node as HTMLElement).tagName)) {
      flushLoose();
      lines.push(...serializeBlock(node as HTMLElement, parentState));
      continue;
    }
    loose.push(node);
  }
  flushLoose();
  return lines;
}

function collapseBlankLines(md: string): string {
  const rawLines = md.split('\n');
  const out: string[] = [];
  let inFence = false;
  let blankRun = 0;

  for (const line of rawLines) {
    if (/^`{3,}/.test(line)) {
      inFence = !inFence;
      blankRun = 0;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    if (line.trim() === '') {
      blankRun += 1;
      if (blankRun <= 1) out.push('');
    } else {
      blankRun = 0;
      out.push(line);
    }
  }

  while (out.length > 0 && out[0]!.trim() === '') out.shift();
  while (out.length > 0 && out.at(-1)!.trim() === '') out.pop();
  return out.join('\n');
}

/**
 * Converts clipboard `text/html` into OmniView's safe WYSIWYG Markdown subset,
 * preserving font colors, bold/italic/underline/strike, highlights, links,
 * headings, lists, blockquotes, code blocks, horizontal rules, and alignment.
 */
export function clipboardHtmlToMarkdown(html: string): string | null {
  if (!html || html.length > MAX_HTML_LENGTH) return null;
  if (typeof DOMParser === 'undefined') return null;

  const doc = new DOMParser().parseFromString(html, 'text/html');
  const body = doc.body;
  if (!body) return null;

  body.querySelectorAll(REMOVED_TAGS).forEach((el) => el.remove());

  const lines = serializeChildren(body, DEFAULT_INLINE_STATE, '\n');
  const collapsed = collapseBlankLines(lines.join('\n'));
  return collapsed.trim().length > 0 ? collapsed : null;
}
