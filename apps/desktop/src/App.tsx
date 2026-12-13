import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { CommandPalette } from './components/CommandPalette';
import { EntitlementModal } from './components/EntitlementModal';
import { FileContextMenuActions } from './components/FileContextMenuActions';
import {
  FileTypeBadgeIcon,
  IconBrand,
  IconClose,
  IconCommand,
  IconFolderOpen,
  IconHome,
  IconMinus,
  IconPlus,
  IconSearch,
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
import { systemClient } from './services/systemClient';
import { isTauriRuntime } from './services/transport';
import {
  allocateDormantDocId,
  createDormantTabPlaceholder,
  useAppStore,
  type DefaultViewportFitMode,
  type ThemeId,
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
import { appErrorI18nKey } from './utils/appError';
import { normalizeAppError } from './utils/appError';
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
import {
  getViewportFitController,
  invokeViewportFitAction,
  subscribeViewportFitRegistry,
  subscribeZoomFeedback,
  type ViewportFitAction,
} from './utils/viewportFitRegistry';
import { getViewerComponent } from './viewers/registry';
import { ActiveViewerHost } from './viewers/ActiveViewerHost';

const THEME_SWATCHES: { id: ThemeId; bg: string; fg: string }[] = [
  { id: 'light', bg: '#ffffff', fg: '#111827' },
  { id: 'paper', bg: '#faf7f0', fg: '#1f1c17' },
  { id: 'sepia', bg: '#f3e8d2', fg: '#2b2115' },
  { id: 'dark', bg: '#111215', fg: '#f1f3f7' },
];

const THEME_IDS: ThemeId[] = ['light', 'paper', 'sepia', 'dark'];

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
  const locale = useAppStore((s) => s.locale);
  const defaultFitMode = useAppStore((s) => s.defaultFitMode);
  const tocSide = useAppStore((s) => s.tocSide);
  const entitlement = useAppStore((s) => s.entitlement);
  const adConfig = useAppStore((s) => s.adConfig);
  const adDelayElapsed = useAppStore((s) => s.adDelayElapsed);
  const lastError = useAppStore((s) => s.lastError);
  const zenMode = useAppStore((s) => s.zenMode);
  const trayHibernated = useAppStore((s) => s.trayHibernated);
  const hibernatedDocIds = useAppStore((s) => s.hibernatedDocIds);
  const snapshotTriggerSeq = useAppStore((s) => s.snapshotTriggerSeq);
  const {
    setTocSide,
    setLocale,
    setTheme,
    setDefaultFitMode,
    setPdfLosslessRender,
    setZenMode,
    setTrayHibernated,
    markDocHibernated,
    setRecentFiles,
    setEntitlement,
    setAdConfig,
    setAdDelayElapsed,
    setLastError,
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
  const [fileMenuOpen, setFileMenuOpen] = useState<boolean>(false);
  const [viewMenuOpen, setViewMenuOpen] = useState<boolean>(false);
  const [tabMenuOpen, setTabMenuOpen] = useState<boolean>(false);
  const [pathCopied, setPathCopied] = useState<boolean>(false);
  const [menuSlotEl, setMenuSlotEl] = useState<HTMLDivElement | null>(null);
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
  const [closeToTray, setCloseToTray] = useState<boolean>(false);
  const [recordRecentFiles, setRecordRecentFiles] = useState<boolean>(true);
  const [restoreSession, setRestoreSession] = useState<boolean>(true);
  const [trayReady, setTrayReady] = useState<boolean>(false);
  const [fitRegistryVersion, setFitRegistryVersion] = useState<number>(0);
  const [viewMenuTick, setViewMenuTick] = useState<number>(0);
  const [shellToast, setShellToast] = useState<string | null>(null);
  const shellToastTimerRef = useRef<number | null>(null);
  const [zoomToast, setZoomToast] = useState<string | null>(null);
  const zoomToastTimerRef = useRef<number | null>(null);
  const viewMenuOpenRef = useRef<boolean>(false);
  viewMenuOpenRef.current = viewMenuOpen;
  const lastSnapshotTriggerSeqRef = useRef<number>(snapshotTriggerSeq);
  const closeToTrayRef = useRef<boolean>(false);
  closeToTrayRef.current = closeToTray;
  const restoreSessionRef = useRef<boolean>(true);
  restoreSessionRef.current = restoreSession;

  // The in-app listener and the labels follow the configured hotkey; with the system-wide
  // hotkey switched off, the default combination still works inside the window.
  const snapshotShortcut =
    snapshotHotkey?.enabled && snapshotHotkey.shortcut
      ? snapshotHotkey.shortcut
      : DEFAULT_SNAPSHOT_SHORTCUT;
  const snapshotKeysRef = useRef<ParsedShortcut | null>(null);
  snapshotKeysRef.current = useMemo(() => parseShortcut(snapshotShortcut), [snapshotShortcut]);

  const fileMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const viewMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const tabMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const mainWorkspaceRef = useRef<HTMLElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const openUriRef = useRef<(uri: string) => Promise<void>>(async () => {});
  const pickFilesRef = useRef<() => Promise<void>>(async () => {});
  const closeTabRef = useRef<(docId: number) => Promise<void>>(async () => {});
  const reloadTabRef = useRef<(docId: number) => Promise<void>>(async () => {});
  const reloadingDocIdRef = useRef<number | null>(null);
  const handleWindowCloseRef = useRef<() => Promise<void>>(async () => {});
  const handleAppQuitRef = useRef<() => Promise<void>>(async () => {});
  const sessionHydratedRef = useRef<boolean>(false);
  const closingWindowRef = useRef<boolean>(false);
  const wakingDocIdsRef = useRef<Set<number>>(new Set());

  const persistWorkspaceSession = useCallback(async () => {
    if (!restoreSessionRef.current) return;
    const state = useAppStore.getState();
    const open_uris = state.tabs.map((tb) => tb.uri);
    const active_uri = state.tabs.find((tb) => tb.doc_id === state.activeDocId)?.uri ?? null;
    await engineClient.prefsSet('workspace_session', { open_uris, active_uri });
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
    let unlistenEngine: (() => void) | undefined;
    let unlistenExternal: (() => void) | undefined;
    let unlistenDrag: (() => void) | undefined;
    let unlistenClose: (() => void) | undefined;
    let unlistenQuit: (() => void) | undefined;

    const settled = <T,>(promise: Promise<T>, fallback: T): Promise<T> =>
      promise.catch(() => fallback);

    async function bootstrap() {
      try {
        const readLaunchUris = () => {
          const useMulti =
            isTauriRuntime() ||
            engineClient.takeLaunchFileUris !== systemClient.takeLaunchFileUris ||
            engineClient.takeLaunchFileUri === systemClient.takeLaunchFileUri;
          return useMulti
            ? settled(engineClient.takeLaunchFileUris(), [])
            : settled(engineClient.takeLaunchFileUri(), null).then((u) => (u ? [u] : []));
        };
        const [
          recent,
          ent,
          adCfg,
          launchUris,
          savedTheme,
          savedLocale,
          savedConsent,
          savedSession,
          hotkeyStatus,
          savedDefaultFit,
          savedPdfLossless,
          savedTocSide,
          savedCloseToTray,
          savedRecordRecent,
          savedRestoreSession,
        ] = await Promise.all([
          settled(engineClient.docListRecent(12), []),
          settled(engineClient.entitlementStatus(), {
            tier: 'free' as const,
            offline_grace_active: false,
          }),
          settled(engineClient.adSlotConfig(), {
            enabled: false,
            delay_ms: 1500,
            consent_required: true,
            payload_ready: false,
          }),
          readLaunchUris(),
          settled(engineClient.prefsGet('theme'), null),
          settled(engineClient.prefsGet('locale'), null),
          settled(engineClient.prefsGet('ad_privacy_consent'), null),
          settled(engineClient.prefsGet('workspace_session'), null),
          settled(engineClient.getSnapshotHotkeyStatus(), null),
          settled(engineClient.prefsGet('default_fit_mode'), null),
          settled(engineClient.prefsGet('pdf.lossless_render'), null),
          settled(engineClient.prefsGet('reader_toc_side'), null),
          settled(engineClient.prefsGet('close_to_tray'), null),
          settled(engineClient.prefsGet('record_recent_files'), null),
          settled(engineClient.prefsGet('restore_session'), null),
        ]);
        if (cancelled) return;
        setRecentFiles(recent);
        setEntitlement(ent);
        setAdConfig(adCfg);
        setSnapshotHotkey(hotkeyStatus);
        setTocSide(savedTocSide === 'right' ? 'right' : 'left');
        if (typeof savedCloseToTray === 'boolean') {
          setCloseToTray(savedCloseToTray);
        }
        const nextRecordRecent = savedRecordRecent !== false;
        setRecordRecentFiles(nextRecordRecent);
        const nextRestoreSession = savedRestoreSession !== false;
        setRestoreSession(nextRestoreSession);
        if (typeof savedPdfLossless === 'boolean') {
          setPdfLosslessRender(savedPdfLossless);
        }
        if (
          savedDefaultFit === 'auto' ||
          savedDefaultFit === 'fit_width' ||
          savedDefaultFit === 'fit_page' ||
          savedDefaultFit === 'actual_size'
        ) {
          setDefaultFitMode(savedDefaultFit);
        }
        if (typeof savedTheme === 'string' && THEME_IDS.includes(savedTheme as ThemeId)) {
          setTheme(savedTheme as ThemeId);
        }
        if (typeof savedLocale === 'string' && defaultManifest.locales.some((l) => l.code === savedLocale)) {
          try {
            await i18n.changeLanguage(savedLocale);
            applyLocaleToDocument(defaultManifest, savedLocale);
            setLocale(savedLocale);
          } catch {
            // Keep initial locale if changing language fails during startup
          }
        }
        if (typeof savedConsent === 'boolean') {
          setAdPrivacyConsent(savedConsent);
        }
        timerId = window.setTimeout(() => {
          if (!cancelled) setAdDelayElapsed(true);
        }, adCfg.delay_ms);

        try {
          unlistenEngine = await engineClient.onEngineEvent((evt) => {
            if (evt.event === 'hash_computed') {
              useAppStore.getState().applyHashComputed(evt.doc_id, evt.file_id, evt.canonical_key, evt.previous_file_id);
            }
          });
        } catch {
          // Non-fatal: continue startup if event listener registration fails
        }

        try {
          unlistenExternal = await engineClient.onOpenExternalUri((uri) => {
            if (!cancelled) {
              void openUriRef.current(uri);
            }
          });
        } catch {
          // Non-fatal
        }

        try {
          unlistenDrag = await engineClient.onDragState((dragging) => {
            if (!cancelled) {
              setDraggingOver(dragging);
            }
          });
        } catch {
          // Non-fatal
        }

        try {
          unlistenClose = await engineClient.onCloseRequested(() => {
            void handleWindowCloseRef.current();
          });
        } catch {
          // Non-fatal
        }

        try {
          unlistenQuit = await engineClient.onQuitRequested(() => {
            void handleAppQuitRef.current();
          });
        } catch {
          // Non-fatal
        }

        // The tray icon may appear only now: the saved language is active for its menu, and the
        // listeners its entries rely on are in place.
        if (!cancelled) setTrayReady(true);

        let anyRestored = false;
        let launchOpened = false;
        for (const launchUri of launchUris) {
          if (cancelled) break;
          try {
            await openUriRef.current(launchUri);
            if (useAppStore.getState().tabs.some((tb) => tb.uri === launchUri)) {
              launchOpened = true;
              anyRestored = true;
            }
          } catch {
            // Error banner handled inside handleOpenUri
          }
        }

        const sessionObj =
          nextRestoreSession &&
          savedSession &&
          typeof savedSession === 'object' &&
          !Array.isArray(savedSession)
            ? (savedSession as Record<string, unknown>)
            : null;
        const rawOpenUris = sessionObj && Array.isArray(sessionObj.open_uris) ? sessionObj.open_uris : [];
        const activeSessionUri =
          sessionObj && typeof sessionObj.active_uri === 'string' ? sessionObj.active_uri : null;
        if (rawOpenUris.length > 0 && !cancelled) {
          const uniqueUris: string[] = [];
          for (const raw of rawOpenUris) {
            if (typeof raw === 'string' && raw.length > 0 && !uniqueUris.includes(raw)) {
              uniqueUris.push(raw);
              if (uniqueUris.length >= 24) break;
            }
          }

          if (launchOpened) {
            const existingUris = new Set(useAppStore.getState().tabs.map((tb) => tb.uri));
            const dormantTabs = uniqueUris
              .filter((uri) => !existingUris.has(uri))
              .map((uri) => createDormantTabPlaceholder(uri, allocateDormantDocId()));
            if (dormantTabs.length > 0) {
              appendDormantTabs(dormantTabs);
            }
          } else {
            const candidates: string[] = [];
            if (activeSessionUri && uniqueUris.includes(activeSessionUri)) {
              candidates.push(activeSessionUri);
            }
            for (const uri of uniqueUris) {
              if (!candidates.includes(uri)) {
                candidates.push(uri);
              }
            }

            const failedUris = new Set<string>();
            let openedActive: DocOpenResponse | null = null;
            for (const candidateUri of candidates) {
              if (cancelled) return;
              if (useAppStore.getState().tabs.some((tb) => tb.uri === candidateUri)) {
                continue;
              }
              try {
                const startPerf = performance.now();
                const opened = await engineClient.docOpen(candidateUri);
                if (cancelled) return;
                useAppStore.getState().setDocStartPerf(opened.doc_id, startPerf);
                openedActive = opened;
                anyRestored = true;
                break;
              } catch {
                // Silently skip files deleted, moved, or inaccessible since last exit
                failedUris.add(candidateUri);
              }
            }

            if (openedActive && !cancelled) {
              const orderedTabs: DocOpenResponse[] = [];
              const dormantIds: number[] = [];
              for (const uri of uniqueUris) {
                if (failedUris.has(uri)) continue;
                if (uri === openedActive.uri) {
                  orderedTabs.push(openedActive);
                } else if (!useAppStore.getState().tabs.some((tb) => tb.uri === uri)) {
                  const dormantId = allocateDormantDocId();
                  dormantIds.push(dormantId);
                  orderedTabs.push(createDormantTabPlaceholder(uri, dormantId));
                }
              }
              restoreSessionTabs(orderedTabs, openedActive.doc_id, dormantIds);
            }
          }
        }

        if (anyRestored && !cancelled) {
          const refreshedRecent = await engineClient.docListRecent(12).catch(() => null);
          if (!cancelled && refreshedRecent) {
            setRecentFiles(refreshedRecent);
          }
        }
      } finally {
        if (!cancelled) {
          sessionHydratedRef.current = true;
        }
      }
    }

    void bootstrap();
    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
      if (unlistenEngine) unlistenEngine();
      if (unlistenExternal) unlistenExternal();
      if (unlistenDrag) unlistenDrag();
      if (unlistenClose) unlistenClose();
      if (unlistenQuit) unlistenQuit();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // What the next start restores: the open files and the active one. Reloading a file (a new
  // doc id for the same URI) or a viewer saving its position changes neither.
  const sessionKey = JSON.stringify([
    tabs.map((tb) => tb.uri),
    tabs.find((tb) => tb.doc_id === activeDocId)?.uri ?? null,
  ]);
  useEffect(() => {
    if (!sessionHydratedRef.current || closingWindowRef.current) return;
    void persistWorkspaceSession();
  }, [sessionKey, persistWorkspaceSession]);

  // The desktop shell holds no dictionaries, so the tray texts are sent in the active language
  // when close-to-tray is turned on, and removed as soon as it is turned off.
  useEffect(() => {
    if (!trayReady) return;
    if (!closeToTray) {
      void engineClient.trayDestroy().catch(() => {});
      return;
    }
    void engineClient
      .traySetLabels({
        tooltip: t('app.name'),
        open: t('tray.open'),
        snapshot: t('tray.snapshot'),
        quit: t('tray.quit'),
      })
      .catch(() => {
        // Without a tray icon the close button exits instead of hiding (see handleWindowClose).
      });
  }, [trayReady, closeToTray, t]);

  // Click-outside dismissal for compact popovers & file context menu
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (fileMenuOpen && fileMenuWrapRef.current && target && !fileMenuWrapRef.current.contains(target)) {
        setFileMenuOpen(false);
      }
      if (viewMenuOpen && viewMenuWrapRef.current && target && !viewMenuWrapRef.current.contains(target)) {
        setViewMenuOpen(false);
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
  }, [fileMenuOpen, viewMenuOpen, tabMenuOpen, fileContextMenu]);

  const handleLocaleChange = useCallback(
    async (nextLocale: string) => {
      await i18n.changeLanguage(nextLocale);
      applyLocaleToDocument(defaultManifest, nextLocale);
      setLocale(nextLocale);
      void engineClient.prefsSet('locale', nextLocale);
    },
    [i18n, setLocale],
  );

  // Viewers re-register their fit/menu actions often (an image viewer on every resize step). The
  // shell shows only which capabilities the active document offers and its coarse mode, so it
  // re-renders only when those change (excluding live zoom percentage).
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
        ? `${Boolean(ctrl.fitWidth)}|${Boolean(ctrl.fitPage)}|${Boolean(ctrl.actualSize)}|${Boolean(
            ctrl.zoomIn,
          )}|${Boolean(ctrl.zoomOut)}|${Boolean(ctrl.resetZoom)}|${Boolean(
            ctrl.toggleFind,
          )}|${Boolean(ctrl.print)}|${Boolean(ctrl.openProperties)}|${
            ctrl.propertiesLabelKey ?? ''
          }|${ctrl.getActiveMode?.() ?? 'custom'}`
        : '';
      if (signature === fitSignatureRef.current) return;
      fitSignatureRef.current = signature;
      setFitRegistryVersion((v) => v + 1);
    };
    // Re-registering is an unregister followed at once by a register (an effect's cleanup and
    // setup): checked after both, it changes nothing.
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
      if (viewMenuOpenRef.current) return;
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
      setDefaultFitMode(mode);
      await engineClient.prefsSet('default_fit_mode', mode);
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
  const activeFitMode = activeFitCtrl?.getActiveMode?.() ?? 'custom';

  const handleThemeChange = useCallback(
    (nextTheme: ThemeId) => {
      setTheme(nextTheme);
      void engineClient.prefsSet('theme', nextTheme);
    },
    [setTheme],
  );

  const wakeTabIfHibernated = useCallback(
    async (docId: number) => {
      const state = useAppStore.getState();
      if (!state.hibernatedDocIds.includes(docId) || wakingDocIdsRef.current.has(docId)) {
        return;
      }
      const target = state.tabs.find((tb) => tb.doc_id === docId);
      if (!target) return;
      wakingDocIdsRef.current.add(docId);
      try {
        const startPerf = performance.now();
        const reopened = await engineClient.docOpen(target.uri);
        useAppStore.getState().setDocStartPerf(reopened.doc_id, startPerf);
        transferRemoteImageConsent(docId, reopened.doc_id);
        replaceTab(docId, reopened);
      } catch (err) {
        closeTab(docId);
        setLastError(normalizeAppError(err));
      } finally {
        wakingDocIdsRef.current.delete(docId);
      }
    },
    [closeTab, replaceTab, setLastError],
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

  async function handleOpenUri(uri: string, fragment?: string | null) {
    if (useAppStore.getState().trayHibernated) {
      setTrayHibernated(false);
    }
    const existing = useAppStore.getState().tabs.find((tb) => tb.uri === uri);
    if (existing) {
      setLastError(null);
      // Registered before the tab's viewer mounts, which takes it once rendered.
      if (fragment) setPendingFragment(existing.uri, fragment);
      selectTab(existing.doc_id);
      if (useAppStore.getState().hibernatedDocIds.includes(existing.doc_id)) {
        await wakeTabIfHibernated(existing.doc_id);
      }
      return;
    }
    try {
      const startPerf = performance.now();
      const opened = await engineClient.docOpen(uri);
      useAppStore.getState().setDocStartPerf(opened.doc_id, startPerf);
      setLastError(null);
      if (fragment) setPendingFragment(opened.uri, fragment);
      openTab(opened);
      const recent = await engineClient.docListRecent(12);
      setRecentFiles(recent);
    } catch (err) {
      setLastError(normalizeAppError(err));
    }
  }

  async function handlePickFiles() {
    const uris = await engineClient.pickFileUris();
    for (const uri of uris) {
      await handleOpenUri(uri);
    }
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
      const startPerf = performance.now();
      const reopened = await engineClient.docOpen(target.uri);
      useAppStore.getState().setDocStartPerf(reopened.doc_id, startPerf);
      // Still the same opening of the file: choices made for it carry over.
      transferRemoteImageConsent(docId, reopened.doc_id);
      replaceTab(docId, reopened);
      await engineClient.docClose(docId);
      const recent = await engineClient.docListRecent(12);
      setRecentFiles(recent);
    } catch (err) {
      setLastError(normalizeAppError(err));
    } finally {
      if (reloadingDocIdRef.current === docId) {
        reloadingDocIdRef.current = null;
      }
    }
  }

  async function handleCloseTab(docId: number) {
    revokeRemoteImageConsent(docId);
    if (!useAppStore.getState().hibernatedDocIds.includes(docId)) {
      await flushViewerState(docId);
      await engineClient.docClose(docId);
    }
    closeTab(docId);
  }

  async function handleCloseOtherTabs(keepDocId: number | null = activeDocId) {
    setTabMenuOpen(false);
    setFileContextMenu(null);
    const hibernated = useAppStore.getState().hibernatedDocIds;
    for (const tb of [...tabs]) {
      if (tb.doc_id !== keepDocId) {
        revokeRemoteImageConsent(tb.doc_id);
        if (!hibernated.includes(tb.doc_id)) {
          await flushViewerState(tb.doc_id);
          await engineClient.docClose(tb.doc_id);
        }
        closeTab(tb.doc_id);
      }
    }
  }

  async function handleCloseAllTabs() {
    setTabMenuOpen(false);
    setFileContextMenu(null);
    const hibernated = useAppStore.getState().hibernatedDocIds;
    for (const tb of [...tabs]) {
      revokeRemoteImageConsent(tb.doc_id);
      if (!hibernated.includes(tb.doc_id)) {
        await flushViewerState(tb.doc_id);
        await engineClient.docClose(tb.doc_id);
      }
      closeTab(tb.doc_id);
    }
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
    await engineClient.windowClose();
  }, [saveStateBeforeLeaving]);
  handleAppQuitRef.current = handleAppQuit;

  /** The close button, Alt+F4 and the taskbar: hide to the tray, or quit when that is off. */
  const handleWindowClose = useCallback(async () => {
    if (closingWindowRef.current) return;
    if (!closeToTrayRef.current) {
      await handleAppQuit();
      return;
    }
    closingWindowRef.current = true;
    // Saved now because a hidden app can be ended without another chance, e.g. at sign-out.
    await saveStateBeforeLeaving();
    const hidden = await engineClient.windowHideToTray().catch(() => false);
    if (hidden) {
      setTrayHibernated(true);
      const {
        tabs: openTabs,
        hibernatedDocIds: alreadyHibernated,
        protectedDocIds,
      } = useAppStore.getState();
      for (const tb of openTabs) {
        if (!alreadyHibernated.includes(tb.doc_id) && !protectedDocIds.includes(tb.doc_id)) {
          markDocHibernated(tb.doc_id);
          await engineClient.docClose(tb.doc_id).catch(() => {});
        }
      }
      closingWindowRef.current = false;
      return;
    }
    // No tray icon to come back from: close for real.
    await engineClient.windowClose();
  }, [handleAppQuit, saveStateBeforeLeaving]);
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
    const menuHeight = (docId !== null ? 216 : 84) + viewerItems.length * 30;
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
      setLastError(normalizeAppError(err));
    }
  }

  async function handleOpenWithDefaultApp(uri: string) {
    setFileContextMenu(null);
    setFileMenuOpen(false);
    try {
      await engineClient.openWithDefaultApp(uri);
    } catch (err) {
      setLastError(normalizeAppError(err));
    }
  }

  openUriRef.current = handleOpenUri;
  pickFilesRef.current = handlePickFiles;
  closeTabRef.current = handleCloseTab;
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
    setViewMenuOpen(false);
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
          setViewMenuOpen(false);
          setTabMenuOpen(false);
          setPaletteOpen((prev) => !prev);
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
        return false;
      },
    });
  }, [selectTab]);

  useEffect(() => {
    if (!fileContextMenu) return;
    return registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => {
      setFileContextMenu(null);
      return true;
    });
  }, [fileContextMenu]);

  useEffect(() => {
    if (!fileMenuOpen && !viewMenuOpen && !tabMenuOpen) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setFileMenuOpen(false);
      setViewMenuOpen(false);
      setTabMenuOpen(false);
      return true;
    });
  }, [fileMenuOpen, viewMenuOpen, tabMenuOpen]);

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
    let skippedErr: AppErrorPayload | null = null;
    let skippedUri: string | null = null;

    for (const nextUri of candidates) {
      const existing = useAppStore.getState().tabs.find((tb) => tb.uri === nextUri);
      if (existing) {
        setLastError(null);
        if (existing.doc_id !== oldDocId) {
          selectTab(existing.doc_id);
        }
        return;
      }
      try {
        const startPerf = performance.now();
        const opened = await engineClient.docOpen(nextUri);
        useAppStore.getState().setDocStartPerf(opened.doc_id, startPerf);
        setLastError(null);
        replaceTab(oldDocId, opened);
        if (skippedErr && skippedUri) {
          const skippedName = formatResourceUriLocation(skippedUri).fileName;
          showShellToast(`${skippedName}: ${t(appErrorI18nKey(skippedErr), skippedErr.params)}`);
        }
        void (async () => {
          await flushViewerState(oldDocId);
          await engineClient.docClose(oldDocId);
          const recent = await engineClient.docListRecent(12);
          setRecentFiles(recent);
        })().catch(() => {});
        return;
      } catch (err) {
        skippedUri = nextUri;
        skippedErr = normalizeAppError(err);
      }
    }

    if (skippedErr) {
      setLastError(skippedErr);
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
    <ShellSlotsProvider menuSlot={menuSlotEl} statusSlot={statusSlotEl}>
      <div
        onContextMenu={handleAppContextMenu}
        className="relative flex h-full flex-col overflow-hidden bg-[var(--ov-bg)] text-[var(--ov-fg)]"
      >
        {/* Part 1: Top Title & Active File Path Bar (34px; hidden in Zen Mode) */}
        <header
          data-testid="app-titlebar"
          className={`flex h-[34px] shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-2.5 ${
            zenMode ? 'hidden' : ''
          }`}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold tracking-tight text-[var(--ov-fg)]">
              <IconBrand size={16} className="shrink-0" />
              <span>{t('app.name')}</span>
            </span>

            {activeTab && activeLocation && (
              <div
                onContextMenu={(e) => openFileContextMenu(e, activeTab.uri, activeTab.doc_id)}
                className="flex min-w-0 items-center gap-1.5 text-xs"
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
                {/* The directory gives way first (large shrink factor); the file name only
                    truncates once the directory is fully collapsed. */}
                {activeLocation.directory && (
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
          </div>

          {/* Window Drag Area (Double-click to Maximize/Restore) */}
          <div
            data-tauri-drag-region
            onDoubleClick={() => void engineClient.windowToggleMaximize()}
            className="h-full min-w-8 flex-1"
          />

          {/* Frameless Native Window Controls */}
          <div className="flex shrink-0 items-center gap-0.5">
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

        {/* Part 2: Row 2 Menu Bar (Common Controls Always Visible + Contextual Viewer Controls After File Selection) */}
        <div
          data-testid="app-menubar"
          role="menubar"
          aria-label={t('menu.common_group')}
          className={`ov-menubar relative z-30 ${zenMode ? 'hidden' : ''}`}
        >
          <div
            data-testid="common-menu-group"
            className="relative z-10 flex shrink-0 items-center gap-0.5 bg-[var(--ov-chrome)]"
          >
            {/* File Menu */}
            <div ref={fileMenuWrapRef} className="relative">
              <button
                type="button"
                aria-expanded={fileMenuOpen}
                onClick={() => {
                  setViewMenuOpen(false);
                  setTabMenuOpen(false);
                  setFileMenuOpen((o) => !o);
                }}
                className={`ov-btn-ghost ${fileMenuOpen ? 'ov-btn-ghost-active' : ''}`}
              >
                <span>{t('menu.file')}</span>
              </button>

              {fileMenuOpen && (
                <div
                  data-testid="file-menu-popover"
                  className="ov-popover absolute start-0 top-full z-40 mt-1 flex w-64 flex-col rounded-lg p-1 text-xs"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setFileMenuOpen(false);
                      void handlePickFiles();
                    }}
                    className="ov-menu-item justify-between"
                  >
                    <span>{t('toolbar.open_file')}</span>
                    <kbd className="ov-kbd">Ctrl+O</kbd>
                  </button>

                  {tabs.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setFileMenuOpen(false);
                        selectTab(null);
                      }}
                      className="ov-menu-item"
                    >
                      {t('app_shell.home_tooltip')}
                    </button>
                  )}

                  {activeTab && activeLocation && (
                    <>
                      <div className="my-1 border-t border-[var(--ov-border-subtle)]" />
                      <button
                        type="button"
                        onClick={() => {
                          setFileMenuOpen(false);
                          void handleRevealInFolder(activeTab.uri);
                        }}
                        className="ov-menu-item"
                      >
                        {t('app_shell.reveal_in_folder')}
                      </button>
                      <button
                        type="button"
                        data-testid="file-menu-open-default-btn"
                        onClick={() => {
                          void handleOpenWithDefaultApp(activeTab.uri);
                        }}
                        className="ov-menu-item"
                      >
                        {t('app_shell.open_with_default_app')}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCopyFilePath(activeLocation.fullPath)}
                        className="ov-menu-item"
                      >
                        {pathCopied ? t('menu.path_copied') : t('menu.copy_path')}
                      </button>
                      {(activeFitCtrl?.print || activeFitCtrl?.openProperties) && (
                        <>
                          <div className="my-1 border-t border-[var(--ov-border-subtle)]" />
                          {activeFitCtrl.print && (
                            <button
                              type="button"
                              data-testid="file-menu-print-btn"
                              disabled={activeFitCtrl.isPrinting?.() ?? false}
                              onClick={() => {
                                setFileMenuOpen(false);
                                activeFitCtrl.print?.();
                              }}
                              className="ov-menu-item justify-between gap-3 disabled:opacity-45"
                            >
                              <span className="min-w-0 truncate">{t('menu.print')}</span>
                              <kbd className="ov-kbd shrink-0">Ctrl+P</kbd>
                            </button>
                          )}
                          {activeFitCtrl.openProperties && (
                            <button
                              type="button"
                              data-testid="file-menu-properties-btn"
                              onClick={() => {
                                setFileMenuOpen(false);
                                activeFitCtrl.openProperties?.();
                              }}
                              className="ov-menu-item justify-between gap-3"
                            >
                              <span className="min-w-0 truncate">
                                {t(activeFitCtrl.propertiesLabelKey ?? 'menu.document_properties')}
                              </span>
                              <kbd className="ov-kbd shrink-0">Alt+Enter</kbd>
                            </button>
                          )}
                        </>
                      )}
                      <div className="my-1 border-t border-[var(--ov-border-subtle)]" />
                      <button
                        type="button"
                        onClick={() => {
                          setFileMenuOpen(false);
                          void handleCloseTab(activeTab.doc_id);
                        }}
                        className="ov-menu-item justify-between"
                      >
                        <span>{t('toolbar.close_tab')}</span>
                        <kbd className="ov-kbd">Ctrl+W</kbd>
                      </button>
                      {tabs.length > 1 && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setFileMenuOpen(false);
                              void handleCloseOtherTabs(activeTab.doc_id);
                            }}
                            className="ov-menu-item"
                          >
                            {t('app_shell.close_other_tabs')}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setFileMenuOpen(false);
                              void handleCloseAllTabs();
                            }}
                            className="ov-menu-item ov-menu-item-danger"
                          >
                            {t('app_shell.close_all_tabs')}
                          </button>
                        </>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

            {/* View Menu (Theme + Language) */}
            <div ref={viewMenuWrapRef} className="relative">
              <button
                type="button"
                aria-expanded={viewMenuOpen}
                onClick={() => {
                  setFileMenuOpen(false);
                  setTabMenuOpen(false);
                  setViewMenuOpen((o) => !o);
                }}
                className={`ov-btn-ghost ${viewMenuOpen ? 'ov-btn-ghost-active' : ''}`}
              >
                <span>{t('menu.view')}</span>
              </button>

              {viewMenuOpen &&
                (() => {
                  const hasZoom = Boolean(activeFitCtrl?.zoomIn && activeFitCtrl?.zoomOut);
                  const hasFit = Boolean(
                    activeFitCtrl?.fitWidth || activeFitCtrl?.fitPage || activeFitCtrl?.actualSize,
                  );
                  const zoomLabel = (() => {
                    void viewMenuTick;
                    return activeFitCtrl?.getZoomLabel?.() ?? '100%';
                  })();
                  return (
                    <div
                      data-testid="view-menu-popover"
                      className="ov-popover absolute start-0 top-full z-40 mt-1 flex w-64 flex-col gap-3 rounded-xl p-3.5 text-xs"
                    >
                      {(hasZoom || hasFit) && (
                        <div className="border-b border-[var(--ov-border-subtle)] pb-2.5">
                          {hasZoom && (
                            <div>
                              <div className="mb-1.5 flex items-center justify-between gap-2">
                                <span className="font-medium text-[var(--ov-muted)]">
                                  {t('menu.zoom')}
                                </span>
                                {activeFitCtrl?.resetZoom && (
                                  <button
                                    type="button"
                                    data-testid="view-menu-zoom-reset"
                                    title={`${t('menu.zoom_reset')} (Ctrl+0)`}
                                    onClick={() => {
                                      activeFitCtrl.resetZoom?.();
                                      setViewMenuTick((v) => v + 1);
                                    }}
                                    className="rounded px-1.5 py-0.5 text-[11px] text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-popover-hover)] hover:text-[var(--ov-popover-fg)]"
                                  >
                                    {t('menu.zoom_reset')}
                                  </button>
                                )}
                              </div>
                              <div className="flex items-center gap-1 rounded-lg border border-[var(--ov-border)] bg-[var(--ov-bg)]/50 p-0.5">
                                <button
                                  type="button"
                                  data-testid="view-menu-zoom-out"
                                  aria-label={t('menu.zoom_out')}
                                  title={`${t('menu.zoom_out')} (Ctrl+-)`}
                                  onClick={() => {
                                    activeFitCtrl?.zoomOut?.();
                                    setViewMenuTick((v) => v + 1);
                                  }}
                                  className="inline-flex h-6 w-7 shrink-0 items-center justify-center rounded-md text-[var(--ov-popover-fg)] transition-colors hover:bg-[var(--ov-popover-hover)]"
                                >
                                  <IconMinus size={13} />
                                </button>
                                <span
                                  data-testid="view-menu-zoom-label"
                                  className="ov-num min-w-0 flex-1 truncate text-center font-mono text-xs font-medium text-[var(--ov-popover-fg)]"
                                >
                                  {zoomLabel}
                                </span>
                                <button
                                  type="button"
                                  data-testid="view-menu-zoom-in"
                                  aria-label={t('menu.zoom_in')}
                                  title={`${t('menu.zoom_in')} (Ctrl++)`}
                                  onClick={() => {
                                    activeFitCtrl?.zoomIn?.();
                                    setViewMenuTick((v) => v + 1);
                                  }}
                                  className="inline-flex h-6 w-7 shrink-0 items-center justify-center rounded-md text-[var(--ov-popover-fg)] transition-colors hover:bg-[var(--ov-popover-hover)]"
                                >
                                  <IconPlus size={13} />
                                </button>
                              </div>
                            </div>
                          )}

                          {hasFit && (
                            <div className={hasZoom ? 'mt-2' : undefined}>
                              {!hasZoom && (
                                <div className="mb-1.5 font-medium text-[var(--ov-muted)]">
                                  {t('viewport_fit.section_title')}
                                </div>
                              )}
                              <div className="grid grid-cols-3 gap-1">
                                {activeFitCtrl?.fitWidth && (
                                  <button
                                    type="button"
                                    data-testid="view-menu-fit-width"
                                    onClick={() => handleViewportFitAction('fit_width')}
                                    className={`rounded-md border px-1.5 py-1 text-center text-[11px] transition-colors ${
                                      activeFitMode === 'fit_width'
                                        ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-popover-fg)]'
                                        : 'border-[var(--ov-border)] text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]'
                                    }`}
                                  >
                                    {t('viewport_fit.fit_width')}
                                  </button>
                                )}
                                {activeFitCtrl?.fitPage && (
                                  <button
                                    type="button"
                                    data-testid="view-menu-fit-page"
                                    onClick={() => handleViewportFitAction('fit_page')}
                                    className={`rounded-md border px-1.5 py-1 text-center text-[11px] transition-colors ${
                                      activeFitMode === 'fit_page'
                                        ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-popover-fg)]'
                                        : 'border-[var(--ov-border)] text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]'
                                    }`}
                                  >
                                    {t('viewport_fit.fit_page')}
                                  </button>
                                )}
                                {activeFitCtrl?.actualSize && (
                                  <button
                                    type="button"
                                    data-testid="view-menu-actual-size"
                                    onClick={() => handleViewportFitAction('actual_size')}
                                    className={`rounded-md border px-1.5 py-1 text-center text-[11px] transition-colors ${
                                      activeFitMode === 'actual_size'
                                        ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-popover-fg)]'
                                        : 'border-[var(--ov-border)] text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]'
                                    }`}
                                  >
                                    {t('viewport_fit.actual_size')}
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {activeTab && (
                        <div className="border-b border-[var(--ov-border-subtle)] pb-2.5">
                          <button
                            type="button"
                            data-testid="view-menu-zen-btn"
                            onClick={() => {
                              setViewMenuOpen(false);
                              setZenMode(!zenMode);
                            }}
                            className="ov-menu-item w-full justify-between gap-3"
                          >
                            <span className="min-w-0 truncate">{t('app_shell.zen_mode')}</span>
                            <kbd className="ov-kbd shrink-0">F11</kbd>
                          </button>
                        </div>
                      )}

                  <div>
                    <div className="mb-1.5 font-medium text-[var(--ov-muted)]">
                      {t('app_shell.settings_theme')}
                    </div>
                    <div className="grid grid-cols-4 gap-1.5">
                      {THEME_SWATCHES.map((sw) => (
                        <button
                          key={sw.id}
                          type="button"
                          onClick={() => handleThemeChange(sw.id)}
                          className={`flex flex-col items-center gap-1 rounded-lg border p-1.5 transition-colors ${
                            theme === sw.id
                              ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-popover-fg)]'
                              : 'border-[var(--ov-border)] text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]'
                          }`}
                        >
                          <span
                            style={{ backgroundColor: sw.bg, color: sw.fg }}
                            className="flex h-5 w-7 items-center justify-center rounded border border-[var(--ov-border)] text-[10px] font-semibold"
                          >
                            A
                          </span>
                          <span className="truncate text-[11px]">{t(`themes.${sw.id}`)}</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="border-t border-[var(--ov-border-subtle)] pt-2.5">
                    <div className="mb-1.5 font-medium text-[var(--ov-muted)]">
                      {t('app_shell.settings_language')}
                    </div>
                    <div className="grid grid-cols-2 gap-1">
                      {defaultManifest.locales.map((loc) => (
                        <button
                          key={loc.code}
                          type="button"
                          onClick={() => void handleLocaleChange(loc.code)}
                          className={`rounded-md px-2 py-1 text-start transition-colors ${
                            locale === loc.code
                              ? 'bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-popover-fg)]'
                              : 'text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]'
                          }`}
                        >
                          {loc.native_name}
                        </button>
                      ))}
                    </div>
                  </div>
                    </div>
                  );
                })()}
            </div>

            <div className="ov-divider" />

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
              title={t('app_shell.new_tab_tooltip')}
              aria-label={t('app_shell.new_tab_tooltip')}
              onClick={() => void handlePickFiles()}
              className="ov-btn-ghost"
            >
              <IconPlus size={13} />
            </button>

            <button
              type="button"
              data-testid="shell-snapshot-btn"
              title={t('snapshot.trigger_tooltip', { shortcut: snapshotShortcut })}
              aria-label={t('snapshot.trigger_tooltip', { shortcut: snapshotShortcut })}
              onClick={() => void triggerWindowSnapshot()}
              className="ov-btn-ghost"
            >
              <IconSnapshot size={13} />
            </button>

            {activeTab && activeFitCtrl?.toggleFind && (
              <button
                type="button"
                data-testid="shell-find-btn"
                title={`${t('menu.find')} (Ctrl+F)`}
                aria-label={t('menu.find')}
                onClick={() => {
                  setFileMenuOpen(false);
                  setViewMenuOpen(false);
                  activeFitCtrl.toggleFind?.();
                }}
                className="ov-btn-ghost"
              >
                <IconSearch size={13} />
              </button>
            )}

            <button
              type="button"
              data-testid="shell-command-palette-btn"
              title={t('palette.button_label')}
              aria-label={t('palette.button_label')}
              onClick={() => {
                setFileMenuOpen(false);
                setViewMenuOpen(false);
                setPaletteOpen(true);
              }}
              className="ov-btn-ghost"
            >
              <IconCommand size={13} />
            </button>

            <button
              type="button"
              title={t('app_shell.settings_account')}
              aria-label={t('app_shell.settings_account')}
              onClick={() => {
                setFileMenuOpen(false);
                setViewMenuOpen(false);
                setEntitlementOpen(true);
              }}
              className="ov-btn-ghost"
            >
              <IconSettings size={13} />
            </button>
          </div>

          {/* Personalized File-Type Menu Controls (Only visible after selecting/opening a file) */}
          <div
            className={
              activeTab
                ? 'ms-auto flex max-w-full flex-wrap items-center justify-end gap-1'
                : 'hidden'
            }
          >
            {activeTab && <div className="ov-divider ov-slot-divider shrink-0" />}
            <div
              ref={setMenuSlotEl}
              data-testid="contextual-menu-slot"
              aria-label={t('menu.doc_group')}
              className="flex flex-wrap items-center justify-end gap-1"
            />
          </div>
        </div>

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
              setFileMenuOpen(false);
              setViewMenuOpen(false);
              setTabMenuOpen((o) => !o);
            }}
            onCloseTabMenu={() => setTabMenuOpen(false)}
            onOpenContextMenu={openFileContextMenu}
          />
        )}

      {lastError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-b border-red-300 bg-red-50 px-4 py-2 text-xs text-red-800"
        >
          <span className="min-w-0 wrap-anywhere">
            {t(appErrorI18nKey(lastError), lastError.params)}
          </span>
          <button
            type="button"
            aria-label={t('toolbar.close_tab')}
            onClick={() => setLastError(null)}
            className="shrink-0 rounded p-1 hover:bg-red-100"
          >
            <IconClose size={12} />
          </button>
        </div>
      )}

      {/* Main Content Workspace */}
      <main ref={mainWorkspaceRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {trayHibernated ? (
          <div data-testid="tray-hibernated-placeholder" className="flex-1" />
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
              {recentFiles.length > 0 && (
                <div>
                  <div className="mb-2 flex items-center justify-between gap-2 px-2">
                    <h2 className="min-w-0 truncate text-[11px] font-medium text-[var(--ov-muted)]">
                      {t('home.recent_heading')}
                    </h2>
                    <button
                      type="button"
                      data-testid="recent-clear-btn"
                      onClick={() => {
                        void engineClient
                          .docClearRecent()
                          .then(() => setRecentFiles([]))
                          .catch((err) => setLastError(normalizeAppError(err)));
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
                            className="shrink-0 cursor-pointer rounded p-1 text-[var(--ov-muted)] opacity-0 transition-opacity hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] group-hover:opacity-100"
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
                            className="me-1.5 shrink-0 cursor-pointer rounded p-1 text-[var(--ov-muted)] opacity-0 transition-opacity hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] group-hover:opacity-100"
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
          <span className="hidden md:inline">{t(`themes.${theme}`)}</span>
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
          className="fixed end-3 top-3 z-50 rounded-full border border-[var(--ov-border)] bg-[var(--ov-bg)]/90 px-3 py-1 text-[11px] font-medium text-[var(--ov-fg)] opacity-40 shadow-md backdrop-blur-xs transition-opacity hover:opacity-100"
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
        recentFiles={recentFiles}
        themeIds={THEME_IDS}
        onPickFile={() => void handlePickFiles()}
        onSelectTab={selectTab}
        onCloseActiveTab={() => {
          if (activeDocId !== null) void handleCloseTab(activeDocId);
        }}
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

      <EntitlementModal
        open={entitlementOpen}
        onClose={() => setEntitlementOpen(false)}
        entitlement={entitlement}
        adPrivacyConsent={adPrivacyConsent}
        onToggleAdPrivacy={async (granted) => {
          setAdPrivacyConsent(granted);
          await engineClient.prefsSet('ad_privacy_consent', granted);
          const nextCfg = await engineClient.adSlotConfig();
          setAdConfig(nextCfg);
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
          setCloseToTray(enabled);
          await engineClient.prefsSet('close_to_tray', enabled);
        }}
        recordRecentFiles={recordRecentFiles}
        onToggleRecordRecentFiles={async (enabled) => {
          setRecordRecentFiles(enabled);
          await engineClient.prefsSet('record_recent_files', enabled);
        }}
        restoreSession={restoreSession}
        onToggleRestoreSession={async (enabled) => {
          setRestoreSession(enabled);
          await engineClient.prefsSet('restore_session', enabled);
          if (!enabled) {
            await engineClient.prefsSet('workspace_session', { open_uris: [], active_uri: null });
          }
        }}
        onClearRecentFiles={async () => {
          await engineClient.docClearRecent();
          setRecentFiles([]);
        }}
        defaultFitMode={defaultFitMode}
        tocSide={tocSide}
        onChangeTocSide={async (side) => {
          setTocSide(side);
          await engineClient.prefsSet('reader_toc_side', side);
        }}
        onChangeDefaultFitMode={handleDefaultFitChange}
      />

      {fileContextMenu && (
        <div
          ref={contextMenuRef}
          role="menu"
          data-testid="file-context-menu"
          style={{
            insetInlineStart: `${fileContextMenu.x}px`,
            top: `${fileContextMenu.y}px`,
          }}
          className="ov-popover fixed z-50 flex min-w-52 flex-col rounded-lg p-1 text-xs"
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
              <div className="my-1 border-t border-[var(--ov-border)]" />
            </>
          )}
          <FileContextMenuActions
            onReload={
              fileContextMenu.docId !== null
                ? () => {
                    const targetDocId = fileContextMenu.docId;
                    if (targetDocId !== null) {
                      void handleReloadTab(targetDocId);
                    }
                  }
                : undefined
            }
            onRevealInFolder={() => void handleRevealInFolder(fileContextMenu.uri)}
            onOpenWithDefaultApp={() => void handleOpenWithDefaultApp(fileContextMenu.uri)}
            onCopyPath={() => {
              const targetTab = tabs.find((tb) => tb.doc_id === fileContextMenu.docId);
              const fullPath = formatResourceUriLocation(
                fileContextMenu.uri,
                targetTab?.metadata.title,
              ).fullPath;
              void handleCopyFilePath(fullPath);
            }}
            onCloseTab={
              fileContextMenu.docId !== null
                ? () => {
                    const targetDocId = fileContextMenu.docId;
                    setFileContextMenu(null);
                    if (targetDocId !== null) {
                      void handleCloseTab(targetDocId);
                    }
                  }
                : undefined
            }
            onCloseOtherTabs={
              fileContextMenu.docId !== null && tabs.length > 1
                ? () => void handleCloseOtherTabs(fileContextMenu.docId)
                : undefined
            }
            onCloseAllTabs={
              fileContextMenu.docId !== null && tabs.length > 1
                ? () => void handleCloseAllTabs()
                : undefined
            }
            testIds={{
              reload: 'ctx-reload-file-btn',
              openDefault: 'ctx-open-default-app-btn',
              copyPath: 'ctx-copy-path-btn',
            }}
          />
        </div>
      )}
      </div>
    </ShellSlotsProvider>
  );
}
