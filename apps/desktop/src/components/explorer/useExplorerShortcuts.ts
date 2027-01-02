import {
  useEffect,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { TFunction } from 'i18next';
import type { ExplorerItem } from '../../generated/core';
import { registerViewCommandProvider } from '../../utils/commandRegistry';
import { registerModeKeyHandler } from '../../utils/shortcut';
import { columnChain, columnChildUri } from './columns';
import type { ExplorerFileOpDialogState } from './ExplorerFileOpDialogs';
import type { InlineRenameState } from './ExplorerViewport';
import type { TypeJump } from './typeJump';
import type { ExplorerFileOpsStateRef } from './useExplorerFileOps';

export interface ExplorerColumnStateRef {
  viewMode: 'list' | 'columns' | 'grid';
  branchUri: string;
  columnItems: ReadonlyMap<string, ExplorerItem[]>;
  columnSelection: ReadonlyMap<string, string>;
  columnFocus: number;
}

export interface UseExplorerShortcutsOptions {
  viewId: string;
  uri: string;
  parent: string | null;
  viewMode: 'list' | 'columns' | 'grid';
  viewportHeight: number;
  rowHeight: number;
  contentRef: RefObject<HTMLDivElement | null>;
  filterInputRef: RefObject<HTMLInputElement | null>;
  addressOpenRef: MutableRefObject<boolean>;
  previewZoomedRef: MutableRefObject<boolean>;
  quickLookOpenRef?: MutableRefObject<boolean>;
  previewHiddenRef: MutableRefObject<boolean>;
  previewItemRef: MutableRefObject<ExplorerItem | null>;
  previewTimerRef: { readonly current: unknown };
  pendingGridItem: MutableRefObject<ExplorerItem | null>;
  stateRef: MutableRefObject<ExplorerFileOpsStateRef>;
  columnStateRef: MutableRefObject<ExplorerColumnStateRef>;
  gridLayout: MutableRefObject<{ gridCols: number; gridRowHeight: number }>;
  searchingRef: MutableRefObject<boolean>;
  orderPendingRef: MutableRefObject<boolean>;
  canWriteRef: MutableRefObject<boolean>;
  fileOpDialogRef: MutableRefObject<ExplorerFileOpDialogState | null>;
  inlineRenameRef: MutableRefObject<InlineRenameState | null>;
  shownUriRef: MutableRefObject<string | null>;
  navigateRef: MutableRefObject<(nextUri: string) => void>;
  typeJump: MutableRefObject<TypeJump>;
  setAddressOpen: Dispatch<SetStateAction<boolean>>;
  setPreviewZoomed: Dispatch<SetStateAction<boolean>>;
  setZoom: Dispatch<SetStateAction<number>>;
  setFileOpError: Dispatch<SetStateAction<string | null>>;
  setFileOpDialog: Dispatch<SetStateAction<ExplorerFileOpDialogState | null>>;
  setColumnFocus: Dispatch<SetStateAction<number>>;
  focusSurface: () => void;
  itemAt: (index: number) => ExplorerItem | null;
  moveFocus: (target: number, extend: boolean) => Promise<void>;
  stepFocus: (delta: number, extend: boolean) => void;
  openItem: (item: ExplorerItem) => Promise<void>;
  schedulePreview: (item: ExplorerItem | null, delayMs?: number) => void;
  selectAllInView: () => Promise<void>;
  jumpTo: (key: string) => Promise<void>;
  clearFilter: () => void;
  refresh: () => Promise<void>;
  goBack: () => void;
  goForward: () => void;
  openAddress: () => void;
  pasteLocation: () => Promise<void>;
  selectColumnItem: (columnUri: string, item: ExplorerItem, colIndex: number) => void;
  togglePreviewHidden: () => void;
  onSpacePreview?: (item: ExplorerItem | null) => void;
  onCloseQuickLook?: () => void;
  copyOrCutSelected: (mode: 'cut' | 'copy', primary?: ExplorerItem) => Promise<void>;
  pasteInto: (destDirUri: string) => Promise<void>;
  openRenameForItem: (item: ExplorerItem) => Promise<void>;
  openBatchRename: (primary?: ExplorerItem) => Promise<void>;
  undoLastFileOp: () => Promise<void>;
  redoLastFileOp: () => Promise<void>;
  openPermanentDeleteConfirm: (primary?: ExplorerItem) => Promise<void>;
  triggerTrashDelete: (primary?: ExplorerItem) => Promise<void>;
  t: TFunction<'common'>;
}

export function useExplorerShortcuts({
  viewId,
  uri,
  parent,
  viewMode,
  viewportHeight,
  rowHeight,
  contentRef,
  filterInputRef,
  addressOpenRef,
  previewZoomedRef,
  quickLookOpenRef,
  previewHiddenRef,
  previewItemRef,
  previewTimerRef,
  pendingGridItem,
  stateRef,
  columnStateRef,
  gridLayout,
  searchingRef,
  orderPendingRef,
  canWriteRef,
  fileOpDialogRef,
  inlineRenameRef,
  shownUriRef,
  navigateRef,
  typeJump,
  setAddressOpen,
  setPreviewZoomed,
  setZoom,
  setFileOpError,
  setFileOpDialog,
  setColumnFocus,
  focusSurface,
  itemAt,
  moveFocus,
  stepFocus,
  openItem,
  schedulePreview,
  selectAllInView,
  jumpTo,
  clearFilter,
  refresh,
  goBack,
  goForward,
  openAddress,
  pasteLocation,
  selectColumnItem,
  togglePreviewHidden,
  onSpacePreview,
  onCloseQuickLook,
  copyOrCutSelected,
  pasteInto,
  openRenameForItem,
  openBatchRename,
  undoLastFileOp,
  redoLastFileOp,
  openPermanentDeleteConfirm,
  triggerTrashDelete,
  t,
}: UseExplorerShortcutsOptions) {
  // mode:explorer keyboard dimension.
  useEffect(() => {
    const unregister = registerModeKeyHandler('mode:explorer', viewId, (e, ctx) => {
      // Preview body focus: keys belong to the viewer (Ctrl+F find,
      // arrows scroll), except Esc which returns to the list. EPUB
      // iframe keys arrive forwarded with their origin marked.
      const origin = ctx.originTarget as {
        closest?: (sel: string) => unknown;
        ownerDocument?: unknown;
      } | null;
      // A forwarded origin in another realm (EPUB sandbox iframe)
      // cannot closest() across the frame boundary; while the
      // explorer mode is active such keys come from the preview body.
      const inPreview =
        Boolean(origin?.closest?.('[data-explorer-preview]')) ||
        Boolean(
          origin?.ownerDocument && origin.ownerDocument !== document,
        );
      if (inPreview && e.key !== 'Escape') return false;
      const target = ctx.originTarget === window || ctx.originTarget === document
        ? document.activeElement : ctx.originTarget;
      const onSurface = target instanceof HTMLElement && contentRef.current?.contains(target) &&
        target.getAttribute('role') === 'listbox' && !inPreview;
      if (e.key === 'Escape') {
        if (addressOpenRef.current) { setAddressOpen(false); focusSurface(); return true; }
        if (quickLookOpenRef?.current) {
          onCloseQuickLook?.();
          focusSurface();
          return true;
        }
        if (previewZoomedRef.current) {
          setPreviewZoomed(false);
          focusSurface();
          return true;
        }
      }
      const { focusIndex: focus, viewTotal: total } = stateRef.current;
      const page = columnStateRef.current.viewMode === 'grid'
        ? Math.max(1, Math.floor(viewportHeight / gridLayout.current.gridRowHeight) - 1) * gridLayout.current.gridCols
        : Math.max(1, Math.floor(viewportHeight / rowHeight) - 1);
      if ((e.ctrlKey || e.metaKey) && !e.altKey && ['+', '=', '-', '0'].includes(e.key)) {
        setZoom((prev) =>
          e.key === '0'
            ? 1
            : Math.min(1.6, Math.max(0.8, Math.round((prev + (e.key === '-' ? -0.1 : 0.1)) * 10) / 10)),
        );
        return true;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'a') {
        if (!onSurface) return false;
        // Recursive results are single-select. Never mutate the hidden folder selection.
        if (searchingRef.current || orderPendingRef.current) return true;
        void selectAllInView();
        return true;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && onSurface && !ctx.isEditable && !e.isComposing && !searchingRef.current) {
        const lower = e.key.toLowerCase();
        if (lower === 'x' && canWriteRef.current && fileOpDialogRef.current === null) {
          const item = itemAt(focus);
          if (item || stateRef.current.selection.keys.size > 0) {
            void copyOrCutSelected('cut', item ?? undefined);
            return true;
          }
        } else if (lower === 'c' && canWriteRef.current && fileOpDialogRef.current === null) {
          const selText = typeof window !== 'undefined' ? window.getSelection?.()?.toString() ?? '' : '';
          if (!selText) {
            const item = itemAt(focus);
            if (item || stateRef.current.selection.keys.size > 0) {
              void copyOrCutSelected('copy', item ?? undefined);
              return true;
            }
          }
        } else if (lower === 'v' && canWriteRef.current && fileOpDialogRef.current === null) {
          void pasteInto(uri);
          return true;
        }
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !ctx.isEditable && !e.isComposing && !searchingRef.current && (onSurface || target === document.body) && canWriteRef.current && fileOpDialogRef.current === null && inlineRenameRef.current === null) {
        const k = e.key.toLowerCase();
        if (k === 'z' && !e.shiftKey) {
          void undoLastFileOp();
          return true;
        }
        if ((k === 'y' && !e.shiftKey) || (k === 'z' && e.shiftKey)) {
          void redoLastFileOp();
          return true;
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && !ctx.isEditable && !e.isComposing && e.key.toLowerCase() === 'n' && canWriteRef.current && fileOpDialogRef.current === null) {
        setFileOpError(null);
        setFileOpDialog({ kind: 'create_dir' });
        return true;
      }
      if (e.key === 'F5' && !ctx.mod && !e.altKey && !e.shiftKey) {
        void refresh();
        return true;
      }
      if (!e.shiftKey && (((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'l') ||
          (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'd'))) {
        openAddress();
        return true;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        if (ctx.isEditable) return false;
        if (e.key === 'ArrowLeft') { goBack(); return true; }
        if (e.key === 'ArrowRight') { goForward(); return true; }
        if (e.key === 'ArrowUp') {
          if (parent) navigateRef.current(parent);
          return true;
        }
        if (e.key.toLowerCase() === 'p') {
          togglePreviewHidden();
          return true;
        }
        return false;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') {
        filterInputRef.current?.focus();
        filterInputRef.current?.select();
        return true;
      }
      const { filterQuery: query, filterKind: kind } = stateRef.current;
      const active = query.trim() !== '' || kind !== 'all';
      if (e.key === 'Escape' && active && (onSurface || target === filterInputRef.current || target === document.body)) {
        clearFilter();
        return true;
      }
      // Never interpret activation of a toolbar button, menu or tree as a list action.
      if (!onSurface || e.ctrlKey || e.metaKey || e.altKey) return false;
      if (e.key.length !== 1 || (e.key === ' ' && !typeJump.current.active)) typeJump.current.reset();
      if (shownUriRef.current !== uri || (orderPendingRef.current && !searchingRef.current)) return true;
      // The results handle their own movement; only Space zooms the preview here.
      if (searchingRef.current) {
        if (e.key === ' ' && previewItemRef.current?.kind === 'file') setPreviewZoomed((z) => !z);
        return e.key.length === 1;
      }
      // EXP-13 grid: arrows move by one cell / one row.
      if (columnStateRef.current.viewMode === 'grid') {
        const cols = gridLayout.current.gridCols;
        if (e.key === 'ArrowRight') { void stepFocus(1, e.shiftKey); return true; }
        if (e.key === 'ArrowLeft') { void stepFocus(-1, e.shiftKey); return true; }
        if (e.key === 'ArrowDown') { void stepFocus(cols, e.shiftKey); return true; }
        if (e.key === 'ArrowUp') { void stepFocus(-cols, e.shiftKey); return true; }
      }
      // EXP-11 columns: Left/Right cross layers (logical direction),
      // Up/Down change the item in the focused column.
      if (columnStateRef.current.viewMode === 'columns') {
        const cols = columnStateRef.current;
        const chain = columnChain(cols.branchUri);
        const rtl = document.documentElement.dir === 'rtl';
        const deeper = rtl ? 'ArrowLeft' : 'ArrowRight';
        const shallower = rtl ? 'ArrowRight' : 'ArrowLeft';
        if (e.key === deeper || e.key === shallower) {
          const delta = e.key === deeper ? 1 : -1;
          setColumnFocus(Math.max(0, Math.min(chain.length - 1, cols.columnFocus + delta)));
          return true;
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          const columnUri = chain[Math.min(cols.columnFocus, chain.length - 1)];
          const items = cols.columnItems.get(columnUri) ?? [];
          if (items.length === 0) return true;
          const current = items.findIndex(
            (it) => it.name === cols.columnSelection.get(columnUri),
          );
          const next = Math.max(
            0,
            Math.min(items.length - 1, (current < 0 ? 0 : current) + (e.key === 'ArrowDown' ? 1 : -1)),
          );
          selectColumnItem(columnUri, items[next], cols.columnFocus);
          return true;
        }
        if (e.key === 'Enter') {
          const columnUri = chain[Math.min(cols.columnFocus, chain.length - 1)];
          const selected = (cols.columnItems.get(columnUri) ?? []).find(
            (it) => it.name === cols.columnSelection.get(columnUri),
          );
          if (selected) {
            const isDir = selected.kind === 'directory' || selected.kind === 'volume';
            if (isDir) navigateRef.current(selected.uri ?? columnChildUri(columnUri, selected.name, true));
            else void openItem({ ...selected, uri: selected.uri ?? columnChildUri(columnUri, selected.name, false) });
          }
          return true;
        }
      }
      // Bare characters jump to a name; filtering has its own field (Ctrl+F).
      // Space belongs to the word being typed, otherwise it zooms the preview
      // (EXP-08a). IME composition never reaches here (dispatcher layer 1).
      if (e.key.length === 1 && (e.key !== ' ' || typeJump.current.active)) {
        void jumpTo(e.key);
        return true;
      }
      if (e.key === ' ') {
        const item = pendingGridItem.current ?? previewItemRef.current ?? itemAt(focus);
        if (onSpacePreview) {
          onSpacePreview(item);
          return true;
        }
        if (!previewHiddenRef.current) {
          if (item?.kind !== 'file') return true;
          if (!previewItemRef.current || previewTimerRef.current !== null) schedulePreview(item, 0);
          setPreviewZoomed((z) => !z);
        }
        return true;
      }
      switch (e.key) {
        case 'ArrowDown':
          void stepFocus(1, e.shiftKey);
          return true;
        case 'ArrowUp':
          void stepFocus(-1, e.shiftKey);
          return true;
        case 'PageDown':
          void moveFocus(focus + page, e.shiftKey);
          return true;
        case 'PageUp':
          void moveFocus(focus - page, e.shiftKey);
          return true;
        case 'Home':
          void moveFocus(0, e.shiftKey);
          return true;
        case 'End':
          void moveFocus(total - 1, e.shiftKey);
          return true;
        case 'Enter': {
          const item = itemAt(focus);
          if (item) void openItem(item);
          return true;
        }
        case 'F2': {
          if (ctx.isEditable || e.isComposing || !canWriteRef.current || fileOpDialogRef.current !== null || e.shiftKey) {
            return false;
          }
          if (!searchingRef.current && stateRef.current.selection.keys.size >= 2) {
            void openBatchRename();
            return true;
          }
          const item = itemAt(focus);
          if (item) void openRenameForItem(item);
          return true;
        }
        case 'Delete': {
          if (ctx.isEditable || e.isComposing || !canWriteRef.current || fileOpDialogRef.current !== null) {
            return false;
          }
          const item = itemAt(focus);
          if (e.shiftKey) void openPermanentDeleteConfirm(item ?? undefined);
          else void triggerTrashDelete(item ?? undefined);
          return true;
        }
        case 'Backspace': {
          if (parent) navigateRef.current(parent);
          return true;
        }
        default:
          return false;
      }
    });
    return () => {
      unregister();
    };
  }, [
    viewId,
    uri,
    parent,
    moveFocus,
    stepFocus,
    openItem,
    itemAt,
    schedulePreview,
    selectAllInView,
    viewportHeight,
    rowHeight,
    jumpTo,
    clearFilter,
    refresh,
    goBack,
    goForward,
    selectColumnItem,
    togglePreviewHidden,
    copyOrCutSelected,
    pasteInto,
    openRenameForItem,
    openBatchRename,
    undoLastFileOp,
    redoLastFileOp,
    openPermanentDeleteConfirm,
    triggerTrashDelete,
    viewMode,
    contentRef,
    filterInputRef,
    addressOpenRef,
    previewZoomedRef,
    previewHiddenRef,
    previewItemRef,
    previewTimerRef,
    pendingGridItem,
    stateRef,
    columnStateRef,
    gridLayout,
    searchingRef,
    orderPendingRef,
    canWriteRef,
    fileOpDialogRef,
    inlineRenameRef,
    shownUriRef,
    navigateRef,
    typeJump,
    setAddressOpen,
    setPreviewZoomed,
    setZoom,
    setFileOpError,
    setFileOpDialog,
    setColumnFocus,
    focusSurface,
  ]);

  useEffect(
    () =>
      registerViewCommandProvider(viewId, 'mode:explorer', () => [
        {
          id: 'explorer.refresh',
          label: t('explorer.refresh'),
          shortcut: 'F5 / Ctrl+R',
          run: () => void refresh(),
        },
        {
          id: 'explorer.filter',
          label: t('explorer.filter'),
          shortcut: 'Ctrl+F',
          run: () => filterInputRef.current?.focus(),
        },
        {
          id: 'explorer.filter_clear',
          label: t('explorer.filter_clear'),
          shortcut: 'Esc',
          run: () => clearFilter(),
        },
        {
          id: 'explorer.nav_back',
          label: t('explorer.back'),
          shortcut: 'Alt+←',
          run: () => goBack(),
        },
        {
          id: 'explorer.nav_forward',
          label: t('explorer.forward'),
          shortcut: 'Alt+→',
          run: () => goForward(),
        },
        {
          id: 'explorer.address',
          label: t('explorer.address'),
          shortcut: 'Ctrl+L',
          run: openAddress,
        },
        {
          id: 'explorer.paste_path',
          label: t('explorer.paste_path'),
          run: () => void pasteLocation(),
        },
        {
          id: 'explorer.up',
          label: t('explorer.up'),
          shortcut: 'Alt+↑',
          run: () => {
            if (parent) navigateRef.current(parent);
          },
        },
      ]),
    [viewId, uri, parent, t, clearFilter, goBack, goForward, refresh, pasteLocation, openAddress, filterInputRef, navigateRef],
  );
}
