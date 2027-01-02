import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  MutableRefObject,
  RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  FileTypeBadgeIcon,
  IconAlwaysOnTop,
  IconArrowLeft,
  IconBrand,
  IconFileOpen,
  IconFolderOpen,
  IconHome,
  IconWinClose,
  IconWinMax,
  IconWinMin,
} from '../Icons';
import { ShellQuickTools } from './ShellQuickTools';
import { ShellTopMenubar, type ShellTopMenuId } from './ShellTopMenubar';
import type { DirectoryTab, ThemePreference } from '../../store/appStore';
import type { DocOpenResponse, RecentFileSummary } from '../../types/engine';
import { getEffectiveShortcut, type ShortcutOverrides } from '../../utils/customShortcuts';
import type { PropertiesCapability } from '../../viewers/propertiesCapability';
import type { ViewportFitAction, ZoomFitCapability } from '../../viewers/zoomFitCapability';
import { engineClient } from '../../services/engineClient';

export interface ShellTitleBarProps {
  zenMode: boolean;
  tabsLength: number;
  directoryTabsLength: number;
  shortcutOverrides: ShortcutOverrides;
  fileMenuOpen: boolean;
  viewMenuOpen: boolean;
  helpMenuOpen: boolean;
  openTopMenuName: ShellTopMenuId | null;
  setTopMenu: (next: ShellTopMenuId | null) => void;
  stepOpenTopMenu: (current: ShellTopMenuId, dir: -1 | 1) => void;
  handleMenubarKeyDown: (e: ReactKeyboardEvent, index: number) => void;
  activeMenubarIndex: number;
  onMenubarFocusIndex: (index: number) => void;
  menubarButtonsRef: MutableRefObject<Array<HTMLButtonElement | null>>;
  fileMenuWrapRef: RefObject<HTMLDivElement | null>;
  viewMenuWrapRef: RefObject<HTMLDivElement | null>;
  helpMenuWrapRef: RefObject<HTMLDivElement | null>;
  fileMenuRef: RefObject<HTMLDivElement | null>;
  viewMenuRef: RefObject<HTMLDivElement | null>;
  helpMenuRef: RefObject<HTMLDivElement | null>;
  recordRecentFiles: boolean;
  recentFilesMenu: RecentFileSummary[];
  hasClosedDirectoryTabs: boolean;
  hasClosedTabs: boolean;
  focusedTab: DocOpenResponse | null;
  focusedDirectoryTab: DirectoryTab | null;
  focusedPane: 'primary' | 'secondary';
  primaryPaneTitle: string;
  secondaryPaneTitle: string;
  focusedDirty?: boolean;
  activeLocation: { fullPath: string; fileName: string; directory: string } | null;
  focusedDocSourceAlive: boolean;
  folderLabel: string;
  hasPreviousLocation: boolean;
  isHomeForeground: boolean;
  activePropertiesCap: PropertiesCapability | null;
  activeZoomFitCap?: ZoomFitCapability | null;
  alwaysOnTop: boolean;
  themePreference: ThemePreference;
  snapshotShortcut: string;
  updateVersion?: string;
  closeActiveTab?: () => void;
  onPreviousLocation: () => void;
  onGoHome: () => void;
  onPickFiles: () => void;
  onPickDirectory: () => void;
  onNewDraft: () => void;
  onOpenNotesCanvas: () => void;
  onOpenNotesBeside?: () => void;
  onOpenUri: (uri: string) => void;
  onClearRecentFiles: () => void;
  onReopenClosedTab: () => void;
  onReopenDirectory: () => void;
  onReloadTab: (docId: number) => void;
  onViewportFit: (action: ViewportFitAction) => void;
  onOpenSettings: () => void;
  onQuit: () => void;
  onToggleZenMode: () => void;
  onToggleAlwaysOnTop: () => void;
  onThemeChange: (theme: ThemePreference) => void;
  onOpenShortcuts: () => void;
  onOpenPalette: () => void;
  onOpenAbout: () => void;
  onOpenFileContextMenu: (e: ReactMouseEvent, uri: string, docId: number) => void;
  onReturnToFolder: () => void;
  onSnapshot: () => void;
  onWindowClose: () => void;
}

export function ShellTitleBar({
  zenMode,
  tabsLength,
  directoryTabsLength,
  shortcutOverrides,
  fileMenuOpen,
  viewMenuOpen,
  helpMenuOpen,
  openTopMenuName,
  setTopMenu,
  stepOpenTopMenu,
  handleMenubarKeyDown,
  activeMenubarIndex,
  onMenubarFocusIndex,
  menubarButtonsRef,
  fileMenuWrapRef,
  viewMenuWrapRef,
  helpMenuWrapRef,
  fileMenuRef,
  viewMenuRef,
  helpMenuRef,
  recordRecentFiles,
  recentFilesMenu,
  hasClosedDirectoryTabs,
  hasClosedTabs,
  focusedTab,
  focusedDirectoryTab,
  focusedPane,
  primaryPaneTitle,
  secondaryPaneTitle,
  focusedDirty = false,
  activeLocation,
  focusedDocSourceAlive,
  folderLabel,
  hasPreviousLocation,
  isHomeForeground,
  activePropertiesCap,
  activeZoomFitCap,
  alwaysOnTop,
  themePreference,
  snapshotShortcut,
  updateVersion,
  closeActiveTab,
  onPreviousLocation,
  onGoHome,
  onPickFiles,
  onPickDirectory,
  onNewDraft,
  onOpenNotesCanvas,
  onOpenNotesBeside,
  onOpenUri,
  onClearRecentFiles,
  onReopenClosedTab,
  onReopenDirectory,
  onReloadTab,
  onViewportFit,
  onOpenSettings,
  onQuit,
  onToggleZenMode,
  onToggleAlwaysOnTop,
  onThemeChange,
  onOpenShortcuts,
  onOpenPalette,
  onOpenAbout,
  onOpenFileContextMenu,
  onReturnToFolder,
  onSnapshot,
  onWindowClose,
}: ShellTitleBarProps) {
  const { t } = useTranslation('common');

  return (
    <header
      data-testid="app-titlebar"
      className={`relative z-30 flex h-9 shrink-0 items-center gap-0.5 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-2 md:gap-1.5 ${
        zenMode ? 'hidden' : ''
      }`}
    >
      <div data-testid="common-menu-group" className="flex shrink-0 items-center gap-1">
        <span className="inline-flex shrink-0 items-center gap-1.5 pe-0.5 text-xs font-semibold tracking-tight text-[var(--ov-fg)]">
          <IconBrand size={16} className="shrink-0" />
          {!tabsLength && !directoryTabsLength && <span>{t('app.name')}</span>}
        </span>

        {/* Top-Level Application Menubar (File / View / Help) */}
        <ShellTopMenubar
          shortcutOverrides={shortcutOverrides}
          fileMenuOpen={fileMenuOpen}
          viewMenuOpen={viewMenuOpen}
          helpMenuOpen={helpMenuOpen}
          openTopMenuName={openTopMenuName}
          setTopMenu={setTopMenu}
          stepOpenTopMenu={stepOpenTopMenu}
          handleMenubarKeyDown={handleMenubarKeyDown}
          activeMenubarIndex={activeMenubarIndex}
          onMenubarFocusIndex={onMenubarFocusIndex}
          menubarButtonsRef={menubarButtonsRef}
          fileMenuWrapRef={fileMenuWrapRef}
          viewMenuWrapRef={viewMenuWrapRef}
          helpMenuWrapRef={helpMenuWrapRef}
          fileMenuRef={fileMenuRef}
          viewMenuRef={viewMenuRef}
          helpMenuRef={helpMenuRef}
          recordRecentFiles={recordRecentFiles}
          recentFiles={recentFilesMenu}
          onReopenDirectory={hasClosedDirectoryTabs ? onReopenDirectory : undefined}
          activeTab={focusedTab}
          directoryActive={focusedDirectoryTab !== null}
          propertiesCap={activePropertiesCap ?? undefined}
          zoomFitCap={activeZoomFitCap ?? undefined}
          onViewportFit={onViewportFit}
          onCloseActiveTab={closeActiveTab}
          zenMode={zenMode}
          alwaysOnTop={alwaysOnTop}
          themePreference={themePreference}
          onPickFiles={onPickFiles}
          onPickDirectory={onPickDirectory}
          onNewDraft={onNewDraft}
          onOpenNotesCanvas={onOpenNotesCanvas}
          onOpenNotesBeside={onOpenNotesBeside}
          onOpenUri={onOpenUri}
          onClearRecentFiles={onClearRecentFiles}
          onReopenClosedTab={hasClosedTabs ? onReopenClosedTab : undefined}
          onReloadTab={onReloadTab}
          onOpenSettings={onOpenSettings}
          onQuit={onQuit}
          onToggleZenMode={onToggleZenMode}
          onToggleAlwaysOnTop={onToggleAlwaysOnTop}
          onThemeChange={onThemeChange}
          onOpenShortcuts={onOpenShortcuts}
          onOpenPalette={onOpenPalette}
          onOpenAbout={onOpenAbout}
        />
      </div>

      <div className="ov-divider" />
      <div data-testid="shell-navigation" className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          data-testid="shell-previous-location-btn"
          title={t('explorer.previous_location')}
          aria-label={t('explorer.previous_location')}
          disabled={!hasPreviousLocation}
          onClick={onPreviousLocation}
          className="ov-btn-ghost ov-shell-tool disabled:opacity-40"
        >
          <IconArrowLeft size={16} className="rtl:rotate-180" />
        </button>
        {(tabsLength > 0 || directoryTabsLength > 0) && (
          <button
            type="button"
            data-testid="shell-home-btn"
            title={t('app_shell.home_tooltip')}
            aria-label={t('app_shell.home_tooltip')}
            aria-current={isHomeForeground ? 'page' : undefined}
            onClick={onGoHome}
            className={`ov-btn-ghost ov-shell-tool ${isHomeForeground ? 'ov-btn-ghost-active' : ''}`}
          >
            <IconHome size={16} />
          </button>
        )}
        <button
          type="button"
          data-testid="shell-open-file-btn"
          title={`${t('toolbar.open_file')} (${getEffectiveShortcut('open_file', shortcutOverrides)})`}
          aria-label={t('toolbar.open_file')}
          onClick={onPickFiles}
          className="ov-btn-ghost ov-shell-tool"
        >
          <IconFileOpen size={16} />
          <span className="hidden lg:inline">{t('toolbar.open_file')}</span>
        </button>
      </div>

      {/* Center: Active File Path (shrinks gracefully) + Window Drag Region */}
      <div className="flex h-full min-w-0 flex-1 items-center gap-1.5">
        {focusedDirectoryTab && (
          <span data-testid="titlebar-directory" className="min-w-0 truncate text-xs font-medium text-[var(--ov-fg)]">
            {focusedPane === 'secondary' ? secondaryPaneTitle : primaryPaneTitle}
          </span>
        )}
        {focusedTab && activeLocation && (
          <div
            onContextMenu={(e) => onOpenFileContextMenu(e, focusedTab.uri, focusedTab.doc_id)}
            className="flex min-w-0 items-center gap-1.5 overflow-hidden text-xs"
          >
            <div className="hidden shrink-0 items-center gap-1.5 md:flex">
              <div className="ov-divider" />
              <FileTypeBadgeIcon
                ext={focusedTab.metadata.mime_or_ext}
                viewerKind={focusedTab.viewer_kind}
                size={13}
              />
            </div>
            <span
              data-testid="titlebar-filename"
              title={recordRecentFiles ? activeLocation.fullPath : activeLocation.fileName}
              className="min-w-0 truncate font-medium text-[var(--ov-fg)]"
            >
              {activeLocation.fileName}
            </span>
            {focusedDirty && (
              <span
                data-testid="titlebar-dirty-dot"
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ov-log-warn)]"
              />
            )}
            {focusedTab.uri.startsWith('file:') && (
              <button
                type="button"
                data-testid={focusedDocSourceAlive ? 'shell-return-to-source-btn' : 'shell-locate-btn'}
                aria-label={folderLabel}
                title={`${folderLabel} (${getEffectiveShortcut('return_to_folder', shortcutOverrides)})`}
                onClick={onReturnToFolder}
                className="ov-btn-ghost ov-shell-tool"
              >
                <IconFolderOpen size={16} />
                <span className="hidden xl:inline">{focusedDocSourceAlive ? t('explorer.back_to_folder') : folderLabel}</span>
              </button>
            )}
            {/* Only use leftover space for the path, so subpixel shrinking cannot elide the filename. */}
            {recordRecentFiles && activeLocation.directory && (
              <span
                data-testid="titlebar-filepath"
                title={activeLocation.fullPath}
                className="hidden min-w-0 grow basis-0 shrink-[999] truncate text-[11px] text-[var(--ov-muted)] lg:block"
              >
                {activeLocation.directory}
              </span>
            )}
          </div>
        )}

        {/* Window Drag Area (Double-click to Maximize/Restore) */}
        <div
          data-tauri-drag-region
          onDoubleClick={() => void engineClient.windowToggleMaximize()}
          className="h-full min-w-12 flex-1"
        />
      </div>

      {/* Right: Quick Action Toolbar (separate ARIA role from menubar) + Native Window Controls */}
      <div className="flex shrink-0 items-center gap-0.5">
        <ShellQuickTools
          snapshotShortcut={snapshotShortcut}
          shortcutOverrides={shortcutOverrides}
          updateVersion={updateVersion}
          onSnapshot={onSnapshot}
          onPalette={() => {
            setTopMenu(null);
            onOpenPalette();
          }}
          onSettings={() => {
            setTopMenu(null);
            onOpenSettings();
          }}
        />
        <div className="ov-divider mx-1.5" />

        {/* Frameless Native Window Controls */}
        <button
          type="button"
          data-testid="titlebar-pin-window-btn"
          title={t(alwaysOnTop ? 'app_shell.always_on_top_disable' : 'app_shell.always_on_top')}
          aria-label={t(alwaysOnTop ? 'app_shell.always_on_top_disable' : 'app_shell.always_on_top')}
          aria-pressed={alwaysOnTop}
          onClick={onToggleAlwaysOnTop}
          className={`inline-flex h-8 w-8 items-center justify-center rounded transition-colors ${
            alwaysOnTop
              ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]'
              : 'text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]'
          }`}
        >
          <IconAlwaysOnTop size={16} />
        </button>
        <button
          type="button"
          title={t('app_shell.window_minimize')}
          aria-label={t('app_shell.window_minimize')}
          onClick={() => void engineClient.windowMinimize()}
          className="inline-flex h-8 w-8 items-center justify-center rounded text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
        >
          <IconWinMin />
        </button>
        <button
          type="button"
          title={t('app_shell.window_maximize')}
          aria-label={t('app_shell.window_maximize')}
          onClick={() => void engineClient.windowToggleMaximize()}
          className="inline-flex h-8 w-8 items-center justify-center rounded text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
        >
          <IconWinMax />
        </button>
        <button
          type="button"
          title={t('app_shell.window_close')}
          aria-label={t('app_shell.window_close')}
          onClick={onWindowClose}
          className="inline-flex h-8 w-8 items-center justify-center rounded text-[var(--ov-muted)] transition-colors hover:bg-rose-500/90 hover:text-white"
        >
          <IconWinClose />
        </button>
      </div>
    </header>
  );
}
