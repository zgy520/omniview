import { useCallback, useEffect, useRef, useState } from 'react';
import { displayViewOrder, focusedView, useAppStore, type AppState, type ViewRef } from '../store/appStore';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';

export function recentViewKey(state: AppState, ref: ViewRef): string {
  // A reload or dormant-document wake may replace docId, but not viewId.
  return ref.kind === 'directory' ? `directory:${ref.viewId}`
    : `document:${state.viewBindings[ref.docId]?.viewId ?? ref.docId}`;
}

interface SwitchSnapshot { keys: string[]; index: number }

export function useRecentTabSwitcher() {
  const recent = useRef<string[]>([]);
  const active = useRef<string | null>(null);
  const pending = useRef<SwitchSnapshot | null>(null);
  const [snapshot, setSnapshot] = useState<SwitchSnapshot | null>(null);
  const publish = useCallback((next: SwitchSnapshot | null) => {
    pending.current = next;
    setSnapshot(next);
  }, []);
  const cancel = useCallback(() => { if (pending.current) publish(null); }, [publish]);

  const record = useCallback((state: AppState) => {
    const current = focusedView(state);
    const key = current ? recentViewKey(state, current) : null;
    const open = new Set(displayViewOrder(state).map(ref => recentViewKey(state, ref)));
    const next = recent.current.filter(k => open.has(k) && k !== key);
    recent.current = key && open.has(key) ? [key, ...next] : next;
    if (active.current !== key || pending.current?.keys.some(k => !open.has(k))) cancel();
    active.current = key;
  }, [cancel]);

  useEffect(() => {
    record(useAppStore.getState());
    return useAppStore.subscribe((state, prev) => {
      if (state.tabs !== prev.tabs || state.directoryTabs !== prev.directoryTabs ||
        state.viewBindings !== prev.viewBindings || state.activeDocId !== prev.activeDocId ||
        state.activeDirectoryViewId !== prev.activeDirectoryViewId ||
        state.secondaryDocId !== prev.secondaryDocId || state.secondaryDirectoryViewId !== prev.secondaryDirectoryViewId ||
        state.focusedPane !== prev.focusedPane) record(state);
    });
  }, [record]);

  const commit = useCallback((index?: number) => {
    const choice = pending.current;
    if (!choice) return;
    const key = choice.keys[index ?? choice.index];
    publish(null); // clear before store selection synchronously notifies subscribers
    const state = useAppStore.getState();
    const target = displayViewOrder(state).find(ref => recentViewKey(state, ref) === key);
    if (target?.kind === 'document') state.selectTab(target.docId);
    else if (target?.kind === 'directory') state.selectDirectoryTab(target.viewId);
  }, [publish]);

  // Resolve the window's one history against current bindings only on demand.
  // Never treat the unopened Ctrl+Tab fallback entries as recently used.
  const recentViews = useCallback(() => {
    const state = useAppStore.getState();
    const open = new Map(displayViewOrder(state).map(ref => [recentViewKey(state, ref), ref]));
    return recent.current.map(key => open.get(key)).filter((ref): ref is ViewRef => !!ref);
  }, []);

  // Only the highlight changes while Ctrl is held. Engine/session selection
  // occurs once, on release (or explicit Enter/click).
  const step = useCallback((delta: number): boolean => {
    const current = pending.current;
    if (current) {
      publish({ ...current, index: (current.index + delta + current.keys.length) % current.keys.length });
      return true;
    }
    const state = useAppStore.getState();
    const order = displayViewOrder(state).map(ref => recentViewKey(state, ref));
    if (order.length < 2) return false;
    const view = focusedView(state);
    const currentKey = view && recentViewKey(state, view);
    const open = new Set(order);
    const keys = [...new Set([...(currentKey ? [currentKey] : []), ...recent.current, ...order])]
      .filter(k => open.has(k));
    publish({ keys, index: delta > 0 ? (currentKey ? 1 : 0) : keys.length - 1 });
    return true;
  }, [publish]);

  useEffect(() => {
    const keyup = (e: KeyboardEvent) => {
      if (pending.current && e.key === 'Control' && !e.ctrlKey) {
        e.preventDefault();
        commit();
      }
    };
    const pointer = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest('[data-testid="recent-tabs-switcher"]')) cancel();
    };
    window.addEventListener('keyup', keyup, true);
    window.addEventListener('blur', cancel);
    window.addEventListener('pointerdown', pointer, true);
    return () => {
      window.removeEventListener('keyup', keyup, true);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('pointerdown', pointer, true);
    };
  }, [cancel, commit]);

  const switching = snapshot !== null;
  useEffect(() => {
    if (!switching) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      if (!pending.current) return false;
      cancel();
      return true;
    });
  }, [switching, cancel]);

  const handleKey = useCallback((e: KeyboardEvent): boolean => {
    if (e.isComposing || e.metaKey || e.altKey) return false;
    if (e.ctrlKey && e.key === 'Tab') return step(e.shiftKey ? -1 : 1);
    if (!pending.current) return false;
    if (e.key === 'Escape') { cancel(); return true; }
    if (e.key === 'Enter') { commit(); return true; }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') return step(e.key === 'ArrowUp' ? -1 : 1);
    return false;
  }, [step, cancel, commit]);

  return { snapshot, handleKey, commit, cancel, recentViews };
}
