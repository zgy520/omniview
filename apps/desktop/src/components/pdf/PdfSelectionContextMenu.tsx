import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ContextMenu } from '../ContextMenu';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import type { AnchorCoordinate } from '../../types/core';

export interface PdfSelectionMenuState {
  x: number;
  y: number;
  text: string;
  pageIndex: number;
  anchor: Extract<AnchorCoordinate, { kind: 'pdf_page_rect' }>;
}

interface PdfSelectionContextMenuProps {
  menu: PdfSelectionMenuState | null;
  onCopyRaw: (text: string) => void;
  onCopySmart: (text: string) => void;
  onSearchSelection: (text: string) => void;
  onAddBookmark?: (text: string, pageIndex: number) => void;
  onExcerptToCanvas?: (text: string, anchor: PdfSelectionMenuState['anchor']) => void;
  onClose: () => void;
}

export function PdfSelectionContextMenu({
  menu,
  onCopyRaw,
  onCopySmart,
  onSearchSelection,
  onAddBookmark,
  onExcerptToCanvas,
  onClose,
}: PdfSelectionContextMenuProps) {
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
    <ContextMenu menuRef={menuRef} x={menu.x} y={menu.y} testId="pdf-selection-context-menu" onClose={onClose}>
      <button
        type="button"
        aria-keyshortcuts="Control+C"
        role="menuitem"
        data-testid="pdf-ctx-copy-raw"
        onClick={() => {
          onCopyRaw(menu.text);
          onClose();
        }}
        className="ov-menu-item justify-between"
      >
        <span>{t('pdf_viewer.ctx_copy_raw')}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        data-testid="pdf-ctx-copy-smart"
        onClick={() => {
          onCopySmart(menu.text);
          onClose();
        }}
        className="ov-menu-item justify-between"
      >
        <span>{t('pdf_viewer.ctx_copy_smart')}</span>
      </button>

      <div className="my-0.5 h-px bg-[var(--ov-border-subtle)]" />

      <button
        type="button"
        role="menuitem"
        data-testid="pdf-ctx-search"
        onClick={() => {
          onSearchSelection(menu.text);
          onClose();
        }}
        className="ov-menu-item justify-between"
      >
        <span>{t('pdf_viewer.ctx_search_selection')}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        data-testid="pdf-ctx-bookmark"
        disabled={!onAddBookmark}
        onClick={() => {
          onAddBookmark?.(menu.text, menu.pageIndex);
          onClose();
        }}
        className="ov-menu-item justify-between"
      >
        <span>{t('pdf_viewer.ctx_add_bookmark')}</span>
      </button>
      {onExcerptToCanvas && (
        <button
          type="button"
          role="menuitem"
          data-testid="pdf-ctx-excerpt-canvas"
          onClick={() => {
            onExcerptToCanvas(menu.text, menu.anchor);
            onClose();
          }}
          className="ov-menu-item justify-between"
        >
          <span>{t('notes.excerpt_to_canvas')}</span>
        </button>
      )}
    </ContextMenu>
  );
}
