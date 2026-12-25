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
      kind: 'move';
      /** Destination directory URI where the moved items currently reside. */
      destDirUri: string;
      /** Items to move back to their original parent directory. */
      moves: Array<{ currentUri: string; originalParentUri: string; name: string }>;
      label: string;
    };

const MAX_UNDO_ENTRIES = 20;

export class FileUndoStack {
  private entries: FileUndoEntry[] = [];

  push(entry: FileUndoEntry): void {
    this.entries.push(entry);
    if (this.entries.length > MAX_UNDO_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_UNDO_ENTRIES);
    }
  }

  pop(): FileUndoEntry | undefined {
    return this.entries.pop();
  }

  peek(): FileUndoEntry | undefined {
    return this.entries[this.entries.length - 1];
  }

  get size(): number {
    return this.entries.length;
  }

  clear(): void {
    this.entries = [];
  }
}
