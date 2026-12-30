import { describe, expect, it, vi } from 'vitest';
import {
  createMarkdownReader,
  domToMarkdown,
  markdownToSafeDom,
} from '../components/canvas/wysiwygMarkdown';

const SAMPLE = [
  '# Title', 'plain', '**bold** and *italic*', '- one', '- two', '    - nested', '> quote',
  '- [ ] task', '- [x] done', '```ts', 'const a = 1;', '```', '---', '', '[link](https://example.org/a)',
  '![cat](ov-att://att-1)', 'end',
].join('\n');

function editor(md: string) {
  const root = document.createElement('div');
  root.append(markdownToSafeDom(md, document));
  return root;
}

describe('reading the editor after each key press (M3)', () => {
  it('converts only the paragraph that changed', () => {
    const root = editor(Array.from({ length: 200 }, (_, i) => `row **${i}**`).join('\n'));
    const read = createMarkdownReader(root);
    read();
    const text = root.children[120]!.firstChild as Text;
    // Every conversion of a paragraph goes through its child nodes.
    const visited = new Set<Node>();
    const original = Object.getOwnPropertyDescriptor(Node.prototype, 'childNodes')!;
    const spy = vi.spyOn(Node.prototype, 'childNodes', 'get').mockImplementation(function (this: Node) {
      if (this.parentNode === root) visited.add(this);
      return original.get!.call(this);
    });
    try {
      text.data = 'typed ';
      expect(read().split('\n')[120]).toBe('typed **120**');
    } finally {
      spy.mockRestore();
    }
    expect([...visited]).toEqual([root.children[120]]);
  });

  it('sees a change made to a block while it was outside the editor', () => {
    const root = editor('one\ntwo\nthree');
    const read = createMarkdownReader(root);
    read();
    const second = root.children[1]!;
    second.remove();
    expect(read()).toBe('one\nthree');
    second.textContent = 'changed';
    root.append(second);
    expect(read()).toBe('one\nthree\nchanged');
  });

  it('sees a ticked checkbox, which changes no attribute', () => {
    const root = editor('- [ ] task');
    const read = createMarkdownReader(root);
    expect(read()).toBe('- [ ] task');
    root.querySelector('input')!.checked = true;
    expect(read()).toBe('- [x] task');
  });

  it('still sees changes that were already delivered to the observer', async () => {
    const root = editor('one\ntwo');
    const read = createMarkdownReader(root);
    read();
    root.firstElementChild!.textContent = 'changed';
    await Promise.resolve();
    expect(read()).toBe('changed\ntwo');
  });

  it('equals a full conversion after any sequence of edits', () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const pick = <T>(list: ArrayLike<T>): T | undefined => list[random(list.length)];
    const root = editor(SAMPLE);
    const read = createMarkdownReader(root);
    const parked: Element[] = [];
    const edits: (() => void)[] = [
      () => {
        const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const all: Text[] = [];
        while (texts.nextNode()) all.push(texts.currentNode as Text);
        const text = pick(all);
        if (text) text.data += 'x';
      },
      () => { pick(root.children)?.remove(); },
      () => {
        const el = pick(root.children);
        if (el) { el.remove(); parked.push(el); }
      },
      () => {
        const el = parked.pop();
        if (el) { el.append('back'); root.insertBefore(el, pick(root.childNodes) ?? null); }
      },
      () => {
        // Joining two lines moves nodes from one block into another.
        const el = pick(root.children);
        const next = el?.nextElementSibling;
        if (el?.nodeName === 'P' && next?.nodeName === 'P') { el.append(...next.childNodes); next.remove(); }
      },
      () => {
        const el = pick(root.children);
        const next = el?.nextElementSibling;
        if (el?.nodeName === 'P' && next) el.after(next.cloneNode(true));
      },
      () => { (pick(root.children) as HTMLElement | undefined)?.style.setProperty('text-align', pick(['center', 'right', 'left'])!); },
      () => {
        const box = pick(root.querySelectorAll('input'));
        if (box) box.checked = !box.checked;
      },
      () => { pick(root.querySelectorAll('a'))?.setAttribute('href', `https://example.org/${random(99)}`); },
      () => { root.insertBefore(document.createTextNode('loose'), pick(root.childNodes) ?? null); },
      () => { root.append(...markdownToSafeDom(SAMPLE, document).childNodes); },
    ];
    for (let i = 0; i < 1500; i += 1) {
      pick(edits)!();
      // Several edits may come before one read.
      if (random(3) > 0) expect(read(), `step ${i}`).toBe(domToMarkdown(root));
      if (root.childNodes.length > 80) root.replaceChildren(markdownToSafeDom(SAMPLE, document));
    }
  });

  it('exposes disconnect() to detach its MutationObserver cleanly', () => {
    const root = editor('hello');
    const read = createMarkdownReader(root);
    expect(typeof read.disconnect).toBe('function');
    expect(read()).toBe('hello');
    read.disconnect();
  });
});
