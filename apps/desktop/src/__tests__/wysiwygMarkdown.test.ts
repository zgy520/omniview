import { describe, expect, it } from 'vitest';
import {
  domToMarkdown,
  extractInlineAttachmentIds,
  markdownToSafeDom,
  normalizeMultilineAlignBlocks,
} from '../components/canvas/wysiwygMarkdown';

function roundtrip(md: string): string {
  const host = document.createElement('div');
  host.appendChild(markdownToSafeDom(md, document));
  return domToMarkdown(host);
}

describe('wysiwygMarkdown safe DOM <-> Markdown serializer', () => {
  it('keeps nested counters local, including mixed markers, empty items, alignment and literal tabs', () => {
    const md = [
      '4. **parent**',
      '<div data-ov-align="center">    1.   child</div>',
      '        - [docs](https://example.com)',
      '    2. ',
      '5. \told literal tab',
      '    1. restarts',
      '- [ ] separate task',
      '```', '1. example', '    1. literal', '```',
    ].join('\n');
    expect(roundtrip(md)).toBe(md);
    expect(roundtrip('1. a\n\t1. b\n\t1. c\n1. d')).toBe('1. a\n    1. b\n    2. c\n2. d');
  });

  it('roundtrips headings, inline formatting, lists, checklists, quotes, code blocks, dividers, and inline images', () => {
    const sample = [
      '# Title',
      '## Subtitle',
      '### Section',
      'Plain **bold** *italic* <u>under</u> ~~strike~~ ==glow== `code`',
      '![shot](ov-att://att-img-42)',
      '> A thoughtful quote',
      '- item one',
      '- item two',
      '1. first',
      '2. second',
      '- [ ] open task',
      '- [x] done task',
      '---',
      '```',
      'const x = 1;',
      '```',
    ].join('\n');

    expect(roundtrip(sample)).toBe(sample);
    expect(extractInlineAttachmentIds(sample)).toEqual(['att-img-42']);
    expect(
      extractInlineAttachmentIds('![a](ov-att://id-1)\n![b](ov-att://id-1)\n![c](ov-att://id-2)'),
    ).toEqual(['id-1', 'id-2']);
  });

  it('keeps untrusted HTML/script tags as literal text with ZERO executable elements', () => {
    const host = document.createElement('div');
    const malicious = '<img src=x onerror=alert(1)> <script>alert(2)</script>';
    host.appendChild(markdownToSafeDom(malicious, document));

    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('img')).toBeNull();
    expect(domToMarkdown(host)).toBe(malicious);
  });

  it('serializes browser-emitted <b>, <i>, <strike>, <div> tags cleanly back to Markdown', () => {
    const host = document.createElement('div');
    const div = document.createElement('div');
    const b = document.createElement('b');
    b.textContent = 'Bold';
    const i = document.createElement('i');
    i.textContent = 'Italic';
    const s = document.createElement('strike');
    s.textContent = 'Gone';
    div.append(b, document.createTextNode(' '), i, document.createTextNode(' '), s);
    host.appendChild(div);

    expect(domToMarkdown(host)).toBe('**Bold** *Italic* ~~Gone~~');
  });

  it('preserves internal <br> line breaks while ignoring a single trailing sentinel <br>', () => {
    const internal = document.createElement('div');
    const p1 = document.createElement('p');
    p1.append(
      document.createTextNode('Hello'),
      document.createElement('br'),
      document.createTextNode('World'),
    );
    internal.appendChild(p1);
    expect(domToMarkdown(internal)).toBe('Hello\nWorld');

    const sentinel = document.createElement('div');
    const p2 = document.createElement('p');
    p2.append(document.createTextNode('Single'), document.createElement('br'));
    sentinel.appendChild(p2);
    expect(domToMarkdown(sentinel)).toBe('Single');
  });

  it('roundtrips safe http/https inline links and never turns unsafe schemes into anchors', () => {
    const md = 'See [Docs](https://example.com/docs) and https://omni.dev/guide.';
    const host = document.createElement('div');
    host.appendChild(markdownToSafeDom(md, document));
    const anchors = Array.from(host.querySelectorAll('a'));
    expect(anchors).toHaveLength(2);
    expect(anchors[0]?.getAttribute('href')).toBe('https://example.com/docs');
    expect(anchors[0]?.textContent).toBe('Docs');
    expect(anchors[1]?.getAttribute('href')).toBe('https://omni.dev/guide');
    expect(domToMarkdown(host)).toBe(md);

    const unsafe = '[bad](javascript:alert(1))';
    const unsafeHost = document.createElement('div');
    unsafeHost.appendChild(markdownToSafeDom(unsafe, document));
    expect(unsafeHost.querySelector('a')).toBeNull();
    expect(domToMarkdown(unsafeHost)).toBe(unsafe);
  });

  it('roundtrips allowlisted inline text colors, nested bold+color, and rejects untrusted colors/attrs', () => {
    const colored = 'Normal <span data-ov-color="red">Red</span> and **<span data-ov-color="blue">Bold Blue</span>**';
    expect(roundtrip(colored)).toBe(colored);

    const host = document.createElement('div');
    host.appendChild(markdownToSafeDom(colored, document));
    const spans = Array.from(host.querySelectorAll('span[data-ov-color]'));
    expect(spans).toHaveLength(2);
    expect(spans[0]?.getAttribute('data-ov-color')).toBe('red');
    expect(spans[1]?.getAttribute('data-ov-color')).toBe('blue');

    const untrusted = '<span data-ov-color="evil" onclick="alert(1)">nope</span>';
    const untrustedHost = document.createElement('div');
    untrustedHost.appendChild(markdownToSafeDom(untrusted, document));
    expect(untrustedHost.querySelector('span[data-ov-color]')).toBeNull();
    expect(domToMarkdown(untrustedHost)).toBe(untrusted);

    // Custom 6-digit hex color roundtrips cleanly and sets inline style.color.
    const hexColored = '<span data-ov-color="#ff4d8d">Custom Pink</span>';
    expect(roundtrip(hexColored)).toBe(hexColored);
    const hexHost = document.createElement('div');
    hexHost.appendChild(markdownToSafeDom('<span data-ov-color="#FF4D8D">Upper</span>', document));
    const hexSpan = hexHost.querySelector('span[data-ov-color]') as HTMLElement;
    expect(hexSpan?.getAttribute('data-ov-color')).toBe('#ff4d8d');
    expect(hexSpan?.style.color).toBeTruthy();

    // Malformed hex / non-hex CSS values are rejected.
    for (const bad of ['#12345', '#zzzzzz', 'rgb(1,2,3)']) {
      const badStr = `<span data-ov-color="${bad}">no</span>`;
      const badHost = document.createElement('div');
      badHost.appendChild(markdownToSafeDom(badStr, document));
      expect(badHost.querySelector('span[data-ov-color]')).toBeNull();
      expect(domToMarkdown(badHost)).toBe(badStr);
    }
  });

  it('serializes Chromium text-decoration-line underline and line-through hints cleanly', () => {
    const host = document.createElement('div');
    const p = document.createElement('p');
    const span = document.createElement('span');
    span.style.textDecorationLine = 'underline line-through';
    span.textContent = 'both';
    p.appendChild(span);
    host.appendChild(p);
    expect(domToMarkdown(host)).toBe('~~<u>both</u>~~');
  });

  it('roundtrips per-line horizontal alignment on p, h2, li, todo, and inline image and rejects invalid aligns', () => {
    const aligned = [
      '<div data-ov-align="center">Centered line</div>',
      '<div data-ov-align="right">## Right Heading</div>',
      '<div data-ov-align="justify">1. Justified item</div>',
      '<div data-ov-align="center">- [ ] Centered todo</div>',
      '<div data-ov-align="right">![pic](ov-att://att-align-1)</div>',
      'Plain left line',
    ].join('\n');

    expect(roundtrip(aligned)).toBe(aligned);

    const host = document.createElement('div');
    host.appendChild(markdownToSafeDom(aligned, document));
    expect((host.querySelector('p') as HTMLElement)?.style.textAlign).toBe('center');
    expect((host.querySelector('h2') as HTMLElement)?.style.textAlign).toBe('right');
    expect((host.querySelector('ol > li') as HTMLElement)?.style.textAlign).toBe('justify');
    expect((host.querySelector('[data-ov-todo="true"]') as HTMLElement)?.style.textAlign).toBe(
      'center',
    );
    expect((host.querySelector('figure[data-ov-img="true"]') as HTMLElement)?.style.textAlign).toBe(
      'right',
    );

    const invalid = '<div data-ov-align="diagonal" onclick="alert(1)">nope</div>';
    const invalidHost = document.createElement('div');
    invalidHost.appendChild(markdownToSafeDom(invalid, document));
    expect(invalidHost.querySelector('[data-ov-align]')).toBeNull();
    expect(domToMarkdown(invalidHost)).toBe(invalid);
  });

  it('splits internal <br> inside aligned blocks and inline color spans cleanly and heals legacy multiline align blocks', () => {
    const host = document.createElement('div');
    const p = document.createElement('p');
    p.setAttribute('data-ov-align', 'right');
    p.append(
      document.createTextNode('    我是什么布局'),
      document.createElement('br'),
      document.createElement('br'),
      document.createElement('br'),
      document.createElement('br'),
    );
    host.appendChild(p);
    const md = domToMarkdown(host);
    expect(md).toBe('<div data-ov-align="right">    我是什么布局</div>\n\n\n');
    expect(roundtrip(md)).toBe(md);

    const legacy = '<div data-ov-align="right">    我是什么布局\n\n\n\n</div>';
    const healed = normalizeMultilineAlignBlocks(legacy);
    expect(healed).toBe('<div data-ov-align="right">    我是什么布局</div>\n\n\n\n');
    const healedHost = document.createElement('div');
    healedHost.appendChild(markdownToSafeDom(legacy, document));
    expect(healedHost.textContent).not.toContain('data-ov-align');
    expect((healedHost.querySelector('p') as HTMLElement)?.style.textAlign).toBe('right');
    expect(healedHost.querySelector('p')?.textContent).toBe('    我是什么布局');

    const evilMultiline = '<div data-ov-align="evil" onclick="alert(1)">a\nb</div>';
    expect(normalizeMultilineAlignBlocks(evilMultiline)).toBe(evilMultiline);

    // Inline color span containing internal <br> emits per-line spans cleanly.
    const colorHost = document.createElement('div');
    const cp = document.createElement('p');
    const span = document.createElement('span');
    span.setAttribute('data-ov-color', 'red');
    span.append(
      document.createTextNode('line1'),
      document.createElement('br'),
      document.createTextNode('line2'),
    );
    cp.appendChild(span);
    colorHost.appendChild(cp);
    const colorMd = domToMarkdown(colorHost);
    expect(colorMd).toBe('<span data-ov-color="red">line1</span>\n<span data-ov-color="red">line2</span>');
    const colorParsed = document.createElement('div');
    colorParsed.appendChild(markdownToSafeDom(colorMd, document));
    expect(colorParsed.querySelectorAll('span[data-ov-color="red"]')).toHaveLength(2);
    expect(colorParsed.textContent).not.toContain('<span');
  });

  it('round-trips dynamic backtick fences, inline backticks, Shift+Enter in structured blocks, and nested divs (Package B)', () => {
    // 1. Fenced code block containing ``` uses a 4-backtick fence.
    const fenceHost = document.createElement('div');
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.append(
      document.createTextNode('line1'),
      document.createElement('br'),
      document.createTextNode('```js'),
      document.createElement('br'),
      document.createTextNode('const x = 1;'),
    );
    pre.appendChild(code);
    fenceHost.appendChild(pre);
    const fenceMd = domToMarkdown(fenceHost);
    expect(fenceMd.startsWith('````\n')).toBe(true);
    expect(fenceMd.endsWith('\n````')).toBe(true);
    const fenceRound = document.createElement('div');
    fenceRound.appendChild(markdownToSafeDom(fenceMd, document));
    expect(fenceRound.querySelector('pre code')?.textContent).toBe('line1\n```js\nconst x = 1;');

    // 2. Inline code containing ` uses double-backtick delimiter.
    const inlineHost = document.createElement('div');
    const ip = document.createElement('p');
    const ic = document.createElement('code');
    ic.textContent = 'a `b` c';
    ip.append(ic);
    inlineHost.appendChild(ip);
    const inlineMd = domToMarkdown(inlineHost);
    expect(inlineMd).toBe('``a `b` c``');
    const inlineRound = document.createElement('div');
    inlineRound.appendChild(markdownToSafeDom(inlineMd, document));
    expect(inlineRound.querySelector('code')?.textContent).toBe('a `b` c');

    // 3. Soft breaks (<br>) inside h1, blockquote, li, and todo stay inside the block.
    const softHost = document.createElement('div');
    const h1 = document.createElement('h1');
    h1.append(document.createTextNode('Title 1'), document.createElement('br'), document.createTextNode('Title 2'));
    const bq = document.createElement('blockquote');
    bq.append(document.createTextNode('Quote 1'), document.createElement('br'), document.createTextNode('Quote 2'));
    const ul = document.createElement('ul');
    const li = document.createElement('li');
    const liSpan = document.createElement('span');
    liSpan.className = 'ov-list-text';
    liSpan.append(document.createTextNode('Item 1'), document.createElement('br'), document.createTextNode('Item 2'));
    li.appendChild(liSpan);
    ul.appendChild(li);
    softHost.append(h1, bq, ul);
    const softMd = domToMarkdown(softHost);
    expect(softMd).toBe('# Title 1<br>Title 2\n> Quote 1<br>Quote 2\n- Item 1<br>Item 2');
    const softRound = document.createElement('div');
    softRound.appendChild(markdownToSafeDom(softMd, document));
    expect(softRound.querySelector('h1 br')).not.toBeNull();
    expect(softRound.querySelector('blockquote br')).not.toBeNull();
    expect(softRound.querySelectorAll('ul > li')).toHaveLength(1);
    expect(softRound.querySelector('li br')).not.toBeNull();

    // 4. Chromium nested <div><div>a</div><div>b</div></div> preserves newline.
    const nestedHost = document.createElement('div');
    const outer = document.createElement('div');
    const d1 = document.createElement('div');
    d1.textContent = 'alpha';
    const d2 = document.createElement('div');
    d2.textContent = 'beta';
    outer.append(d1, d2);
    nestedHost.appendChild(outer);
    expect(domToMarkdown(nestedHost)).toBe('alpha\nbeta');
  });
});
