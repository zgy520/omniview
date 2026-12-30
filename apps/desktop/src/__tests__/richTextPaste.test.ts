import { afterEach, describe, expect, it } from 'vitest';
import {
  clipboardHtmlToMarkdown,
  parseCssColorToHex,
} from '../components/canvas/blocks/htmlToRichMarkdown';
import {
  insertPlainTextAtCaret,
  insertRichMarkdownAtCaret,
} from '../components/canvas/blocks/richTextPaste';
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

describe('clipboardHtmlToMarkdown', () => {
  it('parses CSS color formats and rejects transparent/invalid values', () => {
    expect(parseCssColorToHex('#f00')?.hex).toBe('#ff0000');
    expect(parseCssColorToHex('#f008')?.hex).toBe('#ff0000');
    expect(parseCssColorToHex('#f001')).toBeNull();
    expect(parseCssColorToHex('rgb(247, 49, 49)')?.hex).toBe('#f73131');
    expect(parseCssColorToHex('rgb(36 64 179 / 0.9)')?.hex).toBe('#2440b3');
    expect(parseCssColorToHex('rgba(255, 0, 0, 0)')).toBeNull();
    expect(parseCssColorToHex('rgb(100%, 0%, 50%)')?.hex).toBe('#ff0080');
    expect(parseCssColorToHex('crimson')?.hex).toBe('#dc143c');
    expect(parseCssColorToHex('transparent')).toBeNull();
    expect(parseCssColorToHex('var(--foo)')).toBeNull();
  });

  it('preserves Baidu search snippet red highlight and link without italicizing em', () => {
    const html =
      '<a href="https://example.com/search">前端<em style="font-style: normal; color: rgb(247, 49, 49);">框架</em>对比</a>';
    expect(clipboardHtmlToMarkdown(html)).toBe(
      '[前端<span data-ov-color="#f73131">框架</span>对比](https://example.com/search)',
    );
  });

  it('handles bold, Google Docs fake bold, italic, underline, strike, and font color', () => {
    const html =
      '<p><strong>Strong</strong> <b>Bold</b> <b style="font-weight: normal;">NotBold</b> ' +
      '<span style="font-weight: 700;">W700</span> <i>It</i> <u>Un</u> <s>St</s> ' +
      '<font color="#0066cc">Blue</font></p>';
    expect(clipboardHtmlToMarkdown(html)).toBe(
      '**Strong** **Bold** NotBold **W700** *It* <u>Un</u> ~~St~~ <span data-ov-color="#0066cc">Blue</span>',
    );
  });

  it('filters neutral default text colors and white backgrounds while keeping vivid highlights', () => {
    const html =
      '<p style="color: rgb(51, 51, 51); background-color: rgb(255, 255, 255);">' +
      '<span style="color: #000000;">Black</span> ' +
      '<span style="color: #ffffff;">White</span> ' +
      '<span style="color: rgb(120, 120, 120);">Muted</span> ' +
      '<span style="color: rgb(36, 64, 179);">Accent</span> ' +
      '<span style="background-color: rgb(255, 243, 191);">Highlight</span> ' +
      '<mark>Marked</mark></p>';
    expect(clipboardHtmlToMarkdown(html)).toBe(
      'Black White <span data-ov-color="#787878">Muted</span> ' +
        '<span data-ov-color="#2440b3">Accent</span> ==Highlight== ==Marked==',
    );
  });

  it('converts headings, nested lists, checklists, quotes, code blocks, hr, and alignment', () => {
    const html =
      '<h1>Title</h1>' +
      '<h4>Subheading</h4>' +
      '<ul><li>One<ul><li>Sub</li></ul></li><li><input type="checkbox" checked>Done</li></ul>' +
      '<ol start="3"><li>Third</li></ol>' +
      '<blockquote><p>Quoted line</p></blockquote>' +
      '<pre><code class="language-ts">const x = 1;\nconst y = 2;</code></pre>' +
      '<hr>' +
      '<p style="text-align: center;">Centered</p>';
    expect(clipboardHtmlToMarkdown(html)).toBe(
      [
        '# Title',
        '### Subheading',
        '- One',
        '    - Sub',
        '- [x] Done',
        '3. Third',
        '> Quoted line',
        '```ts',
        'const x = 1;',
        'const y = 2;',
        '```',
        '---',
        '<div data-ov-align="center">Centered</div>',
      ].join('\n'),
    );
  });

  it('strips scripts, styles, hidden elements, and unsafe javascript links', () => {
    const html =
      '<style>.x{color:red}</style>' +
      '<script>alert(1)</script>' +
      '<p>Safe <span style="display: none;">Secret</span> ' +
      '<a href="javascript:alert(2)">Click</a></p>';
    expect(clipboardHtmlToMarkdown(html)).toBe('Safe Click');
  });

  it('never nests duplicate color spans or underline tags and keeps leading/trailing spaces outside marks', () => {
    const html =
      '<p><span style="color: #e11d48;">Outer <span style="color: #2563eb;">Inner</span></span>' +
      '<u>A <u>B</u></u>' +
      '<span style="font-weight: bold;">  spaced  </span></p>';
    const md = clipboardHtmlToMarkdown(html)!;
    expect(md).toBe(
      '<span data-ov-color="#e11d48">Outer</span> <span data-ov-color="#2563eb">Inner</span><u>A B</u> **spaced**',
    );
    expect(domToMarkdown(editor(md))).toBe(md);
  });
});

describe('insertRichMarkdownAtCaret', () => {
  it('populates an empty editor with headings, colors, and bold formatting', () => {
    const root = editor('');
    insertRichMarkdownAtCaret(root, '# Heading\n\n**<span data-ov-color="#f73131">Key</span>** point');
    expect(root.querySelector('h1')?.textContent).toBe('Heading');
    expect(root.querySelector('[data-ov-color="#f73131"]')?.textContent).toBe('Key');
  });

  it('splices single-paragraph rich inline paste inside existing text', () => {
    const root = editor('before after');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const tn = walker.nextNode()!;
    getSelection()!.collapse(tn, 7);
    insertRichMarkdownAtCaret(root, '<span data-ov-color="#f73131">**HOT**</span> ');
    expect(domToMarkdown(root)).toBe('before <span data-ov-color="#f73131">**HOT**</span> after');
  });

  it('splits paragraph on multi-block paste and keeps trailing text', () => {
    const root = editor('start end');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const tn = walker.nextNode()!;
    getSelection()!.collapse(tn, 6);
    insertRichMarkdownAtCaret(root, '**First**\n# Second\nLast ');
    expect(domToMarkdown(root)).toBe('start **First**\n# Second\nLast end');
  });
});
