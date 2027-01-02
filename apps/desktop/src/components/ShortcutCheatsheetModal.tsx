import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useModalFocusTrap } from '../utils/focusTrap';
import { FILE_SHORTCUTS, getEffectiveShortcut, type ShortcutOverrides } from '../utils/customShortcuts';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';
import { bookmarkCapability, commandsForBookmarkCapability } from '../viewers/bookmarkCapability';
import { commandsForFindCapability, findCapability } from '../viewers/findCapability';
import { navigationCapability } from '../viewers/navigationCapability';
import { printCapability } from '../viewers/printCapability';
import { propertiesCapability, type PropertiesCapability } from '../viewers/propertiesCapability';
import { zoomFitCapability } from '../viewers/zoomFitCapability';

interface ShortcutEntry {
  keys: string;
  labelKey: string;
}

interface ShortcutGroup {
  id: string;
  titleKey: string;
  entries: ShortcutEntry[];
  highlight?: boolean;
}

interface ShortcutCheatsheetModalProps {
  open: boolean;
  onClose: () => void;
  activeViewerKind?: string | null;
  isExplorerActive?: boolean;
  viewId?: string;
  fileActions?: 'preview' | 'document';
  format?: string;
  propertiesCap?: PropertiesCapability | null;
  snapshotShortcut: string;
  shortcutOverrides?: ShortcutOverrides;
}

/**
 * Read-only keyboard shortcut cheatsheet modal (`Ctrl+/` or `?`).
 * Highlights the section matching the currently active document viewer.
 */
export function ShortcutCheatsheetModal({
  open,
  onClose,
  activeViewerKind,
  isExplorerActive = false,
  viewId,
  fileActions,
  format,
  propertiesCap,
  snapshotShortcut,
  shortcutOverrides = {},
}: ShortcutCheatsheetModalProps) {
  const { t } = useTranslation('common');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalFocusTrap(open, dialogRef, closeBtnRef);

  useEffect(() => {
    if (!open) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onClose();
      return true;
    });
  }, [open, onClose]);

  if (!open) return null;

  const groups: ShortcutGroup[] = [
    {
      id: 'global',
      titleKey: 'shortcuts.group_global',
      entries: [
        { keys: getEffectiveShortcut('open_file', shortcutOverrides), labelKey: 'toolbar.open_file' },
        { keys: getEffectiveShortcut('reload_tab', shortcutOverrides), labelKey: 'app_shell.reload_file' },
        { keys: getEffectiveShortcut('command_palette', shortcutOverrides), labelKey: 'palette.button_label' },
        { keys: getEffectiveShortcut('open_settings', shortcutOverrides), labelKey: 'settings.title' },
        { keys: `${getEffectiveShortcut('shortcuts_help', shortcutOverrides)} · ?`, labelKey: 'shortcuts.title' },
        { keys: 'F10', labelKey: 'shortcuts.action_menubar' },
        { keys: 'F11', labelKey: 'app_shell.zen_mode' },
        { keys: 'Esc', labelKey: 'shortcuts.action_dismiss' },
        { keys: 'Ctrl+N', labelKey: 'shortcuts.action_new_draft' },
        ...(!isExplorerActive &&
        !(fileActions && getEffectiveShortcut('copy_name', shortcutOverrides).toLowerCase() === 'ctrl+shift+n')
          ? [{ keys: 'Ctrl+Shift+N', labelKey: 'shortcuts.action_open_canvas' }]
          : []),
        ...(snapshotShortcut
          ? [{ keys: snapshotShortcut, labelKey: 'tray.snapshot' }]
          : []),
      ],
    },
    {
      id: 'tabs',
      titleKey: 'shortcuts.group_tabs',
      entries: [
        { keys: getEffectiveShortcut('close_tab', shortcutOverrides), labelKey: 'toolbar.close_tab' },
        { keys: getEffectiveShortcut('reopen_closed_tab', shortcutOverrides), labelKey: 'app_shell.reopen_closed_tab' },
        { keys: getEffectiveShortcut('return_to_folder', shortcutOverrides), labelKey: 'key_bindings.action_return_to_folder' },
        { keys: 'Ctrl+Tab / Ctrl+Shift+Tab', labelKey: 'shortcuts.action_recent_tabs' },
        { keys: 'Ctrl+PageUp / Ctrl+PageDown', labelKey: 'shortcuts.action_cycle_tabs' },
        { keys: 'F6', labelKey: 'shortcuts.action_switch_pane' },
        { keys: 'Ctrl+1..9', labelKey: 'shortcuts.action_jump_tab' },
      ],
    },
  ];
  const findCap = viewId ? findCapability(viewId) : undefined;
  const navCap = viewId ? navigationCapability(viewId) : undefined;
  const printCap = viewId ? printCapability(viewId) : undefined;
  const zoomFitCap = viewId ? zoomFitCapability(viewId) : undefined;
  const resolvedPropsCap = propertiesCap ?? (viewId ? propertiesCapability(viewId) : undefined);
  {
    const isEditorKind = activeViewerKind === 'editor_draft' || activeViewerKind === 'editor';
    const isCanvasKind = activeViewerKind === 'canvas_page';
    const entries: ShortcutEntry[] = commandsForBookmarkCapability(viewId ? bookmarkCapability(viewId) : undefined)
      .map(cmd => ({ keys: cmd.shortcut, labelKey: cmd.label }));
    if (fileActions) {
      for (const { id, labelKey } of FILE_SHORTCUTS) {
        if (id === 'toggle_favorite' && fileActions === 'preview') continue;
        const keys = getEffectiveShortcut(id, shortcutOverrides);
        if (keys) entries.push({ keys, labelKey });
      }
    }
    if (findCap && !isEditorKind && !isCanvasKind) {
      for (const cmd of commandsForFindCapability(findCap)) {
        entries.push({ keys: cmd.shortcut, labelKey: cmd.label });
      }
    }
    if (navCap && !isEditorKind && !isCanvasKind) {
      entries.push({ keys: 'Alt+← / Alt+→', labelKey: 'shortcuts.action_history_nav' });
    }
    if (zoomFitCap?.zoomIn && zoomFitCap.zoomOut && !isCanvasKind) entries.push({ keys: 'Ctrl++ / Ctrl+-', labelKey: 'shortcuts.action_zoom_step' });
    if (zoomFitCap?.resetZoom && !isCanvasKind) entries.push({ keys: 'Ctrl+0', labelKey: 'menu.zoom_reset' });
    if (printCap && format !== 'docx') entries.push({ keys: 'Ctrl+P', labelKey: 'menu.print' });
    if (resolvedPropsCap?.openProperties) entries.push({ keys: getEffectiveShortcut('properties', shortcutOverrides), labelKey: resolvedPropsCap.propertiesLabelKey ?? 'menu.document_properties' });
    if (entries.length) groups.push({
      id: 'document',
      titleKey: 'shortcuts.group_document',
      entries,
    });
  }

  if (isExplorerActive) {
    groups.push({
      id: 'mode-explorer',
      titleKey: 'explorer.directory',
      highlight: true,
      entries: [
        { keys: 'Alt+← / Alt+→', labelKey: 'shortcuts.action_history_nav' },
        { keys: 'Alt+↑', labelKey: 'explorer.up' },
        { keys: 'Ctrl+L', labelKey: 'explorer.address' },
        { keys: 'Ctrl+F', labelKey: 'explorer.filter' },
        { keys: 'Ctrl+A', labelKey: 'editor.ctx_select_all' },
        { keys: 'Space', labelKey: 'explorer.preview_zoom' },
        { keys: 'Alt+P', labelKey: 'explorer.preview' },
        { keys: 'Enter', labelKey: 'explorer.action_open' },
        { keys: 'F5 / Ctrl+R', labelKey: 'explorer.refresh' },
        { keys: 'Ctrl+Shift+N', labelKey: 'explorer.new_folder' },
        { keys: 'F2', labelKey: 'explorer.rename' },
        { keys: 'Delete', labelKey: 'explorer.delete_trash' },
        { keys: 'Shift+Delete', labelKey: 'explorer.delete_permanent' },
        { keys: 'Ctrl+X / C / V', labelKey: 'shortcuts.action_explorer_clipboard' },
        { keys: 'Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y', labelKey: 'explorer.undo_action' },
      ],
    });
  } else if (activeViewerKind === 'editor_draft' || activeViewerKind === 'editor') {
    groups.push({
      id: 'mode-editor',
      titleKey: 'shortcuts.group_editor',
      highlight: true,
      entries: [
        { keys: 'Ctrl+S / Ctrl+Shift+S', labelKey: 'shortcuts.action_save' },
        ...(activeViewerKind !== 'editor_draft'
          ? [{ keys: 'Ctrl+E', labelKey: 'shortcuts.action_toggle_edit' }]
          : []),
        { keys: 'Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y', labelKey: 'shortcuts.action_canvas_undo' },
        { keys: 'Ctrl+/', labelKey: 'shortcuts.action_toggle_comment' },
        { keys: 'Ctrl+D', labelKey: 'shortcuts.action_select_next' },
        { keys: 'Ctrl+G', labelKey: 'editor.goto_line' },
        { keys: 'Alt+Z', labelKey: 'editor.word_wrap' },
        { keys: 'Ctrl+F', labelKey: 'editor.find_replace' },
      ],
    });
  } else if (activeViewerKind === 'canvas_page') {
    groups.push({
      id: 'mode-canvas',
      titleKey: 'shortcuts.group_canvas',
      highlight: true,
      entries: [
        { keys: 'Space + Drag', labelKey: 'shortcuts.action_canvas_pan' },
        { keys: 'Ctrl+F / F3 / Shift+F3', labelKey: 'shortcuts.action_canvas_find' },
        { keys: 'Ctrl+0 / + / -', labelKey: 'shortcuts.action_zoom_step' },
        { keys: 'Shift+1', labelKey: 'notes.fit_view' },
        { keys: 'Shift+2', labelKey: 'notes.zoom_to_selection' },
        { keys: 'V', labelKey: 'notes.tool_select' },
        { keys: 'H', labelKey: 'notes.tool_pan' },
        { keys: 'C', labelKey: 'notes.connect_blocks' },
        { keys: 'Ctrl+A', labelKey: 'editor.ctx_select_all' },
        { keys: 'Ctrl+C', labelKey: 'notes.ctx_copy' },
        { keys: 'Ctrl+X', labelKey: 'notes.ctx_cut' },
        { keys: 'Ctrl+D / Alt + Drag', labelKey: 'notes.ctx_duplicate' },
        { keys: 'Ctrl+G', labelKey: 'notes.ctx_group_frame' },
        { keys: 'Ctrl+Alt+C', labelKey: 'notes.ctx_copy_style' },
        { keys: 'Ctrl+Alt+V', labelKey: 'notes.ctx_paste_style' },
        { keys: 'Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y', labelKey: 'shortcuts.action_canvas_undo' },
        { keys: 'Delete / Backspace', labelKey: 'shortcuts.action_canvas_delete' },
        { keys: 'Ctrl+S', labelKey: 'editor.save' },
      ],
    });
  } else if (activeViewerKind === 'pdf') {
    groups.push({
      id: 'viewer-pdf',
      titleKey: 'shortcuts.group_pdf',
      highlight: true,
      entries: [
        { keys: 'Ctrl+B', labelKey: 'pdf_viewer.toc_open' },
        { keys: 'Ctrl+G', labelKey: 'pdf_viewer.goto_page_title' },
        { keys: '[ / ]', labelKey: 'shortcuts.action_rotate' },
        { keys: 'V / H', labelKey: 'shortcuts.action_pdf_tools' },
        { keys: 'O', labelKey: 'pdf_viewer.overview' },
        { keys: 'G', labelKey: 'pdf_viewer.reading_guide_tooltip' },
        { keys: 'F5', labelKey: 'pdf_viewer.presentation_mode' },
      ],
    });
  } else if (activeViewerKind === 'image') {
    groups.push({
      id: 'viewer-image',
      titleKey: 'shortcuts.group_image',
      highlight: true,
      entries: [
        { keys: '← / → / Space', labelKey: 'shortcuts.action_image_siblings' },
        { keys: 'F / W / 1', labelKey: 'shortcuts.action_image_fit' },
        { keys: 'Shift+R / R', labelKey: 'shortcuts.action_rotate' },
        { keys: 'H / V', labelKey: 'shortcuts.action_image_flip' },
        { keys: 'G', labelKey: 'image_viewer.filmstrip_toggle' },
        { keys: 'I', labelKey: 'image_viewer.info_toggle' },
        { keys: 'F5', labelKey: 'image_viewer.fullscreen' },
        { keys: 'Ctrl+C', labelKey: 'image_viewer.copy_image' },
        { keys: 'E / Alt', labelKey: 'shortcuts.action_eyedropper' },
        { keys: 'K / , / .', labelKey: 'shortcuts.action_image_anim' },
      ],
    });
  } else if (activeViewerKind === 'epub') {
    groups.push({
      id: 'viewer-epub',
      titleKey: 'shortcuts.group_epub',
      highlight: true,
      entries: [
        { keys: 'Space / Shift+Space', labelKey: 'shortcuts.action_page_turn' },
        { keys: 'Home / End', labelKey: 'shortcuts.action_chapter_edges' },
        { keys: 'Ctrl+Home / Ctrl+End', labelKey: 'shortcuts.action_book_edges' },
      ],
    });
  } else if (activeViewerKind === 'text') {
    groups.push({
      id: 'viewer-text',
      titleKey: 'shortcuts.group_text',
      highlight: true,
      entries: [
        { keys: 'Ctrl+E', labelKey: 'shortcuts.action_toggle_edit' },
        { keys: 'Ctrl+G', labelKey: 'text_viewer.goto_toggle' },
        { keys: 'Alt+L', labelKey: 'shortcuts.action_text_results_drawer' },
        { keys: 'Alt+Z', labelKey: 'text_viewer.print_wrap' },
        { keys: 'Alt+H', labelKey: 'text_viewer.histogram_toggle' },
      ],
    });
  } else if (activeViewerKind === 'office' && Boolean(findCap || resolvedPropsCap)) {
    groups.push({
      id: 'viewer-office',
      titleKey: 'shortcuts.group_office',
      highlight: true,
      entries: format === 'docx' ? [{ keys: 'Ctrl+P', labelKey: 'menu.print' }] : [
        { keys: '← / → / PageUp / PageDown', labelKey: 'shortcuts.action_office_nav' },
        format === 'pptx'
          ? { keys: 'F5', labelKey: 'office_viewer.present_mode' }
          : { keys: 'Ctrl+C', labelKey: 'office_viewer.copy_cell' },
      ],
    });
  }

  return (
    <div
      data-testid="shortcuts-modal-backdrop"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-xs"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-modal-title"
        tabIndex={-1}
        data-testid="shortcuts-modal"
        onClick={(e) => e.stopPropagation()}
        className="ov-popover flex max-h-full w-full max-w-2xl flex-col gap-4 overflow-y-auto rounded-xl p-5"
      >
        <div className="flex items-center justify-between gap-2">
          <h2
            id="shortcuts-modal-title"
            className="min-w-0 truncate text-base font-semibold text-[var(--ov-fg)]"
          >
            {t('shortcuts.title')}
          </h2>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            className="shrink-0 rounded border border-[var(--ov-border)] px-2.5 py-1 text-xs hover:bg-[var(--ov-popover-hover)]"
          >
            {t('entitlement.close')}
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {groups.map((group) => (
            <section
              key={group.id}
              data-testid={`shortcuts-group-${group.id}`}
              className={`min-w-0 rounded-lg border p-3 ${
                group.highlight
                  ? 'border-[var(--ov-fg)]/35 bg-[var(--ov-accent-soft)]/50'
                  : 'border-[var(--ov-border)] bg-[var(--ov-surface)]'
              }`}
            >
              <h3 className="mb-2 text-xs font-semibold text-[var(--ov-fg)]">
                {t(group.titleKey)}
              </h3>
              <dl className="flex flex-col gap-1.5 text-xs">
                {group.entries.map((entry) => (
                  <div
                    key={`${group.id}-${entry.keys}`}
                    className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1"
                  >
                    <dt className="min-w-0 wrap-anywhere text-[var(--ov-muted)]">{t(entry.labelKey)}</dt>
                    <dd className="min-w-0 max-w-full wrap-anywhere">
                      <kbd className="ov-kbd">{entry.keys}</kbd>
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
