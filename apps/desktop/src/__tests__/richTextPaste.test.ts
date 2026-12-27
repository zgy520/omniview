import { afterEach, describe, expect, it } from 'vitest';
import { insertPlainTextAtCaret } from '../components/canvas/blocks/richTextPaste';
import { domToMarkdown, markdownToSafeDom } from '../components/canvas/wysiwygMarkdown';

afterEach(() => document.body.replaceChildren());

function editor(content: string | Node[]): HTMLElement {
  const root = document.createElement('div');
  if (typeof content === 'string') root.append(markdownToSafeDom(content, document));
  else root.append(...content);
  document.body.append(root);
  return root;
}

/** Puts the caret right after `marker`, pastes, and returns the saved text. */
function paste(root: HTMLElement, marker: string, text: string): string {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node && !node.textContent!.includes(marker)) node = walker.nextNode();
  getSelection()!.collapse(node, node!.textContent!.indexOf(marker) + marker.length);
  insertPlainTextAtCaret(root, text);
  return domToMarkdown(root);
}

const el = (tag: string, text: string) => Object.assign(document.createElement(tag), { textContent: text });

describe('first line without a paragraph', () => {
  it('stays one line when part of it is formatted', () => {
    expect(domToMarkdown(editor(['hello ', el('b', 'world'), '!'].map((n) => (typeof n === 'string' ? new Text(n) : n)))))
      .toBe('hello **world**!');
    expect(domToMarkdown(editor([new Text('a'), document.createElement('br'), new Text('b')]))).toBe('a\nb');
    expect(domToMarkdown(editor([new Text('a'), document.createElement('br'), el('p', 'b')]))).toBe('a\nb');
    expect(domToMarkdown(editor([new Text('a'), document.createElement('br'), document.createElement('br'), new Text('b')])))
      .toBe('a\n\nb');
  });

  it('takes a multi-line paste in the middle', () => {
    const root = editor([new Text('hello '), el('b', 'world'), new Text(' end'), document.createElement('br'), new Text('next')]);
    expect(paste(root, 'wor', 'X\nY')).toBe('hello **worX**\nY**ld** end\nnext');
  });
});

describe('multi-line paste', () => {
  it('inserts siblings in the active sublist without swallowing the next outer item', () => {
    const root = editor('1. parent\n    - **beforeafter**\n    - next\n2. end');
    expect(paste(root, 'before', 'A\nB')).toBe('1. parent\n    - **beforeA**\n    - B**after**\n    - next\n2. end');
  });

  it('adds list items and leaves the following ones alone', () => {
    expect(paste(editor('- one\n- two\n- three'), 'one', 'P1\nP2')).toBe('- oneP1\n- P2\n- two\n- three');
    expect(paste(editor('1. one\n2. two'), 'on', 'X\r\nY\r\n')).toBe('1. onX\n2. Y\n3. e\n4. two');
  });

  it('stays inside a code block', () => {
    expect(paste(editor('```js\nlet a;\nlet b;\n```'), 'a;', '\nx\n  y')).toBe('```js\nlet a;\nx\n  y\nlet b;\n```');
  });

  it('keeps the formatting behind the caret', () => {
    expect(paste(editor('ab **cd** ef\nlast'), 'a', '1\n\n2')).toBe('a1\n\n2b **cd** ef\nlast');
    expect(paste(editor('- [ ] todo item\nlast'), 'todo', '1\n2')).toBe('- [ ] todo1\n2 item\nlast');
  });

  it('puts the caret behind the pasted text', () => {
    const root = editor('- one');
    paste(root, 'on', 'A\nB');
    insertPlainTextAtCaret(root, '|');
    expect(domToMarkdown(root)).toBe('- onA\n- B|e');
  });
});
