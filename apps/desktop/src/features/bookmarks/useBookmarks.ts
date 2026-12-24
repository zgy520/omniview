import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { BookmarkIntent, BookmarkOutcome, DocBookmarkItem } from '../../generated/core';
import { bookmarkCapability, registerBookmarkCapability, type BookmarkCapability, type BookmarkPosition } from '../../viewers/bookmarkCapability';
import { BookmarkSession } from './bookmarkSession';
import type { BookmarkReviewActions } from './BookmarkReview';
import { focusedView, useAppStore } from '../../store/appStore';

export function useBookmarks(binding: { docId: number; viewId: string; fileId: string; verified: boolean;
  persistent: boolean; surface: string; revision: number; projection: () => string }, capability: BookmarkCapability | null,
  onList: (items: DocBookmarkItem[]) => void, onError: () => void, onCommit?: (result: BookmarkOutcome) => void) {
  const latest = useRef({ binding, capability, onList, onError, onCommit });
  latest.current = { binding, capability, onList, onError, onCommit };
  const [items, setItems] = useState<DocBookmarkItem[]>([]);
  const session = useRef<BookmarkSession | null>(null);
  const surfaceEpoch = useRef(0);
  const available = binding.persistent && capability !== null;
  useLayoutEffect(() => {
    if (!available) return;
    const registered: BookmarkCapability = {
      action: capability?.action,
      capture: () => latest.current.capability?.capture() ?? null,
      reveal: item => latest.current.capability?.reveal(item),
      ...(capability?.step ? { step: (rows: readonly DocBookmarkItem[], delta: number) => latest.current.capability?.step?.(rows, delta) } : {}),
    };
    const release = registerBookmarkCapability(binding.viewId, registered);
    return () => { surfaceEpoch.current++; release(); };
  }, [available, binding.viewId, binding.docId, binding.surface, binding.revision, capability?.action, !!capability?.step]);

  useLayoutEffect(() => {
    setItems([]);
    if (!binding.persistent) return;
    const store = new BookmarkSession(binding.docId, binding.fileId, binding.verified,
      () => latest.current.binding.projection(), rows => { setItems(rows); latest.current.onList(rows); }, () => latest.current.onError());
    session.current = store;
    const close = store.connect();
    return () => { close(); session.current = null; };
  }, [binding.docId, binding.fileId, binding.verified, binding.persistent]);

  const dispatch = (kind: 'add' | 'toggle', explicit?: BookmarkPosition, committed?: (result: BookmarkOutcome) => void) => {
    const adapter = bookmarkCapability(binding.viewId);
    if (!adapter || !available || (kind === 'toggle' && adapter.action === 'add')) return;
    const epoch = surfaceEpoch.current;
    const projection = binding.projection();
    session.current?.submit(async () => {
      const position = explicit ?? await adapter.capture();
      return position && { intent: { kind, title: position.title, anchor: position.anchor }, position };
    }, () => {
      const state = useAppStore.getState();
      const focused = focusedView(state);
      return (!state.viewBindings[binding.docId] || (focused?.kind === 'document' && focused.docId === binding.docId)) &&
        epoch === surfaceEpoch.current && latest.current.binding.projection() === projection;
    }, result => { latest.current.onCommit?.(result); committed?.(result); });
  };
  const manage = (intent: BookmarkIntent) => {
    const epoch = surfaceEpoch.current;
    session.current?.submit(async () => ({ intent }), () => epoch === surfaceEpoch.current,
      result => latest.current.onCommit?.(result));
  };
  const reveal = (item: DocBookmarkItem) => {
    if (!item.stale && available) bookmarkCapability(binding.viewId)?.reveal(item);
  };
  const review: BookmarkReviewActions = {
    confirm: id => manage({ kind: 'confirm', id }),
    clear: () => manage({ kind: 'clear_unreviewed' }),
  };
  return { items, available, dispatch, manage, reveal, review,
    step(delta: number) {
      const item = bookmarkCapability(binding.viewId)?.step?.(items.filter(b => !b.stale), delta);
      if (item) reveal(item);
    }, refresh: useCallback(() => session.current?.refresh(), []) };
}
