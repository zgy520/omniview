/**
 * Turns copied HTML into a note document.
 *
 * The HTML is read in an inert `DOMParser` document: nothing in it runs or loads, and only the
 * formats of `noteDoc.ts` come out.
 */

import type { TextAlignKind as LineAlignKind } from '../blockSchemas';
import { isSafeHttpUrl, lineNode, textNode, type DocMark, type DocNode, type NoteDoc } from '../noteDoc';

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

interface InlineState {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  mark: boolean;
  color: string | null;
  inLink: boolean;
  preserveSpace: boolean;
  href?: string;
}

const DEFAULT_INLINE_STATE: InlineState = {
  bold: false, italic: false, underline: false, strike: false, mark: false, color: null, inLink: false, preserveSpace: false,
};

function marksOf(state: InlineState, code = false): DocMark[] {
  const marks: DocMark[] = [];
  if (state.href) marks.push({ type: 'link', attrs: { href: state.href } });
  if (state.color) marks.push({ type: 'color', attrs: { value: state.color } });
  if (state.bold) marks.push({ type: 'bold' });
  if (state.italic) marks.push({ type: 'italic' });
  if (state.underline) marks.push({ type: 'underline' });
  if (state.strike) marks.push({ type: 'strike' });
  if (state.mark) marks.push({ type: 'highlight' });
  if (code) marks.push({ type: 'code' });
  return marks;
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

/** The lines of some inline content. Spaces collapse as they do on the page it came from. */
class Lines {
  readonly all: DocNode[][] = [[]];

  add(value: string, state: InlineState, code = false): void {
    if (!value) return;
    const line = this.all.at(-1)!;
    const last = line.at(-1);
    const next = !state.preserveSpace && !code && last?.text?.endsWith(' ') ? value.replace(/^ +/, '') : value;
    if (!next) return;
    const marks = marksOf(state, code);
    if (last && JSON.stringify(last.marks ?? []) === JSON.stringify(marks)) last.text += next;
    else line.push(textNode(next, marks));
  }

  break(): void {
    this.all.push([]);
  }

  /** Without the blanks around each line. */
  trimmed(): DocNode[][] {
    for (const line of this.all) {
      const edge = (index: number, blank: RegExp) => {
        for (let node = line.at(index); node; node = line.at(index)) {
          if (node.marks?.some((mark) => mark.type === 'code')) return;
          node.text = node.text!.replace(blank, '');
          if (node.text) return;
          line.splice(index, 1);
        }
      };
      edge(0, /^[ \t]+/);
      edge(-1, /[ \t]+$/);
    }
    return this.all;
  }
}

function collectInline(node: Node, state: InlineState, out: Lines): void {
  if (node.nodeType === 3) {
    const raw = (node.textContent ?? '').replace(/\u00a0/g, ' ');
    if (!state.preserveSpace) {
      out.add(raw.replace(/[\t\n\r ]+/g, ' '), state);
      return;
    }
    raw.replace(/\r\n?/g, '\n').split('\n').forEach((part, i) => {
      if (i > 0) out.break();
      out.add(part, state);
    });
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as HTMLElement;
  if (isHidden(el)) return;
  const tag = el.tagName.toLowerCase();
  if (tag === 'br') {
    out.break();
    return;
  }
  if (tag === 'input' || tag === 'button' || tag === 'img') return;
  if (tag === 'code' || tag === 'kbd' || tag === 'samp') {
    const raw = (el.textContent ?? '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
    raw.split('\n').forEach((part, i) => {
      if (i > 0) out.break();
      out.add(part, state, true);
    });
    return;
  }
  const href = tag === 'a' && !state.inLink ? (el.getAttribute('href') ?? '').trim() : '';
  const isLink = href !== '' && isSafeHttpUrl(href);
  const next = applyElementInlineStyle(el, state, isLink);
  const target = isLink ? href : state.href;
  for (const child of el.childNodes) collectInline(child, target ? { ...next, href: target } : next, out);
}

function inlineLines(nodes: readonly Node[], state: InlineState): DocNode[][] {
  const out = new Lines();
  for (const node of nodes) collectInline(node, state, out);
  return out.trimmed();
}

/** Several lines within one block. */
function joinLines(lines: DocNode[][]): DocNode[] {
  return lines.flatMap((line, i) => (i > 0 ? [{ type: 'hardBreak' }, ...line] : line));
}

const alignAttr = (align: LineAlignKind | null) => (align ? { align } : {});

/** A line that has no alignment of its own takes that of the element around it. */
function withAlign(nodes: DocNode[], align: LineAlignKind | null): DocNode[] {
  if (!align) return nodes;
  return nodes.map((node) =>
    ['paragraph', 'heading', 'quote', 'todo'].includes(node.type) && node.content && !node.attrs?.align
      ? { ...node, attrs: { ...node.attrs, align } }
      : node);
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

/** The items of a list. Check boxes are lines of their own and leave it. */
function readList(list: HTMLElement, parentState: InlineState): DocNode[] {
  const isOrdered = list.tagName === 'OL';
  const startAttr = Number(list.getAttribute('start'));
  const start = isOrdered && Number.isSafeInteger(startAttr) && startAttr > 1 ? startAttr : 1;
  const out: DocNode[] = [];
  const addItem = (item: DocNode) => {
    const last = out.at(-1);
    if (last && (last.type === 'bulletList' || last.type === 'orderedList')) last.content!.push(item);
    else out.push({ type: isOrdered ? 'orderedList' : 'bulletList', ...(start > 1 && out.length === 0 ? { attrs: { start } } : {}), content: [item] });
  };

  for (const child of list.children) {
    // Some editors put a nested list beside the item it belongs to.
    if (child.tagName === 'UL' || child.tagName === 'OL') {
      const below = readList(child as HTMLElement, parentState).filter((node) => node.type !== 'todo');
      const item = out.at(-1)?.content?.at(-1);
      if (item?.type === 'listItem') item.content!.push(...below);
      else out.push(...below);
      continue;
    }
    if (child.tagName !== 'LI' || isHidden(child as HTMLElement)) continue;
    const li = child as HTMLElement;
    const state = applyElementInlineStyle(li, parentState, false);
    const inline: Node[] = [];
    const nested: DocNode[] = [];
    let checked: boolean | null = null;
    const visit = (parent: HTMLElement) => {
      for (const node of parent.childNodes) {
        const el = node.nodeType === 1 ? node as HTMLElement : null;
        if (el && (el.tagName === 'UL' || el.tagName === 'OL')) nested.push(...readList(el, state));
        else if (el?.tagName === 'INPUT' && (el as HTMLInputElement).type === 'checkbox' && checked === null) {
          checked = (el as HTMLInputElement).checked || el.hasAttribute('checked');
        } else if (el && el.querySelector('ul, ol, input[type="checkbox"]')) visit(el);
        else {
          if (el && BLOCK_ELEMENTS.has(el.tagName) && inline.length > 0) inline.push(li.ownerDocument.createElement('br'));
          inline.push(node);
        }
      }
    };
    visit(li);
    const lines = inlineLines(inline, state).filter((line, _i, all) => line.length > 0 || all.length === 1);
    const content = joinLines(lines);
    const align = alignAttr(getAlign(li));
    if (checked !== null) {
      out.push(lineNode('todo', content, { ...align, ...(checked ? { checked } : {}) }), ...nested);
    } else if (content.length > 0 || nested.length === 0) {
      const lists = nested.filter((node) => node.type !== 'todo');
      addItem({ type: 'listItem', content: [lineNode('paragraph', content, align), ...lists] });
      out.push(...nested.filter((node) => node.type === 'todo'));
    } else out.push(...nested);
  }
  return out;
}

/** A table among other text: one line per row. A table alone becomes a table block elsewhere. */
function readMixedTable(table: HTMLElement, parentState: InlineState): DocNode[] {
  const lines: DocNode[] = [];
  for (const tr of table.querySelectorAll('tr')) {
    if (isHidden(tr as HTMLElement)) continue;
    const row: DocNode[] = [];
    for (const cell of tr.children) {
      if (cell.tagName !== 'TD' && cell.tagName !== 'TH') continue;
      const state = applyElementInlineStyle(cell as HTMLElement, parentState, false);
      const content = joinLines(inlineLines(Array.from(cell.childNodes), state));
      if (content.length === 0) continue;
      if (row.length > 0) row.push(textNode(' | '));
      row.push(...content);
    }
    if (row.length > 0) lines.push(lineNode('paragraph', row));
  }
  return lines;
}

function readBlock(el: HTMLElement, parentState: InlineState): DocNode[] {
  if (isHidden(el)) return [];
  const tag = el.tagName.toLowerCase();
  const state = applyElementInlineStyle(el, parentState, false);
  const align = getAlign(el);
  if (tag === 'hr') return [{ type: 'divider' }];
  if (tag === 'pre') {
    const code = el.querySelector('code') as HTMLElement | null;
    const raw = ((code ?? el).textContent ?? '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/\n$/, '');
    const lang = extractPreLanguage(el);
    return [lineNode('codeBlock', raw ? [textNode(raw)] : [], lang ? { language: lang } : {})];
  }
  if (/^h[1-6]$/.test(tag)) {
    const content = joinLines(inlineLines(Array.from(el.childNodes), { ...state, bold: false }));
    return content.length > 0
      ? [lineNode('heading', content, { ...alignAttr(align), level: Math.min(3, Number(tag[1])) })]
      : [];
  }
  if (tag === 'blockquote') {
    return withAlign(readChildren(el, state)
      .filter((node) => node.type !== 'paragraph' || node.content)
      .map((node) => (node.type === 'paragraph' ? { ...node, type: 'quote' } : node)), align);
  }
  if (tag === 'ul' || tag === 'ol') return withAlign(readList(el, state), align);
  if (tag === 'table') return readMixedTable(el, state);
  if (hasBlockChild(el)) return withAlign(readChildren(el, state), align);
  const lines = inlineLines(Array.from(el.childNodes), state);
  // A break at the very end only holds an empty line open.
  if (lines.length > 1 && lines.at(-1)!.length === 0) lines.pop();
  return withAlign(lines.map((line) => lineNode('paragraph', line)), align);
}

function readChildren(parent: HTMLElement, state: InlineState): DocNode[] {
  const out: DocNode[] = [];
  let loose: Node[] = [];
  const flush = () => {
    const lines = loose.length > 0 ? inlineLines(loose, state) : [];
    loose = [];
    if (lines.some((line) => line.length > 0)) out.push(...lines.map((line) => lineNode('paragraph', line)));
  };
  for (const node of parent.childNodes) {
    if (node.nodeType === 1 && BLOCK_ELEMENTS.has((node as HTMLElement).tagName)) {
      flush();
      out.push(...readBlock(node as HTMLElement, state));
    } else loose.push(node);
  }
  flush();
  return out;
}

export function htmlToDoc(html: string): NoteDoc | null {
  if (!html || html.length > MAX_HTML_LENGTH || typeof DOMParser === 'undefined') return null;
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  body.querySelectorAll(REMOVED_TAGS).forEach((el) => el.remove());
  const blank = (node: DocNode | undefined) => node?.type === 'paragraph' && !node.content;
  const content = readChildren(body, DEFAULT_INLINE_STATE)
    .filter((node, i, all) => !blank(node) || !blank(all[i - 1]));
  while (blank(content[0])) content.shift();
  while (blank(content.at(-1))) content.pop();
  return content.length > 0 ? { type: 'doc', content } : null;
}
