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

export function createInlineImageFigure(
  doc: Document,
  attachmentId: string,
  alt: string,
  imageUrl: string,
  onLoad?: () => void,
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
  removeBtn.setAttribute('aria-label', '×');
  removeBtn.textContent = '×';
  fig.appendChild(removeBtn);

  return fig;
}

export function markdownToSafeDom(
  md: string,
  doc: Document,
  imageUrlResolver?: (attachmentId: string) => string,
): DocumentFragment {
  const frag = doc.createDocumentFragment();
  if (!md) return frag;

  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Inline image figure inside text note container
    const imgMatch = INLINE_IMAGE_LINE_RE.exec(line);
    if (imgMatch) {
      const alt = imgMatch[1] ?? '';
      const attId = imgMatch[2]!;
      const url = imageUrlResolver ? imageUrlResolver(attId) : '';
      frag.appendChild(createInlineImageFigure(doc, attId, alt, url));
      i += 1;
      continue;
    }

    // Fenced code block
    if (line.startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      const pre = doc.createElement('pre');
      const code = doc.createElement('code');
      code.appendChild(doc.createTextNode(codeLines.join('\n')));
      pre.appendChild(code);
      frag.appendChild(pre);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*---+\s*$/.test(line)) {
      frag.appendChild(doc.createElement('hr'));
      i += 1;
      continue;
    }

    // Checklist item
    const todoMatch = /^(\s*[-*]\s+)\[([ xX])\]\s?(.*)$/.exec(line);
    if (todoMatch) {
      const checked = todoMatch[2]!.toLowerCase() === 'x';
      frag.appendChild(createTodoRow(doc, checked, todoMatch[3]!));
      i += 1;
      continue;
    }

    // Bullet list run
    if (/^\s*[-*]\s+/.test(line)) {
      const ul = doc.createElement('ul');
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!) && !/^\s*[-*]\s+\[[ xX]\]/.test(lines[i]!)) {
        const li = doc.createElement('li');
        appendInlineNodes(li, lines[i]!.replace(/^\s*[-*]\s+/, ''), doc);
        if (!li.hasChildNodes()) li.appendChild(doc.createElement('br'));
        ul.appendChild(li);
        i += 1;
      }
      frag.appendChild(ul);
      continue;
    }

    // Ordered list run
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = doc.createElement('ol');
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        const li = doc.createElement('li');
        appendInlineNodes(li, lines[i]!.replace(/^\s*\d+\.\s+/, ''), doc);
        if (!li.hasChildNodes()) li.appendChild(doc.createElement('br'));
        ol.appendChild(li);
        i += 1;
      }
      frag.appendChild(ol);
      continue;
    }

    // Headings
    if (line.startsWith('### ')) {
      const h3 = doc.createElement('h3');
      appendInlineNodes(h3, line.slice(4), doc);
      if (!h3.hasChildNodes()) h3.appendChild(doc.createElement('br'));
      frag.appendChild(h3);
      i += 1;
      continue;
    }
    if (line.startsWith('## ')) {
      const h2 = doc.createElement('h2');
      appendInlineNodes(h2, line.slice(3), doc);
      if (!h2.hasChildNodes()) h2.appendChild(doc.createElement('br'));
      frag.appendChild(h2);
      i += 1;
      continue;
    }
    if (line.startsWith('# ')) {
      const h1 = doc.createElement('h1');
      appendInlineNodes(h1, line.slice(2), doc);
      if (!h1.hasChildNodes()) h1.appendChild(doc.createElement('br'));
      frag.appendChild(h1);
      i += 1;
      continue;
    }

    // Blockquote
    if (line.startsWith('> ')) {
      const bq = doc.createElement('blockquote');
      appendInlineNodes(bq, line.slice(2), doc);
      if (!bq.hasChildNodes()) bq.appendChild(doc.createElement('br'));
      frag.appendChild(bq);
      i += 1;
      continue;
    }

    // Paragraph / empty line
    const p = doc.createElement('p');
    if (line.length > 0) {
      appendInlineNodes(p, line, doc);
    } else {
      p.appendChild(doc.createElement('br'));
    }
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
  if (tag === 'strong' || tag === 'b') return `**${inner}**`;
  if (tag === 'em' || tag === 'i') return `*${inner}*`;
  if (tag === 'u') return `<u>${inner}</u>`;
  if (tag === 's' || tag === 'strike' || tag === 'del') return `~~${inner}~~`;
  if (tag === 'mark') return `==${inner}==`;
  if (tag === 'code') return `\`${inner}\``;

  // Handle named inline text color and inline style hints emitted by Chromium/WebView2 execCommand
  if (tag === 'span') {
    let wrapped = inner;
    const fw = el.style?.fontWeight ?? '';
    if (fw === 'bold' || fw === '700' || fw === '600') wrapped = `**${wrapped}**`;
    if (el.style?.fontStyle === 'italic') wrapped = `*${wrapped}*`;
    const td = `${el.style?.textDecoration ?? ''} ${el.style?.textDecorationLine ?? ''}`;
    if (td.includes('underline')) wrapped = `<u>${wrapped}</u>`;
    if (td.includes('line-through')) wrapped = `~~${wrapped}~~`;
    const ovColor = el.getAttribute('data-ov-color');
    if (ovColor && (VALID_TEXT_COLORS.has(ovColor) || HEX_COLOR_RE.test(ovColor))) {
      const normalized = HEX_COLOR_RE.test(ovColor) ? ovColor.toLowerCase() : ovColor;
      wrapped = `<span data-ov-color="${normalized}">${wrapped}</span>`;
    }
    return wrapped;
  }

  return inner;
}

function serializeBlockChildren(el: HTMLElement): string {
  const count = el.childNodes.length;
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

export function domToMarkdown(root: HTMLElement): string {
  const lines: string[] = [];

  for (let i = 0; i < root.childNodes.length; i += 1) {
    const child = root.childNodes[i]!;
    if (child.nodeType === 3 /* TEXT_NODE */) {
      const txt = (child.textContent ?? '').replace(/\u00a0/g, ' ');
      if (txt.length > 0) lines.push(txt);
      continue;
    }
    if (child.nodeType !== 1 /* ELEMENT_NODE */) continue;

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
        lines.push(`![${alt}](ov-att://${attId})`);
        continue;
      }
    }
    if (tag === 'pre') {
      const raw = (el.textContent ?? '').replace(/\r\n/g, '\n');
      lines.push(`\`\`\`\n${raw}\n\`\`\``);
      continue;
    }
    if (tag === 'h1') {
      lines.push(`# ${serializeBlockChildren(el)}`);
      continue;
    }
    if (tag === 'h2') {
      lines.push(`## ${serializeBlockChildren(el)}`);
      continue;
    }
    if (tag === 'h3') {
      lines.push(`### ${serializeBlockChildren(el)}`);
      continue;
    }
    if (tag === 'blockquote') {
      lines.push(`> ${serializeBlockChildren(el)}`);
      continue;
    }
    if (el.getAttribute('data-ov-todo') === 'true') {
      const cb = el.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
      const checked = cb ? cb.checked : el.getAttribute('data-checked') === 'true';
      const span = el.querySelector('.ov-todo-text') as HTMLElement | null;
      const text = span ? serializeBlockChildren(span) : serializeBlockChildren(el);
      lines.push(`- [${checked ? 'x' : ' '}] ${text}`);
      continue;
    }
    if (tag === 'ul') {
      for (let j = 0; j < el.children.length; j += 1) {
        const li = el.children[j] as HTMLElement;
        lines.push(`- ${serializeBlockChildren(li)}`);
      }
      continue;
    }
    if (tag === 'ol') {
      let num = 1;
      for (let j = 0; j < el.children.length; j += 1) {
        const li = el.children[j] as HTMLElement;
        lines.push(`${num}. ${serializeBlockChildren(li)}`);
        num += 1;
      }
      continue;
    }
    if (tag === 'p' || tag === 'div') {
      lines.push(serializeBlockChildren(el));
      continue;
    }
    if (tag === 'br') {
      lines.push('');
      continue;
    }
    lines.push(serializeInlineNode(el));
  }

  // Collapse a single trailing empty line emitted by browser `<p><br></p>` placeholder.
  const joined = lines.join('\n');
  return joined.trim() === '' ? '' : joined;
}
