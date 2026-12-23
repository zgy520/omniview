import { createContext, useContext, useLayoutEffect, useRef, type RefObject } from 'react';
import { engineClient } from '../../services/engineClient';
import { focusedView, useAppStore } from '../../store/appStore';
import type { DocBookmarkItem } from '../../types/core';
import type { BookmarkCapability } from '../../viewers/bookmarkCapability';
import { lineBookmark } from './textBookmarkCapability';

/** Rows expose source positions, never display indices. Columns are UTF-16 offsets
 * in the unmodified decoded line; lazy UTF-8 JSON already has byte offsets. */
export interface SourcePoint { line: number; column?: number; byte?: number; recordStart?: number }
// A continuation line may resolve to the start of its containing paragraph or record.
type Prepared = boolean | number;
type Prepare = (point: SourcePoint, current: () => boolean) => Prepared | Promise<Prepared>;
interface Surface {
  current(): SourcePoint | null;
  reveal(point: SourcePoint, current: () => boolean): Promise<boolean>;
  begin(): () => boolean;
  lazy: boolean;
}
export const StructuredBookmarks = createContext<((surface: Surface | null) => void) | null>(null);
export type StructuredSurface = Surface;

function location(row: HTMLElement): SourcePoint | null {
  if (row.dataset.bmByte != null) return {line: -1, byte: Number(row.dataset.bmByte)};
  if (row.dataset.bmLine == null) return null;
  return {line: Number(row.dataset.bmLine), column: row.dataset.bmColumn == null ? undefined : Number(row.dataset.bmColumn),
    recordStart: row.dataset.bmRecord == null ? undefined : Number(row.dataset.bmRecord)};
}

export function useStructuredSurface(enabled: boolean, prepare?: Prepare, options: {
  root?: RefObject<HTMLDivElement | null>; lazy?: boolean; scope?: string; selected?: () => SourcePoint | null;
} = {}) {
  const register = useContext(StructuredBookmarks);
  const local = useRef<HTMLDivElement>(null);
  const root = options.root ?? local;
  const latest = useRef({prepare, options});
  latest.current = {prepare, options};
  useLayoutEffect(() => {
    const el = root.current;
    if (!register || !enabled || !el) return;
    let picked: HTMLElement | null = null;
    let pickedTop = 0;
    let sequence = 0;
    const clear = () => { picked?.removeAttribute('data-bm-active'); picked = null; };
    const pick = (row: HTMLElement) => {
      clear(); picked = row; pickedTop = el.scrollTop;
      if (!row.hasAttribute('data-bm-blocked')) row.dataset.bmActive = 'true';
    };
    const takeOver = () => { sequence++; clear(); };
    const keyDown = (e: KeyboardEvent) => { if (/^(Arrow|Page|Home|End| )/.test(e.key)) takeOver(); };
    const click = (e: Event) => {
      if (!(e.target instanceof Element)) return;
      const row = e.target.closest<HTMLElement>('[data-bm-line],[data-bm-byte],[data-bm-blocked]');
      takeOver();
      if (row && el.contains(row)) pick(row);
    };
    let awaitingSource = false;
    const scroll = () => {
      if (awaitingSource) sequence++;
      if (el.scrollTop !== pickedTop) clear();
    };
    const visible = (row: HTMLElement, bounds: DOMRect) => {
      const rect = row.getBoundingClientRect();
      return !bounds.height || (rect.bottom > bounds.top && rect.top < bounds.bottom);
    };
    el.addEventListener('click', click, true);
    el.addEventListener('scroll', scroll);
    el.addEventListener('wheel', takeOver, { passive: true });
    el.addEventListener('pointerdown', takeOver, true);
    el.addEventListener('keydown', keyDown, true);
    register({
      lazy: !!options.lazy,
      begin() {
        awaitingSource = true;
        const ticket = ++sequence;
        return () => sequence === ticket && el.isConnected;
      },
      current() {
        const bounds = el.getBoundingClientRect();
        if (picked && pickedTop === el.scrollTop) {
          return el.contains(picked) && visible(picked, bounds) ? location(picked) : null;
        }
        const selected = latest.current.options.selected?.();
        if (selected) return selected;
        const rows = el.querySelectorAll<HTMLElement>('[data-bm-line],[data-bm-byte],[data-bm-blocked]');
        let lo = 0, hi = rows.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (rows[mid].getBoundingClientRect().bottom <= bounds.top) lo = mid + 1; else hi = mid;
        }
        const row = rows[lo];
        return row && row.getBoundingClientRect().top < bounds.bottom ? location(row) : null;
      },
      async reveal(point, current) {
        awaitingSource = false;
        const expand = latest.current.prepare;
        const result = expand ? await expand(point, current) : true;
        if (result === false || !current()) return false;
        const line = typeof result === 'number' ? result : point.line;
        const selector = point.byte != null ? `[data-bm-byte="${point.byte}"]` :
          `[data-bm-line="${line}"]` + (point.column == null ? '' : `[data-bm-column="${point.column}"]`);
        // Let the reader commit its expansion/virtual window and synchronize scrollTop
        // before looking for a row, even if the old window happened to contain it.
        for (let n = 0; n < 6; n++) {
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
          if (!current()) return false;
          const row = el.querySelector<HTMLElement>(selector);
          if (row) {
            if (!row.closest('[data-bm-window]')) row.scrollIntoView?.({block:'center', inline:'nearest', behavior:'instant'});
            if (!visible(row, el.getBoundingClientRect())) continue;
            pick(row);
            return true;
          }
        }
        return false;
      },
    });
    return () => {
      takeOver(); register(null);
      el.removeEventListener('click', click, true);
      el.removeEventListener('scroll', scroll);
      el.removeEventListener('wheel', takeOver);
      el.removeEventListener('pointerdown', takeOver, true);
      el.removeEventListener('keydown', keyDown, true);
    };
  }, [enabled, register, root, options.lazy, options.scope]);
  return root;
}

type Anchor = Extract<DocBookmarkItem['anchor'], {kind:'text_byte_range'}>;
const utf8 = new TextEncoder();

// Derive byte columns from the original line, never from normalized whole-document
// newlines or pretty-printed content. Reject lossy/unknown encodings.
function columns(text: string, encoding: string, size: number, first: boolean) {
  if (text.includes('\uFFFD')) return null;
  const enc = encoding.toLowerCase();
  const wide = enc === 'utf-16le' || enc === 'utf-16be';
  if (!wide && enc !== 'utf-8' && !/^[\x00-\x7f]*$/.test(text)) return null;
  const encoded = wide ? null : utf8.encode(text);
  const bom = size - (encoded?.length ?? text.length * 2);
  if (bom !== 0 && !(first && bom === (wide ? 2 : 3))) return null;
  return {
    byte(column: number) { return bom + (wide ? column * 2 : utf8.encode(text.slice(0, column)).length); },
    column(delta: number) {
      const length = delta - bom;
      if (length < 0 || delta >= size) return null;
      if (!encoded) return length % 2 === 0 ? length / 2 : null;
      if ((encoded[length] & 0xc0) === 0x80) return null;
      return new TextDecoder('utf-8', {ignoreBOM:true}).decode(encoded.subarray(0, length)).length;
    },
  };
}

export function structuredCapability(docId: number, surface: Surface, encoding: string, totalLines: number, fileSize: number,
  reached: (line: number) => void, unavailable: () => void): BookmarkCapability {
  async function sourceLine(n: number, full = false, needEnd = true) {
    const [row] = await engineClient.textReadLines(docId, [n], 0, full ? 8192 : 120);
    if (!row || row.line_number !== n || row.clipped_start || (needEnd && row.line_bytes_exact === false)) return null;
    if (full && row.truncated) {
      const complete = await engineClient.textReadFullLine(docId, n, 256 * 1024);
      return complete && !complete.truncated && complete.line_bytes_exact !== false && complete.line_number === n ? complete : null;
    }
    return row;
  }
  // A small, very tall file can use the lazy tree too. The in-memory JSON scanner
  // strips a UTF-8 BOM; the streaming scanner uses original file offsets.
  async function lazyBase() {
    if (fileSize >= 4 * 1024 * 1024) return 0;
    const first = await sourceLine(0, true);
    if (!first) return null;
    return columns(first.text, encoding, first.total_line_bytes, true)?.byte(0) ?? null;
  }
  async function capturePoint(point: SourcePoint | null) {
    if (!point) return null;
    let n = point.line;
    let offset = point.byte;
    if (offset != null) {
      // Lazy JSON supplies original UTF-8 offsets. Locate the physical line in
      // the sparse index without reading the prefix into the frontend.
      if (encoding.toLowerCase() !== 'utf-8') return null;
      const base = await lazyBase();
      if (base == null) return null;
      offset += base;
      let lo = 0, hi = totalLines;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        const row = await sourceLine(mid, false, false);
        if (!row) return null;
        if (row.byte_offset <= offset) lo = mid + 1; else hi = mid;
      }
      n = lo - 1;
    }
    if (!Number.isSafeInteger(n) || n < 0) return null;
    const row = await sourceLine(n, point.column != null, offset == null);
    if (!row || (point.recordStart != null && row.byte_offset !== point.recordStart)) return null;
    if (point.byte == null && point.column == null) return lineBookmark(row);
    if (point.column != null) {
      const bytes = columns(row.text, encoding, row.total_line_bytes, n === 0);
      if (!bytes || point.column < 0 || point.column >= row.text.length) return null;
      offset = row.byte_offset + bytes.byte(point.column);
    }
    if (offset == null || offset < row.byte_offset || offset >= fileSize) return null;
    // A huge minified line can have an unknown end. Its start is still exact,
    // and the last line of a fully indexed file extends to EOF.
    if (offset >= row.byte_offset + row.total_line_bytes &&
      (row.line_bytes_exact !== false || n !== totalLines - 1)) return null;
    return { ...lineBookmark(row), anchor: {kind:'text_byte_range' as const, start_byte:offset, end_byte:offset, line_hint:n} };
  }
  async function resolve(anchor: Anchor): Promise<SourcePoint | null> {
    const line = anchor.line_hint;
    if (line == null) return null;
    if (surface.lazy) {
      const base = await lazyBase();
      return base == null || anchor.start_byte < base ? null : {line, byte:anchor.start_byte - base};
    }
    if (anchor.start_byte !== anchor.end_byte) return {line};
    const row = await sourceLine(line, true);
    if (!row) return null;
    const bytes = columns(row.text, encoding, row.total_line_bytes, line === 0);
    if (!bytes) return null;
    const column = bytes.column(anchor.start_byte - row.byte_offset);
    return column == null ? null : {line,column};
  }
  function begin() {
    const valid = surface.begin();
    const binding = useAppStore.getState().viewBindings[docId];
    return () => {
      if (!valid()) return false;
      if (!binding) return true;
      const state = useAppStore.getState();
      const view = focusedView(state);
      return state.viewBindings[docId]?.viewId === binding.viewId && view?.kind === 'document' && view.docId === docId;
    };
  }
  function reveal(item: DocBookmarkItem) {
    const current = begin();
    if (item.anchor.kind !== 'text_byte_range') return;
    void resolve(item.anchor).then(async point => {
      if (!current()) return;
      const found = point && await surface.reveal(point,current);
      if (!current()) return;
      if (found && point) reached(point.line); else unavailable();
    }).catch(() => { if (current()) unavailable(); });
  }
  return {
    capture: () => capturePoint(surface.current()), reveal,
    step(items, direction) {
      const point = surface.current();
      const sorted = items.flatMap(item => item.anchor.kind === 'text_byte_range' && item.anchor.line_hint != null ?
        [{item,line:item.anchor.line_hint,byte:item.anchor.start_byte}] : []).sort((a,b) => direction * (a.byte-b.byte));
      if (!sorted.length) return undefined;
      if (point && ((point.column != null && sorted.some(b => b.line === point.line)) ||
        (point.byte != null && fileSize < 4 * 1024 * 1024))) {
        // A compact tree may have many bookmarkable nodes on one physical line.
        const current = begin();
        void capturePoint(point).then(pos => {
          if (!current()) return;
          if (pos?.anchor.kind !== 'text_byte_range') return unavailable();
          const byte = pos.anchor.start_byte;
          reveal((sorted.find(b => direction * (b.byte - byte) > 0) ?? sorted[0]).item);
        }).catch(() => { if (current()) unavailable(); });
        return undefined;
      }
      return (sorted.find(b => point && direction * (point.byte != null ? b.byte-point.byte : b.line-point.line) > 0) ?? sorted[0])?.item;
    },
  };
}
