import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import type {
  CanvasBlockDto,
  CanvasEdgeDto,
  CanvasViewport,
  NotesProbeFileResult,
} from '../../generated/core';
import { registerCanvasOsDropHandler } from '../../services/notesBridge';
import { notesClient } from '../../services/notesClient';
import { getLargeMediaThresholdBytes } from '../../services/phase2Prefs';
import { systemClient } from '../../services/systemClient';
import { notifyDirtyGuardChanged } from '../../utils/dirtyGuardRegistry';
import { classifyMediaKind, patchJson } from './blockSchemas';
import { instantiateClip, type CanvasClip } from './canvasClipboard';
import { boundsOf } from './canvasFrames';
import { findNonOverlappingPosition } from './canvasGeometry';
import { CanvasHistoryStack } from './canvasHistory';
import { createFlow, fileBlockContent, PICTURE_SLOT } from './fileBlocks';
import { fitImageInitialBox, probeImageDimensions } from './imageSizing';
import { parseTextPayload, withDoc } from './textPayload';
import type { CanvasBaseline } from './useCanvasSave';

/** Files added in one go: they stand side by side, end up selected and are undone together. */
export interface ImportBatch {
  next: (w: number, h: number) => { wx: number; wy: number };
  ids: string[];
  /** Length of the undo history after the last file, to notice an edit in between. */
  depth: number | null;
}

/** A large file waiting for the user to choose between copying and linking it. */
export interface LargeMedia {
  probe: NotesProbeFileResult;
  batch: ImportBatch;
  pos: { wx: number; wy: number };
}

export interface InsertBlockOptions {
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
  reveal?: boolean;
  batch?: ImportBatch;
}

interface UseCanvasMediaImportOptions {
  pageId: string;
  stageRef: React.RefObject<HTMLDivElement | null>;
  blocksRef: React.MutableRefObject<CanvasBlockDto[]>;
  edgesRef: React.MutableRefObject<CanvasEdgeDto[]>;
  viewportRef: React.MutableRefObject<CanvasViewport>;
  lastSavedRef: React.MutableRefObject<CanvasBaseline>;
  dirtyRef: React.MutableRefObject<boolean>;
  inFlight: React.MutableRefObject<Promise<boolean> | null>;
  saveTimerRef: React.MutableRefObject<number | null>;
  historyRef: React.MutableRefObject<CanvasHistoryStack>;
  t: TFunction<'common'>;
  commitBlocks: (
    updater: CanvasBlockDto[] | ((prev: CanvasBlockDto[]) => CanvasBlockDto[]),
  ) => CanvasBlockDto[];
  setBlocks: React.Dispatch<React.SetStateAction<CanvasBlockDto[]>>;
  setEdges: React.Dispatch<React.SetStateAction<CanvasEdgeDto[]>>;
  setSelectedBlockIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  setSelectedEdgeId: React.Dispatch<React.SetStateAction<string | null>>;
  setNoticeError: React.Dispatch<React.SetStateAction<string | null>>;
  setNoticeInfo: React.Dispatch<React.SetStateAction<string | null>>;
  setReloadedMedia: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>;
  bumpMediaRev: (blockIds: readonly string[]) => void;
  pushHistory: () => void;
  scheduleSave: () => void;
  flushSave: () => Promise<boolean>;
  revealBlock: (block: { x: number; y: number; w: number; h: number }) => void;
  screenToWorld: (clientX: number, clientY: number) => { sx: number; sy: number; wx: number; wy: number };
  resolveInsertPosition: (
    w: number,
    h: number,
    opts?: { preferCursor?: boolean },
  ) => { wx: number; wy: number };
  insertBlock: (blockType: string, payload: unknown, opts?: InsertBlockOptions) => string;
  updateBlockPayload: (blockId: string, nextJsonRaw: string, coalesceKey?: string) => void;
}

export function useCanvasMediaImport({
  pageId,
  stageRef,
  blocksRef,
  edgesRef,
  viewportRef,
  lastSavedRef,
  dirtyRef,
  inFlight,
  saveTimerRef,
  t,
  commitBlocks,
  setBlocks,
  setEdges,
  setSelectedBlockIds,
  setSelectedEdgeId,
  setNoticeError,
  setNoticeInfo,
  setReloadedMedia,
  bumpMediaRev,
  pushHistory,
  scheduleSave,
  flushSave,
  revealBlock,
  screenToWorld,
  resolveInsertPosition,
  insertBlock,
  updateBlockPayload,
}: UseCanvasMediaImportOptions) {
  const [pendingLargeMediaQueue, setPendingLargeMediaQueue] = useState<LargeMedia[]>([]);
  const pendingLargeMedia = pendingLargeMediaQueue[0] ?? null;

  const appendInlineImage = useCallback(
    (blockId: string, attachmentId: string) => {
      const block = blocksRef.current.find((item) => item.id === blockId);
      if (!block) return;
      const { doc } = parseTextPayload(block.payload_json);
      const image = { type: 'image', attrs: { attachmentId } };
      updateBlockPayload(
        blockId,
        withDoc(block.payload_json, { ...doc, content: [...doc.content, image] }),
      );
    },
    [blocksRef, updateBlockPayload],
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
    [pageId, setNoticeError, t],
  );

  // A page switch must include every pending read, even before the first block exists.
  const imports = useRef(new Set<Promise<boolean>>());
  const trackImport = useCallback(
    (work: Promise<void>) => {
      const pending = work
        .then(
          () => true,
          () => {
            setNoticeError(t('notes.paste_failed'));
            return false;
          },
        )
        .finally(() => {
          imports.current.delete(pending);
          notifyDirtyGuardChanged();
        });
      imports.current.add(pending);
      notifyDirtyGuardChanged();
    },
    [setNoticeError, t],
  );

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
  }, [dirtyRef, flushSave, inFlight, lastSavedRef, saveTimerRef, viewportRef]);

  const startBatch = useCallback(
    (at: { wx: number; wy: number }, count: number): ImportBatch => {
      const flow = createFlow(at.wx, at.wy);
      return {
        ids: [],
        depth: null,
        next: (w, h) => {
          const { x, y } = flow(w, h);
          // One file goes exactly where it was dropped. Several look for room.
          const free =
            count > 1 ? findNonOverlappingPosition(x, y, w, h, blocksRef.current) : { x, y };
          return { wx: free.x, wy: free.y };
        },
      };
    },
    [blocksRef],
  );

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
    [insertBlock, pageId, setNoticeError, t],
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
          ...(pos ?? batch.next(slot.w, slot.h)),
          w,
          h,
          attachmentIds,
          sourceUri: probe.uri,
          reveal: true,
          batch,
        });
      } catch {
        setNoticeError(t('notes.save_failed'));
      }
    },
    [insertBlock, pageId, setNoticeError, t],
  );

  const linkCardToFile = useCallback(
    async (blockId: string) => {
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
            pageId,
            uri: probe.uri,
            mode: 'linked',
            mime: probe.mime,
          });
          next = {
            ...next,
            attachment_ids: [attachment.id],
            payload_json: patchJson(target.payload_json, {
              attachmentId: attachment.id,
              mime: attachment.mime,
              storageMode: attachment.storage_mode,
              sizeBytes: probe.size_bytes,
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
    },
    [blocksRef, bumpMediaRev, commitBlocks, pageId, pushHistory, scheduleSave, setNoticeError, setNoticeInfo, t],
  );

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
    [ingestFileUriWithMode, insertBlock, setNoticeError, startBatch, t],
  );

  const importFileUrisAtRef = useRef(importFileUrisAt);
  importFileUrisAtRef.current = importFileUrisAt;

  const handleImportPickedFiles = useCallback(
    async (dropPos?: { wx: number; wy: number }) => {
      const uris = await systemClient.pickFileUris();
      if (uris.length === 0) return;
      setNoticeError(null);
      const at = dropPos ?? resolveInsertPosition(320, 200);
      await importFileUrisAtRef.current(uris, at.wx, at.wy);
    },
    [resolveInsertPosition, setNoticeError],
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
        trackImport(importFileUrisAt(uris, wx, wy));
      },
    });
  }, [importFileUrisAt, screenToWorld, stageRef, trackImport]);

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      const { wx, wy } = screenToWorld(e.clientX, e.clientY);
      const files = e.dataTransfer?.files;
      if (!files || files.length === 0) return;
      e.preventDefault();
      const media = Array.from(files)
        .map((file) => ({ file, mime: file.type || 'application/octet-stream' }))
        .filter(({ file, mime }) => classifyMediaKind(mime, file.name) !== 'file');
      const batch = startBatch({ wx, wy }, media.length);
      trackImport(
        (async () => {
          for (const { file, mime } of media) {
            await ingestRawMediaBlob(new Uint8Array(await file.arrayBuffer()), mime, file.name, batch);
          }
        })(),
      );
    },
    [ingestRawMediaBlob, screenToWorld, startBatch, trackImport],
  );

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
      if ((await flushSave()) || (await flushSave())) {
        setReloadedMedia((prev) => new Set([...prev, ...withMedia]));
      }
    },
    [blocksRef, edgesRef, flushSave, pageId, pushHistory, revealBlock, scheduleSave, setBlocks, setEdges, setReloadedMedia, setSelectedBlockIds, setSelectedEdgeId],
  );

  const resolvePendingLargeMedia = useCallback(
    (choice: 'managed' | 'linked' | 'cancel') => {
      const item = pendingLargeMediaQueue[0];
      if (!item) return;
      setPendingLargeMediaQueue((prev) => prev.slice(1));
      if (choice === 'managed' || choice === 'linked') {
        trackImport(ingestFileUriWithMode(item.probe, choice, item.batch, item.pos));
      }
    },
    [ingestFileUriWithMode, pendingLargeMediaQueue, trackImport],
  );

  const dismissPendingLargeMedia = useCallback(() => {
    setPendingLargeMediaQueue((prev) => prev.slice(1));
  }, []);

  return {
    imports,
    trackImport,
    flushAfterImports,
    startBatch,
    ingestRawMediaBlob,
    ingestFileUriWithMode,
    linkCardToFile,
    importFileUrisAt,
    handleImportPickedFiles,
    handleDrop,
    insertClip,
    ingestInlineImage,
    appendInlineImage,
    pendingLargeMedia,
    resolvePendingLargeMedia,
    dismissPendingLargeMedia,
  };
}
