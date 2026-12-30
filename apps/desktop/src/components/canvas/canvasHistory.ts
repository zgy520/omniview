import type { CanvasBlockDto, CanvasEdgeDto } from '../../generated/core';
import { blockContentEqual, edgeEqual } from './canvasGeometry.ts';

export interface CanvasSceneState {
  blocks: CanvasBlockDto[];
  edges: CanvasEdgeDto[];
}

export const MAX_CANVAS_HISTORY = 100;

function copyBlock(block: CanvasBlockDto): CanvasBlockDto {
  return { ...block, attachment_ids: block.attachment_ids.slice() };
}

// History also preserves storage versions, identity and the exact order of attachments.
// The looser comparison used to decide whether a save is needed would lose these.
function sameBlock(a: CanvasBlockDto, b: CanvasBlockDto): boolean {
  return a.page_id === b.page_id && a.updated_at === b.updated_at &&
    a.file_id === b.file_id && a.canonical_key === b.canonical_key && blockContentEqual(a, b) &&
    a.attachment_ids.length === b.attachment_ids.length &&
    a.attachment_ids.every((id, i) => id === b.attachment_ids[i]);
}

function sameEdge(a: CanvasEdgeDto, b: CanvasEdgeDto): boolean {
  return a.page_id === b.page_id && a.updated_at === b.updated_at && edgeEqual(a, b);
}

function snapshotItems<T extends { id: string }>(
  items: T[], previous: T[] | undefined, same: (a: T, b: T) => boolean, copy: (item: T) => T,
): T[] {
  if (!previous) return items.map(copy);
  let byId: Map<string, T> | undefined;
  return items.map((item, index) => {
    let prior: T | undefined = previous[index];
    // Most gestures preserve order. Index by id only after a removal or reorder.
    if (prior && prior.id !== item.id) byId ??= new Map(previous.map((p) => [p.id, p]));
    if (byId) prior = byId.get(item.id);
    return prior && same(item, prior) ? prior : copy(item);
  });
}

/** Share only between internal snapshots. Callers get their own editable copies. */
function cloneScene(scene: CanvasSceneState, previous?: CanvasSceneState): CanvasSceneState {
  return {
    blocks: snapshotItems(scene.blocks, previous?.blocks, sameBlock, copyBlock),
    edges: snapshotItems(scene.edges, previous?.edges, sameEdge, (e) => ({ ...e })),
  };
}

/** The fields that differ, so that a step keeps its own version of everything else. */
export function changedFields<T extends object>(before: T, after: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(after) as (keyof T)[]) {
    if (before[key] === after[key]) continue;
    if (typeof after[key] === 'object' && JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    out[key] = after[key];
  }
  return out;
}

/** Compute the external edit once, then apply it to each distinct historical version. */
function planRebase<T extends { id: string }>(before: ReadonlyMap<string, T>, after: T[]) {
  const changes = new Map<string, Partial<T>>();
  const removed = new Set(before.keys());
  const added: T[] = [];
  for (const item of after) {
    const old = before.get(item.id);
    if (!old) {
      added.push(item);
      continue;
    }
    removed.delete(item.id);
    const fields = changedFields(old, item);
    if (Object.keys(fields).length) changes.set(item.id, fields);
  }
  const updated = new Map<T, T>();
  return (items: T[]): T[] => {
    if (!removed.size && !changes.size && !added.length) return items;
    const out: T[] = [];
    for (const item of items) {
      if (removed.has(item.id)) continue;
      const fields = changes.get(item.id);
      if (fields && !updated.has(item)) updated.set(item, { ...item, ...fields });
      out.push(updated.get(item) ?? item);
    }
    if (added.length) {
      const present = new Set(out.map((item) => item.id));
      for (const item of added) if (!present.has(item.id)) out.push(item);
    }
    return out;
  };
}

/**
 * Bounded immutable undo/redo stack for the infinite canvas scene graph.
 */
export class CanvasHistoryStack {
  private readonly limit: number;
  private past: CanvasSceneState[] = [];
  private future: CanvasSceneState[] = [];

  constructor(limit = MAX_CANVAS_HISTORY) {
    this.limit = Math.max(1, limit);
  }

  push(snapshot: CanvasSceneState): void {
    this.past.push(cloneScene(snapshot, this.past.at(-1)));
    if (this.past.length > this.limit) {
      this.past.shift();
    }
    this.future = [];
  }

  undo(current: CanvasSceneState): CanvasSceneState | null {
    const prev = this.past.pop();
    if (!prev) return null;
    this.future.push(cloneScene(current, this.future.at(-1) ?? prev));
    return cloneScene(prev);
  }

  /** Pops past snapshots until one differs from `current`, discarding no-op entries without polluting `future`. */
  undoDifferent(
    current: CanvasSceneState,
    equal: (a: CanvasSceneState, b: CanvasSceneState) => boolean,
  ): CanvasSceneState | null {
    while (this.past.length > 0) {
      const candidate = this.past.pop()!;
      if (!equal(candidate, current)) {
        this.future.push(cloneScene(current, this.future.at(-1) ?? candidate));
        return cloneScene(candidate);
      }
    }
    return null;
  }

  redo(current: CanvasSceneState): CanvasSceneState | null {
    const next = this.future.pop();
    if (!next) return null;
    this.past.push(cloneScene(current, this.past.at(-1) ?? next));
    return cloneScene(next);
  }

  /** Pops future snapshots until one differs from `current`, discarding no-op entries without polluting `past`. */
  redoDifferent(
    current: CanvasSceneState,
    equal: (a: CanvasSceneState, b: CanvasSceneState) => boolean,
  ): CanvasSceneState | null {
    while (this.future.length > 0) {
      const candidate = this.future.pop()!;
      if (!equal(candidate, current)) {
        this.past.push(cloneScene(current, this.past.at(-1) ?? candidate));
        return cloneScene(candidate);
      }
    }
    return null;
  }

  /** Drops and returns the most recent past snapshot (used when cancelling an active drag). */
  discardLast(): CanvasSceneState | null {
    const prev = this.past.pop();
    return prev ? cloneScene(prev) : null;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  get undoDepth(): number {
    return this.past.length;
  }

  mapBlocks(fn: (block: CanvasBlockDto) => CanvasBlockDto): void {
    const mapped = new Map<CanvasBlockDto, CanvasBlockDto>();
    const rewrite = (block: CanvasBlockDto) => {
      if (!mapped.has(block)) mapped.set(block, fn(block));
      return mapped.get(block)!;
    };
    this.past = this.past.map((snap) => ({
      blocks: snap.blocks.map(rewrite),
      edges: snap.edges,
    }));
    this.future = this.future.map((snap) => ({
      blocks: snap.blocks.map(rewrite),
      edges: snap.edges,
    }));
  }

  /**
   * Carries a change made outside this view (an excerpt, a screenshot, another window) into
   * every step. Steps are whole scenes: without this, undoing a local edit would also undo
   * the outside change and then save its loss.
   */
  rebase(
    before: { blocks: ReadonlyMap<string, CanvasBlockDto>; edges: ReadonlyMap<string, CanvasEdgeDto> },
    after: CanvasSceneState,
  ): void {
    if (!this.past.length && !this.future.length) return;
    const incoming = cloneScene(after);
    const rebaseBlocks = planRebase(before.blocks, incoming.blocks);
    const rebaseEdges = planRebase(before.edges, incoming.edges);
    const step = (snap: CanvasSceneState): CanvasSceneState => {
      const nextBlocks = rebaseBlocks(snap.blocks);
      const nextEdges = rebaseEdges(snap.edges);
      if (!nextEdges.length) return { blocks: nextBlocks, edges: nextEdges };
      const ids = new Set(nextBlocks.map((b) => b.id));
      return {
        blocks: nextBlocks,
        // A step from before a block existed cannot hold a line to it.
        edges: nextEdges.filter((e) => ids.has(e.from_block_id) && ids.has(e.to_block_id)),
      };
    };
    this.past = this.past.map(step);
    this.future = this.future.map(step);
  }

  clear(): void {
    this.past = [];
    this.future = [];
  }
}
