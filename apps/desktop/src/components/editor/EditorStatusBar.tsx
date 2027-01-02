import { useTranslation } from 'react-i18next';
import type { EditorDiagnostic, EditorEncoding, EditorLineEnding } from '../../generated/core';
import { ViewerStatusItems } from '../ShellSlots';
import { ALL_EDITOR_LANGUAGES, resolveLanguageLabel, type EditorLanguageId } from './languageLoader';
import type { EditorSelectionStats, InspectedCodePoint } from './textTransforms';

export interface EditorStatusBarProps {
  cursor: { line: number; col: number; lines: number; bytes: number };
  showStoredSize: boolean;
  savedSizeBytes?: number;
  selectionStats: EditorSelectionStats;
  inspectedChar: InspectedCodePoint | null;
  configKind: string | null;
  diagnostics: EditorDiagnostic[];
  encoding: EditorEncoding;
  encodings: readonly { value: EditorEncoding; label: string }[];
  lineEnding: EditorLineEnding;
  lineEndings: readonly { value: EditorLineEnding; label: string }[];
  mixedLineEndings: boolean;
  indentKind: 'spaces' | 'tabs';
  tabSize: 2 | 4;
  language: EditorLanguageId;
  highlightOff: boolean;
  dirty: boolean;
  onToggleDiagnostics: () => void;
  onChangeEncoding: (enc: EditorEncoding) => void;
  onChangeEol: (eol: EditorLineEnding) => void;
  onCycleIndent: () => void;
  onChangeLanguage: (lang: EditorLanguageId) => void;
}

export function EditorStatusBar({
  cursor,
  showStoredSize,
  savedSizeBytes,
  selectionStats,
  inspectedChar,
  configKind,
  diagnostics,
  encoding,
  encodings,
  lineEnding,
  lineEndings,
  mixedLineEndings,
  indentKind,
  tabSize,
  language,
  highlightOff,
  dirty,
  onToggleDiagnostics,
  onChangeEncoding,
  onChangeEol,
  onCycleIndent,
  onChangeLanguage,
}: EditorStatusBarProps) {
  const { t } = useTranslation('common');
  return (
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
            onClick={onToggleDiagnostics}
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
          onChange={(e) => onChangeEncoding(e.target.value as EditorEncoding)}
          className="h-5 shrink-0 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1 text-[10px] text-[var(--ov-fg)]"
        >
          {encodings.map((enc) => (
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
            onChangeEol(raw as EditorLineEnding);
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
                eol: lineEndings.find((item) => item.value === lineEnding)?.label ?? 'LF',
              })}
            </option>
          )}
          {lineEndings.map((eol) => (
            <option key={eol.value} value={eol.value}>
              {eol.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          data-testid="editor-indent-btn"
          aria-label={t('editor.indent_toggle')}
          onClick={onCycleIndent}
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
          onChange={(e) => onChangeLanguage(e.target.value as EditorLanguageId)}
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
  );
}
