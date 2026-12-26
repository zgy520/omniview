import { useEffect, type MutableRefObject } from 'react';
import type { HistoryState } from '../generated/core';
import { clearImageDirectoryCache } from '../components/image/imageDirectoryCache';
import { engineClient } from '../services/engineClient';
import { clearEpubSpineCache } from '../services/epubClient';
import { isTauriRuntime } from '../services/transport';
import type { EntitlementStatus, RecentFileSummary } from '../types/core';
import {
  useAppStore,
  type DefaultViewportFitMode,
  type ShellErrorInput,
  type ThemePreference,
} from '../store/appStore';
import type { DocOpenResponse, GlobalHotkeyStatus } from '../types/engine';
import type { ShortcutOverrides } from '../utils/customShortcuts';
import type { HomeFavoriteEntry } from '../utils/favorites';
import { markBootStage } from '../utils/perfTrace';
import { settled } from '../utils/startup';
import {
  registerBootstrapListeners,
  subscribeIdentityBindings,
} from './bootstrap/bootstrapListeners';
import {
  loadDeferredStartupState,
  loadStartupPrefs,
  openLaunchTargets,
  startLaunchUrisRead,
} from './bootstrap/bootstrapPrefsAndLaunch';
import { restoreWorkspaceSession } from './bootstrap/restoreWorkspaceSession';

export interface UseAppBootstrapOptions {
  initialLocale?: string;
  initialThemePref?: ThemePreference | null;
  themePrefs: readonly ThemePreference[];
  windowId: string;
  handoffToken: string | null;
  isSecondaryWindow: boolean;
  tabs: DocOpenResponse[];
  tabsLength: number;
  activeDocId: number | null;
  primaryDocId: number | null;
  secondaryDocId: number | null;
  focusedDocId: number | null;
  pinnedUris: string[];
  pinnedDocIds: number[];
  themePreference: ThemePreference;
  i18n: { language: string; changeLanguage: (locale: string) => Promise<unknown> };
  t: (key: string) => string;
  history: { capture: () => Promise<HistoryState> };
  historyGeneration: MutableRefObject<number>;
  restoreGeneration: MutableRefObject<number>;
  clearedSessionKeyRef: MutableRefObject<string | null>;
  sessionHydratedRef: MutableRefObject<boolean>;
  closingWindowRef: MutableRefObject<boolean>;
  closedBeforeHydrationUrisRef: MutableRefObject<Set<string>>;
  closeToTrayRef: MutableRefObject<boolean>;
  closePrefReadyRef: MutableRefObject<{ promise: Promise<void>; resolve: () => void } | null>;
  recordRecentRef: MutableRefObject<boolean>;
  restoreSessionRef: MutableRefObject<boolean>;
  shortcutWrites: MutableRefObject<Promise<void>>;
  openManyRef: MutableRefObject<
    (
      uris: string[],
      batchHistory?: Promise<HistoryState>,
      source?: 'startup' | 'interactive',
    ) => Promise<boolean>
  >;
  explorerPreviewRef: MutableRefObject<(uri: string) => Promise<void>>;
  handleWindowCloseRef: MutableRefObject<() => Promise<void>>;
  handleAppQuitRef: MutableRefObject<(fromNativeEvent?: boolean) => Promise<void>>;
  reloadTabRef?: MutableRefObject<(docId: number) => Promise<boolean>>;
  editingSessionsRef?: MutableRefObject<Record<number, unknown>>;
  currentWorkspaceKey: () => string;
  publishHistory: (state: HistoryState) => void;
  persistWorkspaceSession: () => Promise<void>;
  hydrateUpdatePrefs: (saved: unknown) => void;
  setLocale: (locale: string) => void;
  setThemePreference: (pref: ThemePreference) => void;
  syncSystemTheme: () => void;
  setDefaultFitMode: (mode: DefaultViewportFitMode) => void;
  setPdfLosslessRender: (enabled: boolean) => void;
  setTocSide: (side: 'left' | 'right') => void;
  setFavorites: (items: HomeFavoriteEntry[]) => void;
  setShortcutOverrides: (overrides: ShortcutOverrides) => void;
  setCloseToTray: (enabled: boolean) => void;
  setRecordRecentFiles: (enabled: boolean) => void;
  setRestoreSession: (enabled: boolean) => void;
  setRecentFiles: (files: RecentFileSummary[]) => void;
  setTrayReady: (ready: boolean) => void;
  setEntitlement: (status: EntitlementStatus) => void;
  setSnapshotHotkey: (status: GlobalHotkeyStatus | null) => void;
  setAdPrivacyConsent: (granted: boolean) => void;
  setAdConfig: ReturnType<typeof useAppStore.getState>['setAdConfig'];
  setAdDelayElapsed: (elapsed: boolean) => void;
  setDraggingOver: (dragging: boolean) => void;
  setPinnedUris: (uris: string[]) => void;
  setLastError: (err: ShellErrorInput | null) => void;
  openTab: ReturnType<typeof useAppStore.getState>['openTab'];
  appendDormantTabs: ReturnType<typeof useAppStore.getState>['appendDormantTabs'];
  restoreSessionTabs: ReturnType<typeof useAppStore.getState>['restoreSessionTabs'];
  togglePinTab: ReturnType<typeof useAppStore.getState>['togglePinTab'];
}

export function useAppBootstrap({
  initialLocale,
  initialThemePref,
  themePrefs,
  windowId,
  handoffToken,
  isSecondaryWindow,
  tabs,
  tabsLength,
  activeDocId,
  primaryDocId,
  secondaryDocId,
  focusedDocId,
  pinnedUris,
  pinnedDocIds,
  themePreference,
  i18n,
  t,
  history,
  historyGeneration,
  restoreGeneration,
  clearedSessionKeyRef,
  sessionHydratedRef,
  closingWindowRef,
  closedBeforeHydrationUrisRef,
  closeToTrayRef,
  closePrefReadyRef,
  recordRecentRef,
  restoreSessionRef,
  shortcutWrites,
  openManyRef,
  explorerPreviewRef,
  handleWindowCloseRef,
  handleAppQuitRef,
  reloadTabRef,
  editingSessionsRef,
  currentWorkspaceKey,
  publishHistory,
  persistWorkspaceSession,
  hydrateUpdatePrefs,
  setLocale,
  setThemePreference,
  syncSystemTheme,
  setDefaultFitMode,
  setPdfLosslessRender,
  setTocSide,
  setFavorites,
  setShortcutOverrides,
  setCloseToTray,
  setRecordRecentFiles,
  setRestoreSession,
  setRecentFiles,
  setTrayReady,
  setEntitlement,
  setSnapshotHotkey,
  setAdPrivacyConsent,
  setAdConfig,
  setAdDelayElapsed,
  setDraggingOver,
  setPinnedUris,
  setLastError,
  openTab,
  appendDormantTabs,
  restoreSessionTabs,
  togglePinTab,
}: UseAppBootstrapOptions) {
  useEffect(() => {
    if (!initialLocale) setLocale(i18n.language);
    let cancelled = false;
    const isCancelled = () => cancelled;
    const unlisteners: Array<() => void> = [];

    // Startup order: (1) event listeners, (2) launch files, (3) bounded session
    // restore, (4) deferred non-core state. No step waits on a slower one.
    async function bootstrap() {
      const startupRecent = historyGeneration.current;
      const startupRestore = restoreGeneration.current;
      const restoreExpired = () => cancelled || startupRestore !== restoreGeneration.current;
      const launchPolicy = history.capture();

      await registerBootstrapListeners({
        isCancelled,
        unlisteners,
        windowId,
        history,
        openManyRef,
        explorerPreviewRef,
        handleWindowCloseRef,
        handleAppQuitRef,
        reloadTabRef,
        editingSessionsRef,
        setDraggingOver,
      });
      if (cancelled) return;
      markBootStage('listeners_ready');

      subscribeIdentityBindings({ isCancelled, unlisteners });

      const launchUrisPromise = startLaunchUrisRead(isSecondaryWindow);
      const { policyDone, sessionDone, pref } = loadStartupPrefs({
        isCancelled,
        restoreExpired,
        unlisteners,
        initialLocale,
        initialThemePref,
        themePrefs,
        isSecondaryWindow,
        i18n,
        launchPolicy,
        startupRecent,
        historyGeneration,
        closeToTrayRef,
        closePrefReadyRef,
        recordRecentRef,
        restoreSessionRef,
        shortcutWrites,
        publishHistory,
        hydrateUpdatePrefs,
        setLocale,
        setThemePreference,
        setDefaultFitMode,
        setPdfLosslessRender,
        setTocSide,
        setFavorites,
        setShortcutOverrides,
        setCloseToTray,
        setRecordRecentFiles,
        setRestoreSession,
        setRecentFiles,
        setTrayReady,
        setLastError,
      });

      const { aborted, launchOpened } = await openLaunchTargets({
        isCancelled,
        windowId,
        handoffToken,
        launchUrisPromise,
        launchPolicy,
        openManyRef,
        openTab,
        togglePinTab,
      });
      if (aborted) return;

      const [policy, savedSession] = await Promise.all([policyDone, sessionDone]);
      if (!isSecondaryWindow && policy?.restore_session && !restoreExpired()) {
        await restoreWorkspaceSession({
          policy,
          savedSession,
          launchOpened,
          restoreExpired,
          closedBeforeHydrationUrisRef,
          t,
          openTab,
          appendDormantTabs,
          restoreSessionTabs,
          setPinnedUris,
        });
      }

      if (!cancelled) {
        sessionHydratedRef.current = true;
        markBootStage('session_ready');
        closedBeforeHydrationUrisRef.current.clear();
        // Tabs opened before hydration still need their session persisted.
        if (!restoreExpired() || useAppStore.getState().tabs.length) {
          void persistWorkspaceSession().catch(() => {});
        } else {
          // A failed clear can still leave a valid saved workspace on disk.
          // Don't replace it with Home just because its restoration was cancelled.
          clearedSessionKeyRef.current = currentWorkspaceKey();
        }
      }

      if (cancelled) return;
      loadDeferredStartupState({
        isCancelled,
        policyDone,
        pref,
        startupRecent,
        historyGeneration,
        recordRecentRef,
        setRecentFiles,
        setEntitlement,
        setSnapshotHotkey,
        setAdPrivacyConsent,
      });
    }

    void bootstrap().catch(() => {
      // Every step above is individually settled; this only guards the
      // sequencing itself so startup can never wedge half-hydrated.
      sessionHydratedRef.current = true;
      closePrefReadyRef.current?.resolve();
    });
    return () => {
      cancelled = true;
      for (const unlisten of unlisteners) unlisten();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // What the next start restores: the open files, pinned URIs, and the active one. Reloading a file
  // (a new doc id for the same URI) or a viewer saving its position changes none of them.
  const sessionKey = JSON.stringify([
    tabs.map((tb) => tb.uri),
    tabs.find((tb) => tb.doc_id === activeDocId)?.uri ?? null,
    pinnedUris,
    pinnedDocIds,
  ]);
  useEffect(() => {
    if (!sessionHydratedRef.current || closingWindowRef.current) return;
    void persistWorkspaceSession().catch(() => {});
  }, [sessionKey, persistWorkspaceSession, closingWindowRef, sessionHydratedRef]);

  // Keep the Rust work budget aligned with the foreground tab (purges switched-away prefetch/background jobs).
  useEffect(() => {
    const visible: number[] = [];
    if (primaryDocId !== null && primaryDocId > 0) visible.push(primaryDocId);
    if (secondaryDocId !== null && secondaryDocId > 0 && secondaryDocId !== primaryDocId) {
      visible.push(secondaryDocId);
    }
    const targetFocus = focusedDocId !== null && focusedDocId > 0 ? focusedDocId : null;
    if (!isTauriRuntime()) {
      void engineClient.docSetActive?.(targetFocus, visible)?.catch(() => {});
    } else {
      void engineClient
        .windowUpdateDemand?.(windowId, targetFocus, visible)
        ?.catch(() => {});
    }
  }, [primaryDocId, secondaryDocId, focusedDocId, windowId]);

  // Follow OS light/dark changes live when `themePreference === 'system'`.
  useEffect(() => {
    if (themePreference !== 'system') return;
    syncSystemTheme();
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => syncSystemTheme();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    if (typeof mq.addListener === 'function') {
      mq.addListener(onChange);
      return () => mq.removeListener(onChange);
    }
    return undefined;
  }, [themePreference, syncSystemTheme]);

  useEffect(() => {
    if (!sessionHydratedRef.current || tabsLength > 0) return;
    clearImageDirectoryCache();
    clearEpubSpineCache();
  }, [tabsLength, sessionHydratedRef]);

  // Keep sponsor IPC off the first frame. A manual consent change during the wait wins.
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const frame = window.requestAnimationFrame(() => {
      const start = performance.now();
      timer = window.setTimeout(async () => {
        const before = useAppStore.getState().adConfig;
        const config = await settled(engineClient.adSlotConfig(), null);
        if (cancelled || !config) return;
        if (useAppStore.getState().adConfig === before) setAdConfig(config);
        const remaining = useAppStore.getState().adConfig.delay_ms - (performance.now() - start);
        if (remaining > 0) timer = window.setTimeout(() => setAdDelayElapsed(true), remaining);
        else setAdDelayElapsed(true);
      }, 1500);
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [setAdConfig, setAdDelayElapsed]);
}
