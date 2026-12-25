import { memo, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type DragEvent, type MouseEvent, type RefObject } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { ExplorerItem, ExplorerSnapshotMeta } from '../../generated/core';
import { FileTypeBadgeIcon, IconFolderFilled } from '../Icons';
import { normalizeResourceUriKey } from './directoryUri';
import { ExplorerGridView } from './ExplorerGridView';
import { formatModified, formatSize } from './formatters';
import { EXPLORER_WINDOW_CHUNK, visibleRange, type ExplorerWindowCache } from './windowCache';

interface RowActions {
  onRowClick: (index: number, item: ExplorerItem, event: MouseEvent) => void;
  onItemContextMenu: (index: number, item: ExplorerItem, event: MouseEvent) => void;
  onOpenItem: (item: ExplorerItem) => void;
  onOpenBackground: (item: ExplorerItem) => void;
  canWrite?: boolean;
  onItemDragStart?: (item: ExplorerItem, event: DragEvent) => void;
  onItemDragEnd?: () => void;
  onFolderDragOver?: (item: ExplorerItem, event: DragEvent) => void;
  onFolderDragLeave?: () => void;
  onFolderDrop?: (item: ExplorerItem, event: DragEvent) => void;
}

interface ViewportProps extends RowActions {
  surfaceRef: RefObject<HTMLDivElement | null>;
  mode: 'list' | 'grid';
  viewId: string;
  meta: ExplorerSnapshotMeta | null;
  viewTotal: number;
  focusIndex: number;
  selectedKeys: ReadonlySet<string>;
  locale: string;
  detailed: boolean;
  rowHeight: number;
  columns: number;
  viewportHeight: number;
  cache: ExplorerWindowCache;
  ensureRange: (start: number, end: number, prefetch?: boolean) => void;
  onListFocus: () => void;
  cutUris?: ReadonlySet<string>;
  dropTargetUri?: string | null;
  onSurfaceDragOver?: (event: DragEvent) => void;
  onSurfaceDragLeave?: () => void;
  onSurfaceDrop?: (event: DragEvent) => void;
}

/** The scroll position and arriving windows are local to this subtree. Scrolling
 * a directory should not cause a React commit in its sibling preview or tree. */
export function ExplorerViewport(props: ViewportProps) {
  const { cache, surfaceRef, mode, viewTotal, rowHeight, columns, viewportHeight, ensureRange,
    viewId, focusIndex, selectedKeys, locale, detailed, onListFocus, meta,
    onRowClick, onItemContextMenu, onOpenItem, onOpenBackground,
    canWrite = false, cutUris, dropTargetUri,
    onItemDragStart, onItemDragEnd, onFolderDragOver, onFolderDragLeave, onFolderDrop,
    onSurfaceDragOver, onSurfaceDragLeave, onSurfaceDrop } = props;
  const { t } = useTranslation('common');
  useSyncExternalStore(cache.subscribe, cache.version);
  const grid = mode === 'grid';
  const row = Math.floor(cache.offsets[mode] / rowHeight);
  const { start, end } = visibleRange(row, viewportHeight, rowHeight, viewTotal, columns, grid ? 1 : 12);
  const firstWindow = Math.floor(start / EXPLORER_WINDOW_CHUNK) * EXPLORER_WINDOW_CHUNK;
  const windowEnd = Math.ceil(end / EXPLORER_WINDOW_CHUNK) * EXPLORER_WINDOW_CHUNK;
  const direction = useRef(0);
  const onScroll = (top: number) => {
    direction.current = Math.sign(top - cache.offsets[mode]);
    cache.scroll(mode, top, rowHeight);
  };

  useLayoutEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    el.scrollTop = cache.offsets[mode];
    cache.scroll(mode, el.scrollTop, rowHeight);
  }, [cache, surfaceRef, mode, rowHeight, columns, viewTotal, meta?.snapshot_id, cache.orderVersion]);

  useLayoutEffect(() => {
    cache.protect(firstWindow, windowEnd);
  }, [cache, firstWindow, windowEnd, meta?.snapshot_id]);

  useEffect(() => {
    if (windowEnd > firstWindow) ensureRange(firstWindow, windowEnd);
  }, [firstWindow, windowEnd, ensureRange, meta?.snapshot_id, cache.orderVersion]);

  // A fling supersedes the timer. Only warm the single adjacent block after
  // the visible rows have arrived and the viewport is near its boundary.
  const ready = end > start && cache.itemAt(start) !== null && cache.itemAt(end - 1) !== null;
  useEffect(() => {
    if (!ready || !direction.current) return;
    const forward = direction.current > 0;
    const distance = forward ? windowEnd - end : start - firstWindow;
    const target = forward ? windowEnd : firstWindow - EXPLORER_WINDOW_CHUNK;
    if (distance > EXPLORER_WINDOW_CHUNK / 4 || target < 0 || target >= viewTotal ||
        cache.has(target / EXPLORER_WINDOW_CHUNK)) return;
    const timer = setTimeout(() => ensureRange(target, target + EXPLORER_WINDOW_CHUNK, true), 50);
    return () => clearTimeout(timer);
  }, [cache, ready, start, end, firstWindow, windowEnd, viewTotal, ensureRange, meta?.snapshot_id, cache.orderVersion]);

  const active = focusIndex >= start && focusIndex < end && cache.itemAt(focusIndex) !== null;
  if (grid) {
    return <ExplorerGridView
      surfaceRef={surfaceRef} viewId={viewId} locale={locale} meta={meta}
      viewTotal={viewTotal} focusIndex={active ? focusIndex : -1}
      gridCols={columns} gridRowHeight={rowHeight} gridVisibleStart={start} gridVisibleEnd={end}
      selectedKeys={selectedKeys} itemAt={cache.itemAt} onScroll={onScroll} onFocus={onListFocus}
      onRowClick={onRowClick} onItemContextMenu={onItemContextMenu} onOpenItem={onOpenItem}
      canWrite={canWrite} cutUris={cutUris} dropTargetUri={dropTargetUri}
      onItemDragStart={onItemDragStart} onItemDragEnd={onItemDragEnd}
      onFolderDragOver={onFolderDragOver} onFolderDragLeave={onFolderDragLeave} onFolderDrop={onFolderDrop}
      onSurfaceDragOver={onSurfaceDragOver} onSurfaceDragLeave={onSurfaceDragLeave} onSurfaceDrop={onSurfaceDrop}
    />;
  }

  const rows = [];
  for (let index = start; index < end; index++) {
    const item = cache.itemAt(index);
    if (!item) {
      rows.push(<div key={`pending/${index}`} aria-hidden="true" data-testid="explorer-row-placeholder"
        className="pointer-events-none absolute inset-x-0 flex min-w-0 items-center px-3"
        style={{ top: index * rowHeight, height: rowHeight }}>
        <div className="h-2 w-2/5 rounded bg-[var(--ov-border-subtle)]" />
      </div>);
      continue;
    }
    const itemKey = item.uri ? normalizeResourceUriKey(item.uri) : '';
    const isCut = Boolean(cutUris && itemKey && cutUris.has(itemKey));
    const isDropTarget = Boolean(
      dropTargetUri && itemKey && normalizeResourceUriKey(dropTargetUri) === itemKey,
    );
    rows.push(<ExplorerRow key={item.name} t={t} item={item} index={index} viewId={viewId}
      selected={selectedKeys.has(item.name)} focused={focusIndex === index}
      rowHeight={rowHeight} viewTotal={viewTotal} locale={locale} detailed={detailed}
      onRowClick={onRowClick} onItemContextMenu={onItemContextMenu} onOpenItem={onOpenItem}
      onOpenBackground={onOpenBackground}
      canWrite={canWrite} isCut={isCut} isDropTarget={isDropTarget}
      onItemDragStart={onItemDragStart} onItemDragEnd={onItemDragEnd}
      onFolderDragOver={onFolderDragOver} onFolderDragLeave={onFolderDragLeave} onFolderDrop={onFolderDrop} />);
  }
  return (
    <div ref={surfaceRef} data-testid="explorer-list" role="listbox" aria-label={t('explorer.directory')}
      aria-activedescendant={active ? `${viewId}-row-${focusIndex}` : undefined}
      aria-multiselectable="true" tabIndex={0} onFocus={onListFocus}
      onScroll={event => onScroll(event.currentTarget.scrollTop)}
      onDragOver={onSurfaceDragOver}
      onDragLeave={onSurfaceDragLeave}
      onDrop={onSurfaceDrop}
      className="ov-explorer-surface relative min-h-0 flex-1 overflow-auto py-1 text-xs">
      <div className="relative min-w-0" style={{ height: viewTotal * rowHeight }}>{rows}</div>
    </div>
  );
}

interface RowProps extends RowActions {
  t: TFunction<'common'>;
  item: ExplorerItem;
  index: number;
  viewId: string;
  viewTotal: number;
  rowHeight: number;
  focused: boolean;
  selected: boolean;
  detailed: boolean;
  locale: string;
  isCut?: boolean;
  isDropTarget?: boolean;
}

const ExplorerRow = memo(function ExplorerRow({ t, item, index, viewId, viewTotal, rowHeight,
  focused, selected, detailed, locale, onRowClick, onItemContextMenu, onOpenBackground, onOpenItem,
  canWrite, isCut, isDropTarget,
  onItemDragStart, onItemDragEnd, onFolderDragOver, onFolderDragLeave, onFolderDrop }: RowProps) {
  const folder = item.kind === 'directory' || item.kind === 'volume';
  const ext = !folder && item.name.includes('.') ? item.name.split('.').pop()?.toLowerCase() ?? '' : '';
  const kind = folder ? t('explorer.folder_kind') : ext.slice(0, 6).toUpperCase() || t('explorer.file_kind');
  const draggable = Boolean(canWrite && item.kind !== 'volume');
  return (
    <div id={`${viewId}-row-${index}`} role="option" aria-selected={selected}
      aria-posinset={index + 1} aria-setsize={viewTotal} data-testid="explorer-item" data-focused={focused || undefined}
      data-cut={isCut || undefined}
      data-drop-target={isDropTarget || undefined}
      draggable={draggable}
      onDragStart={draggable ? (e) => onItemDragStart?.(item, e) : undefined}
      onDragEnd={draggable ? () => onItemDragEnd?.() : undefined}
      onDragOver={folder && canWrite ? (e) => onFolderDragOver?.(item, e) : undefined}
      onDragLeave={folder && canWrite ? () => onFolderDragLeave?.() : undefined}
      onDrop={folder && canWrite ? (e) => onFolderDrop?.(item, e) : undefined}
      onClick={e => onRowClick(index, item, e)} onContextMenu={e => onItemContextMenu(index, item, e)}
      onMouseDown={e => {
        if (e.button === 1) {
          e.preventDefault();
          onOpenBackground(item);
        }
      }}
      onDoubleClick={() => onOpenItem(item)}
      className={`ov-explorer-row absolute inset-x-1.5 flex min-w-0 cursor-default items-center gap-2 px-2 ${
        isCut ? 'opacity-45' : item.attrs.hidden ? 'opacity-60' : ''
      } ${isDropTarget ? 'ring-1 ring-[var(--ov-accent)] bg-[var(--ov-accent-soft)]' : ''}`}
      style={{ top: index * rowHeight, height: rowHeight - 2 }}>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {folder ? <IconFolderFilled size={15} className="text-[var(--ov-syn-number)]" /> : <FileTypeBadgeIcon ext={ext} size={15} />}
        <span className="min-w-0 truncate text-[var(--ov-fg)]" title={item.name}>{item.name}</span>
        {(['link', 'cloud_placeholder', 'hidden'] as const).map(key =>
          (key === 'link' ? item.is_link : item.attrs[key]) && (
            <span key={key} className="shrink-0 rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
              {t(`explorer.${key}`)}
            </span>
          ),
        )}
      </span>
      {detailed && <>
        <span className="ov-num ov-col-modified shrink-0 truncate text-[11px] text-[var(--ov-muted)]">{formatModified(item.modified_at, locale)}</span>
        <span className="ov-col-kind shrink-0 truncate text-[11px] text-[var(--ov-muted)]">{kind}</span>
        <span className="ov-num ov-col-size shrink-0 truncate text-end text-[11px] text-[var(--ov-muted)]">{formatSize(item.size_bytes, locale)}</span>
      </>}
    </div>
  );
});
