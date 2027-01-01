import { useCallback, useRef, type MutableRefObject } from 'react';
import { clearExplorerSessions } from '../components/explorer/sessionCache';
import { clearLoadedFiles } from '../components/explorer/loadedFiles';
import { flushQuickAccess } from '../components/explorer/quickAccess';
import { clearImageDirectoryCache } from '../components/image/imageDirectoryCache';
import { revokeRemoteImageConsent } from '../components/text/utils/remoteImages';
import { engineClient } from '../services/engineClient';
import {
  flushAllDirtyEditorRecoveries,
  getEditorSessionCache,
} from '../services/editorSessionCache';
import { getEditorPrefs } from '../services/phase2Prefs';
import { isTauriRuntime } from '../services/transport';
import { clearEpubSpineCache } from '../services/epubClient';
import { explorerClient } from '../services/explorerClient';
import {
  displayViewOrder,
  focusedView,
  useAppStore,
  type ClosedTabEntry,
  type DocSource,
  type ShellErrorInput,
  type ViewRef,
} from '../store/appStore';
import { normalizeAppError } from '../utils/appError';
import {
  confirmCloseViews,
  confirmCloseViewsDetailed,
  hasDirtyViews,
  hasDirtyViewsExcluding,
} from '../utils/dirtyGuardRegistry';
import { isPreviewTab } from '../utils/explorerPreview';
import { holdForQuit, releaseQuitHold } from '../utils/quitHold';
import { withDeadline } from '../utils/startup';
import { flushAllViewerStates, flushViewerState } from '../utils/viewerFlush';
import { defaultWindowHandoffGuard } from '../utils/windowHandoff';
import { resolveViewCapabilities } from '../viewers/viewRegistry';

export interface UseTabCloseAndWindowLifecycleOptions {
  sessionDraftIds: () => ReadonlySet<string>;
  windowId: string;
  isSecondaryWindow: boolean;
  sessionHydratedRef: MutableRefObject<boolean>;
  closedBeforeHydrationUrisRef: MutableRefObject<Set<string>>;
  historyGeneration: MutableRefObject<number>;
  recordRecentRef: MutableRefObject<boolean>;
  closeToTrayRef: MutableRefObject<boolean>;
  trayReadyRef: MutableRefObject<boolean>;
  closePrefReadyRef: MutableRefObject<{ promise: Promise<void>; resolve: () => void } | null>;
  sendTrayLabelsRef: MutableRefObject<() => Promise<void>>;
  closingWindowRef: MutableRefObject<boolean>;
  pinWindowRequest: MutableRefObject<Promise<void> | null>;
  editingSessionsRef: MutableRefObject<Record<number, { draft_id?: string }>>;
  closeOneTabRef: MutableRefObject<(docId: number) => Promise<boolean>>;
  handleAppQuitRef: MutableRefObject<(fromNativeEvent?: boolean) => Promise<void>>;
  handleWindowCloseRef: MutableRefObject<() => Promise<void>>;
  cleanupEditSessionOnClose: (docId: number) => Promise<boolean>;
  handleExitEditMode: (docId: number, saved: boolean, line?: number) => Promise<void>;
  persistWorkspaceSession: () => Promise<void>;
  openDuplicateInstance: (
    uri: string,
    options?: {
      inSplit?: boolean;
      source?: DocSource;
      allowDuplicate?: boolean;
      carry?: Pick<ClosedTabEntry, 'viewState' | 'anchor' | 'zoomScale'> | null;
    },
  ) => Promise<boolean>;
  closeFileMenu: () => void;
  closeTabMenu: () => void;
  closeContextMenu: () => void;
  closeTab: (docId: number) => void;
  closeDirectoryTab: (viewId: string) => void;
  pushClosedTab: (entry: ClosedTabEntry) => void;
  popClosedTab: () => ClosedTabEntry | null;
  setWakeError: (docId: number, err: ReturnType<typeof normalizeAppError> | null) => void;
  setTrayHibernated: (hibernated: boolean) => void;
  markDocHibernated: (docId: number) => void;
  setAlwaysOnTop: (onTop: boolean) => void;
  setLastError: (err: ShellErrorInput | null) => void;
}

export function useTabCloseAndWindowLifecycle({
  sessionDraftIds,
  windowId,
  isSecondaryWindow,
  sessionHydratedRef,
  closedBeforeHydrationUrisRef,
  historyGeneration,
  recordRecentRef,
  closeToTrayRef,
  trayReadyRef,
  closePrefReadyRef,
  sendTrayLabelsRef,
  closingWindowRef,
  pinWindowRequest,
  editingSessionsRef,
  closeOneTabRef,
  handleAppQuitRef,
  handleWindowCloseRef,
  cleanupEditSessionOnClose,
  handleExitEditMode,
  persistWorkspaceSession,
  openDuplicateInstance,
  closeFileMenu,
  closeTabMenu,
  closeContextMenu,
  closeTab,
  closeDirectoryTab,
  pushClosedTab,
  popClosedTab,
  setWakeError,
  setTrayHibernated,
  markDocHibernated,
  setAlwaysOnTop,
  setLastError,
}: UseTabCloseAndWindowLifecycleOptions) {
  const closingDocIdsRef = useRef<Set<number>>(new Set());

  const handleCloseDirectory = useCallback(
    (viewId: string) => {
      const tab = useAppStore.getState().directoryTabs.find((d) => d.viewId === viewId);
      if (!tab || tab.pinned) return;
      if (!sessionHydratedRef.current) closedBeforeHydrationUrisRef.current.add(tab.uri);
      closeDirectoryTab(viewId);
      clearExplorerSessions(viewId, ({ snapshotId }) => {
        void explorerClient.snapshotClose(snapshotId).catch(() => {});
      });
      clearLoadedFiles(viewId);
    },
    [closeDirectoryTab, closedBeforeHydrationUrisRef, sessionHydratedRef],
  );

  /**
   * Closes one tab. Returns false (and keeps the tab) when the backend
   * session could not be closed, so UI and backend never disagree about
   * what is open; the failure is visible and retryable.
   */
  async function closeOneTab(docId: number): Promise<boolean> {
    if (closingDocIdsRef.current.has(docId)) return false;
    const target = useAppStore.getState().tabs.find((tb) => tb.doc_id === docId);
    if (!target) return true;
    const closeGeneration = historyGeneration.current;
    closingDocIdsRef.current.add(docId);
    try {
      const hadEditSession = await cleanupEditSessionOnClose(docId);
      if (docId > 0 && !useAppStore.getState().hibernatedDocIds.includes(docId)) {
        if (!isPreviewTab(target) && !hadEditSession) await flushViewerState(docId);
        try {
          await engineClient.docClose(docId);
        } catch (err) {
          setLastError({ ...normalizeAppError(err), uri: target.uri, docId, retryKind: 'close' });
          return false;
        }
      }
      if (!sessionHydratedRef.current && !isPreviewTab(target)) {
        closedBeforeHydrationUrisRef.current.add(target.uri);
      }
      if (docId > 0) {
        revokeRemoteImageConsent(docId);
        clearEpubSpineCache(docId);
        setWakeError(docId, null);
      }
      useAppStore.getState().clearShellErrorsForDocId(docId);
      if (
        resolveViewCapabilities(target).recordInClosedHistory &&
        recordRecentRef.current &&
        historyGeneration.current === closeGeneration
      ) {
        const stateBeforeClose = useAppStore.getState();
        const latest = stateBeforeClose.tabs.find((tb) => tb.doc_id === docId) ?? target;
        pushClosedTab({
          uri: latest.uri,
          viewState: stateBeforeClose.viewerStates[docId] ?? latest.view_state,
          anchor: latest.last_anchor,
          zoomScale: latest.zoom_scale,
          wasDuplicate: stateBeforeClose.tabs.some(
            (tb) => tb.doc_id !== docId && tb.uri === latest.uri,
          ),
        });
      }
      closeTab(docId);
      if (useAppStore.getState().tabs.length === 0) {
        clearImageDirectoryCache();
        clearEpubSpineCache();
      }
      return true;
    } finally {
      closingDocIdsRef.current.delete(docId);
    }
  }
  closeOneTabRef.current = closeOneTab;

  async function handleCloseTab(docId: number) {
    const state = useAppStore.getState();
    if (state.pinnedDocIds.includes(docId)) return;
    const viewId = state.viewBindings[docId]?.viewId;
    if (viewId && hasDirtyViews([viewId])) {
      if (!(await confirmCloseViews([viewId], 'tab'))) return;
    }
    await closeOneTab(docId);
  }

  async function handleReopenClosedTab() {
    closeFileMenu();
    if (!recordRecentRef.current) return;
    const entry = popClosedTab();
    if (!entry) return;
    // Restores the closed instance's own position; a wasDuplicate entry
    // reopens beside the surviving instance instead of focusing it.
    await openDuplicateInstance(entry.uri, { carry: entry, allowDuplicate: entry.wasDuplicate });
  }

  /** Closes the given bar entries, documents and folders alike. Pinned ones and
   *  failures stay open and visible. */
  async function closeViews(refs: ViewRef[]) {
    const state = useAppStore.getState();
    const closable = refs.filter((ref) =>
      ref.kind === 'directory'
        ? !state.directoryTabs.find((d) => d.viewId === ref.viewId)?.pinned
        : !state.pinnedDocIds.includes(ref.docId),
    );
    const viewIdsToCheck = closable
      .map((ref) =>
        ref.kind === 'directory' ? ref.viewId : state.viewBindings[ref.docId]?.viewId,
      )
      .filter((id): id is string => Boolean(id));
    if (viewIdsToCheck.length > 0 && hasDirtyViews(viewIdsToCheck)) {
      if (!(await confirmCloseViews(viewIdsToCheck, 'tab'))) return;
    }
    const documentOf = (viewId: string) => {
      const { tabs, viewBindings } = useAppStore.getState();
      return tabs.find((tb) => viewBindings[tb.doc_id]?.viewId === viewId)?.doc_id;
    };
    for (const [index, ref] of closable.entries()) {
      // Closing sleeping tabs waits for nothing, so dozens of updates would run into each other
      // and React stops at fifty. Let it finish in between.
      if (index > 0 && index % 10 === 0) await new Promise((resolve) => window.setTimeout(resolve, 0));
      if (ref.kind === 'directory') {
        handleCloseDirectory(ref.viewId);
        continue;
      }
      // Tabs fall asleep and wake up meanwhile, which gives them another document id.
      const viewId = state.viewBindings[ref.docId]?.viewId;
      if (!viewId) {
        await closeOneTab(ref.docId);
        continue;
      }
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const docId = documentOf(viewId);
        if (docId === undefined || !(await closeOneTab(docId))) break;
      }
    }
  }

  async function handleCloseTabsToRight(docId: number) {
    closeTabMenu();
    closeContextMenu();
    const order = displayViewOrder(useAppStore.getState());
    const at = order.findIndex((ref) => ref.kind === 'document' && ref.docId === docId);
    if (at >= 0) await closeViews(order.slice(at + 1));
  }

  /** Without a document, keeps whatever is in front: a document or a folder. */
  async function handleCloseOtherTabs(docId?: number) {
    closeTabMenu();
    closeContextMenu();
    const state = useAppStore.getState();
    const keep: ViewRef | null =
      docId === undefined ? focusedView(state) : { kind: 'document', docId };
    await closeViews(
      displayViewOrder(state).filter((ref) =>
        ref.kind === 'document'
          ? keep?.kind !== 'document' || ref.docId !== keep.docId
          : keep?.kind !== 'directory' || ref.viewId !== keep.viewId,
      ),
    );
  }

  async function handleCloseAllTabs() {
    closeTabMenu();
    closeContextMenu();
    await closeViews(displayViewOrder(useAppStore.getState()));
  }

  // Saves what the next start restores (viewer positions, open tabs). Bounded and tolerant of
  // errors: leaving must never wait on persistence.
  const saveStateBeforeLeaving = useCallback(async () => {
    await Promise.race([
      Promise.all([
        flushAllViewerStates(),
        persistWorkspaceSession().catch(() => {}),
        flushQuickAccess().catch(() => {}),
      ]),
      new Promise<void>((resolve) => window.setTimeout(resolve, 600)),
    ]);
  }, [persistWorkspaceSession]);

  /** Ends the app: tray "Quit", `File > Quit`, or close button when close-to-tray is off. */
  const handleAppQuit = useCallback(
    async (fromNativeEvent = false) => {
      if (closingWindowRef.current) {
        // A repeated native quit arms a new watchdog while the first is pending.
        if (fromNativeEvent) void engineClient.trayDeferQuit().catch(() => {});
        return;
      }
      if (!fromNativeEvent) {
        // When multiple windows are open, coordinate quit through native tray coordinator
        // so cancelling a dirty prompt in Window B never destroys Window A.
        const coordinated = await engineClient.windowRequestQuit().catch(() => false);
        if (coordinated) return;
      }
      closingWindowRef.current = true;
      let restoreDiscarded = () => {};
      const cancelQuit = () => {
        closingWindowRef.current = false;
        releaseQuitHold();
        restoreDiscarded();
        if (fromNativeEvent) void engineClient.windowReportQuitReady(false).catch(() => {});
      };
      let recoveredViews: (() => ReadonlySet<string>) | undefined;
      if (hasDirtyViews('all')) {
        // Disarm the native two-second watchdog before waiting on disk I/O.
        if (fromNativeEvent) await engineClient.trayDeferQuit().catch(() => {});
        if (getEditorPrefs().preserveDraftsOnExit) {
          recoveredViews = await flushAllDirtyEditorRecoveries();
        } else {
          const drafts = sessionDraftIds();
          if (drafts.size) recoveredViews = await flushAllDirtyEditorRecoveries(drafts);
        }
        const decision = await confirmCloseViewsDetailed('all', 'quit', recoveredViews?.());
        if (!decision.proceed) return cancelQuit();
        restoreDiscarded = decision.restore;
      }
      await saveStateBeforeLeaving();
      const waitsForPeers = fromNativeEvent && isTauriRuntime();
      if (waitsForPeers) {
        // The app exits once every window has agreed, so nothing may change here after the check
        // below. Holding moves the focus: let what that commits arrive first.
        holdForQuit(restoreDiscarded);
        restoreDiscarded = () => {};
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      }
      // Another prompt or workspace persistence may have yielded to new input.
      if (hasDirtyViewsExcluding(recoveredViews?.() ?? new Set())) return cancelQuit();
      if (waitsForPeers) {
        // A peer may already have cancelled. Never close this window independently.
        const coordinated = await engineClient.windowReportQuitReady(true).catch(() => false);
        closingWindowRef.current = false;
        if (!coordinated) releaseQuitHold();
        return;
      }
      await engineClient.windowClose().catch(() => {
        closingWindowRef.current = false;
        restoreDiscarded();
      });
    },
    [sessionDraftIds, closingWindowRef, saveStateBeforeLeaving],
  );
  handleAppQuitRef.current = handleAppQuit;

  const handleDetachTab = useCallback(
    async (docId: number) => {
      if (docId <= 0 || useAppStore.getState().hibernatedDocIds.includes(docId)) return;
      const originalViewId = useAppStore.getState().viewBindings[docId]?.viewId;
      const editSession = editingSessionsRef.current[docId];
      if (editSession) {
        let saved = Boolean(
          editSession.draft_id && getEditorSessionCache(editSession.draft_id)?.savedAny,
        );
        if (originalViewId && hasDirtyViews([originalViewId])) {
          const res = await confirmCloseViewsDetailed([originalViewId], 'tab');
          if (!res.proceed) return;
          saved = saved || res.savedAny;
        }
        await handleExitEditMode(docId, saved);
      }
      const stateAfterExit = useAppStore.getState();
      // Re-resolve by viewId because exiting edit mode after a save may reload and assign a new doc_id.
      const resolvedTab = originalViewId
        ? stateAfterExit.tabs.find((tb) => stateAfterExit.viewBindings[tb.doc_id]?.viewId === originalViewId)
        : stateAfterExit.tabs.find((tb) => tb.doc_id === docId);
      if (!resolvedTab || resolvedTab.doc_id <= 0 || stateAfterExit.hibernatedDocIds.includes(resolvedTab.doc_id)) {
        return;
      }
      const activeDocId = resolvedTab.doc_id;
      await flushViewerState(activeDocId);
      const state = useAppStore.getState();
      const targetTab = state.tabs.find((tb) => tb.doc_id === activeDocId);
      if (!targetTab || state.hibernatedDocIds.includes(activeDocId)) return;
      const tabKey = state.viewBindings[activeDocId]?.viewId ?? `tab-${activeDocId}`;
      try {
        const epoch = await engineClient.windowClaimTab(windowId, tabKey);
        if (!epoch) return;
        defaultWindowHandoffGuard.claim(tabKey, windowId, epoch);
        const pending = await engineClient.windowDetachTab(
          windowId,
          tabKey,
          activeDocId,
          null,
          null,
          JSON.stringify({
            tab: { ...targetTab, view_state: state.viewerStates[activeDocId] ?? targetTab.view_state },
            viewId: tabKey,
            pinned: state.pinnedDocIds.includes(targetTab.doc_id),
          }),
        );
        window.setTimeout(() => {
          void engineClient.windowRollbackHandoff(pending.token).catch(() => {});
        }, 15000);
      } catch (err) {
        // The source tab stays open and intact; say why nothing moved.
        setLastError({ ...normalizeAppError(err), uri: targetTab.uri, docId: activeDocId });
      }
    },
    [editingSessionsRef, handleExitEditMode, setLastError, windowId],
  );

  /** The close button, Alt+F4 and the taskbar: hide to the tray, or quit when that is off. */
  const handleWindowClose = useCallback(async () => {
    if (closingWindowRef.current) return;
    if (isSecondaryWindow) {
      const decision = await confirmCloseViewsDetailed('all', 'window');
      if (!decision.proceed) return;
      closingWindowRef.current = true;
      await saveStateBeforeLeaving();
      await engineClient.windowClose().catch(() => {
        closingWindowRef.current = false;
        decision.restore();
      });
      return;
    }
    // Bootstrap may not have read the preference yet; quitting now would
    // violate a saved close-to-tray setting. Wait (bounded) for it.
    await withDeadline(closePrefReadyRef.current?.promise ?? Promise.resolve(), 3000);
    if (closingWindowRef.current) return;
    if (!closeToTrayRef.current) {
      await handleAppQuit();
      return;
    }
    closingWindowRef.current = true;
    // Saved now because a hidden app can be ended without another chance, e.g. at sign-out.
    await saveStateBeforeLeaving();
    if (!trayReadyRef.current) {
      // The tray icon is normally created during bootstrap; if the user beat
      // it here, create it now rather than quitting against the preference.
      await sendTrayLabelsRef.current().catch(() => {});
    }
    // Unmount viewers, close non-protected backend sessions, and drop shell caches
    // BEFORE hiding so Rust's `window_hide_to_tray` trims memory on an idle session set.
    setTrayHibernated(true);
    const {
      tabs: openTabs,
      hibernatedDocIds: alreadyHibernated,
      protectedDocIds,
    } = useAppStore.getState();
    const toCloseDocIds: number[] = [];
    for (const tb of openTabs) {
      // Never hibernate ephemeral, draft, canvas, or actively edited tabs: closing
      // them would destroy unsaved buffers or trap draft tabs on wake.
      if (
        !resolveViewCapabilities(tb, {
          isEditing: Boolean(editingSessionsRef.current[tb.doc_id]),
        }).allowTrayHibernation
      ) {
        continue;
      }
      if (!alreadyHibernated.includes(tb.doc_id) && !protectedDocIds.includes(tb.doc_id)) {
        markDocHibernated(tb.doc_id);
        toCloseDocIds.push(tb.doc_id);
      }
    }
    clearImageDirectoryCache();
    clearEpubSpineCache();
    if (toCloseDocIds.length > 0) {
      await Promise.all(toCloseDocIds.map((docId) => engineClient.docClose(docId).catch(() => {})));
    }
    // The native hide command clears topmost; a prior toggle must finish before that reset.
    await pinWindowRequest.current;
    const hidden = await engineClient.windowHideToTray().catch(() => false);
    if (hidden) {
      setAlwaysOnTop(false);
      closingWindowRef.current = false;
      return;
    }
    const decision = await confirmCloseViewsDetailed('all', 'window');
    if (!decision.proceed) {
      setTrayHibernated(false);
      closingWindowRef.current = false;
      return;
    }
    setTrayHibernated(false);
    // No tray icon to come back from: close for real.
    await engineClient.windowClose().catch(() => {
      closingWindowRef.current = false;
      decision.restore();
    });
  }, [
    closePrefReadyRef,
    closeToTrayRef,
    closingWindowRef,
    editingSessionsRef,
    handleAppQuit,
    isSecondaryWindow,
    markDocHibernated,
    pinWindowRequest,
    saveStateBeforeLeaving,
    sendTrayLabelsRef,
    setAlwaysOnTop,
    setTrayHibernated,
    trayReadyRef,
  ]);
  handleWindowCloseRef.current = handleWindowClose;

  return {
    closeOneTab,
    handleCloseTab,
    handleReopenClosedTab,
    closeViews,
    handleCloseTabsToRight,
    handleCloseOtherTabs,
    handleCloseAllTabs,
    handleCloseDirectory,
    handleDetachTab,
    handleAppQuit,
    handleWindowClose,
  };
}
