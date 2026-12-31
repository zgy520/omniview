/** Reads Markdown that was copied elsewhere, such as an answer from a chat. Notes are not stored in it. */

import { isSafeHttpUrl, lineNode, textNode, type DocMark, type DocNode, type NoteDoc } from './noteDoc';

const TODO_RE = /^[ \t]*[-*+][ \t]+\[([ xX])\][ \t]+(.*)$/;
const ITEM_RE = /^([ \t]*)(?:(\d{1,9})[.)]|[-*+])[ \t]+(.*)$/;
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/;
const WORD_RE = /[A-Za-z0-9_]/;

/**
 * Whether text was clearly written as Markdown. Program code is full of `*`, `==` and `#`, so
 * only what hardly occurs by accident counts; everything else is pasted as it is.
 */
export function looksLikeMarkdown(text: string): boolean {
  if (/(^|[^\w*])\*\*(?=[^\s*])[^\n]*?[^\s*]\*\*(?![\w*])/m.test(text)) return true;
  if (/\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/.test(text)) return true;
  const lines = text.split(/\r\n?|\n/);
  if (lines.some((line) => TODO_RE.test(line))) return true;
  const open = lines.findIndex((line) => FENCE_RE.test(line));
  return open >= 0 && lines.slice(open + 1).some((line) => line.trim() === FENCE_RE.exec(lines[open]!)![1]);
}

const DELIMITERS: [string, string[]][] = [
  ['***', ['bold', 'italic']], ['___', ['bold', 'italic']],
  ['**', ['bold']], ['__', ['bold']], ['~~', ['strike']],
  ['*', ['italic']], ['_', ['italic']],
];
const TOKEN_RE = /\\[!-/:-@[-`{-~]|`+|\[|<br\s*\/?>|<https?:\/\/[^\s<>]+>|https?:\/\/[^\s<>]+|\*{1,3}|_{1,3}|~~/gi;

function bareUrl(raw: string): string {
  let depth = 0;
  let end = raw.length;
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '(') depth += 1;
    else if (raw[i] === ')') depth -= 1;
    if (depth < 0 || raw[i] === '*') {
      end = i;
      break;
    }
  }
  return raw.slice(0, end).replace(/[.,;:!?'"，。；：！？、]+$/, '');
}

/** Where each `[` that begins a link label ends. */
function labels(text: string): Map<number, number> {
  const ends = new Map<number, number>();
  if (!text.includes('](')) return ends;
  const open: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === '[') open.push(i);
    else if (text[i] === ']') {
      const start = open.pop();
      if (start !== undefined && text[i + 1] === '(') ends.set(start, i);
    }
  }
  return ends;
}

const MAX_ADDRESS = 8192;

function linkAt(text: string, from: number, close: number | undefined): { label: string; href: string; end: number } | null {
  if (close === undefined || close === from + 1) return null;
  let depth = 0;
  for (let i = close + 2; i < Math.min(text.length, close + MAX_ADDRESS); i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')' && depth > 0) depth -= 1;
    else if (text[i] === ')') {
      const [target] = text.slice(close + 2, i).trim().split(/\s/);
      const href = (target ?? '').replace(/^<|>$/g, '');
      return isSafeHttpUrl(href) ? { label: text.slice(from + 1, close), href, end: i + 1 } : null;
    }
  }
  return null;
}

/** A mark closes before a space or a word character only where it could not be part of a name. */
function closingAt(text: string, mark: string, from: number): number {
  for (let at = text.indexOf(mark, from); at >= 0; at = text.indexOf(mark, at + 1)) {
    const before = text[at - 1] ?? ' ';
    const after = text[at + mark.length] ?? '';
    if (/\s/.test(before) || before === '\\' || WORD_RE.test(after)) continue;
    if (before === mark[0] || after === mark[0]) continue;
    return at;
  }
  return -1;
}

export function parseInline(text: string, marks: DocMark[] = [], noLinks = false): DocNode[] {
  const out: DocNode[] = [];
  let plain = '';
  const flush = () => {
    if (plain) out.push(textNode(plain, marks));
    plain = '';
  };
  // A mark without an end is looked for once, not again from every place it occurs.
  const unclosed = new Set<string>();
  const ends = noLinks ? new Map<number, number>() : labels(text);
  const token = new RegExp(TOKEN_RE.source, 'gi');
  let at = 0;
  const take = (nodes: DocNode[], end: number) => {
    flush();
    out.push(...nodes);
    at = end;
  };
  while (at < text.length) {
    token.lastIndex = at;
    const match = token.exec(text);
    if (!match) break;
    plain += text.slice(at, match.index);
    at = match.index;
    const found = match[0];
    const end = at + found.length;
    if (found[0] === '\\') {
      plain += found[1];
      at = end;
      continue;
    }
    if (found[0] === '`') {
      const close = unclosed.has(found) ? null
        : new RegExp(`(?<!\`)${found}(?!\`)`, 'g');
      if (close) close.lastIndex = end;
      const hit = close?.exec(text);
      if (hit) {
        const raw = text.slice(end, hit.index);
        const value = /^ .*[^ ].* $/.test(raw) ? raw.slice(1, -1) : raw;
        take([textNode(value, [...marks, { type: 'code' }])], hit.index + found.length);
        continue;
      }
      unclosed.add(found);
    } else if (/^<br/i.test(found)) {
      take([{ type: 'hardBreak' }], end);
      continue;
    } else if (found[0] === '[') {
      const link = linkAt(text, at, ends.get(at));
      if (link) {
        take(parseInline(link.label, [...marks, { type: 'link', attrs: { href: link.href } }], true), link.end);
        continue;
      }
    } else if (/^<?http/i.test(found)) {
      const href = found[0] === '<' ? found.slice(1, -1) : bareUrl(found);
      if (!noLinks && isSafeHttpUrl(href)) {
        take([textNode(href, [...marks, { type: 'link', attrs: { href } }])], found[0] === '<' ? end : at + href.length);
        continue;
      }
    } else {
      const types = DELIMITERS.find(([mark]) => mark === found)?.[1] ?? [];
      const opens = !WORD_RE.test(text[at - 1] ?? '') && /\S/.test(text[end] ?? ' ') &&
        !unclosed.has(found) && !types.some((type) => marks.some((mark) => mark.type === type));
      const close = opens ? closingAt(text, found, end + 1) : -1;
      if (close >= 0) {
        take(parseInline(text.slice(end, close), [...marks, ...types.map((type) => ({ type }))], noLinks), close + found.length);
        continue;
      }
      if (opens) unclosed.add(found);
    }
    plain += found;
    at = end;
  }
  plain += text.slice(at);
  flush();
  return out;
}

interface Level {
  indent: number;
  list: DocNode;
}

function readList(lines: string[], from: number): { lists: DocNode[]; next: number } {
  const lists: DocNode[] = [];
  const stack: Level[] = [];
  let i = from;
  for (; i < lines.length; i += 1) {
    const match = TODO_RE.test(lines[i]!) ? null : ITEM_RE.exec(lines[i]!);
    if (!match) break;
    const type = match[2] ? 'orderedList' : 'bulletList';
    const indent = match[1]!.replace(/\t/g, '    ').length;
    let level = stack.at(-1);
    while (level && (level.indent > indent || (level.indent === indent && level.list.type !== type))) {
      stack.pop();
      level = stack.at(-1);
    }
    if (level?.indent !== indent && stack.length < 40) {
      const start = Number(match[2] ?? 1);
      const list: DocNode = { type, ...(match[2] && start > 1 ? { attrs: { start } } : {}), content: [] };
      (level?.list.content!.at(-1)!.content ?? lists).push(list);
      level = { indent, list };
      stack.push(level);
    }
    level!.list.content!.push({ type: 'listItem', content: [lineNode('paragraph', parseInline(match[3]!))] });
  }
  return { lists, next: i };
}

export function markdownToDoc(markdown: string): NoteDoc {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const content: DocNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const close = new RegExp(`^[ \\t]{0,3}${fence[1]![0]}{${fence[1]!.length},}[ \\t]*$`);
      let end = i + 1;
      while (end < lines.length && !close.test(lines[end]!)) end += 1;
      const code = lines.slice(i + 1, end).join('\n');
      content.push(lineNode('codeBlock', code ? [textNode(code)] : [], fence[2] ? { language: fence[2] } : {}));
      i = end + 1;
      continue;
    }
    const todo = TODO_RE.exec(line);
    if (todo) {
      content.push(lineNode('todo', parseInline(todo[2]!), todo[1] === ' ' ? {} : { checked: true }));
      i += 1;
      continue;
    }
    if (/^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line)) {
      content.push({ type: 'divider' });
      i += 1;
      continue;
    }
    const { lists, next } = readList(lines, i);
    if (lists.length > 0) {
      content.push(...lists);
      i = next;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    const quote = /^ {0,3}>[ \t]?(.*)$/.exec(line);
    if (heading) content.push(lineNode('heading', parseInline(heading[2]!), { level: Math.min(3, heading[1]!.length) }));
    else if (quote) content.push(lineNode('quote', parseInline(quote[1]!)));
    else content.push(lineNode('paragraph', parseInline(line)));
    i += 1;
  }
  return { type: 'doc', content };
}
