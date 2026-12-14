import { useRef, type ReactNode, type RefObject } from 'react';
import { handleMenuKeyDown, useMenuFocus } from '../utils/focusTrap';
import { IconMore } from './Icons';

export interface ViewerMoreMenuProps {
  wrapRef?: RefObject<HTMLDivElement | null>;
  open: boolean;
  active?: boolean;
  indicator?: boolean;
  indicatorTestId?: string;
  label: string;
  onToggle: () => void;
  buttonTestId?: string;
  menuTestId?: string;
  menuClassName?: string;
  children: ReactNode;
}

/**
 * Pure-props `⋯` more-tools trigger + popover container aligned with the Markdown `.ov-md-tool`
 * pattern. Intentionally omits native `title` so CSS hover/focus tooltips stay single-sourced.
 * Built-in focus entry/return and ArrowUp/Down/Home/End keyboard navigation for `role="menu"`.
 */
export function ViewerMoreMenu({
  wrapRef,
  open,
  active = false,
  indicator = false,
  indicatorTestId,
  label,
  onToggle,
  buttonTestId,
  menuTestId,
  menuClassName = 'w-60',
  children,
}: ViewerMoreMenuProps) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useMenuFocus(open, menuRef, triggerRef);

  return (
    <div ref={wrapRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        data-testid={buttonTestId}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={onToggle}
        className={`ov-btn-ghost ov-md-tool ${open || active ? 'ov-btn-ghost-active' : ''}`}
      >
        <IconMore />
        {indicator && (
          <span
            data-testid={indicatorTestId}
            className="inline-block h-1.5 w-1.5 rounded-full bg-[var(--ov-log-info)]"
          />
        )}
      </button>
      {open && (
        <div
          ref={menuRef}
          data-testid={menuTestId}
          role="menu"
          aria-label={label}
          onKeyDown={(e) => handleMenuKeyDown(menuRef.current, e)}
          className={`ov-popover absolute end-0 top-full z-40 mt-1 flex flex-col gap-0.5 rounded-lg p-1.5 text-xs ${menuClassName}`}
        >
          {children}
        </div>
      )}
    </div>
  );
}
