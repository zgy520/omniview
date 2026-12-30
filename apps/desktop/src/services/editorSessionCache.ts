import type { EditorEncoding, EditorLineEnding } from '../generated/core';
import { editorClient } from './editorClient';
import { getEditorPrefs } from './phase2Prefs';
import { subscribeResourceMutated } from './resourceMutationBus';
import {
  notifyDirtyGuardChanged,
  registerDirtyGuard,
} from '../utils/dirtyGuardRegistry';
import {
  relocateUriOnMutation,
  uriMatchesMutation,
} from '../utils/directoryUri';

/**
 * In-memory cache of active lightweight editor sessions keyed by `draftId`.
 * Keeps unsaved buffers, dirty state, CodeMirror `EditorState` (undo/redo &
 * selection), and Compartment instances alive across single-pane tab switches
 * without pulling `@codemirror/*` into eager shell bundles.
 */
export interface CachedEditorSession {
  viewId: string;
  docId: number;
  draftId: string;
  uri: string | null;
  title: string;
  content: string;
  encoding: EditorEncoding;
  lineEnding: EditorLineEnding;
  mixedLineEndings?: boolean;
  normalizeLineEndings?: boolean;
  recoveryTimer?: number;
  recoveryWrite?: Promise<void>;
  readContent?: () => string;
  revision?: number;
  saving?: boolean;
  dirty: boolean;
  missing: boolean;
  savedAny: boolean;
  wordWrap: boolean;
  fontSize: number;
  mdPreviewOpen: boolean;
  mdOutlineOpen?: boolean;
  indentKind?: 'spaces' | 'tabs';
  tabSize?: 2 | 4;
  autoSave: boolean;
  languageOverride?: string | null;
  showWhitespace?: boolean;
  liveFormat?: boolean;
  /** Opaque CodeMirror `EditorState` saved on unmount to preserve Undo/Redo & selection. */
  opaqueEditorState?: unknown;
  /** Exact CodeMirror `Compartment` instances bound inside `opaqueEditorState`. */
  opaqueCompartments?: unknown;
  /** Last clean baseline (disk/saved doc, encoding, lineEnding) for undo-to-clean detection. */
  cleanBaseline?: {
    doc: unknown;
    encoding: EditorEncoding;
    lineEnding: EditorLineEnding;
    mixedLineEndings?: boolean;
  } | null;
  /** Bound while `LightweightTextEditor` is mounted; undefined while backgrounded. */
  mountedSave?: (forceOverwrite?: boolean) => Promise<boolean>;
  mountedDiscard?: () => Promise<void>;
  onSavedUri?: (uri: string, title: string, sizeBytes: number) => void;
}

export interface BackgroundSaveFailureInfo {
  docId: number;
  draftId: string;
  uri: string | null;
  reason: 'conflict' | 'error';
  error?: unknown;
}

type BackgroundSaveFailureHandler = (info: BackgroundSaveFailureInfo) => void;
let bgSaveFailureHandler: BackgroundSaveFailureHandler | null = null;

export function setEditorBackgroundSaveFailureHandler(
  handler: BackgroundSaveFailureHandler | null,
): void {
  bgSaveFailureHandler = handler;
}

const sessions = new Map<string, CachedEditorSession>();
const guardCleanups = new Map<string, () => void>();
let mutationUnsub: (() => void) | null = null;

function decodeBasename(uri: string): string | null {
  const seg = uri.split(/[?#]/)[0]?.split('/').pop();
  if (!seg) return null;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function ensureMutationSubscription(): void {
  if (mutationUnsub) return;
  mutationUnsub = subscribeResourceMutated((evt) => {
    for (const entry of sessions.values()) {
      const curUri = entry.uri;
      if (!curUri || entry.missing) continue;
      if (evt.kind === 'deleted' && uriMatchesMutation(curUri, evt.uri, evt.is_dir)) {
        entry.missing = true;
        entry.cleanBaseline = null;
        continue;
      }
      if ((evt.kind === 'renamed' || evt.kind === 'moved') && evt.target_uri) {
        const nextUri = relocateUriOnMutation(curUri, evt.uri, evt.target_uri, evt.is_dir);
        if (nextUri && nextUri !== curUri) {
          entry.uri = nextUri;
          const seg = decodeBasename(nextUri);
          if (seg) entry.title = seg;
          entry.missing = false;
        }
      }
    }
  });
}

export function cancelRecovery(draftId: string): void {
  const entry = sessions.get(draftId);
  if (!entry) return;
  window.clearTimeout(entry.recoveryTimer);
  entry.recoveryTimer = undefined;
}

// The timer belongs to the draft, not the DOM surface. Hidden drafts read the
// cached buffer, while visible drafts only materialize text at the deadline.
export function scheduleDraftRecovery(draftId: string, delay = 2500): void {
  const entry = sessions.get(draftId);
  if (!entry) return;
  cancelRecovery(draftId);
  entry.recoveryTimer = window.setTimeout(() => {
    entry.recoveryTimer = undefined;
    if (!entry.dirty || sessions.get(draftId) !== entry) return;
    if (entry.saving) {
      scheduleDraftRecovery(draftId, delay);
      return;
    }
    entry.recoveryWrite = (entry.recoveryWrite ?? Promise.resolve()).then(async () => {
      if (!entry.dirty || sessions.get(draftId) !== entry) return;
      await editorClient.writeRecovery({
        draftId, uri: entry.missing ? null : entry.uri, title: entry.title,
        content: entry.readContent?.() ?? entry.content,
        encoding: entry.encoding, lineEnding: entry.lineEnding,
      });
    }).catch((error) => {
      bgSaveFailureHandler?.({ docId: entry.docId, draftId, uri: entry.uri, reason: 'error', error });
    });
  }, delay);
}

function bindDirtyGuard(entry: CachedEditorSession): void {
  guardCleanups.get(entry.draftId)?.();
  const unreg = registerDirtyGuard({
    viewId: entry.viewId,
    isDirty: () => entry.dirty,
    getTitle: () => entry.title,
    save: async () => {
      if (entry.saving) return false;
      if (entry.mountedSave) {
        return entry.mountedSave(false);
      }
      const { draftId, uri, missing, revision, encoding, lineEnding, normalizeLineEndings } = entry;
      let content = entry.content;
      const prefs = getEditorPrefs();
      if (prefs.trimTrailingWhitespaceOnSave) {
        content = content.replace(/[ \t]+(?=\n|$)/g, '');
      }
      if (prefs.ensureFinalNewline && content.length > 0 && !content.endsWith('\n')) {
        content = `${content}\n`;
      }
      const stillCurrent = () =>
        sessions.get(draftId) === entry && entry.uri === uri && entry.missing === missing;
      entry.saving = true;
      try {
        await entry.recoveryWrite;
        const saveAs = !uri || missing;
        const targetUri = saveAs ? await editorClient.pickSaveUri(entry.title) : null;
        if ((saveAs && !targetUri) || !stillCurrent() || entry.revision !== revision) return false;
        const request = {
          draftId,
          content,
          encoding,
          lineEnding,
          forceOverwrite: false,
          normalizeLineEndings: normalizeLineEndings || undefined,
        };
        const res = targetUri
          ? await editorClient.saveAs({ ...request, targetUri })
          : await editorClient.save(request);
        if (!stillCurrent()) return false;
        if (res.status !== 'saved') {
          bgSaveFailureHandler?.({ docId: entry.docId, draftId, uri, reason: 'conflict' });
          return false;
        }
        const clean = entry.revision === revision;
        entry.uri = res.uri;
        entry.title = res.title;
        entry.content = content;
        entry.missing = false;
        entry.mixedLineEndings = false;
        entry.normalizeLineEndings = false;
        entry.dirty = !clean;
        entry.savedAny = true;
        if (clean) {
          const savedDoc = (entry.opaqueEditorState as { doc?: unknown } | undefined)?.doc;
          entry.cleanBaseline = savedDoc
            ? { doc: savedDoc, encoding, lineEnding, mixedLineEndings: false }
            : null;
          cancelRecovery(draftId);
        } else {
          scheduleDraftRecovery(draftId);
        }
        entry.onSavedUri?.(res.uri, res.title, res.size_bytes);
        notifyDirtyGuardChanged();
        return clean;
      } catch (error) {
        bgSaveFailureHandler?.({ docId: entry.docId, draftId, uri, reason: 'error', error });
        return false;
      } finally {
        entry.saving = false;
      }
    },
    discard: async () => {
      if (entry.mountedDiscard) {
        await entry.mountedDiscard();
        return;
      }
      entry.dirty = false;
      notifyDirtyGuardChanged();
      cancelRecovery(entry.draftId);
      await entry.recoveryWrite;
      await editorClient.discardRecovery(entry.draftId).catch(() => {});
      await editorClient.closeDraft(entry.draftId).catch(() => {});
    },
  });
  guardCleanups.set(entry.draftId, unreg);
}

export function initEditorSessionCache(initial: CachedEditorSession): CachedEditorSession {
  ensureMutationSubscription();
  const existing = sessions.get(initial.draftId);
  if (existing) {
    const viewChanged = existing.viewId !== initial.viewId;
    existing.docId = initial.docId;
    existing.viewId = initial.viewId;
    if (initial.onSavedUri) existing.onSavedUri = initial.onSavedUri;
    if (viewChanged) bindDirtyGuard(existing);
    return existing;
  }
  const entry: CachedEditorSession = { ...initial };
  sessions.set(entry.draftId, entry);
  bindDirtyGuard(entry);
  return entry;
}

export function getEditorSessionCache(draftId: string): CachedEditorSession | undefined {
  return sessions.get(draftId);
}

export function updateEditorSessionCache(
  draftId: string,
  patch: Partial<Omit<CachedEditorSession, 'draftId'>>,
): void {
  const entry = sessions.get(draftId);
  if (!entry) return;
  const viewChanged = patch.viewId !== undefined && patch.viewId !== entry.viewId;
  Object.assign(entry, patch);
  if (viewChanged) bindDirtyGuard(entry);
}

export function rebindEditorSessionDoc(
  draftId: string,
  nextDocId: number,
  nextViewId: string,
): void {
  const entry = sessions.get(draftId);
  if (!entry) return;
  const viewChanged = entry.viewId !== nextViewId;
  entry.docId = nextDocId;
  entry.viewId = nextViewId;
  if (viewChanged) {
    bindDirtyGuard(entry);
    notifyDirtyGuardChanged();
  }
}

export function removeEditorSessionCache(draftId: string): void {
  cancelRecovery(draftId);
  guardCleanups.get(draftId)?.();
  guardCleanups.delete(draftId);
  sessions.delete(draftId);
  notifyDirtyGuardChanged();
}

export function getDirtyEditorViewIds(): string[] {
  const ids: string[] = [];
  for (const entry of sessions.values()) {
    if (entry.dirty) ids.push(entry.viewId);
  }
  return ids;
}

/**
 * Immediately flushes the latest buffer of every dirty lightweight editor session
 * into its recovery WAL so quitting with `preserveDraftsOnExit` never loses edits.
 * Returns `false` if any flush fails so the caller can fall back to the close prompt.
 */
export async function flushAllDirtyEditorRecoveries(): Promise<boolean> {
  const dirtyEntries = Array.from(sessions.values()).filter((entry) => entry.dirty);
  if (dirtyEntries.length === 0) return true;
  let allOk = true;
  await Promise.all(
    dirtyEntries.map(async (entry) => {
      cancelRecovery(entry.draftId);
      const write = (entry.recoveryWrite ?? Promise.resolve()).then(async () => {
        if (!entry.dirty || sessions.get(entry.draftId) !== entry) return;
        await editorClient.writeRecovery({
          draftId: entry.draftId,
          uri: entry.missing ? null : entry.uri,
          title: entry.title,
          content: entry.readContent?.() ?? entry.content,
          encoding: entry.encoding,
          lineEnding: entry.lineEnding,
        });
      });
      entry.recoveryWrite = write.catch(() => {
        allOk = false;
      });
      await entry.recoveryWrite;
    }),
  );
  return allOk;
}

export function clearAllEditorSessionCaches(): void {
  for (const cleanup of guardCleanups.values()) cleanup();
  guardCleanups.clear();
  for (const id of sessions.keys()) cancelRecovery(id);
  sessions.clear();
  notifyDirtyGuardChanged();
}
