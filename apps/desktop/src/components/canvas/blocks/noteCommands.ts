/** What the toolbar, the shortcuts and the typing rules of a note do to its document. */

import { baseKeymap, chainCommands, toggleMark } from 'prosemirror-commands';
import { closeHistory } from 'prosemirror-history';
import type { MarkType, Node as PMNode, NodeType, ResolvedPos } from 'prosemirror-model';
import { Fragment, Slice } from 'prosemirror-model';
import { liftListItem, sinkListItem, splitListItem } from 'prosemirror-schema-list';
import {
  EditorState, NodeSelection, Selection, TextSelection,
  type Command, type Transaction,
} from 'prosemirror-state';
import { canJoin, findWrapping } from 'prosemirror-transform';
import type { TextAlignKind } from '../blockSchemas';
import type { DocNode, NoteDoc } from '../noteDoc';
import { noteSchema } from './noteSchema';

const { nodes, marks } = noteSchema;

export type LineKind = 'paragraph' | 'h1' | 'h2' | 'h3' | 'quote' | 'todo' | 'bulletList' | 'orderedList';

interface Line {
  /** Position before the line. */
  pos: number;
  node: PMNode;
}

const isList = (node: PMNode | null | undefined) => node?.type === nodes.bulletList || node?.type === nodes.orderedList;

/** The lines of text a selection touches. One it only reaches the very start of is not meant. */
export function selectedLines({ doc, selection }: Pick<EditorState, 'doc' | 'selection'>): Line[] {
  const lines: Line[] = [];
  const { from, to, empty } = selection;
  doc.nodesBetween(from, Math.max(from, to), (node, pos) => {
    if (!node.isTextblock) return true;
    if (empty || pos + 1 < to || (pos + 1 === from && from === to)) lines.push({ pos, node });
    return false;
  });
  return lines;
}

function listItemOf($pos: ResolvedPos): number {
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    if ($pos.node(depth).type === nodes.listItem) return depth;
  }
  return 0;
}

/** Runs a command as if the caret were at a position, as part of a larger change. */
function runAt(tr: Transaction, pos: number, command: Command): boolean {
  const state = EditorState.create({ doc: tr.doc, selection: TextSelection.near(tr.doc.resolve(pos)) });
  return command(state, (step) => step.steps.forEach((s) => tr.step(s)));
}

/** Takes one line out of every list around it. Its neighbours stay in theirs. */
function takeOutOfLists(tr: Transaction, linePos: number): number {
  const before = tr.mapping.maps.length;
  const place = () => tr.mapping.slice(before).map(linePos + 1);
  while (listItemOf(tr.doc.resolve(place())) > 0) {
    if (!runAt(tr, place(), liftListItem(nodes.listItem))) break;
  }
  return tr.doc.resolve(place()).before();
}

/** Lists of one kind that have become neighbours are one list. */
function joinLists(tr: Transaction, around: number): void {
  const $pos = tr.doc.resolve(Math.min(around, tr.doc.content.size));
  const starts = new Set<number>();
  for (let depth = $pos.depth; depth >= 0; depth -= 1) {
    if (isList($pos.node(depth))) {
      starts.add($pos.before(depth));
      starts.add($pos.after(depth));
    }
  }
  starts.add($pos.pos);
  for (const start of [...starts].sort((a, b) => b - a)) {
    const { nodeBefore, nodeAfter } = tr.doc.resolve(start);
    if (isList(nodeBefore) && nodeBefore!.type === nodeAfter?.type && canJoin(tr.doc, start)) tr.join(start);
  }
}

/** Turns one line into a list item, or gives its list item another kind of marker. */
function putInList(tr: Transaction, linePos: number, type: NodeType): void {
  const $line = tr.doc.resolve(linePos + 1);
  const itemDepth = listItemOf($line);
  if (itemDepth > 0) {
    const listDepth = itemDepth - 1;
    if ($line.node(listDepth).type === type) return;
    // Cut the list before and after the item, so that only this item changes.
    const after = $line.after(itemDepth);
    if ($line.indexAfter(listDepth) < $line.node(listDepth).childCount) tr.split(after);
    let listPos = $line.before(listDepth);
    if ($line.index(listDepth) > 0) {
      // The new list opens right behind the end of the old one.
      listPos = $line.before(itemDepth) + 1;
      tr.split($line.before(itemDepth));
    }
    tr.setNodeMarkup(listPos, type);
    joinLists(tr, listPos + 1);
    return;
  }
  const { align } = $line.parent.attrs as { align?: string | null };
  if ($line.parent.type !== nodes.paragraph) {
    tr.setBlockType(linePos, $line.after(), nodes.paragraph!, { align: align ?? null });
  }
  const range = tr.doc.resolve(linePos + 1).blockRange();
  const wrapping = range && findWrapping(range, type);
  if (!wrapping) return;
  tr.wrap(range, wrapping);
  joinLists(tr, linePos + 1);
}

function hasKind(doc: PMNode, { pos, node }: Line, kind: LineKind): boolean {
  if (kind === 'bulletList' || kind === 'orderedList') {
    const $line = doc.resolve(pos + 1);
    const depth = listItemOf($line);
    return depth > 0 && $line.node(depth - 1).type.name === kind;
  }
  if (kind[0] === 'h') return node.type === nodes.heading && node.attrs.level === Number(kind[1]);
  return node.type.name === kind && listItemOf(doc.resolve(pos + 1)) === 0;
}

function convertLine(tr: Transaction, linePos: number, kind: LineKind): void {
  if (kind === 'bulletList' || kind === 'orderedList') {
    putInList(tr, linePos, nodes[kind]!);
    return;
  }
  const pos = takeOutOfLists(tr, linePos);
  const line = tr.doc.nodeAt(pos)!;
  const align = (line.attrs.align as string | null | undefined) ?? null;
  const type = kind[0] === 'h' ? nodes.heading! : nodes[kind]!;
  tr.setBlockType(pos, pos + line.nodeSize, type, kind[0] === 'h' ? { align, level: Number(kind[1]) } : { align });
}

/** A step of its own for undo. */
export const ownStep = (state: EditorState): Transaction => closeHistory(state.tr).setMeta('noteCommand', true);

/** Gives the selected lines a kind. If all of them have it already, it is taken away. */
export function setLineKind(kind: LineKind, toggle = true): Command {
  return (state, dispatch) => {
    const lines = selectedLines(state);
    if (lines.length === 0) return false;
    const off = toggle && lines.every((line) => hasKind(state.doc, line, kind));
    if (!dispatch) return true;
    const tr = ownStep(state);
    const start = tr.mapping.maps.length;
    // From the end, so that a list falls apart behind the lines still to come.
    for (const line of [...lines].reverse()) {
      if (!off && hasKind(state.doc, line, kind)) continue;
      convertLine(tr, tr.mapping.slice(start).map(line.pos), off ? 'paragraph' : kind);
    }
    dispatch(tr.scrollIntoView());
    return true;
  };
}

/** Turns the selected lines into code and back. Pictures and dividers between them stay. */
export const toggleCodeBlock: Command = (state, dispatch) => {
  const lines = selectedLines(state);
  if (lines.length === 0) return false;
  const tr = ownStep(state);
  if (lines.every(({ node }) => node.type === nodes.codeBlock)) {
    for (const { pos, node } of [...lines].reverse()) {
      const paragraphs = node.textContent.split('\n').map((text) =>
        nodes.paragraph!.create(null, text ? noteSchema.text(text) : null));
      tr.replaceWith(pos, pos + node.nodeSize, paragraphs);
    }
    const last = lines.at(-1)!;
    const end = tr.mapping.map(last.pos + last.node.nodeSize);
    dispatch?.(tr.setSelection(Selection.near(tr.doc.resolve(end), -1)).scrollIntoView());
    return true;
  }
  const spots = lines.map(({ pos }) => pos);
  const start = tr.mapping.maps.length;
  for (const pos of [...spots].reverse()) takeOutOfLists(tr, tr.mapping.slice(start).map(pos));
  const mapped = new Set(spots.map((pos) => tr.doc.resolve(tr.mapping.slice(start).map(pos + 1)).before(1)));
  const runs: { from: number; to: number; text: string[] }[] = [];
  tr.doc.forEach((node, pos) => {
    if (!mapped.has(pos)) return;
    const text = node.textBetween(0, node.content.size, undefined, '\n');
    const run = runs.at(-1);
    if (run?.to === pos) {
      run.to = pos + node.nodeSize;
      run.text.push(text);
    } else runs.push({ from: pos, to: pos + node.nodeSize, text: [text] });
  });
  let caret = 0;
  for (const [i, run] of [...runs].reverse().entries()) {
    const text = run.text.join('\n');
    const mark = tr.mapping.maps.length;
    tr.replaceWith(run.from, run.to, nodes.codeBlock!.create(null, text ? noteSchema.text(text) : null));
    caret = i === 0 ? run.from + 1 + text.length : tr.mapping.slice(mark).map(caret);
  }
  dispatch?.(tr.setSelection(TextSelection.create(tr.doc, caret)).scrollIntoView());
  return true;
};

/** Puts a divider below the line, or in its place if it is empty, and goes on writing under it. */
export const insertDivider: Command = (state, dispatch) => {
  const tr = ownStep(state);
  let { $head } = state.selection;
  if (listItemOf($head) > 0 && $head.parent.content.size === 0) {
    takeOutOfLists(tr, $head.before());
    $head = tr.doc.resolve(tr.mapping.map($head.pos));
  }
  const top = $head.depth > 0 ? $head.node(1) : null;
  const from = $head.depth > 0 ? $head.before(1) : $head.pos;
  const replaces = top?.isTextblock && top.content.size === 0;
  const to = top ? from + top.nodeSize : from;
  const at = replaces ? from : to;
  tr.replaceWith(at, to, [nodes.divider!.create(), nodes.paragraph!.create()]);
  dispatch?.(tr.setSelection(TextSelection.create(tr.doc, at + 2)).scrollIntoView());
  return true;
};

export const toggleFormat = (name: 'bold' | 'italic' | 'underline' | 'strike'): Command => (state, dispatch) =>
  toggleMark(marks[name]!, null, { removeWhenPresent: false })(state, dispatch && ((tr) => dispatch(closeHistory(tr).setMeta('noteCommand', true))));

/** Inline code within a line, a code block for several. */
export const toggleCode: Command = (state, dispatch, view) => {
  if (state.selection.$from.parent.type === nodes.codeBlock) return false;
  if (!state.selection.empty && selectedLines(state).length > 1) return toggleCodeBlock(state, dispatch, view);
  return toggleMark(marks.code!, null, { removeWhenPresent: false })(state, dispatch && ((tr) =>
    dispatch(closeHistory(tr).setMeta('noteCommand', true))));
};

/** The run of text around a position that has one and the same mark. */
export function markRange($pos: ResolvedPos, type: MarkType): { from: number; to: number } | null {
  const { parent } = $pos;
  const after = parent.childAfter($pos.parentOffset);
  const before = parent.childBefore($pos.parentOffset);
  const hit = [before, after].find(({ node }) => node && type.isInSet(node.marks));
  if (!hit?.node) return null;
  const mark = type.isInSet(hit.node.marks)!;
  let from = hit.index;
  let to = hit.index + 1;
  while (from > 0 && mark.isInSet(parent.child(from - 1).marks)) from -= 1;
  while (to < parent.childCount && mark.isInSet(parent.child(to).marks)) to += 1;
  const start = $pos.start();
  let offset = 0;
  let begin = 0;
  parent.forEach((node, at, i) => {
    if (i === from) begin = at;
    if (i === to - 1) offset = at + node.nodeSize;
  });
  return { from: start + begin, to: start + offset };
}

/** With a bare caret the format applies to what already has it around the caret, else to the line. */
function markTarget({ selection }: EditorState, type: MarkType): { from: number; to: number } {
  if (!selection.empty) return { from: selection.from, to: selection.to };
  const { $from } = selection;
  return markRange($from, type) ?? { from: $from.start(), to: $from.end() };
}

export const toggleHighlight: Command = (state, dispatch) => {
  const { from, to } = markTarget(state, marks.highlight!);
  if (from === to) return toggleMark(marks.highlight!)(state, dispatch);
  let all = true;
  state.doc.nodesBetween(from, to, (node, _pos, parent) => {
    if (node.isText && parent!.type.allowsMarkType(marks.highlight!) && !marks.highlight!.isInSet(node.marks)) all = false;
  });
  const tr = ownStep(state);
  dispatch?.(all ? tr.removeMark(from, to, marks.highlight!) : tr.addMark(from, to, marks.highlight!.create()));
  return true;
};

export function setColor(state: EditorState, value: string): Transaction | null {
  const type = marks.color!;
  const { from, to } = markTarget(state, type);
  const tr = state.tr.setMeta('noteCommand', true);
  if (from === to) {
    if (!state.selection.$from.parent.inlineContent) return null;
    return value === 'default' ? tr.removeStoredMark(type) : tr.addStoredMark(type.create({ value }));
  }
  return value === 'default' ? tr.removeMark(from, to, type) : tr.addMark(from, to, type.create({ value }));
}

export const setAlign = (align: TextAlignKind): Command => (state, dispatch) => {
  // Plain left needs no attribute unless the block as a whole is set to something else.
  const value = align === 'left' && state.doc.attrs.textAlign === 'left' ? null : align;
  const targets = selectedLines(state).filter(({ node }) => 'align' in node.attrs);
  state.doc.nodesBetween(state.selection.from, state.selection.to, (node, pos) => {
    if (node.type === nodes.image) targets.push({ pos, node });
  });
  if (targets.length === 0) return false;
  const tr = ownStep(state);
  for (const { pos } of targets) tr.setNodeAttribute(pos, 'align', value);
  dispatch?.(tr);
  return true;
};

const splitLine = (state: EditorState, type: NodeType, attrs: Record<string, unknown>, lead = ''): Transaction => {
  const stored = state.storedMarks ?? (state.selection.$to.parentOffset ? state.selection.$from.marks() : null);
  const tr = ownStep(state).deleteSelection();
  tr.split(tr.selection.from, 1, [{ type, attrs }]);
  if (lead) tr.insertText(lead);
  if (stored) tr.ensureMarks(stored);
  return tr.scrollIntoView();
};

/** Enter: goes on with a list, a check box or an indent. On an empty one it ends it. */
const enter: Command = (state, dispatch, view) => {
  const { selection } = state;
  const { $from, $to } = selection;
  if (!(selection instanceof TextSelection) || !$from.sameParent($to)) return false;
  const line = $from.parent;
  const text = line.textBetween(0, line.content.size, undefined, '\n');
  const before = line.textBetween(0, $from.parentOffset, undefined, '\n');
  const align = (line.attrs.align as string | null | undefined) ?? null;

  if (line.type === nodes.codeBlock) {
    const tr = ownStep(state).deleteSelection();
    const rest = line.textBetween($to.parentOffset, line.content.size);
    if (!rest && /\n[\t ]*$/.test(before)) {
      // The second Enter at the end leaves the code.
      const blank = /\n[\t ]*$/.exec(before)![0].length;
      tr.delete($from.pos - blank, $from.pos);
      const after = tr.selection.$from.after();
      tr.insert(after, nodes.paragraph!.create()).setSelection(TextSelection.create(tr.doc, after + 1));
    } else {
      const indent = /^[\t ]*/.exec(before.slice(before.lastIndexOf('\n') + 1))![0];
      tr.insertText(`\n${indent}`);
    }
    dispatch?.(tr.scrollIntoView());
    return true;
  }
  if (listItemOf($from) > 0) {
    const command = text.trim() ? splitListItem(nodes.listItem!) : liftListItem(nodes.listItem!);
    return command(state, dispatch && ((tr) => dispatch(closeHistory(tr).setMeta('noteCommand', true))), view);
  }
  if ((line.type === nodes.todo || line.type === nodes.quote) && !text.trim()) {
    return setLineKind('paragraph', false)(state, dispatch, view);
  }
  if (line.type === nodes.heading) {
    const tr = before === '' && text !== ''
      ? ownStep(state).insert($from.before(), nodes.paragraph!.create()).scrollIntoView()
      : splitLine(state, nodes.paragraph!, { align });
    dispatch?.(tr);
    return true;
  }
  if (line.type === nodes.todo) {
    dispatch?.(splitLine(state, nodes.todo!, { align, checked: false }));
    return true;
  }
  if (text && !text.trim()) {
    dispatch?.(ownStep(state).delete($from.start(), $from.end()));
    return true;
  }
  const indent = before.trim() ? /^[\t ]*/.exec(before)![0] : '';
  dispatch?.(splitLine(state, line.type, line.attrs, indent));
  return true;
};

/** Backspace at the start of a line first takes away what the line is. */
const backspace: Command = (state, dispatch, view) => {
  const { $cursor } = state.selection as TextSelection;
  if (!$cursor) return false;
  const line = $cursor.parent;
  if (line.type === nodes.codeBlock) {
    if (line.textContent.trim()) return false;
    const pos = $cursor.before();
    const tr = ownStep(state).replaceWith(pos, pos + line.nodeSize, nodes.paragraph!.create());
    dispatch?.(tr.setSelection(TextSelection.create(tr.doc, pos + 1)));
    return true;
  }
  if ($cursor.parentOffset > 0) return false;
  if (listItemOf($cursor) > 0) {
    return liftListItem(nodes.listItem!)(state, dispatch && ((tr) => dispatch(closeHistory(tr).setMeta('noteCommand', true))), view);
  }
  return line.type === nodes.paragraph ? false : setLineKind('paragraph', false)(state, dispatch, view);
};

/** Delete at the end of a list item takes in the text of the next line, whatever its level. */
const deleteForward: Command = (state, dispatch) => {
  const { $cursor } = state.selection as TextSelection;
  if (!$cursor || $cursor.parentOffset < $cursor.parent.content.size || listItemOf($cursor) === 0) return false;
  let next = -1;
  state.doc.nodesBetween($cursor.after(), state.doc.content.size, (node, pos) => {
    if (next < 0 && pos >= $cursor.after() && node.isTextblock) next = pos + 1;
    return next < 0;
  });
  if (next < 0 || listItemOf(state.doc.resolve(next)) === 0) return false;
  dispatch?.(ownStep(state).delete($cursor.pos, next).scrollIntoView());
  return true;
};

const indent = (outdent: boolean): Command => (state, dispatch, view) => {
  const { $from, $to } = state.selection;
  if (listItemOf($from) > 0 || listItemOf($to) > 0) {
    // The first item of a list has nothing to go under. The key is still used up.
    (outdent ? liftListItem : sinkListItem)(nodes.listItem!)(state, dispatch && ((tr) =>
      dispatch(closeHistory(tr).setMeta('noteCommand', true))), view);
    return true;
  }
  if (!outdent) {
    if (!$from.parent.inlineContent) return true;
    dispatch?.(ownStep(state).insertText('\t').scrollIntoView());
    return true;
  }
  const lead = /^(?:\t| {1,4})/.exec($from.parent.textContent)?.[0].length ?? 0;
  if (lead > 0) dispatch?.(ownStep(state).delete($from.start(), $from.start() + lead));
  return true;
};

const lineBreak: Command = (state, dispatch) => {
  const { $from } = state.selection;
  if (!$from.parent.inlineContent) return false;
  const tr = closeHistory(state.tr);
  dispatch?.(($from.parent.type === nodes.codeBlock
    ? tr.insertText('\n')
    : tr.replaceSelectionWith(nodes.hardBreak!.create()).ensureMarks($from.marks())).scrollIntoView());
  return true;
};

/** Everything, but as text where possible: typing then replaces it like any other selection. */
const selectAll: Command = (state, dispatch) => {
  const from = Selection.atStart(state.doc);
  const to = Selection.atEnd(state.doc);
  if (!(from instanceof TextSelection) || !(to instanceof TextSelection)) return baseKeymap['Mod-a']!(state, dispatch);
  dispatch?.(state.tr.setSelection(TextSelection.create(state.doc, from.from, to.to)));
  return true;
};

/** Leaves inline code at the end of a line, where there is no text without it to go to. */
const leaveCode: Command = (state, dispatch) => {
  const { $cursor } = state.selection as TextSelection;
  if (!$cursor || $cursor.parentOffset < $cursor.parent.content.size) return false;
  const inside = marks.code!.isInSet(state.storedMarks ?? $cursor.marks());
  if (!inside) return false;
  dispatch?.(state.tr.removeStoredMark(marks.code!));
  return true;
};

export const noteKeys: Record<string, Command> = {
  ...baseKeymap,
  Enter: chainCommands(enter, baseKeymap.Enter!),
  'Shift-Enter': lineBreak,
  Backspace: chainCommands(backspace, baseKeymap.Backspace!),
  Delete: chainCommands(deleteForward, baseKeymap.Delete!),
  Tab: indent(false),
  'Shift-Tab': indent(true),
  ArrowRight: leaveCode,
  'Mod-a': selectAll,
};

/** Kinds a line takes when only this has been typed in it. */
const TRIGGERS: Record<string, LineKind | 'divider'> = {
  '# ': 'h1', '## ': 'h2', '### ': 'h3', '> ': 'quote', '- ': 'bulletList', '* ': 'bulletList',
  '1. ': 'orderedList', '1、': 'orderedList',
  '[] ': 'todo', '[ ] ': 'todo', '- [ ] ': 'todo', '【】 ': 'todo', '【 】 ': 'todo', '---': 'divider',
};

/** The change for a line that now reads `text`, or null if that is just text. */
export function typedTrigger(state: EditorState, text: string): Transaction | null {
  const { $from } = state.selection;
  const line = $from.parent;
  if (!line.isTextblock || line.type === nodes.codeBlock) return null;
  const kind = Object.hasOwn(TRIGGERS, text) ? TRIGGERS[text]! : null;
  const fence = /^```([\w+#.-]*) $/.exec(text);
  if (!kind && !fence) return null;
  const tr = ownStep(state);
  tr.delete($from.start(), $from.end());
  const pos = $from.before();
  if (fence) {
    const at = takeOutOfLists(tr, pos);
    tr.setNodeMarkup(at, nodes.codeBlock, { language: fence[1] });
  } else if (kind === 'divider') {
    const at = takeOutOfLists(tr, pos);
    tr.replaceWith(at, at + 2, [nodes.divider!.create(), nodes.paragraph!.create()]);
    tr.setSelection(TextSelection.create(tr.doc, at + 2));
  } else convertLine(tr, pos, kind as LineKind);
  return tr.scrollIntoView();
}

const toNodes = (content: DocNode[]) => Fragment.fromJSON(noteSchema, content);

/** Pasted lines. The first joins the line at the caret, what followed the caret joins the last. */
export function pasteDoc(tr: Transaction, doc: NoteDoc): Transaction {
  const content = toNodes(doc.content);
  const { $from } = tr.selection;
  if ($from.parent.type === nodes.codeBlock) {
    return tr.insertText(content.textBetween(0, content.size, '\n', '\n'));
  }
  const first = content.firstChild!;
  const last = content.lastChild!;
  const blank = $from.parent.isTextblock && $from.parent.content.size === 0 && tr.selection.empty;
  if (blank && $from.depth === 1 && (first.type !== nodes.paragraph || content.childCount > 1)) {
    // Nothing to join: the pasted blocks take the place of the empty line, as they are.
    const from = $from.before();
    tr.replaceWith(from, from + 2, content);
    return tr.setSelection(Selection.near(tr.doc.resolve(from + content.size), -1));
  }
  const openStart = first.type === nodes.paragraph ? 1 : 0;
  const openEnd = last.isTextblock && last.type !== nodes.codeBlock ? 1 : 0;
  return tr.replaceSelection(new Slice(content, openStart, openEnd));
}

/** Plain lines. Inside a list every line becomes an item of its own. */
export function pasteText(tr: Transaction, text: string): Transaction {
  const { $from } = tr.selection;
  const lines = text.split('\n');
  if (lines.length === 1 || $from.parent.type === nodes.codeBlock) return tr.insertText(text);
  const paragraphs = lines.map((line) => nodes.paragraph!.create(null, line ? noteSchema.text(line) : null));
  const depth = listItemOf($from);
  if (depth > 0) {
    const items = paragraphs.map((line) => nodes.listItem!.create(null, line));
    return tr.replaceSelection(new Slice(Fragment.from(items), 2, 2));
  }
  return tr.replaceSelection(new Slice(Fragment.from(paragraphs), 1, 1));
}

export function insertImage(tr: Transaction, attachmentId: string, at: number): Transaction {
  tr.insert(at, [nodes.image!.create({ attachmentId }), nodes.paragraph!.create()]);
  return tr.setSelection(TextSelection.create(tr.doc, at + 2));
}

/** Drops pictures that belong to another page: only that page may show them. */
export function withoutForeignImages(slice: Slice, known: ReadonlySet<string>): Slice {
  const clean = (fragment: Fragment): Fragment => {
    const kept: PMNode[] = [];
    fragment.forEach((node) => {
      if (node.type === nodes.image && !known.has(node.attrs.attachmentId as string)) return;
      kept.push(node.isText ? node : node.copy(clean(node.content)));
    });
    return Fragment.from(kept);
  };
  let foreign = false;
  slice.content.descendants((node) => {
    if (node.type === nodes.image && !known.has(node.attrs.attachmentId as string)) foreign = true;
  });
  return foreign ? Slice.maxOpen(clean(slice.content)) : slice;
}

export interface NoteFormats {
  h1?: boolean;
  h2?: boolean;
  h3?: boolean;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  highlight?: boolean;
  todo?: boolean;
  ul?: boolean;
  ol?: boolean;
  code?: boolean;
  codeBlock?: boolean;
  quote?: boolean;
  textColor?: string;
  textAlign?: TextAlignKind;
}

/** What the toolbar shows as active: formats that all of the selected text has. */
export function activeFormats(state: EditorState): NoteFormats {
  const { selection, doc } = state;
  const { $from, from, to, empty } = selection;
  const out: NoteFormats = {};
  if (selection instanceof NodeSelection) {
    const align = selection.node.attrs.align as TextAlignKind | null;
    return align ? { textAlign: align } : out;
  }
  const [first] = selectedLines(state);
  const line = first?.node ?? $from.parent;
  if (line.type === nodes.heading) out[`h${line.attrs.level as 1 | 2 | 3}`] = true;
  else if (line.type === nodes.quote) out.quote = true;
  else if (line.type === nodes.todo) out.todo = true;
  else if (line.type === nodes.codeBlock) out.codeBlock = true;
  const $line = first ? doc.resolve(first.pos + 1) : $from;
  const depth = listItemOf($line);
  if (depth > 0) out[$line.node(depth - 1).type === nodes.orderedList ? 'ol' : 'ul'] = true;
  if (line.attrs.align) out.textAlign = line.attrs.align as TextAlignKind;

  let common = empty ? state.storedMarks ?? $from.marks() : null;
  if (!empty) {
    doc.nodesBetween(from, to, (node) => {
      if (node.isText) common = common ? common.filter((mark) => mark.isInSet(node.marks)) : node.marks;
    });
  }
  for (const mark of common ?? []) {
    if (mark.type === marks.color) out.textColor = mark.attrs.value as string;
    else if (mark.type !== marks.link) out[mark.type.name as 'bold'] = true;
  }
  return out;
}
