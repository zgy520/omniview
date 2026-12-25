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
import { publishNotesPageChanged } from '../../services/notesBridge';
import { systemClient } from '../../services/systemClient';
import { editorClient } from '../../services/editorClient';
import { subscribeResourceMutated } from '../../services/resourceMutationBus';
import {
  EXPLORER_DRAG_MIME,
  getActiveExplorerDrag,
} from '../explorer/fileClipboard';
import {
  relocateUriOnMutation,
  uriMatchesMutation,
} from '../explorer/directoryUri';
import {
  notifyDirtyGuardChanged,
  registerDirtyGuard,
} from '../../utils/dirtyGuardRegistry';
import {
  classifyMediaKind,
  isSafeExternalHttpUrl,
  LARGE_MEDIA_THRESHOLD_BYTES,
  parseEdgeStyle,
  type EdgeCurveKind,
} from './blockSchemas';
import { AudioBlock } from './blocks/AudioBlock';
import { DocRefBlock } from './blocks/DocRefBlock';
import { FileCardBlock } from './blocks/FileCardBlock';
import { ImageBlock } from './blocks/ImageBlock';
import { LinkBlock } from './blocks/LinkBlock';
import { MediaImportModeDialog } from './blocks/MediaImportModeDialog';
import { RichTextBlock } from './blocks/RichTextBlock';
import { VideoBlock } from './blocks/VideoBlock';
import { CanvasHistoryStack } from './canvasHistory';
import { SpatialGridIndex } from './spatialIndex';
import { useModalFocusTrap } from '../../utils/focusTrap';
import {
  DISMISS_PRIORITY,
  registerDismissible,
  registerDocumentKeyHandler,
} from '../../utils/shortcut';
import { contributeViewerCommands } from '../../utils/commandRegistry';
import { registerViewportFitController } from '../../utils/viewportFitRegistry';
import { useAppStore } from '../../store/appStore';
import {
  IconAlignLeft,
  IconCheck,
  IconChevronDown,
  IconClose,
  IconConnect,
  IconExport,
  IconGrid,
  IconImage,
  IconLink,
  IconMic,
  IconRedo,
  IconSearch,
  IconSidebar,
  IconTrash,
  IconUndo,
} from '../Icons';
import { ViewerStatusItems } from '../ShellSlots';
import { ViewerMoreMenu } from '../ViewerMoreMenu';
import { ViewerZoomCapsule } from '../ViewerZoomCapsule';
import { useAudioRecorder } from './useAudioRecorder';

export interface CanvasViewportStageProps {
  viewId: string;
  docId?: number;
  pageSnapshot: NotePageSnapshot;
  pageTitle?: string;
  flushRef?: React.MutableRefObject<(() => Promise<boolean>) | null>;
  externalMergeRef?: React.MutableRefObject<((incoming: NotePageSnapshot) => void) | null>;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onOpenUri?: (uri: string) => void;
  onOpenWithDefaultApp?: (uri: string) => void;
  onLocateInExplorer?: (uri: string) => void;
  onEditUri?: (uri: string, line?: number) => void;
  onJumpToRef?: (uri: string, anchorJson?: string | null) => void;
}

const AUTOSAVE_DEBOUNCE_MS = 600;
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 3.0;
const SNAP_GRID = 8;
const SNAP_THRESHOLD = 6;

type SaveState = 'saved' | 'saving' | 'error';

interface SnapGuide {
  axis: 'x' | 'y';
  pos: number;
}

interface DragState {
  kind: 'pan' | 'move' | 'resize' | 'marquee' | 'edge';
  startClientX: number;
  startClientY: number;
  startViewport: CanvasViewport;
  blockIds?: string[];
  origPositions?: Map<string, { x: number; y: number; w: number; h: number }>;
  fromBlockId?: string;
  fromPort?: PortSide;
  curWorldX?: number;
  curWorldY?: number;
  snapshotTaken?: boolean;
  additive?: boolean;
}

type PortSide = 'top' | 'right' | 'bottom' | 'left';
const PORT_SIDES: readonly PortSide[] = ['top', 'right', 'bottom', 'left'];

function nearestPortSide(from: { x: number; y: number }, target: CanvasBlockDto): PortSide {
  const cx = target.x + target.w / 2;
  const cy = target.y + target.h / 2;
  const dx = from.x - cx;
  const dy = from.y - cy;
  if (Math.abs(dx / Math.max(1, target.w)) > Math.abs(dy / Math.max(1, target.h))) {
    return dx >= 0 ? 'right' : 'left';
  }
  return dy >= 0 ? 'bottom' : 'top';
}

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function extractBlockSearchText(block: CanvasBlockDto): string {
  const parts: string[] = [];
  if (block.fallback_text) parts.push(block.fallback_text);
  if (block.source_uri) parts.push(block.source_uri);
  try {
    const obj = JSON.parse(block.payload_json) as Record<string, unknown>;
    for (const key of ['text', 'title', 'excerpt', 'url', 'note', 'uri', 'caption']) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) parts.push(val);
    }
    if (Array.isArray(obj.timestamps)) {
      for (const ts of obj.timestamps) {
        if (ts && typeof ts === 'object') {
          const rec = ts as Record<string, unknown>;
          if (typeof rec.text === 'string' && rec.text.trim()) parts.push(rec.text);
          if (typeof rec.label === 'string' && rec.label.trim()) parts.push(rec.label);
        }
      }
    }
  } catch {
    // preserve non-JSON payloads unparsed
  }
  return parts.join('\n').toLowerCase();
}

function clampZoom(z: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(z * 100) / 100));
}

function blockEqual(a: CanvasBlockDto, b: CanvasBlockDto): boolean {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.w === b.w &&
    a.h === b.h &&
    a.z_index === b.z_index &&
    a.payload_json === b.payload_json &&
    a.source_uri === b.source_uri &&
    a.anchor_json === b.anchor_json &&
    a.fallback_text === b.fallback_text &&
    a.schema_version === b.schema_version &&
    a.block_type === b.block_type
  );
}

function edgeEqual(a: CanvasEdgeDto, b: CanvasEdgeDto): boolean {
  return (
    a.from_block_id === b.from_block_id &&
    a.to_block_id === b.to_block_id &&
    a.from_port === b.from_port &&
    a.to_port === b.to_port &&
    a.style_json === b.style_json &&
    a.label === b.label
  );
}

function portPoint(block: CanvasBlockDto, port: string): { x: number; y: number } {
  switch (port) {
    case 'left':
      return { x: block.x, y: block.y + block.h / 2 };
    case 'top':
      return { x: block.x + block.w / 2, y: block.y };
    case 'bottom':
      return { x: block.x + block.w / 2, y: block.y + block.h };
    case 'right':
    default:
      return { x: block.x + block.w, y: block.y + block.h / 2 };
  }
}

function portNormal(port: string): { dx: number; dy: number } {
  switch (port) {
    case 'left':
      return { dx: -1, dy: 0 };
    case 'top':
      return { dx: 0, dy: -1 };
    case 'bottom':
      return { dx: 0, dy: 1 };
    case 'right':
    default:
      return { dx: 1, dy: 0 };
  }
}

function buildEdgePath(
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  curve: EdgeCurveKind,
  fromPort: string = 'right',
  toPort: string = 'left',
): { d: string; midX: number; midY: number } {
  const midX = (p1.x + p2.x) / 2;
  const midY = (p1.y + p2.y) / 2;
  if (curve === 'straight') {
    return { d: `M ${p1.x} ${p1.y} L ${p2.x} ${p2.y}`, midX, midY };
  }
  if (curve === 'step') {
    return {
      d: `M ${p1.x} ${p1.y} L ${midX} ${p1.y} L ${midX} ${p2.y} L ${p2.x} ${p2.y}`,
      midX,
      midY,
    };
  }
  const dist = Math.max(40, Math.min(180, Math.hypot(p2.x - p1.x, p2.y - p1.y) * 0.4));
  const n1 = portNormal(fromPort);
  const n2 = portNormal(toPort);
  return {
    d: `M ${p1.x} ${p1.y} C ${p1.x + n1.dx * dist} ${p1.y + n1.dy * dist}, ${p2.x + n2.dx * dist} ${p2.y + n2.dy * dist}, ${p2.x} ${p2.y}`,
    midX,
    midY,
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
  const { t } = useTranslation('common');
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
  const [showGrid, setShowGrid] = useState(true);
  const [connectMode, setConnectMode] = useState(false);
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchIndex, setSearchIndex] = useState(0);
  const zoomWrapRef = useRef<HTMLDivElement | null>(null);
  const moreMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const [spacePressed, setSpacePressed] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>('saved');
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
    if (!searchOpen && !connectMode && !editingBlockId && selectedBlockIds.size === 0 && !selectedEdgeId) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      if (searchOpen) {
        setSearchOpen(false);
        rootRef.current?.focus({ preventScroll: true });
        return true;
      }
      if (connectMode) {
        setConnectMode(false);
        return true;
      }
      if (editingBlockId) {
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
  }, [searchOpen, connectMode, editingBlockId, selectedBlockIds, selectedEdgeId]);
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
  const handleStageMouseMoveRef = useRef<(e: { clientX: number; clientY: number }) => void>(() => {});
  const handleStageMouseUpRef = useRef<(e: { clientX: number; clientY: number }) => void>(() => {});
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const lastSavedRef = useRef<{
    blocks: Map<string, CanvasBlockDto>;
    edges: Map<string, CanvasEdgeDto>;
    viewport: CanvasViewport;
  }>({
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

  const flushSave = useCallback(async (): Promise<boolean> => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const prev = lastSavedRef.current;
    const curBlocks = blocksRef.current;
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
      notifyDirtyGuardChanged();
      return true;
    }

    setSaveState('saving');
    try {
      await notesClient.savePagePatch({
        pageId,
        viewport: vpChanged ? curVp : null,
        upsertBlocks,
        deleteBlockIds,
        upsertEdges,
        deleteEdgeIds,
      });
      lastSavedRef.current = {
        blocks: new Map(curBlocks.map((b) => [b.id, { ...b }])),
        edges: new Map(curEdges.map((e) => [e.id, { ...e }])),
        viewport: { ...curVp },
      };
      dirtyRef.current = false;
      setSaveState('saved');
      notifyDirtyGuardChanged();
      publishNotesPageChanged(pageId, viewId);
      return true;
    } catch {
      setSaveState('error');
      return false;
    }
  }, [pageId, viewId]);

  const scheduleSave = useCallback(() => {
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

  useEffect(() => {
    if (editingBlockId === null) {
      editSnapshotBlockRef.current = null;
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

  const insertBlock = useCallback(
    (
      blockType: string,
      payload: unknown,
      opts?: { wx?: number; wy?: number; w?: number; h?: number; sourceUri?: string | null; edit?: boolean },
    ) => {
      pushHistory();
      const center = centerWorldCoords();
      const w = opts?.w ?? 260;
      const h = opts?.h ?? 140;
      const wx = opts?.wx ?? center.wx - w / 2;
      const wy = opts?.wy ?? center.wy - h / 2;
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
        source_uri: opts?.sourceUri ?? null,
        anchor_json: null,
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
    [centerWorldCoords, pageId, pushHistory, scheduleSave],
  );

  const updateBlockPayload = useCallback(
    (blockId: string, nextJson: string, coalesceKey?: string) => {
      const current = blocksRef.current.find((item) => item.id === blockId);
      if (!current || current.payload_json === nextJson) return;
      if (editingBlockId === blockId) {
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
      setBlocks((prev) =>
        prev.map((item) =>
          item.id === blockId ? { ...item, payload_json: nextJson, updated_at: Date.now() } : item,
        ),
      );
      scheduleSave();
    },
    [editingBlockId, pushHistory, scheduleSave],
  );

  const ingestRawMediaBlob = useCallback(
    async (bytes: Uint8Array, mime: string, title: string, pos?: { wx: number; wy: number }) => {
      const kind = classifyMediaKind(mime, title);
      if (kind === 'file') return;
      try {
        const res = await notesClient.ingestAttachment(pageId, mime, bytes);
        if (kind === 'image') {
          insertBlock(
            'image',
            { attachmentId: res.attachment.id, mime: res.attachment.mime, caption: '', rotation: 0 },
            { wx: pos?.wx, wy: pos?.wy, w: 300, h: 240 },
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
            { wx: pos?.wx, wy: pos?.wy, w: 300, h: 170 },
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
            { wx: pos?.wx, wy: pos?.wy, w: 340, h: 260 },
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
              originalUri: probe.uri,
            },
            { wx: pos?.wx, wy: pos?.wy, w: 300, h: 240, sourceUri: probe.uri },
          );
        } else if (kind === 'audio') {
          insertBlock(
            'audio',
            {
              attachmentId: res.attachment.id,
              title: probe.title,
              mime: res.attachment.mime,
              storageMode: res.attachment.storage_mode,
              localUri: probe.uri,
              sizeBytes: probe.size_bytes,
              timestamps: [],
            },
            { wx: pos?.wx, wy: pos?.wy, w: 300, h: 180, sourceUri: probe.uri },
          );
        } else if (kind === 'video') {
          insertBlock(
            'video',
            {
              attachmentId: res.attachment.id,
              title: probe.title,
              mime: res.attachment.mime,
              storageMode: res.attachment.storage_mode,
              localUri: probe.uri,
              sizeBytes: probe.size_bytes,
              timestamps: [],
            },
            { wx: pos?.wx, wy: pos?.wy, w: 340, h: 260, sourceUri: probe.uri },
          );
        }
      } catch {
        setNoticeError(t('notes.save_failed'));
      }
    },
    [insertBlock, pageId, t],
  );

  const handleImportPickedFiles = useCallback(async () => {
    const uris = await systemClient.pickFileUris();
    if (uris.length === 0) return;
    setNoticeError(null);
    const largeQueue: Array<{ probe: NotesProbeFileResult; pos?: { wx: number; wy: number } }> = [];
    for (const uri of uris) {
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
              uri: probe.uri,
            },
            { w: 260, h: 112, sourceUri: probe.uri },
          );
          continue;
        }
        if ((kind === 'audio' || kind === 'video') && probe.size_bytes > LARGE_MEDIA_THRESHOLD_BYTES) {
          largeQueue.push({ probe });
          continue;
        }
        await ingestFileUriWithMode(probe, 'managed');
      } catch {
        setNoticeError(t('notes.save_failed'));
      }
    }
    if (largeQueue.length > 0) {
      setPendingLargeMediaQueue((prev) => [...prev, ...largeQueue]);
    }
  }, [ingestFileUriWithMode, insertBlock, t]);

  const recorder = useAudioRecorder(async (bytes, mime) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    await ingestRawMediaBlob(bytes, mime, `recording-${stamp}.webm`);
  });

  // Reset state strictly when switching to a DIFFERENT page id (never on title rename or external merge).
  useEffect(() => {
    const snap = latestSnapshotRef.current;
    historyRef.current.clear();
    setBlocks(snap.blocks);
    setEdges(snap.edges);
    setViewport(snap.viewport);
    setSelectedBlockIds(new Set());
    setSelectedEdgeId(null);
    setEditingBlockId(null);
    setSaveState('saved');
    dirtyRef.current = false;
    lastSavedRef.current = {
      blocks: new Map(snap.blocks.map((b) => [b.id, b])),
      edges: new Map(snap.edges.map((e) => [e.id, e])),
      viewport: snap.viewport,
    };
    setHistoryVersion((v) => v + 1);
    return () => {
      if (dirtyRef.current) {
        void flushSave();
      } else if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [pageId, flushSave]);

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
      if (incoming.page.id !== pageId) return;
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
          if (!incomingBlockIds.has(local.id) && !lastSavedRef.current.blocks.has(local.id)) {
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
          if (!incomingEdgeIds.has(local.id) && !lastSavedRef.current.edges.has(local.id)) {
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
      isDirty: () => dirtyRef.current,
      getTitle: () => pageTitleRef.current,
      save: flushSave,
      discard: async () => {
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
    if (showGrid) {
      const step = 32 * viewport.zoom;
      if (step >= 8) {
        const dotColor = style.getPropertyValue('--ov-border').trim() || 'rgba(128,128,128,0.25)';
        ctx.fillStyle = dotColor;
        const offsetX = ((viewport.x % step) + step) % step;
        const offsetY = ((viewport.y % step) + step) % step;
        for (let y = offsetY; y < stageSize.h; y += step) {
          for (let x = offsetX; x < stageSize.w; x += step) {
            ctx.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
          }
        }
      }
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
  }, [guides, marquee, showGrid, stageSize.h, stageSize.w, viewport.x, viewport.y, viewport.zoom]);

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

  const handleUndo = useCallback(() => {
    const prev = historyRef.current.undo({ blocks: blocksRef.current, edges: edgesRef.current });
    if (!prev) return;
    setEditingBlockId(null);
    setBlocks(prev.blocks);
    setEdges(prev.edges);
    setSelectedBlockIds(new Set());
    setSelectedEdgeId(null);
    setHistoryVersion((v) => v + 1);
    scheduleSave();
  }, [scheduleSave]);

  const handleRedo = useCallback(() => {
    const next = historyRef.current.redo({ blocks: blocksRef.current, edges: edgesRef.current });
    if (!next) return;
    setEditingBlockId(null);
    setBlocks(next.blocks);
    setEdges(next.edges);
    setSelectedBlockIds(new Set());
    setSelectedEdgeId(null);
    setHistoryVersion((v) => v + 1);
    scheduleSave();
  }, [scheduleSave]);

  const createTextBlockAt = useCallback(
    (wx: number, wy: number) => {
      insertBlock('text', { text: '', bg: 'default' }, { wx, wy, w: 240, h: 120, edit: true });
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
    pushHistory();
    const doomed = selectedBlockIds;
    setBlocks((prev) => prev.filter((b) => !doomed.has(b.id)));
    setEdges((prev) =>
      prev.filter((e) => !doomed.has(e.from_block_id) && !doomed.has(e.to_block_id)),
    );
    setSelectedBlockIds(new Set());
    setEditingBlockId(null);
    scheduleSave();
  }, [pushHistory, scheduleSave, selectedBlockIds, selectedEdgeId]);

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

  const handleStageMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button === 1 || spacePressed) {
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
    if (e.target !== stageRef.current && e.target !== bgCanvasRef.current) return;
    setEditingBlockId(null);
    setSelectedEdgeId(null);
    if (!e.shiftKey) setSelectedBlockIds(new Set());
    dragRef.current = {
      kind: 'marquee',
      startClientX: e.clientX,
      startClientY: e.clientY,
      startViewport: viewportRef.current,
      additive: e.shiftKey,
    };
  };

  const handleStageMouseMove = (e: { clientX: number; clientY: number }) => {
    const drag = dragRef.current;
    if (!drag) return;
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

    if (drag.kind === 'marquee') {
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
      if (!drag.snapshotTaken && (Math.abs(dxScreen) > 2 || Math.abs(dyScreen) > 2)) {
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
      const nw = Math.max(160, Math.round((orig.w + dxWorld) / SNAP_GRID) * SNAP_GRID);
      const nh = Math.max(96, Math.round((orig.h + dyWorld) / SNAP_GRID) * SNAP_GRID);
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

    if (drag.kind === 'marquee') {
      if (marquee && (marquee.w > 6 || marquee.h > 6)) {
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
      }
      setMarquee(null);
      return;
    }

    if (drag.kind === 'move' || drag.kind === 'resize') {
      setGuides([]);
      if (drag.snapshotTaken) scheduleSave();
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
    createTextBlockAt(wx, wy);
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const rect = stageRef.current?.getBoundingClientRect();
      const sx = e.clientX - (rect?.left ?? 0);
      const sy = e.clientY - (rect?.top ?? 0);
      const clampedDelta = Math.max(-240, Math.min(240, e.deltaY));
      const factor = Math.exp(-clampedDelta * 0.005);
      zoomAt(viewportRef.current.zoom * factor, sx, sy);
    } else {
      setViewport((vp) => ({
        ...vp,
        x: vp.x - e.deltaX,
        y: vp.y - e.deltaY,
      }));
      scheduleViewportSave();
    }
  };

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
        void file
          .arrayBuffer()
          .then((buf) => ingestRawMediaBlob(new Uint8Array(buf), file.type, file.name || 'image.png'));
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
            void blob
              .arrayBuffer()
              .then((buf) =>
                ingestRawMediaBlob(new Uint8Array(buf), item.type, blob.name || 'image.png'),
              );
            return;
          }
        }
      }
    }
    if (!inEditable) {
      const text = e.clipboardData?.getData('text/plain')?.trim() ?? '';
      if (isSafeExternalHttpUrl(text)) {
        e.preventDefault();
        insertBlock('link', { url: text, title: '', note: '' }, { w: 280, h: 120 });
      } else if (text.length > 0) {
        e.preventDefault();
        insertBlock('text', { text, bg: 'default' }, { w: 260, h: 120 });
      }
    }
  };

  const handleExportTextBlockToFile = useCallback(
    async (text: string) => {
      try {
        const targetUri = await editorClient.pickSaveUri('note.md');
        if (!targetUri) return;
        const draft = await editorClient.createDraft({
          title: 'note.md',
          initialText: text,
          encoding: 'utf8',
          lineEnding: 'lf',
        });
        // The OS Save dialog already confirmed overwrite if the target file exists.
        const saved = await editorClient.saveAs({
          draftId: draft.draft_id,
          targetUri,
          content: text,
          encoding: 'utf8',
          lineEnding: 'lf',
          forceOverwrite: true,
        });
        await editorClient.closeDraft(draft.draft_id).catch(() => {});
        if (saved.status !== 'saved') {
          setNoticeError(t('notes.save_failed'));
          return;
        }
        onEditUri?.(saved.uri);
      } catch {
        setNoticeError(t('notes.save_failed'));
      }
    },
    [onEditUri, t],
  );

  // Hot-rebind open canvas blocks on Explorer rename/move/delete mutations.
  useEffect(() => {
    const uriBasename = (raw: string): string => {
      const seg = raw.split(/[?#]/)[0]?.split(/[/\\]/).pop() ?? '';
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    };
    return subscribeResourceMutated((evt) => {
      if (evt.kind === 'renamed' || evt.kind === 'moved') {
        if (!evt.target_uri) return;
        const rewriteBlock = (b: CanvasBlockDto): CanvasBlockDto => {
          let changed = false;
          const nextSource = b.source_uri
            ? relocateUriOnMutation(b.source_uri, evt.uri, evt.target_uri!, evt.is_dir)
            : null;
          let finalSource = b.source_uri;
          if (nextSource && nextSource !== b.source_uri) {
            finalSource = nextSource;
            changed = true;
          }
          let finalPayload = b.payload_json;
          try {
            const obj = JSON.parse(b.payload_json) as Record<string, unknown>;
            let pChanged = false;
            let renamedTo: string | null = null;
            for (const key of ['uri', 'localUri', 'originalUri', 'sourceUri']) {
              const cur = obj[key];
              if (typeof cur === 'string') {
                const next = relocateUriOnMutation(cur, evt.uri, evt.target_uri!, evt.is_dir);
                if (next && next !== cur) {
                  const oldName = uriBasename(cur);
                  const newName = uriBasename(next);
                  if (!evt.is_dir && newName && newName !== oldName) {
                    renamedTo = newName;
                  }
                  obj[key] = next;
                  pChanged = true;
                }
              }
            }
            if (pChanged && renamedTo) {
              const oldName = uriBasename(evt.uri);
              if (
                typeof obj.title === 'string' &&
                (obj.title === oldName || b.block_type === 'file' || b.block_type === 'doc_ref')
              ) {
                obj.title = renamedTo;
              }
              if ('ext' in obj) {
                const dot = renamedTo.lastIndexOf('.');
                obj.ext =
                  dot > 0 && dot < renamedTo.length - 1
                    ? renamedTo.slice(dot + 1).toLowerCase()
                    : '';
              }
            }
            if (pChanged) {
              finalPayload = JSON.stringify(obj);
              changed = true;
            }
          } catch {
            // preserve unknown payload verbatim
          }
          return changed ? { ...b, source_uri: finalSource, payload_json: finalPayload } : b;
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
        setBlocks((prev) =>
          prev.map((b) => {
            if (
              b.block_type !== 'file' &&
              b.block_type !== 'doc_ref' &&
              b.block_type !== 'video' &&
              b.block_type !== 'audio'
            ) {
              return b;
            }
            const matchesSource =
              b.source_uri && uriMatchesMutation(b.source_uri, evt.uri, evt.is_dir);
            let matchesPayload = false;
            try {
              const obj = JSON.parse(b.payload_json) as Record<string, unknown>;
              const uriVal =
                typeof obj.uri === 'string'
                  ? obj.uri
                  : typeof obj.sourceUri === 'string'
                    ? obj.sourceUri
                    : typeof obj.localUri === 'string'
                      ? obj.localUri
                      : null;
              if (uriVal && uriMatchesMutation(uriVal, evt.uri, evt.is_dir)) {
                matchesPayload = true;
              }
              if (matchesSource || matchesPayload) {
                return { ...b, payload_json: JSON.stringify({ ...obj, sourceMissing: true }) };
              }
            } catch {
              // ignore non-object payloads
            }
            return b;
          }),
        );
      }
    });
  }, []);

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
      void (async () => {
        const largeQueue: Array<{ probe: NotesProbeFileResult; pos?: { wx: number; wy: number } }> = [];
        for (let i = 0; i < explorerUris.length; i += 1) {
          const uri = explorerUris[i]!;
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
              probe.size_bytes > LARGE_MEDIA_THRESHOLD_BYTES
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
      })();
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
      } else if (connectMode) {
        e.preventDefault();
        setConnectMode(false);
      } else if (editingBlockId) {
        e.preventDefault();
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
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'f') {
        e.preventDefault();
        setSearchOpen(true);
        window.requestAnimationFrame(() => {
          searchInputRef.current?.focus({ preventScroll: true });
          searchInputRef.current?.select();
        });
      } else if (k === 'z' && !inEditable) {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if (k === 'y' && !inEditable) {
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
      pushHistory();
      setBlocks((prev) =>
        prev.map((b) =>
          selectedBlockIds.has(b.id)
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

  const beginBlockDrag = (e: React.MouseEvent, block: CanvasBlockDto) => {
    if (e.button !== 0 || spacePressed) return;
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
      if (b) origPositions.set(id, { x: b.x, y: b.y, w: b.w, h: b.h });
    }
    dragRef.current = {
      kind: 'move',
      startClientX: e.clientX,
      startClientY: e.clientY,
      startViewport: viewportRef.current,
      blockIds: Array.from(nextSel),
      origPositions,
      snapshotTaken: false,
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
      await flushSave();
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
      await flushSave();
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
      zoomIn: () => zoomAt(viewportRef.current.zoom * 1.2),
      zoomOut: () => zoomAt(viewportRef.current.zoom / 1.2),
      resetZoom: () => zoomAt(1),
      getZoomLabel: () => `${Math.round(viewportRef.current.zoom * 100)}%`,
      toggleFind: openFind,
    });
    const unregKey = registerDocumentKeyHandler(docId, (e, ctx) => {
      if (e.defaultPrevented || e.isComposing) return false;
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
          if (k === 'z') {
            e.preventDefault();
            if (e.shiftKey) handleRedo();
            else handleUndo();
            return true;
          }
          if (k === 'y') {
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
        label: t('notes.toggle_grid'),
        group: t('shortcuts.group_canvas'),
        run: () => setShowGrid((g) => !g),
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
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--ov-bg)] text-[var(--ov-fg)] outline-none"
    >
      {!zenMode && (
      <div
        role="toolbar"
        aria-label={t('shortcuts.group_canvas')}
        className="ov-docbar flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 px-2 py-1 text-xs"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-0.5">
          <button
            type="button"
            onClick={onToggleSidebar}
            aria-label={t('notes.sidebar_toggle')}
            aria-pressed={sidebarOpen}
            className={`ov-btn-ghost ov-md-tool ov-md-tool-start shrink-0 ${sidebarOpen ? 'ov-btn-ghost-active' : ''}`}
          >
            <IconSidebar size={14} />
          </button>
          <span className="ov-divider" aria-hidden="true" />
          <button
            type="button"
            data-testid="canvas-add-text-btn"
            aria-label={t('notes.new_text_block')}
            onClick={() => {
              const { wx, wy } = centerWorldCoords();
              createTextBlockAt(wx - 120, wy - 60);
            }}
            className="ov-btn-ghost ov-md-tool ov-md-tool-start shrink-0"
          >
            <IconAlignLeft size={14} />
          </button>
          <button
            type="button"
            data-testid="canvas-add-media-btn"
            aria-label={t('notes.insert_media')}
            onClick={() => void handleImportPickedFiles()}
            className="ov-btn-ghost ov-md-tool shrink-0"
          >
            <IconImage size={14} />
          </button>
          <button
            type="button"
            data-testid="canvas-add-link-btn"
            aria-label={t('notes.insert_link')}
            onClick={() =>
              insertBlock('link', { url: '', title: '', note: '' }, { w: 280, h: 148, edit: true })
            }
            className="ov-btn-ghost ov-md-tool shrink-0"
          >
            <IconLink size={14} />
          </button>
          <button
            type="button"
            data-testid="canvas-record-audio-btn"
            aria-label={
              recorder.recording
                ? t('notes.record_stop', { sec: recorder.elapsedSec })
                : t('notes.record_start')
            }
            onClick={() => {
              if (recorder.recording) recorder.stop();
              else void recorder.start();
            }}
            className={`ov-btn-ghost h-7 shrink-0 gap-1 ${
              recorder.recording
                ? 'bg-[var(--ov-log-error-bg)] px-2 text-[var(--ov-danger)] font-medium'
                : 'ov-md-tool'
            }`}
          >
            <IconMic size={14} />
            {recorder.recording && (
              <span className="ov-num text-[11px]">{recorder.elapsedSec}s</span>
            )}
          </button>
          <button
            type="button"
            data-testid="canvas-connect-toggle"
            aria-label={t('notes.connect_blocks')}
            aria-pressed={connectMode}
            onClick={() => setConnectMode((prev) => !prev)}
            className={`ov-btn-ghost ov-md-tool shrink-0 ${connectMode ? 'ov-btn-ghost-active' : ''}`}
          >
            <IconConnect size={14} />
          </button>
          <span className="ov-divider" aria-hidden="true" />
          <button
            type="button"
            data-testid="canvas-undo-btn"
            aria-label={`${t('notes.undo')} (Ctrl+Z)`}
            disabled={!historyRef.current.canUndo}
            onClick={handleUndo}
            className="ov-btn-ghost ov-md-tool shrink-0 disabled:opacity-40"
          >
            <IconUndo size={14} />
          </button>
          <button
            type="button"
            data-testid="canvas-redo-btn"
            aria-label={`${t('notes.redo')} (Ctrl+Y)`}
            disabled={!historyRef.current.canRedo}
            onClick={handleRedo}
            className="ov-btn-ghost ov-md-tool shrink-0 disabled:opacity-40"
          >
            <IconRedo size={14} />
          </button>
          <button
            type="button"
            data-testid="canvas-delete-btn"
            aria-label={`${t('notes.delete_selected')} (Del)`}
            disabled={selectedBlockIds.size === 0 && !selectedEdgeId}
            onClick={deleteSelection}
            className="ov-btn-ghost ov-md-tool shrink-0 text-[var(--ov-danger)] disabled:opacity-40"
          >
            <IconTrash size={14} />
          </button>
          {selectedEdge && (
            <div className="ms-1 flex shrink-0 items-center gap-1 rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-1.5 py-0.5">
              {(['bezier', 'straight', 'step'] as EdgeCurveKind[]).map((curve) => {
                const active = (parseEdgeStyle(selectedEdge.style_json).curve ?? 'bezier') === curve;
                return (
                  <button
                    key={curve}
                    type="button"
                    data-testid={`canvas-edge-curve-${curve}`}
                    onClick={() => updateSelectedEdge({ curve })}
                    className={`h-5 rounded px-1.5 text-[10px] ${
                      active ? 'bg-[var(--ov-accent-soft)] font-medium' : 'text-[var(--ov-muted)]'
                    }`}
                  >
                    {t(`notes.edge_${curve}`)}
                  </button>
                );
              })}
              <input
                type="text"
                aria-label={t('notes.edge_label_placeholder')}
                data-testid="canvas-edge-label-input"
                value={selectedEdge.label ?? ''}
                placeholder={t('notes.edge_label_placeholder')}
                onChange={(ev) => updateSelectedEdge({ label: ev.target.value })}
                className="h-5 w-24 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1 text-[10px] outline-none"
              />
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="canvas-search-btn"
            aria-label={`${t('notes.search_canvas')} (Ctrl+F)`}
            aria-pressed={searchOpen}
            onClick={() => {
              setSearchOpen((prev) => {
                const next = !prev;
                if (!next) rootRef.current?.focus({ preventScroll: true });
                return next;
              });
            }}
            className={`ov-btn-ghost ov-md-tool shrink-0 ${searchOpen ? 'ov-btn-ghost-active' : ''}`}
          >
            <IconSearch size={14} />
          </button>
          <ViewerZoomCapsule
            wrapRef={zoomWrapRef}
            open={zoomMenuOpen}
            onToggle={() => setZoomMenuOpen((o) => !o)}
            onClose={() => setZoomMenuOpen(false)}
            zoomLabel={`${Math.round(viewport.zoom * 100)}%`}
            zoomInLabel={t('notes.zoom_in')}
            zoomOutLabel={t('notes.zoom_out')}
            zoomPresetsLabel={t('notes.zoom_reset')}
            onZoomIn={() => zoomAt(viewportRef.current.zoom * 1.2)}
            onZoomOut={() => zoomAt(viewportRef.current.zoom / 1.2)}
            triggerTestId="canvas-zoom-reset-btn"
            fitOptions={[
              {
                id: 'fit',
                label: t('notes.fit_view'),
                onSelect: fitView,
              },
              {
                id: 'reset',
                label: t('notes.zoom_reset'),
                shortcut: 'Ctrl+0',
                onSelect: () => zoomAt(1),
              },
            ]}
            presets={[0.5, 0.75, 1, 1.25, 1.5, 2].map((p) => ({
              key: p,
              label: `${Math.round(p * 100)}%`,
              active: Math.abs(viewport.zoom - p) < 0.01,
              onSelect: () => zoomAt(p),
            }))}
          />
          <ViewerMoreMenu
            wrapRef={moreMenuWrapRef}
            open={moreMenuOpen}
            label={t('notes.more_actions')}
            onToggle={() => setMoreMenuOpen((prev) => !prev)}
            buttonTestId="canvas-more-menu-btn"
            menuTestId="canvas-more-menu"
            menuClassName="w-56"
          >
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={showGrid}
              onClick={() => {
                setShowGrid((g) => !g);
                setMoreMenuOpen(false);
              }}
              className={`ov-menu-item justify-between gap-2 ${showGrid ? 'ov-menu-item-active' : ''}`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <IconGrid size={14} className="shrink-0 text-[var(--ov-muted)]" />
                <span className="truncate">{t('notes.toggle_grid')}</span>
              </span>
              {showGrid && <IconCheck size={12} className="shrink-0" />}
            </button>
            <div className="ov-menu-separator" />
            <button
              type="button"
              role="menuitem"
              data-testid="canvas-export-ovnote-btn"
              onClick={() => {
                setMoreMenuOpen(false);
                void handleExportOvnote();
              }}
              className="ov-menu-item gap-2"
            >
              <IconExport size={14} className="shrink-0 text-[var(--ov-muted)]" />
              <span className="truncate">{t('notes.export_ovnote')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="canvas-export-markdown-btn"
              onClick={() => {
                setMoreMenuOpen(false);
                void handleExportMarkdownDir();
              }}
              className="ov-menu-item gap-2"
            >
              <IconExport size={14} className="shrink-0 text-[var(--ov-muted)]" />
              <span className="truncate">{t('notes.export_markdown')}</span>
            </button>
          </ViewerMoreMenu>
        </div>
      </div>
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

      <div
        ref={stageRef}
        data-testid="notes-canvas-stage"
        onMouseDown={handleStageMouseDown}
        onMouseMove={handleStageMouseMove}
        onMouseUp={handleStageMouseUp}
        onDoubleClick={handleStageDoubleClick}
        onWheel={handleWheel}
        onDragOver={(ev) => ev.preventDefault()}
        onDrop={handleDrop}
        className={`relative min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--ov-bg)] ${
          spacePressed ? 'cursor-grab' : connectMode ? 'cursor-crosshair' : 'cursor-default'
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
          <svg
            width="1"
            height="1"
            style={{ overflow: 'visible' }}
            className="pointer-events-none absolute inset-0"
          >
            <defs>
              <marker
                id={`ov-arrow-${pageId}`}
                markerWidth="10"
                markerHeight="7"
                refX="9"
                refY="3.5"
                orient="auto"
              >
                <polygon points="0 0, 10 3.5, 0 7" fill="var(--ov-muted)" />
              </marker>
            </defs>
            {edges.map((edge) => {
              const from = blockMap.get(edge.from_block_id);
              const to = blockMap.get(edge.to_block_id);
              if (!from || !to) return null;
              const p1 = portPoint(from, edge.from_port);
              const p2 = portPoint(to, edge.to_port);
              const curve = parseEdgeStyle(edge.style_json).curve ?? 'bezier';
              const { d, midX, midY } = buildEdgePath(p1, p2, curve, edge.from_port, edge.to_port);
              const selected = selectedEdgeId === edge.id;
              return (
                <g key={edge.id}>
                  <path
                    d={d}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={12}
                    style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      setSelectedEdgeId(edge.id);
                      setSelectedBlockIds(new Set());
                    }}
                  />
                  <path
                    data-testid="canvas-edge-path"
                    d={d}
                    fill="none"
                    stroke={selected ? 'var(--ov-log-info)' : 'var(--ov-muted)'}
                    strokeWidth={selected ? 2.5 : 1.5}
                    markerEnd={`url(#ov-arrow-${pageId})`}
                    style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      setSelectedEdgeId(edge.id);
                      setSelectedBlockIds(new Set());
                    }}
                  />
                  {edge.label && (
                    <text
                      x={midX}
                      y={midY - 6}
                      textAnchor="middle"
                      fontSize="11"
                      fill="var(--ov-fg)"
                    >
                      {edge.label}
                    </text>
                  )}
                </g>
              );
            })}
            {edgePreview && (
              <line
                x1={edgePreview.x1}
                y1={edgePreview.y1}
                x2={edgePreview.x2}
                y2={edgePreview.y2}
                stroke="var(--ov-log-info)"
                strokeWidth="1.5"
                strokeDasharray="5 4"
              />
            )}
          </svg>

          {visibleBlocks.map((block) => {
            const selected = selectedBlockIds.has(block.id);
            const editing = editingBlockId === block.id;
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
                  if (block.block_type === 'text' || block.block_type === 'link') {
                    setEditingBlockId(block.id);
                    setSelectedBlockIds(new Set([block.id]));
                  }
                }}
                style={{
                  position: 'absolute',
                  left: block.x,
                  top: block.y,
                  width: block.w,
                  height: block.h,
                  zIndex: block.z_index,
                }}
                className={`group pointer-events-auto flex flex-col rounded-md border bg-[var(--ov-surface)] shadow-sm ${
                  selected
                    ? 'border-[var(--ov-log-info)] ring-1 ring-[var(--ov-log-info)]'
                    : isSearchMatch
                      ? 'border-amber-400/80 ring-1 ring-amber-400/80'
                      : 'border-[var(--ov-border)]'
                }`}
              >
                <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-md">
                {block.block_type === 'text' ? (
                  <RichTextBlock
                    payloadJson={block.payload_json}
                    editing={editing}
                    onChangePayload={(next) => updateBlockPayload(block.id, next)}
                    onExitEdit={() => setEditingBlockId(null)}
                    onExportToFile={(text) => void handleExportTextBlockToFile(text)}
                  />
                ) : block.block_type === 'image' ? (
                  <ImageBlock
                    pageId={pageId}
                    payloadJson={block.payload_json}
                    selected={selected}
                    onChangePayload={(next, coalesceKey) =>
                      updateBlockPayload(block.id, next, coalesceKey)
                    }
                    onOpenLightbox={(url, caption, rotation) =>
                      setLightbox({ url, caption, rotation })
                    }
                  />
                ) : block.block_type === 'link' ? (
                  <LinkBlock
                    payloadJson={block.payload_json}
                    editing={editing}
                    onChangePayload={(next) => updateBlockPayload(block.id, next)}
                    onExitEdit={() => setEditingBlockId(null)}
                  />
                ) : block.block_type === 'audio' ? (
                  <AudioBlock
                    pageId={pageId}
                    payloadJson={block.payload_json}
                    onChangePayload={(next) => updateBlockPayload(block.id, next)}
                    onOpenWithDefaultApp={onOpenWithDefaultApp}
                  />
                ) : block.block_type === 'video' ? (
                  <VideoBlock
                    pageId={pageId}
                    payloadJson={block.payload_json}
                    onChangePayload={(next) => updateBlockPayload(block.id, next)}
                    onOpenWithDefaultApp={onOpenWithDefaultApp}
                  />
                ) : block.block_type === 'file' ? (
                  <FileCardBlock
                    payloadJson={block.payload_json}
                    onOpenUri={onOpenUri}
                    onOpenWithDefaultApp={onOpenWithDefaultApp}
                    onLocateInExplorer={onLocateInExplorer}
                    onEditUri={(uri) => onEditUri?.(uri)}
                  />
                ) : block.block_type === 'doc_ref' ? (
                  <DocRefBlock
                    payloadJson={block.payload_json}
                    anchorJson={block.anchor_json}
                    onJumpToRef={onJumpToRef}
                    onLocateInExplorer={onLocateInExplorer}
                    onEditUri={onEditUri}
                  />
                ) : (
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1 overflow-hidden p-2.5 text-xs">
                    <div className="truncate font-semibold text-[var(--ov-fg)]">
                      {t('notes.unknown_block_title', {
                        type: block.block_type,
                        version: block.schema_version,
                      })}
                    </div>
                    <div className="min-h-0 flex-1 overflow-auto text-[11px] wrap-anywhere text-[var(--ov-muted)]">
                      {block.fallback_text || t('notes.unknown_block_desc')}
                    </div>
                  </div>
                )}
                </div>

                {PORT_SIDES.map((side) => {
                  const posClass =
                    side === 'top'
                      ? 'left-1/2 -top-1.5 -translate-x-1/2'
                      : side === 'bottom'
                        ? 'left-1/2 -bottom-1.5 -translate-x-1/2'
                        : side === 'left'
                          ? '-start-1.5 top-1/2 -translate-y-1/2'
                          : '-end-1.5 top-1/2 -translate-y-1/2';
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
                        selected || connectMode ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                      }`}
                    />
                  );
                })}

                <div
                  role="presentation"
                  aria-label={t('notes.resize_block')}
                  data-testid="canvas-block-resize"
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
              </div>
            );
          })}
        </div>

        {blocks.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
            {t('notes.empty_page_hint')}
          </div>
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
