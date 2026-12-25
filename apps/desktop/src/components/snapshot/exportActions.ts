import { engineClient } from '../../services/engineClient';
import {
  appendSnapshotToCanvas,
  saveSnapshotToActiveDir,
  type NotesDefaultTitles,
} from '../../services/notesBridge';
import type { SnapshotPinMenuLabels } from '../../types/snapshot';
import type { SnapshotElement } from './model/elements';
import type { PxPoint, PxRect } from './model/geometry';
import { compositeSnapshot } from './render/composite';
import type { RasterSource } from './render/raster';

/** `cancelled`: the user backed out of the save dialog; nothing went wrong. */
export type ExportOutcome = 'done' | 'cancelled' | 'failed';

/** `OmniView_20261210_093012.png`: the product name and the local time, as the shell names it. */
export function defaultSnapshotFileName(now: Date = new Date()): string {
  const two = (value: number) => String(value).padStart(2, '0');
  const date = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`;
  const time = `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  return `OmniView_${date}_${time}.png`;
}

/** Puts the part `crop` of the capture, with everything drawn onto it, on the clipboard. */
export async function copySnapshot(
  frame: RasterSource,
  crop: PxRect,
  elements: readonly SnapshotElement[],
): Promise<ExportOutcome> {
  try {
    const composited = compositeSnapshot(frame, crop, elements);
    let copied = false;
    try {
      copied = await engineClient.copySnapshotToClipboard(
        composited.width,
        composited.height,
        composited.rgba,
      );
    } catch {
      copied = false;
    }
    if (!copied && typeof navigator !== 'undefined' && navigator.clipboard?.write) {
      // No desktop shell: fall back to the browser's clipboard.
      const pngBytes = await composited.toPngBytes();
      if (pngBytes && typeof ClipboardItem !== 'undefined') {
        const blob = new Blob([pngBytes.buffer as ArrayBuffer], { type: 'image/png' });
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        copied = true;
      }
    }
    return copied ? 'done' : 'failed';
  } catch {
    return 'failed';
  }
}

/** The entries of a pinned image's menu in the current language; the shell shows them as given. */
export function pinMenuLabels(t: (key: string) => string): SnapshotPinMenuLabels {
  return {
    copy: t('snapshot.action_copy'),
    saveAs: t('snapshot.menu_save_as'),
    close: t('snapshot.pin_close'),
    closeAll: t('snapshot.pin_close_all'),
    restoreSize: t('snapshot.pin_restore_size'),
  };
}

/**
 * Pins the part `crop` of the capture, with everything drawn onto it, to the screen: a small
 * window that stays on top, lying exactly over what it was cut from. `origin` is where the
 * frame's top-left pixel lies on the desktop. The clipboard is left alone.
 */
export async function pinSnapshot(
  frame: RasterSource & { origin: PxPoint },
  crop: PxRect,
  elements: readonly SnapshotElement[],
  labels: SnapshotPinMenuLabels,
): Promise<ExportOutcome> {
  try {
    const composited = compositeSnapshot(frame, crop, elements);
    if (composited.width === 0 || composited.height === 0) return 'failed';
    // What was cut is the part of `crop` inside the frame.
    const left = Math.max(0, Math.floor(crop.left));
    const top = Math.max(0, Math.floor(crop.top));
    const pinned = await engineClient.pinSnapshot(
      composited.width,
      composited.height,
      composited.rgba,
      { x: frame.origin.x + left, y: frame.origin.y + top, labels },
    );
    return pinned ? 'done' : 'failed';
  } catch {
    return 'failed';
  }
}

/** Saves the part `crop` of the capture, with everything drawn onto it, as a PNG file. */
export async function saveSnapshot(
  frame: RasterSource,
  crop: PxRect,
  elements: readonly SnapshotElement[],
): Promise<ExportOutcome> {
  try {
    const composited = compositeSnapshot(frame, crop, elements);
    const pngBytes = await composited.toPngBytes();
    if (!pngBytes) return 'failed';
    const savedNative = await engineClient.saveSnapshotPng(pngBytes);
    if (savedNative === true) return 'done';
    if (savedNative === false) return 'cancelled';
    // No desktop shell: let the browser download the file.
    const blob = new Blob([pngBytes.buffer as ArrayBuffer], { type: 'image/png' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = defaultSnapshotFileName();
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return 'done';
  } catch {
    return 'failed';
  }
}

/**
 * Composites the selected capture and sends raw PNG bytes (ZERO JSON Base64)
 * straight into the Notes Canvas BLAKE3 CAS store as an `image` block.
 */
export async function sendSnapshotToCanvas(
  frame: RasterSource,
  crop: PxRect,
  elements: readonly SnapshotElement[],
  defaults: NotesDefaultTitles,
): Promise<ExportOutcome> {
  try {
    const composited = compositeSnapshot(frame, crop, elements);
    const pngBytes = await composited.toPngBytes();
    if (!pngBytes) return 'failed';
    await appendSnapshotToCanvas({ pngBytes, defaults });
    return 'done';
  } catch {
    return 'failed';
  }
}

/**
 * Saves the composited snapshot PNG directly into an Explorer directory URI (ZERO JSON Base64).
 */
export async function saveSnapshotToDir(
  frame: RasterSource,
  crop: PxRect,
  elements: readonly SnapshotElement[],
  dirUri: string,
): Promise<ExportOutcome> {
  try {
    const composited = compositeSnapshot(frame, crop, elements);
    const pngBytes = await composited.toPngBytes();
    if (!pngBytes) return 'failed';
    await saveSnapshotToActiveDir(dirUri, defaultSnapshotFileName(), pngBytes);
    return 'done';
  } catch {
    return 'failed';
  }
}
