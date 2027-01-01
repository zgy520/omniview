import type { EditorEncoding, EditorLineEnding, EditorStatSnapshot } from '../generated/core';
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
  recoveryDeadline?: number;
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
  mountedSetDirty?: (dirty: boolean) => void;
  /** Takes over what a save finished while its editor was away, after it has come back. */
  mountedSyncSaved?: () => void;
  /** Opaque CodeMirror scroll snapshot taken on unmount. */
  opaqueScroll?: unknown;
  /** Last jump request carried out; a remount receives the same one again. */
  handledJumpSeq?: number;
  /** The file as it was when opened or last saved. */
  diskBaseline?: EditorStatSnapshot | null;
  /** Saved under another name: the engine document still stands for the original file. */
  diskUnwatched?: boolean;
  /** The outside change the user chose to ignore. */
  ignoredDiskChange?: string;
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
  entry.recoveryDeadline = undefined;
}

/** Longest stretch of uninterrupted typing that a crash may cost. */
const RECOVERY_MAX_WAIT_MS = 10_000;

// The timer belongs to the draft, not the DOM surface. Hidden drafts read the
// cached buffer, while visible drafts only materialize text at the deadline.
export function scheduleDraftRecovery(draftId: string, delay = 2500): void {
  const entry = sessions.get(draftId);
  if (!entry) return;
  // Every keystroke restarts the delay, but never past the deadline of the first unwritten one.
  const deadline = entry.recoveryDeadline ?? Date.now() + RECOVERY_MAX_WAIT_MS;
  cancelRecovery(draftId);
  entry.recoveryDeadline = deadline;
  entry.recoveryTimer = window.setTimeout(() => {
    entry.recoveryTimer = undefined;
    entry.recoveryDeadline = undefined;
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
  }, Math.max(0, Math.min(delay, deadline - Date.now())));
}

/** Saves the cached buffer of an editor that is not mounted. */
async function saveInBackground(
  entry: CachedEditorSession,
  onFailure: BackgroundSaveFailureHandler | null,
): Promise<boolean> {
  const { draftId, uri, missing, revision, encoding, lineEnding, normalizeLineEndings } = entry;
  const savedDoc = (entry.opaqueEditorState as { doc?: unknown } | undefined)?.doc;
  const stillMixed = Boolean(
    entry.mixedLineEndings && !normalizeLineEndings && entry.cleanBaseline?.lineEnding === lineEnding,
  );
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
      onFailure?.({ docId: entry.docId, draftId, uri, reason: 'conflict' });
      return false;
    }
    const clean = entry.revision === revision;
    entry.diskBaseline = res.baseline;
    if (uri && res.uri !== uri) entry.diskUnwatched = true;
    entry.uri = res.uri;
    entry.title = res.title;
    if (clean) entry.content = content;
    entry.missing = false;
    entry.mixedLineEndings = stillMixed;
    entry.normalizeLineEndings = false;
    entry.dirty = !clean;
    entry.savedAny = true;
    entry.cleanBaseline = savedDoc
      ? { doc: savedDoc, encoding, lineEnding, mixedLineEndings: stillMixed }
      : null;
    if (clean) cancelRecovery(draftId);
    else scheduleDraftRecovery(draftId);
    entry.onSavedUri?.(res.uri, res.title, res.size_bytes);
    entry.mountedSyncSaved?.();
    notifyDirtyGuardChanged();
    return clean;
  } catch (error) {
    onFailure?.({ docId: entry.docId, draftId, uri, reason: 'error', error });
    return false;
  } finally {
    entry.saving = false;
  }
}

/**
 * Carries out an automatic save that was still pending when its editor left the screen.
 * A failure stays quiet: the draft remains unsaved, and the editor tries again and explains
 * the problem once the user is back, instead of pulling them out of another tab.
 */
export function flushAutoSave(draftId: string, delay = 0): void {
  window.setTimeout(() => {
    const entry = sessions.get(draftId);
    // Mounted again already: that editor runs its own timer.
    if (!entry || entry.mountedSave || !entry.autoSave || !entry.dirty || !entry.uri || entry.missing) {
      return;
    }
    if (entry.saving) flushAutoSave(draftId, 500);
    else void saveInBackground(entry, null);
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
      return saveInBackground(entry, bgSaveFailureHandler);
    },
    // The draft itself is closed with its view. Closing it here would leave an editor that can
    // no longer save whenever the reload, encoding change or quit that asked falls through.
    discard: async () => {
      const setDirty = (dirty: boolean) => {
        entry.dirty = dirty;
        entry.mountedSetDirty?.(dirty);
        notifyDirtyGuardChanged();
      };
      setDirty(false);
      cancelRecovery(entry.draftId);
      await entry.recoveryWrite;
      await editorClient.discardRecovery(entry.draftId).catch(() => {});
      return () => {
        if (sessions.get(entry.draftId) !== entry) return;
        setDirty(true);
        scheduleDraftRecovery(entry.draftId, 0);
      };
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

// Recheck receipts after every async quit step. A view ID alone can be reused,
// and a successful WAL write only covers the revision sent to the engine.
export async function flushAllDirtyEditorRecoveries(untitledIds?: ReadonlySet<string>): Promise<() => ReadonlySet<string>> {
  const dirtyEntries = Array.from(sessions.values()).filter((entry) =>
    entry.dirty && (!untitledIds || (!entry.uri && untitledIds.has(entry.draftId))));
  const receipts: Array<() => string | null> = [];
  await Promise.all(
    dirtyEntries.map(async (entry) => {
      if (entry.saving) return;
      cancelRecovery(entry.draftId);
      const write = (entry.recoveryWrite ?? Promise.resolve()).then(async () => {
        if (!entry.dirty || entry.saving || sessions.get(entry.draftId) !== entry) return;
        const { draftId, viewId, revision, uri, missing, title, encoding, lineEnding } = entry;
        await editorClient.writeRecovery({
          draftId, uri: missing ? null : uri, title, encoding, lineEnding,
          content: entry.readContent?.() ?? entry.content,
        });
        receipts.push(() =>
          sessions.get(draftId) === entry && entry.viewId === viewId && entry.dirty &&
          !entry.saving && entry.revision === revision && entry.uri === uri &&
          entry.missing === missing && entry.title === title && entry.encoding === encoding &&
          entry.lineEnding === lineEnding ? viewId : null,
        );
      });
      entry.recoveryWrite = write.catch(() => {
        // No receipt: the normal close guard must ask. Keep recovery alive on cancel.
        if (entry.dirty && sessions.get(entry.draftId) === entry) scheduleDraftRecovery(entry.draftId);
      });
      await entry.recoveryWrite;
    }),
  );
  return () => new Set(receipts.map((check) => check()).filter((id): id is string => id !== null));
}

export function clearAllEditorSessionCaches(): void {
  for (const cleanup of guardCleanups.values()) cleanup();
  guardCleanups.clear();
  for (const id of sessions.keys()) cancelRecovery(id);
  sessions.clear();
  notifyDirtyGuardChanged();
}
