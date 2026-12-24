import { afterEach, describe, expect, it } from 'vitest';
import projectCss from '../index.css?raw';
import {
  assertNoLayoutViolations,
  deriveProjectClassTokens,
  findLayoutViolations,
  WIDE_TEXT_CHARS,
  type LayoutRule,
} from './support/layoutInvariants';

const LONG = 'x'.repeat(WIDE_TEXT_CHARS + 40);
const LONG_WORDS = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');

function mount(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  document.body.appendChild(host);
  return host;
}

function rulesOf(root: Element): LayoutRule[] {
  return findLayoutViolations(root).map((v) => v.rule);
}

function offendingTestIds(root: Element): Array<string | null> {
  return findLayoutViolations(root).map((v) => v.element.getAttribute('data-testid'));
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('layout invariant guard', () => {
  it('flags the TextViewer blowout: non-min-w-0 row item wrapping a scroller with long pre lines', () => {
    const tpl = (innerCls: string) => `
      <main class="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div class="relative flex min-h-0 flex-1 flex-col">
          <div data-testid="main-row" class="relative flex min-h-0 flex-1">
            <div data-testid="source-row" class="${innerCls}">
              <div class="relative min-h-0 flex-1 overflow-auto">
                <div style="min-width: 100%">
                  <div style="position: sticky; width: max-content; min-width: 100%">
                    <div class="flex items-stretch">
                      <div class="flex w-20 shrink-0">1</div>
                      <span class="whitespace-pre pe-4 ps-3">${LONG}</span>
                    </div>
                  </div>
                </div>
              </div>
              <aside class="flex w-80 shrink-0 flex-col">inspector</aside>
            </div>
          </div>
        </div>
      </main>`;

    const broken = mount(tpl('relative flex min-h-0 flex-1'));
    expect(rulesOf(broken)).toEqual(['flex-row-min-width']);
    expect(offendingTestIds(broken)).toEqual(['source-row']);
    document.body.innerHTML = '';

    const fixed = mount(tpl('relative flex min-h-0 min-w-0 flex-1 overflow-hidden'));
    expect(rulesOf(fixed)).toEqual([]);
  });

  it('accepts overflow by design inside horizontal scroll containers and ignores short labels', () => {
    const root = mount(`
      <div class="flex">
        <div class="min-w-0 flex-1 overflow-auto">
          <div class="flex"><span class="whitespace-nowrap">${LONG}</span><span>tail</span></div>
        </div>
        <div class="flex items-center gap-1">
          <button class="whitespace-nowrap">Find</button>
          <button class="truncate">Filter</button>
        </div>
      </div>`);
    expect(rulesOf(root)).toEqual([]);
  });

  it('flags truncate that cannot work because an ancestor flex item lacks min-w-0', () => {
    const broken = mount(`
      <div class="flex"><div data-testid="item" class="flex items-center gap-1">
        <span class="truncate">${LONG}</span>
      </div></div>`);
    expect(offendingTestIds(broken)).toEqual(['item']);
    document.body.innerHTML = '';

    const fixed = mount(`
      <div class="flex"><div class="flex min-w-0 items-center gap-1">
        <span class="truncate">${LONG}</span>
      </div></div>`);
    expect(rulesOf(fixed)).toEqual([]);
  });

  it('treats unbreakable words as wide unless word breaking is enabled', () => {
    const broken = mount(`<div class="flex"><span data-testid="msg">${LONG}</span><button>x</button></div>`);
    expect(offendingTestIds(broken)).toEqual(['msg']);
    document.body.innerHTML = '';

    const fixed = mount(`
      <div class="flex">
        <span class="wrap-anywhere">${LONG}</span>
        <span class="break-all">${LONG}</span>
        <span>${LONG_WORDS}</span>
        <button>x</button>
      </div>`);
    expect(rulesOf(fixed)).toEqual([]);
  });

  it('honours fixed-width barriers but flags fixed widths that are themselves wide', () => {
    const capped = mount(`
      <div class="flex"><div><div class="w-60"><span class="whitespace-nowrap">${LONG}</span></div></div></div>`);
    expect(rulesOf(capped)).toEqual([]);
    document.body.innerHTML = '';

    const wide = mount(`
      <div class="flex"><div data-testid="item"><canvas style="width: 1200px"></canvas></div></div>`);
    expect(offendingTestIds(wide)).toEqual(['item']);
  });

  it('flags shrink-0 items with long in-flow text but ignores out-of-flow popovers', () => {
    const broken = mount(`<div class="flex"><span data-testid="name" class="shrink-0">${LONG_WORDS}</span></div>`);
    expect(offendingTestIds(broken)).toEqual(['name']);
    document.body.innerHTML = '';

    const popover = mount(`
      <div class="flex">
        <div class="relative shrink-0">
          <button>Menu</button>
          <div class="absolute end-0 top-full">${LONG_WORDS} ${LONG}</div>
        </div>
      </div>`);
    expect(rulesOf(popover)).toEqual([]);
  });

  it('flags fractional flex-shrink on wide items even when they are min-w-0 truncating', () => {
    const broken = mount(`
      <div class="flex"><span data-testid="name" class="min-w-0 shrink-[0.25] truncate">${LONG}</span><span>dir</span></div>`);
    expect(rulesOf(broken)).toEqual(['flex-fractional-shrink']);
    expect(offendingTestIds(broken)).toEqual(['name']);
    document.body.innerHTML = '';

    const fixed = mount(`
      <div class="flex"><span class="min-w-0 truncate">${LONG}</span><span class="min-w-0 shrink-[4] truncate">dir</span></div>`);
    expect(rulesOf(fixed)).toEqual([]);
  });

  it('flags growing column items without min-h-0 that wrap a vertical scroll area', () => {
    const broken = mount(`
      <div class="flex flex-col"><div data-testid="body" class="flex-1"><div class="overflow-y-auto">x</div></div></div>`);
    expect(rulesOf(broken)).toEqual(['flex-col-min-height']);
    expect(offendingTestIds(broken)).toEqual(['body']);
    document.body.innerHTML = '';

    const fixed = mount(`
      <div class="flex flex-col"><div class="min-h-0 flex-1"><div class="overflow-y-auto">x</div></div></div>`);
    expect(rulesOf(fixed)).toEqual([]);
  });

  it('flags 1fr grid tracks blown out by wide items', () => {
    const broken = mount(`
      <div class="grid grid-cols-[200px_1fr]"><div>a</div><div data-testid="cell"><pre>${LONG}</pre></div></div>`);
    expect(rulesOf(broken)).toEqual(['grid-track-min-width']);
    expect(offendingTestIds(broken)).toEqual(['cell']);
    document.body.innerHTML = '';

    const fixed = mount(`
      <div class="grid grid-cols-[200px_minmax(0,1fr)]"><div>a</div><div><pre>${LONG}</pre></div></div>
      <div class="grid grid-cols-2"><div>a</div><div><pre>${LONG}</pre></div></div>`);
    expect(rulesOf(fixed)).toEqual([]);
  });

  it('flags centering along a scrolling axis and accepts safe alignment', () => {
    const broken = mount(`
      <div data-testid="row" class="flex items-center justify-center overflow-auto"><div>card</div></div>
      <div data-testid="col" class="flex flex-col justify-center overflow-y-auto"><div>slide</div></div>`);
    expect(rulesOf(broken)).toEqual(['scroll-centered-overflow', 'scroll-centered-overflow']);
    expect(offendingTestIds(broken)).toEqual(['row', 'col']);
    document.body.innerHTML = '';

    const fixed = mount(`
      <div class="flex items-center-safe justify-center-safe overflow-auto"><div>card</div></div>
      <div class="flex items-center gap-1 overflow-x-auto"><button>tab</button></div>
      <div class="flex items-center justify-center"><div>static</div></div>`);
    expect(rulesOf(fixed)).toEqual([]);
  });

  it('flags max-width / truncate on cells of auto-layout tables', () => {
    const broken = mount(`<table><tbody><tr><td class="max-w-72 truncate">${LONG}</td></tr></tbody></table>`);
    expect(rulesOf(broken)).toEqual(['table-cell-max-width']);
    document.body.innerHTML = '';

    const fixed = mount(`
      <table><tbody><tr><td><div class="max-w-72 truncate">${LONG}</div></td></tr></tbody></table>
      <table class="table-fixed"><tbody><tr><td class="truncate">${LONG}</td></tr></tbody></table>`);
    expect(rulesOf(fixed)).toEqual([]);
  });

  it('derives layout semantics of plain single-class rules and ignores conditional / compound rules', () => {
    const derived = deriveProjectClassTokens(`
      /* comment with { braces } */
      @import "tailwindcss";
      .bar, .strip { display: flex; align-items: center; flex-shrink: 0 }
      .chip { display: inline-flex; white-space: nowrap; max-width: 13rem; overflow: hidden }
      .chip:hover, .bar .chip, .bar > span { display: none; white-space: normal }
      .prose-box { overflow-wrap: anywhere; overflow-x: auto; flex: 1 1 0%; min-width: 0 }
      @media print { .bar { display: none !important } }
      @layer components { .layered { display: grid; flex-direction: column } }
    `);
    expect(derived.get('bar')).toEqual(['flex', 'items-center', 'shrink-0']);
    expect(derived.get('strip')).toEqual(['flex', 'items-center', 'shrink-0']);
    expect(derived.get('chip')).toEqual([
      'inline-flex',
      'whitespace-nowrap',
      'max-w-[13rem]',
      'overflow-x-hidden',
      'overflow-y-hidden',
    ]);
    expect(derived.get('prose-box')).toEqual(['wrap-anywhere', 'overflow-x-auto', 'flex-1', 'min-w-0']);
    expect(derived.get('layered')).toEqual(['grid', 'flex-col']);
    expect(derived.size).toBe(5);
  });

  it('understands the real project stylesheet (registered globally by testSetup)', () => {
    // Fails loudly if the `?raw` stylesheet import ever silently resolves to an empty string.
    const derived = deriveProjectClassTokens(projectCss);
    for (const bar of ['ov-menubar', 'ov-docbar', 'ov-statusbar', 'ov-toolbar', 'ov-searchbar', 'ov-tabbar']) {
      expect(derived.get(bar)).toContain('flex');
      // `@media print { ... display: none }` must not hide the bars from the guard
      expect(derived.get(bar)).not.toContain('hidden');
    }
    expect(derived.get('ov-tab')).toEqual(expect.arrayContaining(['flex', 'max-w-[13rem]']));
    expect(derived.get('ov-tab')).not.toContain('shrink-0');
    expect(derived.get('ov-btn-ghost')).toEqual(
      expect.arrayContaining(['inline-flex', 'whitespace-nowrap']),
    );

    // `.ov-menubar` is a flex row: a wide slot without min-w-0 is flagged
    const broken = mount(`
      <div class="ov-menubar"><div data-testid="slot"><span class="whitespace-nowrap">${LONG}</span></div></div>`);
    expect(rulesOf(broken)).toEqual(['flex-row-min-width']);
    expect(offendingTestIds(broken)).toEqual(['slot']);
    document.body.innerHTML = '';

    // `.ov-tab` caps its width at 13rem, so a long title inside cannot widen ancestors
    const capped = mount(`
      <div class="flex"><div><div class="ov-tab">
        <button class="flex min-w-0 flex-1"><span class="truncate">${LONG}</span></button>
      </div></div></div>`);
    expect(rulesOf(capped)).toEqual([]);
  });

  it('skips hidden subtrees and reports readable diagnostics', () => {
    const hidden = mount(`<div class="flex hidden"><div><span class="whitespace-nowrap">${LONG}</span></div></div>`);
    expect(rulesOf(hidden)).toEqual([]);
    document.body.innerHTML = '';

    mount(`<div class="flex"><div data-testid="offender"><pre>${LONG}</pre></div></div>`);
    expect(() => assertNoLayoutViolations(document.body)).toThrowError(
      /\[flex-row-min-width\][\s\S]*data-testid="offender"[\s\S]*trigger:\s+<pre>/,
    );
    document.body.innerHTML = '';
  });

  it('audits the documents of same-origin frames as layout roots of their own', () => {
    // A frame never grows with its content: wide content inside it does not flag the frame's
    // flex parent, but structures inside the frame document must hold the invariants too.
    const host = mount(`<div class="flex"><iframe data-testid="frame"></iframe><div class="min-w-0 flex-1"></div></div>`);
    const frameDoc = (host.querySelector('iframe') as HTMLIFrameElement).contentDocument!;
    frameDoc.body.innerHTML = `<div class="flex"><div data-testid="frame-offender"><pre>${LONG}</pre></div></div>`;
    expect(offendingTestIds(host)).toEqual(['frame-offender']);
    // Inline styles of elements from the frame's realm are understood as well.
    (frameDoc.querySelector('[data-testid="frame-offender"]') as HTMLElement).style.minWidth = '0';
    expect(rulesOf(host)).toEqual([]);
    // Hidden frames are skipped like any hidden subtree.
    frameDoc.body.innerHTML = `<div class="flex"><div><pre>${LONG}</pre></div></div>`;
    host.querySelector('iframe')!.setAttribute('hidden', '');
    expect(rulesOf(host)).toEqual([]);
    document.body.innerHTML = '';
  });
});
