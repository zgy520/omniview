import { useEffect, useLayoutEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { TFunction } from 'i18next';
import type { CanvasBlockDto, CanvasViewport } from '../../generated/core';
import { contributeViewerCommands } from '../../utils/commandRegistry';
import { registerDocumentKeyHandler } from '../../utils/shortcut';
import {
  notifyFindCapabilityChanged,
  registerFindCapability,
} from '../../viewers/findCapability';
import { registerPrintCapability } from '../../viewers/printCapability';
import { registerZoomFitCapability } from '../../viewers/zoomFitCapability';
import type { PaperStyle } from './CanvasToolbar';

export interface UseCanvasCommandsOptions {
  docId?: number;
  viewId: string;
  viewportRef: MutableRefObject<CanvasViewport>;
  blocksRef: MutableRefObject<CanvasBlockDto[]>;
  searchInputRef: MutableRefObject<HTMLInputElement | null>;
  searchOpen: boolean;
  searchMatchesLength: number;
  searchIndex: number;
  selectedBlockIds: ReadonlySet<string>;
  selectedEdgeId: string | null;
  ownsMediaKeys: (target: EventTarget | null) => boolean;
  t: TFunction;
  fitView: () => void;
  zoomAt: (zoom: number) => void;
  zoomToSelection: () => void;
  flushSave: () => Promise<unknown>;
  handlePrint: () => Promise<void>;
  handleUndo: () => void;
  handleRedo: () => void;
  duplicateSelection: () => void;
  deleteSelection: () => void;
  focusSearchMatch: (index: number) => void;
  addTextFromAction: () => void;
  addFrame: (around: ReadonlySet<string> | null, at?: { wx: number; wy: number }) => void;
  addTable: () => void;
  handleExportPng: () => Promise<void>;
  handleExportOvnote: () => Promise<void>;
  handleExportMarkdownDir: () => Promise<void>;
  setSearchOpen: Dispatch<SetStateAction<boolean>>;
  setSelectedBlockIds: Dispatch<SetStateAction<Set<string>>>;
  setSelectedEdgeId: Dispatch<SetStateAction<string | null>>;
  setPaperStyle: Dispatch<SetStateAction<PaperStyle>>;
}

/**
 * Registers unified shell controllers (View menu Zoom, File menu Save,
 * Command Palette, and document-scoped keyboard shortcuts) for the canvas.
 */
export function useCanvasCommands({
  docId,
  viewId,
  viewportRef,
  blocksRef,
  searchInputRef,
  searchOpen,
  searchMatchesLength,
  searchIndex,
  selectedBlockIds,
  selectedEdgeId,
  ownsMediaKeys,
  t,
  fitView,
  zoomAt,
  zoomToSelection,
  flushSave,
  handlePrint,
  handleUndo,
  handleRedo,
  duplicateSelection,
  deleteSelection,
  focusSearchMatch,
  addTextFromAction,
  addFrame,
  addTable,
  handleExportPng,
  handleExportOvnote,
  handleExportMarkdownDir,
  setSearchOpen,
  setSelectedBlockIds,
  setSelectedEdgeId,
  setPaperStyle,
}: UseCanvasCommandsOptions): void {
  const searchStateRef = useRef({ searchOpen, searchMatchesLength, searchIndex, focusSearchMatch });
  searchStateRef.current = { searchOpen, searchMatchesLength, searchIndex, focusSearchMatch };
  const handlePrintRef = useRef(handlePrint);
  handlePrintRef.current = handlePrint;

  useEffect(() => {
    notifyFindCapabilityChanged();
  }, [searchOpen]);

  useLayoutEffect(() => {
    return registerPrintCapability(viewId, {
      print: () => {
        void handlePrintRef.current();
      },
    });
  }, [viewId]);

  useLayoutEffect(() => {
    const openFind = () => {
      setSearchOpen(true);
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus({ preventScroll: true });
        searchInputRef.current?.select();
      });
    };
    return registerFindCapability(viewId, {
      open: openFind,
      close: () => setSearchOpen(false),
      toggle: () => {
        if (searchStateRef.current.searchOpen) setSearchOpen(false);
        else openFind();
      },
      step: (delta) => {
        const s = searchStateRef.current;
        if (s.searchMatchesLength > 0) s.focusSearchMatch(s.searchIndex + delta);
      },
      isOpen: () => searchStateRef.current.searchOpen,
    });
  }, [viewId, searchInputRef, setSearchOpen]);

  useLayoutEffect(() => {
    return registerZoomFitCapability(viewId, {
      fitPage: fitView,
      fitLabelKeys: { fit_page: 'notes.fit_view' },
      zoomIn: () => zoomAt(viewportRef.current.zoom * 1.2),
      zoomOut: () => zoomAt(viewportRef.current.zoom / 1.2),
      resetZoom: () => zoomAt(1),
      getZoomLabel: () => `${Math.round(viewportRef.current.zoom * 100)}%`,
    });
  }, [fitView, viewId, viewportRef, zoomAt]);

  useEffect(() => {
    if (docId === undefined) return;
    const openFind = () => {
      setSearchOpen(true);
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus({ preventScroll: true });
        searchInputRef.current?.select();
      });
    };
    const unregKey = registerDocumentKeyHandler(docId, (e, ctx) => {
      if (e.defaultPrevented || e.isComposing) return false;
      if (
        e.key === 'F3' &&
        searchOpen &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        searchMatchesLength > 0
      ) {
        e.preventDefault();
        focusSearchMatch(searchIndex + (e.shiftKey ? -1 : 1));
        return true;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === 'f') {
          e.preventDefault();
          openFind();
          return true;
        }
        if (k === 's') {
          e.preventDefault();
          void flushSave();
          return true;
        }
        if (k === 'p' && !e.shiftKey) {
          e.preventDefault();
          void handlePrint();
          return true;
        }
        if (!ctx.isEditable && !ownsMediaKeys(e.target)) {
          if (k === 'z' || e.code === 'KeyZ') {
            e.preventDefault();
            if (e.shiftKey) handleUndoOrRedo(e.shiftKey, handleUndo, handleRedo);
            else handleUndo();
            return true;
          }
          if (k === 'y' || e.code === 'KeyY') {
            e.preventDefault();
            handleRedo();
            return true;
          }
          if (k === '0') {
            e.preventDefault();
            zoomAt(1);
            return true;
          }
          if (k === '=' || k === '+') {
            e.preventDefault();
            zoomAt(viewportRef.current.zoom * 1.2);
            return true;
          }
          if (k === '-') {
            e.preventDefault();
            zoomAt(viewportRef.current.zoom / 1.2);
            return true;
          }
          if (k === 'a') {
            e.preventDefault();
            setSelectedBlockIds(new Set(blocksRef.current.map((b) => b.id)));
            setSelectedEdgeId(null);
            return true;
          }
          if (k === 'd' && selectedBlockIds.size > 0) {
            e.preventDefault();
            duplicateSelection();
            return true;
          }
        }
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && !ctx.isEditable && !ownsMediaKeys(e.target)) {
        if (selectedBlockIds.size > 0 || selectedEdgeId) {
          e.preventDefault();
          deleteSelection();
          return true;
        }
      }
      return false;
    });
    const unregCmd = contributeViewerCommands(docId, () => [
      {
        id: 'editor.save',
        label: t('editor.save'),
        shortcut: 'Ctrl+S',
        group: t('shortcuts.group_canvas'),
        run: () => void flushSave(),
      },
      {
        id: 'canvas.add_text',
        label: t('notes.new_text_block'),
        group: t('shortcuts.group_canvas'),
        run: addTextFromAction,
      },
      {
        id: 'canvas.find',
        label: t('notes.search_canvas'),
        shortcut: 'Ctrl+F',
        group: t('shortcuts.group_canvas'),
        run: openFind,
      },
      {
        id: 'canvas.fit_view',
        label: t('notes.fit_view'),
        shortcut: 'Shift+1',
        group: t('shortcuts.group_canvas'),
        run: fitView,
      },
      ...(selectedBlockIds.size
        ? [
            {
              id: 'canvas.zoom_to_selection',
              label: t('notes.zoom_to_selection'),
              shortcut: 'Shift+2',
              group: t('shortcuts.group_canvas'),
              run: zoomToSelection,
            },
          ]
        : []),
      {
        id: 'canvas.add_frame',
        label: t('notes.add_frame'),
        shortcut: 'Ctrl+G',
        group: t('shortcuts.group_canvas'),
        run: () => addFrame(selectedBlockIds.size > 0 ? selectedBlockIds : null),
      },
      {
        id: 'canvas.add_table',
        label: t('notes.add_table'),
        group: t('shortcuts.group_canvas'),
        run: () => addTable(),
      },
      {
        id: 'canvas.export_png',
        label: t('notes.export_png'),
        group: t('shortcuts.group_canvas'),
        run: () => void handleExportPng(),
      },
      {
        id: 'canvas.toggle_grid',
        label: t('notes.paper_dots'),
        group: t('shortcuts.group_canvas'),
        run: () => setPaperStyle((s) => (s === 'blank' ? 'dots' : 'blank')),
      },
      {
        id: 'canvas.export_ovnote',
        label: t('notes.export_ovnote'),
        group: t('shortcuts.group_canvas'),
        run: () => void handleExportOvnote(),
      },
      {
        id: 'canvas.export_markdown',
        label: t('notes.export_markdown'),
        group: t('shortcuts.group_canvas'),
        run: () => void handleExportMarkdownDir(),
      },
    ]);
    return () => {
      unregKey();
      unregCmd();
    };
  }, [
    addFrame,
    addTable,
    addTextFromAction,
    blocksRef,
    deleteSelection,
    docId,
    duplicateSelection,
    fitView,
    flushSave,
    focusSearchMatch,
    handleExportMarkdownDir,
    handleExportOvnote,
    handleExportPng,
    handlePrint,
    handleRedo,
    handleUndo,
    ownsMediaKeys,
    searchIndex,
    searchInputRef,
    searchMatchesLength,
    searchOpen,
    selectedBlockIds,
    selectedEdgeId,
    setPaperStyle,
    setSearchOpen,
    setSelectedBlockIds,
    setSelectedEdgeId,
    t,
    viewportRef,
    zoomAt,
    zoomToSelection,
  ]);
}

function handleUndoOrRedo(shiftKey: boolean, onUndo: () => void, onRedo: () => void): void {
  if (shiftKey) onRedo();
  else onUndo();
}
