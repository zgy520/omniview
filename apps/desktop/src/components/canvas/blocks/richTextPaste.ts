import { createListItem, isBlockNode, listText, markdownToSafeDom } from '../wysiwygMarkdown';
import { listItemAt } from './richTextList';

interface CaretPoint {
  node: Node;
  offset: number;
}

function setCaret({ node, offset }: CaretPoint): void {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

function insertText({ node, offset }: CaretPoint, text: string): CaretPoint {
  if (node.nodeType === 3) {
    (node as Text).insertData(offset, text);
    return { node, offset: offset + text.length };
  }
  const added = document.createTextNode(text);
  node.insertBefore(added, node.childNodes[offset] ?? null);
  return { node: added, offset: text.length };
}

function closestIn(root: HTMLElement, node: Node, match: (el: HTMLElement) => boolean): HTMLElement | null {
  for (let cur: Node | null = node; cur && cur !== root; cur = cur.parentNode) {
    if (cur.nodeType === 1 && match(cur as HTMLElement)) return cur as HTMLElement;
  }
  return null;
}

/** The browser keeps a new note's first line as loose text and tags. Gives that line a `<p>`. */
function wrapLooseLine(root: HTMLElement, at: CaretPoint): CaretPoint {
  if (!root.hasChildNodes()) {
    const p = document.createElement('p');
    root.appendChild(p);
    return { node: p, offset: 0 };
  }
  let child: Node = at.node;
  if (at.node === root) {
    const index = Math.min(at.offset, root.childNodes.length - 1);
    child = root.childNodes[index]!;
    if (isBlockNode(child)) return { node: child, offset: at.offset > index ? child.childNodes.length : 0 };
  } else {
    while (child.parentNode !== root) child = child.parentNode!;
    if (isBlockNode(child)) return at;
  }

  const sameLine = (n: Node | null) => n !== null && !isBlockNode(n) && n.nodeName !== 'BR';
  let first = child;
  while (sameLine(first.previousSibling)) first = first.previousSibling!;
  const p = document.createElement('p');
  root.insertBefore(p, first);
  const before = at.node === root ? Array.prototype.indexOf.call(root.childNodes, first) : 0;
  const offset = at.node === root ? Math.max(0, at.offset + 1 - before) : at.offset;
  while (sameLine(p.nextSibling)) p.appendChild(p.nextSibling!);
  if (p.nextSibling?.nodeName === 'BR') p.nextSibling.remove();
  return at.node === root ? { node: p, offset: Math.min(offset, p.childNodes.length) } : at;
}

/**
 * Inserts pasted text at the caret. Each further line becomes a block of its own: a list item
 * inside a list, a paragraph elsewhere. Whatever followed the caret keeps its formatting and
 * moves behind the pasted text. A code block takes the text as it is.
 */
export function insertPlainTextAtCaret(root: HTMLElement, plain: string): void {
  const text = plain.replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const sel = window.getSelection();
  if (!sel) return;
  if (sel.rangeCount === 0 || !root.contains(sel.anchorNode)) {
    setCaret({ node: root, offset: root.childNodes.length });
  }
  const range = sel.getRangeAt(0);
  if (!range.collapsed) range.deleteContents();
  let at: CaretPoint = { node: range.startContainer, offset: range.startOffset };

  if (lines.length === 1 || closestIn(root, at.node, (el) => el.tagName === 'PRE')) {
    setCaret(insertText(at, text));
    return;
  }

  at = wrapLooseLine(root, at);
  let block = closestIn(root, at.node, (el) => el.parentNode === root)!;
  if (block.tagName === 'HR' || block.tagName === 'FIGURE') {
    const p = document.createElement('p');
    block.after(p);
    block = p;
    at = { node: p, offset: 0 };
  }
  // `line` holds the text of the current line, `last` is what the next line goes after.
  let line = block;
  let last = block;
  let tag = 'p';
  if (block.tagName === 'UL' || block.tagName === 'OL') {
    tag = 'li';
    last = listItemAt(root, at.node)
      ?? (block.children[Math.min(at.offset, block.children.length - 1)] as HTMLElement | undefined)
      ?? block.appendChild(createListItem(document));
    line = listText(last);
  } else if (block.getAttribute('data-ov-todo') === 'true') {
    line = block.querySelector<HTMLElement>('.ov-todo-text') ?? block;
  }
  if (!line.contains(at.node) || (at.node === block && line !== block)) {
    at = { node: line, offset: line.childNodes.length };
  }

  const rest = document.createRange();
  rest.setStart(at.node, at.offset);
  rest.setEnd(line, line.childNodes.length);
  const tail = rest.extractContents();
  if (!tail.textContent) tail.replaceChildren();
  if (lines[0]) insertText(at, lines[0]);
  if (!line.textContent && !line.querySelector('br')) line.appendChild(document.createElement('br'));

  for (let i = 1; i < lines.length; i += 1) {
    const next = tag === 'li' ? createListItem(document) : document.createElement('p');
    const body = tag === 'li' ? listText(next) : next;
    at = { node: body, offset: 0 };
    if (lines[i]) at = insertText(at, lines[i]!);
    if (i === lines.length - 1) body.appendChild(tail);
    if (!body.hasChildNodes()) body.appendChild(document.createElement('br'));
    last.after(next);
    last = next;
  }
  setCaret(at);
}

function placeCaretAtEndOfNode(node: Node): void {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  if (node.nodeType === 1) {
    const el = node as HTMLElement;
    const tag = el.tagName;
    if (tag === 'HR' || tag === 'FIGURE') {
      range.setStartAfter(el);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
    const target =
      el.getAttribute('data-ov-todo') === 'true'
        ? el.querySelector<HTMLElement>('.ov-todo-text') ?? el
        : tag === 'UL' || tag === 'OL'
          ? (() => {
              const items = el.querySelectorAll('li');
              const lastLi = items[items.length - 1] as HTMLElement | undefined;
              return lastLi ? listText(lastLi) : el;
            })()
          : el;
    const last = target.lastChild;
    if (last?.nodeType === 3) {
      range.setStart(last, last.textContent?.length ?? 0);
    } else if (last?.nodeName === 'BR' && target.childNodes.length === 1) {
      range.setStart(target, 0);
    } else {
      range.selectNodeContents(target);
      range.collapse(false);
    }
  } else {
    range.setStart(node, node.textContent?.length ?? 0);
  }
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

function moveParagraphChildren(p: HTMLElement, target: DocumentFragment | HTMLElement): Node | null {
  const children = Array.from(p.childNodes);
  if (children.length > 0 && children.at(-1)!.nodeName === 'BR') {
    children.pop();
  }
  let last: Node | null = null;
  for (const child of children) {
    last = child;
    target.appendChild(child);
  }
  return last;
}

/**
 * Inserts safe WYSIWYG Markdown produced from clipboard HTML at the caret,
 * keeping colors, bold/italic/underline/strike, links, headings, lists, and code blocks.
 */
export function insertRichMarkdownAtCaret(root: HTMLElement, md: string): void {
  const frag = markdownToSafeDom(md, document);
  const nodes = Array.from(frag.childNodes);
  if (nodes.length === 0) return;

  const sel = window.getSelection();
  if (!sel) return;
  if (sel.rangeCount === 0 || !root.contains(sel.anchorNode)) {
    setCaret({ node: root, offset: root.childNodes.length });
  }
  const range = sel.getRangeAt(0);
  if (!range.collapsed) range.deleteContents();
  let at: CaretPoint = { node: range.startContainer, offset: range.startOffset };

  const rootIsEmpty =
    !root.hasChildNodes() ||
    ((root.textContent ?? '').length === 0 && !root.querySelector('figure, hr, pre, input'));
  if (rootIsEmpty) {
    root.replaceChildren(...nodes);
    placeCaretAtEndOfNode(nodes[nodes.length - 1]!);
    return;
  }

  // Single unaligned paragraph: splice formatted inline children right at the caret.
  if (
    nodes.length === 1 &&
    nodes[0]!.nodeName === 'P' &&
    !(nodes[0] as HTMLElement).hasAttribute('data-ov-align')
  ) {
    const inlineFrag = document.createDocumentFragment();
    const lastInserted = moveParagraphChildren(nodes[0] as HTMLElement, inlineFrag);
    if (!lastInserted) return;
    range.insertNode(inlineFrag);
    const nextRange = document.createRange();
    if (lastInserted.nodeType === 3) {
      nextRange.setStart(lastInserted, lastInserted.textContent?.length ?? 0);
    } else {
      nextRange.setStartAfter(lastInserted);
    }
    nextRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(nextRange);
    return;
  }

  at = wrapLooseLine(root, at);
  let block = closestIn(root, at.node, (el) => el.parentNode === root)!;
  if (
    block.tagName === 'P' &&
    (block.textContent ?? '').length === 0 &&
    !block.querySelector('figure, hr, pre, input')
  ) {
    block.replaceWith(...nodes);
    placeCaretAtEndOfNode(nodes[nodes.length - 1]!);
    return;
  }

  if (block.tagName === 'HR' || block.tagName === 'FIGURE') {
    block.after(...nodes);
    placeCaretAtEndOfNode(nodes[nodes.length - 1]!);
    return;
  }

  const line =
    block.getAttribute('data-ov-todo') === 'true'
      ? block.querySelector<HTMLElement>('.ov-todo-text') ?? block
      : block.tagName === 'UL' || block.tagName === 'OL'
        ? (() => {
            const li = listItemAt(root, at.node);
            return li ? listText(li) : block;
          })()
        : block;
  if (!line.contains(at.node) || (at.node === block && line !== block)) {
    at = { node: line, offset: line.childNodes.length };
  }

  const rest = document.createRange();
  rest.setStart(at.node, at.offset);
  rest.setEnd(line, line.childNodes.length);
  const tail = rest.extractContents();
  const hasTail =
    (tail.textContent ?? '').length > 0 || Boolean(tail.querySelector('figure, img, br'));
  if (!hasTail) tail.replaceChildren();

  let remainingNodes = nodes;
  if (
    nodes[0]!.nodeName === 'P' &&
    !(nodes[0] as HTMLElement).hasAttribute('data-ov-align')
  ) {
    const inlineFrag = document.createDocumentFragment();
    moveParagraphChildren(nodes[0] as HTMLElement, inlineFrag);
    if (inlineFrag.hasChildNodes()) {
      const insertAt = document.createRange();
      insertAt.setStart(at.node, at.offset);
      insertAt.collapse(true);
      insertAt.insertNode(inlineFrag);
    }
    remainingNodes = nodes.slice(1);
  }
  if (!line.hasChildNodes()) line.appendChild(document.createElement('br'));

  if (remainingNodes.length > 0) {
    block.after(...remainingNodes);
    const lastBlock = remainingNodes[remainingNodes.length - 1]!;
    if (hasTail) {
      const canAppendTail =
        lastBlock.nodeType === 1 &&
        ['P', 'H1', 'H2', 'H3', 'BLOCKQUOTE'].includes((lastBlock as HTMLElement).tagName);
      if (canAppendTail) {
        const dest = lastBlock as HTMLElement;
        if (dest.childNodes.length === 1 && dest.firstChild?.nodeName === 'BR') {
          dest.replaceChildren();
        }
        const firstTail = tail.firstChild!;
        dest.appendChild(tail);
        const caretRange = document.createRange();
        caretRange.setStartBefore(firstTail);
        caretRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(caretRange);
      } else {
        const nextP = document.createElement('p');
        nextP.appendChild(tail);
        (lastBlock as ChildNode).after(nextP);
        placeCaretAtEndOfNode(lastBlock);
      }
    } else {
      placeCaretAtEndOfNode(lastBlock);
    }
  } else {
    const caretMarker = document.createTextNode('');
    line.appendChild(caretMarker);
    if (hasTail) line.appendChild(tail);
    const caretRange = document.createRange();
    caretRange.setStart(caretMarker, 0);
    caretRange.collapse(true);
    caretMarker.remove();
    sel.removeAllRanges();
    sel.addRange(caretRange);
  }
}
