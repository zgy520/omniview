import { useTranslation } from 'react-i18next';
import type { ExplorerItem, ExplorerSearchHit } from '../../generated/core';
import { clearCollection, removeFromCollection, type CollectionEntry } from './collection';
import {
  buildExplorerContextActions,
  type ExplorerContextActionId,
} from './contextActions';
import { directoryDisplayName } from './directoryUri';
import { formatModified, formatSize } from './formatters';

export interface SearchStats {
  dirs: number;
  examined: number;
  matched: number;
  skipped: number;
  done: boolean;
  complete: boolean;
  cancelled: boolean;
}

export interface ExplorerSearchResultsPanelProps {
  uri: string;
  searchHits: ExplorerSearchHit[];
  searchShowCount: number;
  searchStats: SearchStats | null;
  onStopSearch: () => void;
  onPreviewHit: (item: ExplorerItem) => void;
  onOpenHit: (hit: ExplorerSearchHit) => void;
  onShowMore: () => void;
}

export function ExplorerSearchResultsPanel({
  uri,
  searchHits,
  searchShowCount,
  searchStats,
  onStopSearch,
  onPreviewHit,
  onOpenHit,
  onShowMore,
}: ExplorerSearchResultsPanelProps) {
  const { t } = useTranslation('common');

  return (
    <div
      data-testid="explorer-search-results"
      className="flex max-h-[45%] min-w-0 flex-col border-b border-[var(--ov-border-subtle)] text-xs"
    >
      <div role="status" className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-1 text-[var(--ov-muted)]">
        <span className="min-w-0 truncate">
          {t('explorer.search_scope', { dir: directoryDisplayName(uri) })}
        </span>
        {searchStats && (
          <span>
            {t('explorer.search_stats', {
              dirs: searchStats.dirs,
              examined: searchStats.examined,
              matched: searchStats.matched,
              skipped: searchStats.skipped,
            })}
            {' · '}
            {searchStats.cancelled
              ? t('explorer.search_cancelled')
              : searchStats.done
                ? searchStats.complete
                  ? t('explorer.search_complete')
                  : t('explorer.search_incomplete')
                : t('explorer.search_running')}
          </span>
        )}
        {searchStats && !searchStats.done && (
          <button
            type="button"
            data-testid="explorer-search-stop"
            onClick={onStopSearch}
            className="ov-btn-ghost shrink-0"
          >
            {t('explorer.search_stop')}
          </button>
        )}
      </div>
      <div className="min-h-0 overflow-y-auto px-2 pb-1" role="listbox" aria-label={t('explorer.search_recursive')}>
        {searchHits.slice(0, searchShowCount).map((hit) => (
          <button
            key={`${hit.dir_uri}|${hit.item.name}`}
            type="button"
            role="option"
            aria-selected="false"
            data-testid="explorer-search-hit"
            title={hit.item.name}
            onClick={() => onPreviewHit(hit.item)}
            onDoubleClick={() => onOpenHit(hit)}
            className="flex min-w-0 w-full items-center gap-2 rounded px-1 py-0.5 text-start hover:bg-[var(--ov-surface-hover)]"
          >
            <span className="min-w-0 flex-1 truncate">{hit.item.name}</span>
            <span className="min-w-0 shrink truncate text-[var(--ov-muted)]">
              {directoryDisplayName(hit.dir_uri)}
            </span>
          </button>
        ))}
        {searchHits.length > searchShowCount && (
          <button
            type="button"
            onClick={onShowMore}
            className="ov-btn-ghost"
          >
            {t('explorer.search_more', { count: searchHits.length - searchShowCount })}
          </button>
        )}
      </div>
    </div>
  );
}

export interface ExplorerOverlaysProps {
  locale: string;
  collectionOpen: boolean;
  collection: CollectionEntry[];
  onCloseCollection: () => void;
  onPreviewCollectionEntry: (entry: CollectionEntry) => void;
  onVerifyCollectionEntry: (entry: CollectionEntry) => void;
  onOpenCollectionEntry: (entry: CollectionEntry) => void;
  contextMenu: { x: number; y: number; index: number; item: ExplorerItem } | null;
  selectedCount: number;
  onCloseContextMenu: () => void;
  onRunContextAction: (actionId: ExplorerContextActionId, item: ExplorerItem) => void;
  propertiesItem: ExplorerItem | null;
  onCloseProperties: () => void;
}

export function ExplorerOverlays({
  locale,
  collectionOpen,
  collection,
  onCloseCollection,
  onPreviewCollectionEntry,
  onVerifyCollectionEntry,
  onOpenCollectionEntry,
  contextMenu,
  selectedCount,
  onCloseContextMenu,
  onRunContextAction,
  propertiesItem,
  onCloseProperties,
}: ExplorerOverlaysProps) {
  const { t } = useTranslation('common');

  return (
    <>
      {collectionOpen && (
        <div
          role="dialog"
          aria-label={t('explorer.collection', { count: collection.length })}
          data-testid="explorer-collection"
          className="ov-popover fixed end-4 top-16 z-40 flex max-h-[70vh] w-80 flex-col gap-1 overflow-y-auto rounded-xl p-2 text-xs"
        >
          <div className="flex min-w-0 items-center justify-between gap-2 px-1">
            <span className="font-medium">
              {t('explorer.collection', { count: collection.length })}
            </span>
            <span className="flex shrink-0 gap-1">
              <button
                type="button"
                data-testid="explorer-collection-clear"
                disabled={collection.length === 0}
                onClick={() => clearCollection()}
                className="ov-btn-ghost disabled:opacity-40"
              >
                {t('explorer.collection_clear')}
              </button>
              <button
                type="button"
                aria-label={t('explorer.split_cancel')}
                onClick={onCloseCollection}
                className="rounded px-1 hover:bg-[var(--ov-popover-hover)]"
              >
                ×
              </button>
            </span>
          </div>
          {collection.length === 0 ? (
            <div className="px-2 py-3 text-[var(--ov-muted)]">
              {t('explorer.collection_empty')}
            </div>
          ) : (
            collection.map((entry) => (
              <div
                key={entry.uri}
                data-testid="explorer-collection-entry"
                className="flex min-w-0 items-center gap-1 rounded px-1 py-0.5 hover:bg-[var(--ov-popover-hover)]"
              >
                <button
                  type="button"
                  title={entry.name}
                  onClick={() => onPreviewCollectionEntry(entry)}
                  className="min-w-0 flex-1 truncate text-start"
                >
                  {entry.name}
                  {entry.status === 'missing' &&
                    ` · ${t('explorer.collection_missing')}`}
                </button>
                {entry.status === 'missing' && (
                  <button
                    type="button"
                    data-testid="explorer-collection-retry"
                    onClick={() => onVerifyCollectionEntry(entry)}
                    className="ov-btn-ghost shrink-0"
                  >
                    {t('explorer.retry')}
                  </button>
                )}
                <button
                  type="button"
                  data-testid="explorer-collection-open"
                  disabled={entry.status === 'missing'}
                  onClick={() => onOpenCollectionEntry(entry)}
                  className="ov-btn-ghost shrink-0 disabled:opacity-40"
                >
                  {t('explorer.action_open')}
                </button>
                <button
                  type="button"
                  aria-label={t('explorer.collection_remove')}
                  data-testid="explorer-collection-remove"
                  onClick={() => removeFromCollection(entry.uri)}
                  className="shrink-0 rounded px-1 text-[var(--ov-muted)] hover:bg-[var(--ov-popover-hover)]"
                >
                  ×
                </button>
              </div>
            ))
          )}
        </div>
      )}
      {contextMenu && (
        <div
          role="menu"
          aria-label={contextMenu.item.name}
          data-testid="explorer-context-menu"
          className="ov-popover fixed z-50 flex w-52 flex-col rounded-lg p-1 text-xs"
          style={{
            left: Math.max(8, Math.min(contextMenu.x, (typeof window !== 'undefined' ? window.innerWidth : 1024) - 220)),
            top: Math.max(8, Math.min(contextMenu.y, (typeof window !== 'undefined' ? window.innerHeight : 768) - 240)),
          }}
          onMouseLeave={onCloseContextMenu}
        >
          {buildExplorerContextActions({ selectedCount }).map((action) => (
            <button
              key={action.id}
              type="button"
              role="menuitem"
              data-testid={`explorer-context-${action.id}`}
              disabled={!action.enabled}
              onClick={() => onRunContextAction(action.id, contextMenu.item)}
              className="min-w-0 truncate rounded px-2 py-1 text-start hover:bg-[var(--ov-popover-hover)] disabled:opacity-40"
            >
              {t(action.labelKey)}
            </button>
          ))}
        </div>
      )}
      {propertiesItem && (
        <div
          role="dialog"
          aria-label={t('explorer.properties')}
          data-testid="explorer-properties"
          className="ov-popover fixed end-4 top-16 z-50 flex w-72 flex-col gap-1 rounded-xl p-3 text-xs"
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <span className="min-w-0 truncate font-medium" title={propertiesItem.name}>
              {propertiesItem.name}
            </span>
            <button
              type="button"
              aria-label={t('explorer.split_cancel')}
              onClick={onCloseProperties}
              className="shrink-0 rounded px-1 hover:bg-[var(--ov-popover-hover)]"
            >
              ×
            </button>
          </div>
          <dl className="flex flex-col gap-0.5 text-[var(--ov-muted)]">
            <div className="flex min-w-0 justify-between gap-2">
              <dt>{t('explorer.kind')}</dt>
              <dd className="min-w-0 truncate">
                {propertiesItem.kind === 'directory' || propertiesItem.kind === 'volume'
                  ? t('explorer.folder_kind')
                  : t('explorer.file_kind')}
              </dd>
            </div>
            <div className="flex min-w-0 justify-between gap-2">
              <dt>{t('explorer.size')}</dt>
              <dd>
                {propertiesItem.size_bytes === null
                  ? t('explorer.size_unknown')
                  : formatSize(propertiesItem.size_bytes, locale)}
              </dd>
            </div>
            <div className="flex min-w-0 justify-between gap-2">
              <dt>{t('explorer.modified')}</dt>
              <dd>{formatModified(propertiesItem.modified_at, locale) || t('explorer.size_unknown')}</dd>
            </div>
            {propertiesItem.is_link && <div>{t('explorer.link')}</div>}
            {propertiesItem.attrs.hidden && <div>{t('explorer.hidden')}</div>}
            {propertiesItem.attrs.cloud_placeholder && (
              <div>{t('explorer.cloud_placeholder')}</div>
            )}
          </dl>
        </div>
      )}
    </>
  );
}
