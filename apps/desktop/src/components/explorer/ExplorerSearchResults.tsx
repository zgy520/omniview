import {
  useId, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type Ref, type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { ExplorerItem, ExplorerSearchHit } from '../../generated/core';
import { FileTypeBadgeIcon, IconFolderFilled } from '../Icons';
import { directoryDisplayName, relativeLocation } from './directoryUri';
import { formatModified, formatSize } from './formatters';
import { useExplorerSearch, type ExplorerSearchScope } from './useExplorerSearch';
import { visibleRange } from './windowCache';

const PAGE = 200;

export interface ExplorerSearchHandle {
  /** Moves the selection; the first move takes the first hit. */
  step: (delta: number) => void;
  open: () => void;
}

export interface ExplorerSearchResultsProps extends ExplorerSearchScope {
  locale: string;
  rowHeight: number;
  handle: Ref<ExplorerSearchHandle>;
  surfaceRef: RefObject<HTMLDivElement | null>;
  statusTarget: HTMLDivElement | null;
  onPreviewHit: (item: ExplorerItem) => void;
  onOpenHit: (hit: ExplorerSearchHit) => void;
  onHitContextMenu: (item: ExplorerItem, x: number, y: number) => void;
}

/** Search results take the place of the list, so they get its room and its keys (EXP-37). */
export function ExplorerSearchResults({
  locale, rowHeight, handle, surfaceRef, statusTarget, onPreviewHit, onOpenHit, onHitContextMenu, ...scope
}: ExplorerSearchResultsProps) {
  const { t } = useTranslation('common');
  const { hits, progress, stop } = useExplorerSearch(scope);
  const [shown, setShown] = useState(PAGE);
  const listId = useId();
  const [height, setHeight] = useState(560);
  const [row, setRow] = useState(0);
  const total = Math.min(hits.length, shown);
  const { start, end } = visibleRange(row, height, rowHeight, total);
  const [active, setActive] = useState(-1);
  const activeRef = useRef(active);
  activeRef.current = active;

  const select = (index: number) => {
    const hit = hits[index];
    if (!hit) return;
    activeRef.current = index;
    setActive(index);
    if (index >= shown) setShown(Math.ceil((index + 1) / PAGE) * PAGE);
    onPreviewHit(hit.item);
  };
  const step = (delta: number) =>
    select(activeRef.current < 0 ? 0 : Math.max(0, Math.min(hits.length - 1, activeRef.current + delta)));
  const open = () => {
    const hit = hits[Math.max(0, activeRef.current)];
    if (hit) onOpenHit(hit);
  };
  useImperativeHandle(handle, () => ({ step, open }));

  useLayoutEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const measure = () => setHeight(el.clientHeight || 560);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [surfaceRef]);

  // End and PageDown can target a row that has never been mounted.
  useLayoutEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    if (active >= 0) {
      const top = active * rowHeight;
      el.scrollTop = Math.max(0, Math.min(top, Math.max(el.scrollTop, top + rowHeight - height)));
    }
    setRow(Math.floor(el.scrollTop / rowHeight));
  }, [active, rowHeight, height, surfaceRef]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const page = Math.max(1, Math.floor(height / rowHeight) - 1);
    switch (event.key) {
      case 'ArrowDown': step(1); break;
      case 'ArrowUp': step(-1); break;
      case 'PageDown': step(page); break;
      case 'PageUp': step(-page); break;
      case 'Home': select(0); break;
      case 'End': select(hits.length - 1); break;
      case 'Enter': open(); break;
      default: return;
    }
    event.preventDefault();
  };

  const state = progress.cancelled ? 'search_cancelled'
    : !progress.done ? 'search_running'
    : progress.complete ? 'search_complete' : 'search_incomplete';
  const selected = hits[active]?.item;
  const counts = t('explorer.showing', { shown: Math.min(shown, hits.length), total: progress.matched });
  const summary = progress.complete ? counts : `${counts} · ${t(`explorer.${state}`)}`;

  return (
    <div data-testid="explorer-search-results" className="flex min-h-0 min-w-0 flex-1 flex-col text-xs">
      {/* Keep each search's progress and selection local, even in a split window. */}
      {statusTarget && createPortal(
        <>
          <span className="ov-num min-w-0 truncate" title={summary} aria-live="off">{summary}</span>
          <span className="ov-num min-w-0 truncate">
            {t('explorer.selected_count', { count: selected ? 1 : 0 })}
            {selected && ' · '}
            {selected && (selected.size_bytes === null
              ? t('explorer.selected_unknown_size', { count: 1 })
              : t('explorer.selected_known_size', { size: formatSize(selected.size_bytes, locale) }))}
          </span>
        </>,
        statusTarget,
      )}
      <div role="status" className="flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-3 py-1.5 text-[11px] text-[var(--ov-muted)]">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2">
          <span className="min-w-0 truncate font-medium text-[var(--ov-fg)]">
            {t('explorer.search_scope', { dir: directoryDisplayName(scope.uri) })}
          </span>
          <span className="ov-num min-w-0">
            {t('explorer.search_stats', {
              dirs: progress.dirs_scanned, examined: progress.examined,
              matched: progress.matched, skipped: progress.skipped,
            })}
            {' · '}
            {t(`explorer.${state}`)}
          </span>
        </div>
        {!progress.done && (
          <button
            type="button"
            data-testid="explorer-search-stop"
            onClick={stop}
            className="ov-btn-ghost ov-btn-ghost-active h-5 shrink-0 px-2 text-[11px]"
          >
            {t('explorer.search_stop')}
          </button>
        )}
      </div>
      <div className="ov-explorer-header flex min-w-0 shrink-0 items-center gap-2 px-3.5 py-1.5 text-[11px] font-medium text-[var(--ov-muted)]">
        <span className="min-w-0 flex-1 truncate">{t('explorer.name')}</span>
        <span className="min-w-0 basis-2/5 truncate">{t('explorer.search_location')}</span>
        <span className="ov-col-modified shrink-0 truncate">{t('explorer.modified')}</span>
        <span className="ov-col-size shrink-0 truncate text-end">{t('explorer.size')}</span>
      </div>
      <div
        ref={surfaceRef}
        role="listbox"
        tabIndex={0}
        aria-label={t('explorer.search_recursive')}
        aria-activedescendant={active >= start && active < end ? `${listId}-hit-${active}` : undefined}
        onScroll={event => setRow(Math.floor(event.currentTarget.scrollTop / rowHeight))}
        onKeyDown={onKeyDown}
        className="ov-explorer-surface min-h-0 flex-1 overflow-y-auto px-1 [overflow-anchor:none]"
      >
        {state === 'search_complete' && hits.length === 0 && (
          <div className="p-8 text-center text-[var(--ov-muted)]">{t('explorer.no_results')}</div>
        )}
        {start > 0 && <div aria-hidden="true" style={{ height: start * rowHeight }} />}
        {hits.slice(start, end).map((hit, offset) => {
          const index = start + offset;
          const { item } = hit;
          const folder = item.kind === 'directory' || item.kind === 'volume';
          const ext = !folder && item.name.includes('.') ? item.name.split('.').pop()?.toLowerCase() ?? '' : '';
          const location = relativeLocation(scope.uri, hit.dir_uri);
          return (
            <div
              key={`${hit.dir_uri}|${item.name}`}
              id={`${listId}-hit-${index}`}
              role="option"
              aria-posinset={index + 1}
              aria-setsize={hits.length}
              style={{ height: rowHeight }}
              aria-selected={index === active}
              data-focused={index === active || undefined}
              data-testid="explorer-search-hit"
              onClick={() => select(index)}
              onDoubleClick={() => onOpenHit(hit)}
              onContextMenu={(event) => {
                event.preventDefault();
                select(index);
                onHitContextMenu(item, event.clientX, event.clientY);
              }}
              className="ov-explorer-row flex min-w-0 cursor-default items-center gap-2 px-2"
            >
              <span className="flex min-w-0 flex-1 items-center gap-2">
                {folder
                  ? <IconFolderFilled size={14} className="shrink-0 text-[var(--ov-syn-number)]" />
                  : <FileTypeBadgeIcon ext={ext} size={14} />}
                <span className="min-w-0 truncate" title={item.name}>{item.name}</span>
              </span>
              <span className="min-w-0 basis-2/5 truncate text-[11px] text-[var(--ov-muted)]" title={location}>{location}</span>
              <span className="ov-num ov-col-modified shrink-0 truncate text-[11px] text-[var(--ov-muted)]">{formatModified(item.modified_at, locale)}</span>
              <span className="ov-num ov-col-size shrink-0 truncate text-end text-[11px] text-[var(--ov-muted)]">{formatSize(item.size_bytes, locale)}</span>
            </div>
          );
        })}
        {end < total && <div aria-hidden="true" style={{ height: (total - end) * rowHeight }} />}
        {hits.length > shown && (
          <div className="pt-1 text-center">
            <button type="button" onClick={() => setShown((count) => count + PAGE)} className="ov-btn-ghost h-6 px-3 text-[11px]">
              {t('explorer.search_more', { count: hits.length - shown })}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
