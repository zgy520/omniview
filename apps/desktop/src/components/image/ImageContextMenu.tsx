import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { clampContextMenuPosition } from '../../utils/contextMenuPosition';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { FileContextMenuActions } from '../FileContextMenuActions';
import {
  IconCopy,
  IconFitPage,
  IconPrint,
  IconQuote,
  IconRotateCcw,
  IconRotateCw,
} from '../Icons';

interface ImageContextMenuProps {
  x: number;
  y: number;
  onClose: () => void;
  onCopyImage: () => void;
  onPrint: () => void;
  onFitWindow: () => void;
  onActualSize: () => void;
  onRotateCcw: () => void;
  onRotateCw: () => void;
  onExcerptToCanvas?: () => void;
  resourceUri?: string;
  onReload?: () => void;
  onOpenWithDefaultApp?: () => void;
  onCopyPath: () => void;
  onRevealInFolder: () => void;
  onCloseTab?: () => void;
}

export function ImageContextMenu({
  x,
  y,
  onClose,
  onCopyImage,
  onPrint,
  onFitWindow,
  onActualSize,
  onRotateCcw,
  onRotateCw,
  onExcerptToCanvas,
  resourceUri,
  onReload,
  onOpenWithDefaultApp,
  onCopyPath,
  onRevealInFolder,
  onCloseTab,
}: ImageContextMenuProps) {
  const { t } = useTranslation('common');
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);

  useLayoutEffect(() => {
    const estW = 224;
    const estH = 380;
    const el = menuRef.current;
    const rect = el ? el.getBoundingClientRect() : null;
    const w = rect && rect.width > 0 ? rect.width : estW;
    const h = rect && rect.height > 0 ? rect.height : estH;
    setPos(clampContextMenuPosition(x, y, w, h));
  }, [x, y]);

  useEffect(() => {
    const onPointerDown = (e: globalThis.PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onBlur = () => onClose();
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('blur', onBlur);
    const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => {
      onClose();
      return true;
    });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('blur', onBlur);
      unregisterDismiss();
    };
  }, [onClose]);

  const run = (fn: () => void) => {
    onClose();
    fn();
  };

  const fallbackPos = clampContextMenuPosition(x, y, 224, 380);
  const effectivePos = pos ?? fallbackPos;

  return (
    <div
      ref={menuRef}
      role="menu"
      data-testid="image-context-menu"
      style={{ insetInlineStart: `${effectivePos.x}px`, top: `${effectivePos.y}px` }}
      onPointerDown={(e) => e.stopPropagation()}
      className="ov-popover fixed z-50 flex min-w-52 flex-col rounded-lg p-1 text-xs"
    >
      <button
        type="button"
        role="menuitem"
        data-testid="image-ctx-copy-image"
        onClick={() => run(onCopyImage)}
        className="ov-menu-item justify-between gap-3"
      >
        <span className="flex items-center gap-2">
          <IconCopy size={13} className="shrink-0 text-[var(--ov-accent)]" />
          <span>{t('image_viewer.copy_image')}</span>
        </span>
        <kbd className="ov-kbd">Ctrl+C</kbd>
      </button>
      {onExcerptToCanvas && (
        <button
          type="button"
          role="menuitem"
          data-testid="image-ctx-excerpt-canvas"
          onClick={() => run(onExcerptToCanvas)}
          className="ov-menu-item gap-2"
        >
          <IconQuote size={13} className="shrink-0 text-[var(--ov-accent)]" />
          <span>{t('notes.excerpt_to_canvas')}</span>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        data-testid="image-ctx-print"
        onClick={() => run(onPrint)}
        className="ov-menu-item justify-between gap-3"
      >
        <span className="flex items-center gap-2">
          <IconPrint size={13} className="shrink-0 text-[var(--ov-muted)]" />
          <span>{t('image_viewer.print_image')}</span>
        </span>
        <kbd className="ov-kbd">Ctrl+P</kbd>
      </button>

      <div className="my-1 border-t border-[var(--ov-border-subtle)]" />

      <button
        type="button"
        role="menuitem"
        data-testid="image-ctx-fit-window"
        onClick={() => run(onFitWindow)}
        className="ov-menu-item justify-between gap-3"
      >
        <span className="flex items-center gap-2">
          <IconFitPage size={13} className="shrink-0 text-[var(--ov-muted)]" />
          <span>{t('image_viewer.fit_window')}</span>
        </span>
        <kbd className="ov-kbd">F</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="image-ctx-actual-size"
        onClick={() => run(onActualSize)}
        className="ov-menu-item justify-between gap-3"
      >
        <span className="flex items-center gap-2">
          <span className="inline-flex w-[13px] justify-center font-mono text-[10px] text-[var(--ov-muted)]">
            1:1
          </span>
          <span>{t('image_viewer.actual_size')}</span>
        </span>
        <kbd className="ov-kbd">1</kbd>
      </button>

      <div className="my-1 border-t border-[var(--ov-border-subtle)]" />

      <button
        type="button"
        role="menuitem"
        data-testid="image-ctx-rotate-ccw"
        onClick={() => run(onRotateCcw)}
        className="ov-menu-item justify-between gap-3"
      >
        <span className="flex items-center gap-2">
          <IconRotateCcw size={13} className="shrink-0 text-[var(--ov-muted)]" />
          <span>{t('image_viewer.rotate_ccw')}</span>
        </span>
        <kbd className="ov-kbd">Shift+R</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="image-ctx-rotate-cw"
        onClick={() => run(onRotateCw)}
        className="ov-menu-item justify-between gap-3"
      >
        <span className="flex items-center gap-2">
          <IconRotateCw size={13} className="shrink-0 text-[var(--ov-muted)]" />
          <span>{t('image_viewer.rotate_cw')}</span>
        </span>
        <kbd className="ov-kbd">R</kbd>
      </button>

      <div className="my-1 border-t border-[var(--ov-border-subtle)]" />

      <FileContextMenuActions
        resourceUri={resourceUri}
        onReload={onReload}
        onRevealInFolder={onRevealInFolder}
        onOpenWithDefaultApp={onOpenWithDefaultApp}
        onCopyPath={onCopyPath}
        onCloseTab={onCloseTab}
        onAfterAction={onClose}
        testIds={{
          reload: 'image-ctx-reload',
          reveal: 'image-ctx-reveal-folder',
          openDefault: 'image-ctx-open-default-app',
          copyPath: 'image-ctx-copy-path',
          closeTab: 'image-ctx-close-tab',
        }}
      />
    </div>
  );
}
