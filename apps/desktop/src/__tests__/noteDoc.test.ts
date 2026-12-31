import { describe, expect, it } from 'vitest';
import fixture from '../../../../tests/fixtures/note-doc.json?raw';
import { looksLikeMarkdown, markdownToDoc } from '../components/canvas/markdownToDoc';
import {
  docSearchText,
  docToMarkdown,
  docToText,
  isEmptyDoc,
  isSupportedDoc,
  noteAttachmentIds,
  textToDoc,
  toggleTodoAt,
  type DocNode,
  type NoteDoc,
} from '../components/canvas/noteDoc';
import { isBlankNote, parseTextPayload, withDoc } from '../components/canvas/textPayload';
import { parseCssColorToHex, htmlToDoc } from '../components/canvas/blocks/htmlToDoc';
import { editorDoc, storedDoc } from '../components/canvas/blocks/noteSchema';

const cases = JSON.parse(fixture) as
  { name: string; doc: NoteDoc; markdown: string; text: string }[];
const doc = (...content: DocNode[]): NoteDoc => ({ type: 'doc', content });
const line = (text: string, type = 'paragraph'): DocNode => ({ type, content: [{ type: 'text', text }] });
const picture = (id: string, alt: string) => `![${alt}](assets/${id}.png)`;
/** Through the editor and back, as opening and leaving a note does. */
const edited = (note: NoteDoc) => JSON.parse(storedDoc(editorDoc(note, parseTextPayload('{}'))).json) as NoteDoc;

describe('note documents', () => {
  it.each(cases)('exports $name as the engine does, and keeps it in the editor', ({ doc: note, markdown, text }) => {
    expect(isSupportedDoc(note)).toBe(true);
    expect(docToMarkdown(note, picture)).toBe(markdown);
    expect(docToText(note)).toBe(text);
    // Attributes at their default are not written.
    expect(edited(note)).toEqual(note);
  });

  it('gives every character back, whatever is typed', () => {
    let seed = 11;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const signs = ['=', '==', '*', '**', '~~', '`', '```', '# ', '- ', '1. ', '> ', '[', '](', ')', '<', '>', '&amp;', '\\', '_', ' ', '\t', '字', 'a', '|', '---', '\u200b', '"'];
    const marks = ['bold', 'italic', 'underline', 'strike', 'highlight', 'code'];
    for (let n = 0; n < 400; n += 1) {
      const text = () => Array.from({ length: 1 + random(8) }, () => signs[random(signs.length)]).join('');
      const plain = text();
      const parts = Array.from({ length: 1 + random(4) }, () => ({
        text: text(), marks: marks.filter(() => random(3) === 0),
      }));
      const note = doc(line(plain), {
        type: 'paragraph',
        content: parts.map((part) => ({ type: 'text', text: part.text, marks: part.marks.map((type) => ({ type })) })),
      });
      const back = edited(note);
      expect(docToText(back)).toBe(`${plain}\n${parts.map((part) => part.text).join('')}`);
      const formats = (nodes: DocNode[]) => nodes.flatMap((node) =>
        Array.from(node.text!, (ch) => ch + (node.marks ?? []).map((mark) => mark.type).sort().join()));
      expect(formats(back.content[1]!.content!)).toEqual(formats(note.content[1]!.content!));
      expect(edited(back)).toEqual(back);
    }
  });

  it('reads a note from before the format as it was stored, and leaves it alone until it is edited', () => {
    const raw = JSON.stringify({ text: '**old** ![](ov-att://pic)\nC:\\*', bg: 'yellow' });
    const { doc: note, bg, readOnly } = parseTextPayload(raw);
    expect(docToText(note)).toBe('**old** ![](ov-att://pic)\nC:\\*');
    expect([bg, readOnly]).toEqual(['yellow', false]);
    const next = withDoc(raw, note);
    expect(JSON.parse(next)).toEqual({ bg: 'yellow', doc: note });
    // Its picture stays referred to, so that the file is kept.
    expect(noteAttachmentIds(raw)).toEqual(['pic']);
    expect(noteAttachmentIds(next)).toEqual(['pic']);
  });

  it('does not touch what a later version made', () => {
    const ok = line('x');
    for (const broken of [
      { type: 'doc', content: [{ type: 'mindmap', content: [ok] }] },
      { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'size', attrs: { px: 20 } }] }] }] },
      { type: 'doc', content: [{ ...ok, attrs: { indent: 2 } }] },
      { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: 'javascript:1' } }] }] }] },
      { type: 'doc', content: [{ type: 'bulletList', content: [ok] }] },
      { type: 'doc', content: [{ type: 'bulletList' }] },
      { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '' }] }] },
      { type: 'doc', content: [ok], version: 9 },
      { type: 'doc', content: [null] },
      'text',
    ]) {
      expect(isSupportedDoc(broken), JSON.stringify(broken)).toBe(false);
      const payload = parseTextPayload(JSON.stringify({ doc: broken }));
      expect(payload.readOnly).toBe(true);
      expect(isBlankNote(JSON.stringify({ doc: broken }))).toBe(false);
      expect(() => docToText(payload.doc)).not.toThrow();
    }
    let deep: DocNode = { type: 'listItem', content: [line('x')] };
    for (let i = 0; i < 5000; i += 1) deep = { type: 'listItem', content: [line('x'), { type: 'bulletList', content: [deep] }] };
    expect(isSupportedDoc(doc({ type: 'bulletList', content: [deep] }))).toBe(false);
  });

  it('tells an untouched note from one with content', () => {
    expect(isEmptyDoc(doc())).toBe(true);
    expect(isEmptyDoc(textToDoc(' \n\t'))).toBe(true);
    for (const node of [line('x'), { type: 'todo' }, { type: 'divider' }, { type: 'image', attrs: { attachmentId: 'a' } }]) {
      expect(isEmptyDoc(doc(node))).toBe(false);
    }
    expect(isBlankNote('{"text":"","bg":"default"}')).toBe(true);
    expect(isBlankNote('{"text":"","bg":"yellow"}')).toBe(false);
  });

  it('finds words across formats and the address of a link', () => {
    const note = doc({ type: 'paragraph', content: [
      { type: 'text', text: 'a==' }, { type: 'text', text: 'b', marks: [{ type: 'link', attrs: { href: 'https://x.y/z' } }] },
    ] });
    expect(docSearchText(note)).toBe('a==b\nhttps://x.y/z');
    expect(docToText(note, { links: true })).toBe('a==b (https://x.y/z)');
    expect(docToText(doc({ type: 'image', attrs: { attachmentId: 'a', alt: 'Plan' } }), { imageNote: 'no image' })).toBe('[no image] Plan');
  });

  it('ticks one check box', () => {
    const note = doc(line('a', 'todo'), line('b', 'todo'));
    const on = toggleTodoAt(note, 1);
    expect(on.content).toEqual([line('a', 'todo'), { ...line('b', 'todo'), attrs: { checked: true } }]);
    expect(docToText(toggleTodoAt(on, 1))).toBe(docToText(note));
  });
});

describe('pasted Markdown', () => {
  it('is told from text that merely contains its signs', () => {
    for (const text of [
      'if a==b && c==d', '2*3*4', '*.ts *.tsx', '# comment\nx = 1', '- a\n- b', 'f(**a, **b)', '2**3**4', '~~a~~', '`x`', '1. a',
      'a[0](x)', '```', '[x](./file.md)', 'x ** y ** z',
    ]) expect(looksLikeMarkdown(text), text).toBe(false);
    for (const text of ['say **this**', '**重点**：后文', '```js\nx\n```', '见[文档](https://a.b/c)', 'x\n- [ ] milk', '* [x] done']) {
      expect(looksLikeMarkdown(text), text).toBe(true);
    }
  });

  it('becomes formats', () => {
    const markdown = [
      '## Title', '', 'a **b *c* d** `x*y` ~~z~~ a==b 2*3*4 \\*lit\\*', '1. one', '   - two', '3. three', '- [x] done', '> said',
      '```ts', 'const a = `**`;', '```', '***', '[**L**](https://a.b/(c)) https://d.e/f.',
    ].join('\n');
    const note = markdownToDoc(markdown);
    expect(isSupportedDoc(note)).toBe(true);
    expect(docToMarkdown(note, picture)).toBe([
      '## Title', 'a **b *c* d** `x*y` ~~z~~ a==b 2\\*3\\*4 \\*lit\\*', '1. one\n    - two\n2. three', '- [x] done', '> said',
      '```ts\nconst a = `**`;\n```', '---', '[**L**](https://a.b/(c)) <https://d.e/f>.',
    ].join('\n\n'));
  });

  it('reads back its own export', () => {
    for (const { name, doc: note, markdown } of cases) {
      const again = docToMarkdown(markdownToDoc(markdown), picture);
      // Underline, highlight and escapes of whole lines have no meaning for the reader.
      if (!/pictures|starts|would not take|formats/.test(name)) expect(docToText(markdownToDoc(again)), name).toBe(docToText(markdownToDoc(markdown)));
      expect(isSupportedDoc(markdownToDoc(markdown)), name).toBe(true);
      expect(note).toBeTruthy();
    }
  });

  it('takes a long line of unmatched signs in linear time', () => {
    const started = performance.now();
    const text = '*a [b ` ~~x __'.repeat(20_000);
    expect(docToText(markdownToDoc(text)).length).toBeGreaterThan(200_000);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe('pasted web pages', () => {
  const md = (html: string) => {
    const note = htmlToDoc(html);
    if (note) expect(isSupportedDoc(note), html).toBe(true);
    return note && docToMarkdown(note, picture);
  };
  const colors = (html: string) => htmlToDoc(html)!.content.flatMap((node) => node.content ?? []).flatMap((node) =>
    (node.marks ?? []).filter((mark) => mark.type === 'color').map((mark) => [node.text, mark.attrs!.value]));

  it('reads CSS colors and rejects transparent or unknown ones', () => {
    for (const [css, hex] of [['#f00', '#ff0000'], ['#f008', '#ff0000'], ['rgb(247, 49, 49)', '#f73131'], ['rgb(36 64 179 / 0.9)', '#2440b3'],
      ['rgb(100%, 0%, 50%)', '#ff0080'], ['crimson', '#dc143c']]) expect(parseCssColorToHex(css!)?.hex).toBe(hex);
    for (const css of ['#f001', 'rgba(255, 0, 0, 0)', 'transparent', 'var(--foo)']) expect(parseCssColorToHex(css)).toBeNull();
  });

  it('keeps signs as text and formats as formats', () => {
    expect(md('<p>if a==b &amp;&amp; <b>c==d</b> *x*</p>')).toBe('if a==b && **c==d** \\*x\\*');
    expect(md('<p><strong>Strong</strong> <b>Bold</b> <b style="font-weight: normal;">NotBold</b> <span style="font-weight: 700;">W700</span> ' +
      '<i>It</i> <u>Un</u> <s>St</s> <mark>Hi</mark></p>'))
      .toBe('**Strong** **Bold** NotBold **W700** *It* <u>Un</u> ~~St~~ ==Hi==');
    expect(md('<p><u>A <u>B</u></u><span style="font-weight: bold;">  spaced  </span></p>')).toBe('<u>A B</u> **spaced**');
  });

  it('keeps vivid colors and drops the default ones of a page', () => {
    expect(colors('<a href="https://example.com/s">前文<em style="font-style: normal; color: rgb(247, 49, 49);">结果</em>对比</a>'))
      .toEqual([['结果', '#f73131']]);
    expect(colors('<p style="color: rgb(51, 51, 51)"><span style="color: #000">Black</span> <span style="color: #fff">White</span> ' +
      '<span style="color: rgb(36, 64, 179);">Accent</span> <span style="color: #e11d48">Outer <span style="color: #2563eb">Inner</span></span></p>'))
      .toEqual([['Accent', '#2440b3'], ['Outer ', '#e11d48'], ['Inner', '#2563eb']]);
  });

  it('keeps headings, lists, checks, quotes, code, dividers and alignment', () => {
    const html = '<h1>Title</h1><h4>Sub</h4><ul><li>One<ul><li>Deep</li></ul></li><li><input type="checkbox" checked>Done</li></ul>' +
      '<ol start="3"><li><p>Third</p><p>more</p></li></ol><blockquote><p>Said</p></blockquote>' +
      '<pre><code class="language-ts">const x = 1;\nconst y = 2;</code></pre><hr><p style="text-align: center;">Mid</p>';
    expect(md(html)).toBe(['# Title', '### Sub', '- One\n    - Deep', '- [x] Done', '3. Third<br>more', '> Said',
      '```ts\nconst x = 1;\nconst y = 2;\n```', '---', 'Mid'].join('\n\n'));
    expect(htmlToDoc(html)!.content.at(-1)!.attrs).toEqual({ align: 'center' });
    expect(md('<table><tr><td>a</td><td>b</td></tr></table><p>c<br>d<br></p>')).toBe('a | b\n\nc\n\nd');
  });

  it('drops scripts, styles, hidden text and unsafe links', () => {
    expect(md('<style>.x{color:red}</style><script>alert(1)</script><p>Safe <span style="display: none;">Secret</span> ' +
      '<a href="javascript:alert(2)">Click</a></p>')).toBe('Safe Click');
    expect(htmlToDoc('<p>&nbsp;</p>')).toBeNull();
    expect(htmlToDoc('')).toBeNull();
  });
});
