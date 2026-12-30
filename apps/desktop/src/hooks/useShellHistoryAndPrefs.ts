import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import type { HistoryChange, HistoryState } from '../generated/core';
import { applyLocaleToDocument, defaultManifest } from '../i18n';
import { clearExplorerSessions } from '../components/explorer/sessionCache';
import { clearLoadedFiles } from '../components/explorer/loadedFiles';
import { pruneRecent, updateQuickAccess } from '../components/explorer/quickAccess';
import { shouldSubmitWorkspaceSnapshot } from '../components/explorer/workspaceSnapshot';
import { engineClient } from '../services/engineClient';
import { explorerClient } from '../services/explorerClient';
import { isTauriRuntime } from '../services/transport';
import { createWorkspaceHistory } from '../services/workspaceHistory';
import type { RecentFileSummary } from '../types/core';
import {
  useAppStore,
  type DefaultViewportFitMode,
  type ShellErrorInput,
  type ThemePreference,
} from '../store/appStore';
import { normalizeAppError } from '../utils/appError';
import { isEphemeralUri } from '../utils/clipboardPreview';
import { isPreviewTab } from '../utils/explorerPreview';
import { syncHomeFavorites, type FavoriteChange, type HomeFavoriteEntry } from '../utils/favorites';
import { resolveViewCapabilities } from '../viewers/viewRegistry';

export interface UseShellHistoryAndPrefsOptions {
  favorites: HomeFavoriteEntry[];
  favoriteUriSet: ReadonlySet<string>;
  mountedRef: MutableRefObject<boolean>;
  closingWindowRef: MutableRefObject<boolean>;
  sessionHydratedRef: MutableRefObject<boolean>;
  pinWindowRequest: MutableRefObject<Promise<void> | null>;
  i18n: { changeLanguage: (locale: string) => Promise<unknown> };
  t: (key: string) => string;
  setLocale: (locale: string) => void;
  setDefaultFitMode: (mode: DefaultViewportFitMode) => void;
  setThemePreference: (pref: ThemePreference) => void;
  setAlwaysOnTop: (onTop: boolean) => void;
  setRecentFiles: (files: RecentFileSummary[]) => void;
  clearClosedTabs: () => void;
  pushClosedTab: (entry: ReturnType<typeof useAppStore.getState>['closedTabs'][number]) => void;
  setFavorites: (items: HomeFavoriteEntry[]) => void;
  toggleFavorite: (input: { uri: string; displayName?: string; ext?: string }) => void;
  toggleFavoritePinned: (uri: string) => void;
  removeFavorite: (uri: string) => void;
  setLastError: (err: ShellErrorInput | null) => void;
}

export function useShellHistoryAndPrefs({
  favorites,
  favoriteUriSet,
  mountedRef,
  closingWindowRef,
  sessionHydratedRef,
  pinWindowRequest,
  i18n,
  t,
  setLocale,
  setDefaultFitMode,
  setThemePreference,
  setAlwaysOnTop,
  setRecentFiles,
  clearClosedTabs,
  pushClosedTab,
  setFavorites,
  toggleFavorite,
  toggleFavoritePinned,
  removeFavorite,
  setLastError,
}: UseShellHistoryAndPrefsOptions) {
  const [closeToTray, setCloseToTray] = useState<boolean>(true);
  const [recordRecentFiles, setRecordRecentFiles] = useState<boolean>(true);
  const [restoreSession, setRestoreSession] = useState<boolean>(true);
  const [trayReady, setTrayReady] = useState<boolean>(false);

  const closeToTrayRef = useRef<boolean>(true);
  closeToTrayRef.current = closeToTray;
  const restoreSessionRef = useRef<boolean>(true);
  restoreSessionRef.current = restoreSession;
  const trayReadyRef = useRef<boolean>(false);
  const recordRecentRef = useRef<boolean>(true);

  /** Resolves once the close-to-tray preference is known; closing before
   *  bootstrap finishes waits for it instead of quitting against the pref. */
  const closePrefReadyRef = useRef<{ promise: Promise<void>; resolve: () => void } | null>(null);
  if (closePrefReadyRef.current === null) {
    let resolveFn: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      resolveFn = resolve;
    });
    closePrefReadyRef.current = { promise, resolve: resolveFn };
  }

  const history = useMemo(createWorkspaceHistory, []);
  const historyGeneration = useRef(0);
  const restoreGeneration = useRef(0);
  /** Session key at the moment history was cleared; persisting that exact
   *  session again would resurrect what the user just cleared. */
  const clearedSessionKeyRef = useRef<string | null>(null);
  /** §4.1: a directory-only window must not submit an empty document set. */
  const everHadDocumentRef = useRef<boolean>(false);

  const currentWorkspaceKey = useCallback(() => {
    const { tabs, activeDocId, pinnedUris } = useAppStore.getState();
    return JSON.stringify([
      tabs.map((tab) => tab.uri),
      tabs.find((tab) => tab.doc_id === activeDocId)?.uri ?? null,
      pinnedUris,
    ]);
  }, []);

  const suppressLateEdit = useCallback(
    (policy: Promise<HistoryState>) => {
      if (clearedSessionKeyRef.current !== null && !history.isCurrent(policy)) {
        clearedSessionKeyRef.current = currentWorkspaceKey();
      }
    },
    [currentWorkspaceKey, history],
  );

  const publishHistory = useCallback(
    (state: HistoryState) => {
      recordRecentRef.current = state.record_recent_files;
      restoreSessionRef.current = state.restore_session;
      setRecordRecentFiles(state.record_recent_files);
      setRestoreSession(state.restore_session);
      if (!state.record_recent_files) {
        setRecentFiles([]);
        clearClosedTabs();
      }
    },
    [clearClosedTabs, setRecentFiles],
  );

  const persistWorkspaceSession = useCallback(async () => {
    if (!restoreSessionRef.current || !sessionHydratedRef.current) return;
    const state = useAppStore.getState();
    const shouldPersistTab = (tb: (typeof state.tabs)[number]) =>
      resolveViewCapabilities(tb).persistInSession;
    const open_uris = state.tabs.filter(shouldPersistTab).map((tb) => tb.uri);
    const activeTab = state.tabs.find((tb) => tb.doc_id === state.activeDocId);
    const active_uri = activeTab && shouldPersistTab(activeTab) ? activeTab.uri : null;
    // One entry per pinned instance (WS-04); non-persistent views excluded.
    const pinned_uris = state.tabs
      .filter((tb) => state.pinnedDocIds.includes(tb.doc_id) && shouldPersistTab(tb))
      .map((tb) => tb.uri);
    if (open_uris.length > 0) everHadDocumentRef.current = true;
    if (
      !shouldSubmitWorkspaceSnapshot({
        openUris: open_uris,
        everHadDocument: everHadDocumentRef.current,
      })
    ) {
      return;
    }
    const payload = { open_uris, active_uri, ...(pinned_uris.length > 0 ? { pinned_uris } : {}) };
    if (clearedSessionKeyRef.current === JSON.stringify([open_uris, active_uri, pinned_uris])) {
      return;
    }
    clearedSessionKeyRef.current = null;
    await history.save(payload);
  }, [history, sessionHydratedRef]);

  /** Refreshes the recent list once; a failure here never fails the open. */
  const refreshRecentFiles = useCallback(async () => {
    if (!recordRecentRef.current) return;
    const generation = historyGeneration.current;
    const policy = await history.capture().catch(() => null);
    if (!policy?.record_recent_files || generation !== historyGeneration.current) return;
    const recent = await engineClient.docListRecent(100).catch(() => null);
    if (recent && recordRecentRef.current && generation === historyGeneration.current) {
      setRecentFiles(recent);
    }
  }, [setRecentFiles, history]);

  const handleRemoveRecent = useCallback(
    async (uri: string) => {
      try {
        await engineClient.docRemoveRecent(uri);
        setRecentFiles(useAppStore.getState().recentFiles.filter((file) => file.local_uri !== uri));
      } catch (err) {
        setLastError(normalizeAppError(err));
      }
    },
    [setRecentFiles, setLastError],
  );

  // Invalidate work at the click, before IPC can be delayed. A failed write and
  // a lost reply are distinguished by rereading the two committed epochs.
  const changeHistory = useCallback(
    async (change: HistoryChange) => {
      const state = useAppStore.getState();
      const previousKey = clearedSessionKeyRef.current;
      if (change.kind !== 'set_recording') restoreGeneration.current++;
      if (change.kind !== 'set_restore') {
        historyGeneration.current++;
        if (change.kind === 'clear_all' || !change.enabled) {
          setRecentFiles([]);
          clearClosedTabs();
        }
      }
      const generation = historyGeneration.current;
      const restoration = restoreGeneration.current;
      if (change.kind === 'clear_all') {
        clearedSessionKeyRef.current = currentWorkspaceKey();
      } else if (change.kind === 'set_recording') {
        recordRecentRef.current = change.enabled;
        setRecordRecentFiles(change.enabled);
      } else {
        restoreSessionRef.current = change.enabled;
        setRestoreSession(change.enabled);
      }
      let result;
      try {
        result = await history.apply(change);
      } catch (err) {
        // Both the operation and the reconciliation failed. Fail closed until
        // the authoritative state can be loaded again.
        recordRecentRef.current = restoreSessionRef.current = false;
        setRecordRecentFiles(false);
        setRestoreSession(false);
        setRecentFiles([]);
        clearClosedTabs();
        throw err;
      }
      if (!mountedRef.current) return;
      if (
        result.committed &&
        (change.kind === 'clear_all' || (change.kind === 'set_recording' && !change.enabled))
      ) {
        // The palette also consumes recent directories while no ExplorerView is mounted.
        // Apply the committed epoch to the lazy store, retaining explicitly pinned folders.
        updateQuickAccess((current) =>
          pruneRecent(current, {
            privacy: !result.state.record_recent_files,
            epoch: result.state.recent_epoch,
          }),
        );
        clearLoadedFiles();
        clearExplorerSessions(null, ({ snapshotId }) => {
          void explorerClient.snapshotClose(snapshotId).catch(() => {});
        });
      }
      if (result.committed && change.kind === 'clear_all' && generation === historyGeneration.current) {
        setRecentFiles([]);
      }
      if (generation === historyGeneration.current && restoration === restoreGeneration.current) {
        publishHistory(result.state);
      }
      if (!result.committed) {
        if (change.kind === 'clear_all' && restoration === restoreGeneration.current) {
          if (state.tabs.length || !sessionHydratedRef.current) clearedSessionKeyRef.current = previousKey;
        }
        if (
          generation === historyGeneration.current &&
          change.kind !== 'set_restore' &&
          result.state.record_recent_files
        ) {
          for (const entry of state.closedTabs) pushClosedTab(entry);
        }
      }
      if (
        generation === historyGeneration.current &&
        (result.recovered || (change.kind === 'set_recording' && change.enabled))
      ) {
        await refreshRecentFiles();
      }
      if (!result.committed) throw new Error('INTERNAL_ERROR');
      if (change.kind === 'set_restore' && change.enabled && restoration === restoreGeneration.current) {
        clearedSessionKeyRef.current = null;
        await persistWorkspaceSession();
      }
    },
    [
      clearClosedTabs,
      currentWorkspaceKey,
      history,
      mountedRef,
      persistWorkspaceSession,
      publishHistory,
      pushClosedTab,
      refreshRecentFiles,
      sessionHydratedRef,
      setRecentFiles,
    ],
  );

  const handleClearRecentFiles = useCallback(() => changeHistory({ kind: 'clear_all' }), [changeHistory]);

  const persistFavorites = useCallback(
    (change: FavoriteChange) => {
      void syncHomeFavorites(engineClient, setFavorites, change).catch((err) =>
        setLastError(normalizeAppError(err)),
      );
    },
    [setFavorites, setLastError],
  );

  const handleToggleFavoriteByInput = useCallback(
    (input: { uri: string; displayName?: string; ext?: string }) => {
      if (isEphemeralUri(input.uri)) return;
      if (useAppStore.getState().tabs.some((tb) => tb.uri === input.uri && isPreviewTab(tb))) return;
      if (!isTauriRuntime()) {
        toggleFavorite(input);
        return;
      }
      persistFavorites(
        favoriteUriSet.has(input.uri)
          ? { kind: 'remove', uri: input.uri }
          : { kind: 'add', ...input },
      );
    },
    [favoriteUriSet, toggleFavorite, persistFavorites],
  );

  const handleToggleFavoriteByUri = useCallback(
    (uri: string) => {
      const tab = useAppStore.getState().tabs.find((tb) => tb.uri === uri);
      const recent = useAppStore.getState().recentFiles.find((r) => r.local_uri === uri);
      handleToggleFavoriteByInput({
        uri,
        displayName: tab?.metadata.title ?? recent?.display_name,
        ext: tab?.metadata.mime_or_ext ?? recent?.mime_or_ext,
      });
    },
    [handleToggleFavoriteByInput],
  );

  const handleToggleFavoritePin = useCallback(
    (uri: string) => {
      if (!isTauriRuntime()) {
        toggleFavoritePinned(uri);
        return;
      }
      const item = favorites.find((f) => f.uri === uri);
      if (item) persistFavorites({ kind: 'pin', uri, pinned: !item.pinned });
    },
    [favorites, toggleFavoritePinned, persistFavorites],
  );

  const handleRemoveFavorite = useCallback(
    (uri: string) => {
      if (!isTauriRuntime()) {
        removeFavorite(uri);
        return;
      }
      persistFavorites({ kind: 'remove', uri });
    },
    [removeFavorite, persistFavorites],
  );

  // The desktop shell holds no dictionaries, so the tray texts are sent in the active language
  // when close-to-tray is turned on, and removed as soon as it is turned off.
  const sendTrayLabels = useCallback(async () => {
    await engineClient.traySetLabels({
      tooltip: t('app.name'),
      open: t('tray.open'),
      snapshot: t('tray.snapshot'),
      quit: t('tray.quit'),
    });
  }, [t]);
  const sendTrayLabelsRef = useRef(sendTrayLabels);
  sendTrayLabelsRef.current = sendTrayLabels;
  useEffect(() => {
    trayReadyRef.current = trayReady;
    if (!trayReady) return;
    if (!closeToTray) {
      void engineClient.trayDestroy().catch(() => {});
      return;
    }
    void sendTrayLabels().catch(() => {
      // Without a tray icon the close button exits instead of hiding (see handleWindowClose).
    });
  }, [trayReady, closeToTray, sendTrayLabels]);

  const handleLocaleChange = useCallback(
    async (nextLocale: string) => {
      const prevLocale = useAppStore.getState().locale;
      await i18n.changeLanguage(nextLocale);
      applyLocaleToDocument(defaultManifest, nextLocale);
      setLocale(nextLocale);
      try {
        await engineClient.prefsSet('locale', nextLocale);
      } catch (err) {
        await i18n.changeLanguage(prevLocale).catch(() => {});
        applyLocaleToDocument(defaultManifest, prevLocale);
        setLocale(prevLocale);
        setLastError(normalizeAppError(err));
      }
    },
    [i18n, setLocale, setLastError],
  );

  const handleDefaultFitChange = useCallback(
    async (mode: DefaultViewportFitMode) => {
      const prev = useAppStore.getState().defaultFitMode;
      setDefaultFitMode(mode);
      try {
        await engineClient.prefsSet('default_fit_mode', mode);
      } catch (err) {
        setDefaultFitMode(prev);
        throw err;
      }
    },
    [setDefaultFitMode],
  );

  const handleThemeChange = useCallback(
    (nextPref: ThemePreference) => {
      const prev = useAppStore.getState().themePreference;
      setThemePreference(nextPref);
      void engineClient.prefsSet('theme', nextPref).catch((err) => {
        setThemePreference(prev);
        setLastError(normalizeAppError(err));
      });
    },
    [setThemePreference, setLastError],
  );

  const handleToggleAlwaysOnTop = useCallback(() => {
    if (pinWindowRequest.current || closingWindowRef.current) return;
    pinWindowRequest.current = engineClient
      .windowSetAlwaysOnTop(!useAppStore.getState().alwaysOnTop)
      .then(setAlwaysOnTop)
      .catch((err) => setLastError(normalizeAppError(err)))
      .finally(() => {
        pinWindowRequest.current = null;
      });
  }, [closingWindowRef, pinWindowRequest, setAlwaysOnTop, setLastError]);

  const handleToggleCloseToTray = useCallback(
    async (enabled: boolean) => {
      const prev = closeToTrayRef.current;
      setCloseToTray(enabled);
      closeToTrayRef.current = enabled;
      try {
        await engineClient.prefsSet('close_to_tray', enabled);
      } catch (err) {
        setCloseToTray(prev);
        closeToTrayRef.current = prev;
        throw err;
      }
    },
    [],
  );

  return {
    closeToTray,
    setCloseToTray,
    closeToTrayRef,
    recordRecentFiles,
    setRecordRecentFiles,
    recordRecentRef,
    restoreSession,
    setRestoreSession,
    restoreSessionRef,
    trayReady,
    setTrayReady,
    trayReadyRef,
    closePrefReadyRef,
    sendTrayLabelsRef,
    history,
    historyGeneration,
    restoreGeneration,
    clearedSessionKeyRef,
    currentWorkspaceKey,
    suppressLateEdit,
    publishHistory,
    persistWorkspaceSession,
    refreshRecentFiles,
    handleRemoveRecent,
    changeHistory,
    handleClearRecentFiles,
    handleToggleFavoriteByInput,
    handleToggleFavoriteByUri,
    handleToggleFavoritePin,
    handleRemoveFavorite,
    handleLocaleChange,
    handleDefaultFitChange,
    handleThemeChange,
    handleToggleAlwaysOnTop,
    handleToggleCloseToTray,
  };
}
