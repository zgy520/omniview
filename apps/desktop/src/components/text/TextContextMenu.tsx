import { useLayoutEffect, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { TextLineSlice } from '../../types/engine';
import { clampContextMenuPosition } from '../../utils/contextMenuPosition';
import { FileContextMenuActions, type ViewerFileContextActions } from '../FileContextMenuActions';
import type { TextLineContextMenuPayload } from './TextLineViewport';

export interface TextContextMenuProps {
  menu: TextLineContextMenuPayload | null;
  menuRef: RefObject<HTMLDivElement | null>;
  onHighlightSelection: (text: string) => void;
  onQuickFilter: (kind: 'include' | 'exclude', token: string) => void;
  onInspectLine: (line: TextLineSlice) => void;
  onExcerptToCanvas?: (text: string, line: TextLineSlice) => void;
  fileActions?: ViewerFileContextActions;
  onClose: () => void;
}

export function TextContextMenu({
  menu,
  menuRef,
  onHighlightSelection,
  onQuickFilter,
  onInspectLine,
  onExcerptToCanvas,
  fileActions,
  onClose,
}: TextContextMenuProps) {
  const { t } = useTranslation('common');
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);

  useLayoutEffect(() => {
    if (!menu) {
      setPos(null);
      return;
    }
    const estW = fileActions ? 224 : 200;
    const estH = fileActions
      ? (menu.selectedText ? 310 : 224)
      : (menu.selectedText ? 156 : 44);
    const el = menuRef.current;
    const rect = el ? el.getBoundingClientRect() : null;
    const w = rect && rect.width > 0 ? rect.width : estW;
    const h = rect && rect.height > 0 ? rect.height : estH;
    setPos(clampContextMenuPosition(menu.x, menu.y, w, h));
  }, [fileActions, menu, menuRef]);

  if (!menu) return null;

  const fallbackPos = clampContextMenuPosition(
    menu.x,
    menu.y,
    fileActions ? 224 : 200,
    fileActions ? (menu.selectedText ? 310 : 224) : (menu.selectedText ? 156 : 44),
  );
  const effectivePos = pos ?? fallbackPos;

  return (
    <div
      ref={menuRef}
      data-testid="log-context-menu"
      role="menu"
      style={{ left: `${effectivePos.x}px`, top: `${effectivePos.y}px` }}
      onClick={(e) => e.stopPropagation()}
      className="ov-popover fixed z-50 flex min-w-52 flex-col gap-0.5 rounded-lg p-1 text-xs"
    >
      {menu.selectedText && (
        <>
          <button
            type="button"
            role="menuitem"
            data-testid="ctx-highlight-selection"
            onClick={() => {
              onHighlightSelection(menu.selectedText);
              onClose();
            }}
            className="ov-menu-item text-start"
          >
            {t('text_viewer.ctx_highlight')}
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="ctx-filter-include"
            onClick={() => {
              onQuickFilter('include', menu.selectedText);
              onClose();
            }}
            className="ov-menu-item text-start"
          >
            {t('text_viewer.ctx_filter_include')}
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="ctx-filter-exclude"
            onClick={() => {
              onQuickFilter('exclude', menu.selectedText);
              onClose();
            }}
            className="ov-menu-item text-start"
          >
            {t('text_viewer.ctx_filter_exclude')}
          </button>
          <div className="my-0.5 border-t border-[var(--ov-border-subtle)]" />
        </>
      )}
      <button
        type="button"
        role="menuitem"
        data-testid="ctx-inspect-line"
        onClick={() => {
          onInspectLine(menu.line);
          onClose();
        }}
        className="ov-menu-item text-start"
      >
        {t('text_viewer.ctx_inspect_line')}
      </button>
      {onExcerptToCanvas && (
        <button
          type="button"
          role="menuitem"
          data-testid="ctx-excerpt-canvas"
          onClick={() => {
            onExcerptToCanvas(menu.selectedText || menu.line.text, menu.line);
            onClose();
          }}
          className="ov-menu-item text-start"
        >
          {t('notes.excerpt_to_canvas')}
        </button>
      )}
      {fileActions && (
        <>
          <div className="my-1 border-t border-[var(--ov-border-subtle)]" />
          <FileContextMenuActions
            resourceUri={fileActions.resourceUri}
            onReload={fileActions.onReload}
            onRevealInFolder={fileActions.onRevealInFolder}
            onOpenWithDefaultApp={fileActions.onOpenWithDefaultApp}
            onCopyPath={fileActions.onCopyPath}
            onCloseTab={menu.selectedText ? undefined : fileActions.onCloseTab}
            onAfterAction={onClose}
            testIds={{
              reload: 'text-ctx-reload',
              reveal: 'text-ctx-reveal-folder',
              openDefault: 'text-ctx-open-default-app',
              copyPath: 'text-ctx-copy-path',
              closeTab: 'text-ctx-close-tab',
            }}
          />
        </>
      )}
    </div>
  );
}
