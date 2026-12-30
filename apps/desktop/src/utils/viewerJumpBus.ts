import type { AnchorCoordinate } from '../types/core';
import { normalizeResourceUriKey } from './directoryUri';

/** Custom anchor formats written by excerpts, see ADR-026. */
const TEXT_LINE_FORMAT = 'omniview.text_line';
const SHEET_INDEX_FORMAT = 'omniview.sheet_index';

/**
 * A request to show a position in a document, sent when a `doc_ref` card on the canvas is
 * followed (ADR-026). Free of viewer code so eager shell modules stay small.
 */
export interface ViewerJump {
  uri: string;
  anchor: AnchorCoordinate;
  excerpt?: string;
  /**
   * Whether the source changed since. An excerpt taken from a rendered view can read differently
   * from the source, so its absence there alone is no reason to look for it elsewhere.
   */
  changed?: Promise<boolean>;
  /** Text viewers can compare the excerpt. Told whether the place shown really holds it. */
  onLocated?: (certain: boolean) => void;
}

type JumpListener = (jump: ViewerJump) => void;

const pendingByUri = new Map<string, ViewerJump>();
const listenersByUri = new Map<string, Set<JumpListener>>();

function jumpKey(uri: string, docId?: number) {
  return JSON.stringify([normalizeResourceUriKey(uri), docId]);
}

export function publishViewerJump(jump: ViewerJump, docId?: number): void {
  const key = jumpKey(jump.uri, docId);
  const listeners = listenersByUri.get(key);
  if (listeners && listeners.size > 0) {
    for (const listener of listeners) {
      listener(jump);
    }
    pendingByUri.delete(key);
    return;
  }
  pendingByUri.set(key, jump);
}

export function consumePendingViewerJump(uri: string, docId?: number): ViewerJump | null {
  const key = jumpKey(uri, docId);
  const jump = pendingByUri.get(key) ?? null;
  if (!jump && docId !== undefined) return consumePendingViewerJump(uri);
  if (jump) {
    pendingByUri.delete(key);
  }
  return jump;
}

export function subscribeViewerJump(uri: string, listener: JumpListener, docId?: number): () => void {
  const key = jumpKey(uri, docId);
  let set = listenersByUri.get(key);
  if (!set) {
    set = new Set();
    listenersByUri.set(key, set);
  }
  set.add(listener);
  return () => {
    const cur = listenersByUri.get(key);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) {
      listenersByUri.delete(key);
    }
  };
}

/** The engine validated known kinds when the card was saved. Viewers skip kinds they don't know. */
export function parseStoredAnchor(raw?: string | null): AnchorCoordinate | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { kind?: unknown } | null;
    return typeof parsed?.kind === 'string' ? (parsed as AnchorCoordinate) : null;
  } catch {
    return null;
  }
}

const index = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

function customFields(anchor: AnchorCoordinate, format: string): Record<string, unknown> | null {
  if (anchor.kind !== 'custom' || anchor.format !== format) return null;
  const { payload } = anchor;
  return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
}

/** For text whose bytes cannot be told, such as unsaved input. The line counts from zero. */
export function textLineAnchor(line: number): AnchorCoordinate {
  return { kind: 'custom', format: TEXT_LINE_FORMAT, payload: { line } };
}

/** Line (from zero) and, when known, the first byte an anchor points at in a text file. */
export function textPosition(anchor: AnchorCoordinate): { line: number; startByte?: number } | null {
  if (anchor.kind === 'text_byte_range') {
    const line = index(anchor.line_hint);
    return line === null ? null : { line, startByte: anchor.start_byte };
  }
  const line = index(customFields(anchor, TEXT_LINE_FORMAT)?.line);
  return line === null ? null : { line };
}

/** Resolves a cell against the current workbook. Null when its sheet is gone. */
export function sheetPosition(
  anchor: AnchorCoordinate,
  sheets: readonly { name: string }[],
): { sheetIndex: number; row: number; col: number } | null {
  if (anchor.kind === 'spreadsheet_cell') {
    const sheetIndex = sheets.findIndex((sheet) => sheet.name === anchor.sheet);
    return sheetIndex < 0 ? null : { sheetIndex, row: anchor.row, col: anchor.col };
  }
  const old = customFields(anchor, SHEET_INDEX_FORMAT);
  const sheetIndex = index(old?.sheet_index);
  const row = index(old?.row);
  const col = index(old?.col);
  if (sheetIndex === null || row === null || col === null || !sheets[sheetIndex]) return null;
  return { sheetIndex, row, col };
}
