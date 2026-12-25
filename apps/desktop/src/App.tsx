import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { deferDialog, deferPanel } from './components/DeferredPanel';
import type { AboutUpdateProps, UpdateCheckViewStatus } from './components/AboutSection';
import { CommandPalette } from './components/CommandPalette';
import { ExternalChangeBanner } from './components/ExternalChangeBanner';
import { HomeFavorites } from './components/home/HomeFavorites';
import { HomeRecentFiles } from './components/home/HomeRecentFiles';
import { ShellErrorBanner, WakeErrorPlaceholder } from './components/ShellErrorBanner';
import { SplitPaneContainer } from './components/SplitPaneContainer';
import { UpdateToast } from './components/UpdateToast';
import { ImageCompareBar } from './components/image/ImageCompareBar';
import { ShellTopMenubar } from './components/shell/ShellTopMenubar';
import { ShellQuickTools } from './components/shell/ShellQuickTools';
import { ShellStatusBar } from './components/shell/ShellStatusBar';
import { ShellFileContextMenu } from './components/shell/ShellFileContextMenu';
import {
  FileTypeBadgeIcon,
  IconArrowLeft,
  IconBrand,
  IconCommand,
  IconFileOpen,
  IconFilePlus,
  IconFolderOpen,
  IconHome,
  IconAlwaysOnTop,
  IconNotebook,
  IconUpload,
  IconWinClose,
  IconWinMax,
  IconWinMin,
  IconClose,
} from './components/Icons';
import { OpenTabsBar } from './components/OpenTabsBar';
import { RecentTabsSwitcher } from './components/RecentTabsSwitcher';
import { useRecentTabSwitcher } from './hooks/useRecentTabSwitcher';
import {
  directoryDisplayName,
  isDirectoryUri,
  partitionDirectoryUris,
} from './components/explorer/directoryUri';
import { shouldSubmitWorkspaceSnapshot } from './components/explorer/workspaceSnapshot';
import { clearExplorerSessions } from './components/explorer/sessionCache';
import {
  flushQuickAccess,
  getQuickAccess,
  loadQuickAccess,
  pruneRecent,
  subscribeQuickAccess,
  updateQuickAccess,
} from './components/explorer/quickAccess';
import { explorerClient } from './services/explorerClient';
import { clearLoadedFiles } from './components/explorer/loadedFiles';
import { noteFormalOpen } from './components/explorer/previewLimiter';
import { requestTextDiff, type CompareMode, type CompareTarget } from './components/explorer/compare';
import { SplitPaneChooser } from './components/explorer/SplitPaneChooser';
import { setActiveKeyMode } from './utils/shortcut';
import { collectViewCommands } from './utils/commandRegistry';
import {
  confirmCloseViews,
  confirmCloseViewsDetailed,
  getDirtyViewIdsSnapshot,
  hasDirtyViews,
  setDirtyPromptResolver,
  subscribeDirtyGuards,
  type DirtyCloseAction,
  type DirtyCloseReason,
  type DirtyViewSummary,
} from './utils/dirtyGuardRegistry';
import { DirtyCloseDialog } from './components/DirtyCloseDialog';
import { isLightweightEditableExt } from './components/explorer/fileOps';
import { editorClient } from './services/editorClient';
import {
  initEditorSessionCache,
  rebindEditorSessionDoc,
  removeEditorSessionCache,
  updateEditorSessionCache,
} from './services/editorSessionCache';
import { setActiveExplorerDirUri, subscribeNotesToast } from './services/notesBridge';
import { parseAnchorJsonToJumpTarget, publishViewerJump } from './utils/viewerJumpBus';
import { LazyLightweightEditor } from './viewers/lightweightEditorEntry';
import { LazyNotesCanvas } from './viewers/notesCanvasEntry';
import type {
  EditorEncoding,
  EditorRecoveryItem,
  EditorSessionSnapshot,
} from './generated/core';
import { ShellSlotsProvider } from './components/ShellSlots';
import { useExternalChangeMonitor } from './hooks/useExternalChangeMonitor';
import { notifySourceChangedBlocked } from './services/externalChangeRegistry';
import { publishFileOpProgress, publishResourceMutated } from './services/resourceMutationBus';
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
  duplicateInstanceIndex,
  focusedView,
  displayViewOrder,
  type ViewRef,
  useAppStore,
  type ClosedTabEntry,
  type DocSource,
  type DefaultViewportFitMode,
  type ThemePreference,
} from './store/appStore';
import { sameShellTabs, useAppStoreEq } from './store/useAppStoreEq';
import type {
  AppErrorPayload,
  DocOpenResponse,
  GlobalHotkeyStatus,
} from './types/engine';
import {
  detectTextPreviewFilename,
  encodeClipboardText,
  imageFilenameForMime,
  isEditablePasteTarget,
  isEphemeralUri,
  isNonFileResourceUri,
  MAX_EPHEMERAL_IMAGE_BYTES,
} from './utils/clipboardPreview';
import {
  CUSTOM_SHORTCUTS_PREF_KEY,
  getEffectiveShortcut,
  matchesActionShortcut,
  parseShortcutOverrides,
  type ShortcutOverrides,
} from './utils/customShortcuts';
import {
  syncHomeFavorites,
  type FavoriteChange,
} from './utils/favorites';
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
import { RECENT_PREVIEW_LIMIT } from './utils/recentFiles';
import {
  appErrorI18nKey,
  normalizeAppError,
  sanitizeErrorParamsForDisplay,
} from './utils/appError';
import { focusFirstMenuItem, useMenuFocus } from './utils/focusTrap';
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
import { isPreviewTab, previewKeyAction } from './utils/explorerPreview';
import { carryReadingProgress } from './utils/readingProgress';
import { createWorkspaceHistory } from './services/workspaceHistory';
import type { HistoryChange, HistoryState } from './generated/core';
import {
  markBootStage,
  markInteractiveAfterNextFrame,
  recordDocOpenReady,
} from './utils/perfTrace';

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
import {
  defaultWindowHandoffGuard,
  parseWindowLaunchContext,
  setLocalWindowId,
} from './utils/windowHandoff';
import {
  DEFAULT_UPDATE_CHECK_PREFS,
  UPDATE_CHECK_DAILY_HOUR,
  UPDATE_CHECK_INITIAL_DELAY_MS,
  UPDATE_CHECK_PREF_KEY,
  UPDATE_CHECK_RELEASES_FALLBACK_URL,
  applyUpdateCheckResult,
  formatLocalCalendarDate,
  getAvailableUpdate,
  msUntilNextDailyCheck,
  normalizeVersionLabel,
  parseUpdateCheckPrefs,
  sanitizeReleaseUrl,
  shouldRunStartupCheck,
  shouldShowUpdateToast,
  type UpdateCheckPrefs,
} from './utils/updateCheck';

const ExplorerView = deferPanel(() => import('./components/explorer/ExplorerView').then(m => m.ExplorerView));
const SettingsModal = deferDialog(() => import('./components/SettingsModal').then(m => m.SettingsModal));
const AboutModal = deferDialog(() => import('./components/AboutModal').then(m => m.AboutModal));
const ShortcutCheatsheetModal = deferDialog(() =>
  import('./components/ShortcutCheatsheetModal').then(m => m.ShortcutCheatsheetModal),
);

const THEME_PREFS: ThemePreference[] = ['system', 'light', 'paper', 'sepia', 'dark'];
const BATCH_OPEN_CONCURRENCY = 4;
const EXTERNAL_URI_BATCH_MS = 20;

interface AppProps {
  initialLocale?: string;
  initialThemePref?: ThemePreference | null;
}

export function App({ initialLocale, initialThemePref }: AppProps) {
  const { t, i18n } = useTranslation('common');
  const windowLaunchCtx = useMemo(() => {
    const ctx = parseWindowLaunchContext();
    setLocalWindowId(ctx.windowId);
    return ctx;
  }, []);
  const isSecondaryWindow = windowLaunchCtx.windowId !== 'main';
  // Only what the shell shows. A viewer saving its reading position rewrites its tab, which
  // must not re-render the shell (and through it the viewer): `tabs` changes for the shell only
  // when a shown field does (see sameShellTabs). Actions never change and are not subscribed.
  const tabs = useAppStoreEq((s) => s.tabs, sameShellTabs);
  const directoryTabs = useAppStore((s) => s.directoryTabs);
  const activeDirectoryViewId = useAppStore((s) => s.activeDirectoryViewId);
  const hasPreviousLocation = useAppStore((s) => s.previousLocation.previous !== null);
  const viewOrder = useAppStore((s) => s.viewOrder);
  const locateRequest = useAppStore((s) => s.locateRequest);
  const closedDirectoryTabs = useAppStore((s) => s.closedDirectoryTabs);
  const quickAccess = useSyncExternalStore(subscribeQuickAccess, getQuickAccess);
  const activeDirectoryTab =
    directoryTabs.find((tab) => tab.viewId === activeDirectoryViewId) ?? null;
  const activeDocId = useAppStore((s) => s.activeDocId);
  const secondaryDocId = useAppStore((s) => s.secondaryDocId);
  const secondaryDirectoryViewId = useAppStore((s) => s.secondaryDirectoryViewId);
  const splitRatio = useAppStore((s) => s.splitRatio);
  const focusedPane = useAppStore((s) => s.focusedPane);
  const recentFiles = useAppStore((s) => s.recentFiles);
  const shortcutOverrides = useAppStore((s) => s.shortcutOverrides);
  const shortcutWrites = useRef(Promise.resolve());
  const favorites = useAppStore((s) => s.favorites);
  const unavailableFavoriteUris = useAppStore((s) => s.unavailableFavoriteUris);
  const favoriteUriSet = useMemo(() => new Set(favorites.map((f) => f.uri)), [favorites]);
  const unavailableFavoriteSet = useMemo(
    () => new Set(unavailableFavoriteUris),
    [unavailableFavoriteUris],
  );
  const recentFilesMenu = useMemo(() => recentFiles.slice(0, RECENT_PREVIEW_LIMIT), [recentFiles]);
  const [menubarActiveIndex, setMenubarActiveIndex] = useState<number>(0);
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
  const pinnedDocIds = useAppStore((s) => s.pinnedDocIds);
  const closedTabs = useAppStore((s) => s.closedTabs);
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
    pushClosedTab,
    popClosedTab,
    clearClosedTabs,
    setTrayHibernated,
    markDocHibernated,
    setRecentFiles,
    setShortcutOverrides,
    setFavorites,
    toggleFavorite,
    toggleFavoritePinned,
    removeFavorite,
    markFavoriteUnavailable,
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
    toggleSplit,
    focusPane,
    swapSplitPanes,
    setSplitRatio,
    exitSplit,
    closeTab,
    reorderTab,
    openDirectoryTab,
    selectDirectoryTab,
    closeDirectoryTab,
    navigateDirectoryTab,
    goPreviousLocation,
    togglePinDirectoryTab,
    toggleLockDirectoryTab,
    reopenClosedDirectoryTab,
    reorderView,
    setDocSource,
    returnToSource,
    locateInExplorer,
  } = useAppStore.getState();

  const activeTab = tabs.find((tab) => tab.doc_id === activeDocId) ?? null;
  // With a directory on the left, activeDocId is still the last formal document. It may
  // be the only document on screen, in the right pane after a swap.
  const secondaryTab =
    secondaryDocId !== null && (activeDirectoryTab !== null || secondaryDocId !== activeDocId)
      ? (tabs.find((tab) => tab.doc_id === secondaryDocId) ?? null)
      : null;
  const secondaryDirectoryTab =
    directoryTabs.find((tab) => tab.viewId === secondaryDirectoryViewId) ?? null;
  const foreground = focusedView({
    focusedPane, activeDocId, activeDirectoryViewId, secondaryDocId, secondaryDirectoryViewId,
  });
  const focusedDocId = foreground?.kind === 'document' ? foreground.docId : null;
  const focusedTab = focusedDocId === null ? null : tabs.find(tab => tab.doc_id === focusedDocId) ?? null;
  const focusedDirectoryViewId = foreground?.kind === 'directory' ? foreground.viewId : null;
  const focusedDirectoryTab = directoryTabs.find(tab => tab.viewId === focusedDirectoryViewId) ?? null;
  const primaryDocId = activeDirectoryTab ? null : activeDocId;
  const activeLocation = focusedTab
    ? formatResourceUriLocation(focusedTab.uri, focusedTab.metadata.title)
    : null;
  const activeLocaleEntry =
    defaultManifest.locales.find((l) => l.code === locale) ?? defaultManifest.locales[0];

  const [paletteOpen, setPaletteOpen] = useState<boolean>(false);
  const needsQuickAccess = paletteOpen || activeDirectoryTab !== null || secondaryDirectoryViewId !== null;
  useEffect(() => {
    if (needsQuickAccess) void loadQuickAccess();
  }, [needsQuickAccess]);
  // EXP-12 explicit split target chooser (directory URI awaiting a pane).
  const [splitChooserUri, setSplitChooserUri] = useState<string | null>(null);
  const closeSplitChooser = useCallback(() => setSplitChooserUri(null), []);
  const [entitlementOpen, setEntitlementOpen] = useState<boolean>(false);
  const [shortcutsOpen, setShortcutsOpen] = useState<boolean>(false);
  const [aboutOpen, setAboutOpen] = useState<boolean>(false);
  const [fileMenuOpen, setFileMenuOpen] = useState<boolean>(false);
  const [viewMenuOpen, setViewMenuOpen] = useState<boolean>(false);
  const [helpMenuOpen, setHelpMenuOpen] = useState<boolean>(false);
  const [recentSubmenuOpen, setRecentSubmenuOpen] = useState<boolean>(false);
  const [tabMenuOpen, setTabMenuOpen] = useState<boolean>(false);
  useEffect(() => {
    if (tabMenuOpen && !tabs.length && !directoryTabs.length) setTabMenuOpen(false);
  }, [tabMenuOpen, tabs.length, directoryTabs.length]);
  const [pathCopied, setPathCopied] = useState<boolean>(false);
  const pathCopiedTimerRef = useRef<number | null>(null);
  const [pasteNotice, setPasteNotice] = useState<'too_large' | 'unsupported' | 'failed' | null>(
    null,
  );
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
  const [updatePrefs, setUpdatePrefs] = useState<UpdateCheckPrefs>(DEFAULT_UPDATE_CHECK_PREFS);
  const [updatePrefsLoaded, setUpdatePrefsLoaded] = useState<boolean>(false);
  const [updateCheckStatus, setUpdateCheckStatus] = useState<UpdateCheckViewStatus>('idle');
  const [updateChecking, setUpdateChecking] = useState<boolean>(false);
  const [updateToastDismissed, setUpdateToastDismissed] = useState<boolean>(false);
  const [homeUpdateDismissed, setHomeUpdateDismissed] = useState<boolean>(false);
  const updatePrefsRef = useRef<UpdateCheckPrefs>(DEFAULT_UPDATE_CHECK_PREFS);
  updatePrefsRef.current = updatePrefs;
  const updateWritesRef = useRef<Promise<void>>(Promise.resolve());
  const updateInFlightRef = useRef<Promise<void> | null>(null);
  const autoUpdateFailedDateRef = useRef<string | null>(null);
  const updateUnsupportedRef = useRef<boolean>(false);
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
  const openManyRef = useRef<typeof handleOpenMany>(async () => false);
  const pickFilesRef = useRef<() => Promise<void>>(async () => {});
  const showShellToastRef = useRef<(message: string) => void>(() => {});
  const pickerPendingRef = useRef(false);
  const closeTabRef = useRef<(docId: number) => Promise<void>>(async () => {});
  const [editingSessions, setEditingSessions] = useState<
    Record<number, EditorSessionSnapshot & { initialDirty?: boolean }>
  >({});
  const editingSessionsRef = useRef(editingSessions);
  editingSessionsRef.current = editingSessions;
  const [editorJumpRequests, setEditorJumpRequests] = useState<
    Record<number, { line: number; seq: number }>
  >({});
  const openUriRef = useRef<(uri: string, fragment?: string | null) => Promise<boolean>>(
    async () => false,
  );
  const nextDraftDocIdRef = useRef(-100_000);
  const [dirtyPrompt, setDirtyPrompt] = useState<{
    entries: DirtyViewSummary[];
    reason: DirtyCloseReason;
    resolve: (action: DirtyCloseAction) => void;
  } | null>(null);
  const [recoveries, setRecoveries] = useState<EditorRecoveryItem[]>([]);
  const dirtyViewIds = useSyncExternalStore(subscribeDirtyGuards, getDirtyViewIdsSnapshot);
  const viewBindings = useAppStore((s) => s.viewBindings);
  const dirtyDocIds = useMemo(() => {
    const out = new Set<number>();
    if (dirtyViewIds.size === 0) return out;
    for (const [docIdStr, binding] of Object.entries(viewBindings)) {
      if (dirtyViewIds.has(binding.viewId)) out.add(Number(docIdStr));
    }
    return out;
  }, [dirtyViewIds, viewBindings]);
  const explorerPreviewRef = useRef<(uri: string) => Promise<void>>(async () => {});
  const explorerPreviewSeqRef = useRef(0);
  const reopenClosedTabRef = useRef<() => Promise<void>>(async () => {});
  const reloadTabRef = useRef<(docId: number) => Promise<boolean>>(async () => false);
  const returnToFolderRef = useRef<() => boolean>(() => false);
  const reloadingDocIdsRef = useRef<Set<number>>(new Set());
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
    return JSON.stringify([tabs.map(tab => tab.uri), tabs.find(tab => tab.doc_id === activeDocId)?.uri ?? null, pinnedUris]);
  }, []);
  const suppressLateEdit = useCallback((policy: Promise<HistoryState>) => {
    if (clearedSessionKeyRef.current !== null && !history.isCurrent(policy)) {
      clearedSessionKeyRef.current = currentWorkspaceKey();
    }
  }, [currentWorkspaceKey, history]);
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
      if (pathCopiedTimerRef.current !== null) window.clearTimeout(pathCopiedTimerRef.current);
      if (shellToastTimerRef.current !== null) window.clearTimeout(shellToastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    return subscribeNotesToast((payload) => {
      showShellToastRef.current(t(payload.messageKey));
    });
  }, [t]);

  useEffect(() => {
    setDirtyPromptResolver(
      (entries, reason) =>
        new Promise<DirtyCloseAction>((resolve) => {
          setDirtyPrompt({ entries, reason, resolve });
        }),
    );
    return () => setDirtyPromptResolver(null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void editorClient
        .listRecoveries()
        .then((items) => {
          if (!cancelled && items.length > 0) setRecoveries(items);
        })
        .catch(() => {});
    }, 1500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  const isDraftTab = (tab: DocOpenResponse | undefined | null): boolean =>
    Boolean(tab && (tab.viewer_kind === 'editor_draft' || tab.uri.startsWith('draft://')));

  const isCanvasTab = (tab: DocOpenResponse | undefined | null): boolean =>
    Boolean(tab && (tab.viewer_kind === 'canvas_page' || tab.uri.startsWith('note://')));

  const mapTextEncodingToEditor = (enc?: string): EditorEncoding | null => {
    if (!enc) return null;
    const norm = enc.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (norm === 'UTF8BOM') return 'utf8_bom';
    if (norm === 'GB18030' || norm === 'GBK' || norm === 'GB2312') return 'gb18030';
    if (norm === 'UTF16LE') return 'utf16_le';
    if (norm === 'UTF16BE') return 'utf16_be';
    if (norm === 'UTF8') return 'utf8';
    return null;
  };

  const handleRequestEdit = useCallback(
    async (tab: DocOpenResponse, ctx?: { line?: number; encoding?: string }) => {
      if (editingSessionsRef.current[tab.doc_id]) return;
      try {
        const snap = await editorClient.openFile({
          uri: tab.uri,
          preferredEncoding: mapTextEncodingToEditor(ctx?.encoding),
          initialLine: ctx?.line ?? null,
        });
        const viewId = useAppStore.getState().viewBindings[tab.doc_id]?.viewId ?? `doc-${tab.doc_id}`;
        initEditorSessionCache({
          viewId,
          docId: tab.doc_id,
          draftId: snap.draft_id,
          uri: snap.uri,
          title: snap.title,
          content: snap.content,
          encoding: snap.encoding,
          lineEnding: snap.line_ending,
          dirty: false,
          missing: false,
          savedAny: false,
          wordWrap: false,
          fontSize: 13,
          mdPreviewOpen: false,
          autoSave: false,
        });
        setEditingSessions((prev) => ({ ...prev, [tab.doc_id]: snap }));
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
    [],
  );

  const handleExitEditMode = useCallback(async (docId: number, saved: boolean, line?: number) => {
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
    setEditingSessions((prev) => {
      const next = { ...prev };
      delete next[docId];
      return next;
    });
    if (typeof line === 'number' && line > 1 && existingTab?.uri.startsWith('file:')) {
      publishViewerJump({ kind: 'text_line', uri: existingTab.uri, line });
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
  }, []);

  const handleNewDraft = useCallback(
    async (recovery?: EditorRecoveryItem) => {
      try {
        const snap = await editorClient.createDraft({
          title: recovery?.title ?? t('editor.untitled'),
          initialText: recovery?.content ?? '',
          encoding: recovery?.encoding ?? 'utf8',
          lineEnding: recovery?.line_ending ?? 'lf',
          uri: recovery?.uri ?? null,
          recoveryDraftId: recovery?.draft_id ?? null,
        });
        if (recovery) {
          // Keep the on-disk .wal until the user saves or explicitly discards it.
          setRecoveries((prev) => prev.filter((item) => item.draft_id !== recovery.draft_id));
        }
        const draftDocId = nextDraftDocIdRef.current;
        nextDraftDocIdRef.current -= 1;
        const draftTab: DocOpenResponse = {
          doc_id: draftDocId,
          file_id: `draft:${snap.draft_id}`,
          uri: snap.uri ?? `draft://${snap.draft_id}`,
          viewer_kind: 'editor_draft',
          capabilities: {
            read: true,
            search: true,
            outline: false,
            text_extract: true,
            edit: true,
            export: false,
          },
          metadata: {
            title: snap.title,
            mime_or_ext: 'txt',
            size_bytes: snap.size_bytes,
          },
          fast_fingerprint: '',
          canonical_key: null,
          identity_verified: false,
          last_anchor: null,
          zoom_scale: 1,
          view_state: null,
          open_ms: 0,
        };
        setEditingSessions((prev) => ({
          ...prev,
          [draftDocId]: {
            ...snap,
            initialDirty: Boolean(recovery),
          },
        }));
        openTab(draftTab, { activate: true, allowDuplicate: true });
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
          dirty: Boolean(recovery),
          missing: false,
          savedAny: false,
          wordWrap: false,
          fontSize: 13,
          mdPreviewOpen: false,
          autoSave: false,
        });
      } catch (err) {
        setLastError(normalizeAppError(err));
      }
    },
    [openTab, t],
  );

  const handleOpenNotesCanvas = useCallback(
    (initialPageId?: string, opts?: { forceNewTab?: boolean }) => {
      if (!opts?.forceNewTab) {
        const existing = useAppStore
          .getState()
          .tabs.find((tb) =>
            isCanvasTab(tb) &&
            (!initialPageId || tb.uri === `note://${initialPageId}` || tb.uri === 'note://workspace'),
          );
        if (existing) {
          if (initialPageId && existing.uri !== `note://${initialPageId}`) {
            useAppStore.setState((st) => ({
              tabs: st.tabs.map((tb) =>
                tb.doc_id === existing.doc_id ? { ...tb, uri: `note://${initialPageId}` } : tb,
              ),
            }));
          }
          useAppStore.getState().selectTab(existing.doc_id);
          return;
        }
      }
      const canvasDocId = nextDraftDocIdRef.current;
      nextDraftDocIdRef.current -= 1;
      const canvasTab: DocOpenResponse = {
        doc_id: canvasDocId,
        file_id: initialPageId ? `note:${initialPageId}` : `note:workspace:${canvasDocId}`,
        uri: initialPageId ? `note://${initialPageId}` : 'note://workspace',
        viewer_kind: 'canvas_page',
        capabilities: {
          read: true,
          search: true,
          outline: false,
          text_extract: false,
          edit: true,
          export: false,
        },
        metadata: {
          title: t('notes.open_canvas'),
          mime_or_ext: 'ovnote',
          size_bytes: 0,
        },
        fast_fingerprint: '',
        canonical_key: null,
        identity_verified: false,
        last_anchor: null,
        zoom_scale: 1,
        view_state: null,
        open_ms: 0,
      };
      openTab(canvasTab, { activate: true, allowDuplicate: Boolean(opts?.forceNewTab) });
    },
    [openTab, t],
  );

  const persistWorkspaceSession = useCallback(async () => {
    if (!restoreSessionRef.current || !sessionHydratedRef.current) return;
    const state = useAppStore.getState();
    const isDraftOnlyTab = (tb: DocOpenResponse) =>
      tb.viewer_kind === 'editor_draft' || tb.uri.startsWith('draft://');
    const open_uris = state.tabs
      .filter((tb) => !isPreviewTab(tb) && !isDraftOnlyTab(tb))
      .map((tb) => tb.uri)
      .filter((u) => !isEphemeralUri(u) && !u.startsWith('draft://'));
    const activeTab = state.tabs.find((tb) => tb.doc_id === state.activeDocId);
    const activeCandidate =
      activeTab && !isPreviewTab(activeTab) && !isDraftOnlyTab(activeTab)
        ? activeTab.uri
        : null;
    const active_uri =
      activeCandidate && !isEphemeralUri(activeCandidate) && !activeCandidate.startsWith('draft://')
        ? activeCandidate
        : null;
    // One entry per pinned instance (WS-04); preview/ephemeral/draft instances excluded.
    const pinned_uris = state.tabs
      .filter(
        (tb) =>
          state.pinnedDocIds.includes(tb.doc_id) &&
          !isPreviewTab(tb) &&
          !isDraftOnlyTab(tb) &&
          !isEphemeralUri(tb.uri) &&
          !tb.uri.startsWith('draft://'),
      )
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
    if (clearedSessionKeyRef.current === JSON.stringify([open_uris, active_uri, pinned_uris])) return;
    clearedSessionKeyRef.current = null;
    await history.save(payload);
  }, [history]);

  const reloadTabForMonitor = useCallback(
    (docId: number) => reloadTabRef.current(docId),
    [],
  );
  const visibleTabs = [activeDirectoryTab ? null : activeTab, secondaryTab].filter(
    (tab): tab is DocOpenResponse =>
      tab !== null && tab.doc_id > 0 && !editingSessions[tab.doc_id] && !isDraftTab(tab),
  );
  const {
    notices: externalChangeNotices,
    reloadingDocIds: externalChangeReloadingDocIds,
    ignoreNotice: ignoreExternalChange,
    reloadFromNotice: reloadExternalChange,
  } = useExternalChangeMonitor({
    activeDocId: focusedDocId,
    activeTab: focusedTab,
    visibleTabs,
    tabs,
    trayHibernated,
    hibernatedDocIds,
    onReloadTab: reloadTabForMonitor,
  });

  const publishHistory = useCallback((state: HistoryState) => {
    recordRecentRef.current = state.record_recent_files;
    restoreSessionRef.current = state.restore_session;
    setRecordRecentFiles(state.record_recent_files);
    setRestoreSession(state.restore_session);
    if (!state.record_recent_files) {
      setRecentFiles([]);
      clearClosedTabs();
    }
  }, [clearClosedTabs, setRecentFiles]);

  // Callbacks of the active viewer: stable, so the memoized host skips the viewer when only the
  // shell re-renders; they call the handlers of the latest render.
  const viewerHandlersRef = useRef({
    handleOpenUri: handleOpenLinkedUri,
    handleRevealInFolder,
    handleReplaceTabUri,
    handleReloadTab,
    handleCloseTab,
    handleOpenWithDefaultApp,
  });
  viewerHandlersRef.current = {
    handleOpenUri: handleOpenLinkedUri,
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
    if (!initialLocale) setLocale(i18n.language);
    let cancelled = false;
    let externalUriBatch: string[] = [];
    let externalPolicy: Promise<HistoryState> | undefined;
    let externalUriTimer: number | null = null;
    const unlisteners: Array<() => void> = [];

    const flushExternalUriBatch = () => {
      if (externalUriTimer !== null) {
        window.clearTimeout(externalUriTimer);
        externalUriTimer = null;
      }
      const batch = externalUriBatch;
      const policy = externalPolicy;
      externalPolicy = undefined;
      externalUriBatch = [];
      if (cancelled || batch.length === 0) return;
      void openManyRef.current(batch, policy);
    };

    // Startup order: (1) event listeners, so a second-instance open, drag-drop
    // or close request can never arrive before anyone is listening (the Rust
    // shell also queues external URIs until the launch files are taken);
    // (2) the launch files, opened as soon as they are known; (3) session
    // restore under a total time budget; (4) non-core state (recent list,
    // entitlement, ads, hotkey status) whenever it lands. No step waits on a
    // slower, less important one.
    async function bootstrap() {
      const startupRecent = historyGeneration.current;
      const startupRestore = restoreGeneration.current;
      const restoreExpired = () => cancelled || startupRestore !== restoreGeneration.current;
      const launchPolicy = history.capture();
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
            if (cancelled) return;
            if (evt.event === 'hash_computed') {
              useAppStore.getState().confirmIdentity(evt);
            } else if (evt.event === 'resource_mutated') {
              const impact = useAppStore.getState().applyResourceMutation(evt);
              for (const docId of impact.deletedDocIds) {
                notifySourceChangedBlocked(docId, 'missing');
              }
              publishResourceMutated(evt);
            } else if (evt.event === 'file_op_progress') {
              publishFileOpProgress(evt);
            }
          }),
        ),
        register(
          engineClient.onOpenExternalUri((uri) => {
            if (cancelled || !uri) return;
            const policy = history.capture();
            if (externalPolicy && externalPolicy !== policy) flushExternalUriBatch();
            externalPolicy = policy;
            externalUriBatch.push(uri);
            if (externalUriTimer === null) {
              externalUriTimer = window.setTimeout(flushExternalUriBatch, EXTERNAL_URI_BATCH_MS);
            }
          }),
        ),
        register(
          engineClient.onExplorerPreviewUri((uri) => {
            if (cancelled || !uri) return;
            void explorerPreviewRef.current(uri);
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
        register(
          engineClient.onHandoffCommitted((handoff) => {
            if (cancelled || handoff.source_window_id !== windowLaunchCtx.windowId) return;
            if (!defaultWindowHandoffGuard.acceptRemoteHandoff(
              handoff.tab_key,
              handoff.target_window_id,
              handoff.epoch,
            )) return;
            // Ownership transferred to the target window; drop local tab without closing doc_id.
            useAppStore.getState().closeTab(handoff.doc_id);
          }),
        ),
      ]);
      if (cancelled) return;
      markBootStage('listeners_ready');

      // Subscribe before taking snapshots: an early event is recoverable, a later one
      // wins over a pending query. Only accepted live bindings need a lookup.
      function checkBindings(state: ReturnType<typeof useAppStore.getState>, previous?: typeof state) {
        if (previous && previous.hibernatedDocIds === state.hibernatedDocIds &&
            sameShellTabs(previous.tabs, state.tabs)) return;
        const existing = new Set(previous?.tabs.map(tab => tab.doc_id));
        for (const id of previous?.hibernatedDocIds ?? []) existing.delete(id);
        const dormant = new Set(state.hibernatedDocIds);
        for (const {doc_id, identity_verified} of state.tabs) {
          if (doc_id <= 0 || identity_verified || existing.has(doc_id) || dormant.has(doc_id)) continue;
          void engineClient.docGetIdentity(doc_id).then(identity => {
            if (!cancelled && identity?.doc_id === doc_id) useAppStore.getState().confirmIdentity(identity);
          }).catch(() => {}); // HashComputed can still finish the confirmation.
        }
      }
      unlisteners.push(useAppStore.subscribe(checkBindings));
      checkBindings(useAppStore.getState());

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
      const launchUrisPromise = isSecondaryWindow
        ? Promise.resolve([] as string[])
        : readLaunchUris();

      // Critical preferences apply individually as they land; none of them
      // gates opening the launch files.
      const pref = (key: string) => settled(engineClient.prefsGet(key), null);
      // The native window has already resolved these before first paint. Older shells and
      // failed native reads fall back independently, without reapplying a valid snapshot.
      if (!initialThemePref) {
        void pref('theme').then((savedTheme) => {
          if (!cancelled && typeof savedTheme === 'string' && THEME_PREFS.includes(savedTheme as ThemePreference)) {
            setThemePreference(savedTheme as ThemePreference);
          }
        });
      }
      const localeDone = initialLocale ? Promise.resolve() : pref('locale').then(async (savedLocale) => {
        if (
          !cancelled &&
          typeof savedLocale === 'string' &&
          savedLocale !== i18n.language &&
          defaultManifest.locales.some((l) => l.code === savedLocale)
        ) {
          try {
            await i18n.changeLanguage(savedLocale);
            if (cancelled) return;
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
      const policyDone = settled(launchPolicy, null).then((policy) => {
        if (!cancelled && startupRecent === historyGeneration.current && !restoreExpired()) {
          if (policy) publishHistory(policy);
          else {
            recordRecentRef.current = restoreSessionRef.current = false;
            setRecordRecentFiles(false);
            setRestoreSession(false);
            setRecentFiles([]);
          }
        }
        return policy;
      });
      const sessionDone = isSecondaryWindow ? null : pref('workspace_session');
      void pref('default_fit_mode').then((saved) => {
        if (
          !cancelled &&
          (saved === 'auto' || saved === 'fit_width' || saved === 'fit_page' || saved === 'actual_size')
        ) {
          setDefaultFitMode(saved);
        }
      });
      void pref(UPDATE_CHECK_PREF_KEY).then((saved) => {
        if (cancelled) return;
        const parsed = parseUpdateCheckPrefs(saved);
        updatePrefsRef.current = parsed;
        setUpdatePrefs(parsed);
        const currentVer = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';
        if (getAvailableUpdate(parsed, currentVer, { includeIgnored: true })) {
          setUpdateCheckStatus('available');
        }
        setUpdatePrefsLoaded(true);
      });
      void pref('pdf.lossless_render').then((saved) => {
        if (!cancelled && typeof saved === 'boolean') setPdfLosslessRender(saved);
      });
      if (isTauriRuntime()) {
        const refreshFavorites = () => {
          void syncHomeFavorites(engineClient, (items) => {
            if (!cancelled) setFavorites(items);
          }).catch((err) => {
            if (!cancelled) setLastError(normalizeAppError(err));
          });
        };
        refreshFavorites();
        window.addEventListener('focus', refreshFavorites);
        unlisteners.push(() => window.removeEventListener('focus', refreshFavorites));
      }
      const initialWrites = shortcutWrites.current;
      void pref(CUSTOM_SHORTCUTS_PREF_KEY).then((saved) => {
        if (!cancelled && saved !== null && shortcutWrites.current === initialWrites) {
          setShortcutOverrides(parseShortcutOverrides(saved));
        }
      });
      void pref('reader_toc_side').then((saved) => {
        if (!cancelled) setTocSide(saved === 'right' ? 'right' : 'left');
      });

      // The tray icon may appear once the saved language is active for its
      // menu and the close preference is known.
      void Promise.all([localeDone, closeToTrayDone]).then(() => {
        if (!cancelled) setTrayReady(true);
      });

      // Launch files first: the first one opens immediately, the rest in
      // parallel, with a single recent-list refresh for the batch.
      // Detached secondary windows accept their handed-off tab instead of stealing launch files.
      let launchOpened = false;
      if (windowLaunchCtx.handoffToken) {
        const token = windowLaunchCtx.handoffToken;
        let provisionalId: number | undefined;
        try {
          const raw = await engineClient.windowTakeHandoffPayload(token);
          if (!raw || cancelled) throw new Error('handoff_unavailable');
          const { tab, viewId, pinned } = JSON.parse(raw) as {
            tab: DocOpenResponse; viewId: string; pinned: boolean;
          };
          if (!Number.isSafeInteger(tab?.doc_id) || tab.doc_id <= 0 || !tab.uri || !viewId ||
              !openTab(tab, { activate: true, viewId })) throw new Error('invalid_handoff');
          provisionalId = tab.doc_id;
          const accepted = await engineClient.windowAcceptHandoff(token, windowLaunchCtx.windowId);
          provisionalId = undefined;
          defaultWindowHandoffGuard.claim(accepted.tab_key, windowLaunchCtx.windowId, accepted.epoch);
          if (pinned && !useAppStore.getState().pinnedDocIds.includes(tab.doc_id)) togglePinTab(tab.doc_id);
          launchOpened = true;
        } catch {
          if (provisionalId !== undefined) useAppStore.getState().closeTab(provisionalId);
          await engineClient.windowRollbackHandoff(token).catch(() => {});
          return;
        }
      }
      const launchUris = isSecondaryWindow ? [] : await launchUrisPromise;
      markBootStage('launch_uris_known');
      if (!cancelled && launchUris.length > 0) {
        // One generation-checked recent refresh covers both launch and restoration below.
        launchOpened = (await openManyRef.current(launchUris, launchPolicy, 'startup')) || launchOpened;
      }

      // Session restore, bounded: a vanished or stalled file cannot hold the
      // shell hostage; whatever does not open in time stays a dormant tab.
      const [policy, savedSession] = await Promise.all([
        policyDone,
        sessionDone,
      ]);
      if (!isSecondaryWindow && policy?.restore_session && !restoreExpired()) {
        const sessionObj =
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
        // WS-04: a repeated URI is a separate instance, so keep every
        // occurrence. All of them come back: the list is saved again below, so
        // leaving some out would lose them. Tabs not in front stay dormant.
        // Ephemeral memory resources exist exactly once and never duplicate.
        const restoreUris: string[] = [];
        const restoreCanvasUris: string[] = [];
        for (const raw of rawOpenUris) {
          if (typeof raw !== 'string' || raw.length === 0) continue;
          if (raw.startsWith('note://')) {
            if (!restoreCanvasUris.includes(raw)) restoreCanvasUris.push(raw);
            continue;
          }
          if (isEphemeralUri(raw) && restoreUris.includes(raw)) continue;
          restoreUris.push(raw);
        }
        for (const noteUri of restoreCanvasUris) {
          if (closedBeforeHydrationUrisRef.current.has(noteUri)) continue;
          const rawPageId = noteUri.slice('note://'.length);
          const pageId = rawPageId && rawPageId !== 'workspace' ? rawPageId : undefined;
          const canvasDocId = nextDraftDocIdRef.current;
          nextDraftDocIdRef.current -= 1;
          openTab(
            {
              doc_id: canvasDocId,
              file_id: pageId ? `note:${pageId}` : `note:workspace:${canvasDocId}`,
              uri: noteUri,
              viewer_kind: 'canvas_page',
              capabilities: { read: true, search: true, outline: false, text_extract: false, edit: true, export: false },
              metadata: { title: t('notes.open_canvas'), mime_or_ext: 'ovnote', size_bytes: 0 },
              fast_fingerprint: '',
              canonical_key: null,
              identity_verified: false,
              last_anchor: null,
              zoom_scale: 1,
              view_state: null,
              open_ms: 0,
            },
            { activate: activeSessionUri === noteUri, allowDuplicate: true },
          );
          if (rawPinnedUris.includes(noteUri)) {
            useAppStore.getState().togglePinTab(canvasDocId);
          }
        }
        const canonicalByUri = new Map<string, string>();
        if (restoreUris.length > 0) {
          // An already-open instance (e.g. the launch file) covers exactly
          // one snapshot occurrence; further occurrences are still missing
          // and must restore as additional instances.
          const uncovered = new Map<string, number>();
          for (const tb of useAppStore.getState().tabs) {
            uncovered.set(tb.uri, (uncovered.get(tb.uri) ?? 0) + 1);
          }
          const missingUris: string[] = [];
          for (const uri of restoreUris) {
            if (closedBeforeHydrationUrisRef.current.has(uri)) continue;
            const covered = uncovered.get(uri) ?? 0;
            if (covered > 0) uncovered.set(uri, covered - 1);
            else missingUris.push(uri);
          }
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
                const opened = await engineClient.docOpen(uri, {
                  recentEpoch: policy.recent_epoch, restoreEpoch: policy.restore_epoch,
                });
                if (!restoreExpired()) markDocOpenReady(opened, startPerf);
                return opened;
              },
              {
                isCancelled: restoreExpired,
                onLateOpened: (_uri, opened) => {
                  // Abandoned for exceeding its slice; close the orphan
                  // unless the user has since woken that tab for real.
                  if (!useAppStore.getState().tabs.some((tb) => tb.doc_id === opened.doc_id)) {
                    void engineClient.docClose(opened.doc_id).catch(() => {});
                  }
                },
              },
            );
            if (restoreExpired()) {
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
              // Instance-aware placement (WS-04): each snapshot occurrence
              // claims one already-live instance of its URI, the eagerly
              // opened candidate fills the first uncovered occurrence of its
              // URI, and every remaining occurrence becomes its own dormant
              // instance that wakes independently beside its siblings.
              const liveQueues = new Map<string, DocOpenResponse[]>();
              for (const tb of useAppStore.getState().tabs) {
                const queue = liveQueues.get(tb.uri);
                if (queue) queue.push(tb);
                else liveQueues.set(tb.uri, [tb]);
              }
              const orderedTabs: DocOpenResponse[] = [];
              const dormantIds: number[] = [];
              // Snapshot URI -> canonical URI once an instance resolves it, so
              // duplicate placeholders wake against the canonical URI too.
              let placedOpened = false;
              let openedConsumed = false;
              for (const uri of restoreUris) {
                if (result.failedUris.has(uri) || closedBeforeHydrationUrisRef.current.has(uri)) {
                  continue;
                }
                const liveForUri = liveQueues.get(uri)?.shift();
                if (liveForUri) {
                  canonicalByUri.set(uri, liveForUri.uri);
                  orderedTabs.push(liveForUri);
                  continue;
                }
                if (effectiveOpened && !openedConsumed && uri === result.openedUri) {
                  openedConsumed = true;
                  const liveByCanonical = liveQueues.get(effectiveOpened.uri)?.shift();
                  if (liveByCanonical) {
                    canonicalByUri.set(uri, liveByCanonical.uri);
                    orderedTabs.push(liveByCanonical);
                    if (effectiveOpened.doc_id !== liveByCanonical.doc_id) {
                      void engineClient.docClose(effectiveOpened.doc_id).catch(() => {});
                    }
                  } else {
                    canonicalByUri.set(uri, effectiveOpened.uri);
                    orderedTabs.push(effectiveOpened);
                    placedOpened = true;
                  }
                  continue;
                }
                const dormantId = allocateDormantDocId();
                dormantIds.push(dormantId);
                orderedTabs.push(
                  createDormantTabPlaceholder(canonicalByUri.get(uri) ?? uri, dormantId),
                );
              }
              if (effectiveOpened && !openedConsumed) {
                // Every occurrence was already covered live (e.g. the user
                // opened the file while the candidate was in flight): the
                // candidate session is surplus and must not leak.
                if (!orderedTabs.some((tb) => tb.doc_id === effectiveOpened.doc_id)) {
                  void engineClient.docClose(effectiveOpened.doc_id).catch(() => {});
                }
              }
              if (orderedTabs.length > 0) {
                // active_uri names the first matching instance, not a later
                // duplicate that happened to be the eagerly opened one.
                const activeCanonical = activeSessionUri
                  ? canonicalByUri.get(activeSessionUri)
                  : undefined;
                const activeTab =
                  orderedTabs.find(
                    (tb) => tb.uri === activeSessionUri || tb.uri === activeCanonical,
                  ) ??
                  (placedOpened && effectiveOpened ? effectiveOpened : orderedTabs[0]);
                const discardedIds = restoreSessionTabs(
                  orderedTabs,
                  activeTab.doc_id,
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
        if (!restoreExpired() && rawPinnedUris.length > 0) {
          const state = useAppStore.getState();
          const savedPins = rawPinnedUris
            .filter((uri) => restoreUris.includes(uri))
            .map((uri) => canonicalByUri.get(uri) ?? uri);
          const mergedCount = new Map<string, number>();
          for (const uri of savedPins) {
            mergedCount.set(uri, (mergedCount.get(uri) ?? 0) + 1);
          }
          // Preserve pins already present before hydration without double-counting
          // duplicate instances of the same URI.
          const existingCount = new Map<string, number>();
          for (const uri of state.pinnedUris) {
            existingCount.set(uri, (existingCount.get(uri) ?? 0) + 1);
          }
          const finalPins: string[] = [];
          const uris = new Set([...existingCount.keys(), ...mergedCount.keys()]);
          for (const uri of uris) {
            const count = Math.max(existingCount.get(uri) ?? 0, mergedCount.get(uri) ?? 0);
            for (let i = 0; i < count; i += 1) finalPins.push(uri);
          }
          setPinnedUris(finalPins);
        }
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
      // Non-core state, deferred until the shell is already usable.
      void policyDone.then(async (initial) => {
        if (!initial?.record_recent_files || cancelled || startupRecent !== historyGeneration.current) return;
        const generation = historyGeneration.current;
        const recent = await settled(engineClient.docListRecent(100), null);
        if (!cancelled && recent && recordRecentRef.current && generation === historyGeneration.current) {
          setRecentFiles(recent);
        }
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
    }

    void bootstrap().catch(() => {
      // Every step above is individually settled; this only guards the
      // sequencing itself so startup can never wedge half-hydrated.
      sessionHydratedRef.current = true;
      closePrefReadyRef.current?.resolve();
    });
    return () => {
      cancelled = true;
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
    pinnedDocIds,
  ]);
  useEffect(() => {
    if (!sessionHydratedRef.current || closingWindowRef.current) return;
    void persistWorkspaceSession().catch(() => {});
  }, [sessionKey, persistWorkspaceSession]);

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
        .windowUpdateDemand?.(windowLaunchCtx.windowId, targetFocus, visible)
        ?.catch(() => {});
    }
  }, [primaryDocId, secondaryDocId, focusedDocId, windowLaunchCtx.windowId]);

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

  // Viewers register fit actions for the Command Palette and menu placement. Track capability changes only
  // so the shell never re-renders on live zoom or viewport changes.
  const focusedDocIdRef = useRef(focusedDocId);
  focusedDocIdRef.current = focusedDocId;
  const fitSignatureRef = useRef('');
  useEffect(() => {
    let cancelled = false;
    let scheduled = false;
    const check = () => {
      scheduled = false;
      if (cancelled) return;
      const ctrl = getViewportFitController(focusedDocIdRef.current);
      const signature = ctrl
        ? [ctrl.fitWidth, ctrl.fitPage, ctrl.actualSize, ctrl.documentActionsInMenu, ctrl.zoomIn, ctrl.zoomOut, ctrl.resetZoom, ctrl.print, ctrl.openProperties].map(Boolean).join('|')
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
  }, [focusedDocId]);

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
      invokeViewportFitAction(focusedDocId, action);
      setViewMenuOpen(false);
    },
    [focusedDocId],
  );

  const activeFitCtrl = useMemo(
    () => {
      void fitRegistryVersion;
      return getViewportFitController(focusedDocId);
    },
    [focusedDocId, fitRegistryVersion],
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
        const reopened = await engineClient.docOpen(target.uri, { recentEpoch: (await policy).recent_epoch });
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

  // Home Ctrl+V temporary read-only preview (OPEN-02 / ADR-013).
  // Never intercepts inputs, textareas, contenteditable elements, or open dialogs.
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (focusedView(useAppStore.getState()) !== null) return;
      if (modalBlockingRef.current || isEditablePasteTarget(event.target)) return;
      const cd = event.clipboardData;
      if (!cd) return;

      const items = Array.from(cd.items ?? []);
      const imageItem = items.find((item) => item.kind === 'file' && item.type.startsWith('image/'));
      if (imageItem) {
        const fileName = imageFilenameForMime(imageItem.type);
        const file = imageItem.getAsFile();
        event.preventDefault();
        if (!fileName || !file || file.size === 0) {
          setPasteNotice('unsupported');
          return;
        }
        if (file.size > MAX_EPHEMERAL_IMAGE_BYTES) {
          setPasteNotice('too_large');
          return;
        }
        setPasteNotice(null);
        const startPerf = performance.now();
        void file
          .arrayBuffer()
          .then((buf) => engineClient.docOpenEphemeral(fileName, new Uint8Array(buf), true))
          .then((opened) => {
            if (openTab(opened, { activate: true })) {
              markDocOpenReady(opened, startPerf);
            } else {
              void engineClient.docClose(opened.doc_id).catch(() => {});
            }
          })
          .catch(() => setPasteNotice('failed'));
        return;
      }

      const plainText = cd.getData('text/plain');
      if (plainText) {
        event.preventDefault();
        const bytes = encodeClipboardText(plainText);
        if (!bytes) {
          setPasteNotice('too_large');
          return;
        }
        const fileName = detectTextPreviewFilename(plainText);
        setPasteNotice(null);
        const startPerf = performance.now();
        void engineClient
          .docOpenEphemeral(fileName, bytes, false)
          .then((opened) => {
            if (openTab(opened, { activate: true })) {
              markDocOpenReady(opened, startPerf);
            } else {
              void engineClient.docClose(opened.doc_id).catch(() => {});
            }
          })
          .catch(() => setPasteNotice('failed'));
        return;
      }

      event.preventDefault();
      setPasteNotice('unsupported');
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [openTab, markDocOpenReady]);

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
      if (id !== null && hibernatedDocIds.includes(id) && !wakeErrors[id]) void wakeTabIfHibernated(id);
    }
  }, [trayHibernated, primaryDocId, secondaryDocId, hibernatedDocIds, wakeErrors, wakeTabIfHibernated]);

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

  async function handleRemoveRecent(uri: string) {
    try {
      await engineClient.docRemoveRecent(uri);
      setRecentFiles(useAppStore.getState().recentFiles.filter((file) => file.local_uri !== uri));
    } catch (err) {
      setLastError(normalizeAppError(err));
    }
  }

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
              const inserted = openTab(opened, { activate: options.activate ?? true, source: options.source });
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
      const inserted = openTab(opened, { activate: options.activate ?? true, source: options.source });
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

  const persistFavorites = useCallback((change: FavoriteChange) => {
    void syncHomeFavorites(engineClient, setFavorites, change)
      .catch((err) => setLastError(normalizeAppError(err)));
  }, [setFavorites, setLastError]);

  const handleToggleFavoriteByInput = useCallback(
    (input: { uri: string; displayName?: string; ext?: string }) => {
      if (isEphemeralUri(input.uri)) return;
      if (useAppStore.getState().tabs.some((tb) => tb.uri === input.uri && isPreviewTab(tb))) return;
      if (!isTauriRuntime()) {
        toggleFavorite(input);
        return;
      }
      persistFavorites(favoriteUriSet.has(input.uri)
        ? { kind: 'remove', uri: input.uri }
        : { kind: 'add', ...input });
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

  async function handleOpenUri(uri: string, fragment?: string | null, source?: DocSource): Promise<boolean> {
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
      const target = state.tabs.find(t => state.viewBindings[t.doc_id]?.viewId === existingView);
      if (target) setDocSource(target.doc_id, source);
    }
    if (opened) await refreshRecentFiles();
    return opened;
  }

  /** EXP-15: two selected items side by side (two text files: a diff). Already
   *  open instances are reused, so no other tab loses its reading position. */
  async function handleCompareSelected(mode: CompareMode, [left, right]: [CompareTarget, CompareTarget]) {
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
      const preview = useAppStore.getState().tabs.find((tab) => tab.uri === uri && isPreviewTab(tab));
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
    const source = from?.kind === 'document' && !state.tabs.some(tb => tb.uri === uri)
      ? state.docSources[state.viewBindings[from.docId]?.viewId] : undefined;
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
      await closeOneTab(tab.doc_id);
    }
    if (seq !== explorerPreviewSeqRef.current) return;
    const opened = await openUriInternal(uri, { preview: true });
    if (opened && seq !== explorerPreviewSeqRef.current) {
      const stale = useAppStore
        .getState()
        .tabs.find((tb) => tb.uri === uri && isPreviewTab(tb));
      if (stale) await closeOneTab(stale.doc_id);
    }
  }
  explorerPreviewRef.current = handleExplorerPreview;

  async function closePreviewAndRestoreFocus(docId: number) {
    explorerPreviewSeqRef.current += 1;
    if (await closeOneTab(docId)) {
      await engineClient.explorerPreviewRestoreFocus().catch(() => false);
    }
  }

  /** Enter / formal open: preview becomes a regular tab (records history). */
  async function promotePreviewTab(docId: number, source?: DocSource) {
    const target = useAppStore.getState().tabs.find((tb) => tb.doc_id === docId);
    if (!target || !isPreviewTab(target)) return;
    explorerPreviewSeqRef.current += 1;
    if (!(await closeOneTab(docId))) return;
    const opened = await openUriInternal(target.uri, { source });
    if (opened) await refreshRecentFiles();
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
    if (firstTargetId !== null && !firstIsAlreadyLive && !wakingDocIdsRef.current.has(firstTargetId)) {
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
          const opened = await engineClient.docOpen(task.uri, { recentEpoch: (await batchHistory).recent_epoch });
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
  openManyRef.current = handleOpenMany;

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
    setFileContextMenu(null);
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
      if (!isPreviewTab(flushedTab) && shouldCarryOver && flushedViewerState && reopened.file_id !== flushedTab.file_id) {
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
      const editSession = editingSessionsRef.current[docId];
      if (editSession) {
        removeEditorSessionCache(editSession.draft_id);
        await editorClient.closeDraft(editSession.draft_id).catch(() => {});
        setEditingSessions((prev) => {
          const next = { ...prev };
          delete next[docId];
          return next;
        });
      }
      if (docId > 0 && !useAppStore.getState().hibernatedDocIds.includes(docId)) {
        if (!isPreviewTab(target) && !editSession) await flushViewerState(docId);
        try {
          await engineClient.docClose(docId);
        } catch (err) {
          setLastError({ ...normalizeAppError(err), uri: target.uri, docId, retryKind: 'close' });
          return false;
        }
      }
      if (!sessionHydratedRef.current && !isPreviewTab(target) && docId > 0) {
        closedBeforeHydrationUrisRef.current.add(target.uri);
      }
      if (docId > 0) {
        revokeRemoteImageConsent(docId);
        clearEpubSpineCache(docId);
        setWakeError(docId, null);
      }
      if (
        docId > 0 &&
        !isPreviewTab(target) &&
        !isDraftTab(target) &&
        !isEphemeralUri(target.uri) &&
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
    setFileMenuOpen(false);
    if (!recordRecentRef.current) return;
    const entry = popClosedTab();
    if (!entry) return;
    // Restores the closed instance's own position; a wasDuplicate entry
    // reopens beside the surviving instance instead of focusing it.
    await openDuplicateInstance(entry.uri, { carry: entry, allowDuplicate: entry.wasDuplicate });
  }

  async function handleCloseTabsToRight(docId: number) {
    setTabMenuOpen(false);
    setFileContextMenu(null);
    const order = displayViewOrder(useAppStore.getState());
    const at = order.findIndex((ref) => ref.kind === 'document' && ref.docId === docId);
    if (at >= 0) await closeViews(order.slice(at + 1));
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
        ref.kind === 'directory'
          ? ref.viewId
          : state.viewBindings[ref.docId]?.viewId,
      )
      .filter((id): id is string => Boolean(id));
    if (viewIdsToCheck.length > 0 && hasDirtyViews(viewIdsToCheck)) {
      if (!(await confirmCloseViews(viewIdsToCheck, 'tab'))) return;
    }
    for (const ref of closable) {
      if (ref.kind === 'directory') handleCloseDirectory(ref.viewId);
      else await closeOneTab(ref.docId);
    }
  }

  /** Without a document, keeps whatever is in front: a document or a folder. */
  async function handleCloseOtherTabs(docId?: number) {
    setTabMenuOpen(false);
    setFileContextMenu(null);
    const state = useAppStore.getState();
    const keep: ViewRef | null = docId === undefined ? focusedView(state) : { kind: 'document', docId };
    await closeViews(displayViewOrder(state).filter((ref) =>
      ref.kind === 'document'
        ? keep?.kind !== 'document' || ref.docId !== keep.docId
        : keep?.kind !== 'directory' || ref.viewId !== keep.viewId));
  }

  async function handleCloseAllTabs() {
    setTabMenuOpen(false);
    setFileContextMenu(null);
    await closeViews(displayViewOrder(useAppStore.getState()));
  }

  // Saves what the next start restores (viewer positions, open tabs). Bounded and tolerant of
  // errors: leaving must never wait on persistence.
  const saveStateBeforeLeaving = useCallback(async () => {
    await Promise.race([
      Promise.all([flushAllViewerStates(), persistWorkspaceSession().catch(() => {}), flushQuickAccess().catch(() => {})]),
      new Promise<void>((resolve) => window.setTimeout(resolve, 600)),
    ]);
  }, [persistWorkspaceSession]);

  /** Ends the app: tray "Quit", or the close button when it does not hide to the tray. */
  const handleAppQuit = useCallback(async () => {
    if (closingWindowRef.current) return;
    if (hasDirtyViews('all')) {
      // Disarm the native tray quit watchdog and surface the window so the user can decide.
      void engineClient.trayDeferQuit().catch(() => {});
      if (!(await confirmCloseViews('all', 'quit'))) return;
    }
    closingWindowRef.current = true;
    await saveStateBeforeLeaving();
    await engineClient.windowClose().catch(() => {
      closingWindowRef.current = false;
    });
  }, [saveStateBeforeLeaving]);
  handleAppQuitRef.current = handleAppQuit;

  const handleDetachTab = useCallback(
    async (docId: number) => {
      if (docId <= 0 || useAppStore.getState().hibernatedDocIds.includes(docId)) return;
      if (editingSessionsRef.current[docId]) {
        const viewId = useAppStore.getState().viewBindings[docId]?.viewId;
        if (viewId && hasDirtyViews([viewId])) {
          const res = await confirmCloseViewsDetailed([viewId], 'tab');
          if (!res.proceed) return;
        }
        await handleExitEditMode(docId, false);
      }
      await flushViewerState(docId);
      const state = useAppStore.getState();
      const targetTab = state.tabs.find((tb) => tb.doc_id === docId);
      if (!targetTab || state.hibernatedDocIds.includes(docId)) return;
      const tabKey = state.viewBindings[docId]?.viewId ?? `tab-${docId}`;
      try {
        const epoch = await engineClient.windowClaimTab(windowLaunchCtx.windowId, tabKey);
        if (!epoch) return;
        defaultWindowHandoffGuard.claim(tabKey, windowLaunchCtx.windowId, epoch);
        const pending = await engineClient.windowDetachTab(
          windowLaunchCtx.windowId,
          tabKey,
          docId,
          null,
          null,
          JSON.stringify({
            tab: { ...targetTab, view_state: state.viewerStates[docId] ?? targetTab.view_state },
            viewId: tabKey, pinned: state.pinnedDocIds.includes(targetTab.doc_id),
          }),
        );
        window.setTimeout(() => {
          void engineClient.windowRollbackHandoff(pending.token).catch(() => {});
        }, 15000);
      } catch (err) {
        // The source tab stays open and intact; say why nothing moved.
        setLastError({ ...normalizeAppError(err), uri: targetTab.uri, docId });
      }
    },
    [windowLaunchCtx.windowId, setLastError],
  );

  /** The close button, Alt+F4 and the taskbar: hide to the tray, or quit when that is off. */
  const handleWindowClose = useCallback(async () => {
    if (closingWindowRef.current) return;
    if (isSecondaryWindow) {
      if (hasDirtyViews('all') && !(await confirmCloseViews('all', 'window'))) return;
      closingWindowRef.current = true;
      await saveStateBeforeLeaving();
      await engineClient.windowClose().catch(() => {
        closingWindowRef.current = false;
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
      if (tb.doc_id <= 0 || isNonFileResourceUri(tb.uri) || editingSessionsRef.current[tb.doc_id]) {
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
    if (hasDirtyViews('all') && !(await confirmCloseViews('all', 'window'))) {
      setTrayHibernated(false);
      closingWindowRef.current = false;
      return;
    }
    setTrayHibernated(false);
    // No tray icon to come back from: close for real.
    await engineClient.windowClose().catch(() => {
      closingWindowRef.current = false;
    });
  }, [
    handleAppQuit,
    isSecondaryWindow,
    markDocHibernated,
    saveStateBeforeLeaving,
    setAlwaysOnTop,
    setTrayHibernated,
  ]);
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
    // A folder's preview pane offers the same file menu as an open document (EXP-34).
    const host = target ? topLevelHost(target) : null;
    const previewUri = (host instanceof Element ? host : host?.parentElement)
      ?.closest<HTMLElement>('[data-preview-uri]')?.dataset.previewUri;
    if (previewUri && !paletteOpen && !entitlementOpen) {
      openFileContextMenu(e, previewUri, null, viewerItems);
      return;
    }
    if (
      focusedTab &&
      !paletteOpen &&
      !entitlementOpen &&
      target &&
      // Content of a document frame belongs to the workspace that shows the frame.
      mainWorkspaceRef.current?.contains(topLevelHost(target))
    ) {
      openFileContextMenu(e, focusedTab.uri, focusedTab.doc_id, viewerItems);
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
        if (!mountedRef.current) return;
        setPathCopied(true);
        showShellToast(t('menu.path_copied'));
        if (pathCopiedTimerRef.current !== null) window.clearTimeout(pathCopiedTimerRef.current);
        pathCopiedTimerRef.current = window.setTimeout(() => {
          pathCopiedTimerRef.current = null;
          setPathCopied(false);
        }, 1400);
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

  pickFilesRef.current = handlePickFiles;
  closeTabRef.current = handleCloseTab;
  reopenClosedTabRef.current = handleReopenClosedTab;
  reloadTabRef.current = handleReloadTab;
  returnToFolderRef.current = handleReturnToFolder;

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
  showShellToastRef.current = showShellToast;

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

  const handleCloseDirectory = useCallback((viewId: string) => {
    const tab = useAppStore.getState().directoryTabs.find(tab => tab.viewId === viewId);
    if (!tab || tab.pinned) return;
    closeDirectoryTab(viewId);
    clearExplorerSessions(viewId, ({ snapshotId }) => {
      void explorerClient.snapshotClose(snapshotId).catch(() => {});
    });
    clearLoadedFiles(viewId);
  }, [closeDirectoryTab]);

  const recentTabsSwitcher = useRecentTabSwitcher();
  const recentTabsKeyHandler = recentTabsSwitcher.handleKey;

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
        if (!modalBlockingRef.current && recentTabsKeyHandler(e)) {
          e.preventDefault();
          setFileMenuOpen(false);
          setRecentSubmenuOpen(false);
          setViewMenuOpen(false);
          setHelpMenuOpen(false);
          setTabMenuOpen(false);
          return true;
        }
        if (ctx.isEditable && ((!ctx.mod && !e.altKey && !/^F\d+$/.test(e.key)) ||
          (ctx.mod && /^[acvxyz]$/i.test(e.key)) || e.key.startsWith('Arrow'))) return false;
        const state = useAppStore.getState();
        const overrides = state.shortcutOverrides;
        const target = focusedView(state);
        const selectView = (view: ViewRef) => {
          if (view.kind === 'directory') selectDirectoryTab(view.viewId);
          else selectTab(view.docId);
        };
        // OPEN-03 preview keys win over viewer Space/Enter handling.
        {
          const focused = target?.kind === 'document' && state.tabs.find(tb => tb.doc_id === target.docId);
          if (focused && isPreviewTab(focused)) {
            const action = previewKeyAction(e, {
              isEditable: ctx.isEditable,
              modalBlocking: modalBlockingRef.current,
            });
            if (action) {
              e.preventDefault();
              if (action === 'close') void closePreviewAndRestoreFocus(focused.doc_id);
              else void promotePreviewTab(focused.doc_id);
              return true;
            }
          }
        }
        if (ctx.mod && !e.altKey && !e.isComposing && e.key.toLowerCase() === 'n') {
          if (!e.shiftKey && ctx.isEditable) {
            const el = e.target as HTMLElement | null;
            const inEditor = Boolean(el?.closest?.('[data-testid="lightweight-text-editor"]'));
            if (!inEditor) return false;
          }
          if (e.shiftKey && target?.kind === 'directory') {
            // Let Explorer handle Ctrl+Shift+N as New Folder (OS muscle memory).
            return false;
          }
          e.preventDefault();
          if (e.shiftKey) handleOpenNotesCanvas();
          else void handleNewDraft();
          return true;
        }
        if (matchesActionShortcut(e, 'command_palette', overrides)) {
          e.preventDefault();
          setFileMenuOpen(false);
          setRecentSubmenuOpen(false);
          setViewMenuOpen(false);
          setHelpMenuOpen(false);
          setTabMenuOpen(false);
          setPaletteOpen((prev) => !prev);
          return true;
        }
        if (matchesActionShortcut(e, 'open_settings', overrides)) {
          e.preventDefault();
          setFileMenuOpen(false);
          setRecentSubmenuOpen(false);
          setViewMenuOpen(false);
          setHelpMenuOpen(false);
          setTabMenuOpen(false);
          setEntitlementOpen((prev) => !prev);
          return true;
        }
        if (matchesActionShortcut(e, 'open_file', overrides)) {
          e.preventDefault();
          if (!e.repeat) void pickFilesRef.current();
          return true;
        }
        if (matchesActionShortcut(e, 'close_tab', overrides)) {
          if (target) {
            e.preventDefault();
            if (target.kind === 'directory') handleCloseDirectory(target.viewId);
            else void closeTabRef.current(target.docId);
            return true;
          }
          return false;
        }
        if (matchesActionShortcut(e, 'reopen_closed_tab', overrides)) {
          e.preventDefault();
          void reopenClosedTabRef.current();
          return true;
        }
        if (matchesActionShortcut(e, 'return_to_folder', overrides)) {
          e.preventDefault();
          if (!e.repeat && !modalBlockingRef.current) returnToFolderRef.current();
          return true;
        }
        if (!ctx.isEditable && matchesActionShortcut(e, 'shortcuts_help', overrides)) {
          e.preventDefault();
          setFileMenuOpen(false);
          setRecentSubmenuOpen(false);
          setViewMenuOpen(false);
          setHelpMenuOpen(false);
          setTabMenuOpen(false);
          setShortcutsOpen((prev) => !prev);
          return true;
        }
        // Ctrl+PageUp/PageDown retain physical order; Ctrl+Tab is MRU.
        if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey &&
          (e.key === 'PageDown' || e.key === 'PageUp')) {
          const order = displayViewOrder(state);
          if (order.length > 1) {
            const curIdx = order.findIndex(view => view.kind === 'directory'
              ? target?.kind === 'directory' && view.viewId === target.viewId
              : target?.kind === 'document' && view.docId === target.docId);
            const step = e.key === 'PageUp' ? -1 : 1;
            e.preventDefault();
            selectView(order[((curIdx < 0 && step < 0 ? 0 : curIdx) + step + order.length) % order.length]);
            return true;
          }
          return false;
        }
        if (matchesActionShortcut(e, 'reload_tab', overrides) ||
          (target?.kind === 'directory' && e.key === 'F5' && !ctx.mod && !e.altKey && !e.shiftKey)) {
          e.preventDefault();
          if (target?.kind === 'directory') {
            collectViewCommands(target.viewId).find(cmd => cmd.id === 'explorer.refresh')?.run();
          } else if (target) {
            void reloadTabRef.current(target.docId);
          }
          return true;
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key >= '1' && e.key <= '9') {
          const idx = Number(e.key) - 1;
          const list = displayViewOrder(state);
          if (idx < list.length) {
            e.preventDefault();
            selectView(list[idx]);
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
          if (target?.kind === 'document' || state.zenMode) {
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
          if (focusedView(state)?.kind === 'document') {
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
  }, [selectTab, selectDirectoryTab, handleCloseDirectory, recentTabsKeyHandler]);

  // Startup trace. Effects run in declaration order, so the handlers above are already registered.
  useEffect(() => {
    markBootStage('keys_ready');
    markInteractiveAfterNextFrame();
  }, []);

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
          const opened = await engineClient.docOpen(nextUri, { recentEpoch: (await replaceHistory).recent_epoch });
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


  // Invalidate work at the click, before IPC can be delayed. A failed write and
  // a lost reply are distinguished by rereading the two committed epochs.
  async function changeHistory(change: HistoryChange) {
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
    if (result.committed && (change.kind === 'clear_all' || (change.kind === 'set_recording' && !change.enabled))) {
      // The palette also consumes recent directories while no ExplorerView is mounted.
      // Apply the committed epoch to the lazy store, retaining explicitly pinned folders.
      updateQuickAccess(current => pruneRecent(current, {
        privacy: !result.state.record_recent_files,
        epoch: result.state.recent_epoch,
      }));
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
      if (generation === historyGeneration.current && change.kind !== 'set_restore' && result.state.record_recent_files) {
        for (const entry of state.closedTabs) pushClosedTab(entry);
      }
    }
    if (generation === historyGeneration.current && (result.recovered || (change.kind === 'set_recording' && change.enabled))) {
      await refreshRecentFiles();
    }
    if (!result.committed) throw new Error('INTERNAL_ERROR');
    if (change.kind === 'set_restore' && change.enabled && restoration === restoreGeneration.current) {
      clearedSessionKeyRef.current = null;
      await persistWorkspaceSession();
    }
  }

  function handleClearRecentFiles() {
    return changeHistory({ kind: 'clear_all' });
  }

  function retryShellError(error: (typeof shellErrors)[number]) {
    dismissShellError(error.id);
    switch (error.retryKind) {
      case 'pick':
        void handlePickFiles();
        break;
      case 'pick_directory':
        void handlePickDirectory();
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
      setMenubarActiveIndex(nextIdx);
      if (openTopMenuName !== null) {
        setTopMenu(topMenuOrder[nextIdx]);
      } else {
        buttons[nextIdx]?.focus();
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setMenubarActiveIndex(index);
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

  const currentAppVersion = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';

  const commitUpdatePrefs = useCallback(
    (updater: (prev: UpdateCheckPrefs) => UpdateCheckPrefs): Promise<void> => {
      const next = updater(updatePrefsRef.current);
      updatePrefsRef.current = next;
      setUpdatePrefs(next);
      const write = updateWritesRef.current.then(() =>
        engineClient.prefsSet(UPDATE_CHECK_PREF_KEY, next),
      );
      updateWritesRef.current = write.catch(() => {});
      return write;
    },
    [],
  );

  const runUpdateCheck = useCallback(
    (options: { silent: boolean }): Promise<void> => {
      if (updateInFlightRef.current) {
        return updateInFlightRef.current;
      }
      if (!options.silent) {
        autoUpdateFailedDateRef.current = null;
      }
      setUpdateChecking(true);
      if (!options.silent) {
        setUpdateCheckStatus('checking');
      }
      const task = (async () => {
        try {
          const result = await engineClient.appCheckUpdate();
          if (result.status === 'unsupported') {
            updateUnsupportedRef.current = true;
            if (!options.silent) setUpdateCheckStatus('unsupported');
            return;
          }
          const now = new Date();
          const prevIgnored = updatePrefsRef.current.ignoredVersion;
          await commitUpdatePrefs((prev) => applyUpdateCheckResult(prev, result, now)).catch(
            () => {
              // Keep in-memory result for this session even if prefs write fails.
            },
          );
          if (result.status === 'update_available') {
            setUpdateCheckStatus('available');
            const remoteVer = result.latest_version
              ? normalizeVersionLabel(result.latest_version)
              : null;
            if (remoteVer && remoteVer !== prevIgnored) {
              setUpdateToastDismissed(false);
              setHomeUpdateDismissed(false);
            }
          } else {
            setUpdateCheckStatus('up_to_date');
          }
        } catch {
          if (options.silent) {
            autoUpdateFailedDateRef.current = formatLocalCalendarDate(new Date());
          } else {
            setUpdateCheckStatus('error');
          }
        } finally {
          setUpdateChecking(false);
          updateInFlightRef.current = null;
        }
      })();
      updateInFlightRef.current = task;
      return task;
    },
    [commitUpdatePrefs],
  );

  useEffect(() => {
    if (isSecondaryWindow || !updatePrefsLoaded || !updatePrefs.enabled || !isTauriRuntime()) {
      return undefined;
    }
    let cancelled = false;
    let startupTimer: number | null = null;
    let dailyTimer: number | null = null;

    const shouldAttemptAutoCheck = (now: Date): boolean =>
      shouldRunStartupCheck(updatePrefsRef.current, now) &&
      autoUpdateFailedDateRef.current !== formatLocalCalendarDate(now) &&
      !updateUnsupportedRef.current;

    const scheduleDaily = () => {
      if (cancelled || !updatePrefsRef.current.enabled || updateUnsupportedRef.current) return;
      const now = new Date();
      const today = formatLocalCalendarDate(now);
      const attemptedToday =
        updatePrefsRef.current.lastCheckedDate === today ||
        autoUpdateFailedDateRef.current === today;
      const delay = msUntilNextDailyCheck(
        attemptedToday
          ? { ...updatePrefsRef.current, lastCheckedDate: today }
          : updatePrefsRef.current,
        now,
        UPDATE_CHECK_DAILY_HOUR,
      );
      dailyTimer = window.setTimeout(() => {
        if (cancelled || !updatePrefsRef.current.enabled || updateUnsupportedRef.current) return;
        const tickNow = new Date();
        if (shouldAttemptAutoCheck(tickNow)) {
          void runUpdateCheck({ silent: true }).finally(() => {
            if (!cancelled) scheduleDaily();
          });
        } else {
          scheduleDaily();
        }
      }, Math.max(delay, 1_000));
    };

    startupTimer = window.setTimeout(() => {
      if (cancelled || !updatePrefsRef.current.enabled || updateUnsupportedRef.current) return;
      if (shouldAttemptAutoCheck(new Date())) {
        void runUpdateCheck({ silent: true }).finally(() => {
          if (!cancelled) scheduleDaily();
        });
      } else {
        scheduleDaily();
      }
    }, UPDATE_CHECK_INITIAL_DELAY_MS);

    return () => {
      cancelled = true;
      if (startupTimer !== null) window.clearTimeout(startupTimer);
      if (dailyTimer !== null) window.clearTimeout(dailyTimer);
    };
  }, [isSecondaryWindow, updatePrefsLoaded, updatePrefs.enabled, runUpdateCheck]);

  const handleToggleUpdateAutoCheck = useCallback(
    async (enabled: boolean) => {
      const prev = updatePrefsRef.current;
      try {
        await commitUpdatePrefs((cur) => ({ ...cur, enabled }));
      } catch (err) {
        updatePrefsRef.current = prev;
        setUpdatePrefs(prev);
        throw err;
      }
    },
    [commitUpdatePrefs],
  );

  const handleDownloadUpdate = useCallback(
    (url: string, version: string) => {
      const safeUrl = sanitizeReleaseUrl(url);
      void engineClient.openExternalUrl(safeUrl).catch(() => {});
      setUpdateToastDismissed(true);
      const normalized = normalizeVersionLabel(version);
      if (normalized) {
        void commitUpdatePrefs((prev) => ({
          ...prev,
          notifiedVersion: normalized,
        })).catch(() => {});
      }
    },
    [commitUpdatePrefs],
  );

  const handleDismissUpdateToast = useCallback(() => {
    setUpdateToastDismissed(true);
    const available = getAvailableUpdate(updatePrefsRef.current, currentAppVersion);
    if (available) {
      void commitUpdatePrefs((prev) => ({
        ...prev,
        notifiedVersion: available.version,
      })).catch(() => {});
    }
  }, [commitUpdatePrefs, currentAppVersion]);

  const handleIgnoreUpdateVersion = useCallback(
    (version: string) => {
      const normalized = normalizeVersionLabel(version);
      if (!normalized) return;
      setUpdateToastDismissed(true);
      setHomeUpdateDismissed(true);
      void commitUpdatePrefs((prev) => ({
        ...prev,
        ignoredVersion: normalized,
        notifiedVersion: normalized,
      })).catch(() => {});
    },
    [commitUpdatePrefs],
  );

  const availableUpdate = useMemo(
    () => getAvailableUpdate(updatePrefs, currentAppVersion),
    [updatePrefs, currentAppVersion],
  );
  const availableUpdateForAbout = useMemo(
    () => getAvailableUpdate(updatePrefs, currentAppVersion, { includeIgnored: true }),
    [updatePrefs, currentAppVersion],
  );
  const showUpdateToast = shouldShowUpdateToast(updatePrefs, currentAppVersion, {
    isPrimaryWindow: !isSecondaryWindow,
    zenMode,
    dismissedThisSession: updateToastDismissed,
  });
  const updateProps: AboutUpdateProps = useMemo(
    () => ({
      autoCheckEnabled: updatePrefs.enabled,
      onToggleAutoCheck: handleToggleUpdateAutoCheck,
      status: updateChecking
        ? 'checking'
        : updateCheckStatus === 'idle' && availableUpdateForAbout
          ? 'available'
          : updateCheckStatus,
      checking: updateChecking,
      lastCheckedDate: updatePrefs.lastCheckedDate,
      availableUpdate: availableUpdateForAbout,
      ignoredVersion: updatePrefs.ignoredVersion,
      onCheckNow: () => void runUpdateCheck({ silent: false }),
      onDownload: handleDownloadUpdate,
      onIgnoreVersion: handleIgnoreUpdateVersion,
      onOpenReleasesPage: () => {
        void engineClient.openExternalUrl(UPDATE_CHECK_RELEASES_FALLBACK_URL).catch(() => {});
      },
    }),
    [
      updatePrefs.enabled,
      updatePrefs.lastCheckedDate,
      updatePrefs.ignoredVersion,
      updateChecking,
      updateCheckStatus,
      availableUpdateForAbout,
      handleToggleUpdateAutoCheck,
      runUpdateCheck,
      handleDownloadUpdate,
      handleIgnoreUpdateVersion,
    ],
  );

  const showHomeAd = shouldShowAdSlot({
    tier: entitlement.tier,
    viewport: activeTab ? 'reading_viewport' : 'home_empty',
    elapsedSinceFirstFrameMs: adDelayElapsed ? adConfig.delay_ms : 0,
    consentGranted: adPrivacyConsent,
    config: adConfig,
  });

  // EXP-12 pane renderers: directory and document panes compose freely
  // (directory-directory, directory-document, document-directory).
  const renderExplorerPane = (
    tab: (typeof directoryTabs)[number],
    pane: 'primary' | 'secondary' = 'primary',
  ) => (
    <ExplorerView
      key={tab.viewId}
      viewId={tab.viewId}
      uri={tab.uri}
      locale={locale}
      isFocusedPane={!explorerSplit || focusedPane === pane}
      onNavigate={navigateDirectoryTab}
      lockedRootUri={tab.lockedRootUri ?? null}
      onOpenDirectory={(uri) => openDirectoryTab(uri)}
      onOpenInSplit={(uri) => setSplitChooserUri(uri)}
      onOpenWithDefaultApp={viewerCallbacks.onOpenWithDefaultApp}
      onCompareSelected={(mode, targets) => void handleCompareSelected(mode, targets)}
      locateKey={locateRequest?.viewId === tab.viewId ? locateRequest.key : null}
      locateSeq={locateRequest?.viewId === tab.viewId ? locateRequest.seq : 0}
      onOpenBackground={(uri, kind) => {
        if (kind === 'directory') openDirectoryTab(uri, { activate: false });
        else void openUriInternal(uri, { activate: false, source: { viewId: tab.viewId, uri: tab.uri } });
      }}
      onEditDocument={async (uri, source) => {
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
      }}
      onOpenDocument={async (uri, source, promotion) => {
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
      }}
    />
  );
  const renderEditingPane = (tabItem: DocOpenResponse, editSession: EditorSessionSnapshot & { initialDirty?: boolean }) => {
    const viewId = viewBindings[tabItem.doc_id]?.viewId ?? `doc-${tabItem.doc_id}`;
    return (
      <LazyLightweightEditor
        key={editSession.draft_id}
        viewId={viewId}
        docId={tabItem.doc_id}
        draftId={editSession.draft_id}
        initialUri={editSession.uri}
        initialTitle={editSession.title}
        initialContent={editSession.content}
        initialEncoding={editSession.encoding}
        initialLineEnding={editSession.line_ending}
        initialLine={editSession.initial_line}
        jumpLineRequest={editorJumpRequests[tabItem.doc_id] ?? null}
        initialDirty={editSession.initialDirty}
        onExitToReadOnly={
          tabItem.doc_id > 0 || tabItem.uri.startsWith('file:')
            ? (saved, line) => void handleExitEditMode(tabItem.doc_id, saved, line)
            : undefined
        }
        onReloadedSession={(fresh) => {
          const oldDraftId = editSession.draft_id;
          removeEditorSessionCache(oldDraftId);
          void editorClient.closeDraft(oldDraftId).catch(() => {});
          const curViewId =
            useAppStore.getState().viewBindings[tabItem.doc_id]?.viewId ??
            `doc-${tabItem.doc_id}`;
          initEditorSessionCache({
            viewId: curViewId,
            docId: tabItem.doc_id,
            draftId: fresh.draft_id,
            uri: fresh.uri,
            title: fresh.title,
            content: fresh.content,
            encoding: fresh.encoding,
            lineEnding: fresh.line_ending,
            dirty: false,
            missing: false,
            savedAny: false,
            wordWrap: false,
            fontSize: 13,
            mdPreviewOpen: false,
            autoSave: false,
          });
          setEditingSessions((prev) => ({
            ...prev,
            [tabItem.doc_id]: { ...fresh, initialDirty: false },
          }));
        }}
        onSavedUri={(nextUri, nextTitle, sizeBytes) => {
          updateEditorSessionCache(editSession.draft_id, {
            uri: nextUri,
            title: nextTitle,
            missing: false,
            dirty: false,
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
          // Promote a saved Ctrl+N draft (negative doc_id) into a real engine document
          // so Markdown relative images, File menu disk actions, and session restore work seamlessly.
          if (tabItem.doc_id < 0 && nextUri.startsWith('file:')) {
            const oldDocId = tabItem.doc_id;
            const draftId = editSession.draft_id;
            void engineClient
              .docOpen(nextUri)
              .then((opened) => {
                if (!useAppStore.getState().tabs.some((tb) => tb.doc_id === oldDocId)) {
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
                  useAppStore.getState().viewBindings[opened.doc_id]?.viewId ??
                  `doc-${opened.doc_id}`;
                rebindEditorSessionDoc(draftId, opened.doc_id, nextViewId);
                setEditingSessions((prev) => {
                  const next = { ...prev };
                  delete next[oldDocId];
                  next[opened.doc_id] = {
                    ...curEdit,
                    uri: opened.uri,
                    title: opened.metadata.title,
                    size_bytes: opened.metadata.size_bytes ?? sizeBytes,
                  };
                  return next;
                });
              })
              .catch(() => {});
          }
        }}
      />
    );
  };
  useEffect(() => {
    setActiveExplorerDirUri(focusedDirectoryTab?.uri ?? null);
  }, [focusedDirectoryTab?.uri]);

  openUriRef.current = handleOpenUri;

  const handleOpenUriForEdit = useCallback(
    async (uri: string, line?: number) => {
      await handleOpenUri(uri);
      const lower = uri.toLowerCase();
      const found = useAppStore
        .getState()
        .tabs.find((tb) => tb.uri === uri || (uri.startsWith('file:') && tb.uri.toLowerCase() === lower));
      if (!found || !isLightweightEditableExt(found.metadata.title)) return;
      if (editingSessionsRef.current[found.doc_id]) {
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
    [handleOpenUri, handleRequestEdit],
  );

  const handleJumpToCanvasRef = useCallback(
    (uri: string, anchorJson?: string | null) => {
      const target = parseAnchorJsonToJumpTarget(uri, anchorJson);
      if (target) {
        publishViewerJump(target);
      }
      void handleOpenUri(uri);
    },
    [handleOpenUri],
  );

  const renderDocPane = (tab: DocOpenResponse) => {
    if (tab.viewer_kind === 'canvas_page') {
      const viewId = viewBindings[tab.doc_id]?.viewId ?? `canvas-${tab.doc_id}`;
      const rawId = tab.uri.startsWith('note://') ? tab.uri.slice('note://'.length) : '';
      const initialPageId = rawId && rawId !== 'workspace' ? rawId : null;
      return (
        <LazyNotesCanvas
          key={viewId}
          viewId={viewId}
          docId={tab.doc_id}
          initialPageId={initialPageId}
          onOpenUri={viewerCallbacks.onOpenUri}
          onOpenWithDefaultApp={viewerCallbacks.onOpenWithDefaultApp}
          onLocateInExplorer={(uri) => locateInExplorer(uri)}
          onEditUri={(uri, line) => void handleOpenUriForEdit(uri, line)}
          onJumpToRef={handleJumpToCanvasRef}
          onOpenPageInNewTab={(pageId) => handleOpenNotesCanvas(pageId, { forceNewTab: true })}
          onPageTitleChange={(pageId, nextTitle) => {
            useAppStore.setState((st) => ({
              tabs: st.tabs.map((tb) =>
                tb.doc_id === tab.doc_id
                  ? {
                      ...tb,
                      uri: `note://${pageId}`,
                      metadata: { ...tb.metadata, title: nextTitle },
                    }
                  : tb,
              ),
            }));
          }}
        />
      );
    }
    const activeEdit = editingSessions[tab.doc_id];
    if (activeEdit) return renderEditingPane(tab, activeEdit);
    const ViewerComp = getViewerComponent(tab.viewer_kind);
    if (!ViewerComp || hibernatedDocIds.includes(tab.doc_id)) {
      return (
        <div className="flex min-w-0 flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
          {t('app.loading')}
        </div>
      );
    }
    const editCb =
      tab.viewer_kind === 'text' && !tab.preview && isLightweightEditableExt(tab.metadata.title)
        ? (ctx: { line?: number; encoding?: string }) => void handleRequestEdit(tab, ctx)
        : undefined;
    return (
      <ActiveViewerHost
        key={tab.doc_id}
        viewer={ViewerComp}
        tab={tab}
        onOpenUri={viewerCallbacks.onOpenUri}
        onRevealUri={viewerCallbacks.onRevealUri}
        onReplaceTabUri={viewerCallbacks.onReplaceTabUri}
        onReloadTab={viewerCallbacks.onReloadTab}
        onCloseTab={viewerCallbacks.onCloseTab}
        onOpenWithDefaultApp={viewerCallbacks.onOpenWithDefaultApp}
        onRequestEdit={editCb}
      />
    );
  };
  const explorerSplit =
    secondaryDirectoryTab !== null ||
    (activeDirectoryTab !== null && secondaryTab !== null);
  const splitActive = explorerSplit || secondaryTab !== null;
  const canSplitDocuments = !activeDirectoryTab && activeTab && tabs.length >= 2;
  const focusedDocSourceAlive = useAppStore(s =>
    !!focusedTab && !!s.docSources[s.viewBindings[focusedTab.doc_id]?.viewId]);
  const folderLabel = t(focusedDocSourceAlive ? 'explorer.return_to_source' : 'explorer.locate');
  useEffect(() => {
    if (!focusedDirectoryViewId) {
      setActiveKeyMode(null);
    }
  }, [focusedDirectoryViewId]);
  const primaryPaneTitle = activeDirectoryTab
    ? directoryDisplayName(activeDirectoryTab.uri, t('explorer.location_this_pc')) || t('explorer.directory')
    : (activeTab?.metadata.title ?? '');
  const secondaryPaneTitle = secondaryDirectoryTab
    ? directoryDisplayName(secondaryDirectoryTab.uri, t('explorer.location_this_pc')) || t('explorer.directory')
    : (secondaryTab?.metadata.title ?? '');

  return (
    <ShellSlotsProvider statusSlot={statusSlotEl}>
      <div
        onContextMenu={handleAppContextMenu}
        className="relative flex h-full flex-col overflow-hidden bg-[var(--ov-bg)] text-[var(--ov-fg)]"
      >
        {/* Merged Single-Row Title Bar: Brand + Menubar + Active Path/Drag + Quick Toolbar + Window Controls (36px; hidden in Zen Mode) */}
        <header
          data-testid="app-titlebar"
          className={`relative z-30 flex h-9 shrink-0 items-center gap-0.5 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-2 md:gap-1.5 ${
            zenMode ? 'hidden' : ''
          }`}
        >
          <div data-testid="common-menu-group" className="flex shrink-0 items-center gap-1">
            <span className="inline-flex shrink-0 items-center gap-1.5 pe-0.5 text-xs font-semibold tracking-tight text-[var(--ov-fg)]">
              <IconBrand size={16} className="shrink-0" />
              {!tabs.length && !directoryTabs.length && <span>{t('app.name')}</span>}
            </span>

            {/* Top-Level Application Menubar (File / View / Help) */}
            <ShellTopMenubar
              shortcutOverrides={shortcutOverrides}
              fileMenuOpen={fileMenuOpen}
              viewMenuOpen={viewMenuOpen}
              helpMenuOpen={helpMenuOpen}
              openTopMenuName={openTopMenuName}
              recentSubmenuOpen={recentSubmenuOpen}
              setRecentSubmenuOpen={setRecentSubmenuOpen}
              setTopMenu={setTopMenu}
              stepOpenTopMenu={stepOpenTopMenu}
              handleMenubarKeyDown={handleMenubarKeyDown}
              activeMenubarIndex={menubarActiveIndex}
              onMenubarFocusIndex={setMenubarActiveIndex}
              menubarButtonsRef={menubarButtonsRef}
              fileMenuWrapRef={fileMenuWrapRef}
              viewMenuWrapRef={viewMenuWrapRef}
              helpMenuWrapRef={helpMenuWrapRef}
              fileMenuRef={fileMenuRef}
              viewMenuRef={viewMenuRef}
              helpMenuRef={helpMenuRef}
              recentTriggerRef={recentTriggerRef}
              recentSubmenuRef={recentSubmenuRef}
              recordRecentFiles={recordRecentFiles}
              recentFiles={recentFilesMenu}
              closedTabUrisCount={closedTabs.length}
              tabs={tabs}
              directoryTabs={directoryTabs}
              viewOrder={viewOrder}
              activeTab={focusedTab}
              directoryActive={focusedDirectoryTab !== null}
              documentMenuController={activeFitCtrl ?? undefined}
              activeLocationFullPath={activeLocation?.fullPath ?? null}
              pinnedDocIds={pinnedDocIds}
              pathCopied={pathCopied}
              zenMode={zenMode}
              alwaysOnTop={alwaysOnTop}
              themePreference={themePreference}
              onPickFiles={() => void handlePickFiles()}
              onPickDirectory={() => void handlePickDirectory()}
              onNewDraft={() => void handleNewDraft()}
              onOpenNotesCanvas={() => handleOpenNotesCanvas()}
              onOpenUri={(uri) => void handleOpenUri(uri)}
              onClearRecentFiles={() =>
                void handleClearRecentFiles().catch((err) => setLastError(normalizeAppError(err)))
              }
              onReopenClosedTab={() => void handleReopenClosedTab()}
              onGoHome={() => selectTab(null)}
              onReloadTab={(docId) => void handleReloadTab(docId)}
              onRevealInFolder={(uri) => void handleRevealInFolder(uri)}
              onOpenWithDefaultApp={(uri) => void handleOpenWithDefaultApp(uri)}
              onCopyFilePath={(fullPath) => void handleCopyFilePath(fullPath)}
              onTogglePinTab={togglePinTab}
              onDuplicateTab={
                focusedTab && !isNonFileResourceUri(focusedTab.uri) && !isPreviewTab(focusedTab)
                  ? (docId) => void handleDuplicateTab(docId)
                  : undefined
              }
              onDuplicateInSplit={
                focusedTab && !isNonFileResourceUri(focusedTab.uri) && !isPreviewTab(focusedTab)
                  ? (docId) => void handleDuplicateTab(docId, true)
                  : undefined
              }
              onCloseTab={(docId) => void handleCloseTab(docId)}
              onCloseTabsToRight={(docId) => void handleCloseTabsToRight(docId)}
              onCloseOtherTabs={(docId) => void handleCloseOtherTabs(docId)}
              onCloseAllTabs={() => void handleCloseAllTabs()}
              onOpenSettings={() => setEntitlementOpen(true)}
              onQuit={() => void handleAppQuit()}
              onToggleZenMode={() => setZenMode(!zenMode)}
              onToggleAlwaysOnTop={() => void handleToggleAlwaysOnTop()}
              onThemeChange={handleThemeChange}
              onOpenShortcuts={() => setShortcutsOpen(true)}
              onOpenPalette={() => setPaletteOpen(true)}
              onOpenAbout={() => setAboutOpen(true)}
            />
          </div>

          <div className="ov-divider" />
          <div data-testid="shell-navigation" className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              data-testid="shell-previous-location-btn"
              title={t('explorer.previous_location')}
              aria-label={t('explorer.previous_location')}
              disabled={!hasPreviousLocation}
              onClick={() => goPreviousLocation()}
              className="ov-btn-ghost ov-shell-tool disabled:opacity-40"
            >
              <IconArrowLeft size={16} className="rtl:rotate-180" />
            </button>
            {(tabs.length > 0 || directoryTabs.length > 0) && (
              <button
                type="button"
                data-testid="shell-home-btn"
                title={t('app_shell.home_tooltip')}
                aria-label={t('app_shell.home_tooltip')}
                aria-current={foreground === null ? 'page' : undefined}
                onClick={() => selectTab(null)}
                className={`ov-btn-ghost ov-shell-tool ${foreground === null ? 'ov-btn-ghost-active' : ''}`}
              >
                <IconHome size={16} />
              </button>
            )}
            <button
              type="button"
              data-testid="shell-open-file-btn"
              title={`${t('toolbar.open_file')} (${getEffectiveShortcut('open_file', shortcutOverrides)})`}
              aria-label={t('toolbar.open_file')}
              onClick={() => void handlePickFiles()}
              className="ov-btn-ghost ov-shell-tool"
            >
              <IconFileOpen size={16} />
              <span className="hidden lg:inline">{t('toolbar.open_file')}</span>
            </button>
          </div>

          {/* Center: Active File Path (shrinks gracefully) + Window Drag Region */}
          <div className="flex h-full min-w-0 flex-1 items-center gap-1.5">
            {focusedDirectoryTab && (
              <span data-testid="titlebar-directory" className="min-w-0 truncate text-xs font-medium text-[var(--ov-fg)]">
                {focusedPane === 'secondary' ? secondaryPaneTitle : primaryPaneTitle}
              </span>
            )}
            {focusedTab && activeLocation && (
              <div
                onContextMenu={(e) => openFileContextMenu(e, focusedTab.uri, focusedTab.doc_id)}
                className="flex min-w-0 items-center gap-1.5 overflow-hidden text-xs"
              >
                <div className="hidden shrink-0 items-center gap-1.5 md:flex">
                  <div className="ov-divider" />
                  <FileTypeBadgeIcon
                    ext={focusedTab.metadata.mime_or_ext}
                    viewerKind={focusedTab.viewer_kind}
                    size={13}
                  />
                </div>
                <span
                  data-testid="titlebar-filename"
                  title={recordRecentFiles ? activeLocation.fullPath : activeLocation.fileName}
                  className="min-w-0 truncate font-medium text-[var(--ov-fg)]"
                >
                  {activeLocation.fileName}
                </span>
                {focusedTab.uri.startsWith('file:') && (
                  <button
                    type="button"
                    data-testid={focusedDocSourceAlive ? 'shell-return-to-source-btn' : 'shell-locate-btn'}
                    aria-label={folderLabel}
                    title={`${folderLabel} (${getEffectiveShortcut('return_to_folder', shortcutOverrides)})`}
                    onClick={() => handleReturnToFolder()}
                    className="ov-btn-ghost ov-shell-tool"
                  >
                    <IconFolderOpen size={16} />
                    <span className="hidden xl:inline">{focusedDocSourceAlive ? t('explorer.back_to_folder') : folderLabel}</span>
                  </button>
                )}
                {/* Only use leftover space for the path, so subpixel shrinking cannot elide the filename. */}
                {recordRecentFiles && activeLocation.directory && (
                  <span
                    data-testid="titlebar-filepath"
                    title={activeLocation.fullPath}
                    className="hidden min-w-0 grow basis-0 shrink-[999] truncate text-[11px] text-[var(--ov-muted)] lg:block"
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
              className="h-full min-w-12 flex-1"
            />
          </div>

          {/* Right: Quick Action Toolbar (separate ARIA role from menubar) + Native Window Controls */}
          <div className="flex shrink-0 items-center gap-0.5">
            <ShellQuickTools
              snapshotShortcut={snapshotShortcut}
              shortcutOverrides={shortcutOverrides}
              updateVersion={availableUpdate?.version}
              onSnapshot={() => void triggerWindowSnapshot()}
              onPalette={() => {
                setTopMenu(null);
                setPaletteOpen(true);
              }}
              onSettings={() => {
                setTopMenu(null);
                setEntitlementOpen(true);
              }}
            />
            <div className="ov-divider mx-1.5" />

            {/* Frameless Native Window Controls */}
            <button
              type="button"
              data-testid="titlebar-pin-window-btn"
              title={t(alwaysOnTop ? 'app_shell.always_on_top_disable' : 'app_shell.always_on_top')}
              aria-label={t(alwaysOnTop ? 'app_shell.always_on_top_disable' : 'app_shell.always_on_top')}
              aria-pressed={alwaysOnTop}
              onClick={() => void handleToggleAlwaysOnTop()}
              className={`inline-flex h-8 w-8 items-center justify-center rounded transition-colors ${
                alwaysOnTop
                  ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]'
                  : 'text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]'
              }`}
            >
              <IconAlwaysOnTop size={16} />
            </button>
            <button
              type="button"
              title={t('app_shell.window_minimize')}
              aria-label={t('app_shell.window_minimize')}
              onClick={() => void engineClient.windowMinimize()}
              className="inline-flex h-8 w-8 items-center justify-center rounded text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
            >
              <IconWinMin />
            </button>
            <button
              type="button"
              title={t('app_shell.window_maximize')}
              aria-label={t('app_shell.window_maximize')}
              onClick={() => void engineClient.windowToggleMaximize()}
              className="inline-flex h-8 w-8 items-center justify-center rounded text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
            >
              <IconWinMax />
            </button>
            <button
              type="button"
              title={t('app_shell.window_close')}
              aria-label={t('app_shell.window_close')}
              onClick={() => void handleWindowClose()}
              className="inline-flex h-8 w-8 items-center justify-center rounded text-[var(--ov-muted)] transition-colors hover:bg-rose-500/90 hover:text-white"
            >
              <IconWinClose />
            </button>
          </div>
        </header>

        {/* Compact Open-Files Tab Strip with Overflow Scroll & Searchable All-Tabs Switcher */}
        {(tabs.length > 0 || directoryTabs.length > 0) && !zenMode && (
          <OpenTabsBar
            splitActive={splitActive}
            onToggleSplit={splitActive ? exitSplit : canSplitDocuments ? toggleSplit : undefined}
            tabs={tabs}
            activeDocId={focusedDocId}
            directoryTabs={directoryTabs}
            activeDirectoryViewId={focusedDirectoryViewId}
            viewOrder={viewOrder}
            onReorderView={reorderView}
            onTogglePinDirectoryTab={togglePinDirectoryTab}
            onToggleLockDirectoryTab={toggleLockDirectoryTab}
            onCloseViewsToRight={(viewId) => {
              const order = displayViewOrder(useAppStore.getState());
              const at = order.findIndex((ref) => ref.kind === 'directory' && ref.viewId === viewId);
              if (at >= 0) void closeViews(order.slice(at + 1));
            }}
            onCloseOtherViews={(viewId) => {
              selectDirectoryTab(viewId);
              void closeViews(displayViewOrder(useAppStore.getState())
                .filter((ref) => ref.kind !== 'directory' || ref.viewId !== viewId));
            }}
            onSelectDirectoryTab={selectDirectoryTab}
            onCloseDirectoryTab={handleCloseDirectory}
            tabMenuOpen={tabMenuOpen}
            recentViews={tabMenuOpen ? recentTabsSwitcher.recentViews() : undefined}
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
            pinnedDocIds={pinnedDocIds}
            dirtyDocIds={dirtyDocIds}
          />
        )}

      {recentTabsSwitcher.snapshot && <RecentTabsSwitcher
        keys={recentTabsSwitcher.snapshot.keys} index={recentTabsSwitcher.snapshot.index}
        onSelect={recentTabsSwitcher.commit} showFilePaths={recordRecentFiles} />}

      <ShellErrorBanner
        errors={shellErrors}
        onDismiss={dismissShellError}
        onRetry={retryShellError}
        onReveal={(uri) => void handleRevealInFolder(uri)}
        onOpenWithDefaultApp={(uri) => void handleOpenWithDefaultApp(uri)}
      />

      {!trayHibernated &&
        visibleTabs
          .filter(
            (tab) =>
              !(hibernatedDocIds.includes(tab.doc_id) && wakeErrors[tab.doc_id]) &&
              externalChangeNotices[tab.doc_id],
          )
          .map((tab) => (
            <ExternalChangeBanner
              key={tab.doc_id}
              notice={externalChangeNotices[tab.doc_id]}
              reloading={Boolean(externalChangeReloadingDocIds[tab.doc_id])}
              onReload={(docId) => void reloadExternalChange(docId)}
              onIgnore={ignoreExternalChange}
            />
          ))}

      {recoveries.length > 0 && (
        <div
          role="status"
          data-testid="editor-recovery-banner"
          className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]"
        >
          <span className="min-w-0 wrap-anywhere">
            {t('editor.recovery_banner', {
              count: recoveries.length,
              name: recoveries[0].title,
            })}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="editor-recovery-discard"
              onClick={() => {
                const target = recoveries[0];
                void editorClient.discardRecovery(target.draft_id).catch(() => {});
                setRecoveries((prev) => prev.filter((item) => item.draft_id !== target.draft_id));
              }}
              className="ov-btn-ghost h-6 px-2"
            >
              {t('editor.recovery_discard')}
            </button>
            <button
              type="button"
              data-testid="editor-recovery-restore"
              onClick={() => void handleNewDraft(recoveries[0])}
              className="ov-btn-primary h-6 px-2.5"
            >
              {t('editor.recovery_restore')}
            </button>
          </div>
        </div>
      )}

      {/* Main Content Workspace */}
      <main ref={mainWorkspaceRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {trayHibernated &&
        !hasDirtyViews('all') &&
        Object.keys(editingSessions).length === 0 &&
        !tabs.some((tb) => tb.doc_id <= 0) ? (
          <div data-testid="tray-hibernated-placeholder" className="flex-1" />
        ) : (
        <div className={trayHibernated ? 'hidden' : 'flex min-h-0 flex-1 flex-col overflow-hidden'}>
        {explorerSplit ? (
          <SplitPaneContainer
            primaryTitle={primaryPaneTitle}
            secondaryTitle={secondaryPaneTitle}
            splitRatio={splitRatio}
            focusedPane={focusedPane}
            onFocusPane={focusPane}
            onChangeRatio={setSplitRatio}
            onSwap={swapSplitPanes}
            onExit={exitSplit}
            primaryContent={
              activeDirectoryTab
                ? renderExplorerPane(activeDirectoryTab, 'primary')
                : activeTab
                  ? renderDocPane(activeTab)
                  : null
            }
            secondaryContent={
              secondaryDirectoryTab
                ? renderExplorerPane(secondaryDirectoryTab, 'secondary')
                : secondaryTab
                  ? renderDocPane(secondaryTab)
                  : null
            }
          />
        ) : activeDirectoryTab ? (
          renderExplorerPane(activeDirectoryTab, 'primary')
        ) : activeTab && !secondaryTab &&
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
        ) : activeTab && !secondaryTab && hibernatedDocIds.includes(activeTab.doc_id) ? (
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
              const renderTabViewer = (tabItem: DocOpenResponse) => {
                if (hibernatedDocIds.includes(tabItem.doc_id)) {
                  const id = tabItem.doc_id;
                  const error = wakeErrors[id];
                  return error && !wakingDocIds.includes(id) ? (
                    <WakeErrorPlaceholder fileName={tabItem.metadata.title} error={error}
                      onRetry={() => void wakeTabIfHibernated(id)}
                      onReveal={() => void handleRevealInFolder(tabItem.uri)}
                      onOpenWithDefaultApp={() => void handleOpenWithDefaultApp(tabItem.uri)}
                      onRemove={() => void handleCloseTab(id)} />
                  ) : <div className="p-4">{t('app.loading')}</div>;
                }
                if (tabItem.viewer_kind === 'canvas_page') {
                  return renderDocPane(tabItem);
                }
                const activeEdit = editingSessions[tabItem.doc_id];
                if (activeEdit) {
                  return renderEditingPane(tabItem, activeEdit);
                }
                const ViewerComp = getViewerComponent(tabItem.viewer_kind);
                if (!ViewerComp) {
                  return (
                    <div className="flex min-w-0 flex-1 items-center justify-center p-6">
                      <div
                        data-testid="viewer-unavailable-card"
                        className="min-w-0 max-w-full rounded-xl border border-[var(--ov-border)] bg-[var(--ov-surface)] p-6 text-center text-sm text-[var(--ov-muted)] wrap-anywhere"
                      >
                        {tabItem.metadata.title}
                      </div>
                    </div>
                  );
                }
                const editCb =
                  tabItem.viewer_kind === 'text' &&
                  !tabItem.preview &&
                  isLightweightEditableExt(tabItem.metadata.title)
                    ? (ctx: { line?: number; encoding?: string }) =>
                        void handleRequestEdit(tabItem, ctx)
                    : undefined;
                return (
                  <ActiveViewerHost
                    key={tabItem.doc_id}
                    viewer={ViewerComp}
                    tab={tabItem}
                    onOpenUri={viewerCallbacks.onOpenUri}
                    onRevealUri={viewerCallbacks.onRevealUri}
                    onReplaceTabUri={viewerCallbacks.onReplaceTabUri}
                    onReloadTab={viewerCallbacks.onReloadTab}
                    onCloseTab={viewerCallbacks.onCloseTab}
                    onOpenWithDefaultApp={viewerCallbacks.onOpenWithDefaultApp}
                    onRequestEdit={editCb}
                  />
                );
              };

              if (secondaryTab) {
                const split = (
                  <SplitPaneContainer
                    primaryTitle={activeTab.metadata.title}
                    secondaryTitle={secondaryTab.metadata.title}
                    primaryBadge={duplicateInstanceIndex(tabs, activeTab.doc_id)}
                    secondaryBadge={duplicateInstanceIndex(tabs, secondaryTab.doc_id)}
                    splitRatio={splitRatio}
                    focusedPane={focusedPane}
                    onFocusPane={focusPane}
                    onChangeRatio={setSplitRatio}
                    onSwap={swapSplitPanes}
                    onExit={exitSplit}
                    primaryContent={renderTabViewer(activeTab)}
                    secondaryContent={renderTabViewer(secondaryTab)}
                  />
                );
                // IMG-03: compare/cull bar only under a two-image split.
                if (
                  activeTab.viewer_kind === 'image' &&
                  secondaryTab.viewer_kind === 'image'
                ) {
                  return (
                    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                      {split}
                      <ImageCompareBar
                        primaryTitle={activeTab.metadata.title}
                        secondaryTitle={secondaryTab.metadata.title}
                        primaryUri={activeTab.uri}
                        secondaryUri={secondaryTab.uri}
                      />
                    </div>
                  );
                }
                return split;
              }

              return renderTabViewer(activeTab);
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

                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handlePickFiles()}
                      className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-md bg-[var(--ov-surface)] px-3 text-xs font-medium text-[var(--ov-fg)] transition-colors hover:bg-[var(--ov-surface-hover)]"
                    >
                      <IconFileOpen size={14} />
                      <span>{t('app_shell.open_multi_cta')}</span>
                      <kbd className="ov-kbd">{getEffectiveShortcut('open_file', shortcutOverrides)}</kbd>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handlePickDirectory()}
                      className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-md bg-[var(--ov-surface)] px-3 text-xs font-medium text-[var(--ov-fg)] transition-colors hover:bg-[var(--ov-surface-hover)]"
                    >
                      <IconFolderOpen size={14} />
                      <span>{t('explorer.open_folder')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setPaletteOpen(true)}
                      className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-md px-2.5 text-xs text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]"
                    >
                      <IconCommand size={13} />
                      <kbd className="ov-kbd">{getEffectiveShortcut('command_palette', shortcutOverrides)}</kbd>
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="home-new-draft-btn"
                      onClick={() => void handleNewDraft()}
                      className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--ov-border-subtle)] bg-transparent px-2.5 text-[11px] text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]"
                    >
                      <IconFilePlus size={13} />
                      <span>{t('editor.new_draft')}</span>
                      <kbd className="ov-kbd">Ctrl+N</kbd>
                    </button>
                    <button
                      type="button"
                      data-testid="home-open-notes-btn"
                      onClick={() => handleOpenNotesCanvas()}
                      className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--ov-border-subtle)] bg-transparent px-2.5 text-[11px] text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]"
                    >
                      <IconNotebook size={13} />
                      <span>{t('notes.open_canvas')}</span>
                      <kbd className="ov-kbd">Ctrl+Shift+N</kbd>
                    </button>
                  </div>
                </div>
              </div>

              {availableUpdate && !homeUpdateDismissed && (
                <div
                  role="status"
                  data-testid="home-update-banner"
                  className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-2 text-xs"
                >
                  <span className="min-w-0 flex-1 font-medium text-[var(--ov-fg)] wrap-anywhere">
                    {t('update.available_title', { version: availableUpdate.version })}
                  </span>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="home-update-download-btn"
                      onClick={() =>
                        handleDownloadUpdate(availableUpdate.releaseUrl, availableUpdate.version)
                      }
                      className="rounded bg-[var(--ov-fg)] px-2.5 py-1 text-[11px] font-medium text-[var(--ov-bg)] transition-opacity hover:opacity-85"
                    >
                      {t('update.download_btn')}
                    </button>
                    <button
                      type="button"
                      data-testid="home-update-ignore-btn"
                      onClick={() => handleIgnoreUpdateVersion(availableUpdate.version)}
                      className="rounded border border-[var(--ov-border)] px-2 py-1 text-[11px] text-[var(--ov-muted)] hover:bg-[var(--ov-popover-hover)] hover:text-[var(--ov-fg)]"
                    >
                      {t('update.ignore_btn')}
                    </button>
                    <button
                      type="button"
                      data-testid="home-update-later-btn"
                      aria-label={t('update.later_btn')}
                      onClick={() => {
                        setHomeUpdateDismissed(true);
                        handleDismissUpdateToast();
                      }}
                      className="rounded px-1.5 py-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-popover-hover)] hover:text-[var(--ov-fg)]"
                    >
                      <IconClose size={12} />
                    </button>
                  </div>
                </div>
              )}

              {pasteNotice && (
                <div
                  role="status"
                  data-testid="home-paste-notice"
                  className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-amber-400/50 bg-amber-50 px-3 py-2 text-xs text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-100"
                >
                  <span className="min-w-0 wrap-anywhere">{t(`home.paste_${pasteNotice}`)}</span>
                  <button
                    type="button"
                    aria-label={t('entitlement.close')}
                    onClick={() => setPasteNotice(null)}
                    className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    <IconClose size={12} />
                  </button>
                </div>
              )}

              {favorites.length > 0 && (
                <HomeFavorites
                  favorites={favorites}
                  unavailableUris={unavailableFavoriteSet}
                  onOpen={handleOpenUri}
                  onTogglePin={handleToggleFavoritePin}
                  onReveal={handleRevealInFolder}
                  onRemove={handleRemoveFavorite}
                  onContextMenu={(event, uri) => openFileContextMenu(event, uri, null)}
                />
              )}

              {recordRecentFiles && recentFiles.length > 0 && (
                <HomeRecentFiles
                  files={recentFiles}
                  favoriteUris={favoriteUriSet}
                  locale={locale}
                  onOpen={handleOpenUri}
                  onReveal={handleRevealInFolder}
                  onToggleFavorite={(file) =>
                    handleToggleFavoriteByInput({
                      uri: file.local_uri,
                      displayName: file.display_name,
                      ext: file.mime_or_ext,
                    })
                  }
                  onContextMenu={(event, uri) => openFileContextMenu(event, uri, null)}
                  onRemove={handleRemoveRecent}
                  onClear={() => void handleClearRecentFiles().catch((err) => setLastError(normalizeAppError(err)))}
                />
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
        </div>
        )}
      </main>

      {/* Part 3: Persistent Bottom Status Bar & Zen Exit Pill */}
      <ShellStatusBar
        zenMode={zenMode}
        activeTab={focusedTab}
        hasActiveDirectory={focusedDirectoryTab !== null}
        isEditingActive={Boolean(focusedTab && editingSessions[focusedTab.doc_id])}
        recentCount={recentFiles.length}
        locale={locale}
        activeLocaleNativeName={activeLocaleEntry.native_name}
        themePreference={themePreference}
        theme={theme}
        entitlementTier={entitlement.tier}
        setStatusSlotEl={setStatusSlotEl}
        onOpenEntitlement={() => setEntitlementOpen(true)}
        onExitZenMode={() => setZenMode(false)}
      />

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

      {splitChooserUri !== null && (
        <SplitPaneChooser
          titles={{ primary: primaryPaneTitle, secondary: secondaryPaneTitle }}
          onChoose={(pane) => {
            useAppStore.getState().openDirectoryInPane(splitChooserUri, pane);
            setSplitChooserUri(null);
          }}
          onClose={closeSplitChooser}
        />
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        tabs={tabs}
        activeDocId={focusedDocId}
        recentFiles={recordRecentFiles ? recentFiles : []}
        themeIds={THEME_PREFS}
        onPickFile={() => void handlePickFiles()}
        onPickDirectory={() => void handlePickDirectory()}
        onNewDraft={() => void handleNewDraft()}
        onOpenNotesCanvas={(pageId) => handleOpenNotesCanvas(pageId)}
        onPreviousLocation={() => goPreviousLocation()}
        onReturnToSource={
          focusedTab && focusedDocSourceAlive
            ? () => returnToSource(focusedTab.doc_id)
            : undefined
        }
        onLocateInExplorer={
          focusedTab && focusedTab.uri.startsWith('file:')
            ? () => locateInExplorer(focusedTab.uri)
            : undefined
        }
        canReopenClosedDirectoryTab={closedDirectoryTabs.length > 0}
        onReopenClosedDirectoryTab={() => reopenClosedDirectoryTab()}
        directoryTabs={directoryTabs}
        activeDirectoryViewId={focusedDirectoryViewId}
        pinnedDirectories={quickAccess.pinned}
        recentDirectories={
          recordRecentFiles ? quickAccess.recent.map((r) => r.uri) : []
        }
        onSelectDirectoryTab={selectDirectoryTab}
        onOpenDirectory={(uri) => openDirectoryTab(uri)}
        onLocateLoadedFile={(viewId, name) =>
          useAppStore.getState().locateLoadedFile(viewId, name)
        }
        onSelectTab={selectTab}
        onCloseActiveTab={focusedDirectoryTab && !focusedDirectoryTab.pinned
          ? () => handleCloseDirectory(focusedDirectoryTab.viewId)
          : focusedTab && !pinnedDocIds.includes(focusedTab.doc_id)
            ? () => void handleCloseTab(focusedTab.doc_id) : undefined}
        isActiveTabPinned={focusedTab ? pinnedDocIds.includes(focusedTab.doc_id) : false}
        onTogglePinActiveTab={focusedTab ? () => togglePinTab(focusedTab.doc_id) : undefined}
        onDuplicateActiveTab={
          focusedTab && !isNonFileResourceUri(focusedTab.uri) && !isPreviewTab(focusedTab)
            ? () => void handleDuplicateTab(focusedTab.doc_id)
            : undefined
        }
        onDuplicateActiveInSplit={
          focusedTab && !isNonFileResourceUri(focusedTab.uri) && !isPreviewTab(focusedTab)
            ? () => void handleDuplicateTab(focusedTab.doc_id, true)
            : undefined
        }
        canReopenClosedTab={closedTabs.length > 0}
        onReopenClosedTab={() => void handleReopenClosedTab()}
        alwaysOnTop={alwaysOnTop}
        onToggleAlwaysOnTop={() => void handleToggleAlwaysOnTop()}
        zenMode={zenMode}
        onToggleZenMode={focusedTab ? () => setZenMode(!zenMode) : undefined}
        closeToTray={closeToTray}
        onToggleCloseToTray={() => {
          const next = !closeToTray;
          const prev = closeToTray;
          setCloseToTray(next);
          closeToTrayRef.current = next;
          void engineClient.prefsSet('close_to_tray', next).catch(() => {
            setCloseToTray(prev);
            closeToTrayRef.current = prev;
          });
        }}
        recordRecentFiles={recordRecentFiles}
        onToggleRecordRecentFiles={() => {
          void changeHistory({ kind: 'set_recording', enabled: !recordRecentFiles })
            .catch((err) => setLastError(normalizeAppError(err)));
        }}
        onOpenAbout={() => setAboutOpen(true)}
        onOpenShortcuts={() => setShortcutsOpen(true)}
        onOpenWithDefaultApp={
          focusedTab && !isNonFileResourceUri(focusedTab.uri)
            ? () => void handleOpenWithDefaultApp(focusedTab.uri) : undefined
        }
        onOpenRecent={(uri) => void handleOpenUri(uri)}
        onSetTheme={handleThemeChange}
        onChangeLocale={(loc) => void handleLocaleChange(loc)}
        onOpenEntitlement={() => setEntitlementOpen(true)}
        onCaptureSnapshot={() => void triggerWindowSnapshot()}
        snapshotShortcut={snapshotShortcut}
        shortcutOverrides={shortcutOverrides}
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
        onToggleRecordRecentFiles={(enabled) => changeHistory({ kind: 'set_recording', enabled })}
        restoreSession={restoreSession}
        onToggleRestoreSession={(enabled) => changeHistory({ kind: 'set_restore', enabled })}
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
        shortcutOverrides={shortcutOverrides}
        onChangeShortcutOverrides={(next: ShortcutOverrides) => {
          shortcutWrites.current = shortcutWrites.current
            .then(() => engineClient.prefsSet(CUSTOM_SHORTCUTS_PREF_KEY, next))
            .then(() => setShortcutOverrides(next))
            .catch((err) => setLastError(normalizeAppError(err)));
        }}
        updateProps={updateProps}
      />

      {showUpdateToast && availableUpdate && (
        <UpdateToast
          version={availableUpdate.version}
          publishedAt={availableUpdate.publishedAt}
          onDownload={() =>
            handleDownloadUpdate(availableUpdate.releaseUrl, availableUpdate.version)
          }
          onLater={handleDismissUpdateToast}
          onIgnore={() => handleIgnoreUpdateVersion(availableUpdate.version)}
        />
      )}

      <AboutModal
        open={aboutOpen}
        onClose={() => setAboutOpen(false)}
        tier={entitlement.tier}
      />

      <ShortcutCheatsheetModal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
        activeViewerKind={
          focusedTab && editingSessions[focusedTab.doc_id]
            ? 'editor'
            : (focusedTab?.viewer_kind ?? null)
        }
        isExplorerActive={focusedDirectoryTab !== null}
        viewId={shortcutsOpen && focusedDocId != null ? useAppStore.getState().viewBindings[focusedDocId]?.viewId : undefined}
        format={focusedTab?.metadata.mime_or_ext.toLowerCase()}
        controller={shortcutsOpen ? getViewportFitController(focusedDocId) : null}
        snapshotShortcut={snapshotShortcut}
        shortcutOverrides={shortcutOverrides}
      />

      <ShellFileContextMenu
        menu={fileContextMenu}
        menuRef={contextMenuRef}
        tabs={tabs}
        directoryTabs={directoryTabs}
        viewOrder={viewOrder}
        pinnedDocIds={pinnedDocIds}
        favoriteUris={favoriteUriSet}
        shortcutOverrides={shortcutOverrides}
        onCloseMenu={() => setFileContextMenu(null)}
        onReloadTab={(docId) => void handleReloadTab(docId)}
        onRevealInFolder={(uri) => void handleRevealInFolder(uri)}
        onOpenWithDefaultApp={(uri) => void handleOpenWithDefaultApp(uri)}
        onCopyFilePath={(fullPath) => void handleCopyFilePath(fullPath)}
        onTogglePinTab={togglePinTab}
        onDuplicateTab={(docId) => void handleDuplicateTab(docId)}
        onDuplicateInSplit={(docId) => void handleDuplicateTab(docId, true)}
        onToggleFavorite={
          fileContextMenu && !isEphemeralUri(fileContextMenu.uri)
            ? handleToggleFavoriteByUri
            : undefined
        }
        onDetachTab={
          fileContextMenu && fileContextMenu.docId !== null
            ? (docId) => void handleDetachTab(docId)
            : undefined
        }
        onCloseTab={(docId) => void handleCloseTab(docId)}
        onCloseTabsToRight={(docId) => void handleCloseTabsToRight(docId)}
        onCloseOtherTabs={(docId) => void handleCloseOtherTabs(docId)}
        onCloseAllTabs={() => void handleCloseAllTabs()}
      />
      {dirtyPrompt && (
        <DirtyCloseDialog
          entries={dirtyPrompt.entries}
          reason={dirtyPrompt.reason}
          onResolve={(action) => {
            const resolve = dirtyPrompt.resolve;
            setDirtyPrompt(null);
            resolve(action);
          }}
        />
      )}
      </div>
    </ShellSlotsProvider>
  );
}
