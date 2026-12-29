import { useEffect, useRef, type MutableRefObject } from 'react';
import { copyFileName } from '../components/FileContextMenuActions';
import { engineClient } from '../services/engineClient';
import { displayViewOrder, focusedView, useAppStore, type ViewRef } from '../store/appStore';
import { collectViewCommands } from '../utils/commandRegistry';
import {
  FILE_SHORTCUTS,
  formatShortcutFromEvent,
  getEffectiveShortcut,
  matchesActionShortcut,
} from '../utils/customShortcuts';
import { isPreviewTab, previewKeyAction } from '../utils/explorerPreview';
import { markBootStage, markInteractiveAfterNextFrame } from '../utils/perfTrace';
import { formatResourceUriLocation } from '../utils/resourceUri';
import { matchesShortcut, registerShellKeyHandlers, type ParsedShortcut } from '../utils/shortcut';
import { isNonFileViewUri } from '../viewers/viewRegistry';

export interface UseShellShortcutsOptions {
  snapshotKeysRef: MutableRefObject<ParsedShortcut | null>;
  triggerSnapshotRef: MutableRefObject<() => Promise<void>>;
  modalBlockingRef: MutableRefObject<boolean>;
  menubarButtonsRef: MutableRefObject<Array<HTMLButtonElement | null>>;
  menubarReturnFocusRef: MutableRefObject<HTMLElement | null>;
  pickFilesRef: MutableRefObject<() => Promise<void>>;
  closeTabRef: MutableRefObject<(docId: number) => Promise<void>>;
  reopenClosedTabRef: MutableRefObject<() => Promise<void>>;
  reloadTabRef: MutableRefObject<(docId: number) => Promise<boolean>>;
  returnToFolderRef: MutableRefObject<() => boolean>;
  recentTabsKeyHandler: (e: KeyboardEvent) => boolean;
  selectTab: (docId: number | null) => void;
  selectDirectoryTab: (viewId: string) => void;
  handleCloseDirectory: (viewId: string) => void;
  closePreviewAndRestoreFocus: (docId: number) => Promise<void>;
  promotePreviewTab: (docId: number) => Promise<void>;
  handleOpenNotesCanvas: () => void;
  handleNewDraft: () => Promise<void>;
  closeAllMenus: () => void;
  closeTopMenus: () => void;
  togglePalette: () => void;
  toggleSettings: () => void;
  toggleShortcuts: () => void;
  openWithDefaultApp?: (uri: string) => void;
  revealInFolder?: (uri: string) => void;
  copyFilePath?: (fullPath: string) => void;
  toggleFavorite?: (uri: string) => void;
}

/**
 * Installs capture-phase shell shortcuts, records the `keys_ready` boot stage,
 * and blocks WebView SPA navigation on document anchor clicks.
 */
export function useShellShortcuts(options: UseShellShortcutsOptions) {
  const handlersRef = useRef(options);
  handlersRef.current = options;

  // Shell capture-phase reserved & fallback shortcuts + layered Escape dismissibles
  useEffect(() => {
    return registerShellKeyHandlers({
      reserved: (e, ctx) => {
        const h = handlersRef.current;
        const snapshotKeys = h.snapshotKeysRef.current;
        if (snapshotKeys && matchesShortcut(e, snapshotKeys)) {
          e.preventDefault();
          void h.triggerSnapshotRef.current();
          return true;
        }
        if (!h.modalBlockingRef.current && h.recentTabsKeyHandler(e)) {
          e.preventDefault();
          h.closeAllMenus();
          return true;
        }
        if (
          ctx.isEditable &&
          ((!ctx.mod && !e.altKey && !/^F\d+$/.test(e.key)) ||
            (ctx.mod && /^[acvxyz]$/i.test(e.key)) ||
            e.key.startsWith('Arrow'))
        ) {
          return false;
        }
        const state = useAppStore.getState();
        const overrides = state.shortcutOverrides;
        const target = focusedView(state);
        const selectView = (view: ViewRef) => {
          if (view.kind === 'directory') h.selectDirectoryTab(view.viewId);
          else h.selectTab(view.docId);
        };
        // OPEN-03 preview keys win over viewer Space/Enter handling.
        {
          const focused =
            target?.kind === 'document' && state.tabs.find((tb) => tb.doc_id === target.docId);
          if (focused && isPreviewTab(focused)) {
            const action = previewKeyAction(e, {
              isEditable: ctx.isEditable,
              modalBlocking: h.modalBlockingRef.current,
            });
            if (action) {
              e.preventDefault();
              if (action === 'close') void h.closePreviewAndRestoreFocus(focused.doc_id);
              else void h.promotePreviewTab(focused.doc_id);
              return true;
            }
          }
        }
        if (!ctx.isEditable && target?.kind === 'document') {
          const pressed =
            (ctx.mod || e.altKey || e.key.startsWith('F')) &&
            formatShortcutFromEvent(e)?.toLowerCase();
          const action =
            pressed &&
            FILE_SHORTCUTS.find(
              ({ id }) => getEffectiveShortcut(id, overrides).toLowerCase() === pressed,
            );
          if (action) {
            const tab = state.tabs.find((tb) => tb.doc_id === target.docId);
            if (
              !tab ||
              isNonFileViewUri(tab.uri) ||
              (action.id === 'toggle_favorite' && isPreviewTab(tab))
            ) {
              return false;
            }
            e.preventDefault();
            if (e.repeat) return true;
            switch (action.id) {
              case 'open_default':
                h.openWithDefaultApp?.(tab.uri);
                break;
              case 'reveal_file':
                h.revealInFolder?.(tab.uri);
                break;
              case 'copy_path':
                h.copyFilePath?.(formatResourceUriLocation(tab.uri, tab.metadata.title).fullPath);
                break;
              case 'copy_name':
                copyFileName(tab.uri);
                break;
              case 'toggle_favorite':
                h.toggleFavorite?.(tab.uri);
                break;
            }
            return true;
          }
        }
        if (ctx.mod && !e.altKey && !e.isComposing && e.key.toLowerCase() === 'n') {
          if (!e.shiftKey && ctx.isEditable) {
            const el = e.target as HTMLElement | null;
            const inEditor = Boolean(el?.closest?.('[data-testid="lightweight-text-editor"]'));
            if (!inEditor) return false;
          }
          if (e.shiftKey && target?.kind === 'directory') {
            // Let Explorer handle Ctrl+Shift+N as New Folder (OS muscle memory).
            return false;
          }
          e.preventDefault();
          if (e.shiftKey) h.handleOpenNotesCanvas();
          else void h.handleNewDraft();
          return true;
        }
        if (matchesActionShortcut(e, 'command_palette', overrides)) {
          if (ctx.mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
            const el = e.target as HTMLElement | null;
            if (
              el?.closest?.('[data-testid="canvas-block-textarea"]') ||
              el?.closest?.('[data-testid="lightweight-text-editor"][data-supports-format-bar="true"]') ||
              el?.closest?.('[data-testid="lightweight-text-editor"][data-lang-loaded="markdown"]')
            ) {
              // Let canvas RichTextBlock and formatted text/Markdown editors handle Ctrl+K for inline links.
              return false;
            }
          }
          e.preventDefault();
          h.closeAllMenus();
          h.togglePalette();
          return true;
        }
        if (matchesActionShortcut(e, 'open_settings', overrides)) {
          e.preventDefault();
          h.closeAllMenus();
          h.toggleSettings();
          return true;
        }
        if (matchesActionShortcut(e, 'open_file', overrides)) {
          e.preventDefault();
          if (!e.repeat) void h.pickFilesRef.current();
          return true;
        }
        if (matchesActionShortcut(e, 'close_tab', overrides)) {
          if (target) {
            e.preventDefault();
            if (target.kind === 'directory') h.handleCloseDirectory(target.viewId);
            else void h.closeTabRef.current(target.docId);
            return true;
          }
          return false;
        }
        if (matchesActionShortcut(e, 'reopen_closed_tab', overrides)) {
          e.preventDefault();
          void h.reopenClosedTabRef.current();
          return true;
        }
        if (matchesActionShortcut(e, 'return_to_folder', overrides)) {
          e.preventDefault();
          if (!e.repeat && !h.modalBlockingRef.current) h.returnToFolderRef.current();
          return true;
        }
        if (!ctx.isEditable && matchesActionShortcut(e, 'shortcuts_help', overrides)) {
          e.preventDefault();
          h.closeAllMenus();
          h.toggleShortcuts();
          return true;
        }
        // Ctrl+PageUp/PageDown retain physical order; Ctrl+Tab is MRU.
        if (
          e.ctrlKey &&
          !e.altKey &&
          !e.metaKey &&
          !e.shiftKey &&
          (e.key === 'PageDown' || e.key === 'PageUp')
        ) {
          const order = displayViewOrder(state);
          if (order.length > 1) {
            const curIdx = order.findIndex((view) =>
              view.kind === 'directory'
                ? target?.kind === 'directory' && view.viewId === target.viewId
                : target?.kind === 'document' && view.docId === target.docId,
            );
            const step = e.key === 'PageUp' ? -1 : 1;
            e.preventDefault();
            selectView(
              order[((curIdx < 0 && step < 0 ? 0 : curIdx) + step + order.length) % order.length],
            );
            return true;
          }
          return false;
        }
        if (
          (!ctx.isEditable && matchesActionShortcut(e, 'reload_tab', overrides)) ||
          (target?.kind === 'directory' && e.key === 'F5' && !ctx.mod && !e.altKey && !e.shiftKey)
        ) {
          e.preventDefault();
          if (target?.kind === 'directory') {
            collectViewCommands(target.viewId).find((cmd) => cmd.id === 'explorer.refresh')?.run();
          } else if (target) {
            void h.reloadTabRef.current(target.docId);
          }
          return true;
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key >= '1' && e.key <= '9') {
          const idx = Number(e.key) - 1;
          const list = displayViewOrder(state);
          if (idx < list.length) {
            e.preventDefault();
            selectView(list[idx]);
            return true;
          }
          return false;
        }
        if (e.key === 'F10' && !ctx.mod && !e.altKey && !e.shiftKey) {
          const curState = useAppStore.getState();
          if (!curState.zenMode && !h.modalBlockingRef.current) {
            const buttons = h.menubarButtonsRef.current.filter(Boolean) as HTMLButtonElement[];
            if (buttons.length > 0) {
              e.preventDefault();
              const activeEl = document.activeElement as HTMLElement | null;
              const inMenubar = buttons.some((b) => b === activeEl);
              if (inMenubar) {
                h.closeTopMenus();
                const prev = h.menubarReturnFocusRef.current;
                h.menubarReturnFocusRef.current = null;
                if (prev && document.contains(prev)) {
                  prev.focus({ preventScroll: true });
                } else {
                  buttons[0].blur();
                }
              } else {
                h.menubarReturnFocusRef.current = activeEl;
                buttons[0].focus({ preventScroll: true });
              }
              return true;
            }
          }
          return false;
        }
        if (e.key === 'F11' && !ctx.mod && !e.altKey) {
          if (target?.kind === 'document' || state.zenMode) {
            e.preventDefault();
            state.setZenMode(!state.zenMode);
            return true;
          }
          return false;
        }
        return false;
      },
      fallback: (e, ctx) => {
        const h = handlersRef.current;
        if (!ctx.isEditable && e.key === 'F5' && !ctx.mod && !e.altKey) {
          e.preventDefault();
          const state = useAppStore.getState();
          if (focusedView(state)?.kind === 'document') {
            state.setZenMode(!state.zenMode);
          }
          return true;
        }
        if (!ctx.isEditable && !ctx.mod && !e.altKey && e.key === '?') {
          e.preventDefault();
          h.closeAllMenus();
          h.toggleShortcuts();
          return true;
        }
        return false;
      },
    });
  }, []);

  // Startup trace. Effects run in declaration order, so the handlers above are already registered.
  useEffect(() => {
    markBootStage('keys_ready');
    markInteractiveAfterNextFrame();
  }, []);

  // Prevent external/relative links inside rendered documents from navigating the WebView SPA
  useEffect(() => {
    const interceptAnchor = (e: MouseEvent) => {
      if (e.type === 'auxclick' && e.button !== 1) {
        return;
      }
      const targetEl = e.target as HTMLElement | null;
      const anchor = targetEl?.closest?.('a[href]');
      if (!anchor) return;

      const href = anchor.getAttribute('href')?.trim() ?? '';
      if (!href || href.startsWith('#')) {
        return;
      }

      // No link may navigate the WebView itself.
      e.preventDefault();

      if (/^(https?:|mailto:)/i.test(href)) {
        e.stopPropagation();
        void engineClient.openExternalUrl(href).catch(() => {});
      }
      // Other links keep propagating so a viewer can still act on them (relative Markdown
      // links open as tabs); unhandled ones simply do nothing.
    };

    document.addEventListener('click', interceptAnchor, true);
    document.addEventListener('auxclick', interceptAnchor, true);
    return () => {
      document.removeEventListener('click', interceptAnchor, true);
      document.removeEventListener('auxclick', interceptAnchor, true);
    };
  }, []);
}
