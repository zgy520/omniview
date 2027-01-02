import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { CanvasBlockDto, CanvasEdgeDto, CanvasViewport, NotePageSnapshot } from '../../generated/core';
import { subscribeResourceMutated } from '../../services/resourceMutationBus';
import { notifyDirtyGuardChanged, registerDirtyGuard } from '../../utils/dirtyGuardRegistry';
import { relocateUriOnMutation, uriMatchesMutation } from '../../utils/directoryUri';
import { extractBlockSearchText } from './blockRegistry';
import { hasManagedCopy, parseEdgeStyle } from './blockSchemas';
import { buildEdgePath, portPoint } from './canvasGeometry';
import { CanvasHistoryStack } from './canvasHistory';
import { readingOrder } from './readingOrder';
import { pendingCanvasSaves, type CanvasBaseline, type CanvasSaveState } from './useCanvasSave';

interface UseCanvasSearchAndLifecycleOptions {
  viewId: string;
  pageId: string;
  blocks: CanvasBlockDto[];
  edges: CanvasEdgeDto[];
  blockMap: Map<string, CanvasBlockDto>;
  stageSize: { w: number; h: number };
  selectedBlockIds: Set<string>;
  searchOpen: boolean;
  searchQuery: string;
  searchIndex: number;
  focusBlockRequest?: { pageId: string; blockId: string; seq: number } | null;
  flushRef?: React.MutableRefObject<(() => Promise<boolean>) | null>;
  externalMergeRef?: React.MutableRefObject<((incoming: NotePageSnapshot) => void) | null>;
  stageRef: React.RefObject<HTMLDivElement | null>;
  worldRef: React.RefObject<HTMLDivElement | null>;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  latestSnapshotRef: React.MutableRefObject<NotePageSnapshot>;
  blocksRef: React.MutableRefObject<CanvasBlockDto[]>;
  edgesRef: React.MutableRefObject<CanvasEdgeDto[]>;
  viewportRef: React.MutableRefObject<CanvasViewport>;
  lastSavedRef: React.MutableRefObject<CanvasBaseline>;
  dirtyRef: React.MutableRefObject<boolean>;
  inFlight: React.MutableRefObject<Promise<boolean> | null>;
  saveTimerRef: React.MutableRefObject<number | null>;
  imports: React.MutableRefObject<Set<Promise<boolean>>>;
  recorderRef: React.MutableRefObject<{
    recording: boolean;
    finish: () => Promise<boolean>;
    discard: () => void;
  }>;
  historyRef: React.MutableRefObject<CanvasHistoryStack>;
  ephemeralTextBlockIdRef: React.MutableRefObject<string | null>;
  ephemeralExpandedFrameRef: React.MutableRefObject<{ blockId: string; frameId: string; prevH: number } | null>;
  ephemeralLinkBlockIdRef: React.MutableRefObject<string | null>;
  userGrowBlockIdsRef: React.MutableRefObject<Map<string, number>>;
  coalescedGrowSnapshotBlockRef: React.MutableRefObject<string | null>;
  activeAnchorRef: React.MutableRefObject<{ wx: number; wy: number; seq: number } | null>;
  pageTitleRef: React.MutableRefObject<string>;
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
  setSaveState: React.Dispatch<React.SetStateAction<CanvasSaveState>>;
  setHistoryVersion: React.Dispatch<React.SetStateAction<number>>;
  setSearchIndex: React.Dispatch<React.SetStateAction<number>>;
  bumpMediaRev: (blockIds: readonly string[]) => void;
  scheduleSave: () => void;
  scheduleViewportSave: () => void;
  flushSave: () => Promise<boolean>;
  flushAfterImports: () => Promise<boolean>;
  panBy: (delta: { dx: number; dy: number }) => void;
  shiftIntoView: (
    rect: { left: number; top: number; right: number; bottom: number },
    grouped?: { top: number; bottom: number },
  ) => { dx: number; dy: number };
}

export function useCanvasSearchAndLifecycle({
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
}: UseCanvasSearchAndLifecycleOptions) {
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
          pageId,
          settled,
          contentPending,
          baseline: () => lastSavedRef.current,
          blocks: blocksRef.current,
          edges: edgesRef.current,
          viewport: viewportRef.current,
        };
        pendingCanvasSaves.set(viewId, copy);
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
            viewId,
            isDirty: () => true,
            getTitle: () => pageTitleRef.current,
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
        void settled.then((ok) => {
          if (ok) release();
        });
      } else if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [
    activeAnchorRef,
    blocksRef,
    coalescedGrowSnapshotBlockRef,
    commitBlocks,
    commitEdges,
    commitViewport,
    dirtyRef,
    edgesRef,
    ephemeralExpandedFrameRef,
    ephemeralLinkBlockIdRef,
    ephemeralTextBlockIdRef,
    flushSave,
    historyRef,
    inFlight,
    lastSavedRef,
    latestSnapshotRef,
    pageId,
    pageTitleRef,
    saveTimerRef,
    scheduleSave,
    setEditingBlockId,
    setHistoryVersion,
    setSaveState,
    setSelectedBlockIds,
    setSelectedEdgeId,
    userGrowBlockIdsRef,
    viewId,
    viewportRef,
  ]);

  useEffect(() => {
    if (!flushRef) return;
    flushRef.current = flushAfterImports;
    return () => {
      if (flushRef.current === flushAfterImports) flushRef.current = null;
    };
  }, [flushRef, flushAfterImports]);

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
  }, [
    blocksRef,
    bumpMediaRev,
    coalescedGrowSnapshotBlockRef,
    commitBlocks,
    commitEdges,
    dirtyRef,
    edgesRef,
    ephemeralExpandedFrameRef,
    externalMergeRef,
    historyRef,
    lastSavedRef,
    pageId,
    userGrowBlockIdsRef,
  ]);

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
  }, [dirtyRef, flushAfterImports, imports, pageTitleRef, recorderRef, saveTimerRef, scheduleSave, viewId]);

  // Hot-rebind open canvas blocks via envelope fields only (payload_json stays opaque & untouched).
  useEffect(() => {
    return subscribeResourceMutated((evt) => {
      if (evt.kind === 'renamed' || evt.kind === 'moved') {
        if (!evt.target_uri) return;
        const rewriteBlock = (b: CanvasBlockDto): CanvasBlockDto => {
          if (!b.source_uri) return b;
          const nextSource = relocateUriOnMutation(b.source_uri, evt.uri, evt.target_uri!, evt.is_dir);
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
  }, [commitBlocks, historyRef, lastSavedRef]);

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

  const pendingTextCenter = useRef<string | null>(null);
  const focusSearchBlock = useCallback(
    (target: CanvasBlockDto) => {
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
    },
    [commitViewport, scheduleViewportSave, setSelectedBlockIds, setSelectedEdgeId, stageRef, stageSize.h, stageSize.w],
  );

  const revealTableCell = useCallback(
    (cell: HTMLElement) => {
      const rect = cell.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const toolbar = cell
        .closest('[data-testid="canvas-block-table"]')
        ?.querySelector('[data-canvas-table-toolbar]')
        ?.getBoundingClientRect();
      panBy(shiftIntoView(rect, toolbar?.height ? toolbar : undefined));
    },
    [panBy, shiftIntoView],
  );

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
  }, [commitViewport, selectedBlockIds, stageRef, worldRef]);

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
    [
      blockMap,
      commitViewport,
      focusSearchBlock,
      scheduleViewportSave,
      searchMatches,
      setEditingBlockId,
      setSearchIndex,
      setSelectedBlockIds,
      setSelectedEdgeId,
      stageSize.h,
      stageSize.w,
    ],
  );

  useEffect(() => {
    if (!searchOpen) return;
    searchInputRef.current?.focus({ preventScroll: true });
    searchInputRef.current?.select();
  }, [searchInputRef, searchOpen]);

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

  return {
    normalizedSearchQuery,
    searchMatches,
    searchMatchIdSet,
    searchMatchEdgeIdSet,
    activeSearchMatch,
    activeSearchBlockId,
    activeSearchEdgeId,
    focusSearchBlock,
    revealTableCell,
    focusSearchMatch,
  };
}
