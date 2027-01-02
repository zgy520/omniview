import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  CanvasBlockDto,
  CanvasEdgeDto,
  CanvasViewport,
  NotePageSnapshot,
  NotesProbeFileResult,
} from '../../generated/core';
import { notesClient } from '../../services/notesClient';
import {
  publishNotesPageChanged,
  registerCanvasOsDropHandler,
  saveSnapshotToActiveDir,
} from '../../services/notesBridge';
import { printReaderArticle } from '../../utils/readerPrint';
import { isTauriRuntime } from '../../services/transport';
import { systemClient } from '../../services/systemClient';
import { exportTextFile } from '../../services/exportTextFile';
import { subscribeResourceMutated } from '../../services/resourceMutationBus';
import {
  fileDisplayName,
  relocateUriOnMutation,
  uriMatchesMutation,
} from '../../utils/directoryUri';
import {
  notifyDirtyGuardChanged,
  registerDirtyGuard,
} from '../../utils/dirtyGuardRegistry';
import {
  canvasColor,
  classifyMediaKind,
  fitsCanvasPayload,
  hasManagedCopy,
  isBlockLocked,
  isLineShape,
  isSafeExternalHttpUrl,
  MAX_CANVAS_PAYLOAD_BYTES,
  parseEdgeStyle,
  parseFramePayload,
  parseImagePayload,
  parseLinkPayload,
  parseShapePayload,
  patchJson,
  shownImageAspect,
  strokeWidthToPx,
  withBlockLocked,
  type EdgeCurveKind,
  type EdgeStylePayload,
  type ImageCrop,
  type ShapeKind,
} from './blockSchemas';
import { CroppedImage } from './blocks/ImageCropper';
import { fitImageInitialBox, probeImageDimensions } from './imageSizing';
import { createFlow, fileBlockContent, PICTURE_SLOT } from './fileBlocks';
import { getLargeMediaThresholdBytes, usePhase2Prefs } from '../../services/phase2Prefs';
import {
  blockSupportsInlineEdit,
  extractBlockSearchText,
  renderCanvasBlockContent,
} from './blockRegistry';
import {
  analyzeEmptyTextClearance,
  blockContentEqual,
  blockEqual,
  buildEdgePath,
  clampZoom,
  DEFAULT_TEXT_SPAWN_WIDTH,
  edgeEqual,
  edgeWorldBounds,
  findNonOverlappingPosition,
  FRAME_INNER_PAD,
  makeId,
  nearestPortSide,
  placeTextBoxWithoutOverlap,
  portPoint,
  pushBlocksDownOnGrowth,
  rectsOverlap,
  resolveEdgeDropTarget,
  SNAP_GRID,
  SNAP_THRESHOLD,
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
import { CanvasFrame } from './CanvasFrame';
import { CanvasPorts } from './CanvasPorts';
import { CanvasStyleBar } from './CanvasStyleBar';
import {
  buildClip,
  CANVAS_CLIP_MIME,
  clipToText,
  copiedTable,
  hasReadableText,
  instantiateClip,
  parseClip,
  pastedImages,
  recallCopy,
  rememberCopy,
  serializeClip,
  type CanvasClip,
} from './canvasClipboard';
import {
  boundsOf,
  enclosingFrameAt,
  isFrame,
  rectContains,
  stackOrder,
  withFrameContents,
} from './canvasFrames';
import {
  buildScene,
  exportFileName,
  exportSummary,
  measureExport,
  mountPrintScene,
  sceneToPng,
  type Scene,
} from './canvasExport';
import { applyCopiedStyle, copyStyle, hasStyle } from './canvasStyleClipboard';
import { CanvasResizeHandles } from './CanvasResizeHandles';
import {
  constrainToAxis,
  drawnShape,
  RESIZE_HANDLES,
  resizeRect,
  snapToOthers,
  type ResizeHandle,
  type SnapGuide,
} from './canvasTransform';
import { edgePanSpeed, scrollerUnder, WHEEL_GESTURE_MS, wheelZoomFactor } from './canvasViewport';
import { CanvasFloatingDock, type CanvasToolMode } from './CanvasFloatingDock';
import { CanvasMinimapHud } from './CanvasMinimapHud';
import { CanvasToolbar, type CanvasTextFormatActions, type PaperStyle } from './CanvasToolbar';
import { preloadNoteEditor, type ActiveTextFormats, type RichTextEditorHandle } from './blocks/RichTextBlock';
import { htmlToDoc } from './blocks/htmlToDoc';
import type { TableUndoHandle } from './blocks/TableBlock';
import { looksLikeMarkdown, markdownToDoc } from './markdownToDoc';
import { docToMarkdown, docToText, isEmptyDoc, noteAttachmentIds, textToDoc, type NoteDoc } from './noteDoc';
import { effectiveTextBorderStyle, isBlankNote, newTextPayload, parseTextPayload, withDoc } from './textPayload';
import { MediaImportModeDialog } from './blocks/MediaImportModeDialog';
import { CanvasConflictError, isCanvasConflict, mergeConflict, notesErrorDetail, type ConflictChoice } from './canvasConflict';
import { CanvasHistoryStack } from './canvasHistory';
import { readingOrder } from './readingOrder';
import { SpatialGridIndex } from './spatialIndex';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { readClipboard } from '../../utils/clipboardText';
import {
  DISMISS_PRIORITY,
  isEditableTargetElement,
  registerDismissible,
  registerDocumentKeyHandler,
} from '../../utils/shortcut';
import { contributeViewerCommands } from '../../utils/commandRegistry';
import { contributeContextMenuItems } from '../../utils/contextMenuContributions';
import { registerViewportFitController } from '../../utils/viewportFitRegistry';
import { useAppStore } from '../../store/appStore';
import {
  IconChevronDown,
  IconClose,
  IconLock,
  IconSearch,
} from '../Icons';
import { ViewerStatusItems } from '../ShellSlots';
import { deliverRecording, retryRecordings } from './recordingDelivery';
import { useAudioRecorder } from './useAudioRecorder';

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

interface CanvasBaseline {
  blocks: Map<string, CanvasBlockDto>;
  edges: Map<string, CanvasEdgeDto>;
  viewport: CanvasViewport;
}

// Only touched objects participate in conflict detection. Unrelated inserts can coexist.
function checkedVersions<T extends { id: string; updated_at: number }>(
  baseline: ReadonlyMap<string, T>,
  current: T[] | undefined,
  changes: T[],
  deleted: string[],
  equal: (a: T, b: T) => boolean,
) {
  const stored = new Map(current?.map((item) => [item.id, item]));
  const check = (id: string) => {
    const before = baseline.get(id);
    const latest = stored.get(id);
    if (before ? !latest || !equal(before, latest) : latest) throw new CanvasConflictError();
    return latest;
  };
  const deleteVersions: Record<string, number> = Object.create(null);
  for (const id of deleted) {
    const item = check(id);
    if (!item) throw new CanvasConflictError();
    deleteVersions[id] = item.updated_at;
  }
  const upserts = changes.map((item) => ({
    ...item,
    // An explicit undo of a deletion starts a new edit after the tombstone.
    updated_at: check(item.id)?.updated_at ?? Date.now(),
  }));
  return { upserts, deleteVersions };
}

// A hidden tab must retain its working copy and close guard if persistence fails.
export const pendingCanvasSaves = new Map<string, {
  pageId: string;
  settled: Promise<boolean>;
  contentPending: boolean;
  baseline: () => CanvasBaseline;
  blocks: CanvasBlockDto[];
  edges: CanvasEdgeDto[];
  viewport: CanvasViewport;
}>();

const AUTOSAVE_DEBOUNCE_MS = 600;
/** Waits after a failed save. The last one repeats until a save succeeds. */
const SAVE_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;

// Text grows with its content, so only its width is dragged. Its right edge and the bottom
// right corner of every block have visible grips of their own.
const TEXT_RESIZE_HANDLES: readonly ResizeHandle[] = ['w'];
const BOX_RESIZE_HANDLES: readonly ResizeHandle[] = ['n', 'e', 's', 'w', 'ne', 'sw', 'nw'];
// Rows set the height of a table.
const TABLE_RESIZE_HANDLES: readonly ResizeHandle[] = ['w', 'e'];

/** Tools that act on the page, also when the pointer is over a block. */
const PAGE_TOOLS: ReadonlySet<CanvasToolMode> = new Set(['pan', 'insert_space', 'shape']);
const KNOWN_BLOCK_TYPES = new Set(['text', 'image', 'link', 'audio', 'video', 'file', 'doc_ref', 'shape', 'table']);

function ownsMediaKeys(target: EventTarget | null): boolean {
  return target instanceof HTMLMediaElement || target instanceof HTMLSelectElement;
}

/** What the page says about a block. A block is only rendered again when its own part changes. */
interface BlockState {
  selected: boolean;
  /** The only selected block, which can be resized. */
  alone: boolean;
  editing: boolean;
  connecting: boolean;
  connected: boolean;
  searchMatch?: 'active' | 'match';
  /** Changes when media has to be loaded again. */
  mediaKey: string;
}

type RenderBlock = (
  block: CanvasBlockDto, state: BlockState, hovered: boolean, onHover: (hovered: boolean) => void,
) => ReactNode;

// Panning moves the world container. Only newly visible or changed blocks need rendering.
const CanvasBlockItem = memo(function CanvasBlockItem({ block, render, ...state }: BlockState & {
  block: CanvasBlockDto;
  render: RenderBlock;
}) {
  // Grips exist only where they can be used: hundreds of invisible ones made panning slow.
  const [hovered, setHovered] = useState(false);
  return render(block, state, hovered, setHovered);
});

interface BlockContentProps {
  block: CanvasBlockDto;
  selected: boolean;
  editing: boolean;
  isEphemeralEmpty: boolean;
  suppressPlaceholder: boolean;
  render: (props: Omit<BlockContentProps, 'render'>) => ReactNode;
}

/** Moving a block or changing its frame leaves what is in it alone. */
function sameContent(a: BlockContentProps, b: BlockContentProps): boolean {
  if (a.render !== b.render || a.selected !== b.selected || a.editing !== b.editing ||
      a.isEphemeralEmpty !== b.isEphemeralEmpty || a.suppressPlaceholder !== b.suppressPlaceholder) return false;
  const [p, q] = [a.block, b.block];
  return p === q || (
    p.id === q.id && p.block_type === q.block_type && p.payload_json === q.payload_json &&
    p.w === q.w && p.h === q.h && p.source_uri === q.source_uri && p.source_missing === q.source_missing &&
    p.canonical_key === q.canonical_key && p.file_id === q.file_id && p.anchor_json === q.anchor_json &&
    p.fallback_text === q.fallback_text && p.schema_version === q.schema_version
  );
}

const CanvasBlockContent = memo(function CanvasBlockContent({ render, ...props }: BlockContentProps) {
  return render(props);
}, sameContent);

function canFill(block: CanvasBlockDto): boolean {
  return block.block_type === 'shape' && !isLineShape(parseShapePayload(block.payload_json).kind);
}

const OPPOSITE_SIDE: Record<PortSide, PortSide> = {
  top: 'bottom',
  right: 'left',
  bottom: 'top',
  left: 'right',
};

type SaveState = 'saved' | 'saving' | 'error';

interface StagePointer {
  clientX: number;
  clientY: number;
  shiftKey?: boolean;
  ctrlKey?: boolean;
}

interface DragState {
  kind: 'pan' | 'move' | 'resize' | 'marquee' | 'edge' | 'insert_space' | 'draw_shape' | 'line_end';
  startClientX: number;
  startClientY: number;
  startViewport: CanvasViewport;
  blockIds?: string[];
  origPositions?: Map<string, { x: number; y: number; w: number; h: number }>;
  spanningFrameOrigHeights?: Map<string, number>;
  lineEnd?: { blockId: string; end: 'from' | 'to'; fixed: { wx: number; wy: number } };
  fromBlockId?: string;
  fromPort?: PortSide;
  curWorldX?: number;
  curWorldY?: number;
  startWorldY?: number;
  snapshotTaken?: boolean;
  additive?: boolean;
  hadSelection?: boolean;
  moved?: boolean;
  clickToEditBlockId?: string;
  /** What a press that never became a drag does to the selection. */
  onClickSelect?: (selected: ReadonlySet<string>) => ReadonlySet<string>;
  /** Where the mouse was last, to go on from when the page moves under it. */
  pointer?: StagePointer;
  resizeHandle?: ResizeHandle;
  aspectRatio?: number | null;
  /** Alt was held: the drag moves a copy and leaves the originals. */
  copyOnMove?: boolean;
  /** The connector whose `end` is being attached elsewhere. */
  reconnect?: {
    edgeId: string;
    end: EdgeEnd;
    curve: EdgeCurveKind;
    origBlockId: string;
    origPort: PortSide;
  };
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
  const [saveState, setSaveState] = useState<SaveState>('saved');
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
  const edgePanFrame = useRef<number | null>(null);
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

  const revision = useRef(0);
  const lastSubmitted = useRef(0);
  const inFlight = useRef<Promise<boolean> | null>(null);
  const failedSaves = useRef(0);
  const retryable = useRef(false);
  const retryingRef = useRef(false);
  const saveSnapshot = useCallback(async (): Promise<boolean> => {
    const submitted = revision.current;
    lastSubmitted.current = submitted;
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const prev = lastSavedRef.current;
    const ephemId = ephemeralTextBlockIdRef.current;
    const ephemLinkId = ephemeralLinkBlockIdRef.current;
    let filteredEmptyEphemText = false;
    // Measuring text on opening a page corrects heights. That alone is no edit: written along
    // with a mere pan, it would give the page a new date. The next real edit takes it along.
    const edited = dirtyRef.current;
    const rawBlocks = (edited ? blocksRef.current : [...prev.blocks.values()]).filter((b) => {
      if (b.id === ephemId && b.block_type === 'text') {
        const keep = !isBlankNote(b.payload_json);
        if (!keep) filteredEmptyEphemText = true;
        return keep;
      }
      if (b.id === ephemLinkId && b.block_type === 'link') {
        const p = parseLinkPayload(b.payload_json);
        return Boolean(p.url.trim() || p.title?.trim() || p.note?.trim());
      }
      return true;
    });
    const curBlocks =
      filteredEmptyEphemText && ephemId ? restoreEphemeralFrame(rawBlocks, ephemId) : rawBlocks;
    const curEdges = edited ? edgesRef.current : [...prev.edges.values()];
    const curVp = viewportRef.current;

    const curBlockMap = new Map(curBlocks.map((b) => [b.id, b]));
    const curEdgeMap = new Map(curEdges.map((e) => [e.id, e]));

    const upsertBlocks: CanvasBlockDto[] = [];
    for (const b of curBlocks) {
      const old = prev.blocks.get(b.id);
      if (!old || !blockEqual(old, b)) upsertBlocks.push(b);
    }
    const deleteBlockIds: string[] = [];
    for (const id of prev.blocks.keys()) {
      if (!curBlockMap.has(id)) deleteBlockIds.push(id);
    }

    const upsertEdges: CanvasEdgeDto[] = [];
    for (const e of curEdges) {
      const old = prev.edges.get(e.id);
      if (!old || !edgeEqual(old, e)) upsertEdges.push(e);
    }
    const deleteEdgeIds: string[] = [];
    for (const id of prev.edges.keys()) {
      if (!curEdgeMap.has(id)) deleteEdgeIds.push(id);
    }

    const vpChanged =
      prev.viewport.x !== curVp.x ||
      prev.viewport.y !== curVp.y ||
      prev.viewport.zoom !== curVp.zoom;

    if (
      !vpChanged &&
      upsertBlocks.length === 0 &&
      deleteBlockIds.length === 0 &&
      upsertEdges.length === 0 &&
      deleteEdgeIds.length === 0
    ) {
      dirtyRef.current = false;
      if (mountedRef.current) {
        setSaveState('saved');
        setConflict(false);
      }
      notifyDirtyGuardChanged();
      return true;
    }

    // A retry in the background keeps saying that saving failed until it no longer does.
    if (mountedRef.current && !retryingRef.current) setSaveState('saving');
    try {
      const write = async () => {
        const changingContent = upsertBlocks.some((b) => prev.blocks.has(b.id)) ||
          upsertEdges.some((e) => prev.edges.has(e.id)) ||
          deleteBlockIds.length || deleteEdgeIds.length;
        const current = changingContent ? await notesClient.loadPage(pageId) : null;
        const checkedBlocks = checkedVersions(prev.blocks, current?.blocks, upsertBlocks, deleteBlockIds, blockContentEqual);
        const checkedEdges = checkedVersions(prev.edges, current?.edges, upsertEdges, deleteEdgeIds, edgeEqual);
        await notesClient.savePagePatch({
          pageId,
          viewport: vpChanged ? curVp : null,
          upsertBlocks: checkedBlocks.upserts,
          deleteBlockIds,
          upsertEdges: checkedEdges.upserts,
          deleteEdgeIds,
          expectedDeletes: deleteBlockIds.length || deleteEdgeIds.length
            ? { blocks: checkedBlocks.deleteVersions, edges: checkedEdges.deleteVersions }
            : undefined,
          sourceViewId: viewId,
        });
      };
      // Reduce local contention. The storage transaction checks cross-process changes.
      if (navigator.locks) await navigator.locks.request('omniview:notes:' + pageId, write);
      else await write();
      lastSavedRef.current = {
        // Without edits the baseline may have moved on meanwhile, with a change from outside.
        ...(edited ? { blocks: curBlockMap, edges: curEdgeMap } : lastSavedRef.current),
        viewport: { ...curVp },
      };
      const clean = submitted === revision.current;
      failedSaves.current = 0;
      dirtyRef.current = !clean;
      if (mountedRef.current) {
        setConflict(false);
        if (clean) setSaveState('saved');
      }
      notifyDirtyGuardChanged();
      if (!isTauriRuntime()) {
        publishNotesPageChanged(pageId, viewId);
      }
      // Save succeeded even if a newer edit arrived while it was in flight.
      return true;
    } catch (err) {
      const hasEdits = upsertBlocks.length + deleteBlockIds.length + upsertEdges.length + deleteEdgeIds.length > 0;
      // A conflict needs a decision and a deleted page cannot take anything. Edits the user has
      // discarded meanwhile must not be written after all.
      retryable.current = !isCanvasConflict(err) && notesErrorDetail(err) !== 'note_page_not_found' &&
        (dirtyRef.current || !hasEdits);
      if (mountedRef.current) {
        setSaveState('error');
        if (isCanvasConflict(err)) setConflict(true);
      }
      return false;
    }
  }, [pageId, viewId]);

  const flushSave = useCallback(async (drainAll = true): Promise<boolean> => {
    const needsMore = () => {
      const saved = lastSavedRef.current.viewport;
      const now = viewportRef.current;
      const vpDirty = saved.x !== now.x || saved.y !== now.y || saved.zoom !== now.zoom;
      return (dirtyRef.current && revision.current !== lastSubmitted.current) || vpDirty;
    };
    const scheduleRetry = () => {
      if (mountedRef.current && saveTimerRef.current === null) {
        saveTimerRef.current = window.setTimeout(() => {
          saveTimerRef.current = null;
          void flushSave(false);
        }, AUTOSAVE_DEBOUNCE_MS);
      }
    };
    for (let attempt = 0; attempt < 16; attempt += 1) {
      if (inFlight.current) {
        const ok = await inFlight.current;
        if (!ok) return false;
        if (!needsMore()) return true;
        if (!drainAll) {
          scheduleRetry();
          return true;
        }
        continue;
      }
      const pending = saveSnapshot();
      inFlight.current = pending;
      let ok = false;
      try {
        ok = await pending;
      } finally {
        inFlight.current = null;
      }
      if (!ok) {
        // The disk may be busy or full only for a while. A newer edit saves sooner by itself.
        if (retryable.current && mountedRef.current && saveTimerRef.current === null) {
          const wait = SAVE_RETRY_MS[Math.min(failedSaves.current, SAVE_RETRY_MS.length - 1)];
          failedSaves.current += 1;
          saveTimerRef.current = window.setTimeout(() => {
            saveTimerRef.current = null;
            retryingRef.current = true;
            void flushSave(false).finally(() => { retryingRef.current = false; });
          }, wait);
        }
        return false;
      }
      if (!needsMore()) return true;
      if (!drainAll) {
        scheduleRetry();
        return true;
      }
    }
    return !needsMore();
  }, [saveSnapshot]);

  const scheduleSave = useCallback(() => {
    revision.current++;
    if (!dirtyRef.current) {
      dirtyRef.current = true;
      if (mountedRef.current) setSaveState('saving');
      notifyDirtyGuardChanged();
    }
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void flushSave(false);
    }, AUTOSAVE_DEBOUNCE_MS);
  }, [flushSave]);

  // Viewport-only pan/zoom persistence: avoid notifying dirtyGuardRegistry on every wheel frame.
  const scheduleViewportSave = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void flushSave(false);
    }, AUTOSAVE_DEBOUNCE_MS);
  }, [flushSave]);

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

  const resolveConflict = useCallback(async (choice: ConflictChoice) => {
    try {
      const theirs = await notesClient.loadPage(pageId);
      const base = lastSavedRef.current;
      const mine = { blocks: blocksRef.current, edges: edgesRef.current };
      const next = mergeConflict(base, mine, theirs, choice);
      historyRef.current.rebase(base, theirs);
      // Taking the other version can be undone, which brings this one back.
      if (choice === 'theirs') historyRef.current.push(mergeConflict(base, mine, theirs, 'mine'));
      lastSavedRef.current = {
        blocks: new Map(theirs.blocks.map((b) => [b.id, b])),
        edges: new Map(theirs.edges.map((e) => [e.id, e])),
        viewport: base.viewport,
      };
      userGrowBlockIdsRef.current.clear();
      coalescedGrowSnapshotBlockRef.current = null;
      ephemeralExpandedFrameRef.current = null;
      setEditingBlockId(null);
      commitBlocks(next.blocks);
      commitEdges(next.edges);
      setHistoryVersion((v) => v + 1);
      // Wait out any stale failing save so flushSave does not abort on the old conflict.
      if (inFlight.current) {
        try {
          await inFlight.current;
        } catch {
          // ignore stale in-flight error
        }
      }
      scheduleSave();
      await flushSave();
    } catch {
      setNoticeError(t('notes.save_failed'));
    }
  }, [commitBlocks, commitEdges, flushSave, pageId, scheduleSave, t]);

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
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const width = Math.floor(stageSize.w * dpr);
    const height = Math.floor(stageSize.h * dpr);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, stageSize.w, stageSize.h);

    const style = getComputedStyle(canvas);
    const gridColor = style.getPropertyValue('--ov-border').trim() || 'rgba(128,128,128,0.25)';
    if (paperStyle === 'dots') {
      const step = 24 * viewport.zoom;
      if (step >= 10) {
        ctx.fillStyle = gridColor;
        ctx.globalAlpha = 0.55;
        const offsetX = ((viewport.x % step) + step) % step;
        const offsetY = ((viewport.y % step) + step) % step;
        ctx.beginPath();
        for (let y = offsetY; y < stageSize.h; y += step) {
          for (let x = offsetX; x < stageSize.w; x += step) {
            ctx.moveTo(x + 0.9, y);
            ctx.arc(x, y, 0.9, 0, Math.PI * 2);
          }
        }
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    } else if (paperStyle === 'lines') {
      const step = 28 * viewport.zoom;
      if (step >= 10) {
        ctx.strokeStyle = gridColor;
        ctx.globalAlpha = 0.4;
        ctx.lineWidth = 1;
        const offsetY = ((viewport.y % step) + step) % step;
        ctx.beginPath();
        for (let y = offsetY; y < stageSize.h; y += step) {
          ctx.moveTo(0, Math.round(y) + 0.5);
          ctx.lineTo(stageSize.w, Math.round(y) + 0.5);
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    } else if (paperStyle === 'grid') {
      const step = 28 * viewport.zoom;
      if (step >= 10) {
        ctx.strokeStyle = gridColor;
        ctx.globalAlpha = 0.35;
        ctx.lineWidth = 1;
        const offsetX = ((viewport.x % step) + step) % step;
        const offsetY = ((viewport.y % step) + step) % step;
        ctx.beginPath();
        for (let x = offsetX; x < stageSize.w; x += step) {
          ctx.moveTo(Math.round(x) + 0.5, 0);
          ctx.lineTo(Math.round(x) + 0.5, stageSize.h);
        }
        for (let y = offsetY; y < stageSize.h; y += step) {
          ctx.moveTo(0, Math.round(y) + 0.5);
          ctx.lineTo(stageSize.w, Math.round(y) + 0.5);
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }

    if (spaceGuide) {
      const sy = spaceGuide.y * viewport.zoom + viewport.y;
      const sh = spaceGuide.dy * viewport.zoom;
      if (Math.abs(sh) > 1) {
        ctx.fillStyle = 'rgba(59, 130, 246, 0.1)';
        ctx.fillRect(0, Math.min(sy, sy + sh), stageSize.w, Math.abs(sh));
      }
      ctx.strokeStyle = style.getPropertyValue('--ov-log-info').trim() || '#3b82f6';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(0, sy);
      ctx.lineTo(stageSize.w, sy);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (guides.length > 0) {
      const guideColor = style.getPropertyValue('--ov-log-info').trim() || '#3b82f6';
      ctx.strokeStyle = guideColor;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      for (const g of guides) {
        ctx.beginPath();
        if (g.axis === 'x') {
          const sx = g.pos * viewport.zoom + viewport.x;
          ctx.moveTo(sx, 0);
          ctx.lineTo(sx, stageSize.h);
        } else {
          const sy = g.pos * viewport.zoom + viewport.y;
          ctx.moveTo(0, sy);
          ctx.lineTo(stageSize.w, sy);
        }
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }

    if (marquee) {
      const accent = style.getPropertyValue('--ov-log-info').trim() || '#3b82f6';
      ctx.fillStyle = 'rgba(59, 130, 246, 0.12)';
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1;
      ctx.fillRect(marquee.x, marquee.y, marquee.w, marquee.h);
      ctx.strokeRect(marquee.x, marquee.y, marquee.w, marquee.h);
    }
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

  const handleStageMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button === 1 || spacePressed || toolMode === 'pan') {
      e.preventDefault();
      dragRef.current = {
        kind: 'pan',
        startClientX: e.clientX,
        startClientY: e.clientY,
        startViewport: viewportRef.current,
      };
      return;
    }
    if (e.button !== 0) return;
    if (toolMode === 'shape') {
      e.preventDefault();
      rootRef.current?.focus({ preventScroll: true });
      discardEphemeralBlockIfEmpty();
      setEditingBlockId(null);
      dragRef.current = {
        kind: 'draw_shape',
        startClientX: e.clientX,
        startClientY: e.clientY,
        startViewport: viewportRef.current,
      };
      return;
    }
    if (toolMode === 'insert_space') {
      e.preventDefault();
      const { wy } = screenToWorld(e.clientX, e.clientY);
      const affected = blocksRef.current.filter((b) => b.y >= wy && !isBlockLocked(b.payload_json));
      const origPositions = new Map(affected.map((b) => [b.id, { x: b.x, y: b.y, w: b.w, h: b.h }]));
      const spanningFrames = blocksRef.current.filter(
        (b) => isFrame(b) && !isBlockLocked(b.payload_json) && b.y < wy && b.y + b.h > wy,
      );
      const spanningFrameOrigHeights = new Map(spanningFrames.map((f) => [f.id, f.h]));
      dragRef.current = {
        kind: 'insert_space',
        startClientX: e.clientX,
        startClientY: e.clientY,
        startViewport: viewportRef.current,
        startWorldY: wy,
        blockIds: affected.map((b) => b.id),
        origPositions,
        spanningFrameOrigHeights,
        snapshotTaken: false,
      };
      setSpaceGuide({ y: wy, dy: 0 });
      return;
    }
    if (e.target !== stageRef.current && e.target !== bgCanvasRef.current) return;
    const prevEphemId = ephemeralTextBlockIdRef.current;
    const discardedEphem = discardEphemeralBlockIfEmpty() !== null;
    const discardedId = discardedEphem ? prevEphemId : null;
    const editingBlock = editingBlockId ? blockMap.get(editingBlockId) : undefined;
    const wasEditingText = Boolean(editingBlock && editingBlock.block_type === 'text');
    const vp = viewportRef.current;
    const vx1 = -vp.x / vp.zoom;
    const vy1 = -vp.y / vp.zoom;
    const vx2 = vx1 + stageSize.w / vp.zoom;
    const vy2 = vy1 + stageSize.h / vp.zoom;
    let hasVisibleOtherSelection = false;
    for (const id of selectedBlockIds) {
      if (id === discardedId) continue;
      if (wasEditingText && id === editingBlockId && selectedBlockIds.size <= 1) continue;
      const b = blockMap.get(id);
      if (b && b.x + b.w >= vx1 && b.x <= vx2 && b.y + b.h >= vy1 && b.y <= vy2) {
        hasVisibleOtherSelection = true;
        break;
      }
    }
    const hadSelection =
      selectedEdgeId !== null ||
      hasVisibleOtherSelection ||
      (editingBlockId !== null && editingBlockId !== discardedId && !wasEditingText);
    setEditingBlockId(null);
    setSelectedEdgeId(null);
    if (!e.shiftKey) setSelectedBlockIds(new Set());
    dragRef.current = {
      kind: 'marquee',
      startClientX: e.clientX,
      startClientY: e.clientY,
      startViewport: viewportRef.current,
      additive: e.shiftKey,
      hadSelection,
      moved: false,
    };
  };

  /** Where a drag began on the page, however far the page has moved since. */
  const dragOrigin = (drag: DragState) => {
    const area = stageRef.current?.getBoundingClientRect();
    const { x, y, zoom } = drag.startViewport;
    return {
      wx: (drag.startClientX - (area?.left ?? 0) - x) / zoom,
      wy: (drag.startClientY - (area?.top ?? 0) - y) / zoom,
    };
  };

  const edgePanStep = (drag: DragState) => {
    const area = stageRef.current?.getBoundingClientRect();
    return area && drag.pointer && drag.kind !== 'pan'
      ? edgePanSpeed(
        area,
        { x: drag.startClientX, y: drag.startClientY },
        { x: drag.pointer.clientX, y: drag.pointer.clientY },
      )
      : { x: 0, y: 0 };
  };

  /** Keeps the page moving while the mouse rests near an edge during a drag. */
  const startEdgePan = () => {
    if (edgePanFrame.current !== null) return;
    let last = performance.now();
    const step = (now: number) => {
      edgePanFrame.current = null;
      const drag = dragRef.current;
      const speed = drag ? edgePanStep(drag) : { x: 0, y: 0 };
      if (!drag?.pointer || (!speed.x && !speed.y)) {
        scheduleViewportSave();
        return;
      }
      const seconds = Math.min(50, Math.max(0, now - last)) / 1000;
      last = now;
      commitViewport((vp) => ({ ...vp, x: vp.x - speed.x * seconds, y: vp.y - speed.y * seconds }));
      edgePanFrame.current = window.requestAnimationFrame(step);
      handleStageMouseMoveRef.current(drag.pointer);
    };
    edgePanFrame.current = window.requestAnimationFrame(step);
  };

  const handleStageMouseMove = (e: StagePointer) => {
    lastPointerRef.current = { clientX: e.clientX, clientY: e.clientY };
    const drag = dragRef.current;
    if (drag) {
      drag.pointer = { clientX: e.clientX, clientY: e.clientY, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey };
      const speed = edgePanStep(drag);
      if (speed.x || speed.y) startEdgePan();
    }
    if (!drag) {
      const { wy } = screenToWorld(e.clientX, e.clientY);
      if (toolMode === 'insert_space') {
        setSpaceGuide({ y: wy, dy: 0 });
      }
      return;
    }
    const dxScreen = e.clientX - drag.startClientX;
    const dyScreen = e.clientY - drag.startClientY;

    if (drag.kind === 'draw_shape') {
      if (!drag.moved && Math.hypot(dxScreen, dyScreen) < 6) return;
      drag.moved = true;
      setShapePreview(
        drawnShape(
          dragOrigin(drag),
          screenToWorld(e.clientX, e.clientY),
          isLineShape(shapeKind),
          Boolean(e.shiftKey),
        ),
      );
      return;
    }

    if (drag.kind === 'pan') {
      drag.moved = true;
      commitViewport({
        ...drag.startViewport,
        x: drag.startViewport.x + dxScreen,
        y: drag.startViewport.y + dyScreen,
      });
      return;
    }

    const from = dragOrigin(drag);
    const cur = screenToWorld(e.clientX, e.clientY);
    if (drag.kind === 'insert_space' && drag.origPositions && drag.startWorldY !== undefined) {
      const dyWorld = Math.round((cur.wy - from.wy) / SNAP_GRID) * SNAP_GRID;
      if (!drag.snapshotTaken && Math.abs(dyWorld) > 0) {
        pushHistory();
        drag.snapshotTaken = true;
      }
      setSpaceGuide({ y: drag.startWorldY, dy: dyWorld });
      const now = Date.now();
      commitBlocks((prev) =>
        prev.map((b) => {
          const orig = drag.origPositions?.get(b.id);
          if (orig) return { ...b, y: orig.y + dyWorld, updated_at: now };
          const origFrameH = drag.spanningFrameOrigHeights?.get(b.id);
          if (origFrameH !== undefined) {
            return { ...b, h: Math.max(96, origFrameH + dyWorld), updated_at: now };
          }
          return b;
        }),
      );
      return;
    }

    if (drag.kind === 'marquee') {
      if (!drag.moved && Math.hypot(dxScreen, dyScreen) < 8) {
        return;
      }
      drag.moved = true;
      const { x, y, zoom } = viewportRef.current;
      const start = { sx: from.wx * zoom + x, sy: from.wy * zoom + y };
      setMarquee({
        x: Math.min(start.sx, cur.sx),
        y: Math.min(start.sy, cur.sy),
        w: Math.abs(cur.sx - start.sx),
        h: Math.abs(cur.sy - start.sy),
      });
      return;
    }

    if (drag.kind === 'move' && drag.blockIds && drag.origPositions) {
      if (drag.blockIds.length === 0 || drag.origPositions.size === 0) {
        return;
      }
      if (!drag.moved && Math.hypot(dxScreen, dyScreen) <= 4) {
        return;
      }
      drag.moved = true;
      if (!drag.snapshotTaken) {
        pushHistory();
        drag.snapshotTaken = true;
        const clip = drag.copyOnMove
          ? buildClip(new Set(drag.blockIds), blocksRef.current, edgesRef.current, pageId)
          : null;
        const copied = clip && boundsOf(clip.blocks);
        if (clip && copied) {
          const maxZ = blocksRef.current.reduce((m, b) => Math.max(m, b.z_index), 0);
          const copy = instantiateClip(clip, pageId, { wx: copied.x, wy: copied.y }, maxZ + 1);
          commitBlocks((prev) => [...prev, ...copy.blocks]);
          commitEdges((prev) => [...prev, ...copy.edges]);
          drag.blockIds = copy.blocks.map((b) => b.id);
          drag.origPositions = new Map(
            copy.blocks.map((b) => [b.id, { x: b.x, y: b.y, w: b.w, h: b.h }]),
          );
          setSelectedBlockIds(new Set(drag.blockIds));
        }
      }
      const start = boundsOf([...drag.origPositions.values()]);
      if (!start) return;
      const free = { dx: cur.wx - from.wx, dy: cur.wy - from.wy };
      const delta = e.shiftKey ? constrainToAxis(free.dx, free.dy) : free;
      let nextGuides: SnapGuide[] = [];
      // Ctrl places blocks freely.
      if (!e.ctrlKey) {
        const lockX = Boolean(e.shiftKey) && delta.dx === 0;
        const lockY = Boolean(e.shiftKey) && delta.dy === 0;
        if (!lockX) delta.dx = Math.round((start.x + delta.dx) / SNAP_GRID) * SNAP_GRID - start.x;
        if (!lockY) delta.dy = Math.round((start.y + delta.dy) / SNAP_GRID) * SNAP_GRID - start.y;
        const movingSet = new Set(drag.blockIds);
        const snap = snapToOthers(
          { ...start, x: start.x + delta.dx, y: start.y + delta.dy },
          visibleBlocks.filter((b) => !movingSet.has(b.id)),
          SNAP_THRESHOLD,
        );
        if (!lockX) delta.dx += snap.dx;
        if (!lockY) delta.dy += snap.dy;
        nextGuides = snap.guides.filter((g) => (g.axis === 'x' ? !lockX : !lockY));
      }
      const now = Date.now();
      const nextBlocks = blocksRef.current.map((b) => {
        const orig = drag.origPositions?.get(b.id);
        return orig
          ? { ...b, x: orig.x + delta.dx, y: orig.y + delta.dy, updated_at: now }
          : b;
      });
      blocksRef.current = nextBlocks;
      setBlocks(nextBlocks);
      setGuides(nextGuides);
      return;
    }

    if (drag.kind === 'resize' && drag.blockIds?.[0] && drag.origPositions) {
      const targetId = drag.blockIds[0];
      markUserGrowBlock(targetId);
      if (!drag.snapshotTaken) {
        pushHistory();
        drag.snapshotTaken = true;
        coalescedGrowSnapshotBlockRef.current = targetId;
      }
      const orig = drag.origPositions.get(targetId);
      if (!orig) return;
      const targetBlock = blocksRef.current.find((b) => b.id === targetId);
      const handle = drag.resizeHandle ?? 'se';
      const isText = targetBlock?.block_type === 'text';
      // Pictures keep their proportions unless Shift is held. Other blocks do so with Shift.
      const aspect = drag.aspectRatio
        ? e.shiftKey ? null : drag.aspectRatio
        : e.shiftKey && !isText ? orig.w / orig.h : null;
      const isShape = targetBlock?.block_type === 'shape';
      const minH = isShape ? 24 : isText ? 44 : drag.aspectRatio ? 80 : 96;
      const next = resizeRect(orig, handle, cur.wx - from.wx, cur.wy - from.wy, {
        minW: isShape ? 24 : drag.aspectRatio ? 120 : 160,
        minH: /[ns]/.test(handle) ? minH : Math.min(minH, orig.h),
        grid: e.ctrlKey ? 0 : SNAP_GRID,
        aspect,
      });
      commitBlocks((prev) =>
        prev.map((b) => (b.id === targetId ? { ...b, ...next, updated_at: Date.now() } : b)),
      );
      return;
    }

    if (drag.kind === 'line_end' && drag.lineEnd) {
      const target = e.ctrlKey
        ? cur
        : {
            wx: Math.round(cur.wx / SNAP_GRID) * SNAP_GRID,
            wy: Math.round(cur.wy / SNAP_GRID) * SNAP_GRID,
          };
      const drawn = drawnShape(drag.lineEnd.fixed, target, true, Boolean(e.shiftKey));
      const nextFrom = drag.lineEnd.end === 'to' ? drawn.from : drawn.to;
      const nextTo = drag.lineEnd.end === 'to' ? drawn.to : drawn.from;
      if (!drag.snapshotTaken) {
        pushHistory();
        drag.snapshotTaken = true;
      }
      const targetId = drag.lineEnd.blockId;
      commitBlocks((prev) =>
        prev.map((b) =>
          b.id === targetId
            ? {
                ...b,
                x: drawn.box.x,
                y: drawn.box.y,
                w: drawn.box.w,
                h: drawn.box.h,
                payload_json: patchJson(b.payload_json, { from: nextFrom, to: nextTo }),
                updated_at: Date.now(),
              }
            : b,
        ),
      );
      return;
    }

    if (drag.kind === 'edge' && drag.fromBlockId) {
      const source = blockMap.get(drag.fromBlockId);
      if (!source) return;
      const snapRadius = 14 * Math.min(2, 1 / viewportRef.current.zoom);
      const candidates = spatialRef.current
        .queryRect({
          x: cur.wx - snapRadius,
          y: cur.wy - snapRadius,
          w: snapRadius * 2,
          h: snapRadius * 2,
        })
        .map((id) => blockMap.get(id))
        .filter((b): b is CanvasBlockDto => Boolean(b));
      const fallbackOrigin = drag.fromPort
        ? portPoint(source, drag.fromPort)
        : { x: source.x + source.w / 2, y: source.y + source.h / 2 };
      const hit = resolveEdgeDropTarget({
        point: { x: cur.wx, y: cur.wy },
        candidates,
        excludeBlockId: source.id,
        sourceBlock: source,
        snapRadius,
        compareOrder: (a, b) => spatialRef.current.compare(b, a),
        fallbackOrigin,
      });
      const effectiveFromPort: PortSide =
        drag.fromPort ?? nearestPortSide(hit ? hit.point : { x: cur.wx, y: cur.wy }, source);
      const p1 = portPoint(source, effectiveFromPort);
      const endPt = hit ? hit.point : { x: cur.wx, y: cur.wy };
      drag.curWorldX = cur.wx;
      drag.curWorldY = cur.wy;
      if (drag.reconnect?.end === 'from') {
        setEdgePreview({
          x1: endPt.x,
          y1: endPt.y,
          x2: p1.x,
          y2: p1.y,
          fromPort: hit?.port ?? OPPOSITE_SIDE[effectiveFromPort],
          toPort: effectiveFromPort,
          curve: drag.reconnect.curve,
          target: hit ? { block: hit.block, port: hit.port } : undefined,
          reconnectEdgeId: drag.reconnect.edgeId,
        });
      } else {
        setEdgePreview({
          x1: p1.x,
          y1: p1.y,
          x2: endPt.x,
          y2: endPt.y,
          fromPort: effectiveFromPort,
          toPort: hit?.port,
          curve: drag.reconnect?.curve ?? 'bezier',
          target: hit ? { block: hit.block, port: hit.port } : undefined,
          reconnectEdgeId: drag.reconnect?.edgeId,
        });
      }
    }
  };

  const handleStageMouseUp = (e: StagePointer) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;

    if (drag.kind === 'pan') {
      if (drag.moved) scheduleViewportSave();
      return;
    }

    if (drag.kind === 'draw_shape') {
      const start = dragOrigin(drag);
      const line = isLineShape(shapeKind);
      // A click places one of a usual size. The last move may not have been rendered yet, so
      // the shape is worked out from where the mouse was released, not from the preview.
      const drawn = drag.moved
        ? drawnShape(start, screenToWorld(e.clientX, e.clientY), line, Boolean(e.shiftKey))
        : drawnShape(start, { wx: start.wx + 160, wy: start.wy + (line ? 0 : 96) }, line, false);
      insertBlock(
        'shape',
        {
          kind: shapeKind,
          text: '',
          color: 'default',
          filled: false,
          ...(line ? { from: drawn.from, to: drawn.to } : {}),
        },
        { wx: drawn.box.x, wy: drawn.box.y, w: drawn.box.w, h: drawn.box.h },
      );
      setShapePreview(null);
      setToolMode('select');
      return;
    }

    if (drag.kind === 'insert_space') {
      setSpaceGuide(null);
      if (drag.snapshotTaken) scheduleSave();
      return;
    }

    if (drag.kind === 'marquee') {
      const start = dragOrigin(drag);
      const end = screenToWorld(e.clientX, e.clientY);
      const dragDist = Math.hypot(end.wx - start.wx, end.wy - start.wy) * viewportRef.current.zoom;
      if (drag.moved && dragDist >= 8) {
        const area = {
          x: Math.min(start.wx, end.wx),
          y: Math.min(start.wy, end.wy),
          w: Math.abs(end.wx - start.wx),
          h: Math.abs(end.wy - start.wy),
        };
        // A selection drawn inside a frame is about its contents, not the frame.
        const hits = spatialRef.current.queryRect(area).filter((id) => {
          const hit = blockMap.get(id);
          return hit && (!isFrame(hit) || rectContains(area, hit));
        });
        if (drag.additive) {
          setSelectedBlockIds((prev) => new Set([...prev, ...hits]));
        } else {
          setSelectedBlockIds(new Set(hits));
        }
      } else if (!drag.additive && !connectMode && !drag.hadSelection) {
        const { wx, wy } = screenToWorld(e.clientX, e.clientY);
        if (!enclosingFrameAt(wx, wy, blocksRef.current)) {
          spawnEphemeralTextBlockAt(wx, wy);
        }
      }
      setMarquee(null);
      return;
    }

    if (drag.kind === 'move' || drag.kind === 'resize') {
      setGuides([]);
      if (drag.kind === 'move' && !drag.moved && drag.clickToEditBlockId) {
        editClickPointRef.current = {
          blockId: drag.clickToEditBlockId,
          x: e.clientX,
          y: e.clientY,
        };
        // The other selected blocks would be deleted along with this one after leaving the text.
        setSelectedBlockIds(new Set([drag.clickToEditBlockId]));
        setEditingBlockId(drag.clickToEditBlockId);
      } else if (drag.kind === 'move' && !drag.moved && drag.onClickSelect) {
        setSelectedBlockIds((prev) => new Set(drag.onClickSelect!(prev)));
      } else if (drag.snapshotTaken) {
        scheduleSave();
      }
      return;
    }

    if (drag.kind === 'line_end') {
      if (drag.snapshotTaken) scheduleSave();
      return;
    }

    if (drag.kind === 'edge' && drag.fromBlockId) {
      const cur = screenToWorld(e.clientX, e.clientY);
      const source = blockMap.get(drag.fromBlockId);
      const snapRadius = 14 * Math.min(2, 1 / viewportRef.current.zoom);
      const candidates = spatialRef.current
        .queryRect({
          x: cur.wx - snapRadius,
          y: cur.wy - snapRadius,
          w: snapRadius * 2,
          h: snapRadius * 2,
        })
        .map((id) => blockMap.get(id))
        .filter((b): b is CanvasBlockDto => Boolean(b));
      const fallbackOrigin = source
        ? drag.fromPort
          ? portPoint(source, drag.fromPort)
          : { x: source.x + source.w / 2, y: source.y + source.h / 2 }
        : undefined;
      const hit = source
        ? resolveEdgeDropTarget({
            point: { x: cur.wx, y: cur.wy },
            candidates,
            excludeBlockId: source.id,
            sourceBlock: source,
            snapRadius,
            compareOrder: (a, b) => spatialRef.current.compare(b, a),
            fallbackOrigin,
          })
        : null;
      const origin = dragOrigin(drag);
      const movedPx =
        Math.hypot(cur.wx - origin.wx, cur.wy - origin.wy) * viewportRef.current.zoom;
      const farEnough = movedPx >= 24;
      if (drag.reconnect) {
        const { edgeId, end, origBlockId, origPort } = drag.reconnect;
        const changed = Boolean(hit && (hit.block.id !== origBlockId || hit.port !== origPort));
        if (hit && source && hit.block.id !== source.id && movedPx >= (changed ? 8 : 24)) {
          const curEdge = edgesRef.current.find((ed) => ed.id === edgeId);
          if (curEdge) {
            const nextFromId = end === 'from' ? hit.block.id : curEdge.from_block_id;
            const nextToId = end === 'to' ? hit.block.id : curEdge.to_block_id;
            const nextFromPort = end === 'from' ? hit.port : curEdge.from_port;
            const nextToPort = end === 'to' ? hit.port : curEdge.to_port;
            const duplicate = edgesRef.current.find(
              (ed) =>
                ed.id !== edgeId &&
                ed.from_block_id === nextFromId &&
                ed.to_block_id === nextToId &&
                ed.from_port === nextFromPort &&
                ed.to_port === nextToPort,
            );
            if (duplicate) {
              setSelectedEdgeId(duplicate.id);
              setEdgePreview(null);
              return;
            }
          }
          pushHistory();
          commitEdges((prev) =>
            prev.map((ed) =>
              ed.id === edgeId
                ? {
                    ...ed,
                    ...(end === 'to'
                      ? { to_block_id: hit.block.id, to_port: hit.port }
                      : { from_block_id: hit.block.id, from_port: hit.port }),
                    updated_at: Date.now(),
                  }
                : ed,
            ),
          );
          scheduleSave();
        }
        setEdgePreview(null);
        return;
      }
      if (!hit && farEnough) {
        // Dropped on the page: continue the thought in a new note at the end of the line.
        const fromSide = drag.fromPort ?? (source
          ? nearestPortSide({ x: cur.wx, y: cur.wy }, source)
          : 'right');
        const w = 240;
        const h = 44;
        const toSide = OPPOSITE_SIDE[fromSide];
        const noteId = insertBlock('text', { ...newTextPayload(), borderStyle: 'solid' }, {
          wx: toSide === 'left' ? cur.wx : toSide === 'right' ? cur.wx - w : cur.wx - w / 2,
          wy: toSide === 'top' ? cur.wy : toSide === 'bottom' ? cur.wy - h : cur.wy - h / 2,
          w,
          h,
          edit: true,
        });
        commitEdges((prev) => [
          ...prev,
          {
            id: makeId('edg'),
            page_id: pageId,
            from_block_id: drag.fromBlockId!,
            to_block_id: noteId,
            from_port: fromSide,
            to_port: toSide,
            style_json: JSON.stringify({ curve: 'bezier' }),
            label: null,
            updated_at: Date.now(),
          },
        ]);
        setEdgePreview(null);
        return;
      }
      if (hit && hit.block.id !== drag.fromBlockId) {
        const chosenFromPort: PortSide =
          drag.fromPort ?? (source ? nearestPortSide(hit.point, source) : 'right');
        const chosenToPort: PortSide = hit.port;
        // The same line again would lie unseen on top of the first one.
        const same = edgesRef.current.find((ed) =>
          ed.from_block_id === drag.fromBlockId && ed.to_block_id === hit.block.id &&
          ed.from_port === chosenFromPort && ed.to_port === chosenToPort);
        if (same) {
          setSelectedEdgeId(same.id);
          setSelectedBlockIds(new Set());
          setEdgePreview(null);
          return;
        }
        pushHistory();
        const edge: CanvasEdgeDto = {
          id: makeId('edg'),
          page_id: pageId,
          from_block_id: drag.fromBlockId,
          to_block_id: hit.block.id,
          from_port: chosenFromPort,
          to_port: chosenToPort,
          style_json: JSON.stringify({ curve: 'bezier' }),
          label: null,
          updated_at: Date.now(),
        };
        commitEdges((prev) => [...prev, edge]);
        setSelectedEdgeId(edge.id);
        scheduleSave();
      }
      setEdgePreview(null);
    }
  };
  handleStageMouseMoveRef.current = handleStageMouseMove;
  handleStageMouseUpRef.current = handleStageMouseUp;

  const cancelActiveDrag = useCallback((): boolean => {
    const drag = dragRef.current;
    if (!drag) return false;
    dragRef.current = null;
    setGuides([]);
    setSpaceGuide(null);
    setMarquee(null);
    setEdgePreview(null);
    setShapePreview(null);
    if (drag.kind === 'pan') {
      commitViewport(drag.startViewport);
    } else if (drag.snapshotTaken) {
      const prev = historyRef.current.discardLast();
      if (prev) {
        commitBlocks(prev.blocks);
        commitEdges(prev.edges);
        const validIds = new Set(prev.blocks.map((b) => b.id));
        setSelectedBlockIds((cur) => {
          const next = new Set([...cur].filter((id) => validIds.has(id)));
          return next.size === cur.size ? cur : next;
        });
        setHistoryVersion((v) => v + 1);
      }
    }
    return true;
  }, [commitBlocks, commitEdges, commitViewport]);

  useEffect(() => () => {
    if (edgePanFrame.current !== null) window.cancelAnimationFrame(edgePanFrame.current);
  }, []);

  // Release drags cleanly even when mouse is released outside the stage or window blurs.
  useEffect(() => {
    const onWinMove = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      if (ev.target instanceof Node && stageRef.current?.contains(ev.target)) return;
      handleStageMouseMoveRef.current(ev);
    };
    const onWinUp = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      handleStageMouseUpRef.current(ev);
    };
    const onWinKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && dragRef.current) {
        ev.preventDefault();
        ev.stopPropagation();
        cancelActiveDrag();
      }
    };
    const onWinBlur = () => {
      setSpacePressed(false);
      const drag = dragRef.current;
      if (drag) {
        dragRef.current = null;
        if (drag.snapshotTaken) scheduleSave();
        if (drag.kind === 'pan' && drag.moved) scheduleViewportSave();
        setGuides([]);
        setSpaceGuide(null);
        setMarquee(null);
        setEdgePreview(null);
        setShapePreview(null);
      }
    };
    const onWinKeyUp = (ev: KeyboardEvent) => {
      if (ev.code === 'Space') setSpacePressed(false);
    };
    window.addEventListener('mousemove', onWinMove);
    window.addEventListener('mouseup', onWinUp);
    window.addEventListener('keydown', onWinKeyDown, true);
    window.addEventListener('blur', onWinBlur);
    window.addEventListener('keyup', onWinKeyUp);
    return () => {
      window.removeEventListener('mousemove', onWinMove);
      window.removeEventListener('mouseup', onWinUp);
      window.removeEventListener('keydown', onWinKeyDown, true);
      window.removeEventListener('blur', onWinBlur);
      window.removeEventListener('keyup', onWinKeyUp);
    };
  }, [cancelActiveDrag, scheduleSave, scheduleViewportSave]);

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
    const { wx, wy } = screenToWorld(e.clientX, e.clientY);

    // Target 1: Right-click on a canvas block.
    const blockEl = target?.closest?.('[data-block-id]') as HTMLElement | null;
    const blockId = blockEl?.dataset.blockId;
    if (blockId) {
      const block = blocksRef.current.find((b) => b.id === blockId);
      if (block) {
        if (!selectedBlockIds.has(block.id)) {
          setSelectedBlockIds(new Set([block.id]));
          setSelectedEdgeId(null);
        }
        const items: Parameters<typeof contributeContextMenuItems>[0] = [];
        const currentlyLocked = isBlockLocked(block.payload_json);
        // A right-click inside a multi-selection acts on all of it.
        const targetIds: ReadonlySet<string> = selectedBlockIds.has(block.id)
          ? new Set(selectedBlockIds)
          : new Set([block.id]);
        const restack = (toFront: boolean) => {
          const targets = blocksRef.current
            .filter((b) => targetIds.has(b.id))
            .sort((a, b) => a.z_index - b.z_index);
          const zs = blocksRef.current.map((b) => b.z_index);
          const base = toFront ? Math.max(0, ...zs) + 1 : Math.min(0, ...zs) - targets.length;
          const nextZ = new Map(targets.map((b, i) => [b.id, base + i]));
          pushHistory();
          commitBlocks((prev) =>
            prev.map((b) => (nextZ.has(b.id) ? { ...b, z_index: nextZ.get(b.id)! } : b)),
          );
          scheduleSave();
        };
        if (targetIds.size === 1 && !currentlyLocked && blockSupportsInlineEdit(block.block_type)) {
          items.push({
            id: 'canvas-block-edit',
            label: t('explorer.action_edit'),
            objectOnly: true,
            run: () => {
              setSelectedBlockIds(new Set([block.id]));
              setEditingBlockId(block.id);
            },
          });
        }
        items.push(
          {
            id: 'canvas-block-copy',
            label: t('notes.ctx_copy'),
            objectOnly: true,
            run: () => copyFromMenu('copy'),
          },
          {
            id: 'canvas-block-cut',
            label: t('notes.ctx_cut'),
            objectOnly: true,
            run: () => copyFromMenu('cut'),
          },
          {
            id: 'canvas-block-frame',
            label: t('notes.ctx_group_frame'),
            objectOnly: true,
            run: () => addFrame(targetIds),
          },
        );
        if (hasStyle(block)) {
          items.push({
            id: 'canvas-block-copy-style',
            label: t('notes.ctx_copy_style'),
            objectOnly: true,
            run: () => copyStyle(block, { connected: connectedBlockIds.has(block.id) }),
          });
        }
        if (blocksRef.current.some((b) => targetIds.has(b.id) && applyCopiedStyle(b))) {
          items.push({
            id: 'canvas-block-paste-style',
            label: t('notes.ctx_paste_style'),
            objectOnly: true,
            run: () => pasteStyle(targetIds),
          });
        }
        items.push({
          id: 'canvas-block-duplicate',
          label: t('notes.ctx_duplicate'),
          objectOnly: true,
          run: () => duplicateBlocks(targetIds),
        });
        items.push({
          id: 'canvas-block-front',
          label: t('notes.ctx_bring_front'),
          objectOnly: true,
          run: () => restack(true),
        });
        items.push({
          id: 'canvas-block-back',
          label: t('notes.ctx_send_back'),
          objectOnly: true,
          run: () => restack(false),
        });
        items.push({
          id: 'canvas-block-lock',
          label: t(currentlyLocked ? 'notes.ctx_unlock' : 'notes.ctx_lock'),
          objectOnly: true,
          run: () => {
            pushHistory();
            commitBlocks((prev) =>
              prev.map((b) =>
                targetIds.has(b.id)
                  ? {
                      ...b,
                      payload_json: withBlockLocked(b.payload_json, !currentlyLocked),
                      updated_at: Date.now(),
                    }
                  : b,
              ),
            );
            scheduleSave();
          },
        });
        if (targetIds.size === 1 && block.block_type === 'text') {
          items.push({
            id: 'canvas-block-export',
            label: t('notes.export_to_file'),
            objectOnly: true,
            run: () => {
              void handleExportTextBlockToFile(parseTextPayload(block.payload_json).doc);
            },
          });
        }
        if (!currentlyLocked) {
          items.push({
            id: 'canvas-block-delete',
            label: t('notes.delete'),
            objectOnly: true,
            run: () => deleteBlocks(targetIds),
          });
        }
        contributeContextMenuItems(items);
        return;
      }
    }

    // Target 2: Right-click on a connector edge.
    const edgeEl = target?.closest?.('[data-edge-id]') as HTMLElement | null;
    const edgeId = edgeEl?.dataset.edgeId;
    if (edgeId) {
      const edge = edgesRef.current.find((ed) => ed.id === edgeId);
      if (edge) {
        setSelectedEdgeId(edge.id);
        setSelectedBlockIds(new Set());
        const curveGroup = { id: 'edge-curve', label: t('notes.ctx_edge_curve') };
        const setCurve = (curve: EdgeCurveKind) => {
          pushHistory();
          commitEdges((prev) =>
            prev.map((ed) =>
              ed.id === edge.id ? { ...ed, style_json: patchJson(ed.style_json, { curve }) } : ed,
            ),
          );
          scheduleSave();
        };
        contributeContextMenuItems([
          { id: 'edge-curve-bezier', label: t('notes.edge_bezier'), group: curveGroup, objectOnly: true, run: () => setCurve('bezier') },
          { id: 'edge-curve-straight', label: t('notes.edge_straight'), group: curveGroup, objectOnly: true, run: () => setCurve('straight') },
          { id: 'edge-curve-step', label: t('notes.edge_step'), group: curveGroup, objectOnly: true, run: () => setCurve('step') },
          {
            id: 'edge-delete',
            label: t('notes.ctx_edge_delete'),
            objectOnly: true,
            run: () => {
              pushHistory();
              commitEdges((prev) => prev.filter((ed) => ed.id !== edge.id));
              setSelectedEdgeId(null);
              scheduleSave();
            },
          },
        ]);
        return;
      }
    }

    // Target 3: Empty canvas stage — spawn new items right at the right-click coordinates.
    activeAnchorRef.current = { wx, wy, seq: 0 };
    contributeContextMenuItems([
      {
        id: 'canvas-paste-here',
        label: t('notes.ctx_paste_here'),
        run: () => {
          trackImport((async () => {
            try {
              let html = '';
              if (typeof navigator.clipboard?.read === 'function') {
                const items = await readClipboard(() => navigator.clipboard.read());
                for (const item of items) {
                  const read = async (type: string) =>
                    item.types.includes(type) ? (await item.getType(type)).text() : '';
                  html ||= await read('text/html');
                  const imgType = item.types.find((tp) => tp.startsWith('image/'));
                  if (imgType && !hasReadableText(html, await read('text/plain'))) {
                    const blob = await item.getType(imgType);
                    const buf = await blob.arrayBuffer();
                    const bytes = new Uint8Array(buf);
                    const dims = await probeImageDimensions(bytes, imgType);
                    const box = dims ? fitImageInitialBox(dims.w, dims.h) : { w: 360, h: 240 };
                    await ingestRawMediaBlob(bytes, imgType, 'image.png', startBatch({ wx, wy }, 1), {
                      w: box.w,
                      h: box.h,
                      naturalWidth: dims?.w,
                      naturalHeight: dims?.h,
                    });
                    return;
                  }
                }
              }
              if (typeof navigator.clipboard?.readText === 'function') {
                const text = await readClipboard(() => navigator.clipboard.readText());
                const clip = recallCopy(text);
                if (clip) {
                  await insertClip(clip, { wx, wy });
                  return;
                }
                if (!text.trim()) {
                  setNoticeError(t('notes.paste_failed'));
                  return;
                }
                pasteText(text, html, { wx, wy });
              } else {
                setNoticeError(t('notes.paste_failed'));
              }
            } catch {
              setNoticeError(t('notes.paste_failed'));
            }
          })());
        },
      },
      {
        id: 'canvas-add-text',
        label: t('notes.new_text_block'),
        run: () => createTextBlockAt(wx, wy, undefined, { ephemeral: true, added: true }),
      },
      {
        id: 'canvas-add-frame',
        label: t('notes.add_frame'),
        run: () => addFrame(null, { wx, wy }),
      },
      {
        id: 'canvas-add-table',
        label: t('notes.add_table'),
        run: () => addTable({ wx, wy }),
      },
      {
        id: 'canvas-add-link',
        label: t('notes.insert_link'),
        run: () =>
          insertBlock(
            'link',
            { url: '', title: '', note: '' },
            { wx, wy, w: 280, h: 148, edit: true, ephemeral: true },
          ),
      },
      {
        id: 'canvas-add-media',
        label: t('notes.insert_media'),
        run: () => trackImport(handleImportPickedFiles({ wx, wy })),
      },
    ]);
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

  const handleExportTextBlockToFile = useCallback(
    async (doc: NoteDoc) => {
      try {
        const imageNote = t('notes.image_not_included');
        const saved = await exportTextFile('note.md', (targetUri) => {
          const lower = targetUri.split(/[?#]/)[0]?.toLowerCase() ?? '';
          // A file saved on its own cannot carry pictures.
          return lower.endsWith('.md') || lower.endsWith('.markdown')
            ? docToMarkdown(doc, (_, alt) => [`[${imageNote}]`, alt].filter(Boolean).join(' '))
            : docToText(doc, { links: true, imageNote });
        });
        if (!saved) return;
        if (saved.status !== 'saved') {
          setNoticeError(t('notes.save_failed'));
          return;
        }
        onEditUri?.(saved.uri, undefined, { forceReload: true });
      } catch {
        setNoticeError(t('notes.save_failed'));
      }
    },
    [onEditUri, t],
  );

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

  const handleExportOvnote = useCallback(async () => {
    setNoticeError(null);
    setNoticeInfo(null);
    try {
      if (!(await flushAfterImports())) return;
      const targetUri = await notesClient.pickExportOvnoteUri(
        `${pageTitleRef.current}.ovnote`,
      );
      if (!targetUri) return;
      const res = await notesClient.exportOvnote({
        scope: 'page',
        targetId: pageId,
        outputUri: targetUri,
      });
      const { text, incomplete } = exportSummary(t, res);
      (incomplete ? setNoticeError : setNoticeInfo)(text);
    } catch {
      setNoticeError(t('notes.export_failed'));
    }
  }, [flushAfterImports, pageId, t]);

  const handleExportMarkdownDir = useCallback(async () => {
    setNoticeError(null);
    setNoticeInfo(null);
    try {
      if (!(await flushAfterImports())) return;
      const dirUri = await systemClient.pickDirectoryUri();
      if (!dirUri) return;
      const res = await notesClient.exportMarkdownDir({
        scope: 'page',
        targetId: pageId,
        outputDirUri: dirUri,
      });
      const { text, incomplete } = exportSummary(t, res);
      (incomplete ? setNoticeError : setNoticeInfo)(text);
    } catch {
      setNoticeError(t('notes.export_failed'));
    }
  }, [flushAfterImports, pageId, t]);

  /** Mounts every block without selection marks, then hands the page over as a scene. */
  const withScene = useCallback(async (use: (scene: Scene) => Promise<void> | void) => {
    if (sceneBusy.current) return;
    if (imports.current.size && !(await flushAfterImports())) return;
    if (sceneBusy.current) return;
    discardEphemeralBlockIfEmpty();
    const bounds = boundsOf(blocksRef.current);
    if (!bounds) {
      setNoticeError(t('notes.export_empty'));
      return;
    }
    setNoticeError(null);
    setNoticeInfo(null);
    setEditingBlockId(null);
    setSelectedBlockIds(new Set());
    setSelectedEdgeId(null);
    sceneBusy.current = true;
    const start = performance.now();
    setCapturing(true);
    try {
      // Two frames: one to mount the blocks, one for text to settle on its height.
      for (let i = 0; i < 2; i += 1) {
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
      }
      if (!worldRef.current) return;
      const scene = await buildScene(worldRef.current, boundsOf(blocksRef.current) ?? bounds);
      measureExport('scene', start);
      // The clone owns the snapshot now. Stop rendering offscreen blocks during encoding.
      setCapturing(false);
      await use(scene);
    } catch {
      setNoticeError(t('notes.export_failed'));
    } finally {
      sceneBusy.current = false;
      setCapturing(false);
    }
  }, [discardEphemeralBlockIfEmpty, flushAfterImports, t]);

  const handleExportPng = useCallback(
    () =>
      withScene(async (scene) => {
        const png = await sceneToPng(scene, stageRef.current!);
        const dirUri = await systemClient.pickDirectoryUri();
        if (!dirUri) return;
        // A file of the same name is kept, the new one gets a number.
        const start = performance.now();
        const saved = await saveSnapshotToActiveDir(
          dirUri,
          exportFileName(pageTitleRef.current),
          png,
        );
        measureExport('save', start);
        if (scene.missingImages) {
          setNoticeError(t('notes.export_incomplete', { missing: scene.missingImages }));
        } else {
          setNoticeInfo(t('notes.export_png_success', { name: fileDisplayName(saved) }));
        }
      }),
    [t, withScene],
  );

  const handlePrint = useCallback(
    () =>
      withScene((scene) => {
        if (scene.missingImages) setNoticeError(t('notes.export_incomplete', { missing: scene.missingImages }));
        const sheet = mountPrintScene(scene, docId);
        printReaderArticle('canvas', window, docId, () => sheet.remove());
      }),
    [docId, t, withScene],
  );

  // Register unified shell controllers so View menu Zoom, File menu Save,
  // Command Palette, and shortcuts (e.g. Ctrl+F from sidebar) work natively.
  useEffect(() => {
    if (docId === undefined) return;
    const openFind = () => {
      setSearchOpen(true);
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus({ preventScroll: true });
        searchInputRef.current?.select();
      });
    };
    const unregFit = registerViewportFitController(docId, {
      fitPage: fitView,
      fitLabelKeys: { fit_page: 'notes.fit_view' },
      zoomIn: () => zoomAt(viewportRef.current.zoom * 1.2),
      zoomOut: () => zoomAt(viewportRef.current.zoom / 1.2),
      resetZoom: () => zoomAt(1),
      getZoomLabel: () => `${Math.round(viewportRef.current.zoom * 100)}%`,
      toggleFind: openFind,
      print: () => void handlePrint(),
    });
    const unregKey = registerDocumentKeyHandler(docId, (e, ctx) => {
      if (e.defaultPrevented || e.isComposing) return false;
      if (e.key === 'F3' && searchOpen && !e.ctrlKey && !e.metaKey && !e.altKey && searchMatches.length > 0) {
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
            if (e.shiftKey) handleRedo();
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
      ...(selectedBlockIds.size ? [{
        id: 'canvas.zoom_to_selection',
        label: t('notes.zoom_to_selection'),
        shortcut: 'Shift+2',
        group: t('shortcuts.group_canvas'),
        run: zoomToSelection,
      }] : []),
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
      unregFit();
      unregKey();
      unregCmd();
    };
  }, [
    addFrame,
    addTable,
    addTextFromAction,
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
    searchIndex,
    searchMatches,
    searchOpen,
    selectedBlockIds,
    selectedEdgeId,
    t,
    zoomAt,
    zoomToSelection,
  ]);

  // Read when an event happens, so that a new selection does not give every block new callbacks.
  const blockActions = {
    appendInlineImage, beginBlockDrag, beginLineEndDrag, beginResize, handleImportPickedFiles, insertBlock, linkCardToFile, updateBlockPayload,
  };
  const live = useRef(blockActions);
  live.current = blockActions;

  const renderContent = useCallback((
    { block, selected, editing, isEphemeralEmpty, suppressPlaceholder }: Omit<BlockContentProps, 'render'>,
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

  const renderBlock = useCallback<RenderBlock>((block, state, hovered, onHover) => {
    const { selected, alone, editing, connecting, connected, searchMatch, mediaKey } = state;
    const locked = isBlockLocked(block.payload_json);
    const isTextBlock = block.block_type === 'text';
    const isImageBlock = block.block_type === 'image';
    const textPayload = isTextBlock ? parseTextPayload(block.payload_json) : null;
    const textBg = textPayload?.bg ?? 'default';
    const effectiveBorderStyle = textPayload
      ? effectiveTextBorderStyle(textPayload, connected)
      : 'none';
    const hasTextBorder = Boolean(isTextBlock && effectiveBorderStyle !== 'none');
    const textSharp = Boolean(isTextBlock && textPayload?.cornerStyle === 'sharp');
    const isEmptyBlankNote = Boolean(
      isTextBlock &&
        editing &&
        textBg === 'default' &&
        !hasTextBorder &&
        textPayload?.doc.content.length === 0,
    );
    const emptyClearance = isEmptyBlankNote
      ? analyzeEmptyTextClearance(block, blocksRef.current)
      : null;
    const isShapeBlock = block.block_type === 'shape';
    const isTableBlock = block.block_type === 'table';
    const isLine = isShapeBlock && isLineShape(parseShapePayload(block.payload_json).kind);
    const borderlessRest =
      (isTextBlock && textBg === 'default' && !hasTextBorder) || isImageBlock || isShapeBlock;
    // Hovering a picture must not cover it with grips.
    const grips = !locked && (selected || editing || (hovered && !isImageBlock));
    const ports = (selected && !editing) || connecting;
    if (isFrame(block)) {
      return (
        <CanvasFrame
          key={block.id}
          block={block}
          selected={selected}
          editing={editing}
          locked={locked}
          searchMatch={searchMatch}
          onDragStart={(ev) => live.current.beginBlockDrag(ev, block)}
          onStartEdit={() => {
            setSelectedBlockIds(new Set([block.id]));
            setEditingBlockId(block.id);
          }}
          onChangeTitle={(title) =>
            live.current.updateBlockPayload(block.id, patchJson(block.payload_json, { title }))
          }
          onExitEdit={() => setEditingBlockId((cur) => (cur === block.id ? null : cur))}
        >
          {alone && !locked && (
            <CanvasResizeHandles
              handles={RESIZE_HANDLES}
              onStart={(ev, handle) => live.current.beginResize(ev, block, handle)}
            />
          )}
          {ports && <CanvasPorts block={block} onStart={(ev, side) => beginConnect(ev, block, side)} />}
        </CanvasFrame>
      );
    }
    const testId = KNOWN_BLOCK_TYPES.has(block.block_type)
      ? `canvas-block-${block.block_type}`
      : 'canvas-block-unknown';

    return (
      <div
        key={block.id}
        data-testid={testId}
        data-block-id={block.id}
        data-search-match={searchMatch}
        onMouseEnter={() => onHover(true)}
        onMouseLeave={() => onHover(false)}
        onMouseDown={(ev) => live.current.beginBlockDrag(ev, block)}
        onDoubleClick={(ev) => {
          ev.stopPropagation();
          if (!isLine && !locked && blockSupportsInlineEdit(block.block_type)) {
            setEditingBlockId(block.id);
            setSelectedBlockIds(new Set([block.id]));
          }
        }}
        style={
          isTextBlock
            ? {
                position: 'absolute',
                left: block.x,
                top: block.y,
                width: emptyClearance ? emptyClearance.visualWidth : block.w,
                minHeight:
                  textPayload?.verticalAlign && textPayload.verticalAlign !== 'top'
                    ? Math.max(36, block.h)
                    : 36,
                height: 'auto',
                zIndex: editing ? Math.max(block.z_index, 999) : block.z_index,
                ...(hasTextBorder && !isEmptyBlankNote
                  ? {
                      borderStyle: effectiveBorderStyle,
                      borderWidth: strokeWidthToPx(textPayload!.borderWidth ?? 'thin'),
                      borderColor: selected
                        ? 'var(--ov-log-info)'
                        : canvasColor(textPayload!.borderColor ?? 'default', 'var(--ov-border)'),
                    }
                  : {}),
              }
            : {
                position: 'absolute',
                left: block.x,
                top: block.y,
                width: block.w,
                height: block.h,
                zIndex: block.z_index,
              }
        }
        className={`group flex flex-col border ${
          // Only the line itself or the visible picture takes the mouse, not transparent margins around it.
          isLine || isImageBlock ? 'pointer-events-none' : 'pointer-events-auto'
        } ${isImageBlock ? 'select-none' : ''} ${
          !editing && !locked && !isLine && !isImageBlock ? 'cursor-grab active:cursor-grabbing' : ''
        } ${
          isEmptyBlankNote
            ? 'rounded-lg border-transparent bg-transparent shadow-none'
            : isTextBlock && editing
              ? textBg === 'default' && !hasTextBorder
                ? `${textSharp ? 'rounded-none' : 'rounded-lg'} border-[var(--ov-border-subtle)] bg-transparent shadow-none`
                : `${textSharp ? 'rounded-none' : 'rounded-xl'} ${hasTextBorder ? 'border-[var(--ov-border)]/80 bg-[var(--ov-surface)]/95' : 'border-[var(--ov-border)]/60 bg-[var(--ov-surface)]/40'} shadow-xs`
              : selected
                ? isLine
                  ? 'border-transparent bg-transparent shadow-none'
                  : isImageBlock || isShapeBlock
                    ? 'rounded-lg border-[var(--ov-log-info)]/70 bg-transparent shadow-none'
                    : `${textSharp ? 'rounded-none' : 'rounded-xl'} border-[var(--ov-log-info)]/70 bg-[var(--ov-surface)]/95 shadow-sm`
                : searchMatch
                  ? `${textSharp ? 'rounded-none' : 'rounded-xl'} border-[var(--ov-log-warn)] bg-[var(--ov-surface)] shadow-sm ring-1 ring-[var(--ov-log-warn)]`
                  : borderlessRest
                    ? isTextBlock
                      ? `${textSharp ? 'rounded-none' : 'rounded-lg'} border-transparent bg-transparent shadow-none hover:border-[var(--ov-border-subtle)]`
                      : 'rounded-lg border-transparent bg-transparent shadow-none hover:border-[var(--ov-border)]/60'
                    : `${textSharp ? 'rounded-none' : 'rounded-xl'} border-[var(--ov-border)]/80 bg-[var(--ov-surface)] shadow-xs`
        }`}
      >
        {locked && (
          <span
            data-testid="canvas-block-lock-badge"
            aria-label={t('notes.locked_badge')}
            title={t('notes.locked_badge')}
            className={`pointer-events-none absolute -top-2.5 end-1.5 z-10 inline-flex h-5 w-5 items-center justify-center rounded-full border border-[var(--ov-border)] bg-[var(--ov-bg)] text-[var(--ov-muted)] shadow-xs transition-opacity ${
              selected ? 'opacity-100' : 'opacity-70 group-hover:opacity-100'
            }`}
          >
            <IconLock size={11} />
          </span>
        )}
        {!isLine && grips && (
          <button
            type="button"
            data-testid="canvas-block-drag-handle"
            aria-label={t('notes.drag_container')}
            title={t('notes.drag_container')}
            style={{ transformOrigin: '0% 100%', scale: 'var(--canvas-grip-scale, 1)' }}
            onMouseDown={(ev) => {
              ev.preventDefault();
              live.current.beginBlockDrag(ev, block, { forceMove: true });
            }}
            // While it only shows on hover, an invisible strip bridges the gap to the block and the
            // rounded corners. Without it the handle vanished on the way there.
            className={`pointer-events-auto absolute start-1.5 bottom-full mb-1.5 z-10 inline-flex h-5 w-9 cursor-grab items-center justify-center rounded-md border border-[var(--ov-border)] bg-[var(--ov-bg)]/95 text-[var(--ov-muted)] shadow-xs hover:border-[var(--ov-log-info)]/60 hover:text-[var(--ov-fg)] active:cursor-grabbing ${
              selected || editing
                ? ''
                : "before:absolute before:-inset-x-px before:top-[calc(100%-6px)] before:h-[calc(6px+8px/var(--canvas-grip-scale,1))] before:content-['']"
            }`}
          >
            <svg width="14" height="8" viewBox="0 0 14 8" fill="currentColor" aria-hidden="true">
              <circle cx="2" cy="2" r="1.2" />
              <circle cx="7" cy="2" r="1.2" />
              <circle cx="12" cy="2" r="1.2" />
              <circle cx="2" cy="6" r="1.2" />
              <circle cx="7" cy="6" r="1.2" />
              <circle cx="12" cy="6" r="1.2" />
            </svg>
          </button>
        )}
        <div
          key={mediaKey}
          className={
            isTextBlock
              ? 'flex min-h-[32px] min-w-0 flex-1 flex-col rounded-xl'
              : isShapeBlock
                ? 'flex min-h-0 min-w-0 flex-1 flex-col'
                : 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl'
          }
        >
          <CanvasBlockContent
            block={block}
            selected={selected}
            editing={editing}
            isEphemeralEmpty={
              ephemeralTextBlockIdRef.current === block.id && isBlankNote(block.payload_json)
            }
            suppressPlaceholder={Boolean(emptyClearance?.suppressPlaceholder)}
            render={renderContent}
          />
        </div>

        {alone && !editing && !locked && !isLine && (
          <CanvasResizeHandles
            handles={
              isTextBlock
                ? TEXT_RESIZE_HANDLES
                : isTableBlock ? TABLE_RESIZE_HANDLES : BOX_RESIZE_HANDLES
            }
            onStart={(ev, handle) => live.current.beginResize(ev, block, handle)}
          />
        )}

        {isLine && alone && !locked && (() => {
          const sp = parseShapePayload(block.payload_json);
          return (['from', 'to'] as const).map((end) => {
            const pt = sp[end];
            return (
              <div
                key={end}
                role="presentation"
                data-testid={`canvas-line-end-${end}`}
                onMouseDown={(ev) => live.current.beginLineEndDrag(ev, block, end)}
                style={{
                  left: pt.x * block.w,
                  top: pt.y * block.h,
                  transform: 'translate(-50%, -50%) scale(var(--canvas-grip-scale, 1))',
                }}
                className="pointer-events-auto absolute h-3.5 w-3.5 cursor-crosshair rounded-full border-2 border-[var(--ov-log-info)] bg-[var(--ov-bg)] shadow-xs"
              />
            );
          });
        })()}

        {isTextBlock && !isEmptyBlankNote && grips && (
          <div
            role="presentation"
            aria-label={t('notes.resize_width')}
            title={t('notes.resize_width')}
            style={{ scale: 'var(--canvas-grip-scale, 1) 1' }}
            onMouseDown={(ev) => live.current.beginResize(ev, block, 'e')}
            className="group/resize-w absolute top-1 bottom-1 -end-1.5 flex w-3 cursor-ew-resize items-center justify-center"
          >
            <span
              aria-hidden="true"
              className={`h-6 w-[3px] rounded-full bg-[var(--ov-border)] group-hover/resize-w:bg-[var(--ov-log-info)] ${
                editing || selected ? 'opacity-70' : 'opacity-60'
              }`}
            />
          </div>
        )}

        {!isLine && (!isTextBlock || (Boolean(textPayload?.verticalAlign && textPayload.verticalAlign !== 'top') && !editing)) && !isTableBlock && grips && (
          <div
            role="presentation"
            aria-label={t('notes.resize_block')}
            data-testid="canvas-block-resize"
            style={{ transformOrigin: '100% 100%', scale: 'var(--canvas-grip-scale, 1)' }}
            onMouseDown={(ev) => live.current.beginResize(ev, block, 'se')}
            className={`pointer-events-auto absolute bottom-0 end-0 flex h-4 w-4 cursor-nwse-resize items-end justify-end p-0.5 text-[var(--ov-muted)] hover:text-[var(--ov-fg)] ${
              selected ? 'opacity-90' : 'opacity-60'
            }`}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" aria-hidden="true">
              <path d="M9 3 3 9M9 6.5 6.5 9" />
            </svg>
          </div>
        )}

        {/* The middle of each edge starts a connector, even over the text width grip. */}
        {!isLine && ports && <CanvasPorts block={block} onStart={(ev, side) => beginConnect(ev, block, side)} />}
      </div>
    );
  }, [beginConnect, renderContent, t]);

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

      {noticeInfo && !activeError && (
        <div
          role="status"
          data-testid="canvas-notice-info"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-accent-soft)] px-3 py-1 text-xs text-[var(--ov-fg)]"
        >
          <span className="min-w-0 wrap-anywhere">{noticeInfo}</span>
          <button
            type="button"
            onClick={() => setNoticeInfo(null)}
            className="ov-btn-ghost h-5 px-1.5"
          >
            {t('entitlement.close')}
          </button>
        </div>
      )}

      {activeError && (
        <div
          role="alert"
          data-testid="canvas-notice-error"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-log-error-bg)] px-3 py-1 text-xs text-[var(--ov-danger)]"
        >
          <span className="min-w-0 wrap-anywhere">{activeError}</span>
          <button
            type="button"
            onClick={() => {
              setNoticeError(null);
              recorder.clearError();
            }}
            className="ov-btn-ghost h-5 px-1.5"
          >
            {t('entitlement.close')}
          </button>
        </div>
      )}

      {conflict && (
        <div
          role="alert"
          data-testid="canvas-conflict"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-log-error-bg)] px-3 py-1.5 text-xs text-[var(--ov-danger)]"
        >
          <span className="min-w-0 flex-1 basis-60 wrap-anywhere">{t('notes.conflict_notice')}</span>
          <div className="flex min-w-0 flex-wrap gap-1.5">
            <button
              type="button"
              data-testid="canvas-conflict-mine"
              onClick={() => void resolveConflict('mine')}
              className="ov-btn-ghost min-w-0 px-2 py-0.5"
            >
              {t('notes.conflict_keep_mine')}
            </button>
            <button
              type="button"
              data-testid="canvas-conflict-theirs"
              onClick={() => void resolveConflict('theirs')}
              className="ov-btn-ghost min-w-0 px-2 py-0.5"
            >
              {t('notes.conflict_use_theirs')}
            </button>
          </div>
        </div>
      )}

      {!zenMode && (
        <div
          data-testid="canvas-page-header"
          className="flex min-w-0 shrink-0 flex-col gap-0.5 bg-[var(--ov-bg)] px-8 pt-4 pb-2"
        >
          <input
            ref={titleInputRef}
            type="text"
            data-testid="canvas-page-title-input"
            aria-label={t('notes.page_title_placeholder')}
            placeholder={t('notes.page_title_placeholder')}
            value={draftTitle}
            onFocus={() => setTitleEditing(true)}
            onChange={(ev) => setDraftTitle(ev.target.value)}
            onBlur={() => {
              setTitleEditing(false);
              if (skipTitleBlurCommitRef.current) {
                skipTitleBlurCommitRef.current = false;
                return;
              }
              commitTitleRename();
            }}
            onKeyDown={(ev) => {
              if (ev.nativeEvent.isComposing) return;
              if (ev.key === 'Enter') {
                ev.preventDefault();
                skipTitleBlurCommitRef.current = true;
                commitTitleRename();
                ev.currentTarget.blur();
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
              } else if (ev.key === 'Escape') {
                ev.preventDefault();
                ev.stopPropagation();
                skipTitleBlurCommitRef.current = true;
                setDraftTitle(resolvedPageTitle);
                ev.currentTarget.blur();
                rootRef.current?.focus({ preventScroll: true });
              }
            }}
            className="ov-canvas-bare-input min-w-0 w-full max-w-xl bg-transparent text-[24px] font-bold tracking-tight text-[var(--ov-fg)] outline-none placeholder:text-[var(--ov-muted)]/50"
          />
          {pageDateLabel && (
            <span className="text-[11px] text-[var(--ov-muted)]">{pageDateLabel}</span>
          )}
          <div className="mt-1 h-px w-64 max-w-full bg-[var(--ov-border)]/70" aria-hidden="true" />
        </div>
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
          <div
            role="search"
            aria-label={t('notes.search_canvas')}
            data-testid="canvas-search-bar"
            data-canvas-ui-overlay="true"
            onMouseDown={(ev) => ev.stopPropagation()}
            onDoubleClick={(ev) => ev.stopPropagation()}
            onWheel={(ev) => ev.stopPropagation()}
            className="ov-popover absolute end-3 top-3 z-30 flex min-w-0 max-w-[calc(100%-1.5rem)] items-center gap-1 rounded-lg px-2 py-1.5 text-xs shadow-lg"
          >
            <IconSearch size={13} className="shrink-0 text-[var(--ov-muted)]" />
            <input
              ref={searchInputRef}
              type="text"
              data-testid="canvas-search-input"
              aria-label={t('notes.search_placeholder')}
              placeholder={t('notes.search_placeholder')}
              value={searchQuery}
              onChange={(ev) => {
                setSearchQuery(ev.target.value);
                setSearchIndex(0);
              }}
              onKeyDown={(ev) => {
                if (ev.nativeEvent.isComposing) return;
                if (ev.key === 'Enter') {
                  ev.preventDefault();
                  focusSearchMatch(ev.shiftKey ? searchIndex - 1 : searchIndex + 1);
                } else if (ev.key === 'Escape') {
                  ev.preventDefault();
                  ev.stopPropagation();
                  setSearchOpen(false);
                  rootRef.current?.focus({ preventScroll: true });
                }
              }}
              className="ov-input h-6 w-44 min-w-0 px-1.5 text-xs"
            />
            <span
              data-testid="canvas-search-count"
              aria-live="polite"
              className="ov-num min-w-0 truncate px-1 text-[11px] text-[var(--ov-muted)]"
            >
              {normalizedSearchQuery && searchMatches.length === 0
                ? t('notes.search_no_match')
                : searchMatches.length > 0
                  ? `${(searchIndex % searchMatches.length) + 1} / ${searchMatches.length}`
                  : '0 / 0'}
            </span>
            <button
              type="button"
              data-testid="canvas-search-prev"
              aria-label={t('notes.search_prev')}
              title={t('notes.search_prev')}
              disabled={searchMatches.length === 0}
              onClick={() => focusSearchMatch(searchIndex - 1)}
              className="ov-btn-ghost inline-flex h-6 w-6 shrink-0 items-center justify-center px-0! disabled:opacity-40"
            >
              <IconChevronDown size={13} className="rotate-180" />
            </button>
            <button
              type="button"
              data-testid="canvas-search-next"
              aria-label={t('notes.search_next')}
              title={t('notes.search_next')}
              disabled={searchMatches.length === 0}
              onClick={() => focusSearchMatch(searchIndex + 1)}
              className="ov-btn-ghost inline-flex h-6 w-6 shrink-0 items-center justify-center px-0! disabled:opacity-40"
            >
              <IconChevronDown size={13} />
            </button>
            <button
              type="button"
              data-testid="canvas-search-close"
              aria-label={t('entitlement.close')}
              title={t('entitlement.close')}
              onClick={() => {
                setSearchOpen(false);
                rootRef.current?.focus({ preventScroll: true });
              }}
              className="ov-btn-ghost inline-flex h-6 w-6 shrink-0 items-center justify-center px-0!"
            >
              <IconClose size={12} />
            </button>
          </div>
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
          {shapePreview && (() => {
            const { box, from, to } = shapePreview;
            const sw = 1.5 / viewport.zoom;
            const skew = Math.min(box.w * 0.22, 28);
            const hasArrow = shapeKind === 'arrow' || shapeKind === 'double_arrow';
            return (
              <svg
                data-testid="canvas-shape-preview"
                aria-hidden="true"
                width="1"
                height="1"
                style={{ overflow: 'visible', zIndex: 1_000_000 }}
                className="pointer-events-none absolute inset-0"
                fill="none"
                stroke="var(--ov-log-info)"
                strokeWidth={sw}
                strokeDasharray={`${5 / viewport.zoom} ${4 / viewport.zoom}`}
              >
                {hasArrow && (
                  <marker
                    id="ov-shape-preview-arrow"
                    markerUnits="userSpaceOnUse"
                    markerWidth={14 / viewport.zoom}
                    markerHeight={10 / viewport.zoom}
                    viewBox="0 0 10 7"
                    refX="9"
                    refY="3.5"
                    orient="auto-start-reverse"
                  >
                    <polygon points="0 0, 10 3.5, 0 7" fill="var(--ov-log-info)" stroke="none" />
                  </marker>
                )}
                {isLineShape(shapeKind) ? (
                  <line
                    x1={box.x + from.x * box.w}
                    y1={box.y + from.y * box.h}
                    x2={box.x + to.x * box.w}
                    y2={box.y + to.y * box.h}
                    markerStart={shapeKind === 'double_arrow' ? 'url(#ov-shape-preview-arrow)' : undefined}
                    markerEnd={hasArrow ? 'url(#ov-shape-preview-arrow)' : undefined}
                  />
                ) : shapeKind === 'pill' ? (
                  <rect
                    x={box.x}
                    y={box.y}
                    width={box.w}
                    height={box.h}
                    rx={Math.min(box.w, box.h) / 2}
                  />
                ) : shapeKind === 'ellipse' ? (
                  <ellipse
                    cx={box.x + box.w / 2}
                    cy={box.y + box.h / 2}
                    rx={box.w / 2}
                    ry={box.h / 2}
                  />
                ) : shapeKind === 'diamond' ? (
                  <polygon
                    points={`${box.x + box.w / 2},${box.y} ${box.x + box.w},${box.y + box.h / 2} ${box.x + box.w / 2},${box.y + box.h} ${box.x},${box.y + box.h / 2}`}
                  />
                ) : shapeKind === 'triangle' ? (
                  <polygon
                    points={`${box.x + box.w / 2},${box.y} ${box.x + box.w},${box.y + box.h} ${box.x},${box.y + box.h}`}
                  />
                ) : shapeKind === 'parallelogram' ? (
                  <polygon
                    points={`${box.x + skew},${box.y} ${box.x + box.w},${box.y} ${box.x + box.w - skew},${box.y + box.h} ${box.x},${box.y + box.h}`}
                  />
                ) : (
                  <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={8} />
                )}
              </svg>
            );
          })()}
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

        {selectedEdge ? (
          <CanvasStyleBar
            color={parseEdgeStyle(selectedEdge.style_json).color ?? 'default'}
            onChangeColor={(color) => updateSelectedEdge({ color })}
            edge={parseEdgeStyle(selectedEdge.style_json)}
            onChangeEdge={updateSelectedEdge}
          />
        ) : (
          styledBlock && (() => {
            if (isFrame(styledBlock)) {
              const fp = parseFramePayload(styledBlock.payload_json);
              return (
                <CanvasStyleBar
                  color={fp.color}
                  onChangeColor={(color) =>
                    updateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { color }))
                  }
                  strokeStyle={fp.strokeStyle}
                  onChangeStrokeStyle={(strokeStyle) =>
                    updateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { strokeStyle }))
                  }
                  strokeWidth={fp.strokeWidth}
                  onChangeStrokeWidth={(strokeWidth) =>
                    updateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { strokeWidth }))
                  }
                  cornerStyle={fp.cornerStyle}
                  onChangeCornerStyle={(cornerStyle) =>
                    updateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { cornerStyle }))
                  }
                  filled={fp.filled}
                  onChangeFilled={(filled) =>
                    updateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { filled }))
                  }
                />
              );
            }
            if (styledBlock.block_type === 'text') {
              const tp = parseTextPayload(styledBlock.payload_json);
              const curBorder = effectiveTextBorderStyle(tp, connectedBlockIds.has(styledBlock.id));
              return (
                <CanvasStyleBar
                  color={tp.borderColor ?? 'default'}
                  onChangeColor={(borderColor) =>
                    updateBlockPayload(
                      styledBlock.id,
                      patchJson(styledBlock.payload_json, {
                        borderColor,
                        ...(curBorder === 'none' || !tp.borderStyleExplicit ? { borderStyle: 'solid' } : {}),
                      }),
                    )
                  }
                  allowNoBorder
                  strokeStyle={curBorder}
                  onChangeStrokeStyle={(borderStyle) =>
                    updateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { borderStyle }))
                  }
                  strokeWidth={tp.borderWidth ?? 'thin'}
                  onChangeStrokeWidth={(borderWidth) =>
                    updateBlockPayload(
                      styledBlock.id,
                      patchJson(styledBlock.payload_json, {
                        borderWidth,
                        ...(curBorder === 'none' || !tp.borderStyleExplicit ? { borderStyle: 'solid' } : {}),
                      }),
                    )
                  }
                  cornerStyle={tp.cornerStyle ?? 'rounded'}
                  onChangeCornerStyle={(cornerStyle) =>
                    updateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { cornerStyle }))
                  }
                />
              );
            }
            const sp = parseShapePayload(styledBlock.payload_json);
            return (
              <CanvasStyleBar
                color={sp.color}
                onChangeColor={(color) =>
                  updateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { color }))
                }
                strokeStyle={sp.strokeStyle}
                onChangeStrokeStyle={(strokeStyle) =>
                  updateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { strokeStyle }))
                }
                strokeWidth={sp.strokeWidth}
                onChangeStrokeWidth={(strokeWidth) =>
                  updateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { strokeWidth }))
                }
                {...(sp.kind === 'rect'
                  ? {
                      cornerStyle: sp.cornerStyle,
                      onChangeCornerStyle: (cornerStyle: 'sharp' | 'rounded') =>
                        updateBlockPayload(
                          styledBlock.id,
                          patchJson(styledBlock.payload_json, { cornerStyle }),
                        ),
                    }
                  : {})}
                {...(canFill(styledBlock)
                  ? {
                      filled: sp.filled,
                      onChangeFilled: (filled: boolean) =>
                        updateBlockPayload(
                          styledBlock.id,
                          patchJson(styledBlock.payload_json, { filled }),
                        ),
                    }
                  : {})}
              />
            );
          })()
        )}

        {selectedBlockIds.size >= 2 && !editingBlockId && (
          <div
            data-testid="canvas-multi-align-bar"
            data-canvas-ui-overlay="true"
            onMouseDown={(ev) => ev.stopPropagation()}
            onDoubleClick={(ev) => ev.stopPropagation()}
            className="pointer-events-auto absolute top-[var(--canvas-tools-top)] left-1/2 z-20 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-0.5 overflow-x-auto rounded-xl border border-[var(--ov-border)]/80 bg-[var(--ov-popover-bg)]/95 px-1.5 py-1 text-[11px] shadow-lg backdrop-blur-md"
          >
            <button
              type="button"
              data-testid="canvas-align-left-btn"
              onClick={() => alignSelectedBlocks('left')}
              className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
            >
              {t('notes.align_left')}
            </button>
            <button
              type="button"
              data-testid="canvas-align-center-btn"
              onClick={() => alignSelectedBlocks('center')}
              className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
            >
              {t('notes.align_center')}
            </button>
            <button
              type="button"
              data-testid="canvas-align-right-btn"
              onClick={() => alignSelectedBlocks('right')}
              className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
            >
              {t('notes.align_right')}
            </button>
            <span className="mx-0.5 h-4 w-px shrink-0 bg-[var(--ov-border-subtle)]" aria-hidden="true" />
            <button
              type="button"
              data-testid="canvas-align-top-btn"
              onClick={() => alignSelectedBlocks('top')}
              className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
            >
              {t('notes.align_top')}
            </button>
            <button
              type="button"
              data-testid="canvas-align-middle-btn"
              onClick={() => alignSelectedBlocks('middle')}
              className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
            >
              {t('notes.align_middle')}
            </button>
            <button
              type="button"
              data-testid="canvas-align-bottom-btn"
              onClick={() => alignSelectedBlocks('bottom')}
              className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
            >
              {t('notes.align_bottom')}
            </button>
            {selectedBlockIds.size >= 3 && (
              <>
                <span className="mx-0.5 h-4 w-px shrink-0 bg-[var(--ov-border-subtle)]" aria-hidden="true" />
                <button
                  type="button"
                  data-testid="canvas-dist-h-btn"
                  onClick={() => alignSelectedBlocks('dist_h')}
                  className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
                >
                  {t('notes.distribute_h')}
                </button>
                <button
                  type="button"
                  data-testid="canvas-dist-v-btn"
                  onClick={() => alignSelectedBlocks('dist_v')}
                  className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
                >
                  {t('notes.distribute_v')}
                </button>
              </>
            )}
          </div>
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
        <div
          ref={lightboxRef}
          role="dialog"
          aria-modal="true"
          aria-label={lightbox.caption || t('notes.image_open_full')}
          tabIndex={-1}
          data-testid="canvas-image-lightbox"
          onClick={() => setLightbox(null)}
          onKeyDown={(ev) => {
            if (ev.key === 'Escape') {
              ev.preventDefault();
              ev.stopPropagation();
              setLightbox(null);
            }
          }}
          className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-black/75 p-6"
        >
          <button
            ref={lightboxCloseBtnRef}
            type="button"
            data-testid="canvas-lightbox-close-btn"
            aria-label={t('entitlement.close')}
            onClick={(ev) => {
              ev.stopPropagation();
              setLightbox(null);
            }}
            className="fixed end-5 top-5 inline-flex h-8 w-8 items-center justify-center rounded-full bg-black/60 text-white hover:bg-black/80"
          >
            <IconClose size={16} />
          </button>
          {lightbox.crop && lightbox.naturalWidth && lightbox.naturalHeight ? (
            <div
              onClick={(ev) => ev.stopPropagation()}
              className="flex h-[80vh] w-[90vw] items-center justify-center"
            >
              <CroppedImage
                src={lightbox.url}
                alt={lightbox.caption || t('notes.image_open_full')}
                crop={lightbox.crop}
                naturalWidth={lightbox.naturalWidth}
                naturalHeight={lightbox.naturalHeight}
                rotation={((lightbox.rotation ?? 0) % 360) as 0 | 90 | 180 | 270}
              />
            </div>
          ) : (
            <img
              src={lightbox.url}
              alt={lightbox.caption || t('notes.image_open_full')}
              onClick={(ev) => ev.stopPropagation()}
              style={
                lightbox.rotation ? { transform: `rotate(${lightbox.rotation}deg)` } : undefined
              }
              className={`${
                lightbox.rotation === 90 || lightbox.rotation === 270
                  ? 'max-h-[80vw] max-w-[80vh]'
                  : 'max-h-[80vh] max-w-[90vw]'
              } rounded object-contain shadow-xl`}
            />
          )}
          {lightbox.caption && (
            <div className="max-w-lg truncate rounded bg-black/60 px-3 py-1 text-xs text-white">
              {lightbox.caption}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
