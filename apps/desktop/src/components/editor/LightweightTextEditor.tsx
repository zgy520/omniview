import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EditorState } from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import {
  defaultKeymap,
  history,
  historyKeymap,
  redo,
  undo,
} from '@codemirror/commands';
import { bracketMatching, foldGutter, foldKeymap } from '@codemirror/language';
import { openSearchPanel, searchKeymap } from '@codemirror/search';
import type {
  EditorDiffRow,
  EditorEncoding,
  EditorLineEnding,
} from '../../generated/core';
import { editorClient } from '../../services/editorClient';
import { subscribeResourceMutated } from '../../services/resourceMutationBus';
import {
  notifyDirtyGuardChanged,
  registerDirtyGuard,
} from '../../utils/dirtyGuardRegistry';
import {
  relocateUriOnMutation,
  uriMatchesMutation,
} from '../explorer/directoryUri';
import { EditorConflictModal } from './EditorConflictModal';

export interface LightweightEditorProps {
  viewId: string;
  draftId: string;
  initialUri: string | null;
  initialTitle: string;
  initialContent: string;
  initialEncoding: EditorEncoding;
  initialLineEnding: EditorLineEnding;
  initialLine?: number | null;
  initialDirty?: boolean;
  onExitToReadOnly?: (saved: boolean) => void;
  onSavedUri?: (uri: string, title: string, sizeBytes: number) => void;
}

const RECOVERY_DEBOUNCE_MS = 2500;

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
    borderRight: '1px solid var(--ov-border-subtle)',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--ov-surface)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--ov-surface)',
    color: 'var(--ov-fg)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--ov-fg)',
  },
  '&.cm-focused .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--ov-accent-soft)',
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
  draftId,
  initialUri,
  initialTitle,
  initialContent,
  initialEncoding,
  initialLineEnding,
  initialLine,
  initialDirty = false,
  onExitToReadOnly,
  onSavedUri,
}: LightweightEditorProps) {
  const { t } = useTranslation('common');
  const hostRef = useRef<HTMLDivElement | null>(null);
  const cmRef = useRef<EditorView | null>(null);

  const [uri, setUri] = useState<string | null>(initialUri);
  const [title, setTitle] = useState(initialTitle);
  const [encoding, setEncoding] = useState<EditorEncoding>(initialEncoding);
  const [lineEnding, setLineEnding] = useState<EditorLineEnding>(initialLineEnding);
  const [dirty, setDirty] = useState(initialDirty);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [cursor, setCursor] = useState({ line: initialLine ?? 1, col: 1, lines: 1, bytes: initialContent.length });
  const [conflict, setConflict] = useState<{
    targetUri: string | null;
    rows: EditorDiffRow[];
    truncated: boolean;
  } | null>(null);

  const uriRef = useRef(uri);
  uriRef.current = uri;
  const titleRef = useRef(title);
  titleRef.current = title;
  const encodingRef = useRef(encoding);
  encodingRef.current = encoding;
  const lineEndingRef = useRef(lineEnding);
  lineEndingRef.current = lineEnding;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const savedAnyRef = useRef(false);
  const recoveryTimerRef = useRef<number | null>(null);
  const encoder = useMemo(() => new TextEncoder(), []);

  const currentContent = useCallback((): string => {
    return cmRef.current?.state.doc.toString() ?? initialContent;
  }, [initialContent]);

  const clearRecoveryTimer = useCallback(() => {
    if (recoveryTimerRef.current !== null) {
      window.clearTimeout(recoveryTimerRef.current);
      recoveryTimerRef.current = null;
    }
  }, []);

  const scheduleRecovery = useCallback(() => {
    clearRecoveryTimer();
    recoveryTimerRef.current = window.setTimeout(() => {
      recoveryTimerRef.current = null;
      if (!dirtyRef.current) return;
      void editorClient
        .writeRecovery({
          draftId,
          uri: uriRef.current,
          title: titleRef.current,
          content: currentContent(),
          encoding: encodingRef.current,
          lineEnding: lineEndingRef.current,
        })
        .catch(() => {});
    }, RECOVERY_DEBOUNCE_MS);
  }, [clearRecoveryTimer, currentContent, draftId]);

  const handleSaveAs = useCallback(
    async (presetUri?: string, forceOverwrite = false): Promise<boolean> => {
      const targetUri = presetUri ?? (await editorClient.pickSaveUri(titleRef.current));
      if (!targetUri) return false;
      setSaving(true);
      setSaveError(null);
      try {
        const res = await editorClient.saveAs({
          draftId,
          targetUri,
          content: currentContent(),
          encoding: encodingRef.current,
          lineEnding: lineEndingRef.current,
          forceOverwrite,
        });
        if (res.status === 'conflict') {
          setConflict({
            targetUri: res.uri,
            rows: res.conflict_diff,
            truncated: res.conflict_truncated,
          });
          return false;
        }
        clearRecoveryTimer();
        setConflict(null);
        setUri(res.uri);
        setTitle(res.title);
        setMissing(false);
        setDirty(false);
        dirtyRef.current = false;
        savedAnyRef.current = true;
        notifyDirtyGuardChanged();
        onSavedUri?.(res.uri, res.title, res.size_bytes);
        return true;
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : t('explorer.fs_err_generic'));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [clearRecoveryTimer, currentContent, draftId, onSavedUri, t],
  );

  const handleSave = useCallback(
    async (forceOverwrite = false): Promise<boolean> => {
      if (!uriRef.current) {
        return handleSaveAs(undefined, forceOverwrite);
      }
      setSaving(true);
      setSaveError(null);
      try {
        const res = await editorClient.save({
          draftId,
          content: currentContent(),
          encoding: encodingRef.current,
          lineEnding: lineEndingRef.current,
          forceOverwrite,
        });
        if (res.status === 'conflict') {
          setConflict({
            targetUri: null,
            rows: res.conflict_diff,
            truncated: res.conflict_truncated,
          });
          return false;
        }
        clearRecoveryTimer();
        setConflict(null);
        setMissing(false);
        setDirty(false);
        dirtyRef.current = false;
        savedAnyRef.current = true;
        notifyDirtyGuardChanged();
        onSavedUri?.(res.uri, res.title, res.size_bytes);
        return true;
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : t('explorer.fs_err_generic'));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [clearRecoveryTimer, currentContent, draftId, handleSaveAs, onSavedUri, t],
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const state = EditorState.create({
      doc: initialContent,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        bracketMatching(),
        foldGutter(),
        drawSelection(),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, ...foldKeymap]),
        editorTheme,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            if (!dirtyRef.current) {
              dirtyRef.current = true;
              setDirty(true);
              notifyDirtyGuardChanged();
            }
            scheduleRecovery();
          }
          if (update.docChanged || update.selectionSet) {
            const head = update.state.selection.main.head;
            const lineInfo = update.state.doc.lineAt(head);
            setCursor({
              line: lineInfo.number,
              col: head - lineInfo.from + 1,
              lines: update.state.doc.lines,
              bytes: encoder.encode(update.state.doc.toString()).byteLength,
            });
          }
        }),
      ],
    });
    const view = new EditorView({ state, parent: host });
    cmRef.current = view;
    if (initialLine && initialLine > 1) {
      const clamped = Math.min(initialLine, state.doc.lines);
      const lineObj = state.doc.line(clamped);
      view.dispatch({
        selection: { anchor: lineObj.from },
        effects: EditorView.scrollIntoView(lineObj.from, { y: 'center' }),
      });
    }
    setCursor({
      line: initialLine ? Math.min(initialLine, state.doc.lines) : 1,
      col: 1,
      lines: state.doc.lines,
      bytes: encoder.encode(initialContent).byteLength,
    });
    view.focus();
    return () => {
      clearRecoveryTimer();
      view.destroy();
      cmRef.current = null;
    };
    // Initial mount only: buffer belongs to this CodeMirror session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftId]);

  useEffect(() => {
    return registerDirtyGuard({
      viewId,
      isDirty: () => dirtyRef.current,
      getTitle: () => titleRef.current,
      save: () => handleSave(false),
      discard: async () => {
        clearRecoveryTimer();
        dirtyRef.current = false;
        setDirty(false);
        await editorClient.discardRecovery(draftId).catch(() => {});
        await editorClient.closeDraft(draftId).catch(() => {});
      },
    });
  }, [clearRecoveryTimer, draftId, handleSave, viewId]);

  useEffect(() => {
    return subscribeResourceMutated((evt) => {
      const curUri = uriRef.current;
      if (!curUri) return;
      if (evt.kind === 'deleted' && uriMatchesMutation(curUri, evt.uri, evt.is_dir)) {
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
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const key = e.key.toLowerCase();
      if (key === 's') {
        e.preventDefault();
        if (e.shiftKey) void handleSaveAs();
        else void handleSave(false);
      } else if (key === 'e' && !e.shiftKey && onExitToReadOnly) {
        e.preventDefault();
        onExitToReadOnly(savedAnyRef.current);
      }
    }
  };

  return (
    <div
      data-testid="lightweight-text-editor"
      onKeyDown={handleKeyDown}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--ov-bg)] text-[var(--ov-fg)]"
    >
      <div className="ov-docbar flex min-w-0 shrink-0 flex-wrap items-center gap-1.5 px-2 py-1 text-xs">
        <span className="flex min-w-0 items-center gap-1.5 font-medium">
          <span
            aria-label={dirty ? t('editor.unsaved') : t('editor.saved')}
            className={`inline-block h-2 w-2 shrink-0 rounded-full ${
              dirty ? 'bg-amber-500' : 'bg-emerald-500/70'
            }`}
          />
          <span className="min-w-0 truncate" title={title}>
            {title}
          </span>
        </span>
        <span className="ov-divider" aria-hidden="true" />
        <button
          type="button"
          data-testid="editor-save-btn"
          disabled={saving}
          onClick={() => void handleSave(false)}
          className="ov-btn-ghost h-6 shrink-0 px-2"
        >
          {t('editor.save')}
        </button>
        <button
          type="button"
          data-testid="editor-save-as-btn"
          disabled={saving}
          onClick={() => void handleSaveAs()}
          className="ov-btn-ghost h-6 shrink-0 px-2"
        >
          {t('editor.save_as')}
        </button>
        <button
          type="button"
          aria-label={t('editor.undo')}
          title={t('editor.undo')}
          onClick={() => {
            if (cmRef.current) undo(cmRef.current);
          }}
          className="ov-btn-ghost h-6 shrink-0 px-2"
        >
          {t('editor.undo')}
        </button>
        <button
          type="button"
          aria-label={t('editor.redo')}
          title={t('editor.redo')}
          onClick={() => {
            if (cmRef.current) redo(cmRef.current);
          }}
          className="ov-btn-ghost h-6 shrink-0 px-2"
        >
          {t('editor.redo')}
        </button>
        <button
          type="button"
          onClick={() => {
            if (cmRef.current) openSearchPanel(cmRef.current);
          }}
          className="ov-btn-ghost h-6 shrink-0 px-2"
        >
          {t('editor.find_replace')}
        </button>
        <div className="ms-auto flex shrink-0 items-center gap-1.5">
          <select
            aria-label={t('editor.encoding')}
            data-testid="editor-encoding-select"
            value={encoding}
            onChange={(e) => {
              setEncoding(e.target.value as EditorEncoding);
              if (!dirtyRef.current) {
                dirtyRef.current = true;
                setDirty(true);
                notifyDirtyGuardChanged();
              }
            }}
            className="h-6 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 text-[11px] text-[var(--ov-fg)]"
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
            value={lineEnding}
            onChange={(e) => {
              setLineEnding(e.target.value as EditorLineEnding);
              if (!dirtyRef.current) {
                dirtyRef.current = true;
                setDirty(true);
                notifyDirtyGuardChanged();
              }
            }}
            className="h-6 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 text-[11px] text-[var(--ov-fg)]"
          >
            {LINE_ENDINGS.map((eol) => (
              <option key={eol.value} value={eol.value}>
                {eol.label}
              </option>
            ))}
          </select>
          {onExitToReadOnly && (
            <button
              type="button"
              data-testid="editor-back-readonly-btn"
              onClick={() => onExitToReadOnly(savedAnyRef.current)}
              className="ov-btn-ghost h-6 shrink-0 px-2"
            >
              {t('editor.back_to_read')}
            </button>
          )}
        </div>
      </div>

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

      {saveError && (
        <div
          role="alert"
          data-testid="editor-save-error"
          className="flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-log-error-bg)] px-3 py-1.5 text-xs text-[var(--ov-danger)]"
        >
          <span className="min-w-0 wrap-anywhere">{saveError}</span>
          <button
            type="button"
            onClick={() => setSaveError(null)}
            className="ov-btn-ghost h-6 shrink-0 px-2"
          >
            {t('entitlement.close')}
          </button>
        </div>
      )}

      <div ref={hostRef} className="min-h-0 min-w-0 flex-1 overflow-hidden" />

      <div className="flex min-w-0 shrink-0 items-center justify-between gap-3 border-t border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-3 py-1 text-[11px] text-[var(--ov-muted)]">
        <span className="ov-num truncate">
          {t('editor.cursor_pos', {
            line: cursor.line,
            col: cursor.col,
            lines: cursor.lines,
            bytes: cursor.bytes,
          })}
        </span>
        <span className="shrink-0">{dirty ? t('editor.unsaved') : t('editor.saved')}</span>
      </div>

      {conflict && (
        <EditorConflictModal
          title={title}
          rows={conflict.rows}
          truncated={conflict.truncated}
          busy={saving}
          onCancel={() => setConflict(null)}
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
    </div>
  );
}
