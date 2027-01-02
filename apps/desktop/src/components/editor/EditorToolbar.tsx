import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { redo, undo } from '@codemirror/commands';
import { openSearchPanel } from '@codemirror/search';
import type { EditorView } from '@codemirror/view';
import type { EditorEncoding } from '../../generated/core';
import {
  IconBraces,
  IconCheck,
  IconEye,
  IconPrint,
  IconQuote,
  IconRedo,
  IconSave,
  IconSaveAs,
  IconSearch,
  IconSidebar,
  IconSplitPreview,
  IconUndo,
  IconWrap,
} from '../Icons';
import { ViewerMoreMenu } from '../ViewerMoreMenu';
import { EditorFormatBar } from './EditorFormatBar';
import type { EditorLanguageId } from './languageLoader';
import {
  clearMarkdownFormatting,
  detectActiveMarkdownFormat,
  findMarkdownLinkAtSelection,
  indentEditorLines,
  insertMarkdownLinkWithValues,
  insertMarkdownTableWithPos,
  outdentEditorLines,
  removeMarkdownLinkAt,
  setMarkdownBlockStyle,
  tableCellState,
  toggleMarkdownList,
  toggleMarkdownWrap,
  type ActiveMarkdownFormat,
  type EditTarget,
} from './markdownHelpers';
import {
  convertCase,
  convertIndentation,
  deduplicateLines,
  insertFormattedTimestamp,
  joinLines,
  removeEmptyLines,
  sortLines,
  trimTrailingWhitespace,
} from './textTransforms';

export interface EditorToolbarProps {
  saving: boolean;
  dirty: boolean;
  historyDepth: { undo: number; redo: number };
  wordWrap: boolean;
  supportsFormatBar: boolean;
  activeFormat: ActiveMarkdownFormat;
  inTableCell: boolean;
  linkOpenSeq: number;
  configKind: string | null;
  language: EditorLanguageId;
  locale: string;
  mdOutlineOpen: boolean;
  mdPreviewOpen: boolean;
  excerptNotice: boolean;
  moreMenuWrapRef: RefObject<HTMLDivElement | null>;
  moreMenuOpen: boolean;
  autoSave: boolean;
  uri: string | null;
  missing: boolean;
  liveFormat: boolean;
  showWhitespace: boolean;
  transformsOpen: boolean;
  reopenEncodingOpen: boolean;
  encoding: EditorEncoding;
  encodings: readonly { value: EditorEncoding; label: string }[];
  cursorLine: number;
  hasReloadedSession: boolean;
  hasExitToReadOnly: boolean;
  cmRef: MutableRefObject<EditorView | null>;
  tableCellRef: MutableRefObject<HTMLInputElement | null>;
  tabSizeRef: MutableRefObject<2 | 4>;
  savedAnyRef: MutableRefObject<boolean>;
  pendingTableFocusPosRef: MutableRefObject<number | null>;
  setWordWrap: Dispatch<SetStateAction<boolean>>;
  setActiveFormat: Dispatch<SetStateAction<ActiveMarkdownFormat>>;
  setMdPreviewOpen: Dispatch<SetStateAction<boolean>>;
  setMoreMenuOpen: Dispatch<SetStateAction<boolean>>;
  setLiveFormat: Dispatch<SetStateAction<boolean>>;
  setShowWhitespace: Dispatch<SetStateAction<boolean>>;
  setTransformsOpen: Dispatch<SetStateAction<boolean>>;
  setReopenEncodingOpen: Dispatch<SetStateAction<boolean>>;
  setAutoSave: Dispatch<SetStateAction<boolean>>;
  toggleMdOutline: () => void;
  runFormat: (fn: (view: EditorView) => boolean) => void;
  runInlineFormat: (fn: (target: EditTarget) => boolean) => void;
  runTransform: (fn: (view: EditorView) => boolean) => void;
  onSave: () => Promise<unknown>;
  onSaveAs: () => Promise<unknown>;
  onPrint: () => void;
  onFormatJson: (minify: boolean) => Promise<void>;
  onViewDiff: () => Promise<void>;
  onExcerptToCanvas: () => Promise<void>;
  onReopen: (enc: EditorEncoding | null) => Promise<void>;
  onExitToReadOnly?: (saved: boolean, line?: number) => void;
}

export function EditorToolbar({
  saving,
  dirty,
  historyDepth,
  wordWrap,
  supportsFormatBar,
  activeFormat,
  inTableCell,
  linkOpenSeq,
  configKind,
  language,
  locale,
  mdOutlineOpen,
  mdPreviewOpen,
  excerptNotice,
  moreMenuWrapRef,
  moreMenuOpen,
  autoSave,
  uri,
  missing,
  liveFormat,
  showWhitespace,
  transformsOpen,
  reopenEncodingOpen,
  encoding,
  encodings,
  cursorLine,
  hasReloadedSession,
  hasExitToReadOnly,
  cmRef,
  tableCellRef,
  tabSizeRef,
  savedAnyRef,
  pendingTableFocusPosRef,
  setWordWrap,
  setActiveFormat,
  setMdPreviewOpen,
  setMoreMenuOpen,
  setLiveFormat,
  setShowWhitespace,
  setTransformsOpen,
  setReopenEncodingOpen,
  setAutoSave,
  toggleMdOutline,
  runFormat,
  runInlineFormat,
  runTransform,
  onSave,
  onSaveAs,
  onPrint,
  onFormatJson,
  onViewDiff,
  onExcerptToCanvas,
  onReopen,
  onExitToReadOnly,
}: EditorToolbarProps) {
  const { t } = useTranslation('common');
  return (
    <div
      role="toolbar"
      aria-label={t('shortcuts.group_editor')}
      className="ov-docbar flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 px-2 py-1 text-xs"
    >
      {/* A mouse click here must not take the keyboard focus away from the text. */}
      <div
        className="flex min-w-0 flex-wrap items-center gap-0.5"
        onMouseDown={(e) => e.preventDefault()}
      >
        <button
          type="button"
          data-testid="editor-save-btn"
          aria-label={`${t('editor.save')} (Ctrl+S)`}
          disabled={saving}
          onClick={() => void onSave()}
          className={`ov-btn-ghost ov-md-tool ov-md-tool-start shrink-0 ${dirty ? 'ov-btn-ghost-active' : ''}`}
        >
          <IconSave size={14} />
        </button>
        <button
          type="button"
          data-testid="editor-undo-btn"
          aria-label={`${t('editor.undo')} (Ctrl+Z)`}
          disabled={historyDepth.undo === 0}
          onClick={() => {
            if (cmRef.current) undo(cmRef.current);
          }}
          className="ov-btn-ghost ov-md-tool ov-md-tool-start shrink-0 disabled:opacity-40"
        >
          <IconUndo size={14} />
        </button>
        <button
          type="button"
          data-testid="editor-redo-btn"
          aria-label={`${t('editor.redo')} (Ctrl+Y)`}
          disabled={historyDepth.redo === 0}
          onClick={() => {
            if (cmRef.current) redo(cmRef.current);
          }}
          className="ov-btn-ghost ov-md-tool ov-md-tool-start shrink-0 disabled:opacity-40"
        >
          <IconRedo size={14} />
        </button>
        <button
          type="button"
          data-testid="editor-find-btn"
          aria-label={`${t('editor.find_replace')} (Ctrl+F)`}
          onClick={() => {
            if (cmRef.current) openSearchPanel(cmRef.current);
          }}
          className="ov-btn-ghost ov-md-tool ov-md-tool-start shrink-0"
        >
          <IconSearch size={14} />
        </button>
        <button
          type="button"
          data-testid="editor-wrap-toggle-btn"
          aria-label={`${t('editor.word_wrap')} (Alt+Z)`}
          aria-pressed={wordWrap}
          onClick={() => setWordWrap((prev) => !prev)}
          className={`ov-btn-ghost ov-md-tool ov-md-tool-start shrink-0 ${wordWrap ? 'ov-btn-ghost-active' : ''}`}
        >
          <IconWrap size={14} />
        </button>
        {supportsFormatBar && (
          <>
            <span className="ov-divider" aria-hidden="true" />
            <EditorFormatBar
              activeFormat={activeFormat}
              inTableCell={inTableCell}
              linkOpenRequest={linkOpenSeq}
              getSelectedText={() => {
                const cell = tableCellRef.current;
                if (cell) return cell.value.slice(cell.selectionStart ?? 0, cell.selectionEnd ?? 0);
                const view = cmRef.current;
                if (!view) return '';
                const sel = view.state.selection.main;
                return sel.empty ? '' : view.state.doc.sliceString(sel.from, sel.to);
              }}
              getActiveLink={() => {
                const cell = tableCellRef.current;
                const state = cell ? tableCellState(cell) : cmRef.current?.state;
                return state ? findMarkdownLinkAtSelection(state) : null;
              }}
              onBlockStyle={(style) => runFormat((v) => setMarkdownBlockStyle(v, style))}
              onList={(kind) => runFormat((v) => toggleMarkdownList(v, kind))}
              onIndent={() => runFormat((v) => indentEditorLines(v))}
              onOutdent={() => runFormat((v) => outdentEditorLines(v))}
              onBold={() => runInlineFormat((v) => toggleMarkdownWrap(v, '**'))}
              onItalic={() => runInlineFormat((v) => toggleMarkdownWrap(v, '*'))}
              onStrike={() => runInlineFormat((v) => toggleMarkdownWrap(v, '~~'))}
              onInsertLink={(linkText, linkUrl, existingRange) =>
                runInlineFormat((v) => insertMarkdownLinkWithValues(v, linkText, linkUrl, existingRange))
              }
              onRemoveLink={(range) => runInlineFormat((v) => removeMarkdownLinkAt(v, range))}
              onInsertTable={(cols, rows) => {
                const view = cmRef.current;
                if (!view) return;
                // Predict table start before dispatch so EditableTableWidget.toDOM focuses the exact table synchronously.
                const main = view.state.selection.main;
                const beforeChar = main.from > 0 ? view.state.doc.sliceString(main.from - 1, main.from) : '';
                const beforeTwo = main.from > 1 ? view.state.doc.sliceString(main.from - 2, main.from) : '';
                const leadPadLen =
                  main.from === 0 ? 0 : beforeTwo === '\n\n' ? 0 : beforeChar === '\n' ? 1 : 2;
                pendingTableFocusPosRef.current = main.from + leadPadLen;
                const { tableFrom } = insertMarkdownTableWithPos(view, cols, rows);
                setActiveFormat(detectActiveMarkdownFormat(view.state));
                // Fallback if the table DOM node was updated in-place rather than freshly mounted.
                queueMicrotask(() => {
                  if (pendingTableFocusPosRef.current === tableFrom) {
                    pendingTableFocusPosRef.current = null;
                    for (const wrap of view.contentDOM.querySelectorAll<HTMLElement>(
                      '[data-testid="editor-live-table"]',
                    )) {
                      if (view.posAtDOM(wrap) === tableFrom) {
                        wrap
                          .querySelector<HTMLInputElement>('[data-testid="editor-live-table-head-0"]')
                          ?.focus();
                      }
                    }
                  }
                });
              }}
              onClearFormatting={() => runInlineFormat((v) => clearMarkdownFormatting(v))}
            />
          </>
        )}
        {configKind === 'json' && (
          <>
            <span className="ov-divider" aria-hidden="true" />
            <button
              type="button"
              data-testid="editor-json-format-btn"
              aria-label={t('editor.json_format')}
              onClick={() => void onFormatJson(false)}
              className="ov-btn-ghost ov-md-tool shrink-0"
            >
              <IconBraces size={14} />
            </button>
          </>
        )}
        {language === 'markdown' && (
          <>
            <span className="ov-divider" aria-hidden="true" />
            <button
              type="button"
              data-testid="editor-md-outline-toggle"
              aria-label={t('editor.md_outline')}
              title={t('editor.md_outline')}
              aria-pressed={mdOutlineOpen}
              onClick={toggleMdOutline}
              className={`ov-btn-ghost ov-md-tool shrink-0 ${mdOutlineOpen ? 'ov-btn-ghost-active' : ''}`}
            >
              <IconSidebar size={14} />
            </button>
            <button
              type="button"
              data-testid="editor-md-preview-toggle"
              aria-label={t('editor.md_preview')}
              aria-pressed={mdPreviewOpen}
              onClick={() => setMdPreviewOpen((prev) => !prev)}
              className={`ov-btn-ghost ov-md-tool shrink-0 ${mdPreviewOpen ? 'ov-btn-ghost-active' : ''}`}
            >
              <IconSplitPreview size={14} />
            </button>
          </>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        {excerptNotice && (
          <span role="status" className="px-1.5 text-[11px] text-[var(--ov-muted)]">
            {t('editor.excerpt_sent')}
          </span>
        )}
        <ViewerMoreMenu
          wrapRef={moreMenuWrapRef}
          open={moreMenuOpen}
          indicator={autoSave}
          label={t('editor.more_actions')}
          onToggle={() => setMoreMenuOpen((prev) => !prev)}
          buttonTestId="editor-more-menu-btn"
          menuTestId="editor-more-menu"
          menuClassName="w-60"
        >
          <button
            type="button"
            role="menuitem"
            data-testid="editor-save-as-btn"
            disabled={saving}
            onClick={() => {
              setMoreMenuOpen(false);
              void onSaveAs();
            }}
            className="ov-menu-item justify-between gap-2"
          >
            <span className="flex min-w-0 items-center gap-2">
              <IconSaveAs size={14} className="shrink-0 text-[var(--ov-muted)]" />
              <span className="truncate">{t('editor.save_as')}</span>
            </span>
            <kbd className="ov-kbd shrink-0">Ctrl+Shift+S</kbd>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="editor-print-btn"
            onClick={() => {
              setMoreMenuOpen(false);
              onPrint();
            }}
            className="ov-menu-item justify-between gap-2"
          >
            <span className="flex min-w-0 items-center gap-2">
              <IconPrint size={14} className="shrink-0 text-[var(--ov-muted)]" />
              <span className="truncate">{t('editor.print')}</span>
            </span>
            <kbd className="ov-kbd shrink-0">Ctrl+P</kbd>
          </button>
          {configKind === 'json' && (
            <button
              type="button"
              role="menuitem"
              data-testid="editor-json-minify-btn"
              onClick={() => {
                setMoreMenuOpen(false);
                void onFormatJson(true);
              }}
              className="ov-menu-item gap-2"
            >
              <IconBraces size={14} className="shrink-0 text-[var(--ov-muted)]" />
              <span className="truncate">{t('editor.json_minify')}</span>
            </button>
          )}
          {uri && (
            <button
              type="button"
              role="menuitem"
              data-testid="editor-view-diff-btn"
              onClick={() => {
                setMoreMenuOpen(false);
                void onViewDiff();
              }}
              className="ov-menu-item gap-2"
            >
              <IconSearch size={14} className="shrink-0 text-[var(--ov-muted)]" />
              <span className="truncate">{t('editor.view_diff')}</span>
            </button>
          )}
          {uri && (
            <button
              type="button"
              role="menuitem"
              data-testid="editor-excerpt-to-canvas-btn"
              onClick={() => {
                setMoreMenuOpen(false);
                void onExcerptToCanvas();
              }}
              className="ov-menu-item gap-2"
            >
              <IconQuote size={14} className="shrink-0 text-[var(--ov-muted)]" />
              <span className="truncate">{t('editor.excerpt_to_canvas')}</span>
            </button>
          )}
          <div className="ov-menu-separator" />
          {supportsFormatBar && (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={liveFormat}
              data-testid="editor-live-format-toggle"
              onClick={() => {
                setLiveFormat((prev) => !prev);
                setMoreMenuOpen(false);
              }}
              className={`ov-menu-item justify-between gap-2 ${liveFormat ? 'ov-menu-item-active' : ''}`}
            >
              <span className="truncate">{t('editor.live_format_view')}</span>
              {liveFormat && <IconCheck size={12} className="shrink-0" />}
            </button>
          )}
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={showWhitespace}
            data-testid="editor-whitespace-toggle"
            onClick={() => {
              setShowWhitespace((prev) => !prev);
              setMoreMenuOpen(false);
            }}
            className={`ov-menu-item justify-between gap-2 ${showWhitespace ? 'ov-menu-item-active' : ''}`}
          >
            <span className="truncate">{t('editor.show_whitespace')}</span>
            {showWhitespace && <IconCheck size={12} className="shrink-0" />}
          </button>
          <button
            type="button"
            role="menuitem"
            aria-expanded={transformsOpen}
            data-testid="editor-transforms-toggle"
            onClick={() => setTransformsOpen((prev) => !prev)}
            className="ov-menu-item justify-between gap-2"
          >
            <span className="truncate">{t('editor.transforms_group')}</span>
            <span className="shrink-0 text-[10px] text-[var(--ov-muted)]" aria-hidden="true">
              {transformsOpen ? '▾' : '▸'}
            </span>
          </button>
          {transformsOpen && (
            <div
              data-testid="editor-transforms-list"
              className="max-h-48 overflow-auto border-y border-[var(--ov-border-subtle)] bg-[var(--ov-bg)]/40 py-0.5 ps-2"
            >
              {(
                [
                  ['sort-asc', t('editor.transform_sort_asc'), (v: EditorView) => sortLines(v, 'asc', locale)],
                  ['sort-desc', t('editor.transform_sort_desc'), (v: EditorView) => sortLines(v, 'desc', locale)],
                  ['sort-numeric', t('editor.transform_sort_numeric'), (v: EditorView) => sortLines(v, 'numeric', locale)],
                  ['dedupe', t('editor.transform_dedupe'), (v: EditorView) => deduplicateLines(v)],
                  ['remove-empty', t('editor.transform_remove_empty'), (v: EditorView) => removeEmptyLines(v)],
                  ['trim-ws', t('editor.transform_trim_ws'), (v: EditorView) => trimTrailingWhitespace(v)],
                  ['join-lines', t('editor.transform_join_lines'), (v: EditorView) => joinLines(v)],
                  ['upper', t('editor.transform_upper'), (v: EditorView) => convertCase(v, 'upper', locale)],
                  ['lower', t('editor.transform_lower'), (v: EditorView) => convertCase(v, 'lower', locale)],
                  ['title', t('editor.transform_title'), (v: EditorView) => convertCase(v, 'title', locale)],
                  ['indent-spaces', t('editor.transform_indent_spaces'), (v: EditorView) => convertIndentation(v, 'spaces', tabSizeRef.current)],
                  ['indent-tabs', t('editor.transform_indent_tabs'), (v: EditorView) => convertIndentation(v, 'tabs', tabSizeRef.current)],
                  ['insert-timestamp', t('editor.insert_timestamp'), (v: EditorView) => insertFormattedTimestamp(v, locale)],
                ] as const
              ).map(([id, label, action]) => (
                <button
                  key={id}
                  type="button"
                  role="menuitem"
                  data-testid={`editor-transform-${id}`}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setTransformsOpen(false);
                    runTransform(action);
                  }}
                  className="ov-menu-item gap-2 text-[11px]"
                >
                  <span className="truncate">{label}</span>
                </button>
              ))}
            </div>
          )}
          {uri && !missing && hasReloadedSession && (
            <>
              <button
                type="button"
                role="menuitem"
                aria-expanded={reopenEncodingOpen}
                data-testid="editor-reopen-encoding-toggle"
                onClick={() => setReopenEncodingOpen((prev) => !prev)}
                className="ov-menu-item justify-between gap-2"
              >
                <span className="truncate">{t('editor.reopen_with_encoding')}</span>
                <span className="shrink-0 text-[10px] text-[var(--ov-muted)]" aria-hidden="true">
                  {reopenEncodingOpen ? '▾' : '▸'}
                </span>
              </button>
              {reopenEncodingOpen && (
                <div
                  data-testid="editor-reopen-encoding-list"
                  className="border-y border-[var(--ov-border-subtle)] bg-[var(--ov-bg)]/40 py-0.5 ps-2"
                >
                  {encodings.map((enc) => (
                    <button
                      key={enc.value}
                      type="button"
                      role="menuitem"
                      data-testid={`editor-reopen-enc-${enc.value}`}
                      disabled={saving}
                      onClick={() => void onReopen(enc.value)}
                      className={`ov-menu-item justify-between gap-2 text-[11px] ${
                        encoding === enc.value ? 'ov-menu-item-active' : ''
                      }`}
                    >
                      <span className="truncate">{enc.label}</span>
                      {encoding === enc.value && <IconCheck size={12} className="shrink-0" />}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
          <div className="ov-menu-separator" />
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={autoSave}
            data-testid="editor-autosave-toggle"
            title={t('editor.auto_save_hint')}
            onClick={() => {
              setAutoSave((prev) => !prev);
              setMoreMenuOpen(false);
            }}
            className={`ov-menu-item justify-between gap-2 ${autoSave ? 'ov-menu-item-active' : ''}`}
          >
            <span className="truncate">{t('editor.auto_save')}</span>
            {autoSave && <IconCheck size={12} className="shrink-0" />}
          </button>
        </ViewerMoreMenu>

        {hasExitToReadOnly && onExitToReadOnly && (
          <>
            <span className="ov-divider" aria-hidden="true" />
            <button
              type="button"
              data-testid="editor-back-readonly-btn"
              aria-label={t('editor.back_to_read')}
              title={`${t('editor.back_to_read')} (Ctrl+E)`}
              onClick={() => {
                const line = cmRef.current
                  ? cmRef.current.state.doc.lineAt(cmRef.current.state.selection.main.head).number
                  : cursorLine;
                onExitToReadOnly(savedAnyRef.current, line);
              }}
              className="ov-btn-ghost h-6 shrink-0 gap-1 px-2"
            >
              <IconEye size={15} />
              <span className="hidden sm:inline">{t('editor.back_to_read')}</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}
