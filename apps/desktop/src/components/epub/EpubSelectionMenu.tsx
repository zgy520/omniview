import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { clampContextMenuPosition } from '../../utils/contextMenuPosition';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { FileContextMenuActions, type ViewerFileContextActions } from '../FileContextMenuActions';
import type { BookmarkPosition } from '../../viewers/bookmarkCapability';

export interface EpubSelectionMenuState {
  x: number;
  y: number;
  text: string;
  blockIndex: number;
  charOffset: number;
  bookmark?: BookmarkPosition | null;
  chapterTitle?: string;
}

interface EpubSelectionMenuProps {
  menu: EpubSelectionMenuState | null;
  onCopy: (text: string) => void;
  onCopyCitation: (menu: EpubSelectionMenuState) => void;
  onSearchSelection: (text: string) => void;
  onAddBookmark?: (menu: EpubSelectionMenuState) => void;
  onExcerptToCanvas?: (menu: EpubSelectionMenuState) => void;
  fileActions?: ViewerFileContextActions;
  onClose: () => void;
}

export function EpubSelectionMenu({
  menu,
  onCopy,
  onCopyCitation,
  onSearchSelection,
  onAddBookmark,
  onExcerptToCanvas,
  fileActions,
  onClose,
}: EpubSelectionMenuProps) {
  const { t } = useTranslation('common');
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menu) return;
    const firstItem = menuRef.current?.querySelector<HTMLElement>(
      '[role="menuitem"]:not([disabled])',
    );
    firstItem?.focus({ preventScroll: true });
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

  const clamped = clampContextMenuPosition(menu.x, menu.y, 224, fileActions ? 320 : 190);

  return (
    <div
      ref={menuRef}
      data-testid="epub-selection-menu"
      role="menu"
      onKeyDown={(e) => {
        const items = Array.from(
          menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? [],
        );
        if (items.length === 0) return;
        const active = document.activeElement as HTMLElement | null;
        const curIdx = active ? items.indexOf(active) : -1;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          const next = items[(curIdx + 1) % items.length];
          next.focus({ preventScroll: true });
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          const prev = items[(curIdx - 1 + items.length) % items.length];
          prev.focus({ preventScroll: true });
        } else if (e.key === 'Home') {
          e.preventDefault();
          items[0].focus({ preventScroll: true });
        } else if (e.key === 'End') {
          e.preventDefault();
          items[items.length - 1].focus({ preventScroll: true });
        } else if (e.key === 'Tab') {
          onClose();
        }
      }}
      style={{ left: `${clamped.x}px`, top: `${clamped.y}px` }}
      className="ov-popover fixed z-50 flex min-w-52 flex-col gap-0.5 rounded-lg p-1.5 text-xs"
    >
      <button
        type="button"
        role="menuitem"
        data-testid="epub-ctx-copy"
        onClick={() => {
          onCopy(menu.text);
          onClose();
        }}
        className="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-start text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]"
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
        className="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-start text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]"
      >
        <span>{t('epub_viewer.ctx_copy_citation')}</span>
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
        className="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-start text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]"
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
        className="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-start text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]"
      >
        <span>{t('epub_viewer.ctx_add_bookmark')}</span>
      </button>

      {fileActions && (
        <>
          <div className="my-1 border-t border-[var(--ov-border-subtle)]" />
          <FileContextMenuActions
            onReload={fileActions.onReload}
            onRevealInFolder={fileActions.onRevealInFolder}
            onOpenWithDefaultApp={fileActions.onOpenWithDefaultApp}
            onCopyPath={fileActions.onCopyPath}
            onCloseTab={undefined}
            onAfterAction={onClose}
            testIds={{
              reload: 'epub-ctx-reload',
              reveal: 'epub-ctx-reveal-folder',
              openDefault: 'epub-ctx-open-default-app',
              copyPath: 'epub-ctx-copy-path',
            }}
          />
        </>
      )}
    </div>
  );
}
