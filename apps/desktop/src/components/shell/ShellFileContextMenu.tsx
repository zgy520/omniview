import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import {
  computeTabCloseAvailability,
  FileContextMenuActions,
} from '../FileContextMenuActions';
import { useAppStore, type DirectoryTab, type ViewRef } from '../../store/appStore';
import type { DocOpenResponse } from '../../types/engine';
import type { ContextMenuContribution } from '../../utils/contextMenuContributions';
import { ContextMenu, MenuGroup } from '../ContextMenu';
import { collectViewerCommands } from '../../utils/commandRegistry';
import { findCapability } from '../../viewers/findCapability';
import { printCapability } from '../../viewers/printCapability';
import { zoomFitCapability } from '../../viewers/zoomFitCapability';
import { getEffectiveShortcut, type ShortcutOverrides } from '../../utils/customShortcuts';
import { formatResourceUriLocation } from '../../utils/resourceUri';
import { isNonFileViewUri, resolveViewCapabilities } from '../../viewers/viewRegistry';

export interface FileContextMenuState {
  x: number;
  y: number;
  uri: string;
  docId: number | null;
  origin: 'body' | 'file' | 'tab';
  viewerItems: ContextMenuContribution[];
}

export interface ShellFileContextMenuProps {
  menu: FileContextMenuState | null;
  menuRef: RefObject<HTMLDivElement | null>;
  tabs: DocOpenResponse[];
  directoryTabs?: DirectoryTab[];
  viewOrder?: ViewRef[];
  pinnedDocIds: number[];
  shortcutOverrides?: ShortcutOverrides;
  onCloseMenu: () => void;
  onReloadTab: (docId: number) => void;
  onRevealInFolder: (uri: string) => void;
  onOpenWithDefaultApp: (uri: string) => void;
  onCopyFilePath: (fullPath: string) => void;
  onTogglePinTab: (docId: number) => void;
  onDuplicateTab?: (docId: number) => void;
  onDuplicateInSplit?: (docId: number) => void;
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
  shortcutOverrides,
  onCloseMenu,
  onReloadTab,
  onRevealInFolder,
  onOpenWithDefaultApp,
  onCopyFilePath,
  onTogglePinTab,
  onDuplicateTab,
  onDuplicateInSplit,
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

  const body = menu.origin === 'body';
  const tabId = menu.origin === 'tab' ? targetDocId : null;
  if (targetDocId !== null && (!targetTab || targetTab.uri !== menu.uri)) return null;
  if (menu.origin === 'file' && isNonFile && !menu.viewerItems.length) return null;
  const targetViewId =
    body && targetDocId !== null
      ? (useAppStore.getState().viewBindings[targetDocId]?.viewId ?? `document:${targetDocId}`)
      : null;
  const zoomFitCap = body ? zoomFitCapability(targetViewId) : null;
  const findCap = body ? findCapability(targetViewId) : undefined;
  const printCap = body ? printCapability(targetViewId) : undefined;
  const onFind = findCap ? () => findCap.toggle() : undefined;
  const focusedObject = menu.viewerItems.some(action => action.objectOnly);
  const commands = body && !focusedObject ? collectViewerCommands(targetDocId) : [];
  const zoom = [
    [t('menu.zoom_in'), zoomFitCap?.zoomIn],
    [t('menu.zoom_out'), zoomFitCap?.zoomOut],
    [t('menu.zoom_reset'), zoomFitCap?.resetZoom],
    [t(zoomFitCap?.fitLabelKeys?.fit_width ?? 'viewport_fit.fit_width'), zoomFitCap?.fitWidth],
    [t(zoomFitCap?.fitLabelKeys?.fit_page ?? 'viewport_fit.fit_page'), zoomFitCap?.fitPage],
    [t(zoomFitCap?.fitLabelKeys?.actual_size ?? 'viewport_fit.actual_size'), zoomFitCap?.actualSize],
  ] as const;
  const item = (id: string, label: string, run?: () => void, shortcut?: string) => run && (
    <button key={id} type="button" role="menuitem" data-testid={id}
      aria-keyshortcuts={shortcut?.replace(/^Ctrl\+/, 'Control+')}
      className={`ov-menu-item justify-between ${id === 'ctx-close-all' ? 'ov-menu-item-danger' : ''}`}
      onClick={() => { onCloseMenu(); run(); }}>
      {label}
    </button>
  );
  const separator = <div className="ov-menu-separator" />;
  const groups = new Map<string, string>();
  for (const { group } of menu.viewerItems) {
    if (group) groups.set(group.id, group.label);
  }
  const shortcut = (name: 'reload_tab' | 'close_tab') => getEffectiveShortcut(name, shortcutOverrides ?? {});
  return (
    <ContextMenu key={`${menu.origin}:${targetDocId}:${menu.x}:${menu.y}`} menuRef={menuRef}
      x={menu.x} y={menu.y} testId="file-context-menu" onClose={onCloseMenu}>
      {menu.viewerItems.filter(action => !action.group).map(action => item('ctx-viewer-' + action.id, action.label, action.run))}
      {Array.from(groups, ([id, label]) => (
        <MenuGroup key={id} id={`ctx-${id}`} label={label}>
          {menu.viewerItems.filter(action => action.group?.id === id)
            .map(action => item('ctx-viewer-' + action.id, action.label, action.run))}
        </MenuGroup>
      ))}
      {body && !focusedObject && <>
        {separator}
        {item('ctx-find', t('menu.find'), onFind, 'Ctrl+F')}
        {commands.filter(c => c.id === 'bookmark.add' || c.id === 'bookmark.toggle' || c.inContextMenu)
          .map(c => item('ctx-' + c.id, c.label, c.run, c.shortcut))}
        {zoom.some(([, run]) => run) && <MenuGroup id="ctx-zoom" label={t('menu.zoom')}>
          {zoom.map(([label, run], i) => item('ctx-zoom-' + i, label, run))}
        </MenuGroup>}
        {item('ctx-print', t('menu.print'), printCap && !printCap.isPrinting?.() ? () => printCap.print() : undefined, 'Ctrl+P')}
      </>}
      {tabId !== null && <>
        {item('ctx-toggle-pin-tab-btn', t(avail.isPinned ? 'app_shell.unpin_tab' : 'app_shell.pin_tab'), () => onTogglePinTab(tabId))}
        {canDuplicate && onDuplicateTab && item('ctx-duplicate-tab-btn', t('app_shell.duplicate_tab'), () => onDuplicateTab(tabId))}
        {separator}
        {canDuplicate && onDuplicateInSplit && item('ctx-duplicate-split-btn', t('app_shell.duplicate_in_split'), () => onDuplicateInSplit(tabId))}
        {canDetach && onDetachTab && item('ctx-detach-tab-btn', t('app_shell.detach_tab_to_window'), () => onDetachTab(tabId))}
      </>}
      {!focusedObject && <>
        <FileContextMenuActions resourceUri={menu.uri} docId={targetDocId ?? undefined}
          shortcutOverrides={shortcutOverrides}
          onReload={targetDocId !== null && !isNonFile ? () => onReloadTab(targetDocId) : undefined}
          onRevealInFolder={() => onRevealInFolder(menu.uri)}
          onOpenWithDefaultApp={() => onOpenWithDefaultApp(menu.uri)}
          onCopyPath={() => onCopyFilePath(formatResourceUriLocation(menu.uri, targetTab?.metadata.title).fullPath)}
          onAfterAction={onCloseMenu}
          testIds={{ reload: 'ctx-reload-file-btn', openDefault: 'ctx-open-default-app-btn', copyPath: 'ctx-copy-path-btn' }}
        />
      </>}
      {tabId !== null && <>
        {separator}
        {!avail.isPinned && item('ctx-close-tab', t('toolbar.close_tab'), () => onCloseTab(tabId), shortcut('close_tab'))}
        {avail.hasClosableOther && item('ctx-close-other', t('app_shell.close_other_tabs'), () => onCloseOtherTabs(tabId))}
        {avail.hasClosableRight && item('ctx-close-right-tabs-btn', t('app_shell.close_tabs_to_right'), () => onCloseTabsToRight(tabId))}
        {avail.hasClosableAny && item('ctx-close-all', t('app_shell.close_all_tabs'), onCloseAllTabs)}
      </>}
    </ContextMenu>
  );
}
