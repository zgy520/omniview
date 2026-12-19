import { getLocalWindowId } from './windowHandoff';

export interface ViewBinding {
  viewId: string;
  docId: number;
  bindingGeneration: number;
}

let nextViewSeq = 1;

/** Allocates a stable pane/tab view identity preserved across reloads and wakes. */
export function allocateViewId(): string {
  const id = `${getLocalWindowId()}-view-${nextViewSeq}`;
  nextViewSeq += 1;
  return id;
}

/** Checks whether `(viewId, bindingGeneration)` still matches the current live binding map. */
export function isCurrentViewBinding(
  bindings: Record<number, ViewBinding>,
  viewId: string,
  bindingGeneration: number,
): boolean {
  for (const binding of Object.values(bindings)) {
    if (binding.viewId === viewId) {
      return binding.bindingGeneration === bindingGeneration;
    }
  }
  return false;
}

/** Resolves the currently bound `doc_id` for a stable `viewId`, or `null` if closed. */
export function resolveDocIdForView(
  bindings: Record<number, ViewBinding>,
  viewId: string | null,
): number | null {
  if (!viewId) return null;
  for (const binding of Object.values(bindings)) {
    if (binding.viewId === viewId) {
      return binding.docId;
    }
  }
  return null;
}
