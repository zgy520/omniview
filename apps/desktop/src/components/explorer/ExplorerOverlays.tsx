import { useRef, useState, type ReactNode, type RefObject } from 'react';
import { useExplorerSearch, type ExplorerSearchScope } from './useExplorerSearch';
import { handleMenuKeyDown, useMenuFocus } from '../../utils/focusTrap';
import { useTranslation } from 'react-i18next';
import type { ExplorerItem, ExplorerSearchHit } from '../../generated/core';
import {
  FileTypeBadgeIcon,
  IconClose,
  IconCollection,
  IconCopy,
  IconExternalLink,
  IconFolderFilled,
  IconFolderOpen,
  IconInfo,
  IconRefresh,
} from '../Icons';
import { clearCollection, removeFromCollection, type CollectionEntry } from './collection';
import {
  buildExplorerContextActions,
  EXPLORER_FOLDER_ACTIONS,
  type ExplorerContextActionId,
  type ExplorerFolderActionId,
} from './contextActions';
import { directoryDisplayName } from './directoryUri';
import { formatModified, formatSize } from './formatters';

export interface ExplorerSearchResultsPanelProps extends ExplorerSearchScope {
  onPreviewHit: (item: ExplorerItem) => void;
  onOpenHit: (hit: ExplorerSearchHit) => void;
}

function contextActionIcon(id: ExplorerContextActionId): ReactNode {
  switch (id) {
    case 'open':
    case 'open_default':
      return <IconExternalLink size={13} className="shrink-0 text-[var(--ov-muted)]" />;
    case 'collect':
      return <IconCollection size={13} className="shrink-0 text-[var(--ov-muted)]" />;
    case 'reveal':
      return <IconFolderOpen size={13} className="shrink-0 text-[var(--ov-muted)]" />;
    case 'copy_name':
    case 'copy_path':
      return <IconCopy size={13} className="shrink-0 text-[var(--ov-muted)]" />;
    case 'properties':
      return <IconInfo size={13} className="shrink-0 text-[var(--ov-muted)]" />;
    default:
      return null;
  }
}

function folderActionIcon(id: ExplorerFolderActionId): ReactNode {
  const className = 'shrink-0 text-[var(--ov-muted)]';
  if (id === 'refresh') return <IconRefresh size={13} className={className} />;
  if (id === 'copy_path') return <IconCopy size={13} className={className} />;
  return <IconFolderOpen size={13} className={className} />;
}

export function ExplorerSearchResultsPanel({
  onPreviewHit,
  onOpenHit,
  ...scope
}: ExplorerSearchResultsPanelProps) {
  const { t } = useTranslation('common');
  const { hits: searchHits, progress: searchStats, stop } = useExplorerSearch(scope);
  const [searchShowCount, setSearchShowCount] = useState(200);

  return (
    <div
      data-testid="explorer-search-results"
      className="flex max-h-[42%] min-w-0 flex-col border-b border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] text-xs"
    >
      <div role="status" className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-3 py-1.5 text-[11px] text-[var(--ov-muted)]">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 truncate font-medium text-[var(--ov-fg)]">
            {t('explorer.search_scope', { dir: directoryDisplayName(scope.uri) })}
          </span>
          {searchStats && (
            <span className="ov-num">
              {t('explorer.search_stats', {
                dirs: searchStats.dirs_scanned,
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
        </div>
        {searchStats && !searchStats.done && (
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
      <div className="min-h-0 overflow-y-auto p-1" role="listbox" aria-label={t('explorer.search_recursive')}>
        {searchHits.slice(0, searchShowCount).map((hit) => {
          const isDir = hit.item.kind === 'directory' || hit.item.kind === 'volume';
          const ext = !isDir && hit.item.name.includes('.')
            ? hit.item.name.split('.').pop()?.toLowerCase() ?? ''
            : '';
          return (
            <button
              key={`${hit.dir_uri}|${hit.item.name}`}
              type="button"
              role="option"
              aria-selected="false"
              data-testid="explorer-search-hit"
              title={hit.item.name}
              onClick={() => onPreviewHit(hit.item)}
              onDoubleClick={() => onOpenHit(hit)}
              className="ov-explorer-row flex min-w-0 w-full items-center gap-2 px-2 py-1 text-start"
            >
              {isDir ? (
                <IconFolderFilled size={14} className="text-[var(--ov-syn-number)]" />
              ) : (
                <FileTypeBadgeIcon ext={ext} size={14} />
              )}
              <span className="min-w-0 flex-1 truncate">{hit.item.name}</span>
              <span className="min-w-0 shrink truncate rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
                {directoryDisplayName(hit.dir_uri)}
              </span>
            </button>
          );
        })}
        {searchHits.length > searchShowCount && (
          <div className="pt-1 text-center">
            <button
              type="button"
              onClick={() => setSearchShowCount(count => count + 200)}
              className="ov-btn-ghost h-6 px-3 text-[11px]"
            >
              {t('explorer.search_more', { count: searchHits.length - searchShowCount })}
            </button>
          </div>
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
  contextMenu: { x: number; y: number; item: ExplorerItem | null } | null;
  onRunFolderAction: (actionId: ExplorerFolderActionId) => void;
  selectedCount: number;
  surfaceRef: RefObject<HTMLDivElement | null>;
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
  onRunFolderAction,
  surfaceRef,
  selectedCount,
  onRunContextAction,
  propertiesItem,
  onCloseProperties,
}: ExplorerOverlaysProps) {
  const { t } = useTranslation('common');
  const menuRef = useRef<HTMLDivElement>(null);
  useMenuFocus(contextMenu !== null, menuRef, surfaceRef);
  const contextItem = contextMenu?.item ?? null;

  return (
    <>
      {collectionOpen && (
        <div
          role="dialog"
          aria-label={t('explorer.collection', { count: collection.length })}
          data-testid="explorer-collection"
          className="ov-popover fixed bottom-10 end-4 z-40 flex max-h-[65vh] w-80 flex-col overflow-hidden rounded-xl text-xs"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="flex min-w-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-3 py-2">
            <span className="flex min-w-0 items-center gap-1.5 font-semibold text-[var(--ov-fg)]">
              <IconCollection size={13} className="shrink-0 text-[var(--ov-muted)]" />
              <span className="min-w-0 truncate">{t('explorer.collection', { count: collection.length })}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                data-testid="explorer-collection-clear"
                disabled={collection.length === 0}
                onClick={() => clearCollection()}
                className="ov-btn-ghost h-6 px-2 text-[11px]"
              >
                {t('explorer.collection_clear')}
              </button>
              <button
                type="button"
                aria-label={t('explorer.split_cancel')}
                onClick={onCloseCollection}
                className="ov-btn-ghost h-6 w-6 px-0 text-[var(--ov-muted)]"
              >
                <IconClose size={12} />
              </button>
            </span>
          </div>
          <div className="flex min-h-0 flex-col gap-0.5 overflow-y-auto p-1.5">
            {collection.length === 0 ? (
              <div className="px-3 py-6 text-center text-[var(--ov-muted)]">
                {t('explorer.collection_empty')}
              </div>
            ) : (
              collection.map((entry) => {
                const ext = entry.name.includes('.') ? entry.name.split('.').pop()?.toLowerCase() ?? '' : '';
                return (
                  <div
                    key={entry.uri}
                    data-testid="explorer-collection-entry"
                    className="group flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 hover:bg-[var(--ov-popover-hover)]"
                  >
                    <button
                      type="button"
                      title={entry.name}
                      onClick={() => onPreviewCollectionEntry(entry)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-start"
                    >
                      <FileTypeBadgeIcon ext={ext} size={14} />
                      <span className="min-w-0 truncate">{entry.name}</span>
                      {entry.status === 'missing' && (
                        <span className="shrink-0 rounded bg-[var(--ov-log-error-bg)] px-1 py-0.5 text-[10px] text-[var(--ov-danger)]">
                          {t('explorer.collection_missing')}
                        </span>
                      )}
                    </button>
                    {entry.status === 'missing' && (
                      <button
                        type="button"
                        data-testid="explorer-collection-retry"
                        onClick={() => onVerifyCollectionEntry(entry)}
                        className="ov-btn-ghost h-6 shrink-0 px-1.5 text-[11px]"
                      >
                        {t('explorer.retry')}
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="explorer-collection-open"
                      disabled={entry.status === 'missing'}
                      onClick={() => onOpenCollectionEntry(entry)}
                      className="ov-btn-ghost h-6 shrink-0 px-1.5 text-[11px]"
                    >
                      {t('explorer.action_open')}
                    </button>
                    <button
                      type="button"
                      aria-label={t('explorer.collection_remove')}
                      data-testid="explorer-collection-remove"
                      onClick={() => removeFromCollection(entry.uri)}
                      className="shrink-0 rounded p-1 text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
                    >
                      <IconClose size={11} />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {contextMenu && (
        <div
          role="menu"
          ref={menuRef}
          onKeyDown={(event) => handleMenuKeyDown(menuRef.current, event)}
          aria-label={contextItem?.name ?? t('explorer.directory')}
          data-testid="explorer-context-menu"
          className="ov-popover fixed z-50 flex w-56 flex-col rounded-xl p-1.5 text-xs"
          style={{
            left: Math.max(8, Math.min(contextMenu.x, (typeof window !== 'undefined' ? window.innerWidth : 1024) - 236)),
            top: Math.max(8, Math.min(contextMenu.y, (typeof window !== 'undefined' ? window.innerHeight : 768) - 280)),
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {contextMenu.item === null && EXPLORER_FOLDER_ACTIONS.map((action) => (
            <button
              key={action.id}
              type="button"
              role="menuitem"
              data-testid={`explorer-folder-${action.id}`}
              onClick={() => onRunFolderAction(action.id)}
              className="ov-menu-item min-w-0"
            >
              {folderActionIcon(action.id)}
              <span className="min-w-0 truncate">{t(action.labelKey)}</span>
            </button>
          ))}
          {contextItem && buildExplorerContextActions({
            selectedCount, isFile: contextItem.kind === 'file',
          }).map((action) => (
            <div key={action.id}>
              {action.id === 'properties' && <div className="ov-menu-separator" />}
              <button
                type="button"
                role="menuitem"
                data-testid={`explorer-context-${action.id}`}
                disabled={!action.enabled}
                onClick={() => onRunContextAction(action.id, contextItem)}
                className="ov-menu-item min-w-0"
              >
                {contextActionIcon(action.id)}
                <span className="min-w-0 truncate">{t(action.labelKey)}</span>
              </button>
            </div>
          ))}
        </div>
      )}

      {propertiesItem && (
        <div
          role="dialog"
          aria-label={t('explorer.properties')}
          data-testid="explorer-properties"
          className="ov-popover fixed end-4 top-16 z-50 flex w-76 flex-col overflow-hidden rounded-xl text-xs"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="flex min-w-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-3 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              {propertiesItem.kind === 'directory' || propertiesItem.kind === 'volume' ? (
                <IconFolderFilled size={18} className="text-[var(--ov-syn-number)]" />
              ) : (
                <FileTypeBadgeIcon
                  ext={propertiesItem.name.includes('.') ? propertiesItem.name.split('.').pop()?.toLowerCase() ?? '' : ''}
                  size={18}
                />
              )}
              <span className="min-w-0 truncate font-semibold text-[var(--ov-fg)]" title={propertiesItem.name}>
                {propertiesItem.name}
              </span>
            </div>
            <button
              type="button"
              aria-label={t('explorer.split_cancel')}
              onClick={onCloseProperties}
              className="ov-btn-ghost h-6 w-6 shrink-0 px-0 text-[var(--ov-muted)]"
            >
              <IconClose size={12} />
            </button>
          </div>
          <dl className="flex flex-col divide-y divide-[var(--ov-border-subtle)] px-3 py-1">
            <div className="flex min-w-0 items-center justify-between gap-3 py-2">
              <dt className="shrink-0 text-[var(--ov-muted)]">{t('explorer.kind')}</dt>
              <dd className="min-w-0 truncate font-medium text-[var(--ov-fg)]">
                {propertiesItem.kind === 'directory' || propertiesItem.kind === 'volume'
                  ? t('explorer.folder_kind')
                  : t('explorer.file_kind')}
              </dd>
            </div>
            <div className="flex min-w-0 items-center justify-between gap-3 py-2">
              <dt className="shrink-0 text-[var(--ov-muted)]">{t('explorer.size')}</dt>
              <dd className="ov-num font-medium text-[var(--ov-fg)]">
                {propertiesItem.size_bytes === null
                  ? t('explorer.size_unknown')
                  : formatSize(propertiesItem.size_bytes, locale)}
              </dd>
            </div>
            <div className="flex min-w-0 items-center justify-between gap-3 py-2">
              <dt className="shrink-0 text-[var(--ov-muted)]">{t('explorer.modified')}</dt>
              <dd className="ov-num text-end font-medium text-[var(--ov-fg)]">
                {formatModified(propertiesItem.modified_at, locale) || t('explorer.size_unknown')}
              </dd>
            </div>
          </dl>
          {(propertiesItem.is_link || propertiesItem.attrs.hidden || propertiesItem.attrs.cloud_placeholder) && (
            <div className="flex flex-wrap gap-1 border-t border-[var(--ov-border-subtle)] px-3 py-2">
              {propertiesItem.is_link && (
                <span className="rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
                  {t('explorer.link')}
                </span>
              )}
              {propertiesItem.attrs.hidden && (
                <span className="rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
                  {t('explorer.hidden')}
                </span>
              )}
              {propertiesItem.attrs.cloud_placeholder && (
                <span className="rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
                  {t('explorer.cloud_placeholder')}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
