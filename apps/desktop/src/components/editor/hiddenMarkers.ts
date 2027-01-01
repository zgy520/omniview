import { EditorSelection, findClusterBreak, type EditorState } from '@codemirror/state';
import { Decoration, Direction, type DecorationSet, type EditorView } from '@codemirror/view';

/**
 * Keys next to Markdown markers that the formatted view hides. The caret passes them without an
 * extra key press, and deleting takes the visible character instead of half a marker.
 */

/** Used for every hidden marker, which is how they are told from other decorations. */
export const HIDDEN = Decoration.replace({});

const RE_BLOCK_PREFIX = /^(?:#{1,6}[ \t]+|>[ \t]?)$/;

interface Span {
  from: number;
  to: number;
}

function hiddenAt(set: DecorationSet, pos: number, forward: boolean): Span | null {
  let hit: Span | null = null;
  set.between(pos, pos, (from, to, value) => {
    if (value === HIDDEN && from < to && (forward ? from : to) === pos) hit = { from, to };
  });
  return hit;
}

/** A hidden heading or quote marker, as opposed to one around words. */
function isBlockPrefix(state: EditorState, { from, to }: Span): boolean {
  return RE_BLOCK_PREFIX.test(state.sliceDoc(from, to));
}

function skipHidden(set: DecorationSet, pos: number, forward: boolean): number {
  let at = pos;
  for (let span = hiddenAt(set, at, forward); span; span = hiddenAt(set, at, forward)) {
    at = forward ? span.to : span.from;
  }
  return at;
}

export function moveAcrossHidden(
  view: EditorView,
  set: DecorationSet,
  forward: boolean,
  { byGroup = false, extend = false } = {},
): boolean {
  const { state } = view;
  let skipped = false;
  const ranges = state.selection.ranges.map((range) => {
    const at = skipHidden(set, range.head, forward);
    skipped ||= at !== range.head;
    const start = EditorSelection.cursor(at);
    // At the end of a line this is the way out of bold text, so that plain text can follow.
    const atEnd = forward && at !== range.head && at === state.doc.lineAt(at).to;
    const moved = atEnd ? start : byGroup ? view.moveByGroup(start, forward) : view.moveByChar(start, forward);
    return extend ? EditorSelection.range(range.anchor, moved.head) : moved;
  });
  if (
    !skipped ||
    view.textDirectionAt(state.selection.main.head) !== Direction.LTR ||
    (!extend && state.selection.ranges.some((range) => !range.empty))
  ) {
    return false;
  }
  view.dispatch({
    selection: EditorSelection.create(ranges, state.selection.mainIndex),
    userEvent: 'select',
    scrollIntoView: true,
  });
  return true;
}

export function deleteAcrossHidden(view: EditorView, set: DecorationSet, forward: boolean): boolean {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (ranges.length > 1 || !main.empty || state.readOnly) return false;
  const userEvent = forward ? 'delete.forward' : 'delete.backward';
  const remove = (from: number, to: number) => {
    view.dispatch({ changes: { from, to }, userEvent, scrollIntoView: true });
    return true;
  };

  let at = main.head;
  for (let span = hiddenAt(set, at, forward); span; span = hiddenAt(set, at, forward)) {
    if (!forward && isBlockPrefix(state, span)) return remove(span.from, span.to);
    at = forward ? span.to : span.from;
  }
  const line = state.doc.lineAt(at);

  if (forward && at === line.to) {
    if (at === state.doc.length) return at !== main.head;
    const next = state.doc.lineAt(at + 1);
    const indent = /^[ \t]*/.exec(next.text)![0].length;
    const prefix = line.length > 0 ? hiddenAt(set, next.from + indent, true) : null;
    // The marker of the line that is pulled up would appear in the middle of this one.
    if (prefix && isBlockPrefix(state, prefix)) return remove(at, prefix.to);
    return at !== main.head && remove(at, at + 1);
  }
  if (!forward && at === line.from) {
    return at !== main.head && (at === 0 || remove(at - 1, at));
  }

  const edge = line.from + findClusterBreak(line.text, at - line.from, forward);
  let span: Span = forward ? { from: at, to: edge } : { from: edge, to: at };
  // Nothing visible would be left between the markers, so they go too.
  for (let grown = true; grown; ) {
    grown = false;
    const open = hiddenAt(set, span.from, false);
    const close = hiddenAt(set, span.to, true);
    if (!open || !close) break;
    const { from, to } = span;
    set.between(from, to, (markFrom, markTo, value) => {
      if (markFrom === from && markTo === to && value !== HIDDEN && value.spec.class) grown = true;
    });
    if (grown) span = { from: open.from, to: close.to };
  }
  const wholeSpan = span.to - span.from > Math.abs(edge - at);
  return (at !== main.head || wholeSpan) && remove(span.from, span.to);
}
