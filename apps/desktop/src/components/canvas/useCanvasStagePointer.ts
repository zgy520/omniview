import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { CanvasBlockDto, CanvasEdgeDto, CanvasViewport } from '../../generated/core';
import { isBlockLocked, isLineShape, patchJson, type EdgeCurveKind, type ShapeKind } from './blockSchemas';
import { buildClip, instantiateClip } from './canvasClipboard';
import type { CanvasEdgePreview, EdgeEnd } from './CanvasEdgeLayer';
import { boundsOf, enclosingFrameAt, isFrame, rectContains } from './canvasFrames';
import {
  makeId,
  nearestPortSide,
  portPoint,
  resolveEdgeDropTarget,
  SNAP_GRID,
  SNAP_THRESHOLD,
  type PortSide,
} from './canvasGeometry';
import type { CanvasHistoryStack } from './canvasHistory';
import {
  constrainToAxis,
  drawnShape,
  resizeRect,
  snapToOthers,
  type ResizeHandle,
  type SnapGuide,
} from './canvasTransform';
import { edgePanSpeed } from './canvasViewport';
import type { CanvasToolMode } from './CanvasFloatingDock';
import type { SpatialGridIndex } from './spatialIndex';
import { newTextPayload } from './textPayload';

export interface StagePointer {
  clientX: number;
  clientY: number;
  shiftKey?: boolean;
  ctrlKey?: boolean;
}

export interface DragState {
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

const OPPOSITE_SIDE: Record<PortSide, PortSide> = {
  top: 'bottom',
  right: 'left',
  bottom: 'top',
  left: 'right',
};

export interface UseCanvasStagePointerOptions {
  pageId: string;
  toolMode: CanvasToolMode;
  shapeKind: ShapeKind;
  spacePressed: boolean;
  connectMode: boolean;
  editingBlockId: string | null;
  selectedBlockIds: Set<string>;
  selectedEdgeId: string | null;
  stageSize: { w: number; h: number };
  blockMap: Map<string, CanvasBlockDto>;
  visibleBlocks: CanvasBlockDto[];
  rootRef: MutableRefObject<HTMLDivElement | null>;
  stageRef: MutableRefObject<HTMLDivElement | null>;
  bgCanvasRef: MutableRefObject<HTMLCanvasElement | null>;
  dragRef: MutableRefObject<DragState | null>;
  blocksRef: MutableRefObject<CanvasBlockDto[]>;
  edgesRef: MutableRefObject<CanvasEdgeDto[]>;
  viewportRef: MutableRefObject<CanvasViewport>;
  spatialRef: MutableRefObject<SpatialGridIndex>;
  historyRef: MutableRefObject<CanvasHistoryStack>;
  ephemeralTextBlockIdRef: MutableRefObject<string | null>;
  coalescedGrowSnapshotBlockRef: MutableRefObject<string | null>;
  editClickPointRef: MutableRefObject<{ blockId: string; x: number; y: number } | null>;
  lastPointerRef: MutableRefObject<{ clientX: number; clientY: number } | null>;
  handleStageMouseMoveRef: MutableRefObject<(e: StagePointer) => void>;
  handleStageMouseUpRef: MutableRefObject<(e: StagePointer) => void>;
  screenToWorld: (clientX: number, clientY: number) => { wx: number; wy: number; sx: number; sy: number };
  discardEphemeralBlockIfEmpty: (blockId?: string | null) => { wx: number; wy: number } | null;
  spawnEphemeralTextBlockAt: (wx: number, wy: number) => void;
  insertBlock: (
    blockType: string,
    payload: Record<string, unknown>,
    opts?: {
      wx?: number;
      wy?: number;
      w?: number;
      h?: number;
      edit?: boolean;
      ephemeral?: boolean;
    },
  ) => string;
  markUserGrowBlock: (blockId: string) => void;
  pushHistory: () => void;
  scheduleSave: () => void;
  scheduleViewportSave: () => void;
  commitBlocks: (next: CanvasBlockDto[] | ((prev: CanvasBlockDto[]) => CanvasBlockDto[])) => void;
  commitEdges: (next: CanvasEdgeDto[] | ((prev: CanvasEdgeDto[]) => CanvasEdgeDto[])) => void;
  commitViewport: (next: CanvasViewport | ((prev: CanvasViewport) => CanvasViewport)) => void;
  setBlocks: Dispatch<SetStateAction<CanvasBlockDto[]>>;
  setSelectedBlockIds: Dispatch<SetStateAction<Set<string>>>;
  setSelectedEdgeId: Dispatch<SetStateAction<string | null>>;
  setEditingBlockId: Dispatch<SetStateAction<string | null>>;
  setSpaceGuide: Dispatch<SetStateAction<{ y: number; dy: number } | null>>;
  setSpacePressed: Dispatch<SetStateAction<boolean>>;
  setShapePreview: Dispatch<SetStateAction<ReturnType<typeof drawnShape> | null>>;
  setToolMode: Dispatch<SetStateAction<CanvasToolMode>>;
  setMarquee: Dispatch<SetStateAction<{ x: number; y: number; w: number; h: number } | null>>;
  setGuides: Dispatch<SetStateAction<SnapGuide[]>>;
  setEdgePreview: Dispatch<SetStateAction<CanvasEdgePreview | null>>;
  setHistoryVersion: Dispatch<SetStateAction<number>>;
}

export function useCanvasStagePointer({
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
}: UseCanvasStagePointerOptions) {
  const edgePanFrame = useRef<number | null>(null);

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
  }, [commitBlocks, commitEdges, commitViewport, dragRef, historyRef, setEdgePreview, setGuides, setHistoryVersion, setMarquee, setSelectedBlockIds, setShapePreview, setSpaceGuide]);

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
  }, [cancelActiveDrag, dragRef, handleStageMouseMoveRef, handleStageMouseUpRef, scheduleSave, scheduleViewportSave, setEdgePreview, setGuides, setMarquee, setSpacePressed, setSpaceGuide, stageRef]);

  return {
    handleStageMouseDown,
    handleStageMouseMove,
    handleStageMouseUp,
    cancelActiveDrag,
  };
}
