import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import type {
  EditorEncoding,
  EditorRecoveryItem,
  EditorSessionSnapshot,
} from '../generated/core';
import { editorClient } from '../services/editorClient';
import {
  getEditorSessionCache,
  initEditorSessionCache,
  rebindEditorSessionDoc,
  removeEditorSessionCache,
  setEditorBackgroundSaveFailureHandler,
  updateEditorSessionCache,
} from '../services/editorSessionCache';
import { getEditorPrefs, hydratePhase2Prefs } from '../services/phase2Prefs';
import { engineClient } from '../services/engineClient';
import { useAppStore, type ShellErrorInput } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import { normalizeAppError } from '../utils/appError';
import {
  confirmCloseViewsDetailed,
  hasDirtyViews,
} from '../utils/dirtyGuardRegistry';
import { publishViewerJump, textLineAnchor } from '../utils/viewerJumpBus';
import { isLightweightEditableExt } from '../utils/lightweightEditing';
import { createEditorDraftTab } from '../viewers/viewRegistry';

export type EditingSessionState = EditorSessionSnapshot & { initialDirty?: boolean };

function mapTextEncodingToEditor(enc?: string): EditorEncoding | null {
  if (!enc) return null;
  const norm = enc.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (norm === 'UTF8BOM') return 'utf8_bom';
  if (norm === 'GB18030' || norm === 'GBK' || norm === 'GB2312') return 'gb18030';
  if (norm === 'UTF16LE') return 'utf16_le';
  if (norm === 'UTF16BE') return 'utf16_be';
  if (norm === 'UTF8') return 'utf8';
  return null;
}

export interface UseEditorDraftLifecycleOptions {
  isSecondaryWindow: boolean;
  sessionHydratedRef: MutableRefObject<boolean>;
  openTab: (
    doc: DocOpenResponse,
    options?: { activate?: boolean; allowDuplicate?: boolean; viewId?: string },
  ) => boolean;
  replaceTab: (
    oldDocId: number,
    newDoc: DocOpenResponse,
    options?: { allowDuplicate?: boolean },
  ) => boolean;
  setLastError: (err: ShellErrorInput | null) => void;
  openUriRef: MutableRefObject<(uri: string, fragment?: string | null) => Promise<boolean>>;
  reloadTabRef: MutableRefObject<(docId: number) => Promise<boolean>>;
  handleOpenUri: (uri: string) => Promise<boolean>;
  t: (key: string) => string;
}

function sameNormalizedDocUri(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.startsWith('file:') && b.startsWith('file:')) {
    return a.toLowerCase() === b.toLowerCase();
  }
  return false;
}

export function useEditorDraftLifecycle({
  isSecondaryWindow,
  sessionHydratedRef,
  openTab,
  replaceTab,
  setLastError,
  openUriRef,
  reloadTabRef,
  handleOpenUri,
  t,
}: UseEditorDraftLifecycleOptions) {
  const [editingSessions, setEditingSessions] = useState<Record<number, EditingSessionState>>({});
  const editingSessionsRef = useRef(editingSessions);
  editingSessionsRef.current = editingSessions;

  const [editorJumpRequests, setEditorJumpRequests] = useState<
    Record<number, { line: number; seq: number }>
  >({});
  const [recoveries, setRecoveries] = useState<EditorRecoveryItem[]>([]);
  const recoveryPending = useRef(false);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const handleNewDraftRef = useRef<(recovery?: EditorRecoveryItem) => Promise<void>>(
    async () => {},
  );

  useEffect(() => {
    setEditorBackgroundSaveFailureHandler((info) => {
      useAppStore.getState().selectTab(info.docId);
      if (info.reason === 'conflict') {
        setLastError({
          code: 'INTERNAL_ERROR',
          params: { reason: 'editor_save_conflict' },
          recoverable: true,
          uri: info.uri ?? undefined,
          docId: info.docId,
        });
      } else {
        const norm = normalizeAppError(info.error);
        const params =
          norm.params.reason === 'file_too_large'
            ? { ...norm.params, reason: 'editor_save_too_large' }
            : norm.params;
        setLastError({
          ...norm,
          params,
          uri: info.uri ?? undefined,
          docId: info.docId,
        });
      }
    });
    return () => {
      setEditorBackgroundSaveFailureHandler(null);
    };
  }, [setLastError]);

  useEffect(() => {
    const prefsReady = hydratePhase2Prefs();
    if (isSecondaryWindow) return;
    let cancelled = false;
    const listRemaining = () => {
      // Session recovery claims its drafts first. The engine excludes live IDs.
      if (!sessionHydratedRef.current) {
        timer = window.setTimeout(listRemaining, 150);
        return;
      }
      void prefsReady
        .then(() => editorClient.listRecoveries())
        .then(async (items) => {
          if (cancelled || items.length === 0) return;
          setRecoveries(items);
          if (getEditorPrefs().preserveDraftsOnExit) {
            for (const item of items) {
              if (cancelled) break;
              await handleNewDraftRef.current(item);
            }
          }
        })
        .catch(() => {});
    };
    let timer = window.setTimeout(listRemaining, 1500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isSecondaryWindow, sessionHydratedRef]);

  const dismissRecovery = useCallback(async (draftId: string) => {
    if (recoveryPending.current) return;
    recoveryPending.current = true;
    setRecoveryBusy(true);
    try {
      await editorClient.discardRecovery(draftId);
      setRecoveries(prev => prev.filter(item => item.draft_id !== draftId));
    } catch (err) {
      setLastError(normalizeAppError(err));
    } finally {
      recoveryPending.current = false;
      setRecoveryBusy(false);
    }
  }, [setLastError]);

  const handleRequestEdit = useCallback(
    async (tab: DocOpenResponse, ctx?: { line?: number; encoding?: string }) => {
      if (editingSessionsRef.current[tab.doc_id]) return;
      // Prevent two concurrent edit sessions on the same normalized file URI in one window.
      const existingEditing = Object.entries(editingSessionsRef.current).find(([, s]) =>
        Boolean(s.uri && sameNormalizedDocUri(s.uri, tab.uri)),
      );
      if (existingEditing) {
        const existingDocId = Number(existingEditing[0]);
        if (Number.isFinite(existingDocId)) {
          useAppStore.getState().selectTab(existingDocId);
          if (typeof ctx?.line === 'number' && ctx.line >= 1) {
            setEditorJumpRequests((prev) => ({
              ...prev,
              [existingDocId]: { line: ctx.line!, seq: (prev[existingDocId]?.seq ?? 0) + 1 },
            }));
          }
          return;
        }
      }
      try {
        const snap = await editorClient.openFile({
          uri: tab.uri,
          preferredEncoding: mapTextEncodingToEditor(ctx?.encoding),
          initialLine: ctx?.line ?? null,
        });
        const curState = useAppStore.getState();
        const liveTab =
          curState.tabs.find((tb) => tb.doc_id === tab.doc_id) ??
          curState.tabs.find(
            (tb) => !tb.preview && sameNormalizedDocUri(tb.uri, tab.uri),
          );
        if (!liveTab) {
          void editorClient.closeDraft(snap.draft_id).catch(() => {});
          return;
        }
        const targetDocId = liveTab.doc_id;
        if (editingSessionsRef.current[targetDocId]) {
          void editorClient.closeDraft(snap.draft_id).catch(() => {});
          return;
        }
        const prefs = getEditorPrefs();
        const viewId = curState.viewBindings[targetDocId]?.viewId ?? `doc-${targetDocId}`;
        initEditorSessionCache({
          viewId,
          docId: targetDocId,
          draftId: snap.draft_id,
          uri: snap.uri,
          title: snap.title,
          content: snap.content,
          encoding: snap.encoding,
          lineEnding: snap.line_ending,
          mixedLineEndings: snap.mixed_line_endings,
          diskBaseline: snap.baseline,
          dirty: false,
          missing: false,
          savedAny: false,
          wordWrap: prefs.wordWrap,
          fontSize: prefs.fontSize,
          indentKind: prefs.indentKind,
          tabSize: prefs.tabSize,
          mdPreviewOpen: false,
          autoSave: prefs.autoSave,
          liveFormat: prefs.liveFormat,
        });
        const nextSession = { ...snap };
        editingSessionsRef.current = { ...editingSessionsRef.current, [targetDocId]: nextSession };
        setEditingSessions((prev) => ({ ...prev, [targetDocId]: nextSession }));
      } catch (err) {
        const params =
          err && typeof err === 'object' ? (err as { params?: Record<string, unknown> }).params : undefined;
        if (params?.reason === 'file_too_large') {
          setLastError({
            code: 'INTERNAL_ERROR',
            params: { reason: 'file_too_large' },
            recoverable: true,
            uri: tab.uri,
          });
          return;
        }
        setLastError({ ...normalizeAppError(err), uri: tab.uri });
      }
    },
    [setLastError],
  );

  const handleExitEditMode = useCallback(
    async (docId: number, saved: boolean, line?: number) => {
      const session = editingSessionsRef.current[docId];
      if (!session) return;
      const state = useAppStore.getState();
      const viewId = state.viewBindings[docId]?.viewId;
      if (viewId && hasDirtyViews([viewId])) {
        const result = await confirmCloseViewsDetailed([viewId], 'tab');
        if (!result.proceed) return;
        saved = saved || result.savedAny;
      }
      const existingTab = state.tabs.find((tb) => tb.doc_id === docId);
      removeEditorSessionCache(session.draft_id);
      await editorClient.closeDraft(session.draft_id).catch(() => {});
      const nextSessions = { ...editingSessionsRef.current };
      delete nextSessions[docId];
      editingSessionsRef.current = nextSessions;
      setEditingSessions((prev) => {
        const next = { ...prev };
        delete next[docId];
        return next;
      });
      // The next session of this document opens where the reader is, not at an old jump.
      setEditorJumpRequests((prev) => {
        if (!(docId in prev)) return prev;
        const next = { ...prev };
        delete next[docId];
        return next;
      });
      if (typeof line === 'number' && line > 1 && existingTab?.uri.startsWith('file:')) {
        publishViewerJump({ uri: existingTab.uri, anchor: textLineAnchor(line - 1) }, docId < 0 ? undefined : docId);
      }
      if (docId < 0) {
        useAppStore.getState().closeTab(docId);
        if (existingTab?.uri.startsWith('file:')) {
          await openUriRef.current(existingTab.uri);
        }
        return;
      }
      if (saved && docId > 0) {
        await reloadTabRef.current(docId);
      }
    },
    [openUriRef, reloadTabRef],
  );

  const handleNewDraft = useCallback(
    async (recovery?: EditorRecoveryItem, sessionExpired?: () => boolean) => {
      if (recovery) {
        if (recoveryPending.current) return;
        recoveryPending.current = true;
        setRecoveryBusy(true);
      }
      try {
        const snap = await editorClient.createDraft(recovery
          ? { recoveryDraftId: recovery.draft_id }
          : { title: t('editor.untitled'), initialText: '', encoding: 'utf8', lineEnding: 'lf' });
        if (sessionExpired && (sessionExpired() || snap.uri || !snap.content.length)) {
          await editorClient.closeDraft(snap.draft_id).catch(() => {});
          return;
        }
        if (recovery) {
          // Keep the on-disk .wal until the user saves or explicitly discards it.
          setRecoveries((prev) => prev.filter((item) => item.draft_id !== recovery.draft_id));
        }
        // Crash-recovery dedup: if session restore already opened this file URI,
        // upgrade that existing tab in place instead of spawning a duplicate draft tab.
        const target = recovery && snap.uri;
        const state = useAppStore.getState();
        let existingTab = target
          ? state.tabs.find(tb =>
              !tb.preview && !editingSessionsRef.current[tb.doc_id] && sameNormalizedDocUri(tb.uri, target))
          : undefined;
        if (existingTab && state.hibernatedDocIds.includes(existingTab.doc_id)) {
          // Selecting a dormant tab reopens the disk copy under a new doc id.
          // Replace its placeholder in place before binding the recovered editor.
          const draft = createEditorDraftTab(snap);
          existingTab = replaceTab(existingTab.doc_id, draft, { allowDuplicate: true }) ? draft : undefined;
        }
        const prefs = getEditorPrefs();
        if (existingTab) {
          const existingViewId =
            useAppStore.getState().viewBindings[existingTab.doc_id]?.viewId ??
            `doc-${existingTab.doc_id}`;
          initEditorSessionCache({
            viewId: existingViewId,
            docId: existingTab.doc_id,
            draftId: snap.draft_id,
            uri: snap.uri,
            title: snap.title,
            content: snap.content,
            encoding: snap.encoding,
            lineEnding: snap.line_ending,
            diskBaseline: snap.baseline,
            dirty: true,
            missing: false,
            savedAny: false,
            wordWrap: prefs.wordWrap,
            fontSize: prefs.fontSize,
            indentKind: prefs.indentKind,
            tabSize: prefs.tabSize,
            mdPreviewOpen: false,
            autoSave: prefs.autoSave,
            liveFormat: prefs.liveFormat,
          });
          const nextExisting = {
            ...snap,
            initialDirty: true,
          };
          editingSessionsRef.current = {
            ...editingSessionsRef.current,
            [existingTab.doc_id]: nextExisting,
          };
          setEditingSessions((prev) => ({
            ...prev,
            [existingTab.doc_id]: nextExisting,
          }));
          useAppStore.getState().selectTab(existingTab.doc_id);
          return;
        }
        const draftTab = createEditorDraftTab(snap);
        const draftDocId = draftTab.doc_id;
        const nextDraftSession = {
          ...snap,
          initialDirty: Boolean(recovery),
        };
        editingSessionsRef.current = {
          ...editingSessionsRef.current,
          [draftDocId]: nextDraftSession,
        };
        setEditingSessions((prev) => ({
          ...prev,
          [draftDocId]: nextDraftSession,
        }));
        openTab(draftTab, { activate: !sessionExpired, allowDuplicate: true });
        const draftViewId =
          useAppStore.getState().viewBindings[draftDocId]?.viewId ?? `doc-${draftDocId}`;
        initEditorSessionCache({
          viewId: draftViewId,
          docId: draftDocId,
          draftId: snap.draft_id,
          uri: snap.uri,
          title: snap.title,
          content: snap.content,
          encoding: snap.encoding,
          lineEnding: snap.line_ending,
          diskBaseline: snap.baseline,
          dirty: Boolean(recovery),
          missing: false,
          savedAny: false,
          wordWrap: prefs.wordWrap,
          fontSize: prefs.fontSize,
          indentKind: prefs.indentKind,
          tabSize: prefs.tabSize,
          mdPreviewOpen: false,
          autoSave: prefs.autoSave,
          liveFormat: prefs.liveFormat,
        });
      } catch (err) {
        setLastError(normalizeAppError(err));
        // A corrupt or missing body must not block the remaining drafts. Keep
        // the WAL untouched and let the user retry after the others.
        if (recovery) setRecoveries(prev => prev[0]?.draft_id === recovery.draft_id && prev.length > 1
          ? [...prev.slice(1), recovery] : prev);
      } finally {
        if (recovery) {
          recoveryPending.current = false;
          setRecoveryBusy(false);
        }
      }
    },
    [openTab, replaceTab, setLastError, t],
  );
  handleNewDraftRef.current = handleNewDraft;

  const restoreSessionDrafts = useCallback(async (uris: string[], expired: () => boolean) => {
    const items = await editorClient.listRecoveries().catch(() => []);
    const byUri = new Map(items.map(item => [`draft://${item.draft_id}`, item]));
    for (const uri of new Set(uris)) {
      if (expired()) return;
      const item = byUri.get(uri);
      if (item) await handleNewDraft(item, expired);
    }
  }, [handleNewDraft]);

  const handleOpenUriForEdit = useCallback(
    async (uri: string, line?: number, opts?: { forceReload?: boolean }) => {
      await handleOpenUri(uri);
      const found = useAppStore
        .getState()
        .tabs.find((tb) => !tb.preview && sameNormalizedDocUri(tb.uri, uri));
      if (!found || !isLightweightEditableExt(found.metadata.title)) return;
      if (editingSessionsRef.current[found.doc_id]) {
        if (opts?.forceReload) {
          await reloadTabRef.current(found.doc_id);
        }
        if (typeof line === 'number' && line >= 1) {
          setEditorJumpRequests((prev) => ({
            ...prev,
            [found.doc_id]: { line, seq: (prev[found.doc_id]?.seq ?? 0) + 1 },
          }));
        }
        return;
      }
      await handleRequestEdit(found, { line });
    },
    [handleOpenUri, handleRequestEdit, reloadTabRef],
  );

  const handleReloadedEditSession = useCallback(
    (docId: number, oldDraftId: string, fresh: EditorSessionSnapshot) => {
      const prevCache = getEditorSessionCache(oldDraftId);
      const prefs = getEditorPrefs();
      removeEditorSessionCache(oldDraftId);
      void editorClient.discardRecovery(oldDraftId).catch(() => {});
      void editorClient.closeDraft(oldDraftId).catch(() => {});
      const curViewId = useAppStore.getState().viewBindings[docId]?.viewId ?? `doc-${docId}`;
      initEditorSessionCache({
        viewId: curViewId,
        docId,
        draftId: fresh.draft_id,
        uri: fresh.uri,
        title: fresh.title,
        content: fresh.content,
        encoding: fresh.encoding,
        lineEnding: fresh.line_ending,
        mixedLineEndings: fresh.mixed_line_endings,
        diskBaseline: fresh.baseline,
        diskUnwatched: prevCache?.diskUnwatched,
        dirty: false,
        missing: false,
        savedAny: false,
        wordWrap: prevCache?.wordWrap ?? prefs.wordWrap,
        fontSize: prevCache?.fontSize ?? prefs.fontSize,
        mdPreviewOpen: prevCache?.mdPreviewOpen ?? false,
        mdOutlineOpen: prevCache?.mdOutlineOpen ?? false,
        indentKind: prevCache?.indentKind ?? prefs.indentKind,
        tabSize: prevCache?.tabSize ?? prefs.tabSize,
        autoSave: prevCache?.autoSave ?? prefs.autoSave,
        liveFormat: prevCache?.liveFormat ?? prefs.liveFormat,
      });
      const nextReloaded = { ...fresh, initialDirty: false };
      editingSessionsRef.current = { ...editingSessionsRef.current, [docId]: nextReloaded };
      setEditingSessions((prev) => ({
        ...prev,
        [docId]: nextReloaded,
      }));
    },
    [],
  );

  const handleSavedEditUri = useCallback(
    (
      tabItem: DocOpenResponse,
      draftId: string,
      nextUri: string,
      nextTitle: string,
      sizeBytes: number,
    ) => {
      updateEditorSessionCache(draftId, {
        uri: nextUri,
        title: nextTitle,
        missing: false,
        savedAny: true,
      });
      setEditingSessions((prev) => {
        const cur = prev[tabItem.doc_id];
        if (!cur) return prev;
        return {
          ...prev,
          [tabItem.doc_id]: { ...cur, uri: nextUri, title: nextTitle, size_bytes: sizeBytes },
        };
      });
      const dotIdx = nextTitle.lastIndexOf('.');
      const nextExt = dotIdx > 0 ? nextTitle.slice(dotIdx + 1).toLowerCase() : 'txt';
      useAppStore.setState((st) => ({
        tabs: st.tabs.map((tb) =>
          tb.doc_id === tabItem.doc_id
            ? {
                ...tb,
                detachedSource: false,
                uri: nextUri,
                metadata: {
                  ...tb.metadata,
                  title: nextTitle,
                  mime_or_ext: nextExt,
                  size_bytes: sizeBytes,
                },
              }
            : tb,
        ),
      }));
      // Promote a saved Ctrl+N draft (negative doc_id) or rebind a Save As target
      // (different file URI) onto a real engine document so relative images, File menu
      // disk actions, session restore, and external-change watching track the saved file.
      const oldDocId = tabItem.doc_id;
      const prevTabUri = tabItem.uri;
      if ((oldDocId < 0 || !sameNormalizedDocUri(prevTabUri, nextUri)) && nextUri.startsWith('file:')) {
        void engineClient
          .docOpen(nextUri)
          .then((opened) => {
            const cached = getEditorSessionCache(draftId);
            if (
              !useAppStore.getState().tabs.some((tb) => tb.doc_id === oldDocId) ||
              (cached && cached.uri !== nextUri)
            ) {
              void engineClient.docClose(opened.doc_id).catch(() => {});
              return;
            }
            const curEdit = editingSessionsRef.current[oldDocId];
            if (!curEdit || curEdit.draft_id !== draftId) {
              void engineClient.docClose(opened.doc_id).catch(() => {});
              return;
            }
            const promoted = replaceTab(oldDocId, opened, { allowDuplicate: true });
            if (!promoted) {
              void engineClient.docClose(opened.doc_id).catch(() => {});
              return;
            }
            const nextViewId =
              useAppStore.getState().viewBindings[opened.doc_id]?.viewId ?? `doc-${opened.doc_id}`;
            rebindEditorSessionDoc(draftId, opened.doc_id, nextViewId);
            updateEditorSessionCache(draftId, {
              diskUnwatched: false,
              ignoredDiskChange: undefined,
            });
            const nextSessions = { ...editingSessionsRef.current };
            delete nextSessions[oldDocId];
            nextSessions[opened.doc_id] = {
              ...curEdit,
              uri: opened.uri,
              title: opened.metadata.title,
              size_bytes: opened.metadata.size_bytes ?? sizeBytes,
            };
            editingSessionsRef.current = nextSessions;
            setEditingSessions((prev) => {
              const next = { ...prev };
              delete next[oldDocId];
              next[opened.doc_id] = nextSessions[opened.doc_id];
              return next;
            });
            if (oldDocId > 0 && opened.doc_id !== oldDocId) {
              void engineClient.docClose(oldDocId).catch(() => {});
            }
          })
          .catch(() => {});
      }
    },
    [replaceTab],
  );

  const cleanupEditSessionOnClose = useCallback(async (docId: number): Promise<boolean> => {
    const editSession = editingSessionsRef.current[docId];
    if (!editSession) return false;
    removeEditorSessionCache(editSession.draft_id);
    await editorClient.closeDraft(editSession.draft_id).catch(() => {});
    const nextSessions = { ...editingSessionsRef.current };
    delete nextSessions[docId];
    editingSessionsRef.current = nextSessions;
    setEditingSessions((prev) => {
      const next = { ...prev };
      delete next[docId];
      return next;
    });
    return true;
  }, []);

  return {
    editingSessions,
    editingSessionsRef,
    editorJumpRequests,
    recoveries,
    recoveryBusy,
    restoreSessionDrafts,
    dismissRecovery,
    handleRequestEdit,
    handleExitEditMode,
    handleNewDraft,
    handleOpenUriForEdit,
    handleReloadedEditSession,
    handleSavedEditUri,
    cleanupEditSessionOnClose,
  };
}
