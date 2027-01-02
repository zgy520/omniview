import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  CanvasBlockDto,
  CanvasEdgeDto,
  CanvasViewport,
  NotePageSnapshot,
  NotesProbeFileResult,
} from '../../generated/core';
import { notesClient } from '../../services/notesClient';
import { registerCanvasOsDropHandler } from '../../services/notesBridge';
import { systemClient } from '../../services/systemClient';
import { subscribeResourceMutated } from '../../services/resourceMutationBus';
import {
  relocateUriOnMutation,
  uriMatchesMutation,
} from '../../utils/directoryUri';
import {
  notifyDirtyGuardChanged,
  registerDirtyGuard,
} from '../../utils/dirtyGuardRegistry';
import {
  classifyMediaKind,
  fitsCanvasPayload,
  hasManagedCopy,
  isBlockLocked,
  isLineShape,
  isSafeExternalHttpUrl,
  MAX_CANVAS_PAYLOAD_BYTES,
  parseEdgeStyle,
  parseImagePayload,
  parseLinkPayload,
  parseShapePayload,
  patchJson,
  shownImageAspect,
  withBlockLocked,
  type EdgeStylePayload,
  type ImageCrop,
  type ShapeKind,
} from './blockSchemas';
import { fitImageInitialBox, probeImageDimensions } from './imageSizing';
import { createFlow, fileBlockContent, PICTURE_SLOT } from './fileBlocks';
import { getLargeMediaThresholdBytes, usePhase2Prefs } from '../../services/phase2Prefs';
import {
  extractBlockSearchText,
  renderCanvasBlockContent,
} from './blockRegistry';
import {
  blockEqual,
  buildEdgePath,
  clampZoom,
  DEFAULT_TEXT_SPAWN_WIDTH,
  edgeEqual,
  edgeWorldBounds,
  findNonOverlappingPosition,
  FRAME_INNER_PAD,
  makeId,
  placeTextBoxWithoutOverlap,
  portPoint,
  pushBlocksDownOnGrowth,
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
import {
  buildClip,
  CANVAS_CLIP_MIME,
  clipToText,
  copiedTable,
  instantiateClip,
  parseClip,
  pastedImages,
  rememberCopy,
  serializeClip,
  type CanvasClip,
} from './canvasClipboard';
import {
  boundsOf,
  enclosingFrameAt,
  isFrame,
  stackOrder,
  withFrameContents,
} from './canvasFrames';
import { applyCopiedStyle, copyStyle, hasStyle } from './canvasStyleClipboard';
import {
  drawnShape,
  type ResizeHandle,
  type SnapGuide,
} from './canvasTransform';
import { scrollerUnder, WHEEL_GESTURE_MS, wheelZoomFactor } from './canvasViewport';
import { CanvasFloatingDock, type CanvasToolMode } from './CanvasFloatingDock';
import { CanvasMinimapHud } from './CanvasMinimapHud';
import { CanvasToolbar, type CanvasTextFormatActions, type PaperStyle } from './CanvasToolbar';
import { preloadNoteEditor, type ActiveTextFormats, type RichTextEditorHandle } from './blocks/RichTextBlock';
import { htmlToDoc } from './blocks/htmlToDoc';
import type { TableUndoHandle } from './blocks/TableBlock';
import { looksLikeMarkdown, markdownToDoc } from './markdownToDoc';
import { isEmptyDoc, noteAttachmentIds, textToDoc } from './noteDoc';
import { isBlankNote, newTextPayload, parseTextPayload, withDoc } from './textPayload';
import { MediaImportModeDialog } from './blocks/MediaImportModeDialog';
import { CanvasHistoryStack } from './canvasHistory';
import { readingOrder } from './readingOrder';
import { SpatialGridIndex } from './spatialIndex';
import { useModalFocusTrap } from '../../utils/focusTrap';
import {
  DISMISS_PRIORITY,
  isEditableTargetElement,
  registerDismissible,
} from '../../utils/shortcut';
import { useAppStore } from '../../store/appStore';
import { ViewerStatusItems } from '../ShellSlots';
import { deliverRecording, retryRecordings } from './recordingDelivery';
import { useAudioRecorder } from './useAudioRecorder';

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

/** Files added in one go: they stand side by side, end up selected and are undone together. */
interface ImportBatch {
  next: (w: number, h: number) => { wx: number; wy: number };
  ids: string[];
  /** Length of the undo history after the last file, to notice an edit in between. */
  depth: number | null;
}

/** A large file waiting for the user to choose between copying and linking it. */
interface LargeMedia {
  probe: NotesProbeFileResult;
  batch: ImportBatch;
  pos: { wx: number; wy: number };
}

/** Tools that act on the page, also when the pointer is over a block. */
const PAGE_TOOLS: ReadonlySet<CanvasToolMode> = new Set(['pan', 'insert_space', 'shape']);

function ownsMediaKeys(target: EventTarget | null): boolean {
  return target instanceof HTMLMediaElement || target instanceof HTMLSelectElement;
}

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
  const [pendingLargeMediaQueue, setPendingLargeMediaQueue] = useState<
    LargeMedia[]
  >([]);
  const pendingLargeMedia = pendingLargeMediaQueue[0] ?? null;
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

  const insertBlock = useCallback(
    (
      blockType: string,
      payload: unknown,
      opts?: {
        wx?: number;
        wy?: number;
        w?: number;
        h?: number;
        attachmentIds?: string[];
        fileId?: string | null;
        canonicalKey?: string | null;
        sourceUri?: string | null;
        edit?: boolean;
        ephemeral?: boolean;
        /** Pan to the block if it ends up out of view. Always done when no place is given. */
        reveal?: boolean;
        batch?: ImportBatch;
      },
    ) => {
      const batch = opts?.batch;
      const history = historyRef.current;
      const sameStep = batch && batch.depth === history.undoDepth && !history.canRedo;
      if (!opts?.ephemeral && !sameStep) pushHistory();
      if (batch) batch.depth = history.undoDepth;
      const w = opts?.w ?? 260;
      const h = opts?.h ?? 140;
      const fallbackPos =
        opts?.wx === undefined || opts?.wy === undefined
          ? resolveInsertPosition(w, h)
          : null;
      const wx = opts?.wx ?? fallbackPos!.wx;
      const wy = opts?.wy ?? fallbackPos!.wy;
      const maxZ = blocksRef.current.reduce((m, b) => Math.max(m, b.z_index), 0);
      const id = makeId('blk');
      const block: CanvasBlockDto = {
        id,
        page_id: pageId,
        block_type: blockType,
        x: Math.round(wx / SNAP_GRID) * SNAP_GRID,
        y: Math.round(wy / SNAP_GRID) * SNAP_GRID,
        w,
        h,
        z_index: maxZ + 1,
        payload_json: JSON.stringify(payload),
        attachment_ids: opts?.attachmentIds ?? [],
        file_id: opts?.fileId ?? null,
        canonical_key: opts?.canonicalKey ?? null,
        source_uri: opts?.sourceUri ?? null,
        anchor_json: null,
        source_missing: false,
        fallback_text: null,
        schema_version: 1,
        updated_at: Date.now(),
      };
      if (opts?.ephemeral && blockType === 'link') {
        ephemeralLinkBlockIdRef.current = id;
      }
      if (opts?.ephemeral && blockType === 'text') {
        ephemeralTextBlockIdRef.current = id;
      }
      // A pending page switch can flush in the same microtask, before React renders.
      commitBlocks((prev) => [...prev, block]);
      batch?.ids.push(id);
      setSelectedBlockIds(new Set(batch?.ids ?? [id]));
      setSelectedEdgeId(null);
      if (opts?.edit) setEditingBlockId(id);
      if ((fallbackPos || opts?.reveal) && (batch?.ids.length ?? 1) === 1) revealBlock(block);
      if (!opts?.ephemeral) scheduleSave();
      return id;
    },
    [commitBlocks, pageId, pushHistory, resolveInsertPosition, revealBlock, scheduleSave],
  );

  const updateBlockPayload = useCallback(
    (blockId: string, nextJsonRaw: string, coalesceKey?: string) => {
      const current = blocksRef.current.find((item) => item.id === blockId);
      if (!current) return;
      const nextJson = isBlockLocked(current.payload_json)
        ? withBlockLocked(nextJsonRaw, true)
        : nextJsonRaw;
      if (current.payload_json === nextJson) return;
      markUserGrowBlock(blockId);
      if (ephemeralTextBlockIdRef.current === blockId || ephemeralLinkBlockIdRef.current === blockId) {
        // Promote ephemeral text/link container on first real edit, recording
        // the pre-creation state so Undo removes it cleanly.
        if (editSnapshotBlockRef.current !== blockId) {
          historyRef.current.push({
            blocks: restoreEphemeralFrame(
              blocksRef.current.filter((item) => item.id !== blockId),
              blockId,
            ),
            edges: edgesRef.current,
          });
          if (addedTextBlockIdRef.current === blockId) {
            historyRef.current.push({ blocks: blocksRef.current, edges: edgesRef.current });
          }
          setHistoryVersion((v) => v + 1);
        }
        if (ephemeralTextBlockIdRef.current === blockId) {
          ephemeralTextBlockIdRef.current = null;
          if (ephemeralExpandedFrameRef.current?.blockId === blockId) {
            ephemeralExpandedFrameRef.current = null;
          }
        }
        if (ephemeralLinkBlockIdRef.current === blockId) ephemeralLinkBlockIdRef.current = null;
        editSnapshotBlockRef.current = blockId;
      } else if (editingBlockId === blockId) {
        // Record a single undo snapshot per active block edit session so Ctrl+Z
        // reverts typing/formatting instead of deleting the entire block.
        if (editSnapshotBlockRef.current !== blockId) {
          pushHistory();
          editSnapshotBlockRef.current = blockId;
        }
      } else if (coalesceKey) {
        const now = Date.now();
        const prev = coalesceSnapshotRef.current;
        if (
          !prev ||
          prev.blockId !== blockId ||
          prev.key !== coalesceKey ||
          now - prev.at > 800
        ) {
          pushHistory();
        }
        coalesceSnapshotRef.current = { blockId, key: coalesceKey, at: now };
      } else {
        coalesceSnapshotRef.current = null;
        pushHistory();
      }
      const nextAttachmentIds =
        current.block_type === 'text'
          ? noteAttachmentIds(nextJson)
          : current.attachment_ids;
      const now = Date.now();
      const apply = (list: CanvasBlockDto[]) =>
        list.map((item) =>
          item.id === blockId
            ? {
                ...item,
                payload_json: nextJson,
                attachment_ids: nextAttachmentIds,
                updated_at: now,
              }
            : item,
        );
      // A page switch waiting for a pasted picture can save before React renders.
      commitBlocks(apply);
      scheduleSave();
    },
    [commitBlocks, editingBlockId, markUserGrowBlock, pushHistory, restoreEphemeralFrame, scheduleSave],
  );

  const appendInlineImage = useCallback(
    (blockId: string, attachmentId: string) => {
      const block = blocksRef.current.find((item) => item.id === blockId);
      if (!block) return;
      const { doc } = parseTextPayload(block.payload_json);
      const image = { type: 'image', attrs: { attachmentId } };
      updateBlockPayload(blockId, withDoc(block.payload_json, { ...doc, content: [...doc.content, image] }));
    },
    [updateBlockPayload],
  );

  const ingestInlineImage = useCallback(
    async (
      bytes: Uint8Array,
      mime: string,
      _title: string,
    ): Promise<{ attachmentId: string } | null> => {
      try {
        const res = await notesClient.ingestAttachment(pageId, mime, bytes);
        return { attachmentId: res.attachment.id };
      } catch {
        setNoticeError(t('notes.save_failed'));
        return null;
      }
    },
    [pageId, t],
  );

  const handleAutoHeight = useCallback((blockId: string, neededH: number) => {
    const prev = blocksRef.current;
    const idx = prev.findIndex((b) => b.id === blockId);
    if (idx < 0) return;
    const cur = prev[idx]!;
    const rounded = Math.max(44, Math.ceil(neededH));
    if (Math.abs(rounded - cur.h) < 4) return;
    const grew = rounded > cur.h;
    const next = prev.slice();
    next[idx] = { ...cur, h: rounded };
    const isEmptyEphemInit =
      ephemeralTextBlockIdRef.current === blockId &&
      rounded <= 44 &&
      cur.block_type === 'text' &&
      isEmptyDoc(parseTextPayload(cur.payload_json).doc);
    if (grew && !isEmptyEphemInit && isUserGrowingBlock(blockId)) {
      const { movedYs, expandedFrameHeights } = pushBlocksDownOnGrowth(blockId, next);
      if (movedYs.size > 0 || expandedFrameHeights.size > 0) {
        const alreadySnapshotted =
          (dragRef.current?.kind === 'resize' &&
            dragRef.current.blockIds?.[0] === blockId &&
            Boolean(dragRef.current.snapshotTaken)) ||
          editSnapshotBlockRef.current === blockId ||
          coalescedGrowSnapshotBlockRef.current === blockId;
        if (!alreadySnapshotted && editingBlockIdRef.current === blockId) {
          historyRef.current.push({
            blocks:
              ephemeralTextBlockIdRef.current === blockId
                ? restoreEphemeralFrame(
                    prev.filter((item) => item.id !== blockId),
                    blockId,
                  )
                : prev,
            edges: edgesRef.current,
          });
          setHistoryVersion((v) => v + 1);
          editSnapshotBlockRef.current = blockId;
        }
        const now = Date.now();
        next[idx] = { ...next[idx]!, updated_at: now };
        for (let i = 0; i < next.length; i += 1) {
          const item = next[i]!;
          const movedY = movedYs.get(item.id);
          const expandedH = expandedFrameHeights.get(item.id);
          if (movedY !== undefined || expandedH !== undefined) {
            next[i] = {
              ...item,
              ...(movedY !== undefined ? { y: movedY } : {}),
              ...(expandedH !== undefined ? { h: expandedH } : {}),
              updated_at: now,
            };
          }
        }
        commitBlocks(next);
        scheduleSave();
        return;
      }
    }
    commitBlocks(next);
  }, [commitBlocks, isUserGrowingBlock, restoreEphemeralFrame, scheduleSave]);

  const handleAutoSize = useCallback(
    (blockId: string, w: number, h: number, anchorCenter = false) => {
      const prev = blocksRef.current;
      const idx = prev.findIndex((b) => b.id === blockId);
      if (idx < 0) return;
      const cur = prev[idx]!;
      const nextW = Math.min(1200, Math.max(80, Math.round(w)));
      const nextH = Math.min(1200, Math.max(80, Math.round(h)));
      if (nextW === cur.w && nextH === cur.h) return;
      const nextX = anchorCenter ? Math.round(cur.x + (cur.w - nextW) / 2) : cur.x;
      const nextY = anchorCenter ? Math.round(cur.y + (cur.h - nextH) / 2) : cur.y;
      const next = prev.slice();
      next[idx] = { ...cur, x: nextX, y: nextY, w: nextW, h: nextH, updated_at: Date.now() };
      commitBlocks(next);
    },
    [commitBlocks],
  );

  const handleNaturalImageSize = useCallback(
    (blockId: string, naturalW: number, naturalH: number) => {
      const prev = blocksRef.current;
      const idx = prev.findIndex((b) => b.id === blockId);
      if (idx < 0) return;
      const cur = prev[idx]!;
      const parsed = parseImagePayload(cur.payload_json);
      if (!parsed) return;
      const needsSnap = Boolean(parsed.autoSizePending);
      if (
        !needsSnap &&
        parsed.naturalWidth === naturalW &&
        parsed.naturalHeight === naturalH
      ) {
        return;
      }
      const nextPayload = {
        ...parsed,
        naturalWidth: naturalW,
        naturalHeight: naturalH,
        autoSizePending: false,
      };
      const box = needsSnap ? fitImageInitialBox(naturalW, naturalH) : { w: cur.w, h: cur.h };
      const next = prev.slice();
      next[idx] = {
        ...cur,
        w: box.w,
        h: box.h,
        payload_json: withBlockLocked(JSON.stringify(nextPayload), isBlockLocked(cur.payload_json)),
        ...(needsSnap ? { updated_at: Date.now() } : {}),
      };
      commitBlocks(next);
      if (needsSnap) scheduleSave();
    },
    [commitBlocks, scheduleSave],
  );

  // A page switch must include every pending read, even before the first block exists.
  const imports = useRef(new Set<Promise<boolean>>());
  const trackImport = useCallback((work: Promise<void>) => {
    const pending = work.then(() => true, () => {
      setNoticeError(t('notes.paste_failed'));
      return false;
    }).finally(() => {
      imports.current.delete(pending);
      notifyDirtyGuardChanged();
    });
    imports.current.add(pending);
    notifyDirtyGuardChanged();
  }, [t]);

  const flushAfterImports = useCallback(async () => {
    while (imports.current.size) {
      const results = await Promise.all(imports.current);
      if (results.includes(false)) return false;
    }
    if (!dirtyRef.current && !inFlight.current && saveTimerRef.current === null) {
      const saved = lastSavedRef.current.viewport;
      const now = viewportRef.current;
      if (saved.x === now.x && saved.y === now.y && saved.zoom === now.zoom) return true;
    }
    return flushSave();
  }, [flushSave]);

  const startBatch = useCallback((at: { wx: number; wy: number }, count: number): ImportBatch => {
    const flow = createFlow(at.wx, at.wy);
    return {
      ids: [],
      depth: null,
      next: (w, h) => {
        const { x, y } = flow(w, h);
        // One file goes exactly where it was dropped. Several look for room.
        const free = count > 1 ? findNonOverlappingPosition(x, y, w, h, blocksRef.current) : { x, y };
        return { wx: free.x, wy: free.y };
      },
    };
  }, []);

  const ingestRawMediaBlob = useCallback(
    async (
      bytes: Uint8Array,
      mime: string,
      title: string,
      batch: ImportBatch,
      dims?: { w?: number; h?: number; naturalWidth?: number; naturalHeight?: number },
    ) => {
      const kind = classifyMediaKind(mime, title);
      if (kind === 'file') return;
      try {
        let imageBox: { w: number; h: number } | null = null;
        let natW = dims?.naturalWidth;
        let natH = dims?.naturalHeight;
        if (kind === 'image') {
          if (dims?.w && dims?.h) {
            imageBox = { w: dims.w, h: dims.h };
          } else {
            const probed = await probeImageDimensions(bytes, mime);
            if (probed) {
              natW = probed.w;
              natH = probed.h;
              imageBox = fitImageInitialBox(probed.w, probed.h);
            } else {
              imageBox = { w: 360, h: 240 };
            }
          }
        }
        const res = await notesClient.ingestAttachment(pageId, mime, bytes);
        if (kind === 'image') {
          insertBlock(
            'image',
            {
              attachmentId: res.attachment.id,
              mime: res.attachment.mime,
              caption: '',
              rotation: 0,
              ...(natW && natH ? { naturalWidth: natW, naturalHeight: natH } : { autoSizePending: true }),
            },
            {
              ...batch.next(imageBox?.w ?? 360, imageBox?.h ?? 240),
              w: imageBox?.w ?? 360,
              h: imageBox?.h ?? 240,
              attachmentIds: [res.attachment.id],
              reveal: true,
              batch,
            },
          );
        } else if (kind === 'audio') {
          insertBlock(
            'audio',
            {
              attachmentId: res.attachment.id,
              title,
              mime: res.attachment.mime,
              storageMode: res.attachment.storage_mode,
              sizeBytes: res.attachment.size_bytes,
              timestamps: [],
            },
            { ...batch.next(300, 170), w: 300, h: 170, attachmentIds: [res.attachment.id], reveal: true, batch },
          );
        } else if (kind === 'video') {
          insertBlock(
            'video',
            {
              attachmentId: res.attachment.id,
              title,
              mime: res.attachment.mime,
              storageMode: res.attachment.storage_mode,
              sizeBytes: res.attachment.size_bytes,
              timestamps: [],
            },
            { ...batch.next(340, 260), w: 340, h: 260, attachmentIds: [res.attachment.id], reveal: true, batch },
          );
        }
      } catch {
        setNoticeError(t('notes.save_failed'));
      }
    },
    [insertBlock, pageId, t],
  );

  const ingestFileUriWithMode = useCallback(
    async (
      probe: NotesProbeFileResult,
      mode: 'managed' | 'linked',
      batch: ImportBatch,
      pos?: { wx: number; wy: number },
    ) => {
      const kind = classifyMediaKind(probe.mime, probe.title);
      try {
        const res = await notesClient.ingestFileUri({
          pageId,
          uri: probe.uri,
          mode,
          mime: probe.mime,
        });
        if (kind === 'file') return;
        const { type, payload, w, h, attachmentIds } = fileBlockContent(probe, res.attachment);
        const slot = type === 'image' ? PICTURE_SLOT : { w, h };
        insertBlock(type, payload, {
          ...(pos ?? batch.next(slot.w, slot.h)), w, h, attachmentIds, sourceUri: probe.uri, reveal: true, batch,
        });
      } catch {
        setNoticeError(t('notes.save_failed'));
      }
    },
    [insertBlock, pageId, t],
  );

  // Cards from an archive name no file, so there is no old address to replace: only this card
  // changes. Whether the content is what was quoted is said when jumping, as for any source.
  const linkCardToFile = useCallback(async (blockId: string) => {
    const uri = await systemClient.pickFileUri();
    if (!uri) return;
    try {
      const probe = await notesClient.probeFileUri(uri);
      const target = blocksRef.current.find((b) => b.id === blockId);
      if (!target) return;
      let next: Partial<CanvasBlockDto> = { source_uri: probe.uri, source_missing: false };
      if (target.block_type === 'audio' || target.block_type === 'video') {
        if (classifyMediaKind(probe.mime, probe.title) !== target.block_type) {
          throw new Error('not_the_same_kind');
        }
        const { attachment } = await notesClient.ingestFileUri({
          pageId, uri: probe.uri, mode: 'linked', mime: probe.mime,
        });
        next = {
          ...next,
          attachment_ids: [attachment.id],
          payload_json: patchJson(target.payload_json, {
            attachmentId: attachment.id, mime: attachment.mime,
            storageMode: attachment.storage_mode, sizeBytes: probe.size_bytes,
          }),
        };
      } else if (target.block_type === 'file') {
        next = {
          ...next,
          payload_json: patchJson(target.payload_json, {
            sizeBytes: probe.size_bytes,
          }),
        };
      }
      pushHistory();
      const now = Date.now();
      commitBlocks((list) =>
        list.map((b) => (b.id === blockId ? { ...b, ...next, updated_at: now } : b)),
      );
      if (target.block_type === 'audio' || target.block_type === 'video' || target.block_type === 'image') {
        bumpMediaRev([blockId]);
      }
      scheduleSave();
      setNoticeError(null);
      setNoticeInfo(t('notes.relink_done', { count: 1, name: probe.title }));
    } catch {
      setNoticeError(t('notes.relink_failed'));
    }
  }, [bumpMediaRev, commitBlocks, pageId, pushHistory, scheduleSave, t]);

  const importFileUrisAtRef = useRef<(uris: string[], wx: number, wy: number) => Promise<void>>(async () => {});
  const handleImportPickedFiles = useCallback(async (dropPos?: { wx: number; wy: number }) => {
    const uris = await systemClient.pickFileUris();
    if (uris.length === 0) return;
    setNoticeError(null);
    const at = dropPos ?? resolveInsertPosition(320, 200);
    await importFileUrisAtRef.current(uris, at.wx, at.wy);
  }, [resolveInsertPosition]);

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

  // Reset state strictly when switching to a DIFFERENT page id (never on title rename or external merge).
  useEffect(() => {
    const snap = latestSnapshotRef.current;
    historyRef.current.clear();
    ephemeralTextBlockIdRef.current = null;
    ephemeralExpandedFrameRef.current = null;
    ephemeralLinkBlockIdRef.current = null;
    userGrowBlockIdsRef.current.clear();
    coalescedGrowSnapshotBlockRef.current = null;
    activeAnchorRef.current = null;
    const pending = pendingCanvasSaves.get(viewId);
    const restored = pending?.pageId === pageId ? pending : undefined;
    if (restored) pendingCanvasSaves.delete(viewId);
    const initBlocks = restored?.blocks ?? snap.blocks;
    const initEdges = restored?.edges ?? snap.edges;
    const initViewport = restored?.viewport ?? snap.viewport;
    commitBlocks(initBlocks);
    commitEdges(initEdges);
    commitViewport(initViewport);
    setSelectedBlockIds(new Set());
    setSelectedEdgeId(null);
    setEditingBlockId(null);
    const restoredDirty = Boolean(restored?.contentPending);
    setSaveState(restoredDirty ? 'error' : 'saved');
    dirtyRef.current = restoredDirty;
    lastSavedRef.current = restored?.baseline() ?? {
      blocks: new Map(snap.blocks.map((b) => [b.id, b])),
      edges: new Map(snap.edges.map((e) => [e.id, e])),
      viewport: snap.viewport,
    };
    setHistoryVersion((v) => v + 1);
    // Try again now: a conflict is only explained, and can only be settled, after a save.
    if (restoredDirty) scheduleSave();
    return () => {
      const savedVp = lastSavedRef.current.viewport;
      const curVp = viewportRef.current;
      const vpDirty =
        savedVp.x !== curVp.x || savedVp.y !== curVp.y || savedVp.zoom !== curVp.zoom;
      if (dirtyRef.current || vpDirty || saveTimerRef.current !== null || inFlight.current) {
        const contentPending = dirtyRef.current;
        const settled = flushSave();
        const copy = {
          pageId, settled, contentPending, baseline: () => lastSavedRef.current,
          blocks: blocksRef.current, edges: edgesRef.current, viewport: viewportRef.current,
        };
        pendingCanvasSaves.set(viewId, copy);
        // Reopening this tab must await its position, but panning alone needs no close prompt.
        if (!contentPending) {
          void settled.finally(() => {
            if (pendingCanvasSaves.get(viewId) === copy) pendingCanvasSaves.delete(viewId);
          });
          return;
        }
        let unregister = () => {};
        const release = () => {
          if (pendingCanvasSaves.get(viewId) === copy) pendingCanvasSaves.delete(viewId);
          unregister();
        };
        const guardCopy = () => {
          pendingCanvasSaves.set(viewId, copy);
          unregister = registerDirtyGuard({
            viewId, isDirty: () => true, getTitle: () => pageTitleRef.current,
            save: async () => {
              if (!(await flushSave())) return false;
              release();
              return true;
            },
            discard: () => {
              release();
              return guardCopy;
            },
          });
        };
        guardCopy();
        void settled.then((ok) => { if (ok) release(); });
      } else if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [commitBlocks, commitEdges, commitViewport, pageId, flushSave, scheduleSave, viewId]);

  // Expose flushSave to parent workspace so page switches never lose pending debounced edits.
  useEffect(() => {
    if (!flushRef) return;
    flushRef.current = flushAfterImports;
    return () => {
      if (flushRef.current === flushAfterImports) flushRef.current = null;
    };
  }, [flushRef, flushAfterImports]);

  // Merge external inserts (Editor excerpt / Snapshot Studio) into the active page without
  // wiping viewport pan/zoom or clearing the local Undo/Redo stack.
  useEffect(() => {
    if (!externalMergeRef) return;
    const merge = (incoming: NotePageSnapshot) => {
      if (incoming.page.id !== pageId) return;
      const baseline = lastSavedRef.current;
      const prevBlocks = blocksRef.current;
      const prevEdges = edgesRef.current;
      const localBlockById = new Map(prevBlocks.map((b) => [b.id, b]));
      const localEdgeById = new Map(prevEdges.map((e) => [e.id, e]));

      if (dirtyRef.current) {
        // Never drop newly arriving external excerpts/screenshots while local edits are unsaved.
        const addedBlocks = incoming.blocks.filter(
          (inc) => !baseline.blocks.has(inc.id) && !localBlockById.has(inc.id),
        );
        const addedEdges = incoming.edges.filter(
          (inc) => !baseline.edges.has(inc.id) && !localEdgeById.has(inc.id),
        );
        if (addedBlocks.length === 0 && addedEdges.length === 0) return;
        const nextBlocks = [...prevBlocks, ...addedBlocks];
        const nextEdges = [...prevEdges, ...addedEdges];
        const nextBaselineBlocks = new Map(baseline.blocks);
        const nextBaselineEdges = new Map(baseline.edges);
        for (const b of addedBlocks) nextBaselineBlocks.set(b.id, { ...b });
        for (const e of addedEdges) nextBaselineEdges.set(e.id, { ...e });
        const addedOnlyAfter = {
          blocks: [...baseline.blocks.values(), ...addedBlocks],
          edges: [...baseline.edges.values(), ...addedEdges],
        };
        historyRef.current.rebase(baseline, addedOnlyAfter);
        lastSavedRef.current = {
          blocks: nextBaselineBlocks,
          edges: nextBaselineEdges,
          viewport: { ...baseline.viewport },
        };
        commitBlocks(nextBlocks);
        commitEdges(nextEdges);
        return;
      }

      historyRef.current.rebase(baseline, incoming);
      const incomingBlockIds = new Set(incoming.blocks.map((b) => b.id));
      const incomingEdgeIds = new Set(incoming.edges.map((e) => e.id));
      const changedMediaIds: string[] = [];

      const nextBlocks: CanvasBlockDto[] = [];
      for (const inc of incoming.blocks) {
        const local = localBlockById.get(inc.id);
        if (!local || inc.updated_at >= local.updated_at) {
          nextBlocks.push(inc);
          if (
            local &&
            (inc.block_type === 'image' || inc.block_type === 'audio' || inc.block_type === 'video') &&
            (inc.source_uri !== local.source_uri || inc.updated_at > local.updated_at)
          ) {
            changedMediaIds.push(inc.id);
          }
        } else {
          nextBlocks.push(local);
        }
      }
      // Keep any newly added local block not yet reflected in incoming snapshot.
      for (const local of prevBlocks) {
        if (!incomingBlockIds.has(local.id) && !baseline.blocks.has(local.id)) {
          nextBlocks.push(local);
        }
      }

      const nextEdges: CanvasEdgeDto[] = [];
      for (const inc of incoming.edges) {
        const local = localEdgeById.get(inc.id);
        if (!local || inc.updated_at >= local.updated_at) nextEdges.push(inc);
        else nextEdges.push(local);
      }
      for (const local of prevEdges) {
        if (!incomingEdgeIds.has(local.id) && !baseline.edges.has(local.id)) {
          nextEdges.push(local);
        }
      }

      // Sync refs AND baseline together so an immediate save cannot diff stale refs against new baseline.
      lastSavedRef.current = {
        blocks: new Map(incoming.blocks.map((b) => [b.id, { ...b }])),
        edges: new Map(incoming.edges.map((e) => [e.id, { ...e }])),
        viewport: { ...baseline.viewport },
      };
      userGrowBlockIdsRef.current.clear();
      coalescedGrowSnapshotBlockRef.current = null;
      ephemeralExpandedFrameRef.current = null;
      commitBlocks(nextBlocks);
      commitEdges(nextEdges);
      if (changedMediaIds.length > 0) bumpMediaRev(changedMediaIds);
    };
    externalMergeRef.current = merge;
    return () => {
      if (externalMergeRef.current === merge) externalMergeRef.current = null;
    };
  }, [bumpMediaRev, commitBlocks, commitEdges, externalMergeRef, pageId]);

  useEffect(() => {
    return registerDirtyGuard({
      viewId,
      isDirty: () => dirtyRef.current || imports.current.size > 0 || recorderRef.current.recording,
      getTitle: () => pageTitleRef.current,
      save: async () => {
        if (recorderRef.current.recording && !(await recorderRef.current.finish())) return false;
        return flushAfterImports();
      },
      discard: async () => {
        if (recorderRef.current.recording) recorderRef.current.discard();
        if (saveTimerRef.current !== null) {
          window.clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        dirtyRef.current = false;
        notifyDirtyGuardChanged();
        return () => {
          if (!dirtyRef.current) scheduleSave();
        };
      },
    });
  }, [flushAfterImports, scheduleSave, viewId]);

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

  const blockMap = useMemo(() => new Map(blocks.map((b) => [b.id, b])), [blocks]);
  // Precompute conservative world-space bounds only when blocks or edges change (never on pan/zoom).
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
  const connectedBlockIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ed of edges) {
      ids.add(ed.from_block_id);
      ids.add(ed.to_block_id);
    }
    return ids;
  }, [edges]);
  const normalizedSearchQuery = searchQuery.trim().toLowerCase();
  const searchMatches = useMemo(() => {
    if (!normalizedSearchQuery) {
      return [] as Array<
        { kind: 'block'; id: string; block: CanvasBlockDto } |
        { kind: 'edge'; id: string; edge: CanvasEdgeDto }
      >;
    }
    const matches = new Set(
      blocks.filter((b) => extractBlockSearchText(b).includes(normalizedSearchQuery)),
    );
    // Order the whole page: a match keeps its place even when its frame does not match.
    const blockHits = matches.size
      ? readingOrder(blocks)
          .filter((b) => matches.has(b))
          .map((block) => ({ kind: 'block' as const, id: block.id, block }))
      : [];
    const edgeHits = edges
      .filter(
        (ed) =>
          (ed.label ?? '').toLowerCase().includes(normalizedSearchQuery) &&
          blockMap.has(ed.from_block_id) &&
          blockMap.has(ed.to_block_id),
      )
      .map((edge) => ({ kind: 'edge' as const, id: edge.id, edge }));
    return [...blockHits, ...edgeHits];
  }, [blockMap, blocks, edges, normalizedSearchQuery]);
  const searchMatchIdSet = useMemo(() => {
    const ids = new Set<string>();
    for (const m of searchMatches) {
      if (m.kind === 'block') ids.add(m.id);
    }
    return ids.size ? ids : null;
  }, [searchMatches]);
  const searchMatchEdgeIdSet = useMemo(() => {
    const ids = new Set<string>();
    for (const m of searchMatches) {
      if (m.kind === 'edge') ids.add(m.id);
    }
    return ids.size ? ids : null;
  }, [searchMatches]);
  const activeSearchMatch =
    searchMatches.length > 0 ? searchMatches[searchIndex % searchMatches.length] ?? null : null;
  const activeSearchBlockId = activeSearchMatch?.kind === 'block' ? activeSearchMatch.id : null;
  const activeSearchEdgeId = activeSearchMatch?.kind === 'edge' ? activeSearchMatch.id : null;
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

  const pendingTextCenter = useRef<string | null>(null);
  const focusSearchBlock = useCallback((target: CanvasBlockDto) => {
    // The page can mount with a search target before ResizeObserver reports its size.
    const w = stageRef.current?.clientWidth || stageSize.w;
    const h = stageRef.current?.clientHeight || stageSize.h;
    pendingTextCenter.current = target.block_type === 'text' ? target.id : null;
    setSelectedBlockIds(new Set([target.id]));
    setSelectedEdgeId(null);
    commitViewport((vp) => ({
      ...vp,
      x: w / 2 - (target.x + target.w / 2) * vp.zoom,
      y: h / 2 - (target.y + target.h / 2) * vp.zoom,
    }));
    scheduleViewportSave();
  }, [commitViewport, scheduleViewportSave, stageSize.h, stageSize.w]);

  const revealTableCell = (cell: HTMLElement) => {
    const rect = cell.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const toolbar = cell
      .closest('[data-testid="canvas-block-table"]')
      ?.querySelector('[data-canvas-table-toolbar]')
      ?.getBoundingClientRect();
    panBy(shiftIntoView(rect, toolbar?.height ? toolbar : undefined));
  };

  // A text block can be shorter or taller than its stored box. Measure it once,
  // after the jump has brought even a previously culled block into the DOM.
  useLayoutEffect(() => {
    const id = pendingTextCenter.current;
    if (!id) return;
    pendingTextCenter.current = null;
    const stage = stageRef.current;
    const world = worldRef.current;
    if (!stage || !world) return;
    const el = Array.from(world.children).find((node) => node.getAttribute('data-block-id') === id);
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const area = stage.getBoundingClientRect();
    const dy = area.top + area.height / 2 - rect.top - rect.height / 2;
    if (rect.height && Math.abs(dy) >= 1) commitViewport((vp) => ({ ...vp, y: vp.y + dy }));
  }, [selectedBlockIds]);

  // Apply after page initialization, which restores its previously saved viewport.
  const lastFocusSeqRef = useRef<number | null>(null);
  useEffect(() => {
    if (!focusBlockRequest || focusBlockRequest.pageId !== pageId) return;
    if (lastFocusSeqRef.current === focusBlockRequest.seq) return;
    const target = blockMap.get(focusBlockRequest.blockId);
    if (!target) return;
    lastFocusSeqRef.current = focusBlockRequest.seq;
    focusSearchBlock(target);
  }, [blockMap, focusBlockRequest, focusSearchBlock, pageId]);

  const focusSearchMatch = useCallback(
    (targetIdx: number) => {
      if (searchMatches.length === 0) return;
      const wrapped = ((targetIdx % searchMatches.length) + searchMatches.length) % searchMatches.length;
      const target = searchMatches[wrapped];
      if (!target) return;
      setSearchIndex(wrapped);
      if (target.kind === 'block') {
        focusSearchBlock(target.block);
        return;
      }
      const from = blockMap.get(target.edge.from_block_id);
      const to = blockMap.get(target.edge.to_block_id);
      if (!from || !to) return;
      const style = parseEdgeStyle(target.edge.style_json);
      const { midX, midY } = buildEdgePath(
        portPoint(from, target.edge.from_port),
        portPoint(to, target.edge.to_port),
        style.curve ?? 'bezier',
        target.edge.from_port,
        target.edge.to_port,
      );
      setEditingBlockId(null);
      setSelectedBlockIds(new Set());
      setSelectedEdgeId(target.edge.id);
      commitViewport((vp) => ({
        ...vp,
        x: stageSize.w / 2 - midX * vp.zoom,
        y: stageSize.h / 2 - midY * vp.zoom,
      }));
      scheduleViewportSave();
    },
    [blockMap, commitViewport, focusSearchBlock, scheduleViewportSave, searchMatches, stageSize.h, stageSize.w],
  );

  useEffect(() => {
    if (!searchOpen) return;
    searchInputRef.current?.focus({ preventScroll: true });
    searchInputRef.current?.select();
  }, [searchOpen]);

  useEffect(() => {
    if (!searchOpen || !normalizedSearchQuery) return;
    if (searchMatches.length === 0) {
      setSearchIndex(0);
      return;
    }
    focusSearchMatch(0);
    // Focus match 0 only when the query changes; manual next/prev controls searchIndex.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchOpen, normalizedSearchQuery]);

  // Layer 1: viewport-sized <canvas> dot grid, marquee box, and snap guides.
  useEffect(() => {
    const canvas = bgCanvasRef.current;
    if (!canvas) return;
    paintCanvasBackground(canvas, { stageSize, viewport, paperStyle, spaceGuide, guides, marquee });
    // The colors are read from the page, so a new theme has to draw it again.
  }, [guides, marquee, paperStyle, spaceGuide, theme, stageSize.h, stageSize.w, viewport.x, viewport.y, viewport.zoom]);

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

  const canvasSnapshotsEqual = useCallback(
    (
      a: { blocks: CanvasBlockDto[]; edges: CanvasEdgeDto[] },
      b: { blocks: CanvasBlockDto[]; edges: CanvasEdgeDto[] },
    ): boolean => {
      if (a.blocks.length !== b.blocks.length || a.edges.length !== b.edges.length) {
        return false;
      }
      for (let i = 0; i < a.blocks.length; i += 1) {
        const ba = a.blocks[i]!;
        const bb = b.blocks[i]!;
        if (blockEqual(ba, bb)) continue;
        if (
          ba.block_type === 'text' &&
          bb.block_type === 'text' &&
          blockEqual({ ...ba, payload_json: bb.payload_json }, bb) &&
          JSON.stringify(parseTextPayload(ba.payload_json)) ===
            JSON.stringify(parseTextPayload(bb.payload_json))
        ) {
          continue;
        }
        return false;
      }
      return a.edges.every((ed, i) => edgeEqual(ed, b.edges[i]!));
    },
    [],
  );

  const runCanvasUndo = useCallback(() => {
    const ephemId = ephemeralTextBlockIdRef.current;
    const ephemLinkId = ephemeralLinkBlockIdRef.current;
    let effectiveBlocks = blocksRef.current;
    let discardedEphem = false;
    if (ephemId) {
      const ephemBlock = effectiveBlocks.find((b) => b.id === ephemId);
      if (ephemBlock && ephemBlock.block_type === 'text') {
        if (isBlankNote(ephemBlock.payload_json)) {
          effectiveBlocks = restoreEphemeralFrame(
            effectiveBlocks.filter((b) => b.id !== ephemId),
            ephemId,
          );
          ephemeralTextBlockIdRef.current = null;
          if (ephemeralExpandedFrameRef.current?.blockId === ephemId) {
            ephemeralExpandedFrameRef.current = null;
          }
          discardedEphem = true;
        }
      }
    }
    if (ephemLinkId) {
      const ephemLink = effectiveBlocks.find((b) => b.id === ephemLinkId);
      if (ephemLink && ephemLink.block_type === 'link') {
        const lp = parseLinkPayload(ephemLink.payload_json);
        if (!lp.url.trim() && !lp.title?.trim() && !lp.note?.trim()) {
          effectiveBlocks = effectiveBlocks.filter((b) => b.id !== ephemLinkId);
          ephemeralLinkBlockIdRef.current = null;
          discardedEphem = true;
        }
      }
    }
    const current = { blocks: effectiveBlocks, edges: edgesRef.current };
    const prev = historyRef.current.undoDifferent(
      current,
      (a, b) => canvasSnapshotsEqual(a, b),
    );
    if (!prev) {
      if (discardedEphem) {
        setEditingBlockId(null);
        commitBlocks(effectiveBlocks);
        setSelectedBlockIds(new Set());
        setSelectedEdgeId(null);
      }
      return;
    }
    userGrowBlockIdsRef.current.clear();
    coalescedGrowSnapshotBlockRef.current = null;
    ephemeralExpandedFrameRef.current = null;
    setEditingBlockId(null);
    commitBlocks(prev.blocks);
    commitEdges(prev.edges);
    setSelectedBlockIds(new Set());
    setSelectedEdgeId(null);
    setHistoryVersion((v) => v + 1);
    scheduleSave();
  }, [canvasSnapshotsEqual, commitBlocks, commitEdges, restoreEphemeralFrame, scheduleSave]);

  const runCanvasRedo = useCallback(() => {
    const current = { blocks: blocksRef.current, edges: edgesRef.current };
    const next = historyRef.current.redoDifferent(
      current,
      (a, b) => canvasSnapshotsEqual(a, b),
    );
    if (!next) return;
    userGrowBlockIdsRef.current.clear();
    coalescedGrowSnapshotBlockRef.current = null;
    ephemeralExpandedFrameRef.current = null;
    setEditingBlockId(null);
    commitBlocks(next.blocks);
    commitEdges(next.edges);
    setSelectedBlockIds(new Set());
    setSelectedEdgeId(null);
    setHistoryVersion((v) => v + 1);
    scheduleSave();
  }, [canvasSnapshotsEqual, commitBlocks, commitEdges, scheduleSave]);

  const handleUndo = useCallback(() => {
    if (editingBlockId && (activeTextEditorRef.current ?? activeTableUndoRef.current)?.undo()) {
      return;
    }
    runCanvasUndo();
  }, [editingBlockId, runCanvasUndo]);

  const handleRedo = useCallback(() => {
    if (editingBlockId && (activeTextEditorRef.current ?? activeTableUndoRef.current)?.redo()) {
      return;
    }
    runCanvasRedo();
  }, [editingBlockId, runCanvasRedo]);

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

  /** Removes the given blocks and their connectors. Locked blocks stay, and stay selected. */
  const deleteBlocks = useCallback(
    (ids: ReadonlySet<string>) => {
      const unlockedIds = new Set(
        blocksRef.current
          .filter((b) => ids.has(b.id) && !isBlockLocked(b.payload_json))
          .map((b) => b.id),
      );
      if (unlockedIds.size === 0) return;
      pushHistory();
      commitBlocks((prev) => prev.filter((b) => !unlockedIds.has(b.id)));
      commitEdges((prev) =>
        prev.filter((e) => !unlockedIds.has(e.from_block_id) && !unlockedIds.has(e.to_block_id)),
      );
      setSelectedBlockIds((prev) => {
        const next = new Set(prev);
        for (const id of unlockedIds) next.delete(id);
        return next;
      });
      if (editingBlockId && unlockedIds.has(editingBlockId)) setEditingBlockId(null);
      scheduleSave();
    },
    [commitBlocks, commitEdges, editingBlockId, pushHistory, scheduleSave],
  );

  const deleteSelection = useCallback(() => {
    if (selectedEdgeId) {
      pushHistory();
      commitEdges((prev) => prev.filter((e) => e.id !== selectedEdgeId));
      setSelectedEdgeId(null);
      scheduleSave();
      return;
    }
    deleteBlocks(selectedBlockIds);
  }, [commitEdges, deleteBlocks, pushHistory, scheduleSave, selectedBlockIds, selectedEdgeId]);

  const zoomAt = useCallback(
    (target: number | ((current: number) => number), anchorSx?: number, anchorSy?: number) => {
      const vp = viewportRef.current;
      const nextZoom = clampZoom(typeof target === 'number' ? target : target(vp.zoom));
      if (Math.abs(nextZoom - vp.zoom) < 1e-6) return;
      const sx = anchorSx ?? stageSize.w / 2;
      const sy = anchorSy ?? stageSize.h / 2;
      const wx = (sx - vp.x) / vp.zoom;
      const wy = (sy - vp.y) / vp.zoom;
      commitViewport({ x: sx - wx * nextZoom, y: sy - wy * nextZoom, zoom: nextZoom });
      scheduleViewportSave();
    },
    [commitViewport, scheduleViewportSave, stageSize.h, stageSize.w],
  );

  /** Shows all the given blocks, centred and as large as fits. */
  const fitBlocks = useCallback(
    (targets: readonly CanvasBlockDto[]) => {
      const bounds = boundsOf(targets);
      if (!bounds) return;
      const bw = Math.max(100, bounds.w + 120);
      const bh = Math.max(100, bounds.h + 120);
      const zoom = clampZoom(Math.min(stageSize.w / bw, stageSize.h / bh, 1.5));
      commitViewport({
        x: (stageSize.w - bounds.w * zoom) / 2 - bounds.x * zoom,
        y: (stageSize.h - bounds.h * zoom) / 2 - bounds.y * zoom,
        zoom,
      });
      scheduleViewportSave();
    },
    [commitViewport, scheduleViewportSave, stageSize.h, stageSize.w],
  );

  const fitView = useCallback(() => {
    if (blocksRef.current.length > 0) {
      fitBlocks(blocksRef.current);
      return;
    }
    commitViewport({ x: 0, y: 0, zoom: 1 });
    scheduleViewportSave();
  }, [commitViewport, fitBlocks, scheduleViewportSave]);

  const zoomToSelection = useCallback(() => {
    if (selectedBlockIds.size > 0) {
      fitBlocks(blocksRef.current.filter((b) => selectedBlockIds.has(b.id)));
      return;
    }
    if (selectedEdge) {
      const from = blockMap.get(selectedEdge.from_block_id);
      const to = blockMap.get(selectedEdge.to_block_id);
      if (from && to) fitBlocks([from, to]);
    }
  }, [blockMap, fitBlocks, selectedBlockIds, selectedEdge]);

  /** The unlocked blocks among `ids`, with the unlocked contents of the frames among them. */
  const movableIds = useCallback((ids: ReadonlySet<string>): Set<string> => {
    const unlocked = blocksRef.current.filter((b) => !isBlockLocked(b.payload_json));
    return withFrameContents(
      new Set(unlocked.filter((b) => ids.has(b.id)).map((b) => b.id)),
      unlocked,
    );
  }, []);

  const alignSelectedBlocks = useCallback(
    (mode: 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom' | 'dist_h' | 'dist_v') => {
      if (selectedBlockIds.size < 2) return;
      const sel = blocksRef.current.filter(
        (b) => selectedBlockIds.has(b.id) && !isBlockLocked(b.payload_json),
      );
      if (sel.length < 2) return;
      const now = Date.now();
      const nextPos = new Map<string, { x: number; y: number }>();

      if (mode === 'left') {
        const minX = Math.min(...sel.map((b) => b.x));
        for (const b of sel) nextPos.set(b.id, { x: minX, y: b.y });
      } else if (mode === 'center') {
        const avgCx = sel.reduce((sum, b) => sum + b.x + b.w / 2, 0) / sel.length;
        for (const b of sel) nextPos.set(b.id, { x: Math.round(avgCx - b.w / 2), y: b.y });
      } else if (mode === 'right') {
        const maxRight = Math.max(...sel.map((b) => b.x + b.w));
        for (const b of sel) nextPos.set(b.id, { x: maxRight - b.w, y: b.y });
      } else if (mode === 'top') {
        const minY = Math.min(...sel.map((b) => b.y));
        for (const b of sel) nextPos.set(b.id, { x: b.x, y: minY });
      } else if (mode === 'middle') {
        const avgCy = sel.reduce((sum, b) => sum + b.y + b.h / 2, 0) / sel.length;
        for (const b of sel) nextPos.set(b.id, { x: b.x, y: Math.round(avgCy - b.h / 2) });
      } else if (mode === 'bottom') {
        const maxBottom = Math.max(...sel.map((b) => b.y + b.h));
        for (const b of sel) nextPos.set(b.id, { x: b.x, y: maxBottom - b.h });
      } else if (mode === 'dist_h' && sel.length >= 3) {
        const sorted = [...sel].sort((a, b) => a.x - b.x);
        const first = sorted[0]!;
        const last = sorted[sorted.length - 1]!;
        const span = last.x + last.w - first.x;
        const totalW = sorted.reduce((s, b) => s + b.w, 0);
        const gap = (span - totalW) / (sorted.length - 1);
        let cursor = first.x;
        for (const b of sorted) {
          nextPos.set(b.id, { x: Math.round(cursor), y: b.y });
          cursor += b.w + gap;
        }
      } else if (mode === 'dist_v' && sel.length >= 3) {
        const sorted = [...sel].sort((a, b) => a.y - b.y);
        const first = sorted[0]!;
        const last = sorted[sorted.length - 1]!;
        const span = last.y + last.h - first.y;
        const totalH = sorted.reduce((s, b) => s + b.h, 0);
        const gap = (span - totalH) / (sorted.length - 1);
        let cursor = first.y;
        for (const b of sorted) {
          nextPos.set(b.id, { x: b.x, y: Math.round(cursor) });
          cursor += b.h + gap;
        }
      }

      if (nextPos.size === 0) return;
      // What lies in an aligned frame follows it, unless it was aligned itself.
      for (const frame of sel) {
        const to = nextPos.get(frame.id);
        if (!to) continue;
        for (const id of movableIds(new Set([frame.id]))) {
          const inner = blocksRef.current.find((b) => b.id === id);
          if (!inner || nextPos.has(id) || selectedBlockIds.has(id)) continue;
          nextPos.set(id, { x: inner.x + to.x - frame.x, y: inner.y + to.y - frame.y });
        }
      }
      pushHistory();
      commitBlocks((prev) =>
        prev.map((b) => {
          const p = nextPos.get(b.id);
          return p ? { ...b, x: p.x, y: p.y, updated_at: now } : b;
        }),
      );
      scheduleSave();
    },
    [commitBlocks, movableIds, pushHistory, scheduleSave, selectedBlockIds],
  );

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

  const pasteStyle = (ids: ReadonlySet<string>) => {
    const next = new Map<string, string>();
    for (const b of blocksRef.current) {
      if (!ids.has(b.id) || isBlockLocked(b.payload_json)) continue;
      const payload = applyCopiedStyle(b);
      if (payload && payload !== b.payload_json) next.set(b.id, payload);
    }
    if (next.size === 0) return;
    pushHistory();
    const now = Date.now();
    commitBlocks((prev) =>
      prev.map((b) =>
        next.has(b.id) ? { ...b, payload_json: next.get(b.id)!, updated_at: now } : b,
      ),
    );
    scheduleSave();
  };

  /** Runs the browser's own copy or cut, which lands in `handleCopy`. */
  const copyFromMenu = (command: 'copy' | 'cut') => {
    rootRef.current?.focus({ preventScroll: true });
    if (!document.execCommand(command)) setNoticeError(t('notes.copy_failed'));
  };

  /** Pastes text as a link card, a table or a note. `html` tells copied cells from other text. */
  const pasteText = (raw: string, html: string, position?: { wx: number; wy: number }, replaceSpot = false) => {
    const text = raw.replace(/\r\n?/g, '\n');
    const trimmed = text.trim();
    if (!trimmed) return;
    const link = /^https?:\/\/\S+$/i.test(trimmed) && isSafeExternalHttpUrl(trimmed);
    const rows = link ? null : copiedTable(html, text);
    if (text.length > MAX_CANVAS_PAYLOAD_BYTES) {
      setNoticeError(t('notes.text_too_large'));
      return;
    }
    const rich = !link && !rows ? htmlToDoc(html) : null;
    const doc = rich ?? (looksLikeMarkdown(text) ? markdownToDoc(text) : textToDoc(text));
    const payload = link ? { url: trimmed, title: '', note: '' } : rows ? { rows } : newTextPayload(doc);
    if (!fitsCanvasPayload(JSON.stringify(payload))) {
      setNoticeError(t('notes.text_too_large'));
      return;
    }
    setNoticeError(null);
    const w = link
      ? 280
      : rows
        ? Math.max(240, Math.min(960, rows[0]!.length * 120))
        : rich || text.length > 60 || text.includes('\n')
          ? 460
          : 320;
    const h = link
      ? 120
      : rows
        ? rows.length * 34
        : Math.max(48, Math.min(360, Math.min(16, doc.content.length) * 22 + 24));
    const spot = replaceSpot ? discardEphemeralBlockIfEmpty() : null;
    if (spot) setEditingBlockId(null);
    const base = position ?? spot ?? resolveInsertPosition(w, h, { preferCursor: true });
    if (!link && !rows) {
      const frame = enclosingFrameAt(base.wx, base.wy, blocksRef.current);
      const placed = placeTextBoxWithoutOverlap(base.wx, base.wy, h, blocksRef.current, {
        defaultW: w,
        enclosingFrame: frame,
        snap: true,
      });
      const newId = insertBlock('text', payload, {
        wx: placed.x,
        wy: placed.y,
        w: placed.w,
        h,
        reveal: true,
      });
      if (frame && !isBlockLocked(frame.payload_json)) {
        const neededH =
          Math.ceil((placed.y + h + FRAME_INNER_PAD - frame.y) / SNAP_GRID) * SNAP_GRID;
        if (neededH > frame.h) {
          const now = Date.now();
          commitBlocks((prev) =>
            prev.map((b) => (b.id === frame.id ? { ...b, h: neededH, updated_at: now } : b)),
          );
        }
      }
      markUserGrowBlock(newId);
      coalescedGrowSnapshotBlockRef.current = newId;
      return;
    }
    const newId = insertBlock(link ? 'link' : 'table', payload, { ...base, w, h, reveal: true });
    if (rows) {
      markUserGrowBlock(newId);
      coalescedGrowSnapshotBlockRef.current = newId;
    }
  };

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

  // Native non-passive wheel listener so Ctrl+Wheel reliably blocks WebView2 page zoom
  // and Shift+Wheel pans horizontally.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if ((e.target as HTMLElement | null)?.closest?.('[data-canvas-ui-overlay="true"]')) {
        return;
      }
      const modeScale =
        e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? Math.max(240, stageSize.h) : 1;
      const dx = e.deltaX * modeScale;
      const dy = e.deltaY * modeScale;
      const drag = dragRef.current;
      if (drag?.kind === 'pan') {
        e.preventDefault();
        return;
      }
      // What is being dragged stays under the mouse while the page moves.
      const follow = () => {
        if (drag?.pointer) handleStageMouseMoveRef.current(drag.pointer);
      };
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const rect = el.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        zoomAt((zoom) => zoom * wheelZoomFactor(dy), sx, sy);
        follow();
        return;
      }
      // A gesture stays with what it began on. Otherwise panning across a long card would get
      // stuck in it, and reaching the end of a card would throw the page away.
      const now = performance.now();
      const gesture = wheelGesture.current;
      const target = e.target instanceof Element ? e.target : null;
      const sideways = e.shiftKey && Math.abs(dx) < 0.5;
      const continues = now - gesture.at < WHEEL_GESTURE_MS && (!gesture.scroller || gesture.scroller.contains(target));
      if (!continues) gesture.scroller = scrollerUnder(target, el, sideways ? dy : dx, sideways ? 0 : dy);
      gesture.at = now;
      if (gesture.scroller && !drag) return;
      if (e.shiftKey && Math.abs(dx) < 0.5 && dy !== 0) {
        e.preventDefault();
        commitViewport((vp) => ({
          ...vp,
          x: vp.x - dy,
        }));
        scheduleViewportSave();
      } else {
        e.preventDefault();
        commitViewport((vp) => ({
          ...vp,
          x: vp.x - dx,
          y: vp.y - dy,
        }));
        scheduleViewportSave();
      }
      follow();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [commitViewport, scheduleViewportSave, stageSize.h, zoomAt]);

  const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (ownsMediaKeys(target)) return;
    if (
      target === searchInputRef.current ||
      target === titleInputRef.current ||
      target?.tagName === 'INPUT' ||
      target?.tagName === 'TEXTAREA' ||
      Boolean(target?.closest?.('[data-canvas-ui-overlay="true"]'))
    ) {
      return;
    }
    const inEditable = isEditableTargetElement(target);
    const images = pastedImages(e.clipboardData);
    if (images.length > 0) {
      e.preventDefault();
      const at = capturePastePositionForMedia();
      trackImport((async () => {
        const batch = startBatch(at, images.length);
        for (const image of images) {
          const bytes = new Uint8Array(await image.arrayBuffer());
          const dims = await probeImageDimensions(bytes, image.type);
          const box = dims ? fitImageInitialBox(dims.w, dims.h) : { w: 360, h: 240 };
          await ingestRawMediaBlob(bytes, image.type, image.name || 'image.png', batch, {
            w: box.w,
            h: box.h,
            naturalWidth: dims?.w,
            naturalHeight: dims?.h,
          });
        }
      })());
      return;
    }
    const typingInEmptySpot =
      editingBlockId !== null && editingBlockId === ephemeralTextBlockIdRef.current;
    if (!inEditable || typingInEmptySpot) {
      const raw = e.clipboardData?.getData(CANVAS_CLIP_MIME) ?? '';
      const clip = parseClip(raw);
      if (raw && !clip) {
        e.preventDefault();
        setNoticeError(t('notes.clip_rejected'));
        return;
      }
      const size = clip && boundsOf(clip.blocks);
      if (clip && size) {
        e.preventDefault();
        const spot = typingInEmptySpot ? discardEphemeralBlockIfEmpty() : null;
        if (spot) setEditingBlockId(null);
        trackImport(insertClip(clip, spot ?? resolveInsertPosition(size.w, size.h, { preferCursor: true })));
        return;
      }
      const text = e.clipboardData?.getData('text/plain');
      if (!text) return;
      e.preventDefault();
      pasteText(text, e.clipboardData.getData('text/html'), undefined, typingInEmptySpot);
    }
  };

  // Hot-rebind open canvas blocks via envelope fields only (payload_json stays opaque & untouched).
  useEffect(() => {
    return subscribeResourceMutated((evt) => {
      if (evt.kind === 'renamed' || evt.kind === 'moved') {
        if (!evt.target_uri) return;
        const rewriteBlock = (b: CanvasBlockDto): CanvasBlockDto => {
          if (!b.source_uri) return b;
          const nextSource = relocateUriOnMutation(
            b.source_uri,
            evt.uri,
            evt.target_uri!,
            evt.is_dir,
          );
          if (!nextSource || nextSource === b.source_uri) return b;
          return { ...b, source_uri: nextSource, source_missing: false };
        };
        commitBlocks((prev) => prev.map(rewriteBlock));
        historyRef.current.mapBlocks(rewriteBlock);
        const nextSaved = new Map<string, CanvasBlockDto>();
        for (const [id, b] of lastSavedRef.current.blocks) {
          nextSaved.set(id, rewriteBlock(b));
        }
        lastSavedRef.current.blocks = nextSaved;
        return;
      }

      if (evt.kind === 'deleted') {
        const markMissing = (b: CanvasBlockDto) =>
          b.source_uri && !hasManagedCopy(b) && uriMatchesMutation(b.source_uri, evt.uri, evt.is_dir)
            ? { ...b, source_missing: true }
            : b;
        commitBlocks((prev) => prev.map(markMissing));
        historyRef.current.mapBlocks(markMissing);
        const baseline = lastSavedRef.current.blocks;
        for (const [id, block] of baseline) baseline.set(id, markMissing(block));
      }
    });
  }, [commitBlocks]);

  const importFileUrisAt = useCallback(
    async (uris: string[], wx: number, wy: number) => {
      const largeQueue: LargeMedia[] = [];
      const batch = startBatch({ wx, wy }, uris.length);
      for (const uri of uris) {
        if (uri.split(/[?#]/)[0]?.endsWith('/')) {
          setNoticeError(t('notes.drop_folder_unsupported'));
          continue;
        }
        try {
          const probe = await notesClient.probeFileUri(uri);
          const kind = classifyMediaKind(probe.mime, probe.title);
          if (kind === 'file') {
            const { type, payload, w, h } = fileBlockContent(probe, null);
            insertBlock(type, payload, { ...batch.next(w, h), w, h, sourceUri: probe.uri, reveal: true, batch });
          } else if (
            (kind === 'audio' || kind === 'video') &&
            probe.size_bytes > getLargeMediaThresholdBytes()
          ) {
            // Keeps its place in the row while the user is asked.
            largeQueue.push({ probe, batch, pos: batch.next(340, 260) });
            continue;
          } else {
            await ingestFileUriWithMode(probe, 'managed', batch);
          }
        } catch {
          setNoticeError(t('notes.save_failed'));
        }
      }
      if (largeQueue.length > 0) {
        setPendingLargeMediaQueue((prev) => [...prev, ...largeQueue]);
      }
    },
    [ingestFileUriWithMode, insertBlock, startBatch, t],
  );
  importFileUrisAtRef.current = importFileUrisAt;

  useEffect(() => {
    return registerCanvasOsDropHandler({
      containsPoint: (clientX, clientY) => {
        const el = stageRef.current;
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        return (
          clientX >= rect.left &&
          clientX <= rect.right &&
          clientY >= rect.top &&
          clientY <= rect.bottom
        );
      },
      handleDrop: (uris, clientX, clientY) => {
        const { wx, wy } = screenToWorld(clientX, clientY);
        trackImport(importFileUrisAt(uris, wx, wy));
      },
    });
  }, [importFileUrisAt, screenToWorld, trackImport]);

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    const { wx, wy } = screenToWorld(e.clientX, e.clientY);

    // Browser file fallback. Pointer and native Tauri drops use the registered viewport.
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    e.preventDefault();
    const media = Array.from(files)
      .map((file) => ({ file, mime: file.type || 'application/octet-stream' }))
      .filter(({ file, mime }) => classifyMediaKind(mime, file.name) !== 'file');
    const batch = startBatch({ wx, wy }, media.length);
    trackImport((async () => {
      for (const { file, mime } of media) {
        await ingestRawMediaBlob(new Uint8Array(await file.arrayBuffer()), mime, file.name, batch);
      }
    })());
  };

  /** Adds a clip to the page and selects it. `at` is where its top left corner goes. */
  const insertClip = useCallback(
    async (clip: CanvasClip, at: { wx: number; wy: number }) => {
      pushHistory();
      const maxZ = blocksRef.current.reduce((m, b) => Math.max(m, b.z_index), 0);
      const copy = instantiateClip(
        clip,
        pageId,
        { wx: Math.round(at.wx), wy: Math.round(at.wy) },
        maxZ + 1,
      );
      blocksRef.current = [...blocksRef.current, ...copy.blocks];
      edgesRef.current = [...edgesRef.current, ...copy.edges];
      setBlocks(blocksRef.current);
      setEdges(edgesRef.current);
      setSelectedBlockIds(new Set(copy.blocks.map((b) => b.id)));
      setSelectedEdgeId(null);
      const added = boundsOf(copy.blocks);
      if (added) revealBlock(added);
      scheduleSave();
      const withMedia = copy.blocks.filter((b) => b.attachment_ids.length > 0).map((b) => b.id);
      if (clip.pageId === pageId || withMedia.length === 0) return;
      // A page may only read attachments that its stored blocks use, so media copied from
      // another page loads once this one is saved. The second try covers a save in progress.
      if ((await flushSave()) || (await flushSave())) {
        setReloadedMedia((prev) => new Set([...prev, ...withMedia]));
      }
    },
    [flushSave, pageId, pushHistory, revealBlock, scheduleSave],
  );

  const duplicateBlocks = useCallback(
    (ids: ReadonlySet<string>) => {
      const clip = buildClip(ids, blocksRef.current, edgesRef.current, pageId);
      const from = clip && boundsOf(clip.blocks);
      if (clip && from) void insertClip(clip, { wx: from.x + 24, wy: from.y + 24 });
    },
    [insertClip, pageId],
  );

  const handleCopy = (e: React.ClipboardEvent<HTMLDivElement>, cut: boolean) => {
    if (isEditableTargetElement(e.target) || ownsMediaKeys(e.target) || selectedBlockIds.size === 0) return;
    const clip = buildClip(selectedBlockIds, blocksRef.current, edgesRef.current, pageId);
    if (!clip) return;
    e.preventDefault();
    try {
      const raw = serializeClip(clip);
      if (!raw) {
        setNoticeError(t('notes.clip_rejected'));
        return;
      }
      const text = clipToText(clip);
      e.clipboardData.setData(CANVAS_CLIP_MIME, raw);
      e.clipboardData.setData('text/plain', text);
      rememberCopy(clip, text);
    } catch {
      setNoticeError(t('notes.copy_failed'));
      return;
    }
    if (cut) deleteBlocks(new Set(clip.blocks.map((b) => b.id)));
  };

  const duplicateSelection = useCallback(
    () => duplicateBlocks(selectedBlockIds),
    [duplicateBlocks, selectedBlockIds],
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      e.defaultPrevented ||
      e.nativeEvent.isComposing ||
      e.nativeEvent.keyCode === 229 ||
      e.key === 'Process' ||
      ownsMediaKeys(e.target)
    ) {
      return;
    }
    const target = e.target as HTMLElement | null;
    const inEditable = isEditableTargetElement(target);
    if (e.key === 'Escape') {
      if (cancelActiveDrag()) {
        e.preventDefault();
        return;
      }
      if (lightbox) {
        e.preventDefault();
        setLightbox(null);
      } else if (pendingLargeMedia) {
        e.preventDefault();
        setPendingLargeMediaQueue((prev) => prev.slice(1));
      } else if (toolMode !== 'select') {
        e.preventDefault();
        setToolMode('select');
        setSpaceGuide(null);
      } else if (editingBlockId) {
        e.preventDefault();
        discardEphemeralBlockIfEmpty(editingBlockId);
        setEditingBlockId(null);
      } else if (selectedBlockIds.size > 0 || selectedEdgeId) {
        e.preventDefault();
        setSelectedBlockIds(new Set());
        setSelectedEdgeId(null);
      }
      return;
    }
    if (e.code === 'Space' && !inEditable) {
      if (target?.tagName === 'BUTTON') {
        return;
      }
      e.preventDefault();
      setSpacePressed(true);
      return;
    }
    if (!inEditable && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const k = e.key.toLowerCase();
      if (e.shiftKey && (e.code === 'Digit1' || e.code === 'Digit2')) {
        e.preventDefault();
        if (e.code === 'Digit1') fitView();
        else zoomToSelection();
        return;
      }
      if (k === 'v') {
        setToolMode('select');
        setSpaceGuide(null);
        return;
      }
      if (k === 'h') {
        setToolMode('pan');
        setSpaceGuide(null);
        return;
      }
      if (k === 'c') {
        setToolMode('connect');
        setSpaceGuide(null);
        return;
      }
    }
    if ((e.ctrlKey || e.metaKey) && e.altKey && !inEditable && selectedBlockIds.size > 0) {
      if (e.code === 'KeyC') {
        const source = blocksRef.current.find((b) => selectedBlockIds.has(b.id) && hasStyle(b));
        if (source) copyStyle(source, { connected: connectedBlockIds.has(source.id) });
        e.preventDefault();
        return;
      }
      if (e.code === 'KeyV') {
        e.preventDefault();
        pasteStyle(selectedBlockIds);
        return;
      }
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'f') {
        e.preventDefault();
        setSearchOpen(true);
        window.requestAnimationFrame(() => {
          searchInputRef.current?.focus({ preventScroll: true });
          searchInputRef.current?.select();
        });
      } else if ((k === 'z' || e.code === 'KeyZ') && !inEditable) {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if ((k === 'y' || e.code === 'KeyY') && !inEditable) {
        e.preventDefault();
        handleRedo();
      } else if (k === 's') {
        e.preventDefault();
        void flushSave();
      } else if (k === '0' && !inEditable) {
        e.preventDefault();
        zoomAt(1);
      } else if ((k === '=' || k === '+') && !inEditable) {
        e.preventDefault();
        zoomAt(viewportRef.current.zoom * 1.2);
      } else if (k === '-' && !inEditable) {
        e.preventDefault();
        zoomAt(viewportRef.current.zoom / 1.2);
      } else if (k === 'a' && !inEditable) {
        e.preventDefault();
        setSelectedBlockIds(new Set(blocksRef.current.map((b) => b.id)));
        setSelectedEdgeId(null);
      } else if (k === 'g' && !inEditable && selectedBlockIds.size > 0) {
        e.preventDefault();
        addFrame(selectedBlockIds);
      } else if (k === 'd' && !inEditable && selectedBlockIds.size > 0) {
        e.preventDefault();
        duplicateSelection();
      }
      return;
    }
    if (
      !inEditable &&
      selectedBlockIds.size > 0 &&
      ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)
    ) {
      e.preventDefault();
      const step = e.shiftKey ? 24 : 8;
      const dx = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0;
      const dy = e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0;
      const moving = movableIds(selectedBlockIds);
      if (moving.size === 0) return;
      // Holding a key moves many small steps. Undo takes them back together.
      const history = historyRef.current;
      const last = nudgeRef.current;
      const now = Date.now();
      if (!last || last.ids !== selectedBlockIds || last.depth !== history.undoDepth || history.canRedo ||
          now - last.at > 800) pushHistory();
      nudgeRef.current = { ids: selectedBlockIds, depth: history.undoDepth, at: now };
      commitBlocks((prev) =>
        prev.map((b) =>
          moving.has(b.id)
            ? { ...b, x: b.x + dx, y: b.y + dy, updated_at: Date.now() }
            : b,
        ),
      );
      scheduleSave();
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && !inEditable) {
      e.preventDefault();
      deleteSelection();
    }
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.code === 'Space') setSpacePressed(false);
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
    handlePrint,
  } = useCanvasExportPrint({
    docId,
    pageId,
    pageTitleRef,
    blocksRef,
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
            return (
              <CanvasBlockItem
                key={block.id}
                block={block}
                selected={selected}
                alone={selected && selectedBlockIds.size === 1}
                editing={editingBlockId === block.id}
                connecting={connectMode}
                connected={connectedBlockIds.has(block.id)}
                searchMatch={
                  !searchOpen || !searchMatchIdSet?.has(block.id)
                    ? undefined
                    : activeSearchBlockId === block.id ? 'active' : 'match'
                }
                mediaKey={`${block.source_uri ?? ''}:${mediaRevByBlock.get(block.id) ?? 0}:${reloadedMedia.has(block.id) ? '1' : '0'}`}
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
          onChoose={(choice) => {
            const item = pendingLargeMedia;
            setPendingLargeMediaQueue((prev) => prev.slice(1));
            if (choice === 'managed' || choice === 'linked') {
              trackImport(ingestFileUriWithMode(item.probe, choice, item.batch, item.pos));
            }
          }}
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
