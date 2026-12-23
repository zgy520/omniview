import type { AnchorCoordinate, DocBookmarkItem } from '../types/core';

export interface BookmarkPosition {
  anchor: AnchorCoordinate;
  title: string;
  preview: string | null;
}

/** A registration belongs to a live reading surface, never to a file extension. */
export interface BookmarkCapability {
  capture(): BookmarkPosition | Promise<BookmarkPosition | null> | null;
  reveal(item: DocBookmarkItem): void;
  step?(items: readonly DocBookmarkItem[], direction: number): DocBookmarkItem | undefined;
}

const surfaces = new Map<string, BookmarkCapability>();
export function registerBookmarkCapability(viewId: string, capability: BookmarkCapability) {
  surfaces.set(viewId, capability);
  return () => { if (surfaces.get(viewId) === capability) surfaces.delete(viewId); };
}
export const bookmarkCapability = (viewId: string) => surfaces.get(viewId);

export const bookmarkCommands = {
  toggle: { id: 'bookmark.toggle', shortcut: 'F2', label: 'text_viewer.bookmark_toggle_line' },
  previous: { id: 'bookmark.previous', shortcut: 'Ctrl+Shift+F2', label: 'text_viewer.bookmarks_prev' },
  next: { id: 'bookmark.next', shortcut: 'Shift+F2', label: 'text_viewer.bookmarks_next' },
} as const;

export function bookmarkShortcut(event: KeyboardEvent, mod: boolean): keyof typeof bookmarkCommands | null {
  if (event.key !== 'F2' || event.altKey) return null;
  return event.shiftKey ? (mod ? 'previous' : 'next') : mod ? null : 'toggle';
}
