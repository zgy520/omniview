import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { TextDocumentInfo } from '../../types/engine';
import { orderCursors, readSourceCopy, type CopyRange, type SourceCursor } from './utils/sourceCopy';
import { sourcePoint, textLeaf } from './utils/textSelectionStats';

const SOURCE = '[data-source-content]';
const ROW = '[data-source-byte]';

const byteBase = (text: HTMLElement) => Number(text.closest<HTMLElement>(ROW)?.dataset.sourceByte);

function cursor(row: HTMLElement, offset: number): SourceCursor {
  return { line: Number(row.dataset.sourceContent), byte: byteBase(row), offset };
}

/** Hit test in the *currently painted* row, including dragging through its trailing blank space. */
function hit(root: HTMLElement, x: number, y: number): SourceCursor | null {
  const rect = root.getBoundingClientRect();
  const py = Math.min(Math.max(y, rect.top + 1), rect.top + root.clientHeight - 1);
  const px = Math.min(Math.max(x, rect.left + 1), rect.left + root.clientWidth - 1);
  const row = document.elementFromPoint(px, py)?.closest(ROW)?.querySelector<HTMLElement>(SOURCE);
  if (!row || !root.contains(row)) {
    const rows = root.querySelectorAll<HTMLElement>(SOURCE);
    const last = rows[rows.length - 1];
    return last && py >= last.getBoundingClientRect().bottom ? cursor(last, last.textContent?.length ?? 0) : null;
  }
  const bounds = row.getBoundingClientRect();
  const range = document.caretRangeFromPoint?.(px, py);
  const point = range && sourcePoint(root, range.startContainer, range.startOffset);
  if (point?.row === row) return cursor(row, point.offset);
  return cursor(row, px <= bounds.left ? 0 : row.textContent?.length ?? 0);
}

/** Only the projection is a DOM selection. The anchor and focus survive removal of either row. */
function paint(root: HTMLElement, range: CopyRange) {
  const selection = root.ownerDocument.getSelection();
  if (!selection) return;
  const backwards = range !== 'all' && orderCursors(range.anchor, range.focus) > 0;
  const lo = range === 'all' ? null : backwards ? range.focus : range.anchor;
  const hi = range === 'all' ? null : backwards ? range.anchor : range.focus;
  let startRow: HTMLElement | null = null, endRow: HTMLElement | null = null;
  for (const row of root.querySelectorAll<HTMLElement>(SOURCE)) {
    const base = cursor(row, 0);
    if ((lo && base.line < lo.line) || (hi && base.line > hi.line)) continue;
    if ((lo && lo.line === base.line && lo.byte > base.byte) ||
        (hi && hi.line === base.line && hi.byte < base.byte)) continue;
    startRow ??= row;
    endRow = row;
  }
  const first = startRow && textLeaf({ row: startRow, offset: lo?.byte === byteBase(startRow) ? lo.offset : 0 });
  const last = endRow && textLeaf({ row: endRow, offset: hi?.byte === byteBase(endRow) ? hi.offset : endRow.textContent?.length ?? 0 });
  if (first && last) {
    const [a, b] = backwards ? [last, first] : [first, last];
    if (selection.anchorNode !== a[0] || selection.anchorOffset !== a[1] ||
        selection.focusNode !== b[0] || selection.focusOffset !== b[1]) selection.setBaseAndExtent(...a, ...b);
  } else if (root.contains(selection.anchorNode)) selection.removeAllRanges();
}

export function useMarkdownSourceSelection(rootRef: RefObject<HTMLDivElement | null>, docId: number,
  info: TextDocumentInfo | null, epoch: string | null, scrollByLines: (n: number) => void) {
  const options = useRef({ info, scrollByLines });
  options.current = { info, scrollByLines };
  const repaint = useRef<(() => void) | null>(null);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    setFailed(false);
    const root = rootRef.current;
    if (epoch === null || !root) return;
    let range: CopyRange | null = null;
    let pointer: { x: number; y: number } | null = null;
    let edgeTimer: number | undefined;
    let pending: AbortController | undefined;
    function refresh() {
      if (!root || !range) return;
      if (pointer && range !== 'all') range.focus = hit(root, pointer.x, pointer.y) ?? range.focus;
      paint(root, range);
    }
    function release() {
      pointer = null;
      window.clearInterval(edgeTimer);
      edgeTimer = undefined;
    }
    function clear() {
      release();
      range = null;
    }
    const down = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const r = root.getBoundingClientRect();
      if (e.clientX >= r.left + root.clientWidth || e.clientY >= r.top + root.clientHeight) return; // scrollbars
      clear();
      if (e.detail > 1 || !(e.target instanceof Element) || e.target.closest('button,input,a,textarea')) return;
      const anchor = hit(root, e.clientX, e.clientY);
      if (!anchor) return;
      e.preventDefault();
      root.focus({ preventScroll: true });
      pointer = { x: e.clientX, y: e.clientY };
      range = { anchor, focus: anchor };
      paint(root, range);
    };
    const track = (e: MouseEvent) => {
      if (!pointer) return;
      pointer = { x: e.clientX, y: e.clientY };
      refresh();
      if (e.type === 'mouseup' || !(e.buttons & 1)) {
        release();
        if (range && range !== 'all' && !orderCursors(range.anchor, range.focus)) range = null;
        return;
      }
      const r = root.getBoundingClientRect();
      const step = e.clientY < r.top + 6 ? -1 : e.clientY >= r.top + root.clientHeight - 6 ? 1 : 0;
      window.clearInterval(edgeTimer);
      if (step) edgeTimer = window.setInterval(() => options.current.scrollByLines(step), 45);
    };
    const copy = (event: Event) => {
      const current = options.current.info;
      if (!current || !range || (range !== 'all' && !orderCursors(range.anchor, range.focus))) return;
      event.preventDefault();
      pending?.abort();
      const task = new AbortController();
      pending = task;
      setFailed(false);
      const snapshot = range === 'all' ? range : { ...range };
      const blob = readSourceCopy(docId, current, snapshot, task.signal);
      void (async () => {
        if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
          // Initiate the write during the trusted gesture. The host resolves the bytes later.
          await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
        } else {
          const text = await (await blob).text();
          task.signal.throwIfAborted();
          await navigator.clipboard.writeText(text);
        }
      })().catch(() => {
        if (!task.signal.aborted) { setFailed(true); task.abort(); }
      });
      // Clipboard API may reject before it consumes the promised item.
      void blob.catch(() => {});
    };
    const key = (e: KeyboardEvent) => {
      if (e.target !== root || e.altKey || e.shiftKey) return;
      if (!(e.ctrlKey || e.metaKey)) {
        if (e.key === 'Escape' && range) { clear(); document.getSelection()?.removeAllRanges(); }
        return;
      }
      if (e.key.toLowerCase() === 'a') {
        e.preventDefault();
        clear();
        range = 'all';
        paint(root, range);
      } else if (e.key.toLowerCase() === 'c') copy(e);
    };
    // A double click or keyboard selection remains native; a fresh interaction
    // elsewhere cannot leave a stale logical selection owning the clipboard.
    root.addEventListener('mousedown', down);
    root.addEventListener('keydown', key);
    root.addEventListener('copy', copy);
    root.addEventListener('focusout', clear);
    window.addEventListener('mousemove', track);
    window.addEventListener('mouseup', track, true);
    // Users often switch straight to the paste target after Ctrl+C. The clipboard
    // write owns its snapshot; loss of window focus only ends the mouse gesture.
    window.addEventListener('blur', release);
    repaint.current = refresh;
    return () => {
      pending?.abort();
      clear();
      repaint.current = null;
      root.removeEventListener('mousedown', down);
      root.removeEventListener('keydown', key);
      root.removeEventListener('copy', copy);
      root.removeEventListener('focusout', clear);
      window.removeEventListener('mousemove', track);
      window.removeEventListener('mouseup', track, true);
      window.removeEventListener('blur', release);
    };
  }, [docId, epoch, rootRef]);
  // Rows and their tokenized children can both be replaced during a drag.
  useLayoutEffect(() => { repaint.current?.(); });
  return failed;
}
