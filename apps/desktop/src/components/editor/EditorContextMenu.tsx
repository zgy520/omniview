import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { redo, selectAll, undo } from '@codemirror/commands';
import { gotoLine, openSearchPanel } from '@codemirror/search';
import type { EditorView } from '@codemirror/view';
import { ContextMenu } from '../ContextMenu';

export interface EditorContextMenuProps {
  menu: { x: number; y: number; hasSelection: boolean };
  menuRef: RefObject<HTMLDivElement | null>;
  cmRef: RefObject<EditorView | null>;
  tableCellRef: RefObject<HTMLInputElement | null>;
  historyDepth: { undo: number; redo: number };
  configKind: string | null;
  uri: string | null;
  cursorLine: number;
  hasExitToReadOnly: boolean;
  savedAnyRef: RefObject<boolean>;
  onClose: () => void;
  onClipboard: (action: 'cut' | 'copy' | 'paste') => Promise<void>;
  onToggleWrap: () => void;
  onFormatJson: (minify: boolean) => Promise<void>;
  onExcerptToCanvas: () => Promise<void>;
  onSave: () => Promise<unknown>;
  onExitToReadOnly?: (saved: boolean, line?: number) => void;
}

export function EditorContextMenu({
  menu,
  menuRef,
  cmRef,
  tableCellRef,
  historyDepth,
  configKind,
  uri,
  cursorLine,
  hasExitToReadOnly,
  savedAnyRef,
  onClose,
  onClipboard,
  onToggleWrap,
  onFormatJson,
  onExcerptToCanvas,
  onSave,
  onExitToReadOnly,
}: EditorContextMenuProps) {
  const { t } = useTranslation('common');
  return (
    <ContextMenu
      menuRef={menuRef}
      x={menu.x}
      y={menu.y}
      testId="editor-context-menu"
      onClose={onClose}
    >
      <button
        type="button"
        role="menuitem"
        data-testid="editor-ctx-undo"
        disabled={historyDepth.undo === 0}
        onClick={() => {
          onClose();
          if (cmRef.current) undo(cmRef.current);
        }}
        className="ov-menu-item justify-between gap-3"
      >
        <span>{t('editor.undo')}</span>
        <kbd className="ov-kbd shrink-0">Ctrl+Z</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="editor-ctx-redo"
        disabled={historyDepth.redo === 0}
        onClick={() => {
          onClose();
          if (cmRef.current) redo(cmRef.current);
        }}
        className="ov-menu-item justify-between gap-3"
      >
        <span>{t('editor.redo')}</span>
        <kbd className="ov-kbd shrink-0">Ctrl+Y</kbd>
      </button>
      <div className="ov-menu-separator" />
      <button
        type="button"
        role="menuitem"
        data-testid="editor-ctx-cut"
        disabled={!menu.hasSelection}
        onClick={() => void onClipboard('cut')}
        className="ov-menu-item justify-between gap-3"
      >
        <span>{t('editor.ctx_cut')}</span>
        <kbd className="ov-kbd shrink-0">Ctrl+X</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="editor-ctx-copy"
        disabled={!menu.hasSelection}
        onClick={() => void onClipboard('copy')}
        className="ov-menu-item justify-between gap-3"
      >
        <span>{t('editor.ctx_copy')}</span>
        <kbd className="ov-kbd shrink-0">Ctrl+C</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="editor-ctx-paste"
        onClick={() => void onClipboard('paste')}
        className="ov-menu-item justify-between gap-3"
      >
        <span>{t('editor.ctx_paste')}</span>
        <kbd className="ov-kbd shrink-0">Ctrl+V</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="editor-ctx-select-all"
        onClick={() => {
          onClose();
          if (tableCellRef.current) {
            tableCellRef.current.select();
          } else if (cmRef.current) {
            selectAll(cmRef.current);
            cmRef.current.focus();
          }
        }}
        className="ov-menu-item justify-between gap-3"
      >
        <span>{t('editor.ctx_select_all')}</span>
        <kbd className="ov-kbd shrink-0">Ctrl+A</kbd>
      </button>
      <div className="ov-menu-separator" />
      <button
        type="button"
        role="menuitem"
        data-testid="editor-ctx-find"
        onClick={() => {
          onClose();
          if (cmRef.current) openSearchPanel(cmRef.current);
        }}
        className="ov-menu-item justify-between gap-3"
      >
        <span>{t('editor.find_replace')}</span>
        <kbd className="ov-kbd shrink-0">Ctrl+F</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="editor-ctx-goto"
        onClick={() => {
          onClose();
          if (cmRef.current) gotoLine(cmRef.current);
        }}
        className="ov-menu-item justify-between gap-3"
      >
        <span>{t('editor.goto_line')}</span>
        <kbd className="ov-kbd shrink-0">Ctrl+G</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="editor-ctx-wrap"
        onClick={() => {
          onClose();
          onToggleWrap();
        }}
        className="ov-menu-item justify-between gap-3"
      >
        <span>{t('editor.word_wrap')}</span>
        <kbd className="ov-kbd shrink-0">Alt+Z</kbd>
      </button>
      {configKind === 'json' && (
        <button
          type="button"
          role="menuitem"
          data-testid="editor-ctx-format-json"
          onClick={() => {
            onClose();
            void onFormatJson(false);
          }}
          className="ov-menu-item"
        >
          {t('editor.json_format')}
        </button>
      )}
      {uri && menu.hasSelection && (
        <button
          type="button"
          role="menuitem"
          data-testid="editor-ctx-excerpt"
          onClick={() => {
            onClose();
            void onExcerptToCanvas();
          }}
          className="ov-menu-item"
        >
          {t('editor.excerpt_to_canvas')}
        </button>
      )}
      <div className="ov-menu-separator" />
      <button
        type="button"
        role="menuitem"
        data-testid="editor-ctx-save"
        onClick={() => {
          onClose();
          void onSave();
        }}
        className="ov-menu-item justify-between gap-3"
      >
        <span>{t('editor.save')}</span>
        <kbd className="ov-kbd shrink-0">Ctrl+S</kbd>
      </button>
      {hasExitToReadOnly && onExitToReadOnly && (
        <button
          type="button"
          role="menuitem"
          data-testid="editor-ctx-exit"
          onClick={() => {
            onClose();
            onExitToReadOnly(savedAnyRef.current, cursorLine);
          }}
          className="ov-menu-item justify-between gap-3"
        >
          <span>{t('editor.back_to_read')}</span>
          <kbd className="ov-kbd shrink-0">Ctrl+E</kbd>
        </button>
      )}
    </ContextMenu>
  );
}
