import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { TextDocumentInfo } from '../../types/engine';
import {
  MAX_SOURCE_COPY_BYTES, orderCursors, readSourceCopy, sourceCopyBytes, type CopyRange, type SourceCursor,
} from './utils/sourceCopy';
import { readSourceSelection, sourcePoint, textLeaf } from './utils/textSelectionStats';

const SOURCE = '[data-source-content]';
const ROW = '[data-source-byte]';
const EDGE = 6;

export type SourceCopyError = 'failed' | 'too_large';

interface SourceActions {
  selectAll: () => boolean;
  /** Copies the whole selection, including rows that are off screen. False without one. */
  copy: () => boolean;
}

const byteBase = (text: HTMLElement) => Number(text.closest<HTMLElement>(ROW)?.dataset.sourceByte);

function cursor(row: HTMLElement, offset: number): SourceCursor {
  return { line: Number(row.dataset.sourceContent), byte: byteBase(row), offset };
}

/** Hit test in the *currently painted* row, including dragging through its trailing blank space. */
function hit(root: HTMLElement, x: number, y: number): SourceCursor | null {
  const rect = root.getBoundingClientRect();
  const py = Math.min(Math.max(y, rect.top + 1), rect.top + root.clientHeight - 1);
  const px = Math.min(Math.max(x, rect.left + 1), rect.left + root.clientWidth - 1);
  const row = document.elementFromPoint?.(px, py)?.closest(ROW)?.querySelector<HTMLElement>(SOURCE);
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
function paint(root: HTMLElement, range: CopyRange, totalLines: number) {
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
  // The status bar counts the projection, so it must say when that is not everything.
  root.toggleAttribute('data-selection-clipped', !startRow || !endRow ||
    Number(startRow.dataset.sourceContent) > (lo?.line ?? 0) ||
    Number(endRow.dataset.sourceContent) < (hi?.line ?? totalLines - 1));
  const first = startRow && textLeaf({ row: startRow, offset: lo?.byte === byteBase(startRow) ? lo.offset : 0 });
  const last = endRow && textLeaf({ row: endRow, offset: hi?.byte === byteBase(endRow) ? hi.offset : endRow.textContent?.length ?? 0 });
  if (first && last) {
    const [a, b] = backwards ? [last, first] : [first, last];
    if (selection.anchorNode !== a[0] || selection.anchorOffset !== a[1] ||
        selection.focusNode !== b[0] || selection.focusOffset !== b[1]) selection.setBaseAndExtent(...a, ...b);
  } else if (root.contains(selection.anchorNode)) selection.removeAllRanges();
}

/** Selection over virtual source rows. A null `epoch` leaves selecting to the browser. */
export function useSourceSelection(rootRef: RefObject<HTMLDivElement | null>, docId: number,
  info: TextDocumentInfo | null, epoch: string | null, scrollByLines: (n: number) => void) {
  const options = useRef({ info, scrollByLines });
  options.current = { info, scrollByLines };
  const repaint = useRef<(() => void) | null>(null);
  const actions = useRef<SourceActions | null>(null);
  const [error, setError] = useState<SourceCopyError | null>(null);
  useLayoutEffect(() => {
    setError(null);
    const root = rootRef.current;
    if (epoch === null || !root) return;
    let range: CopyRange | null = null;
    let caret: SourceCursor | null = null; // Last plain click: where Shift+click starts.
    let adopting = false; // The browser is selecting a word; take its result on release.
    let pointer: { x: number; y: number } | null = null;
    let edgeTimer: number | undefined;
    let pending: AbortController | undefined;
    const draw = () => { if (range) paint(root, range, options.current.info?.total_lines ?? 0); };
    function refresh() {
      if (!root || !range) return;
      if (pointer && range !== 'all') range.focus = hit(root, pointer.x, pointer.y) ?? range.focus;
      draw();
    }
    function release() {
      pointer = null;
      window.clearInterval(edgeTimer);
      edgeTimer = undefined;
    }
    function clear() {
      release();
      range = null;
      adopting = false;
      root?.removeAttribute('data-selection-clipped');
    }
    const selected = () => range === 'all' || (!!range && orderCursors(range.anchor, range.focus) !== 0);
    const mounted = (at: SourceCursor) => !!root.querySelector(`[data-source-content="${at.line}"]`);
    const down = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const r = root.getBoundingClientRect();
      if (e.clientX >= r.left + root.clientWidth || e.clientY >= r.top + root.clientHeight) return; // scrollbars
      const extend = e.shiftKey ? (range && range !== 'all' ? range.anchor : caret) : null;
      clear();
      if (!(e.target instanceof Element) || e.target.closest('button,input,a,textarea')) return;
      if (e.detail === 2) {
        adopting = true;
        return;
      }
      const at = hit(root, e.clientX, e.clientY);
      if (!at) return;
      e.preventDefault();
      root.focus({ preventScroll: true });
      const row = e.detail > 2 ? e.target.closest(ROW)?.querySelector<HTMLElement>(SOURCE) : null;
      if (row) {
        range = { anchor: cursor(row, 0), focus: cursor(row, row.textContent?.length ?? 0) };
      } else {
        pointer = { x: e.clientX, y: e.clientY };
        range = { anchor: extend ?? at, focus: at };
      }
      draw();
    };
    const track = (e: MouseEvent) => {
      if (adopting && e.type === 'mouseup') {
        adopting = false;
        const native = readSourceSelection(root);
        if (native) {
          const start = cursor(native.start.row, native.start.offset), end = cursor(native.end.row, native.end.offset);
          range = native.backwards ? { anchor: end, focus: start } : { anchor: start, focus: end };
          if (!selected()) range = null;
        }
        return;
      }
      if (!pointer) return;
      pointer = { x: e.clientX, y: e.clientY };
      refresh();
      if (e.type === 'mouseup' || !(e.buttons & 1)) {
        release();
        if (range && range !== 'all' && !selected()) {
          caret = range.anchor;
          range = null;
        }
        return;
      }
      const r = root.getBoundingClientRect();
      const dy = e.clientY < r.top + EDGE ? -1 : e.clientY >= r.top + root.clientHeight - EDGE ? 1 : 0;
      const dx = e.clientX < r.left + EDGE ? -1 : e.clientX >= r.left + root.clientWidth - EDGE ? 1 : 0;
      window.clearInterval(edgeTimer);
      if (dx || dy) edgeTimer = window.setInterval(() => {
        if (dy) options.current.scrollByLines(dy);
        if (dx) {
          root.scrollLeft += dx * 24;
          refresh();
        }
      }, 45);
    };
    const copy = () => {
      const current = options.current.info;
      if (!current || !range || !selected()) return false;
      pending?.abort();
      if (sourceCopyBytes(current, range) > MAX_SOURCE_COPY_BYTES) {
        setError('too_large');
        return true;
      }
      const task = new AbortController();
      pending = task;
      setError(null);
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
        if (!task.signal.aborted) { setError('failed'); task.abort(); }
      });
      // Clipboard API may reject before it consumes the promised item.
      void blob.catch(() => {});
      return true;
    };
    const selectAll = () => {
      clear();
      root.focus({ preventScroll: true });
      range = 'all';
      draw();
      return true;
    };
    const onCopy = (e: Event) => { if (copy()) e.preventDefault(); };
    const extends_ = (e: KeyboardEvent) => e.shiftKey && !e.altKey && /^(Arrow|Home$|End$)/.test(e.key);
    const key = (e: KeyboardEvent) => {
      if (e.target !== root) return;
      if (range && extends_(e)) {
        // The browser can only extend from an end that is on screen.
        if (range === 'all' || !mounted(range.focus)) e.preventDefault();
        return;
      }
      if (e.altKey || e.shiftKey) return;
      if (!(e.ctrlKey || e.metaKey)) {
        if (e.key === 'Escape' && range) { clear(); document.getSelection()?.removeAllRanges(); }
        return;
      }
      if (e.key.toLowerCase() === 'a') {
        e.preventDefault();
        selectAll();
      } else if (e.key.toLowerCase() === 'c') onCopy(e);
    };
    const keyExtended = () => {
      const selection = root.ownerDocument.getSelection();
      if (!range || range === 'all' || pointer || !selection?.focusNode || !mounted(range.focus)) return;
      const point = sourcePoint(root, selection.focusNode, selection.focusOffset);
      if (point) range.focus = cursor(point.row, point.offset);
    };
    const keyup = (e: KeyboardEvent) => { if (e.target === root && extends_(e)) keyExtended(); };
    const focusout = (e: FocusEvent) => {
      // Leaving the window, opening a menu or pressing a button keeps the visible selection.
      if (root.ownerDocument.activeElement === root) return;
      if (e.relatedTarget instanceof Element && e.relatedTarget.closest('button,[role="menu"]')) return;
      clear();
    };
    // Text selected elsewhere owns the clipboard from then on.
    const selectionChanged = () => {
      const node = root.ownerDocument.getSelection()?.anchorNode;
      if (range && node && !root.contains(node)) clear();
    };
    root.addEventListener('mousedown', down);
    root.addEventListener('keydown', key);
    root.addEventListener('keyup', keyup);
    root.addEventListener('copy', onCopy);
    root.addEventListener('focusout', focusout);
    root.ownerDocument.addEventListener('selectionchange', selectionChanged);
    window.addEventListener('mousemove', track);
    window.addEventListener('mouseup', track, true);
    // Users often switch straight to the paste target after Ctrl+C. The clipboard
    // write owns its snapshot; loss of window focus only ends the mouse gesture.
    window.addEventListener('blur', release);
    repaint.current = refresh;
    actions.current = { selectAll, copy };
    return () => {
      pending?.abort();
      clear();
      repaint.current = null;
      actions.current = null;
      root.removeEventListener('mousedown', down);
      root.removeEventListener('keydown', key);
      root.removeEventListener('keyup', keyup);
      root.removeEventListener('copy', onCopy);
      root.removeEventListener('focusout', focusout);
      root.ownerDocument.removeEventListener('selectionchange', selectionChanged);
      window.removeEventListener('mousemove', track);
      window.removeEventListener('mouseup', track, true);
      window.removeEventListener('blur', release);
    };
  }, [docId, epoch, rootRef]);
  // Rows and their tokenized children can both be replaced during a drag.
  useLayoutEffect(() => { repaint.current?.(); });
  const stable = useMemo<SourceActions>(() => ({
    selectAll: () => actions.current?.selectAll() ?? false,
    copy: () => actions.current?.copy() ?? false,
  }), []);
  return { error, actions: stable };
}
