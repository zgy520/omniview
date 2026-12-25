import { isNonFileResourceUri } from '../utils/clipboardPreview';
import { useTranslation } from 'react-i18next';
import { displayViewOrder, type DirectoryTab, type ViewRef } from '../store/appStore';
import { getEffectiveShortcut, type ShortcutOverrides } from '../utils/customShortcuts';
import {
  IconCopy,
  IconExternalLink,
  IconFolderOpen,
  IconPin,
  IconRotateCw,
} from './Icons';

export interface TabCloseAvailability {
  isPinned: boolean;
  hasClosableRight: boolean;
  hasClosableOther: boolean;
  hasClosableAny: boolean;
}

/**
 * Single source of truth for tab-closing availability across the File menu and
 * the shell context menu. Respects pinned tabs so actions that would be no-ops
 * are never shown.
 */
export function computeTabCloseAvailability(
  tabs: readonly { doc_id: number; uri: string }[],
  targetDocId: number | null,
  pinnedDocIds: readonly number[],
  folders: { directoryTabs?: DirectoryTab[]; viewOrder?: ViewRef[] } = {},
): TabCloseAvailability {
  if (targetDocId === null) {
    return {
      isPinned: false,
      hasClosableRight: false,
      hasClosableOther: false,
      hasClosableAny: false,
    };
  }
  // The actions cover the whole bar, so folder tabs count as well.
  const { directoryTabs = [], viewOrder = [] } = folders;
  const pinnedFolders = new Set(directoryTabs.filter((tab) => tab.pinned).map((tab) => tab.viewId));
  const bar = displayViewOrder({ tabs, directoryTabs, viewOrder, pinnedDocIds });
  const closable = (ref: ViewRef) =>
    ref.kind === 'document' ? !pinnedDocIds.includes(ref.docId) : !pinnedFolders.has(ref.viewId);
  const targetIdx = bar.findIndex((ref) => ref.kind === 'document' && ref.docId === targetDocId);
  return {
    isPinned: targetIdx >= 0 && pinnedDocIds.includes(targetDocId),
    hasClosableRight: targetIdx >= 0 && bar.slice(targetIdx + 1).some(closable),
    hasClosableOther: bar.some((ref, index) => index !== targetIdx && closable(ref)),
    hasClosableAny: bar.length > 1 && bar.some(closable),
  };
}

export interface ViewerFileContextActions {
  resourceUri?: string;
  onReload?: () => void;
  onRevealInFolder: () => void;
  onOpenWithDefaultApp?: () => void;
  onCopyPath?: () => void;
  onCloseTab?: () => void;
}

export interface FileContextMenuActionsProps extends ViewerFileContextActions {
  isPinned?: boolean;
  pathCopied?: boolean;
  showCloseShortcut?: boolean;
  shortcutOverrides?: ShortcutOverrides;
  onTogglePin?: () => void;
  /** WS-04 same-file dual open; omitted for ephemeral/preview tabs. */
  onDuplicateTab?: () => void;
  onDuplicateInSplit?: () => void;
  onCloseTabsToRight?: () => void;
  onCloseOtherTabs?: () => void;
  onCloseAllTabs?: () => void;
  onAfterAction?: () => void;
  testIds?: {
    reload?: string;
    reveal?: string;
    openDefault?: string;
    copyPath?: string;
    togglePin?: string;
    duplicateTab?: string;
    duplicateInSplit?: string;
    closeTab?: string;
    closeTabsToRight?: string;
    closeOtherTabs?: string;
    closeAllTabs?: string;
  };
}

/**
 * Pure-props file-level context menu actions shared across the shell File menu,
 * shell context menu, and viewer context menus.
 * Keeps no store subscriptions so Portal/ActiveViewerHost isolation stays intact.
 */
export function FileContextMenuActions({
  resourceUri,
  onReload,
  onRevealInFolder,
  onOpenWithDefaultApp,
  onCopyPath,
  isPinned = false,
  pathCopied = false,
  showCloseShortcut = false,
  shortcutOverrides = {},
  onTogglePin,
  onDuplicateTab,
  onDuplicateInSplit,
  onCloseTab,
  onCloseTabsToRight,
  onCloseOtherTabs,
  onCloseAllTabs,
  onAfterAction,
  testIds,
}: FileContextMenuActionsProps) {
  const { t } = useTranslation('common');

  const invoke = (fn: () => void) => {
    onAfterAction?.();
    fn();
  };

  const ephemeral = resourceUri !== undefined && isNonFileResourceUri(resourceUri);
  const hasTabSection = Boolean(
    onTogglePin ||
      onDuplicateTab ||
      onDuplicateInSplit ||
      (onCloseTab && !isPinned) ||
      onCloseTabsToRight ||
      onCloseOtherTabs ||
      onCloseAllTabs,
  );

  return (
    <>
      {!ephemeral && onReload && (
        <button
          type="button"
          role="menuitem"
          data-testid={testIds?.reload}
          onClick={() => invoke(onReload)}
          className="ov-menu-item justify-between gap-3"
        >
          <span className="flex min-w-0 items-center gap-2">
            <IconRotateCw size={13} className="shrink-0 text-[var(--ov-accent)]" />
            <span className="truncate">{t('app_shell.reload_file')}</span>
          </span>
          <kbd className="ov-kbd shrink-0">{getEffectiveShortcut('reload_tab', shortcutOverrides)}</kbd>
        </button>
      )}
      {!ephemeral && (
        <button
          type="button"
          role="menuitem"
          data-testid={testIds?.reveal}
          onClick={() => invoke(onRevealInFolder)}
          className="ov-menu-item"
        >
          <IconFolderOpen size={14} className="shrink-0 text-[var(--ov-accent)]" />
          <span className="truncate">{t('app_shell.reveal_in_folder')}</span>
        </button>
      )}
      {!ephemeral && onOpenWithDefaultApp && (
        <button
          type="button"
          role="menuitem"
          data-testid={testIds?.openDefault}
          onClick={() => invoke(onOpenWithDefaultApp)}
          className="ov-menu-item"
        >
          <IconExternalLink size={14} className="shrink-0 text-[var(--ov-accent)]" />
          <span className="truncate">{t('app_shell.open_with_default_app')}</span>
        </button>
      )}
      {!ephemeral && onCopyPath && (
        <button
          type="button"
          role="menuitem"
          data-testid={testIds?.copyPath}
          onClick={() => invoke(onCopyPath)}
          className="ov-menu-item"
        >
          <IconCopy size={13} className="shrink-0 text-[var(--ov-muted)]" />
          <span className="truncate">
            {pathCopied ? t('menu.path_copied') : t('menu.copy_path')}
          </span>
        </button>
      )}

      {hasTabSection && (
        <>
          {!ephemeral && <div className="ov-menu-separator" />}
          {onTogglePin && (
            <button
              type="button"
              role="menuitem"
              data-testid={testIds?.togglePin}
              onClick={() => invoke(onTogglePin)}
              className="ov-menu-item"
            >
              <IconPin size={13} className="shrink-0 text-[var(--ov-accent)]" />
              <span className="truncate">
                {t(isPinned ? 'app_shell.unpin_tab' : 'app_shell.pin_tab')}
              </span>
            </button>
          )}
          {!ephemeral && onDuplicateTab && (
            <button
              type="button"
              role="menuitem"
              data-testid={testIds?.duplicateTab}
              onClick={() => invoke(onDuplicateTab)}
              className="ov-menu-item"
            >
              <span className="truncate">{t('app_shell.duplicate_tab')}</span>
            </button>
          )}
          {!ephemeral && onDuplicateInSplit && (
            <button
              type="button"
              role="menuitem"
              data-testid={testIds?.duplicateInSplit}
              onClick={() => invoke(onDuplicateInSplit)}
              className="ov-menu-item"
            >
              <span className="truncate">{t('app_shell.duplicate_in_split')}</span>
            </button>
          )}
          {onCloseTab && !isPinned && (
            <button
              type="button"
              role="menuitem"
              data-testid={testIds?.closeTab}
              onClick={() => invoke(onCloseTab)}
              className={`ov-menu-item ${showCloseShortcut ? 'justify-between gap-3' : ''}`}
            >
              <span className="truncate">{t('toolbar.close_tab')}</span>
              {showCloseShortcut && <kbd className="ov-kbd shrink-0">{getEffectiveShortcut('close_tab', shortcutOverrides)}</kbd>}
            </button>
          )}
          {onCloseTabsToRight && (
            <button
              type="button"
              role="menuitem"
              data-testid={testIds?.closeTabsToRight}
              onClick={() => invoke(onCloseTabsToRight)}
              className="ov-menu-item"
            >
              {t('app_shell.close_tabs_to_right')}
            </button>
          )}
          {onCloseOtherTabs && (
            <button
              type="button"
              role="menuitem"
              data-testid={testIds?.closeOtherTabs}
              onClick={() => invoke(onCloseOtherTabs)}
              className="ov-menu-item"
            >
              {t('app_shell.close_other_tabs')}
            </button>
          )}
          {onCloseAllTabs && (
            <button
              type="button"
              role="menuitem"
              data-testid={testIds?.closeAllTabs}
              onClick={() => invoke(onCloseAllTabs)}
              className="ov-menu-item ov-menu-item-danger"
            >
              {t('app_shell.close_all_tabs')}
            </button>
          )}
        </>
      )}
    </>
  );
}
