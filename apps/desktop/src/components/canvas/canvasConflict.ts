import type { CanvasBlockDto, CanvasEdgeDto } from '../../generated/core';
import { blockContentEqual, edgeEqual } from './canvasGeometry';
import { changedFields, type CanvasSceneState } from './canvasHistory';

export type ConflictChoice = 'mine' | 'theirs';

/** Raised before writing, when the page differs from what this view last saved or loaded. */
export class CanvasConflictError extends Error {}

/** The reason the engine gives. It rejects with a plain object, not with an `Error`. */
export function notesErrorDetail(err: unknown): string {
  const detail = (err as { params?: { detail?: unknown } } | null)?.params?.detail;
  return typeof detail === 'string' ? detail : err instanceof Error ? err.message : '';
}

export function isCanvasConflict(err: unknown): boolean {
  if (err instanceof CanvasConflictError) return true;
  const detail = notesErrorDetail(err);
  return detail === 'note_block_conflict' || detail === 'note_edge_conflict';
}

function mergeItems<T extends { id: string }>(
  base: ReadonlyMap<string, T>,
  mine: T[],
  theirs: T[],
  choice: ConflictChoice,
  same: (a: T, b: T) => boolean,
  payloadFields: readonly (keyof T)[] = [],
): T[] {
  const there = new Map(theirs.map((item) => [item.id, item]));
  const out: T[] = [];
  for (const item of mine) {
    const old = base.get(item.id);
    const now = there.get(item.id);
    there.delete(item.id);
    if (!old) {
      out.push(now && choice === 'theirs' ? now : item);
    } else if (!now) {
      if (choice === 'mine' && !same(old, item)) out.push(item);
    } else if (same(old, item)) {
      out.push(now);
    } else {
      const local = changedFields(old, item);
      const remote = changedFields(old, now);
      const merged = { ...now, ...local };
      if (choice === 'theirs') {
        for (const key of Object.keys(remote) as (keyof T)[]) merged[key] = now[key];
      }
      // Storage normalizes attachment IDs. Their order alone is never a content edit.
      if (payloadFields.length && ('payload_json' in local || 'payload_json' in remote)) {
        const takeLocal = 'payload_json' in local && (choice === 'mine' || !('payload_json' in remote));
        const source = takeLocal ? item : now;
        for (const key of payloadFields) merged[key] = source[key];
      }
      out.push(merged);
    }
  }
  for (const item of there.values()) {
    const old = base.get(item.id);
    // Not here but there: added there, or deleted here.
    if (!old || (choice === 'theirs' && !same(old, item))) out.push(item);
  }
  return out;
}

/**
 * Joins two versions of a page that both started from `base`. The choice only decides what
 * both sides changed. Everything only one side touched is kept either way.
 */
export function mergeConflict(
  base: { blocks: ReadonlyMap<string, CanvasBlockDto>; edges: ReadonlyMap<string, CanvasEdgeDto> },
  mine: CanvasSceneState,
  theirs: CanvasSceneState,
  choice: ConflictChoice,
): CanvasSceneState {
  const blocks = mergeItems(base.blocks, mine.blocks, theirs.blocks, choice, blockContentEqual, [
    // Keep payloads with their derived text and references.
    'payload_json', 'attachment_ids', 'fallback_text', 'block_type', 'schema_version',
  ]);
  const ids = new Set(blocks.map((b) => b.id));
  return {
    blocks,
    edges: mergeItems(base.edges, mine.edges, theirs.edges, choice, edgeEqual)
      .filter((e) => ids.has(e.from_block_id) && ids.has(e.to_block_id)),
  };
}
