import { useCallback } from 'react';
import type { CanvasBlockDto, CanvasEdgeDto, CanvasViewport } from '../../generated/core';
import type { RichTextEditorHandle } from './blocks/RichTextBlock';
import type { TableUndoHandle } from './blocks/TableBlock';
import { isBlockLocked, parseLinkPayload } from './blockSchemas';
import { buildClip, type CanvasClip } from './canvasClipboard';
import { boundsOf, withFrameContents } from './canvasFrames';
import { blockEqual, clampZoom, edgeEqual } from './canvasGeometry';
import { CanvasHistoryStack } from './canvasHistory';
import { isBlankNote, parseTextPayload } from './textPayload';

interface UseCanvasHistoryAndAlignOptions {
  pageId: string;
  stageSize: { w: number; h: number };
  blocksRef: React.MutableRefObject<CanvasBlockDto[]>;
  edgesRef: React.MutableRefObject<CanvasEdgeDto[]>;
  viewportRef: React.MutableRefObject<CanvasViewport>;
  historyRef: React.MutableRefObject<CanvasHistoryStack>;
  userGrowBlockIdsRef: React.MutableRefObject<Map<string, number>>;
  coalescedGrowSnapshotBlockRef: React.MutableRefObject<string | null>;
  ephemeralTextBlockIdRef: React.MutableRefObject<string | null>;
  ephemeralLinkBlockIdRef: React.MutableRefObject<string | null>;
  ephemeralExpandedFrameRef: React.MutableRefObject<{ blockId: string; frameId: string; prevH: number } | null>;
  activeTextEditorRef: React.MutableRefObject<RichTextEditorHandle | null>;
  activeTableUndoRef: React.MutableRefObject<TableUndoHandle | null>;
  selectedBlockIds: Set<string>;
  selectedEdgeId: string | null;
  selectedEdge: CanvasEdgeDto | null;
  blockMap: Map<string, CanvasBlockDto>;
  editingBlockId: string | null;
  restoreEphemeralFrame: (list: CanvasBlockDto[], blockId: string) => CanvasBlockDto[];
  commitBlocks: (
    updater: CanvasBlockDto[] | ((prev: CanvasBlockDto[]) => CanvasBlockDto[]),
  ) => CanvasBlockDto[];
  commitEdges: (
    updater: CanvasEdgeDto[] | ((prev: CanvasEdgeDto[]) => CanvasEdgeDto[]),
  ) => CanvasEdgeDto[];
  commitViewport: (
    updater: CanvasViewport | ((prev: CanvasViewport) => CanvasViewport),
  ) => void;
  setSelectedBlockIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  setSelectedEdgeId: React.Dispatch<React.SetStateAction<string | null>>;
  setEditingBlockId: React.Dispatch<React.SetStateAction<string | null>>;
  setHistoryVersion: React.Dispatch<React.SetStateAction<number>>;
  pushHistory: () => void;
  scheduleSave: () => void;
  scheduleViewportSave: () => void;
  insertClip: (clip: CanvasClip, at: { wx: number; wy: number }) => Promise<void>;
}

export function useCanvasHistoryAndAlign({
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
}: UseCanvasHistoryAndAlignOptions) {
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
      if (ephemBlock && ephemBlock.block_type === 'text' && isBlankNote(ephemBlock.payload_json)) {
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
    const prev = historyRef.current.undoDifferent(current, canvasSnapshotsEqual);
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
  }, [
    blocksRef,
    canvasSnapshotsEqual,
    coalescedGrowSnapshotBlockRef,
    commitBlocks,
    commitEdges,
    edgesRef,
    ephemeralExpandedFrameRef,
    ephemeralLinkBlockIdRef,
    ephemeralTextBlockIdRef,
    historyRef,
    restoreEphemeralFrame,
    scheduleSave,
    setEditingBlockId,
    setHistoryVersion,
    setSelectedBlockIds,
    setSelectedEdgeId,
    userGrowBlockIdsRef,
  ]);

  const runCanvasRedo = useCallback(() => {
    const current = { blocks: blocksRef.current, edges: edgesRef.current };
    const next = historyRef.current.redoDifferent(current, canvasSnapshotsEqual);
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
  }, [
    blocksRef,
    canvasSnapshotsEqual,
    coalescedGrowSnapshotBlockRef,
    commitBlocks,
    commitEdges,
    edgesRef,
    ephemeralExpandedFrameRef,
    historyRef,
    scheduleSave,
    setEditingBlockId,
    setHistoryVersion,
    setSelectedBlockIds,
    setSelectedEdgeId,
    userGrowBlockIdsRef,
  ]);

  const handleUndo = useCallback(() => {
    if (editingBlockId && (activeTextEditorRef.current ?? activeTableUndoRef.current)?.undo()) {
      return;
    }
    runCanvasUndo();
  }, [activeTableUndoRef, activeTextEditorRef, editingBlockId, runCanvasUndo]);

  const handleRedo = useCallback(() => {
    if (editingBlockId && (activeTextEditorRef.current ?? activeTableUndoRef.current)?.redo()) {
      return;
    }
    runCanvasRedo();
  }, [activeTableUndoRef, activeTextEditorRef, editingBlockId, runCanvasRedo]);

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
    [blocksRef, commitBlocks, commitEdges, editingBlockId, pushHistory, scheduleSave, setEditingBlockId, setSelectedBlockIds],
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
  }, [commitEdges, deleteBlocks, pushHistory, scheduleSave, selectedBlockIds, selectedEdgeId, setSelectedEdgeId]);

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
    [commitViewport, scheduleViewportSave, stageSize.h, stageSize.w, viewportRef],
  );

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
  }, [blocksRef, commitViewport, fitBlocks, scheduleViewportSave]);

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
  }, [blockMap, blocksRef, fitBlocks, selectedBlockIds, selectedEdge]);

  const movableIds = useCallback(
    (ids: ReadonlySet<string>): Set<string> => {
      const unlocked = blocksRef.current.filter((b) => !isBlockLocked(b.payload_json));
      return withFrameContents(
        new Set(unlocked.filter((b) => ids.has(b.id)).map((b) => b.id)),
        unlocked,
      );
    },
    [blocksRef],
  );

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
    [blocksRef, commitBlocks, movableIds, pushHistory, scheduleSave, selectedBlockIds],
  );

  const duplicateBlocks = useCallback(
    (ids: ReadonlySet<string>) => {
      const clip = buildClip(ids, blocksRef.current, edgesRef.current, pageId);
      const from = clip && boundsOf(clip.blocks);
      if (clip && from) void insertClip(clip, { wx: from.x + 24, wy: from.y + 24 });
    },
    [blocksRef, edgesRef, insertClip, pageId],
  );

  const duplicateSelection = useCallback(
    () => duplicateBlocks(selectedBlockIds),
    [duplicateBlocks, selectedBlockIds],
  );

  return {
    runCanvasUndo,
    runCanvasRedo,
    handleUndo,
    handleRedo,
    deleteBlocks,
    deleteSelection,
    zoomAt,
    fitBlocks,
    fitView,
    zoomToSelection,
    movableIds,
    alignSelectedBlocks,
    duplicateBlocks,
    duplicateSelection,
  };
}
