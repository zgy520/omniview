import { createContext, useContext } from 'react';
import { formatResourceUriLocation } from '../utils/resourceUri';
import { propertiesCapability } from '../viewers/propertiesCapability';
import { isNonFileViewUri } from '../viewers/viewRegistry';
import { useTranslation } from 'react-i18next';
import { displayViewOrder, useAppStore, type DirectoryTab, type ViewRef } from '../store/appStore';
import { getEffectiveShortcut, type CustomShortcutActionId, type ShortcutOverrides } from '../utils/customShortcuts';
import {
  IconCopy,
  IconExternalLink,
  IconFolderOpen,
  IconRotateCw,
  IconInfo,
  IconStar,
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
  viewId?: string;
}

export const FileFavorites = createContext<{
  uris: ReadonlySet<string>;
  toggle: (uri: string) => void;
  shortcuts: ShortcutOverrides;
  previewUris: ReadonlySet<string>;
} | null>(null);

interface FileContextMenuActionsProps extends ViewerFileContextActions {
  shortcutOverrides?: ShortcutOverrides;
  onAfterAction?: () => void;
  testIds?: {
    reload?: string;
    reveal?: string;
    openDefault?: string;
    copyPath?: string;
  };
}

export function copyFileName(uri: string) {
  void navigator.clipboard?.writeText(formatResourceUriLocation(uri).fileName).catch(() => {});
}

export function FileContextMenuActions({
  resourceUri,
  docId,
  viewId,
  onReload,
  onRevealInFolder,
  onOpenWithDefaultApp,
  onCopyPath,
  shortcutOverrides,
  onAfterAction,
  testIds,
}: FileContextMenuActionsProps) {
  const { t } = useTranslation('common');

  const favorites = useContext(FileFavorites);
  if (resourceUri && isNonFileViewUri(resourceUri)) return null;
  const resolvedViewId =
    viewId ??
    (docId !== undefined
      ? (useAppStore.getState().viewBindings[docId]?.viewId ?? `document:${docId}`)
      : undefined);
  const propsCap = propertiesCapability(resolvedViewId);
  const overrides = shortcutOverrides ?? favorites?.shortcuts ?? {};

  function item(id: CustomShortcutActionId, testId: string | undefined, label: string,
    Icon: typeof IconCopy, run: () => void) {
    const shortcut = getEffectiveShortcut(id, overrides);
    return (
      <button type="button" role="menuitem" data-testid={testId} className="ov-menu-item ov-menu-item-icon"
        aria-keyshortcuts={shortcut?.replace(/^Ctrl\+/, 'Control+') || undefined}
        onClick={() => { onAfterAction?.(); run(); }}>
        <Icon size={13} className="shrink-0 text-[var(--ov-muted)]" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </button>
    );
  }

  return (
    <>
      <div className="ov-menu-separator" />
      {onOpenWithDefaultApp && item('open_default', testIds?.openDefault,
        t('app_shell.open_with_default_app'), IconExternalLink, onOpenWithDefaultApp)}
      {item('reveal_file', testIds?.reveal, t('menu.reveal_folder_short'), IconFolderOpen, onRevealInFolder)}
      {onCopyPath && <div className="ov-menu-separator" />}
      {onCopyPath && item('copy_path', testIds?.copyPath, t('menu.copy_path_short'), IconCopy, onCopyPath)}
      {resourceUri && onCopyPath && item('copy_name', 'ctx-copy-name',
        t('menu.copy_name'), IconCopy, () => copyFileName(resourceUri))}
      <div className="ov-menu-separator" />
      {onReload && item('reload_tab', testIds?.reload, t('app_shell.reload_file'), IconRotateCw, onReload)}
      {resourceUri && favorites && !favorites.previewUris.has(resourceUri) &&
        item('toggle_favorite', 'ctx-toggle-favorite',
          t(favorites.uris.has(resourceUri) ? 'home.favorite_remove' : 'home.favorite_add'),
          IconStar, () => favorites.toggle(resourceUri))}
      {propsCap?.openProperties && item('properties', 'ctx-properties',
        t(propsCap.propertiesLabelKey ?? 'menu.document_properties'), IconInfo, propsCap.openProperties)}
    </>
  );
}
