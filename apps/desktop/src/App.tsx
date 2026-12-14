import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { AboutModal } from './components/AboutModal';
import { CommandPalette } from './components/CommandPalette';
import { SettingsModal } from './components/SettingsModal';
import { ShortcutCheatsheetModal } from './components/ShortcutCheatsheetModal';
import { ShellErrorBanner, WakeErrorPlaceholder } from './components/ShellErrorBanner';
import {
  computeTabCloseAvailability,
  FileContextMenuActions,
} from './components/FileContextMenuActions';
import {
  FileTypeBadgeIcon,
  IconBrand,
  IconChevronRight,
  IconClose,
  IconCommand,
  IconFolderOpen,
  IconHome,
  IconInfo,
  IconKeyboard,
  IconPin,
  IconPlus,
  IconSettings,
  IconSnapshot,
  IconUpload,
  IconWinClose,
  IconWinMax,
  IconWinMin,
} from './components/Icons';
import { OpenTabsBar } from './components/OpenTabsBar';
import { ShellSlotsProvider } from './components/ShellSlots';
import { applyLocaleToDocument, defaultManifest } from './i18n';
import { shouldShowAdSlot } from './policy/adSlot';
import { engineClient } from './services/engineClient';
import { clearEpubSpineCache } from './services/epubClient';
import { systemClient } from './services/systemClient';
import { clearImageDirectoryCache } from './components/image/imageDirectoryCache';
import { isTauriRuntime } from './services/transport';
import {
  allocateDormantDocId,
  createDormantTabPlaceholder,
  useAppStore,
  type DefaultViewportFitMode,
  type ThemePreference,
} from './store/appStore';
import { sameShellTabs, useAppStoreEq } from './store/useAppStoreEq';
import type {
  AppErrorPayload,
  DocOpenResponse,
  GlobalHotkeyStatus,
} from './types/engine';
import { setPendingFragment } from './utils/pendingFragments';
import { toTopClientPoint, topLevelHost } from './utils/frameGeometry';
import {
  revokeRemoteImageConsent,
  transferRemoteImageConsent,
} from './components/text/utils/remoteImages';
import {
  takeContextMenuContributions,
  type ContextMenuContribution,
} from './utils/contextMenuContributions';
import { formatResourceUriLocation } from './utils/resourceUri';
import {
  appErrorI18nKey,
  normalizeAppError,
  sanitizeErrorParamsForDisplay,
} from './utils/appError';
import { focusFirstMenuItem, handleMenuKeyDown, useMenuFocus } from './utils/focusTrap';
import { THEME_SWATCHES } from './utils/themeSwatches';
import {
  attemptSessionCandidates,
  runBoundedConcurrency,
  settled,
  withDeadline,
} from './utils/startup';
import {
  DEFAULT_SNAPSHOT_SHORTCUT,
  DISMISS_PRIORITY,
  matchesShortcut,
  parseShortcut,
  registerDismissible,
  registerShellKeyHandlers,
  type ParsedShortcut,
} from './utils/shortcut';
import { flushAllViewerStates, flushViewerState } from './utils/viewerFlush';
import { recordDocOpenReady } from './utils/perfTrace';

function markDocOpenReady(doc: DocOpenResponse, startPerf: number): void {
  useAppStore.getState().setDocStartPerf(doc.doc_id, startPerf);
  recordDocOpenReady(doc.doc_id, doc.viewer_kind, startPerf, doc.open_ms);
}
import {
  getViewportFitController,
  invokeViewportFitAction,
  subscribeViewportFitRegistry,
  subscribeZoomFeedback,
  type ViewportFitAction,
} from './utils/viewportFitRegistry';
import { getViewerComponent } from './viewers/registry';
import { ActiveViewerHost } from './viewers/ActiveViewerHost';

const THEME_PREFS: ThemePreference[] = ['system', 'light', 'paper', 'sepia', 'dark'];
const BATCH_OPEN_CONCURRENCY = 4;
const EXTERNAL_URI_BATCH_MS = 20;

function formatHumanFileSize(bytes: number | null, locale: string): string {
  if (bytes === null) return '';
  if (bytes < 1024) {
    return `${new Intl.NumberFormat(locale).format(bytes)} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u += 1;
  }
  const fmt = new Intl.NumberFormat(locale, {
    maximumFractionDigits: val < 10 ? 1 : 0,
  }).format(val);
  return `${fmt} ${units[u]}`;
}

function extFromName(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

export function App() {
  const { t, i18n } = useTranslation('common');
  // Only what the shell shows. A viewer saving its reading position rewrites its tab, which
  // must not re-render the shell (and through it the viewer): `tabs` changes for the shell only
  // when a shown field does (see sameShellTabs). Actions never change and are not subscribed.
  const tabs = useAppStoreEq((s) => s.tabs, sameShellTabs);
  const activeDocId = useAppStore((s) => s.activeDocId);
  const recentFiles = useAppStore((s) => s.recentFiles);
  const theme = useAppStore((s) => s.theme);
  const themePreference = useAppStore((s) => s.themePreference);
  const locale = useAppStore((s) => s.locale);
  const defaultFitMode = useAppStore((s) => s.defaultFitMode);
  const tocSide = useAppStore((s) => s.tocSide);
  const entitlement = useAppStore((s) => s.entitlement);
  const adConfig = useAppStore((s) => s.adConfig);
  const adDelayElapsed = useAppStore((s) => s.adDelayElapsed);
  const shellErrors = useAppStore((s) => s.shellErrors);
  const wakeErrors = useAppStore((s) => s.wakeErrors);
  const zenMode = useAppStore((s) => s.zenMode);
  const alwaysOnTop = useAppStore((s) => s.alwaysOnTop);
  const pinnedUris = useAppStore((s) => s.pinnedUris);
  const closedTabUris = useAppStore((s) => s.closedTabUris);
  const trayHibernated = useAppStore((s) => s.trayHibernated);
  const hibernatedDocIds = useAppStore((s) => s.hibernatedDocIds);
  const snapshotTriggerSeq = useAppStore((s) => s.snapshotTriggerSeq);
  const {
    setTocSide,
    setLocale,
    setThemePreference,
    syncSystemTheme,
    setDefaultFitMode,
    setPdfLosslessRender,
    setZenMode,
    setAlwaysOnTop,
    setPinnedUris,
    togglePinTab,
    pushClosedTabUri,
    popClosedTabUri,
    clearClosedTabUris,
    setTrayHibernated,
    markDocHibernated,
    setRecentFiles,
    setEntitlement,
    setAdConfig,
    setAdDelayElapsed,
    setLastError,
    dismissShellError,
    clearShellErrorsForUri,
    setWakeError,
    openTab,
    appendDormantTabs,
    restoreSessionTabs,
    replaceTab,
    selectTab,
    closeTab,
    reorderTab,
  } = useAppStore.getState();

  const activeTab = tabs.find((tab) => tab.doc_id === activeDocId) ?? null;
  const activeLocation = activeTab
    ? formatResourceUriLocation(activeTab.uri, activeTab.metadata.title)
    : null;
  const activeLocaleEntry =
    defaultManifest.locales.find((l) => l.code === locale) ?? defaultManifest.locales[0];

  const [paletteOpen, setPaletteOpen] = useState<boolean>(false);
  const [entitlementOpen, setEntitlementOpen] = useState<boolean>(false);
  const [shortcutsOpen, setShortcutsOpen] = useState<boolean>(false);
  const [aboutOpen, setAboutOpen] = useState<boolean>(false);
  const [fileMenuOpen, setFileMenuOpen] = useState<boolean>(false);
  const [viewMenuOpen, setViewMenuOpen] = useState<boolean>(false);
  const [helpMenuOpen, setHelpMenuOpen] = useState<boolean>(false);
  const [recentSubmenuOpen, setRecentSubmenuOpen] = useState<boolean>(false);
  const [tabMenuOpen, setTabMenuOpen] = useState<boolean>(false);
  const [pathCopied, setPathCopied] = useState<boolean>(false);
  const [statusSlotEl, setStatusSlotEl] = useState<HTMLDivElement | null>(null);
  const [fileContextMenu, setFileContextMenu] = useState<{
    x: number;
    y: number;
    uri: string;
    docId: number | null;
    /** Entries the active viewer added for the right-clicked spot, shown first. */
    viewerItems: ContextMenuContribution[];
  } | null>(null);
  const [draggingOver, setDraggingOver] = useState<boolean>(false);
  const [adPrivacyConsent, setAdPrivacyConsent] = useState<boolean>(false);
  const [snapshotHotkey, setSnapshotHotkey] = useState<GlobalHotkeyStatus | null>(null);
  const [closeToTray, setCloseToTray] = useState<boolean>(true);
  const [recordRecentFiles, setRecordRecentFiles] = useState<boolean>(true);
  const [restoreSession, setRestoreSession] = useState<boolean>(true);
  const [trayReady, setTrayReady] = useState<boolean>(false);
  const [fitRegistryVersion, setFitRegistryVersion] = useState<number>(0);
  const [shellToast, setShellToast] = useState<string | null>(null);
  const shellToastTimerRef = useRef<number | null>(null);
  const [zoomToast, setZoomToast] = useState<string | null>(null);
  const zoomToastTimerRef = useRef<number | null>(null);
  const lastSnapshotTriggerSeqRef = useRef<number>(snapshotTriggerSeq);
  const closeToTrayRef = useRef<boolean>(true);
  closeToTrayRef.current = closeToTray;
  const restoreSessionRef = useRef<boolean>(true);
  restoreSessionRef.current = restoreSession;

  // The in-app listener and the labels follow the configured hotkey; when the
  // system-wide hotkey is switched off, the default combination still works
  // inside the app window.
  const snapshotShortcut =
    snapshotHotkey?.enabled && snapshotHotkey.shortcut
      ? snapshotHotkey.shortcut
      : DEFAULT_SNAPSHOT_SHORTCUT;
  const snapshotKeysRef = useRef<ParsedShortcut | null>(null);
  snapshotKeysRef.current = useMemo(
    () => (snapshotShortcut ? parseShortcut(snapshotShortcut) : null),
    [snapshotShortcut],
  );

  const fileMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const viewMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const helpMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const fileMenuRef = useRef<HTMLDivElement | null>(null);
  const viewMenuRef = useRef<HTMLDivElement | null>(null);
  const helpMenuRef = useRef<HTMLDivElement | null>(null);
  const recentTriggerRef = useRef<HTMLButtonElement | null>(null);
  const recentSubmenuRef = useRef<HTMLDivElement | null>(null);
  const tabMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const menubarReturnFocusRef = useRef<HTMLElement | null>(null);
  const menubarButtonsRef = useRef<Array<HTMLButtonElement | null>>([]);
  const modalBlockingRef = useRef<boolean>(false);
  modalBlockingRef.current = paletteOpen || entitlementOpen || shortcutsOpen || aboutOpen;
  const mainWorkspaceRef = useRef<HTMLElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const openUriRef = useRef<(uri: string) => Promise<void>>(async () => {});
  const openManyRef = useRef<(uris: string[]) => Promise<boolean>>(async () => false);
  const pickFilesRef = useRef<() => Promise<void>>(async () => {});
  const closeTabRef = useRef<(docId: number) => Promise<void>>(async () => {});
  const reopenClosedTabRef = useRef<() => Promise<void>>(async () => {});
  const reloadTabRef = useRef<(docId: number) => Promise<void>>(async () => {});
  const reloadingDocIdRef = useRef<number | null>(null);
  const handleWindowCloseRef = useRef<() => Promise<void>>(async () => {});
  const handleAppQuitRef = useRef<() => Promise<void>>(async () => {});
  const sessionHydratedRef = useRef<boolean>(false);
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
  const trayReadyRef = useRef<boolean>(false);
  const recordRecentRef = useRef<boolean>(true);
  const historyGeneration = useRef(0);
  /** Session key at the moment history was cleared; persisting that exact
   *  session again would resurrect what the user just cleared. */
  const clearedSessionKeyRef = useRef<string | null>(null);
  const [wakingDocIds, setWakingDocIds] = useState<number[]>([]);
  const closingWindowRef = useRef<boolean>(false);
  const pinWindowRequest = useRef<Promise<void> | null>(null);
  const wakingDocIdsRef = useRef<Set<number>>(new Set());
  const closingDocIdsRef = useRef<Set<number>>(new Set());
  const closedBeforeHydrationUrisRef = useRef<Set<string>>(new Set());
  const replaceTabSeqRef = useRef<Map<number, number>>(new Map());
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const persistWorkspaceSession = useCallback(async () => {
    if (!restoreSessionRef.current || !sessionHydratedRef.current) return;
    const state = useAppStore.getState();
    const open_uris = state.tabs.map((tb) => tb.uri);
    const active_uri = state.tabs.find((tb) => tb.doc_id === state.activeDocId)?.uri ?? null;
    const pinned_uris = state.pinnedUris;
    const payload =
      pinned_uris.length > 0 ? { open_uris, active_uri, pinned_uris } : { open_uris, active_uri };
    if (clearedSessionKeyRef.current === JSON.stringify([open_uris, active_uri, pinned_uris])) return;
    await engineClient.prefsSet('workspace_session', payload);
  }, []);

  // Callbacks of the active viewer: stable, so the memoized host skips the viewer when only the
  // shell re-renders; they call the handlers of the latest render.
  const viewerHandlersRef = useRef({
    handleOpenUri,
    handleRevealInFolder,
    handleReplaceTabUri,
    handleReloadTab,
    handleCloseTab,
    handleOpenWithDefaultApp,
  });
  viewerHandlersRef.current = {
    handleOpenUri,
    handleRevealInFolder,
    handleReplaceTabUri,
    handleReloadTab,
    handleCloseTab,
    handleOpenWithDefaultApp,
  };
  const viewerCallbacks = useMemo(
    () => ({
      onOpenUri: (uri: string, options?: { fragment?: string | null }) =>
        void viewerHandlersRef.current.handleOpenUri(uri, options?.fragment),
      onRevealUri: (uri: string) => void viewerHandlersRef.current.handleRevealInFolder(uri),
      onReplaceTabUri: (oldDocId: number, uri: string, fallbackUris?: string[]) =>
        void viewerHandlersRef.current.handleReplaceTabUri(oldDocId, uri, fallbackUris),
      onReloadTab: (docId: number) => void viewerHandlersRef.current.handleReloadTab(docId),
      onCloseTab: (docId: number) => void viewerHandlersRef.current.handleCloseTab(docId),
      onOpenWithDefaultApp: (uri: string) =>
        void viewerHandlersRef.current.handleOpenWithDefaultApp(uri),
    }),
    [],
  );

  useEffect(() => {
    setLocale(i18n.language);
    let cancelled = false;
    let timerId: number | undefined;
    let externalUriBatch: string[] = [];
    let externalUriTimer: number | null = null;
    const unlisteners: Array<() => void> = [];

    const flushExternalUriBatch = () => {
      if (externalUriTimer !== null) {
        window.clearTimeout(externalUriTimer);
        externalUriTimer = null;
      }
      const batch = externalUriBatch;
      externalUriBatch = [];
      if (cancelled || batch.length === 0) return;
      if (batch.length === 1) {
        void openUriRef.current(batch[0]);
      } else {
        void openManyRef.current(batch);
      }
    };

    // Startup order: (1) event listeners, so a second-instance open, drag-drop
    // or close request can never arrive before anyone is listening (the Rust
    // shell also queues external URIs until the launch files are taken);
    // (2) the launch files, opened as soon as they are known; (3) session
    // restore under a total time budget; (4) non-core state (recent list,
    // entitlement, ads, hotkey status) whenever it lands. No step waits on a
    // slower, less important one.
    async function bootstrap() {
      const register = async (pending: Promise<() => void>) => {
        try {
          const unlisten = await pending;
          if (cancelled) unlisten();
          else unlisteners.push(unlisten);
        } catch {
          // Non-fatal: continue startup if a listener cannot be registered.
        }
      };
      await Promise.all([
        register(
          engineClient.onEngineEvent((evt) => {
            if (evt.event === 'hash_computed') {
              useAppStore
                .getState()
                .applyHashComputed(evt.doc_id, evt.file_id, evt.canonical_key, evt.previous_file_id);
            }
          }),
        ),
        register(
          engineClient.onOpenExternalUri((uri) => {
            if (cancelled || !uri) return;
            externalUriBatch.push(uri);
            if (externalUriTimer === null) {
              externalUriTimer = window.setTimeout(flushExternalUriBatch, EXTERNAL_URI_BATCH_MS);
            }
          }),
        ),
        register(
          engineClient.onDragState((dragging) => {
            if (!cancelled) setDraggingOver(dragging);
          }),
        ),
        register(
          engineClient.onCloseRequested(() => {
            void handleWindowCloseRef.current();
          }),
        ),
        register(
          engineClient.onQuitRequested(() => {
            void handleAppQuitRef.current();
          }),
        ),
      ]);
      if (cancelled) return;

      const readLaunchUris = () => {
        const useMulti =
          isTauriRuntime() ||
          engineClient.takeLaunchFileUris !== systemClient.takeLaunchFileUris ||
          engineClient.takeLaunchFileUri === systemClient.takeLaunchFileUri;
        return useMulti
          ? settled(engineClient.takeLaunchFileUris(), [])
          : settled(engineClient.takeLaunchFileUri(), null).then((u) => (u ? [u] : []));
      };
      // Taking the launch files also releases the Rust-side external-URI
      // queue, so anything a second instance sent during startup is in here.
      const launchUrisPromise = readLaunchUris();

      // Critical preferences apply individually as they land; none of them
      // gates opening the launch files.
      const pref = (key: string) => settled(engineClient.prefsGet(key), null);
      const themeDone = pref('theme').then((savedTheme) => {
        if (
          !cancelled &&
          typeof savedTheme === 'string' &&
          THEME_PREFS.includes(savedTheme as ThemePreference)
        ) {
          setThemePreference(savedTheme as ThemePreference);
        }
      });
      const localeDone = pref('locale').then(async (savedLocale) => {
        if (
          !cancelled &&
          typeof savedLocale === 'string' &&
          defaultManifest.locales.some((l) => l.code === savedLocale)
        ) {
          try {
            await i18n.changeLanguage(savedLocale);
            applyLocaleToDocument(defaultManifest, savedLocale);
            setLocale(savedLocale);
          } catch {
            // Keep the initial locale if changing language fails during startup.
          }
        }
      });
      const closeToTrayDone = pref('close_to_tray').then((saved) => {
        if (!cancelled && typeof saved === 'boolean') {
          setCloseToTray(saved);
          // A close request waiting on this preference reads the ref before
          // React re-renders, so update it synchronously here.
          closeToTrayRef.current = saved;
        }
        closePrefReadyRef.current?.resolve();
      });
      const recordRecentDone = pref('record_recent_files').then((saved) => {
        const next = saved !== false;
        recordRecentRef.current = next;
        if (!cancelled) {
          setRecordRecentFiles(next);
          if (!next) {
            // Privacy mode: history recorded before it was switched on (or by
            // an older build) must not resurface in the UI or the palette.
            setRecentFiles([]);
            clearClosedTabUris();
            void engineClient.docClearRecent().catch(() => {});
          }
        }
        return next;
      });
      const restoreSessionDone = pref('restore_session').then((saved) => {
        const next = saved !== false;
        restoreSessionRef.current = next;
        if (!cancelled) setRestoreSession(next);
        return next;
      });
      const sessionDone = pref('workspace_session');
      void pref('default_fit_mode').then((saved) => {
        if (
          !cancelled &&
          (saved === 'auto' || saved === 'fit_width' || saved === 'fit_page' || saved === 'actual_size')
        ) {
          setDefaultFitMode(saved);
        }
      });
      void pref('pdf.lossless_render').then((saved) => {
        if (!cancelled && typeof saved === 'boolean') setPdfLosslessRender(saved);
      });
      void pref('reader_toc_side').then((saved) => {
        if (!cancelled) setTocSide(saved === 'right' ? 'right' : 'left');
      });
      void themeDone;

      // The tray icon may appear once the saved language is active for its
      // menu and the close preference is known.
      void Promise.all([localeDone, closeToTrayDone]).then(() => {
        if (!cancelled) setTrayReady(true);
      });

      // Launch files first: the first one opens immediately, the rest in
      // parallel, with a single recent-list refresh for the batch.
      const launchUris = await launchUrisPromise;
      let launchOpened = false;
      if (!cancelled && launchUris.length > 0) {
        launchOpened = await openManyRef.current(launchUris);
      }

      // Session restore, bounded: a vanished or stalled file cannot hold the
      // shell hostage; whatever does not open in time stays a dormant tab.
      const [nextRestoreSession, savedSession] = await Promise.all([
        restoreSessionDone,
        sessionDone,
      ]);
      if (!cancelled) {
        const sessionObj =
          nextRestoreSession &&
          savedSession &&
          typeof savedSession === 'object' &&
          !Array.isArray(savedSession)
            ? (savedSession as Record<string, unknown>)
            : null;
        const rawOpenUris =
          sessionObj && Array.isArray(sessionObj.open_uris) ? sessionObj.open_uris : [];
        const rawPinnedUris =
          sessionObj && Array.isArray(sessionObj.pinned_uris)
            ? sessionObj.pinned_uris.filter((u): u is string => typeof u === 'string' && u.length > 0)
            : [];
        const activeSessionUri =
          sessionObj && typeof sessionObj.active_uri === 'string' ? sessionObj.active_uri : null;
        const uniqueUris: string[] = [];
        for (const raw of rawOpenUris) {
          if (typeof raw === 'string' && raw.length > 0 && !uniqueUris.includes(raw)) {
            uniqueUris.push(raw);
            if (uniqueUris.length >= 24) break;
          }
        }
        if (uniqueUris.length > 0) {
          const existingUris = new Set(useAppStore.getState().tabs.map((tb) => tb.uri));
          const missingUris = uniqueUris.filter(
            (uri) => !existingUris.has(uri) && !closedBeforeHydrationUrisRef.current.has(uri),
          );
          if (launchOpened || missingUris.length === 0) {
            const dormantTabs = missingUris.map((uri) =>
              createDormantTabPlaceholder(uri, allocateDormantDocId()),
            );
            if (dormantTabs.length > 0) appendDormantTabs(dormantTabs);
          } else {
            const candidates: string[] = [];
            if (activeSessionUri && missingUris.includes(activeSessionUri)) {
              candidates.push(activeSessionUri);
            }
            for (const uri of missingUris) {
              if (!candidates.includes(uri)) candidates.push(uri);
            }
            const result = await attemptSessionCandidates(
              candidates,
              async (uri) => {
                const startPerf = performance.now();
                const opened = await engineClient.docOpen(uri);
                markDocOpenReady(opened, startPerf);
                return opened;
              },
              {
                isCancelled: () => cancelled,
                onLateOpened: (_uri, opened) => {
                  // Abandoned for exceeding its slice; close the orphan
                  // unless the user has since woken that tab for real.
                  if (!useAppStore.getState().tabs.some((tb) => tb.doc_id === opened.doc_id)) {
                    void engineClient.docClose(opened.doc_id).catch(() => {});
                  }
                },
              },
            );
            if (cancelled) {
              if (
                result.opened &&
                !useAppStore.getState().tabs.some((tb) => tb.doc_id === result.opened!.doc_id)
              ) {
                void engineClient.docClose(result.opened.doc_id).catch(() => {});
              }
            } else {
              let effectiveOpened = result.opened;
              if (
                effectiveOpened &&
                (closedBeforeHydrationUrisRef.current.has(effectiveOpened.uri) ||
                  (result.openedUri && closedBeforeHydrationUrisRef.current.has(result.openedUri)))
              ) {
                void engineClient.docClose(effectiveOpened.doc_id).catch(() => {});
                effectiveOpened = null;
              }
              const liveTabsByUri = new Map(
                useAppStore.getState().tabs.map((tb) => [tb.uri, tb] as const),
              );
              const orderedTabs: DocOpenResponse[] = [];
              const dormantIds: number[] = [];
              const seenCanonicalUris = new Set<string>();
              let placedOpened = false;
              let effectiveOpenedConsumed = false;
              for (const uri of uniqueUris) {
                if (result.failedUris.has(uri) || closedBeforeHydrationUrisRef.current.has(uri)) {
                  continue;
                }
                const liveForUri = liveTabsByUri.get(uri);
                if (liveForUri) {
                  if (!seenCanonicalUris.has(liveForUri.uri)) {
                    seenCanonicalUris.add(liveForUri.uri);
                    orderedTabs.push(liveForUri);
                  }
                  if (effectiveOpened && uri === result.openedUri) {
                    if (effectiveOpened.doc_id !== liveForUri.doc_id) {
                      void engineClient.docClose(effectiveOpened.doc_id).catch(() => {});
                    }
                    effectiveOpenedConsumed = true;
                  }
                  continue;
                }
                if (effectiveOpened && uri === result.openedUri) {
                  const liveByCanonical = liveTabsByUri.get(effectiveOpened.uri);
                  if (liveByCanonical) {
                    if (!seenCanonicalUris.has(liveByCanonical.uri)) {
                      seenCanonicalUris.add(liveByCanonical.uri);
                      orderedTabs.push(liveByCanonical);
                    }
                    if (effectiveOpened.doc_id !== liveByCanonical.doc_id) {
                      void engineClient.docClose(effectiveOpened.doc_id).catch(() => {});
                    }
                    effectiveOpenedConsumed = true;
                  } else if (!seenCanonicalUris.has(effectiveOpened.uri)) {
                    seenCanonicalUris.add(effectiveOpened.uri);
                    orderedTabs.push(effectiveOpened);
                    placedOpened = true;
                    effectiveOpenedConsumed = true;
                  }
                } else if (!seenCanonicalUris.has(uri)) {
                  seenCanonicalUris.add(uri);
                  const dormantId = allocateDormantDocId();
                  dormantIds.push(dormantId);
                  orderedTabs.push(createDormantTabPlaceholder(uri, dormantId));
                }
              }
              if (effectiveOpened && !placedOpened && !effectiveOpenedConsumed) {
                if (
                  liveTabsByUri.has(effectiveOpened.uri) ||
                  seenCanonicalUris.has(effectiveOpened.uri)
                ) {
                  void engineClient.docClose(effectiveOpened.doc_id).catch(() => {});
                } else {
                  orderedTabs.push(effectiveOpened);
                }
              }
              if (orderedTabs.length > 0) {
                const discardedIds = restoreSessionTabs(
                  orderedTabs,
                  (placedOpened ? effectiveOpened?.doc_id : null) ?? orderedTabs[0].doc_id,
                  dormantIds,
                );
                for (const id of discardedIds) {
                  void engineClient.docClose(id).catch(() => {});
                }
              }
            }
          }
        }
        // Apply the saved pins after both launch and restored tabs exist. Never pin a missing file.
        if (!cancelled && rawPinnedUris.length > 0) {
          const state = useAppStore.getState();
          setPinnedUris([...state.pinnedUris, ...rawPinnedUris.filter((uri) => uniqueUris.includes(uri))]);
        }
      }

      if (!cancelled) {
        sessionHydratedRef.current = true;
        closedBeforeHydrationUrisRef.current.clear();
        // Tabs opened before hydration still need their session persisted.
        void persistWorkspaceSession().catch(() => {});
      }

      // Non-core state, deferred until the shell is already usable.
      void recordRecentDone.then(async (recordRecent) => {
        if (!recordRecent || cancelled) return;
        const recent = await settled(engineClient.docListRecent(12), null);
        if (!cancelled && recent && recordRecentRef.current) setRecentFiles(recent);
      });
      void settled(engineClient.entitlementStatus(), {
        tier: 'free' as const,
        offline_grace_active: false,
      }).then((ent) => {
        if (!cancelled) setEntitlement(ent);
      });
      void settled(engineClient.getSnapshotHotkeyStatus(), null).then((status) => {
        if (!cancelled) setSnapshotHotkey(status);
      });
      void pref('ad_privacy_consent').then((saved) => {
        if (!cancelled && typeof saved === 'boolean') setAdPrivacyConsent(saved);
      });
      void settled(engineClient.adSlotConfig(), {
        enabled: false,
        delay_ms: 1500,
        consent_required: true,
        payload_ready: false,
      }).then((adCfg) => {
        if (cancelled) return;
        setAdConfig(adCfg);
        timerId = window.setTimeout(() => {
          if (!cancelled) setAdDelayElapsed(true);
        }, adCfg.delay_ms);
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
      if (timerId !== undefined) window.clearTimeout(timerId);
      if (externalUriTimer !== null) {
        window.clearTimeout(externalUriTimer);
        externalUriTimer = null;
      }
      externalUriBatch = [];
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
  ]);
  useEffect(() => {
    if (!sessionHydratedRef.current || closingWindowRef.current) return;
    void persistWorkspaceSession();
  }, [sessionKey, persistWorkspaceSession]);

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
    if (!sessionHydratedRef.current || tabs.length > 0) return;
    clearImageDirectoryCache();
    clearEpubSpineCache();
  }, [tabs.length]);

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

  // Click-outside dismissal for compact popovers & file context menu
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (fileMenuOpen && fileMenuWrapRef.current && target && !fileMenuWrapRef.current.contains(target)) {
        setFileMenuOpen(false);
        setRecentSubmenuOpen(false);
      }
      if (viewMenuOpen && viewMenuWrapRef.current && target && !viewMenuWrapRef.current.contains(target)) {
        setViewMenuOpen(false);
      }
      if (helpMenuOpen && helpMenuWrapRef.current && target && !helpMenuWrapRef.current.contains(target)) {
        setHelpMenuOpen(false);
      }
      if (tabMenuOpen && tabMenuWrapRef.current && target && !tabMenuWrapRef.current.contains(target)) {
        setTabMenuOpen(false);
      }
      if (fileContextMenu && contextMenuRef.current && target && !contextMenuRef.current.contains(target)) {
        setFileContextMenu(null);
      }
    };
    const dismissContextMenu = () => setFileContextMenu(null);
    window.addEventListener('mousedown', onPointerDown);
    if (fileContextMenu) {
      window.addEventListener('blur', dismissContextMenu);
      window.addEventListener('scroll', dismissContextMenu, true);
    }
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('blur', dismissContextMenu);
      window.removeEventListener('scroll', dismissContextMenu, true);
    };
  }, [fileMenuOpen, viewMenuOpen, helpMenuOpen, tabMenuOpen, fileContextMenu]);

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

  // Viewers register fit actions for the Command Palette. Track only fit capability changes
  // so the shell never re-renders on live zoom or viewport changes.
  const activeDocIdRef = useRef(activeDocId);
  activeDocIdRef.current = activeDocId;
  const fitSignatureRef = useRef('');
  useEffect(() => {
    let cancelled = false;
    let scheduled = false;
    const check = () => {
      scheduled = false;
      if (cancelled) return;
      const ctrl = getViewportFitController(activeDocIdRef.current);
      const signature = ctrl
        ? `${Boolean(ctrl.fitWidth)}|${Boolean(ctrl.fitPage)}|${Boolean(ctrl.actualSize)}`
        : '';
      if (signature === fitSignatureRef.current) return;
      fitSignatureRef.current = signature;
      setFitRegistryVersion((v) => v + 1);
    };
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(check);
    };
    check();
    const unsubscribe = subscribeViewportFitRegistry(schedule);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [activeDocId]);

  useEffect(() => {
    const unsubscribe = subscribeZoomFeedback((label) => {
      setZoomToast(label);
      if (zoomToastTimerRef.current !== null) {
        window.clearTimeout(zoomToastTimerRef.current);
      }
      zoomToastTimerRef.current = window.setTimeout(() => {
        setZoomToast(null);
        zoomToastTimerRef.current = null;
      }, 1100);
    });
    return () => {
      unsubscribe();
      if (zoomToastTimerRef.current !== null) {
        window.clearTimeout(zoomToastTimerRef.current);
        zoomToastTimerRef.current = null;
      }
    };
  }, []);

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

  const handleViewportFitAction = useCallback(
    (action: ViewportFitAction) => {
      invokeViewportFitAction(activeDocId, action);
      setViewMenuOpen(false);
    },
    [activeDocId],
  );

  const activeFitCtrl = useMemo(
    () => {
      void fitRegistryVersion;
      return getViewportFitController(activeDocId);
    },
    [activeDocId, fitRegistryVersion],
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
    pinWindowRequest.current = engineClient.windowSetAlwaysOnTop(!useAppStore.getState().alwaysOnTop)
      .then(setAlwaysOnTop)
      .catch((err) => setLastError(normalizeAppError(err)))
      .finally(() => { pinWindowRequest.current = null; });
  }, [setAlwaysOnTop, setLastError]);

  const wakeTabIfHibernated = useCallback(
    async (docId: number) => {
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
        const reopened = await engineClient.docOpen(target.uri);
        if (useAppStore.getState().trayHibernated) {
          void engineClient.docClose(reopened.doc_id).catch(() => {});
          return;
        }
        const replaced = replaceTab(docId, reopened);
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
    [replaceTab, setLastError, setWakeError, clearShellErrorsForUri],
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
    if (!trayHibernated && activeDocId !== null && hibernatedDocIds.includes(activeDocId)) {
      void wakeTabIfHibernated(activeDocId);
    }
  }, [trayHibernated, activeDocId, hibernatedDocIds, wakeTabIfHibernated]);

  /** Refreshes the recent list once; a failure here never fails the open. */
  const refreshRecentFiles = useCallback(async () => {
    if (!recordRecentRef.current) return;
    const recent = await engineClient.docListRecent(12).catch(() => null);
    if (recent && recordRecentRef.current) setRecentFiles(recent);
  }, [setRecentFiles]);

  /**
   * Opens one URI without touching the recent list. Returns true when a tab
   * for it is (now) open. Failures land in the error banner with the URI so
   * they can be retried / revealed / opened externally.
   */
  async function openUriInternal(
    uri: string,
    options: { fragment?: string | null; activate?: boolean } = {},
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
        await wakeTabIfHibernated(existing.doc_id);
        return !useAppStore.getState().hibernatedDocIds.includes(existing.doc_id);
      }
      return true;
    }
    try {
      const startPerf = performance.now();
      const opened = await engineClient.docOpen(uri);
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
              const inserted = openTab(opened, { activate: options.activate ?? true });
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
        return true;
      }
      if (options.fragment) setPendingFragment(opened.uri, options.fragment);
      const inserted = openTab(opened, { activate: options.activate ?? true });
      if (inserted) {
        markDocOpenReady(opened, startPerf);
      } else {
        void engineClient.docClose(opened.doc_id).catch(() => {});
      }
      return true;
    } catch (err) {
      setLastError({ ...normalizeAppError(err), uri, retryKind: 'open' });
      return false;
    }
  }

  async function handleOpenUri(uri: string, fragment?: string | null) {
    const opened = await openUriInternal(uri, { fragment });
    if (opened) await refreshRecentFiles();
  }

  /**
   * Opens several files: inserts ordered placeholders immediately so tabs
   * appear in requested order, opens up to `BATCH_OPEN_CONCURRENCY` files in
   * parallel, promotes each tab as soon as it finishes without waiting for
   * slower files, and refreshes the recent list once at the end.
   */
  async function handleOpenMany(uris: string[]): Promise<boolean> {
    const unique = [...new Set(uris.filter((uri) => uri.length > 0))];
    if (unique.length === 0) return false;
    if (unique.length === 1) {
      const opened = await openUriInternal(unique[0], { activate: true });
      if (opened && mountedRef.current) await refreshRecentFiles();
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
    if (firstTargetId !== null && !firstIsAlreadyLive && !wakingDocIdsRef.current.has(firstTargetId)) {
      wakingDocIdsRef.current.add(firstTargetId);
      preMarkedFirstId = firstTargetId;
    }

    if (newPlaceholders.length > 0) {
      appendDormantTabs(
        newPlaceholders,
        firstTargetId !== null ? { activateDocId: firstTargetId } : undefined,
      );
    } else if (firstTargetId !== null) {
      selectTab(firstTargetId);
    }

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
          const opened = await engineClient.docOpen(task.uri);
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
          wakingDocIdsRef.current.delete(task.placeholderId);
          setWakingDocIds((ids) => ids.filter((id) => id !== task.placeholderId));
        }
      });
    } finally {
      if (preMarkedFirstId !== null) {
        wakingDocIdsRef.current.delete(preMarkedFirstId);
      }
    }

    if (anyOpened && mountedRef.current) await refreshRecentFiles();
    return anyOpened;
  }
  openManyRef.current = handleOpenMany;

  async function handlePickFiles() {
    let uris: string[];
    try {
      uris = await engineClient.pickFileUris();
    } catch (err) {
      setLastError({ ...normalizeAppError(err), retryKind: 'pick' });
      return;
    }
    await handleOpenMany(uris);
  }

  async function handleReloadTab(docId: number) {
    setFileContextMenu(null);
    const target = useAppStore.getState().tabs.find((tb) => tb.doc_id === docId);
    if (!target || reloadingDocIdRef.current === docId) return;
    if (useAppStore.getState().hibernatedDocIds.includes(docId)) {
      await wakeTabIfHibernated(docId);
      return;
    }
    reloadingDocIdRef.current = docId;
    try {
      await flushViewerState(docId);
      const stateAfterFlush = useAppStore.getState();
      const flushedTab = stateAfterFlush.tabs.find((tb) => tb.doc_id === docId);
      if (!flushedTab) {
        return;
      }
      const flushedViewerState =
        stateAfterFlush.viewerStates[docId] ??
        (flushedTab.view_state && typeof flushedTab.view_state === 'object'
          ? flushedTab.view_state
          : null);
      const flushedAnchor = flushedTab.last_anchor ?? null;
      const flushedZoom = flushedTab.zoom_scale;

      const startPerf = performance.now();
      const reopened = await engineClient.docOpen(flushedTab.uri);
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
        sameViewerKind && flushedViewerState ? { viewerState: flushedViewerState } : undefined,
      );
      if (!replaced) {
        void engineClient.docClose(reopened.doc_id).catch(() => {});
        return;
      }
      clearEpubSpineCache(docId);
      markDocOpenReady(reopened, startPerf);
      // Still the same opening of the file: choices made for it carry over.
      transferRemoteImageConsent(docId, reopened.doc_id);
      clearShellErrorsForUri(flushedTab.uri);
      clearShellErrorsForUri(reopened.uri);
      if (shouldCarryOver && reopened.file_id !== flushedTab.file_id) {
        // Persist carried position onto the new content identity so closing or
        // hibernating shortly after reload also restores here.
        void engineClient
          .docSaveReadingState(
            reopened.doc_id,
            carriedTab.last_anchor,
            carriedTab.zoom_scale,
            carriedTab.view_state,
          )
          .catch(() => {});
      }
      // Closing the superseded session is best-effort: the tab already shows
      // the fresh document either way.
      await engineClient.docClose(docId).catch(() => {});
      await refreshRecentFiles();
    } catch (err) {
      if (!useAppStore.getState().tabs.some((tb) => tb.doc_id === docId)) {
        return;
      }
      setLastError({ ...normalizeAppError(err), uri: target.uri, docId, retryKind: 'reload' });
    } finally {
      if (reloadingDocIdRef.current === docId) {
        reloadingDocIdRef.current = null;
      }
    }
  }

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
      if (!useAppStore.getState().hibernatedDocIds.includes(docId)) {
        await flushViewerState(docId);
        try {
          await engineClient.docClose(docId);
        } catch (err) {
          setLastError({ ...normalizeAppError(err), uri: target.uri, docId, retryKind: 'close' });
          return false;
        }
      }
      if (!sessionHydratedRef.current) {
        closedBeforeHydrationUrisRef.current.add(target.uri);
      }
      revokeRemoteImageConsent(docId);
      clearEpubSpineCache(docId);
      setWakeError(docId, null);
      if (recordRecentRef.current && historyGeneration.current === closeGeneration) {
        pushClosedTabUri(target.uri);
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

  async function handleCloseTab(docId: number) {
    const state = useAppStore.getState();
    const target = state.tabs.find((tb) => tb.doc_id === docId);
    if (target && state.pinnedUris.includes(target.uri)) return;
    await closeOneTab(docId);
  }

  async function handleReopenClosedTab() {
    setFileMenuOpen(false);
    if (!recordRecentRef.current) return;
    const nextUri = popClosedTabUri();
    if (!nextUri) return;
    await handleOpenUri(nextUri);
  }

  /** Batch close: every tab is attempted; failures stay open and visible. */
  async function closeTabsBatch(docIds: number[]) {
    for (const docId of docIds) {
      await handleCloseTab(docId);
    }
  }

  async function handleCloseTabsToRight(anchorDocId: number | null = activeDocId) {
    setTabMenuOpen(false);
    setFileContextMenu(null);
    if (anchorDocId === null) return;
    const state = useAppStore.getState();
    const idx = state.tabs.findIndex((tb) => tb.doc_id === anchorDocId);
    if (idx < 0) return;
    const pinnedSet = new Set(state.pinnedUris);
    const toClose = state.tabs
      .slice(idx + 1)
      .filter((tb) => !pinnedSet.has(tb.uri))
      .map((tb) => tb.doc_id);
    await closeTabsBatch(toClose);
  }

  async function handleCloseOtherTabs(keepDocId: number | null = activeDocId) {
    setTabMenuOpen(false);
    setFileContextMenu(null);
    const state = useAppStore.getState();
    const pinnedSet = new Set(state.pinnedUris);
    await closeTabsBatch(
      state.tabs
        .filter((tb) => tb.doc_id !== keepDocId && !pinnedSet.has(tb.uri))
        .map((tb) => tb.doc_id),
    );
  }

  async function handleCloseAllTabs() {
    setTabMenuOpen(false);
    setFileContextMenu(null);
    const state = useAppStore.getState();
    const pinnedSet = new Set(state.pinnedUris);
    await closeTabsBatch(
      state.tabs.filter((tb) => !pinnedSet.has(tb.uri)).map((tb) => tb.doc_id),
    );
  }

  // Saves what the next start restores (viewer positions, open tabs). Bounded and tolerant of
  // errors: leaving must never wait on persistence.
  const saveStateBeforeLeaving = useCallback(async () => {
    await Promise.race([
      Promise.all([flushAllViewerStates(), persistWorkspaceSession().catch(() => {})]),
      new Promise<void>((resolve) => window.setTimeout(resolve, 600)),
    ]);
  }, [persistWorkspaceSession]);

  /** Ends the app: tray "Quit", or the close button when it does not hide to the tray. */
  const handleAppQuit = useCallback(async () => {
    if (closingWindowRef.current) return;
    closingWindowRef.current = true;
    await saveStateBeforeLeaving();
    await engineClient.windowClose().catch(() => {
      closingWindowRef.current = false;
    });
  }, [saveStateBeforeLeaving]);
  handleAppQuitRef.current = handleAppQuit;

  /** The close button, Alt+F4 and the taskbar: hide to the tray, or quit when that is off. */
  const handleWindowClose = useCallback(async () => {
    if (closingWindowRef.current) return;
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
      if (!alreadyHibernated.includes(tb.doc_id) && !protectedDocIds.includes(tb.doc_id)) {
        markDocHibernated(tb.doc_id);
        toCloseDocIds.push(tb.doc_id);
      }
    }
    clearImageDirectoryCache();
    clearEpubSpineCache();
    if (toCloseDocIds.length > 0) {
      await Promise.all(
        toCloseDocIds.map((docId) => engineClient.docClose(docId).catch(() => {})),
      );
    }
    // The native hide command clears topmost; a prior toggle must finish before that reset.
    await pinWindowRequest.current;
    const hidden = await engineClient.windowHideToTray().catch(() => false);
    if (hidden) {
      setAlwaysOnTop(false);
      closingWindowRef.current = false;
      return;
    }
    setTrayHibernated(false);
    // No tray icon to come back from: close for real.
    await engineClient.windowClose().catch(() => {
      closingWindowRef.current = false;
    });
  }, [handleAppQuit, markDocHibernated, saveStateBeforeLeaving, setAlwaysOnTop, setTrayHibernated]);
  handleWindowCloseRef.current = handleWindowClose;

  function openFileContextMenu(
    e: ReactMouseEvent,
    uri: string,
    docId: number | null,
    viewerItems: ContextMenuContribution[] = [],
  ) {
    e.preventDefault();
    e.stopPropagation();
    const menuWidth = 224;
    const menuHeight = (docId !== null ? 288 : 96) + viewerItems.length * 30;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
    // A right click inside a document frame (EPUB books) reports frame coordinates.
    const point = toTopClientPoint(e.target as Node, e.clientX, e.clientY);
    const x = Math.max(8, Math.min(point.x, vw - menuWidth));
    const y = Math.max(8, Math.min(point.y, vh - menuHeight));
    setFileMenuOpen(false);
    setViewMenuOpen(false);
    setTabMenuOpen(false);
    setFileContextMenu({ x, y, uri, docId, viewerItems });
  }

  function handleAppContextMenu(e: ReactMouseEvent<HTMLDivElement>) {
    // Taken for every event, so entries never leak into a later menu.
    const viewerItems = takeContextMenuContributions();
    if (e.defaultPrevented) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return;
    }
    // Always suppress WebView2's native browser context menu (which exposes page Reload).
    e.preventDefault();
    if (
      activeTab &&
      !paletteOpen &&
      !entitlementOpen &&
      target &&
      // Content of a document frame belongs to the workspace that shows the frame.
      mainWorkspaceRef.current?.contains(topLevelHost(target))
    ) {
      openFileContextMenu(e, activeTab.uri, activeTab.doc_id, viewerItems);
    } else {
      setFileContextMenu(null);
    }
  }

  async function handleCopyFilePath(fullPath: string) {
    setFileMenuOpen(false);
    setFileContextMenu(null);
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(fullPath);
        setPathCopied(true);
        showShellToast(t('menu.path_copied'));
        window.setTimeout(() => setPathCopied(false), 1400);
      } catch {
        // Ignore clipboard denial in restricted environments
      }
    }
  }

  async function handleRevealInFolder(uri: string) {
    setFileContextMenu(null);
    try {
      await engineClient.revealInFileManager(uri);
    } catch (err) {
      setLastError({ ...normalizeAppError(err), uri });
    }
  }

  async function handleOpenWithDefaultApp(uri: string) {
    setFileContextMenu(null);
    setFileMenuOpen(false);
    try {
      await engineClient.openWithDefaultApp(uri);
    } catch (err) {
      setLastError({ ...normalizeAppError(err), uri, retryKind: 'open' });
    }
  }

  openUriRef.current = handleOpenUri;
  pickFilesRef.current = handlePickFiles;
  closeTabRef.current = handleCloseTab;
  reopenClosedTabRef.current = handleReopenClosedTab;
  reloadTabRef.current = handleReloadTab;

  const showShellToast = useCallback((message: string) => {
    setShellToast(message);
    if (shellToastTimerRef.current !== null) {
      window.clearTimeout(shellToastTimerRef.current);
    }
    shellToastTimerRef.current = window.setTimeout(() => {
      setShellToast(null);
      shellToastTimerRef.current = null;
    }, 2200);
  }, []);

  const triggerWindowSnapshot = useCallback(async () => {
    setFileMenuOpen(false);
    setRecentSubmenuOpen(false);
    setViewMenuOpen(false);
    setHelpMenuOpen(false);
    setTabMenuOpen(false);
    setPaletteOpen(false);
    setFileContextMenu(null);
    // Allow any open shell or viewer popover to unmount and repaint before capture
    await new Promise<void>((resolve) => window.setTimeout(resolve, 32));
    try {
      // The desktop shell freezes the screen and runs the capture UI in its own overlay
      // window, so OmniView itself and every other app can be captured alike.
      const launched = await engineClient.triggerSystemSnapshot();
      if (!launched) {
        showShellToast(t('snapshot.capture_failed'));
      }
    } catch {
      showShellToast(t('snapshot.capture_failed'));
    }
  }, [showShellToast, t]);

  const triggerSnapshotRef = useRef<() => Promise<void>>(triggerWindowSnapshot);
  triggerSnapshotRef.current = triggerWindowSnapshot;

  useEffect(() => {
    if (snapshotTriggerSeq !== lastSnapshotTriggerSeqRef.current) {
      lastSnapshotTriggerSeqRef.current = snapshotTriggerSeq;
      void triggerSnapshotRef.current();
    }
  }, [snapshotTriggerSeq]);

  // Shell capture-phase reserved & fallback shortcuts + layered Escape dismissibles
  useEffect(() => {
    return registerShellKeyHandlers({
      reserved: (e, ctx) => {
        const snapshotKeys = snapshotKeysRef.current;
        if (snapshotKeys && matchesShortcut(e, snapshotKeys)) {
          e.preventDefault();
          void triggerSnapshotRef.current();
          return true;
        }
        const lower = e.key.toLowerCase();
        if (ctx.mod && lower === 'k') {
          e.preventDefault();
          setFileMenuOpen(false);
          setRecentSubmenuOpen(false);
          setViewMenuOpen(false);
          setHelpMenuOpen(false);
          setTabMenuOpen(false);
          setPaletteOpen((prev) => !prev);
          return true;
        }
        if (ctx.mod && !e.altKey && !e.shiftKey && (e.key === ',' || e.code === 'Comma')) {
          e.preventDefault();
          setFileMenuOpen(false);
          setRecentSubmenuOpen(false);
          setViewMenuOpen(false);
          setHelpMenuOpen(false);
          setTabMenuOpen(false);
          setEntitlementOpen((prev) => !prev);
          return true;
        }
        if (ctx.mod && lower === 'o') {
          e.preventDefault();
          void pickFilesRef.current();
          return true;
        }
        if (ctx.mod && lower === 'w') {
          const curActive = useAppStore.getState().activeDocId;
          if (curActive !== null) {
            e.preventDefault();
            void closeTabRef.current(curActive);
            return true;
          }
          return false;
        }
        if (ctx.mod && e.shiftKey && !e.altKey && lower === 't') {
          e.preventDefault();
          void reopenClosedTabRef.current();
          return true;
        }
        if (ctx.mod && !e.altKey && !e.shiftKey && (e.key === '/' || e.code === 'Slash')) {
          e.preventDefault();
          setFileMenuOpen(false);
          setRecentSubmenuOpen(false);
          setViewMenuOpen(false);
          setHelpMenuOpen(false);
          setTabMenuOpen(false);
          setShortcutsOpen((prev) => !prev);
          return true;
        }
        if (e.ctrlKey && e.key === 'Tab') {
          const state = useAppStore.getState();
          if (state.tabs.length > 1) {
            e.preventDefault();
            const curIdx = state.tabs.findIndex((tb) => tb.doc_id === state.activeDocId);
            const step = e.shiftKey ? -1 : 1;
            const nextIdx = (Math.max(0, curIdx) + step + state.tabs.length) % state.tabs.length;
            selectTab(state.tabs[nextIdx].doc_id);
            return true;
          }
          return false;
        }
        if (ctx.mod && !e.altKey && lower === 'r') {
          e.preventDefault();
          const curActive = useAppStore.getState().activeDocId;
          if (curActive !== null) {
            void reloadTabRef.current(curActive);
          }
          return true;
        }
        if (ctx.mod && !e.altKey && !e.shiftKey && e.key >= '1' && e.key <= '9') {
          const idx = Number(e.key) - 1;
          const list = useAppStore.getState().tabs;
          if (idx < list.length) {
            e.preventDefault();
            selectTab(list[idx].doc_id);
            return true;
          }
          return false;
        }
        if (e.key === 'F10' && !ctx.mod && !e.altKey && !e.shiftKey) {
          const state = useAppStore.getState();
          if (!state.zenMode && !modalBlockingRef.current) {
            const buttons = menubarButtonsRef.current.filter(Boolean) as HTMLButtonElement[];
            if (buttons.length > 0) {
              e.preventDefault();
              const activeEl = document.activeElement as HTMLElement | null;
              const inMenubar = buttons.some((b) => b === activeEl);
              if (inMenubar) {
                setFileMenuOpen(false);
                setRecentSubmenuOpen(false);
                setViewMenuOpen(false);
                setHelpMenuOpen(false);
                const prev = menubarReturnFocusRef.current;
                menubarReturnFocusRef.current = null;
                if (prev && document.contains(prev)) {
                  prev.focus({ preventScroll: true });
                } else {
                  buttons[0].blur();
                }
              } else {
                menubarReturnFocusRef.current = activeEl;
                buttons[0].focus({ preventScroll: true });
              }
              return true;
            }
          }
          return false;
        }
        if (e.key === 'F11' && !ctx.mod && !e.altKey) {
          const state = useAppStore.getState();
          if (state.activeDocId !== null) {
            e.preventDefault();
            state.setZenMode(!state.zenMode);
            return true;
          }
          return false;
        }
        return false;
      },
      fallback: (e, ctx) => {
        if (e.key === 'F5' && !ctx.mod && !e.altKey) {
          e.preventDefault();
          const state = useAppStore.getState();
          if (state.activeDocId !== null) {
            state.setZenMode(!state.zenMode);
          }
          return true;
        }
        if (!ctx.isEditable && !ctx.mod && !e.altKey && e.key === '?') {
          e.preventDefault();
          setFileMenuOpen(false);
          setRecentSubmenuOpen(false);
          setViewMenuOpen(false);
          setHelpMenuOpen(false);
          setTabMenuOpen(false);
          setShortcutsOpen((prev) => !prev);
          return true;
        }
        return false;
      },
    });
  }, [selectTab]);

  // Windows menubar convention: a clean solo Alt press-and-release (< 450ms,
  // no chords, no pointer activity) toggles focus onto the top menubar.
  // Long-pressing Alt (e.g. image eyedropper) or using Alt+Arrow/Alt+Enter never triggers it.
  useEffect(() => {
    let altDownAt: number | null = null;
    const cancel = () => {
      altDownAt = null;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'Alt' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        !e.repeat &&
        !e.isComposing
      ) {
        altDownAt = Date.now();
      } else {
        altDownAt = null;
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== 'Alt' || altDownAt === null) return;
      const elapsed = Date.now() - altDownAt;
      altDownAt = null;
      if (elapsed > 450 || e.defaultPrevented) return;
      if (useAppStore.getState().zenMode || modalBlockingRef.current) return;
      const buttons = menubarButtonsRef.current.filter(Boolean) as HTMLButtonElement[];
      if (buttons.length === 0) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const inMenubar = buttons.some((b) => b === activeEl);
      if (inMenubar) {
        setFileMenuOpen(false);
        setRecentSubmenuOpen(false);
        setViewMenuOpen(false);
        setHelpMenuOpen(false);
        const prev = menubarReturnFocusRef.current;
        menubarReturnFocusRef.current = null;
        if (prev && document.contains(prev)) {
          prev.focus({ preventScroll: true });
        } else {
          buttons[0].blur();
        }
      } else {
        menubarReturnFocusRef.current = activeEl;
        buttons[0].focus({ preventScroll: true });
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('pointerdown', cancel, true);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('pointerdown', cancel, true);
      window.removeEventListener('blur', cancel);
    };
  }, []);

  useEffect(() => {
    if (!fileContextMenu) return;
    focusFirstMenuItem(contextMenuRef.current);
    return registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => {
      setFileContextMenu(null);
      return true;
    });
  }, [fileContextMenu]);

  useEffect(() => {
    if (!fileMenuOpen && !viewMenuOpen && !helpMenuOpen && !tabMenuOpen) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      if (recentSubmenuOpen) {
        setRecentSubmenuOpen(false);
        recentTriggerRef.current?.focus({ preventScroll: true });
        return true;
      }
      setFileMenuOpen(false);
      setViewMenuOpen(false);
      setHelpMenuOpen(false);
      setTabMenuOpen(false);
      return true;
    });
  }, [fileMenuOpen, viewMenuOpen, helpMenuOpen, tabMenuOpen, recentSubmenuOpen]);

  useEffect(() => {
    if (!zenMode) return;
    return registerDismissible(DISMISS_PRIORITY.MODE, () => {
      setZenMode(false);
      return true;
    });
  }, [zenMode, setZenMode]);

  // Prevent external/relative links inside rendered documents from navigating the WebView SPA
  useEffect(() => {
    const interceptAnchor = (e: MouseEvent) => {
      if (e.type === 'auxclick' && e.button !== 1) {
        return;
      }
      const targetEl = e.target as HTMLElement | null;
      const anchor = targetEl?.closest?.('a[href]');
      if (!anchor) return;

      const href = anchor.getAttribute('href')?.trim() ?? '';
      if (!href || href.startsWith('#')) {
        return;
      }

      // No link may navigate the WebView itself.
      e.preventDefault();

      if (/^(https?:|mailto:)/i.test(href)) {
        e.stopPropagation();
        void engineClient.openExternalUrl(href);
      }
      // Other links keep propagating so a viewer can still act on them (relative Markdown
      // links open as tabs); unhandled ones simply do nothing.
    };

    document.addEventListener('click', interceptAnchor, true);
    document.addEventListener('auxclick', interceptAnchor, true);
    return () => {
      document.removeEventListener('click', interceptAnchor, true);
      document.removeEventListener('auxclick', interceptAnchor, true);
    };
  }, []);

  async function handleReplaceTabUri(
    oldDocId: number,
    primaryUri: string,
    fallbackUris: string[] = [],
  ) {
    const candidates = [primaryUri, ...fallbackUris];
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
          const opened = await engineClient.docOpen(nextUri);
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


  /**
   * Clears history everywhere it lives: the recent list and the saved
   * workspace session. Open tabs stay open, but that exact session is not
   * re-persisted until it changes. Rolls the UI back on failure.
   */
  async function handleClearRecentFiles() {
    historyGeneration.current++;
    const prevRecent = useAppStore.getState().recentFiles;
    const prevClosed = useAppStore.getState().closedTabUris;
    const state = useAppStore.getState();
    const sessionKeyNow = JSON.stringify([
      state.tabs.map((tb) => tb.uri),
      state.tabs.find((tb) => tb.doc_id === state.activeDocId)?.uri ?? null,
      state.pinnedUris,
    ]);
    setRecentFiles([]);
    clearClosedTabUris();
    clearedSessionKeyRef.current = sessionKeyNow;
    try {
      await engineClient.docClearRecent();
      await engineClient.prefsSet('workspace_session', { open_uris: [], active_uri: null });
    } catch (err) {
      setRecentFiles(prevRecent);
      for (const uri of prevClosed) pushClosedTabUri(uri);
      clearedSessionKeyRef.current = null;
      throw err;
    }
  }

  function retryShellError(error: (typeof shellErrors)[number]) {
    dismissShellError(error.id);
    switch (error.retryKind) {
      case 'pick':
        void handlePickFiles();
        break;
      case 'close':
        if (error.docId !== undefined) void handleCloseTab(error.docId);
        break;
      case 'reload':
        if (error.docId !== undefined) void handleReloadTab(error.docId);
        break;
      case 'wake':
        if (error.docId !== undefined) void wakeTabIfHibernated(error.docId);
        break;
      default:
        if (error.uri) void handleOpenUri(error.uri);
    }
  }

  type TopMenuId = 'file' | 'view' | 'help';
  const openTopMenuName: TopMenuId | null = fileMenuOpen
    ? 'file'
    : viewMenuOpen
      ? 'view'
      : helpMenuOpen
        ? 'help'
        : null;
  const openTopMenuNameRef = useRef<TopMenuId | null>(null);
  openTopMenuNameRef.current = openTopMenuName;

  const setTopMenu = useCallback((next: TopMenuId | null) => {
    setFileMenuOpen(next === 'file');
    setViewMenuOpen(next === 'view');
    setHelpMenuOpen(next === 'help');
    setRecentSubmenuOpen(false);
    if (next !== null) setTabMenuOpen(false);
  }, []);

  const topMenuOrder: readonly TopMenuId[] = ['file', 'view', 'help'];

  const stepOpenTopMenu = useCallback(
    (current: TopMenuId, dir: -1 | 1) => {
      const idx = topMenuOrder.indexOf(current);
      const next = topMenuOrder[(idx + dir + topMenuOrder.length) % topMenuOrder.length];
      setTopMenu(next);
    },
    [setTopMenu],
  );

  // Focus first item when any top menu opens; return focus to its trigger when all close.
  useEffect(() => {
    if (!openTopMenuName) return;
    const menuEl =
      openTopMenuName === 'file'
        ? fileMenuRef.current
        : openTopMenuName === 'view'
          ? viewMenuRef.current
          : helpMenuRef.current;
    const triggerIdx = topMenuOrder.indexOf(openTopMenuName);
    if (menuEl && !menuEl.contains(document.activeElement)) {
      focusFirstMenuItem(menuEl);
    }
    return () => {
      if (openTopMenuNameRef.current !== null) return;
      if (modalBlockingRef.current) return;
      const trigger = menubarButtonsRef.current[triggerIdx];
      if (!trigger || !document.contains(trigger)) return;
      const active = document.activeElement as HTMLElement | null;
      if (!active || active === document.body || menuEl?.contains(active)) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [openTopMenuName]);

  useMenuFocus(recentSubmenuOpen, recentSubmenuRef, recentTriggerRef);

  // Menubar keyboard support: Left/Right move between top menus (switching menus
  // if one is already open), Down opens the focused menu onto its first item.
  function handleMenubarKeyDown(e: ReactKeyboardEvent, index: number) {
    const buttons = menubarButtonsRef.current.filter(Boolean) as HTMLButtonElement[];
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const rtl = document.documentElement.dir === 'rtl';
      const step = (e.key === 'ArrowRight') !== rtl ? 1 : -1;
      const nextIdx = (index + step + buttons.length) % buttons.length;
      if (openTopMenuName !== null) {
        setTopMenu(topMenuOrder[nextIdx]);
      } else {
        buttons[nextIdx]?.focus();
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setTopMenu(topMenuOrder[index]);
    } else if (e.key === 'Escape' && openTopMenuName === null) {
      const prev = menubarReturnFocusRef.current;
      menubarReturnFocusRef.current = null;
      if (prev && document.contains(prev)) {
        prev.focus({ preventScroll: true });
      } else {
        buttons[index]?.blur();
      }
    }
  }

  const showHomeAd = shouldShowAdSlot({
    tier: entitlement.tier,
    viewport: activeTab ? 'reading_viewport' : 'home_empty',
    elapsedSinceFirstFrameMs: adDelayElapsed ? adConfig.delay_ms : 0,
    consentGranted: adPrivacyConsent,
    config: adConfig,
  });

  return (
    <ShellSlotsProvider statusSlot={statusSlotEl}>
      <div
        onContextMenu={handleAppContextMenu}
        className="relative flex h-full flex-col overflow-hidden bg-[var(--ov-bg)] text-[var(--ov-fg)]"
      >
        {/* Merged Single-Row Title Bar: Brand + Menubar + Active Path/Drag + Quick Toolbar + Window Controls (36px; hidden in Zen Mode) */}
        <header
          data-testid="app-titlebar"
          className={`relative z-30 flex h-9 shrink-0 items-center gap-1.5 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-2 ${
            zenMode ? 'hidden' : ''
          }`}
        >
          <div data-testid="common-menu-group" className="flex shrink-0 items-center gap-1">
            <span className="inline-flex shrink-0 items-center gap-1.5 pe-0.5 text-xs font-semibold tracking-tight text-[var(--ov-fg)]">
              <IconBrand size={16} className="shrink-0" />
              {!activeTab && <span>{t('app.name')}</span>}
            </span>

            {/* Top-Level Application Menubar (File / View / Help) */}
            <div
              data-testid="app-menubar"
              role="menubar"
              aria-label={t('menu.common_group')}
              className="flex shrink-0 items-center gap-0.5"
            >
              {/* File Menu */}
              <div ref={fileMenuWrapRef} className="relative">
                <button
                  ref={(el) => {
                    menubarButtonsRef.current[0] = el;
                  }}
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={fileMenuOpen}
                  onKeyDown={(e) => handleMenubarKeyDown(e, 0)}
                  onPointerEnter={() => {
                    if (openTopMenuName !== null && openTopMenuName !== 'file') {
                      setTopMenu('file');
                    }
                  }}
                  onClick={() => setTopMenu(fileMenuOpen ? null : 'file')}
                  className={`ov-btn-ghost ${fileMenuOpen ? 'ov-btn-ghost-active' : ''}`}
                >
                  <span>{t('menu.file')}</span>
                </button>

                {fileMenuOpen && (
                  <div
                    ref={fileMenuRef}
                    role="menu"
                    aria-label={t('menu.file')}
                    onKeyDown={(e) => {
                      if (recentSubmenuOpen) return;
                      handleMenuKeyDown(e.currentTarget, e, (dir) => stepOpenTopMenu('file', dir));
                    }}
                    data-testid="file-menu-popover"
                    className="ov-popover absolute start-0 top-full z-40 mt-1 flex w-64 flex-col rounded-lg p-1 text-xs"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setTopMenu(null);
                        void handlePickFiles();
                      }}
                      className="ov-menu-item justify-between"
                    >
                      <span>{t('toolbar.open_file')}</span>
                      <kbd className="ov-kbd">Ctrl+O</kbd>
                    </button>

                    {recordRecentFiles && (
                      <div
                        className="relative"
                        onPointerEnter={() => setRecentSubmenuOpen(true)}
                        onPointerLeave={() => setRecentSubmenuOpen(false)}
                      >
                        <button
                          ref={recentTriggerRef}
                          type="button"
                          role="menuitem"
                          aria-haspopup="menu"
                          aria-expanded={recentSubmenuOpen}
                          data-testid="file-menu-recent-btn"
                          onClick={() => setRecentSubmenuOpen((o) => !o)}
                          onKeyDown={(e) => {
                            const rtl = document.documentElement.dir === 'rtl';
                            const openKey = rtl ? 'ArrowLeft' : 'ArrowRight';
                            if (e.key === openKey) {
                              e.preventDefault();
                              e.stopPropagation();
                              setRecentSubmenuOpen(true);
                            }
                          }}
                          className={`ov-menu-item justify-between gap-2 ${
                            recentSubmenuOpen ? 'ov-menu-item-active' : ''
                          }`}
                        >
                          <span className="min-w-0 truncate">{t('menu.recent_files')}</span>
                          <IconChevronRight size={12} className="shrink-0 opacity-70" />
                        </button>

                        {recentSubmenuOpen && (
                          <div
                            ref={recentSubmenuRef}
                            role="menu"
                            aria-label={t('menu.recent_files')}
                            data-testid="file-menu-recent-submenu"
                            onKeyDown={(e) => {
                              const rtl = document.documentElement.dir === 'rtl';
                              const closeKey = rtl ? 'ArrowRight' : 'ArrowLeft';
                              if (e.key === closeKey) {
                                e.preventDefault();
                                e.stopPropagation();
                                setRecentSubmenuOpen(false);
                                recentTriggerRef.current?.focus({ preventScroll: true });
                                return;
                              }
                              e.stopPropagation();
                              handleMenuKeyDown(e.currentTarget, e);
                            }}
                            className="ov-popover absolute start-full top-0 z-50 ms-1 flex max-h-80 w-64 flex-col overflow-y-auto rounded-lg p-1 text-xs"
                          >
                            {recentFiles.length === 0 ? (
                              <button
                                type="button"
                                role="menuitem"
                                disabled
                                data-testid="file-menu-recent-empty"
                                className="ov-menu-item"
                              >
                                {t('menu.recent_empty')}
                              </button>
                            ) : (
                              <>
                                {recentFiles.slice(0, 10).map((item) => {
                                  const loc = formatResourceUriLocation(
                                    item.local_uri,
                                    item.display_name,
                                  );
                                  return (
                                    <button
                                      key={item.file_id}
                                      type="button"
                                      role="menuitem"
                                      title={loc.fullPath}
                                      onClick={() => {
                                        setTopMenu(null);
                                        void handleOpenUri(item.local_uri);
                                      }}
                                      className="ov-menu-item flex-col items-start gap-0.5"
                                    >
                                      <span className="w-full truncate font-medium">
                                        {loc.fileName}
                                      </span>
                                      {loc.directory && (
                                        <span className="w-full truncate font-mono text-[10px] text-[var(--ov-muted)]">
                                          {loc.directory}
                                        </span>
                                      )}
                                    </button>
                                  );
                                })}
                                <div className="ov-menu-separator" />
                                <button
                                  type="button"
                                  role="menuitem"
                                  data-testid="file-menu-clear-recent-btn"
                                  onClick={() => {
                                    setTopMenu(null);
                                    void handleClearRecentFiles().catch((err) =>
                                      setLastError(normalizeAppError(err)),
                                    );
                                  }}
                                  className="ov-menu-item ov-menu-item-danger"
                                >
                                  {t('menu.clear_recent')}
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {closedTabUris.length > 0 && (
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="file-menu-reopen-closed-btn"
                        onClick={() => void handleReopenClosedTab()}
                        className="ov-menu-item justify-between gap-3"
                      >
                        <span className="min-w-0 truncate">{t('app_shell.reopen_closed_tab')}</span>
                        <kbd className="ov-kbd shrink-0">Ctrl+Shift+T</kbd>
                      </button>
                    )}

                    {tabs.length > 0 && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setTopMenu(null);
                          selectTab(null);
                        }}
                        className="ov-menu-item"
                      >
                        {t('app_shell.home_tooltip')}
                      </button>
                    )}

                    {activeTab && activeLocation && (
                      <>
                        <div className="ov-menu-separator" />
                        {(() => {
                          const avail = computeTabCloseAvailability(
                            tabs,
                            activeTab.doc_id,
                            pinnedUris,
                          );
                          return (
                            <FileContextMenuActions
                              onReload={() => {
                                setTopMenu(null);
                                void handleReloadTab(activeTab.doc_id);
                              }}
                              onRevealInFolder={() => {
                                setTopMenu(null);
                                void handleRevealInFolder(activeTab.uri);
                              }}
                              onOpenWithDefaultApp={() => {
                                setTopMenu(null);
                                void handleOpenWithDefaultApp(activeTab.uri);
                              }}
                              onCopyPath={() => void handleCopyFilePath(activeLocation.fullPath)}
                              pathCopied={pathCopied}
                              showCloseShortcut
                              isPinned={avail.isPinned}
                              onTogglePin={() => {
                                setTopMenu(null);
                                togglePinTab(activeTab.uri);
                              }}
                              onCloseTab={() => {
                                setTopMenu(null);
                                void handleCloseTab(activeTab.doc_id);
                              }}
                              onCloseTabsToRight={
                                avail.hasClosableRight
                                  ? () => {
                                      setTopMenu(null);
                                      void handleCloseTabsToRight(activeTab.doc_id);
                                    }
                                  : undefined
                              }
                              onCloseOtherTabs={
                                avail.hasClosableOther
                                  ? () => {
                                      setTopMenu(null);
                                      void handleCloseOtherTabs(activeTab.doc_id);
                                    }
                                  : undefined
                              }
                              onCloseAllTabs={
                                avail.hasClosableAny
                                  ? () => {
                                      setTopMenu(null);
                                      void handleCloseAllTabs();
                                    }
                                  : undefined
                              }
                              testIds={{
                                reload: 'file-menu-reload-btn',
                                openDefault: 'file-menu-open-default-btn',
                                togglePin: 'file-menu-pin-tab-btn',
                                closeTabsToRight: 'file-menu-close-right-btn',
                              }}
                            />
                          );
                        })()}
                      </>
                    )}

                    <div className="ov-menu-separator" />
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="file-menu-settings-btn"
                      onClick={() => {
                        setTopMenu(null);
                        setEntitlementOpen(true);
                      }}
                      className="ov-menu-item justify-between gap-3"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <IconSettings size={13} className="shrink-0 text-[var(--ov-muted)]" />
                        <span className="truncate">{t('menu.settings')}</span>
                      </span>
                      <kbd className="ov-kbd shrink-0">Ctrl+,</kbd>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="file-menu-quit-btn"
                      onClick={() => {
                        setTopMenu(null);
                        void handleAppQuit();
                      }}
                      className="ov-menu-item ov-menu-item-danger"
                    >
                      {t('menu.quit')}
                    </button>
                  </div>
                )}
              </div>

              {/* View Menu (Zen Mode, Always on Top, Quick Theme Switch) */}
              <div ref={viewMenuWrapRef} className="relative">
                <button
                  ref={(el) => {
                    menubarButtonsRef.current[1] = el;
                  }}
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={viewMenuOpen}
                  onKeyDown={(e) => handleMenubarKeyDown(e, 1)}
                  onPointerEnter={() => {
                    if (openTopMenuName !== null && openTopMenuName !== 'view') {
                      setTopMenu('view');
                    }
                  }}
                  onClick={() => setTopMenu(viewMenuOpen ? null : 'view')}
                  className={`ov-btn-ghost ${viewMenuOpen ? 'ov-btn-ghost-active' : ''}`}
                >
                  <span>{t('menu.view')}</span>
                </button>

                {viewMenuOpen && (
                  <div
                    ref={viewMenuRef}
                    role="menu"
                    aria-label={t('menu.view')}
                    onKeyDown={(e) =>
                      handleMenuKeyDown(e.currentTarget, e, (dir) => stepOpenTopMenu('view', dir))
                    }
                    data-testid="view-menu-popover"
                    className="ov-popover absolute start-0 top-full z-40 mt-1 flex w-56 flex-col gap-0.5 rounded-lg p-1 text-xs"
                  >
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={zenMode}
                      disabled={!activeTab}
                      data-testid="view-menu-zen-btn"
                      onClick={() => {
                        setTopMenu(null);
                        setZenMode(!zenMode);
                      }}
                      className={`ov-menu-item justify-between gap-3 ${zenMode ? 'ov-menu-item-active' : ''}`}
                    >
                      <span className="min-w-0 truncate">{t('app_shell.zen_mode')}</span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        {zenMode && <span aria-hidden="true">✓</span>}
                        <kbd className="ov-kbd">F11</kbd>
                      </span>
                    </button>
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={alwaysOnTop}
                      data-testid="view-menu-always-on-top-btn"
                      onClick={() => {
                        setTopMenu(null);
                        void handleToggleAlwaysOnTop();
                      }}
                      className={`ov-menu-item justify-between gap-3 ${alwaysOnTop ? 'ov-menu-item-active' : ''}`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <IconPin size={13} className="shrink-0 text-[var(--ov-muted)]" />
                        <span className="truncate">{t('app_shell.always_on_top')}</span>
                      </span>
                      {alwaysOnTop && (
                        <span aria-hidden="true" className="shrink-0 text-[11px] font-semibold">
                          ✓
                        </span>
                      )}
                    </button>

                    <div className="ov-menu-separator" />
                    <div className="ov-menu-section">{t('app_shell.settings_theme')}</div>

                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={themePreference === 'system'}
                      data-testid="view-menu-theme-system"
                      onClick={() => handleThemeChange('system')}
                      className={`ov-menu-item justify-between ${
                        themePreference === 'system' ? 'ov-menu-item-active' : ''
                      }`}
                    >
                      <span>{t('themes.system')}</span>
                      {themePreference === 'system' && <span aria-hidden="true">✓</span>}
                    </button>
                    {THEME_SWATCHES.map((sw) => {
                      const active = themePreference === sw.id;
                      return (
                        <button
                          key={sw.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          data-testid={`view-menu-theme-${sw.id}`}
                          onClick={() => handleThemeChange(sw.id)}
                          className={`ov-menu-item justify-between ${active ? 'ov-menu-item-active' : ''}`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              style={{ backgroundColor: sw.bg, color: sw.fg }}
                              aria-hidden="true"
                              className="inline-flex h-3.5 w-4 shrink-0 items-center justify-center rounded border border-[var(--ov-border)] text-[9px] font-semibold"
                            >
                              A
                            </span>
                            <span className="truncate">{t(`themes.${sw.id}`)}</span>
                          </span>
                          {active && <span aria-hidden="true">✓</span>}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Help Menu (Shortcuts, Command Palette, About) */}
              <div ref={helpMenuWrapRef} className="relative">
                <button
                  ref={(el) => {
                    menubarButtonsRef.current[2] = el;
                  }}
                  type="button"
                  role="menuitem"
                  data-testid="help-menu-btn"
                  aria-haspopup="menu"
                  aria-expanded={helpMenuOpen}
                  onKeyDown={(e) => handleMenubarKeyDown(e, 2)}
                  onPointerEnter={() => {
                    if (openTopMenuName !== null && openTopMenuName !== 'help') {
                      setTopMenu('help');
                    }
                  }}
                  onClick={() => setTopMenu(helpMenuOpen ? null : 'help')}
                  className={`ov-btn-ghost ${helpMenuOpen ? 'ov-btn-ghost-active' : ''}`}
                >
                  <span>{t('menu.help')}</span>
                </button>

                {helpMenuOpen && (
                  <div
                    ref={helpMenuRef}
                    role="menu"
                    aria-label={t('menu.help')}
                    onKeyDown={(e) =>
                      handleMenuKeyDown(e.currentTarget, e, (dir) => stepOpenTopMenu('help', dir))
                    }
                    data-testid="help-menu-popover"
                    className="ov-popover absolute start-0 top-full z-40 mt-1 flex w-56 flex-col gap-0.5 rounded-lg p-1 text-xs"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="help-menu-shortcuts-btn"
                      onClick={() => {
                        setTopMenu(null);
                        setShortcutsOpen(true);
                      }}
                      className="ov-menu-item justify-between gap-3"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <IconKeyboard size={13} className="shrink-0 text-[var(--ov-muted)]" />
                        <span className="truncate">{t('shortcuts.title')}</span>
                      </span>
                      <kbd className="ov-kbd shrink-0">Ctrl+/</kbd>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="help-menu-palette-btn"
                      onClick={() => {
                        setTopMenu(null);
                        setPaletteOpen(true);
                      }}
                      className="ov-menu-item justify-between gap-3"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <IconCommand size={13} className="shrink-0 text-[var(--ov-muted)]" />
                        <span className="truncate">{t('palette.button_label')}</span>
                      </span>
                      <kbd className="ov-kbd shrink-0">Ctrl+K</kbd>
                    </button>
                    <div className="ov-menu-separator" />
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="help-menu-about-btn"
                      onClick={() => {
                        setTopMenu(null);
                        setAboutOpen(true);
                      }}
                      className="ov-menu-item"
                    >
                      <IconInfo size={13} className="shrink-0 text-[var(--ov-muted)]" />
                      <span className="truncate">{t('menu.about')}</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Center: Active File Path (shrinks gracefully) + Window Drag Region */}
          <div className="flex h-full min-w-0 flex-1 items-center gap-1.5">
            {activeTab && activeLocation && (
              <div
                onContextMenu={(e) => openFileContextMenu(e, activeTab.uri, activeTab.doc_id)}
                className="flex min-w-0 items-center gap-1.5 overflow-hidden text-xs"
              >
                <span className="shrink-0 text-[var(--ov-muted)]/60" aria-hidden="true">
                  /
                </span>
                <FileTypeBadgeIcon
                  ext={activeTab.metadata.mime_or_ext}
                  viewerKind={activeTab.viewer_kind}
                  size={13}
                />
                <span
                  data-testid="titlebar-filename"
                  title={activeLocation.fileName}
                  className="min-w-0 truncate font-medium text-[var(--ov-fg)]"
                >
                  {activeLocation.fileName}
                </span>
                {/* Directory collapses first (large integer shrink factor); filename only truncates after. */}
                {recordRecentFiles && activeLocation.directory && (
                  <span
                    data-testid="titlebar-filepath"
                    title={activeLocation.fullPath}
                    className="min-w-0 shrink-[999] truncate text-[11px] text-[var(--ov-muted)]"
                  >
                    {activeLocation.directory}
                  </span>
                )}
              </div>
            )}

            {/* Window Drag Area (Double-click to Maximize/Restore) */}
            <div
              data-tauri-drag-region
              onDoubleClick={() => void engineClient.windowToggleMaximize()}
              className="h-full min-w-6 flex-1"
            />
          </div>

          {/* Right: Quick Action Toolbar (separate ARIA role from menubar) + Native Window Controls */}
          <div className="flex shrink-0 items-center gap-0.5">
            <div
              data-testid="shell-quick-toolbar"
              role="toolbar"
              aria-label={t('menu.quick_tools')}
              className="flex shrink-0 items-center gap-0.5"
            >
              {tabs.length > 0 && (
                <button
                  type="button"
                  title={t('app_shell.home_tooltip')}
                  aria-label={t('app_shell.home_tooltip')}
                  onClick={() => selectTab(null)}
                  className={`ov-btn-ghost ${activeTab === null ? 'ov-btn-ghost-active' : ''}`}
                >
                  <IconHome size={13} />
                </button>
              )}

              <button
                type="button"
                title={`${t('toolbar.open_file')} (Ctrl+O)`}
                aria-label={t('toolbar.open_file')}
                onClick={() => void handlePickFiles()}
                className="ov-btn-ghost"
              >
                <IconPlus size={13} />
              </button>

              <button
                type="button"
                data-testid="shell-snapshot-btn"
                title={
                  snapshotShortcut
                    ? t('snapshot.trigger_tooltip', { shortcut: snapshotShortcut })
                    : t('tray.snapshot')
                }
                aria-label={
                  snapshotShortcut
                    ? t('snapshot.trigger_tooltip', { shortcut: snapshotShortcut })
                    : t('tray.snapshot')
                }
                onClick={() => void triggerWindowSnapshot()}
                className="ov-btn-ghost"
              >
                <IconSnapshot size={13} />
              </button>

              <button
                type="button"
                data-testid="shell-command-palette-btn"
                title={t('palette.button_label')}
                aria-label={t('palette.button_label')}
                onClick={() => {
                  setTopMenu(null);
                  setPaletteOpen(true);
                }}
                className="ov-btn-ghost"
              >
                <IconCommand size={13} />
              </button>

              <button
                type="button"
                title={`${t('settings.title')} (Ctrl+,)`}
                aria-label={t('settings.title')}
                onClick={() => {
                  setTopMenu(null);
                  setEntitlementOpen(true);
                }}
                className="ov-btn-ghost"
              >
                <IconSettings size={13} />
              </button>
            </div>

            <div className="ov-divider" />

            {/* Frameless Native Window Controls */}
            <button
              type="button"
              data-testid="titlebar-pin-window-btn"
              title={t(alwaysOnTop ? 'app_shell.always_on_top_disable' : 'app_shell.always_on_top')}
              aria-label={t(alwaysOnTop ? 'app_shell.always_on_top_disable' : 'app_shell.always_on_top')}
              aria-pressed={alwaysOnTop}
              onClick={() => void handleToggleAlwaysOnTop()}
              className={`inline-flex h-7 w-7 items-center justify-center rounded transition-colors ${
                alwaysOnTop
                  ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]'
                  : 'text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]'
              }`}
            >
              <IconPin size={12} />
            </button>
            <button
              type="button"
              title={t('app_shell.window_minimize')}
              aria-label={t('app_shell.window_minimize')}
              onClick={() => void engineClient.windowMinimize()}
              className="inline-flex h-7 w-7 items-center justify-center rounded text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
            >
              <IconWinMin />
            </button>
            <button
              type="button"
              title={t('app_shell.window_maximize')}
              aria-label={t('app_shell.window_maximize')}
              onClick={() => void engineClient.windowToggleMaximize()}
              className="inline-flex h-7 w-7 items-center justify-center rounded text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
            >
              <IconWinMax />
            </button>
            <button
              type="button"
              title={t('app_shell.window_close')}
              aria-label={t('app_shell.window_close')}
              onClick={() => void handleWindowClose()}
              className="inline-flex h-7 w-7 items-center justify-center rounded text-[var(--ov-muted)] transition-colors hover:bg-rose-500/90 hover:text-white"
            >
              <IconWinClose />
            </button>
          </div>
        </header>

        {/* Compact Open-Files Tab Strip with Overflow Scroll & Searchable All-Tabs Switcher */}
        {tabs.length > 0 && !zenMode && (
          <OpenTabsBar
            tabs={tabs}
            activeDocId={activeDocId}
            tabMenuOpen={tabMenuOpen}
            tabMenuWrapRef={tabMenuWrapRef}
            onSelectTab={selectTab}
            onCloseTab={(docId) => void handleCloseTab(docId)}
            onReorderTab={reorderTab}
            onCloseOtherTabs={() => void handleCloseOtherTabs()}
            onCloseAllTabs={() => void handleCloseAllTabs()}
            onToggleTabMenu={() => {
              setTopMenu(null);
              setTabMenuOpen((o) => !o);
            }}
            onCloseTabMenu={() => setTabMenuOpen(false)}
            onOpenContextMenu={openFileContextMenu}
            showFilePaths={recordRecentFiles}
            wakeErrorDocIds={Object.keys(wakeErrors).map(Number)}
            pinnedUris={pinnedUris}
          />
        )}

      <ShellErrorBanner
        errors={shellErrors}
        onDismiss={dismissShellError}
        onRetry={retryShellError}
        onReveal={(uri) => void handleRevealInFolder(uri)}
        onOpenWithDefaultApp={(uri) => void handleOpenWithDefaultApp(uri)}
      />

      {/* Main Content Workspace */}
      <main ref={mainWorkspaceRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {trayHibernated ? (
          <div data-testid="tray-hibernated-placeholder" className="flex-1" />
        ) : activeTab &&
          hibernatedDocIds.includes(activeTab.doc_id) &&
          wakeErrors[activeTab.doc_id] &&
          !wakingDocIds.includes(activeTab.doc_id) ? (
          <WakeErrorPlaceholder
            fileName={activeTab.metadata.title}
            error={wakeErrors[activeTab.doc_id]}
            onRetry={() => void wakeTabIfHibernated(activeTab.doc_id)}
            onReveal={() => void handleRevealInFolder(activeTab.uri)}
            onOpenWithDefaultApp={() => void handleOpenWithDefaultApp(activeTab.uri)}
            onRemove={() => void handleCloseTab(activeTab.doc_id)}
          />
        ) : activeTab && hibernatedDocIds.includes(activeTab.doc_id) ? (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
            {t('app.loading')}
          </div>
        ) : activeTab ? (
          <Suspense
            fallback={
              <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
                {t('app.loading')}
              </div>
            }
          >
            {(() => {
              const ActiveViewer = getViewerComponent(activeTab.viewer_kind);
              if (!ActiveViewer) {
                return (
                  <div className="flex min-w-0 flex-1 items-center justify-center p-6">
                    <div
                      data-testid="viewer-unavailable-card"
                      className="min-w-0 max-w-full rounded-xl border border-[var(--ov-border)] bg-[var(--ov-surface)] p-6 text-center text-sm text-[var(--ov-muted)] wrap-anywhere"
                    >
                      {activeTab.metadata.title}
                    </div>
                  </div>
                );
              }
              return (
                <ActiveViewerHost
                  key={activeTab.doc_id}
                  viewer={ActiveViewer}
                  tab={activeTab}
                  onOpenUri={viewerCallbacks.onOpenUri}
                  onRevealUri={viewerCallbacks.onRevealUri}
                  onReplaceTabUri={viewerCallbacks.onReplaceTabUri}
                  onReloadTab={viewerCallbacks.onReloadTab}
                  onCloseTab={viewerCallbacks.onCloseTab}
                  onOpenWithDefaultApp={viewerCallbacks.onOpenWithDefaultApp}
                />
              );
            })()}
          </Suspense>
        ) : (
          <div className="flex flex-1 flex-col overflow-auto px-6 py-10">
            <section className="mx-auto my-auto flex w-full max-w-lg flex-col gap-9">
              {/* Ultra-Calm Monochrome Launchpad Header */}
              <div className="flex flex-col gap-4">
                <div className="flex items-center gap-2.5">
                  <IconBrand size={26} className="shrink-0" />
                  <h1 className="text-2xl font-light tracking-tight text-[var(--ov-fg)]">
                    {t('app.name')}
                  </h1>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handlePickFiles()}
                    className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-md bg-[var(--ov-surface)] px-3 text-xs font-medium text-[var(--ov-fg)] transition-colors hover:bg-[var(--ov-surface-hover)]"
                  >
                    <IconPlus size={13} />
                    <span>{t('app_shell.open_multi_cta')}</span>
                    <kbd className="ov-kbd">Ctrl+O</kbd>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPaletteOpen(true)}
                    className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-md px-2.5 text-xs text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]"
                  >
                    <IconCommand size={13} />
                    <kbd className="ov-kbd">Ctrl+K</kbd>
                  </button>
                </div>
              </div>

              {/* Completely Borderless & Cardless Recent Files List */}
              {recordRecentFiles && recentFiles.length > 0 && (
                <div>
                  <div className="mb-2 flex items-center justify-between gap-2 px-2">
                    <h2 className="min-w-0 truncate text-[11px] font-medium text-[var(--ov-muted)]">
                      {t('home.recent_heading')}
                    </h2>
                    <button
                      type="button"
                      data-testid="recent-clear-btn"
                      onClick={() => {
                        void handleClearRecentFiles().catch((err) =>
                          setLastError(normalizeAppError(err)),
                        );
                      }}
                      className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-[11px] text-[var(--ov-muted)] hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]"
                    >
                      {t('home.recent_clear_all')}
                    </button>
                  </div>

                  <ul className="flex flex-col gap-0.5">
                    {recentFiles.map((item) => {
                      const ext = item.mime_or_ext || extFromName(item.display_name);
                      const humanSize = formatHumanFileSize(item.file_size, locale);
                      return (
                        <li
                          key={item.file_id}
                          className="group flex items-center rounded-md transition-colors hover:bg-[var(--ov-surface)]"
                        >
                          <button
                            type="button"
                            onClick={() => void handleOpenUri(item.local_uri)}
                            onContextMenu={(e) => openFileContextMenu(e, item.local_uri, null)}
                            className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2.5 px-2 py-1.5 text-start"
                          >
                            <span className="flex min-w-0 items-center gap-2.5">
                              <FileTypeBadgeIcon ext={ext} size={15} />
                              <span className="truncate text-[13px] text-[var(--ov-fg)]">
                                {item.display_name}
                              </span>
                            </span>
                            {humanSize && (
                              <span className="ov-num shrink-0 text-[11px] text-[var(--ov-muted)]">
                                {humanSize}
                              </span>
                            )}
                          </button>
                          <button
                            type="button"
                            title={t('app_shell.reveal_in_folder')}
                            aria-label={t('app_shell.reveal_in_folder')}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleRevealInFolder(item.local_uri);
                            }}
                            className="shrink-0 cursor-pointer rounded p-1 text-[var(--ov-muted)] opacity-0 transition-opacity hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100"
                          >
                            <IconFolderOpen size={12} />
                          </button>
                          <button
                            type="button"
                            data-testid="recent-remove-btn"
                            title={t('home.recent_remove_item')}
                            aria-label={t('home.recent_remove_item')}
                            onClick={(e) => {
                              e.stopPropagation();
                              void engineClient
                                .docRemoveRecent(item.local_uri)
                                .then(() =>
                                  setRecentFiles(
                                    useAppStore
                                      .getState()
                                      .recentFiles.filter((f) => f.local_uri !== item.local_uri),
                                  ),
                                )
                                .catch((err) => setLastError(normalizeAppError(err)));
                            }}
                            className="me-1.5 shrink-0 cursor-pointer rounded p-1 text-[var(--ov-muted)] opacity-0 transition-opacity hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100"
                          >
                            <IconClose size={12} />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              {showHomeAd && (
                <aside
                  data-testid="home-ad-slot"
                  className="pt-4 text-[11px] text-[var(--ov-muted)]"
                >
                  <span>{t('ad.sponsored_badge')} · </span>
                  <span>{t('ad.placeholder_title')}</span>
                </aside>
              )}
            </section>
          </div>
        )}
      </main>

      {/* Part 3: Persistent Bottom Status Bar */}
      <footer
        data-testid="app-statusbar"
        aria-label={t('status.bar_label')}
        className={`ov-statusbar ${zenMode ? 'hidden' : ''}`}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {activeTab ? (
            <>
              <span className="shrink-0 rounded bg-[var(--ov-accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--ov-fg)]">
                {(activeTab.metadata.mime_or_ext || activeTab.viewer_kind).toUpperCase()}
              </span>
              {activeTab.metadata.size_bytes !== null && (
                <span className="ov-num shrink-0">
                  {formatHumanFileSize(activeTab.metadata.size_bytes, locale)}
                </span>
              )}
              <span data-testid="status-open-ms" className="ov-num hidden shrink-0 sm:inline">
                {t('status.ms_unit', { ms: activeTab.open_ms })}
              </span>
              <div className="ov-divider ov-slot-divider shrink-0" />
              <div
                ref={setStatusSlotEl}
                data-testid="contextual-status-slot"
                className="flex min-w-0 flex-wrap items-center gap-2"
              />
            </>
          ) : (
            <>
              <span>{t('status.ready')}</span>
              <span className="ov-divider" />
              <span>{t('home.recent_count', { count: recentFiles.length })}</span>
              <div
                ref={setStatusSlotEl}
                data-testid="contextual-status-slot"
                className="hidden"
              />
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="hidden md:inline">
            {themePreference === 'system'
              ? `${t('themes.system')} (${t(`themes.${theme}`)})`
              : t(`themes.${theme}`)}
          </span>
          <span className="ov-divider hidden md:inline" />
          <span className="hidden md:inline">{activeLocaleEntry.native_name}</span>
          <span className="ov-divider hidden md:inline" />
          <button
            type="button"
            onClick={() => setEntitlementOpen(true)}
            className="rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--ov-fg)] transition-colors hover:bg-[var(--ov-accent-soft)]"
          >
            {t('status.tier_label', { tier: entitlement.tier })}
          </button>
        </div>
      </footer>

      {/* Subtle Floating Exit Pill in Distraction-Free Zen Mode */}
      {zenMode && (
        <button
          type="button"
          data-testid="zen-exit-btn"
          onClick={() => setZenMode(false)}
          className="fixed end-3 top-3 z-50 rounded-full border border-[var(--ov-border)] bg-[var(--ov-bg)]/90 px-3 py-1 text-[11px] font-medium text-[var(--ov-fg)] opacity-90 shadow-md backdrop-blur-xs transition-opacity hover:opacity-100 focus-visible:opacity-100"
        >
          {t('app_shell.zen_exit')}
        </button>
      )}

      {/* Drag-and-Drop Overlay */}
      {draggingOver && (
        <div
          data-testid="drag-drop-overlay"
          className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-8 backdrop-blur-xs"
        >
          <div className="flex flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-[var(--ov-accent)] bg-[var(--ov-bg)] px-10 py-8 text-center shadow-xl">
            <IconUpload size={28} className="text-[var(--ov-accent)]" />
            <div className="text-base font-semibold text-[var(--ov-fg)]">
              {t('app_shell.drop_overlay_title')}
            </div>
            <div className="text-xs text-[var(--ov-muted)]">
              {t('app_shell.drop_overlay_desc')}
            </div>
          </div>
        </div>
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        tabs={tabs}
        activeDocId={activeDocId}
        recentFiles={recordRecentFiles ? recentFiles : []}
        themeIds={THEME_PREFS}
        onPickFile={() => void handlePickFiles()}
        onSelectTab={selectTab}
        onCloseActiveTab={activeTab && !pinnedUris.includes(activeTab.uri)
          ? () => void handleCloseTab(activeTab.doc_id) : undefined}
        canReopenClosedTab={closedTabUris.length > 0}
        onReopenClosedTab={() => void handleReopenClosedTab()}
        alwaysOnTop={alwaysOnTop}
        onToggleAlwaysOnTop={() => void handleToggleAlwaysOnTop()}
        onOpenShortcuts={() => setShortcutsOpen(true)}
        onOpenWithDefaultApp={
          activeTab ? () => void handleOpenWithDefaultApp(activeTab.uri) : undefined
        }
        onOpenRecent={(uri) => void handleOpenUri(uri)}
        onSetTheme={handleThemeChange}
        onChangeLocale={(loc) => void handleLocaleChange(loc)}
        onOpenEntitlement={() => setEntitlementOpen(true)}
        onCaptureSnapshot={() => void triggerWindowSnapshot()}
        snapshotShortcut={snapshotShortcut}
        fitCapabilities={{
          fitWidth: Boolean(activeFitCtrl?.fitWidth),
          fitPage: Boolean(activeFitCtrl?.fitPage),
          actualSize: Boolean(activeFitCtrl?.actualSize),
        }}
        onViewportFit={handleViewportFitAction}
      />

      {shellToast && (
        <div
          role="status"
          data-testid="shell-toast"
          className="pointer-events-none fixed bottom-8 left-1/2 z-[80] -translate-x-1/2 rounded-full border border-white/15 bg-neutral-900/95 px-4 py-1.5 text-xs font-medium text-neutral-100 shadow-xl"
        >
          {shellToast}
        </div>
      )}

      {zoomToast && !shellToast && (
        <div
          role="status"
          data-testid="shell-zoom-toast"
          className="pointer-events-none fixed bottom-8 left-1/2 z-[80] -translate-x-1/2 rounded-full border border-white/15 bg-neutral-900/90 px-3 py-1 font-mono text-xs font-medium text-neutral-100 shadow-lg"
        >
          {zoomToast}
        </div>
      )}

      <SettingsModal
        open={entitlementOpen}
        onClose={() => setEntitlementOpen(false)}
        entitlement={entitlement}
        adPrivacyConsent={adPrivacyConsent}
        onToggleAdPrivacy={async (granted) => {
          const prevConsent = adPrivacyConsent;
          const prevConfig = useAppStore.getState().adConfig;
          setAdPrivacyConsent(granted);
          try {
            await engineClient.prefsSet('ad_privacy_consent', granted);
            setAdConfig(await engineClient.adSlotConfig());
          } catch (err) {
            setAdPrivacyConsent(prevConsent);
            setAdConfig(prevConfig);
            throw err;
          }
        }}
        onApplyToken={async (tokenJson) => {
          const next = await engineClient.entitlementApplyToken(tokenJson);
          setEntitlement(next);
        }}
        onClearToken={async () => {
          const next = await engineClient.entitlementClearToken();
          setEntitlement(next);
        }}
        snapshotHotkey={snapshotHotkey}
        onChangeSnapshotHotkey={async (shortcut) => {
          const next = await engineClient.setSnapshotHotkey(shortcut);
          setSnapshotHotkey(next);
        }}
        closeToTray={closeToTray}
        onToggleCloseToTray={async (enabled) => {
          const prev = closeToTray;
          setCloseToTray(enabled);
          closeToTrayRef.current = enabled;
          try {
            await engineClient.prefsSet('close_to_tray', enabled);
          } catch (err) {
            setCloseToTray(prev);
            closeToTrayRef.current = prev;
            throw err;
          }
        }}
        recordRecentFiles={recordRecentFiles}
        onToggleRecordRecentFiles={async (enabled) => {
          const prev = recordRecentFiles;
          const prevRecent = useAppStore.getState().recentFiles;
          setRecordRecentFiles(enabled);
          recordRecentRef.current = enabled;
          if (!enabled) {
            historyGeneration.current++;
            setRecentFiles([]);
            clearClosedTabUris();
          }
          try {
            await engineClient.prefsSet('record_recent_files', enabled);
            if (!enabled) await engineClient.docClearRecent();
            if (enabled) await refreshRecentFiles();
          } catch (err) {
            setRecordRecentFiles(prev);
            recordRecentRef.current = prev;
            setRecentFiles(prevRecent);
            throw err;
          }
        }}
        restoreSession={restoreSession}
        onToggleRestoreSession={async (enabled) => {
          const prev = restoreSession;
          setRestoreSession(enabled);
          restoreSessionRef.current = enabled;
          try {
            await engineClient.prefsSet('restore_session', enabled);
            if (!enabled) {
              await engineClient.prefsSet('workspace_session', {
                open_uris: [],
                active_uri: null,
              });
            } else {
              clearedSessionKeyRef.current = null;
              await persistWorkspaceSession();
            }
          } catch (err) {
            setRestoreSession(prev);
            restoreSessionRef.current = prev;
            throw err;
          }
        }}
        onClearRecentFiles={handleClearRecentFiles}
        defaultFitMode={defaultFitMode}
        tocSide={tocSide}
        onChangeTocSide={async (side) => {
          const prev = useAppStore.getState().tocSide;
          setTocSide(side);
          try {
            await engineClient.prefsSet('reader_toc_side', side);
          } catch (err) {
            setTocSide(prev);
            throw err;
          }
        }}
        onChangeDefaultFitMode={handleDefaultFitChange}
        themePreference={themePreference}
        onChangeTheme={handleThemeChange}
        locale={locale}
        onChangeLocale={handleLocaleChange}
      />

      <AboutModal
        open={aboutOpen}
        onClose={() => setAboutOpen(false)}
        tier={entitlement.tier}
      />

      <ShortcutCheatsheetModal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
        activeViewerKind={activeTab?.viewer_kind ?? null}
        format={activeTab?.metadata.mime_or_ext.toLowerCase()}
        controller={shortcutsOpen ? getViewportFitController(activeDocId) : null}
        snapshotShortcut={snapshotShortcut}
      />

      {fileContextMenu && (
        <div
          ref={contextMenuRef}
          role="menu"
          aria-label={t('menu.context_menu')}
          onKeyDown={(e) => handleMenuKeyDown(contextMenuRef.current, e)}
          data-testid="file-context-menu"
          style={{
            insetInlineStart: `${fileContextMenu.x}px`,
            top: `${fileContextMenu.y}px`,
          }}
          className="ov-popover fixed z-50 flex max-h-[calc(100%-1rem)] min-w-52 flex-col overflow-y-auto rounded-lg p-1 text-xs"
        >
          {fileContextMenu.viewerItems.length > 0 && (
            <>
              {fileContextMenu.viewerItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  data-testid={`ctx-viewer-${item.id}`}
                  onClick={() => {
                    setFileContextMenu(null);
                    item.run();
                  }}
                  className="ov-menu-item min-w-0 wrap-anywhere"
                >
                  {item.label}
                </button>
              ))}
              <div className="ov-menu-separator" />
            </>
          )}
          {(() => {
            const targetDocId = fileContextMenu.docId;
            const avail = computeTabCloseAvailability(tabs, targetDocId, pinnedUris);
            return (
              <FileContextMenuActions
                onReload={
                  targetDocId !== null
                    ? () => {
                        void handleReloadTab(targetDocId);
                      }
                    : undefined
                }
                onRevealInFolder={() => void handleRevealInFolder(fileContextMenu.uri)}
                onOpenWithDefaultApp={() => void handleOpenWithDefaultApp(fileContextMenu.uri)}
                onCopyPath={() => {
                  const targetTab = tabs.find((tb) => tb.doc_id === targetDocId);
                  const fullPath = formatResourceUriLocation(
                    fileContextMenu.uri,
                    targetTab?.metadata.title,
                  ).fullPath;
                  void handleCopyFilePath(fullPath);
                }}
                isPinned={avail.isPinned}
                onTogglePin={
                  targetDocId !== null
                    ? () => {
                        setFileContextMenu(null);
                        togglePinTab(fileContextMenu.uri);
                      }
                    : undefined
                }
                onCloseTab={
                  targetDocId !== null
                    ? () => {
                        setFileContextMenu(null);
                        void handleCloseTab(targetDocId);
                      }
                    : undefined
                }
                onCloseTabsToRight={
                  avail.hasClosableRight && targetDocId !== null
                    ? () => void handleCloseTabsToRight(targetDocId)
                    : undefined
                }
                onCloseOtherTabs={
                  avail.hasClosableOther && targetDocId !== null
                    ? () => void handleCloseOtherTabs(targetDocId)
                    : undefined
                }
                onCloseAllTabs={avail.hasClosableAny ? () => void handleCloseAllTabs() : undefined}
                testIds={{
                  reload: 'ctx-reload-file-btn',
                  openDefault: 'ctx-open-default-app-btn',
                  copyPath: 'ctx-copy-path-btn',
                  togglePin: 'ctx-toggle-pin-tab-btn',
                  closeTabsToRight: 'ctx-close-right-tabs-btn',
                }}
              />
            );
          })()}
        </div>
      )}
      </div>
    </ShellSlotsProvider>
  );
}
