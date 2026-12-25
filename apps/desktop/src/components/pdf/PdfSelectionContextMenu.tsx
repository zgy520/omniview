import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { clampContextMenuPosition } from '../../utils/contextMenuPosition';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { FileContextMenuActions, type ViewerFileContextActions } from '../FileContextMenuActions';

export interface PdfSelectionMenuState {
  x: number;
  y: number;
  text: string;
  pageIndex: number;
}

interface PdfSelectionContextMenuProps {
  menu: PdfSelectionMenuState | null;
  onCopyRaw: (text: string) => void;
  onCopySmart: (text: string) => void;
  onSearchSelection: (text: string) => void;
  onAddBookmark?: (text: string, pageIndex: number) => void;
  onExcerptToCanvas?: (text: string, pageIndex: number) => void;
  fileActions?: ViewerFileContextActions;
  onClose: () => void;
}

export function PdfSelectionContextMenu({
  menu,
  onCopyRaw,
  onCopySmart,
  onSearchSelection,
  onAddBookmark,
  onExcerptToCanvas,
  fileActions,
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

  const clamped = clampContextMenuPosition(menu.x, menu.y, 224, fileActions ? 320 : 190);

  return (
    <div
      ref={menuRef}
      data-testid="pdf-selection-context-menu"
      role="menu"
      style={{ left: `${clamped.x}px`, top: `${clamped.y}px` }}
      className="ov-popover fixed z-50 flex min-w-52 flex-col gap-0.5 rounded-lg p-1.5 text-xs"
    >
      <button
        type="button"
        role="menuitem"
        data-testid="pdf-ctx-copy-raw"
        onClick={() => {
          onCopyRaw(menu.text);
          onClose();
        }}
        className="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-start text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]"
      >
        <span>{t('pdf_viewer.ctx_copy_raw')}</span>
        <kbd className="ov-kbd">Ctrl+C</kbd>
      </button>

      <button
        type="button"
        role="menuitem"
        data-testid="pdf-ctx-copy-smart"
        onClick={() => {
          onCopySmart(menu.text);
          onClose();
        }}
        className="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-start text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]"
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
        className="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-start text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]"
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
        className="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-start text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]"
      >
        <span>{t('pdf_viewer.ctx_add_bookmark')}</span>
      </button>

      {onExcerptToCanvas && (
        <button
          type="button"
          role="menuitem"
          data-testid="pdf-ctx-excerpt-canvas"
          onClick={() => {
            onExcerptToCanvas(menu.text, menu.pageIndex);
            onClose();
          }}
          className="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-start text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]"
        >
          <span>{t('notes.excerpt_to_canvas')}</span>
        </button>
      )}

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
              reload: 'pdf-ctx-reload',
              reveal: 'pdf-ctx-reveal-folder',
              openDefault: 'pdf-ctx-open-default-app',
              copyPath: 'pdf-ctx-copy-path',
            }}
          />
        </>
      )}
    </div>
  );
}
