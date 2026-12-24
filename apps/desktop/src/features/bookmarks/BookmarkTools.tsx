import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DocOpenResponse } from '../../types/core';
import { bookmarkCommands, bookmarkShortcut, commandsForBookmarkCapability, isAddBookmarkShortcut, type BookmarkCapability } from '../../viewers/bookmarkCapability';
import { registerDocumentKeyHandler } from '../../utils/shortcut';
import { contributeViewerCommands } from '../../utils/commandRegistry';
import { BookmarkList } from './BookmarkList';
import { useDocumentBookmarks } from './useDocumentBookmarks';

/** Default entry for new viewers. Mount beside the reading surface with its adapter. */
export function BookmarkTools({ tab, capability }: { tab: DocOpenResponse; capability: BookmarkCapability | null }) {
  const { t } = useTranslation('common');
  const [failed, setFailed] = useState(false);
  const suite = useDocumentBookmarks(tab, capability, 'default', () => setFailed(true), () => setFailed(false));
  const latest = useRef({ suite, capability, t });
  latest.current = { suite, capability, t };
  useEffect(() => {
    if (!suite.available) return;
    const commands = () => {
      const { suite: s, capability: adapter, t: label } = latest.current;
      if (!s.available) return [];
      const action = adapter?.action ?? 'toggle';
      return commandsForBookmarkCapability(adapter ?? undefined).map(def => ({ ...def, label: label(def.label),
        run: () => def.id === bookmarkCommands.next.id ? s.step(1) : def.id === bookmarkCommands.previous.id ? s.step(-1) : s.dispatch(action),
      }));
    };
    const offPalette = contributeViewerCommands(tab.doc_id, commands);
    const offKeys = registerDocumentKeyHandler(tab.doc_id, (event, ctx) => {
      const { capability: adapter, suite: s } = latest.current;
      if (ctx.isEditable || !s.available) return false;
      const action = adapter?.action === 'add' && isAddBookmarkShortcut(event, ctx.mod) ? 'add' : bookmarkShortcut(event, ctx.mod);
      if (action === 'toggle' && adapter?.action === 'add') return false;
      if (!action || ((action === 'previous' || action === 'next') && !adapter?.step)) return false;
      event.preventDefault();
      if (action === 'add' || action === 'toggle') s.dispatch(action); else s.step(action === 'next' ? 1 : -1);
      return true;
    });
    return () => { offPalette(); offKeys(); };
  }, [tab.doc_id, suite.available]);
  if (!suite.available) return null;
  return <><BookmarkList actions={{ ...suite, add: () => suite.dispatch('add'),
    remove: id => suite.manage({ kind: 'remove', id }), clear: () => suite.manage({ kind: 'clear' }) }} />
    {failed && <p role="alert">{t('text_viewer.bookmark_save_failed')}</p>}</>;
}
