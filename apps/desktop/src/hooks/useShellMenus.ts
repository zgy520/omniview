import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type RefObject,
} from 'react';
import type { ShellTopMenuId } from '../components/shell/ShellTopMenubar';
import type { FileContextMenuState } from '../components/shell/ShellFileContextMenu';
import type { DocOpenResponse } from '../types/engine';
import {
  takeContextMenuContributions,
  type ContextMenuContribution,
} from '../utils/contextMenuContributions';
import { focusFirstMenuItem } from '../utils/focusTrap';
import { topLevelHost, toTopClientPoint } from '../utils/frameGeometry';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';
import { useAppStore } from '../store/appStore';

const TOP_MENU_ORDER: readonly ShellTopMenuId[] = ['file', 'view', 'help'];

export interface UseShellMenusOptions {
  tabsLength: number;
  directoryTabsLength: number;
  zenMode: boolean;
  setZenMode: (zen: boolean) => void;
  modalBlockingRef: MutableRefObject<boolean>;
  paletteOpen: boolean;
  entitlementOpen: boolean;
  focusedTab: DocOpenResponse | null;
  mainWorkspaceRef: RefObject<HTMLElement | null>;
}

export function useShellMenus({
  tabsLength,
  directoryTabsLength,
  zenMode,
  setZenMode,
  modalBlockingRef,
  paletteOpen,
  entitlementOpen,
  focusedTab,
  mainWorkspaceRef,
}: UseShellMenusOptions) {
  const [menubarActiveIndex, setMenubarActiveIndex] = useState<number>(0);
  const [fileMenuOpen, setFileMenuOpen] = useState<boolean>(false);
  const [viewMenuOpen, setViewMenuOpen] = useState<boolean>(false);
  const [helpMenuOpen, setHelpMenuOpen] = useState<boolean>(false);
  const [tabMenuOpen, setTabMenuOpen] = useState<boolean>(false);
  const [fileContextMenu, setFileContextMenu] = useState<FileContextMenuState | null>(null);

  const fileMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const viewMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const helpMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const fileMenuRef = useRef<HTMLDivElement | null>(null);
  const viewMenuRef = useRef<HTMLDivElement | null>(null);
  const helpMenuRef = useRef<HTMLDivElement | null>(null);
  const tabMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const menubarReturnFocusRef = useRef<HTMLElement | null>(null);
  const menubarButtonsRef = useRef<Array<HTMLButtonElement | null>>([]);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (tabMenuOpen && !tabsLength && !directoryTabsLength) setTabMenuOpen(false);
  }, [tabMenuOpen, tabsLength, directoryTabsLength]);

  const openTopMenuName: ShellTopMenuId | null = fileMenuOpen
    ? 'file'
    : viewMenuOpen
      ? 'view'
      : helpMenuOpen
        ? 'help'
        : null;
  const openTopMenuNameRef = useRef<ShellTopMenuId | null>(null);
  openTopMenuNameRef.current = openTopMenuName;

  const setTopMenu = useCallback((next: ShellTopMenuId | null) => {
    setFileMenuOpen(next === 'file');
    setViewMenuOpen(next === 'view');
    setHelpMenuOpen(next === 'help');
    if (next !== null) setTabMenuOpen(false);
  }, []);

  const stepOpenTopMenu = useCallback(
    (current: ShellTopMenuId, dir: -1 | 1) => {
      const idx = TOP_MENU_ORDER.indexOf(current);
      const next = TOP_MENU_ORDER[(idx + dir + TOP_MENU_ORDER.length) % TOP_MENU_ORDER.length];
      setTopMenu(next);
    },
    [setTopMenu],
  );

  const closeAllMenus = useCallback(() => {
    setFileMenuOpen(false);
    setViewMenuOpen(false);
    setHelpMenuOpen(false);
    setTabMenuOpen(false);
  }, []);

  // Focus first item when any top menu opens; return focus to its trigger when all close.
  useEffect(() => {
    if (!openTopMenuName) return;
    const menuEl =
      openTopMenuName === 'file'
        ? fileMenuRef.current
        : openTopMenuName === 'view'
          ? viewMenuRef.current
          : helpMenuRef.current;
    const triggerIdx = TOP_MENU_ORDER.indexOf(openTopMenuName);
    if (menuEl && !menuEl.contains(document.activeElement)) {
      focusFirstMenuItem(menuEl);
    }
    return () => {
      if (openTopMenuNameRef.current !== null) return;
      if (modalBlockingRef.current) return;
      const trigger = menubarButtonsRef.current[triggerIdx];
      if (!trigger || !document.contains(trigger)) return;
      const active = document.activeElement as HTMLElement | null;
      if (!active || active === document.body || menuEl?.contains(active)) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [openTopMenuName, modalBlockingRef]);

  // Menubar keyboard support: Left/Right move between top menus (switching menus
  // if one is already open), Down opens the focused menu onto its first item.
  const handleMenubarKeyDown = useCallback(
    (e: ReactKeyboardEvent, index: number) => {
      const buttons = menubarButtonsRef.current.filter(Boolean) as HTMLButtonElement[];
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const rtl = document.documentElement.dir === 'rtl';
        const step = (e.key === 'ArrowRight') !== rtl ? 1 : -1;
        const nextIdx = (index + step + buttons.length) % buttons.length;
        setMenubarActiveIndex(nextIdx);
        if (openTopMenuName !== null) {
          setTopMenu(TOP_MENU_ORDER[nextIdx]);
        } else {
          buttons[nextIdx]?.focus();
        }
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMenubarActiveIndex(index);
        setTopMenu(TOP_MENU_ORDER[index]);
      } else if (e.key === 'Escape' && openTopMenuName === null) {
        const prev = menubarReturnFocusRef.current;
        menubarReturnFocusRef.current = null;
        if (prev && document.contains(prev)) {
          prev.focus({ preventScroll: true });
        } else {
          buttons[index]?.blur();
        }
      }
    },
    [openTopMenuName, setTopMenu],
  );

  // Windows menubar convention: a clean solo Alt press-and-release (< 450ms,
  // no chords, no pointer activity) toggles focus onto the top menubar.
  // Long-pressing Alt (e.g. image eyedropper) or using Alt+Arrow/Alt+Enter never triggers it.
  useEffect(() => {
    let altDownAt: number | null = null;
    const cancel = () => {
      altDownAt = null;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'Alt' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        !e.repeat &&
        !e.isComposing
      ) {
        altDownAt = Date.now();
      } else {
        altDownAt = null;
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== 'Alt' || altDownAt === null) return;
      const elapsed = Date.now() - altDownAt;
      altDownAt = null;
      if (elapsed > 450 || e.defaultPrevented) return;
      if (useAppStore.getState().zenMode || modalBlockingRef.current) return;
      const buttons = menubarButtonsRef.current.filter(Boolean) as HTMLButtonElement[];
      if (buttons.length === 0) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const inMenubar = buttons.some((b) => b === activeEl);
      if (inMenubar) {
        setFileMenuOpen(false);
        setViewMenuOpen(false);
        setHelpMenuOpen(false);
        const prev = menubarReturnFocusRef.current;
        menubarReturnFocusRef.current = null;
        if (prev && document.contains(prev)) {
          prev.focus({ preventScroll: true });
        } else {
          buttons[0].blur();
        }
      } else {
        menubarReturnFocusRef.current = activeEl;
        buttons[0].focus({ preventScroll: true });
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('pointerdown', cancel, true);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('pointerdown', cancel, true);
      window.removeEventListener('blur', cancel);
    };
  }, [modalBlockingRef]);

  // Click-outside dismissal for compact popovers & file context menu
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (fileMenuOpen && fileMenuWrapRef.current && target && !fileMenuWrapRef.current.contains(target)) {
        setFileMenuOpen(false);
      }
      if (viewMenuOpen && viewMenuWrapRef.current && target && !viewMenuWrapRef.current.contains(target)) {
        setViewMenuOpen(false);
      }
      if (helpMenuOpen && helpMenuWrapRef.current && target && !helpMenuWrapRef.current.contains(target)) {
        setHelpMenuOpen(false);
      }
      if (tabMenuOpen && tabMenuWrapRef.current && target && !tabMenuWrapRef.current.contains(target)) {
        setTabMenuOpen(false);
      }
      if (fileContextMenu && contextMenuRef.current && target && !contextMenuRef.current.contains(target)) {
        setFileContextMenu(null);
      }
    };
    const dismissContextMenu = () => setFileContextMenu(null);
    window.addEventListener('mousedown', onPointerDown);
    if (fileContextMenu) {
      window.addEventListener('blur', dismissContextMenu);
      window.addEventListener('scroll', dismissContextMenu, true);
    }
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('blur', dismissContextMenu);
      window.removeEventListener('scroll', dismissContextMenu, true);
    };
  }, [fileMenuOpen, viewMenuOpen, helpMenuOpen, tabMenuOpen, fileContextMenu]);

  useEffect(() => {
    if (!fileContextMenu) return;
    focusFirstMenuItem(contextMenuRef.current);
    return registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => {
      setFileContextMenu(null);
      return true;
    });
  }, [fileContextMenu]);

  useEffect(() => {
    if (!fileMenuOpen && !viewMenuOpen && !helpMenuOpen && !tabMenuOpen) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      closeAllMenus();
      return true;
    });
  }, [fileMenuOpen, viewMenuOpen, helpMenuOpen, tabMenuOpen, closeAllMenus]);

  useEffect(() => {
    if (!zenMode) return;
    return registerDismissible(DISMISS_PRIORITY.MODE, () => {
      setZenMode(false);
      return true;
    });
  }, [zenMode, setZenMode]);

  const openFileContextMenu = useCallback(
    (
      e: ReactMouseEvent,
      uri: string,
      docId: number | null,
      viewerItems: ContextMenuContribution[] = [],
    ) => {
      e.preventDefault();
      e.stopPropagation();
      const menuWidth = 224;
      const menuHeight = (docId !== null ? 288 : 96) + viewerItems.length * 30;
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
      const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
      // A right click inside a document frame (EPUB books) reports frame coordinates.
      const point = toTopClientPoint(e.target as Node, e.clientX, e.clientY);
      const x = Math.max(8, Math.min(point.x, vw - menuWidth));
      const y = Math.max(8, Math.min(point.y, vh - menuHeight));
      setFileMenuOpen(false);
      setViewMenuOpen(false);
      setTabMenuOpen(false);
      setFileContextMenu({ x, y, uri, docId, viewerItems });
    },
    [],
  );

  const handleAppContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      // Taken for every event, so entries never leak into a later menu.
      const viewerItems = takeContextMenuContributions();
      if (e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      // Always suppress WebView2's native browser context menu (which exposes page Reload).
      e.preventDefault();
      // A folder's preview pane offers the same file menu as an open document (EXP-34).
      const host = target ? topLevelHost(target) : null;
      const previewUri = (host instanceof Element ? host : host?.parentElement)
        ?.closest<HTMLElement>('[data-preview-uri]')?.dataset.previewUri;
      if (previewUri && !paletteOpen && !entitlementOpen) {
        openFileContextMenu(e, previewUri, null, viewerItems);
        return;
      }
      if (
        focusedTab &&
        !paletteOpen &&
        !entitlementOpen &&
        target &&
        // Content of a document frame belongs to the workspace that shows the frame.
        mainWorkspaceRef.current?.contains(topLevelHost(target))
      ) {
        openFileContextMenu(e, focusedTab.uri, focusedTab.doc_id, viewerItems);
      } else {
        setFileContextMenu(null);
      }
    },
    [paletteOpen, entitlementOpen, focusedTab, mainWorkspaceRef, openFileContextMenu],
  );

  return {
    menubarActiveIndex,
    setMenubarActiveIndex,
    fileMenuOpen,
    setFileMenuOpen,
    viewMenuOpen,
    setViewMenuOpen,
    helpMenuOpen,
    setHelpMenuOpen,
    tabMenuOpen,
    setTabMenuOpen,
    fileContextMenu,
    setFileContextMenu,
    openTopMenuName,
    setTopMenu,
    stepOpenTopMenu,
    closeAllMenus,
    handleMenubarKeyDown,
    openFileContextMenu,
    handleAppContextMenu,
    fileMenuWrapRef,
    viewMenuWrapRef,
    helpMenuWrapRef,
    fileMenuRef,
    viewMenuRef,
    helpMenuRef,
    tabMenuWrapRef,
    menubarReturnFocusRef,
    menubarButtonsRef,
    contextMenuRef,
  };
}
