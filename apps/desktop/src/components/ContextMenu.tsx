import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { clampContextMenuPosition } from '../utils/contextMenuPosition';
import { focusFirstMenuItem, handleMenuKeyDown } from '../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';

interface Page { id: string; label: string; children: ReactNode }
const OpenPage = createContext<((page: Page) => void) | null>(null);

/** One level, in the same bounded popover. No side flyout outside a narrow pane. */
export function MenuGroup({ id, label, children }: Page) {
  const open = useContext(OpenPage);
  if (!open) return <>{children}</>;
  return (
    <button type="button" role="menuitem" aria-haspopup="menu" data-testid={id} data-menu-group={id}
      className="ov-menu-item justify-between" onClick={() => open({ id, label, children })}>
      {label}<span aria-hidden="true" className="rtl:rotate-180">›</span>
    </button>
  );
}

export function ContextMenu({ menuRef, x, y, testId, label, children, onClose }: {
  menuRef: RefObject<HTMLDivElement | null>;
  x: number;
  y: number;
  testId: string;
  label?: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const { t } = useTranslation('common');
  const [page, setPage] = useState<Page | null>(null);
  const restore = useRef('');
  const back = () => {
    restore.current = page?.id ?? '';
    setPage(null);
  };
  useEffect(() => {
    if (!page) return;
    return registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => { back(); return true; });
  }, [page]);
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const previous = menu.ownerDocument.activeElement;
    return () => {
      if (previous instanceof HTMLElement && menu.contains(menu.ownerDocument.activeElement)) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [menuRef]);
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const place = () => {
      const rect = menu.getBoundingClientRect();
      const p = clampContextMenuPosition(x, y, rect.width || 208, rect.height || 240);
      menu.style.insetInlineStart = (menu.ownerDocument.documentElement.dir === 'rtl'
        ? window.innerWidth - rect.width - p.x : p.x) + 'px';
      menu.style.top = p.y + 'px';
    };
    place();
    window.addEventListener('resize', place);
    menu.scrollTop = 0;
    const trigger = restore.current && menu.querySelector<HTMLElement>(`[data-menu-group="${restore.current}"]`);
    if (trigger) trigger.focus();
    else if (page) menu.querySelector<HTMLElement>('[role="menuitem"]:not([disabled]):not([data-menu-back])')?.focus({ preventScroll: true });
    else focusFirstMenuItem(menu);
    restore.current = '';
    return () => window.removeEventListener('resize', place);
  }, [x, y, page, menuRef]);

  return (
    <div ref={menuRef} role="menu" aria-label={page?.label ?? label ?? t('menu.context_menu')}
      onPointerDown={e => e.stopPropagation()} data-testid={testId}
      className="ov-popover ov-context-menu fixed z-50 flex flex-col overflow-y-auto rounded-lg p-1 text-xs"
      onClick={e => e.stopPropagation()} onContextMenu={e => { e.preventDefault(); e.stopPropagation(); }}
      onKeyDown={e => {
        const forward = e.currentTarget.ownerDocument.documentElement.dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
        if (e.key === 'Tab') { onClose(); return; }
        if (e.key === 'Enter' && e.target instanceof HTMLButtonElement) {
          e.preventDefault();
          if (!e.repeat) e.target.click();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          if (page) back();
          else onClose();
        } else if (e.key === forward && e.target instanceof HTMLElement && e.target.hasAttribute('aria-haspopup')) {
          e.preventDefault();
          e.target.click();
        } else if (page && (e.key === 'ArrowRight' || e.key === 'ArrowLeft') && e.key !== forward) {
          e.preventDefault();
          back();
        } else if (handleMenuKeyDown(e.currentTarget, e)) {
          const item = e.currentTarget.ownerDocument.activeElement;
          if (item instanceof HTMLElement) item.scrollIntoView?.({ block: 'nearest' });
        }
        e.stopPropagation();
      }}>
      {page ? <>
        <button type="button" role="menuitem" data-menu-back data-testid="ctx-back" className="ov-menu-item"
          onClick={back}><span aria-hidden="true" className="rtl:rotate-180">‹</span>{t('explorer.back')}</button>
        <div className="ov-menu-separator" />
        {page.children}
      </> : <OpenPage.Provider value={setPage}>{children}</OpenPage.Provider>}
    </div>
  );
}
