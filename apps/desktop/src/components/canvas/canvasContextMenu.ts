import type { MouseEvent as ReactMouseEvent, MutableRefObject } from 'react';
import type { TFunction } from 'i18next';
import type { CanvasBlockDto, CanvasEdgeDto } from '../../generated/core';
import { readClipboard } from '../../utils/clipboardText';
import { contributeContextMenuItems } from '../../utils/contextMenuContributions';
import { blockSupportsInlineEdit } from './blockRegistry';
import {
  isBlockLocked,
  patchJson,
  withBlockLocked,
  type EdgeCurveKind,
} from './blockSchemas';
import { applyCopiedStyle, copyStyle, hasStyle } from './canvasStyleClipboard';
import { hasReadableText, recallCopy, type CanvasClip } from './canvasClipboard';
import { fitImageInitialBox, probeImageDimensions } from './imageSizing';
import type { NoteDoc } from './noteDoc';
import { parseTextPayload } from './textPayload';

export interface CanvasContextMenuDeps {
  blocksRef: MutableRefObject<CanvasBlockDto[]>;
  edgesRef: MutableRefObject<CanvasEdgeDto[]>;
  activeAnchorRef: MutableRefObject<{ wx: number; wy: number; seq: number } | null>;
  selectedBlockIds: ReadonlySet<string>;
  connectedBlockIds: ReadonlySet<string>;
  t: TFunction;
  screenToWorld: (clientX: number, clientY: number) => { wx: number; wy: number };
  setSelectedBlockIds: (ids: Set<string>) => void;
  setSelectedEdgeId: (id: string | null) => void;
  setEditingBlockId: (id: string | null) => void;
  setNoticeError: (msg: string | null) => void;
  commitBlocks: (updater: (prev: CanvasBlockDto[]) => CanvasBlockDto[]) => void;
  commitEdges: (updater: (prev: CanvasEdgeDto[]) => CanvasEdgeDto[]) => void;
  pushHistory: () => void;
  scheduleSave: () => void;
  copyFromMenu: (command: 'copy' | 'cut') => void;
  addFrame: (around: ReadonlySet<string> | null, at?: { wx: number; wy: number }) => void;
  addTable: (at?: { wx: number; wy: number }) => void;
  pasteStyle: (ids: ReadonlySet<string>) => void;
  duplicateBlocks: (ids: ReadonlySet<string>) => void;
  deleteBlocks: (ids: ReadonlySet<string>) => void;
  handleExportTextBlockToFile: (doc: NoteDoc) => Promise<void>;
  trackImport: (task: Promise<void>) => void;
  startBatch: (at: { wx: number; wy: number }, count: number) => unknown;
  ingestRawMediaBlob: (
    bytes: Uint8Array,
    mime: string,
    name: string,
    batch: unknown,
    opts?: { w: number; h: number; naturalWidth?: number; naturalHeight?: number },
  ) => Promise<unknown>;
  insertClip: (clip: CanvasClip, at: { wx: number; wy: number }) => Promise<void>;
  pasteText: (raw: string, html: string, position?: { wx: number; wy: number }) => void;
  createTextBlockAt: (
    wx: number,
    wy: number,
    targetFrame?: CanvasBlockDto | null,
    opts?: { ephemeral?: boolean; added?: boolean },
  ) => void;
  insertBlock: (
    type: string,
    payload: Record<string, unknown>,
    opts?: { wx?: number; wy?: number; w?: number; h?: number; edit?: boolean; ephemeral?: boolean },
  ) => void;
  handleImportPickedFiles: (at?: { wx: number; wy: number }) => Promise<unknown>;
}

/** Handles right-click context menu contributions for canvas blocks, edges, and empty stage. */
export function openCanvasStageContextMenu(
  e: ReactMouseEvent<HTMLDivElement>,
  deps: CanvasContextMenuDeps,
): void {
  const {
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
    startBatch,
    ingestRawMediaBlob,
    insertClip,
    pasteText,
    createTextBlockAt,
    insertBlock,
    handleImportPickedFiles,
  } = deps;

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
      run: () => trackImport(handleImportPickedFiles({ wx, wy }).then(() => undefined)),
    },
  ]);
}
