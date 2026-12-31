/**
 * Zero-dependency, XSS-safe Markdown <-> DOM serializer for the infinite canvas
 * true-WYSIWYG rich-text editor.
 *
 * Security invariant: NEVER assigns `innerHTML` or parses arbitrary HTML strings.
 * All DOM nodes are constructed via `doc.createElement` and `doc.createTextNode`.
 */

import {
  BOLD,
  type EmphasisPiece,
  groupEmphasis,
  type InlineToken,
  inlineLinkMarkdown,
  inlinePlainText,
  isSafeHttpUrl,
  ITALIC,
  parseInlineMarkdown,
} from './inlineMarkdown';

const VALID_TEXT_COLORS = new Set(['red', 'orange', 'amber', 'green', 'blue', 'purple', 'gray']);
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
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

const INLINE_TAGS = { strong: 'strong', em: 'em', strike: 's', mark: 'mark', underline: 'u' } as const;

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
    raw.startsWith('`') || raw.endsWith('`') || (raw.startsWith(' ') && raw.endsWith(' ') && !/^ +$/.test(raw))
      ? ' '
      : '';
  return `${delim}${pad}${raw}${pad}${delim}`;
}

function inlineTokenNode(token: InlineToken, doc: Document): Node {
  if (token.kind === 'text') return doc.createTextNode(token.text);
  if (token.kind === 'br') return doc.createElement('br');
  if (token.kind === 'code') {
    const code = doc.createElement('code');
    code.appendChild(doc.createTextNode(token.text));
    return code;
  }
  let el: HTMLElement;
  if (token.kind === 'link') {
    el = doc.createElement('a');
    el.setAttribute('href', token.href);
    el.setAttribute('data-ov-link', 'true');
    el.setAttribute('rel', 'noopener noreferrer');
  } else if (token.kind === 'color') {
    el = doc.createElement('span');
    el.setAttribute('data-ov-color', token.color);
    if (HEX_COLOR_RE.test(token.color)) el.style.color = token.color;
  } else {
    el = doc.createElement(INLINE_TAGS[token.kind]);
  }
  for (const child of token.children) el.appendChild(inlineTokenNode(child, doc));
  return el;
}

function appendInlineNodes(parent: Node, text: string, doc: Document): void {
  if (!text) return;
  for (const token of parseInlineMarkdown(text)) parent.appendChild(inlineTokenNode(token, doc));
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

/** Puts `note` where a picture was: a file saved on its own cannot carry pictures. */
export function markOmittedImages(md: string, note: string): string {
  return md.replace(/!\[([^\]]*)\]\(ov-att:\/\/[A-Za-z0-9_-]+\)/g, (_, alt: string) =>
    `[${note}]${alt ? ` ${alt}` : ''}`);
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
  let inFence = false;
  return withoutTags
    .split('\n')
    .map((line) => {
      if (line.startsWith('```')) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      // A `* ` list marker is not an opening asterisk.
      const [prefix] = /^(?:#{1,6}\s+|\s*[-*]\s+)?/.exec(line)!;
      const text = inlinePlainText(parseInlineMarkdown(line.slice(prefix.length)));
      return prefix.startsWith('#') ? text : prefix + text;
    })
    .join('\n');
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

    // Fenced code block (supports dynamic backtick lengths >= 3 per CommonMark)
    const openFence = /^(`{3,})(.*)$/.exec(line);
    if (openFence) {
      const fenceLen = openFence[1]!.length;
      const fenceLang = openFence[2]!.trim();
      const closeRe = new RegExp(`^\`{${fenceLen},}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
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

/** Formats already in effect around a node; a browser may nest the same one twice. */
type ActiveFormats = ReadonlySet<string>;
const NO_FORMATS: ActiveFormats = new Set();

/**
 * Bold and italic become a format set per piece, so `<b><i>` and `<i><b>`, neighbours
 * and duplicates all give the same marks. Every other tag is a piece of its own.
 */
function emphasisMarkdown(pieces: EmphasisPiece<string>[]): string {
  const perLine: EmphasisPiece<string>[] = [];
  for (const { value, mask } of pieces) {
    value.split('\n').forEach((part, i) => {
      if (i > 0) perLine.push({ value: '\n', mask: 0 });
      if (part) perLine.push({ value: part, mask });
    });
  }
  return groupEmphasis<string, string>(
    perLine,
    (value) => value,
    (kind, children) => {
      const mark = kind === 'strong' ? '**' : '*';
      return mark + children.join('') + mark;
    },
  ).join('');
}

function serializeInlineNodes(
  nodes: readonly Node[],
  active: ActiveFormats = NO_FORMATS,
  brToken: '\n' | '<br>' = '\n',
): string {
  const pieces: EmphasisPiece<string>[] = [];
  for (const node of nodes) collectInlinePieces(node, 0, active, pieces, brToken);
  return emphasisMarkdown(pieces);
}

function plainNodeText(node: Node): string {
  if (node.nodeType === 3) return (node.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\u200b/g, '');
  if (node.nodeName === 'BR') return '\n';
  return Array.from(node.childNodes, plainNodeText).join('');
}

/**
 * The unformatted lines of one block. For a code block this is everything in it: joining a
 * paragraph to it natively leaves the text beside the `<code>`, where the user still sees it.
 */
export function plainBlockText(el: HTMLElement): string {
  const nodes = Array.from(el.childNodes).flatMap((node) =>
    el.nodeName === 'PRE' && node.nodeName === 'CODE' ? Array.from(node.childNodes) : [node],
  );
  while (nodes.length > 0 && nodes.at(-1)!.nodeType === 3 && !nodes.at(-1)!.textContent) nodes.pop();
  // Drop a single browser-sentinel trailing `<br>` while preserving real internal `<br>` breaks.
  if (nodes.at(-1)?.nodeName === 'BR') nodes.pop();
  let raw = '';
  for (const node of nodes) {
    if (isBlockNode(node) && raw && !raw.endsWith('\n')) raw += '\n';
    raw += plainNodeText(node);
  }
  return raw.replace(/\r\n/g, '\n');
}

/**
 * Native editing can put text beside the element that holds a checklist line or a code block.
 * Moves it inside, so that formatting, Enter and Backspace see it. The caret stays in place.
 */
export function gatherLooseText(block: HTMLElement): boolean {
  const todo = isTodoRow(block);
  if (!todo && block.nodeName !== 'PRE') return false;
  let holder = Array.from(block.children).find((el) =>
    todo ? el.classList.contains('ov-todo-text') : el.nodeName === 'CODE') as HTMLElement | undefined;
  if (!holder && !todo) return false;
  const loose = Array.from(block.childNodes).filter((node) => node !== holder && node.nodeName !== 'INPUT');
  if (!loose.some((node) => node.textContent)) return false;

  const sel = block.ownerDocument.getSelection();
  const { anchorNode, anchorOffset, focusNode, focusOffset } = sel ?? {};
  if (!holder) {
    holder = block.ownerDocument.createElement('span');
    holder.className = 'ov-todo-text';
    block.insertBefore(holder, loose[0]!);
  }
  if (!holder.textContent) holder.replaceChildren();
  const first = holder.firstChild;
  for (const node of loose) {
    const before = Boolean(node.compareDocumentPosition(holder) & Node.DOCUMENT_POSITION_FOLLOWING);
    holder.insertBefore(node, before ? first : null);
  }
  // Moving a node resets the live selection to its old parent.
  if (sel && anchorNode && focusNode && block.contains(focusNode)) {
    if (anchorNode !== block && focusNode !== block && block.contains(anchorNode)) {
      sel.setBaseAndExtent(anchorNode, anchorOffset!, focusNode, focusOffset!);
    } else {
      sel.selectAllChildren(holder);
      sel.collapseToEnd();
    }
  }
  return true;
}

function collectInlinePieces(
  node: Node,
  mask: number,
  active: ActiveFormats,
  out: EmphasisPiece<string>[],
  brToken: '\n' | '<br>' = '\n',
): void {
  if (node.nodeType === 3 /* TEXT_NODE */) {
    out.push({ value: plainNodeText(node), mask });
    return;
  }
  if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();
  if (tag === 'br') {
    out.push({ value: brToken, mask: 0 });
    return;
  }
  if (tag === 'input') return;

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
  const children = Array.from(el.childNodes).slice(0, endIdx);

  // Bold and italic only mark their pieces, unless a surrounding tag already did.
  let ownMask = mask;
  const emphasize = (bit: number, name: string) => {
    if (!active.has(name)) ownMask |= bit;
  };
  // Marks written around the content, innermost first.
  const wraps: [open: string, close: string][] = [];
  const formats = new Set(active);
  const wrapOnce = (name: string, open: string, close: string) => {
    if (!formats.has(name)) wraps.push([open, close]);
    formats.add(name);
  };

  if (tag === 'strong' || tag === 'b') emphasize(BOLD, 'strong');
  else if (tag === 'em' || tag === 'i') emphasize(ITALIC, 'em');
  else if (tag === 'u') wrapOnce('u', '<u>', '</u>');
  else if (tag === 's' || tag === 'strike' || tag === 'del') wrapOnce('s', '~~', '~~');
  else if (tag === 'mark') wrapOnce('mark', '==', '==');
  else if (tag === 'span') {
    // Named inline text color and inline style hints emitted by Chromium/WebView2 execCommand
    const fw = el.style?.fontWeight ?? '';
    if (fw === 'bold' || fw === '700' || fw === '600') emphasize(BOLD, 'strong');
    if (el.style?.fontStyle === 'italic') emphasize(ITALIC, 'em');
    const td = `${el.style?.textDecoration ?? ''} ${el.style?.textDecorationLine ?? ''}`;
    if (td.includes('underline')) wrapOnce('u', '<u>', '</u>');
    if (td.includes('line-through')) wrapOnce('s', '~~', '~~');
    const ovColor = el.getAttribute('data-ov-color');
    if (ovColor && (VALID_TEXT_COLORS.has(ovColor) || HEX_COLOR_RE.test(ovColor))) {
      const normalized = HEX_COLOR_RE.test(ovColor) ? ovColor.toLowerCase() : ovColor;
      wraps.push([`<span data-ov-color="${normalized}">`, '</span>']);
    }
  }
  const href = tag === 'a' ? (el.getAttribute('href') ?? '') : '';
  const isLink = href !== '' && isSafeHttpUrl(href);

  if (tag !== 'code' && !isLink && wraps.length === 0) {
    for (const child of children) collectInlinePieces(child, ownMask, active, out, brToken);
    return;
  }

  if (ownMask & BOLD) formats.add('strong');
  if (ownMask & ITALIC) formats.add('em');
  let value: string;
  if (tag === 'code') {
    const rawCode = children.map(plainNodeText).join('');
    value = rawCode
      .split('\n')
      .map((part) => formatInlineCode(part))
      .join(brToken);
  } else {
    value = serializeInlineNodes(children, formats, brToken);
    if (isLink && value) value = inlineLinkMarkdown(value, href, el.nextSibling?.textContent ?? '');
    for (const [open, close] of wraps) {
      value = value
        .split(brToken)
        .map((part) => (part.length > 0 ? `${open}${part}${close}` : ''))
        .join(brToken);
    }
  }
  if (value) out.push({ value, mask: ownMask });
}

function serializeBlockChildren(
  el: HTMLElement,
  count = el.childNodes.length,
  brToken: '\n' | '<br>' = '\n',
): string {
  // Find the last non-empty node so a single trailing browser sentinel `<br>`
  // is ignored while internal `<br>` line breaks (e.g. Shift+Enter) emit `brToken`.
  let endIdx = count;
  if (count > 0) {
    const last = el.childNodes[count - 1]!;
    if (last.nodeType === 1 && (last as HTMLElement).tagName.toLowerCase() === 'br') {
      endIdx = count - 1;
    }
  }
  return serializeInlineNodes(Array.from(el.childNodes).slice(0, endIdx), NO_FORMATS, brToken);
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
    lines.push(wrapAlignedLine(li, `${indent}${marker} ${serializeBlockChildren(body, end, '<br>')}`));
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

/** The stored lines of one block directly inside the editor. */
function blockMarkdown(el: HTMLElement): string[] {
  const tag = el.tagName.toLowerCase();
  if (tag === 'hr') return ['---'];
  if (tag === 'figure' || el.getAttribute('data-ov-img') === 'true') {
    const attId = el.getAttribute('data-att-id');
    if (attId) {
      const alt = el.getAttribute('data-alt') ?? '';
      return [wrapAlignedLine(el, `![${alt}](ov-att://${attId})`)];
    }
  }
  if (tag === 'pre') {
    const raw = plainBlockText(el);
    const fenceLang = (el.getAttribute('data-lang') ?? '').trim();
    const fence = '`'.repeat(Math.max(3, maxBacktickRun(raw) + 1));
    return [`${fence}${fenceLang}\n${raw}\n${fence}`];
  }
  if (tag === 'h1') return [wrapAlignedLine(el, `# ${serializeBlockChildren(el, el.childNodes.length, '<br>')}`)];
  if (tag === 'h2') return [wrapAlignedLine(el, `## ${serializeBlockChildren(el, el.childNodes.length, '<br>')}`)];
  if (tag === 'h3') return [wrapAlignedLine(el, `### ${serializeBlockChildren(el, el.childNodes.length, '<br>')}`)];
  if (tag === 'blockquote') return [wrapAlignedLine(el, `> ${serializeBlockChildren(el, el.childNodes.length, '<br>')}`)];
  if (isTodoRow(el)) {
    const cb = el.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
    const checked = cb ? cb.checked : el.getAttribute('data-checked') === 'true';
    // The whole row: a browser may type beside the text element, for example while composing.
    const text = serializeBlockChildren(el, el.childNodes.length, '<br>');
    return [wrapAlignedLine(el, `- [${checked ? 'x' : ' '}] ${text}`)];
  }
  if (tag === 'ul' || tag === 'ol') {
    const lines: string[] = [];
    serializeList(el, lines);
    return lines;
  }
  if (tag === 'div' && Array.from(el.children).some(isBlockNode)) {
    const nestedLines: string[] = [];
    let loose: Node[] = [];
    const flushLoose = () => {
      const line = serializeInlineNodes(loose);
      if (line) nestedLines.push(wrapAlignedLine(el, line));
      loose = [];
    };
    for (let child = el.firstChild; child; child = child.nextSibling) {
      if (!isBlockNode(child)) {
        if (child.nodeName === 'BR') {
          if (loose.length > 0) flushLoose();
          else nestedLines.push('');
          continue;
        }
        loose.push(child);
        continue;
      }
      if (loose.length > 0) flushLoose();
      for (const ln of blockMarkdown(child as HTMLElement)) nestedLines.push(ln);
    }
    if (loose.length > 0) flushLoose();
    return nestedLines;
  }
  if (tag === 'p' || tag === 'div') return [wrapAlignedLine(el, serializeBlockChildren(el))];
  return [serializeInlineNodes([el])];
}

function isTodoRow(el: HTMLElement): boolean {
  return el.getAttribute('data-ov-todo') === 'true';
}

export function domToMarkdown(
  root: HTMLElement,
  linesOf: (block: HTMLElement) => readonly string[] = blockMarkdown,
): string {
  const lines: string[] = [];
  // Loose text and inline tags in a row are one line, e.g. `hello <b>world</b>`.
  let loose: Node[] = [];
  const endLoose = () => {
    const line = serializeInlineNodes(loose);
    if (line) lines.push(line);
    loose = [];
    return line !== '';
  };

  for (let child = root.firstChild; child; child = child.nextSibling) {
    if (!isBlockNode(child)) {
      if (child.nodeName === 'BR') {
        if (!endLoose()) lines.push('');
        continue;
      }
      loose.push(child);
      continue;
    }
    if (loose.length > 0) endLoose();
    for (const line of linesOf(child as HTMLElement)) lines.push(line);
  }
  endLoose();

  // Collapse a single trailing empty line emitted by browser `<p><br></p>` placeholder.
  const joined = lines.join('\n');
  return joined.trim() === '' ? '' : joined;
}

export interface MarkdownReaderFn {
  (): string;
  disconnect: () => void;
}

/**
 * `domToMarkdown` for an editor that is saved on every key press: only blocks that changed since
 * the last call are converted again. Create it once per editor element.
 */
export function createMarkdownReader(root: HTMLElement): MarkdownReaderFn {
  const known = new WeakMap<Node, readonly string[]>();
  const forget = (records: MutationRecord[]) => {
    for (const { target, addedNodes, removedNodes } of records) {
      if (target === root) {
        // While outside the editor a block can change without being observed.
        addedNodes.forEach((node) => known.delete(node));
        removedNodes.forEach((node) => known.delete(node));
        continue;
      }
      // What has left its block since is covered by the record of its removal.
      let block: Node | null = target;
      while (block && block.parentNode !== root) block = block.parentNode;
      if (block) known.delete(block);
    }
  };
  const observer = new MutationObserver(forget);
  observer.observe(root, { attributes: true, characterData: true, childList: true, subtree: true });

  const linesOf = (block: HTMLElement) => {
    // Ticking a checkbox changes a property, which is not observed.
    if (isTodoRow(block)) return blockMarkdown(block);
    let lines = known.get(block);
    if (!lines) {
      lines = blockMarkdown(block);
      known.set(block, lines);
    }
    return lines;
  };
  const read = (() => {
    forget(observer.takeRecords());
    return domToMarkdown(root, linesOf);
  }) as MarkdownReaderFn;
  read.disconnect = () => observer.disconnect();
  return read;
}
