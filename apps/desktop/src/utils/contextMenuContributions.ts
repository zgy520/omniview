/** An entry a viewer adds to the shell's context menu for the spot that was right-clicked. */
export interface ContextMenuContribution {
  id: string;
  label: string;
  /** A link, formula or selection owns the menu, without document or tab actions. */
  objectOnly?: boolean;
  group?: { id: string; label: string };
  run: () => void;
}

let pending: ContextMenuContribution[] | null = null;

/**
 * Called by a viewer while a `contextmenu` event bubbles up to the shell; the shell shows these
 * entries above its own file actions in the same menu.
 */
export function contributeContextMenuItems(items: ContextMenuContribution[]): void {
  pending = items;
}

/** Returns and clears the entries contributed for the current `contextmenu` event. */
export function takeContextMenuContributions(): ContextMenuContribution[] {
  const items = pending ?? [];
  pending = null;
  return items;
}
