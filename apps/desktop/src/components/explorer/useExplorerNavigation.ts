import type { SiblingMenuState } from './ExplorerToolbar';
import { useCallback, useRef, useState } from 'react';
import { beginBack, beginForward, beginNavigation, commitPending, createNavHistory, currentUri, failPending, type NavHistory } from './navHistory';

/** Navigation is transactional: a failed load returns to the committed entry
 * without consuming the forward branch. Each pane has its own transaction. */
export function useExplorerNavigation(viewId: string, uri: string, initial: NavHistory | undefined,
  onNavigate: (viewId: string, uri: string) => void, lockedRootUri?: string | null,
  onOpenDirectory?: (uri: string) => void) {
  const [navHistory, setHistory] = useState(() => initial ?? createNavHistory(uri));
  const history = useRef(navHistory);
  const [navFailed, setNavFailed] = useState(false);
  const [siblingMenu, setSiblingMenu] = useState<SiblingMenuState | null>(null);
  const update = useCallback((next: NavHistory) => {
    history.current = next;
    setHistory(next);
  }, []);
  const navigate = useCallback((target: string) => {
    if (lockedRootUri && !target.startsWith(lockedRootUri) && onOpenDirectory) return onOpenDirectory(target);
    const next = beginNavigation(history.current, target);
    if (!next) return;
    setNavFailed(false);
    setSiblingMenu(null);
    update(next);
    if (target !== uri) onNavigate(viewId, target);
  }, [lockedRootUri, onOpenDirectory, onNavigate, uri, viewId, update]);
  const traverse = useCallback((begin: typeof beginBack) => {
    const next = begin(history.current);
    if (!next?.pending) return;
    setNavFailed(false);
    update(next);
    onNavigate(viewId, next.pending.uri);
  }, [viewId, onNavigate, update]);
  const goBack = useCallback(() => traverse(beginBack), [traverse]);
  const goForward = useCallback(() => traverse(beginForward), [traverse]);
  const beginLoad = useCallback(() => {
    if (uri !== currentUri(history.current) && history.current.pending?.uri !== uri) {
      const next = beginNavigation(history.current, uri);
      if (next) update(next);
    }
  }, [uri, update]);
  const commitLoad = useCallback(() => update(commitPending(history.current, uri)), [uri, update]);
  const rollbackLoad = useCallback(() => {
    const prior = currentUri(history.current);
    const shouldReturn = history.current.pending?.uri === uri && prior !== uri;
    update(failPending(history.current, uri));
    if (shouldReturn) {
      setNavFailed(true);
      onNavigate(viewId, prior);
    }
    return shouldReturn;
  }, [uri, viewId, update, onNavigate]);
  return { navHistory, navFailed, setNavFailed, siblingMenu, setSiblingMenu, navigate,
    goBack, goForward, beginLoad, commitLoad, rollbackLoad };
}
