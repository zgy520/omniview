import { useEffect, useState } from 'react';
import { engineClient } from './engineClient';

export type EditorIndentKind = 'spaces' | 'tabs';
export type EditorTabSize = 2 | 4;

export interface EditorPrefs {
  autoSave: boolean;
  wordWrap: boolean;
  fontSize: number;
  indentKind: EditorIndentKind;
  tabSize: EditorTabSize;
  trimTrailingWhitespaceOnSave: boolean;
  ensureFinalNewline: boolean;
  defaultOpenInEditMode: boolean;
  preserveDraftsOnExit: boolean;
  liveFormat: boolean;
}

export type CanvasPaperStylePref = 'blank' | 'dots' | 'lines' | 'grid';

export interface NotesPrefs {
  largeMediaThresholdMb: number;
  paperStyle: CanvasPaperStylePref;
}

export const EDITOR_PREFS_KEY = 'editor.prefs';
export const NOTES_PREFS_KEY = 'notes.prefs';

export const DEFAULT_EDITOR_PREFS: EditorPrefs = {
  autoSave: false,
  wordWrap: false,
  fontSize: 13,
  indentKind: 'spaces',
  tabSize: 2,
  trimTrailingWhitespaceOnSave: false,
  ensureFinalNewline: false,
  defaultOpenInEditMode: false,
  preserveDraftsOnExit: false,
  liveFormat: true,
};

export const DEFAULT_NOTES_PREFS: NotesPrefs = {
  largeMediaThresholdMb: 25,
  paperStyle: 'dots',
};

const VALID_THRESHOLD_MB = new Set([5, 10, 25, 50, 100]);
const VALID_PAPER_STYLES = new Set<CanvasPaperStylePref>(['blank', 'dots', 'lines', 'grid']);

let cachedEditorPrefs: EditorPrefs = { ...DEFAULT_EDITOR_PREFS };
let cachedNotesPrefs: NotesPrefs = { ...DEFAULT_NOTES_PREFS };
let hydrated = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) fn();
}

function sanitizeEditorPrefs(raw: unknown): EditorPrefs {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_EDITOR_PREFS };
  const obj = raw as Record<string, unknown>;
  const fontSize =
    typeof obj.fontSize === 'number' && Number.isFinite(obj.fontSize)
      ? Math.max(10, Math.min(28, Math.round(obj.fontSize)))
      : DEFAULT_EDITOR_PREFS.fontSize;
  return {
    autoSave: typeof obj.autoSave === 'boolean' ? obj.autoSave : DEFAULT_EDITOR_PREFS.autoSave,
    wordWrap: typeof obj.wordWrap === 'boolean' ? obj.wordWrap : DEFAULT_EDITOR_PREFS.wordWrap,
    fontSize,
    indentKind: obj.indentKind === 'tabs' ? 'tabs' : 'spaces',
    tabSize: obj.tabSize === 4 ? 4 : 2,
    trimTrailingWhitespaceOnSave:
      typeof obj.trimTrailingWhitespaceOnSave === 'boolean'
        ? obj.trimTrailingWhitespaceOnSave
        : DEFAULT_EDITOR_PREFS.trimTrailingWhitespaceOnSave,
    ensureFinalNewline:
      typeof obj.ensureFinalNewline === 'boolean'
        ? obj.ensureFinalNewline
        : DEFAULT_EDITOR_PREFS.ensureFinalNewline,
    defaultOpenInEditMode:
      typeof obj.defaultOpenInEditMode === 'boolean'
        ? obj.defaultOpenInEditMode
        : DEFAULT_EDITOR_PREFS.defaultOpenInEditMode,
    preserveDraftsOnExit:
      typeof obj.preserveDraftsOnExit === 'boolean'
        ? obj.preserveDraftsOnExit
        : DEFAULT_EDITOR_PREFS.preserveDraftsOnExit,
    liveFormat:
      typeof obj.liveFormat === 'boolean'
        ? obj.liveFormat
        : DEFAULT_EDITOR_PREFS.liveFormat,
  };
}

function sanitizeNotesPrefs(raw: unknown): NotesPrefs {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_NOTES_PREFS };
  const obj = raw as Record<string, unknown>;
  const mb =
    typeof obj.largeMediaThresholdMb === 'number' && VALID_THRESHOLD_MB.has(obj.largeMediaThresholdMb)
      ? obj.largeMediaThresholdMb
      : DEFAULT_NOTES_PREFS.largeMediaThresholdMb;
  const ps =
    typeof obj.paperStyle === 'string' && VALID_PAPER_STYLES.has(obj.paperStyle as CanvasPaperStylePref)
      ? (obj.paperStyle as CanvasPaperStylePref)
      : DEFAULT_NOTES_PREFS.paperStyle;
  return { largeMediaThresholdMb: mb, paperStyle: ps };
}

export function getEditorPrefs(): EditorPrefs {
  return cachedEditorPrefs;
}

export function getNotesPrefs(): NotesPrefs {
  return cachedNotesPrefs;
}

export function getLargeMediaThresholdBytes(): number {
  return cachedNotesPrefs.largeMediaThresholdMb * 1024 * 1024;
}

export async function hydratePhase2Prefs(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  try {
    const [ed, nt] = await Promise.all([
      engineClient.prefsGet(EDITOR_PREFS_KEY).catch(() => null),
      engineClient.prefsGet(NOTES_PREFS_KEY).catch(() => null),
    ]);
    cachedEditorPrefs = sanitizeEditorPrefs(ed);
    cachedNotesPrefs = sanitizeNotesPrefs(nt);
    notify();
  } catch {
    // keep defaults
  }
}

export async function updateEditorPrefs(patch: Partial<EditorPrefs>): Promise<EditorPrefs> {
  const next = sanitizeEditorPrefs({ ...cachedEditorPrefs, ...patch });
  cachedEditorPrefs = next;
  notify();
  await engineClient.prefsSet(EDITOR_PREFS_KEY, next);
  return next;
}

export async function updateNotesPrefs(patch: Partial<NotesPrefs>): Promise<NotesPrefs> {
  const next = sanitizeNotesPrefs({ ...cachedNotesPrefs, ...patch });
  cachedNotesPrefs = next;
  notify();
  await engineClient.prefsSet(NOTES_PREFS_KEY, next);
  return next;
}

export function subscribePhase2Prefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePhase2Prefs() {
  const [, setTick] = useState(0);
  useEffect(() => {
    void hydratePhase2Prefs();
    return subscribePhase2Prefs(() => setTick((n) => n + 1));
  }, []);
  return {
    editorPrefs: cachedEditorPrefs,
    notesPrefs: cachedNotesPrefs,
    updateEditorPrefs,
    updateNotesPrefs,
  };
}
