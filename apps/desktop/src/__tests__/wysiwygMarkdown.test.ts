import { describe, expect, it } from 'vitest';
import {
  domToMarkdown,
  extractInlineAttachmentIds,
  markdownToSafeDom,
} from '../components/canvas/wysiwygMarkdown';

function roundtrip(md: string): string {
  const host = document.createElement('div');
  host.appendChild(markdownToSafeDom(md, document));
  return domToMarkdown(host);
}

describe('wysiwygMarkdown safe DOM <-> Markdown serializer', () => {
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
});
