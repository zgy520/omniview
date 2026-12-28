import { render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup } from '@testing-library/react';
import { RichTextBlock } from '../components/canvas/blocks/RichTextBlock';
import {
  cleanWysiwygForFileExport,
  domToMarkdown,
  markdownToSafeDom,
} from '../components/canvas/wysiwygMarkdown';
import { initI18nWithManifest } from '../i18n';

type Child = string | Node;
const tag = (name: string, ...children: Child[]) => {
  const el = document.createElement(name);
  el.append(...children);
  return el;
};
const link = (href: string, ...children: Child[]) => {
  const el = tag('a', ...children);
  el.setAttribute('href', href);
  return el;
};
const save = (...children: Child[]) => domToMarkdown(tag('div', tag('p', ...children)));
const open = (md: string) => {
  const host = document.createElement('div');
  host.append(markdownToSafeDom(md, document));
  return host;
};

/** Visible text with the set of formats on each character: tag order does not matter. */
function formats(root: Node): string[] {
  const names: Record<string, string> = { STRONG: 'b', B: 'b', EM: 'i', I: 'i', S: 's', DEL: 's', U: 'u', MARK: 'm', CODE: 'c' };
  const out: string[] = [];
  const visit = (node: Node, active: string[]) => {
    if (node.nodeType === 3) {
      for (const ch of node.textContent ?? '') out.push(`${ch}:${[...new Set(active)].sort().join('')}`);
      return;
    }
    const el = node as HTMLElement;
    const own = names[el.nodeName] ?? (el.nodeName === 'A' ? `<${el.getAttribute('href')}>` : null);
    el.childNodes.forEach((child) => visit(child, own ? [...active, own] : active));
  };
  visit(root, []);
  return out;
}

async function renderStatic(md: string) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  render(
    <I18nextProvider i18n={i18n}>
      <RichTextBlock pageId="p" payloadJson={JSON.stringify({ text: md })} editing={false}
        onChangePayload={() => {}} onExitEdit={() => {}} />
    </I18nextProvider>,
  );
  return screen.getByTestId('canvas-richtext-rendered');
}

afterEach(() => cleanup());

const PAREN_URL = 'https://example.org/wiki/Java_(platform)';
const cases: [string, Child[]][] = [
  ['italic inside bold', [tag('strong', tag('em', '重点'))]],
  ['bold inside italic', [tag('em', tag('strong', '重点'))]],
  ['italic in the middle of bold', [tag('strong', '前面', tag('em', '中间'), '后面')]],
  ['bold in the middle of italic', [tag('em', 'a', tag('strong', 'b'), 'c')]],
  ['bold ending in italic', [tag('strong', 'a', tag('em', 'b')), 'c']],
  ['bold starting in italic', [tag('strong', tag('em', 'a'), 'b'), 'c']],
  ['bold next to italic', [tag('strong', 'a'), tag('em', 'b')]],
  ['the same tag twice, as a browser may nest it', [tag('b', 'a', tag('b', 'b'), tag('u', tag('b', 'c')))]],
  ['neighbours of the same kind', [tag('i', 'a'), tag('i', 'b'), 'c', tag('b', 'd'), tag('b', 'e')]],
  ['emphasis across other formats', [tag('strong', 'a', tag('u', 'b', tag('em', 'c')), tag('s', 'd')), tag('mark', tag('em', 'e'))]],
  ['stars inside code', [tag('strong', 'a', tag('code', 'x**y*z')), ' b']],
  ['multiplication signs', ['2 * 3 * 4']],
  ['literal stars between formatted runs', [tag('em', '版本'), ' * beta * ', tag('strong', '说明')]],
  ['literal stars inside bold', [tag('strong', '2 * 3 * 4')]],
  ['literal stars with wide spaces', ['版本　*　beta　*　说明']],
  ['selection ends with a space', [tag('strong', 'bold '), ' and more']],
  ['selection begins with a space', ['see ', tag('em', ' italic')]],
  ['label over an address with parentheses', [link(PAREN_URL, 'Java'), ' 后文']],
  ['bare address with parentheses', ['见 ', link(PAREN_URL, PAREN_URL), '。']],
  ['bold label', [link('https://example.org', tag('strong', '参考'))]],
  ['unmatched closing bracket in label', [link(PAREN_URL, '参考]'), '。']],
  ['unmatched opening bracket in formatted label', [link(PAREN_URL, tag('strong', '[参考'))]],
  ['brackets, backslashes and adjacent links', [link(PAREN_URL, 'a\\]b[1]\\'), link('https://example.org', '参考[2]')]],
  ['link syntax inside label', [link(PAREN_URL, '见](https://other.example)')]],
  ['partly formatted label', [link('https://example.org/a', '见', tag('em', '第 1 节'), tag('strong', tag('em', '!')))]],
  ['link inside bold italic', [tag('strong', tag('em', link(PAREN_URL, 'x')), 'y')]],
  ['bare address in bold', [tag('strong', link('https://example.org/a', 'https://example.org/a')), 'b']],
  ['bare address running into text', [link('https://example.org/a', 'https://example.org/a'), 'bc']],
];

describe('inline formats survive saving and reopening (D4, D5)', () => {
  it.each(cases)('%s', async (_name, children) => {
    const before = formats(tag('p', ...children.map((c) => (typeof c === 'string' ? c : c.cloneNode(true)))));
    const md = save(...children);
    const reopened = open(md);
    expect(formats(reopened)).toEqual(before);
    // The reader shows what the editor shows, and an untouched note is stored unchanged.
    expect(formats(await renderStatic(md))).toEqual(before);
    expect(domToMarkdown(reopened)).toBe(md);
  });

  it('keeps every sequence of bold and italic pieces', () => {
    for (let n = 0; n < 4 ** 6; n += 1) {
      const nodes = Array.from('abcdef', (ch, i) => {
        const mask = Math.floor(n / 4 ** i) % 4;
        let node: Child = ch;
        if (mask & 1) node = tag('em', node);
        if (mask & 2) node = tag('strong', node);
        return node;
      });
      const before = formats(tag('p', ...nodes.map((c) => (typeof c === 'string' ? c : c.cloneNode(true)))));
      const md = save(...nodes);
      expect(formats(open(md)), md).toEqual(before);
    }
  });

  it('leaves lone marks and unfinished links as text', () => {
    for (const md of ['2*3', 'a ** b', '**open', '[x](https://a b)', '[x] (https://', '====', '`', '[](https://a.com)']) {
      const host = open(md);
      expect(host.textContent, md).toBe(md);
      expect(host.querySelector('strong,em,mark,code'), md).toBeNull();
      expect(domToMarkdown(host)).toBe(md);
    }
    expect(formats(open('**a == b** and c == d')).filter((c) => c.endsWith(':b'))).toHaveLength(6);
  });

  it('separates an address from the sentence around it', () => {
    const hrefs = (md: string) => Array.from(open(md).querySelectorAll('a'), (a) => a.getAttribute('href'));
    expect(hrefs(`(see ${PAREN_URL}).`)).toEqual([PAREN_URL]);
    expect(hrefs('见 https://a.com/x，')).toEqual(['https://a.com/x']);
    expect(hrefs('**https://a.com/x**')).toEqual(['https://a.com/x']);
    expect(hrefs('[t](https://a.com/(b) c')).toEqual(['https://a.com/(b']);
    expect(hrefs('[bad](javascript:alert(1)) [worse](https://)')).toEqual([]);
    expect(save(link('https://a.com/(b c', 't'))).toBe('[t](https://a.com/%28b%20c)');
  });

  it('exports plain text without stray marks', () => {
    expect(cleanWysiwygForFileExport('版本 * beta * 说明 **2 * 3 * 4**', false)).toBe('版本 * beta * 说明 2 * 3 * 4');
    const md = '## **前*中*后**\n* ***重点*** 2*3\n```\n**raw**\n```\n[**J**](https://a.com/b_(c))';
    expect(cleanWysiwygForFileExport(md, false)).toBe(
      '前中后\n* 重点 2*3\n```\n**raw**\n```\n[J](https://a.com/b_(c))',
    );
    expect(cleanWysiwygForFileExport(md, true)).toBe(md);
  });

  it('reads a long line of unmatched marks in linear time', () => {
    const line = '*a [b <u> == `'.repeat(20_000);
    const started = performance.now();
    expect(open(line).textContent?.length).toBeGreaterThan(200_000);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
