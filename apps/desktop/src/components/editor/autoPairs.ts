import { EditorSelection, MapMode, StateEffect, StateField, type Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import type { EditorLanguageId } from './languageLoader';

/**
 * Closes brackets and quotes while typing code, types over what it closed itself, and wraps
 * selections. A small stand-in for `@codemirror/autocomplete`, which is not among the dependencies.
 */

const BRACKETS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const RE_WORD = /[\p{L}\p{N}_]/u;
const RE_CLOSE_BEFORE = /^(?:$|[\s)\]}:;,>])/;

/**
 * `'` also marks lifetimes in Rust and is no quote in JSON; backticks only quote in scripts.
 * Files without a grammar range from Java to CSV, so their quotes are left alone.
 */
function quotesOf(language: EditorLanguageId): string {
  if (language === 'plain') return '';
  if (language === 'javascript' || language === 'typescript') return '"\'`';
  return language === 'rust' || language === 'json' ? '"' : '"\'';
}

const addClosers = StateEffect.define<readonly number[]>();

/** Positions of closing characters that were not typed. Forgotten once the caret leaves the line. */
const closers = StateField.define<readonly number[]>({
  create: () => [],
  update(value, tr) {
    let next = value;
    if (next.length > 0 && tr.docChanged) {
      next = next
        .map((pos) => tr.changes.mapPos(pos, 1, MapMode.TrackAfter))
        .filter((pos): pos is number => pos !== null);
    }
    for (const effect of tr.effects) {
      if (effect.is(addClosers)) next = [...next, ...effect.value];
    }
    if (next.length > 0 && (tr.docChanged || tr.selection)) {
      const lines = tr.newSelection.ranges.map((range) => tr.newDoc.lineAt(range.head));
      next = next.filter((pos) => lines.some((line) => pos >= line.from && pos <= line.to));
    }
    return next;
  },
});

function insertPair(view: EditorView, from: number, to: number, text: string, quotes: string): boolean {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (view.composing || state.readOnly || text.length !== 1 || main.from !== from || main.to !== to) {
    return false;
  }
  const at = (pos: number) => state.sliceDoc(pos, pos + 1);
  const known = state.field(closers);
  const isKnown = ({ empty, head }: { empty: boolean; head: number }) =>
    empty && at(head) === text && known.includes(head);
  if (ranges.some(isKnown)) {
    view.dispatch(state.update(
      state.changeByRange((range) =>
        isKnown(range)
          ? { range: EditorSelection.cursor(range.head + 1) }
          : {
              changes: { from: range.from, to: range.to, insert: text },
              range: EditorSelection.cursor(range.from + 1),
            },
      ),
      { userEvent: 'input.type', scrollIntoView: true },
    ));
    return true;
  }

  const isQuote = quotes.includes(text);
  const close = isQuote ? text : BRACKETS[text];
  if (!close) return false;
  const closes = ({ head }: { head: number }) => {
    if (!RE_CLOSE_BEFORE.test(at(head))) return false;
    if (!isQuote) return true;
    const before = state.sliceDoc(state.doc.lineAt(head).from, head);
    const last = before.slice(-1);
    // An odd number of them so far means that this one ends a string.
    return !RE_WORD.test(last) && last !== text && last !== '\\' && before.split(text).length % 2 === 1;
  };
  const paired = ranges.map((range) => !range.empty || closes(range));
  if (!paired.includes(true)) return false;

  let index = 0;
  const spec = state.changeByRange((range) => {
    const pair = paired[index];
    index += 1;
    if (!range.empty) {
      return {
        changes: [{ from: range.from, insert: text }, { from: range.to, insert: close }],
        range: EditorSelection.range(range.anchor + 1, range.head + 1),
      };
    }
    return {
      changes: { from: range.head, insert: pair ? text + close : text },
      range: EditorSelection.cursor(range.head + 1),
    };
  });
  const added = spec.selection.ranges.filter((range, i) => range.empty && paired[i]).map((range) => range.head);
  view.dispatch(state.update(spec, {
    effects: addClosers.of(added),
    userEvent: 'input.type',
    scrollIntoView: true,
  }));
  return true;
}

/** Takes back an empty pair as a whole. */
function deletePair(view: EditorView): boolean {
  const { state } = view;
  const known = state.field(closers);
  const isPair = (pos: number) => {
    const [open, close] = [state.sliceDoc(pos - 1, pos), state.sliceDoc(pos, pos + 1)];
    return known.includes(pos) && (BRACKETS[open] ?? open) === close;
  };
  if (state.readOnly || !state.selection.ranges.every((range) => range.empty && isPair(range.head))) {
    return false;
  }
  view.dispatch(state.update(
    state.changeByRange(({ head }) => ({
      changes: { from: head - 1, to: head + 1 },
      range: EditorSelection.cursor(head - 1),
    })),
    { userEvent: 'delete.backward', scrollIntoView: true },
  ));
  return true;
}

export function autoPairs(language: EditorLanguageId): Extension {
  const quotes = quotesOf(language);
  return [
    closers,
    EditorView.inputHandler.of((view, from, to, text) => insertPair(view, from, to, text, quotes)),
    keymap.of([{ key: 'Backspace', run: deletePair }]),
  ];
}
