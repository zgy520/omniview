import { createListItem, listText } from '../wysiwygMarkdown';

export function listItemAt(root: HTMLElement, node: Node | null): HTMLLIElement | null {
  const el = node?.nodeType === 1 ? node as Element : node?.parentElement;
  const item = el?.closest('li');
  return item && root.contains(item) ? item : null;
}

export function mergeAdjacentLists(list: HTMLElement): void {
  const prev = list.previousSibling;
  if (prev && prev.nodeName === list.tagName) {
    while (list.firstChild) prev.appendChild(list.firstChild);
    list.remove();
    list = prev as HTMLElement;
  }
  const next = list.nextSibling;
  if (next && next.nodeName === list.tagName) {
    while (next.firstChild) list.appendChild(next.firstChild);
    next.remove();
  }
}

function sublist(parent: HTMLElement | DocumentFragment, tag: string): HTMLElement {
  const last = parent.lastElementChild;
  if (last?.tagName === tag) return last as HTMLElement;
  return parent.appendChild(document.createElement(tag));
}

function moveItems(first: Element, last: Element, dest: Node, before: Node | null = null): void {
  const stop = last.nextElementSibling;
  let current: Element | null = first;
  while (current && current !== stop) {
    const next: Element | null = current.nextElementSibling;
    dest.insertBefore(current, before);
    current = next;
  }
}

// Keep document order when promoting a middle item: later siblings become
// its children, not children of the previous item above the promoted line.
function promote(first: HTMLElement, last: HTMLElement): void {
  const list = first.parentElement!;
  const parent = list.parentElement!;
  if (last.nextElementSibling) {
    const tail = sublist(last, list.tagName);
    while (last.nextElementSibling) tail.appendChild(last.nextElementSibling);
  }
  while (list.nextElementSibling) {
    const following = list.nextElementSibling as HTMLElement;
    last.appendChild(following);
    mergeAdjacentLists(following);
  }
  moveItems(first, last, parent.parentNode!, parent.nextSibling);
  if (!list.childElementCount) list.remove();
}

/** Split at a single line. A non-list block must leave the whole list tree. */
export function replaceListItem(item: HTMLElement, replacements: Node[]): void {
  const replacement = replacements[0];
  const asList = replacement?.nodeName === 'OL' || replacement?.nodeName === 'UL';
  if (!asList) {
    while (item.parentElement?.parentElement?.tagName === 'LI') promote(item, item);
  }
  const list = item.parentElement!;
  const after = document.createDocumentFragment();
  after.append(...replacements);
  for (const child of Array.from(item.children)) {
    if (!child.matches('ul,ol')) continue;
    if (asList) (replacement as HTMLElement).firstElementChild!.append(child);
    else after.append(child);
  }
  if (item.nextElementSibling) {
    const tail = sublist(after, list.tagName);
    while (item.nextElementSibling) tail.appendChild(item.nextElementSibling);
  }
  item.remove();
  list.after(after);
  if (!list.childElementCount) list.remove();
}

function unwrap(item: HTMLElement): HTMLElement {
  const p = document.createElement('p');
  const body = listText(item);
  while (body.firstChild) p.appendChild(body.firstChild);
  if (!p.hasChildNodes()) p.appendChild(document.createElement('br'));
  if (item.dataset.ovAlign) {
    p.dataset.ovAlign = item.dataset.ovAlign;
    p.style.textAlign = item.style.textAlign;
  }
  replaceListItem(item, [p]);
  return p;
}

export function changeListLevel(root: HTMLElement, sel: Selection, outdent: boolean): boolean {
  if (!sel.rangeCount) return false;
  const range = sel.getRangeAt(0);
  const first = listItemAt(root, range.startContainer);
  const last = listItemAt(root, range.endContainer);
  if (!first && !last) {
    return !range.collapsed && Array.from(root.querySelectorAll('li')).some(li => range.intersectsNode(li));
  }
  // Never replace a selection spanning different lists with a literal tab.
  if (!first || !last || first.parentElement !== last.parentElement) return true;
  const list = first.parentElement!;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = sel;
  if (outdent) {
    if (list.parentElement?.tagName !== 'LI') {
      let current: Element | null = first;
      while (current) {
        const next: Element | null = current.nextElementSibling;
        const p = unwrap(current as HTMLElement);
        if (current === last) {
          sel.collapse(p, 0);
          break;
        }
        current = next;
      }
      return true;
    }
    promote(first, last);
  } else {
    const prev = first.previousElementSibling;
    if (!prev) return true;
    const nested = sublist(prev as HTMLElement, list.tagName);
    moveItems(first, last, nested);
  }
  // Moving a node resets Chromium's live range to its old parent.
  sel.setBaseAndExtent(anchorNode!, anchorOffset, focusNode!, focusOffset);
  return true;
}

export function enterListItem(root: HTMLElement, sel: Selection): boolean {
  const item = listItemAt(root, sel.anchorNode);
  if (!item) return false;
  const body = listText(item);
  const range = sel.getRangeAt(0);
  if (!body.contains(range.commonAncestorContainer)) return false;
  if (range.collapsed && !body.textContent?.trim()) return changeListLevel(root, sel, true);
  range.deleteContents();
  const tail = range.cloneRange();
  tail.setEnd(body, body.childNodes.length);
  const next = createListItem(document);
  const nextBody = listText(next);
  if (item.dataset.ovAlign) {
    next.dataset.ovAlign = item.dataset.ovAlign;
    next.style.textAlign = item.style.textAlign;
  }
  nextBody.appendChild(tail.extractContents());
  if (!body.textContent) body.replaceChildren(document.createElement('br'));
  if (!nextBody.textContent) nextBody.replaceChildren(document.createElement('br'));
  else if (body !== item) {
    while (body.nextElementSibling) next.appendChild(body.nextElementSibling);
  }
  item.after(next);
  sel.collapse(nextBody, 0);
  return true;
}
