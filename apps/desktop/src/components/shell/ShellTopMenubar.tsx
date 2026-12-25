import type {
  KeyboardEvent as ReactKeyboardEvent,
  MutableRefObject,
  RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  IconAlwaysOnTop,
  IconChevronRight,
  IconCommand,
  IconInfo,
  IconKeyboard,
  IconSettings,
} from '../Icons';
import {
  computeTabCloseAvailability,
  FileContextMenuActions,
} from '../FileContextMenuActions';
import type { DirectoryTab, ThemePreference, ViewRef } from '../../store/appStore';
import type { DocOpenResponse, RecentFileSummary } from '../../types/engine';
import { handleMenuKeyDown } from '../../utils/focusTrap';
import { getEffectiveShortcut, type ShortcutOverrides } from '../../utils/customShortcuts';
import { formatResourceUriLocation } from '../../utils/resourceUri';
import { THEME_SWATCHES } from '../../utils/themeSwatches';
import { emitZoomFeedback, getViewportFitController, type ViewportFitController } from '../../utils/viewportFitRegistry';
import { collectViewerCommands } from '../../utils/commandRegistry';

export type ShellTopMenuId = 'file' | 'view' | 'help';

export interface ShellTopMenubarProps {
  fileMenuOpen: boolean;
  viewMenuOpen: boolean;
  helpMenuOpen: boolean;
  openTopMenuName: ShellTopMenuId | null;
  recentSubmenuOpen: boolean;
  setRecentSubmenuOpen: (next: boolean | ((prev: boolean) => boolean)) => void;
  setTopMenu: (next: ShellTopMenuId | null) => void;
  stepOpenTopMenu: (current: ShellTopMenuId, dir: -1 | 1) => void;
  handleMenubarKeyDown: (e: ReactKeyboardEvent, index: number) => void;
  activeMenubarIndex?: number;
  onMenubarFocusIndex?: (index: number) => void;
  menubarButtonsRef: MutableRefObject<Array<HTMLButtonElement | null>>;
  fileMenuWrapRef: RefObject<HTMLDivElement | null>;
  viewMenuWrapRef: RefObject<HTMLDivElement | null>;
  helpMenuWrapRef: RefObject<HTMLDivElement | null>;
  fileMenuRef: RefObject<HTMLDivElement | null>;
  viewMenuRef: RefObject<HTMLDivElement | null>;
  helpMenuRef: RefObject<HTMLDivElement | null>;
  recentTriggerRef: RefObject<HTMLButtonElement | null>;
  recentSubmenuRef: RefObject<HTMLDivElement | null>;
  recordRecentFiles: boolean;
  recentFiles: RecentFileSummary[];
  closedTabUrisCount: number;
  tabs: DocOpenResponse[];
  directoryTabs?: DirectoryTab[];
  viewOrder?: ViewRef[];
  activeTab: DocOpenResponse | null;
  directoryActive?: boolean;
  documentMenuController?: ViewportFitController;
  activeLocationFullPath: string | null;
  pinnedDocIds: number[];
  pathCopied: boolean;
  zenMode: boolean;
  alwaysOnTop: boolean;
  themePreference: ThemePreference;
  onPickFiles: () => void;
  onPickDirectory?: () => void;
  onNewDraft?: () => void;
  onOpenNotesCanvas?: () => void;
  onOpenUri: (uri: string) => void;
  onClearRecentFiles: () => void;
  onReopenClosedTab: () => void;
  onGoHome: () => void;
  onReloadTab: (docId: number) => void;
  onRevealInFolder: (uri: string) => void;
  onOpenWithDefaultApp: (uri: string) => void;
  onCopyFilePath: (fullPath: string) => void;
  onTogglePinTab: (docId: number) => void;
  onDuplicateTab?: (docId: number) => void;
  onDuplicateInSplit?: (docId: number) => void;
  onCloseTab: (docId: number) => void;
  onCloseTabsToRight: (docId: number) => void;
  onCloseOtherTabs: (docId: number) => void;
  onCloseAllTabs: () => void;
  onOpenSettings: () => void;
  onQuit: () => void;
  onToggleZenMode: () => void;
  onToggleAlwaysOnTop: () => void;
  onThemeChange: (theme: ThemePreference) => void;
  onOpenShortcuts: () => void;
  onOpenPalette: () => void;
  shortcutOverrides?: ShortcutOverrides;
  onOpenAbout: () => void;
}

export function ShellTopMenubar({
  fileMenuOpen,
  viewMenuOpen,
  helpMenuOpen,
  openTopMenuName,
  recentSubmenuOpen,
  setRecentSubmenuOpen,
  setTopMenu,
  stepOpenTopMenu,
  handleMenubarKeyDown,
  activeMenubarIndex = 0,
  onMenubarFocusIndex,
  menubarButtonsRef,
  fileMenuWrapRef,
  viewMenuWrapRef,
  helpMenuWrapRef,
  fileMenuRef,
  viewMenuRef,
  helpMenuRef,
  recentTriggerRef,
  recentSubmenuRef,
  recordRecentFiles,
  recentFiles,
  closedTabUrisCount,
  tabs,
  directoryTabs,
  viewOrder,
  activeTab,
  directoryActive,
  documentMenuController,
  activeLocationFullPath,
  pinnedDocIds,
  pathCopied,
  zenMode,
  alwaysOnTop,
  themePreference,
  onPickFiles,
  onPickDirectory,
  onNewDraft,
  onOpenNotesCanvas,
  onOpenUri,
  onClearRecentFiles,
  onReopenClosedTab,
  onGoHome,
  onReloadTab,
  onRevealInFolder,
  onOpenWithDefaultApp,
  onCopyFilePath,
  onTogglePinTab,
  onDuplicateTab,
  onDuplicateInSplit,
  onCloseTab,
  onCloseTabsToRight,
  onCloseOtherTabs,
  onCloseAllTabs,
  onOpenSettings,
  onQuit,
  onToggleZenMode,
  onToggleAlwaysOnTop,
  onThemeChange,
  onOpenShortcuts,
  onOpenPalette,
  shortcutOverrides = {},
  onOpenAbout,
}: ShellTopMenubarProps) {
  const { t } = useTranslation('common');

  const invokeDocumentAction = (action: 'print' | 'openProperties' | 'zoomIn' | 'zoomOut' | 'resetZoom') => {
    // Resolve again on invocation: a pane may have changed its presentation
    // policy or unmounted since the menu opened.
    const controller = getViewportFitController(activeTab?.doc_id ?? null);
    if (!controller?.[action]) return;
    if (action === 'print' && controller.isPrinting?.()) return;
    setTopMenu(null);
    controller[action]();
    if (action === 'zoomIn' || action === 'zoomOut' || action === 'resetZoom') {
      const display = controller.getZoomLabel?.();
      if (display) emitZoomFeedback(display);
    }
  };

  return (
    <div
      data-testid="app-menubar"
      role="menubar"
      aria-label={t('menu.common_group')}
      className="flex shrink-0 items-center gap-0.5"
    >
      {/* File Menu */}
      <div ref={fileMenuWrapRef} className="relative">
        <button
          ref={(el) => {
            menubarButtonsRef.current[0] = el;
          }}
          type="button"
          role="menuitem"
          tabIndex={activeMenubarIndex === 0 ? 0 : -1}
          aria-haspopup="menu"
          aria-expanded={fileMenuOpen}
          onFocus={() => onMenubarFocusIndex?.(0)}
          onKeyDown={(e) => handleMenubarKeyDown(e, 0)}
          onPointerEnter={() => {
            if (openTopMenuName !== null && openTopMenuName !== 'file') {
              setTopMenu('file');
            }
          }}
          onClick={() => setTopMenu(fileMenuOpen ? null : 'file')}
          className={`ov-btn-ghost ${fileMenuOpen ? 'ov-btn-ghost-active' : ''}`}
        >
          <span>{t('menu.file')}</span>
        </button>

        {fileMenuOpen && (
          <div
            ref={fileMenuRef}
            role="menu"
            aria-label={t('menu.file')}
            onKeyDown={(e) => {
              if (recentSubmenuOpen) return;
              handleMenuKeyDown(e.currentTarget, e, (dir) => stepOpenTopMenu('file', dir));
            }}
            data-testid="file-menu-popover"
            className="ov-popover absolute start-0 top-full z-40 mt-1 flex w-64 flex-col rounded-lg p-1 text-xs"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setTopMenu(null);
                onPickFiles();
              }}
              className="ov-menu-item justify-between"
            >
              <span>{t('toolbar.open_file')}</span>
              <kbd className="ov-kbd">{getEffectiveShortcut('open_file', shortcutOverrides)}</kbd>
            </button>

            {onPickDirectory && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setTopMenu(null);
                  onPickDirectory();
                }}
                className="ov-menu-item justify-between"
              >
                <span>{t('explorer.open_folder')}</span>
              </button>
            )}

            {(onNewDraft || onOpenNotesCanvas) && <div className="ov-menu-separator" />}

            {onNewDraft && (
              <button
                type="button"
                role="menuitem"
                data-testid="file-menu-new-draft-btn"
                onClick={() => {
                  setTopMenu(null);
                  onNewDraft();
                }}
                className="ov-menu-item justify-between gap-3"
              >
                <span className="min-w-0 truncate">{t('editor.new_draft')}</span>
                <kbd className="ov-kbd shrink-0">Ctrl+N</kbd>
              </button>
            )}

            {onOpenNotesCanvas && (
              <button
                type="button"
                role="menuitem"
                data-testid="file-menu-open-notes-btn"
                onClick={() => {
                  setTopMenu(null);
                  onOpenNotesCanvas();
                }}
                className="ov-menu-item justify-between gap-3"
              >
                <span className="min-w-0 truncate">{t('notes.open_canvas')}</span>
                {!directoryActive && <kbd className="ov-kbd shrink-0">Ctrl+Shift+N</kbd>}
              </button>
            )}

            {(() => {
              if (!activeTab) return null;
              const cmds = collectViewerCommands(activeTab.doc_id);
              const saveCmd = cmds.find((c) => c.id === 'editor.save');
              const saveAsCmd = cmds.find((c) => c.id === 'editor.save_as');
              if (!saveCmd && !saveAsCmd) return null;
              return (
                <>
                  <div className="ov-menu-separator" />
                  {saveCmd && (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="file-menu-save-btn"
                      onClick={() => {
                        setTopMenu(null);
                        saveCmd.run();
                      }}
                      className="ov-menu-item justify-between gap-3"
                    >
                      <span className="min-w-0 truncate">{saveCmd.label}</span>
                      <kbd className="ov-kbd shrink-0">Ctrl+S</kbd>
                    </button>
                  )}
                  {saveAsCmd && (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="file-menu-save-as-btn"
                      onClick={() => {
                        setTopMenu(null);
                        saveAsCmd.run();
                      }}
                      className="ov-menu-item justify-between gap-3"
                    >
                      <span className="min-w-0 truncate">{saveAsCmd.label}</span>
                      <kbd className="ov-kbd shrink-0">Ctrl+Shift+S</kbd>
                    </button>
                  )}
                </>
              );
            })()}

            {recordRecentFiles && (
              <div
                className="relative"
                onPointerEnter={() => setRecentSubmenuOpen(true)}
                onPointerLeave={() => setRecentSubmenuOpen(false)}
              >
                <button
                  ref={recentTriggerRef}
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={recentSubmenuOpen}
                  data-testid="file-menu-recent-btn"
                  onClick={() => setRecentSubmenuOpen((o) => !o)}
                  onKeyDown={(e) => {
                    const rtl = document.documentElement.dir === 'rtl';
                    const openKey = rtl ? 'ArrowLeft' : 'ArrowRight';
                    if (e.key === openKey) {
                      e.preventDefault();
                      e.stopPropagation();
                      setRecentSubmenuOpen(true);
                    }
                  }}
                  className={`ov-menu-item justify-between gap-2 ${
                    recentSubmenuOpen ? 'ov-menu-item-active' : ''
                  }`}
                >
                  <span className="min-w-0 truncate">{t('menu.recent_files')}</span>
                  <IconChevronRight size={12} className="shrink-0 opacity-70" />
                </button>

                {recentSubmenuOpen && (
                  <div
                    ref={recentSubmenuRef}
                    role="menu"
                    aria-label={t('menu.recent_files')}
                    data-testid="file-menu-recent-submenu"
                    onKeyDown={(e) => {
                      const rtl = document.documentElement.dir === 'rtl';
                      const closeKey = rtl ? 'ArrowRight' : 'ArrowLeft';
                      if (e.key === closeKey) {
                        e.preventDefault();
                        e.stopPropagation();
                        setRecentSubmenuOpen(false);
                        recentTriggerRef.current?.focus({ preventScroll: true });
                        return;
                      }
                      e.stopPropagation();
                      handleMenuKeyDown(e.currentTarget, e);
                    }}
                    className="ov-popover absolute start-full top-0 z-50 ms-1 flex max-h-80 w-64 flex-col overflow-y-auto rounded-lg p-1 text-xs"
                  >
                    {recentFiles.length === 0 ? (
                      <button
                        type="button"
                        role="menuitem"
                        disabled
                        data-testid="file-menu-recent-empty"
                        className="ov-menu-item"
                      >
                        {t('menu.recent_empty')}
                      </button>
                    ) : (
                      <>
                        {recentFiles.slice(0, 10).map((item) => {
                          const loc = formatResourceUriLocation(
                            item.local_uri,
                            item.display_name,
                          );
                          return (
                            <button
                              key={item.file_id}
                              type="button"
                              role="menuitem"
                              title={loc.fullPath}
                              onClick={() => {
                                setTopMenu(null);
                                onOpenUri(item.local_uri);
                              }}
                              className="ov-menu-item flex-col items-start gap-0.5"
                            >
                              <span className="w-full truncate font-medium">
                                {loc.fileName}
                              </span>
                              {loc.directory && (
                                <span className="w-full truncate font-mono text-[10px] text-[var(--ov-muted)]">
                                  {loc.directory}
                                </span>
                              )}
                            </button>
                          );
                        })}
                        <div className="ov-menu-separator" />
                        <button
                          type="button"
                          role="menuitem"
                          data-testid="file-menu-clear-recent-btn"
                          onClick={() => {
                            setTopMenu(null);
                            onClearRecentFiles();
                          }}
                          className="ov-menu-item ov-menu-item-danger"
                        >
                          {t('menu.clear_recent')}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}

            {closedTabUrisCount > 0 && (
              <button
                type="button"
                role="menuitem"
                data-testid="file-menu-reopen-closed-btn"
                onClick={onReopenClosedTab}
                className="ov-menu-item justify-between gap-3"
              >
                <span className="min-w-0 truncate">{t('app_shell.reopen_closed_tab')}</span>
                <kbd className="ov-kbd shrink-0">{getEffectiveShortcut('reopen_closed_tab', shortcutOverrides)}</kbd>
              </button>
            )}

            {(tabs.length > 0 || directoryActive) && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setTopMenu(null);
                  onGoHome();
                }}
                className="ov-menu-item"
              >
                {t('app_shell.home_tooltip')}
              </button>
            )}

            {documentMenuController?.print && (
              <button type="button" role="menuitem" data-testid="file-menu-print-btn"
                className="ov-menu-item justify-between gap-3"
                disabled={documentMenuController.isPrinting?.() ?? false}
                onClick={() => invokeDocumentAction('print')}>
                <span className="min-w-0 truncate">{t('menu.print')}</span>
                <kbd className="ov-kbd">Ctrl+P</kbd>
              </button>
            )}
            {documentMenuController?.openProperties && (
              <button type="button" role="menuitem" data-testid="file-menu-properties-btn"
                className="ov-menu-item justify-between gap-3" onClick={() => invokeDocumentAction('openProperties')}>
                <span className="min-w-0 truncate">{t(documentMenuController.propertiesLabelKey ?? 'menu.document_properties')}</span>
                <kbd className="ov-kbd">Alt+Enter</kbd>
              </button>
            )}

            {activeTab && activeLocationFullPath !== null && (
              <>
                <div className="ov-menu-separator" />
                {(() => {
                  const avail = computeTabCloseAvailability(
                    tabs,
                    activeTab.doc_id,
                    pinnedDocIds,
                    { directoryTabs, viewOrder },
                  );
                  return (
                    <FileContextMenuActions
                      resourceUri={activeTab.uri}
                      shortcutOverrides={shortcutOverrides}
                      onReload={() => {
                        setTopMenu(null);
                        onReloadTab(activeTab.doc_id);
                      }}
                      onRevealInFolder={() => {
                        setTopMenu(null);
                        onRevealInFolder(activeTab.uri);
                      }}
                      onOpenWithDefaultApp={() => {
                        setTopMenu(null);
                        onOpenWithDefaultApp(activeTab.uri);
                      }}
                      onCopyPath={() => onCopyFilePath(activeLocationFullPath)}
                      pathCopied={pathCopied}
                      showCloseShortcut
                      isPinned={avail.isPinned}
                      onTogglePin={() => {
                        setTopMenu(null);
                        onTogglePinTab(activeTab.doc_id);
                      }}
                      onDuplicateTab={
                        onDuplicateTab
                          ? () => {
                              setTopMenu(null);
                              onDuplicateTab(activeTab.doc_id);
                            }
                          : undefined
                      }
                      onDuplicateInSplit={
                        onDuplicateInSplit
                          ? () => {
                              setTopMenu(null);
                              onDuplicateInSplit(activeTab.doc_id);
                            }
                          : undefined
                      }
                      onCloseTab={() => {
                        setTopMenu(null);
                        onCloseTab(activeTab.doc_id);
                      }}
                      onCloseTabsToRight={
                        avail.hasClosableRight
                          ? () => {
                              setTopMenu(null);
                              onCloseTabsToRight(activeTab.doc_id);
                            }
                          : undefined
                      }
                      onCloseOtherTabs={
                        avail.hasClosableOther
                          ? () => {
                              setTopMenu(null);
                              onCloseOtherTabs(activeTab.doc_id);
                            }
                          : undefined
                      }
                      onCloseAllTabs={
                        avail.hasClosableAny
                          ? () => {
                              setTopMenu(null);
                              onCloseAllTabs();
                            }
                          : undefined
                      }
                      testIds={{
                        reload: 'file-menu-reload-btn',
                        openDefault: 'file-menu-open-default-btn',
                        togglePin: 'file-menu-pin-tab-btn',
                        duplicateTab: 'file-menu-duplicate-tab-btn',
                        duplicateInSplit: 'file-menu-duplicate-split-btn',
                        closeTabsToRight: 'file-menu-close-right-btn',
                      }}
                    />
                  );
                })()}
              </>
            )}

            <div className="ov-menu-separator" />
            <button
              type="button"
              role="menuitem"
              data-testid="file-menu-settings-btn"
              onClick={() => {
                setTopMenu(null);
                onOpenSettings();
              }}
              className="ov-menu-item justify-between gap-3"
            >
              <span className="flex min-w-0 items-center gap-2">
                <IconSettings size={13} className="shrink-0 text-[var(--ov-muted)]" />
                <span className="truncate">{t('menu.settings')}</span>
              </span>
              <kbd className="ov-kbd shrink-0">{getEffectiveShortcut('open_settings', shortcutOverrides)}</kbd>
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="file-menu-quit-btn"
              onClick={() => {
                setTopMenu(null);
                onQuit();
              }}
              className="ov-menu-item ov-menu-item-danger"
            >
              {t('menu.quit')}
            </button>
          </div>
        )}
      </div>

      {/* View Menu (Zen Mode, Always on Top, Quick Theme Switch) */}
      <div ref={viewMenuWrapRef} className="relative">
        <button
          ref={(el) => {
            menubarButtonsRef.current[1] = el;
          }}
          type="button"
          role="menuitem"
          tabIndex={activeMenubarIndex === 1 ? 0 : -1}
          aria-haspopup="menu"
          aria-expanded={viewMenuOpen}
          onFocus={() => onMenubarFocusIndex?.(1)}
          onKeyDown={(e) => handleMenubarKeyDown(e, 1)}
          onPointerEnter={() => {
            if (openTopMenuName !== null && openTopMenuName !== 'view') {
              setTopMenu('view');
            }
          }}
          onClick={() => setTopMenu(viewMenuOpen ? null : 'view')}
          className={`ov-btn-ghost ${viewMenuOpen ? 'ov-btn-ghost-active' : ''}`}
        >
          <span>{t('menu.view')}</span>
        </button>

        {viewMenuOpen && (
          <div
            ref={viewMenuRef}
            role="menu"
            aria-label={t('menu.view')}
            onKeyDown={(e) =>
              handleMenuKeyDown(e.currentTarget, e, (dir) => stepOpenTopMenu('view', dir))
            }
            data-testid="view-menu-popover"
            className="ov-popover absolute start-0 top-full z-40 mt-1 flex w-56 flex-col gap-0.5 rounded-lg p-1 text-xs"
          >
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={zenMode}
              disabled={!activeTab}
              data-testid="view-menu-zen-btn"
              onClick={() => {
                setTopMenu(null);
                onToggleZenMode();
              }}
              className={`ov-menu-item justify-between gap-3 ${zenMode ? 'ov-menu-item-active' : ''}`}
            >
              <span className="min-w-0 truncate">{t('app_shell.zen_mode')}</span>
              <span className="flex shrink-0 items-center gap-1.5">
                {zenMode && <span aria-hidden="true">✓</span>}
                <kbd className="ov-kbd">F11</kbd>
              </span>
            </button>
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={alwaysOnTop}
              data-testid="view-menu-always-on-top-btn"
              onClick={() => {
                setTopMenu(null);
                onToggleAlwaysOnTop();
              }}
              className={`ov-menu-item justify-between gap-3 ${alwaysOnTop ? 'ov-menu-item-active' : ''}`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <IconAlwaysOnTop size={13} className="shrink-0 text-[var(--ov-muted)]" />
                <span className="truncate">{t('app_shell.always_on_top')}</span>
              </span>
              {alwaysOnTop && (
                <span aria-hidden="true" className="shrink-0 text-[11px] font-semibold">
                  ✓
                </span>
              )}
            </button>

            <div className="ov-menu-separator" />
            {documentMenuController && (
              <>
                {documentMenuController.zoomIn && (
                  <button type="button" role="menuitem" data-testid="view-menu-zoom-in-btn"
                    className="ov-menu-item justify-between gap-3" onClick={() => invokeDocumentAction('zoomIn')}>
                    <span className="min-w-0 truncate">{t('menu.zoom_in')}</span>
                    <kbd className="ov-kbd">Ctrl++</kbd>
                  </button>
                )}
                {documentMenuController.zoomOut && (
                  <button type="button" role="menuitem" data-testid="view-menu-zoom-out-btn"
                    className="ov-menu-item justify-between gap-3" onClick={() => invokeDocumentAction('zoomOut')}>
                    <span className="min-w-0 truncate">{t('menu.zoom_out')}</span>
                    <kbd className="ov-kbd">Ctrl+-</kbd>
                  </button>
                )}
                {documentMenuController.resetZoom && (
                  <button type="button" role="menuitem" data-testid="view-menu-zoom-reset-btn"
                    className="ov-menu-item justify-between gap-3" onClick={() => invokeDocumentAction('resetZoom')}>
                    <span className="min-w-0 truncate">{t('menu.zoom_reset')}</span>
                    <kbd className="ov-kbd">Ctrl+0</kbd>
                  </button>
                )}
                <div className="ov-menu-separator" />
              </>
            )}
            <div className="ov-menu-section">{t('app_shell.settings_theme')}</div>

            <button
              type="button"
              role="menuitemradio"
              aria-checked={themePreference === 'system'}
              data-testid="view-menu-theme-system"
              onClick={() => onThemeChange('system')}
              className={`ov-menu-item justify-between ${
                themePreference === 'system' ? 'ov-menu-item-active' : ''
              }`}
            >
              <span>{t('themes.system')}</span>
              {themePreference === 'system' && <span aria-hidden="true">✓</span>}
            </button>
            {THEME_SWATCHES.map((sw) => {
              const active = themePreference === sw.id;
              return (
                <button
                  key={sw.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  data-testid={`view-menu-theme-${sw.id}`}
                  onClick={() => onThemeChange(sw.id)}
                  className={`ov-menu-item justify-between ${active ? 'ov-menu-item-active' : ''}`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      style={{ backgroundColor: sw.bg, color: sw.fg }}
                      aria-hidden="true"
                      className="inline-flex h-3.5 w-4 shrink-0 items-center justify-center rounded border border-[var(--ov-border)] text-[9px] font-semibold"
                    >
                      A
                    </span>
                    <span className="truncate">{t(`themes.${sw.id}`)}</span>
                  </span>
                  {active && <span aria-hidden="true">✓</span>}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Help Menu (Shortcuts, Command Palette, About) */}
      <div ref={helpMenuWrapRef} className="relative">
        <button
          ref={(el) => {
            menubarButtonsRef.current[2] = el;
          }}
          type="button"
          role="menuitem"
          tabIndex={activeMenubarIndex === 2 ? 0 : -1}
          data-testid="help-menu-btn"
          aria-haspopup="menu"
          aria-expanded={helpMenuOpen}
          onFocus={() => onMenubarFocusIndex?.(2)}
          onKeyDown={(e) => handleMenubarKeyDown(e, 2)}
          onPointerEnter={() => {
            if (openTopMenuName !== null && openTopMenuName !== 'help') {
              setTopMenu('help');
            }
          }}
          onClick={() => setTopMenu(helpMenuOpen ? null : 'help')}
          className={`ov-btn-ghost ${helpMenuOpen ? 'ov-btn-ghost-active' : ''}`}
        >
          <span>{t('menu.help')}</span>
        </button>

        {helpMenuOpen && (
          <div
            ref={helpMenuRef}
            role="menu"
            aria-label={t('menu.help')}
            onKeyDown={(e) =>
              handleMenuKeyDown(e.currentTarget, e, (dir) => stepOpenTopMenu('help', dir))
            }
            data-testid="help-menu-popover"
            className="ov-popover absolute start-0 top-full z-40 mt-1 flex w-56 flex-col gap-0.5 rounded-lg p-1 text-xs"
          >
            <button
              type="button"
              role="menuitem"
              data-testid="help-menu-shortcuts-btn"
              onClick={() => {
                setTopMenu(null);
                onOpenShortcuts();
              }}
              className="ov-menu-item justify-between gap-3"
            >
              <span className="flex min-w-0 items-center gap-2">
                <IconKeyboard size={13} className="shrink-0 text-[var(--ov-muted)]" />
                <span className="truncate">{t('shortcuts.title')}</span>
              </span>
              <kbd className="ov-kbd shrink-0">{getEffectiveShortcut('shortcuts_help', shortcutOverrides)}</kbd>
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="help-menu-palette-btn"
              onClick={() => {
                setTopMenu(null);
                onOpenPalette();
              }}
              className="ov-menu-item justify-between gap-3"
            >
              <span className="flex min-w-0 items-center gap-2">
                <IconCommand size={13} className="shrink-0 text-[var(--ov-muted)]" />
                <span className="truncate">{t('key_bindings.action_palette')}</span>
              </span>
              <kbd className="ov-kbd shrink-0">{getEffectiveShortcut('command_palette', shortcutOverrides)}</kbd>
            </button>
            <div className="ov-menu-separator" />
            <button
              type="button"
              role="menuitem"
              data-testid="help-menu-about-btn"
              onClick={() => {
                setTopMenu(null);
                onOpenAbout();
              }}
              className="ov-menu-item"
            >
              <IconInfo size={13} className="shrink-0 text-[var(--ov-muted)]" />
              <span className="truncate">{t('menu.about')}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
