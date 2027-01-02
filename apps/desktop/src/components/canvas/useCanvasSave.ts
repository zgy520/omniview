import { useCallback, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { TFunction } from 'i18next';
import type { CanvasBlockDto, CanvasEdgeDto, CanvasViewport } from '../../generated/core';
import { publishNotesPageChanged } from '../../services/notesBridge';
import { notesClient } from '../../services/notesClient';
import { isTauriRuntime } from '../../services/transport';
import { notifyDirtyGuardChanged } from '../../utils/dirtyGuardRegistry';
import { parseLinkPayload } from './blockSchemas';
import {
  CanvasConflictError,
  isCanvasConflict,
  mergeConflict,
  notesErrorDetail,
  type ConflictChoice,
} from './canvasConflict';
import { blockContentEqual, blockEqual, edgeEqual } from './canvasGeometry';
import type { CanvasHistoryStack } from './canvasHistory';
import { isBlankNote } from './textPayload';

export interface CanvasBaseline {
  blocks: Map<string, CanvasBlockDto>;
  edges: Map<string, CanvasEdgeDto>;
  viewport: CanvasViewport;
}

export type CanvasSaveState = 'saved' | 'saving' | 'error';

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
export const pendingCanvasSaves = new Map<
  string,
  {
    pageId: string;
    settled: Promise<boolean>;
    contentPending: boolean;
    baseline: () => CanvasBaseline;
    blocks: CanvasBlockDto[];
    edges: CanvasEdgeDto[];
    viewport: CanvasViewport;
  }
>();

const AUTOSAVE_DEBOUNCE_MS = 600;
/** Waits after a failed save. The last one repeats until a save succeeds. */
const SAVE_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;

export interface UseCanvasSaveOptions {
  pageId: string;
  viewId: string;
  t: TFunction;
  mountedRef: MutableRefObject<boolean>;
  dirtyRef: MutableRefObject<boolean>;
  saveTimerRef: MutableRefObject<number | null>;
  lastSavedRef: MutableRefObject<CanvasBaseline>;
  blocksRef: MutableRefObject<CanvasBlockDto[]>;
  edgesRef: MutableRefObject<CanvasEdgeDto[]>;
  viewportRef: MutableRefObject<CanvasViewport>;
  ephemeralTextBlockIdRef: MutableRefObject<string | null>;
  ephemeralLinkBlockIdRef: MutableRefObject<string | null>;
  userGrowBlockIdsRef: MutableRefObject<Map<string, number>>;
  coalescedGrowSnapshotBlockRef: MutableRefObject<string | null>;
  ephemeralExpandedFrameRef: MutableRefObject<{ blockId: string; frameId: string; prevH: number } | null>;
  historyRef: MutableRefObject<CanvasHistoryStack>;
  restoreEphemeralFrame: (list: CanvasBlockDto[], blockId: string) => CanvasBlockDto[];
  commitBlocks: (next: CanvasBlockDto[] | ((prev: CanvasBlockDto[]) => CanvasBlockDto[])) => void;
  commitEdges: (next: CanvasEdgeDto[] | ((prev: CanvasEdgeDto[]) => CanvasEdgeDto[])) => void;
  setSaveState: Dispatch<SetStateAction<CanvasSaveState>>;
  setConflict: Dispatch<SetStateAction<boolean>>;
  setEditingBlockId: Dispatch<SetStateAction<string | null>>;
  setHistoryVersion: Dispatch<SetStateAction<number>>;
  setNoticeError: Dispatch<SetStateAction<string | null>>;
}

export function useCanvasSave({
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
}: UseCanvasSaveOptions) {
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
        const changingContent =
          upsertBlocks.some((b) => prev.blocks.has(b.id)) ||
          upsertEdges.some((e) => prev.edges.has(e.id)) ||
          deleteBlockIds.length ||
          deleteEdgeIds.length;
        const current = changingContent ? await notesClient.loadPage(pageId) : null;
        const checkedBlocks = checkedVersions(
          prev.blocks,
          current?.blocks,
          upsertBlocks,
          deleteBlockIds,
          blockContentEqual,
        );
        const checkedEdges = checkedVersions(
          prev.edges,
          current?.edges,
          upsertEdges,
          deleteEdgeIds,
          edgeEqual,
        );
        await notesClient.savePagePatch({
          pageId,
          viewport: vpChanged ? curVp : null,
          upsertBlocks: checkedBlocks.upserts,
          deleteBlockIds,
          upsertEdges: checkedEdges.upserts,
          deleteEdgeIds,
          expectedDeletes:
            deleteBlockIds.length || deleteEdgeIds.length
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
      const hasEdits =
        upsertBlocks.length + deleteBlockIds.length + upsertEdges.length + deleteEdgeIds.length > 0;
      // A conflict needs a decision and a deleted page cannot take anything. Edits the user has
      // discarded meanwhile must not be written after all.
      retryable.current =
        !isCanvasConflict(err) &&
        notesErrorDetail(err) !== 'note_page_not_found' &&
        (dirtyRef.current || !hasEdits);
      if (mountedRef.current) {
        setSaveState('error');
        if (isCanvasConflict(err)) setConflict(true);
      }
      return false;
    }
  }, [
    blocksRef,
    dirtyRef,
    edgesRef,
    ephemeralLinkBlockIdRef,
    ephemeralTextBlockIdRef,
    lastSavedRef,
    mountedRef,
    pageId,
    restoreEphemeralFrame,
    saveTimerRef,
    setConflict,
    setSaveState,
    viewId,
    viewportRef,
  ]);

  const flushSave = useCallback(
    async (drainAll = true): Promise<boolean> => {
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
              void flushSave(false).finally(() => {
                retryingRef.current = false;
              });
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
    },
    [dirtyRef, lastSavedRef, mountedRef, saveSnapshot, saveTimerRef, viewportRef],
  );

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
  }, [dirtyRef, flushSave, mountedRef, saveTimerRef, setSaveState]);

  // Viewport-only pan/zoom persistence: avoid notifying dirtyGuardRegistry on every wheel frame.
  const scheduleViewportSave = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void flushSave(false);
    }, AUTOSAVE_DEBOUNCE_MS);
  }, [flushSave, saveTimerRef]);

  const resolveConflict = useCallback(
    async (choice: ConflictChoice) => {
      try {
        const theirs = await notesClient.loadPage(pageId);
        const base = lastSavedRef.current;
        const mine = { blocks: blocksRef.current, edges: edgesRef.current };
        const next = mergeConflict(base, mine, theirs, choice);
        historyRef.current.rebase(base, theirs);
        // Taking the other version can be undone, which brings this one back.
        if (choice === 'theirs') {
          historyRef.current.push(mergeConflict(base, mine, theirs, 'mine'));
        }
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
    },
    [
      blocksRef,
      coalescedGrowSnapshotBlockRef,
      commitBlocks,
      commitEdges,
      edgesRef,
      ephemeralExpandedFrameRef,
      flushSave,
      historyRef,
      lastSavedRef,
      pageId,
      scheduleSave,
      setEditingBlockId,
      setHistoryVersion,
      setNoticeError,
      t,
      userGrowBlockIdsRef,
    ],
  );

  return {
    revision,
    lastSubmitted,
    inFlight,
    failedSaves,
    retryable,
    retryingRef,
    saveSnapshot,
    flushSave,
    scheduleSave,
    scheduleViewportSave,
    resolveConflict,
  };
}
