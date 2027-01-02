import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { TFunction } from 'i18next';
import type { Text } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { EditorDiffRow, EditorEncoding, EditorLineEnding } from '../../generated/core';
import { editorClient } from '../../services/editorClient';
import {
  getEditorSessionCache,
  scheduleDraftRecovery,
  updateEditorSessionCache,
} from '../../services/editorSessionCache';
import { getEditorPrefs } from '../../services/phase2Prefs';
import { appErrorI18nKey, normalizeAppError } from '../../utils/appError';
import { notifyDirtyGuardChanged } from '../../utils/dirtyGuardRegistry';
import { resolveEditorLanguage, type EditorLanguageId } from './languageLoader';
import { saveHygieneChanges } from './textTransforms';

export interface EditorConflictState {
  targetUri: string | null;
  title: string;
  rows: EditorDiffRow[];
  truncated: boolean;
}

export interface EditorCleanBaseline {
  doc: Text;
  encoding: EditorEncoding;
  lineEnding: EditorLineEnding;
  mixedLineEndings: boolean;
}

export interface UseEditorSaveFlowOptions {
  draftId: string;
  defaultExtensions: Partial<Record<EditorLanguageId, string>>;
  t: TFunction;
  cmRef: MutableRefObject<EditorView | null>;
  uriRef: MutableRefObject<string | null>;
  titleRef: MutableRefObject<string>;
  encodingRef: MutableRefObject<EditorEncoding>;
  lineEndingRef: MutableRefObject<EditorLineEnding>;
  mixedLineEndingsRef: MutableRefObject<boolean>;
  normalizeLineEndingsRef: MutableRefObject<boolean>;
  dirtyRef: MutableRefObject<boolean>;
  savedAnyRef: MutableRefObject<boolean>;
  missingRef: MutableRefObject<boolean>;
  languageOverrideRef: MutableRefObject<EditorLanguageId | null>;
  cleanBaselineRef: MutableRefObject<EditorCleanBaseline | null>;
  currentContent: () => string;
  clearDiskNotice: () => void;
  clearRecoveryTimer: () => void;
  setSaving: Dispatch<SetStateAction<boolean>>;
  setSaveError: Dispatch<SetStateAction<string | null>>;
  setConflict: Dispatch<SetStateAction<EditorConflictState | null>>;
  setMixedLineEndings: Dispatch<SetStateAction<boolean>>;
  setNormalizeLineEndings: Dispatch<SetStateAction<boolean>>;
  setUri: Dispatch<SetStateAction<string | null>>;
  setTitle: Dispatch<SetStateAction<string>>;
  setLanguageOverride: Dispatch<SetStateAction<EditorLanguageId | null>>;
  setMissing: Dispatch<SetStateAction<boolean>>;
  setDirty: Dispatch<SetStateAction<boolean>>;
}

export function useEditorSaveFlow({
  draftId,
  defaultExtensions,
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
}: UseEditorSaveFlowOptions) {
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
        if (
          entry !== getEditorSessionCache(draftId) ||
          originalUri !== entry.uri ||
          originalMissing !== entry.missing
        ) {
          return false;
        }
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
        if (
          languageOverrideRef.current &&
          resolveEditorLanguage(res.title) === languageOverrideRef.current
        ) {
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
        setSaveError(
          norm.params.reason === 'file_too_large'
            ? t('editor.save_too_large')
            : t(appErrorI18nKey(norm), norm.params),
        );
        return false;
      } finally {
        entry.saving = false;
        setSaving(false);
      }
    },
    [
      cleanBaselineRef,
      clearDiskNotice,
      clearRecoveryTimer,
      cmRef,
      currentContent,
      dirtyRef,
      draftId,
      encodingRef,
      languageOverrideRef,
      lineEndingRef,
      mixedLineEndingsRef,
      normalizeLineEndingsRef,
      savedAnyRef,
      setConflict,
      setDirty,
      setLanguageOverride,
      setMissing,
      setMixedLineEndings,
      setNormalizeLineEndings,
      setSaveError,
      setSaving,
      setTitle,
      setUri,
      t,
    ],
  );

  const handleSaveAs = useCallback(
    async (presetUri?: string, forceOverwrite = false): Promise<boolean> => {
      const view = cmRef.current;
      if (!view) return false;
      try {
        let suggestedName = titleRef.current;
        if (!uriRef.current && languageOverrideRef.current) {
          const ext = defaultExtensions[languageOverrideRef.current];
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
    [cmRef, defaultExtensions, languageOverrideRef, persist, setSaveError, t, titleRef, uriRef],
  );

  const handleSave = useCallback(
    (forceOverwrite = false, automatic = false): Promise<boolean> =>
      !uriRef.current || missingRef.current
        ? handleSaveAs()
        : persist(null, forceOverwrite, automatic),
    [handleSaveAs, missingRef, persist, uriRef],
  );

  return { persist, handleSaveAs, handleSave };
}
