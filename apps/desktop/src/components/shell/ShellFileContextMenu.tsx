import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import {
  computeTabCloseAvailability,
  FileContextMenuActions,
} from '../FileContextMenuActions';
import type { DirectoryTab, ViewRef } from '../../store/appStore';
import type { DocOpenResponse } from '../../types/engine';
import type { ContextMenuContribution } from '../../utils/contextMenuContributions';
import { handleMenuKeyDown } from '../../utils/focusTrap';
import { formatResourceUriLocation } from '../../utils/resourceUri';
import { isNonFileViewUri, resolveViewCapabilities } from '../../viewers/viewRegistry';
import type { ShortcutOverrides } from '../../utils/customShortcuts';

export interface FileContextMenuState {
  x: number;
  y: number;
  uri: string;
  docId: number | null;
  viewerItems: ContextMenuContribution[];
}

export interface ShellFileContextMenuProps {
  menu: FileContextMenuState | null;
  menuRef: RefObject<HTMLDivElement | null>;
  tabs: DocOpenResponse[];
  directoryTabs?: DirectoryTab[];
  viewOrder?: ViewRef[];
  pinnedDocIds: number[];
  favoriteUris?: ReadonlySet<string>;
  shortcutOverrides?: ShortcutOverrides;
  onCloseMenu: () => void;
  onReloadTab: (docId: number) => void;
  onRevealInFolder: (uri: string) => void;
  onOpenWithDefaultApp: (uri: string) => void;
  onCopyFilePath: (fullPath: string) => void;
  onTogglePinTab: (docId: number) => void;
  onDuplicateTab?: (docId: number) => void;
  onDuplicateInSplit?: (docId: number) => void;
  onToggleFavorite?: (uri: string) => void;
  onDetachTab?: (docId: number) => void;
  onCloseTab: (docId: number) => void;
  onCloseTabsToRight: (docId: number) => void;
  onCloseOtherTabs: (docId: number) => void;
  onCloseAllTabs: () => void;
}

export function ShellFileContextMenu({
  menu,
  menuRef,
  tabs,
  directoryTabs,
  viewOrder,
  pinnedDocIds,
  favoriteUris,
  shortcutOverrides,
  onCloseMenu,
  onReloadTab,
  onRevealInFolder,
  onOpenWithDefaultApp,
  onCopyFilePath,
  onTogglePinTab,
  onDuplicateTab,
  onDuplicateInSplit,
  onToggleFavorite,
  onDetachTab,
  onCloseTab,
  onCloseTabsToRight,
  onCloseOtherTabs,
  onCloseAllTabs,
}: ShellFileContextMenuProps) {
  const { t } = useTranslation('common');
  if (!menu) return null;

  const targetDocId = menu.docId;
  const avail = computeTabCloseAvailability(tabs, targetDocId, pinnedDocIds, { directoryTabs, viewOrder });
  const targetTab = tabs.find((tb) => tb.doc_id === targetDocId) ?? null;
  const targetCaps = targetTab ? resolveViewCapabilities(targetTab) : null;
  const isNonFile = targetCaps ? !targetCaps.hasDiskFile : isNonFileViewUri(menu.uri);
  const canDuplicate = targetDocId !== null && Boolean(targetCaps?.allowDuplicate);
  const canDetach =
    targetDocId !== null && Boolean(targetCaps ? targetCaps.allowDetach : !isNonFile);

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={t('menu.context_menu')}
      onKeyDown={(e) => handleMenuKeyDown(menuRef.current, e)}
      data-testid="file-context-menu"
      style={{
        insetInlineStart: `${menu.x}px`,
        top: `${menu.y}px`,
      }}
      className="ov-popover fixed z-50 flex max-h-[calc(100%-1rem)] min-w-52 flex-col overflow-y-auto rounded-lg p-1 text-xs"
    >
      {menu.viewerItems.length > 0 && (
        <>
          {menu.viewerItems.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              data-testid={`ctx-viewer-${item.id}`}
              onClick={() => {
                onCloseMenu();
                item.run();
              }}
              className="ov-menu-item min-w-0 wrap-anywhere"
            >
              {item.label}
            </button>
          ))}
          <div className="ov-menu-separator" />
        </>
      )}
      <FileContextMenuActions
        resourceUri={menu.uri}
        shortcutOverrides={shortcutOverrides}
        onReload={targetDocId !== null ? () => onReloadTab(targetDocId) : undefined}
        onRevealInFolder={() => onRevealInFolder(menu.uri)}
        onOpenWithDefaultApp={() => onOpenWithDefaultApp(menu.uri)}
        onCopyPath={() => {
          const targetTab = tabs.find((tb) => tb.doc_id === targetDocId);
          const fullPath = formatResourceUriLocation(
            menu.uri,
            targetTab?.metadata.title,
          ).fullPath;
          onCopyFilePath(fullPath);
        }}
        isPinned={avail.isPinned}
        onTogglePin={
          targetDocId !== null
            ? () => {
                onCloseMenu();
                onTogglePinTab(targetDocId);
              }
            : undefined
        }
        onDuplicateTab={
          canDuplicate && onDuplicateTab
            ? () => {
                onCloseMenu();
                onDuplicateTab(targetDocId);
              }
            : undefined
        }
        onDuplicateInSplit={
          canDuplicate && onDuplicateInSplit
            ? () => {
                onCloseMenu();
                onDuplicateInSplit(targetDocId);
              }
            : undefined
        }
        onCloseTab={
          targetDocId !== null
            ? () => {
                onCloseMenu();
                onCloseTab(targetDocId);
              }
            : undefined
        }
        onCloseTabsToRight={
          avail.hasClosableRight && targetDocId !== null
            ? () => onCloseTabsToRight(targetDocId)
            : undefined
        }
        onCloseOtherTabs={
          avail.hasClosableOther && targetDocId !== null
            ? () => onCloseOtherTabs(targetDocId)
            : undefined
        }
        onCloseAllTabs={avail.hasClosableAny ? onCloseAllTabs : undefined}
        testIds={{
          reload: 'ctx-reload-file-btn',
          openDefault: 'ctx-open-default-app-btn',
          copyPath: 'ctx-copy-path-btn',
          togglePin: 'ctx-toggle-pin-tab-btn',
          duplicateTab: 'ctx-duplicate-tab-btn',
          duplicateInSplit: 'ctx-duplicate-split-btn',
          closeTabsToRight: 'ctx-close-right-tabs-btn',
        }}
      />
      {onDetachTab && canDetach && (
        <>
          <div className="ov-menu-separator" />
          <button
            type="button"
            role="menuitem"
            data-testid="ctx-detach-tab-btn"
            onClick={() => {
              onCloseMenu();
              onDetachTab(targetDocId);
            }}
            className="ov-menu-item min-w-0 wrap-anywhere"
          >
            {t('app_shell.detach_tab_to_window')}
          </button>
        </>
      )}
      {onToggleFavorite && !isNonFile && (
        <>
          <div className="ov-menu-separator" />
          <button
            type="button"
            role="menuitem"
            data-testid="ctx-toggle-favorite"
            onClick={() => {
              onCloseMenu();
              onToggleFavorite(menu.uri);
            }}
            className="ov-menu-item min-w-0 wrap-anywhere"
          >
            {t(
              favoriteUris?.has(menu.uri)
                ? 'home.favorite_remove'
                : 'home.favorite_add',
            )}
          </button>
        </>
      )}
    </div>
  );
}
