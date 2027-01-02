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
  copyLineDown,
  defaultKeymap,
  deleteLine,
  history,
  historyKeymap,
  indentWithTab,
  moveLineDown,
  moveLineUp,
  redo,
  redoDepth,
  selectAll,
  toggleComment,
  undo,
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
import { ContextMenu } from '../ContextMenu';
import { ViewerStatusItems } from '../ShellSlots';
import { ViewerMoreMenu } from '../ViewerMoreMenu';
import { getEditorPrefs, usePhase2Prefs } from '../../services/phase2Prefs';
import { registerViewportFitController } from '../../utils/viewportFitRegistry';
import { contributeViewerCommands } from '../../utils/commandRegistry';
import { DISMISS_PRIORITY, registerDismissible, registerDocumentKeyHandler } from '../../utils/shortcut';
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
import { EditorFormatBar } from './EditorFormatBar';
import { editorBytes } from './editorBytes';
import { createLiveFormatExtension, parseGfmTables, type LiveFormatLabels } from './liveFormatExtension';
import {
  createEditorSearchExtension,
  openReplacePanel,
  type EditorSearchLabels,
} from './editorSearchPanel';
import {
  ALL_EDITOR_LANGUAGES,
  type EditorLanguageId,
  loadLanguageExtension,
  omniHighlightStyle,
  resolveConfigKindForLanguage,
  resolveEditorLanguage,
  resolveLanguageLabel,
} from './languageLoader';
import { MarkdownSplitPreview } from './MarkdownSplitPreview';
import {
  clearMarkdownFormatting,
  detectActiveMarkdownFormat,
  extractMarkdownHeadings,
  findBalancedMarkdownLinks,
  findMarkdownLinkAtSelection,
  handleFormattedEnter,
  indentEditorLines,
  insertMarkdownLinkWithValues,
  insertMarkdownTableWithPos,
  outdentEditorLines,
  removeMarkdownLinkAt,
  runInTableCell,
  setMarkdownBlockStyle,
  tableCellState,
  toggleMarkdownList,
  toggleMarkdownWrap,
  type ActiveMarkdownFormat,
  type EditTarget,
  type MarkdownHeadingItem,
} from './markdownHelpers';
import {
  computeSelectionStats,
  convertCase,
  convertIndentation,
  deduplicateLines,
  insertFormattedTimestamp,
  inspectSelectedCodePoint,
  joinLines,
  removeEmptyLines,
  saveHygieneChanges,
  sortLines,
  trimTrailingWhitespace,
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

function editorPhrases(t: (key: string) => string): Record<string, string> {
  return {
    Find: t('editor.cm_find'),
    Replace: t('editor.cm_replace'),
    next: t('editor.cm_next'),
    previous: t('editor.cm_previous'),
    all: t('editor.cm_all'),
    'match case': t('editor.cm_match_case'),
    'by word': t('editor.cm_by_word'),
    regexp: t('editor.cm_regexp'),
    replace: t('editor.cm_replace'),
    'replace all': t('editor.cm_replace_all'),
    close: t('editor.cm_close'),
    'current match': t('editor.cm_current_match'),
    'on line': t('editor.cm_on_line'),
    'replaced $ matches': t('editor.cm_replaced_matches'),
    'replaced match on line $': t('editor.cm_replaced_on_line'),
    'Go to line': t('editor.cm_goto_line'),
    go: t('editor.cm_go'),
  };
}

function hasPhrases(state: EditorState, wanted: Record<string, string>): boolean {
  const current = state.facet(EditorState.phrases)[0];
  return Boolean(current) && Object.keys(wanted).every((key) => current![key] === wanted[key]);
}

const RE_HAS_RICH_MARKDOWN =
  /(?:^[ \t]*(?:#{1,6}[ \t]+|[-*+][ \t]+\[[ xX]\][ \t]+|[-*+][ \t]+|\d+[.)][ \t]+|>[ \t]?|\|[^\n]+\|)|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\[[^\]]+\]\([^)\s]+\))/m;

function renderPrintInline(text: string): React.ReactNode {
  const links = findBalancedMarkdownLinks(text);
  if (links.length > 0) {
    const parts: React.ReactNode[] = [];
    let cursor = 0;
    links.forEach((link, idx) => {
      if (link.start > cursor) {
        parts.push(<span key={`t-${idx}`}>{renderPrintInline(text.slice(cursor, link.start))}</span>);
      }
      parts.push(
        <span key={`l-${idx}`} className="underline">
          {link.label}
        </span>,
      );
      cursor = link.end;
    });
    if (cursor < text.length) {
      parts.push(<span key="tail">{renderPrintInline(text.slice(cursor))}</span>);
    }
    return parts;
  }
  const re = /\*\*\*([^*\n]+)\*\*\*|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|(?<!\*)\*(?!\s)([^*\n]*?[^\s*])\*(?!\*)|`([^`\n]+)`/g;
  const out: React.ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(<strong key={k++}><em>{m[1]}</em></strong>);
    else if (m[2]) out.push(<strong key={k++}>{m[2]}</strong>);
    else if (m[3]) out.push(<del key={k++}>{m[3]}</del>);
    else if (m[4]) out.push(<em key={k++}>{m[4]}</em>);
    else if (m[5]) out.push(<code key={k++} className="rounded bg-black/5 px-1 font-mono">{m[5]}</code>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out.length === 1 ? out[0] : out;
}

function renderFormattedPrintLines(lines: string[]): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const sepRe = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
  const splitCells = (row: string) =>
    row
      .trim()
      .replace(/^\|/, '')
      .replace(/(?<!\\)\|$/, '')
      .split(/(?<!\\)\|/)
      .map((c) => c.trim().replace(/\\\|/g, '|'));

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    // GFM Table block
    if (i + 1 < lines.length && line.includes('|') && sepRe.test(lines[i + 1]!)) {
      const headers = splitCells(line);
      const bodyRows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim() !== '') {
        bodyRows.push(splitCells(lines[i]!));
        i += 1;
      }
      nodes.push(
        <table key={`tbl-${i}`} className="my-2 w-full border-collapse text-xs">
          <thead>
            <tr>
              {headers.map((h, ci) => (
                <th key={ci} className="border border-black/30 bg-black/5 px-2 py-1 text-start font-semibold">
                  {renderPrintInline(h)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {bodyRows.map((row, ri) => (
              <tr key={ri}>
                {headers.map((_, ci) => (
                  <td key={ci} className="border border-black/25 px-2 py-1">
                    {renderPrintInline(row[ci] ?? '')}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      );
      continue;
    }

    const hMatch = /^[ \t]*(#{1,6})[ \t]+(.*)$/.exec(line);
    if (hMatch) {
      const lvl = hMatch[1]!.length;
      const cls =
        lvl === 1
          ? 'mt-3 mb-1 text-lg font-bold'
          : lvl === 2
            ? 'mt-2.5 mb-1 text-base font-bold'
            : 'mt-2 mb-0.5 text-sm font-semibold';
      nodes.push(<div key={`h-${i}`} className={cls}>{renderPrintInline(hMatch[2]!)}</div>);
      i += 1;
      continue;
    }

    const taskMatch = /^([ \t]*)[-*+][ \t]+\[([ xX])\][ \t]+(.*)$/.exec(line);
    if (taskMatch) {
      const done = taskMatch[2]!.toLowerCase() === 'x';
      nodes.push(
        <div key={`t-${i}`} className={done ? 'line-through opacity-70' : ''}>
          {done ? '☑ ' : '☐ '}
          {renderPrintInline(taskMatch[3]!)}
        </div>,
      );
      i += 1;
      continue;
    }

    const bulletMatch = /^([ \t]*)[-*+][ \t]+(.*)$/.exec(line);
    if (bulletMatch) {
      nodes.push(<div key={`b-${i}`}>• {renderPrintInline(bulletMatch[2]!)}</div>);
      i += 1;
      continue;
    }

    const quoteMatch = /^[ \t]*>[ \t]?(.*)$/.exec(line);
    if (quoteMatch) {
      nodes.push(
        <div key={`q-${i}`} className="border-s-2 border-black/40 ps-2 italic text-black/80">
          {renderPrintInline(quoteMatch[1]!)}
        </div>,
      );
      i += 1;
      continue;
    }

    nodes.push(
      <div key={`p-${i}`} className="min-h-[1.2em] whitespace-pre-wrap">
        {renderPrintInline(line)}
      </div>,
    );
    i += 1;
  }
  return nodes;
}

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

  const persist = useCallback(
    async (targetUri: string | null, forceOverwrite: boolean, automatic = false): Promise<boolean> => {
      const entry = getEditorSessionCache(draftId);
      if (!entry || entry.saving) return false;
      const originalUri = entry.uri;
      const originalMissing = entry.missing;
      entry.saving = true;
      setSaving(true);
      setSaveError(null);
      try {
        const hygienePrefs = getEditorPrefs();
        const view = cmRef.current;
        if (
          view &&
          (hygienePrefs.trimTrailingWhitespaceOnSave || hygienePrefs.ensureFinalNewline)
        ) {
          const changes = saveHygieneChanges(
            view.state.doc,
            {
              trimTrailingWhitespace: hygienePrefs.trimTrailingWhitespaceOnSave,
              ensureFinalNewline: hygienePrefs.ensureFinalNewline,
            },
            automatic ? view.state.selection.ranges.map((range) => range.head) : [],
          );
          if (changes.length > 0) view.dispatch({ changes, userEvent: 'input.saveHygiene' });
        }
        const revision = entry.revision;
        const savedDoc = cmRef.current?.state.doc ?? null;
        const request = {
          draftId,
          content: currentContent(),
          encoding: encodingRef.current,
          lineEnding: lineEndingRef.current,
          forceOverwrite,
          normalizeLineEndings: normalizeLineEndingsRef.current || undefined,
        };
        if (entry.recoveryWrite) await entry.recoveryWrite;
        const res = targetUri
          ? await editorClient.saveAs({ ...request, targetUri })
          : await editorClient.save(request);
        if (entry !== getEditorSessionCache(draftId) || originalUri !== entry.uri ||
            originalMissing !== entry.missing) return false;
        if (res.status === 'conflict') {
          setConflict({
            targetUri: targetUri ? res.uri : null,
            title: res.title,
            rows: res.conflict_diff,
            truncated: res.conflict_truncated,
          });
          return false;
        }
        // Acknowledging an older snapshot must not dismiss a newer dirty guard.
        const clean = revision === entry.revision;
        entry.diskBaseline = res.baseline;
        if (originalUri && res.uri !== originalUri) entry.diskUnwatched = true;
        clearDiskNotice();
        if (clean) clearRecoveryTimer();
        else scheduleDraftRecovery(draftId);
        const stillMixed =
          mixedLineEndingsRef.current &&
          !normalizeLineEndingsRef.current &&
          cleanBaselineRef.current?.lineEnding === request.lineEnding;
        mixedLineEndingsRef.current = stillMixed;
        setMixedLineEndings(stillMixed);
        if (!stillMixed) {
          normalizeLineEndingsRef.current = false;
          setNormalizeLineEndings(false);
        }
        const nextBaseline = savedDoc
          ? {
              doc: savedDoc,
              encoding: request.encoding,
              lineEnding: request.lineEnding,
              mixedLineEndings: stillMixed,
            }
          : null;
        cleanBaselineRef.current = nextBaseline;
        setConflict(null);
        setUri(res.uri);
        setTitle(res.title);
        if (languageOverrideRef.current && resolveEditorLanguage(res.title) === languageOverrideRef.current) {
          languageOverrideRef.current = null;
          setLanguageOverride(null);
        }
        setMissing(false);
        setDirty(!clean);
        dirtyRef.current = !clean;
        savedAnyRef.current = true;
        updateEditorSessionCache(draftId, {
          uri: res.uri,
          title: res.title,
          ...(clean ? { content: request.content } : {}),
          missing: false,
          mixedLineEndings: stillMixed,
          normalizeLineEndings: normalizeLineEndingsRef.current,
          dirty: !clean,
          savedAny: true,
          cleanBaseline: nextBaseline,
          languageOverride: languageOverrideRef.current,
        });
        notifyDirtyGuardChanged();
        entry.onSavedUri?.(res.uri, res.title, res.size_bytes);
        // The tab was left and reopened meanwhile: another instance shows this draft now.
        if (view !== cmRef.current) entry.mountedSyncSaved?.();
        return clean;
      } catch (err) {
        const norm = normalizeAppError(err);
        setSaveError(norm.params.reason === 'file_too_large'
          ? t('editor.save_too_large')
          : t(appErrorI18nKey(norm), norm.params));
        return false;
      } finally {
        entry.saving = false;
        setSaving(false);
      }
    },
    [clearDiskNotice, clearRecoveryTimer, currentContent, draftId, t],
  );

  const handleSaveAs = useCallback(
    async (presetUri?: string, forceOverwrite = false): Promise<boolean> => {
      const view = cmRef.current;
      if (!view) return false;
      try {
        let suggestedName = titleRef.current;
        if (!uriRef.current && languageOverrideRef.current) {
          const ext = LANGUAGE_DEFAULT_EXT[languageOverrideRef.current];
          if (ext) {
            const dot = suggestedName.lastIndexOf('.');
            const stem = dot > 0 ? suggestedName.slice(0, dot) : suggestedName;
            suggestedName = `${stem}.${ext}`;
          }
        }
        const targetUri = presetUri ?? (await editorClient.pickSaveUri(suggestedName));
        // A detached editor can no longer supply the buffer or acknowledge the save.
        if (!targetUri || view !== cmRef.current) return false;
        return persist(targetUri, forceOverwrite);
      } catch (err) {
        const norm = normalizeAppError(err);
        if (view === cmRef.current) setSaveError(t(appErrorI18nKey(norm), norm.params));
        return false;
      }
    },
    [persist, t],
  );

  const handleSave = useCallback(
    (forceOverwrite = false, automatic = false): Promise<boolean> =>
      !uriRef.current || missingRef.current ? handleSaveAs() : persist(null, forceOverwrite, automatic),
    [handleSaveAs, persist],
  );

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

  useEffect(() => {
    if (docId === undefined) return;
    return registerViewportFitController(docId, {
      zoomIn: () => setFontSize((s) => Math.min(MAX_FONT_SIZE, s + 1)),
      zoomOut: () => setFontSize((s) => Math.max(MIN_FONT_SIZE, s - 1)),
      resetZoom: () => setFontSize(getEditorPrefs().fontSize),
      getZoomLabel: () => `${Math.round((fontSize / getEditorPrefs().fontSize) * 100)}%`,
      toggleFind: () => {
        if (cmRef.current) openSearchPanel(cmRef.current);
      },
      print: handlePrint,
    });
  }, [docId, fontSize, handlePrint]);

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
            : cursor.line;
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
        run: () => runTransform((v) => insertFormattedTimestamp(v, i18n.language)),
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
        run: () => runTransform((v) => sortLines(v, 'asc', i18n.language)),
      },
      {
        id: 'editor.transform_sort_desc',
        label: t('editor.transform_sort_desc'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => sortLines(v, 'desc', i18n.language)),
      },
      {
        id: 'editor.transform_sort_numeric',
        label: t('editor.transform_sort_numeric'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => sortLines(v, 'numeric', i18n.language)),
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
        run: () => runTransform((v) => convertCase(v, 'upper', i18n.language)),
      },
      {
        id: 'editor.transform_lower',
        label: t('editor.transform_lower'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => convertCase(v, 'lower', i18n.language)),
      },
      {
        id: 'editor.transform_title',
        label: t('editor.transform_title'),
        group: t('shortcuts.group_editor'),
        run: () => runTransform((v) => convertCase(v, 'title', i18n.language)),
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
  }, [configKind, docId, draftId, handleExcerptToCanvas, handleFormatJson, handlePrint, handleSave, handleSaveAs, handleViewDiff, i18n.language, language, onExitToReadOnly, runInlineFormat, runTransform, supportsFormatBar, t, uri]);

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
            onClick={() => void handleSave(false)}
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
                onClick={() => void handleFormatJson(false)}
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
                void handleSaveAs();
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
                handlePrint();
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
                  void handleFormatJson(true);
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
                  void handleViewDiff();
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
                  void handleExcerptToCanvas();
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
                    ['sort-asc', t('editor.transform_sort_asc'), (v: EditorView) => sortLines(v, 'asc', i18n.language)],
                    ['sort-desc', t('editor.transform_sort_desc'), (v: EditorView) => sortLines(v, 'desc', i18n.language)],
                    ['sort-numeric', t('editor.transform_sort_numeric'), (v: EditorView) => sortLines(v, 'numeric', i18n.language)],
                    ['dedupe', t('editor.transform_dedupe'), (v: EditorView) => deduplicateLines(v)],
                    ['remove-empty', t('editor.transform_remove_empty'), (v: EditorView) => removeEmptyLines(v)],
                    ['trim-ws', t('editor.transform_trim_ws'), (v: EditorView) => trimTrailingWhitespace(v)],
                    ['join-lines', t('editor.transform_join_lines'), (v: EditorView) => joinLines(v)],
                    ['upper', t('editor.transform_upper'), (v: EditorView) => convertCase(v, 'upper', i18n.language)],
                    ['lower', t('editor.transform_lower'), (v: EditorView) => convertCase(v, 'lower', i18n.language)],
                    ['title', t('editor.transform_title'), (v: EditorView) => convertCase(v, 'title', i18n.language)],
                    ['indent-spaces', t('editor.transform_indent_spaces'), (v: EditorView) => convertIndentation(v, 'spaces', tabSizeRef.current)],
                    ['indent-tabs', t('editor.transform_indent_tabs'), (v: EditorView) => convertIndentation(v, 'tabs', tabSizeRef.current)],
                    ['insert-timestamp', t('editor.insert_timestamp'), (v: EditorView) => insertFormattedTimestamp(v, i18n.language)],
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
            {uri && !missing && onReloadedSession && (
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
                    {ENCODINGS.map((enc) => (
                      <button
                        key={enc.value}
                        type="button"
                        role="menuitem"
                        data-testid={`editor-reopen-enc-${enc.value}`}
                        disabled={saving}
                        onClick={() => void handleReopen(enc.value)}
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

          {onExitToReadOnly && (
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
                    : cursor.line;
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
      )}

      {missing && (
        <div
          role="alert"
          data-testid="editor-missing-banner"
          className="flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-log-error-bg)] px-3 py-1.5 text-xs text-[var(--ov-danger)]"
        >
          <span className="min-w-0 wrap-anywhere">{t('editor.missing_banner')}</span>
          <button
            type="button"
            onClick={() => void handleSaveAs()}
            className="ov-btn-ghost h-6 shrink-0 px-2"
          >
            {t('editor.save_as')}
          </button>
        </div>
      )}

      {diskNotice && !missing && !conflict && (
        <div
          role="status"
          data-testid="editor-disk-notice"
          data-change-kind={diskNotice}
          className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]"
        >
          <span className="min-w-0 flex-1 wrap-anywhere">{t(`external_change.${diskNotice}`)}</span>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {diskNotice === 'missing' ? (
              <button
                type="button"
                data-testid="editor-disk-save-as"
                disabled={saving}
                onClick={() => void handleSaveAs()}
                className="ov-btn-ghost h-6 min-w-0 px-2"
              >
                {t('editor.save_as')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  data-testid="editor-disk-compare"
                  onClick={() => void handleViewDiff()}
                  className="ov-btn-ghost h-6 min-w-0 px-2"
                >
                  {t('editor.diff_review_title')}
                </button>
                {onReloadedSession && (
                  <button
                    type="button"
                    data-testid="editor-disk-reload"
                    disabled={saving}
                    onClick={() => void handleReopen(null)}
                    className="ov-btn-ghost h-6 min-w-0 px-2"
                  >
                    {t('external_change.reload')}
                  </button>
                )}
              </>
            )}
            <button
              type="button"
              data-testid="editor-disk-ignore"
              onClick={ignoreDiskNotice}
              className="ov-btn-ghost h-6 min-w-0 px-2"
            >
              {t('external_change.ignore')}
            </button>
          </div>
        </div>
      )}

      {(clipboardError || saveError) && (
        <div
          role="alert"
          data-testid="editor-save-error"
          className="flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-log-error-bg)] px-3 py-1.5 text-xs text-[var(--ov-danger)]"
        >
          <span className="min-w-0 wrap-anywhere">{clipboardError ? t(`editor.${clipboardError}`) : saveError}</span>
          <button
            type="button"
            onClick={() => clipboardError ? setClipboardError(null) : setSaveError(null)}
            className="ov-btn-ghost h-6 shrink-0 px-2"
          >
            {t('entitlement.close')}
          </button>
        </div>
      )}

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
        <ContextMenu
          menuRef={editorCtxMenuRef}
          x={editorCtxMenu.x}
          y={editorCtxMenu.y}
          testId="editor-context-menu"
          onClose={() => setEditorCtxMenu(null)}
        >
          <button
            type="button"
            role="menuitem"
            data-testid="editor-ctx-undo"
            disabled={historyDepth.undo === 0}
            onClick={() => {
              setEditorCtxMenu(null);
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
              setEditorCtxMenu(null);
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
            disabled={!editorCtxMenu.hasSelection}
            onClick={() => void handleClipboard('cut')}
            className="ov-menu-item justify-between gap-3"
          >
            <span>{t('editor.ctx_cut')}</span>
            <kbd className="ov-kbd shrink-0">Ctrl+X</kbd>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="editor-ctx-copy"
            disabled={!editorCtxMenu.hasSelection}
            onClick={() => void handleClipboard('copy')}
            className="ov-menu-item justify-between gap-3"
          >
            <span>{t('editor.ctx_copy')}</span>
            <kbd className="ov-kbd shrink-0">Ctrl+C</kbd>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="editor-ctx-paste"
            onClick={() => void handleClipboard('paste')}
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
              setEditorCtxMenu(null);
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
              setEditorCtxMenu(null);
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
              setEditorCtxMenu(null);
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
              setEditorCtxMenu(null);
              setWordWrap((prev) => !prev);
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
                setEditorCtxMenu(null);
                void handleFormatJson(false);
              }}
              className="ov-menu-item"
            >
              {t('editor.json_format')}
            </button>
          )}
          {uri && editorCtxMenu.hasSelection && (
            <button
              type="button"
              role="menuitem"
              data-testid="editor-ctx-excerpt"
              onClick={() => {
                setEditorCtxMenu(null);
                void handleExcerptToCanvas();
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
              setEditorCtxMenu(null);
              void handleSave(false);
            }}
            className="ov-menu-item justify-between gap-3"
          >
            <span>{t('editor.save')}</span>
            <kbd className="ov-kbd shrink-0">Ctrl+S</kbd>
          </button>
          {onExitToReadOnly && (
            <button
              type="button"
              role="menuitem"
              data-testid="editor-ctx-exit"
              onClick={() => {
                setEditorCtxMenu(null);
                onExitToReadOnly(savedAnyRef.current, cursor.line);
              }}
              className="ov-menu-item justify-between gap-3"
            >
              <span>{t('editor.back_to_read')}</span>
              <kbd className="ov-kbd shrink-0">Ctrl+E</kbd>
            </button>
          )}
        </ContextMenu>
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

      <ViewerStatusItems>
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="ov-num truncate"
            data-testid="editor-cursor-info"
            title={t(showStoredSize ? 'editor.file_size_hint' : 'editor.buffer_size_hint')}
          >
            {t('editor.cursor_pos', {
              line: cursor.line,
              col: cursor.col,
              lines: cursor.lines,
              bytes: showStoredSize ? savedSizeBytes : cursor.bytes,
            })}
          </span>
          {(selectionStats.hasSelection || selectionStats.cursorCount > 1) && (
            <span
              data-testid="editor-selection-stats"
              className="ov-num min-w-0 truncate text-[11px] text-[var(--ov-muted)]"
            >
              {selectionStats.hasSelection
                ? selectionStats.words !== null
                  ? t('editor.selection_stats', {
                      chars: selectionStats.chars,
                      words: selectionStats.words,
                      lines: selectionStats.lines,
                    })
                  : t('editor.selection_stats_large', {
                      chars: selectionStats.chars,
                      lines: selectionStats.lines,
                    })
                : ''}
              {selectionStats.hasSelection && selectionStats.cursorCount > 1 ? ' · ' : ''}
              {selectionStats.cursorCount > 1
                ? t('editor.multi_cursors', { count: selectionStats.cursorCount })
                : ''}
            </span>
          )}
          {inspectedChar && (
            <span
              data-testid="editor-char-inspector"
              className="ov-num shrink-0 rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]"
              title={`${inspectedChar.codePointHex} · UTF-8: ${inspectedChar.utf8Hex}`}
            >
              {inspectedChar.codePointHex} · UTF-8: {inspectedChar.utf8Hex}
            </span>
          )}
          {configKind && (
            <button
              type="button"
              data-testid="editor-diagnostics-pill"
              disabled={diagnostics.length === 0}
              onClick={() => setDiagnosticsOpen((prev) => !prev)}
              className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] ${
                diagnostics.length > 0
                  ? 'cursor-pointer bg-[var(--ov-log-error-bg)] text-[var(--ov-danger)]'
                  : 'cursor-default text-[var(--ov-muted)]'
              }`}
            >
              {diagnostics.length > 0
                ? t('editor.diag_issues', { count: diagnostics.length })
                : t('editor.diag_ok')}
            </button>
          )}
        </div>
        <div className="flex min-w-0 shrink-0 flex-nowrap items-center gap-1.5">
          <select
            aria-label={t('editor.encoding')}
            title={t('editor.encoding_convert_hint')}
            data-testid="editor-encoding-select"
            value={encoding}
            onChange={(e) => {
              const nextEnc = e.target.value as EditorEncoding;
              setEncoding(nextEnc);
              markLayoutChanged({ encoding: nextEnc });
            }}
            className="h-5 shrink-0 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1 text-[10px] text-[var(--ov-fg)]"
          >
            {ENCODINGS.map((enc) => (
              <option key={enc.value} value={enc.value}>
                {enc.label}
              </option>
            ))}
          </select>
          <select
            aria-label={t('editor.line_ending')}
            data-testid="editor-eol-select"
            data-mixed-eol={mixedLineEndings ? 'true' : 'false'}
            value={mixedLineEndings ? '__mixed__' : lineEnding}
            onChange={(e) => {
              const raw = e.target.value;
              if (raw === '__mixed__') return;
              const nextEol = raw as EditorLineEnding;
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
            className={`h-5 shrink-0 rounded border px-1 text-[10px] ${
              mixedLineEndings
                ? 'border-[var(--ov-log-warn)] bg-[var(--ov-surface)] text-[var(--ov-log-warn)]'
                : 'border-[var(--ov-border)] bg-[var(--ov-surface)] text-[var(--ov-fg)]'
            }`}
          >
            {mixedLineEndings && (
              <option value="__mixed__">
                {t('editor.eol_mixed', {
                  eol: LINE_ENDINGS.find((item) => item.value === lineEnding)?.label ?? 'LF',
                })}
              </option>
            )}
            {LINE_ENDINGS.map((eol) => (
              <option key={eol.value} value={eol.value}>
                {eol.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            data-testid="editor-indent-btn"
            aria-label={t('editor.indent_toggle')}
            onClick={cycleIndent}
            className="ov-num hidden shrink-0 rounded px-1 py-0.5 text-[10px] text-[var(--ov-muted)] hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)] sm:inline-block"
          >
            {indentKind === 'tabs'
              ? t('editor.indent_tabs_count', { count: tabSize })
              : t('editor.indent_spaces_count', { count: tabSize })}
          </button>
          <select
            aria-label={t('editor.language')}
            title={highlightOff ? t('editor.highlight_off_hint') : undefined}
            data-highlight={highlightOff ? 'off' : undefined}
            data-testid="editor-language-badge"
            value={language}
            onChange={(e) => {
              const nextLang = e.target.value as EditorLanguageId;
              const override = nextLang === detectedLanguage ? null : nextLang;
              languageOverrideRef.current = override;
              setLanguageOverride(override);
              updateEditorSessionCache(draftId, { languageOverride: override });
            }}
            className="h-5 shrink-0 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1 text-[10px] text-[var(--ov-fg)]"
          >
            {ALL_EDITOR_LANGUAGES.map((langId) => (
              <option key={langId} value={langId}>
                {resolveLanguageLabel(langId, t('editor.lang_plain'))}
              </option>
            ))}
          </select>
          <span className="shrink-0">{dirty ? t('editor.unsaved') : t('editor.saved')}</span>
        </div>
      </ViewerStatusItems>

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
