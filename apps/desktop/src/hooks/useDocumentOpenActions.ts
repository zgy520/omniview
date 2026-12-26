import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { HistoryState } from '../generated/core';
import { requestTextDiff, type CompareMode, type CompareTarget } from '../components/explorer/compare';
import { isDirectoryUri, partitionDirectoryUris } from '../components/explorer/directoryUri';
import { noteFormalOpen } from '../components/explorer/previewLimiter';
import { clearEpubSpineCache } from '../services/epubClient';
import { engineClient } from '../services/engineClient';
import {
  allocateDormantDocId,
  createDormantTabPlaceholder,
  focusedView,
  useAppStore,
  type ClosedTabEntry,
  type DocSource,
  type ShellErrorInput,
  type ViewRef,
} from '../store/appStore';
import type { AppErrorPayload, DocOpenResponse } from '../types/engine';
import {
  appErrorI18nKey,
  normalizeAppError,
  sanitizeErrorParamsForDisplay,
} from '../utils/appError';
import { isEphemeralUri } from '../utils/clipboardPreview';
import { isPreviewTab } from '../utils/explorerPreview';
import { setPendingFragment } from '../utils/pendingFragments';
import { recordDocOpenReady } from '../utils/perfTrace';
import { carryReadingProgress } from '../utils/readingProgress';
import { formatResourceUriLocation } from '../utils/resourceUri';
import { runBoundedConcurrency } from '../utils/startup';
import { flushViewerState } from '../utils/viewerFlush';
import { transferRemoteImageConsent } from '../components/text/utils/remoteImages';

const BATCH_OPEN_CONCURRENCY = 4;

export function markDocOpenReady(doc: DocOpenResponse, startPerf: number): void {
  useAppStore.getState().setDocStartPerf(doc.doc_id, startPerf);
  recordDocOpenReady(doc.doc_id, doc.viewer_kind, startPerf, doc.open_ms);
}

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
  const [wakingDocIds, setWakingDocIds] = useState<number[]>([]);
  const wakingDocIdsRef = useRef<Set<number>>(new Set());
  const pickerPendingRef = useRef(false);
  const explorerPreviewSeqRef = useRef(0);
  const reloadingDocIdsRef = useRef<Set<number>>(new Set());
  const replaceTabSeqRef = useRef<Map<number, number>>(new Map());

  const wakeTabIfHibernated = useCallback(
    async (docId: number, policy = history.capture()) => {
      const state = useAppStore.getState();
      if (!state.hibernatedDocIds.includes(docId) || wakingDocIdsRef.current.has(docId)) {
        return;
      }
      const target = state.tabs.find((tb) => tb.doc_id === docId);
      if (!target) return;
      wakingDocIdsRef.current.add(docId);
      setWakingDocIds((ids) => [...ids, docId]);
      try {
        const startPerf = performance.now();
        const reopened = await engineClient.docOpen(target.uri, {
          recentEpoch: (await policy).recent_epoch,
        });
        if (useAppStore.getState().trayHibernated) {
          void engineClient.docClose(reopened.doc_id).catch(() => {});
          return;
        }
        const replaced = replaceTab(docId, reopened, { allowDuplicate: true });
        if (!replaced) {
          void engineClient.docClose(reopened.doc_id).catch(() => {});
          return;
        }
        clearEpubSpineCache(docId);
        markDocOpenReady(reopened, startPerf);
        transferRemoteImageConsent(docId, reopened.doc_id);
        setWakeError(docId, null);
        clearShellErrorsForUri(target.uri);
        clearShellErrorsForUri(reopened.uri);
      } catch (err) {
        if (!useAppStore.getState().tabs.some((tb) => tb.doc_id === docId)) {
          return;
        }
        // Keep the placeholder: dropping the tab would silently lose the
        // session entry. It stays marked with the error and can be retried,
        // revealed in the folder, opened externally, or removed.
        const normalized = normalizeAppError(err);
        setWakeError(docId, normalized);
        setLastError({ ...normalized, uri: target.uri, docId, retryKind: 'wake' });
      } finally {
        wakingDocIdsRef.current.delete(docId);
        setWakingDocIds((ids) => ids.filter((id) => id !== docId));
      }
    },
    [replaceTab, setLastError, setWakeError, clearShellErrorsForUri, history],
  );

  const wakeFromTray = useCallback(() => {
    if (!useAppStore.getState().trayHibernated) return;
    setTrayHibernated(false);
  }, [setTrayHibernated]);

  useEffect(() => {
    const onFocus = () => wakeFromTray();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        wakeFromTray();
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [wakeFromTray]);

  useEffect(() => {
    if (trayHibernated) return;
    for (const id of [primaryDocId, secondaryDocId]) {
      if (id !== null && hibernatedDocIds.includes(id) && !wakeErrors[id]) {
        void wakeTabIfHibernated(id);
      }
    }
  }, [trayHibernated, primaryDocId, secondaryDocId, hibernatedDocIds, wakeErrors, wakeTabIfHibernated]);

  /**
   * Opens one URI without touching the recent list. Returns true when a tab
   * for it is (now) open. Failures land in the error banner with the URI so
   * they can be retried / revealed / opened externally.
   */
  async function openUriInternal(
    uri: string,
    options: { fragment?: string | null; activate?: boolean; preview?: boolean; source?: DocSource } = {},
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
      await handleOpenUri(left.uri);
      return;
    }
    noteFormalOpen();
    // Both load behind the folder and are shown in one step: activating either
    // on its own would depend on which pane happens to have focus.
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

  /**
   * Opens several files: inserts ordered placeholders immediately so tabs
   * appear in requested order, opens up to `BATCH_OPEN_CONCURRENCY` files in
   * parallel, promotes each tab as soon as it finishes without waiting for
   * slower files, and refreshes the recent list once at the end.
   */
  async function handleOpenMany(
    uris: string[],
    batchHistory = history.capture(),
    source: 'startup' | 'interactive' = 'interactive',
  ): Promise<boolean> {
    // Three-entry routing (CLI / drag-drop / picker): directories open as
    // directory tabs, documents keep the existing batch path.
    const partitioned = partitionDirectoryUris(uris);
    for (const dirUri of partitioned.directories) openDirectoryTab(dirUri);
    const unique = [...new Set(partitioned.documents.filter((uri) => uri.length > 0))];
    if (unique.length === 0) return partitioned.directories.length > 0;
    if (unique.length === 1) {
      const opened = await openUriInternal(unique[0], { activate: true }, batchHistory);
      if (opened && mountedRef.current && source === 'interactive') await refreshRecentFiles();
      return opened;
    }

    if (useAppStore.getState().trayHibernated) {
      setTrayHibernated(false);
    }

    const initialState = useAppStore.getState();
    const newPlaceholders: DocOpenResponse[] = [];
    const tasks: Array<{ uri: string; placeholderId: number; isNewPlaceholder: boolean }> = [];
    let firstTargetId: number | null = null;
    let firstIsAlreadyLive = false;
    let anyOpened = false;

    for (const uri of unique) {
      const existing = initialState.tabs.find((tb) => tb.uri === uri);
      if (existing) {
        if (firstTargetId === null) firstTargetId = existing.doc_id;
        if (initialState.hibernatedDocIds.includes(existing.doc_id)) {
          tasks.push({ uri, placeholderId: existing.doc_id, isNewPlaceholder: false });
        } else {
          if (firstTargetId === existing.doc_id) firstIsAlreadyLive = true;
          anyOpened = true;
        }
      } else {
        const placeholderId = allocateDormantDocId();
        newPlaceholders.push(createDormantTabPlaceholder(uri, placeholderId));
        tasks.push({ uri, placeholderId, isNewPlaceholder: true });
        if (firstTargetId === null) firstTargetId = placeholderId;
      }
    }

    let preMarkedFirstId: number | null = null;
    if (
      firstTargetId !== null &&
      !firstIsAlreadyLive &&
      !wakingDocIdsRef.current.has(firstTargetId)
    ) {
      wakingDocIdsRef.current.add(firstTargetId);
      preMarkedFirstId = firstTargetId;
    }

    if (newPlaceholders.length > 0) {
      appendDormantTabs(
        newPlaceholders,
        firstTargetId !== null ? { activateDocId: firstTargetId } : undefined,
      );
      if (firstIsAlreadyLive && firstTargetId !== null) selectTab(firstTargetId);
    } else if (firstTargetId !== null) {
      selectTab(firstTargetId);
    }

    suppressLateEdit(batchHistory);
    let batchPendingActiveId: number | null = !firstIsAlreadyLive ? firstTargetId : null;

    try {
      await runBoundedConcurrency(tasks, BATCH_OPEN_CONCURRENCY, async (task) => {
        if (!mountedRef.current) return;
        const stillInTabs = useAppStore
          .getState()
          .tabs.some((tb) => tb.doc_id === task.placeholderId);
        if (!stillInTabs) {
          if (preMarkedFirstId === task.placeholderId) {
            wakingDocIdsRef.current.delete(task.placeholderId);
            preMarkedFirstId = null;
          }
          return;
        }
        if (
          wakingDocIdsRef.current.has(task.placeholderId) &&
          task.placeholderId !== preMarkedFirstId
        ) {
          return;
        }

        if (preMarkedFirstId === task.placeholderId) {
          preMarkedFirstId = null;
        }
        wakingDocIdsRef.current.add(task.placeholderId);
        setWakingDocIds((ids) =>
          ids.includes(task.placeholderId) ? ids : [...ids, task.placeholderId],
        );

        try {
          const startPerf = performance.now();
          const opened = await engineClient.docOpen(task.uri, {
            recentEpoch: (await batchHistory).recent_epoch,
          });
          if (!mountedRef.current || useAppStore.getState().trayHibernated) {
            void engineClient.docClose(opened.doc_id).catch(() => {});
            return;
          }

          clearShellErrorsForUri(task.uri);
          clearShellErrorsForUri(opened.uri);

          const curState = useAppStore.getState();
          if (!curState.tabs.some((tb) => tb.doc_id === task.placeholderId)) {
            void engineClient.docClose(opened.doc_id).catch(() => {});
            return;
          }

          const duplicate = curState.tabs.find(
            (tb) => tb.doc_id !== task.placeholderId && tb.uri === opened.uri,
          );
          if (duplicate) {
            void engineClient.docClose(opened.doc_id).catch(() => {});
            if (task.isNewPlaceholder) {
              closeTab(task.placeholderId);
            }
            if (
              batchPendingActiveId !== null &&
              curState.activeDocId === batchPendingActiveId &&
              batchPendingActiveId === task.placeholderId
            ) {
              selectTab(duplicate.doc_id);
              batchPendingActiveId = null;
            }
            anyOpened = true;
            return;
          }

          const wasPendingAnchor =
            batchPendingActiveId !== null && curState.activeDocId === batchPendingActiveId;
          const replaced = replaceTab(task.placeholderId, opened);
          if (!replaced) {
            void engineClient.docClose(opened.doc_id).catch(() => {});
            return;
          }

          markDocOpenReady(opened, startPerf);
          anyOpened = true;

          if (task.placeholderId === batchPendingActiveId) {
            // Replacing the first placeholder keeps its view but does not record
            // navigation. Only commit a successful open that is still in front.
            const front = focusedView(useAppStore.getState());
            if (front?.kind === 'document' && front.docId === opened.doc_id) {
              selectTab(opened.doc_id);
            }
            batchPendingActiveId = null;
          } else if (wasPendingAnchor) {
            selectTab(opened.doc_id);
            batchPendingActiveId = null;
          }
        } catch (err) {
          if (!mountedRef.current) return;
          setLastError({ ...normalizeAppError(err), uri: task.uri, retryKind: 'open' as const });
          const curState = useAppStore.getState();
          if (task.isNewPlaceholder && curState.tabs.some((tb) => tb.doc_id === task.placeholderId)) {
            const wasPendingActive = batchPendingActiveId === task.placeholderId;
            const wasActive = curState.activeDocId === task.placeholderId;
            closeTab(task.placeholderId);
            if (wasPendingActive || wasActive) {
              const afterState = useAppStore.getState();
              const liveTab = afterState.tabs.find(
                (tb) => !afterState.hibernatedDocIds.includes(tb.doc_id),
              );
              if (liveTab) {
                selectTab(liveTab.doc_id);
                batchPendingActiveId = null;
              } else {
                const nextTask = tasks.find((tk) =>
                  afterState.tabs.some((tb) => tb.doc_id === tk.placeholderId),
                );
                if (nextTask) {
                  selectTab(nextTask.placeholderId);
                  if (wasPendingActive) batchPendingActiveId = nextTask.placeholderId;
                } else {
                  batchPendingActiveId = null;
                }
              }
            }
          } else if (!task.isNewPlaceholder) {
            setWakeError(task.placeholderId, normalizeAppError(err));
          }
        } finally {
          suppressLateEdit(batchHistory);
          wakingDocIdsRef.current.delete(task.placeholderId);
          setWakingDocIds((ids) => ids.filter((id) => id !== task.placeholderId));
        }
      });
    } finally {
      if (preMarkedFirstId !== null) {
        wakingDocIdsRef.current.delete(preMarkedFirstId);
      }
    }

    if (anyOpened && mountedRef.current && source === 'interactive') await refreshRecentFiles();
    return anyOpened;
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

  async function handleReloadTab(docId: number): Promise<boolean> {
    closeContextMenu();
    const target = useAppStore.getState().tabs.find((tb) => tb.doc_id === docId);
    if (!target || isEphemeralUri(target.uri) || reloadingDocIdsRef.current.has(docId)) return false;
    if (useAppStore.getState().hibernatedDocIds.includes(docId)) {
      await wakeTabIfHibernated(docId);
      return false;
    }
    reloadingDocIdsRef.current.add(docId);
    try {
      const { recent_epoch } = await history.capture();
      await flushViewerState(docId);
      const stateAfterFlush = useAppStore.getState();
      const flushedTab = stateAfterFlush.tabs.find((tb) => tb.doc_id === docId);
      if (!flushedTab) {
        return false;
      }
      const flushedViewerState =
        stateAfterFlush.viewerStates[docId] ??
        (flushedTab.view_state && typeof flushedTab.view_state === 'object'
          ? flushedTab.view_state
          : null);
      const flushedAnchor = flushedTab.last_anchor ?? null;
      const flushedZoom = flushedTab.zoom_scale;

      const startPerf = performance.now();
      const reopenedRaw = await engineClient.docOpen(flushedTab.uri, {
        recentEpoch: recent_epoch,
        ...(isPreviewTab(flushedTab) ? { preview: true } : {}),
      });
      const reopened = isPreviewTab(flushedTab)
        ? { ...reopenedRaw, preview: true }
        : reopenedRaw;
      // When the file was edited on disk (new file_id) or recent history is disabled,
      // `docOpen` returns an empty reading state. Carry over the flushed position and
      // view settings for an explicit in-tab reload whenever the viewer kind matches.
      const sameViewerKind = reopened.viewer_kind === flushedTab.viewer_kind;
      const shouldCarryOver =
        sameViewerKind && (flushedViewerState !== null || flushedAnchor !== null);
      const carriedTab: DocOpenResponse = shouldCarryOver
        ? {
            ...reopened,
            last_anchor: flushedAnchor ?? reopened.last_anchor,
            zoom_scale:
              typeof flushedZoom === 'number' && Number.isFinite(flushedZoom) && flushedZoom > 0
                ? flushedZoom
                : reopened.zoom_scale,
            view_state: flushedViewerState ?? reopened.view_state,
          }
        : reopened;
      const replaced = replaceTab(
        docId,
        carriedTab,
        sameViewerKind && flushedViewerState
          ? { viewerState: flushedViewerState, allowDuplicate: true }
          : { allowDuplicate: true },
      );
      if (!replaced) {
        void engineClient.docClose(reopened.doc_id).catch(() => {});
        return false;
      }
      clearEpubSpineCache(docId);
      markDocOpenReady(reopened, startPerf);
      // Still the same opening of the file: choices made for it carry over.
      transferRemoteImageConsent(docId, reopened.doc_id);
      clearShellErrorsForUri(flushedTab.uri);
      clearShellErrorsForUri(reopened.uri);
      if (
        !isPreviewTab(flushedTab) &&
        shouldCarryOver &&
        flushedViewerState &&
        reopened.file_id !== flushedTab.file_id
      ) {
        void carryReadingProgress(reopened.doc_id, flushedViewerState).catch(() => {});
      }
      // Closing the superseded session is best-effort: the tab already shows
      // the fresh document either way.
      await engineClient.docClose(docId).catch(() => {});
      if (!isPreviewTab(flushedTab)) await refreshRecentFiles();
      return true;
    } catch (err) {
      if (!useAppStore.getState().tabs.some((tb) => tb.doc_id === docId)) {
        return false;
      }
      setLastError({ ...normalizeAppError(err), uri: target.uri, docId, retryKind: 'reload' });
      return false;
    } finally {
      reloadingDocIdsRef.current.delete(docId);
    }
  }

  /**
   * WS-04 same-file dual open: a fresh engine session (independent doc_id and
   * viewId) for a URI that may already be open. The new instance starts from
   * the carried view state but evolves independently afterwards.
   */
  async function openDuplicateInstance(
    uri: string,
    options: {
      inSplit?: boolean;
      source?: DocSource;
      allowDuplicate?: boolean;
      carry?: Pick<ClosedTabEntry, 'viewState' | 'anchor' | 'zoomScale'> | null;
    } = {},
  ): Promise<boolean> {
    if (isEphemeralUri(uri)) return false;
    if (useAppStore.getState().trayHibernated) {
      setTrayHibernated(false);
    }
    try {
      const startPerf = performance.now();
      const { recent_epoch } = await history.capture();
      const openedRaw = await engineClient.docOpen(uri, { recentEpoch: recent_epoch });
      const carry = options.carry ?? null;
      const carriedViewState = carry?.viewState
        ? (JSON.parse(JSON.stringify(carry.viewState)) as Record<string, unknown>)
        : null;
      const opened: DocOpenResponse = carry
        ? {
            ...openedRaw,
            last_anchor: carry.anchor ?? openedRaw.last_anchor,
            zoom_scale:
              Number.isFinite(carry.zoomScale) && carry.zoomScale > 0
                ? carry.zoomScale
                : openedRaw.zoom_scale,
            view_state: carriedViewState ?? openedRaw.view_state,
          }
        : openedRaw;
      const inserted = openTab(opened, {
        activate: true,
        allowDuplicate: options.allowDuplicate ?? true,
        openInSecondary: options.inSplit === true,
        source: options.source,
      });
      if (!inserted) {
        void engineClient.docClose(opened.doc_id).catch(() => {});
        return false;
      }
      if (carriedViewState) {
        useAppStore.getState().setViewerState(opened.doc_id, carriedViewState);
      }
      clearShellErrorsForUri(uri);
      clearShellErrorsForUri(opened.uri);
      markDocOpenReady(opened, startPerf);
      await refreshRecentFiles();
      return true;
    } catch (err) {
      setLastError({ ...normalizeAppError(err), uri, retryKind: 'open' });
      return false;
    }
  }

  async function handleDuplicateTab(docId: number, inSplit = false): Promise<boolean> {
    const state = useAppStore.getState();
    const target = state.tabs.find((tb) => tb.doc_id === docId);
    if (!target || isEphemeralUri(target.uri) || isPreviewTab(target)) return false;
    if (inSplit) {
      // The source instance becomes the primary pane; the copy opens beside it.
      if (state.secondaryDocId === docId) {
        swapSplitPanes();
      } else if (state.activeDocId !== docId) {
        exitSplit();
        selectTab(docId);
      }
    }
    if (!useAppStore.getState().hibernatedDocIds.includes(docId)) {
      await flushViewerState(docId);
    }
    const current = useAppStore.getState();
    const flushed = current.tabs.find((tb) => tb.doc_id === docId);
    if (!flushed) return false;
    return openDuplicateInstance(flushed.uri, {
      inSplit,
      source: current.docSources[current.viewBindings[docId]?.viewId],
      carry: {
        viewState: current.viewerStates[docId] ?? flushed.view_state,
        anchor: flushed.last_anchor,
        zoomScale: flushed.zoom_scale,
      },
    });
  }

  async function handleReplaceTabUri(
    oldDocId: number,
    primaryUri: string,
    fallbackUris: string[] = [],
  ) {
    const candidates = [primaryUri, ...fallbackUris];
    const replaceHistory = history.capture();
    const seq = (replaceTabSeqRef.current.get(oldDocId) ?? 0) + 1;
    replaceTabSeqRef.current.set(oldDocId, seq);
    let skippedErr: AppErrorPayload | null = null;
    let skippedUri: string | null = null;

    try {
      for (const nextUri of candidates) {
        if (
          replaceTabSeqRef.current.get(oldDocId) !== seq ||
          !useAppStore.getState().tabs.some((tb) => tb.doc_id === oldDocId)
        ) {
          return;
        }
        const existing = useAppStore.getState().tabs.find((tb) => tb.uri === nextUri);
        if (existing) {
          clearShellErrorsForUri(nextUri);
          if (existing.doc_id !== oldDocId) {
            selectTab(existing.doc_id);
          }
          return;
        }
        try {
          const startPerf = performance.now();
          const opened = await engineClient.docOpen(nextUri, {
            recentEpoch: (await replaceHistory).recent_epoch,
          });
          const curState = useAppStore.getState();
          const stillPresent = curState.tabs.some((tb) => tb.doc_id === oldDocId);
          if (replaceTabSeqRef.current.get(oldDocId) !== seq || !stillPresent) {
            void engineClient.docClose(opened.doc_id).catch(() => {});
            return;
          }
          const collision = curState.tabs.find(
            (tb) => tb.doc_id !== oldDocId && tb.uri === opened.uri,
          );
          if (collision) {
            if (curState.hibernatedDocIds.includes(collision.doc_id)) {
              const replacedCollision = replaceTab(collision.doc_id, opened);
              if (replacedCollision) {
                clearEpubSpineCache(collision.doc_id);
                markDocOpenReady(opened, startPerf);
                if (curState.activeDocId === oldDocId) selectTab(opened.doc_id);
              } else {
                void engineClient.docClose(opened.doc_id).catch(() => {});
              }
            } else {
              void engineClient.docClose(opened.doc_id).catch(() => {});
              if (curState.activeDocId === oldDocId) selectTab(collision.doc_id);
            }
            return;
          }
          const replaced = replaceTab(oldDocId, opened);
          if (!replaced) {
            void engineClient.docClose(opened.doc_id).catch(() => {});
            return;
          }
          suppressLateEdit(replaceHistory);
          clearEpubSpineCache(oldDocId);
          markDocOpenReady(opened, startPerf);
          clearShellErrorsForUri(nextUri);
          clearShellErrorsForUri(opened.uri);
          if (skippedUri) clearShellErrorsForUri(skippedUri);
          if (skippedErr && skippedUri) {
            const skippedName = formatResourceUriLocation(skippedUri).fileName;
            showShellToast(
              `${skippedName}: ${t(
                appErrorI18nKey(skippedErr),
                sanitizeErrorParamsForDisplay(skippedErr.params),
              )}`,
            );
          }
          void (async () => {
            await flushViewerState(oldDocId);
            await engineClient.docClose(oldDocId).catch(() => {});
            await refreshRecentFiles();
          })().catch(() => {});
          return;
        } catch (err) {
          skippedUri = nextUri;
          skippedErr = normalizeAppError(err);
        }
      }

      if (
        skippedErr &&
        skippedUri &&
        replaceTabSeqRef.current.get(oldDocId) === seq &&
        useAppStore.getState().tabs.some((tb) => tb.doc_id === oldDocId)
      ) {
        setLastError({ ...skippedErr, uri: skippedUri, docId: oldDocId, retryKind: 'open' });
      }
    } finally {
      if (replaceTabSeqRef.current.get(oldDocId) === seq) {
        replaceTabSeqRef.current.delete(oldDocId);
      }
    }
  }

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
