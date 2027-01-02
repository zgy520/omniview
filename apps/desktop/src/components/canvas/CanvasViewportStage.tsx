import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  CanvasBlockDto,
  CanvasEdgeDto,
  CanvasViewport,
  NotePageSnapshot,
} from '../../generated/core';
import {
  notifyDirtyGuardChanged,
} from '../../utils/dirtyGuardRegistry';
import {
  isBlockLocked,
  isLineShape,
  parseEdgeStyle,
  parseImagePayload,
  parseLinkPayload,
  parseShapePayload,
  patchJson,
  shownImageAspect,
  type EdgeStylePayload,
  type ImageCrop,
  type ShapeKind,
} from './blockSchemas';
import { usePhase2Prefs } from '../../services/phase2Prefs';
import { renderCanvasBlockContent } from './blockRegistry';
import {
  DEFAULT_TEXT_SPAWN_WIDTH,
  edgeWorldBounds,
  findNonOverlappingPosition,
  FRAME_INNER_PAD,
  makeId,
  placeTextBoxWithoutOverlap,
  portPoint,
  rectsOverlap,
  SNAP_GRID,
  type PortSide,
} from './canvasGeometry';
import {
  CanvasEdgeHandles,
  CanvasEdgeInlineLabelEditor,
  CanvasEdgeLayer,
  CanvasEdgePreviewLayer,
  CanvasEdgeTargetOverlay,
  type CanvasEdgePreview,
  type EdgeEnd,
} from './CanvasEdgeLayer';
import {
  CanvasImageLightbox,
  CanvasMultiAlignBar,
  CanvasStyleOverlay,
} from './CanvasOverlays';
import { openCanvasStageContextMenu } from './canvasContextMenu';
import { useCanvasCommands } from './useCanvasCommands';
import { useCanvasExportPrint } from './useCanvasExportPrint';
import {
  CanvasBlockItem,
  CanvasStageBlock,
  type CanvasBlockContentProps,
  type CanvasBlockRenderer,
} from './CanvasStageBlock';
import {
  CanvasNoticeBanners,
  CanvasPageHeader,
  CanvasSearchBar,
  CanvasShapePreview,
} from './CanvasStageChrome';
import {
  pendingCanvasSaves,
  useCanvasSave,
  type CanvasBaseline,
  type CanvasSaveState,
} from './useCanvasSave';
import { paintCanvasBackground } from './canvasBackground';
import {
  useCanvasStagePointer,
  type DragState,
  type StagePointer,
} from './useCanvasStagePointer';
import { boundsOf, enclosingFrameAt, isFrame, stackOrder } from './canvasFrames';
import { drawnShape, type ResizeHandle, type SnapGuide } from './canvasTransform';
import { CanvasFloatingDock, type CanvasToolMode } from './CanvasFloatingDock';
import { CanvasMinimapHud } from './CanvasMinimapHud';
import { CanvasToolbar, type CanvasTextFormatActions, type PaperStyle } from './CanvasToolbar';
import { preloadNoteEditor, type ActiveTextFormats, type RichTextEditorHandle } from './blocks/RichTextBlock';
import type { TableUndoHandle } from './blocks/TableBlock';
import { isBlankNote, newTextPayload, parseTextPayload } from './textPayload';
import { MediaImportModeDialog } from './blocks/MediaImportModeDialog';
import { CanvasHistoryStack } from './canvasHistory';
import { SpatialGridIndex } from './spatialIndex';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { useAppStore } from '../../store/appStore';
import { ViewerStatusItems } from '../ShellSlots';
import { deliverRecording, retryRecordings } from './recordingDelivery';
import { useAudioRecorder } from './useAudioRecorder';
import { useCanvasBlockMutations } from './useCanvasBlockMutations';
import { useCanvasMediaImport } from './useCanvasMediaImport';
import { useCanvasHistoryAndAlign } from './useCanvasHistoryAndAlign';
import { ownsMediaKeys, useCanvasClipboardAndKeyboard } from './useCanvasClipboardAndKeyboard';
import { useCanvasSearchAndLifecycle } from './useCanvasSearchAndLifecycle';

export { pendingCanvasSaves };

export interface CanvasViewportStageProps {
  viewId: string;
  docId?: number;
  pageSnapshot: NotePageSnapshot;
  pageTitle?: string;
  notebookTitle?: string;
  sectionTitle?: string;
  onRenamePage?: (title: string) => void;
  focusBlockRequest?: { pageId: string; blockId: string; seq: number } | null;
  flushRef?: React.MutableRefObject<(() => Promise<boolean>) | null>;
  externalMergeRef?: React.MutableRefObject<((incoming: NotePageSnapshot) => void) | null>;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onOpenUri?: (uri: string) => void;
  onOpenWithDefaultApp?: (uri: string) => void;
  onLocateInExplorer?: (uri: string) => void;
  onEditUri?: (uri: string, line?: number, opts?: { forceReload?: boolean }) => void;
  onJumpToRef?: (uri: string, anchorJson?: string | null, source?: { canonicalKey?: string | null; excerpt?: string }) => void;
  onRelinkSource?: (blockId: string, uri: string) => void;
}

/** Tools that act on the page, also when the pointer is over a block. */
const PAGE_TOOLS: ReadonlySet<CanvasToolMode> = new Set(['pan', 'insert_space', 'shape']);

function canFill(block: CanvasBlockDto): boolean {
  return block.block_type === 'shape' && !isLineShape(parseShapePayload(block.payload_json).kind);
}

/**
 * Three-layer hybrid infinite canvas engine (ADR-025) supporting all Phase 2
 * media blocks (`text`, `image`, `link`, `audio`, `video`, `file`), connector
 * curves/labels, native `MediaRecorder`, and lossless unknown-block fallback.
 */
export function CanvasViewportStage({
  viewId,
  docId,
  pageSnapshot,
  pageTitle,
  notebookTitle,
  sectionTitle,
  onRenamePage,
  focusBlockRequest,
  flushRef,
  externalMergeRef,
  sidebarOpen,
  onToggleSidebar,
  onOpenUri,
  onOpenWithDefaultApp,
  onLocateInExplorer,
  onEditUri,
  onJumpToRef,
  onRelinkSource,
}: CanvasViewportStageProps) {
  const { t, i18n } = useTranslation('common');
  const zenMode = useAppStore((s) => s.zenMode);
  const theme = useAppStore((s) => s.theme);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const bgCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const historyRef = useRef(new CanvasHistoryStack());
  const spatialRef = useRef(new SpatialGridIndex());

  const [blocks, setBlocks] = useState<CanvasBlockDto[]>(pageSnapshot.blocks);
  const [edges, setEdges] = useState<CanvasEdgeDto[]>(pageSnapshot.edges);
  const [viewport, setViewport] = useState<CanvasViewport>(pageSnapshot.viewport);
  const [stageSize, setStageSize] = useState({ w: 1200, h: 720 });
  const [selectedBlockIds, setSelectedBlockIds] = useState<Set<string>>(() => new Set());
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [editingEdgeLabelId, setEditingEdgeLabelId] = useState<string | null>(null);
  useEffect(() => {
    setEditingEdgeLabelId((cur) => (cur && cur === selectedEdgeId ? cur : null));
  }, [selectedEdgeId]);
  const [editingBlockId, setEditingBlockId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState(pageTitle ?? pageSnapshot.page.title);
  const [titleEditing, setTitleEditing] = useState(false);
  const skipTitleBlurCommitRef = useRef(false);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const { notesPrefs, updateNotesPrefs } = usePhase2Prefs();
  const [paperStyle, setPaperStyle] = useState<PaperStyle>(notesPrefs.paperStyle);
  useEffect(() => {
    setPaperStyle(notesPrefs.paperStyle);
  }, [notesPrefs.paperStyle]);
  const [activeTextFormats, setActiveTextFormats] = useState<ActiveTextFormats>({});
  const [localEditHistory, setLocalEditHistory] = useState({ canUndo: false, canRedo: false });
  const editClickPointRef = useRef<{ blockId: string; x: number; y: number } | null>(null);
  const [toolMode, setToolMode] = useState<CanvasToolMode>('select');
  const connectMode = toolMode === 'connect';
  const [shapeKind, setShapeKind] = useState<ShapeKind>('rect');
  const [shapePreview, setShapePreview] = useState<ReturnType<typeof drawnShape> | null>(null);
  const [minimapOpen, setMinimapOpen] = useState(false);
  const [spaceGuide, setSpaceGuide] = useState<{ y: number; dy: number } | null>(null);
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchIndex, setSearchIndex] = useState(0);
  const zoomWrapRef = useRef<HTMLDivElement | null>(null);
  const moreMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const [spacePressed, setSpacePressed] = useState(false);
  const [saveState, setSaveState] = useState<CanvasSaveState>('saved');
  // Stays until a save succeeds. Until then this page cannot be left either.
  const [conflict, setConflict] = useState(false);
  const [noticeError, setNoticeError] = useState<string | null>(null);
  const [noticeInfo, setNoticeInfo] = useState<string | null>(null);
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [guides, setGuides] = useState<SnapGuide[]>([]);
  const [reloadedMedia, setReloadedMedia] = useState<ReadonlySet<string>>(() => new Set());
  const [mediaRevByBlock, setMediaRevByBlock] = useState<ReadonlyMap<string, number>>(() => new Map());
  const bumpMediaRev = useCallback((blockIds: readonly string[]) => {
    if (blockIds.length === 0) return;
    setMediaRevByBlock((prev) => {
      const next = new Map(prev);
      for (const id of blockIds) next.set(id, (next.get(id) ?? 0) + 1);
      return next;
    });
  }, []);
  // While the page is being exported every block is mounted, also those out of view.
  const [capturing, setCapturing] = useState(false);
  const sceneBusy = useRef(false);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const [edgePreview, setEdgePreview] = useState<CanvasEdgePreview | null>(null);
  const [lightbox, setLightbox] = useState<{
    url: string;
    caption: string;
    rotation?: number;
    crop?: ImageCrop;
    naturalWidth?: number;
    naturalHeight?: number;
  } | null>(null);
  const [playingMediaIds, setPlayingMediaIds] = useState<Set<string>>(() => new Set());
  const handleMediaPlayingChange = useCallback((blockId: string, playing: boolean) => {
    setPlayingMediaIds((prev) => {
      const has = prev.has(blockId);
      if (playing === has) return prev;
      const next = new Set(prev);
      if (playing) next.add(blockId);
      else next.delete(blockId);
      return next;
    });
  }, []);
  const lightboxRef = useRef<HTMLDivElement | null>(null);
  const lightboxCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalFocusTrap(Boolean(lightbox), lightboxRef, lightboxCloseBtnRef);
  useEffect(() => {
    if (!lightbox) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      setLightbox(null);
      return true;
    });
  }, [lightbox]);
  useEffect(() => {
    if (!moreMenuOpen && !zoomMenuOpen) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      if (moreMenuOpen) {
        setMoreMenuOpen(false);
        return true;
      }
      if (zoomMenuOpen) {
        setZoomMenuOpen(false);
        return true;
      }
      return false;
    });
  }, [moreMenuOpen, zoomMenuOpen]);
  useEffect(() => {
    if (!searchOpen && toolMode === 'select' && !editingBlockId && selectedBlockIds.size === 0 && !selectedEdgeId) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      // A sidebar input owns Escape even when its search hit is selected on the page.
      const focused = document.activeElement as HTMLElement | null;
      if (focused && focused !== document.body && !rootRef.current?.contains(focused)) return false;
      if (focused?.dataset?.testid === 'canvas-image-caption-input') {
        focused.blur();
        rootRef.current?.focus({ preventScroll: true });
        return true;
      }
      if (searchOpen) {
        setSearchOpen(false);
        rootRef.current?.focus({ preventScroll: true });
        return true;
      }
      if (toolMode !== 'select') {
        setToolMode('select');
        setSpaceGuide(null);
        return true;
      }
      if (editingBlockId) {
        discardEphemeralBlockIfEmptyRef.current(editingBlockId);
        setEditingBlockId(null);
        return true;
      }
      if (selectedBlockIds.size > 0 || selectedEdgeId) {
        setSelectedBlockIds(new Set());
        setSelectedEdgeId(null);
        return true;
      }
      return false;
    });
  }, [searchOpen, toolMode, editingBlockId, selectedBlockIds, selectedEdgeId]);
  const [, setHistoryVersion] = useState(0);

  const dragRef = useRef<DragState | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);
  const editSnapshotBlockRef = useRef<string | null>(null);
  const editingBlockIdRef = useRef<string | null>(editingBlockId);
  editingBlockIdRef.current = editingBlockId;
  const userGrowBlockIdsRef = useRef<Map<string, number>>(new Map());
  const coalescedGrowSnapshotBlockRef = useRef<string | null>(null);
  const markUserGrowBlock = useCallback((blockId: string) => {
    userGrowBlockIdsRef.current.set(blockId, Date.now() + 2000);
  }, []);
  const isUserGrowingBlock = useCallback((blockId: string): boolean => {
    if (editingBlockIdRef.current === blockId) return true;
    const drag = dragRef.current;
    if (drag?.kind === 'resize' && drag.blockIds?.[0] === blockId) return true;
    const until = userGrowBlockIdsRef.current.get(blockId);
    if (until === undefined) return false;
    if (Date.now() <= until) return true;
    userGrowBlockIdsRef.current.delete(blockId);
    return false;
  }, []);
  const coalesceSnapshotRef = useRef<{ blockId: string; key: string; at: number } | null>(null);
  const edgeLabelSnapshotIdRef = useRef<string | null>(null);
  const activeAnchorRef = useRef<{ wx: number; wy: number; seq: number } | null>(null);
  // On screen, not on the page: the page can be scrolled away under a mouse that lies still.
  const lastPointerRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const nudgeRef = useRef<{ ids: ReadonlySet<string>; depth: number; at: number } | null>(null);
  const wheelGesture = useRef<{ at: number; scroller: Element | null }>({ at: -Infinity, scroller: null });
  const ephemeralTextBlockIdRef = useRef<string | null>(null);
  /** An empty note added by a command: undo takes back what was typed first, then the note. */
  const addedTextBlockIdRef = useRef<string | null>(null);
  const ephemeralExpandedFrameRef = useRef<{ blockId: string; frameId: string; prevH: number } | null>(null);
  const ephemeralLinkBlockIdRef = useRef<string | null>(null);
  const restoreEphemeralFrame = useCallback((list: CanvasBlockDto[], blockId: string): CanvasBlockDto[] => {
    const expanded = ephemeralExpandedFrameRef.current;
    if (!expanded || expanded.blockId !== blockId) return list;
    return list.map((b) => (b.id === expanded.frameId ? { ...b, h: expanded.prevH } : b));
  }, []);
  const activeTextEditorRef = useRef<RichTextEditorHandle | null>(null);
  const activeTableUndoRef = useRef<TableUndoHandle | null>(null);
  const discardEphemeralBlockIfEmptyRef = useRef<(blockId?: string | null) => { wx: number; wy: number } | null>(() => null);
  const handleStageMouseMoveRef = useRef<(e: StagePointer) => void>(() => {});
  const handleStageMouseUpRef = useRef<(e: StagePointer) => void>(() => {});
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const selectedBlockIdsRef = useRef(selectedBlockIds);
  selectedBlockIdsRef.current = selectedBlockIds;
  // Written with the state, never while rendering: saving and the next wheel step read it at once.
  const viewportRef = useRef(viewport);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const commitBlocks = useCallback(
    (updater: CanvasBlockDto[] | ((prev: CanvasBlockDto[]) => CanvasBlockDto[])) => {
      const next = typeof updater === 'function' ? updater(blocksRef.current) : updater;
      blocksRef.current = next;
      setBlocks(next);
      return next;
    },
    [],
  );
  const commitEdges = useCallback(
    (updater: CanvasEdgeDto[] | ((prev: CanvasEdgeDto[]) => CanvasEdgeDto[])) => {
      const next = typeof updater === 'function' ? updater(edgesRef.current) : updater;
      edgesRef.current = next;
      setEdges(next);
      return next;
    },
    [],
  );
  const commitViewport = useCallback(
    (updater: CanvasViewport | ((prev: CanvasViewport) => CanvasViewport)) => {
      const next = typeof updater === 'function' ? updater(viewportRef.current) : updater;
      viewportRef.current = next;
      setViewport(next);
    },
    [],
  );
  // The page effect fills the baseline. Never rebuild it while rendering a pan frame.
  const lastSavedRef = useRef<CanvasBaseline>({
    blocks: new Map(),
    edges: new Map(),
    viewport: pageSnapshot.viewport,
  });

  const pageId = pageSnapshot.page.id;
  const resolvedPageTitle = pageTitle ?? pageSnapshot.page.title;
  const pageTitleRef = useRef(resolvedPageTitle);
  pageTitleRef.current = resolvedPageTitle;
  const latestSnapshotRef = useRef(pageSnapshot);
  latestSnapshotRef.current = pageSnapshot;

  useEffect(() => {
    setDraftTitle(resolvedPageTitle);
  }, [pageId, resolvedPageTitle]);

  const commitTitleRename = useCallback(() => {
    const trimmed = draftTitle.trim();
    if (!trimmed) {
      setDraftTitle(resolvedPageTitle);
      return;
    }
    if (trimmed !== resolvedPageTitle) {
      onRenamePage?.(trimmed);
    }
  }, [draftTitle, onRenamePage, resolvedPageTitle]);

  const {
    inFlight,
    flushSave,
    scheduleSave,
    scheduleViewportSave,
    resolveConflict,
  } = useCanvasSave({
    pageId,
    viewId,
    t,
    mountedRef,
    dirtyRef,
    saveTimerRef,
    lastSavedRef,
    blocksRef,
    edgesRef,
    viewportRef,
    ephemeralTextBlockIdRef,
    ephemeralLinkBlockIdRef,
    userGrowBlockIdsRef,
    coalescedGrowSnapshotBlockRef,
    ephemeralExpandedFrameRef,
    historyRef,
    restoreEphemeralFrame,
    commitBlocks,
    commitEdges,
    setSaveState,
    setConflict,
    setEditingBlockId,
    setHistoryVersion,
    setNoticeError,
  });

  const pushHistory = useCallback(() => {
    coalescedGrowSnapshotBlockRef.current = null;
    nudgeRef.current = null;
    historyRef.current.push({ blocks: blocksRef.current, edges: edgesRef.current });
    setHistoryVersion((v) => v + 1);
  }, []);

  /** How far to pan for a rectangle on screen to be in view, clear of the floating bars. */
  const shiftIntoView = useCallback((
    rect: { left: number; top: number; right: number; bottom: number },
    grouped?: { top: number; bottom: number },
  ): { dx: number; dy: number } => {
    const stage = stageRef.current;
    const area = stage?.getBoundingClientRect();
    if (!stage || !area || area.width <= 0 || area.height <= 0) return { dx: 0, dy: 0 };
    // Measure in screen pixels so the pan also works at non-default zoom.
    const inset = 6;
    const left = area.left + inset;
    const right = area.right - inset;
    const dx = rect.right - rect.left > right - left
      ? (left + right - rect.left - rect.right) / 2
      : Math.max(left - rect.left, Math.min(0, right - rect.right));
    let top = area.top + inset;
    let bottom = area.bottom - inset;
    for (const overlay of stage.querySelectorAll(':scope > [data-canvas-ui-overlay]')) {
      const box = overlay.getBoundingClientRect();
      if (box.right <= rect.left + dx || box.left >= rect.right + dx) continue;
      if (box.top - area.top < area.bottom - box.bottom) {
        top = Math.max(top, box.bottom + inset);
      } else {
        bottom = Math.min(bottom, box.top - inset);
      }
    }
    // Bring what belongs to it along if both fit.
    const all = grouped && {
      top: Math.min(grouped.top, rect.top), bottom: Math.max(grouped.bottom, rect.bottom),
    };
    const { top: from, bottom: to } = all && all.bottom - all.top <= bottom - top ? all : rect;
    const dy = to - from > bottom - top
      ? (top + bottom - from - to) / 2
      : Math.max(top - from, Math.min(0, bottom - to));
    return { dx, dy };
  }, []);

  const panBy = useCallback(({ dx, dy }: { dx: number; dy: number }) => {
    if (!dx && !dy) return;
    commitViewport((vp) => ({ ...vp, x: vp.x + dx, y: vp.y + dy }));
    scheduleViewportSave();
  }, [commitViewport, scheduleViewportSave]);

  const revealCaret = useCallback(
    // A DOMRect cannot be spread: its sides are not properties of its own.
    ({ left, top, right, bottom }: { left: number; top: number; right: number; bottom: number }) =>
      panBy(shiftIntoView({ left, top, right, bottom: bottom + 12 })),
    [panBy, shiftIntoView],
  );

  /** Shows a block that was just added, unless its beginning is in view already. */
  const revealBlock = useCallback((block: { x: number; y: number; w: number; h: number }) => {
    const area = stageRef.current?.getBoundingClientRect();
    if (!area) return;
    const { x, y, zoom } = viewportRef.current;
    const left = area.left + block.x * zoom + x;
    const top = area.top + block.y * zoom + y;
    const part = (w: number, h: number) => ({
      left, top, right: left + Math.min(block.w * zoom, w), bottom: top + Math.min(block.h * zoom, h),
    });
    const start = shiftIntoView(part(160, 80));
    if (start.dx || start.dy) panBy(shiftIntoView(part(area.width * 0.8, area.height * 0.6)));
  }, [panBy, shiftIntoView]);

  const restoreFocusOnExit = useRef(false);
  useEffect(() => {
    if (editingBlockId === null) {
      editSnapshotBlockRef.current = null;
      editClickPointRef.current = null;
      setActiveTextFormats({});
      setLocalEditHistory({ canUndo: false, canRedo: false });
      // The field that was typed in is gone. Without this the canvas shortcuts stop working.
      if (restoreFocusOnExit.current && document.activeElement === document.body) {
        rootRef.current?.focus({ preventScroll: true });
      }
    }
    restoreFocusOnExit.current = editingBlockId !== null;
  }, [editingBlockId]);

  useEffect(() => {
    edgeLabelSnapshotIdRef.current = null;
  }, [selectedEdgeId]);

  const centerWorldCoords = useCallback((): { wx: number; wy: number } => {
    return {
      wx: (-viewportRef.current.x + stageSize.w / 2) / viewportRef.current.zoom,
      wy: (-viewportRef.current.y + stageSize.h / 2) / viewportRef.current.zoom,
    };
  }, [stageSize.h, stageSize.w]);

  const screenToWorld = useCallback(
    (clientX: number, clientY: number) => {
      const rect = stageRef.current?.getBoundingClientRect();
      const sx = clientX - (rect?.left ?? 0);
      const sy = clientY - (rect?.top ?? 0);
      return {
        sx,
        sy,
        wx: (sx - viewportRef.current.x) / viewportRef.current.zoom,
        wy: (sy - viewportRef.current.y) / viewportRef.current.zoom,
      };
    },
    [],
  );

  const isWorldPointVisible = useCallback(
    (wx: number, wy: number): boolean => {
      const vp = viewportRef.current;
      const sx = wx * vp.zoom + vp.x;
      const sy = wy * vp.zoom + vp.y;
      return sx >= 0 && sx <= stageSize.w && sy >= 0 && sy <= stageSize.h;
    },
    [stageSize.h, stageSize.w],
  );

  const resolveInsertPosition = useCallback(
    (w: number, h: number, opts?: { preferCursor?: boolean }): { wx: number; wy: number } => {
      const anchor = activeAnchorRef.current;
      const pointer = lastPointerRef.current;
      const area = stageRef.current?.getBoundingClientRect();
      const pointing = Boolean(opts?.preferCursor && pointer && area &&
        pointer.clientX >= area.left && pointer.clientX <= area.right &&
        pointer.clientY >= area.top && pointer.clientY <= area.bottom);
      let baseX: number;
      let baseY: number;
      if (anchor && isWorldPointVisible(anchor.wx, anchor.wy)) {
        baseX = anchor.wx;
        baseY = anchor.wy;
        anchor.seq += 1;
      } else if (pointing) {
        const { x, y, zoom } = viewportRef.current;
        baseX = (pointer!.clientX - area!.left - x) / zoom;
        baseY = (pointer!.clientY - area!.top - y) / zoom;
      } else {
        const center = centerWorldCoords();
        baseX = center.wx - w / 2;
        baseY = center.wy - h / 2;
      }
      const pos = findNonOverlappingPosition(baseX, baseY, w, h, blocksRef.current);
      return { wx: pos.x, wy: pos.y };
    },
    [centerWorldCoords, isWorldPointVisible],
  );

  const discardEphemeralBlockIfEmpty = useCallback(
    (blockId?: string | null): { wx: number; wy: number } | null => {
      const linkId = ephemeralLinkBlockIdRef.current;
      if (linkId && (!blockId || blockId === linkId)) {
        const linkBlock = blocksRef.current.find((b) => b.id === linkId);
        if (!linkBlock) {
          ephemeralLinkBlockIdRef.current = null;
        } else {
          const lp = parseLinkPayload(linkBlock.payload_json);
          if (!lp.url.trim() && !lp.title?.trim() && !lp.note?.trim()) {
            const pos = { wx: linkBlock.x, wy: linkBlock.y };
            ephemeralLinkBlockIdRef.current = null;
            commitBlocks((prev) => prev.filter((b) => b.id !== linkId));
            setSelectedBlockIds((prev) => {
              if (!prev.has(linkId)) return prev;
              const next = new Set(prev);
              next.delete(linkId);
              return next;
            });
            if (blockId === linkId) return pos;
          } else {
            ephemeralLinkBlockIdRef.current = null;
          }
        }
      }
      const id = blockId ?? ephemeralTextBlockIdRef.current;
      if (!id || id !== ephemeralTextBlockIdRef.current) return null;
      const block = blocksRef.current.find((b) => b.id === id);
      if (!block) {
        ephemeralTextBlockIdRef.current = null;
        if (ephemeralExpandedFrameRef.current?.blockId === id) {
          ephemeralExpandedFrameRef.current = null;
        }
        return null;
      }
      if (isBlankNote(block.payload_json)) {
        const pos = { wx: block.x, wy: block.y };
        const expanded = ephemeralExpandedFrameRef.current;
        ephemeralTextBlockIdRef.current = null;
        if (expanded?.blockId === id) {
          ephemeralExpandedFrameRef.current = null;
        }
        // A paste can push history before React commits the removal.
        commitBlocks((prev) => {
          const without = prev.filter((b) => b.id !== id);
          if (expanded?.blockId === id) {
            return without.map((b) => (b.id === expanded.frameId ? { ...b, h: expanded.prevH } : b));
          }
          return without;
        });
        setSelectedBlockIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        return pos;
      }
      return null;
    },
    [commitBlocks],
  );
  discardEphemeralBlockIfEmptyRef.current = discardEphemeralBlockIfEmpty;

  const spawnEphemeralTextBlockAt = useCallback(
    (wx: number, wy: number) => {
      discardEphemeralBlockIfEmpty();
      activeAnchorRef.current = { wx, wy, seq: 0 };
      const maxZ = blocksRef.current.reduce((m, b) => Math.max(m, b.z_index), 0);
      const id = makeId('blk');
      const h = 36;
      const placed = placeTextBoxWithoutOverlap(
        Math.round(wx - 10),
        Math.round(wy - 8),
        h,
        blocksRef.current,
        { defaultW: DEFAULT_TEXT_SPAWN_WIDTH },
      );
      const { x, y, w } = placed;
      const block: CanvasBlockDto = {
        id,
        page_id: pageId,
        block_type: 'text',
        x,
        y,
        w,
        h,
        z_index: maxZ + 1,
        payload_json: JSON.stringify(newTextPayload()),
        attachment_ids: [],
        file_id: null,
        canonical_key: null,
        source_uri: null,
        anchor_json: null,
        source_missing: false,
        fallback_text: null,
        schema_version: 1,
        updated_at: Date.now(),
      };
      ephemeralTextBlockIdRef.current = id;
      markUserGrowBlock(id);
      commitBlocks((prev) => [...prev, block]);
      setSelectedBlockIds(new Set([id]));
      setSelectedEdgeId(null);
      setEditingBlockId(id);
    },
    [commitBlocks, discardEphemeralBlockIfEmpty, markUserGrowBlock, pageId],
  );

  const capturePastePositionForMedia = useCallback((): { wx: number; wy: number } => {
    const ephemId = ephemeralTextBlockIdRef.current;
    if (ephemId) {
      const ephemPos = discardEphemeralBlockIfEmpty(ephemId);
      setEditingBlockId(null);
      if (ephemPos) return ephemPos;
    }
    if (editingBlockId) {
      const activeBlock = blocksRef.current.find((b) => b.id === editingBlockId);
      setEditingBlockId(null);
      if (activeBlock) {
        return { wx: activeBlock.x, wy: activeBlock.y + activeBlock.h + 12 };
      }
    }
    return resolveInsertPosition(360, 240, { preferCursor: true });
  }, [discardEphemeralBlockIfEmpty, editingBlockId, resolveInsertPosition]);

  const {
    insertBlock,
    updateBlockPayload,
    handleAutoHeight,
    handleAutoSize,
    handleNaturalImageSize,
  } = useCanvasBlockMutations({
    pageId,
    editingBlockId,
    blocksRef,
    edgesRef,
    dragRef,
    historyRef,
    editSnapshotBlockRef,
    editingBlockIdRef,
    coalesceSnapshotRef,
    coalescedGrowSnapshotBlockRef,
    ephemeralTextBlockIdRef,
    ephemeralLinkBlockIdRef,
    ephemeralExpandedFrameRef,
    addedTextBlockIdRef,
    markUserGrowBlock,
    isUserGrowingBlock,
    restoreEphemeralFrame,
    resolveInsertPosition,
    revealBlock,
    commitBlocks,
    setSelectedBlockIds,
    setSelectedEdgeId,
    setEditingBlockId,
    setHistoryVersion,
    pushHistory,
    scheduleSave,
  });

  const {
    imports,
    trackImport,
    flushAfterImports,
    startBatch,
    ingestRawMediaBlob,
    linkCardToFile,
    handleImportPickedFiles,
    handleDrop,
    insertClip,
    ingestInlineImage,
    appendInlineImage,
    pendingLargeMedia,
    resolvePendingLargeMedia,
    dismissPendingLargeMedia,
  } = useCanvasMediaImport({
    pageId,
    stageRef,
    blocksRef,
    edgesRef,
    viewportRef,
    lastSavedRef,
    dirtyRef,
    inFlight,
    saveTimerRef,
    historyRef,
    t,
    commitBlocks,
    setBlocks,
    setEdges,
    setSelectedBlockIds,
    setSelectedEdgeId,
    setNoticeError,
    setNoticeInfo,
    setReloadedMedia,
    bumpMediaRev,
    pushHistory,
    scheduleSave,
    flushSave,
    revealBlock,
    screenToWorld,
    resolveInsertPosition,
    insertBlock,
    updateBlockPayload,
  });

  // Cleared before the recorder hook below stops, so a recording cut short by leaving this
  // page is written to storage instead of to a canvas that no longer exists.
  const stageAliveRef = useRef(true);
  useEffect(() => {
    stageAliveRef.current = true;
    return () => {
      stageAliveRef.current = false;
    };
  }, []);

  const recorder = useAudioRecorder((bytes, mime) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const pos = resolveInsertPosition(300, 170);
    return deliverRecording({
      pageId,
      pageTitle: pageTitleRef.current,
      title: `recording-${stamp}.webm`,
      bytes,
      mime,
      x: Math.round(pos.wx / SNAP_GRID) * SNAP_GRID,
      y: Math.round(pos.wy / SNAP_GRID) * SNAP_GRID,
      zIndex: blocksRef.current.reduce((m, b) => Math.max(m, b.z_index), 0) + 1,
      defaults: {
        defaultNotebookTitle: t('notes.default_notebook'),
        defaultSectionTitle: t('notes.default_section'),
        defaultPageTitle: t('notes.default_page'),
      },
      insert: (block) => {
        if (!stageAliveRef.current) return false;
        pushHistory();
        // Closing the view saves right after this, before React renders again.
        commitBlocks((prev) => [...prev, block]);
        setSelectedBlockIds(new Set([block.id]));
        setSelectedEdgeId(null);
        scheduleSave();
        return true;
      },
    });
  });
  const recorderRef = useRef(recorder);
  recorderRef.current = recorder;
  useEffect(() => {
    notifyDirtyGuardChanged();
  }, [recorder.recording]);
  useEffect(() => {
    retryRecordings(pageId);
  }, [pageId]);

  const blockMap = useMemo(() => new Map(blocks.map((b) => [b.id, b])), [blocks]);

  const {
    normalizedSearchQuery,
    searchMatches,
    searchMatchIdSet,
    searchMatchEdgeIdSet,
    activeSearchBlockId,
    activeSearchEdgeId,
    revealTableCell,
    focusSearchMatch,
  } = useCanvasSearchAndLifecycle({
    viewId,
    pageId,
    blocks,
    edges,
    blockMap,
    stageSize,
    selectedBlockIds,
    searchOpen,
    searchQuery,
    searchIndex,
    focusBlockRequest,
    flushRef,
    externalMergeRef,
    stageRef,
    worldRef,
    searchInputRef,
    latestSnapshotRef,
    blocksRef,
    edgesRef,
    viewportRef,
    lastSavedRef,
    dirtyRef,
    inFlight,
    saveTimerRef,
    imports,
    recorderRef,
    historyRef,
    ephemeralTextBlockIdRef,
    ephemeralExpandedFrameRef,
    ephemeralLinkBlockIdRef,
    userGrowBlockIdsRef,
    coalescedGrowSnapshotBlockRef,
    activeAnchorRef,
    pageTitleRef,
    commitBlocks,
    commitEdges,
    commitViewport,
    setSelectedBlockIds,
    setSelectedEdgeId,
    setEditingBlockId,
    setSaveState,
    setHistoryVersion,
    setSearchIndex,
    bumpMediaRev,
    scheduleSave,
    scheduleViewportSave,
    flushSave,
    flushAfterImports,
    panBy,
    shiftIntoView,
  });

  useEffect(() => {
    if (!titleEditing) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      skipTitleBlurCommitRef.current = true;
      setDraftTitle(pageTitleRef.current);
      titleInputRef.current?.blur();
      rootRef.current?.focus({ preventScroll: true });
      return true;
    });
  }, [titleEditing]);

  useEffect(() => {
    if (!moreMenuOpen && !zoomMenuOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (moreMenuOpen && !moreMenuWrapRef.current?.contains(target)) setMoreMenuOpen(false);
      if (zoomMenuOpen && !zoomWrapRef.current?.contains(target)) setZoomMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [moreMenuOpen, zoomMenuOpen]);

  // Track container dimensions for the viewport-sized background <canvas>.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.max(320, el.clientWidth || 1200);
      const h = Math.max(240, el.clientHeight || 720);
      setStageSize({ w, h });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Rebuild spatial index ONLY when blocks change (never on pan/zoom frames).
  const indexedBlocks = useMemo(() => {
    spatialRef.current.rebuild(blocks);
    return blocks;
  }, [blocks]);

  // Mount what is in view and a margin around it: one screen from 100% up. Zoomed out, the
  // margin shrinks along with the page, since a full screen would hold hundreds of blocks.
  const visibleWorldRect = useMemo(() => {
    const padX = stageSize.w / Math.max(1, viewport.zoom);
    const padY = stageSize.h / Math.max(1, viewport.zoom);
    const worldX = -viewport.x / viewport.zoom;
    const worldY = -viewport.y / viewport.zoom;
    return {
      x: worldX - padX,
      y: worldY - padY,
      w: stageSize.w / viewport.zoom + padX * 2,
      h: stageSize.h / viewport.zoom + padY * 2,
    };
  }, [stageSize.h, stageSize.w, viewport.x, viewport.y, viewport.zoom]);

  const visibleBlocks = useMemo(() => {
    if (capturing) return [...indexedBlocks].sort((a, b) => stackOrder(a) - stackOrder(b));
    // Selection is model state. Keep active editor DOM (caret/IME) and playing media alive offscreen.
    const visible = spatialRef.current.visibleBlocks(visibleWorldRect, editingBlockId);
    if (playingMediaIds.size === 0) return visible;
    const seen = new Set(visible.map((b) => b.id));
    let added = false;
    for (const id of playingMediaIds) {
      if (seen.has(id)) continue;
      const b = indexedBlocks.find((item) => item.id === id);
      if (b) {
        visible.push(b);
        added = true;
      }
    }
    return added ? visible.sort((a, b) => spatialRef.current.compare(a, b)) : visible;
  }, [capturing, indexedBlocks, editingBlockId, playingMediaIds, visibleWorldRect]);

  const connectedBlockIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ed of edges) {
      ids.add(ed.from_block_id);
      ids.add(ed.to_block_id);
    }
    return ids;
  }, [edges]);
  const edgeBoundsEntries = useMemo(() => {
    const out: Array<{ edge: CanvasEdgeDto; bounds: ReturnType<typeof edgeWorldBounds> }> = [];
    for (const edge of edges) {
      const from = blockMap.get(edge.from_block_id);
      const to = blockMap.get(edge.to_block_id);
      if (!from || !to) continue;
      out.push({ edge, bounds: edgeWorldBounds(from, to, edge) });
    }
    return out;
  }, [blockMap, edges]);

  const visibleEdges = useMemo(() => {
    if (capturing) return edges;
    const reconnectingId = edgePreview?.reconnectEdgeId ?? null;
    const activeHitEdgeId = searchOpen ? activeSearchEdgeId : null;
    return edgeBoundsEntries
      .filter(
        ({ edge, bounds }) =>
          edge.id === selectedEdgeId ||
          edge.id === reconnectingId ||
          edge.id === editingEdgeLabelId ||
          edge.id === activeHitEdgeId ||
          rectsOverlap(bounds, visibleWorldRect),
      )
      .map((entry) => entry.edge);
  }, [
    activeSearchEdgeId,
    capturing,
    edgeBoundsEntries,
    edgePreview?.reconnectEdgeId,
    editingEdgeLabelId,
    edges,
    searchOpen,
    selectedEdgeId,
    visibleWorldRect,
  ]);
  const selectEdge = useCallback((edgeId: string) => {
    discardEphemeralBlockIfEmptyRef.current();
    setEditingBlockId(null);
    setSelectedEdgeId(edgeId);
    setSelectedBlockIds(new Set());
    rootRef.current?.focus({ preventScroll: true });
  }, []);
  const editEdgeLabel = useCallback((edgeId: string) => {
    discardEphemeralBlockIfEmptyRef.current();
    setEditingBlockId(null);
    setSelectedEdgeId(edgeId);
    setSelectedBlockIds(new Set());
    setEditingEdgeLabelId(edgeId);
  }, []);
  const selectedEdge = useMemo(
    () => (selectedEdgeId ? edges.find((e) => e.id === selectedEdgeId) ?? null : null),
    [edges, selectedEdgeId],
  );
  const activeEditingTextBlock = useMemo(
    () =>
      editingBlockId
        ? blocks.find((b) => b.id === editingBlockId && b.block_type === 'text') ?? null
        : null,
    [blocks, editingBlockId],
  );
  /** The one selected block that takes its stroke/color style from the style bar. */
  const styledBlock = useMemo(() => {
    if (selectedBlockIds.size !== 1) return null;
    const block = blockMap.get([...selectedBlockIds][0]!);
    return block &&
      !isBlockLocked(block.payload_json) &&
      (isFrame(block) ||
        block.block_type === 'shape' ||
        (block.block_type === 'text' && editingBlockId !== block.id))
      ? block
      : null;
  }, [blockMap, editingBlockId, selectedBlockIds]);
  const textFormatActions = useMemo<CanvasTextFormatActions | null>(() => {
    if (!activeEditingTextBlock) return null;
    const parsed = parseTextPayload(activeEditingTextBlock.payload_json);
    return {
      bg: parsed.bg,
      fontFamily: parsed.fontFamily,
      fontSize: parsed.fontSize,
      textAlign: activeTextFormats.textAlign ?? parsed.textAlign,
      verticalAlign: parsed.verticalAlign,
      activeFormats: activeTextFormats,
      onHeading: () => activeTextEditorRef.current?.toggleHeading(),
      onBold: () => activeTextEditorRef.current?.toggleBold(),
      onItalic: () => activeTextEditorRef.current?.toggleItalic(),
      onUnderline: () => activeTextEditorRef.current?.toggleUnderline(),
      onStrike: () => activeTextEditorRef.current?.toggleStrike(),
      onHighlight: () => activeTextEditorRef.current?.toggleHighlight(),
      onTodo: () => activeTextEditorRef.current?.toggleTodo(),
      onBullet: () => activeTextEditorRef.current?.toggleBullet(),
      onOrderedList: () => activeTextEditorRef.current?.toggleOrderedList(),
      onQuote: () => activeTextEditorRef.current?.toggleQuote(),
      onDivider: () => activeTextEditorRef.current?.insertDivider(),
      onCode: () => activeTextEditorRef.current?.toggleCode(),
      onCodeBlock: () => activeTextEditorRef.current?.toggleCodeBlock(),
      onSetBg: (nextBg) => activeTextEditorRef.current?.setBg(nextBg),
      onResume: () => activeTextEditorRef.current?.focus(),
      onPreviewBg: (nextBg) => activeTextEditorRef.current?.previewBg(nextBg),
      onSetTextColor: (color, commit) => activeTextEditorRef.current?.setTextColor(color, commit),
      onSetFontFamily: (family) => activeTextEditorRef.current?.setFontFamily(family),
      onSetFontSize: (size) => activeTextEditorRef.current?.setFontSize(size),
      onSetTextAlign: (align) => activeTextEditorRef.current?.setTextAlign(align),
      onSetVerticalAlign: (vAlign) => activeTextEditorRef.current?.setVerticalAlign(vAlign),
      onExportToFile: () => activeTextEditorRef.current?.exportToFile(),
    };
  }, [activeEditingTextBlock, activeTextFormats]);

  const pageDateLabel = useMemo(() => {
    const ts = pageSnapshot.page.updated_at;
    if (!Number.isFinite(ts) || ts <= 0) return '';
    try {
      return new Intl.DateTimeFormat(i18n.language || 'en', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }).format(new Date(ts));
    } catch {
      return '';
    }
  }, [i18n.language, pageSnapshot.page.updated_at]);

  const {
    runCanvasUndo,
    runCanvasRedo,
    handleUndo,
    handleRedo,
    deleteBlocks,
    deleteSelection,
    zoomAt,
    fitView,
    zoomToSelection,
    movableIds,
    alignSelectedBlocks,
    duplicateBlocks,
    duplicateSelection,
  } = useCanvasHistoryAndAlign({
    pageId,
    stageSize,
    blocksRef,
    edgesRef,
    viewportRef,
    historyRef,
    userGrowBlockIdsRef,
    coalescedGrowSnapshotBlockRef,
    ephemeralTextBlockIdRef,
    ephemeralLinkBlockIdRef,
    ephemeralExpandedFrameRef,
    activeTextEditorRef,
    activeTableUndoRef,
    selectedBlockIds,
    selectedEdgeId,
    selectedEdge,
    blockMap,
    editingBlockId,
    restoreEphemeralFrame,
    commitBlocks,
    commitEdges,
    commitViewport,
    setSelectedBlockIds,
    setSelectedEdgeId,
    setEditingBlockId,
    setHistoryVersion,
    pushHistory,
    scheduleSave,
    scheduleViewportSave,
    insertClip,
  });

  // Layer 1: viewport-sized <canvas> dot grid, marquee box, and snap guides.
  useEffect(() => {
    const canvas = bgCanvasRef.current;
    if (!canvas) return;
    paintCanvasBackground(canvas, { stageSize, viewport, paperStyle, spaceGuide, guides, marquee });
    // The colors are read from the page, so a new theme has to draw it again.
  }, [guides, marquee, paperStyle, spaceGuide, theme, stageSize.h, stageSize.w, viewport.x, viewport.y, viewport.zoom]);

  const createTextBlockAt = useCallback(
    (
      wx: number,
      wy: number,
      targetFrame?: CanvasBlockDto | null,
      opts?: { ephemeral?: boolean; added?: boolean },
    ) => {
      discardEphemeralBlockIfEmpty();
      const frame = targetFrame ?? enclosingFrameAt(wx, wy, blocksRef.current);
      const h = 44;
      const placed = placeTextBoxWithoutOverlap(wx, wy, h, blocksRef.current, {
        defaultW: DEFAULT_TEXT_SPAWN_WIDTH,
        enclosingFrame: frame,
        snap: true,
      });
      const newId = insertBlock('text', newTextPayload(), {
        wx: placed.x,
        wy: placed.y,
        w: placed.w,
        h,
        edit: true,
        ephemeral: opts?.ephemeral,
      });
      markUserGrowBlock(newId);
      if (opts?.added) addedTextBlockIdRef.current = newId;
      if (!opts?.ephemeral) {
        coalescedGrowSnapshotBlockRef.current = newId;
      }
      if (frame && !isBlockLocked(frame.payload_json)) {
        const neededH = Math.ceil((placed.y + h + FRAME_INNER_PAD - frame.y) / SNAP_GRID) * SNAP_GRID;
        if (neededH > frame.h) {
          if (opts?.ephemeral) {
            ephemeralExpandedFrameRef.current = {
              blockId: newId,
              frameId: frame.id,
              prevH: frame.h,
            };
          }
          const now = Date.now();
          // Share the undo snapshot pushed by insertBlock so one Ctrl+Z reverts both.
          commitBlocks((prev) =>
            prev.map((b) => (b.id === frame.id ? { ...b, h: neededH, updated_at: now } : b)),
          );
        }
      }
    },
    [commitBlocks, discardEphemeralBlockIfEmpty, insertBlock, markUserGrowBlock],
  );

  const addTextFromAction = useCallback(() => {
    discardEphemeralBlockIfEmpty();
    if (selectedBlockIds.size === 1) {
      const selected = blocksRef.current.find((b) => selectedBlockIds.has(b.id));
      if (selected && isFrame(selected)) {
        createTextBlockAt(selected.x + FRAME_INNER_PAD, selected.y + FRAME_INNER_PAD, selected, { ephemeral: true, added: true });
        return;
      }
    }
    const pos = resolveInsertPosition(DEFAULT_TEXT_SPAWN_WIDTH, 44);
    createTextBlockAt(pos.wx, pos.wy, undefined, { ephemeral: true, added: true });
  }, [createTextBlockAt, discardEphemeralBlockIfEmpty, resolveInsertPosition, selectedBlockIds]);

  const {
    handleStageMouseDown,
    handleStageMouseMove,
    handleStageMouseUp,
    cancelActiveDrag,
  } = useCanvasStagePointer({
    pageId,
    toolMode,
    shapeKind,
    spacePressed,
    connectMode,
    editingBlockId,
    selectedBlockIds,
    selectedEdgeId,
    stageSize,
    blockMap,
    visibleBlocks,
    rootRef,
    stageRef,
    bgCanvasRef,
    dragRef,
    blocksRef,
    edgesRef,
    viewportRef,
    spatialRef,
    historyRef,
    ephemeralTextBlockIdRef,
    coalescedGrowSnapshotBlockRef,
    editClickPointRef,
    lastPointerRef,
    handleStageMouseMoveRef,
    handleStageMouseUpRef,
    screenToWorld,
    discardEphemeralBlockIfEmpty,
    spawnEphemeralTextBlockAt,
    insertBlock,
    markUserGrowBlock,
    pushHistory,
    scheduleSave,
    scheduleViewportSave,
    commitBlocks,
    commitEdges,
    commitViewport,
    setBlocks,
    setSelectedBlockIds,
    setSelectedEdgeId,
    setEditingBlockId,
    setSpaceGuide,
    setSpacePressed,
    setShapePreview,
    setToolMode,
    setMarquee,
    setGuides,
    setEdgePreview,
    setHistoryVersion,
  });

  const handleStageDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target !== stageRef.current && e.target !== bgCanvasRef.current) return;
    const { wx, wy } = screenToWorld(e.clientX, e.clientY);
    const ephemId = ephemeralTextBlockIdRef.current;
    if (ephemId) {
      const ephem = blocksRef.current.find((b) => b.id === ephemId);
      if (ephem && Math.hypot(ephem.x + 10 - wx, ephem.y + 10 - wy) < 40) {
        setEditingBlockId(ephemId);
        return;
      }
    }
    createTextBlockAt(wx, wy, undefined, { ephemeral: true });
  };

  /** Draws a frame around the given blocks, or an empty one at `at`. */
  const addFrame = useCallback(
    (around: ReadonlySet<string> | null, at?: { wx: number; wy: number }) => {
      const inner = around && boundsOf(blocksRef.current.filter((b) => around.has(b.id)));
      const payload = { title: '', color: 'default' };
      if (!inner) {
        insertBlock('frame', payload, { ...at, w: 480, h: 320, edit: true });
        return;
      }
      const x = Math.floor((inner.x - 24) / SNAP_GRID) * SNAP_GRID;
      const y = Math.floor((inner.y - 24) / SNAP_GRID) * SNAP_GRID;
      insertBlock('frame', payload, {
        wx: x,
        wy: y,
        w: Math.ceil((inner.x + inner.w + 24 - x) / SNAP_GRID) * SNAP_GRID,
        h: Math.ceil((inner.y + inner.h + 24 - y) / SNAP_GRID) * SNAP_GRID,
        edit: true,
      });
    },
    [insertBlock],
  );

  const addTable = useCallback(
    (at?: { wx: number; wy: number }) => {
      const rows = Array.from({ length: 3 }, () => ['', '', '']);
      insertBlock('table', { rows }, { ...at, w: 480, h: 140, edit: true });
    },
    [insertBlock],
  );

  const {
    pasteStyle,
    copyFromMenu,
    pasteText,
    handlePaste,
    handleCopy,
    handleKeyDown,
    handleKeyUp,
  } = useCanvasClipboardAndKeyboard({
    pageId,
    stageSize,
    toolMode,
    editingBlockId,
    selectedBlockIds,
    selectedEdgeId,
    connectedBlockIds,
    pendingLargeMedia,
    lightboxOpen: Boolean(lightbox),
    rootRef,
    stageRef,
    searchInputRef,
    titleInputRef,
    blocksRef,
    edgesRef,
    viewportRef,
    historyRef,
    dragRef,
    nudgeRef,
    wheelGesture,
    ephemeralTextBlockIdRef,
    coalescedGrowSnapshotBlockRef,
    handleStageMouseMoveRef,
    t,
    commitBlocks,
    commitViewport,
    setSelectedBlockIds,
    setSelectedEdgeId,
    setEditingBlockId,
    setToolMode,
    setSpaceGuide,
    setSpacePressed,
    setSearchOpen,
    setNoticeError,
    closeLightbox: () => setLightbox(null),
    dismissPendingLargeMedia,
    pushHistory,
    scheduleSave,
    scheduleViewportSave,
    flushSave,
    cancelActiveDrag,
    discardEphemeralBlockIfEmpty,
    resolveInsertPosition,
    capturePastePositionForMedia,
    markUserGrowBlock,
    insertBlock,
    trackImport,
    startBatch,
    ingestRawMediaBlob,
    insertClip,
    movableIds,
    zoomAt,
    fitView,
    zoomToSelection,
    addFrame,
    handleUndo,
    handleRedo,
    duplicateSelection,
    deleteBlocks,
    deleteSelection,
  });

  const handleStageContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    openCanvasStageContextMenu(e, {
      blocksRef,
      edgesRef,
      activeAnchorRef,
      selectedBlockIds,
      connectedBlockIds,
      t,
      screenToWorld,
      setSelectedBlockIds,
      setSelectedEdgeId,
      setEditingBlockId,
      setNoticeError,
      commitBlocks,
      commitEdges,
      pushHistory,
      scheduleSave,
      copyFromMenu,
      addFrame,
      addTable,
      pasteStyle,
      duplicateBlocks,
      deleteBlocks,
      handleExportTextBlockToFile,
      trackImport,
      startBatch: startBatch as never,
      ingestRawMediaBlob: ingestRawMediaBlob as never,
      insertClip,
      pasteText,
      createTextBlockAt,
      insertBlock: insertBlock as never,
      handleImportPickedFiles,
    });
  };

  const beginConnect = useCallback((e: React.MouseEvent, block: CanvasBlockDto, side: PortSide) => {
    e.stopPropagation();
    const p = portPoint(block, side);
    dragRef.current = {
      kind: 'edge',
      startClientX: e.clientX,
      startClientY: e.clientY,
      startViewport: viewportRef.current,
      fromBlockId: block.id,
      fromPort: side,
    };
    setEdgePreview({ x1: p.x, y1: p.y, x2: p.x, y2: p.y, fromPort: side });
  }, []);

  const beginReconnect = (e: React.MouseEvent, edge: CanvasEdgeDto, end: EdgeEnd) => {
    e.stopPropagation();
    // The other end stays where it is, so the preview starts there.
    const fixedId = end === 'to' ? edge.from_block_id : edge.to_block_id;
    const fixedPort = (end === 'to' ? edge.from_port : edge.to_port) as PortSide;
    const origBlockId = end === 'to' ? edge.to_block_id : edge.from_block_id;
    const origPort = (end === 'to' ? edge.to_port : edge.from_port) as PortSide;
    const fixed = blockMap.get(fixedId);
    if (!fixed) return;
    const curve = parseEdgeStyle(edge.style_json).curve ?? 'bezier';
    const p = portPoint(fixed, fixedPort);
    dragRef.current = {
      kind: 'edge',
      startClientX: e.clientX,
      startClientY: e.clientY,
      startViewport: viewportRef.current,
      fromBlockId: fixedId,
      fromPort: fixedPort,
      reconnect: { edgeId: edge.id, end, curve, origBlockId, origPort },
    };
    setEdgePreview({
      x1: p.x,
      y1: p.y,
      x2: p.x,
      y2: p.y,
      fromPort: fixedPort,
      curve,
      reconnectEdgeId: edge.id,
    });
  };

  const beginLineEndDrag = useCallback(
    (e: React.MouseEvent, block: CanvasBlockDto, end: 'from' | 'to') => {
      if (e.button !== 0 || spacePressed || PAGE_TOOLS.has(toolMode)) return;
      e.stopPropagation();
      const sp = parseShapePayload(block.payload_json);
      const other = end === 'to' ? sp.from : sp.to;
      const fixed = { wx: block.x + other.x * block.w, wy: block.y + other.y * block.h };
      dragRef.current = {
        kind: 'line_end',
        startClientX: e.clientX,
        startClientY: e.clientY,
        startViewport: viewportRef.current,
        snapshotTaken: false,
        lineEnd: { blockId: block.id, end, fixed },
      };
    },
    [spacePressed, toolMode],
  );

  const beginResize = useCallback((e: React.MouseEvent, block: CanvasBlockDto, handle: ResizeHandle) => {
    if (e.button !== 0 || spacePressed || PAGE_TOOLS.has(toolMode)) return;
    e.stopPropagation();
    let aspectRatio: number | null = null;
    if (block.block_type === 'image') {
      const image = parseImagePayload(block.payload_json);
      aspectRatio = (image && shownImageAspect(image)) ?? block.w / Math.max(1, block.h);
    }
    dragRef.current = {
      kind: 'resize',
      startClientX: e.clientX,
      startClientY: e.clientY,
      startViewport: viewportRef.current,
      blockIds: [block.id],
      origPositions: new Map([[block.id, { x: block.x, y: block.y, w: block.w, h: block.h }]]),
      snapshotTaken: false,
      resizeHandle: handle,
      aspectRatio,
    };
  }, [spacePressed, toolMode]);

  const beginBlockDrag = useCallback((
    e: React.MouseEvent,
    block: CanvasBlockDto,
    opts?: { forceMove?: boolean },
  ) => {
    // These tools work on the page, also when the pointer is over a block.
    if (e.button !== 0 || spacePressed || PAGE_TOOLS.has(toolMode)) return;
    if (connectMode) {
      e.stopPropagation();
      const p1 = portPoint(block, 'right');
      dragRef.current = {
        kind: 'edge',
        startClientX: e.clientX,
        startClientY: e.clientY,
        startViewport: viewportRef.current,
        fromBlockId: block.id,
      };
      setEdgePreview({ x1: p1.x, y1: p1.y, x2: p1.x, y2: p1.y, fromPort: 'right' });
      return;
    }
    e.stopPropagation();
    if (editingBlockId !== block.id) {
      discardEphemeralBlockIfEmpty();
      setEditingBlockId(null);
    }
    const clickToEdit =
      block.block_type === 'text' &&
      !isBlockLocked(block.payload_json) &&
      !opts?.forceMove &&
      !e.shiftKey &&
      !e.altKey &&
      editingBlockId !== block.id;
    const wasSelected = selectedBlockIds.has(block.id);
    // Decided on release: the same press can start dragging the whole selection.
    const onClickSelect = opts?.forceMove || !wasSelected
      ? undefined
      : e.shiftKey
        ? (prev: ReadonlySet<string>) => new Set([...prev].filter((id) => id !== block.id))
        : e.altKey || e.ctrlKey ? undefined : () => new Set([block.id]);
    const nextSel = e.shiftKey
      ? new Set([...selectedBlockIds, block.id])
      : selectedBlockIds.has(block.id)
        ? new Set(selectedBlockIds)
        : new Set([block.id]);
    setSelectedBlockIds(nextSel);
    setSelectedEdgeId(null);
    const origPositions = new Map<string, { x: number; y: number; w: number; h: number }>();
    const moving = movableIds(nextSel);
    for (const b of blocksRef.current) {
      if (moving.has(b.id)) origPositions.set(b.id, { x: b.x, y: b.y, w: b.w, h: b.h });
    }
    dragRef.current = {
      kind: 'move',
      startClientX: e.clientX,
      startClientY: e.clientY,
      startViewport: viewportRef.current,
      blockIds: Array.from(origPositions.keys()),
      origPositions,
      snapshotTaken: false,
      moved: false,
      copyOnMove: e.altKey,
      onClickSelect,
      ...(clickToEdit ? { clickToEditBlockId: block.id } : {}),
    };
  }, [connectMode, discardEphemeralBlockIfEmpty, editingBlockId, movableIds, selectedBlockIds, spacePressed, toolMode]);

  const updateSelectedEdge = (patch: Partial<EdgeStylePayload> & { label?: string | null }) => {
    if (!selectedEdge) return;
    const { label, ...style } = patch;
    if (label === undefined) {
      pushHistory();
    } else if (edgeLabelSnapshotIdRef.current !== selectedEdge.id) {
      pushHistory();
      edgeLabelSnapshotIdRef.current = selectedEdge.id;
    }
    const nextStyle = label === undefined
      ? patchJson(selectedEdge.style_json, style)
      : selectedEdge.style_json;
    const nextLabel = label !== undefined ? label : selectedEdge.label;
    commitEdges((prev) =>
      prev.map((e) =>
        e.id === selectedEdge.id
          ? { ...e, style_json: nextStyle, label: nextLabel, updated_at: Date.now() }
          : e,
      ),
    );
    scheduleSave();
  };

  const {
    handleExportTextBlockToFile,
    handleExportOvnote,
    handleExportMarkdownDir,
    handleExportPng,
    handleExportSelectionPng,
    handleExportSelectionMarkdown,
    handlePrint,
  } = useCanvasExportPrint({
    docId,
    pageId,
    pageTitleRef,
    blocksRef,
    selectedBlockIdsRef,
    importsRef: imports,
    sceneBusyRef: sceneBusy,
    stageRef,
    worldRef,
    t,
    flushAfterImports,
    discardEphemeralBlockIfEmpty,
    setCapturing,
    setEditingBlockId,
    setSelectedBlockIds,
    setSelectedEdgeId,
    setNoticeError,
    setNoticeInfo,
    onEditUri,
  });

  useCanvasCommands({
    docId,
    viewId,
    viewportRef,
    blocksRef,
    searchInputRef,
    searchOpen,
    searchMatchesLength: searchMatches.length,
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
  });

  // Read when an event happens, so that a new selection does not give every block new callbacks.
  const blockActions = {
    appendInlineImage, beginBlockDrag, beginLineEndDrag, beginResize, handleImportPickedFiles, insertBlock, linkCardToFile, updateBlockPayload,
  };
  const live = useRef(blockActions);
  live.current = blockActions;

  const renderContent = useCallback((
    { block, selected, editing, isEphemeralEmpty, suppressPlaceholder }: Omit<CanvasBlockContentProps, 'render'>,
  ) => renderCanvasBlockContent(
    {
      pageId,
      block,
      selected,
      editing,
      isEphemeralEmpty,
      suppressPlaceholder,
      editorHandleRef: editing ? activeTextEditorRef : undefined,
      tableUndoHandleRef: editing ? activeTableUndoRef : undefined,
      initialClickPoint:
        editing && editClickPointRef.current?.blockId === block.id
          ? editClickPointRef.current
          : null,
      onActiveFormatsChange: editing ? setActiveTextFormats : undefined,
      onCanvasUndo: runCanvasUndo,
      onCanvasRedo: runCanvasRedo,
      onLocalHistoryChange: editing ? setLocalEditHistory : undefined,
      onRevealCaret: editing ? revealCaret : undefined,
      onChangePayload: (next, coalesceKey) =>
        live.current.updateBlockPayload(block.id, next, coalesceKey),
      onExitEdit: () => {
        discardEphemeralBlockIfEmpty(block.id);
        setEditingBlockId((cur) => (cur === block.id ? null : cur));
      },
      onExportTextToFile: (doc) => void handleExportTextBlockToFile(doc),
      onOpenLightbox: (url, caption, rotation, crop, naturalWidth, naturalHeight) =>
        setLightbox({ url, caption, rotation, crop, naturalWidth, naturalHeight }),
      onMediaPlayingChange: (playing) => handleMediaPlayingChange(block.id, playing),
      onTablePasteRejected: () => setNoticeError(t('notes.table_paste_rejected')),
      onTextTooLarge: () => setNoticeError(t('notes.text_too_large')),
      onAutoHeight: (neededH) => handleAutoHeight(block.id, neededH),
      onAutoSize: (w, h, anchorCenter) => handleAutoSize(block.id, w, h, anchorCenter),
      onNaturalImageSize: (natW, natH) =>
        handleNaturalImageSize(block.id, natW, natH),
      onPasteInlineImage: ingestInlineImage,
      onInlineImageAfterEdit: (attachmentId) => live.current.appendInlineImage(block.id, attachmentId),
      onTrackImport: trackImport,
      onRequestInsertMedia: () => trackImport(live.current.handleImportPickedFiles()),
      onRequestInsertLink: () =>
        live.current.insertBlock('link', { url: '', title: '', note: '' }, { w: 280, h: 148, edit: true, ephemeral: true }),
      onOpenUri,
      onOpenWithDefaultApp,
      onLocateInExplorer,
      onEditUri,
      onJumpToRef,
      onRelinkSource:
        onRelinkSource && block.source_uri
          ? () => onRelinkSource(block.id, block.source_uri!)
          : ['doc_ref', 'file', 'audio', 'video'].includes(block.block_type)
            ? () => trackImport(live.current.linkCardToFile(block.id))
            : undefined,
    },
    (unknown) => (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1 overflow-hidden p-2.5 text-xs">
        <div className="truncate font-semibold text-[var(--ov-fg)]">
          {t('notes.unknown_block_title', {
            type: unknown.block_type,
            version: unknown.schema_version,
          })}
        </div>
        <div className="min-h-0 flex-1 overflow-auto text-[11px] wrap-anywhere text-[var(--ov-muted)]">
          {unknown.fallback_text || t('notes.unknown_block_desc')}
        </div>
      </div>
    ),
  ), [
    discardEphemeralBlockIfEmpty, handleAutoHeight, handleAutoSize, handleExportTextBlockToFile,
    handleMediaPlayingChange, handleNaturalImageSize, ingestInlineImage, onEditUri, onJumpToRef,
    onLocateInExplorer, onOpenUri, onOpenWithDefaultApp, onRelinkSource, pageId, revealCaret, runCanvasRedo,
    runCanvasUndo, t, trackImport,
  ]);

  const renderBlock = useCallback<CanvasBlockRenderer>((block, state, hovered, onHover) => (
    <CanvasStageBlock
      block={block}
      allBlocks={blocksRef.current}
      state={state}
      hovered={hovered}
      isEphemeralEmpty={ephemeralTextBlockIdRef.current === block.id}
      onHover={onHover}
      onBeginDrag={(ev, target, opts) => live.current.beginBlockDrag(ev, target, opts)}
      onBeginResize={(ev, target, handle) => live.current.beginResize(ev, target, handle)}
      onBeginLineEndDrag={(ev, target, end) => live.current.beginLineEndDrag(ev, target, end)}
      onBeginConnect={(ev, target, side) => beginConnect(ev, target, side)}
      onSelectForEdit={(blockId) => {
        setSelectedBlockIds(new Set([blockId]));
        setEditingBlockId(blockId);
      }}
      onExitEdit={(blockId) => setEditingBlockId((cur) => (cur === blockId ? null : cur))}
      onUpdatePayload={(blockId, nextPayload) => live.current.updateBlockPayload(blockId, nextPayload)}
      renderContent={renderContent}
    />
  ), [beginConnect, renderContent]);

  const stackedTools = stageSize.w < 1000 || recorder.recording;
  const activeError =
    noticeError ??
    (recorder.error === 'unsupported'
      ? t('notes.record_unsupported')
      : recorder.error === 'permission_denied'
        ? t('notes.record_permission_denied')
        : recorder.error === 'failed'
          ? t('notes.record_failed')
          : null);

  return (
    <div
      ref={rootRef}
      data-testid="notes-canvas-stage-root"
      tabIndex={0}
      onBlurCapture={(ev) => {
        // During a focus transfer activeElement can briefly be the body. Let the
        // clicked input or button receive focus before restoring canvas shortcuts.
        if (editingBlockId) restoreFocusOnExit.current = !ev.relatedTarget;
      }}
      onPointerDownCapture={preloadNoteEditor}
      onKeyDownCapture={preloadNoteEditor}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onCopy={(ev) => handleCopy(ev, false)}
      onCut={(ev) => handleCopy(ev, true)}
      onPaste={handlePaste}
      className="ov-canvas-stage-root flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-[var(--ov-bg)] text-[var(--ov-fg)] outline-none"
    >
      {!zenMode && (
        <CanvasToolbar
          sidebarOpen={sidebarOpen}
          onToggleSidebar={onToggleSidebar}
          notebookTitle={notebookTitle}
          sectionTitle={sectionTitle}
          canUndo={historyRef.current.canUndo || localEditHistory.canUndo}
          canRedo={historyRef.current.canRedo || localEditHistory.canRedo}
          onUndo={handleUndo}
          onRedo={handleRedo}
          canDelete={selectedBlockIds.size > 0 || Boolean(selectedEdgeId)}
          onDeleteSelection={deleteSelection}
          selectedEdge={selectedEdge}
          onUpdateSelectedEdge={updateSelectedEdge}
          textFormat={textFormatActions}
          searchOpen={searchOpen}
          onToggleSearch={() => {
            setSearchOpen((prev) => {
              const next = !prev;
              if (!next) rootRef.current?.focus({ preventScroll: true });
              return next;
            });
          }}
          moreMenuWrapRef={moreMenuWrapRef}
          moreMenuOpen={moreMenuOpen}
          onToggleMoreMenu={() => setMoreMenuOpen((prev) => !prev)}
          onCloseMoreMenu={() => setMoreMenuOpen(false)}
          paperStyle={paperStyle}
          onChangePaperStyle={(s) => {
            setPaperStyle(s);
            void updateNotesPrefs({ paperStyle: s }).catch(() => {});
          }}
          onExportOvnote={() => void handleExportOvnote()}
          onExportMarkdownDir={() => void handleExportMarkdownDir()}
          onExportPng={() => void handleExportPng()}
          canExportSelection={selectedBlockIds.size > 0}
          onExportSelectionPng={() => void handleExportSelectionPng()}
          onExportSelectionMarkdown={() => void handleExportSelectionMarkdown()}
          onPrint={() => void handlePrint()}
        />
      )}

      <CanvasNoticeBanners
        noticeInfo={noticeInfo}
        activeError={activeError}
        conflict={conflict}
        onDismissInfo={() => setNoticeInfo(null)}
        onDismissError={() => {
          setNoticeError(null);
          recorder.clearError();
        }}
        onResolveConflict={(choice) => void resolveConflict(choice)}
      />

      {!zenMode && (
        <CanvasPageHeader
          titleInputRef={titleInputRef}
          draftTitle={draftTitle}
          resolvedPageTitle={resolvedPageTitle}
          pageDateLabel={pageDateLabel}
          onFocusTitle={() => setTitleEditing(true)}
          onChangeTitle={setDraftTitle}
          onBlurTitle={() => {
            setTitleEditing(false);
            if (skipTitleBlurCommitRef.current) {
              skipTitleBlurCommitRef.current = false;
              return;
            }
            commitTitleRename();
          }}
          onEnterTitle={() => {
            skipTitleBlurCommitRef.current = true;
            commitTitleRename();
            const topText = blocksRef.current
              .filter((b) => b.block_type === 'text' && !isBlockLocked(b.payload_json))
              .sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x))[0];
            if (topText) {
              editClickPointRef.current = null;
              setSelectedBlockIds(new Set([topText.id]));
              setSelectedEdgeId(null);
              setEditingBlockId(topText.id);
            } else {
              // Start below anything already there, such as a locked note.
              let startY = 24;
              for (;;) {
                const hit = blockMap.get(spatialRef.current.hitTestPoint(40, startY) ?? '');
                if (!hit) break;
                startY = hit.y + hit.h + 16;
              }
              spawnEphemeralTextBlockAt(40, startY);
            }
          }}
          onEscapeTitle={() => {
            skipTitleBlurCommitRef.current = true;
            setDraftTitle(resolvedPageTitle);
            rootRef.current?.focus({ preventScroll: true });
          }}
        />
      )}

      <div
        ref={stageRef}
        data-testid="notes-canvas-stage"
        style={{ ['--canvas-tools-top' as string]: searchOpen ? '4rem' : '0.75rem' }}
        data-file-canvas={pageId}
        onFocus={(ev) => {
          if (ev.target.matches('[data-canvas-table-cell]')) revealTableCell(ev.target);
        }}
        onMouseDown={handleStageMouseDown}
        onMouseMove={handleStageMouseMove}
        onMouseUp={handleStageMouseUp}
        onMouseLeave={() => {
          lastPointerRef.current = null;
          if (toolMode === 'insert_space' && !dragRef.current) setSpaceGuide(null);
        }}
        onDoubleClick={handleStageDoubleClick}
        onContextMenu={handleStageContextMenu}
        onDragOver={(ev) => ev.preventDefault()}
        onDrop={handleDrop}
        className={`relative min-h-0 min-w-0 flex-1 overflow-clip bg-[var(--ov-bg)] ${
          spacePressed || toolMode === 'pan'
            ? 'cursor-grab'
            : toolMode === 'insert_space'
              ? 'cursor-ns-resize'
              : connectMode || toolMode === 'shape'
                ? 'cursor-crosshair'
                : 'cursor-text'
        }`}
      >
        <canvas
          ref={bgCanvasRef}
          className="pointer-events-none absolute inset-0 h-full w-full"
        />

        {searchOpen && (
          <CanvasSearchBar
            searchInputRef={searchInputRef}
            searchQuery={searchQuery}
            normalizedSearchQuery={normalizedSearchQuery}
            matchCount={searchMatches.length}
            searchIndex={searchIndex}
            onChangeQuery={(q) => {
              setSearchQuery(q);
              setSearchIndex(0);
            }}
            onStep={focusSearchMatch}
            onClose={() => {
              setSearchOpen(false);
              rootRef.current?.focus({ preventScroll: true });
            }}
          />
        )}

        <div
          ref={worldRef}
          style={{
            transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.zoom})`,
            transformOrigin: '0 0',
            // Keep hit targets in screen pixels without rerendering every block on zoom.
            ['--canvas-grip-scale' as string]: Math.min(2, 1 / viewport.zoom),
          }}
          className="pointer-events-none absolute inset-0"
        >
          <CanvasEdgeLayer
            pageId={pageId}
            edges={visibleEdges}
            blockMap={blockMap}
            selectedEdgeId={selectedEdgeId}
            reconnectingEdgeId={edgePreview?.reconnectEdgeId ?? null}
            searchMatchEdgeIds={searchOpen ? searchMatchEdgeIdSet : null}
            activeSearchEdgeId={searchOpen ? activeSearchEdgeId : null}
            onSelectEdge={selectEdge}
            onEditEdgeLabel={editEdgeLabel}
          />

          {visibleBlocks.map((block) => {
            const selected = selectedBlockIds.has(block.id);
            const editing = editingBlockId === block.id;
            const lowDetail =
              !capturing &&
              viewport.zoom < 0.35 &&
              !selected &&
              !editing &&
              !playingMediaIds.has(block.id);
            return (
              <CanvasBlockItem
                key={block.id}
                block={block}
                selected={selected}
                alone={selected && selectedBlockIds.size === 1}
                editing={editing}
                connecting={connectMode}
                connected={connectedBlockIds.has(block.id)}
                searchMatch={
                  !searchOpen || !searchMatchIdSet?.has(block.id)
                    ? undefined
                    : activeSearchBlockId === block.id ? 'active' : 'match'
                }
                mediaKey={`${block.source_uri ?? ''}:${mediaRevByBlock.get(block.id) ?? 0}:${reloadedMedia.has(block.id) ? '1' : '0'}`}
                lowDetail={lowDetail}
                render={renderBlock}
              />
            );
          })}
          {shapePreview && (
            <CanvasShapePreview
              shapePreview={shapePreview}
              shapeKind={shapeKind}
              zoom={viewport.zoom}
            />
          )}
          {selectedEdge && (
            <CanvasEdgeHandles
              edge={selectedEdge}
              blockMap={blockMap}
              onStart={(ev, end) => beginReconnect(ev, selectedEdge, end)}
            />
          )}
          {edgePreview && <CanvasEdgePreviewLayer edgePreview={edgePreview} />}
          {edgePreview?.target && <CanvasEdgeTargetOverlay target={edgePreview.target} />}
          {selectedEdge && editingEdgeLabelId === selectedEdge.id && (
            <CanvasEdgeInlineLabelEditor
              edge={selectedEdge}
              blockMap={blockMap}
              onChange={(label) => updateSelectedEdge({ label })}
              onClose={() => {
                setEditingEdgeLabelId(null);
                rootRef.current?.focus({ preventScroll: true });
              }}
            />
          )}
        </div>

        {blocks.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
            {t('notes.empty_page_hint')}
          </div>
        )}

        <CanvasStyleOverlay
          selectedEdge={selectedEdge}
          styledBlock={styledBlock}
          connectedBlockIds={connectedBlockIds}
          canFillBlock={canFill}
          onUpdateSelectedEdge={updateSelectedEdge}
          onUpdateBlockPayload={updateBlockPayload}
        />

        {selectedBlockIds.size >= 2 && !editingBlockId && (
          <CanvasMultiAlignBar
            selectedCount={selectedBlockIds.size}
            onAlign={alignSelectedBlocks}
          />
        )}

        {!zenMode && (
          <>
            <CanvasFloatingDock
              raised={stackedTools}
              toolMode={toolMode}
              onChangeToolMode={(next) => {
                setToolMode(next);
                setSpaceGuide(null);
              }}
              onAddText={addTextFromAction}
              onAddMedia={() => trackImport(handleImportPickedFiles())}
              shapeKind={shapeKind}
              onPickShape={(kind) => {
                setShapeKind(kind);
                setToolMode('shape');
                setSpaceGuide(null);
              }}
              onAddFrame={() => addFrame(selectedBlockIds.size > 0 ? selectedBlockIds : null)}
              onAddTable={() => addTable()}
              onAddLink={() =>
                insertBlock('link', { url: '', title: '', note: '' }, { w: 280, h: 148, edit: true, ephemeral: true })
              }
              recording={recorder.recording}
              recordingElapsedSec={recorder.elapsedSec}
              onToggleRecording={() => {
                if (recorder.recording) recorder.stop();
                else void recorder.start();
              }}
            />

            <CanvasMinimapHud
              stackedTools={stackedTools}
              blocks={blocks}
              edges={edges}
              viewport={viewport}
              stageSize={stageSize}
              minimapOpen={minimapOpen}
              onToggleMinimap={() => setMinimapOpen((v) => !v)}
              onPanToWorld={(wx, wy) => {
                commitViewport((vp) => ({
                  ...vp,
                  x: stageSize.w / 2 - wx * vp.zoom,
                  y: stageSize.h / 2 - wy * vp.zoom,
                }));
                scheduleViewportSave();
              }}
              zoomWrapRef={zoomWrapRef}
              zoomMenuOpen={zoomMenuOpen}
              onToggleZoomMenu={() => setZoomMenuOpen((o) => !o)}
              onCloseZoomMenu={() => setZoomMenuOpen(false)}
              onZoomTo={(z) => zoomAt(z)}
              onFitView={fitView}
              onFitSelection={selectedBlockIds.size > 0 || selectedEdge ? zoomToSelection : undefined}
            />
          </>
        )}
      </div>

      <ViewerStatusItems>
        <span className="ov-num truncate">
          {t('notes.blocks_count', { visible: visibleBlocks.length, total: blocks.length })}
        </span>
        <span
          data-testid="canvas-save-status"
          className={`shrink-0 ${saveState === 'error' ? 'text-[var(--ov-danger)]' : ''}`}
        >
          {saveState === 'saving'
            ? t('notes.saving')
            : saveState === 'error'
              ? t('notes.save_failed')
              : t('notes.saved')}
        </span>
      </ViewerStatusItems>

      {pendingLargeMedia && (
        <MediaImportModeDialog
          title={pendingLargeMedia.probe.title}
          sizeBytes={pendingLargeMedia.probe.size_bytes}
          onChoose={(choice) => resolvePendingLargeMedia(choice)}
        />
      )}

      {lightbox && (
        <CanvasImageLightbox
          lightbox={lightbox}
          lightboxRef={lightboxRef}
          closeBtnRef={lightboxCloseBtnRef}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  );
}
