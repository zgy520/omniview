import { useEffect } from 'react';
import type { TFunction } from 'i18next';
import type { CanvasBlockDto, CanvasEdgeDto, CanvasViewport } from '../../generated/core';
import { isEditableTargetElement } from '../../utils/shortcut';
import { htmlToDoc } from './blocks/htmlToDoc';
import {
  fitsCanvasPayload,
  isBlockLocked,
  isSafeExternalHttpUrl,
  MAX_CANVAS_PAYLOAD_BYTES,
} from './blockSchemas';
import {
  buildClip,
  CANVAS_CLIP_MIME,
  clipToText,
  copiedTable,
  parseClip,
  pastedImages,
  rememberCopy,
  serializeClip,
  type CanvasClip,
} from './canvasClipboard';
import { boundsOf, enclosingFrameAt } from './canvasFrames';
import {
  FRAME_INNER_PAD,
  placeTextBoxWithoutOverlap,
  SNAP_GRID,
} from './canvasGeometry';
import { CanvasHistoryStack } from './canvasHistory';
import { applyCopiedStyle, copyStyle, hasStyle } from './canvasStyleClipboard';
import { scrollerUnder, WHEEL_GESTURE_MS, wheelZoomFactor } from './canvasViewport';
import type { CanvasToolMode } from './CanvasFloatingDock';
import { fitImageInitialBox, probeImageDimensions } from './imageSizing';
import { looksLikeMarkdown, markdownToDoc } from './markdownToDoc';
import { textToDoc } from './noteDoc';
import { newTextPayload } from './textPayload';
import type { DragState, StagePointer } from './useCanvasStagePointer';
import type { ImportBatch, InsertBlockOptions, LargeMedia } from './useCanvasMediaImport';

export function ownsMediaKeys(target: EventTarget | null): boolean {
  return target instanceof HTMLMediaElement || target instanceof HTMLSelectElement;
}

interface UseCanvasClipboardAndKeyboardOptions {
  pageId: string;
  stageSize: { w: number; h: number };
  toolMode: CanvasToolMode;
  editingBlockId: string | null;
  selectedBlockIds: Set<string>;
  selectedEdgeId: string | null;
  connectedBlockIds: Set<string>;
  pendingLargeMedia: LargeMedia | null;
  lightboxOpen: boolean;
  rootRef: React.RefObject<HTMLDivElement | null>;
  stageRef: React.RefObject<HTMLDivElement | null>;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  titleInputRef: React.RefObject<HTMLInputElement | null>;
  blocksRef: React.MutableRefObject<CanvasBlockDto[]>;
  edgesRef: React.MutableRefObject<CanvasEdgeDto[]>;
  viewportRef: React.MutableRefObject<CanvasViewport>;
  historyRef: React.MutableRefObject<CanvasHistoryStack>;
  dragRef: React.MutableRefObject<DragState | null>;
  nudgeRef: React.MutableRefObject<{ ids: ReadonlySet<string>; depth: number; at: number } | null>;
  wheelGesture: React.MutableRefObject<{ at: number; scroller: Element | null }>;
  ephemeralTextBlockIdRef: React.MutableRefObject<string | null>;
  coalescedGrowSnapshotBlockRef: React.MutableRefObject<string | null>;
  handleStageMouseMoveRef: React.MutableRefObject<(e: StagePointer) => void>;
  t: TFunction<'common'>;
  commitBlocks: (
    updater: CanvasBlockDto[] | ((prev: CanvasBlockDto[]) => CanvasBlockDto[]),
  ) => CanvasBlockDto[];
  commitViewport: (
    updater: CanvasViewport | ((prev: CanvasViewport) => CanvasViewport),
  ) => void;
  setSelectedBlockIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  setSelectedEdgeId: React.Dispatch<React.SetStateAction<string | null>>;
  setEditingBlockId: React.Dispatch<React.SetStateAction<string | null>>;
  setToolMode: React.Dispatch<React.SetStateAction<CanvasToolMode>>;
  setSpaceGuide: React.Dispatch<React.SetStateAction<{ y: number; dy: number } | null>>;
  setSpacePressed: React.Dispatch<React.SetStateAction<boolean>>;
  setSearchOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setNoticeError: React.Dispatch<React.SetStateAction<string | null>>;
  closeLightbox: () => void;
  dismissPendingLargeMedia: () => void;
  pushHistory: () => void;
  scheduleSave: () => void;
  scheduleViewportSave: () => void;
  flushSave: () => Promise<boolean>;
  cancelActiveDrag: () => boolean;
  discardEphemeralBlockIfEmpty: (blockId?: string | null) => { wx: number; wy: number } | null;
  resolveInsertPosition: (w: number, h: number, opts?: { preferCursor?: boolean }) => { wx: number; wy: number };
  capturePastePositionForMedia: () => { wx: number; wy: number };
  markUserGrowBlock: (blockId: string) => void;
  insertBlock: (blockType: string, payload: unknown, opts?: InsertBlockOptions) => string;
  trackImport: (work: Promise<void>) => void;
  startBatch: (at: { wx: number; wy: number }, count: number) => ImportBatch;
  ingestRawMediaBlob: (
    bytes: Uint8Array,
    mime: string,
    title: string,
    batch: ImportBatch,
    dims?: { w?: number; h?: number; naturalWidth?: number; naturalHeight?: number },
  ) => Promise<void>;
  insertClip: (clip: CanvasClip, at: { wx: number; wy: number }) => Promise<void>;
  movableIds: (ids: ReadonlySet<string>) => Set<string>;
  zoomAt: (target: number | ((current: number) => number), anchorSx?: number, anchorSy?: number) => void;
  fitView: () => void;
  zoomToSelection: () => void;
  addFrame: (around: ReadonlySet<string> | null, at?: { wx: number; wy: number }) => void;
  handleUndo: () => void;
  handleRedo: () => void;
  duplicateSelection: () => void;
  deleteBlocks: (ids: ReadonlySet<string>) => void;
  deleteSelection: () => void;
}

export function useCanvasClipboardAndKeyboard({
  pageId,
  stageSize,
  toolMode,
  editingBlockId,
  selectedBlockIds,
  selectedEdgeId,
  connectedBlockIds,
  pendingLargeMedia,
  lightboxOpen,
  rootRef,
  stageRef,
  searchInputRef,
  titleInputRef,
  blocksRef,
  edgesRef,
  viewportRef,
  historyRef,
  dragRef,
  nudgeRef,
  wheelGesture,
  ephemeralTextBlockIdRef,
  coalescedGrowSnapshotBlockRef,
  handleStageMouseMoveRef,
  t,
  commitBlocks,
  commitViewport,
  setSelectedBlockIds,
  setSelectedEdgeId,
  setEditingBlockId,
  setToolMode,
  setSpaceGuide,
  setSpacePressed,
  setSearchOpen,
  setNoticeError,
  closeLightbox,
  dismissPendingLargeMedia,
  pushHistory,
  scheduleSave,
  scheduleViewportSave,
  flushSave,
  cancelActiveDrag,
  discardEphemeralBlockIfEmpty,
  resolveInsertPosition,
  capturePastePositionForMedia,
  markUserGrowBlock,
  insertBlock,
  trackImport,
  startBatch,
  ingestRawMediaBlob,
  insertClip,
  movableIds,
  zoomAt,
  fitView,
  zoomToSelection,
  addFrame,
  handleUndo,
  handleRedo,
  duplicateSelection,
  deleteBlocks,
  deleteSelection,
}: UseCanvasClipboardAndKeyboardOptions) {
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
  const pasteText = (
    raw: string,
    html: string,
    position?: { wx: number; wy: number },
    replaceSpot = false,
  ) => {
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
      const now = performance.now();
      const gesture = wheelGesture.current;
      const target = e.target instanceof Element ? e.target : null;
      const sideways = e.shiftKey && Math.abs(dx) < 0.5;
      const continues =
        now - gesture.at < WHEEL_GESTURE_MS &&
        (!gesture.scroller || gesture.scroller.contains(target));
      if (!continues) {
        gesture.scroller = scrollerUnder(target, el, sideways ? dy : dx, sideways ? 0 : dy);
      }
      gesture.at = now;
      if (gesture.scroller && !drag) return;
      if (e.shiftKey && Math.abs(dx) < 0.5 && dy !== 0) {
        e.preventDefault();
        commitViewport((vp) => ({ ...vp, x: vp.x - dy }));
        scheduleViewportSave();
      } else {
        e.preventDefault();
        commitViewport((vp) => ({ ...vp, x: vp.x - dx, y: vp.y - dy }));
        scheduleViewportSave();
      }
      follow();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [commitViewport, dragRef, handleStageMouseMoveRef, scheduleViewportSave, stageRef, stageSize.h, wheelGesture, zoomAt]);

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
      trackImport(
        (async () => {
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
        })(),
      );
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
        trackImport(
          insertClip(clip, spot ?? resolveInsertPosition(size.w, size.h, { preferCursor: true })),
        );
        return;
      }
      const text = e.clipboardData?.getData('text/plain');
      if (!text) return;
      e.preventDefault();
      pasteText(text, e.clipboardData.getData('text/html'), undefined, typingInEmptySpot);
    }
  };

  const handleCopy = (e: React.ClipboardEvent<HTMLDivElement>, cut: boolean) => {
    if (isEditableTargetElement(e.target) || ownsMediaKeys(e.target) || selectedBlockIds.size === 0) {
      return;
    }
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
      if (lightboxOpen) {
        e.preventDefault();
        closeLightbox();
      } else if (pendingLargeMedia) {
        e.preventDefault();
        dismissPendingLargeMedia();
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
      const history = historyRef.current;
      const last = nudgeRef.current;
      const now = Date.now();
      if (
        !last ||
        last.ids !== selectedBlockIds ||
        last.depth !== history.undoDepth ||
        history.canRedo ||
        now - last.at > 800
      ) {
        pushHistory();
      }
      nudgeRef.current = { ids: selectedBlockIds, depth: history.undoDepth, at: now };
      commitBlocks((prev) =>
        prev.map((b) =>
          moving.has(b.id) ? { ...b, x: b.x + dx, y: b.y + dy, updated_at: Date.now() } : b,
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

  return {
    pasteStyle,
    copyFromMenu,
    pasteText,
    handlePaste,
    handleCopy,
    handleKeyDown,
    handleKeyUp,
  };
}
