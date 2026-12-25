import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { focusFirstMenuItem, handleMenuKeyDown, useMenuFocus } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { IconChevronRight } from '../Icons';

interface TopSubmenuProps {
  id: string;
  label: string;
  value?: string;
  children: ReactNode;
}

export function TopSubmenu({ id, label, value, children }: TopSubmenuProps) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const rtl = document.documentElement.dir === 'rtl';
  useMenuFocus(open, panel, trigger);

  function enterSubmenu() {
    if (open) focusFirstMenuItem(panel.current);
    else setOpen(true);
  }

  useEffect(() => {
    if (!open) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setOpen(false);
      return true;
    });
  }, [open]);

  // Fixed positioning escapes the parent's scroll clip. Overlap its edge so
  // the pointer can cross directly from the trigger into the child menu.
  useLayoutEffect(() => {
    const button = trigger.current;
    const menu = panel.current;
    if (!open || !button || !menu) return;
    const position = () => {
      const rect = button.getBoundingClientRect();
      const margin = 6;
      const start = rtl ? window.innerWidth - rect.right : rect.left;
      const after = start + rect.width - 1;
      const before = start - menu.offsetWidth + 1;
      const maxStart = window.innerWidth - menu.offsetWidth - margin;
      const maxTop = window.innerHeight - menu.offsetHeight - margin;
      const inline = after <= maxStart || before < margin ? after : before;
      menu.style.insetInlineStart = `${Math.max(margin, Math.min(inline, maxStart))}px`;
      menu.style.insetBlockStart = `${Math.max(margin, Math.min(rect.top, maxTop))}px`;
    };
    position();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(position);
    observer?.observe(menu);
    observer?.observe(button);
    window.addEventListener('resize', position);
    const parent = button.closest('[role="menu"]');
    parent?.addEventListener('scroll', position);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', position);
      parent?.removeEventListener('scroll', position);
    };
  }, [open, rtl]);

  return (
    <div
      onPointerEnter={event => { if (event.pointerType !== 'touch') setOpen(true); }}
      onPointerLeave={event => { if (event.pointerType !== 'touch') setOpen(false); }}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid={`${id}-btn`}
        onClick={enterSubmenu}
        onKeyDown={event => {
          if (event.key !== (rtl ? 'ArrowLeft' : 'ArrowRight')) return;
          event.preventDefault();
          event.stopPropagation();
          enterSubmenu();
        }}
        className={`ov-menu-item justify-between ${open ? 'ov-menu-item-active' : ''}`}
      >
        <span className="min-w-0">{label}</span>
        <span className="flex min-w-0 items-center gap-2 text-[var(--ov-muted)]">
          {value}
          <IconChevronRight size={12} className="shrink-0 rtl:rotate-180" />
        </span>
      </button>
      {open && (
        <div
          ref={panel}
          role="menu"
          aria-label={label}
          data-testid={`${id}-submenu`}
          className="ov-popover fixed z-50 max-h-[calc(100dvh-12px)] w-64 max-w-[calc(100vw-12px)] overflow-y-auto overscroll-contain rounded-lg p-1 text-xs"
          onKeyDown={event => {
            event.stopPropagation();
            if (event.key === (rtl ? 'ArrowRight' : 'ArrowLeft')) {
              event.preventDefault();
              setOpen(false);
              return;
            }
            handleMenuKeyDown(event.currentTarget, event);
          }}
        >
          {children}
        </div>
      )}
    </div>
  );
}
