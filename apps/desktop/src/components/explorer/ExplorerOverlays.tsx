import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { handleMenuKeyDown, trapModalFocusKeyDown, useMenuFocus, useModalFocusTrap } from '../../utils/focusTrap';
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
      return <IconPencil size={13} className="shrink-0 text-[var(--ov-muted)]" />;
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
  contextMenu,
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
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  useMenuFocus(contextMenu !== null, menuRef, surfaceRef);
  useLayoutEffect(() => {
    if (!contextMenu) {
      setMenuPos(null);
      return;
    }
    const margin = 8;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
    const rect = menuRef.current?.getBoundingClientRect();
    const w = rect?.width || 224;
    const h = rect?.height || 440;
    const left = Math.max(margin, Math.min(contextMenu.x, vw - w - margin));
    let top = contextMenu.y;
    if (top + h + margin > vh) {
      const flipped = contextMenu.y - h;
      top = flipped >= margin ? flipped : Math.max(margin, vh - h - margin);
    }
    setMenuPos({ left, top });
  }, [contextMenu, selectedCount, writable, hasClipboard]);
  const contextItem = contextMenu?.item ?? null;
  const [copyStatus, setCopyStatus] = useState<'collection_copied' | 'collection_copy_failed' | null>(null);
  const copyRequest = useRef(0);
  useEffect(() => {
    copyRequest.current++;
    setCopyStatus(null);
  }, [collectionOpen, collection.length]);
  const copyList = async () => {
    const request = ++copyRequest.current;
    try {
      await navigator.clipboard.writeText(collection.map(entry => entry.uri).join('\n'));
      if (request === copyRequest.current) setCopyStatus('collection_copied');
    } catch {
      if (request === copyRequest.current) setCopyStatus('collection_copy_failed');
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
            {copyStatus && <span role="status" className="min-w-0 wrap-anywhere text-[11px]">{t(`explorer.${copyStatus}`)}</span>}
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
        <div
          role="menu"
          ref={menuRef}
          onKeyDown={(event) => handleMenuKeyDown(menuRef.current, event)}
          aria-label={contextItem?.name ?? t('explorer.directory')}
          data-testid="explorer-context-menu"
          className="ov-popover fixed z-50 flex max-h-[calc(100vh-16px)] w-56 flex-col overflow-y-auto rounded-xl p-1.5 text-xs"
          style={{
            left: menuPos?.left ?? Math.max(8, Math.min(contextMenu.x, (typeof window !== 'undefined' ? window.innerWidth : 1024) - 236)),
            top: menuPos?.top ?? Math.max(8, Math.min(contextMenu.y, (typeof window !== 'undefined' ? window.innerHeight : 768) - 460)),
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {contextMenu.item === null && EXPLORER_FOLDER_ACTIONS
            .filter((action) => writable || !action.writeOnly)
            .map((action) => (
            <button
              key={action.id}
              type="button"
              role="menuitem"
              data-testid={`explorer-folder-${action.id}`}
              disabled={action.id === 'paste' && !hasClipboard}
              onClick={() => onRunFolderAction(action.id)}
              className="ov-menu-item min-w-0"
            >
              {folderActionIcon(action.id)}
              <span className="min-w-0 truncate">{t(action.labelKey)}</span>
            </button>
          ))}
          {contextItem && buildExplorerContextActions({
            selectedCount,
            isFile: contextItem.kind === 'file',
            isDir: contextItem.kind === 'directory',
            name: contextItem.name,
            writable,
            editEnabled: writable,
            hasClipboard,
          }).map((action) => (
            <div key={action.id}>
              {(action.id === 'properties' || action.id === 'cut') && <div className="ov-menu-separator" />}
              <button
                type="button"
                role="menuitem"
                data-testid={`explorer-context-${action.id}`}
                disabled={!action.enabled}
                onClick={() => onRunContextAction(action.id, contextItem)}
                className={`ov-menu-item min-w-0 justify-between gap-3 ${action.id === 'delete_permanent' ? 'text-[var(--ov-danger)]' : ''}`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  {contextActionIcon(action.id)}
                  <span className="min-w-0 truncate">{t(action.labelKey)}</span>
                </span>
                {(() => {
                  const kbd =
                    action.id === 'rename'
                      ? 'F2'
                      : action.id === 'delete_trash'
                        ? 'Del'
                        : action.id === 'delete_permanent'
                          ? 'Shift+Del'
                          : action.id === 'cut'
                            ? 'Ctrl+X'
                            : action.id === 'copy'
                              ? 'Ctrl+C'
                              : action.id === 'paste_into'
                                ? 'Ctrl+V'
                                : null;
                  return kbd ? <kbd className="ov-kbd shrink-0">{kbd}</kbd> : null;
                })()}
              </button>
            </div>
          ))}
        </div>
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
