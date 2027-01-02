import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { TFunction } from 'i18next';
import { copyLineDown, deleteLine, moveLineDown, moveLineUp } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { getEditorPrefs } from '../../services/phase2Prefs';
import { contributeViewerCommands } from '../../utils/commandRegistry';
import { registerDocumentKeyHandler } from '../../utils/shortcut';
import { openReplacePanel } from './editorSearchPanel';
import {
  detectActiveMarkdownFormat,
  insertMarkdownTableWithPos,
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
import type { EditorLanguageId } from './languageLoader';

const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 28;

export interface UseEditorCommandsOptions {
  docId?: number;
  draftId: string;
  language: EditorLanguageId;
  locale: string;
  configKind: string | null;
  supportsFormatBar: boolean;
  uri: string | null;
  cursorLine: number;
  cmRef: MutableRefObject<EditorView | null>;
  tableCellRef: MutableRefObject<HTMLInputElement | null>;
  tabSizeRef: MutableRefObject<2 | 4>;
  savedAnyRef: MutableRefObject<boolean>;
  pendingTableFocusPosRef: MutableRefObject<number | null>;
  t: TFunction;
  setWordWrap: Dispatch<SetStateAction<boolean>>;
  setFontSize: Dispatch<SetStateAction<number>>;
  setShowWhitespace: Dispatch<SetStateAction<boolean>>;
  setLiveFormat: Dispatch<SetStateAction<boolean>>;
  setMdPreviewOpen: Dispatch<SetStateAction<boolean>>;
  setLinkOpenSeq: Dispatch<SetStateAction<number>>;
  setActiveFormat: Dispatch<SetStateAction<ActiveMarkdownFormat>>;
  toggleMdOutline: () => void;
  handleSave: (forceOverwrite?: boolean, automatic?: boolean) => Promise<boolean>;
  handleSaveAs: (presetUri?: string, forceOverwrite?: boolean) => Promise<boolean>;
  handlePrint: () => void;
  handleViewDiff: () => Promise<void>;
  handleExcerptToCanvas: () => Promise<void>;
  handleFormatJson: (minify: boolean) => Promise<void>;
  runTransform: (fn: (view: EditorView) => boolean) => void;
  runInlineFormat: (fn: (target: EditTarget) => boolean) => void;
  onExitToReadOnly?: (saved: boolean, line?: number) => void;
}

/** Registers document-level keyboard shortcuts and command palette entries for the lightweight editor. */
export function useEditorCommands({
  docId,
  draftId,
  language,
  locale,
  configKind,
  supportsFormatBar,
  uri,
  cursorLine,
  cmRef,
  tableCellRef,
  tabSizeRef,
  savedAnyRef,
  pendingTableFocusPosRef,
  t,
  setWordWrap,
  setFontSize,
  setShowWhitespace,
  setLiveFormat,
  setMdPreviewOpen,
  setLinkOpenSeq,
  setActiveFormat,
  toggleMdOutline,
  handleSave,
  handleSaveAs,
  handlePrint,
  handleViewDiff,
  handleExcerptToCanvas,
  handleFormatJson,
  runTransform,
  runInlineFormat,
  onExitToReadOnly,
}: UseEditorCommandsOptions): void {
  useEffect(() => {
    if (docId === undefined) return;
    const unregKey = registerDocumentKeyHandler(docId, (e, ctx) => {
      if (e.defaultPrevented || e.isComposing) return false;
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        setWordWrap((prev) => !prev);
        return true;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === 's') {
          e.preventDefault();
          if (e.shiftKey) void handleSaveAs();
          else void handleSave(false);
          return true;
        }
        if (key === 'p' && !e.shiftKey) {
          e.preventDefault();
          handlePrint();
          return true;
        }
        if (key === 'e' && !e.shiftKey && !ctx.isEditable && onExitToReadOnly) {
          e.preventDefault();
          const line = cmRef.current
            ? cmRef.current.state.doc.lineAt(cmRef.current.state.selection.main.head).number
            : cursorLine;
          onExitToReadOnly(savedAnyRef.current, line);
          return true;
        }
        if (key === '=' || key === '+') {
          e.preventDefault();
          setFontSize((s) => Math.min(MAX_FONT_SIZE, s + 1));
          return true;
        }
        if (key === '-') {
          e.preventDefault();
          setFontSize((s) => Math.max(MIN_FONT_SIZE, s - 1));
          return true;
        }
        if (key === '0') {
          e.preventDefault();
          setFontSize(getEditorPrefs().fontSize);
          return true;
        }
      }
      return false;
    });
    const unregCmd = contributeViewerCommands(docId, () => [
      {
        id: 'editor.save',
        label: t('editor.save'),
        shortcut: 'Ctrl+S',
        group: t('shortcuts.group_editor'),
        run: () => void handleSave(false),
      },
      {
        id: 'editor.save_as',
        label: t('editor.save_as'),
        shortcut: 'Ctrl+Shift+S',
        group: t('shortcuts.group_editor'),
        run: () => void handleSaveAs(),
      },
      {
        id: 'editor.print',
        label: t('editor.print'),
        shortcut: 'Ctrl+P',
        group: t('shortcuts.group_editor'),
        run: () => handlePrint(),
      },
      {
        id: 'editor.insert_timestamp',
        label: t('editor.insert_timestamp'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => insertFormattedTimestamp(v, locale)),
      },
      {
        id: 'editor.word_wrap',
        label: t('editor.word_wrap'),
        shortcut: 'Alt+Z',
        group: t('shortcuts.group_editor'),
        run: () => setWordWrap((prev) => !prev),
      },
      {
        id: 'editor.find_replace',
        label: t('editor.find_replace'),
        shortcut: 'Ctrl+H',
        group: t('shortcuts.group_editor'),
        run: () => {
          if (cmRef.current) openReplacePanel(cmRef.current);
        },
      },
      {
        id: 'editor.show_whitespace',
        label: t('editor.show_whitespace'),
        group: t('shortcuts.group_editor'),
        run: () => setShowWhitespace((prev) => !prev),
      },
      {
        id: 'editor.line_move_up',
        label: t('editor.line_move_up'),
        shortcut: 'Alt+↑',
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => moveLineUp(v)),
      },
      {
        id: 'editor.line_move_down',
        label: t('editor.line_move_down'),
        shortcut: 'Alt+↓',
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => moveLineDown(v)),
      },
      {
        id: 'editor.line_duplicate',
        label: t('editor.line_duplicate'),
        shortcut: 'Shift+Alt+↓',
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => copyLineDown(v)),
      },
      {
        id: 'editor.line_delete',
        label: t('editor.line_delete'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => deleteLine(v)),
      },
      {
        id: 'editor.transform_join_lines',
        label: t('editor.transform_join_lines'),
        shortcut: 'Ctrl+J',
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => joinLines(v)),
      },
      {
        id: 'editor.transform_sort_asc',
        label: t('editor.transform_sort_asc'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => sortLines(v, 'asc', locale)),
      },
      {
        id: 'editor.transform_sort_desc',
        label: t('editor.transform_sort_desc'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => sortLines(v, 'desc', locale)),
      },
      {
        id: 'editor.transform_sort_numeric',
        label: t('editor.transform_sort_numeric'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => sortLines(v, 'numeric', locale)),
      },
      {
        id: 'editor.transform_dedupe',
        label: t('editor.transform_dedupe'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => deduplicateLines(v)),
      },
      {
        id: 'editor.transform_remove_empty',
        label: t('editor.transform_remove_empty'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => removeEmptyLines(v)),
      },
      {
        id: 'editor.transform_trim_ws',
        label: t('editor.transform_trim_ws'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => trimTrailingWhitespace(v)),
      },
      {
        id: 'editor.transform_upper',
        label: t('editor.transform_upper'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => convertCase(v, 'upper', locale)),
      },
      {
        id: 'editor.transform_lower',
        label: t('editor.transform_lower'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => convertCase(v, 'lower', locale)),
      },
      {
        id: 'editor.transform_title',
        label: t('editor.transform_title'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => convertCase(v, 'title', locale)),
      },
      {
        id: 'editor.transform_indent_spaces',
        label: t('editor.transform_indent_spaces'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => convertIndentation(v, 'spaces', tabSizeRef.current)),
      },
      {
        id: 'editor.transform_indent_tabs',
        label: t('editor.transform_indent_tabs'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => convertIndentation(v, 'tabs', tabSizeRef.current)),
      },
      ...(supportsFormatBar
        ? [
            {
              id: 'editor.fmt_bold',
              label: t('editor.fmt_bold'),
              shortcut: 'Ctrl+B',
              group: t('shortcuts.group_editor'),
              run: () => runInlineFormat((v) => toggleMarkdownWrap(v, '**')),
            },
            {
              id: 'editor.fmt_italic',
              label: t('editor.fmt_italic'),
              shortcut: 'Ctrl+I',
              group: t('shortcuts.group_editor'),
              run: () => runInlineFormat((v) => toggleMarkdownWrap(v, '*')),
            },
            {
              id: 'editor.fmt_strike',
              label: t('editor.fmt_strike'),
              shortcut: 'Ctrl+Shift+X',
              group: t('shortcuts.group_editor'),
              run: () => runInlineFormat((v) => toggleMarkdownWrap(v, '~~')),
            },
            {
              id: 'editor.fmt_link',
              label: t('editor.fmt_link'),
              shortcut: 'Ctrl+K',
              group: t('shortcuts.group_editor'),
              run: () => setLinkOpenSeq((n) => n + 1),
            },
            {
              id: 'editor.fmt_table',
              label: t('editor.fmt_table'),
              group: t('shortcuts.group_editor'),
              run: () => {
                const view = cmRef.current;
                if (!view || tableCellRef.current) return;
                const { tableFrom } = insertMarkdownTableWithPos(view, 3, 2);
                pendingTableFocusPosRef.current = tableFrom;
                setActiveFormat(detectActiveMarkdownFormat(view.state));
              },
            },
            {
              id: 'editor.toggle_live_format',
              label: t('editor.live_format_view'),
              group: t('shortcuts.group_editor'),
              run: () => setLiveFormat((prev) => !prev),
            },
          ]
        : []),
      ...(language === 'markdown'
        ? [
            {
              id: 'editor.md_preview',
              label: t('editor.md_preview'),
              group: t('shortcuts.group_editor'),
              run: () => setMdPreviewOpen((prev) => !prev),
            },
            {
              id: 'editor.md_outline',
              label: t('editor.md_outline'),
              group: t('shortcuts.group_editor'),
              run: toggleMdOutline,
            },
          ]
        : []),
      ...(uri
        ? [
            {
              id: 'editor.view_diff',
              label: t('editor.view_diff'),
              group: t('shortcuts.group_editor'),
              run: () => void handleViewDiff(),
            },
            {
              id: 'editor.excerpt_to_canvas',
              label: t('editor.excerpt_to_canvas'),
              group: t('shortcuts.group_editor'),
              run: () => void handleExcerptToCanvas(),
            },
          ]
        : []),
      ...(configKind === 'json'
        ? [
            {
              id: 'editor.json_format',
              label: t('editor.json_format'),
              group: t('shortcuts.group_editor'),
              run: () => void handleFormatJson(false),
            },
          ]
        : []),
      ...(onExitToReadOnly
        ? [
            {
              id: 'editor.exit_to_readonly',
              label: t('editor.back_to_read'),
              shortcut: 'Ctrl+E',
              group: t('shortcuts.group_editor'),
              run: () => {
                const view = cmRef.current;
                const line = view ? view.state.doc.lineAt(view.state.selection.main.head).number : 1;
                onExitToReadOnly(savedAnyRef.current, line);
              },
            },
          ]
        : []),
    ]);
    return () => {
      unregKey();
      unregCmd();
    };
  }, [
    cmRef,
    configKind,
    cursorLine,
    docId,
    draftId,
    handleExcerptToCanvas,
    handleFormatJson,
    handlePrint,
    handleSave,
    handleSaveAs,
    handleViewDiff,
    language,
    locale,
    onExitToReadOnly,
    pendingTableFocusPosRef,
    runInlineFormat,
    runTransform,
    savedAnyRef,
    setActiveFormat,
    setFontSize,
    setLinkOpenSeq,
    setLiveFormat,
    setMdPreviewOpen,
    setShowWhitespace,
    setWordWrap,
    supportsFormatBar,
    t,
    tabSizeRef,
    tableCellRef,
    toggleMdOutline,
    uri,
  ]);
}
