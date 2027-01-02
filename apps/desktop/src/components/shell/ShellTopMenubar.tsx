import type {
  KeyboardEvent as ReactKeyboardEvent,
  MutableRefObject,
  RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  IconAlwaysOnTop,
  IconCommand,
  IconInfo,
  IconKeyboard,
  IconSettings,
  IconCheck,
} from '../Icons';
import { TopSubmenu } from './TopSubmenu';
import { resolveViewCapabilities } from '../../viewers/viewRegistry';
import { useAppStore, type ThemePreference } from '../../store/appStore';
import type { DocOpenResponse, RecentFileSummary } from '../../types/engine';
import { handleMenuKeyDown } from '../../utils/focusTrap';
import { getEffectiveShortcut, type ShortcutOverrides } from '../../utils/customShortcuts';
import { formatResourceUriLocation } from '../../utils/resourceUri';
import { THEME_SWATCHES } from '../../utils/themeSwatches';
import { getViewportFitController, type ViewportFitController } from '../../utils/viewportFitRegistry';
import { printCapability } from '../../viewers/printCapability';
import {
  emitZoomFeedback,
  zoomFitCapability as getZoomFitCapability,
  type ViewportFitAction,
  type ZoomFitCapability,
} from '../../viewers/zoomFitCapability';
import { collectViewerCommands } from '../../utils/commandRegistry';

export type ShellTopMenuId = 'file' | 'view' | 'help';

export interface ShellTopMenubarProps {
  fileMenuOpen: boolean;
  viewMenuOpen: boolean;
  helpMenuOpen: boolean;
  openTopMenuName: ShellTopMenuId | null;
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
  recordRecentFiles: boolean;
  recentFiles: RecentFileSummary[];
  activeTab: DocOpenResponse | null;
  directoryActive?: boolean;
  documentMenuController?: ViewportFitController;
  zoomFitCap?: ZoomFitCapability;
  onViewportFit: (action: ViewportFitAction) => void;
  onCloseActiveTab?: () => void;
  zenMode: boolean;
  alwaysOnTop: boolean;
  themePreference: ThemePreference;
  onPickFiles: () => void;
  onPickDirectory?: () => void;
  onNewDraft?: () => void;
  onOpenNotesCanvas?: () => void;
  onOpenNotesBeside?: () => void;
  onOpenUri: (uri: string) => void;
  onClearRecentFiles: () => void;
  onReopenClosedTab?: () => void;
  onReopenDirectory?: () => void;
  onReloadTab: (docId: number) => void;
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
  recordRecentFiles,
  recentFiles,
  activeTab,
  directoryActive,
  documentMenuController,
  zoomFitCap,
  onViewportFit,
  onCloseActiveTab,
  zenMode,
  alwaysOnTop,
  themePreference,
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

  const activeViewId = useAppStore((s) =>
    activeTab ? (s.viewBindings[activeTab.doc_id]?.viewId ?? `document:${activeTab.doc_id}`) : null,
  );
  const printCap = printCapability(activeViewId);
  const reloadable = activeTab !== null && resolveViewCapabilities(activeTab).hasDiskFile;
  const ctrl = documentMenuController;
  const showZoom = zoomFitCap?.zoomIn || zoomFitCap?.zoomOut || zoomFitCap?.resetZoom;
  const resetLabel = zoomFitCap?.resetZoom === zoomFitCap?.fitPage ? 'viewport_fit.fit_page' : 'menu.zoom_reset';
  const activeMode = viewMenuOpen ? zoomFitCap?.getActiveMode?.() : undefined;
  const fits: ViewportFitAction[] = [];
  if (zoomFitCap?.fitWidth) fits.push('fit_width');
  if (zoomFitCap?.fitPage && zoomFitCap.fitPage !== zoomFitCap.resetZoom) fits.push('fit_page');
  if (zoomFitCap?.actualSize && zoomFitCap.actualSize !== zoomFitCap.resetZoom) fits.push('actual_size');

  const invokePrintAction = () => {
    const cap = printCapability(activeViewId);
    if (!cap || cap.isPrinting?.()) return;
    setTopMenu(null);
    cap.print();
  };

  const invokeDocumentAction = (action: 'openProperties' | 'zoomIn' | 'zoomOut' | 'resetZoom') => {
    // Resolve again on invocation: a pane may have changed its presentation
    // policy or unmounted since the menu opened.
    if (action === 'openProperties') {
      const controller = getViewportFitController(activeTab?.doc_id ?? null);
      if (!controller?.openProperties) return;
      setTopMenu(null);
      controller.openProperties();
      return;
    }
    const cap = getZoomFitCapability(activeViewId);
    const handler = cap?.[action];
    if (!handler) return;
    setTopMenu(null);
    handler();
    const display = cap.getZoomLabel?.();
    if (display) emitZoomFeedback(display);
  };

  return (
    <div
      data-testid="app-menubar"
      role="menubar"
      onFocus={event => {
        if (event.target.closest('[role="menu"]')) {
          event.target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        }
      }}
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
              handleMenuKeyDown(e.currentTarget, e, (dir) => stepOpenTopMenu('file', dir));
            }}
            data-testid="file-menu-popover"
            className="ov-popover ov-top-menu absolute start-0 top-full z-40 mt-1 rounded-lg p-1 text-xs"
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

            {onOpenNotesBeside && (
              <button
                type="button"
                role="menuitem"
                data-testid="file-menu-notes-beside-btn"
                onClick={() => {
                  setTopMenu(null);
                  onOpenNotesBeside();
                }}
                className="ov-menu-item"
              >
                <span className="min-w-0 truncate">{t('notes.open_beside')}</span>
              </button>
            )}

            {(() => {
              if (!activeTab) return null;
              const cmds = collectViewerCommands(activeTab.doc_id);
              const saveCmd = cmds.find((c) => c.id === 'editor.save');
              const saveAsCmd = cmds.find((c) => c.id === 'editor.save_as');
              const exportOvnoteCmd = cmds.find((c) => c.id === 'canvas.export_ovnote');
              const exportMdCmd = cmds.find((c) => c.id === 'canvas.export_markdown');
              if (!saveCmd && !saveAsCmd && !exportOvnoteCmd && !exportMdCmd) return null;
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
                  {exportOvnoteCmd && (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="file-menu-export-ovnote-btn"
                      onClick={() => {
                        setTopMenu(null);
                        exportOvnoteCmd.run();
                      }}
                      className="ov-menu-item justify-between gap-3"
                    >
                      <span className="min-w-0 truncate">{exportOvnoteCmd.label}</span>
                    </button>
                  )}
                  {exportMdCmd && (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="file-menu-export-markdown-btn"
                      onClick={() => {
                        setTopMenu(null);
                        exportMdCmd.run();
                      }}
                      className="ov-menu-item justify-between gap-3"
                    >
                      <span className="min-w-0 truncate">{exportMdCmd.label}</span>
                    </button>
                  )}
                </>
              );
            })()}

            {recordRecentFiles && (
              <TopSubmenu id="file-menu-recent" label={t('menu.recent_files')}>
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
              </TopSubmenu>
            )}

            {recordRecentFiles && onReopenClosedTab && (
              <button
                type="button"
                role="menuitem"
                data-testid="file-menu-reopen-closed-btn"
                onClick={onReopenClosedTab}
                className="ov-menu-item justify-between gap-3"
              >
                <span className="min-w-0">{t('app_shell.reopen_closed_tab')}</span>
                <kbd className="ov-kbd shrink-0">{getEffectiveShortcut('reopen_closed_tab', shortcutOverrides)}</kbd>
              </button>
            )}

            {recordRecentFiles && onReopenDirectory && (
              <button
                type="button"
                role="menuitem"
                data-testid="file-menu-reopen-directory-btn"
                onClick={() => {
                  setTopMenu(null);
                  onReopenDirectory();
                }}
                className="ov-menu-item"
              >
                {t('explorer.reopen_closed_directory')}
              </button>
            )}

            {(reloadable || Boolean(printCap) || Boolean(ctrl?.openProperties)) && <div className="ov-menu-separator" />}
            {reloadable && activeTab && (
              <button
                type="button"
                role="menuitem"
                data-testid="file-menu-reload-btn"
                className="ov-menu-item justify-between"
                onClick={() => {
                  setTopMenu(null);
                  onReloadTab(activeTab.doc_id);
                }}
              >
                <span>{t('app_shell.reload_file')}</span>
                <kbd className="ov-kbd">{getEffectiveShortcut('reload_tab', shortcutOverrides)}</kbd>
              </button>
            )}
            {printCap && (
              <button type="button" role="menuitem" data-testid="file-menu-print-btn"
                className="ov-menu-item justify-between gap-3"
                disabled={printCap.isPrinting?.() ?? false}
                onClick={invokePrintAction}>
                <span className="min-w-0">{t('menu.print')}</span>
                <kbd className="ov-kbd">Ctrl+P</kbd>
              </button>
            )}
            {documentMenuController?.openProperties && (
              <button type="button" role="menuitem" data-testid="file-menu-properties-btn"
                className="ov-menu-item justify-between gap-3" onClick={() => invokeDocumentAction('openProperties')}>
                <span className="min-w-0">{t(documentMenuController.propertiesLabelKey ?? 'menu.document_properties')}</span>
                <kbd className="ov-kbd">{getEffectiveShortcut('properties', shortcutOverrides)}</kbd>
              </button>
            )}

            {onCloseActiveTab && (
              <>
                <div className="ov-menu-separator" />
                <button
                  type="button"
                  role="menuitem"
                  data-testid="file-menu-close-btn"
                  className="ov-menu-item justify-between"
                  onClick={() => {
                    setTopMenu(null);
                    onCloseActiveTab();
                  }}
                >
                  <span>{t('toolbar.close_tab')}</span>
                  <kbd className="ov-kbd">{getEffectiveShortcut('close_tab', shortcutOverrides)}</kbd>
                </button>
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
                <span className="min-w-0">{t('menu.settings')}</span>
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
            className="ov-popover ov-top-menu absolute start-0 top-full z-40 mt-1 rounded-lg p-1 text-xs"
          >
            {showZoom && zoomFitCap && (
              <>
                {zoomFitCap.zoomIn && (
                  <button type="button" role="menuitem" data-testid="view-menu-zoom-in-btn"
                    className="ov-menu-item justify-between gap-3" onClick={() => invokeDocumentAction('zoomIn')}>
                    <span className="min-w-0">{t('menu.zoom_in')}</span>
                    <kbd className="ov-kbd">Ctrl++</kbd>
                  </button>
                )}
                {zoomFitCap.zoomOut && (
                  <button type="button" role="menuitem" data-testid="view-menu-zoom-out-btn"
                    className="ov-menu-item justify-between gap-3" onClick={() => invokeDocumentAction('zoomOut')}>
                    <span className="min-w-0">{t('menu.zoom_out')}</span>
                    <kbd className="ov-kbd">Ctrl+-</kbd>
                  </button>
                )}
                {zoomFitCap.resetZoom && (
                  <button type="button" role="menuitem" data-testid="view-menu-zoom-reset-btn"
                    className="ov-menu-item justify-between gap-3" onClick={() => invokeDocumentAction('resetZoom')}>
                    <span className="min-w-0">{t(resetLabel)}</span>
                    <kbd className="ov-kbd">Ctrl+0</kbd>
                  </button>
                )}
                <div className="ov-menu-separator" />
              </>
            )}
            {fits.length > 0 && (
              <>
                {fits.map(action => (
                  <button
                    key={action}
                    type="button"
                    role="menuitemradio"
                    aria-checked={activeMode === action}
                    data-testid={`view-menu-${action}`}
                    className="ov-menu-item justify-between"
                    onClick={() => onViewportFit(action)}
                  >
                    {t(zoomFitCap?.fitLabelKeys?.[action] ?? `viewport_fit.${action}`)}
                    {activeMode === action && <IconCheck size={12} className="shrink-0" />}
                  </button>
                ))}
                <div className="ov-menu-separator" />
              </>
            )}
            {activeTab && (
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={zenMode}
                data-testid="view-menu-zen-btn"
                onClick={() => {
                  setTopMenu(null);
                  onToggleZenMode();
                }}
                className={`ov-menu-item justify-between gap-3 ${zenMode ? 'ov-menu-item-active' : ''}`}
              >
                <span className="min-w-0">{t('app_shell.zen_mode')}</span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {zenMode && <IconCheck size={12} className="shrink-0" />}
                  <kbd className="ov-kbd">F11</kbd>
                </span>
              </button>
            )}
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
                <span className="min-w-0">{t('app_shell.always_on_top')}</span>
              </span>
              {alwaysOnTop && (
                <IconCheck size={12} className="shrink-0" />
              )}
            </button>

            <div className="ov-menu-separator" />
            <TopSubmenu
              id="view-menu-theme"
              label={t('toolbar.theme')}
              value={t(`themes.${themePreference}`)}
            >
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
                {themePreference === 'system' && <IconCheck size={12} className="shrink-0" />}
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
                      <span className="min-w-0">{t(`themes.${sw.id}`)}</span>
                    </span>
                    {active && <IconCheck size={12} className="shrink-0" />}
                  </button>
                );
              })}
            </TopSubmenu>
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
            className="ov-popover ov-top-menu absolute start-0 top-full z-40 mt-1 rounded-lg p-1 text-xs"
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
                <span className="min-w-0">{t('shortcuts.title')}</span>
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
                <span className="min-w-0">{t('key_bindings.action_palette')}</span>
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
              <span className="min-w-0">{t('settings.categories.about')}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
