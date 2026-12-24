import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TextLineViewport, type TextLineViewportProps } from '../components/text/TextLineViewport';
import { fixedPrefixEnd, parseLogFixedPrefix, readFixedLogCopy } from '../components/text/utils/logFixedPrefix';
import { highlightTextSegmentsMulti } from '../components/text/utils/logHighlight';
import { readSourceSelection, measureTextSelection } from '../components/text/utils/textSelectionStats';
import { resolveTextAdaptiveCapabilities } from '../components/text/utils/textDocumentProfile';
import type { FoldableLineRow } from '../components/text/utils/stackTraceFold';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

const field = { mode: 'field', field: 'service' } as const;
const time = '2026-12-04 10:00:00.123Z';
const raw = `${time} INFO service="pay service" event=payment.captured amount_fen=100`;
const prefix = `${time} INFO service="pay service"`;
const caps = resolveTextAdaptiveCapabilities({
  mimeOrExt: 'log', title: 'sample.log', info: null, minimap: null,
  filterSummary: null, selectedLevels: [], forceLogMode: false,
  tailEnabled: false, foldAllStacks: false, includeStackTraces: true,
  histogramOpen: false, hasSelectedTimeRange: false, hasSearchHits: false,
});

function row(lineNumber: number, text: string, clipped = false): FoldableLineRow {
  return {
    line: { line_number: lineNumber, byte_offset: 100 * lineNumber, text,
      truncated: false, total_line_bytes: text.length, clipped_start: clipped },
    stackHeadLine: null, isStackHead: false, hiddenStackLines: 0, totalStackLines: 0, collapsed: false,
  };
}
function viewport(overrides: Partial<TextLineViewportProps> = {}) {
  return <div data-testid="fixed-test-root"><TextLineViewport
    displayRows={[row(3645620, raw), row(3645637, `${time} WARN service=orders amount_fen=200`)]}
    isFilterActive={false} filterSummary={null} activeHitLine={null}
    focusedLineNumber={null} adaptiveCaps={caps} syntaxLang={null}
    searchOpen={true} searchQuery="event=payment.captured"
    includeChips={[]} caseSensitive={false} useRegex={false} highlightRules={[]}
    expandedContexts={{}} bookmarks={[]} wrap={false}
    logFixedPrefix={field} viewportWidth={1400} fontSize={14}
    onFocusLine={vi.fn()} onInspectLine={vi.fn()} onOpenContextMenu={vi.fn()}
    onToggleBookmark={vi.fn()} onToggleStackHead={vi.fn()} onToggleContext={vi.fn()}
    onJumpFromFilteredToSource={vi.fn()} onClearAllFilters={vi.fn()}
    {...overrides}
  /></div>;
}

afterEach(() => { document.getSelection()?.removeAllRanges(); });

describe('LOG-29 exact, bounded fixed prefix', () => {
  it('walks timestamp, exact level and quoted adjacent logfmt fields', () => {
    expect(raw.slice(0, fixedPrefixEnd(raw, field, 100, false, false))).toBe(prefix);
    expect(raw.slice(0, fixedPrefixEnd(raw, { ...field, mode: 'time' }, 100, false, false))).toBe(time);
    expect(raw.slice(0, fixedPrefixEnd(raw, { ...field, mode: 'level' }, 100, false, false))).toBe(time + ' INFO');
    const withEarlier = `${time} WARN host=x service="orders x" message`;
    expect(withEarlier.slice(0, fixedPrefixEnd(withEarlier, field, 100, false, false))).toBe(`${time} WARN host=x service="orders x"`);
  });

  it('falls back on narrow width, missing fields, free text, fragments, and partial tokens', () => {
    expect(fixedPrefixEnd(raw, field, time.length, false, false)).toBe(time.length);
    expect(fixedPrefixEnd(raw, field, 4, false, false)).toBe(0);
    expect(fixedPrefixEnd(raw, { ...field, field: 'unknown' }, 100, false, false)).toBe((time + ' INFO').length);
    expect(fixedPrefixEnd(raw, field, 100, true, false)).toBe(0);
    expect(fixedPrefixEnd('  at worker service=service', field, 100, false, false)).toBe(0);
    expect(fixedPrefixEnd(`${time} WARN free text service=foo`, field, 100, false, false)).toBe((time + ' WARN').length);
    expect(fixedPrefixEnd(`${time} WARN service=par`, field, 100, false, true)).toBe((time + ' WARN').length);
    expect(fixedPrefixEnd(`${time}tail`, field, 100, false, false)).toBe(0);
    expect(parseLogFixedPrefix({ mode: 'bad' }).mode).toBe('off');
  });

  it('never splits a search mark at a freeze boundary', () => {
    const segments = highlightTextSegmentsMulti(raw, 'service="pay service" event', false, false, []);
    expect(fixedPrefixEnd(raw, field, 100, false, false, segments)).toBe((time + ' INFO').length);
  });

  it('uses one exact text tree per row and copies across boundary with true offsets', () => {
    const { container } = render(viewport());
    const root = container.querySelector<HTMLElement>('[data-testid="fixed-test-root"]')!;
    const line = root.querySelector<HTMLElement>('[data-source-content="3645620"]')!;
    expect(line.textContent).toBe(raw);
    const frozen = line.querySelector<HTMLElement>('[data-log-fixed-prefix]')!;
    expect(frozen.textContent).toBe(prefix);
    expect(frozen.style.position).toBe('sticky');
    expect(line.querySelectorAll('mark[data-search-hit-idx]')).toHaveLength(1);
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    const first = walker.nextNode()!;
    let last = first;
    while (walker.nextNode()) last = walker.currentNode;
    document.getSelection()!.setBaseAndExtent(first, 1, last, (last as Text).length);
    expect(readFixedLogCopy(root)).toBe(raw.slice(1));
    const source = readSourceSelection(root)!;
    const measurement = measureTextSelection(root, source, false);
    let result = measurement.next();
    while (!result.done) result = measurement.next();
    expect(result.value).toMatchObject({ line: 3645621, column: raw.length + 1, characters: raw.length - 1, lines: 1 });
    const second = root.querySelector<HTMLElement>('[data-source-content="3645637"]')!;
    document.getSelection()!.setBaseAndExtent(line, 0, second, second.childNodes.length);
    expect(readFixedLogCopy(root)).toBe(raw + '\n' + second.textContent);
  });

  it('suspends body freezing in wrap mode and keeps original filtered rows and contexts', () => {
    const { container, rerender } = render(viewport({ isFilterActive: true, wrap: true }));
    expect(container.querySelector('[data-log-fixed-prefix]')).toBeNull();
    expect(container.querySelectorAll('[data-log-fixed-gutter]')).toHaveLength(2);
    rerender(viewport({ isFilterActive: true, viewportWidth: 440 }));
    expect(container.querySelector('[data-log-fixed-prefix]')).toBeNull();
    rerender(viewport({ isFilterActive: true, expandedContexts: {
      3645620: { status: 'ready', lines: [row(3645621, raw).line] },
    } }));
    expect(container.querySelectorAll('[data-log-fixed-prefix]')).toHaveLength(3);
    expect(container.querySelector('[data-log-copy-content]')?.textContent).toBe(raw);
    expect(container.querySelector('[data-source-content="3645637"]')?.textContent).toContain('amount_fen=200');
  });
});
