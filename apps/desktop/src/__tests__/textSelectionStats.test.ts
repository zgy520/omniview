import { afterEach, describe, expect, it } from 'vitest';
import { measureTextSelection, readSourceSelection } from '../components/text/utils/textSelectionStats';

const root = document.createElement('div');

function row(line: number, text: string) {
  document.body.append(root);
  const content = document.createElement('span');
  content.dataset.sourceContent = String(line - 1);
  content.append(text);
  const badge = document.createElement('button');
  badge.textContent = '… load more';
  root.append(String(line), content, badge);
  return content;
}

function select(anchor: Node, a: number, focus: Node, b: number, filtered = false) {
  document.getSelection()!.setBaseAndExtent(anchor, a, focus, b);
  const range = readSourceSelection(root);
  if (!range) return null;
  const work = measureTextSelection(root, range, filtered);
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  root.replaceChildren();
  root.remove();
});

describe('source coordinates and logical selection', () => {
  it.each([
    ['A中😀', 3], ['👨‍👩‍👧‍👦', 7], ['🇨🇳', 2], ['e\u0301', 2], ['é', 1], [' \t ', 3],
  ] as const)('counts Unicode code points and whitespace in %s', (text, count) => {
    const node = row(3, text).firstChild!;
    expect(select(node, 0, node, text.length)).toEqual({
      line: 3, column: count + 1, lines: 1, characters: count, partial: false,
    });
  });

  it('uses element child offsets and nested highlights without counting badges or gutters', () => {
    const first = row(17, '\t中');
    const mark = document.createElement('mark');
    const token = document.createElement('span');
    token.textContent = 'a😀';
    mark.append(token, 'b');
    first.append(mark, '!');
    const last = row(18, 'xyz');
    expect(select(first, 1, mark, 1)).toMatchObject({ column: 5, characters: 2 });
    expect(select(last, 1, token.firstChild!, 1)).toEqual({
      line: 17, column: 4, lines: 2, characters: 7, partial: false,
    });
    expect(select(first, 0, first.nextSibling!.firstChild!, 1)).toBeNull();
    expect(select(first, 0, root, 0)).toBeNull();
  });

  it('counts logical breaks, including empty lines, but not an untouched last line', () => {
    const start = row(3, 'ABC');
    const empty = row(4, '');
    const end = row(5, 'DEF');
    expect(select(start, 0, end, 0)).toEqual({ line: 5, column: 1, lines: 2, characters: 5, partial: false });
    expect(select(empty, 0, empty, 0)).toMatchObject({ line: 4, column: 1, lines: 0, characters: 0 });
    expect(select(end.firstChild!, 3, start.firstChild!, 3)).toMatchObject({
      line: 3, column: 4, characters: 5, lines: 3,
    });
  });

  it('only marks crossed gaps, not selections within a loaded fragment', () => {
    const prefix = row(1, 'abc');
    prefix.dataset.truncated = 'true';
    const middle = row(2, '😀x');
    middle.dataset.clippedStart = 'true';
    const end = row(3, 'y');
    expect(select(prefix, 0, prefix, 1)).toMatchObject({ characters: 3, partial: false });
    expect(select(prefix, 0, middle, 1)).toMatchObject({ characters: 6, partial: true, column: null });
    expect(select(middle, 0, middle, 1)).toMatchObject({ characters: 2, partial: false, column: null });
    expect(select(middle, 0, end, 1)).toMatchObject({ characters: 4, partial: false, column: 2 });
    delete middle.dataset.clippedStart;
    expect(select(prefix, 0, middle, 1)).toMatchObject({ partial: true });
    delete prefix.dataset.truncated;
    expect(select(prefix, 0, middle, 1)).toMatchObject({ partial: false });
  });

  it('counts only filtered rows, distinguishing folded stacks from skipped non-matches', () => {
    const a = row(101, 'A');
    row(104, 'B');
    const c = row(106, 'C');
    expect(select(a, 0, c, 1, true)).toEqual({ line: 106, column: 2, lines: 3, characters: 5, partial: false });
    expect(select(a, 0, c, 1)).toMatchObject({ partial: true });
    a.dataset.gapAfter = 'true';
    expect(select(a, 0, c, 1, true)).toMatchObject({ lines: 3, partial: true });
  });

  it('can pause inside a long line, even between surrogate halves, and rejects a recycled row', () => {
    const content = row(1, 'a'.repeat(16383) + '😀' + 'b'.repeat(16384));
    document.getSelection()!.setBaseAndExtent(content, 0, content, 1);
    const selection = readSourceSelection(root)!;
    const work = measureTextSelection(root, selection, false);
    expect(work.next().done).toBe(false);
    expect(work.next().done).toBe(false);
    expect(work.next().value).toMatchObject({ characters: 32768, column: 32769 });
    const stale = measureTextSelection(root, selection, false);
    stale.next();
    content.remove();
    stale.next();
    expect(stale.next()).toEqual({ done: true, value: null });
  });
});
