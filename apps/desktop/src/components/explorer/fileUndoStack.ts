/**
 * Pure per-window undo stack for reversible Explorer file operations (ADR-023 / WP3).
 * Permanent deletes are intentionally excluded so the app never promises an undo it cannot perform.
 */

export type FileUndoEntry =
  | {
      kind: 'rename';
      /** URI after rename (current item URI to rename back). */
      currentUri: string;
      /** Original file/dir name before rename. */
      previousName: string;
      /** Display label for status feedback. */
      label: string;
    }
  | {
      kind: 'batch_rename';
      /** Pairs after batch rename (currentUri + original/new names for collision-safe revert/redo). */
      pairs: Array<{
        currentUri: string;
        previousName: string;
        newName: string;
      }>;
      label: string;
    }
  | {
      kind: 'move';
      /** Destination directory URI where the moved items currently reside. */
      destDirUri: string;
      /** Items to move back to their original parent directory. */
      moves: Array<{
        currentUri: string;
        originalParentUri: string;
        name: string;
        originalName?: string;
      }>;
      label: string;
    };

const MAX_UNDO_ENTRIES = 20;

export class FileUndoStack {
  private entries: FileUndoEntry[] = [];
  private future: FileUndoEntry[] = [];

  push(entry: FileUndoEntry): void {
    this.entries.push(entry);
    if (this.entries.length > MAX_UNDO_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_UNDO_ENTRIES);
    }
    this.future = [];
  }

  pushFromRedo(entry: FileUndoEntry): void {
    this.entries.push(entry);
    if (this.entries.length > MAX_UNDO_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_UNDO_ENTRIES);
    }
  }

  pop(): FileUndoEntry | undefined {
    return this.entries.pop();
  }

  pushRedo(entry: FileUndoEntry): void {
    this.future.push(entry);
    if (this.future.length > MAX_UNDO_ENTRIES) {
      this.future.splice(0, this.future.length - MAX_UNDO_ENTRIES);
    }
  }

  popRedo(): FileUndoEntry | undefined {
    return this.future.pop();
  }

  peek(): FileUndoEntry | undefined {
    return this.entries[this.entries.length - 1];
  }

  get size(): number {
    return this.entries.length;
  }

  get redoSize(): number {
    return this.future.length;
  }

  clear(): void {
    this.entries = [];
    this.future = [];
  }
}

const undoStacksByViewId = new Map<string, FileUndoStack>();

export function getExplorerUndoStack(viewId: string): FileUndoStack {
  let stack = undoStacksByViewId.get(viewId);
  if (!stack) {
    stack = new FileUndoStack();
    undoStacksByViewId.set(viewId, stack);
  }
  return stack;
}

export function clearExplorerUndoStack(viewId: string): void {
  undoStacksByViewId.delete(viewId);
}
