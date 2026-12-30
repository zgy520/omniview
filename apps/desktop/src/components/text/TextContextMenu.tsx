import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { TextLineSlice } from '../../types/engine';
import { ContextMenu, MenuGroup } from '../ContextMenu';
import { FileContextMenuActions, type ViewerFileContextActions } from '../FileContextMenuActions';
import type { TextLineContextMenuPayload } from './TextLineViewport';

export interface TextContextMenuProps {
  menu: TextLineContextMenuPayload | null;
  menuRef: RefObject<HTMLDivElement | null>;
  log: boolean;
  wrap: boolean;
  showNumbers: boolean;
  onToggleNumbers?: () => void;
  onToggleWrap: () => void;
  onFind: (text: string) => void;
  onBookmark?: (line: TextLineSlice) => void;
  onSelectAll?: () => void;
  /** Copies a selection that may reach off screen. Returns false if there is none. */
  onCopySelection?: () => boolean;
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
  log, wrap, showNumbers, onToggleNumbers, onToggleWrap, onFind, onBookmark, onSelectAll, onCopySelection,
  onHighlightSelection,
  onQuickFilter,
  onInspectLine,
  onExcerptToCanvas,
  fileActions,
  onClose,
}: TextContextMenuProps) {
  const { t } = useTranslation('common');
  if (!menu) return null;
  const { line, selectedText } = menu;
  const token = selectedText.trim();
  const item = (id: string, label: string, action: () => void) => (
    <button type="button" role="menuitem" data-testid={id} className="ov-menu-item"
      onClick={() => { onClose(); action(); }}>{label}</button>
  );
  const copy = (value: string) => void navigator.clipboard?.writeText(value).catch(() => {});
  return (
    <ContextMenu menuRef={menuRef} x={menu.x} y={menu.y} testId="log-context-menu" onClose={onClose}>
      {selectedText && item('ctx-copy-selection', t('text_viewer.md_ctx_copy'), () => { if (!onCopySelection?.()) copy(selectedText); })}
      {!line.truncated && !line.clipped_start && (!selectedText || log) &&
        item('ctx-copy-line', t('menu.copy_line'), () => copy(line.text))}
      {onSelectAll && item('ctx-select-all', t('text_viewer.md_ctx_select_all'), onSelectAll)}
      <div className="ov-menu-separator" />
      {item('ctx-find', t(token ? 'text_viewer.md_ctx_find_selection' : 'menu.find'), () => onFind(token))}
      {log && token && <>
        {item('ctx-highlight-selection', t('text_viewer.ctx_highlight'), () => onHighlightSelection(token))}
        <MenuGroup id="ctx-filter" label={t('explorer.filter')}>
          {item('ctx-filter-include', t('text_viewer.ctx_filter_include'), () => onQuickFilter('include', token))}
          {item('ctx-filter-exclude', t('text_viewer.ctx_filter_exclude'), () => onQuickFilter('exclude', token))}
        </MenuGroup>
      </>}
      {log && item('ctx-inspect-line', t('text_viewer.ctx_inspect_line'), () => onInspectLine(line))}
      {onExcerptToCanvas && item('ctx-excerpt-canvas', t('notes.excerpt_to_canvas'), () => onExcerptToCanvas(selectedText || line.text, line))}
      {onBookmark && item('ctx-bookmark', t('text_viewer.bookmark_toggle_line'), () => onBookmark(line))}
      {!selectedText && <>
        <div className="ov-menu-separator" />
        {item('ctx-wrap', t(wrap ? 'text_viewer.wrap_off' : 'text_viewer.wrap_on'), onToggleWrap)}
        {onToggleNumbers && item('ctx-lines', t(showNumbers ? 'menu.hide_numbers' : 'menu.show_numbers'), onToggleNumbers)}
        {fileActions && <FileContextMenuActions {...fileActions} onAfterAction={onClose}
          testIds={{ reload: 'text-ctx-reload', reveal: 'text-ctx-reveal-folder',
            openDefault: 'text-ctx-open-default-app', copyPath: 'text-ctx-copy-path' }} />}
      </>}
    </ContextMenu>
  );
}
