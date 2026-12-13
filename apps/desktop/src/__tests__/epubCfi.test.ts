import { describe, expect, it } from 'vitest';
import {
  computeCharOffsetInBlock,
  formatStandardEpubCfi,
  locateCharRangeInBlock,
} from '../components/epub/epubPagination';

describe('EPUB CFI v2 shared UTF-16 & standard CFI vectors', () => {
  it('matches Rust UTF-16 offsets and standard CFI paths across ruby, emoji surrogate pairs, and transient search marks', () => {
    document.body.innerHTML = `
      <article>
        <p data-ov-block="1" data-ov-cfi-path="/4/6[p1]" data-ov-cfi-slots="/1:6,/2/1:3,/3:7">Hello <ruby>日本語<rt>にほんご</rt><rp>(</rp></ruby>🙂<mark class="ov-epub-hit">world</mark></p>
      </article>
    `;
    const article = document.body.querySelector('article')!;
    const p1 = article.querySelector<HTMLElement>('[data-ov-block="1"]')!;
    const ruby = p1.querySelector('ruby')!;
    const rt = p1.querySelector('rt')!;
    const mark = p1.querySelector('mark.ov-epub-hit')!;

    // "Hello " = 6, "日本語" = 3 -> offset of "🙂" starts at 9 (same as Rust vector)
    const afterRubyText = ruby.nextSibling as Text;
    expect(computeCharOffsetInBlock(p1, afterRubyText, 0)).toBe(9);

    // Clicking inside <rt> snaps cleanly to base text without counting furigana "にほんご"
    expect(computeCharOffsetInBlock(p1, rt.firstChild!, 2)).toBe(9);

    // "🙂" takes 2 UTF-16 code units; "world" inside transient <mark> starts at 11
    expect(computeCharOffsetInBlock(p1, mark.firstChild!, 0)).toBe(11);

    // Standard CFI output matches Rust `format_standard_cfi_for_block_offset` vectors exactly
    expect(formatStandardEpubCfi(0, 'ch1', article, 1, 9)).toBe('epubcfi(/6/2[ch1]!/4/6[p1]/3:0)');
    expect(formatStandardEpubCfi(0, 'ch1', article, 1, 11)).toBe('epubcfi(/6/2[ch1]!/4/6[p1]/3:2)');

    // Surrogate-pair clamping: landing on low surrogate (offset 10) steps back to cover full "🙂"
    const smileRange = locateCharRangeInBlock(p1, 10);
    expect(smileRange?.toString()).toBe('🙂');

    // Locating offset 11 skips <rt>/<rp> and points at "w" of "world"
    const worldRange = locateCharRangeInBlock(p1, 11);
    expect(worldRange?.toString()).toBe('w');
  });

  it('disambiguates untexted empty blocks lacking spine idref using [;ov=2]', () => {
    document.body.innerHTML = `
      <article>
        <figure data-ov-block="0" data-ov-cfi-path="/4/2"><img src="omniview-epub://res/a.png" alt="fig"/></figure>
      </article>
    `;
    const article = document.body.querySelector('article')!;
    expect(formatStandardEpubCfi(0, '', article, 0, 0)).toBe('epubcfi(/6/2!/4/2[;ov=2])');
  });

  it('matches the shared Rust/TS CFI vectors and landing characters', () => {
    const proc = (
      globalThis as unknown as {
        process?: { cwd: () => string; getBuiltinModule?: (id: string) => unknown };
      }
    ).process;
    const fsMod = proc?.getBuiltinModule?.('node:fs') as
      | { readFileSync: (filePath: string, encoding: string) => string }
      | undefined;
    const pathMod = proc?.getBuiltinModule?.('node:path') as
      | { resolve: (...segments: string[]) => string }
      | undefined;
    if (!fsMod || !pathMod || !proc) throw new Error('node fs/path required');
    const fixturePath = pathMod.resolve(
      proc.cwd(),
      '../../crates/omniview-viewer-epub/tests/fixtures/cfi_vectors.json',
    );
    const vectors = JSON.parse(fsMod.readFileSync(fixturePath, 'utf8')) as Array<{
      name: string;
      sanitized: string;
      spine_index: number;
      spine_idref: string;
      block_index: number;
      char_offset: number;
      cfi: string;
      landing: string;
    }>;
    expect(vectors.length).toBeGreaterThanOrEqual(6);
    for (const v of vectors) {
      document.body.innerHTML = `<article>${v.sanitized}</article>`;
      const article = document.body.querySelector('article')!;
      expect(
        formatStandardEpubCfi(v.spine_index, v.spine_idref, article, v.block_index, v.char_offset),
        v.name,
      ).toBe(v.cfi);
      const blockEl = article.querySelector<HTMLElement>(`[data-ov-block="${v.block_index}"]`)!;
      expect(locateCharRangeInBlock(blockEl, v.char_offset)?.toString(), v.name).toBe(v.landing);
    }
  });

  it('falls back to marked legacy CFI without Rust slot metadata', () => {
    document.body.innerHTML =
      '<article><p data-ov-block="2" data-ov-cfi-path="/4/6">Hello world</p></article>';
    const article = document.body.querySelector('article')!;
    expect(formatStandardEpubCfi(0, 'ch1', article, 2, 6)).toBe(
      'epubcfi(/6/2!/4/2:6[;ov=1])',
    );
  });

  it('parses CFI slots when inline element ids contain escaped commas or brackets', () => {
    document.body.innerHTML = `
      <article>
        <p data-ov-block="0" data-ov-cfi-path="/4/2" data-ov-cfi-slots="/2[a^,b]/1:4,/4[c^]d]/1:5"><span>left</span><span>right</span></p>
      </article>
    `;
    const article = document.body.querySelector('article')!;
    expect(formatStandardEpubCfi(0, 'ch1', article, 0, 6)).toBe(
      'epubcfi(/6/2[ch1]!/4/2/4[c^]d]/1:2)',
    );
  });
});