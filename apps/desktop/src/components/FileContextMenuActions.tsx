import { createContext, useContext } from 'react';
import { MenuGroup } from './ContextMenu';
import { formatResourceUriLocation } from '../utils/resourceUri';
import { getViewportFitController } from '../utils/viewportFitRegistry';
import { isNonFileViewUri } from '../viewers/viewRegistry';
import { useTranslation } from 'react-i18next';
import { displayViewOrder, type DirectoryTab, type ViewRef } from '../store/appStore';
import { getEffectiveShortcut, type ShortcutOverrides } from '../utils/customShortcuts';
import {
  IconCopy,
  IconExternalLink,
  IconFolderOpen,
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
  docId?: number;
}

export const FileFavorites = createContext<{
  uris: ReadonlySet<string>;
  toggle: (uri: string) => void;
  shortcuts: ShortcutOverrides;
  previewUris: ReadonlySet<string>;
} | null>(null);

interface FileContextMenuActionsProps extends ViewerFileContextActions {
  shortcutOverrides?: ShortcutOverrides;
  inline?: boolean;
  onAfterAction?: () => void;
  testIds?: {
    reload?: string;
    reveal?: string;
    openDefault?: string;
    copyPath?: string;
  };
}

export function FileContextMenuActions(props: FileContextMenuActionsProps) {
  const { t } = useTranslation('common');
  if (props.resourceUri && isNonFileViewUri(props.resourceUri)) return null;
  const items = <FileActionItems {...props} />;
  return props.inline ? items : <MenuGroup id="ctx-file-actions" label={t('menu.file_actions')}>{items}</MenuGroup>;
}

// The favorite may change in another window while this submenu is open.
function FileActionItems({
  resourceUri,
  docId,
  onReload,
  onRevealInFolder,
  onOpenWithDefaultApp,
  onCopyPath,
  shortcutOverrides,
  onAfterAction,
  testIds,
}: FileContextMenuActionsProps) {
  const { t } = useTranslation('common');

  const invoke = (fn: () => void) => {
    onAfterAction?.();
    fn();
  };

  const favorites = useContext(FileFavorites);
  const ctrl = getViewportFitController(docId ?? null);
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
          <span className="flex min-w-0 items-center gap-2">
            <IconRotateCw size={13} className="shrink-0 text-[var(--ov-accent)]" />
            <span className="truncate">{t('app_shell.reload_file')}</span>
          </span>
          <kbd className="ov-kbd shrink-0">{getEffectiveShortcut('reload_tab', shortcutOverrides ?? favorites?.shortcuts ?? {})}</kbd>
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
        <span className="truncate">{t('explorer.reveal_in_system')}</span>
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
          <span className="truncate">{t('app_shell.open_with_default_app')}</span>
        </button>
      )}
      {resourceUri && onCopyPath && (
        <>
          <div className="ov-menu-separator" />
          <button type="button" role="menuitem" className="ov-menu-item" data-testid="ctx-copy-name"
            onClick={() => invoke(() => {
              const name = formatResourceUriLocation(resourceUri).fileName;
              void navigator.clipboard?.writeText(name).catch(() => {});
            })}>
            <IconCopy size={13} />{t('menu.copy_name')}
          </button>
        </>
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
          <span className="truncate">
            {t('menu.copy_path')}
          </span>
        </button>
      )}

      {resourceUri && favorites && !favorites.previewUris.has(resourceUri) && (
        <button type="button" role="menuitem" className="ov-menu-item" data-testid="ctx-toggle-favorite"
          onClick={() => invoke(() => favorites.toggle(resourceUri))}>
          {t(favorites.uris.has(resourceUri) ? 'home.favorite_remove' : 'home.favorite_add')}
        </button>
      )}
      {ctrl?.openProperties && (
        <>
          <div className="ov-menu-separator" />
          <button type="button" role="menuitem" className="ov-menu-item" data-testid="ctx-properties"
            onClick={() => invoke(ctrl.openProperties!)}>
            {t(ctrl.propertiesLabelKey ?? 'menu.document_properties')}
          </button>
        </>
      )}
    </>
  );
}
