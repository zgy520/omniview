import { useCallback } from 'react';
import type { CanvasBlockDto, CanvasEdgeDto } from '../../generated/core';
import { isBlockLocked, parseImagePayload, withBlockLocked } from './blockSchemas';
import { makeId, pushBlocksDownOnGrowth, SNAP_GRID } from './canvasGeometry';
import { CanvasHistoryStack } from './canvasHistory';
import { fitImageInitialBox } from './imageSizing';
import { isEmptyDoc, noteAttachmentIds } from './noteDoc';
import { parseTextPayload } from './textPayload';
import type { InsertBlockOptions } from './useCanvasMediaImport';
import type { DragState } from './useCanvasStagePointer';

interface UseCanvasBlockMutationsOptions {
  pageId: string;
  editingBlockId: string | null;
  blocksRef: React.MutableRefObject<CanvasBlockDto[]>;
  edgesRef: React.MutableRefObject<CanvasEdgeDto[]>;
  dragRef: React.MutableRefObject<DragState | null>;
  historyRef: React.MutableRefObject<CanvasHistoryStack>;
  editSnapshotBlockRef: React.MutableRefObject<string | null>;
  editingBlockIdRef: React.MutableRefObject<string | null>;
  coalesceSnapshotRef: React.MutableRefObject<{ blockId: string; key: string; at: number } | null>;
  coalescedGrowSnapshotBlockRef: React.MutableRefObject<string | null>;
  ephemeralTextBlockIdRef: React.MutableRefObject<string | null>;
  ephemeralLinkBlockIdRef: React.MutableRefObject<string | null>;
  ephemeralExpandedFrameRef: React.MutableRefObject<{ blockId: string; frameId: string; prevH: number } | null>;
  addedTextBlockIdRef: React.MutableRefObject<string | null>;
  markUserGrowBlock: (blockId: string) => void;
  isUserGrowingBlock: (blockId: string) => boolean;
  restoreEphemeralFrame: (list: CanvasBlockDto[], blockId: string) => CanvasBlockDto[];
  resolveInsertPosition: (
    w: number,
    h: number,
    opts?: { preferCursor?: boolean },
  ) => { wx: number; wy: number };
  revealBlock: (block: { x: number; y: number; w: number; h: number }) => void;
  commitBlocks: (
    updater: CanvasBlockDto[] | ((prev: CanvasBlockDto[]) => CanvasBlockDto[]),
  ) => CanvasBlockDto[];
  setSelectedBlockIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  setSelectedEdgeId: React.Dispatch<React.SetStateAction<string | null>>;
  setEditingBlockId: React.Dispatch<React.SetStateAction<string | null>>;
  setHistoryVersion: React.Dispatch<React.SetStateAction<number>>;
  pushHistory: () => void;
  scheduleSave: () => void;
}

export function useCanvasBlockMutations({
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
}: UseCanvasBlockMutationsOptions) {
  const insertBlock = useCallback(
    (blockType: string, payload: unknown, opts?: InsertBlockOptions) => {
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
      commitBlocks((prev) => [...prev, block]);
      batch?.ids.push(id);
      setSelectedBlockIds(new Set(batch?.ids ?? [id]));
      setSelectedEdgeId(null);
      if (opts?.edit) setEditingBlockId(id);
      if ((fallbackPos || opts?.reveal) && (batch?.ids.length ?? 1) === 1) revealBlock(block);
      if (!opts?.ephemeral) scheduleSave();
      return id;
    },
    [
      blocksRef,
      commitBlocks,
      ephemeralLinkBlockIdRef,
      ephemeralTextBlockIdRef,
      historyRef,
      pageId,
      pushHistory,
      resolveInsertPosition,
      revealBlock,
      scheduleSave,
      setEditingBlockId,
      setSelectedBlockIds,
      setSelectedEdgeId,
    ],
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
        current.block_type === 'text' ? noteAttachmentIds(nextJson) : current.attachment_ids;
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
      commitBlocks(apply);
      scheduleSave();
    },
    [
      addedTextBlockIdRef,
      blocksRef,
      coalesceSnapshotRef,
      commitBlocks,
      edgesRef,
      editSnapshotBlockRef,
      editingBlockId,
      ephemeralExpandedFrameRef,
      ephemeralLinkBlockIdRef,
      ephemeralTextBlockIdRef,
      historyRef,
      markUserGrowBlock,
      pushHistory,
      restoreEphemeralFrame,
      scheduleSave,
      setHistoryVersion,
    ],
  );

  const handleAutoHeight = useCallback(
    (blockId: string, neededH: number) => {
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
    },
    [
      blocksRef,
      coalescedGrowSnapshotBlockRef,
      commitBlocks,
      dragRef,
      edgesRef,
      editSnapshotBlockRef,
      editingBlockIdRef,
      ephemeralTextBlockIdRef,
      historyRef,
      isUserGrowingBlock,
      restoreEphemeralFrame,
      scheduleSave,
      setHistoryVersion,
    ],
  );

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
    [blocksRef, commitBlocks],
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
      if (!needsSnap && parsed.naturalWidth === naturalW && parsed.naturalHeight === naturalH) {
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
    [blocksRef, commitBlocks, scheduleSave],
  );

  return {
    insertBlock,
    updateBlockPayload,
    handleAutoHeight,
    handleAutoSize,
    handleNaturalImageSize,
  };
}
