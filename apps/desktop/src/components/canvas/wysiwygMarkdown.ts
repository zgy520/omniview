/**
 * Zero-dependency, XSS-safe Markdown <-> DOM serializer for the infinite canvas
 * true-WYSIWYG rich-text editor.
 *
 * Security invariant: NEVER assigns `innerHTML` or parses arbitrary HTML strings.
 * All DOM nodes are constructed via `doc.createElement` and `doc.createTextNode`.
 */

const VALID_TEXT_COLORS = new Set(['red', 'orange', 'amber', 'green', 'blue', 'purple', 'gray']);
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const COLOR_SPAN_TOKEN_RE =
  /^<span data-ov-color="(red|orange|amber|green|blue|purple|gray|#[0-9a-fA-F]{6})">([\s\S]+)<\/span>$/;
export type LineAlignKind = 'left' | 'center' | 'right' | 'justify';
const VALID_LINE_ALIGNS = new Set<LineAlignKind>(['left', 'center', 'right', 'justify']);
const LINE_ALIGN_RE = /^<div data-ov-align="(left|center|right|justify)">([\s\S]*)<\/div>$/;
const OPEN_ALIGN_LINE_RE = /^<div data-ov-align="(left|center|right|justify)">(.*)$/;

export function parseAlignedLine(line: string): { align: LineAlignKind | null; inner: string } {
  const m = LINE_ALIGN_RE.exec(line);
  if (m && VALID_LINE_ALIGNS.has(m[1] as LineAlignKind)) {
    return { align: m[1] as LineAlignKind, inner: m[2]! };
  }
  return { align: null, inner: line };
}

/**
 * Heals legacy or browser-emitted multi-line `<div data-ov-align="...">...\n...</div>`
 * blocks (strict allowlist, outside fenced code blocks) into one aligned line per segment.
 */
export function normalizeMultilineAlignBlocks(md: string): string {
  const normalized = md.replace(/\r\n/g, '\n');
  if (!normalized.includes('<div data-ov-align="')) return normalized;
  const lines = normalized.split('\n');
  const out: string[] = [];
  let inFence = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.startsWith('```')) {
      inFence = !inFence;
      out.push(line);
      i += 1;
      continue;
    }
    if (inFence || LINE_ALIGN_RE.test(line)) {
      out.push(line);
      i += 1;
      continue;
    }
    const openMatch = OPEN_ALIGN_LINE_RE.exec(line);
    if (!openMatch) {
      out.push(line);
      i += 1;
      continue;
    }
    const align = openMatch[1] as LineAlignKind;
    const segments: string[] = [openMatch[2]!];
    let j = i + 1;
    let closedAt = -1;
    while (j < lines.length) {
      const cur = lines[j]!;
      if (cur.startsWith('```')) break;
      if (cur.endsWith('</div>')) {
        segments.push(cur.slice(0, -'</div>'.length));
        closedAt = j;
        break;
      }
      segments.push(cur);
      j += 1;
    }
    if (closedAt >= 0) {
      for (const seg of segments) {
        out.push(seg.length > 0 ? `<div data-ov-align="${align}">${seg}</div>` : '');
      }
      i = closedAt + 1;
    } else {
      out.push(line);
      i += 1;
    }
  }

  return out.join('\n');
}

function applyDomAlign(el: HTMLElement, align: LineAlignKind | null): void {
  if (!align) return;
  el.setAttribute('data-ov-align', align);
  el.style.textAlign = align;
}

function wrapAlignedLine(el: HTMLElement, mdLine: string): string {
  if (!mdLine) return mdLine;
  const raw = el.getAttribute('data-ov-align');
  if (raw && VALID_LINE_ALIGNS.has(raw as LineAlignKind)) {
    if (!mdLine.includes('\n')) {
      return `<div data-ov-align="${raw}">${mdLine}</div>`;
    }
    return mdLine
      .split('\n')
      .map((part) => (part.length > 0 ? `<div data-ov-align="${raw}">${part}</div>` : ''))
      .join('\n');
  }
  return mdLine;
}

function wrapInlinePerLine(inner: string, open: string, close: string): string {
  if (!inner.includes('\n')) return `${open}${inner}${close}`;
  return inner
    .split('\n')
    .map((part) => (part.length > 0 ? `${open}${part}${close}` : ''))
    .join('\n');
}

const INLINE_RE_SOURCE =
  '(<span data-ov-color="(?:red|orange|amber|green|blue|purple|gray|#[0-9a-fA-F]{6})">(?:(?!<\\/span>)[\\s\\S])+?<\\/span>|\\[[^\\]\\n]+\\]\\(https?:\\/\\/[^\\s)\\n]+\\)|https?:\\/\\/[^\\s<>()]+|\\*{2}[^*\\n]+\\*{2}|~~[^~\\n]+~~|==[^=\\n]+==|`[^`\\n]+`|<u>(?:(?!<\\/u>)[\\s\\S])+?<\\/u>|\\*[^*\\n]+\\*)';

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function splitBareUrlTrailing(raw: string): { url: string; trailing: string } {
  let url = raw;
  let trailing = '';
  while (url.length > 0 && /[.,;:!?'"]$/.test(url)) {
    trailing = url.slice(-1) + trailing;
    url = url.slice(0, -1);
  }
  return { url, trailing };
}

function appendInlineNodes(parent: Node, text: string, doc: Document): void {
  if (!text) return;
  let lastIdx = 0;
  const re = new RegExp(INLINE_RE_SOURCE, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parent.appendChild(doc.createTextNode(text.slice(lastIdx, match.index)));
    }
    const token = match[0];
    const colorSpanMatch = COLOR_SPAN_TOKEN_RE.exec(token);
    if (colorSpanMatch) {
      const rawColor = colorSpanMatch[1]!;
      const isHex = HEX_COLOR_RE.test(rawColor);
      if (VALID_TEXT_COLORS.has(rawColor) || isHex) {
        const normalized = isHex ? rawColor.toLowerCase() : rawColor;
        const span = doc.createElement('span');
        span.setAttribute('data-ov-color', normalized);
        if (isHex) span.style.color = normalized;
        appendInlineNodes(span, colorSpanMatch[2]!, doc);
        parent.appendChild(span);
        lastIdx = match.index + token.length;
        continue;
      }
    }
    const mdLinkMatch = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(token);
    if (mdLinkMatch && isSafeHttpUrl(mdLinkMatch[2]!)) {
      const a = doc.createElement('a');
      a.setAttribute('href', mdLinkMatch[2]!);
      a.setAttribute('data-ov-link', 'true');
      a.setAttribute('rel', 'noopener noreferrer');
      a.appendChild(doc.createTextNode(mdLinkMatch[1]!));
      parent.appendChild(a);
    } else if (/^https?:\/\//i.test(token)) {
      const { url, trailing } = splitBareUrlTrailing(token);
      if (isSafeHttpUrl(url)) {
        const a = doc.createElement('a');
        a.setAttribute('href', url);
        a.setAttribute('data-ov-link', 'true');
        a.setAttribute('rel', 'noopener noreferrer');
        a.appendChild(doc.createTextNode(url));
        parent.appendChild(a);
        if (trailing) parent.appendChild(doc.createTextNode(trailing));
      } else {
        parent.appendChild(doc.createTextNode(token));
      }
    } else if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      const el = doc.createElement('strong');
      appendInlineNodes(el, token.slice(2, -2), doc);
      parent.appendChild(el);
    } else if (token.startsWith('~~') && token.endsWith('~~') && token.length > 4) {
      const el = doc.createElement('s');
      appendInlineNodes(el, token.slice(2, -2), doc);
      parent.appendChild(el);
    } else if (token.startsWith('==') && token.endsWith('==') && token.length > 4) {
      const el = doc.createElement('mark');
      appendInlineNodes(el, token.slice(2, -2), doc);
      parent.appendChild(el);
    } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      const el = doc.createElement('code');
      el.appendChild(doc.createTextNode(token.slice(1, -1)));
      parent.appendChild(el);
    } else if (token.startsWith('<u>') && token.endsWith('</u>') && token.length > 7) {
      const el = doc.createElement('u');
      appendInlineNodes(el, token.slice(3, -4), doc);
      parent.appendChild(el);
    } else if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
      const el = doc.createElement('em');
      appendInlineNodes(el, token.slice(1, -1), doc);
      parent.appendChild(el);
    } else {
      parent.appendChild(doc.createTextNode(token));
    }
    lastIdx = match.index + token.length;
  }
  if (lastIdx < text.length) {
    parent.appendChild(doc.createTextNode(text.slice(lastIdx)));
  }
}

export function createTodoRow(doc: Document, checked: boolean, text = ''): HTMLDivElement {
  const row = doc.createElement('div');
  row.setAttribute('data-ov-todo', 'true');
  row.setAttribute('data-checked', checked ? 'true' : 'false');
  const cb = doc.createElement('input');
  cb.type = 'checkbox';
  cb.checked = checked;
  cb.setAttribute('contenteditable', 'false');
  const span = doc.createElement('span');
  span.className = 'ov-todo-text';
  if (text) {
    appendInlineNodes(span, text, doc);
  } else {
    span.appendChild(doc.createElement('br'));
  }
  row.appendChild(cb);
  row.appendChild(span);
  return row;
}

const INLINE_IMAGE_LINE_RE = /^!\[([^\]]*)\]\(ov-att:\/\/([A-Za-z0-9_-]+)\)\s*$/;
const INLINE_IMAGE_GLOBAL_RE = /!\[[^\]]*\]\(ov-att:\/\/([A-Za-z0-9_-]+)\)/g;

/**
 * Extracts unique attachment IDs referenced by inline `![alt](ov-att://<id>)`
 * image markers inside a text note container, preserving order of appearance.
 */
export function extractInlineAttachmentIds(md: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  if (!md) return out;
  INLINE_IMAGE_GLOBAL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_IMAGE_GLOBAL_RE.exec(md)) !== null) {
    const id = match[1];
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Strips internal OmniView WYSIWYG allowlist tags (`<div data-ov-align>`,
 * `<span data-ov-color>`, `<u>`, and `ov-att://` URIs) for full-text search
 * indexing/snippets so HTML attribute names never trigger false matches or leak
 * raw tags into search previews.
 */
export function stripWysiwygInternalMarkup(md: string): string {
  if (!md) return '';
  return md
    .replace(/<div data-ov-align="(?:left|center|right|justify)">/g, '')
    .replace(/<\/div>/g, '')
    .replace(/<span data-ov-color="(?:red|orange|amber|green|blue|purple|gray|#[0-9a-fA-F]{6})">/g, '')
    .replace(/<\/span>/g, '')
    .replace(/<\/?u>/g, '')
    .replace(/!\[([^\]]*)\]\(ov-att:\/\/[A-Za-z0-9_-]+\)/g, '$1');
}

/**
 * Cleans a canvas rich-text payload before exporting a single block to a standalone
 * `.md` or `.txt` disk file so internal `data-ov-*` tags and unresolvable
 * `ov-att://` attachment URIs are not leaked.
 */
export function cleanWysiwygForFileExport(md: string, isMarkdown: boolean): string {
  if (!md) return '';
  const withoutTags = stripWysiwygInternalMarkup(md);
  if (isMarkdown) return withoutTags;
  return withoutTags
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/==([^=]+)==/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1');
}

export function createInlineImageFigure(
  doc: Document,
  attachmentId: string,
  alt: string,
  imageUrl: string,
  onLoad?: () => void,
  removeLabel?: string,
): HTMLElement {
  const fig = doc.createElement('figure');
  fig.setAttribute('data-ov-img', 'true');
  fig.setAttribute('data-att-id', attachmentId);
  fig.setAttribute('data-alt', alt);
  fig.setAttribute('contenteditable', 'false');
  fig.className = 'ov-inline-img-figure';

  const img = doc.createElement('img');
  img.setAttribute('data-testid', 'canvas-inline-image');
  img.setAttribute('src', imageUrl);
  img.setAttribute('alt', alt);
  img.setAttribute('draggable', 'false');
  if (onLoad) img.onload = onLoad;
  fig.appendChild(img);

  const removeBtn = doc.createElement('button');
  removeBtn.type = 'button';
  removeBtn.setAttribute('data-ov-img-remove', 'true');
  removeBtn.setAttribute('data-testid', 'canvas-inline-image-remove');
  removeBtn.setAttribute('contenteditable', 'false');
  removeBtn.setAttribute('aria-label', removeLabel || '×');
  removeBtn.textContent = '×';
  fig.appendChild(removeBtn);

  return fig;
}

export interface MarkdownList {
  tag: 'ul' | 'ol';
  start: number;
  items: { text: string; align: LineAlignKind | null; children: MarkdownList[] }[];
}

// The editor and the static reader use the same hierarchy. Only indentation BEFORE
// the marker is structural; spaces/tabs after the first separator belong to the text.
export function parseListRun(lines: string[], from: number) {
  const lists: MarkdownList[] = [];
  const stack: { indent: number; list: MarkdownList }[] = [];
  let i = from;
  for (; i < lines.length; i++) {
    const { inner, align } = parseAlignedLine(lines[i]!);
    const m = /^([ \t]*)(?:([0-9]+)\.|[-*])[ \t](.*)$/.exec(inner);
    if (!m || (!m[2] && /^\s*\[[ xX]\]/.test(m[3]!))) break;
    const tag = m[2] ? 'ol' : 'ul';
    const indent = m[1]!.replace(/\t/g, '    ').length;
    let level = stack.at(-1);
    while (level && (level.indent > indent || (level.indent === indent && level.list.tag !== tag))) {
      stack.pop();
      level = stack.at(-1);
    }
    if (level?.indent !== indent) {
      const siblings = level?.list.items.at(-1)?.children ?? lists;
      const start = Number(m[2]);
      const list: MarkdownList = { tag, start: Number.isSafeInteger(start) && start > 0 ? start : 1, items: [] };
      siblings.push(list);
      level = { indent, list };
      stack.push(level);
    }
    level.list.items.push({ text: m[3]!, align, children: [] });
  }
  return { lists, next: i };
}

// Keep each editable line separate from its sublists for selection, formatting and paste.
export function createListItem(doc: Document): HTMLLIElement {
  const li = doc.createElement('li');
  const body = doc.createElement('div');
  body.className = 'ov-list-text';
  li.appendChild(body);
  return li;
}

export function listText(li: HTMLElement): HTMLElement {
  return li.firstElementChild?.classList.contains('ov-list-text') ? li.firstElementChild as HTMLElement : li;
}

function buildList(list: MarkdownList, doc: Document): HTMLElement {
  const el = doc.createElement(list.tag);
  if (list.start > 1) el.setAttribute('start', String(list.start));
  for (const item of list.items) {
    const li = createListItem(doc);
    const body = listText(li);
    appendInlineNodes(body, item.text, doc);
    if (!body.hasChildNodes()) body.appendChild(doc.createElement('br'));
    applyDomAlign(li, item.align);
    for (const nested of item.children) li.appendChild(buildList(nested, doc));
    el.appendChild(li);
  }
  return el;
}

export function markdownToSafeDom(
  md: string,
  doc: Document,
  imageUrlResolver?: (attachmentId: string) => string,
  removeImageLabel?: string,
): DocumentFragment {
  const frag = doc.createDocumentFragment();
  if (!md) return frag;

  const lines = normalizeMultilineAlignBlocks(md).split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Fenced code block
    if (line.startsWith('```')) {
      const fenceLang = line.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      const pre = doc.createElement('pre');
      if (fenceLang) pre.setAttribute('data-lang', fenceLang);
      const code = doc.createElement('code');
      code.appendChild(doc.createTextNode(codeLines.join('\n')));
      pre.appendChild(code);
      frag.appendChild(pre);
      i += 1;
      continue;
    }

    const { align, inner } = parseAlignedLine(line);

    // Inline image figure inside text note container
    const imgMatch = INLINE_IMAGE_LINE_RE.exec(inner);
    if (imgMatch) {
      const alt = imgMatch[1] ?? '';
      const attId = imgMatch[2]!;
      const url = imageUrlResolver ? imageUrlResolver(attId) : '';
      const fig = createInlineImageFigure(doc, attId, alt, url, undefined, removeImageLabel);
      applyDomAlign(fig, align);
      frag.appendChild(fig);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*---+\s*$/.test(inner)) {
      frag.appendChild(doc.createElement('hr'));
      i += 1;
      continue;
    }

    // Checklist item
    const todoMatch = /^(\s*[-*]\s+)\[([ xX])\]\s?(.*)$/.exec(inner);
    if (todoMatch) {
      const checked = todoMatch[2]!.toLowerCase() === 'x';
      const row = createTodoRow(doc, checked, todoMatch[3]!);
      applyDomAlign(row, align);
      frag.appendChild(row);
      i += 1;
      continue;
    }

    const run = parseListRun(lines, i);
    if (run.lists.length) {
      for (const list of run.lists) frag.appendChild(buildList(list, doc));
      i = run.next;
      continue;
    }

    // Headings
    if (inner.startsWith('### ')) {
      const h3 = doc.createElement('h3');
      appendInlineNodes(h3, inner.slice(4), doc);
      if (!h3.hasChildNodes()) h3.appendChild(doc.createElement('br'));
      applyDomAlign(h3, align);
      frag.appendChild(h3);
      i += 1;
      continue;
    }
    if (inner.startsWith('## ')) {
      const h2 = doc.createElement('h2');
      appendInlineNodes(h2, inner.slice(3), doc);
      if (!h2.hasChildNodes()) h2.appendChild(doc.createElement('br'));
      applyDomAlign(h2, align);
      frag.appendChild(h2);
      i += 1;
      continue;
    }
    if (inner.startsWith('# ')) {
      const h1 = doc.createElement('h1');
      appendInlineNodes(h1, inner.slice(2), doc);
      if (!h1.hasChildNodes()) h1.appendChild(doc.createElement('br'));
      applyDomAlign(h1, align);
      frag.appendChild(h1);
      i += 1;
      continue;
    }

    // Blockquote
    if (inner.startsWith('> ')) {
      const bq = doc.createElement('blockquote');
      appendInlineNodes(bq, inner.slice(2), doc);
      if (!bq.hasChildNodes()) bq.appendChild(doc.createElement('br'));
      applyDomAlign(bq, align);
      frag.appendChild(bq);
      i += 1;
      continue;
    }

    // Paragraph / empty line
    const p = doc.createElement('p');
    if (inner.length > 0) {
      appendInlineNodes(p, inner, doc);
    } else {
      p.appendChild(doc.createElement('br'));
    }
    applyDomAlign(p, align);
    frag.appendChild(p);
    i += 1;
  }

  return frag;
}

function serializeInlineNode(node: Node): string {
  if (node.nodeType === 3 /* TEXT_NODE */) {
    return (node.textContent ?? '').replace(/\u00a0/g, ' ');
  }
  if (node.nodeType !== 1 /* ELEMENT_NODE */) {
    return '';
  }
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();
  if (tag === 'br') return '\n';
  if (tag === 'input') return '';

  const isInlineWrapper =
    tag === 'span' ||
    tag === 'strong' ||
    tag === 'b' ||
    tag === 'em' ||
    tag === 'i' ||
    tag === 'u' ||
    tag === 's' ||
    tag === 'strike' ||
    tag === 'del' ||
    tag === 'mark';
  let endIdx = el.childNodes.length;
  if (isInlineWrapper && endIdx > 0) {
    const last = el.childNodes[endIdx - 1]!;
    if (last.nodeType === 1 && (last as HTMLElement).tagName.toLowerCase() === 'br') {
      endIdx -= 1;
    }
  }
  let inner = '';
  for (let i = 0; i < endIdx; i += 1) {
    inner += serializeInlineNode(el.childNodes[i]!);
  }
  if (!inner) return '';

  if (tag === 'a') {
    const href = el.getAttribute('href') ?? '';
    if (!href || !isSafeHttpUrl(href)) return inner;
    return inner === href ? href : `[${inner}](${href})`;
  }
  if (tag === 'strong' || tag === 'b') return wrapInlinePerLine(inner, '**', '**');
  if (tag === 'em' || tag === 'i') return wrapInlinePerLine(inner, '*', '*');
  if (tag === 'u') return wrapInlinePerLine(inner, '<u>', '</u>');
  if (tag === 's' || tag === 'strike' || tag === 'del') return wrapInlinePerLine(inner, '~~', '~~');
  if (tag === 'mark') return wrapInlinePerLine(inner, '==', '==');
  if (tag === 'code') return wrapInlinePerLine(inner, '`', '`');

  // Handle named inline text color and inline style hints emitted by Chromium/WebView2 execCommand
  if (tag === 'span') {
    let wrapped = inner;
    const fw = el.style?.fontWeight ?? '';
    if (fw === 'bold' || fw === '700' || fw === '600') wrapped = wrapInlinePerLine(wrapped, '**', '**');
    if (el.style?.fontStyle === 'italic') wrapped = wrapInlinePerLine(wrapped, '*', '*');
    const td = `${el.style?.textDecoration ?? ''} ${el.style?.textDecorationLine ?? ''}`;
    if (td.includes('underline')) wrapped = wrapInlinePerLine(wrapped, '<u>', '</u>');
    if (td.includes('line-through')) wrapped = wrapInlinePerLine(wrapped, '~~', '~~');
    const ovColor = el.getAttribute('data-ov-color');
    if (ovColor && (VALID_TEXT_COLORS.has(ovColor) || HEX_COLOR_RE.test(ovColor))) {
      const normalized = HEX_COLOR_RE.test(ovColor) ? ovColor.toLowerCase() : ovColor;
      wrapped = wrapInlinePerLine(wrapped, `<span data-ov-color="${normalized}">`, '</span>');
    }
    return wrapped;
  }

  return inner;
}

function serializeBlockChildren(el: HTMLElement, count = el.childNodes.length): string {
  // Find the last non-empty node so a single trailing browser sentinel `<br>`
  // is ignored while internal `<br>` line breaks (e.g. Shift+Enter) emit `\n`.
  let endIdx = count;
  if (count > 0) {
    const last = el.childNodes[count - 1]!;
    if (last.nodeType === 1 && (last as HTMLElement).tagName.toLowerCase() === 'br') {
      endIdx = count - 1;
    }
  }
  let out = '';
  for (let i = 0; i < endIdx; i += 1) {
    out += serializeInlineNode(el.childNodes[i]!);
  }
  return out;
}

function serializeList(list: HTMLElement, lines: string[], indent = ''): void {
  const start = Number(list.getAttribute('start'));
  let num = Number.isSafeInteger(start) && start > 0 ? start : 1;
  for (const item of list.children) {
    const li = item as HTMLElement;
    const marker = list.tagName === 'OL' ? `${num++}.` : '-';
    // Native editing may also produce a bare li without our line wrapper.
    const body = listText(li);
    let nested = body === li ? li.firstElementChild : body.nextElementSibling;
    while (nested && !nested.matches('ol,ul')) nested = nested.nextElementSibling;
    const end = body === li && nested ? Array.prototype.indexOf.call(li.childNodes, nested) : undefined;
    lines.push(wrapAlignedLine(li, `${indent}${marker} ${serializeBlockChildren(body, end)}`));
    for (; nested; nested = nested.nextElementSibling) {
      if (nested.matches('ol,ul')) serializeList(nested as HTMLElement, lines, indent + '    ');
    }
  }
}

const BLOCK_TAGS = new Set([
  'P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'PRE', 'HR',
  'FIGURE', 'TABLE', 'SECTION', 'ARTICLE',
]);

/** Whether a node directly inside the editor is a line of its own. */
export function isBlockNode(node: Node): boolean {
  return BLOCK_TAGS.has(node.nodeName);
}

export function domToMarkdown(root: HTMLElement): string {
  const lines: string[] = [];
  // Loose text and inline tags in a row are one line, e.g. `hello <b>world</b>`.
  let loose: string | null = null;
  const endLoose = () => {
    if (loose !== null) lines.push(loose);
    loose = null;
  };

  for (let i = 0; i < root.childNodes.length; i += 1) {
    const child = root.childNodes[i]!;
    if (!isBlockNode(child)) {
      if (child.nodeName === 'BR') {
        if (loose === null) lines.push('');
        endLoose();
        continue;
      }
      const inline = serializeInlineNode(child);
      if (inline) loose = (loose ?? '') + inline;
      continue;
    }
    endLoose();

    const el = child as HTMLElement;
    const tag = el.tagName.toLowerCase();

    if (tag === 'hr') {
      lines.push('---');
      continue;
    }
    if (tag === 'figure' || el.getAttribute('data-ov-img') === 'true') {
      const attId = el.getAttribute('data-att-id');
      if (attId) {
        const alt = el.getAttribute('data-alt') ?? '';
        lines.push(wrapAlignedLine(el, `![${alt}](ov-att://${attId})`));
        continue;
      }
    }
    if (tag === 'pre') {
      const raw = (el.textContent ?? '').replace(/\r\n/g, '\n');
      const fenceLang = (el.getAttribute('data-lang') ?? '').trim();
      lines.push(`\`\`\`${fenceLang}\n${raw}\n\`\`\``);
      continue;
    }
    if (tag === 'h1') {
      lines.push(wrapAlignedLine(el, `# ${serializeBlockChildren(el)}`));
      continue;
    }
    if (tag === 'h2') {
      lines.push(wrapAlignedLine(el, `## ${serializeBlockChildren(el)}`));
      continue;
    }
    if (tag === 'h3') {
      lines.push(wrapAlignedLine(el, `### ${serializeBlockChildren(el)}`));
      continue;
    }
    if (tag === 'blockquote') {
      lines.push(wrapAlignedLine(el, `> ${serializeBlockChildren(el)}`));
      continue;
    }
    if (el.getAttribute('data-ov-todo') === 'true') {
      const cb = el.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
      const checked = cb ? cb.checked : el.getAttribute('data-checked') === 'true';
      const span = el.querySelector('.ov-todo-text') as HTMLElement | null;
      const text = span ? serializeBlockChildren(span) : serializeBlockChildren(el);
      lines.push(wrapAlignedLine(el, `- [${checked ? 'x' : ' '}] ${text}`));
      continue;
    }
    if (tag === 'ul' || tag === 'ol') {
      serializeList(el, lines);
      continue;
    }
    if (tag === 'p' || tag === 'div') {
      lines.push(wrapAlignedLine(el, serializeBlockChildren(el)));
      continue;
    }
    lines.push(serializeInlineNode(el));
  }
  endLoose();

  // Collapse a single trailing empty line emitted by browser `<p><br></p>` placeholder.
  const joined = lines.join('\n');
  return joined.trim() === '' ? '' : joined;
}
