import { useEffect, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExplorerItem, ExplorerSnapshotMeta } from '../../generated/core';
import { buildExplorerThumbUrl } from '../../services/assets';
import { FileTypeBadgeIcon, IconFolderFilled } from '../Icons';
import { normalizeResourceUriKey } from './directoryUri';
import { formatSize } from './formatters';

const THUMB_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'ico', 'pdf']);

export const GRID_CARD_WIDTH = 144;

// Both panes share a small admission queue. Only mounted cards can reserve
// a slot; dropping a queued card never starts its protocol request.
const waiting = new Set<() => void>();
let activeThumbs = 0;
function pumpThumbnails() {
  for (const start of waiting) {
    if (activeThumbs >= 4) break;
    waiting.delete(start);
    activeThumbs++;
    start();
  }
}

function GridThumbnail({ src, low, onError }: { src: string; low: boolean; onError: () => void }) {
  // A refresh gives the same picture a new address. Keep the one already loaded and
  // use the latest address only for a picture that is not on screen yet (EXP-35).
  const [shown, setShown] = useState<string | null>(null);
  const latest = useRef(src);
  latest.current = src;
  const release = useRef<() => void>(() => {});
  useEffect(() => {
    let running = false;
    const start = () => { running = true; setShown(latest.current); };
    release.current = () => {
      waiting.delete(start);
      if (!running) return;
      running = false;
      activeThumbs--;
      pumpThumbnails();
    };
    waiting.add(start);
    pumpThumbnails();
    return release.current;
  }, []);
  if (!shown) return null;
  return <img data-testid="explorer-thumb" src={shown} alt="" decoding="async"
    fetchPriority={low ? 'low' : 'auto'} onLoad={() => release.current()}
    onError={() => {
      if (shown !== latest.current) { setShown(latest.current); return; }
      release.current();
      onError();
    }}
    className="max-h-full max-w-full rounded object-contain shadow-sm" />;
}

export interface ExplorerGridViewProps {
  surfaceRef: RefObject<HTMLDivElement | null>;
  viewId: string;
  locale: string;
  meta: ExplorerSnapshotMeta | null;
  viewTotal: number;
  focusIndex: number;
  gridCols: number;
  gridRowHeight: number;
  gridVisibleStart: number;
  gridVisibleEnd: number;
  selectedKeys: ReadonlySet<string>;
  onFocus: () => void;
  itemAt: (index: number) => ExplorerItem | null;
  onScroll: (scrollTop: number) => void;
  onRowClick: (index: number, item: ExplorerItem, e: ReactMouseEvent) => void;
  onItemContextMenu: (index: number, item: ExplorerItem, e: ReactMouseEvent) => void;
  onOpenItem: (item: ExplorerItem) => void;
  canWrite?: boolean;
  cutUris?: ReadonlySet<string>;
  dropTargetUri?: string | null;
  onItemDragStart?: (item: ExplorerItem, e: DragEvent) => void;
  onItemDragEnd?: () => void;
  onFolderDragOver?: (item: ExplorerItem, e: DragEvent) => void;
  onFolderDragLeave?: () => void;
  onFolderDrop?: (item: ExplorerItem, e: DragEvent) => void;
  onSurfaceDragOver?: (e: DragEvent) => void;
  onSurfaceDragLeave?: () => void;
  onSurfaceDrop?: (e: DragEvent) => void;
}

export function ExplorerGridView({
  surfaceRef,
  viewId,
  locale,
  meta,
  viewTotal,
  focusIndex,
  gridCols,
  gridRowHeight,
  gridVisibleStart,
  gridVisibleEnd,
  selectedKeys,
  onFocus,
  itemAt,
  onScroll,
  onRowClick,
  onItemContextMenu,
  onOpenItem,
  canWrite = false,
  cutUris,
  dropTargetUri,
  onItemDragStart,
  onItemDragEnd,
  onFolderDragOver,
  onFolderDragLeave,
  onFolderDrop,
  onSurfaceDragOver,
  onSurfaceDragLeave,
  onSurfaceDrop,
}: ExplorerGridViewProps) {
  const { t } = useTranslation('common');
  const [thumbFailed, setThumbFailed] = useState<ReadonlySet<string>>(() => new Set());

  return (
    <div
      data-testid="explorer-grid"
      ref={surfaceRef}
      role="listbox"
      aria-label={t('explorer.directory')}
      aria-activedescendant={focusIndex >= 0 ? `${viewId}-grid-${focusIndex}` : undefined}
      onFocus={onFocus}
      aria-multiselectable="true"
      tabIndex={0}
      onScroll={(e) => onScroll(e.currentTarget.scrollTop)}
      onDragOver={onSurfaceDragOver}
      onDragLeave={onSurfaceDragLeave}
      onDrop={onSurfaceDrop}
      className="ov-explorer-surface relative min-h-0 flex-1 overflow-auto p-2 text-xs"
    >
      <div
        className="relative min-w-0"
        style={{ height: Math.ceil(viewTotal / gridCols) * gridRowHeight }}
      >
        {Array.from(
          { length: Math.max(0, gridVisibleEnd - gridVisibleStart) },
          (_, offset) => gridVisibleStart + offset,
        ).map((index) => {
          const item = itemAt(index);
          const position = {
            top: Math.floor(index / gridCols) * gridRowHeight,
            insetInlineStart: (index % gridCols) * GRID_CARD_WIDTH,
            width: GRID_CARD_WIDTH - 8,
            height: gridRowHeight - 8,
          };
          if (!item) return (
            <div key={`pending/${index}`} aria-hidden="true" data-testid="explorer-card-placeholder"
              className="pointer-events-none absolute rounded bg-[var(--ov-border-subtle)] opacity-50"
              style={position} />
          );
          const selected = selectedKeys.has(item.name);
          const isDir = item.kind === 'directory' || item.kind === 'volume';
          const ext = item.name.includes('.') ? item.name.split('.').pop()?.toLowerCase() ?? '' : '';
          const thumbable =
            !isDir &&
            !item.attrs.cloud_placeholder &&
            !item.attrs.offline &&
            !item.attrs.unknown && !item.attrs.reparse && !item.is_link &&
            THUMB_EXTS.has(ext);
          const thumbIdx = item.item_index ?? index;
          const thumbKey = `${meta?.uri ?? ''}:${item.name}:${item.size_bytes ?? ''}:${item.modified_at ?? ''}`;
          const showThumb = thumbable && meta && !thumbFailed.has(thumbKey);
          const subLabel = item.attrs.cloud_placeholder
            ? t('explorer.cloud_placeholder')
            : isDir
              ? t('explorer.folder_kind')
              : formatSize(item.size_bytes, locale);

          const itemKey = item.uri ? normalizeResourceUriKey(item.uri) : '';
          const isCut = Boolean(cutUris && itemKey && cutUris.has(itemKey));
          const isDropTarget = Boolean(
            dropTargetUri && itemKey && normalizeResourceUriKey(dropTargetUri) === itemKey,
          );
          const draggable = Boolean(canWrite && item.kind !== 'volume');
          return (
            <div
              key={thumbKey}
              id={`${viewId}-grid-${index}`}
              role="option"
              aria-selected={selected}
              aria-posinset={index + 1}
              aria-setsize={viewTotal}
              data-testid="explorer-grid-item"
              data-focused={index === focusIndex || undefined}
              data-cut={isCut || undefined}
              data-drop-target={isDropTarget || undefined}
              draggable={draggable}
              onDragStart={draggable ? (e) => onItemDragStart?.(item, e) : undefined}
              onDragEnd={draggable ? () => onItemDragEnd?.() : undefined}
              onDragOver={isDir && canWrite ? (e) => onFolderDragOver?.(item, e) : undefined}
              onDragLeave={isDir && canWrite ? () => onFolderDragLeave?.() : undefined}
              onDrop={isDir && canWrite ? (e) => onFolderDrop?.(item, e) : undefined}
              onClick={(e) => onRowClick(index, item, e)}
              onContextMenu={(e) => onItemContextMenu(index, item, e)}
              onDoubleClick={() => onOpenItem(item)}
              className={`ov-explorer-card absolute flex min-w-0 cursor-default flex-col items-center gap-1.5 p-2 ${
                isCut ? 'opacity-45' : ''
              } ${isDropTarget ? 'ring-1 ring-[var(--ov-accent)] bg-[var(--ov-accent-soft)]' : ''}`}
              style={position}
            >
              <div className="ov-explorer-thumb-frame flex h-20 w-full shrink-0 items-center justify-center overflow-hidden p-1.5">
                {showThumb ? (
                  <GridThumbnail
                    key={thumbKey}
                    src={buildExplorerThumbUrl(meta.snapshot_id, thumbIdx)}
                    low={ext === 'pdf'}
                    onError={() => setThumbFailed(previous => {
                      const next = new Set(previous);
                      if (next.size >= 200) next.delete(next.values().next().value!);
                      return next.add(thumbKey);
                    })}
                  />
                ) : (
                  <span
                    data-testid="explorer-thumb-fallback"
                    className="flex flex-col items-center justify-center gap-1 text-[var(--ov-muted)]"
                  >
                    {isDir ? (
                      <IconFolderFilled size={38} className="text-[var(--ov-syn-number)]" />
                    ) : (
                      <>
                        <FileTypeBadgeIcon ext={ext} size={28} />
                        {ext && (
                          <span className="rounded bg-[var(--ov-bg)] px-1.5 py-0.5 font-mono text-[9px] font-medium uppercase text-[var(--ov-muted)]">
                            {ext.slice(0, 6)}
                          </span>
                        )}
                      </>
                    )}
                  </span>
                )}
              </div>
              <span
                className="line-clamp-2 w-full min-w-0 text-center text-[12px] leading-4 font-medium break-all text-[var(--ov-fg)]"
                title={item.name}
              >
                {item.name}
              </span>
              {subLabel && (
                <span className="ov-num w-full min-w-0 truncate text-center text-[10px] text-[var(--ov-muted)]">
                  {subLabel}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
