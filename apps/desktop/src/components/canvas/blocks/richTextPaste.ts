import { createListItem, isBlockNode, listText } from '../wysiwygMarkdown';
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
