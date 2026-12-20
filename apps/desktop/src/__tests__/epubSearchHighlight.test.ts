import { describe, expect, it } from 'vitest';
import {
  applyEpubSearchHighlights,
  applyEpubSearchMarks,
  clearEpubSearchHighlights,
  isDangerousHighlightRegex,
} from '../components/epub/epubSearchHighlight';

describe('epubSearchHighlight', () => {
  it('joins CJK source linebreaks while keeping Latin word spacing and guards Latin whole-word vs CJK', () => {
    const container = document.createElement('div');
    container.innerHTML =
      '<p data-ov-block="0">中文\n词语 与 Hello\nworld，测试文本 与 programming。</p>';

    const cjkMarks = applyEpubSearchMarks(container, '中文词语', false, false, false);
    expect(cjkMarks).toHaveLength(1);
    expect(cjkMarks[0].textContent).toBe('中文\n词语');

    clearEpubSearchHighlights(container);

    const latinLineMarks = applyEpubSearchMarks(container, 'Hello world', false, false, false);
    expect(latinLineMarks).toHaveLength(1);

    clearEpubSearchHighlights(container);

    // Whole word matches CJK adjacent to CJK, rejects substring inside Latin word
    const cjkWhole = applyEpubSearchMarks(container, '测试', false, true, false);
    expect(cjkWhole).toHaveLength(1);
    clearEpubSearchHighlights(container);

    const latinMiss = applyEpubSearchMarks(container, 'gram', false, true, false);
    expect(latinMiss).toHaveLength(0);

    // Fullwidth ASCII case-insensitive folding
    const fwContainer = document.createElement('div');
    fwContainer.innerHTML = '<p data-ov-block="0">Using Ｒｕｓｔ engine</p>';
    const fwMarks = applyEpubSearchMarks(fwContainer, 'rust', false, false, false);
    expect(fwMarks).toHaveLength(1);
    expect(fwMarks[0].textContent).toBe('Ｒｕｓｔ');
  });

  it('uses non-mutating CSS.highlights when available and highlights past 500 hits', () => {
    const doc = document.implementation.createHTMLDocument('css-hl');
    const registry = new Map<string, unknown>();
    class MockHighlight {
      ranges: AbstractRange[];
      constructor(...ranges: AbstractRange[]) {
        this.ranges = ranges;
      }
    }

    const fakeWin = {
      CSS: { highlights: registry },
      Highlight: MockHighlight,
    };
    const origDefaultViewDesc = Object.getOwnPropertyDescriptor(doc, 'defaultView');
    Object.defineProperty(doc, 'defaultView', { value: fakeWin, configurable: true });

    try {
      const article = doc.createElement('article');
      const p = doc.createElement('p');
      p.setAttribute('data-ov-block', '0');
      p.textContent = Array.from({ length: 520 }, () => 'alpha').join(' ');
      article.appendChild(p);
      doc.body.appendChild(article);

      const res = applyEpubSearchHighlights(article, 'alpha', false, false, false, {
        blockIndex: 0,
        occurrenceInBlock: 515,
      });

      expect(res.mode).toBe('css-highlight');
      expect(res.matchCount).toBe(520);
      expect(article.querySelectorAll('mark')).toHaveLength(0);

      const allHl = registry.get('ov-epub-hit') as MockHighlight | undefined;
      const activeHl = registry.get('ov-epub-hit-active') as MockHighlight | undefined;
      expect(allHl?.ranges).toHaveLength(520);
      expect(activeHl?.ranges).toHaveLength(1);
      expect(activeHl?.ranges[0]).toBe(allHl?.ranges[515]);

      clearEpubSearchHighlights(article);
      expect(registry.size).toBe(0);
    } finally {
      if (origDefaultViewDesc) {
        Object.defineProperty(doc, 'defaultView', origDefaultViewDesc);
      } else {
        delete (doc as unknown as { defaultView?: unknown }).defaultView;
      }
    }
  });

  it('excludes hidden text, joins CJK across <br>, and refuses dangerous regex', () => {
    const container = document.createElement('div');
    container.innerHTML =
      '<p data-ov-block="0">visible needle <span hidden>needle secret</span>' +
      '<span aria-hidden="true">needle aria</span>' +
      '<span style="display:none">needle styled</span></p>' +
      '<p data-ov-block="1">中文<br/>词语</p>';
    const marks = applyEpubSearchMarks(container, 'needle', false, false, false);
    expect(marks).toHaveLength(1);
    clearEpubSearchHighlights(container);
    const brMarks = applyEpubSearchMarks(container, '中文词语', false, false, false);
    expect(brMarks.map((m) => m.textContent).join('')).toBe('中文词语');
    expect(isDangerousHighlightRegex('(a+)+$')).toBe(true);
    expect(isDangerousHighlightRegex('a'.repeat(600))).toBe(true);
    expect(isDangerousHighlightRegex('rust\\s+\\w+')).toBe(false);
    clearEpubSearchHighlights(container);
    expect(applyEpubSearchMarks(container, '(a+)+$', false, false, true)).toHaveLength(0);
  });

  it('folds kana and diacritics like the engine, keeping occurrence alignment (EPUB-07)', () => {
    const container = document.createElement('div');
    container.innerHTML =
      '<p data-ov-block="0">カタカナとｶﾞｯｺｳ、Un café crème と Straße</p>';
    const kana = applyEpubSearchMarks(container, 'かたかな', false, false, false);
    expect(kana.map((m) => m.textContent)).toEqual(['カタカナ']);
    clearEpubSearchHighlights(container);
    const half = applyEpubSearchMarks(container, 'がっこう', false, false, false);
    expect(half.map((m) => m.textContent)).toEqual(['ｶﾞｯｺｳ']);
    clearEpubSearchHighlights(container);
    const accent = applyEpubSearchMarks(container, 'cafe creme', false, false, false);
    expect(accent.map((m) => m.textContent)).toEqual(['café crème']);
    clearEpubSearchHighlights(container);
    const sharp = applyEpubSearchMarks(container, 'strasse', false, false, false);
    expect(sharp.map((m) => m.textContent)).toEqual(['Straße']);
    clearEpubSearchHighlights(container);
    // Case-sensitive search does not fold.
    expect(applyEpubSearchMarks(container, 'かたかな', true, false, false)).toHaveLength(0);
    expect(applyEpubSearchMarks(container, 'cafe', true, false, false)).toHaveLength(0);
  });

  it('indexes image alt/title and keeps later occurrence indices aligned (EPUB-07)', () => {
    const container = document.createElement('div');
    container.innerHTML =
      '<p data-ov-block="0">Before <img src="a.png" alt="needle diagram"> after needle</p>' +
      '<p data-ov-block="1"><img src="b.png" title="title needle"></p>';
    // DOM-mark fallback: the alt hit (occurrence 0) creates no mark, the
    // text hit keeps occurrence 1 exactly as the engine reports it.
    const marks = applyEpubSearchMarks(container, 'needle', false, false, false);
    expect(marks).toHaveLength(1);
    expect(marks[0].getAttribute('data-ov-hit-occ')).toBe('1');
    clearEpubSearchHighlights(container);
    const res = applyEpubSearchHighlights(container, 'needle', false, false, false, {
      blockIndex: 0,
      occurrenceInBlock: 1,
    });
    expect(res.activeFound).toBe(true);
    expect(res.activeRange?.toString() ?? res.activeElement?.textContent).toBe('needle');
  });

  it('does not silently mark the first match active when the active hit is absent', () => {
    const container = document.createElement('div');
    container.innerHTML = '<p data-ov-block="0">alpha alpha</p>';
    const res = applyEpubSearchHighlights(container, 'alpha', false, false, false, {
      blockIndex: 0,
      occurrenceInBlock: 99,
    });
    expect(res.activeFound).toBe(false);
    expect(res.activeElement).toBeNull();
    expect(container.querySelectorAll('mark.ov-epub-hit-active')).toHaveLength(0);
  });
});