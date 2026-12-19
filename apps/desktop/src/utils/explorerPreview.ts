/** Explorer spacebar preview (OPEN-03) shell-side semantics. */

export interface PreviewTabLike {
  preview?: boolean;
}

export function isPreviewTab(tab: PreviewTabLike | null | undefined): boolean {
  return tab?.preview === true;
}

export type PreviewKeyAction = 'close' | 'promote' | null;

export interface PreviewKeyEventLike {
  key: string;
  repeat?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}

/**
 * ADR-017: Esc or Space again closes the preview and restores Explorer
 * focus; Enter promotes it to a formal tab. Never fires while typing,
 * composing IME text, holding modifiers, or while a modal owns the keys.
 */
export function previewKeyAction(
  event: PreviewKeyEventLike,
  context: { isEditable: boolean; modalBlocking: boolean },
): PreviewKeyAction {
  if (context.isEditable || context.modalBlocking) return null;
  if (event.repeat || event.isComposing) return null;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null;
  if (event.key === 'Escape' || event.key === ' ') return 'close';
  if (event.key === 'Enter') return 'promote';
  return null;
}
