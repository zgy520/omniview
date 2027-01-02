import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { TFunction } from 'i18next';
import { decodeTextIndexCompleted, decodeTextSearchCompleted } from '../../services/textClient';
import { engineClient } from '../../services/engineClient';
import { subscribeViewerEvents } from '../../services/viewerEvents';
import type {
  AnchorCoordinate,
  DocOpenResponse,
  MarkdownWidthMode,
  TextDocumentInfo,
  TextLineSlice,
  TextViewMode,
} from '../../types/engine';
import {
  registerViewerCommandProvider,
  type ViewerPaletteCommand,
} from '../../utils/commandRegistry';
import type { ReadingProgress } from '../../utils/readingProgress';
import { formatResourceUriLocation } from '../../utils/resourceUri';
import {
  DISMISS_PRIORITY,
  isPropertiesShortcut,
  isZoomInShortcut,
  isZoomOutShortcut,
  isZoomResetShortcut,
  registerDismissible,
  registerDocumentKeyHandler,
} from '../../utils/shortcut';
import { registerPropertiesCapability } from '../../viewers/propertiesCapability';
import { emitZoomFeedback, registerZoomFitCapability } from '../../viewers/zoomFitCapability';
import { bookmarkCommands, bookmarkShortcut } from '../../viewers/bookmarkCapability';
import {
  notifyFindCapabilityChanged,
  registerFindCapability,
} from '../../viewers/findCapability';
import { registerPrintCapability } from '../../viewers/printCapability';
import type { ViewerFileContextActions } from '../FileContextMenuActions';
import type { TextContextMenuState, TextWheelState } from './useTextLineInteractions';
import { printMarkdownArticle } from './utils/markdownPrint';

export interface UseTextShellBindingsOptions {
  tab: DocOpenResponse;
  textViewId: string;
  defaultFontSize: number;
  info: TextDocumentInfo | null;
  setInfo: Dispatch<SetStateAction<TextDocumentInfo | null>>;
  viewMode: TextViewMode;
  wrap: boolean;
  setWrap: Dispatch<SetStateAction<boolean>>;
  setShowWhitespace: Dispatch<SetStateAction<boolean>>;
  adjustFontSize: (step: -1 | 1) => number;
  resetFontSize: () => number;
  fontSizeRef: MutableRefObject<number>;
  progress: ReadingProgress;
  startLine: number;
  totalLines: number;
  lines: TextLineSlice[];
  focusedLine: TextLineSlice | null;
  logToolbar: boolean;
  showTail: boolean;
  showTimeline: boolean;
  mdWidthMode: MarkdownWidthMode;
  setMdWidthMode: Dispatch<SetStateAction<MarkdownWidthMode>>;
  mdPrintRef: MutableRefObject<(() => void) | null>;
  searchOpen: boolean;
  setSearchOpen: Dispatch<SetStateAction<boolean>>;
  searchInputRef: RefObject<HTMLInputElement | null>;
  closeSearchBarAndReset: () => void;
  resultsDrawerOpen: boolean;
  setResultsDrawerOpen: Dispatch<SetStateAction<boolean>>;
  isFilterActive: boolean;
  filteredLines: TextLineSlice[];
  enqueueSearchHitBatch: (requestId: number, anchors: AnchorCoordinate[]) => void;
  handleSearchCompleted: (
    requestId: number,
    payload: NonNullable<ReturnType<typeof decodeTextSearchCompleted>>['payload'],
  ) => void;
  tailEnabled: boolean;
  toggleTail: () => void;
  handleToggleTail: () => void;
  setHistogramOpen: Dispatch<SetStateAction<boolean>>;
  bookmarkAvailable: boolean;
  bookmarkCount: number;
  handleToggleBookmark: (line?: TextLineSlice) => void;
  handleStepBookmark: (delta: -1 | 1) => void;
  exportOpen: boolean;
  gotoOpen: boolean;
  setGotoOpen: Dispatch<SetStateAction<boolean>>;
  setGotoError: Dispatch<SetStateAction<string | null>>;
  setDiffPickerOpen: Dispatch<SetStateAction<boolean>>;
  setPropertiesOpen: Dispatch<SetStateAction<boolean>>;
  openTextPrintModal: () => void;
  toolsMenuOpen: boolean;
  setToolsMenuOpen: Dispatch<SetStateAction<boolean>>;
  toolsMenuWrapRef: RefObject<HTMLDivElement | null>;
  contextMenu: TextContextMenuState | null;
  setContextMenu: Dispatch<SetStateAction<TextContextMenuState | null>>;
  contextMenuRef: RefObject<HTMLDivElement | null>;
  inspectedLine: TextLineSlice | null;
  setInspectedLine: Dispatch<SetStateAction<TextLineSlice | null>>;
  sourceActions: {
    selectAll: () => boolean;
    copy: () => boolean;
  };
  scrollByLines: (deltaLines: number, boundaryJump?: boolean) => void;
  scrollToTailEnd: (rowCount: number) => void;
  pendingLogEnd: MutableRefObject<number | null>;
  latestStateRef: MutableRefObject<{ startLine: number }>;
  needsScrollSyncRef: MutableRefObject<boolean>;
  handleF3StepRef: MutableRefObject<(delta: -1 | 1) => void>;
  altLActionRef: MutableRefObject<() => void>;
  closeSearchBarRef: MutableRefObject<() => void>;
  wheelStateRef: MutableRefObject<TextWheelState>;
  onReloadTab?: (docId: number) => void;
  onRevealUri?: (uri: string) => void;
  onOpenWithDefaultApp?: (uri: string) => void;
  onRequestEdit?: (ctx: { line?: number; encoding?: string }) => void;
  t: TFunction<'common'>;
}

export function useTextShellBindings({
  tab,
  textViewId,
  defaultFontSize,
  info,
  setInfo,
  viewMode,
  wrap,
  setWrap,
  setShowWhitespace,
  adjustFontSize,
  resetFontSize,
  fontSizeRef,
  progress,
  startLine,
  totalLines,
  lines,
  focusedLine,
  logToolbar,
  showTail,
  showTimeline,
  mdWidthMode,
  setMdWidthMode,
  mdPrintRef,
  searchOpen,
  setSearchOpen,
  searchInputRef,
  closeSearchBarAndReset,
  resultsDrawerOpen,
  setResultsDrawerOpen,
  isFilterActive,
  filteredLines,
  enqueueSearchHitBatch,
  handleSearchCompleted,
  tailEnabled,
  toggleTail,
  handleToggleTail,
  setHistogramOpen,
  bookmarkAvailable,
  bookmarkCount,
  handleToggleBookmark,
  handleStepBookmark,
  exportOpen,
  gotoOpen,
  setGotoOpen,
  setGotoError,
  setDiffPickerOpen,
  setPropertiesOpen,
  openTextPrintModal,
  toolsMenuOpen,
  setToolsMenuOpen,
  toolsMenuWrapRef,
  contextMenu,
  setContextMenu,
  contextMenuRef,
  inspectedLine,
  setInspectedLine,
  sourceActions,
  scrollByLines,
  scrollToTailEnd,
  pendingLogEnd,
  latestStateRef,
  needsScrollSyncRef,
  handleF3StepRef,
  altLActionRef,
  closeSearchBarRef,
  wheelStateRef,
  onReloadTab,
  onRevealUri,
  onOpenWithDefaultApp,
  onRequestEdit,
  t,
}: UseTextShellBindingsOptions): ViewerFileContextActions {
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;

  useEffect(() => {
    notifyFindCapabilityChanged();
  }, [searchOpen]);

  const shellCtrlRef = useRef({
    setMdWidthMode,
    mdWidthMode,
    wrap,
    adjustFontSize,
    resetFontSize,
    openFind: () => {},
    closeFind: () => {},
    toggleFind: () => {},
    openProperties: () => {},
    openPrint: () => {},
  });
  shellCtrlRef.current = {
    setMdWidthMode,
    mdWidthMode,
    wrap,
    adjustFontSize,
    resetFontSize,
    openFind: () => {
      setSearchOpen(true);
      window.setTimeout(() => {
        const input = searchInputRef.current;
        input?.focus();
        input?.select();
      }, 0);
    },
    closeFind: () => closeSearchBarAndReset(),
    toggleFind: () => {
      if (searchOpenRef.current) {
        closeSearchBarAndReset();
      } else {
        setSearchOpen(true);
        window.setTimeout(() => {
          const input = searchInputRef.current;
          input?.focus();
          input?.select();
        }, 0);
      }
    },
    openProperties: () => setPropertiesOpen(true),
    openPrint: openTextPrintModal,
  };

  useLayoutEffect(() => {
    return registerFindCapability(textViewId, {
      open: () => shellCtrlRef.current.openFind(),
      close: () => shellCtrlRef.current.closeFind(),
      toggle: () => shellCtrlRef.current.toggleFind(),
      step: (delta) => handleF3StepRef.current(delta),
      isOpen: () => searchOpenRef.current,
    });
  }, [handleF3StepRef, textViewId]);

  const isMarkdownDoc = Boolean(info?.is_markdown);
  const printActionRef = useRef<() => void>(() => {});
  printActionRef.current =
    isMarkdownDoc && viewMode === 'markdown'
      ? () => {
          if (mdPrintRef.current) mdPrintRef.current();
          else printMarkdownArticle(window, tab.doc_id);
        }
      : () => shellCtrlRef.current.openPrint();

  useLayoutEffect(() => {
    return registerPrintCapability(textViewId, {
      print: () => printActionRef.current(),
    });
  }, [textViewId]);

  useLayoutEffect(() => {
    const fitProps =
      viewMode === 'csv_table'
        ? {}
        : viewMode === 'markdown'
          ? {
              fitLabelKeys: { fit_width: 'text_viewer.md_width_full', actual_size: 'text_viewer.md_width_standard' },
              fitWidth: () => { progress.accept(); shellCtrlRef.current.setMdWidthMode('full'); },
              actualSize: () => { progress.accept(); shellCtrlRef.current.setMdWidthMode('standard'); },
              getActiveMode: () =>
                (shellCtrlRef.current.mdWidthMode === 'full' ? 'fit_width' : 'actual_size') as
                  | 'fit_width'
                  | 'actual_size',
            }
          : {
              fitLabelKeys: { fit_width: 'text_viewer.wrap_on', actual_size: 'text_viewer.wrap_off' },
              fitWidth: () => { progress.accept(); setWrap(true); },
              actualSize: () => { progress.accept(); setWrap(false); },
              getActiveMode: () =>
                (shellCtrlRef.current.wrap ? 'fit_width' : 'actual_size') as
                  | 'fit_width'
                  | 'actual_size',
            };
    return registerZoomFitCapability(textViewId, {
      ...fitProps,
      zoomIn: () => shellCtrlRef.current.adjustFontSize(1),
      zoomOut: () => shellCtrlRef.current.adjustFontSize(-1),
      resetZoom: () => shellCtrlRef.current.resetFontSize(),
      getZoomLabel: () => `${Math.round((fontSizeRef.current / defaultFontSize) * 100)}%`,
      documentActionsInMenu: logToolbar,
    });
  }, [textViewId, viewMode, mdWidthMode, wrap, isMarkdownDoc, logToolbar, progress, setWrap, fontSizeRef, defaultFontSize]);

  useLayoutEffect(() => {
    return registerPropertiesCapability(textViewId, {
      openProperties: () => shellCtrlRef.current.openProperties(),
      propertiesLabelKey: 'menu.document_properties',
    });
  }, [textViewId]);

  // Listen to background sparse index completion and streaming search hits
  useEffect(() => {
    const subscription = subscribeViewerEvents((evt) => {
      if (
        evt.event === 'viewer_event' &&
        evt.viewer_kind === 'text' &&
        evt.doc_id === tab.doc_id
      ) {
        const searchCompleted = decodeTextSearchCompleted(evt);
        if (searchCompleted) {
          handleSearchCompleted(searchCompleted.requestId, searchCompleted.payload);
          return;
        }
        const completed = decodeTextIndexCompleted(evt);
        if (!completed) return;
        const completedTotalLines = completed.total_lines;
        if (latestStateRef.current.startLine > 0) {
          needsScrollSyncRef.current = true;
        }
        // LOG-16: never regress a total a tail poll already advanced
        // past this completion snapshot.
        setInfo((prev) =>
          prev
            ? {
                ...prev,
                total_lines: Math.max(prev.total_lines, completedTotalLines),
                indexing_complete: true,
              }
            : prev,
        );
      } else if (evt.event === 'search_hit_batch' && evt.doc_id === tab.doc_id) {
        enqueueSearchHitBatch(evt.request_id, evt.anchors);
      }
    });
    return subscription.dispose;
  }, [tab.doc_id, enqueueSearchHitBatch, handleSearchCompleted, latestStateRef, needsScrollSyncRef, setInfo]);

  // Fallback polling while large-file background indexing is running in case completion event raced
  const hasInfo = info !== null;
  const isIndexingComplete = info?.indexing_complete ?? true;
  useEffect(() => {
    if (pendingLogEnd.current !== tab.doc_id || !hasInfo || !isIndexingComplete) return;
    pendingLogEnd.current = null;
    scrollToTailEnd(totalLines);
  }, [hasInfo, isIndexingComplete, pendingLogEnd, scrollToTailEnd, tab.doc_id, totalLines]);
  useEffect(() => {
    if (!hasInfo || isIndexingComplete) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void engineClient.textGetInfo(tab.doc_id).then((next) => {
        if (cancelled) return;
        setInfo((prev) => {
          if (!prev) return prev;
          // LOG-16: an in-flight poll resolving after index_completed
          // must not regress total/indexing state (same stale-snapshot
          // race as the viewport path).
          const total = Math.max(prev.total_lines, next.total_lines);
          const indexingComplete = prev.indexing_complete || next.indexing_complete;
          if (prev.total_lines === total && prev.indexing_complete === indexingComplete) {
            return prev;
          }
          if (latestStateRef.current.startLine > 0) {
            needsScrollSyncRef.current = true;
          }
          return { ...next, total_lines: total, indexing_complete: indexingComplete };
        });
      });
    }, 400);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [tab.doc_id, isIndexingComplete, hasInfo, latestStateRef, needsScrollSyncRef, setInfo]);

  const fileContextActions = useMemo<ViewerFileContextActions>(
    () => ({
      resourceUri: tab.uri,
      onReload: onReloadTab ? () => onReloadTab(tab.doc_id) : undefined,
      onRevealInFolder: () => {
        if (onRevealUri) {
          onRevealUri(tab.uri);
        } else {
          void engineClient.revealInFileManager(tab.uri);
        }
      },
      onOpenWithDefaultApp: () => {
        if (onOpenWithDefaultApp) {
          onOpenWithDefaultApp(tab.uri);
        } else {
          void engineClient.openWithDefaultApp(tab.uri);
        }
      },
      onCopyPath: () => {
        const fullPath = formatResourceUriLocation(tab.uri, tab.metadata.title).fullPath;
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(fullPath).catch(() => {});
        }
      },
      docId: tab.doc_id,
    }),
    [onOpenWithDefaultApp, onReloadTab, onRevealUri, tab.doc_id, tab.metadata.title, tab.uri],
  );

  // Layered Escape dismissibles for TextViewer overlays & bars
  useEffect(() => {
    if (!contextMenu) return;
    return registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => {
      setContextMenu(null);
      return true;
    });
  }, [contextMenu, setContextMenu]);

  useEffect(() => {
    if (!inspectedLine) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setInspectedLine(null);
      return true;
    });
  }, [inspectedLine, setInspectedLine]);

  useEffect(() => {
    if (!resultsDrawerOpen && !searchOpen) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      if (resultsDrawerOpen) {
        setResultsDrawerOpen(false);
        return true;
      }
      if (searchOpen) {
        closeSearchBarRef.current();
        return true;
      }
      return false;
    });
  }, [closeSearchBarRef, resultsDrawerOpen, searchOpen, setResultsDrawerOpen]);

  const adaptiveCapsRef = useRef({ showTail: false, showTimeline: false });
  adaptiveCapsRef.current = { showTail, showTimeline };

  const keyStateRef = useRef({
    info,
    onRequestEdit,
    handleToggleBookmark,
    handleStepBookmark,
    toggleTail,
  });
  keyStateRef.current = {
    info,
    onRequestEdit,
    handleToggleBookmark,
    handleStepBookmark,
    toggleTail,
  };

  // Keyboard shortcuts: Ctrl+F, Ctrl+G, F2 / Shift+F2 bookmarks, Alt+Z/T/H, font zoom, source scrolling
  useEffect(() => {
    return registerDocumentKeyHandler(tab.doc_id, (e, ctx) => {
      if (isPropertiesShortcut(e, ctx)) {
        e.preventDefault();
        setPropertiesOpen((v) => !v);
        return true;
      }
      if (ctx.mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'p' && viewMode !== 'markdown') {
        e.preventDefault();
        shellCtrlRef.current.openPrint();
        return true;
      }
      if (ctx.mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'e' && !ctx.isEditable && !e.isComposing && keyStateRef.current.onRequestEdit) {
        e.preventDefault();
        keyStateRef.current.onRequestEdit({ line: startLine + 1, encoding: keyStateRef.current.info?.encoding });
        return true;
      }
      if (ctx.mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a' && !ctx.isEditable &&
          viewMode === 'source' && sourceActions.selectAll()) {
        e.preventDefault();
        return true;
      }
      if (ctx.mod && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setSearchOpen(true);
        window.setTimeout(() => {
          const input = searchInputRef.current;
          input?.focus();
          input?.select();
        }, 0);
        return true;
      }
      if (e.key === 'F3' && !ctx.mod && !e.altKey) {
        e.preventDefault();
        handleF3StepRef.current(e.shiftKey ? -1 : 1);
        return true;
      }
      if (e.altKey && e.key.toLowerCase() === 'l' && searchOpen) {
        e.preventDefault();
        altLActionRef.current();
        return true;
      }
      if (ctx.mod && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        setGotoError(null);
        setGotoOpen((open) => !open);
        return true;
      }
      const bookmarkAction = bookmarkShortcut(e, ctx.mod);
      if (bookmarkAction) {
        if (!bookmarkAvailable || ctx.isEditable) return false;
        e.preventDefault();
        if (bookmarkAction !== 'toggle') {
          keyStateRef.current.handleStepBookmark(bookmarkAction === 'previous' ? -1 : 1);
        } else if (viewMode !== 'source') {
          keyStateRef.current.handleToggleBookmark();
        } else {
          const activeLines = isFilterActive ? filteredLines : lines;
          const visibleFocused = activeLines.find((item) => item.line_number === focusedLine?.line_number);
          const target = visibleFocused ?? activeLines[0] ?? null;
          if (target) {
            keyStateRef.current.handleToggleBookmark(target);
          }
        }
        return true;
      }
      if (
        !gotoOpen &&
        !exportOpen &&
        !ctx.isEditable
      ) {
        const lower = e.key.toLowerCase();
        if (e.altKey && !ctx.mod && !e.shiftKey && lower === 'z' && viewMode === 'source') {
          e.preventDefault();
          progress.accept();
          setWrap((w) => !w);
          return true;
        }
        if (
          e.altKey &&
          !ctx.mod &&
          !e.shiftKey &&
          lower === 't' &&
          viewMode === 'source' &&
          adaptiveCapsRef.current.showTail
        ) {
          e.preventDefault();
          progress.accept();
          keyStateRef.current.toggleTail();
          return true;
        }
        if (
          e.altKey &&
          !ctx.mod &&
          !e.shiftKey &&
          lower === 'h' &&
          viewMode !== 'markdown' &&
          adaptiveCapsRef.current.showTimeline
        ) {
          e.preventDefault();
          progress.accept();
          setHistogramOpen((open) => !open);
          return true;
        }
        if (isZoomInShortcut(e)) {
          e.preventDefault();
          const next = adjustFontSize(1);
          emitZoomFeedback(`${Math.round((next / defaultFontSize) * 100)}%`);
          return true;
        }
        if (isZoomOutShortcut(e)) {
          e.preventDefault();
          const next = adjustFontSize(-1);
          emitZoomFeedback(`${Math.round((next / defaultFontSize) * 100)}%`);
          return true;
        }
        if (isZoomResetShortcut(e)) {
          e.preventDefault();
          const next = resetFontSize();
          emitZoomFeedback(`${Math.round((next / defaultFontSize) * 100)}%`);
          return true;
        }
      }
      if (viewMode === 'source' && !gotoOpen && !exportOpen && !contextMenu && !ctx.isEditable) {
        const ws = wheelStateRef.current;
        const noMod = !ctx.mod && !e.altKey && !e.shiftKey;
        if (noMod && e.key === 'ArrowDown') {
          e.preventDefault();
          scrollByLines(1);
          return true;
        }
        if (noMod && e.key === 'ArrowUp') {
          e.preventDefault();
          scrollByLines(-1);
          return true;
        }
        if (noMod && e.key === 'PageDown') {
          e.preventDefault();
          scrollByLines(Math.max(1, ws.visibleRows - 2));
          return true;
        }
        if (noMod && e.key === 'PageUp') {
          e.preventDefault();
          scrollByLines(-Math.max(1, ws.visibleRows - 2));
          return true;
        }
        if (ctx.mod && e.key === 'Home') {
          e.preventDefault();
          scrollByLines(-ws.activeRowCount, true);
          return true;
        }
        if (ctx.mod && e.key === 'End') {
          e.preventDefault();
          scrollByLines(ws.activeRowCount, true);
          return true;
        }
      }
      return false;
    });
  }, [
    tab.doc_id,
    searchOpen,
    isFilterActive,
    filteredLines,
    contextMenu,
    exportOpen,
    bookmarkAvailable,
    bookmarkCount,
    startLine,
    gotoOpen,
    focusedLine,
    lines,
    viewMode,
    handleToggleTail,
    setHistogramOpen,
    scrollByLines,
    adjustFontSize,
    resetFontSize,
    sourceActions,
    defaultFontSize,
    progress,
    setGotoError,
    setGotoOpen,
    setPropertiesOpen,
    setSearchOpen,
    searchInputRef,
    setWrap,
    handleF3StepRef,
    altLActionRef,
    wheelStateRef,
  ]);

  // Dismiss Tools dropdown on outside mousedown or Escape
  useEffect(() => {
    if (!toolsMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && toolsMenuWrapRef.current?.contains(target)) {
        return;
      }
      setToolsMenuOpen(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setToolsMenuOpen(false);
      return true;
    });
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      unregisterDismiss();
    };
  }, [toolsMenuOpen, toolsMenuWrapRef, setToolsMenuOpen]);

  // Dismiss quick context menu on global click or outside mousedown
  useEffect(() => {
    if (!contextMenu) return;
    const onDocClick = () => setContextMenu(null);
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && contextMenuRef.current?.contains(target)) {
        return;
      }
      setContextMenu(null);
    };
    window.addEventListener('click', onDocClick);
    window.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('click', onDocClick);
      window.removeEventListener('mousedown', onMouseDown);
    };
  }, [contextMenu, contextMenuRef, setContextMenu]);

  const paletteCommandsRef = useRef<() => ViewerPaletteCommand[]>(() => []);
  paletteCommandsRef.current = () => {
    const cmds: ViewerPaletteCommand[] = bookmarkAvailable ? Object.entries(bookmarkCommands).map(([key, cmd]) => ({
      ...cmd, label: t(cmd.label), run: () => key === 'toggle' ? handleToggleBookmark() : handleStepBookmark(key === 'next' ? 1 : -1),
    })) : [];
    if (onRequestEdit) {
      cmds.push({
        id: 'text-edit',
        label: t('editor.edit'),
        shortcut: 'Ctrl+E',
        keywords: 'edit modify write code',
        run: () => onRequestEdit({ line: startLine + 1, encoding: info?.encoding }),
      });
    }
    if (viewMode === 'source') {
      cmds.push({
        id: 'text-wrap',
        label: wrap ? t('text_viewer.wrap_on') : t('text_viewer.wrap_off'),
        shortcut: 'Alt+Z',
        keywords: 'wrap line word',
        run: () => { progress.accept(); setWrap((w) => !w); },
      });
      cmds.push({
        id: 'text-toggle-whitespace',
        label: t('text_viewer.whitespace_toggle'),
        keywords: 'whitespace invisible space tab eol crlf lf',
        run: () => { progress.accept(); setShowWhitespace((v) => !v); },
      });
      if (showTail) {
        cmds.push({
          id: 'text-tail',
          label: tailEnabled ? t('text_viewer.tail_following') : t('text_viewer.tail_toggle'),
          shortcut: 'Alt+T',
          keywords: 'tail follow log live',
          run: () => { progress.accept(); toggleTail(); },
        });
      }
      cmds.push({
        id: 'text-goto',
        label: t('text_viewer.goto_toggle'),
        shortcut: 'Ctrl+G',
        keywords: 'goto line jump',
        run: () => {
          setGotoError(null);
          setGotoOpen((open) => !open);
        },
      });
      cmds.push({
        id: 'text-diff',
        label: t('text_viewer.diff_open'),
        keywords: 'diff compare contrast',
        run: () => setDiffPickerOpen(true),
      });
    }
    if (viewMode !== 'markdown' && showTimeline) {
      cmds.push({
        id: 'text-histogram',
        label: t('text_viewer.histogram_toggle'),
        shortcut: 'Alt+H',
        keywords: 'histogram timeline chart',
        run: () => { progress.accept(); setHistogramOpen((open) => !open); },
      });
    }
    return cmds;
  };

  useEffect(() => {
    return registerViewerCommandProvider(tab.doc_id, () => paletteCommandsRef.current());
  }, [tab.doc_id]);

  return fileContextActions;
}
