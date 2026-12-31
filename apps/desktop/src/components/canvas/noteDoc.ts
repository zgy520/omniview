/**
 * The document format of canvas notes (ADR-028): text and formats are kept apart, so no character
 * a user types can be mistaken for a format. This module knows the format but not the editor, so
 * reading a page never loads the editor.
 */

import { isValidTextColorValue, TEXT_ALIGN_KINDS, type TextAlignKind } from './blockSchemas';

export interface DocMark {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface DocNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
  text?: string;
  marks?: DocMark[];
}

export interface NoteDoc extends DocNode {
  type: 'doc';
  content: DocNode[];
}

type AttrCheck = (value: unknown) => boolean;

const align: AttrCheck = (v) => TEXT_ALIGN_KINDS.includes(v as TextAlignKind);
const text: AttrCheck = (v) => typeof v === 'string';
const INLINE = ['text', 'hardBreak'];
const LISTS = ['bulletList', 'orderedList'];

/** Every node of this version: what it may hold, and its attributes. Those may all be left out. */
const NODES: Record<string, { holds: readonly string[]; attrs?: Record<string, AttrCheck> }> = {
  paragraph: { holds: INLINE, attrs: { align } },
  heading: { holds: INLINE, attrs: { align, level: (v) => v === 1 || v === 2 || v === 3 } },
  quote: { holds: INLINE, attrs: { align } },
  todo: { holds: INLINE, attrs: { align, checked: (v) => typeof v === 'boolean' } },
  codeBlock: { holds: ['text'], attrs: { language: text } },
  bulletList: { holds: ['listItem'] },
  orderedList: { holds: ['listItem'], attrs: { start: (v) => Number.isSafeInteger(v) && (v as number) > 0 } },
  listItem: { holds: ['paragraph', ...LISTS] },
  divider: { holds: [] },
  image: { holds: [], attrs: { align, attachmentId: text, alt: text } },
  hardBreak: { holds: [] },
};
const TOP_LEVEL = Object.keys(NODES).filter((type) => type !== 'listItem' && type !== 'hardBreak');

const MARKS: Record<string, Record<string, AttrCheck>> = {
  bold: {},
  italic: {},
  underline: {},
  strike: {},
  highlight: {},
  code: {},
  color: { value: (v) => typeof v === 'string' && v !== 'default' && isValidTextColorValue(v) },
  link: { href: (v) => typeof v === 'string' && isSafeHttpUrl(v) },
};

const MAX_DEPTH = 100;

export function isSafeHttpUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function attrsKnown(attrs: unknown, known: Record<string, AttrCheck>): boolean {
  if (attrs === undefined) return true;
  return isRecord(attrs) && Object.entries(attrs).every(([key, value]) => known[key]?.(value) ?? false);
}

function nodeKnown(node: unknown, allowed: readonly string[], depth: number): boolean {
  if (!isRecord(node) || typeof node.type !== 'string' || !allowed.includes(node.type) || depth > MAX_DEPTH) return false;
  if (node.type === 'text' || node.type === 'hardBreak') {
    if (node.type === 'text' && (typeof node.text !== 'string' || !node.text)) return false;
    if (node.marks === undefined) return true;
    return Array.isArray(node.marks) && node.marks.every((mark) =>
      isRecord(mark) && typeof mark.type === 'string' && Object.hasOwn(MARKS, mark.type) &&
      attrsKnown(mark.attrs, MARKS[mark.type]!) &&
      Object.keys(MARKS[mark.type]!).every((key) => isRecord(mark.attrs) && key in mark.attrs));
  }
  const spec = NODES[node.type]!;
  const content = node.content ?? [];
  if (!attrsKnown(node.attrs, spec.attrs ?? {}) || !Array.isArray(content)) return false;
  if (node.type === 'image' && !(isRecord(node.attrs) && node.attrs.attachmentId)) return false;
  if (node.type === 'codeBlock' && content.some((child) => isRecord(child) && child.marks !== undefined)) return false;
  if (LISTS.includes(node.type) && content.length === 0) return false;
  if (node.type === 'listItem') {
    // One line of text, then the lists below it.
    if (!isRecord(content[0]) || content[0].type !== 'paragraph') return false;
    if (content.slice(1).some((child) => isRecord(child) && child.type === 'paragraph')) return false;
  }
  return content.every((child) => nodeKnown(child, spec.holds, depth + 1));
}

/** Whether this version understands all of it. If not, the note may be shown but not rewritten. */
export function isSupportedDoc(doc: unknown): doc is NoteDoc {
  return isRecord(doc) && doc.type === 'doc' && Array.isArray(doc.content) &&
    Object.keys(doc).every((key) => key === 'type' || key === 'content') &&
    doc.content.every((node) => nodeKnown(node, TOP_LEVEL, 0));
}

export const textNode = (value: string, marks?: DocMark[]): DocNode =>
  marks?.length ? { type: 'text', text: value, marks } : { type: 'text', text: value };

export function lineNode(type: string, content: DocNode[], attrs?: Record<string, unknown>): DocNode {
  return {
    type,
    ...(attrs && Object.keys(attrs).length > 0 ? { attrs } : {}),
    ...(content.length > 0 ? { content } : {}),
  };
}

/** Text as it is, one paragraph per line. */
export function textToDoc(value: string): NoteDoc {
  const lines = value === '' ? [] : value.replace(/\r\n?/g, '\n').split('\n');
  return { type: 'doc', content: lines.map((line) => lineNode('paragraph', line ? [textNode(line)] : [])) };
}

export const childrenOf = (node: DocNode): DocNode[] => (Array.isArray(node.content) ? node.content : []);

/** The visible text of one line, without its formats. */
export function inlineText(node: DocNode): string {
  if (node.type === 'text') return typeof node.text === 'string' ? node.text : '';
  if (node.type === 'hardBreak') return '\n';
  return childrenOf(node).map(inlineText).join('');
}

/** Nothing but blank paragraphs. Pictures, dividers, lists and empty check boxes are content. */
export function isEmptyDoc(doc: NoteDoc): boolean {
  return doc.content.every((node) => node.type === 'paragraph' && !inlineText(node).trim());
}

interface TextOptions {
  /** Write where a link leads after its label. */
  links?: boolean;
  /** Stands in for a picture, which plain text cannot hold. */
  imageNote?: string;
}

function linesOf(node: DocNode, opts: TextOptions, indent: string): string[] {
  const line = () => childrenOf(node).map((child) => {
    const href = opts.links && child.marks?.find((mark) => mark.type === 'link')?.attrs?.href;
    const value = inlineText(child);
    return href && href !== value ? `${value} (${String(href)})` : value;
  }).join('');
  switch (node.type) {
    case 'bulletList':
    case 'orderedList': {
      const start = node.type === 'orderedList' ? Number(node.attrs?.start ?? 1) : 0;
      return childrenOf(node).flatMap((item, i) => {
        const [first, ...below] = childrenOf(item);
        const marker = node.type === 'orderedList' ? `${start + i}. ` : '- ';
        return [
          indent + marker + (first ? linesOf(first, opts, '').join('\n') : ''),
          ...below.flatMap((list) => linesOf(list, opts, `${indent}    `)),
        ];
      });
    }
    case 'todo': return [`- [${node.attrs?.checked ? 'x' : ' '}] ${line()}`];
    case 'divider': return ['---'];
    case 'image': {
      const alt = typeof node.attrs?.alt === 'string' ? node.attrs.alt : '';
      const value = [opts.imageNote && `[${opts.imageNote}]`, alt].filter(Boolean).join(' ');
      return value ? [value] : [];
    }
    default: return [line()];
  }
}

/** Readable text: every character as typed, with list markers and check boxes. */
export function docToText(doc: NoteDoc, opts: TextOptions = {}): string {
  return doc.content.flatMap((node) => linesOf(node, opts, '')).join('\n');
}

/** What a search looks through: the text, then the addresses behind it. */
export function docSearchText(doc: NoteDoc): string {
  const hrefs: string[] = [];
  const visit = (node: DocNode) => {
    for (const mark of Array.isArray(node.marks) ? node.marks : []) {
      if (typeof mark?.attrs?.href === 'string') hrefs.push(mark.attrs.href);
    }
    childrenOf(node).forEach(visit);
  };
  visit(doc);
  return [docToText(doc), ...new Set(hrefs)].join('\n');
}

/**
 * Pictures a stored note refers to, in order. Read from the stored text, so that a picture in a
 * format of a later version, or in a note from before this format, is kept as well.
 */
export function noteAttachmentIds(payloadJson: string): string[] {
  const ids = new Set<string>();
  // Most notes have none, and this runs on every key press.
  if (!payloadJson.includes('"attachmentId"') && !payloadJson.includes('](ov-att://')) return [];
  for (const [, id, legacy] of payloadJson.matchAll(/"attachmentId":"([^"\\]+)"|\]\(ov-att:\/\/([A-Za-z0-9_-]+)\)/g)) {
    ids.add((id ?? legacy)!);
  }
  return [...ids];
}

/** The document with the check box at a top-level position turned over. */
export function toggleTodoAt(doc: NoteDoc, index: number): NoteDoc {
  return {
    ...doc,
    content: doc.content.map((node, i) => {
      if (i !== index || node.type !== 'todo') return node;
      const { checked, ...attrs } = node.attrs ?? {};
      return { ...node, attrs: checked ? attrs : { ...attrs, checked: true } };
    }),
  };
}

// --- Markdown export. `crates/omniview-notes/src/doc_markdown.rs` writes the same; both are held
// to `tests/fixtures/note-doc.json`.

const MARK_ORDER = ['link', 'bold', 'italic', 'strike', 'underline', 'highlight', 'code'];
const PAIRED: Record<string, [mark: string, tag: string]> = { bold: ['**', 'strong'], italic: ['*', 'em'], strike: ['~~', 'del'] };
const isSpace = (ch: string) => ch === '' || /\s/.test(ch);
const isLetter = (ch: string) => /[\p{Alphabetic}\p{N}]/u.test(ch);
const isPunct = (ch: string) => !isSpace(ch) && !isLetter(ch);

/** Escapes only what a Markdown reader would take for a mark: `a[0]` and `2 * 3` stay as they are. */
function escapeInline(value: string, inLabel: boolean): string {
  const chars = Array.from(value);
  return chars.map((ch, i) => {
    const prev = chars[i - 1] ?? '';
    const next = chars[i + 1] ?? '';
    let mark = false;
    if (ch === '\\') mark = next === '' || /[!-/:-@[-`{-~]/.test(next);
    else if (ch === '`') mark = true;
    else if (ch === '*') mark = !(prev && isSpace(prev) && next && isSpace(next));
    else if (ch === '_') mark = !(prev && isLetter(prev) && next && isLetter(next));
    else if (ch === '~') mark = next === '~';
    else if (ch === '[') mark = inLabel;
    else if (ch === ']') mark = inLabel || next === '(';
    else if (ch === '<') mark = /[a-z/!?]/i.test(next);
    else if (ch === '&') mark = /^#?[a-z0-9]+;/i.test(chars.slice(i + 1, i + 34).join(''));
    return mark ? `\\${ch}` : ch;
  }).join('');
}

function codeSpan(value: string): string {
  const longest = Math.max(0, ...Array.from(value.matchAll(/`+/g), (m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  const pad = /^`|`$|^ .* $/.test(value) && value.trim() ? ' ' : '';
  return fence + pad + value + pad + fence;
}

function linkTarget(href: string): string {
  let depth = 0;
  for (const ch of href) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (depth < 0) break;
  }
  const safe = href.replace(/\s/g, encodeURIComponent).replace(/</g, '%3C').replace(/>/g, '%3E');
  return depth === 0 ? safe : safe.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

const hasMark = (node: DocNode, type: string) => node.marks?.some((mark) => mark.type === type) ?? false;
const hrefOf = (node: DocNode) => String(node.marks?.find((mark) => mark.type === 'link')?.attrs?.href ?? '');

function wrapMark(type: string, body: string, before: string, after: string): string {
  const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(body)!;
  if (!core) return body;
  if (type === 'underline') return `${lead}<u>${core}</u>${trail}`;
  if (type === 'highlight') return `${lead}==${core}==${trail}`;
  const [mark, tag] = PAIRED[type]!;
  const prev = lead ? ' ' : before;
  const next = trail ? ' ' : after;
  const chars = Array.from(core!);
  // Readers do not take a mark between a letter and punctuation, or next to another one.
  const opens = isSpace(prev) || isPunct(prev) || !isPunct(chars[0]!);
  const closes = isSpace(next) || isPunct(next) || !isPunct(chars.at(-1)!);
  const touches = prev === mark[0] || next === mark[0];
  return opens && closes && !touches
    ? `${lead}${mark}${core}${mark}${trail}`
    : `${lead}<${tag}>${core}</${tag}>${trail}`;
}

function inlineMarkdown(nodes: readonly DocNode[], level: number, before: string, after: string, inLabel = false): string {
  const type = MARK_ORDER[level];
  if (!type) return nodes.map((node) => (node.type === 'hardBreak' ? '<br>' : escapeInline(inlineText(node), inLabel))).join('');
  let out = '';
  for (let i = 0; i < nodes.length;) {
    const on = hasMark(nodes[i]!, type);
    let end = i + 1;
    while (end < nodes.length && hasMark(nodes[end]!, type) === on && (type !== 'link' || hrefOf(nodes[end]!) === hrefOf(nodes[i]!))) end += 1;
    const run = nodes.slice(i, end);
    const prev = Array.from(out).at(-1) ?? before;
    const next = end < nodes.length ? Array.from(inlineText(nodes[end]!))[0] ?? '' : after;
    if (!on) out += inlineMarkdown(run, level + 1, prev, next, inLabel);
    else if (type === 'code') out += run.map((node) => (node.type === 'hardBreak' ? '<br>' : codeSpan(inlineText(node)))).join('');
    else if (type === 'link') {
      const href = hrefOf(run[0]!);
      const plain = run.every((node) => (node.marks?.length ?? 0) === 1) && run.map(inlineText).join('') === href;
      out += plain ? `<${linkTarget(href)}>` : `[${inlineMarkdown(run, level + 1, '[', ']', true)}](${linkTarget(href)})`;
    } else {
      const inner = PAIRED[type]?.[0][0] ?? '>';
      out += wrapMark(type, inlineMarkdown(run, level + 1, inner, inner, inLabel), prev, next);
    }
    i = end;
  }
  return out;
}

/** Keeps the start of a paragraph from being read as a heading, a list, a quote or code. */
function guardLine(line: string): string {
  const [indent] = /^[ \t]*/.exec(line)!;
  const columns = indent.replace(/\t/g, '    ').length;
  const rest = line.slice(indent.length)
    .replace(/^(?=#{1,6}(?:\s|$)|>|[-+](?:\s|$)|-{3,}\s*$|\[[ xX]\]\s|\[[^\]]+\]:)/, '\\')
    .replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2');
  return (columns > 3 ? '&nbsp;'.repeat(columns) : indent) + rest;
}

function blockMarkdown(node: DocNode, image: (id: string, alt: string) => string, indent: string): string[] {
  const line = () => inlineMarkdown(childrenOf(node), 0, '', '');
  switch (node.type) {
    case 'heading': return [`${'#'.repeat(Number(node.attrs?.level ?? 1))} ${line()}`];
    case 'quote': return [`> ${guardLine(line())}`];
    case 'todo': return [`- [${node.attrs?.checked ? 'x' : ' '}] ${line()}`];
    case 'divider': return ['---'];
    case 'image': return [image(String(node.attrs?.attachmentId ?? ''), String(node.attrs?.alt ?? ''))];
    case 'codeBlock': {
      const value = inlineText(node);
      const longest = Math.max(0, ...Array.from(value.matchAll(/`+/g), (m) => m[0].length));
      const fence = '`'.repeat(Math.max(3, longest + 1));
      return [`${fence}${String(node.attrs?.language ?? '')}\n${value}\n${fence}`];
    }
    case 'bulletList':
    case 'orderedList': {
      const start = Number(node.attrs?.start ?? 1);
      return [childrenOf(node).map((item, i) => {
        const [first, ...below] = childrenOf(item);
        const marker = node.type === 'orderedList' ? `${start + i}. ` : '- ';
        const deeper = indent + ' '.repeat(Math.max(4, marker.length));
        const head = first ? guardLine(inlineMarkdown(childrenOf(first), 0, '', '')) : '';
        return [indent + marker + head, ...below.flatMap((list) => blockMarkdown(list, image, deeper))].join('\n');
      }).join('\n')];
    }
    default: return [guardLine(line())];
  }
}

/** Standard Markdown for use elsewhere. Colors and alignment have no counterpart and are left out. */
export function docToMarkdown(doc: NoteDoc, image: (id: string, alt: string) => string): string {
  let out = '';
  let last = '';
  for (const node of doc.content) {
    const block = blockMarkdown(node, image, '').join('\n');
    if (!block) continue;
    // Check boxes in a row are one list.
    if (last) out += node.type === 'todo' && last === 'todo' ? '\n' : '\n\n';
    out += block;
    last = node.type;
  }
  return out;
}
