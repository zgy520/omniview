import { undo, history } from '@codemirror/commands';
import { SearchQuery, getSearchQuery, openSearchPanel, setSearchQuery } from '@codemirror/search';
import { EditorState, type Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditorSearchExtension, type EditorSearchLabels } from '../components/editor/editorSearchPanel';
import { createLiveFormatExtension } from '../components/editor/liveFormatExtension';
import { findFences, findTables, trackBlocks, type TableBlock } from '../components/editor/markdownBlocks';
import { scanInSlices, searchMatchBefore, searchMatches } from '../components/editor/searchMatches';

if (typeof Range !== 'undefined' && !Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (typeof Range !== 'undefined' && !Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
}

/** Same numbers on every run (mulberry32). */
function seeded(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (below: number) => Math.floor(next() * below),
    pick: <T,>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!,
  };
}

const spans = (matches: Iterable<{ from: number; to: number } | null>) =>
  [...matches].filter((m) => m !== null).map((m) => `${m!.from}-${m!.to}`);

const reference = (state: EditorState, query: SearchQuery, from = 0) => {
  const cursor = query.getCursor(state, from);
  const found: { from: number; to: number }[] = [];
  for (let next = cursor.next(); !next.done; next = cursor.next()) {
    found.push({ from: next.value.from, to: next.value.to });
  }
  return found;
};

describe('searching in pieces', () => {
  // Case folding, ligatures, composed and combining characters, surrogate pairs, final sigma.
  const words = ['foo', 'Foo', 'food', 'ﬁn', 'café', 'cafe\u0301', 'ΟΔΟΣ', 'ς', '中文', '🌱', '𝐀b', 'İx', 'a\u0323\u0307', ' ', ' ', '\n', '\n\n', '\t', 'x|y'];
  const queries: ConstructorParameters<typeof SearchQuery>[0][] = [
    { search: 'foo' }, { search: 'foo', caseSensitive: true }, { search: 'foo', wholeWord: true },
    { search: 'fi' }, { search: 'café' }, { search: 'σ' }, { search: 'οδος' }, { search: 'ab' }, { search: '🌱' },
    { search: '中文' }, { search: '\\n' }, { search: 'foo\\n' }, { search: 'i̇' }, { search: 'aa' }, { search: 'absent' },
    { search: 'fo+', regexp: true }, { search: '^foo', regexp: true }, { search: 'd$', regexp: true },
    { search: '\\s+', regexp: true }, { search: 'o\\nf', regexp: true }, { search: '[^o]f', regexp: true },
    { search: 'x*', regexp: true }, { search: '$', regexp: true }, { search: 'FOO', regexp: true, wholeWord: true },
  ];

  it('finds exactly what the CodeMirror cursor finds, across piece boundaries', () => {
    const random = seeded(7);
    for (let round = 0; round < 3; round += 1) {
      let text = '';
      // Long enough for several pieces, with the words falling anywhere on their boundaries.
      while (text.length < 150_000) text += random.int(60) === 0 ? 'a'.repeat(random.int(900)) : random.pick(words);
      const state = EditorState.create({ doc: text });
      for (const config of queries) {
        const query = new SearchQuery(config);
        const label = JSON.stringify(config);
        const all = reference(state, query);
        expect(spans(searchMatches(state, query)).join(), label).toBe(spans(all).join());

        const from = random.int(text.length);
        const first = reference(state, query, from)[0];
        expect(spans(searchMatches(state, query, from))[0], `${label} from ${from}`)
          .toBe(first && `${first.from}-${first.to}`);

        // Literal matches are the same ones when looking back, unless they overlap each other.
        if (!query.regexp && config.search !== 'aa') {
          const before = all.filter(({ to }) => to <= from).pop();
          const [back] = spans([...searchMatchBefore(state, query, from)].filter(Boolean).slice(0, 1));
          expect(back, `${label} before ${from}`).toBe(before && `${before.from}-${before.to}`);
        }
      }
    }
  });

  it('stays inside the requested range', () => {
    const state = EditorState.create({ doc: 'foo foo foo\nfoo' });
    for (const regexp of [false, true]) {
      const query = new SearchQuery({ search: 'foo', regexp });
      expect(spans(searchMatches(state, query, 1, 8))).toEqual(['4-7']);
      expect(spans(searchMatches(state, query, 1, 9))).toEqual(['4-7', '8-11']);
      expect(spans(searchMatchBefore(state, query, 6)).pop()).toBe('0-3');
    }
  });

  it('pauses between pieces and can be stopped', () => {
    vi.useFakeTimers();
    let clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 5));
    const seen: number[] = [];
    const finish = vi.fn();
    const match = (from: number) => ({ from, to: from + 1, precise: true });
    const pieces = [match(1), null, null, match(2), null, null, match(3), match(4)];
    const stop = scanInSlices(pieces.values(), ({ from }) => { seen.push(from); return from === 3; }, finish);
    expect(seen).toEqual([1]);
    vi.runAllTimers();
    expect(seen).toEqual([1, 2, 3]);
    expect(finish).toHaveBeenCalledTimes(1);
    stop();

    seen.length = 0;
    finish.mockClear();
    scanInSlices(pieces.values(), ({ from }) => { seen.push(from); return false; }, finish)();
    vi.runAllTimers();
    expect(seen).toEqual([1]);
    expect(finish).not.toHaveBeenCalled();
    now.mockRestore();
    vi.useRealTimers();
  });
});

describe('the search panel', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  const labels = {
    noMatches: '0 / 0',
    matchCount: (current, total, capped) => `${current} / ${total}${capped ? '+' : ''}`,
  } as EditorSearchLabels;

  function open(doc: string, config: ConstructorParameters<typeof SearchQuery>[0], anchor = 0) {
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc,
        selection: { anchor },
        extensions: [history(), createEditorSearchExtension(() => labels)],
      }),
    });
    openSearchPanel(view);
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery(config)) });
    const get = <T extends HTMLElement>(id: string) => view.dom.querySelector<T>(`[data-testid="${id}"]`)!;
    return {
      view,
      get,
      press: (id: string) => get(id).click(),
      count: () => get('editor-search-count').textContent,
      selected: () => view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to),
      at: () => view.state.selection.main.from,
    };
  }

  it('steps both ways with wrap-around and counts the selected match', () => {
    const { view, press, count, at } = open('foo bar foo bar foo', { search: 'foo' }, 5);
    expect(count()).toBe('0 / 3');
    press('editor-search-next-btn');
    expect([at(), count()]).toEqual([8, '2 / 3']);
    press('editor-search-next-btn');
    press('editor-search-next-btn');
    expect([at(), count()]).toEqual([0, '1 / 3']);
    press('editor-search-prev-btn');
    expect([at(), count()]).toEqual([16, '3 / 3']);
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', bubbles: true, cancelable: true }));
    expect(at()).toBe(0);
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', shiftKey: true, bubbles: true, cancelable: true }));
    expect(at()).toBe(16);
  });

  it('replaces the selected match with its groups, one undo each, and moves on', () => {
    const { view, press, selected } = open('ab1 ab2 zz', { search: '(a)(b)(\\d)', regexp: true, replace: '$2$1$&$$$30\\t' });
    press('editor-replace-btn');
    expect(view.state.doc.toString()).toBe('ab1 ab2 zz');
    expect(selected()).toBe('ab1');
    press('editor-replace-btn');
    expect(view.state.doc.toString()).toBe('baab1$10\t ab2 zz');
    expect(selected()).toBe('ab2');
    press('editor-replace-btn');
    expect(view.state.doc.toString()).toBe('baab1$10\t baab2$20\t zz');
    undo(view);
    expect(view.state.doc.toString()).toBe('baab1$10\t ab2 zz');
  });

  it('does not take a selection for a match that only looks like one', () => {
    const { view, press, selected } = open('foobar foo', { search: 'foo', wholeWord: true, replace: 'x' });
    view.dispatch({ selection: { anchor: 0, head: 3 } });
    press('editor-replace-btn');
    expect(view.state.doc.toString()).toBe('foobar foo');
    expect(selected()).toBe('foo');
    press('editor-replace-btn');
    expect(view.state.doc.toString()).toBe('foobar x');
  });

  it('follows fast typing in the find box although no letter waits for the one before', () => {
    vi.useFakeTimers();
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 10));
    const { get, selected, count } = open(`name\n${'filler line\n'.repeat(40_000)}needle`, { search: '' });
    const input = get<HTMLInputElement>('editor-search-input');
    for (const value of ['n', 'ne', 'nee', 'need']) {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    vi.runAllTimers();
    expect([selected(), count()]).toEqual(['need', '1 / 1']);
    // A word that is not there leaves the selection, and the next one still moves it.
    for (const value of ['needs', 'nam']) {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      vi.runAllTimers();
    }
    expect(selected()).toBe('nam');
  });

  it('answers in pieces for a large text, recounts after typing, and drops outdated jumps', () => {
    vi.useFakeTimers();
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 10));
    const text = `${'filler line\n'.repeat(40_000)}needle`;
    const { view, press, count, at, selected } = open(text, { search: 'needle' });
    expect(count()).toBe('…');
    press('editor-search-next-btn');
    expect(at()).toBe(0);
    vi.runAllTimers();
    expect(count()).toBe('1 / 1');
    expect(selected()).toBe('needle');

    view.dispatch({ changes: { from: 0, insert: 'needle ' }, selection: { anchor: 0 } });
    expect(count()).toBe('1 / 1');
    vi.runAllTimers();
    expect(count()).toBe('0 / 2');

    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: 'NEEDLE' })) });
    view.dispatch({ selection: { anchor: 20 } });
    press('editor-search-next-btn');
    view.dispatch({ selection: { anchor: 30 } });
    vi.runAllTimers();
    expect(at()).toBe(30);
    expect(getSearchQuery(view.state).search).toBe('NEEDLE');
  });

  it('replaces all matches across slices, supports regexp groups & escapes, and undoes in one step', () => {
    const { view, press } = open('ab1 ab2 zz', { search: '(a)(b)(\\d)', regexp: true, replace: '$2$1$&$$$3\\t' });
    press('editor-replace-all-btn');
    expect(view.state.doc.toString()).toBe('baab1$1\t baab2$2\t zz');
    undo(view);
    expect(view.state.doc.toString()).toBe('ab1 ab2 zz');

    // Multi-slice replace across a large document yields between slices and still undoes atomically.
    vi.useFakeTimers();
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 5));
    const large = `${'hit '.repeat(40)}end\n`.repeat(20);
    const largePanel = open(large, { search: 'hit', replace: 'ok' });
    largePanel.press('editor-replace-all-btn');
    expect(largePanel.view.state.doc.toString()).toBe(large);
    vi.runAllTimers();
    const replaced = largePanel.view.state.doc.toString();
    expect(replaced.includes('hit')).toBe(false);
    expect(replaced.startsWith('ok ok ')).toBe(true);
    undo(largePanel.view);
    expect(largePanel.view.state.doc.toString()).toBe(large);
  });

  it('cancels a sliced replace all when the document changes or the panel closes', () => {
    vi.useFakeTimers();
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 5));
    const large = `${'foo '.repeat(40)}end\n`.repeat(20);

    const first = open(large, { search: 'foo', replace: 'bar' });
    first.press('editor-replace-all-btn');
    first.view.dispatch({ changes: { from: 0, insert: '!' } });
    vi.runAllTimers();
    expect(first.view.state.doc.sliceString(0, 5)).toBe('!foo ');
    expect(first.view.state.doc.toString().includes('bar')).toBe(false);

    const second = open(large, { search: 'foo', replace: 'baz' });
    second.press('editor-replace-all-btn');
    second.press('editor-search-close-btn');
    vi.runAllTimers();
    expect(second.view.state.doc.toString()).toBe(large);
  });
});

describe('tables and fences after an edit', () => {
  const pieces = ['| a | b |', '| --- | --- |', '|---|:-:|', '| 1 | 2 | 3 |', 'x | y', 'text', '', '', '```', '```js', '~~~', '````', '```a|b', '# h', '|', '- item'];
  const snippets = ['|', '\n', '`', '```', '-', 'x', ' | ', '\n| --- | --- |\n', '\n\n', '~~~\n', ''];
  const plain = (tables: TableBlock[]) => tables.map(({ from, to, headers, rows }) => ({ from, to, headers, rows }));

  it('knows the same tables and fences as a fresh look at the whole document', () => {
    const random = seeded(11);
    let incremental = 0;
    for (let round = 0; round < 60; round += 1) {
      const lines = Array.from({ length: 5 + random.int(40) }, () => random.pick(pieces));
      let state = EditorState.create({ doc: lines.join('\n') });
      let fences = findFences(state.doc);
      let tables = findTables(state.doc, fences);
      for (let step = 0; step < 40; step += 1) {
        const edits = Array.from({ length: random.int(8) === 0 ? 2 : 1 }, () => random.int(state.doc.length + 1))
          .sort((a, b) => a - b);
        let used = 0;
        const changes = edits.flatMap((at) => {
          const from = Math.max(at, used);
          const to = Math.min(state.doc.length, from + random.pick([0, 0, 0, 1, 1, 3, 12]));
          used = to;
          return [{ from, to, insert: random.pick(snippets) }];
        });
        const tr = state.update({ changes });
        const doc: Text = tr.newDoc;
        const change = tr.docChanged ? trackBlocks(tr, fences) : { fences, firstLine: 1, lastLine: doc.lines };
        if (change && tr.docChanged) {
          incremental += 1;
          const from = doc.line(change.firstLine).from;
          const to = doc.line(change.lastLine).to;
          fences = change.fences;
          tables = [
            ...tables
              .map((table) => ({ ...table, from: tr.changes.mapPos(table.from, 1), to: tr.changes.mapPos(table.to, -1) }))
              .filter((table) => table.to < from || table.from > to),
            ...findTables(doc, fences, change.firstLine, change.lastLine),
          ].sort((a, b) => a.from - b.from);
        } else if (!change) {
          fences = findFences(doc);
          tables = findTables(doc, fences);
        }
        const label = `round ${round}, step ${step}: ${JSON.stringify(doc.toString())}`;
        expect(fences, label).toEqual(findFences(doc));
        expect(plain(tables), label).toEqual(plain(findTables(doc, findFences(doc))));
        state = tr.state;
      }
    }
    expect(incremental).toBeGreaterThan(1000);
  });

  it('edits the right table after text above it has moved it, and marks matching cells', () => {
    const table = '| h | q |\n| --- | --- |\n| a | 1 |';
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: `top\n\n${table}\n\nmid\n\n${table}`,
        extensions: [
          history(),
          createEditorSearchExtension(() => ({ matchCount: () => '' }) as unknown as EditorSearchLabels),
          createLiveFormatExtension(() => ({}) as never),
        ],
      }),
    });
    view.dispatch({ changes: { from: 0, insert: 'one\ntwo\nthree\n' } });
    const cells = () => [...view.dom.querySelectorAll<HTMLInputElement>('[data-testid="editor-live-table-cell-0-0"]')];
    expect(cells()).toHaveLength(2);
    cells()[1]!.value = 'changed';
    cells()[1]!.dispatchEvent(new InputEvent('input', { bubbles: true }));
    expect(view.state.doc.toString()).toBe(
      `one\ntwo\nthree\ntop\n\n${table}\n\nmid\n\n${table.replace('| a |', '| changed |')}`,
    );

    openSearchPanel(view);
    const marked = () => cells().map((cell) => cell.classList.contains('ov-cm-fmt-table-input-match'));
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: 'CHANGED' })) });
    expect(marked()).toEqual([false, true]);
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: 'a', wholeWord: true })) });
    expect(marked()).toEqual([true, false]);
    view.destroy();
  });
});
