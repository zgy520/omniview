import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { clampContextMenuPosition } from '../utils/contextMenuPosition';
import { focusFirstMenuItem, handleMenuKeyDown } from '../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';
import { IconChevronRight } from './Icons';

interface SubmenuContextValue {
  openId: string | null;
  focusFirst: boolean;
  openGroup: (id: string, focusFirst: boolean) => void;
  closeGroup: (restoreFocus?: boolean) => void;
  closeMenu: () => void;
  scheduleClose: (id: string) => void;
  cancelClose: () => void;
}

const SubmenuContext = createContext<SubmenuContextValue | null>(null);

interface SubmenuPanelProps {
  id: string;
  label: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  focusFirst: boolean;
  onCloseGroup: (restoreFocus?: boolean) => void;
  onCloseMenu: () => void;
  children: ReactNode;
}

function SubmenuPanel({
  id,
  label,
  triggerRef,
  panelRef,
  focusFirst,
  onCloseGroup,
  onCloseMenu,
  children,
}: SubmenuPanelProps) {
  useLayoutEffect(() => {
    return registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => {
      onCloseGroup(true);
      return true;
    });
  }, [onCloseGroup]);

  useLayoutEffect(() => {
    const button = triggerRef.current;
    const menu = panelRef.current;
    if (!button || !menu) return;
    const rtl = menu.ownerDocument.documentElement.dir === 'rtl';
    const margin = 8;
    const position = () => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const triggerRect = button.getBoundingClientRect();
      const subRect = menu.getBoundingClientRect();
      const subW = subRect.width || 208;
      const subH = subRect.height || 160;
      const start = rtl ? vw - triggerRect.right : triggerRect.left;
      const after = start + triggerRect.width - 2;
      const before = start - subW + 2;
      const maxStart = Math.max(margin, vw - subW - margin);
      const spaceAfter = vw - margin - after;
      const spaceBefore = start + 2 - margin;
      const inline =
        after <= maxStart ? after : before >= margin ? before : spaceBefore > spaceAfter ? before : after;
      menu.style.insetInlineStart = `${Math.round(Math.max(margin, Math.min(inline, maxStart)))}px`;
      const maxTop = Math.max(margin, vh - subH - margin);
      menu.style.top = `${Math.round(Math.max(margin, Math.min(triggerRect.top - 5, maxTop)))}px`;
    };
    position();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(position);
    observer?.observe(menu);
    observer?.observe(button);
    window.addEventListener('resize', position);
    const parent = button.closest('[role="menu"]');
    parent?.addEventListener('scroll', position, { passive: true });
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', position);
      parent?.removeEventListener('scroll', position);
    };
  }, [triggerRef, panelRef]);

  useLayoutEffect(() => {
    if (focusFirst) focusFirstMenuItem(panelRef.current);
  }, [focusFirst, panelRef]);

  return (
    <div
      ref={panelRef}
      role="menu"
      aria-label={label}
      data-testid={`${id}-submenu`}
      className="ov-popover ov-context-menu fixed z-[51] flex flex-col overflow-y-auto rounded-lg p-1 text-xs"
      onKeyDown={e => {
        e.stopPropagation();
        const backward = e.currentTarget.ownerDocument.documentElement.dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
        if (e.key === 'Tab') {
          onCloseMenu();
          return;
        }
        if (e.key === 'Enter' && e.target instanceof HTMLButtonElement) {
          e.preventDefault();
          if (!e.repeat) e.target.click();
        } else if (e.key === 'Escape' || e.key === backward) {
          e.preventDefault();
          onCloseGroup(true);
        } else if (handleMenuKeyDown(e.currentTarget, e)) {
          const item = e.currentTarget.ownerDocument.activeElement;
          if (item instanceof HTMLElement) item.scrollIntoView?.({ block: 'nearest' });
        }
      }}
    >
      {children}
    </div>
  );
}

/** One-level side-flyout submenu rendered beside the parent context menu. */
export function MenuGroup({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  const ctx = useContext(SubmenuContext);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  if (!ctx) return <>{children}</>;
  const open = ctx.openId === id;

  const enterSubmenu = () => {
    ctx.cancelClose();
    if (open) focusFirstMenuItem(panelRef.current);
    else ctx.openGroup(id, true);
  };

  return (
    <div
      className="ov-menu-group"
      onPointerEnter={e => {
        if (e.pointerType !== 'touch') {
          ctx.cancelClose();
          if (!open) ctx.openGroup(id, false);
        }
      }}
      onPointerLeave={e => {
        if (e.pointerType !== 'touch') ctx.scheduleClose(id);
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid={id}
        data-menu-group={id}
        className={`ov-menu-item justify-between ${open ? 'ov-menu-item-active' : ''}`}
        onClick={enterSubmenu}
        onKeyDown={e => {
          const forward = e.currentTarget.ownerDocument.documentElement.dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
          if (e.key !== forward) return;
          e.preventDefault();
          e.stopPropagation();
          enterSubmenu();
        }}
      >
        <span className="min-w-0">{label}</span>
        <IconChevronRight size={12} className="shrink-0 text-[var(--ov-muted)] rtl:rotate-180" />
      </button>
      {open && (
        <SubmenuPanel
          id={id}
          label={label}
          triggerRef={triggerRef}
          panelRef={panelRef}
          focusFirst={ctx.focusFirst}
          onCloseGroup={ctx.closeGroup}
          onCloseMenu={ctx.closeMenu}
        >
          {children}
        </SubmenuPanel>
      )}
    </div>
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
  const [submenu, setSubmenu] = useState<{ id: string; focusFirst: boolean } | null>(null);
  const openIdRef = useRef<string | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  openIdRef.current = submenu?.id ?? null;

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const openGroup = useCallback((id: string, focusFirst: boolean) => {
    cancelClose();
    setSubmenu({ id, focusFirst });
  }, [cancelClose]);

  const closeGroup = useCallback((restoreFocus = false) => {
    cancelClose();
    const closingId = openIdRef.current;
    openIdRef.current = null;
    setSubmenu(null);
    if (restoreFocus && closingId) {
      menuRef.current?.querySelector<HTMLElement>(`[data-menu-group="${closingId}"]`)?.focus({ preventScroll: true });
    }
  }, [cancelClose, menuRef]);

  const scheduleClose = useCallback((id: string) => {
    cancelClose();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (openIdRef.current === id) {
        openIdRef.current = null;
        setSubmenu(null);
      }
    }, 120);
  }, [cancelClose]);

  useEffect(() => () => cancelClose(), [cancelClose]);

  // Every menu closes on a press outside it or when the window loses focus. Capture phase:
  // a surface that stops the event (editor, canvas, title bar) must not keep the menu open.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const onPointerDown = (e: Event) => {
      if (!(e.target instanceof Node && menuRef.current?.contains(e.target))) onCloseRef.current();
    };
    const onBlur = () => onCloseRef.current();
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [menuRef]);

  useEffect(() => {
    cancelClose();
    openIdRef.current = null;
    setSubmenu(null);
  }, [x, y, cancelClose]);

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
    focusFirstMenuItem(menu);
    return () => window.removeEventListener('resize', place);
  }, [x, y, menuRef]);

  const submenuContext = useMemo<SubmenuContextValue>(() => ({
    openId: submenu?.id ?? null,
    focusFirst: submenu?.focusFirst ?? false,
    openGroup,
    closeGroup,
    closeMenu: onClose,
    scheduleClose,
    cancelClose,
  }), [submenu, openGroup, closeGroup, onClose, scheduleClose, cancelClose]);

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={label ?? t('menu.context_menu')}
      onPointerDown={e => e.stopPropagation()}
      onPointerOver={e => {
        if (e.pointerType === 'touch' || !openIdRef.current) return;
        const target = e.target;
        if (!(target instanceof HTMLElement)) return;
        if (target.closest('[role="menu"]') !== e.currentTarget) return;
        const item = target.closest('[role="menuitem"]');
        if (item && !item.hasAttribute('data-menu-group')) closeGroup(false);
      }}
      data-testid={testId}
      className="ov-popover ov-context-menu fixed z-50 flex flex-col overflow-y-auto rounded-lg p-1 text-xs"
      onClick={e => e.stopPropagation()}
      onContextMenu={e => { e.preventDefault(); e.stopPropagation(); }}
      onKeyDown={e => {
        if (e.key === 'Tab') { onClose(); return; }
        if (e.key === 'Enter' && e.target instanceof HTMLButtonElement) {
          e.preventDefault();
          if (!e.repeat) e.target.click();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          if (openIdRef.current) closeGroup(true);
          else onClose();
        } else if (handleMenuKeyDown(e.currentTarget, e)) {
          if (openIdRef.current) closeGroup(false);
          const item = e.currentTarget.ownerDocument.activeElement;
          if (item instanceof HTMLElement) item.scrollIntoView?.({ block: 'nearest' });
        }
        e.stopPropagation();
      }}
    >
      <SubmenuContext.Provider value={submenuContext}>{children}</SubmenuContext.Provider>
    </div>
  );
}
