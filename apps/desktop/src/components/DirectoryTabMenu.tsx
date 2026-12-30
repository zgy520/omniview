import { useEffect, useRef, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { DirectoryTab } from '../store/appStore';
import { ContextMenu } from './ContextMenu';
import { useMenuFocus } from '../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';

export interface DirectoryTabMenuProps {
  tab: DirectoryTab;
  x: number;
  y: number;
  returnFocusRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onTogglePin?: (viewId: string) => void;
  onToggleLock?: (viewId: string) => void;
  onCloseTab?: (viewId: string) => void;
  onCloseToRight?: (viewId: string) => void;
  onCloseOthers?: (viewId: string) => void;
}

/** Context menu of a folder tab. It is portalled out of the tab strip because
 *  the strip scrolls sideways and therefore clips anything below its own edge. */
export function DirectoryTabMenu({
  tab,
  x,
  y,
  returnFocusRef,
  onClose,
  onTogglePin,
  onToggleLock,
  onCloseTab,
  onCloseToRight,
  onCloseOthers,
}: DirectoryTabMenuProps) {
  const { t } = useTranslation('common');
  const menuRef = useRef<HTMLDivElement>(null);
  useMenuFocus(true, menuRef, returnFocusRef);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const dismiss = () => closeRef.current();
    const onPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) dismiss();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('blur', dismiss);
    window.addEventListener('resize', dismiss);
    const unregister = registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => {
      dismiss();
      return true;
    });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('blur', dismiss);
      window.removeEventListener('resize', dismiss);
      unregister();
    };
  }, []);

  const items: { id: string; label: string; run?: (viewId: string) => void }[] = [
    { id: 'pin', label: t(tab.pinned ? 'explorer.unpin_tab' : 'explorer.pin_tab'), run: onTogglePin },
    { id: 'lock', label: t(tab.lockedRootUri ? 'explorer.unlock_root' : 'explorer.lock_root'), run: onToggleLock },
    { id: 'close', label: t('explorer.close_tab'), run: tab.pinned ? undefined : onCloseTab },
    { id: 'close-others', label: t('app_shell.close_other_tabs'), run: onCloseOthers },
    { id: 'close-right', label: t('app_shell.close_tabs_to_right'), run: onCloseToRight },
  ];
  const visibleItems = items.filter((item) => Boolean(item.run));
  const closeGroupIds = new Set(['close', 'close-others', 'close-right']);
  const firstCloseIdx = visibleItems.findIndex((item) => closeGroupIds.has(item.id));

  return createPortal(
    <ContextMenu menuRef={menuRef} x={x} y={y} testId={`directory-tab-menu-${tab.viewId}`} onClose={onClose}>
      {visibleItems.flatMap((item, idx) => {
        const nodes = [];
        if (idx === firstCloseIdx && idx > 0) {
          nodes.push(<div key="sep-close" className="ov-menu-separator" />);
        }
        nodes.push(
          <button
            key={item.id}
            type="button"
            role="menuitem"
            data-testid={`directory-tab-menu-${item.id}`}
            onClick={() => {
              onClose();
              item.run?.(tab.viewId);
            }}
            className="ov-menu-item min-w-0"
          >
            <span className="min-w-0 truncate">{item.label}</span>
          </button>,
        );
        return nodes;
      })}
    </ContextMenu>,
    document.body,
  );
}
