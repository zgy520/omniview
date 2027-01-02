import { editorLineStart, excerptWindow, lineByteRange, locateExcerpt, offsetFromByte } from '../../utils/textAnchor';
import { engineClient } from '../../services/engineClient';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Compartment, EditorState, type StateEffect, type Text } from '@codemirror/state';
import {
  crosshairCursor,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  highlightWhitespace,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redoDepth,
  toggleComment,
  undoDepth,
} from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from '@codemirror/language';
import {
  closeSearchPanel,
  gotoLine,
  highlightSelectionMatches,
  openSearchPanel,
  searchKeymap,
  searchPanelOpen,
  selectNextOccurrence,
} from '@codemirror/search';
import { getEditorPrefs, usePhase2Prefs } from '../../services/phase2Prefs';
import { registerViewportFitController } from '../../utils/viewportFitRegistry';
import { registerFindCapability } from '../../viewers/findCapability';
import { registerPrintCapability } from '../../viewers/printCapability';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { appErrorI18nKey, normalizeAppError } from '../../utils/appError';
import { readClipboard } from '../../utils/clipboardText';
import { focusedView, useAppStore } from '../../store/appStore';
import type {
  EditorDiagnostic,
  EditorDiffRow,
  EditorEncoding,
  EditorLineEnding,
  EditorSessionSnapshot,
} from '../../generated/core';
import { editorClient } from '../../services/editorClient';
import {
  getEditorSessionCache,
  cancelRecovery,
  flushAutoSave,
  scheduleDraftRecovery,
  initEditorSessionCache,
  updateEditorSessionCache,
} from '../../services/editorSessionCache';
import { appendDocRefToCanvas, excerptSource } from '../../services/notesBridge';
import { subscribeResourceMutated } from '../../services/resourceMutationBus';
import { confirmCloseViewsDetailed, notifyDirtyGuardChanged } from '../../utils/dirtyGuardRegistry';
import { printReaderArticle } from '../../utils/readerPrint';
import {
  consumePendingViewerJump,
  subscribeViewerJump,
  textLineAnchor,
  textPosition,
  type ViewerJump,
} from '../../utils/viewerJumpBus';
import {
  relocateUriOnMutation,
  uriMatchesMutation,
} from '../../utils/directoryUri';
import { EditorConflictModal } from './EditorConflictModal';
import { autoPairs } from './autoPairs';
import { diagnosticMarks, diagnosticPosition, setDiagnosticMarks } from './diagnosticMarks';
import { useEditorDiskWatch } from './useEditorDiskWatch';
import { useCtrlWheelZoom } from '../../hooks/useCtrlWheelZoom';
import { editorBytes } from './editorBytes';
import { createLiveFormatExtension, parseGfmTables, type LiveFormatLabels } from './liveFormatExtension';
import {
  createEditorSearchExtension,
  openReplacePanel,
  type EditorSearchLabels,
} from './editorSearchPanel';
import {
  type EditorLanguageId,
  loadLanguageExtension,
  omniHighlightStyle,
  resolveConfigKindForLanguage,
  resolveEditorLanguage,
} from './languageLoader';
import { MarkdownSplitPreview } from './MarkdownSplitPreview';
import {
  detectActiveMarkdownFormat,
  extractMarkdownHeadings,
  handleFormattedEnter,
  runInTableCell,
  toggleMarkdownWrap,
  type ActiveMarkdownFormat,
  type EditTarget,
  type MarkdownHeadingItem,
} from './markdownHelpers';
import { EditorBanners } from './EditorBanners';
import { EditorContextMenu } from './EditorContextMenu';
import { EditorStatusBar } from './EditorStatusBar';
import { EditorToolbar } from './EditorToolbar';
import {
  editorPhrases,
  hasPhrases,
  RE_HAS_RICH_MARKDOWN,
  renderFormattedPrintLines,
} from './editorPrintHelpers';
import { useEditorCommands } from './useEditorCommands';
import { useEditorSaveFlow } from './useEditorSaveFlow';
import {
  computeSelectionStats,
  inspectSelectedCodePoint,
  joinLines,
  saveHygieneChanges,
  type EditorSelectionStats,
  type InspectedCodePoint,
} from './textTransforms';

export interface LightweightEditorProps {
  viewId: string;
  docId?: number;
  draftId: string;
  initialUri: string | null;
  initialTitle: string;
  initialContent: string;
  savedSizeBytes?: number;
  initialEncoding: EditorEncoding;
  initialLineEnding: EditorLineEnding;
  initialMixedLineEndings?: boolean;
  initialLine?: number | null;
  autoFocus?: boolean;
  jumpLineRequest?: { line: number; seq: number } | null;
  initialDirty?: boolean;
  onExitToReadOnly?: (saved: boolean, line?: number) => void;
  onSavedUri?: (uri: string, title: string, sizeBytes: number) => void;
  onReloadedSession?: (snap: EditorSessionSnapshot) => void;
}

const DIAG_CODE_TO_I18N_KEY: Record<string, string> = {
  json_syntax: 'editor.diag_json_syntax',
  xml_syntax: 'editor.diag_xml_syntax',
  ini_section: 'editor.diag_ini_section',
  ini_kv: 'editor.diag_ini_kv',
  ini_quote: 'editor.diag_ini_quote',
  toml_table: 'editor.diag_toml_table',
  toml_kv: 'editor.diag_toml_kv',
  toml_quote: 'editor.diag_toml_quote',
  toml_multiline: 'editor.diag_toml_multiline',
  toml_bracket: 'editor.diag_toml_bracket',
  toml_brace: 'editor.diag_toml_brace',
  yaml_tab_indent: 'editor.diag_yaml_tab_indent',
  yaml_quote: 'editor.diag_yaml_quote',
  yaml_seq_space: 'editor.diag_yaml_seq_space',
  yaml_flow_balance: 'editor.diag_yaml_flow_balance',
};

const DIAGNOSTICS_DEBOUNCE_MS = 350;
const MAX_AUTO_DIAGNOSTICS_CHARS = 2 * 1024 * 1024;
const MARKDOWN_PREVIEW_DEBOUNCE_MS = 200;
/**
 * Diagnostics and preview hand over the whole text. The longer that takes, the longer the pause
 * in typing has to be before it is worth it: 2 s more at 8 MB.
 */
const quietTime = (base: number, chars: number) => base + Math.round(chars / 4096);
const AUTO_SAVE_DEBOUNCE_MS = 1500;
const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 28;
/** Above this, the Markdown grammar takes longer per keystroke than a frame lasts. */
const MAX_HIGHLIGHTED_MARKDOWN = 256 * 1024;
/** It comes back below this, so that typing around the limit does not switch it to and fro. */
const RESUME_HIGHLIGHTED_MARKDOWN = 200 * 1024;
/** What the grammar otherwise provides besides colours: lists that go on, and commenting. */
const longMarkdownKeys = [
  keymap.of([{ key: 'Enter', run: handleFormattedEnter }]),
  EditorState.languageData.of(() => [{ commentTokens: { block: { open: '<!--', close: '-->' } } }]),
];
const MAX_PRINT_LINES = 5000;
const MAX_PRINT_LINE_CHARS = 4096;

const LANGUAGE_DEFAULT_EXT: Partial<Record<EditorLanguageId, string>> = {
  markdown: 'md',
  json: 'json',
  yaml: 'yaml',
  xml: 'xml',
  toml: 'toml',
  ini: 'ini',
  javascript: 'js',
  typescript: 'ts',
  html: 'html',
  css: 'css',
  rust: 'rs',
  python: 'py',
  sql: 'sql',
};

const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    fontSize: '13px',
    backgroundColor: 'var(--ov-bg)',
    color: 'var(--ov-fg)',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    lineHeight: '1.6',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--ov-chrome)',
    color: 'var(--ov-muted)',
    borderInlineEnd: '1px solid var(--ov-border-subtle)',
  },
  // The selection is painted below the text: an opaque line colour would hide it.
  '.cm-activeLine': {
    backgroundColor: 'var(--ov-accent-soft)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--ov-surface)',
    color: 'var(--ov-fg)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--ov-fg)',
  },
  // The full path is needed to outrank CodeMirror's own colour for a focused editor.
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    background: 'var(--ov-selection)',
  },
  '.cm-panels': {
    backgroundColor: 'var(--ov-chrome)',
    color: 'var(--ov-fg)',
    borderColor: 'var(--ov-border)',
  },
  '.cm-panels.cm-panels-top': {
    borderBottom: '1px solid var(--ov-border)',
  },
  '.cm-panels.cm-panels-bottom': {
    borderTop: '1px solid var(--ov-border)',
  },
  '.cm-search': {
    fontSize: '12px',
    color: 'var(--ov-fg)',
  },
  '.cm-textfield': {
    backgroundColor: 'var(--ov-bg)',
    color: 'var(--ov-fg)',
    border: '1px solid var(--ov-border)',
    borderRadius: '4px',
  },
  '.cm-button': {
    backgroundImage: 'none',
    backgroundColor: 'var(--ov-surface)',
    color: 'var(--ov-fg)',
    border: '1px solid var(--ov-border)',
    borderRadius: '4px',
  },
  '.cm-button:hover': {
    backgroundColor: 'var(--ov-surface-hover)',
  },
  '.cm-searchMatch': {
    backgroundColor: 'var(--ov-accent-soft)',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'var(--ov-log-warn)',
    color: 'var(--ov-bg)',
  },
  '.cm-selectionMatch': {
    backgroundColor: 'var(--ov-accent-soft)',
  },
  '.cm-matchingBracket': {
    backgroundColor: 'var(--ov-surface-hover)',
    outline: '1px solid var(--ov-accent)',
  },
  '.cm-foldPlaceholder': {
    backgroundColor: 'var(--ov-surface)',
    color: 'var(--ov-muted)',
    border: '1px solid var(--ov-border)',
  },
});

const ENCODINGS: { value: EditorEncoding; label: string }[] = [
  { value: 'utf8', label: 'UTF-8' },
  { value: 'utf8_bom', label: 'UTF-8 BOM' },
  { value: 'gb18030', label: 'GB18030' },
  { value: 'utf16_le', label: 'UTF-16 LE' },
  { value: 'utf16_be', label: 'UTF-16 BE' },
];

const LINE_ENDINGS: { value: EditorLineEnding; label: string }[] = [
  { value: 'lf', label: 'LF' },
  { value: 'crlf', label: 'CRLF' },
  { value: 'cr', label: 'CR' },
];

export function LightweightTextEditor({
  viewId,
  docId,
  draftId,
  initialUri,
  initialTitle,
  initialContent,
  savedSizeBytes,
  initialEncoding,
  initialLineEnding,
  initialMixedLineEndings = false,
  initialLine,
  autoFocus = true,
  jumpLineRequest = null,
  initialDirty = false,
  onExitToReadOnly,
  onSavedUri,
  onReloadedSession,
}: LightweightEditorProps) {
  const { t, i18n } = useTranslation('common');
  const { editorPrefs } = usePhase2Prefs();
  const defaultPrefs = useMemo(() => getEditorPrefs(), []);
  const zenMode = useAppStore((s) => s.zenMode);
  const cachedSession = useMemo(() => getEditorSessionCache(draftId), [draftId]);
  const cachedCompartments = cachedSession?.opaqueCompartments as
    | {
        language: Compartment;
        ariaLabel: Compartment;
        wrap: Compartment;
        fontSize: Compartment;
        phrases?: Compartment;
        indent?: Compartment;
        mdKeymap?: Compartment;
        whitespace?: Compartment;
        liveFormat?: Compartment;
      }
    | undefined;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const cmRef = useRef<EditorView | null>(null);
  const editorCtxMenuRef = useRef<HTMLDivElement | null>(null);
  const autoFocusRef = useRef(autoFocus);
  autoFocusRef.current = autoFocus;
  const moreMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const languageCompartmentRef = useRef<Compartment | null>(null);
  if (!languageCompartmentRef.current) {
    languageCompartmentRef.current = cachedCompartments?.language ?? new Compartment();
  }
  const ariaLabelCompartmentRef = useRef<Compartment | null>(null);
  if (!ariaLabelCompartmentRef.current) {
    ariaLabelCompartmentRef.current = cachedCompartments?.ariaLabel ?? new Compartment();
  }
  const wrapCompartmentRef = useRef<Compartment | null>(null);
  if (!wrapCompartmentRef.current) {
    wrapCompartmentRef.current = cachedCompartments?.wrap ?? new Compartment();
  }
  const fontSizeCompartmentRef = useRef<Compartment | null>(null);
  if (!fontSizeCompartmentRef.current) {
    fontSizeCompartmentRef.current = cachedCompartments?.fontSize ?? new Compartment();
  }
  const phrasesCompartmentRef = useRef<Compartment | null>(null);
  if (!phrasesCompartmentRef.current) {
    phrasesCompartmentRef.current = cachedCompartments?.phrases ?? new Compartment();
  }
  const indentCompartmentRef = useRef<Compartment | null>(null);
  if (!indentCompartmentRef.current) {
    indentCompartmentRef.current = cachedCompartments?.indent ?? new Compartment();
  }
  const mdKeymapCompartmentRef = useRef<Compartment | null>(null);
  if (!mdKeymapCompartmentRef.current) {
    mdKeymapCompartmentRef.current = cachedCompartments?.mdKeymap ?? new Compartment();
  }
  const whitespaceCompartmentRef = useRef<Compartment | null>(null);
  if (!whitespaceCompartmentRef.current) {
    whitespaceCompartmentRef.current = cachedCompartments?.whitespace ?? new Compartment();
  }
  const liveFormatCompartmentRef = useRef<Compartment | null>(null);
  if (!liveFormatCompartmentRef.current) {
    liveFormatCompartmentRef.current = cachedCompartments?.liveFormat ?? new Compartment();
  }
  const [editorCtxMenu, setEditorCtxMenu] = useState<{
    x: number;
    y: number;
    hasSelection: boolean;
  } | null>(null);

  const [uri, setUri] = useState<string | null>(cachedSession ? cachedSession.uri : initialUri);
  const [title, setTitle] = useState(cachedSession ? cachedSession.title : initialTitle);
  const [encoding, setEncoding] = useState<EditorEncoding>(
    cachedSession ? cachedSession.encoding : initialEncoding,
  );
  const [lineEnding, setLineEnding] = useState<EditorLineEnding>(
    cachedSession ? cachedSession.lineEnding : initialLineEnding,
  );
  const [mixedLineEndings, setMixedLineEndings] = useState<boolean>(
    cachedSession?.mixedLineEndings ?? initialMixedLineEndings,
  );
  const [normalizeLineEndings, setNormalizeLineEndings] = useState<boolean>(
    cachedSession?.normalizeLineEndings ?? false,
  );
  const [dirty, setDirty] = useState(cachedSession ? cachedSession.dirty : initialDirty);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [clipboardError, setClipboardError] = useState<'clipboard_failed' | 'clipboard_changed' | null>(null);
  const [missing, setMissing] = useState(cachedSession ? cachedSession.missing : false);
  const missingRef = useRef(missing);
  missingRef.current = missing;
  const [cursor, setCursor] = useState({
    line: initialLine ?? 1,
    col: 1,
    lines: 1,
    bytes: 0,
  });
  const [selectionStats, setSelectionStats] = useState<EditorSelectionStats>({
    hasSelection: false,
    chars: 0,
    words: 0,
    lines: 0,
    cursorCount: 1,
  });
  const [inspectedChar, setInspectedChar] = useState<InspectedCodePoint | null>(null);
  const [activeFormat, setActiveFormat] = useState<ActiveMarkdownFormat>({
    blockStyle: 'body',
    listKind: null,
    bold: false,
    italic: false,
    strike: false,
    code: false,
    link: null,
  });
  const [linkOpenSeq, setLinkOpenSeq] = useState(0);
  const pendingTableFocusPosRef = useRef<number | null>(null);
  const focusedTableLineRef = useRef<number | null>(null);
  // Table cells are fields of their own. The one in use stays the target of toolbar, menu and
  // link form until the caret returns to the text, even while those hold the focus.
  const tableCellRef = useRef<HTMLInputElement | null>(null);
  const [inTableCell, setInTableCell] = useState(false);
  const leaveTableCell = () => {
    tableCellRef.current = null;
    setInTableCell(false);
  };
  const [printPayload, setPrintPayload] = useState<{
    lines: string[];
    truncated: boolean;
    formatted: boolean;
  } | null>(null);
  const [docTick, setDocTick] = useState(0);
  const [diagnostics, setDiagnostics] = useState<EditorDiagnostic[]>([]);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [mdPreviewOpen, setMdPreviewOpen] = useState(cachedSession?.mdPreviewOpen ?? false);
  const [mdOutlineOpen, setMdOutlineOpen] = useState(cachedSession?.mdOutlineOpen ?? false);
  const [mdHeadings, setMdHeadings] = useState<MarkdownHeadingItem[]>([]);
  const [mdHtml, setMdHtml] = useState('');
  const [mdLoading, setMdLoading] = useState(false);
  const [excerptNotice, setExcerptNotice] = useState(false);
  const [wordWrap, setWordWrap] = useState(cachedSession?.wordWrap ?? defaultPrefs.wordWrap);
  const [fontSize, setFontSize] = useState(cachedSession?.fontSize ?? defaultPrefs.fontSize);
  const [indentKind, setIndentKind] = useState<'spaces' | 'tabs'>(
    cachedSession?.indentKind ?? defaultPrefs.indentKind,
  );
  const [tabSize, setTabSize] = useState<2 | 4>(cachedSession?.tabSize ?? defaultPrefs.tabSize);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [transformsOpen, setTransformsOpen] = useState(false);
  const [reopenEncodingOpen, setReopenEncodingOpen] = useState(false);
  const [autoSave, setAutoSave] = useState(cachedSession?.autoSave ?? defaultPrefs.autoSave);
  const [showWhitespace, setShowWhitespace] = useState(cachedSession?.showWhitespace ?? false);
  const [liveFormat, setLiveFormat] = useState(cachedSession?.liveFormat ?? defaultPrefs.liveFormat);
  const [languageOverride, setLanguageOverride] = useState<EditorLanguageId | null>(
    (cachedSession?.languageOverride as EditorLanguageId | null | undefined) ?? null,
  );
  const prevGlobalPrefsRef = useRef(editorPrefs);
  useEffect(() => {
    const prev = prevGlobalPrefsRef.current;
    prevGlobalPrefsRef.current = editorPrefs;
    if (prev.wordWrap !== editorPrefs.wordWrap) {
      setWordWrap(editorPrefs.wordWrap);
      updateEditorSessionCache(draftId, { wordWrap: editorPrefs.wordWrap });
    }
    if (prev.fontSize !== editorPrefs.fontSize) {
      setFontSize(editorPrefs.fontSize);
      updateEditorSessionCache(draftId, { fontSize: editorPrefs.fontSize });
    }
    if (prev.indentKind !== editorPrefs.indentKind) {
      setIndentKind(editorPrefs.indentKind);
      updateEditorSessionCache(draftId, { indentKind: editorPrefs.indentKind });
    }
    if (prev.tabSize !== editorPrefs.tabSize) {
      setTabSize(editorPrefs.tabSize);
      updateEditorSessionCache(draftId, { tabSize: editorPrefs.tabSize });
    }
    if (prev.autoSave !== editorPrefs.autoSave) {
      setAutoSave(editorPrefs.autoSave);
      updateEditorSessionCache(draftId, { autoSave: editorPrefs.autoSave });
    }
    if (prev.liveFormat !== editorPrefs.liveFormat) {
      setLiveFormat(editorPrefs.liveFormat);
      updateEditorSessionCache(draftId, { liveFormat: editorPrefs.liveFormat });
    }
  }, [draftId, editorPrefs]);
  const [historyDepth, setHistoryDepth] = useState({ undo: 0, redo: 0 });
  const [reviewDiff, setReviewDiff] = useState<{
    hasChanges: boolean;
    diskMissing: boolean;
    rows: EditorDiffRow[];
    truncated: boolean;
  } | null>(null);
  const [conflict, setConflict] = useState<{
    targetUri: string | null;
    title: string;
    rows: EditorDiffRow[];
    truncated: boolean;
  } | null>(null);

  const detectedLanguage: EditorLanguageId = useMemo(() => resolveEditorLanguage(title), [title]);
  const language: EditorLanguageId = languageOverride ?? detectedLanguage;
  const isLongRef = useRef(false);
  isLongRef.current =
    (cmRef.current?.state.doc.length ?? cachedSession?.content.length ?? initialContent.length) >
    (isLongRef.current ? RESUME_HIGHLIGHTED_MARKDOWN : MAX_HIGHLIGHTED_MARKDOWN);
  const highlightOff = language === 'markdown' && isLongRef.current;
  // "Plain" also covers scripts, sources and tables without a grammar, where `#` and `*` are content.
  const supportsFormatBar =
    language === 'markdown' || (language === 'plain' && (uri === null || /\.txt$/i.test(title)));
  const supportsFormatBarRef = useRef(supportsFormatBar);
  supportsFormatBarRef.current = supportsFormatBar;
  const configKind = useMemo(
    () => resolveConfigKindForLanguage(language, title, languageOverride !== null),
    [language, languageOverride, title],
  );
  const showWhitespaceRef = useRef(showWhitespace);
  showWhitespaceRef.current = showWhitespace;
  const liveFormatRef = useRef(liveFormat);
  liveFormatRef.current = liveFormat;
  const languageOverrideRef = useRef(languageOverride);
  languageOverrideRef.current = languageOverride;

  const searchLabelsRef = useRef<EditorSearchLabels>({
    findPlaceholder: '',
    replacePlaceholder: '',
    prev: '',
    next: '',
    replace: '',
    replaceAll: '',
    matchCase: '',
    wholeWord: '',
    regexp: '',
    inSelection: '',
    inSelectionBtn: '',
    close: '',
    invalidRegex: '',
    noMatches: '',
    matchCount: () => '',
  });
  searchLabelsRef.current = {
    findPlaceholder: t('editor.cm_find'),
    replacePlaceholder: t('editor.cm_replace'),
    prev: t('editor.cm_previous'),
    next: t('editor.cm_next'),
    replace: t('editor.cm_replace'),
    replaceAll: t('editor.cm_replace_all'),
    matchCase: t('editor.cm_match_case'),
    wholeWord: t('editor.cm_by_word'),
    regexp: t('editor.cm_regexp'),
    inSelection: t('editor.search_in_selection'),
    inSelectionBtn: t('editor.search_in_selection_btn'),
    close: t('editor.cm_close'),
    invalidRegex: t('editor.search_invalid_regex'),
    noMatches: t('editor.search_no_matches'),
    matchCount: (current, total, capped) =>
      t(capped ? 'editor.search_match_count_capped' : 'editor.search_match_count', {
        current,
        total,
      }),
  };

  const liveFormatLabelsRef = useRef<LiveFormatLabels>({
    addRow: '',
    addCol: '',
    delRow: '',
    delCol: '',
    delTable: '',
    tableAria: '',
    headerPlaceholder: '',
    cellPlaceholder: '',
    openLinkHint: '',
  });
  liveFormatLabelsRef.current = {
    addRow: t('editor.fmt_table_add_row'),
    addCol: t('editor.fmt_table_add_col'),
    delRow: t('editor.fmt_table_del_row'),
    delCol: t('editor.fmt_table_del_col'),
    delTable: t('editor.fmt_table_del_table'),
    tableAria: t('editor.fmt_table'),
    headerPlaceholder: t('editor.fmt_table_col'),
    cellPlaceholder: t('editor.fmt_table_cell'),
    openLinkHint: t('editor.fmt_link_open_hint'),
  };

  const createLiveFormatExt = useCallback(
    () =>
      createLiveFormatExtension({
        getLabels: () => liveFormatLabelsRef.current,
        onOpenLink: (url) => {
          void engineClient.openExternalUrl(url).catch(() => {});
        },
        consumePendingTableFocus: (tableFrom) => {
          if (pendingTableFocusPosRef.current === tableFrom) {
            pendingTableFocusPosRef.current = null;
            return true;
          }
          return false;
        },
        onFocusTableLine: (lineNumber) => {
          focusedTableLineRef.current = lineNumber;
          setCursor((prev) => (prev.line === lineNumber && prev.col === 1 ? prev : { ...prev, line: lineNumber, col: 1 }));
        },
      }),
    [],
  );

  const uriRef = useRef(uri);
  uriRef.current = uri;
  const titleRef = useRef(title);
  titleRef.current = title;
  const languageRef = useRef(language);
  languageRef.current = language;
  const encodingRef = useRef(encoding);
  encodingRef.current = encoding;
  const lineEndingRef = useRef(lineEnding);
  lineEndingRef.current = lineEnding;
  const mixedLineEndingsRef = useRef(mixedLineEndings);
  mixedLineEndingsRef.current = mixedLineEndings;
  const normalizeLineEndingsRef = useRef(normalizeLineEndings);
  normalizeLineEndingsRef.current = normalizeLineEndings;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const savedAnyRef = useRef(cachedSession?.savedAny ?? false);
  const wordWrapRef = useRef(wordWrap);
  wordWrapRef.current = wordWrap;
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const mdPreviewOpenRef = useRef(mdPreviewOpen);
  mdPreviewOpenRef.current = mdPreviewOpen;
  const mdOutlineOpenRef = useRef(mdOutlineOpen);
  mdOutlineOpenRef.current = mdOutlineOpen;
  const indentKindRef = useRef(indentKind);
  indentKindRef.current = indentKind;
  const tabSizeRef = useRef(tabSize);
  tabSizeRef.current = tabSize;
  const autoSaveTimerRef = useRef<number | null>(null);
  const autoSaveRef = useRef(autoSave);
  autoSaveRef.current = autoSave;
  const cleanBaselineRef = useRef<{
    doc: Text;
    encoding: EditorEncoding;
    lineEnding: EditorLineEnding;
    mixedLineEndings: boolean;
  } | null>(
    cachedSession?.cleanBaseline
      ? {
          ...(cachedSession.cleanBaseline as {
            doc: Text;
            encoding: EditorEncoding;
            lineEnding: EditorLineEnding;
            mixedLineEndings?: boolean;
          }),
          mixedLineEndings: cachedSession.cleanBaseline.mixedLineEndings ?? false,
        }
      : null,
  );
  const conflictRef = useRef(conflict);
  conflictRef.current = conflict;
  const diagTimerRef = useRef<number | null>(null);
  const diagReqRef = useRef(0);
  const mdTimerRef = useRef<number | null>(null);
  const mdReqRef = useRef(0);

  const currentContent = useCallback((): string => {
    return cmRef.current?.state.doc.toString() ?? initialContent;
  }, [initialContent]);

  const clearRecoveryTimer = useCallback(() => cancelRecovery(draftId), [draftId]);
  const { diskNotice, clearDiskNotice, ignoreDiskNotice } = useEditorDiskWatch(draftId, docId, uri);

  const scheduleRecovery = useCallback(() => {
    const entry = getEditorSessionCache(draftId);
    if (entry) entry.revision = (entry.revision ?? 0) + 1;
    scheduleDraftRecovery(draftId);
  }, [draftId]);

  const scheduleAutoSave = useCallback(() => {
    if (!autoSaveRef.current || !uriRef.current || conflictRef.current || missingRef.current) {
      return;
    }
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current);
    }
    const saveWhenReady = () => {
      autoSaveTimerRef.current = null;
      const session = getEditorSessionCache(draftId);
      if (
        !autoSaveRef.current ||
        !session?.dirty ||
        !session.uri ||
        conflictRef.current ||
        session.missing ||
        !cmRef.current
      ) {
        return;
      }
      if (session.saving || cmRef.current.composing) {
        autoSaveTimerRef.current = window.setTimeout(saveWhenReady, AUTO_SAVE_DEBOUNCE_MS);
        return;
      }
      void handleSaveRef.current(false, true);
    };
    autoSaveTimerRef.current = window.setTimeout(saveWhenReady, AUTO_SAVE_DEBOUNCE_MS);
  }, [draftId]);
  const scheduleAutoSaveRef = useRef(scheduleAutoSave);
  scheduleAutoSaveRef.current = scheduleAutoSave;

  useEffect(() => {
    if (!autoSave) {
      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
      return;
    }
    if (dirtyRef.current) {
      scheduleAutoSave();
    }
  }, [autoSave, scheduleAutoSave]);

  const syncCleanState = useCallback(
    (doc: Text, enc: EditorEncoding, eol: EditorLineEnding, mixed = mixedLineEndingsRef.current) => {
      const baseline = cleanBaselineRef.current;
      const isClean =
        !missingRef.current &&
        baseline !== null &&
        baseline.encoding === enc &&
        baseline.lineEnding === eol &&
        baseline.mixedLineEndings === mixed &&
        doc.eq(baseline.doc);
      if (isClean) {
        if (autoSaveTimerRef.current !== null) {
          window.clearTimeout(autoSaveTimerRef.current);
          autoSaveTimerRef.current = null;
        }
        clearRecoveryTimer();
        const entry = getEditorSessionCache(draftId);
        if (entry) entry.revision = (entry.revision ?? 0) + 1;
        if (dirtyRef.current || entry?.dirty) {
          dirtyRef.current = false;
          setDirty(false);
          updateEditorSessionCache(draftId, { dirty: false });
          notifyDirtyGuardChanged();
        }
        void editorClient.discardRecovery(draftId).catch(() => {});
        return;
      }
      if (!dirtyRef.current) {
        dirtyRef.current = true;
        setDirty(true);
      }
      // The session decides whether closing is safe. A save started before a tab switch
      // can mark it clean behind this view's back, so do not trust `dirtyRef` here.
      if (!getEditorSessionCache(draftId)?.dirty) {
        updateEditorSessionCache(draftId, { dirty: true });
        notifyDirtyGuardChanged();
      }
      scheduleRecovery();
      scheduleAutoSaveRef.current();
    },
    [clearRecoveryTimer, draftId, scheduleRecovery],
  );
  const syncCleanStateRef = useRef(syncCleanState);
  syncCleanStateRef.current = syncCleanState;

  const markLayoutChanged = (
    change:
      | { encoding: EditorEncoding }
      | { lineEnding: EditorLineEnding; mixedLineEndings?: boolean; normalizeLineEndings?: boolean },
  ) => {
    const nextEnc = 'encoding' in change ? change.encoding : encodingRef.current;
    const nextEol = 'lineEnding' in change ? change.lineEnding : lineEndingRef.current;
    const nextMixed =
      'mixedLineEndings' in change && change.mixedLineEndings !== undefined
        ? change.mixedLineEndings
        : mixedLineEndingsRef.current;
    const nextNormalize =
      'normalizeLineEndings' in change && change.normalizeLineEndings !== undefined
        ? change.normalizeLineEndings
        : normalizeLineEndingsRef.current;
    encodingRef.current = nextEnc;
    lineEndingRef.current = nextEol;
    mixedLineEndingsRef.current = nextMixed;
    normalizeLineEndingsRef.current = nextNormalize;
    updateEditorSessionCache(draftId, change);
    const view = cmRef.current;
    if (view) {
      syncCleanState(view.state.doc, nextEnc, nextEol, nextMixed);
      return;
    }
    const alreadyDirty = getEditorSessionCache(draftId)?.dirty;
    updateEditorSessionCache(draftId, { ...change, dirty: true });
    dirtyRef.current = true;
    setDirty(true);
    if (!alreadyDirty) notifyDirtyGuardChanged();
    scheduleRecovery();
    scheduleAutoSave();
  };

  const { handleSaveAs, handleSave } = useEditorSaveFlow({
    draftId,
    defaultExtensions: LANGUAGE_DEFAULT_EXT,
    t,
    cmRef,
    uriRef,
    titleRef,
    encodingRef,
    lineEndingRef,
    mixedLineEndingsRef,
    normalizeLineEndingsRef,
    dirtyRef,
    savedAnyRef,
    missingRef,
    languageOverrideRef,
    cleanBaselineRef,
    currentContent,
    clearDiskNotice,
    clearRecoveryTimer,
    setSaving,
    setSaveError,
    setConflict,
    setMixedLineEndings,
    setNormalizeLineEndings,
    setUri,
    setTitle,
    setLanguageOverride,
    setMissing,
    setDirty,
  });

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const restored = getEditorSessionCache(draftId);
    const phrases = editorPhrases(t);
    let cachedState = restored?.opaqueEditorState as EditorState | undefined;
    if (cachedState && !hasPhrases(cachedState, phrases)) {
      cachedState = cachedState.update({
        effects: phrasesCompartmentRef.current!.reconfigure(EditorState.phrases.of(phrases)),
      }).state;
    }
    const state =
      cachedState ??
      EditorState.create({
        doc: restored ? restored.content : initialContent,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          history(),
          editorBytes,
          diagnosticMarks,
          indentOnInput(),
          bracketMatching(),
          foldGutter(),
          drawSelection(),
          rectangularSelection(),
          crosshairCursor(),
          highlightSelectionMatches(),
          EditorState.allowMultipleSelections.of(true),
          syntaxHighlighting(omniHighlightStyle),
          createEditorSearchExtension(() => searchLabelsRef.current),
          ariaLabelCompartmentRef.current!.of(
            EditorView.contentAttributes.of({ 'aria-label': title }),
          ),
          wrapCompartmentRef.current!.of([]),
          whitespaceCompartmentRef.current!.of(
            showWhitespaceRef.current ? [highlightWhitespace(), highlightSpecialChars()] : [],
          ),
          liveFormatCompartmentRef.current!.of(
            supportsFormatBar && liveFormatRef.current ? createLiveFormatExt() : [],
          ),
          fontSizeCompartmentRef.current!.of(
            EditorView.theme({ '&': { fontSize: `${defaultPrefs.fontSize}px` } }),
          ),
          phrasesCompartmentRef.current!.of(
            EditorState.phrases.of(phrases),
          ),
          languageCompartmentRef.current!.of([]),
          indentCompartmentRef.current!.of([
            EditorState.tabSize.of(tabSizeRef.current),
            indentUnit.of(indentKindRef.current === 'tabs' ? '\t' : ' '.repeat(tabSizeRef.current)),
          ]),
          mdKeymapCompartmentRef.current!.of([]),
          keymap.of([
            indentWithTab,
            { key: 'Mod-/', run: toggleComment },
            { key: 'Mod-d', run: selectNextOccurrence },
            { key: 'Mod-g', run: gotoLine },
            { key: 'Mod-h', run: openReplacePanel },
            { key: 'Mod-j', run: joinLines },
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
            ...foldKeymap,
          ]),
          editorTheme,
        ],
      });
    const view = new EditorView({
      state,
      parent: host,
      scrollTo: cachedState ? (restored?.opaqueScroll as StateEffect<unknown> | undefined) : undefined,
      dispatchTransactions(trs, v) {
        v.update(trs);
        if (tableCellRef.current && !tableCellRef.current.isConnected) leaveTableCell();
        let docChanged = false;
        let selectionSet = false;
        for (const tr of trs) {
          if (tr.docChanged) docChanged = true;
          if (tr.selection) selectionSet = true;
        }
        if (docChanged) {
          setDocTick((n) => n + 1);
          syncCleanStateRef.current(v.state.doc, encodingRef.current, lineEndingRef.current);
        }
        if (docChanged || selectionSet) {
          const head = v.state.selection.main.head;
          const lineInfo = v.state.doc.lineAt(head);
          const inTableInput = Boolean(
            (document.activeElement as HTMLElement | null)?.closest?.('[data-testid="editor-live-table"]'),
          );
          if (!inTableInput) focusedTableLineRef.current = null;
          const displayLine =
            inTableInput && focusedTableLineRef.current !== null
              ? Math.min(focusedTableLineRef.current, v.state.doc.lines)
              : lineInfo.number;
          setCursor({
            line: displayLine,
            col: inTableInput && focusedTableLineRef.current !== null ? 1 : head - lineInfo.from + 1,
            lines: v.state.doc.lines,
            bytes: v.state.field(editorBytes),
          });
          setSelectionStats(computeSelectionStats(v.state));
          setInspectedChar(inspectSelectedCodePoint(v.state));
          setActiveFormat(detectActiveMarkdownFormat(v.state));
          setHistoryDepth({
            undo: undoDepth(v.state),
            redo: redoDepth(v.state),
          });
        }
      },
    });
    cmRef.current = view;
    if (restored?.cleanBaseline === undefined) {
      cleanBaselineRef.current =
        initialDirty || missingRef.current
          ? null
          : {
              doc: view.state.doc,
              encoding: encodingRef.current,
              lineEnding: lineEndingRef.current,
              mixedLineEndings: mixedLineEndingsRef.current,
            };
      updateEditorSessionCache(draftId, { cleanBaseline: cleanBaselineRef.current });
    }
    if (!cachedState && initialLine && initialLine > 1) {
      const clamped = Math.min(initialLine, state.doc.lines);
      const lineObj = state.doc.line(clamped);
      view.dispatch({
        selection: { anchor: lineObj.from },
        // The reader passes its first visible line: keep it first.
        effects: EditorView.scrollIntoView(lineObj.from, { y: 'start' }),
      });
    }
    const curHead = view.state.selection.main.head;
    const curLineInfo = view.state.doc.lineAt(curHead);
    setCursor({
      line: curLineInfo.number,
      col: curHead - curLineInfo.from + 1,
      lines: view.state.doc.lines,
      bytes: view.state.field(editorBytes),
    });
    setSelectionStats(computeSelectionStats(view.state));
    setInspectedChar(inspectSelectedCodePoint(view.state));
    setActiveFormat(detectActiveMarkdownFormat(view.state));
    setHistoryDepth({
      undo: undoDepth(view.state),
      redo: redoDepth(view.state),
    });
    if (autoFocusRef.current) view.focus();
    return () => {
      const savePending = autoSaveTimerRef.current !== null;
      let finalState = view.state;
      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
        const prefs = getEditorPrefs();
        const changes = saveHygieneChanges(finalState.doc, {
          trimTrailingWhitespace: prefs.trimTrailingWhitespaceOnSave,
          ensureFinalNewline: prefs.ensureFinalNewline,
        });
        if (changes.length > 0) {
          finalState = finalState.update({ changes, userEvent: 'input.saveHygiene' }).state;
        }
      }
      updateEditorSessionCache(draftId, {
        uri: uriRef.current,
        title: titleRef.current,
        content: finalState.doc.toString(),
        encoding: encodingRef.current,
        lineEnding: lineEndingRef.current,
        mixedLineEndings: mixedLineEndingsRef.current,
        normalizeLineEndings: normalizeLineEndingsRef.current,
        dirty: dirtyRef.current,
        missing: missingRef.current,
        savedAny: savedAnyRef.current,
        wordWrap: wordWrapRef.current,
        fontSize: fontSizeRef.current,
        mdPreviewOpen: mdPreviewOpenRef.current,
        mdOutlineOpen: mdOutlineOpenRef.current,
        indentKind: indentKindRef.current,
        tabSize: tabSizeRef.current,
        autoSave: autoSaveRef.current,
        showWhitespace: showWhitespaceRef.current,
        liveFormat: liveFormatRef.current,
        languageOverride: languageOverrideRef.current,
        cleanBaseline: cleanBaselineRef.current,
        opaqueEditorState: finalState,
        opaqueCompartments: {
          language: languageCompartmentRef.current!,
          ariaLabel: ariaLabelCompartmentRef.current!,
          wrap: wrapCompartmentRef.current!,
          fontSize: fontSizeCompartmentRef.current!,
          phrases: phrasesCompartmentRef.current!,
          indent: indentCompartmentRef.current!,
          mdKeymap: mdKeymapCompartmentRef.current!,
          whitespace: whitespaceCompartmentRef.current!,
          liveFormat: liveFormatCompartmentRef.current!,
        },
      });
      view.destroy();
      cmRef.current = null;
      if (savePending) flushAutoSave(draftId);
    };
    // Initial mount only: buffer belongs to this CodeMirror session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftId]);

  // Ordinary effects clean up after the DOM is gone, when every scroll position reads zero.
  useLayoutEffect(
    () => () => {
      const view = cmRef.current;
      if (!view || view.scrollDOM.clientHeight === 0) return;
      updateEditorSessionCache(draftId, { opaqueScroll: view.scrollSnapshot() });
    },
    [draftId],
  );

  // Honor external jump-to-line requests on an already-open editor session (P2 E2E UX fix).
  useEffect(() => {
    if (!jumpLineRequest) return;
    const view = cmRef.current;
    if (!view) return;
    if (getEditorSessionCache(draftId)?.handledJumpSeq === jumpLineRequest.seq) return;
    updateEditorSessionCache(draftId, { handledJumpSeq: jumpLineRequest.seq });
    const clampedLine = Math.max(1, Math.min(jumpLineRequest.line, view.state.doc.lines));
    const lineObj = view.state.doc.line(clampedLine);
    view.dispatch({
      selection: { anchor: lineObj.from },
      effects: EditorView.scrollIntoView(lineObj.from, { y: 'center' }),
    });
    view.focus();
  }, [draftId, jumpLineRequest]);

  // Register persistent session cache entry (dirty guard survives tab switch/unmount).
  const handleSaveRef = useRef(handleSave);
  handleSaveRef.current = handleSave;
  useEffect(() => {
    initEditorSessionCache({
      viewId,
      docId: docId ?? -1,
      draftId,
      uri: uriRef.current,
      title: titleRef.current,
      content: getEditorSessionCache(draftId)?.content ?? currentContent(),
      encoding: encodingRef.current,
      lineEnding: lineEndingRef.current,
      mixedLineEndings: mixedLineEndingsRef.current,
      normalizeLineEndings: normalizeLineEndingsRef.current,
      dirty: dirtyRef.current,
      missing: missingRef.current,
      savedAny: savedAnyRef.current,
      wordWrap: wordWrapRef.current,
      fontSize: fontSizeRef.current,
      mdPreviewOpen: mdPreviewOpenRef.current,
      autoSave: autoSaveRef.current,
      onSavedUri,
    });
    const mountedSave = (forceOverwrite = false) => handleSaveRef.current(forceOverwrite);
    const mountedSetDirty = (next: boolean) => {
      dirtyRef.current = next;
      setDirty(next);
    };
    const mountedSyncSaved = () => {
      const entry = getEditorSessionCache(draftId);
      const view = cmRef.current;
      if (!entry || !view) return;
      const baseline = entry.cleanBaseline as typeof cleanBaselineRef.current | undefined;
      cleanBaselineRef.current = baseline ?? null;
      savedAnyRef.current = entry.savedAny;
      missingRef.current = entry.missing;
      mixedLineEndingsRef.current = entry.mixedLineEndings ?? false;
      normalizeLineEndingsRef.current = entry.normalizeLineEndings ?? false;
      setUri(entry.uri);
      setTitle(entry.title);
      setMissing(entry.missing);
      setMixedLineEndings(mixedLineEndingsRef.current);
      setNormalizeLineEndings(normalizeLineEndingsRef.current);
      syncCleanStateRef.current(view.state.doc, encodingRef.current, lineEndingRef.current);
    };
    updateEditorSessionCache(draftId, {
      viewId,
      docId: docId ?? -1,
      readContent: currentContent,
      mountedSave,
      mountedSetDirty,
      mountedSyncSaved,
      onSavedUri,
    });
    return () => {
      updateEditorSessionCache(draftId, {
        readContent: undefined,
        mountedSave: undefined,
        mountedSetDirty: undefined,
        mountedSyncSaved: undefined,
      });
    };
  }, [clearRecoveryTimer, currentContent, docId, draftId, onSavedUri, viewId]);

  // Excerpt cards lead here while the file is being edited, unsaved changes included.
  useEffect(() => {
    if (!uri) return;
    const applyJump = (jump: ViewerJump | null) => {
      const at = jump && textPosition(jump.anchor);
      const view = cmRef.current;
      if (!at || !view) return;
      const { doc } = view.state;
      const oldLine = Math.min(at.line, doc.lines - 1);
      const excerpt = jump.excerpt?.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '') ?? '';
      const rows: { line_number: number; text: string }[] = [];
      if (excerpt) {
        const { first, last } = excerptWindow(oldLine, doc.lines);
        for (let n = first; n <= last; n += 1) {
          rows.push({ line_number: n, text: doc.line(n + 1).text });
        }
      }
      const found = locateExcerpt(rows, oldLine, excerpt);
      const lineObj = doc.line(found.line + 1);
      let column: number | null = null;
      if (at.startByte !== undefined && found.line === at.line) {
        const encoding = encodingRef.current;
        const base = editorLineStart(
          view.state.sliceDoc(0, lineObj.from), encoding, lineEndingRef.current, encoding === 'utf8_bom' ? 3 : 0,
        );
        column = offsetFromByte(lineObj.text, encoding, at.startByte - base);
      }
      if (found.certain) {
        const first = excerpt.split('\n', 1)[0];
        if (column === null || !lineObj.text.startsWith(first, column)) column = lineObj.text.indexOf(first);
      }
      const anchor = lineObj.from + Math.max(0, column ?? 0);
      view.dispatch({
        selection: { anchor },
        effects: EditorView.scrollIntoView(anchor, { y: 'center' }),
      });
      view.focus();
      jump.onLocated?.(found.certain);
    };
    applyJump(consumePendingViewerJump(uri, docId));
    return subscribeViewerJump(uri, applyJump, docId);
  }, [uri, docId]);

  useEffect(() => {
    return subscribeResourceMutated((evt) => {
      const curUri = uriRef.current;
      if (!curUri || missingRef.current) return;
      if (evt.kind === 'deleted' && uriMatchesMutation(curUri, evt.uri, evt.is_dir)) {
        missingRef.current = true;
        cleanBaselineRef.current = null;
        updateEditorSessionCache(draftId, { missing: true, cleanBaseline: null });
        setMissing(true);
        return;
      }
      if ((evt.kind === 'renamed' || evt.kind === 'moved') && evt.target_uri) {
        const nextUri = relocateUriOnMutation(curUri, evt.uri, evt.target_uri, evt.is_dir);
        if (nextUri && nextUri !== curUri) {
          setUri(nextUri);
          const seg = nextUri.split(/[?#]/)[0].split('/').pop();
          if (seg) setTitle(decodeURIComponent(seg));
          setMissing(false);
        }
      }
    });
  }, [draftId]);

  useEffect(() => {
    const view = cmRef.current;
    const compartment = ariaLabelCompartmentRef.current;
    if (!view || !compartment) return;
    view.dispatch({
      effects: compartment.reconfigure(EditorView.contentAttributes.of({ 'aria-label': title })),
    });
  }, [title]);

  useEffect(() => {
    const view = cmRef.current;
    const compartment = phrasesCompartmentRef.current;
    const phrases = editorPhrases(t);
    if (!view || !compartment || hasPhrases(view.state, phrases)) return;
    // New phrases make CodeMirror rebuild its view, which would forget where it was scrolled to.
    const scroll = view.scrollSnapshot();
    view.dispatch({ effects: compartment.reconfigure(EditorState.phrases.of(phrases)) });
    view.dispatch({ effects: scroll });
  }, [i18n.language, t]);

  useEffect(() => {
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      const view = cmRef.current;
      if (!view || !searchPanelOpen(view.state)) return false;
      const state = useAppStore.getState();
      const inSplit = state.secondaryDocId !== null || Boolean(state.secondaryDirectoryViewId);
      if (inSplit) {
        const host = hostRef.current;
        const activeEl = document.activeElement;
        const focusInside = Boolean(host && activeEl && host.contains(activeEl));
        const focused = focusedView(state);
        const isFocusedDoc =
          docId !== undefined && focused?.kind === 'document' && focused.docId === docId;
        if (!focusInside && !isFocusedDoc) return false;
      }
      return closeSearchPanel(view);
    });
  }, [docId]);

  useEffect(() => {
    const view = cmRef.current;
    const compartment = wrapCompartmentRef.current;
    if (!view || !compartment) return;
    view.dispatch({
      effects: compartment.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap]);

  useEffect(() => {
    const view = cmRef.current;
    const compartment = whitespaceCompartmentRef.current;
    if (!view || !compartment) return;
    try {
      view.dispatch({
        effects: compartment.reconfigure(
          showWhitespace ? [highlightWhitespace(), highlightSpecialChars()] : [],
        ),
      });
    } catch {
      // Restored state may predate whitespaceCompartment; ignore safely.
    }
    updateEditorSessionCache(draftId, { showWhitespace });
  }, [draftId, showWhitespace]);

  useEffect(() => {
    const view = cmRef.current;
    const compartment = liveFormatCompartmentRef.current;
    if (!view || !compartment) return;
    try {
      view.dispatch({
        effects: compartment.reconfigure(
          supportsFormatBar && liveFormat ? createLiveFormatExt() : [],
        ),
      });
    } catch {
      // Restored state may predate liveFormatCompartment; ignore safely.
    }
    updateEditorSessionCache(draftId, { liveFormat });
  }, [createLiveFormatExt, draftId, i18n.language, liveFormat, supportsFormatBar]);

  useEffect(() => {
    const view = cmRef.current;
    const compartment = fontSizeCompartmentRef.current;
    if (!view || !compartment) return;
    view.dispatch({
      effects: compartment.reconfigure(
        EditorView.theme({ '&': { fontSize: `${fontSize}px` } }),
      ),
    });
  }, [fontSize]);

  const handlePrint = useCallback(() => {
    const view = cmRef.current;
    if (!view) return;
    const { doc, selection } = view.state;
    const inTableCell = Boolean(
      (document.activeElement as HTMLElement | null)?.closest?.('[data-testid="editor-live-table"]'),
    );
    const liveTables =
      supportsFormatBar && liveFormatRef.current ? parseGfmTables(view.state) : [];
    const selInsideLiveTable =
      liveTables.length > 0 &&
      selection.ranges
        .filter((r) => !r.empty)
        .every((r) => liveTables.some((tbl) => r.from >= tbl.from && r.to <= tbl.to));
    const hasSel = !inTableCell && !selInsideLiveTable && selection.ranges.some((r) => !r.empty);
    const source = hasSel
      ? selection.ranges
          .filter((r) => !r.empty)
          .map((r) => doc.sliceString(r.from, r.to))
          .join('\n')
      : doc.toString();
    const rawLines = source.split('\n');
    const truncated = rawLines.length > MAX_PRINT_LINES;
    const lines = rawLines
      .slice(0, MAX_PRINT_LINES)
      .map((line) => (line.length > MAX_PRINT_LINE_CHARS ? `${line.slice(0, MAX_PRINT_LINE_CHARS)}…` : line));
    const formatted =
      supportsFormatBar && liveFormatRef.current && RE_HAS_RICH_MARKDOWN.test(source);
    setPrintPayload({ lines, truncated, formatted });
  }, [supportsFormatBar]);

  useEffect(() => {
    if (!printPayload) return;
    printReaderArticle('text', window, docId, () => setPrintPayload(null));
  }, [docId, printPayload]);

  /** Opens the file anew: with the given encoding, or the one it has now when that is `null`. */
  const handleReopen = useCallback(
    async (enc: EditorEncoding | null) => {
      const targetUri = uriRef.current;
      if (!targetUri || missingRef.current || !onReloadedSession) return;
      setMoreMenuOpen(false);
      setReopenEncodingOpen(false);
      let restoreDiscarded = () => {};
      if (dirtyRef.current) {
        const decision = await confirmCloseViewsDetailed([viewId], 'tab');
        if (!decision.proceed) return;
        restoreDiscarded = decision.restore;
      }
      setSaving(true);
      setSaveError(null);
      try {
        const line = cmRef.current
          ? cmRef.current.state.doc.lineAt(cmRef.current.state.selection.main.head).number
          : 1;
        const fresh = await editorClient.openFile({
          uri: targetUri,
          preferredEncoding: enc,
          initialLine: line,
        });
        clearRecoveryTimer();
        onReloadedSession(fresh);
      } catch (err) {
        restoreDiscarded();
        const norm = normalizeAppError(err);
        setSaveError(t(appErrorI18nKey(norm), norm.params));
      } finally {
        setSaving(false);
      }
    },
    [clearRecoveryTimer, onReloadedSession, t, viewId],
  );

  const editorViewId = useAppStore((s) =>
    docId !== undefined ? (s.viewBindings[docId]?.viewId ?? viewId) : viewId,
  );
  useLayoutEffect(() => {
    return registerFindCapability(editorViewId, {
      open: () => {
        if (cmRef.current) openSearchPanel(cmRef.current);
      },
      close: () => {
        if (cmRef.current && searchPanelOpen(cmRef.current.state)) {
          closeSearchPanel(cmRef.current);
        }
      },
      toggle: () => {
        const view = cmRef.current;
        if (!view) return;
        if (searchPanelOpen(view.state)) closeSearchPanel(view);
        else openSearchPanel(view);
      },
      isOpen: () => Boolean(cmRef.current && searchPanelOpen(cmRef.current.state)),
    });
  }, [editorViewId]);

  const handlePrintRef = useRef(handlePrint);
  handlePrintRef.current = handlePrint;

  useLayoutEffect(() => {
    return registerPrintCapability(editorViewId, {
      print: () => handlePrintRef.current(),
    });
  }, [editorViewId]);

  useEffect(() => {
    if (docId === undefined) return;
    return registerViewportFitController(docId, {
      zoomIn: () => setFontSize((s) => Math.min(MAX_FONT_SIZE, s + 1)),
      zoomOut: () => setFontSize((s) => Math.max(MIN_FONT_SIZE, s - 1)),
      resetZoom: () => setFontSize(getEditorPrefs().fontSize),
      getZoomLabel: () => `${Math.round((fontSize / getEditorPrefs().fontSize) * 100)}%`,
    });
  }, [docId, fontSize]);

  const adjustFontSize = useCallback((step: -1 | 1) => {
    setFontSize((s) => Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, s + step)));
  }, []);
  useCtrlWheelZoom(hostRef, adjustFontSize, [draftId, adjustFontSize]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (!moreMenuWrapRef.current?.contains(ev.target as Node)) setMoreMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [moreMenuOpen]);

  // Lazy-load the CodeMirror language extension matching the active file name.
  const [langLoadedId, setLangLoadedId] = useState<string>('plain');
  useEffect(() => {
    let cancelled = false;
    void loadLanguageExtension(highlightOff ? 'plain' : language)
      .then((ext) => {
        if (cancelled) return;
        const view = cmRef.current;
        const compartment = languageCompartmentRef.current;
        if (!view || !compartment) return;
        view.dispatch({
          effects: compartment.reconfigure(ext ?? (highlightOff ? longMarkdownKeys : [])),
        });
        setLangLoadedId(language);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [language, highlightOff, draftId]);

  // Debounced structural diagnostics for config formats (JSON/YAML/XML/TOML/INI).
  useEffect(() => {
    if (diagTimerRef.current !== null) {
      window.clearTimeout(diagTimerRef.current);
      diagTimerRef.current = null;
    }
    const docChars = cmRef.current?.state.doc.length ?? initialContent.length;
    if (!configKind || docChars > MAX_AUTO_DIAGNOSTICS_CHARS) {
      diagReqRef.current += 1;
      setDiagnostics((current) => current.length ? [] : current);
      setDiagnosticsOpen(false);
      return;
    }
    const reqId = ++diagReqRef.current;
    diagTimerRef.current = window.setTimeout(() => {
      diagTimerRef.current = null;
      if ((cmRef.current?.state.doc.length ?? 0) > MAX_AUTO_DIAGNOSTICS_CHARS) return;
      void editorClient
        .validateConfig({ kind: configKind, content: currentContent() })
        .then((res) => {
          if (reqId !== diagReqRef.current) return;
          setDiagnostics(res.diagnostics);
        })
        .catch(() => {});
    }, quietTime(DIAGNOSTICS_DEBOUNCE_MS, docChars));
    return () => {
      if (diagTimerRef.current !== null) {
        window.clearTimeout(diagTimerRef.current);
        diagTimerRef.current = null;
      }
    };
  }, [configKind, currentContent, docTick, draftId, initialContent.length]);

  const diagnosticText = useCallback(
    ({ code, message }: EditorDiagnostic) =>
      DIAG_CODE_TO_I18N_KEY[code] ? t(DIAG_CODE_TO_I18N_KEY[code]) : message,
    [t],
  );

  useEffect(() => {
    const view = cmRef.current;
    if (!view) return;
    const { doc } = view.state;
    view.dispatch({
      effects: setDiagnosticMarks.of(
        diagnostics.map((diag) => ({
          at: diagnosticPosition(doc, diag, configKind),
          severity: diag.severity,
          title: diagnosticText(diag),
        })),
      ),
    });
  }, [configKind, diagnosticText, diagnostics, draftId]);

  // Debounced server-sanitized Markdown split preview.
  useEffect(() => {
    if (mdTimerRef.current !== null) {
      window.clearTimeout(mdTimerRef.current);
      mdTimerRef.current = null;
    }
    if (language !== 'markdown' || !mdPreviewOpen) {
      setMdLoading(false);
      return;
    }
    const reqId = ++mdReqRef.current;
    setMdLoading(true);
    mdTimerRef.current = window.setTimeout(() => {
      mdTimerRef.current = null;
      void editorClient
        .renderMarkdownPreview(currentContent())
        .then((res) => {
          if (reqId !== mdReqRef.current) return;
          setMdHtml(res.html);
          setMdLoading(false);
        })
        .catch(() => {
          if (reqId !== mdReqRef.current) return;
          setMdLoading(false);
        });
    }, quietTime(MARKDOWN_PREVIEW_DEBOUNCE_MS, cmRef.current?.state.doc.length ?? 0));
    return () => {
      if (mdTimerRef.current !== null) {
        window.clearTimeout(mdTimerRef.current);
        mdTimerRef.current = null;
      }
    };
  }, [currentContent, docTick, draftId, language, mdPreviewOpen]);

  const jumpToLineNumber = useCallback((line: number) => {
    const view = cmRef.current;
    if (!view) return;
    const clampedLine = Math.max(1, Math.min(line, view.state.doc.lines));
    const lineObj = view.state.doc.line(clampedLine);
    view.dispatch({
      selection: { anchor: lineObj.from },
      effects: EditorView.scrollIntoView(lineObj.from, { y: 'center' }),
    });
    view.focus();
  }, []);

  const runTransform = useCallback((fn: (view: EditorView) => boolean) => {
    const view = cmRef.current;
    if (!view) return;
    fn(view);
    view.focus();
  }, []);

  const runFormat = useCallback((fn: (view: EditorView) => boolean) => {
    const view = cmRef.current;
    if (!view) return;
    fn(view);
    setActiveFormat(detectActiveMarkdownFormat(view.state));
    view.focus();
  }, []);

  /** For commands that work on a stretch of text: the table cell in use, or else the editor. */
  const runInlineFormat = useCallback(
    (fn: (target: EditTarget) => boolean) => {
      if (tableCellRef.current) runInTableCell(tableCellRef.current, fn);
      else runFormat(fn);
    },
    [runFormat],
  );

  const jumpToDiagnostic = useCallback((diag: EditorDiagnostic) => {
    const view = cmRef.current;
    if (!view) return;
    const pos = diagnosticPosition(view.state.doc, diag, configKind);
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: 'center' }),
    });
    view.focus();
  }, [configKind]);

  const handleFormatJson = useCallback(
    async (minify: boolean) => {
      const view = cmRef.current;
      if (!view) return;
      setSaveError(null);
      try {
        let doc = view.state.doc;
        let res = await editorClient.formatJson({ content: doc.toString(), minify });
        // The result replaces the whole text, so it must not be older than the last keystroke.
        while (cmRef.current === view && view.state.doc !== doc) {
          doc = view.state.doc;
          res = await editorClient.formatJson({ content: doc.toString(), minify });
        }
        if (cmRef.current !== view) return;
        if (res.formatted !== doc.toString()) {
          const enc = encodingRef.current;
          const bom = enc === 'utf8_bom' ? 3 : enc.startsWith('utf16') ? 2 : 0;
          if (editorLineStart(res.formatted, enc, lineEndingRef.current, bom) > 16 * 1024 * 1024) {
            setSaveError(t('editor.json_too_large'));
            return;
          }
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: res.formatted },
          });
        }
        view.focus();
      } catch (error) {
        if (cmRef.current !== view) return;
        const reason = (error as { params?: { reason?: string } } | null)?.params?.reason;
        setSaveError(t(reason === 'file_too_large' ? 'editor.json_too_large' : 'editor.json_invalid'));
      }
    },
    [t],
  );

  // Clipboard permissions and file writes may complete after another selection or tab switch.
  const clipboardTarget = useCallback(() => {
    const view = cmRef.current;
    if (!view) return null;
    const { doc, selection } = view.state;
    const stillCurrent = () => {
      if (cmRef.current !== view) return false;
      if (view.state.doc === doc && selection.eq(view.state.selection)) return true;
      setClipboardError('clipboard_changed');
      return false;
    };
    return { view, selection, stillCurrent };
  }, []);

  const handleClipboard = async (action: 'cut' | 'copy' | 'paste') => {
    setEditorCtxMenu(null);
    setClipboardError(null);
    const cell = tableCellRef.current;
    if (cell) {
      const { value } = cell;
      const from = cell.selectionStart ?? 0;
      const to = cell.selectionEnd ?? from;
      const replace = (text: string) => {
        if (tableCellRef.current !== cell || cell.value !== value) {
          setClipboardError('clipboard_changed');
          return;
        }
        cell.setRangeText(text, from, to, 'end');
        cell.dispatchEvent(new Event('input', { bubbles: true }));
      };
      cell.focus();
      try {
        if (action === 'paste') {
          const text = await readClipboard(() => navigator.clipboard.readText());
          if (text) replace(text.replace(/\s*[\r\n]+\s*/g, ' '));
        } else if (to > from) {
          await navigator.clipboard.writeText(value.slice(from, to));
          if (action === 'cut') replace('');
        }
      } catch {
        if (cell.isConnected) setClipboardError('clipboard_failed');
      }
      return;
    }
    const target = clipboardTarget();
    if (!target) return;
    const { view, selection, stillCurrent } = target;
    view.focus();
    try {
      if (action === 'paste') {
        const text = await readClipboard(() => navigator.clipboard.readText());
        if (text && stillCurrent()) {
          view.dispatch({ ...view.state.replaceSelection(text), userEvent: 'input.paste', scrollIntoView: true });
        }
        return;
      }
      const ranges = selection.ranges.filter((range) => !range.empty);
      if (!ranges.length) return;
      await navigator.clipboard.writeText(ranges.map(({ from, to }) => view.state.sliceDoc(from, to)).join('\n'));
      if (action === 'cut' && stillCurrent()) {
        view.dispatch({ ...view.state.replaceSelection(''), userEvent: 'delete.cut', scrollIntoView: true });
      }
    } catch {
      if (cmRef.current === view) setClipboardError('clipboard_failed');
    }
  };

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLDivElement>) => {
      if (languageRef.current !== 'markdown') return;
      const items = e.clipboardData?.items;
      let imageBlob: Blob | null = null;
      if (items) {
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          if (item && item.type.startsWith('image/')) {
            imageBlob = item.getAsFile();
            if (imageBlob) break;
          }
        }
      }
      if (!imageBlob && e.clipboardData?.files) {
        for (let i = 0; i < e.clipboardData.files.length; i += 1) {
          const file = e.clipboardData.files[i];
          if (file && file.type.startsWith('image/')) {
            imageBlob = file;
            break;
          }
        }
      }
      if (!imageBlob) return;

      e.preventDefault();
      const target = clipboardTarget();
      if (!target) return;
      setClipboardError(null);
      const docUri = uriRef.current;
      if (!docUri) {
        setSaveError(t('editor.paste_image_save_first'));
        return;
      }

      setSaveError(null);
      void imageBlob
        .arrayBuffer()
        .then((buf) => editorClient.savePastedImage(docUri, new Uint8Array(buf)))
        .then((res) => {
          if (!target.stillCurrent()) return;
          if (uriRef.current !== docUri) {
            setClipboardError('clipboard_changed');
            return;
          }
          const { view } = target;
          const markdownRef = `![](${res.relative_path})`;
          const sel = view.state.selection.main;
          view.dispatch({
            changes: { from: sel.from, to: sel.to, insert: markdownRef },
            selection: { anchor: sel.from + markdownRef.length },
          });
        })
        .catch(() => {
          setSaveError(t('editor.paste_image_failed'));
        });
    },
    [clipboardTarget, t],
  );

  const handleExcerptToCanvas = useCallback(async () => {
    const view = cmRef.current;
    const sourceUri = uriRef.current;
    if (!view || !sourceUri) return;
    const sel = view.state.selection.main;
    const lineObj = view.state.doc.lineAt(sel.from);
    const snippet =
      sel.to > sel.from
        ? view.state.sliceDoc(sel.from, Math.min(sel.to, sel.from + 2000))
        : lineObj.text;
    if (!snippet.trim()) return;
    try {
      const tab = useAppStore.getState().tabs.find((item) => item.doc_id === docId && item.uri === sourceUri);
      const encoding = encodingRef.current;
      const ending = lineEndingRef.current;
      const from = sel.empty ? lineObj.from : sel.from;
      const to = sel.empty ? lineObj.to : sel.to;
      const doc = view.state.doc;
      const last = doc.lineAt(to);
      const title = titleRef.current;
      let range: { start_byte: number; end_byte: number } | null = null;
      // Query at most the endpoint lines. The source index knows mixed EOLs and BOMs.
      if (tab && tab.doc_id > 0 && !dirtyRef.current) {
        const numbers = [...new Set([lineObj.number - 1, last.number - 1])];
        const rows = await engineClient.textReadLines(tab.doc_id, numbers, 0, 8192).catch(() => []);
        const map = (line: typeof lineObj, pos: number) => {
          const row = rows.find((r) => r.line_number === line.number - 1);
          const label = encoding.startsWith('utf8') ? 'utf-8' : encoding.replace('utf16_', 'utf-16');
          return row && row.text === line.text && lineByteRange(row, label, pos - line.from, pos - line.from);
        };
        const start = map(lineObj, from);
        const end = map(last, to);
        if (start && end) range = { start_byte: start.start_byte, end_byte: end.end_byte };
      }
      if (!range && encoding.startsWith('utf8')) {
        const start = editorLineStart(doc.sliceString(0, from), encoding, ending, encoding === 'utf8_bom' ? 3 : 0);
        range = { start_byte: start, end_byte: start + editorLineStart(doc.sliceString(from, to), encoding, ending, 0) };
      }
      await appendDocRefToCanvas({
        ...excerptSource(tab),
        title,
        sourceUri,
        viewerKind: 'text',
        excerpt: snippet,
        lineHint: lineObj.number,
        anchor: range
          ? { kind: 'text_byte_range', ...range, line_hint: lineObj.number - 1 }
          : textLineAnchor(lineObj.number - 1),
        defaults: {
          defaultNotebookTitle: t('notes.default_notebook'),
          defaultSectionTitle: t('notes.default_section'),
          defaultPageTitle: t('notes.default_page'),
        },
      });
      setExcerptNotice(true);
      window.setTimeout(() => setExcerptNotice(false), 1800);
    } catch {
      setSaveError(t('notes.save_failed'));
    }
  }, [docId, t]);

  const handleViewDiff = useCallback(async () => {
    const view = cmRef.current;
    if (!view || !uriRef.current) return;
    try {
      const res = await editorClient.diffWithDisk({
        draftId,
        content: view.state.doc.toString(),
        encoding: encodingRef.current,
        lineEnding: lineEndingRef.current,
        normalizeLineEndings: normalizeLineEndingsRef.current || undefined,
      });
      setReviewDiff({
        hasChanges: res.has_changes,
        diskMissing: res.disk_missing,
        rows: res.rows,
        truncated: res.truncated,
      });
    } catch (err) {
      const norm = normalizeAppError(err);
      setSaveError(t(appErrorI18nKey(norm), norm.params));
    }
  }, [draftId, t]);

  const cycleIndent = useCallback(() => {
    const order: Array<{ kind: 'spaces' | 'tabs'; size: 2 | 4 }> = [
      { kind: 'spaces', size: 2 },
      { kind: 'spaces', size: 4 },
      { kind: 'tabs', size: 4 },
      { kind: 'tabs', size: 2 },
    ];
    const idx = order.findIndex((o) => o.kind === indentKindRef.current && o.size === tabSizeRef.current);
    const next = order[(idx + 1) % order.length]!;
    setIndentKind(next.kind);
    setTabSize(next.size);
    updateEditorSessionCache(draftId, { indentKind: next.kind, tabSize: next.size });
  }, [draftId]);

  useEffect(() => {
    const view = cmRef.current;
    const comp = indentCompartmentRef.current;
    if (!view || !comp) return;
    view.dispatch({
      effects: comp.reconfigure([
        EditorState.tabSize.of(tabSize),
        indentUnit.of(indentKind === 'tabs' ? '\t' : ' '.repeat(tabSize)),
      ]),
    });
  }, [indentKind, tabSize]);

  useEffect(() => {
    const view = cmRef.current;
    const comp = mdKeymapCompartmentRef.current;
    if (!view || !comp) return;
    const ext = supportsFormatBar
      ? keymap.of([
          { key: 'Mod-b', run: (v) => toggleMarkdownWrap(v, '**') },
          { key: 'Mod-i', run: (v) => toggleMarkdownWrap(v, '*') },
          { key: 'Mod-Shift-x', run: (v) => toggleMarkdownWrap(v, '~~') },
          {
            key: 'Mod-k',
            run: () => {
              setLinkOpenSeq((n) => n + 1);
              return true;
            },
          },
          { key: 'Mod-`', run: (v) => toggleMarkdownWrap(v, '`') },
        ])
      : autoPairs(language);
    view.dispatch({ effects: comp.reconfigure(ext) });
  }, [language, supportsFormatBar]);

  const toggleMdOutline = useCallback(() => {
    setMdOutlineOpen((prev) => {
      const next = !prev;
      if (next && cmRef.current) {
        setMdHeadings(extractMarkdownHeadings(cmRef.current.state.doc.toString()));
      }
      return next;
    });
  }, []);
  useEffect(() => {
    if (language !== 'markdown' || !mdOutlineOpen) {
      setMdHeadings((current) => (current.length ? [] : current));
      return;
    }
    const timer = window.setTimeout(() => {
      const liveView = cmRef.current;
      if (!liveView) return;
      setMdHeadings(extractMarkdownHeadings(liveView.state.doc.toString()));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [docTick, language, mdOutlineOpen]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      setWordWrap((prev) => !prev);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const key = e.key.toLowerCase();
      const targetEl = e.target as HTMLElement | null;
      const inTable = Boolean(targetEl?.closest?.('[data-testid="editor-live-table"]'));
      const marker = e.shiftKey ? (key === 'x' ? '~~' : null) : { b: '**', i: '*', '`': '`' }[key];
      if (inTable && marker && tableCellRef.current) {
        e.preventDefault();
        runInlineFormat((target) => toggleMarkdownWrap(target, marker));
        return;
      }
      if (inTable && cmRef.current && !e.shiftKey) {
        if (key === 'f') {
          e.preventDefault();
          openSearchPanel(cmRef.current);
          return;
        }
        if (key === 'h') {
          e.preventDefault();
          openReplacePanel(cmRef.current);
          return;
        }
        if (key === 'g') {
          e.preventDefault();
          gotoLine(cmRef.current);
          return;
        }
      }
      if (
        !inTable &&
        cmRef.current &&
        !e.shiftKey &&
        (key === 'f' || key === 'h' || key === 'g') &&
        !targetEl?.closest?.('.cm-panel') &&
        !(
          targetEl &&
          ['INPUT', 'TEXTAREA', 'SELECT'].includes(targetEl.tagName) &&
          !targetEl.closest('.cm-content')
        )
      ) {
        e.preventDefault();
        if (key === 'f') openSearchPanel(cmRef.current);
        else if (key === 'h') openReplacePanel(cmRef.current);
        else gotoLine(cmRef.current);
        return;
      }
      if (supportsFormatBarRef.current && key === 'k' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        setLinkOpenSeq((n) => n + 1);
        return;
      }
      if (key === 's') {
        e.preventDefault();
        if (e.shiftKey) void handleSaveAs();
        else void handleSave(false);
      } else if (key === 'p' && !e.shiftKey) {
        e.preventDefault();
        handlePrint();
      } else if (key === 'e' && !e.shiftKey && onExitToReadOnly) {
        e.preventDefault();
        const line = cmRef.current
          ? cmRef.current.state.doc.lineAt(cmRef.current.state.selection.main.head).number
          : cursor.line;
        onExitToReadOnly(savedAnyRef.current, line);
      } else if (key === '=' || key === '+') {
        e.preventDefault();
        setFontSize((s) => Math.min(MAX_FONT_SIZE, s + 1));
      } else if (key === '-') {
        e.preventDefault();
        setFontSize((s) => Math.max(MIN_FONT_SIZE, s - 1));
      } else if (key === '0') {
        e.preventDefault();
        setFontSize(getEditorPrefs().fontSize);
      }
    }
  };

  // Register popover dismiss, global key handler, and Command Palette commands.
  useEffect(() => {
    if (!moreMenuOpen) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setMoreMenuOpen(false);
      return true;
    });
  }, [moreMenuOpen]);

  useEditorCommands({
    docId,
    draftId,
    language,
    locale: i18n.language,
    configKind,
    supportsFormatBar,
    uri,
    cursorLine: cursor.line,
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
  });

  // Only the engine knows the precise byte layout of mixed line endings, BOMs and GB18030.
  const showStoredSize = uri !== null && !missing && !dirty && savedSizeBytes !== undefined;
  return (
    <div
      data-testid="lightweight-text-editor"
      data-lang-loaded={langLoadedId}
      data-supports-format-bar={supportsFormatBar ? 'true' : 'false'}
      onKeyDown={handleKeyDown}
      onPaste={handlePaste}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--ov-bg)] text-[var(--ov-fg)]"
    >
      {!zenMode && (
        <EditorToolbar
          saving={saving}
          dirty={dirty}
          historyDepth={historyDepth}
          wordWrap={wordWrap}
          supportsFormatBar={supportsFormatBar}
          activeFormat={activeFormat}
          inTableCell={inTableCell}
          linkOpenSeq={linkOpenSeq}
          configKind={configKind}
          language={language}
          locale={i18n.language}
          mdOutlineOpen={mdOutlineOpen}
          mdPreviewOpen={mdPreviewOpen}
          excerptNotice={excerptNotice}
          moreMenuWrapRef={moreMenuWrapRef}
          moreMenuOpen={moreMenuOpen}
          autoSave={autoSave}
          uri={uri}
          missing={missing}
          liveFormat={liveFormat}
          showWhitespace={showWhitespace}
          transformsOpen={transformsOpen}
          reopenEncodingOpen={reopenEncodingOpen}
          encoding={encoding}
          encodings={ENCODINGS}
          cursorLine={cursor.line}
          hasReloadedSession={Boolean(onReloadedSession)}
          hasExitToReadOnly={Boolean(onExitToReadOnly)}
          cmRef={cmRef}
          tableCellRef={tableCellRef}
          tabSizeRef={tabSizeRef}
          savedAnyRef={savedAnyRef}
          pendingTableFocusPosRef={pendingTableFocusPosRef}
          setWordWrap={setWordWrap}
          setActiveFormat={setActiveFormat}
          setMdPreviewOpen={setMdPreviewOpen}
          setMoreMenuOpen={setMoreMenuOpen}
          setLiveFormat={setLiveFormat}
          setShowWhitespace={setShowWhitespace}
          setTransformsOpen={setTransformsOpen}
          setReopenEncodingOpen={setReopenEncodingOpen}
          setAutoSave={setAutoSave}
          toggleMdOutline={toggleMdOutline}
          runFormat={runFormat}
          runInlineFormat={runInlineFormat}
          runTransform={runTransform}
          onSave={() => handleSave(false)}
          onSaveAs={() => handleSaveAs()}
          onPrint={handlePrint}
          onFormatJson={handleFormatJson}
          onViewDiff={handleViewDiff}
          onExcerptToCanvas={handleExcerptToCanvas}
          onReopen={handleReopen}
          onExitToReadOnly={onExitToReadOnly}
        />
      )}

      <EditorBanners
        missing={missing}
        diskNotice={diskNotice}
        hasConflict={Boolean(conflict)}
        saving={saving}
        canReloadFromDisk={Boolean(onReloadedSession)}
        clipboardError={clipboardError}
        saveError={saveError}
        onSaveAs={() => void handleSaveAs()}
        onViewDiff={() => void handleViewDiff()}
        onReloadFromDisk={() => void handleReopen(null)}
        onIgnoreDiskNotice={ignoreDiskNotice}
        onClearError={() => (clipboardError ? setClipboardError(null) : setSaveError(null))}
      />

      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {language === 'markdown' && mdOutlineOpen && !zenMode && (
          <aside
            data-testid="editor-md-outline-pane"
            aria-label={t('editor.md_outline')}
            className="flex min-h-0 w-52 shrink-0 flex-col overflow-auto border-e border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)]/60 p-2 text-xs"
          >
            <div className="mb-1.5 px-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--ov-muted)]">
              {t('editor.md_outline')}
            </div>
            {mdHeadings.length === 0 ? (
              <div className="px-1.5 py-2 text-[11px] text-[var(--ov-muted)]">
                {t('editor.md_outline_empty')}
              </div>
            ) : (
              mdHeadings.map((h, idx) => {
                const nextLine = mdHeadings[idx + 1]?.line ?? Infinity;
                const active = cursor.line >= h.line && cursor.line < nextLine;
                return (
                  <button
                    key={`${h.line}-${idx}`}
                    type="button"
                    data-testid="editor-md-outline-item"
                    onClick={() => {
                      const view = cmRef.current;
                      if (!view) return;
                      const clamped = Math.max(1, Math.min(h.line, view.state.doc.lines));
                      const lineObj = view.state.doc.line(clamped);
                      view.dispatch({
                        selection: { anchor: lineObj.from },
                        scrollIntoView: true,
                      });
                      view.focus();
                    }}
                    style={{ paddingInlineStart: `${8 + (h.level - 1) * 10}px` }}
                    className={`my-0.5 min-w-0 truncate rounded px-2 py-1 text-start text-[11px] transition-colors ${
                      active
                        ? 'bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-fg)]'
                        : 'text-[var(--ov-muted)] hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]'
                    }`}
                    title={h.text}
                  >
                    {h.text}
                  </button>
                );
              })
            )}
          </aside>
        )}
        <div
          ref={hostRef}
          onFocus={(e) => {
            const target = e.target as HTMLElement;
            if (target.matches('.ov-cm-fmt-table-input')) {
              tableCellRef.current = target as HTMLInputElement;
              setInTableCell(true);
            } else if (!target.closest('[data-testid="editor-live-table"]')) {
              leaveTableCell();
            }
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const view = cmRef.current;
            const cell = tableCellRef.current;
            const hasSelection = cell
              ? cell.selectionStart !== cell.selectionEnd
              : (view?.state.selection.ranges.some((range) => !range.empty) ?? false);
            setEditorCtxMenu({ x: e.clientX, y: e.clientY, hasSelection });
          }}
          className="min-h-0 min-w-0 flex-1 overflow-hidden"
        />
        {language === 'markdown' && mdPreviewOpen && (
          <MarkdownSplitPreview
            html={mdHtml}
            activeLine={cursor.line}
            docId={docId}
            loading={mdLoading}
            fontSize={fontSize}
            onJumpToLine={jumpToLineNumber}
          />
        )}
      </div>

      {editorCtxMenu && (
        <EditorContextMenu
          menu={editorCtxMenu}
          menuRef={editorCtxMenuRef}
          cmRef={cmRef}
          tableCellRef={tableCellRef}
          historyDepth={historyDepth}
          configKind={configKind}
          uri={uri}
          cursorLine={cursor.line}
          hasExitToReadOnly={Boolean(onExitToReadOnly)}
          savedAnyRef={savedAnyRef}
          onClose={() => setEditorCtxMenu(null)}
          onClipboard={handleClipboard}
          onToggleWrap={() => setWordWrap((prev) => !prev)}
          onFormatJson={handleFormatJson}
          onExcerptToCanvas={handleExcerptToCanvas}
          onSave={() => handleSave(false)}
          onExitToReadOnly={onExitToReadOnly}
        />
      )}

      {configKind && diagnosticsOpen && diagnostics.length > 0 && (
        <div
          data-testid="editor-diagnostics-panel"
          className="flex max-h-36 min-w-0 shrink-0 flex-col overflow-hidden border-t border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)]"
        >
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--ov-border-subtle)] px-3 py-1 text-[11px] font-medium text-[var(--ov-muted)]">
            <span>{t('editor.diag_panel_title')}</span>
            <button
              type="button"
              onClick={() => setDiagnosticsOpen(false)}
              className="ov-btn-ghost h-5 px-1.5 text-[11px]"
            >
              {t('entitlement.close')}
            </button>
          </div>
          <ul className="min-h-0 min-w-0 flex-1 overflow-auto divide-y divide-[var(--ov-border-subtle)]">
            {diagnostics.map((d, idx) => (
              <li key={`${d.code}-${d.line}-${d.column}-${idx}`} className="min-w-0">
                <button
                  type="button"
                  data-testid="editor-diagnostic-item"
                  onClick={() => jumpToDiagnostic(d)}
                  className="flex w-full min-w-0 items-start gap-2 px-3 py-1 text-start text-[11px] hover:bg-[var(--ov-surface)]"
                >
                  <span
                    className={`ov-num shrink-0 font-mono ${
                      d.severity === 'error' ? 'text-[var(--ov-danger)]' : 'text-[var(--ov-log-warn)]'
                    }`}
                  >
                    {d.line}:{d.column}
                  </span>
                  <span className="min-w-0 flex-1 wrap-anywhere text-[var(--ov-fg)]">
                    {diagnosticText(d)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <EditorStatusBar
        cursor={cursor}
        showStoredSize={showStoredSize}
        savedSizeBytes={savedSizeBytes}
        selectionStats={selectionStats}
        inspectedChar={inspectedChar}
        configKind={configKind}
        diagnostics={diagnostics}
        encoding={encoding}
        encodings={ENCODINGS}
        lineEnding={lineEnding}
        lineEndings={LINE_ENDINGS}
        mixedLineEndings={mixedLineEndings}
        indentKind={indentKind}
        tabSize={tabSize}
        language={language}
        highlightOff={highlightOff}
        dirty={dirty}
        onToggleDiagnostics={() => setDiagnosticsOpen((prev) => !prev)}
        onChangeEncoding={(nextEnc) => {
          setEncoding(nextEnc);
          markLayoutChanged({ encoding: nextEnc });
        }}
        onChangeEol={(nextEol) => {
          const wasMixed = mixedLineEndingsRef.current;
          setLineEnding(nextEol);
          setMixedLineEndings(false);
          if (wasMixed) setNormalizeLineEndings(true);
          markLayoutChanged({
            lineEnding: nextEol,
            mixedLineEndings: false,
            normalizeLineEndings: wasMixed || normalizeLineEndingsRef.current,
          });
        }}
        onCycleIndent={cycleIndent}
        onChangeLanguage={(nextLang) => {
          const override = nextLang === detectedLanguage ? null : nextLang;
          languageOverrideRef.current = override;
          setLanguageOverride(override);
          updateEditorSessionCache(draftId, { languageOverride: override });
        }}
      />

      {reviewDiff && !conflict && (
        <EditorConflictModal
          mode="review"
          title={title}
          rows={reviewDiff.rows}
          truncated={reviewDiff.truncated}
          noChanges={!reviewDiff.hasChanges}
          diskMissing={reviewDiff.diskMissing}
          busy={saving}
          onCancel={() => setReviewDiff(null)}
          onSaveNow={() => {
            setReviewDiff(null);
            void handleSave(false);
          }}
          onSaveAs={() => {}}
          onForceOverwrite={() => {}}
        />
      )}

      {conflict && (
        <EditorConflictModal
          title={conflict.title}
          rows={conflict.rows}
          truncated={conflict.truncated}
          busy={saving}
          onCancel={() => setConflict(null)}
          onReloadFromDisk={
            !conflict.targetUri && uriRef.current && onReloadedSession
              ? () => {
                  const target = uriRef.current;
                  if (!target) return;
                  setSaving(true);
                  // The replacement may use a different encoding or BOM than our buffer.
                  void editorClient
                    .openFile({ uri: target, initialLine: cursor.line })
                    .then((fresh) => {
                      clearRecoveryTimer();
                      setConflict(null);
                      onReloadedSession(fresh);
                    })
                    .catch((err) => {
                      const norm = normalizeAppError(err);
                      setSaveError(t(appErrorI18nKey(norm), norm.params));
                    })
                    .finally(() => setSaving(false));
                }
              : undefined
          }
          onSaveAs={() => {
            setConflict(null);
            void handleSaveAs();
          }}
          onForceOverwrite={() => {
            const preset = conflict.targetUri;
            if (preset) void handleSaveAs(preset, true);
            else void handleSave(true);
          }}
        />
      )}
      {printPayload &&
        (printPayload.formatted ? (
          <article
            data-ov-print-root=""
            data-ov-print-doc={docId !== undefined ? String(docId) : undefined}
            data-testid="editor-print-surface"
            data-truncated={printPayload.truncated ? 'true' : 'false'}
            data-formatted-print="true"
            className="hidden min-w-0 max-w-full overflow-hidden text-xs leading-relaxed text-black print:block"
          >
            {renderFormattedPrintLines(printPayload.lines)}
            {printPayload.truncated && (
              <div className="mt-2 text-[10px] text-black/60">
                … ({t('editor.print_truncated', { count: MAX_PRINT_LINES })})
              </div>
            )}
          </article>
        ) : (
          <pre
            data-ov-print-root=""
            data-ov-print-doc={docId !== undefined ? String(docId) : undefined}
            data-testid="editor-print-surface"
            data-truncated={printPayload.truncated ? 'true' : 'false'}
            className={`hidden min-w-0 max-w-full overflow-hidden font-mono text-[10px] leading-snug text-black print:block ${
              wordWrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'
            }`}
          >
            {printPayload.lines.join('\n')}
            {printPayload.truncated ? `\n… (${t('editor.print_truncated', { count: MAX_PRINT_LINES })})` : ''}
          </pre>
        ))}
    </div>
  );
}
