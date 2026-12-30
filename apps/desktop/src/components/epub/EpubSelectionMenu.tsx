import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ContextMenu } from '../ContextMenu';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import type { BookmarkPosition } from '../../viewers/bookmarkCapability';

export interface EpubSelectionMenuState {
  x: number;
  y: number;
  text: string;
  blockIndex: number;
  charOffset: number;
  bookmark?: BookmarkPosition | null;
  spineIndex?: number;
  chapterTitle?: string;
}

interface EpubSelectionMenuProps {
  menu: EpubSelectionMenuState | null;
  onCopy: (text: string) => void;
  onCopyCitation: (menu: EpubSelectionMenuState) => void;
  onSearchSelection: (text: string) => void;
  onAddBookmark?: (menu: EpubSelectionMenuState) => void;
  onExcerptToCanvas?: (menu: EpubSelectionMenuState) => void;
  onClose: () => void;
}

export function EpubSelectionMenu({
  menu,
  onCopy,
  onCopyCitation,
  onSearchSelection,
  onAddBookmark,
  onExcerptToCanvas,
  onClose,
}: EpubSelectionMenuProps) {
  const { t } = useTranslation('common');
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (e.target instanceof Node && menuRef.current?.contains(e.target)) return;
      onClose();
    };
    window.addEventListener('mousedown', onMouseDown);
    const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => {
      onClose();
      return true;
    });
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      unregisterDismiss();
    };
  }, [menu, onClose]);

  if (!menu) return null;

  return (
    <ContextMenu menuRef={menuRef} x={menu.x} y={menu.y} testId="epub-selection-menu" onClose={onClose}>
      <button
        type="button"
        role="menuitem"
        data-testid="epub-ctx-copy"
        onClick={() => {
          onCopy(menu.text);
          onClose();
        }}
        className="ov-menu-item justify-between"
      >
        <span>{t('epub_viewer.ctx_copy')}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        data-testid="epub-ctx-copy-citation"
        onClick={() => {
          onCopyCitation(menu);
          onClose();
        }}
        className="ov-menu-item justify-between"
      >
        <span>{t('menu.copy_citation')}</span>
      </button>

      {onExcerptToCanvas && (
        <button
          type="button"
          role="menuitem"
          data-testid="epub-ctx-excerpt-canvas"
          onClick={() => {
            onExcerptToCanvas(menu);
            onClose();
          }}
          className="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-start text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]"
        >
          <span>{t('notes.excerpt_to_canvas')}</span>
        </button>
      )}

      <div className="my-0.5 h-px bg-[var(--ov-border-subtle)]" />

      <button
        type="button"
        role="menuitem"
        data-testid="epub-ctx-search"
        onClick={() => {
          onSearchSelection(menu.text);
          onClose();
        }}
        className="ov-menu-item justify-between"
      >
        <span>{t('epub_viewer.ctx_search_selection')}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        data-testid="epub-ctx-bookmark"
        disabled={!onAddBookmark}
        onClick={() => {
          onAddBookmark?.(menu);
          onClose();
        }}
        className="ov-menu-item justify-between"
      >
        <span>{t('epub_viewer.ctx_add_bookmark')}</span>
      </button>
    </ContextMenu>
  );
}
