import { useTranslation } from 'react-i18next';
import {
  IconCopy,
  IconExternalLink,
  IconFolderOpen,
  IconPin,
  IconRotateCw,
} from './Icons';

export interface ViewerFileContextActions {
  onReload?: () => void;
  onRevealInFolder: () => void;
  onOpenWithDefaultApp?: () => void;
  onCopyPath?: () => void;
  onCloseTab?: () => void;
}

export interface FileContextMenuActionsProps extends ViewerFileContextActions {
  isPinned?: boolean;
  onTogglePin?: () => void;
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
    closeTab?: string;
    closeTabsToRight?: string;
    closeOtherTabs?: string;
    closeAllTabs?: string;
  };
}

/**
 * Pure-props file-level context menu actions shared across the shell and viewer context menus.
 * Keeps no store subscriptions so Portal/ActiveViewerHost isolation stays intact.
 */
export function FileContextMenuActions({
  onReload,
  onRevealInFolder,
  onOpenWithDefaultApp,
  onCopyPath,
  isPinned = false,
  onTogglePin,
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

  const hasTabSection = Boolean(
    onTogglePin || onCloseTab || onCloseTabsToRight || onCloseOtherTabs || onCloseAllTabs,
  );

  return (
    <>
      {onReload && (
        <button
          type="button"
          role="menuitem"
          data-testid={testIds?.reload}
          onClick={() => invoke(onReload)}
          className="ov-menu-item justify-between gap-3"
        >
          <span className="flex items-center gap-2">
            <IconRotateCw size={13} className="shrink-0 text-[var(--ov-accent)]" />
            <span>{t('app_shell.reload_file')}</span>
          </span>
          <kbd className="ov-kbd">Ctrl+R</kbd>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        data-testid={testIds?.reveal}
        onClick={() => invoke(onRevealInFolder)}
        className="ov-menu-item"
      >
        <IconFolderOpen size={14} className="shrink-0 text-[var(--ov-accent)]" />
        <span>{t('app_shell.reveal_in_folder')}</span>
      </button>
      {onOpenWithDefaultApp && (
        <button
          type="button"
          role="menuitem"
          data-testid={testIds?.openDefault}
          onClick={() => invoke(onOpenWithDefaultApp)}
          className="ov-menu-item"
        >
          <IconExternalLink size={14} className="shrink-0 text-[var(--ov-accent)]" />
          <span>{t('app_shell.open_with_default_app')}</span>
        </button>
      )}
      {onCopyPath && (
        <button
          type="button"
          role="menuitem"
          data-testid={testIds?.copyPath}
          onClick={() => invoke(onCopyPath)}
          className="ov-menu-item"
        >
          <IconCopy size={13} className="shrink-0 text-[var(--ov-muted)]" />
          <span>{t('menu.copy_path')}</span>
        </button>
      )}

      {hasTabSection && (
        <>
          <div className="my-1 border-t border-[var(--ov-border)]" />
          {onTogglePin && (
            <button
              type="button"
              role="menuitem"
              data-testid={testIds?.togglePin}
              onClick={() => invoke(onTogglePin)}
              className="ov-menu-item"
            >
              <IconPin size={13} className="shrink-0 text-[var(--ov-accent)]" />
              <span>{t(isPinned ? 'app_shell.unpin_tab' : 'app_shell.pin_tab')}</span>
            </button>
          )}
          {onCloseTab && !isPinned && (
            <button
              type="button"
              role="menuitem"
              data-testid={testIds?.closeTab}
              onClick={() => invoke(onCloseTab)}
              className="ov-menu-item"
            >
              {t('toolbar.close_tab')}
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
