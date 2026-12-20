import type { MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExplorerItem, ExplorerSnapshotMeta } from '../../generated/core';
import { buildExplorerThumbUrl } from '../../services/assets';
import { IconFolderOpen } from '../Icons';

const THUMB_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'ico', 'pdf']);

export interface ExplorerGridViewProps {
  viewId: string;
  meta: ExplorerSnapshotMeta | null;
  viewTotal: number;
  focusIndex: number;
  gridCols: number;
  gridRowHeight: number;
  gridVisibleStart: number;
  gridVisibleEnd: number;
  selectedKeys: ReadonlySet<string>;
  thumbFailed: ReadonlySet<string>;
  itemAt: (index: number) => ExplorerItem | null;
  onScroll: (scrollTop: number) => void;
  onRowClick: (index: number, item: ExplorerItem, e: ReactMouseEvent) => void;
  onItemContextMenu: (index: number, item: ExplorerItem, e: ReactMouseEvent) => void;
  onOpenItem: (item: ExplorerItem) => void;
  onThumbError: (thumbKey: string) => void;
}

export function ExplorerGridView({
  viewId,
  meta,
  viewTotal,
  focusIndex,
  gridCols,
  gridRowHeight,
  gridVisibleStart,
  gridVisibleEnd,
  selectedKeys,
  thumbFailed,
  itemAt,
  onScroll,
  onRowClick,
  onItemContextMenu,
  onOpenItem,
  onThumbError,
}: ExplorerGridViewProps) {
  const { t } = useTranslation('common');

  return (
    <div
      data-testid="explorer-grid"
      role="listbox"
      aria-label={t('explorer.directory')}
      aria-activedescendant={`${viewId}-grid-${focusIndex}`}
      aria-multiselectable="true"
      tabIndex={0}
      onScroll={(e) => onScroll(e.currentTarget.scrollTop)}
      className="ov-explorer-surface relative min-h-0 flex-1 overflow-auto text-xs"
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
          if (!item) return null;
          const selected = selectedKeys.has(item.name);
          const isDir = item.kind === 'directory' || item.kind === 'volume';
          const ext = item.name.split('.').pop()?.toLowerCase() ?? '';
          const thumbable =
            !isDir &&
            !item.attrs.cloud_placeholder &&
            !item.attrs.offline &&
            THUMB_EXTS.has(ext);
          // Source-change key: a new snapshot/item never reuses the
          // previous image element (no stale thumbnail).
          const thumbIdx = item.item_index ?? index;
          const thumbKey = `${meta?.snapshot_id ?? 0}:${thumbIdx}:${item.name}:${item.size_bytes ?? ''}:${item.modified_at ?? ''}`;
          const showThumb = thumbable && meta && !thumbFailed.has(thumbKey);
          return (
            <div
              key={thumbKey}
              id={`${viewId}-grid-${index}`}
              role="option"
              aria-selected={selected}
              aria-posinset={index + 1}
              aria-setsize={viewTotal}
              data-testid="explorer-grid-item"
              onClick={(e) => onRowClick(index, item, e)}
              onContextMenu={(e) => onItemContextMenu(index, item, e)}
              onDoubleClick={() => onOpenItem(item)}
              className={`absolute flex min-w-0 flex-col items-center gap-1 p-2 ${
                selected ? 'bg-[var(--ov-accent-soft)]' : ''
              } ${
                index === focusIndex
                  ? 'outline outline-1 -outline-offset-1 outline-[var(--ov-accent)]'
                  : ''
              }`}
              style={{
                top: Math.floor(index / gridCols) * gridRowHeight,
                insetInlineStart: (index % gridCols) * 132,
                width: 132,
                height: gridRowHeight,
              }}
            >
              {showThumb ? (
                <img
                  key={thumbKey}
                  data-testid="explorer-thumb"
                  src={buildExplorerThumbUrl(meta.snapshot_id, thumbIdx)}
                  alt=""
                  loading="lazy"
                  // PDF first page is low priority; without a pdfium
                  // port it errors and falls back to the format icon.
                  {...(ext === 'pdf' ? { fetchPriority: 'low' as const } : {})}
                  onError={() => onThumbError(thumbKey)}
                  className="h-20 w-24 shrink-0 object-contain"
                />
              ) : (
                <span
                  data-testid="explorer-thumb-fallback"
                  className="flex h-20 w-24 shrink-0 items-center justify-center text-[var(--ov-muted)]"
                >
                  {isDir ? (
                    <IconFolderOpen size={32} />
                  ) : (
                    <span className="rounded border border-[var(--ov-border-subtle)] px-1.5 py-0.5 font-mono text-[10px] uppercase">
                      {ext || t('explorer.file_kind')}
                    </span>
                  )}
                </span>
              )}
              <span className="w-full min-w-0 truncate text-center" title={item.name}>
                {item.name}
              </span>
              {item.attrs.cloud_placeholder && (
                <span className="shrink-0 text-[10px] text-[var(--ov-muted)]">
                  {t('explorer.cloud_placeholder')}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
