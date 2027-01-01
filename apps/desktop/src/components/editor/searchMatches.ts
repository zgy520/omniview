import type { EditorState } from '@codemirror/state';
import type { SearchQuery } from '@codemirror/search';

/**
 * Finds the matches of a CodeMirror search query piece by piece. The results are those of
 * `query.getCursor(state)`; the difference is that a caller can stop between two pieces, which
 * that cursor only allows at a match, after having walked the whole document without one.
 */

export interface SearchMatch {
  from: number;
  to: number;
  /** False when it starts or ends inside a character, as `f` does in a ligature. */
  precise: boolean;
  match?: RegExpExecArray;
}

const WINDOW_CHARS = 1 << 16;
const SLICE_MS = 8;

/** Patterns CodeMirror matches across line breaks. They cannot be searched line by line. */
const RE_CROSSES_LINES = /\\[sWDnr]|\n|\r|\[\^/;
// Case or order of these depends on their neighbours, so a whole text may normalize differently
// from its single characters, which is what the cursor compares.
const RE_CONTEXT_DEPENDENT = /[\p{M}Σ]/u;

// The published type leaves out the two fields that replacing depends on.
function cursorOf(query: SearchQuery, state: EditorState, from: number, to: number) {
  const cursor: Iterator<{ from: number; to: number }> = query.getCursor(state, from, to);
  return cursor as Iterator<SearchMatch>;
}

export function unquoteSearch(query: SearchQuery, text: string): string {
  if (query.literal) return text;
  return text.replace(/\\([nrt\\])/g, (_, ch: string) =>
    ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : '\\',
  );
}

/** Yields matches that start in `[from, until)` in order, and `null` wherever it can pause. */
export function* searchMatches(
  state: EditorState,
  query: SearchQuery,
  from = 0,
  until = state.doc.length + 1,
): Generator<SearchMatch | null, void> {
  const { doc } = state;
  if (!query.valid) return;

  if (query.regexp) {
    const whole = RE_CROSSES_LINES.test(query.search);
    for (let pos = from; pos <= doc.length && pos < until; ) {
      const end = whole ? doc.length : doc.lineAt(Math.min(doc.length, pos + WINDOW_CHARS)).to;
      const cursor = cursorOf(query, state, pos, end);
      for (let next = cursor.next(); !next.done; next = cursor.next()) {
        if (next.value.from >= until) return;
        yield next.value;
      }
      yield null;
      pos = end + 1;
    }
    return;
  }

  const normalize = (text: string) => {
    const plain = text.normalize('NFKD');
    return query.caseSensitive ? plain : plain.toLowerCase();
  };
  const needle = normalize(unquoteSearch(query, query.search));
  // A match has at most as many characters as the normalized query has code units.
  const reach = needle.length * 2;
  const last = Math.min(until, doc.length);
  for (let pos = from; pos < last; ) {
    const end = Math.min(last, pos + WINDOW_CHARS);
    const scanTo = Math.min(doc.length, end + reach);
    const text = doc.sliceString(pos, scanTo);
    let resume = end;
    if (RE_CONTEXT_DEPENDENT.test(text) || normalize(text).includes(needle)) {
      const cursor = cursorOf(query, state, pos, scanTo);
      for (let next = cursor.next(); !next.done && next.value.from < end; next = cursor.next()) {
        resume = Math.max(resume, next.value.to);
        yield next.value;
      }
    }
    yield null;
    // Never resume inside a surrogate pair.
    const code = resume < doc.length ? doc.sliceString(resume, resume + 1).charCodeAt(0) : 0;
    pos = code >= 0xdc00 && code < 0xe000 ? resume + 1 : resume;
  }
}

/** Yields the last match that ends at or before `before`, and `null` wherever it can pause. */
export function* searchMatchBefore(
  state: EditorState,
  query: SearchQuery,
  before: number,
): Generator<SearchMatch | null, void> {
  const { doc } = state;
  const whole = query.regexp && RE_CROSSES_LINES.test(query.search);
  for (let end = before + 1; end > 0; ) {
    let start = whole ? 0 : Math.max(0, end - WINDOW_CHARS);
    if (query.regexp) start = doc.lineAt(start).from;
    let found: SearchMatch | null = null;
    for (const match of searchMatches(state, query, start, end)) {
      if (match && match.to <= before) found = match;
    }
    yield found;
    end = start;
  }
}

/**
 * Runs through `matches` without holding up input. The first slice runs at once, so that small
 * documents have their answer before this returns. `visit` ends the run by returning true.
 */
export function scanInSlices(
  matches: Iterator<SearchMatch | null>,
  visit: (match: SearchMatch) => boolean,
  finish: () => void,
  pause?: () => void,
): () => void {
  let timer = 0;
  const step = () => {
    const deadline = performance.now() + SLICE_MS;
    do {
      const next = matches.next();
      if (next.done || (next.value && visit(next.value))) {
        finish();
        return;
      }
    } while (performance.now() < deadline);
    timer = window.setTimeout(step, 0);
    pause?.();
  };
  step();
  return () => window.clearTimeout(timer);
}
