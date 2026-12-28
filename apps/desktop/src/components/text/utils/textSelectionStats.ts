/** Only the marked inline spans contain source text. Gutters, fold badges,
 * context drawers and truncation controls are deliberately outside them. */
interface SourcePoint {
  row: HTMLElement;
  offset: number; // DOM offsets are UTF-16 units, not columns.
}

export interface SourceSelection {
  start: SourcePoint;
  end: SourcePoint;
  backwards: boolean;
}

export interface TextSelectionStats {
  line: number;
  column: number | null;
  lines: number;
  characters: number;
  partial: boolean;
}

export function sourcePoint(root: HTMLElement, node: Node, offset: number): SourcePoint | null {
  const element = node instanceof Element ? node : node.parentElement;
  const row = element?.closest<HTMLElement>('[data-source-content]');
  if (!row || !root.contains(row)) return null;

  // Element offsets count children. Start just before that child or at the
  // end of the last text leaf, then sum preceding token lengths without joining.
  const walker = root.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  walker.currentNode = node;
  let units = offset;
  if (node.nodeType !== Node.TEXT_NODE) {
    units = 0;
    const next = node.childNodes[offset];
    if (next) walker.currentNode = next;
    else if (walker.lastChild()) units = (walker.currentNode as Text).length;
  }
  while (walker.previousNode()) units += (walker.currentNode as Text).length;
  return { row, offset: units };
}

export function readSourceSelection(root: HTMLElement): SourceSelection | null {
  const selection = root.ownerDocument.getSelection();
  if (selection?.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const start = sourcePoint(root, range.startContainer, range.startOffset);
  if (!start) return null;
  const end = range.collapsed ? start : sourcePoint(root, range.endContainer, range.endOffset);
  if (!end) return null;
  const backwards = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset;
  return { start, end, backwards };
}

export function textLeaf({ row, offset }: SourcePoint): [Node, number] | null {
  if (!row.isConnected) return null;
  const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode as Text;
    if (offset <= text.length) return [text, offset];
    offset -= text.length;
  }
  return offset === 0 ? [row, 0] : null;
}

/** Tokenizing word occurrences on mouse-up replaces the native selection's text nodes. */
export function restoreSourceSelection({ start, end, backwards }: SourceSelection) {
  const anchor = textLeaf(backwards ? end : start);
  const focus = textLeaf(backwards ? start : end);
  if (anchor && focus) start.row.ownerDocument.getSelection()?.setBaseAndExtent(...anchor, ...focus);
}

/** Yield at bounded intervals, including inside a single expanded multi-MB line.
 * Never flatten the selection or materialize an array of Unicode characters. */
export function* measureTextSelection(
  root: HTMLElement, selection: SourceSelection, filtered: boolean,
): Generator<void, TextSelectionStats | null> {
  const { start, end, backwards } = selection;
  const focus = backwards ? start : end;
  const rows = start.row === end.row ? [start.row] : root.querySelectorAll<HTMLElement>('[data-source-content]');
  let started = false;
  let partial = root.hasAttribute('data-selection-clipped');
  let characters = 0;
  let lines = 0;
  let column = 1;
  let previous: HTMLElement | undefined;
  let budget = 16384;
  let nodes = 0;
  for (const row of rows) {
    if (row === start.row) started = true;
    if (!started) continue;
    if (previous) {
      const gap = Number(row.dataset.sourceContent) !== Number(previous.dataset.sourceContent) + 1;
      partial ||= !!(previous.dataset.truncated || previous.dataset.gapAfter || row.dataset.clippedStart)
        || (!filtered && gap);
      characters++; // One logical separator between rendered records, independent of CR/LF/CRLF.
    }
    const from = row === start.row ? start.offset : 0;
    const to = row === end.row ? end.offset : Infinity;
    if (to > from) lines++;
    const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let pos = 0;
    let highSurrogate = false;
    while (pos < to && walker.nextNode()) {
      // A highlighted row can have thousands of short tokens rather than one long leaf.
      if (++nodes % 256 === 0) yield;
      const text = (walker.currentNode as Text).data;
      const limit = Math.min(text.length, to - pos);
      for (let i = 0; i < limit; i++, pos++) {
        const unit = text.charCodeAt(i);
        if (!(highSurrogate && unit >= 0xdc00 && unit <= 0xdfff)) {
          if (pos >= from) characters++;
          if (row === focus.row && pos < focus.offset) column++;
        }
        highSurrogate = unit >= 0xd800 && unit <= 0xdbff;
        if (--budget === 0) {
          budget = 16384;
          yield;
        }
      }
    }
    if (row === end.row) {
      if (pos !== end.offset || !root.contains(start.row) || !root.contains(end.row)) return null;
      return {
        line: Number(focus.row.dataset.sourceContent) + 1,
        column: focus.row.dataset.clippedStart ? null : column,
        lines, characters, partial,
      };
    }
    previous = row;
  }
  return null;
}
