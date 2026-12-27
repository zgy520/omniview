import type { CanvasBlockDto, CanvasEdgeDto } from '../../generated/core';

export interface CanvasSceneState {
  blocks: CanvasBlockDto[];
  edges: CanvasEdgeDto[];
}

export const MAX_CANVAS_HISTORY = 100;

function cloneScene(scene: CanvasSceneState): CanvasSceneState {
  return {
    blocks: scene.blocks.map((b) => ({ ...b })),
    edges: scene.edges.map((e) => ({ ...e })),
  };
}

/** The fields that differ, so that a step keeps its own version of everything else. */
export function changedFields<T extends object>(before: T, after: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(after) as (keyof T)[]) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) out[key] = after[key];
  }
  return out;
}

function rebaseItems<T extends { id: string }>(
  items: T[],
  before: ReadonlyMap<string, T>,
  after: ReadonlyMap<string, T>,
): T[] {
  const out: T[] = [];
  const present = new Set<string>();
  for (const item of items) {
    present.add(item.id);
    const old = before.get(item.id);
    const now = after.get(item.id);
    if (old && !now) continue;
    out.push(old && now ? { ...item, ...changedFields(old, now) } : item);
  }
  for (const item of after.values()) {
    if (!before.has(item.id) && !present.has(item.id)) out.push({ ...item });
  }
  return out;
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
    this.past.push(cloneScene(snapshot));
    if (this.past.length > this.limit) {
      this.past.shift();
    }
    this.future = [];
  }

  undo(current: CanvasSceneState): CanvasSceneState | null {
    const prev = this.past.pop();
    if (!prev) return null;
    this.future.push(cloneScene(current));
    return cloneScene(prev);
  }

  redo(current: CanvasSceneState): CanvasSceneState | null {
    const next = this.future.pop();
    if (!next) return null;
    this.past.push(cloneScene(current));
    return cloneScene(next);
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
    this.past = this.past.map((snap) => ({
      blocks: snap.blocks.map(fn),
      edges: snap.edges,
    }));
    this.future = this.future.map((snap) => ({
      blocks: snap.blocks.map(fn),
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
    const blocks = new Map(after.blocks.map((b) => [b.id, b]));
    const edges = new Map(after.edges.map((e) => [e.id, e]));
    const step = (snap: CanvasSceneState): CanvasSceneState => {
      const nextBlocks = rebaseItems(snap.blocks, before.blocks, blocks);
      const ids = new Set(nextBlocks.map((b) => b.id));
      return {
        blocks: nextBlocks,
        // A step from before a block existed cannot hold a line to it.
        edges: rebaseItems(snap.edges, before.edges, edges)
          .filter((e) => ids.has(e.from_block_id) && ids.has(e.to_block_id)),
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
