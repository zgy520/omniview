import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
} from '../../services/notesBridge';
import { isTauriRuntime } from '../../services/transport';
import { systemClient } from '../../services/systemClient';
import { exportTextFile } from '../../services/exportTextFile';
import { subscribeResourceMutated } from '../../services/resourceMutationBus';
import {
  EXPLORER_DRAG_MIME,
  getActiveExplorerDrag,
} from '../../services/fileClipboard';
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
  hasManagedCopy,
  isBlockLocked,
  isSafeExternalHttpUrl,
  parseEdgeStyle,
  parseImagePayload,
  parseTextPayload,
  withBlockLocked,
  type EdgeCurveKind,
} from './blockSchemas';
import { fitImageInitialBox, probeImageDimensions } from './imageSizing';
import { getLargeMediaThresholdBytes, usePhase2Prefs } from '../../services/phase2Prefs';
import {
  blockSupportsInlineEdit,
  extractBlockSearchText,
  renderCanvasBlockContent,
} from './blockRegistry';
import {
  blockContentEqual,
  blockEqual,
  clampZoom,
  edgeEqual,
  makeId,
  nearestPortSide,
  PORT_SIDES,
  portPoint,
  SNAP_GRID,
  SNAP_THRESHOLD,
  type PortSide,
} from './canvasGeometry';
import { CanvasEdgeLayer } from './CanvasEdgeLayer';
import { CanvasFloatingDock, type CanvasToolMode } from './CanvasFloatingDock';
import { CanvasMinimapHud } from './CanvasMinimapHud';
import { CanvasToolbar, type CanvasTextFormatActions, type PaperStyle } from './CanvasToolbar';
import type { ActiveTextFormats, RichTextEditorHandle } from './blocks/RichTextBlock';
import {
  cleanWysiwygForFileExport,
  extractInlineAttachmentIds,
} from './wysiwygMarkdown';
import { MediaImportModeDialog } from './blocks/MediaImportModeDialog';
import { CanvasConflictError, isCanvasConflict, mergeConflict, type ConflictChoice } from './canvasConflict';
import { CanvasHistoryStack } from './canvasHistory';
import { SpatialGridIndex } from './spatialIndex';
import { useModalFocusTrap } from '../../utils/focusTrap';
import {
  DISMISS_PRIORITY,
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
  baseline: () => CanvasBaseline;
  blocks: CanvasBlockDto[];
  edges: CanvasEdgeDto[];
  viewport: CanvasViewport;
}>();

const AUTOSAVE_DEBOUNCE_MS = 600;

type SaveState = 'saved' | 'saving' | 'error';

interface SnapGuide {
  axis: 'x' | 'y';
  pos: number;
}

interface DragState {
  kind: 'pan' | 'move' | 'resize' | 'marquee' | 'edge' | 'insert_space';
  startClientX: number;
  startClientY: number;
  startViewport: CanvasViewport;
  blockIds?: string[];
  origPositions?: Map<string, { x: number; y: number; w: number; h: number }>;
  fromBlockId?: string;
  fromPort?: PortSide;
  curWorldX?: number;
  curWorldY?: number;
  startWorldY?: number;
  snapshotTaken?: boolean;
  additive?: boolean;
  moved?: boolean;
  clickToEditBlockId?: string;
  resizeAxis?: 'both' | 'width';
  aspectRatio?: number | null;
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
}: CanvasViewportStageProps) {
  const { t, i18n } = useTranslation('common');
  const zenMode = useAppStore((s) => s.zenMode);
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
  const lastFocusSeqRef = useRef<number | null>(null);
  useEffect(() => {
    if (!focusBlockRequest || focusBlockRequest.pageId !== pageSnapshot.page.id) return;
    if (lastFocusSeqRef.current === focusBlockRequest.seq) return;
    const target = blocksRef.current.find((b) => b.id === focusBlockRequest.blockId);
    if (!target) return;
    lastFocusSeqRef.current = focusBlockRequest.seq;
    setSelectedBlockIds(new Set([target.id]));
    setSelectedEdgeId(null);
    setViewport((vp) => ({
      ...vp,
      x: stageSize.w / 2 - (target.x + target.w / 2) * vp.zoom,
      y: stageSize.h / 2 - (target.y + target.h / 2) * vp.zoom,
    }));
  }, [focusBlockRequest, pageSnapshot.page.id, stageSize.h, stageSize.w, blocks]);
  const [activeTextFormats, setActiveTextFormats] = useState<ActiveTextFormats>({});
  const [localEditHistory, setLocalEditHistory] = useState({ canUndo: false, canRedo: false });
  const editClickPointRef = useRef<{ blockId: string; x: number; y: number } | null>(null);
  const [toolMode, setToolMode] = useState<CanvasToolMode>('select');
  const connectMode = toolMode === 'connect';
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
  const [edgePreview, setEdgePreview] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [lightbox, setLightbox] = useState<{
    url: string;
    caption: string;
    rotation?: number;
  } | null>(null);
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
    Array<{ probe: NotesProbeFileResult; pos?: { wx: number; wy: number } }>
  >([]);
  const pendingLargeMedia = pendingLargeMediaQueue[0] ?? null;
  const [, setHistoryVersion] = useState(0);

  const dragRef = useRef<DragState | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);
  const editSnapshotBlockRef = useRef<string | null>(null);
  const coalesceSnapshotRef = useRef<{ blockId: string; key: string; at: number } | null>(null);
  const edgeLabelSnapshotIdRef = useRef<string | null>(null);
  const activeAnchorRef = useRef<{ wx: number; wy: number; seq: number } | null>(null);
  const lastPointerWorldRef = useRef<{ wx: number; wy: number } | null>(null);
  const ephemeralTextBlockIdRef = useRef<string | null>(null);
  const activeTextEditorRef = useRef<RichTextEditorHandle | null>(null);
  const discardEphemeralBlockIfEmptyRef = useRef<(blockId?: string | null) => { wx: number; wy: number } | null>(() => null);
  const handleStageMouseMoveRef = useRef<(e: { clientX: number; clientY: number; shiftKey?: boolean }) => void>(() => {});
  const handleStageMouseUpRef = useRef<(e: { clientX: number; clientY: number }) => void>(() => {});
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const lastSavedRef = useRef<CanvasBaseline>({
    blocks: new Map(pageSnapshot.blocks.map((b) => [b.id, b])),
    edges: new Map(pageSnapshot.edges.map((e) => [e.id, e])),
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
  const saveSnapshot = useCallback(async (): Promise<boolean> => {
    const submitted = revision.current;
    lastSubmitted.current = submitted;
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const prev = lastSavedRef.current;
    const ephemId = ephemeralTextBlockIdRef.current;
    const curBlocks = blocksRef.current.filter((b) => {
      if (b.id !== ephemId || b.block_type !== 'text') return true;
      const p = parseTextPayload(b.payload_json);
      return p.text.trim() !== '' || (p.bg ?? 'default') !== 'default';
    });
    const curEdges = edgesRef.current;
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
      setSaveState('saved');
      setConflict(false);
      notifyDirtyGuardChanged();
      return true;
    }

    setSaveState('saving');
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
        blocks: new Map(curBlocks.map((b) => [b.id, { ...b }])),
        edges: new Map(curEdges.map((e) => [e.id, { ...e }])),
        viewport: { ...curVp },
      };
      setConflict(false);
      const clean = submitted === revision.current;
      dirtyRef.current = !clean;
      if (clean) setSaveState('saved');
      notifyDirtyGuardChanged();
      if (!isTauriRuntime()) {
        publishNotesPageChanged(pageId, viewId);
      }
      return clean;
    } catch (err) {
      setSaveState('error');
      if (isCanvasConflict(err)) setConflict(true);
      return false;
    }
  }, [pageId, viewId]);

  const flushSave = useCallback(async (): Promise<boolean> => {
    if (inFlight.current) return inFlight.current;
    const pending = saveSnapshot();
    inFlight.current = pending;
    try {
      return await pending;
    } finally {
      inFlight.current = null;
      if (dirtyRef.current && revision.current !== lastSubmitted.current && !saveTimerRef.current) {
        saveTimerRef.current = window.setTimeout(() => void flushSave(), AUTOSAVE_DEBOUNCE_MS);
      }
    }
  }, [saveSnapshot]);

  const scheduleSave = useCallback(() => {
    revision.current++;
    dirtyRef.current = true;
    notifyDirtyGuardChanged();
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void flushSave();
    }, AUTOSAVE_DEBOUNCE_MS);
  }, [flushSave]);

  // Viewport-only pan/zoom persistence: avoid notifying dirtyGuardRegistry on every wheel frame.
  const scheduleViewportSave = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void flushSave();
    }, AUTOSAVE_DEBOUNCE_MS);
  }, [flushSave]);

  const pushHistory = useCallback(() => {
    historyRef.current.push({ blocks: blocksRef.current, edges: edgesRef.current });
    setHistoryVersion((v) => v + 1);
  }, []);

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
      blocksRef.current = next.blocks;
      edgesRef.current = next.edges;
      setEditingBlockId(null);
      setBlocks(next.blocks);
      setEdges(next.edges);
      setHistoryVersion((v) => v + 1);
      scheduleSave();
      await flushSave();
    } catch {
      setNoticeError(t('notes.save_failed'));
    }
  }, [flushSave, pageId, scheduleSave, t]);

  useEffect(() => {
    if (editingBlockId === null) {
      editSnapshotBlockRef.current = null;
      editClickPointRef.current = null;
      setActiveTextFormats({});
      setLocalEditHistory({ canUndo: false, canRedo: false });
    }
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
      if (anchor && isWorldPointVisible(anchor.wx, anchor.wy)) {
        const offset = anchor.seq * 20;
        anchor.seq += 1;
        return { wx: anchor.wx + offset, wy: anchor.wy + offset };
      }
      if (opts?.preferCursor && lastPointerWorldRef.current) {
        return { wx: lastPointerWorldRef.current.wx, wy: lastPointerWorldRef.current.wy };
      }
      const center = centerWorldCoords();
      let wx = center.wx - w / 2;
      let wy = center.wy - h / 2;
      let guard = 0;
      while (
        guard < 10 &&
        blocksRef.current.some(
          (b) => Math.abs(b.x - Math.round(wx / SNAP_GRID) * SNAP_GRID) < 8 &&
            Math.abs(b.y - Math.round(wy / SNAP_GRID) * SNAP_GRID) < 8,
        )
      ) {
        wx += 24;
        wy += 24;
        guard += 1;
      }
      return { wx, wy };
    },
    [centerWorldCoords, isWorldPointVisible],
  );

  const discardEphemeralBlockIfEmpty = useCallback(
    (blockId?: string | null): { wx: number; wy: number } | null => {
      const id = blockId ?? ephemeralTextBlockIdRef.current;
      if (!id || id !== ephemeralTextBlockIdRef.current) return null;
      const block = blocksRef.current.find((b) => b.id === id);
      if (!block) {
        ephemeralTextBlockIdRef.current = null;
        return null;
      }
      const payload = parseTextPayload(block.payload_json);
      if (payload.text.trim() === '' && (payload.bg ?? 'default') === 'default') {
        const pos = { wx: block.x, wy: block.y };
        ephemeralTextBlockIdRef.current = null;
        setBlocks((prev) => prev.filter((b) => b.id !== id));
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
    [],
  );
  discardEphemeralBlockIfEmptyRef.current = discardEphemeralBlockIfEmpty;

  const spawnEphemeralTextBlockAt = useCallback(
    (wx: number, wy: number) => {
      discardEphemeralBlockIfEmpty();
      activeAnchorRef.current = { wx, wy, seq: 0 };
      const maxZ = blocksRef.current.reduce((m, b) => Math.max(m, b.z_index), 0);
      const id = makeId('blk');
      const block: CanvasBlockDto = {
        id,
        page_id: pageId,
        block_type: 'text',
        x: Math.round(wx - 10),
        y: Math.round(wy - 8),
        w: 460,
        h: 36,
        z_index: maxZ + 1,
        payload_json: JSON.stringify({ text: '', bg: 'default' }),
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
      setBlocks((prev) => [...prev, block]);
      setSelectedBlockIds(new Set([id]));
      setSelectedEdgeId(null);
      setEditingBlockId(id);
    },
    [discardEphemeralBlockIfEmpty, pageId],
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
      },
    ) => {
      pushHistory();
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
      setBlocks((prev) => [...prev, block]);
      setSelectedBlockIds(new Set([id]));
      setSelectedEdgeId(null);
      if (opts?.edit) setEditingBlockId(id);
      scheduleSave();
    },
    [pageId, pushHistory, resolveInsertPosition, scheduleSave],
  );

  const updateBlockPayload = useCallback(
    (blockId: string, nextJsonRaw: string, coalesceKey?: string) => {
      const current = blocksRef.current.find((item) => item.id === blockId);
      if (!current) return;
      const nextJson = isBlockLocked(current.payload_json)
        ? withBlockLocked(nextJsonRaw, true)
        : nextJsonRaw;
      if (current.payload_json === nextJson) return;
      if (ephemeralTextBlockIdRef.current === blockId) {
        // Promote ephemeral click-to-type container on first real edit, recording
        // the pre-creation state so Undo removes it cleanly.
        historyRef.current.push({
          blocks: blocksRef.current.filter((item) => item.id !== blockId),
          edges: edgesRef.current,
        });
        setHistoryVersion((v) => v + 1);
        ephemeralTextBlockIdRef.current = null;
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
          ? extractInlineAttachmentIds(parseTextPayload(nextJson).text)
          : current.attachment_ids;
      setBlocks((prev) =>
        prev.map((item) =>
          item.id === blockId
            ? {
                ...item,
                payload_json: nextJson,
                attachment_ids: nextAttachmentIds,
                updated_at: Date.now(),
              }
            : item,
        ),
      );
      scheduleSave();
    },
    [editingBlockId, pushHistory, scheduleSave],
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
    setBlocks((prev) => {
      const idx = prev.findIndex((b) => b.id === blockId);
      if (idx < 0) return prev;
      const cur = prev[idx]!;
      const rounded = Math.max(44, Math.ceil(neededH));
      if (Math.abs(rounded - cur.h) < 4) return prev;
      const next = prev.slice();
      next[idx] = { ...cur, h: rounded };
      return next;
    });
  }, []);

  const handleNaturalImageSize = useCallback(
    (blockId: string, naturalW: number, naturalH: number) => {
      let shouldSave = false;
      setBlocks((prev) => {
        const idx = prev.findIndex((b) => b.id === blockId);
        if (idx < 0) return prev;
        const cur = prev[idx]!;
        const parsed = parseImagePayload(cur.payload_json);
        if (!parsed) return prev;
        const needsSnap = Boolean(parsed.autoSizePending);
        if (
          !needsSnap &&
          parsed.naturalWidth === naturalW &&
          parsed.naturalHeight === naturalH
        ) {
          return prev;
        }
        const nextPayload = {
          ...parsed,
          naturalWidth: naturalW,
          naturalHeight: naturalH,
          autoSizePending: false,
        };
        const box = needsSnap ? fitImageInitialBox(naturalW, naturalH) : { w: cur.w, h: cur.h };
        if (needsSnap) shouldSave = true;
        const next = prev.slice();
        next[idx] = {
          ...cur,
          w: box.w,
          h: box.h,
          payload_json: withBlockLocked(JSON.stringify(nextPayload), isBlockLocked(cur.payload_json)),
          ...(needsSnap ? { updated_at: Date.now() } : {}),
        };
        return next;
      });
      if (shouldSave) scheduleSave();
    },
    [scheduleSave],
  );

  const ingestRawMediaBlob = useCallback(
    async (
      bytes: Uint8Array,
      mime: string,
      title: string,
      pos?: { wx: number; wy: number },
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
              ...(natW && natH ? { naturalWidth: natW, naturalHeight: natH } : {}),
            },
            {
              wx: pos?.wx,
              wy: pos?.wy,
              w: imageBox?.w ?? 360,
              h: imageBox?.h ?? 240,
              attachmentIds: [res.attachment.id],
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
            { wx: pos?.wx, wy: pos?.wy, w: 300, h: 170, attachmentIds: [res.attachment.id] },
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
            { wx: pos?.wx, wy: pos?.wy, w: 340, h: 260, attachmentIds: [res.attachment.id] },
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
        if (kind === 'image') {
          insertBlock(
            'image',
            {
              attachmentId: res.attachment.id,
              mime: res.attachment.mime,
              caption: '',
              rotation: 0,
              autoSizePending: true,
            },
            {
              wx: pos?.wx,
              wy: pos?.wy,
              w: 360,
              h: 240,
              attachmentIds: [res.attachment.id],
              sourceUri: probe.uri,
            },
          );
        } else if (kind === 'audio') {
          insertBlock(
            'audio',
            {
              attachmentId: res.attachment.id,
              title: probe.title,
              mime: res.attachment.mime,
              storageMode: res.attachment.storage_mode,
              sizeBytes: probe.size_bytes,
              timestamps: [],
            },
            {
              wx: pos?.wx,
              wy: pos?.wy,
              w: 300,
              h: 180,
              attachmentIds: [res.attachment.id],
              sourceUri: probe.uri,
            },
          );
        } else if (kind === 'video') {
          insertBlock(
            'video',
            {
              attachmentId: res.attachment.id,
              title: probe.title,
              mime: res.attachment.mime,
              storageMode: res.attachment.storage_mode,
              sizeBytes: res.attachment.size_bytes,
              timestamps: [],
            },
            {
              wx: pos?.wx,
              wy: pos?.wy,
              w: 340,
              h: 260,
              attachmentIds: [res.attachment.id],
              sourceUri: probe.uri,
            },
          );
        }
      } catch {
        setNoticeError(t('notes.save_failed'));
      }
    },
    [insertBlock, pageId, t],
  );

  const handleImportPickedFiles = useCallback(async (dropPos?: { wx: number; wy: number }) => {
    const uris = await systemClient.pickFileUris();
    if (uris.length === 0) return;
    setNoticeError(null);
    const basePos = dropPos ?? resolveInsertPosition(320, 200);
    const largeQueue: Array<{ probe: NotesProbeFileResult; pos?: { wx: number; wy: number } }> = [];
    for (let i = 0; i < uris.length; i += 1) {
      const uri = uris[i]!;
      const pos = { wx: basePos.wx + i * 24, wy: basePos.wy + i * 24 };
      if (uri.split(/[?#]/)[0]?.endsWith('/')) {
        setNoticeError(t('notes.drop_folder_unsupported'));
        continue;
      }
      try {
        const probe = await notesClient.probeFileUri(uri);
        const kind = classifyMediaKind(probe.mime, probe.title);
        if (kind === 'file') {
          const dot = probe.title.lastIndexOf('.');
          const ext = dot > 0 ? probe.title.slice(dot + 1).toLowerCase() : '';
          insertBlock(
            'file',
            {
              title: probe.title,
              ext,
              sizeBytes: probe.size_bytes,
            },
            { wx: pos?.wx, wy: pos?.wy, w: 260, h: 112, sourceUri: probe.uri },
          );
          continue;
        }
        if ((kind === 'audio' || kind === 'video') && probe.size_bytes > getLargeMediaThresholdBytes()) {
          largeQueue.push({ probe, pos });
          continue;
        }
        await ingestFileUriWithMode(probe, 'managed', pos);
      } catch {
        setNoticeError(t('notes.save_failed'));
      }
    }
    if (largeQueue.length > 0) {
      setPendingLargeMediaQueue((prev) => [...prev, ...largeQueue]);
    }
  }, [ingestFileUriWithMode, insertBlock, resolveInsertPosition, t]);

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
      insert: (block) => {
        if (!stageAliveRef.current) return false;
        pushHistory();
        // Closing the view saves right after this, before React renders again.
        blocksRef.current = [...blocksRef.current, block];
        setBlocks((prev) => [...prev, block]);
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
    activeAnchorRef.current = null;
    const pending = pendingCanvasSaves.get(viewId);
    const restored = pending?.pageId === pageId ? pending : undefined;
    if (restored) pendingCanvasSaves.delete(viewId);
    setBlocks(restored?.blocks ?? snap.blocks);
    setEdges(restored?.edges ?? snap.edges);
    setViewport(restored?.viewport ?? snap.viewport);
    setSelectedBlockIds(new Set());
    setSelectedEdgeId(null);
    setEditingBlockId(null);
    setSaveState(restored ? 'error' : 'saved');
    dirtyRef.current = Boolean(restored);
    lastSavedRef.current = restored?.baseline() ?? {
      blocks: new Map(snap.blocks.map((b) => [b.id, b])),
      edges: new Map(snap.edges.map((e) => [e.id, e])),
      viewport: snap.viewport,
    };
    setHistoryVersion((v) => v + 1);
    // Try again now: a conflict is only explained, and can only be settled, after a save.
    if (restored) scheduleSave();
    return () => {
      if (dirtyRef.current) {
        const settled = flushSave();
        const copy = {
          pageId, settled, baseline: () => lastSavedRef.current,
          blocks: blocksRef.current, edges: edgesRef.current, viewport: viewportRef.current,
        };
        pendingCanvasSaves.set(viewId, copy);
        const release = () => {
          if (pendingCanvasSaves.get(viewId) === copy) pendingCanvasSaves.delete(viewId);
          unregister();
        };
        const unregister = registerDirtyGuard({
          viewId, isDirty: () => true, getTitle: () => pageTitleRef.current,
          save: async () => {
            if (!(await flushSave())) return false;
            release();
            return true;
          },
          discard: release,
        });
        void settled.then((ok) => { if (ok) release(); });
      } else if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [pageId, flushSave, scheduleSave, viewId]);

  // Expose flushSave to parent workspace so page switches never lose pending debounced edits.
  useEffect(() => {
    if (!flushRef) return;
    flushRef.current = flushSave;
    return () => {
      if (flushRef.current === flushSave) flushRef.current = null;
    };
  }, [flushRef, flushSave]);

  // Merge external inserts (Editor excerpt / Snapshot Studio) into the active page without
  // wiping viewport pan/zoom or clearing the local Undo/Redo stack.
  useEffect(() => {
    if (!externalMergeRef) return;
    const merge = (incoming: NotePageSnapshot) => {
      if (incoming.page.id !== pageId || dirtyRef.current) return;
      // Read now: the updaters below run after `lastSavedRef` has moved on.
      const baseline = lastSavedRef.current;
      historyRef.current.rebase(baseline, incoming);
      const incomingBlockIds = new Set(incoming.blocks.map((b) => b.id));
      const incomingEdgeIds = new Set(incoming.edges.map((e) => e.id));
      setBlocks((prev) => {
        const localById = new Map(prev.map((b) => [b.id, b]));
        const next: CanvasBlockDto[] = [];
        for (const inc of incoming.blocks) {
          const local = localById.get(inc.id);
          if (!local || inc.updated_at >= local.updated_at) next.push(inc);
          else next.push(local);
        }
        // Keep any newly added local block not yet reflected in incoming snapshot.
        for (const local of prev) {
          if (!incomingBlockIds.has(local.id) && !baseline.blocks.has(local.id)) {
            next.push(local);
          }
        }
        return next;
      });
      setEdges((prev) => {
        const localById = new Map(prev.map((e) => [e.id, e]));
        const next: CanvasEdgeDto[] = [];
        for (const inc of incoming.edges) {
          const local = localById.get(inc.id);
          if (!local || inc.updated_at >= local.updated_at) next.push(inc);
          else next.push(local);
        }
        for (const local of prev) {
          if (!incomingEdgeIds.has(local.id) && !baseline.edges.has(local.id)) {
            next.push(local);
          }
        }
        return next;
      });
      lastSavedRef.current = {
        blocks: new Map(incoming.blocks.map((b) => [b.id, { ...b }])),
        edges: new Map(incoming.edges.map((e) => [e.id, { ...e }])),
        viewport: { ...lastSavedRef.current.viewport },
      };
    };
    externalMergeRef.current = merge;
    return () => {
      if (externalMergeRef.current === merge) externalMergeRef.current = null;
    };
  }, [externalMergeRef, pageId]);

  useEffect(() => {
    return registerDirtyGuard({
      viewId,
      isDirty: () => dirtyRef.current || recorderRef.current.recording,
      getTitle: () => pageTitleRef.current,
      save: async () => {
        if (recorderRef.current.recording && !(await recorderRef.current.finish())) return false;
        return flushSave();
      },
      discard: async () => {
        if (recorderRef.current.recording) recorderRef.current.discard();
        if (saveTimerRef.current !== null) {
          window.clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        dirtyRef.current = false;
        notifyDirtyGuardChanged();
      },
    });
  }, [flushSave, viewId]);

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

  // Compute viewport + 1-screen buffer culling against the cached spatial grid.
  const visibleBlocks = useMemo(() => {
    const padX = stageSize.w / viewport.zoom;
    const padY = stageSize.h / viewport.zoom;
    const worldX = -viewport.x / viewport.zoom;
    const worldY = -viewport.y / viewport.zoom;
    const visibleIds = new Set(
      spatialRef.current.queryRect({
        x: worldX - padX,
        y: worldY - padY,
        w: stageSize.w / viewport.zoom + padX * 2,
        h: stageSize.h / viewport.zoom + padY * 2,
      }),
    );
    return indexedBlocks
      .filter((b) => visibleIds.has(b.id) || selectedBlockIds.has(b.id) || editingBlockId === b.id)
      .sort((a, b) => a.z_index - b.z_index);
  }, [indexedBlocks, editingBlockId, selectedBlockIds, stageSize.h, stageSize.w, viewport.x, viewport.y, viewport.zoom]);

  const blockMap = useMemo(() => new Map(blocks.map((b) => [b.id, b])), [blocks]);
  const normalizedSearchQuery = searchQuery.trim().toLowerCase();
  const searchMatches = useMemo(() => {
    if (!normalizedSearchQuery) return [] as CanvasBlockDto[];
    return blocks
      .filter((b) => extractBlockSearchText(b).includes(normalizedSearchQuery))
      .sort((a, b) => {
        const ry = Math.round(a.y / 80) - Math.round(b.y / 80);
        return ry !== 0 ? ry : a.x - b.x;
      });
  }, [blocks, normalizedSearchQuery]);
  const searchMatchIdSet = useMemo(
    () => new Set(searchMatches.map((b) => b.id)),
    [searchMatches],
  );
  const activeSearchMatch =
    searchMatches.length > 0 ? searchMatches[searchIndex % searchMatches.length] ?? null : null;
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
  const textFormatActions = useMemo<CanvasTextFormatActions | null>(() => {
    if (!activeEditingTextBlock) return null;
    const parsed = parseTextPayload(activeEditingTextBlock.payload_json);
    const bg = parsed.bg ?? 'default';
    return {
      bg,
      fontFamily: parsed.fontFamily ?? 'sans',
      fontSize: parsed.fontSize ?? 14,
      textAlign: activeTextFormats.textAlign ?? parsed.textAlign ?? 'left',
      verticalAlign: parsed.verticalAlign ?? 'top',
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
      onSetBg: (nextBg) => activeTextEditorRef.current?.setBg(nextBg),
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

  const focusSearchMatch = useCallback(
    (targetIdx: number) => {
      if (searchMatches.length === 0) return;
      const wrapped = ((targetIdx % searchMatches.length) + searchMatches.length) % searchMatches.length;
      const target = searchMatches[wrapped];
      if (!target) return;
      setSearchIndex(wrapped);
      setSelectedBlockIds(new Set([target.id]));
      setSelectedEdgeId(null);
      setViewport((vp) => ({
        ...vp,
        x: stageSize.w / 2 - (target.x + target.w / 2) * vp.zoom,
        y: stageSize.h / 2 - (target.y + target.h / 2) * vp.zoom,
      }));
      scheduleViewportSave();
    },
    [scheduleViewportSave, searchMatches, stageSize.h, stageSize.w],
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
    canvas.width = Math.floor(stageSize.w * dpr);
    canvas.height = Math.floor(stageSize.h * dpr);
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
        for (let y = offsetY; y < stageSize.h; y += step) {
          for (let x = offsetX; x < stageSize.w; x += step) {
            ctx.beginPath();
            ctx.arc(x, y, 0.9, 0, Math.PI * 2);
            ctx.fill();
          }
        }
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
  }, [guides, marquee, paperStyle, spaceGuide, stageSize.h, stageSize.w, viewport.x, viewport.y, viewport.zoom]);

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
    let effectiveBlocks = blocksRef.current;
    let discardedEphem = false;
    if (ephemId) {
      const ephemBlock = blocksRef.current.find((b) => b.id === ephemId);
      if (ephemBlock && ephemBlock.block_type === 'text') {
        const p = parseTextPayload(ephemBlock.payload_json);
        if (p.text.trim() === '' && (p.bg ?? 'default') === 'default') {
          effectiveBlocks = blocksRef.current.filter((b) => b.id !== ephemId);
          ephemeralTextBlockIdRef.current = null;
          discardedEphem = true;
        }
      }
    }
    const current = { blocks: effectiveBlocks, edges: edgesRef.current };
    let prev = historyRef.current.undo(current);
    if (prev && canvasSnapshotsEqual(prev, current)) {
      prev = historyRef.current.undo(prev);
    }
    if (!prev) {
      if (discardedEphem) {
        setEditingBlockId(null);
        setBlocks(effectiveBlocks);
        setSelectedBlockIds(new Set());
        setSelectedEdgeId(null);
      }
      return;
    }
    setEditingBlockId(null);
    setBlocks(prev.blocks);
    setEdges(prev.edges);
    setSelectedBlockIds(new Set());
    setSelectedEdgeId(null);
    setHistoryVersion((v) => v + 1);
    scheduleSave();
  }, [canvasSnapshotsEqual, scheduleSave]);

  const runCanvasRedo = useCallback(() => {
    const current = { blocks: blocksRef.current, edges: edgesRef.current };
    let next = historyRef.current.redo(current);
    if (next && canvasSnapshotsEqual(next, current)) {
      next = historyRef.current.redo(next);
    }
    if (!next) return;
    setEditingBlockId(null);
    setBlocks(next.blocks);
    setEdges(next.edges);
    setSelectedBlockIds(new Set());
    setSelectedEdgeId(null);
    setHistoryVersion((v) => v + 1);
    scheduleSave();
  }, [canvasSnapshotsEqual, scheduleSave]);

  const handleUndo = useCallback(() => {
    if (editingBlockId && activeTextEditorRef.current?.undo()) {
      return;
    }
    runCanvasUndo();
  }, [editingBlockId, runCanvasUndo]);

  const handleRedo = useCallback(() => {
    if (editingBlockId && activeTextEditorRef.current?.redo()) {
      return;
    }
    runCanvasRedo();
  }, [editingBlockId, runCanvasRedo]);

  const createTextBlockAt = useCallback(
    (wx: number, wy: number) => {
      insertBlock('text', { text: '', bg: 'default' }, { wx, wy, w: 460, h: 44, edit: true });
    },
    [insertBlock],
  );

  const deleteSelection = useCallback(() => {
    if (selectedEdgeId) {
      pushHistory();
      setEdges((prev) => prev.filter((e) => e.id !== selectedEdgeId));
      setSelectedEdgeId(null);
      scheduleSave();
      return;
    }
    if (selectedBlockIds.size === 0) return;
    const unlockedIds = new Set(
      blocksRef.current
        .filter((b) => selectedBlockIds.has(b.id) && !isBlockLocked(b.payload_json))
        .map((b) => b.id),
    );
    if (unlockedIds.size === 0) return;
    pushHistory();
    setBlocks((prev) => prev.filter((b) => !unlockedIds.has(b.id)));
    setEdges((prev) =>
      prev.filter((e) => !unlockedIds.has(e.from_block_id) && !unlockedIds.has(e.to_block_id)),
    );
    setSelectedBlockIds((prev) => {
      const next = new Set(prev);
      for (const id of unlockedIds) next.delete(id);
      return next;
    });
    if (editingBlockId && unlockedIds.has(editingBlockId)) setEditingBlockId(null);
    scheduleSave();
  }, [editingBlockId, pushHistory, scheduleSave, selectedBlockIds, selectedEdgeId]);

  const zoomAt = useCallback(
    (nextZoomRaw: number, anchorSx?: number, anchorSy?: number) => {
      const nextZoom = clampZoom(nextZoomRaw);
      setViewport((vp) => {
        const sx = anchorSx ?? stageSize.w / 2;
        const sy = anchorSy ?? stageSize.h / 2;
        const wx = (sx - vp.x) / vp.zoom;
        const wy = (sy - vp.y) / vp.zoom;
        return {
          x: sx - wx * nextZoom,
          y: sy - wy * nextZoom,
          zoom: nextZoom,
        };
      });
      scheduleViewportSave();
    },
    [scheduleViewportSave, stageSize.h, stageSize.w],
  );

  const fitView = useCallback(() => {
    const cur = blocksRef.current;
    if (cur.length === 0) {
      setViewport({ x: 0, y: 0, zoom: 1 });
      scheduleViewportSave();
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const b of cur) {
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w);
      maxY = Math.max(maxY, b.y + b.h);
    }
    const bw = Math.max(100, maxX - minX + 120);
    const bh = Math.max(100, maxY - minY + 120);
    const zoom = clampZoom(Math.min(stageSize.w / bw, stageSize.h / bh, 1.5));
    setViewport({
      x: (stageSize.w - (maxX - minX) * zoom) / 2 - minX * zoom,
      y: (stageSize.h - (maxY - minY) * zoom) / 2 - minY * zoom,
      zoom,
    });
    scheduleViewportSave();
  }, [scheduleViewportSave, stageSize.h, stageSize.w]);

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
        for (const b of sel) nextPos.set(b.id, { x: Math.round((avgCx - b.w / 2) / SNAP_GRID) * SNAP_GRID, y: b.y });
      } else if (mode === 'right') {
        const maxRight = Math.max(...sel.map((b) => b.x + b.w));
        for (const b of sel) nextPos.set(b.id, { x: maxRight - b.w, y: b.y });
      } else if (mode === 'top') {
        const minY = Math.min(...sel.map((b) => b.y));
        for (const b of sel) nextPos.set(b.id, { x: b.x, y: minY });
      } else if (mode === 'middle') {
        const avgCy = sel.reduce((sum, b) => sum + b.y + b.h / 2, 0) / sel.length;
        for (const b of sel) nextPos.set(b.id, { x: b.x, y: Math.round((avgCy - b.h / 2) / SNAP_GRID) * SNAP_GRID });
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
          nextPos.set(b.id, { x: Math.round(cursor / SNAP_GRID) * SNAP_GRID, y: b.y });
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
          nextPos.set(b.id, { x: b.x, y: Math.round(cursor / SNAP_GRID) * SNAP_GRID });
          cursor += b.h + gap;
        }
      }

      if (nextPos.size === 0) return;
      pushHistory();
      setBlocks((prev) =>
        prev.map((b) => {
          const p = nextPos.get(b.id);
          return p ? { ...b, x: p.x, y: p.y, updated_at: now } : b;
        }),
      );
      scheduleSave();
    },
    [pushHistory, scheduleSave, selectedBlockIds],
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
    if (toolMode === 'insert_space') {
      e.preventDefault();
      const { wy } = screenToWorld(e.clientX, e.clientY);
      const affected = blocksRef.current.filter((b) => b.y >= wy);
      const origPositions = new Map(affected.map((b) => [b.id, { x: b.x, y: b.y, w: b.w, h: b.h }]));
      dragRef.current = {
        kind: 'insert_space',
        startClientX: e.clientX,
        startClientY: e.clientY,
        startViewport: viewportRef.current,
        startWorldY: wy,
        blockIds: affected.map((b) => b.id),
        origPositions,
        snapshotTaken: false,
      };
      setSpaceGuide({ y: wy, dy: 0 });
      return;
    }
    if (e.target !== stageRef.current && e.target !== bgCanvasRef.current) return;
    discardEphemeralBlockIfEmpty();
    setEditingBlockId(null);
    setSelectedEdgeId(null);
    if (!e.shiftKey) setSelectedBlockIds(new Set());
    dragRef.current = {
      kind: 'marquee',
      startClientX: e.clientX,
      startClientY: e.clientY,
      startViewport: viewportRef.current,
      additive: e.shiftKey,
      moved: false,
    };
  };

  const handleStageMouseMove = (e: { clientX: number; clientY: number; shiftKey?: boolean }) => {
    const drag = dragRef.current;
    if (!drag) {
      const { wx, wy } = screenToWorld(e.clientX, e.clientY);
      lastPointerWorldRef.current = { wx, wy };
      if (toolMode === 'insert_space') {
        setSpaceGuide({ y: wy, dy: 0 });
      }
      return;
    }
    const dxScreen = e.clientX - drag.startClientX;
    const dyScreen = e.clientY - drag.startClientY;

    if (drag.kind === 'pan') {
      setViewport({
        ...drag.startViewport,
        x: drag.startViewport.x + dxScreen,
        y: drag.startViewport.y + dyScreen,
      });
      return;
    }

    if (drag.kind === 'insert_space' && drag.origPositions && drag.startWorldY !== undefined) {
      const dyWorld = Math.round((dyScreen / viewportRef.current.zoom) / SNAP_GRID) * SNAP_GRID;
      if (!drag.snapshotTaken && Math.abs(dyWorld) > 0) {
        pushHistory();
        drag.snapshotTaken = true;
      }
      setSpaceGuide({ y: drag.startWorldY, dy: dyWorld });
      const now = Date.now();
      setBlocks((prev) =>
        prev.map((b) => {
          const orig = drag.origPositions?.get(b.id);
          return orig ? { ...b, y: orig.y + dyWorld, updated_at: now } : b;
        }),
      );
      return;
    }

    if (drag.kind === 'marquee') {
      if (!drag.moved && Math.hypot(dxScreen, dyScreen) < 6) {
        return;
      }
      drag.moved = true;
      const start = screenToWorld(drag.startClientX, drag.startClientY);
      const cur = screenToWorld(e.clientX, e.clientY);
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
      }
      const dxWorld = dxScreen / viewportRef.current.zoom;
      const dyWorld = dyScreen / viewportRef.current.zoom;
      const movingSet = new Set(drag.blockIds);
      const nextGuides: SnapGuide[] = [];
      const snapshot = blocksRef.current;
      const now = Date.now();
      const nextBlocks = snapshot.map((b) => {
        const orig = drag.origPositions?.get(b.id);
        if (!orig) return b;
        let nx = Math.round((orig.x + dxWorld) / SNAP_GRID) * SNAP_GRID;
        let ny = Math.round((orig.y + dyWorld) / SNAP_GRID) * SNAP_GRID;
        if (drag.blockIds!.length === 1) {
          for (const other of snapshot) {
            if (movingSet.has(other.id)) continue;
            if (Math.abs(nx - other.x) <= SNAP_THRESHOLD) {
              nx = other.x;
              nextGuides.push({ axis: 'x', pos: other.x });
            }
            if (Math.abs(ny - other.y) <= SNAP_THRESHOLD) {
              ny = other.y;
              nextGuides.push({ axis: 'y', pos: other.y });
            }
          }
        }
        return { ...b, x: nx, y: ny, updated_at: now };
      });
      setBlocks(nextBlocks);
      setGuides(nextGuides.slice(0, 2));
      return;
    }

    if (drag.kind === 'resize' && drag.blockIds?.[0] && drag.origPositions) {
      if (!drag.snapshotTaken) {
        pushHistory();
        drag.snapshotTaken = true;
      }
      const targetId = drag.blockIds[0];
      const orig = drag.origPositions.get(targetId);
      if (!orig) return;
      const dxWorld = dxScreen / viewportRef.current.zoom;
      const dyWorld = dyScreen / viewportRef.current.zoom;
      const targetBlock = blocksRef.current.find((b) => b.id === targetId);
      if (drag.resizeAxis === 'width') {
        const nw = Math.max(160, Math.round((orig.w + dxWorld) / SNAP_GRID) * SNAP_GRID);
        setBlocks((prev) =>
          prev.map((b) => (b.id === targetId ? { ...b, w: nw, updated_at: Date.now() } : b)),
        );
        return;
      }
      if (drag.aspectRatio && !e.shiftKey) {
        const nw = Math.max(120, Math.round(orig.w + dxWorld));
        const nh = Math.max(80, Math.round(nw / drag.aspectRatio));
        setBlocks((prev) =>
          prev.map((b) => (b.id === targetId ? { ...b, w: nw, h: nh, updated_at: Date.now() } : b)),
        );
        return;
      }
      const minH = targetBlock?.block_type === 'text' ? 44 : 96;
      const nw = Math.max(160, Math.round((orig.w + dxWorld) / SNAP_GRID) * SNAP_GRID);
      const nh = Math.max(minH, Math.round((orig.h + dyWorld) / SNAP_GRID) * SNAP_GRID);
      setBlocks((prev) =>
        prev.map((b) => (b.id === targetId ? { ...b, w: nw, h: nh, updated_at: Date.now() } : b)),
      );
      return;
    }

    if (drag.kind === 'edge' && drag.fromBlockId) {
      const from = blockMap.get(drag.fromBlockId);
      if (!from) return;
      const p1 = portPoint(from, drag.fromPort ?? 'right');
      const cur = screenToWorld(e.clientX, e.clientY);
      drag.curWorldX = cur.wx;
      drag.curWorldY = cur.wy;
      setEdgePreview({ x1: p1.x, y1: p1.y, x2: cur.wx, y2: cur.wy });
    }
  };

  const handleStageMouseUp = (e: { clientX: number; clientY: number }) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;

    if (drag.kind === 'pan') {
      scheduleViewportSave();
      return;
    }

    if (drag.kind === 'insert_space') {
      setSpaceGuide(null);
      if (drag.snapshotTaken) scheduleSave();
      return;
    }

    if (drag.kind === 'marquee') {
      if (drag.moved && marquee && (marquee.w > 6 || marquee.h > 6)) {
        const start = screenToWorld(drag.startClientX, drag.startClientY);
        const end = screenToWorld(e.clientX, e.clientY);
        const hits = spatialRef.current.queryRect({
          x: Math.min(start.wx, end.wx),
          y: Math.min(start.wy, end.wy),
          w: Math.abs(end.wx - start.wx),
          h: Math.abs(end.wy - start.wy),
        });
        if (drag.additive) {
          setSelectedBlockIds((prev) => new Set([...prev, ...hits]));
        } else {
          setSelectedBlockIds(new Set(hits));
        }
      } else if (!drag.additive && !connectMode) {
        const { wx, wy } = screenToWorld(e.clientX, e.clientY);
        spawnEphemeralTextBlockAt(wx, wy);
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
        setEditingBlockId(drag.clickToEditBlockId);
      } else if (drag.snapshotTaken) {
        scheduleSave();
      }
      return;
    }

    if (drag.kind === 'edge' && drag.fromBlockId) {
      const cur = screenToWorld(e.clientX, e.clientY);
      const targetId = spatialRef.current.hitTestPoint(cur.wx, cur.wy);
      if (targetId && targetId !== drag.fromBlockId) {
        const fromBlock = blockMap.get(drag.fromBlockId);
        const toBlock = blockMap.get(targetId);
        const chosenFromPort: PortSide =
          drag.fromPort ??
          (fromBlock && toBlock
            ? nearestPortSide({ x: toBlock.x + toBlock.w / 2, y: toBlock.y + toBlock.h / 2 }, fromBlock)
            : 'right');
        const chosenToPort: PortSide =
          fromBlock && toBlock
            ? nearestPortSide({ x: fromBlock.x + fromBlock.w / 2, y: fromBlock.y + fromBlock.h / 2 }, toBlock)
            : 'left';
        pushHistory();
        const edge: CanvasEdgeDto = {
          id: makeId('edg'),
          page_id: pageId,
          from_block_id: drag.fromBlockId,
          to_block_id: targetId,
          from_port: chosenFromPort,
          to_port: chosenToPort,
          style_json: JSON.stringify({ curve: 'bezier' }),
          label: null,
          updated_at: Date.now(),
        };
        setEdges((prev) => [...prev, edge]);
        setSelectedEdgeId(edge.id);
        scheduleSave();
      }
      setEdgePreview(null);
    }
  };
  handleStageMouseMoveRef.current = handleStageMouseMove;
  handleStageMouseUpRef.current = handleStageMouseUp;

  // Release drags cleanly even when mouse is released outside the stage or window blurs.
  useEffect(() => {
    const onWinMove = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      handleStageMouseMoveRef.current(ev);
    };
    const onWinUp = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      handleStageMouseUpRef.current(ev);
    };
    const onWinBlur = () => {
      setSpacePressed(false);
      if (dragRef.current) {
        dragRef.current = null;
        setGuides([]);
        setMarquee(null);
        setEdgePreview(null);
      }
    };
    const onWinKeyUp = (ev: KeyboardEvent) => {
      if (ev.code === 'Space') setSpacePressed(false);
    };
    window.addEventListener('mousemove', onWinMove);
    window.addEventListener('mouseup', onWinUp);
    window.addEventListener('blur', onWinBlur);
    window.addEventListener('keyup', onWinKeyUp);
    return () => {
      window.removeEventListener('mousemove', onWinMove);
      window.removeEventListener('mouseup', onWinUp);
      window.removeEventListener('blur', onWinBlur);
      window.removeEventListener('keyup', onWinKeyUp);
    };
  }, []);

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
    createTextBlockAt(wx, wy);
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
        if (blockSupportsInlineEdit(block.block_type)) {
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
        items.push({
          id: 'canvas-block-duplicate',
          label: t('notes.ctx_duplicate'),
          objectOnly: true,
          run: () => {
            const maxZ = blocksRef.current.reduce((m, b) => Math.max(m, b.z_index), 0);
            const dupe: CanvasBlockDto = {
              ...block,
              id: makeId('blk'),
              x: block.x + 24,
              y: block.y + 24,
              z_index: maxZ + 1,
              updated_at: Date.now(),
            };
            pushHistory();
            setBlocks((prev) => [...prev, dupe]);
            setSelectedBlockIds(new Set([dupe.id]));
            scheduleSave();
          },
        });
        items.push({
          id: 'canvas-block-front',
          label: t('notes.ctx_bring_front'),
          objectOnly: true,
          run: () => {
            const maxZ = blocksRef.current.reduce((m, b) => Math.max(m, b.z_index), 0);
            pushHistory();
            setBlocks((prev) =>
              prev.map((b) => (b.id === block.id ? { ...b, z_index: maxZ + 1 } : b)),
            );
            scheduleSave();
          },
        });
        items.push({
          id: 'canvas-block-back',
          label: t('notes.ctx_send_back'),
          objectOnly: true,
          run: () => {
            const minZ = blocksRef.current.reduce((m, b) => Math.min(m, b.z_index), 0);
            pushHistory();
            setBlocks((prev) =>
              prev.map((b) => (b.id === block.id ? { ...b, z_index: minZ - 1 } : b)),
            );
            scheduleSave();
          },
        });
        const currentlyLocked = isBlockLocked(block.payload_json);
        items.push({
          id: 'canvas-block-lock',
          label: t(currentlyLocked ? 'notes.ctx_unlock' : 'notes.ctx_lock'),
          objectOnly: true,
          run: () => {
            pushHistory();
            setBlocks((prev) =>
              prev.map((b) =>
                b.id === block.id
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
        if (block.block_type === 'text') {
          items.push({
            id: 'canvas-block-export',
            label: t('notes.export_to_file'),
            objectOnly: true,
            run: () => {
              try {
                const parsed = JSON.parse(block.payload_json) as { text?: string };
                void handleExportTextBlockToFile(parsed.text ?? '');
              } catch {
                void handleExportTextBlockToFile('');
              }
            },
          });
        }
        if (!currentlyLocked) {
          items.push({
            id: 'canvas-block-delete',
            label: t('notes.delete'),
            objectOnly: true,
            run: () => {
              if (isBlockLocked(block.payload_json)) return;
              pushHistory();
              setBlocks((prev) => prev.filter((b) => b.id !== block.id));
              setEdges((prev) =>
                prev.filter((ed) => ed.from_block_id !== block.id && ed.to_block_id !== block.id),
              );
              setSelectedBlockIds(new Set());
              scheduleSave();
            },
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
          setEdges((prev) =>
            prev.map((ed) =>
              ed.id === edge.id ? { ...ed, style_json: JSON.stringify({ curve }) } : ed,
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
              setEdges((prev) => prev.filter((ed) => ed.id !== edge.id));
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
          void (async () => {
            try {
              if (typeof navigator.clipboard?.read === 'function') {
                const items = await navigator.clipboard.read();
                for (const item of items) {
                  const imgType = item.types.find((tp) => tp.startsWith('image/'));
                  if (imgType) {
                    const blob = await item.getType(imgType);
                    const buf = await blob.arrayBuffer();
                    const bytes = new Uint8Array(buf);
                    const dims = await probeImageDimensions(bytes, imgType);
                    const box = dims ? fitImageInitialBox(dims.w, dims.h) : { w: 360, h: 240 };
                    await ingestRawMediaBlob(bytes, imgType, 'image.png', { wx, wy }, {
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
                const text = (await navigator.clipboard.readText()).trim();
                if (isSafeExternalHttpUrl(text)) {
                  insertBlock('link', { url: text, title: '', note: '' }, { wx, wy, w: 280, h: 120 });
                } else if (text.length > 0) {
                  const estH = Math.max(48, Math.min(360, text.split('\n').length * 22 + 24));
                  insertBlock('text', { text, bg: 'default' }, { wx, wy, w: 320, h: estH });
                }
              }
            } catch {
              // ignore denied or empty clipboard reads silently
            }
          })();
        },
      },
      {
        id: 'canvas-add-text',
        label: t('notes.new_text_block'),
        run: () => createTextBlockAt(wx, wy),
      },
      {
        id: 'canvas-add-link',
        label: t('notes.insert_link'),
        run: () =>
          insertBlock(
            'link',
            { url: '', title: '', note: '' },
            { wx, wy, w: 280, h: 148, edit: true },
          ),
      },
      {
        id: 'canvas-add-media',
        label: t('notes.insert_media'),
        run: () => void handleImportPickedFiles({ wx, wy }),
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
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const rect = el.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const clampedDelta = Math.max(-240, Math.min(240, e.deltaY));
        const factor = Math.exp(-clampedDelta * 0.005);
        zoomAt(viewportRef.current.zoom * factor, sx, sy);
      } else if (e.shiftKey && Math.abs(e.deltaX) < 0.5 && e.deltaY !== 0) {
        e.preventDefault();
        setViewport((vp) => ({
          ...vp,
          x: vp.x - e.deltaY,
        }));
        scheduleViewportSave();
      } else {
        setViewport((vp) => ({
          ...vp,
          x: vp.x - e.deltaX,
          y: vp.y - e.deltaY,
        }));
        scheduleViewportSave();
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [scheduleViewportSave, zoomAt]);

  const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    const inEditable =
      target?.tagName === 'TEXTAREA' ||
      target?.tagName === 'INPUT' ||
      target?.isContentEditable;
    const files = e.clipboardData?.files;
    if (files && files.length > 0) {
      const file = files[0];
      if (file && file.type.startsWith('image/')) {
        e.preventDefault();
        const capturedPos = capturePastePositionForMedia();
        void file.arrayBuffer().then(async (buf) => {
          const bytes = new Uint8Array(buf);
          const dims = await probeImageDimensions(bytes, file.type);
          const box = dims ? fitImageInitialBox(dims.w, dims.h) : { w: 360, h: 240 };
          await ingestRawMediaBlob(bytes, file.type, file.name || 'image.png', capturedPos, {
            w: box.w,
            h: box.h,
            naturalWidth: dims?.w,
            naturalHeight: dims?.h,
          });
        });
        return;
      }
    }
    const items = e.clipboardData?.items;
    if (items) {
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item && item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (blob) {
            e.preventDefault();
            const capturedPos = capturePastePositionForMedia();
            void blob.arrayBuffer().then(async (buf) => {
              const bytes = new Uint8Array(buf);
              const dims = await probeImageDimensions(bytes, item.type);
              const box = dims ? fitImageInitialBox(dims.w, dims.h) : { w: 360, h: 240 };
              await ingestRawMediaBlob(bytes, item.type, blob.name || 'image.png', capturedPos, {
                w: box.w,
                h: box.h,
                naturalWidth: dims?.w,
                naturalHeight: dims?.h,
              });
            });
            return;
          }
        }
      }
    }
    if (
      inEditable &&
      ephemeralTextBlockIdRef.current &&
      editingBlockId === ephemeralTextBlockIdRef.current
    ) {
      const text = e.clipboardData?.getData('text/plain')?.trim() ?? '';
      if (isSafeExternalHttpUrl(text) && !text.includes('\n')) {
        e.preventDefault();
        const pos = discardEphemeralBlockIfEmpty() ?? resolveInsertPosition(280, 120, { preferCursor: true });
        setEditingBlockId(null);
        insertBlock('link', { url: text, title: '', note: '' }, { wx: pos.wx, wy: pos.wy, w: 280, h: 120 });
        return;
      }
    }
    if (!inEditable) {
      const text = e.clipboardData?.getData('text/plain')?.trim() ?? '';
      if (isSafeExternalHttpUrl(text)) {
        e.preventDefault();
        const pos = resolveInsertPosition(280, 120, { preferCursor: true });
        insertBlock('link', { url: text, title: '', note: '' }, { wx: pos.wx, wy: pos.wy, w: 280, h: 120 });
      } else if (text.length > 0) {
        e.preventDefault();
        const estH = Math.max(48, Math.min(360, text.split('\n').length * 22 + 24));
        const pos = resolveInsertPosition(320, estH, { preferCursor: true });
        insertBlock('text', { text, bg: 'default' }, { wx: pos.wx, wy: pos.wy, w: 320, h: estH });
      }
    }
  };

  const handleExportTextBlockToFile = useCallback(
    async (text: string) => {
      try {
        const saved = await exportTextFile('note.md', (targetUri) => {
          const lower = targetUri.split(/[?#]/)[0]?.toLowerCase() ?? '';
          return cleanWysiwygForFileExport(text, lower.endsWith('.md') || lower.endsWith('.markdown'));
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
        setBlocks((prev) => prev.map(rewriteBlock));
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
        setBlocks((prev) => prev.map(markMissing));
        historyRef.current.mapBlocks(markMissing);
        const baseline = lastSavedRef.current.blocks;
        for (const [id, block] of baseline) baseline.set(id, markMissing(block));
      }
    });
  }, []);

  const importFileUrisAt = useCallback(
    async (uris: string[], wx: number, wy: number) => {
      const largeQueue: Array<{ probe: NotesProbeFileResult; pos?: { wx: number; wy: number } }> = [];
      for (let i = 0; i < uris.length; i += 1) {
        const uri = uris[i]!;
        const pos = { wx: wx + i * 24, wy: wy + i * 24 };
        if (uri.split(/[?#]/)[0]?.endsWith('/')) {
          setNoticeError(t('notes.drop_folder_unsupported'));
          continue;
        }
        try {
          const probe = await notesClient.probeFileUri(uri);
          const kind = classifyMediaKind(probe.mime, probe.title);
          if (kind === 'file') {
            const dot = probe.title.lastIndexOf('.');
            const ext = dot > 0 ? probe.title.slice(dot + 1).toLowerCase() : '';
            insertBlock(
              'file',
              { title: probe.title, ext, sizeBytes: probe.size_bytes, uri: probe.uri },
              { wx: pos.wx, wy: pos.wy, w: 260, h: 120, sourceUri: probe.uri },
            );
          } else if (
            (kind === 'audio' || kind === 'video') &&
            probe.size_bytes > getLargeMediaThresholdBytes()
          ) {
            largeQueue.push({ probe, pos });
            continue;
          } else {
            await ingestFileUriWithMode(probe, 'managed', pos);
          }
        } catch {
          setNoticeError(t('notes.save_failed'));
        }
      }
      if (largeQueue.length > 0) {
        setPendingLargeMediaQueue((prev) => [...prev, ...largeQueue]);
      }
    },
    [ingestFileUriWithMode, insertBlock, t],
  );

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
        void importFileUrisAt(uris, wx, wy);
      },
    });
  }, [importFileUrisAt, screenToWorld]);

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    const { wx, wy } = screenToWorld(e.clientX, e.clientY);

    // Priority 1: Explorer internal drag-and-drop URIs (`P2-08`).
    let explorerUris: string[] = [];
    const rawExplorer = e.dataTransfer?.getData(EXPLORER_DRAG_MIME);
    if (rawExplorer) {
      try {
        const parsed = JSON.parse(rawExplorer) as { uris?: unknown };
        if (Array.isArray(parsed.uris)) {
          explorerUris = parsed.uris.filter((u): u is string => typeof u === 'string' && u.length > 0);
        }
      } catch {
        // ignore malformed drag payload
      }
    }
    if (explorerUris.length === 0) {
      const active = getActiveExplorerDrag();
      if (active && active.uris.length > 0) {
        explorerUris = active.uris;
      }
    }
    if (explorerUris.length > 0) {
      e.preventDefault();
      void importFileUrisAt(explorerUris, wx, wy);
      return;
    }

    // Priority 2: OS file drops.
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    e.preventDefault();
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (!file) continue;
      const mime = file.type || 'application/octet-stream';
      const kind = classifyMediaKind(mime, file.name);
      if (kind === 'image' || kind === 'audio' || kind === 'video') {
        void file
          .arrayBuffer()
          .then((buf) =>
            ingestRawMediaBlob(new Uint8Array(buf), mime, file.name, {
              wx: wx + i * 24,
              wy: wy + i * 24,
            }),
          );
      }
    }
  };

  const duplicateSelection = useCallback(() => {
    if (selectedBlockIds.size === 0) return;
    pushHistory();
    const maxZ = blocksRef.current.reduce((m, b) => Math.max(m, b.z_index), 0);
    const dupes: CanvasBlockDto[] = [];
    let zOffset = 1;
    for (const id of selectedBlockIds) {
      const orig = blocksRef.current.find((b) => b.id === id);
      if (!orig) continue;
      dupes.push({
        ...orig,
        id: makeId('blk'),
        x: orig.x + 24,
        y: orig.y + 24,
        z_index: maxZ + zOffset++,
        updated_at: Date.now(),
      });
    }
    if (dupes.length > 0) {
      setBlocks((prev) => [...prev, ...dupes]);
      setSelectedBlockIds(new Set(dupes.map((d) => d.id)));
      setSelectedEdgeId(null);
      scheduleSave();
    }
  }, [pushHistory, scheduleSave, selectedBlockIds]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;
    const target = e.target as HTMLElement | null;
    const inEditable =
      target?.tagName === 'TEXTAREA' ||
      target?.tagName === 'INPUT' ||
      target?.isContentEditable;
    if (e.key === 'Escape') {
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
      const isButton = target?.tagName === 'BUTTON';
      if (!isButton) {
        e.preventDefault();
      }
      setSpacePressed(true);
      return;
    }
    if (!inEditable && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const k = e.key.toLowerCase();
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
      const hasMovable = blocksRef.current.some(
        (b) => selectedBlockIds.has(b.id) && !isBlockLocked(b.payload_json),
      );
      if (!hasMovable) return;
      pushHistory();
      setBlocks((prev) =>
        prev.map((b) =>
          selectedBlockIds.has(b.id) && !isBlockLocked(b.payload_json)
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

  const beginBlockDrag = (
    e: React.MouseEvent,
    block: CanvasBlockDto,
    opts?: { forceMove?: boolean },
  ) => {
    // These tools work on the page, also when the pointer is over a block.
    if (e.button !== 0 || spacePressed || toolMode === 'pan' || toolMode === 'insert_space') return;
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
      setEdgePreview({ x1: p1.x, y1: p1.y, x2: p1.x, y2: p1.y });
      return;
    }
    e.stopPropagation();
    const clickToEdit =
      block.block_type === 'text' &&
      !isBlockLocked(block.payload_json) &&
      !opts?.forceMove &&
      !e.shiftKey &&
      editingBlockId !== block.id;
    const nextSel = e.shiftKey
      ? new Set([...selectedBlockIds, block.id])
      : selectedBlockIds.has(block.id)
        ? new Set(selectedBlockIds)
        : new Set([block.id]);
    setSelectedBlockIds(nextSel);
    setSelectedEdgeId(null);
    const origPositions = new Map<string, { x: number; y: number; w: number; h: number }>();
    for (const id of nextSel) {
      const b = blockMap.get(id);
      if (b && !isBlockLocked(b.payload_json)) {
        origPositions.set(id, { x: b.x, y: b.y, w: b.w, h: b.h });
      }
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
      ...(clickToEdit ? { clickToEditBlockId: block.id } : {}),
    };
  };

  const updateSelectedEdge = (patch: Partial<{ curve: EdgeCurveKind; label: string | null }>) => {
    if (!selectedEdge) return;
    if (patch.curve !== undefined) {
      pushHistory();
    } else if (patch.label !== undefined && edgeLabelSnapshotIdRef.current !== selectedEdge.id) {
      pushHistory();
      edgeLabelSnapshotIdRef.current = selectedEdge.id;
    }
    const curStyle = parseEdgeStyle(selectedEdge.style_json);
    const nextStyle = patch.curve ? JSON.stringify({ ...curStyle, curve: patch.curve }) : selectedEdge.style_json;
    const nextLabel = patch.label !== undefined ? patch.label : selectedEdge.label;
    setEdges((prev) =>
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
      if (!(await flushSave())) return;
      const targetUri = await notesClient.pickExportOvnoteUri(
        `${pageTitleRef.current}.ovnote`,
      );
      if (!targetUri) return;
      const res = await notesClient.exportOvnote({
        scope: 'page',
        targetId: pageId,
        outputUri: targetUri,
      });
      setNoticeInfo(
        t('notes.export_success', {
          pages: res.pages_exported,
          assets: res.managed_assets_exported,
          linked: res.linked_assets_referenced,
        }),
      );
    } catch {
      setNoticeError(t('notes.export_failed'));
    }
  }, [flushSave, pageId, t]);

  const handleExportMarkdownDir = useCallback(async () => {
    setNoticeError(null);
    setNoticeInfo(null);
    try {
      if (!(await flushSave())) return;
      const dirUri = await systemClient.pickDirectoryUri();
      if (!dirUri) return;
      const res = await notesClient.exportMarkdownDir({
        scope: 'page',
        targetId: pageId,
        outputDirUri: dirUri,
      });
      setNoticeInfo(
        t('notes.export_success', {
          pages: res.pages_exported,
          assets: res.managed_assets_exported,
          linked: res.linked_assets_referenced,
        }),
      );
    } catch {
      setNoticeError(t('notes.export_failed'));
    }
  }, [flushSave, pageId, t]);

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
    });
    const unregKey = registerDocumentKeyHandler(docId, (e, ctx) => {
      if (e.defaultPrevented || e.isComposing) return false;
      if (e.key === 'F3' && !e.ctrlKey && !e.metaKey && !e.altKey && searchMatches.length > 0) {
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
        if (!ctx.isEditable) {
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
      if ((e.key === 'Delete' || e.key === 'Backspace') && !ctx.isEditable) {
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
        run: () => {
          const { wx, wy } = centerWorldCoords();
          createTextBlockAt(wx - 120, wy - 60);
        },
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
        group: t('shortcuts.group_canvas'),
        run: fitView,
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
    centerWorldCoords,
    createTextBlockAt,
    deleteSelection,
    docId,
    duplicateSelection,
    fitView,
    flushSave,
    handleExportMarkdownDir,
    handleExportOvnote,
    handleRedo,
    handleUndo,
    selectedBlockIds.size,
    selectedEdgeId,
    t,
    zoomAt,
  ]);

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
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onPaste={handlePaste}
      className="ov-canvas-stage-root flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--ov-bg)] text-[var(--ov-fg)] outline-none"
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
                  .filter((b) => b.block_type === 'text')
                  .sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x))[0];
                if (topText) {
                  editClickPointRef.current = null;
                  setSelectedBlockIds(new Set([topText.id]));
                  setSelectedEdgeId(null);
                  setEditingBlockId(topText.id);
                } else {
                  spawnEphemeralTextBlockAt(40, 24);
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
        onMouseDown={handleStageMouseDown}
        onMouseMove={handleStageMouseMove}
        onMouseUp={handleStageMouseUp}
        onMouseLeave={() => {
          lastPointerWorldRef.current = null;
          if (toolMode === 'insert_space' && !dragRef.current) setSpaceGuide(null);
        }}
        onDoubleClick={handleStageDoubleClick}
        onContextMenu={handleStageContextMenu}
        onDragOver={(ev) => ev.preventDefault()}
        onDrop={handleDrop}
        className={`relative min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--ov-bg)] ${
          spacePressed || toolMode === 'pan'
            ? 'cursor-grab'
            : toolMode === 'insert_space'
              ? 'cursor-ns-resize'
              : connectMode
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
              className="ov-num shrink-0 px-1 text-[11px] text-[var(--ov-muted)]"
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
          style={{
            transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.zoom})`,
            transformOrigin: '0 0',
          }}
          className="pointer-events-none absolute inset-0"
        >
          <CanvasEdgeLayer
            pageId={pageId}
            edges={edges}
            blockMap={blockMap}
            selectedEdgeId={selectedEdgeId}
            edgePreview={edgePreview}
            onSelectEdge={(edgeId) => {
              setSelectedEdgeId(edgeId);
              setSelectedBlockIds(new Set());
            }}
          />

          {visibleBlocks.map((block) => {
            const selected = selectedBlockIds.has(block.id);
            const editing = editingBlockId === block.id;
            const locked = isBlockLocked(block.payload_json);
            const isTextBlock = block.block_type === 'text';
            const isImageBlock = block.block_type === 'image';
            const textPayload = isTextBlock ? parseTextPayload(block.payload_json) : null;
            const textBg = textPayload?.bg ?? 'default';
            const isEmptyBlankNote = Boolean(
              isTextBlock && editing && textBg === 'default' && textPayload && textPayload.text === '',
            );
            const borderlessRest = (isTextBlock && textBg === 'default') || isImageBlock;
            const isSearchMatch = Boolean(searchOpen && normalizedSearchQuery && searchMatchIdSet.has(block.id));
            const isActiveSearchMatch = isSearchMatch && activeSearchMatch?.id === block.id;
            const knownTypes = new Set(['text', 'image', 'link', 'audio', 'video', 'file', 'doc_ref']);
            const testId = knownTypes.has(block.block_type)
              ? `canvas-block-${block.block_type}`
              : 'canvas-block-unknown';

            return (
              <div
                key={block.id}
                data-testid={testId}
                data-block-id={block.id}
                data-search-match={isActiveSearchMatch ? 'active' : isSearchMatch ? 'match' : undefined}
                onMouseDown={(ev) => beginBlockDrag(ev, block)}
                onDoubleClick={(ev) => {
                  ev.stopPropagation();
                  if (!locked && blockSupportsInlineEdit(block.block_type)) {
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
                        width: block.w,
                        minHeight:
                          textPayload?.verticalAlign && textPayload.verticalAlign !== 'top'
                            ? Math.max(36, block.h)
                            : 36,
                        height: 'auto',
                        zIndex: editing ? Math.max(block.z_index, 999) : block.z_index,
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
                className={`group pointer-events-auto flex flex-col border ${
                  isEmptyBlankNote
                    ? 'rounded-lg border-transparent bg-transparent shadow-none'
                    : isTextBlock && editing
                      ? textBg === 'default'
                        ? 'rounded-lg border-[var(--ov-border-subtle)] bg-transparent shadow-none'
                        : 'rounded-xl border-[var(--ov-border)]/60 bg-[var(--ov-surface)]/40 shadow-xs'
                      : selected
                        ? isImageBlock
                          ? 'rounded-lg border-[var(--ov-log-info)]/70 bg-transparent shadow-none'
                          : 'rounded-xl border-[var(--ov-log-info)]/70 bg-[var(--ov-surface)]/95 shadow-sm'
                        : isSearchMatch
                          ? 'rounded-xl border-[var(--ov-log-warn)] bg-[var(--ov-surface)] shadow-sm ring-1 ring-[var(--ov-log-warn)]'
                          : borderlessRest
                            ? isTextBlock
                              ? 'rounded-lg border-transparent bg-transparent shadow-none hover:border-[var(--ov-border-subtle)]'
                              : 'rounded-lg border-transparent bg-transparent shadow-none hover:border-[var(--ov-border)]/60'
                            : 'rounded-xl border-[var(--ov-border)]/80 bg-[var(--ov-surface)] shadow-xs'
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
                {isTextBlock && !isEmptyBlankNote && !locked && (
                  <button
                    type="button"
                    data-testid="canvas-block-drag-handle"
                    aria-label={t('notes.drag_container')}
                    title={t('notes.drag_container')}
                    onMouseDown={(ev) => {
                      ev.preventDefault();
                      beginBlockDrag(ev, block, { forceMove: true });
                    }}
                    className={`absolute -top-2.5 start-1/2 flex h-2.5 w-10 -translate-x-1/2 cursor-grab items-center justify-center rounded-full transition-opacity active:cursor-grabbing ${
                      editing || selected
                        ? 'opacity-100'
                        : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                    }`}
                  >
                    <span className="h-1 w-6 rounded-full bg-[var(--ov-border)] transition-colors group-hover:bg-[var(--ov-muted)]/60" />
                  </button>
                )}
                <div
                  className={
                    isTextBlock
                      ? 'flex min-h-[32px] min-w-0 flex-1 flex-col rounded-xl'
                      : 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl'
                  }
                >
                {renderCanvasBlockContent(
                  {
                    pageId,
                    block,
                    selected,
                    editing,
                    isEphemeralEmpty: Boolean(
                      ephemeralTextBlockIdRef.current === block.id &&
                        textPayload &&
                        textPayload.text.trim() === '',
                    ),
                    editorHandleRef: editing ? activeTextEditorRef : undefined,
                    initialClickPoint:
                      editing && editClickPointRef.current?.blockId === block.id
                        ? editClickPointRef.current
                        : null,
                    onActiveFormatsChange: editing ? setActiveTextFormats : undefined,
                    onCanvasUndo: runCanvasUndo,
                    onCanvasRedo: runCanvasRedo,
                    onLocalHistoryChange: editing ? setLocalEditHistory : undefined,
                    onChangePayload: (next, coalesceKey) =>
                      updateBlockPayload(block.id, next, coalesceKey),
                    onExitEdit: () => {
                      discardEphemeralBlockIfEmpty(block.id);
                      setEditingBlockId(null);
                    },
                    onExportTextToFile: (text) => void handleExportTextBlockToFile(text),
                    onOpenLightbox: (url, caption, rotation) =>
                      setLightbox({ url, caption, rotation }),
                    onAutoHeight: (neededH) => handleAutoHeight(block.id, neededH),
                    onNaturalImageSize: (natW, natH) =>
                      handleNaturalImageSize(block.id, natW, natH),
                    onPasteInlineImage: ingestInlineImage,
                    onRequestInsertMedia: () => void handleImportPickedFiles(),
                    onRequestInsertLink: () =>
                      insertBlock('link', { url: '', title: '', note: '' }, { w: 280, h: 148, edit: true }),
                    onOpenUri,
                    onOpenWithDefaultApp,
                    onLocateInExplorer,
                    onEditUri,
                    onJumpToRef,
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
                )}
                </div>

                {PORT_SIDES.map((side) => {
                  const posClass =
                    side === 'top'
                      ? 'left-1/2 -top-1.5 -translate-x-1/2'
                      : side === 'bottom'
                        ? 'left-1/2 -bottom-1.5 -translate-x-1/2'
                        : side === 'left'
                          ? '-left-1.5 top-1/2 -translate-y-1/2'
                          : '-right-1.5 top-1/2 -translate-y-1/2';
                  return (
                    <button
                      key={side}
                      type="button"
                      aria-label={t('notes.connect_port', { port: t(`notes.port_${side}`) })}
                      data-testid={`canvas-block-port-${side}`}
                      onMouseDown={(ev) => {
                        ev.stopPropagation();
                        const p1 = portPoint(block, side);
                        dragRef.current = {
                          kind: 'edge',
                          startClientX: ev.clientX,
                          startClientY: ev.clientY,
                          startViewport: viewportRef.current,
                          fromBlockId: block.id,
                          fromPort: side,
                        };
                        setEdgePreview({ x1: p1.x, y1: p1.y, x2: p1.x, y2: p1.y });
                      }}
                      className={`absolute ${posClass} h-3 w-3 cursor-crosshair rounded-full border border-[var(--ov-border)] bg-[var(--ov-bg)] transition-opacity hover:bg-[var(--ov-log-info)] ${
                        (selected && !editing) || connectMode
                          ? 'opacity-100'
                          : 'pointer-events-none opacity-0 focus-visible:pointer-events-auto focus-visible:opacity-100'
                      }`}
                    />
                  );
                })}

                {isTextBlock && !isEmptyBlankNote && !locked && (
                  <div
                    role="presentation"
                    aria-label={t('notes.resize_width')}
                    title={t('notes.resize_width')}
                    onMouseDown={(ev) => {
                      ev.stopPropagation();
                      const origPositions = new Map([
                        [block.id, { x: block.x, y: block.y, w: block.w, h: block.h }],
                      ]);
                      dragRef.current = {
                        kind: 'resize',
                        startClientX: ev.clientX,
                        startClientY: ev.clientY,
                        startViewport: viewportRef.current,
                        blockIds: [block.id],
                        origPositions,
                        snapshotTaken: false,
                        resizeAxis: 'width',
                      };
                    }}
                    className="group/resize-w absolute top-1 bottom-1 -end-1.5 flex w-3 cursor-ew-resize items-center justify-center"
                  >
                    <span
                      aria-hidden="true"
                      className={`h-6 w-[3px] rounded-full bg-[var(--ov-border)] transition-opacity group-hover/resize-w:bg-[var(--ov-log-info)] ${
                        editing || selected ? 'opacity-70' : 'opacity-0 group-hover:opacity-60'
                      }`}
                    />
                  </div>
                )}

                {(!isTextBlock || !editing) && !locked && (
                  <div
                    role="presentation"
                    aria-label={t('notes.resize_block')}
                    data-testid="canvas-block-resize"
                    onMouseDown={(ev) => {
                      ev.stopPropagation();
                      const origPositions = new Map([
                        [block.id, { x: block.x, y: block.y, w: block.w, h: block.h }],
                      ]);
                      let aspectRatio: number | null = null;
                      if (isImageBlock) {
                        const imgPayload = parseImagePayload(block.payload_json);
                        if (imgPayload?.naturalWidth && imgPayload?.naturalHeight) {
                          aspectRatio = imgPayload.naturalWidth / imgPayload.naturalHeight;
                        } else {
                          aspectRatio = block.w / Math.max(1, block.h);
                        }
                      }
                      dragRef.current = {
                        kind: 'resize',
                        startClientX: ev.clientX,
                        startClientY: ev.clientY,
                        startViewport: viewportRef.current,
                        blockIds: [block.id],
                        origPositions,
                        snapshotTaken: false,
                        resizeAxis: 'both',
                        aspectRatio,
                      };
                    }}
                    className={`absolute bottom-0 end-0 flex h-4 w-4 cursor-nwse-resize items-end justify-end p-0.5 text-[var(--ov-muted)] transition-opacity hover:text-[var(--ov-fg)] ${
                      selected ? 'opacity-90' : 'opacity-0 group-hover:opacity-60'
                    }`}
                  >
                    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" aria-hidden="true">
                      <path d="M9 3 3 9M9 6.5 6.5 9" />
                    </svg>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {blocks.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
            {t('notes.empty_page_hint')}
          </div>
        )}

        {selectedBlockIds.size >= 2 && !editingBlockId && (
          <div
            data-testid="canvas-multi-align-bar"
            data-canvas-ui-overlay="true"
            onMouseDown={(ev) => ev.stopPropagation()}
            onDoubleClick={(ev) => ev.stopPropagation()}
            className="pointer-events-auto absolute top-3 start-1/2 z-20 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-0.5 overflow-x-auto rounded-xl border border-[var(--ov-border)]/80 bg-[var(--ov-popover-bg)]/95 px-1.5 py-1 text-[11px] shadow-lg backdrop-blur-md"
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
              toolMode={toolMode}
              onChangeToolMode={(next) => {
                setToolMode(next);
                setSpaceGuide(null);
              }}
              onAddText={() => {
                const pos = resolveInsertPosition(460, 44);
                createTextBlockAt(pos.wx, pos.wy);
              }}
              onAddMedia={() => void handleImportPickedFiles()}
              onAddLink={() =>
                insertBlock('link', { url: '', title: '', note: '' }, { w: 280, h: 148, edit: true })
              }
              recording={recorder.recording}
              recordingElapsedSec={recorder.elapsedSec}
              onToggleRecording={() => {
                if (recorder.recording) recorder.stop();
                else void recorder.start();
              }}
            />

            <CanvasMinimapHud
              blocks={blocks}
              viewport={viewport}
              stageSize={stageSize}
              minimapOpen={minimapOpen}
              onToggleMinimap={() => setMinimapOpen((v) => !v)}
              onPanToWorld={(wx, wy) => {
                setViewport((vp) => ({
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
              void ingestFileUriWithMode(item.probe, choice, item.pos);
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
          <img
            src={lightbox.url}
            alt={lightbox.caption || t('notes.image_open_full')}
            onClick={(ev) => ev.stopPropagation()}
            style={
              lightbox.rotation ? { transform: `rotate(${lightbox.rotation}deg)` } : undefined
            }
            className="max-h-[80vh] max-w-[90vw] rounded object-contain shadow-xl"
          />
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
