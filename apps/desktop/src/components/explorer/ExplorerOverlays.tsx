import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ContextMenu, MenuGroup } from '../ContextMenu';
import { trapModalFocusKeyDown, useMenuFocus, useModalFocusTrap } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { formatResourceUriLocation } from '../../utils/resourceUri';
import type { useExplorerPopover } from './useExplorerPopover';
import { useTranslation } from 'react-i18next';
import type { ExplorerItem } from '../../generated/core';
import {
  FileTypeBadgeIcon,
  IconClipboardPaste,
  IconClose,
  IconCollection,
  IconCopy,
  IconExternalLink,
  IconFilePlus,
  IconFolderFilled,
  IconFolderOpen,
  IconFolderPlus,
  IconInfo,
  IconNotes,
  IconPencil,
  IconRefresh,
  IconScissors,
  IconTrash,
} from '../Icons';
import { clearCollection, removeFromCollection, type CollectionEntry } from './collection';
import {
  buildExplorerContextActions,
  EXPLORER_FOLDER_ACTIONS,
  type ExplorerContextActionId,
  type ExplorerFolderActionId,
} from './contextActions';
import { formatModified, formatSize } from './formatters';

function contextActionIcon(id: ExplorerContextActionId): ReactNode {
  switch (id) {
    case 'open':
    case 'open_default':
      return <IconExternalLink size={13} className="shrink-0 text-[var(--ov-muted)]" />;
    case 'edit':
    case 'rename':
    case 'batch_rename':
      return <IconPencil size={13} className="shrink-0 text-[var(--ov-muted)]" />;
    case 'compress_zip':
    case 'extract_here':
    case 'extract_to_folder':
      return <IconFolderOpen size={13} className="shrink-0 text-[var(--ov-muted)]" />;
    case 'cut':
      return <IconScissors size={13} className="shrink-0 text-[var(--ov-muted)]" />;
    case 'copy':
      return <IconCopy size={13} className="shrink-0 text-[var(--ov-muted)]" />;
    case 'paste_into':
      return <IconClipboardPaste size={13} className="shrink-0 text-[var(--ov-muted)]" />;
    case 'delete_trash':
      return <IconTrash size={13} className="shrink-0 text-[var(--ov-muted)]" />;
    case 'delete_permanent':
      return <IconTrash size={13} className="shrink-0 text-[var(--ov-danger)]" />;
    case 'add_to_canvas':
      return <IconNotes size={13} className="shrink-0 text-[var(--ov-muted)]" />;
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
  if (id === 'new_folder') return <IconFolderPlus size={13} className={className} />;
  if (id === 'new_file') return <IconFilePlus size={13} className={className} />;
  if (id === 'paste') return <IconClipboardPaste size={13} className={className} />;
  if (id === 'paste_path') return <IconClipboardPaste size={13} className={className} />;
  if (id === 'refresh') return <IconRefresh size={13} className={className} />;
  if (id === 'copy_path') return <IconCopy size={13} className={className} />;
  return <IconFolderOpen size={13} className={className} />;
}

export interface ExplorerOverlaysProps {
  locale: string;
  collectionOpen: boolean;
  collectionPanel: ReturnType<typeof useExplorerPopover>;
  collection: CollectionEntry[];
  onCloseCollection: () => void;
  onPreviewCollectionEntry: (entry: CollectionEntry) => void;
  onVerifyCollectionEntry: (entry: CollectionEntry) => void;
  onOpenCollectionEntry: (entry: CollectionEntry) => void;
  onSendCollectionToCanvas?: (entries: readonly CollectionEntry[]) => Promise<number>;
  onCompareCollection?: (entries: [CollectionEntry, CollectionEntry]) => void;
  onCloseContextMenu: () => void;
  contextMenu: { x: number; y: number; item: ExplorerItem | null } | null;
  onRunFolderAction: (actionId: ExplorerFolderActionId) => void;
  selectedCount: number;
  surfaceRef: RefObject<HTMLDivElement | null>;
  onRunContextAction: (actionId: ExplorerContextActionId, item: ExplorerItem) => void;
  propertiesItem: ExplorerItem | null;
  onCloseProperties: () => void;
  writable?: boolean;
  hasClipboard?: boolean;
}

export function ExplorerOverlays({
  locale,
  collectionOpen,
  collectionPanel,
  collection,
  onCloseCollection,
  onPreviewCollectionEntry,
  onVerifyCollectionEntry,
  onOpenCollectionEntry,
  onSendCollectionToCanvas,
  onCompareCollection,
  contextMenu,
  onCloseContextMenu,
  onRunFolderAction,
  surfaceRef,
  selectedCount,
  onRunContextAction,
  propertiesItem,
  onCloseProperties,
  writable = false,
  hasClipboard = false,
}: ExplorerOverlaysProps) {
  const { t } = useTranslation('common');
  const menuRef = useRef<HTMLDivElement>(null);
  useMenuFocus(contextMenu !== null, menuRef, surfaceRef);
  const contextItem = contextMenu?.item ?? null;
  const [copyStatus, setCopyStatus] = useState<
    | { kind: 'copied' | 'copy_failed' | 'canvas_failed' }
    | { kind: 'canvas_added'; count: number }
    | null
  >(null);
  const copyRequest = useRef(0);
  useEffect(() => {
    copyRequest.current++;
    setCopyStatus(null);
  }, [collectionOpen, collection.length]);
  const copyList = async () => {
    const request = ++copyRequest.current;
    try {
      await navigator.clipboard.writeText(collection.map(entry => entry.uri).join('\n'));
      if (request === copyRequest.current) setCopyStatus({ kind: 'copied' });
    } catch {
      if (request === copyRequest.current) setCopyStatus({ kind: 'copy_failed' });
    }
  };
  const sendToCanvas = async () => {
    if (!onSendCollectionToCanvas || collection.length === 0) return;
    const request = ++copyRequest.current;
    try {
      const count = await onSendCollectionToCanvas(collection);
      if (request === copyRequest.current) {
        setCopyStatus(count > 0 ? { kind: 'canvas_added', count } : { kind: 'canvas_failed' });
      }
    } catch {
      if (request === copyRequest.current) setCopyStatus({ kind: 'canvas_failed' });
    }
  };

  const propsDialogRef = useRef<HTMLDivElement | null>(null);
  const propsCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalFocusTrap(Boolean(propertiesItem), propsDialogRef, propsCloseBtnRef);
  useEffect(() => {
    if (!propertiesItem) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onCloseProperties();
      return true;
    });
  }, [onCloseProperties, propertiesItem]);

  return (
    <>
      {collectionOpen && createPortal(
        <div
          ref={collectionPanel.panelRef}
          id={collectionPanel.panelId}
          tabIndex={-1}
          onKeyDown={event => trapModalFocusKeyDown(collectionPanel.panelRef.current, event)}
          role="dialog"
          aria-label={t('explorer.collection', { count: collection.length })}
          data-testid="explorer-collection"
          className="ov-popover fixed z-50 flex max-h-[65vh] w-96 max-w-[calc(100%-1rem)] flex-col overflow-hidden rounded-xl text-xs"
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
          <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-1 px-2 pt-1">
            <button type="button" data-testid="explorer-collection-copy" disabled={!collection.length}
              onClick={() => void copyList()} className="ov-btn-ghost min-w-0 px-2 py-1 text-[11px]">
              <IconCopy size={12} />
              <span className="min-w-0 wrap-anywhere">{t('explorer.collection_copy')}</span>
            </button>
            {onSendCollectionToCanvas && (
              <button
                type="button"
                data-testid="explorer-collection-to-canvas"
                disabled={!collection.length}
                onClick={() => void sendToCanvas()}
                className="ov-btn-ghost min-w-0 px-2 py-1 text-[11px]"
              >
                <IconNotes size={12} />
                <span className="min-w-0 wrap-anywhere">{t('explorer.collection_to_canvas')}</span>
              </button>
            )}
            {onCompareCollection && collection.length === 2 && (
              <button
                type="button"
                data-testid="explorer-collection-compare"
                onClick={() => {
                  onCompareCollection([collection[0]!, collection[1]!]);
                  onCloseCollection();
                }}
                className="ov-btn-ghost ov-btn-ghost-active min-w-0 px-2 py-1 text-[11px]"
              >
                <span className="min-w-0 wrap-anywhere">{t('explorer.collection_compare')}</span>
              </button>
            )}
            {copyStatus && (
              <span role="status" className="min-w-0 wrap-anywhere text-[11px]">
                {copyStatus.kind === 'copied'
                  ? t('explorer.collection_copied')
                  : copyStatus.kind === 'copy_failed'
                    ? t('explorer.collection_copy_failed')
                    : copyStatus.kind === 'canvas_added'
                      ? t('explorer.collection_canvas_added', { count: copyStatus.count })
                      : t('explorer.add_to_canvas_failed')}
              </span>
            )}
          </div>
          <div className="flex min-h-0 flex-col gap-0.5 overflow-y-auto p-1.5">
            {collection.length === 0 ? (
              <div className="px-3 py-6 text-center text-[var(--ov-muted)]">
                {t('explorer.collection_empty')}
              </div>
            ) : (
              collection.map((entry) => {
                const ext = entry.name.includes('.') ? entry.name.split('.').pop()?.toLowerCase() ?? '' : '';
                const source = formatResourceUriLocation(entry.dirUri).fullPath;
                return (
                  <div
                    key={entry.uri}
                    data-testid="explorer-collection-entry"
                    className="group flex min-w-0 shrink-0 flex-wrap items-center gap-1.5 rounded-md px-2 py-1 hover:bg-[var(--ov-popover-hover)]"
                  >
                    <button
                      type="button"
                      title={`${entry.name}\n${source}`}
                      onClick={() => onPreviewCollectionEntry(entry)}
                      className="flex min-w-0 flex-[1_1_8rem] items-center gap-2 text-start"
                    >
                      <FileTypeBadgeIcon ext={ext} size={14} />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="min-w-0 truncate">{entry.name}</span>
                        <span className="min-w-0 truncate text-[11px] text-[var(--ov-muted)]">{source}</span>
                      </span>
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
        </div>, document.body,
      )}

      {contextMenu && (
        <ContextMenu menuRef={menuRef} x={contextMenu.x} y={contextMenu.y} onClose={onCloseContextMenu}
          testId="explorer-context-menu" label={contextItem?.name ?? t('explorer.directory')}>
          {contextMenu.item === null && EXPLORER_FOLDER_ACTIONS
            .filter((action) => writable || !action.writeOnly)
            .flatMap((action) => {
              const kbd =
                action.id === 'new_folder'
                  ? 'Ctrl+Shift+N'
                  : action.id === 'paste'
                    ? 'Ctrl+V'
                    : action.id === 'refresh'
                      ? 'F5'
                      : null;
              const nodes: ReactNode[] = [];
              if (action.id === 'refresh' || action.id === 'paste_path') {
                nodes.push(<div key={`sep-folder-${action.id}`} className="ov-menu-separator" />);
              }
              nodes.push(
                <button
                  key={action.id}
                  type="button"
                  role="menuitem"
                  data-testid={`explorer-folder-${action.id}`}
                  disabled={action.id === 'paste' && !hasClipboard}
                  onClick={() => onRunFolderAction(action.id)}
                  className="ov-menu-item min-w-0 justify-between gap-3"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {folderActionIcon(action.id)}
                    <span className="min-w-0 truncate">{t(action.labelKey)}</span>
                  </span>
                  {kbd && <kbd className="ov-kbd shrink-0">{kbd}</kbd>}
                </button>,
              );
              return nodes;
            })}
          {contextItem && (() => {
            const allActions = buildExplorerContextActions({
              selectedCount,
              isFile: contextItem.kind === 'file',
              isDir: contextItem.kind === 'directory',
              name: contextItem.name,
              writable,
              editEnabled: writable,
              hasClipboard,
            });
            const kbdFor = (id: ExplorerContextActionId) =>
              id === 'rename'
                ? 'F2'
                : id === 'delete_trash'
                  ? 'Del'
                  : id === 'delete_permanent'
                    ? 'Shift+Del'
                    : id === 'cut'
                      ? 'Ctrl+X'
                      : id === 'copy'
                        ? 'Ctrl+C'
                        : id === 'paste_into'
                          ? 'Ctrl+V'
                          : id === 'properties'
                            ? 'Alt+Enter'
                            : null;
            const renderItem = (action: (typeof allActions)[number]) => {
              const kbd = kbdFor(action.id);
              return (
                <button
                  key={action.id}
                  type="button"
                  role="menuitem"
                  data-testid={`explorer-context-${action.id}`}
                  disabled={!action.enabled}
                  onClick={() => onRunContextAction(action.id, contextItem)}
                  className={`ov-menu-item min-w-0 justify-between gap-3 ${action.id === 'delete_permanent' ? 'ov-menu-item-danger' : ''}`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {contextActionIcon(action.id)}
                    <span className="min-w-0 truncate">{t(action.labelKey)}</span>
                  </span>
                  {kbd && <kbd className="ov-kbd shrink-0">{kbd}</kbd>}
                </button>
              );
            };
            const openGroup = allActions.filter((a) => a.id === 'open' || a.id === 'edit' || a.id === 'open_default');
            const editGroup = allActions.filter((a) => a.id === 'cut' || a.id === 'copy' || a.id === 'paste_into' || a.id === 'rename' || a.id === 'batch_rename');
            const archiveGroup = allActions.filter((a) => a.id === 'compress_zip' || a.id === 'extract_here' || a.id === 'extract_to_folder');
            const deleteGroup = allActions.filter((a) => a.id === 'delete_trash' || a.id === 'delete_permanent');
            const pathGroup = allActions.filter((a) => a.id === 'copy_name' || a.id === 'copy_path' || a.id === 'reveal');
            const metaGroup = allActions.filter((a) => a.id === 'properties' || a.id === 'add_to_canvas' || a.id === 'collect');
            return (
              <>
                {openGroup.map(renderItem)}
                {editGroup.length > 0 && <div className="ov-menu-separator" />}
                {editGroup.map(renderItem)}
                {archiveGroup.length > 0 && <div className="ov-menu-separator" />}
                {archiveGroup.map(renderItem)}
                {deleteGroup.length > 0 && <div className="ov-menu-separator" />}
                {deleteGroup.map(renderItem)}
                <div className="ov-menu-separator" />
                {pathGroup.length > 0 && (
                  <MenuGroup id="ctx-explorer-path-group" label={t('explorer.more_actions')}>
                    {pathGroup.map(renderItem)}
                  </MenuGroup>
                )}
                {metaGroup.map(renderItem)}
              </>
            );
          })()}
        </ContextMenu>
      )}

      {propertiesItem && (
        <div
          ref={propsDialogRef}
          role="dialog"
          aria-modal="true"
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
              ref={propsCloseBtnRef}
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
