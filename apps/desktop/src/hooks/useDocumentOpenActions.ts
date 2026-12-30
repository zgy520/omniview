import { useCallback, useRef, type MutableRefObject } from 'react';
import type { EditorSessionSnapshot, HistoryState } from '../generated/core';
import { requestTextDiff, type CompareMode, type CompareTarget } from '../components/explorer/compare';
import { isDirectoryUri } from '../utils/directoryUri';
import { noteFormalOpen } from '../components/explorer/previewLimiter';
import { clearEpubSpineCache } from '../services/epubClient';
import { engineClient } from '../services/engineClient';
import { getEditorPrefs } from '../services/phase2Prefs';
import {
  focusedView,
  useAppStore,
  type ClosedTabEntry,
  type DocSource,
  type ShellErrorInput,
  type ViewRef,
} from '../store/appStore';
import type { AppErrorPayload, DocOpenResponse } from '../types/engine';
import { normalizeAppError } from '../utils/appError';
import { isPreviewTab } from '../utils/explorerPreview';
import { isLightweightEditableExt } from '../utils/lightweightEditing';
import { setPendingFragment } from '../utils/pendingFragments';
import { openManyDocuments } from './documentOpen/docBatchOpen';
import { markDocOpenReady } from './documentOpen/docOpenReady';
import {
  duplicateDocumentTab,
  openDuplicateDocumentInstance,
  reloadTabDocument,
  replaceDocumentTabUri,
} from './documentOpen/docTabMutations';
import { useDocumentWake } from './documentOpen/useDocumentWake';

export { markDocOpenReady };

export interface UseDocumentOpenActionsOptions {
  trayHibernated: boolean;
  primaryDocId: number | null;
  secondaryDocId: number | null;
  hibernatedDocIds: number[];
  wakeErrors: Record<number, AppErrorPayload>;
  mountedRef: MutableRefObject<boolean>;
  closeOneTabRef: MutableRefObject<(docId: number) => Promise<boolean>>;
  history: { capture: () => Promise<HistoryState> };
  suppressLateEdit: (policy: Promise<HistoryState>) => void;
  refreshRecentFiles: () => Promise<void>;
  handleRequestEdit: (tab: DocOpenResponse, ctx?: { line?: number; encoding?: string }) => Promise<void>;
  editingSessionsRef?: MutableRefObject<Record<number, EditorSessionSnapshot & { initialDirty?: boolean }>>;
  onReloadedEditSession?: (docId: number, oldDraftId: string, fresh: EditorSessionSnapshot) => void;
  showShellToast: (message: string) => void;
  closeContextMenu: () => void;
  closeFileMenu: () => void;
  t: (key: string, params?: Record<string, unknown>) => string;
  openTab: ReturnType<typeof useAppStore.getState>['openTab'];
  appendDormantTabs: ReturnType<typeof useAppStore.getState>['appendDormantTabs'];
  replaceTab: ReturnType<typeof useAppStore.getState>['replaceTab'];
  selectTab: ReturnType<typeof useAppStore.getState>['selectTab'];
  closeTab: ReturnType<typeof useAppStore.getState>['closeTab'];
  openDirectoryTab: ReturnType<typeof useAppStore.getState>['openDirectoryTab'];
  selectDirectoryTab: ReturnType<typeof useAppStore.getState>['selectDirectoryTab'];
  goPreviousLocation: ReturnType<typeof useAppStore.getState>['goPreviousLocation'];
  swapSplitPanes: ReturnType<typeof useAppStore.getState>['swapSplitPanes'];
  exitSplit: ReturnType<typeof useAppStore.getState>['exitSplit'];
  setDocSource: ReturnType<typeof useAppStore.getState>['setDocSource'];
  returnToSource: ReturnType<typeof useAppStore.getState>['returnToSource'];
  locateInExplorer: ReturnType<typeof useAppStore.getState>['locateInExplorer'];
  markFavoriteUnavailable: ReturnType<typeof useAppStore.getState>['markFavoriteUnavailable'];
  setTrayHibernated: ReturnType<typeof useAppStore.getState>['setTrayHibernated'];
  setWakeError: ReturnType<typeof useAppStore.getState>['setWakeError'];
  clearShellErrorsForUri: ReturnType<typeof useAppStore.getState>['clearShellErrorsForUri'];
  setLastError: (err: ShellErrorInput | null) => void;
}

export function useDocumentOpenActions({
  trayHibernated,
  primaryDocId,
  secondaryDocId,
  hibernatedDocIds,
  wakeErrors,
  mountedRef,
  closeOneTabRef,
  history,
  suppressLateEdit,
  refreshRecentFiles,
  handleRequestEdit,
  editingSessionsRef,
  onReloadedEditSession,
  showShellToast,
  closeContextMenu,
  closeFileMenu,
  t,
  openTab,
  appendDormantTabs,
  replaceTab,
  selectTab,
  closeTab,
  openDirectoryTab,
  selectDirectoryTab,
  goPreviousLocation,
  swapSplitPanes,
  exitSplit,
  setDocSource,
  returnToSource,
  locateInExplorer,
  markFavoriteUnavailable,
  setTrayHibernated,
  setWakeError,
  clearShellErrorsForUri,
  setLastError,
}: UseDocumentOpenActionsOptions) {
  const pickerPendingRef = useRef(false);
  const explorerPreviewSeqRef = useRef(0);
  const reloadingDocIdsRef = useRef<Set<number>>(new Set());
  const replaceTabSeqRef = useRef<Map<number, number>>(new Map());

  const { wakingDocIds, wakingDocIdsRef, setWakingDocIds, wakeTabIfHibernated } = useDocumentWake({
    trayHibernated,
    primaryDocId,
    secondaryDocId,
    hibernatedDocIds,
    wakeErrors,
    history,
    replaceTab,
    setTrayHibernated,
    setWakeError,
    clearShellErrorsForUri,
    setLastError,
  });

  const mutationsCtx = {
    reloadingDocIdsRef,
    replaceTabSeqRef,
    editingSessionsRef,
    onReloadedEditSession,
    history,
    suppressLateEdit,
    refreshRecentFiles,
    wakeTabIfHibernated,
    showShellToast,
    closeContextMenu,
    t,
    openTab,
    replaceTab,
    selectTab,
    swapSplitPanes,
    exitSplit,
    setTrayHibernated,
    clearShellErrorsForUri,
    setLastError,
  };

  /**
   * Opens one URI without touching the recent list. Returns true when a tab
   * for it is (now) open. Failures land in the error banner with the URI so
   * they can be retried / revealed / opened externally.
   */
  async function openUriInternal(
    uri: string,
    options: {
      fragment?: string | null;
      activate?: boolean;
      preview?: boolean;
      source?: DocSource;
      skipAutoEdit?: boolean;
    } = {},
    policy = history.capture(),
  ): Promise<boolean> {
    if (useAppStore.getState().trayHibernated) {
      setTrayHibernated(false);
    }
    const existing = useAppStore.getState().tabs.find((tb) => tb.uri === uri);
    if (existing) {
      clearShellErrorsForUri(uri);
      if (options.fragment) setPendingFragment(existing.uri, options.fragment);
      if (options.activate ?? true) selectTab(existing.doc_id);
      if (useAppStore.getState().hibernatedDocIds.includes(existing.doc_id)) {
        await wakeTabIfHibernated(existing.doc_id, policy);
        return !useAppStore.getState().hibernatedDocIds.includes(existing.doc_id);
      }
      return true;
    }
    try {
      const startPerf = performance.now();
      const captured = await policy;
      const openedRaw = await engineClient.docOpen(uri, {
        recentEpoch: captured.recent_epoch,
        ...(options.preview ? { preview: true } : {}),
      });
      const opened = options.preview ? { ...openedRaw, preview: true } : openedRaw;
      // A manual open can finish after a clear. Keep it readable without
      // mistaking its late tab insertion for a fresh workspace edit.
      clearShellErrorsForUri(uri);
      clearShellErrorsForUri(opened.uri);
      const duplicate = useAppStore
        .getState()
        .tabs.find((tb) => tb.uri === opened.uri && tb.doc_id !== opened.doc_id);
      if (duplicate) {
        if (options.fragment) setPendingFragment(opened.uri, options.fragment);
        if (useAppStore.getState().hibernatedDocIds.includes(duplicate.doc_id)) {
          const replaced = replaceTab(duplicate.doc_id, opened);
          if (replaced) {
            clearEpubSpineCache(duplicate.doc_id);
            markDocOpenReady(opened, startPerf);
            if (options.activate ?? true) selectTab(opened.doc_id);
          } else {
            const live = useAppStore.getState().tabs.find((tb) => tb.uri === opened.uri);
            if (live) {
              void engineClient.docClose(opened.doc_id).catch(() => {});
              if (options.activate ?? true) selectTab(live.doc_id);
            } else {
              const inserted = openTab(opened, {
                activate: options.activate ?? true,
                source: options.source,
              });
              if (inserted) {
                markDocOpenReady(opened, startPerf);
              } else {
                void engineClient.docClose(opened.doc_id).catch(() => {});
              }
            }
          }
        } else {
          void engineClient.docClose(opened.doc_id).catch(() => {});
          if (options.activate ?? true) selectTab(duplicate.doc_id);
        }
        suppressLateEdit(policy);
        return true;
      }
      if (options.fragment) setPendingFragment(opened.uri, options.fragment);
      const inserted = openTab(opened, {
        activate: options.activate ?? true,
        source: options.source,
      });
      suppressLateEdit(policy);
      if (inserted) {
        markDocOpenReady(opened, startPerf);
        if (
          !options.preview &&
          !options.skipAutoEdit &&
          getEditorPrefs().defaultOpenInEditMode &&
          opened.viewer_kind === 'text' &&
          isLightweightEditableExt(opened.metadata.title) &&
          !opened.metadata.title.toLowerCase().endsWith('.log') &&
          (opened.metadata.size_bytes ?? 0) <= 2 * 1024 * 1024
        ) {
          void handleRequestEdit(opened);
        }
      } else {
        void engineClient.docClose(opened.doc_id).catch(() => {});
      }
      if (!options.preview) markFavoriteUnavailable(opened.uri, false);
      return true;
    } catch (err) {
      if (!options.preview) markFavoriteUnavailable(uri, true);
      setLastError({ ...normalizeAppError(err), uri, retryKind: 'open' });
      return false;
    }
  }

  /** Enter / formal open: preview becomes a regular tab (records history). */
  async function promotePreviewTab(docId: number, source?: DocSource) {
    const target = useAppStore.getState().tabs.find((tb) => tb.doc_id === docId);
    if (!target || !isPreviewTab(target)) return;
    explorerPreviewSeqRef.current += 1;
    if (!(await closeOneTabRef.current(docId))) return;
    const opened = await openUriInternal(target.uri, { source });
    if (opened) await refreshRecentFiles();
  }

  async function closePreviewAndRestoreFocus(docId: number) {
    explorerPreviewSeqRef.current += 1;
    if (await closeOneTabRef.current(docId)) {
      await engineClient.explorerPreviewRestoreFocus().catch(() => false);
    }
  }

  async function handleOpenUri(
    uri: string,
    fragment?: string | null,
    source?: DocSource,
  ): Promise<boolean> {
    // Formal opens never queue behind preview backlog (EXP-08a).
    noteFormalOpen();
    if (isDirectoryUri(uri)) {
      openDirectoryTab(uri);
      return true;
    }
    const existing = useAppStore.getState().tabs.find((tb) => tb.uri === uri);
    if (existing && isPreviewTab(existing)) {
      await promotePreviewTab(existing.doc_id, source);
      return useAppStore.getState().tabs.some((tb) => tb.uri === uri && !isPreviewTab(tb));
    }
    const existingView = existing && useAppStore.getState().viewBindings[existing.doc_id]?.viewId;
    const opened = await openUriInternal(uri, { fragment, source });
    if (opened && source && existingView) {
      const state = useAppStore.getState();
      const target = state.tabs.find((tb) => state.viewBindings[tb.doc_id]?.viewId === existingView);
      if (target) setDocSource(target.doc_id, source);
    }
    if (opened) await refreshRecentFiles();
    return opened;
  }

  /** EXP-15: two selected items side by side (two text files: a diff). Already
   *  open instances are reused, so no other tab loses its reading position. */
  async function handleCompareSelected(
    mode: CompareMode,
    [left, right]: [CompareTarget, CompareTarget],
  ) {
    const uris = [left.uri, right.uri];
    if (mode === 'text_diff' && !uris.some(isDirectoryUri)) {
      requestTextDiff(left.uri, right.uri, right.name);
      await openUriInternal(left.uri, { skipAutoEdit: true });
      await refreshRecentFiles();
      return;
    }
    noteFormalOpen();
    const viewOf = (uri: string): ViewRef | null => {
      const { tabs: docs, directoryTabs: folders } = useAppStore.getState();
      const folder = folders.find((tab) => tab.uri === uri);
      if (folder) return { kind: 'directory', viewId: folder.viewId };
      const found = docs.find((tab) => tab.uri === uri && !isPreviewTab(tab));
      return found ? { kind: 'document', docId: found.doc_id } : null;
    };
    for (const uri of uris) {
      const preview = useAppStore
        .getState()
        .tabs.find((tab) => tab.uri === uri && isPreviewTab(tab));
      if (isDirectoryUri(uri)) openDirectoryTab(uri, { activate: false });
      else if (preview) await promotePreviewTab(preview.doc_id);
      else if (!(await openUriInternal(uri, { activate: false }))) break;
    }
    const first = viewOf(left.uri);
    const second = viewOf(right.uri);
    if (first && !(second && useAppStore.getState().showSideBySide(first, second))) {
      if (first.kind === 'directory') selectDirectoryTab(first.viewId);
      else selectTab(first.docId);
    }
    await refreshRecentFiles();
  }

  /** A link followed inside a document keeps the folder that document came from,
   *  so the way back survives any number of jumps (EXP-32). */
  async function handleOpenLinkedUri(uri: string, fragment?: string | null): Promise<boolean> {
    const state = useAppStore.getState();
    const from = focusedView(state);
    const source =
      from?.kind === 'document' && !state.tabs.some((tb) => tb.uri === uri)
        ? state.docSources[state.viewBindings[from.docId]?.viewId]
        : undefined;
    return handleOpenUri(uri, fragment, source);
  }

  /** One key goes from a file to its folder, and from a folder back to the file. */
  function handleReturnToFolder(): boolean {
    const state = useAppStore.getState();
    const from = focusedView(state);
    if (from?.kind === 'directory') return goPreviousLocation();
    const tab = from ? state.tabs.find((tb) => tb.doc_id === from.docId) : undefined;
    if (!tab || !tab.uri.startsWith('file:')) return false;
    return returnToSource(tab.doc_id) || locateInExplorer(tab.uri);
  }

  /** OPEN-03: isolated preview tab; switching selection replaces it. */
  async function handleExplorerPreview(uri: string) {
    const seq = ++explorerPreviewSeqRef.current;
    const state = useAppStore.getState();
    const formal = state.tabs.find((tb) => tb.uri === uri && !isPreviewTab(tb));
    if (formal) {
      selectTab(formal.doc_id);
      return;
    }
    for (const tab of state.tabs.filter((tb) => isPreviewTab(tb) && tb.uri !== uri)) {
      await closeOneTabRef.current(tab.doc_id);
    }
    if (seq !== explorerPreviewSeqRef.current) return;
    const opened = await openUriInternal(uri, { preview: true });
    if (opened && seq !== explorerPreviewSeqRef.current) {
      const stale = useAppStore
        .getState()
        .tabs.find((tb) => tb.uri === uri && isPreviewTab(tb));
      if (stale) await closeOneTabRef.current(stale.doc_id);
    }
  }

  async function handleOpenMany(
    uris: string[],
    batchHistory = history.capture(),
    source: 'startup' | 'interactive' = 'interactive',
  ): Promise<boolean> {
    return openManyDocuments(
      {
        mountedRef,
        wakingDocIdsRef,
        setWakingDocIds,
        suppressLateEdit,
        refreshRecentFiles,
        openUriInternal,
        openDirectoryTab,
        setTrayHibernated,
        appendDormantTabs,
        selectTab,
        closeTab,
        replaceTab,
        clearShellErrorsForUri,
        setWakeError,
        setLastError,
      },
      uris,
      batchHistory,
      source,
    );
  }

  async function handlePickFiles() {
    if (pickerPendingRef.current) return;
    pickerPendingRef.current = true;
    let uris: string[];
    try {
      uris = await engineClient.pickFileUris();
    } catch (err) {
      setLastError({ ...normalizeAppError(err), retryKind: 'pick' });
      return;
    } finally {
      pickerPendingRef.current = false;
    }
    if (uris.length > 0) await handleOpenMany(uris);
  }

  async function handlePickDirectory() {
    if (pickerPendingRef.current) return;
    pickerPendingRef.current = true;
    let uri: string | null;
    try {
      uri = await engineClient.pickDirectoryUri();
    } catch (err) {
      setLastError({ ...normalizeAppError(err), retryKind: 'pick_directory' });
      return;
    } finally {
      pickerPendingRef.current = false;
    }
    if (uri) openDirectoryTab(uri);
  }

  const handleReloadTab = (docId: number): Promise<boolean> =>
    reloadTabDocument(mutationsCtx, docId);

  const openDuplicateInstance = (
    uri: string,
    options: {
      inSplit?: boolean;
      source?: DocSource;
      allowDuplicate?: boolean;
      carry?: Pick<ClosedTabEntry, 'viewState' | 'anchor' | 'zoomScale'> | null;
    } = {},
  ): Promise<boolean> => openDuplicateDocumentInstance(mutationsCtx, uri, options);

  const handleDuplicateTab = (docId: number, inSplit = false): Promise<boolean> =>
    duplicateDocumentTab(mutationsCtx, docId, inSplit);

  const handleReplaceTabUri = (
    oldDocId: number,
    primaryUri: string,
    fallbackUris: string[] = [],
  ): Promise<void> => replaceDocumentTabUri(mutationsCtx, oldDocId, primaryUri, fallbackUris);

  async function handleCopyFilePath(fullPath: string) {
    closeFileMenu();
    closeContextMenu();
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(fullPath);
        if (!mountedRef.current) return;
        showShellToast(t('menu.path_copied'));
      } catch {
        // Ignore clipboard denial in restricted environments
      }
    }
  }

  async function handleRevealInFolder(uri: string) {
    closeContextMenu();
    try {
      await engineClient.revealInFileManager(uri);
    } catch (err) {
      setLastError({ ...normalizeAppError(err), uri });
    }
  }

  async function handleOpenWithDefaultApp(uri: string) {
    closeContextMenu();
    closeFileMenu();
    try {
      await engineClient.openWithDefaultApp(uri);
    } catch (err) {
      setLastError({ ...normalizeAppError(err), uri, retryKind: 'open' });
    }
  }

  const handleExplorerEditDocument = useCallback(
    async (uri: string, source?: DocSource) => {
      const opened = await handleOpenUri(uri, undefined, source);
      if (opened) {
        const lower = uri.toLowerCase();
        const tabToEdit = useAppStore
          .getState()
          .tabs.find(
            (tb) =>
              !tb.preview &&
              (tb.uri === uri || (uri.startsWith('file:') && tb.uri.toLowerCase() === lower)),
          );
        if (tabToEdit) void handleRequestEdit(tabToEdit);
      }
      return opened;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [handleRequestEdit],
  );

  const handleExplorerOpenDocument = useCallback(
    async (
      uri: string,
      source?: DocSource,
      promotion?: { previewDocId: number; fingerprint: string },
    ) => {
      const opened = await handleOpenUri(uri, undefined, source);
      if (opened && promotion) {
        const state = useAppStore.getState();
        const formal = state.tabs.find((tb) => tb.uri === uri && !tb.preview);
        const previewState = state.viewerStates[promotion.previewDocId];
        if (formal && formal.fast_fingerprint === promotion.fingerprint && previewState) {
          state.setViewerState(formal.doc_id, previewState);
        }
      }
      return opened;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  return {
    wakingDocIds,
    wakeTabIfHibernated,
    openUriInternal,
    handleOpenUri,
    handleCompareSelected,
    handleOpenLinkedUri,
    handleReturnToFolder,
    handleExplorerPreview,
    closePreviewAndRestoreFocus,
    promotePreviewTab,
    handleOpenMany,
    handlePickFiles,
    handlePickDirectory,
    handleReloadTab,
    openDuplicateInstance,
    handleDuplicateTab,
    handleReplaceTabUri,
    handleCopyFilePath,
    handleRevealInFolder,
    handleOpenWithDefaultApp,
    handleExplorerEditDocument,
    handleExplorerOpenDocument,
  };
}
