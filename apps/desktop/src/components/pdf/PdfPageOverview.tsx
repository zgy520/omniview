import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buildPdfPageAssetUrl, engineClient, nextEngineRequestId } from '../../services/engineClient';
import { notifyBlockedSourceFromResponse } from '../../services/externalChangeRegistry';
import type { PdfContentBox, PdfPageMetric } from '../../types/pdf';
import { DISMISS_PRIORITY, registerDismissible, registerDocumentKeyHandler } from '../../utils/shortcut';
import { IconClose, IconMinus, IconPlus } from '../Icons';
import { transformRectForRotation, type PdfRotation } from './pdfGeometry';

const LIMIT = 16 * 1024 * 1024;
const WIDTHS = [108, 156, 220];
type Tile = { docId: number; page: number; key: string; url: (id: number) => string };

// One queue for the lifetime of the grid. An aborted request occupies its slot until
// the promise settles, even if a new viewport has already finished scrolling.
class Thumbnails {
  private cache = new Map<string, { src: string; size: number }>();
  private bytes = 0;
  private active = new Map<string, { id: number; controller: AbortController }>();
  private queue: Tile[] = [];
  private timer?: number;

  constructor(private repaint: () => void) {}

  peek(key: string) { return this.cache.get(key)?.src; }

  settle(tiles: Tile[]) {
    window.clearTimeout(this.timer);
    this.queue = [];
    const wanted = new Set(tiles.map(t => t.key));
    for (const [key, { id, controller }] of this.active) {
      if (!wanted.has(key) && !controller.signal.aborted) {
        controller.abort();
        void engineClient.requestCancel(id).catch(() => {});
      }
    }
    for (const key of wanted) {
      const hit = this.cache.get(key);
      if (hit) {
        this.cache.delete(key);
        this.cache.set(key, hit);
      }
    }
    if (tiles.length) this.timer = window.setTimeout(() => {
      this.queue = tiles.filter(t => !this.cache.has(t.key) && (!this.active.has(t.key) || this.active.get(t.key)?.controller.signal.aborted));
      this.pump();
    }, 120);
  }

  private pump() {
    while (this.active.size < 6 && this.queue.length) {
      const index = this.queue.findIndex(t => !this.active.has(t.key));
      if (index < 0) return;
      const [tile] = this.queue.splice(index, 1);
      const id = nextEngineRequestId();
      const controller = new AbortController();
      this.active.set(tile.key, { id, controller });
      void this.load(tile, id, controller.signal).finally(() => {
        this.active.delete(tile.key);
        this.pump();
      });
    }
  }

  private async load(tile: Tile, id: number, signal: AbortSignal) {
    try {
      const response = await fetch(tile.url(id), { signal });
      if (!response.ok) {
        if (!signal.aborted) notifyBlockedSourceFromResponse(tile.docId, response);
        return;
      }
      if (signal.aborted) return;
      const blob = await response.blob();
      if (signal.aborted || !blob.size || blob.size > LIMIT) return;
      while (this.cache.size >= 400 || this.bytes + blob.size > LIMIT) {
        const [key, oldest] = this.cache.entries().next().value!;
        URL.revokeObjectURL(oldest.src);
        this.cache.delete(key);
        this.bytes -= oldest.size;
      }
      this.cache.set(tile.key, { src: URL.createObjectURL(blob), size: blob.size });
      this.bytes += blob.size;
      this.repaint();
    } catch {
      // A failed preview leaves its numbered page selectable.
    }
  }

  dispose() {
    this.settle([]);
    for (const entry of this.cache.values()) URL.revokeObjectURL(entry.src);
    this.cache.clear();
    this.bytes = 0;
  }
}

interface Props {
  docId: number;
  pages: PdfPageMetric[];
  current: number;
  rotation: PdfRotation;
  boxes: Record<number, PdfContentBox>;
  onJump: (page: number) => void;
  onClose: () => void;
}

export function PdfPageOverview({ docId, pages, current, rotation, boxes, onJump, onClose }: Props) {
  const { t, i18n } = useTranslation('common');
  const viewport = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(1);
  const [selected, select] = useState(() => Math.min(current, pages.length - 1));
  const [top, setTop] = useState(0);
  const [bounds, measure] = useState({ width: 800, height: 600 });
  const [, repaint] = useReducer(n => n + 1, 0);
  const [thumbs] = useState(() => new Thumbnails(repaint));
  const columns = Math.max(1, Math.floor(bounds.width / WIDTHS[size]));
  const height = Math.ceil(WIDTHS[size] * 1.35) + 32;
  const rows = Math.ceil(pages.length / columns);
  const first = Math.max(0, Math.floor(top / height) - 1) * columns;
  const end = Math.min(pages.length, (Math.ceil((top + bounds.height) / height) + 1) * columns);
  const tiles = useMemo(() => pages.slice(first, end).map(metric => {
    const page = metric.page_index;
    const crop = boxes[page] ? transformRectForRotation(boxes[page], rotation) : null;
    const scale = [0.18, 0.25, 0.35][size];
    const url = (id: number) => buildPdfPageAssetUrl(docId, page, scale, id, { rotation, crop, priority: 'low' });
    return { docId, page, key: url(0), url };
  }), [pages, first, end, boxes, rotation, size, docId]);

  useLayoutEffect(() => {
    const el = viewport.current!;
    const previous = document.activeElement;
    el.focus({ preventScroll: true });
    const resize = () => measure({ width: el.clientWidth || 800, height: el.clientHeight || 600 });
    resize();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      thumbs.dispose();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [thumbs]);

  useLayoutEffect(() => {
    const el = viewport.current!;
    const y = Math.floor(selected / columns) * height;
    if (y < el.scrollTop || y + height > el.scrollTop + bounds.height) {
      el.scrollTop = Math.max(0, y - (bounds.height - height) / 2);
      setTop(el.scrollTop);
    }
  }, [selected, columns, height, bounds.height]);

  useEffect(() => { thumbs.settle(tiles); }, [thumbs, tiles, top]);
  useEffect(() => registerDismissible(DISMISS_PRIORITY.POPOVER, () => { onClose(); return true; }), [onClose]);
  useEffect(() => registerDocumentKeyHandler(docId, (e, ctx) => {
    if (ctx.mod || ctx.isEditable || e.altKey) return false;
    const stride = columns * Math.max(1, Math.floor(bounds.height / height));
    const right = i18n.dir() === 'rtl' ? -1 : 1;
    const moves: Record<string, number> = {
      ArrowLeft: -right, ArrowRight: right, ArrowUp: -columns, ArrowDown: columns,
      PageUp: -stride, PageDown: stride, Home: -pages.length, End: pages.length,
    };
    if (Object.hasOwn(moves, e.key)) {
      e.preventDefault();
      viewport.current?.focus({ preventScroll: true });
      select(p => Math.max(0, Math.min(pages.length - 1, p + moves[e.key])));
    } else if ((e.key === 'Enter' || e.key === ' ') && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      onJump(selected);
    } else if (e.key.toLowerCase() === 'o' && !e.repeat) {
      e.preventDefault();
      onClose();
    } else return false;
    return true;
  }), [bounds.height, columns, height, pages.length, selected, i18n, onClose, onJump]);

  const title = t('pdf_viewer.overview');
  return (
    <section data-testid="pdf-overview" aria-label={title}
      className="absolute inset-0 z-50 flex min-h-0 min-w-0 flex-col bg-[var(--ov-chrome)] text-[var(--ov-fg)]">
      <div className="flex min-w-0 shrink-0 items-center gap-2 border-b border-[var(--ov-border)] px-3 py-2">
        <strong className="min-w-0 flex-1 truncate text-sm">{title}</strong>
        <span className="ov-num text-xs">{t('pdf_viewer.thumbs_total', { total: pages.length })}</span>
        <button className="ov-btn-ghost" aria-label={t('pdf_viewer.zoom_out')} disabled={!size} onClick={() => setSize(size - 1)}><IconMinus /></button>
        <button className="ov-btn-ghost" aria-label={t('pdf_viewer.zoom_in')} disabled={size === 2} onClick={() => setSize(size + 1)}><IconPlus /></button>
        <button className="ov-btn-ghost" aria-label={t('pdf_viewer.search_close')} onClick={onClose}><IconClose /></button>
      </div>
      <div ref={viewport} data-testid="pdf-overview-scroll" tabIndex={0} role="listbox" aria-label={title}
        aria-activedescendant={selected >= first && selected < end ? `ov-page-${selected}` : undefined}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto outline-none" onScroll={e => setTop(e.currentTarget.scrollTop)}>
        <div className="relative" style={{ height: rows * height }}>
          {tiles.map(({ page, key }) => {
            const src = thumbs.peek(key);
            const label = pages[page].label || (page + 1).toLocaleString(i18n.language);
            return <div key={page} className="absolute min-w-0 p-2" style={{
              insetBlockStart: Math.floor(page / columns) * height, height,
              insetInlineStart: `${page % columns * 100 / columns}%`, inlineSize: `${100 / columns}%`,
            }}>
              <button type="button" role="option" id={`ov-page-${page}`} data-testid={`pdf-overview-page-${page}`}
                aria-selected={selected === page} aria-posinset={page + 1} aria-setsize={pages.length} tabIndex={-1}
                className={`flex h-full w-full min-w-0 flex-col items-center gap-1 rounded-md border-2 p-2 hover:bg-[var(--ov-surface)] ${selected === page ? 'border-[var(--ov-accent)] bg-[var(--ov-accent-soft)]' : 'border-transparent'}`}
                onClick={() => onJump(page)}>
                <span className="flex min-h-0 w-full flex-1 justify-center">
                  {src ? <img className="h-full max-w-full object-contain" src={src} decoding="async" alt="" />
                    : <span className="h-full w-3/4 rounded bg-[var(--ov-border-subtle)]" />}
                </span>
                <span className="ov-num w-full truncate text-xs" title={label}>{label}</span>
              </button>
            </div>;
          })}
        </div>
      </div>
    </section>
  );
}
