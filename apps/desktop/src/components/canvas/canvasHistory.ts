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

  clear(): void {
    this.past = [];
    this.future = [];
  }
}
