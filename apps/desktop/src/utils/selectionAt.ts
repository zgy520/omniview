/** The selected text, if a right-click on `target` landed on a selection made inside `root`. */
export function selectionAt(
  root: Element | null | undefined,
  target: EventTarget | null,
): { text: string; start: Element | null } | null {
  const selection = root?.ownerDocument.getSelection();
  if (!root || !selection?.rangeCount || selection.isCollapsed || !(target instanceof Node) ||
    !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return null;
  const range = selection.getRangeAt(0);
  const text = selection.toString();
  if (!text.trim() || !range.intersectsNode(target)) return null;
  const { startContainer } = range;
  return { text, start: startContainer instanceof Element ? startContainer : startContainer.parentElement };
}
