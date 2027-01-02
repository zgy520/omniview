import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useTranslation } from 'react-i18next';
import { deferDialog } from './components/DeferredPanel';
import { CommandPalette } from './components/CommandPalette';
import { DirtyCloseDialog } from './components/DirtyCloseDialog';
import { QuitHoldOverlay } from './components/QuitHoldOverlay';
import { EditorRecoveryBanner } from './components/EditorRecoveryBanner';
import { ExternalChangeBanner } from './components/ExternalChangeBanner';
import { HomeLaunchpad } from './components/home/HomeLaunchpad';
import { IconUpload } from './components/Icons';
import { FileFavorites } from './components/FileContextMenuActions';
import { OpenTabsBar } from './components/OpenTabsBar';
import { RecentTabsSwitcher } from './components/RecentTabsSwitcher';
import { ShellErrorBanner } from './components/ShellErrorBanner';
import { ShellSlotsProvider } from './components/ShellSlots';
import { ExcerptNotice } from './components/shell/ExcerptNotice';
import { ShellFileContextMenu } from './components/shell/ShellFileContextMenu';
import { ShellStatusBar } from './components/shell/ShellStatusBar';
import { ShellTitleBar } from './components/shell/ShellTitleBar';
import { WorkspacePaneRenderer } from './components/shell/WorkspacePaneRenderer';
import { UpdateToast } from './components/UpdateToast';
import { directoryDisplayName } from './utils/directoryUri';
import {
  getQuickAccess,
  loadQuickAccess,
  subscribeQuickAccess,
} from './components/explorer/quickAccess';
import { SplitPaneChooser } from './components/explorer/SplitPaneChooser';
import { useAppBootstrap } from './hooks/useAppBootstrap';
import { useAppUpdateCheck } from './hooks/useAppUpdateCheck';
import { useDocumentOpenActions, markDocOpenReady } from './hooks/useDocumentOpenActions';
import { useEditorDraftLifecycle } from './hooks/useEditorDraftLifecycle';
import { useExternalChangeMonitor } from './hooks/useExternalChangeMonitor';
import { useHomeClipboardPaste } from './hooks/useHomeClipboardPaste';
import { useRecentTabSwitcher } from './hooks/useRecentTabSwitcher';
import { useShellHistoryAndPrefs } from './hooks/useShellHistoryAndPrefs';
import { useShellMenus } from './hooks/useShellMenus';
import { useShellShortcuts } from './hooks/useShellShortcuts';
import { useShellViewportAndToasts } from './hooks/useShellViewportAndToasts';
import { useTabCloseAndWindowLifecycle } from './hooks/useTabCloseAndWindowLifecycle';
import { defaultManifest } from './i18n';
import { shouldShowAdSlot } from './policy/adSlot';
import { engineClient } from './services/engineClient';
import {
  getActiveNotesPageId,
  requestNotesBlock,
  setActiveExplorerDirUri,
  setActiveNotesPageId,
} from './services/notesBridge';
import {
  displayViewOrder,
  focusedView,
  useAppStore,
  type ThemePreference,
} from './store/appStore';
import { sameShellTabs, useAppStoreEq } from './store/useAppStoreEq';
import type { DocOpenResponse, GlobalHotkeyStatus } from './types/engine';
import { normalizeAppError } from './utils/appError';
import { isPreviewTab } from './utils/explorerPreview';
import { CUSTOM_SHORTCUTS_PREF_KEY, type ShortcutOverrides } from './utils/customShortcuts';
import {
  getDirtyViewIdsSnapshot,
  hasDirtyViews,
  setDirtyPromptResolver,
  subscribeDirtyGuards,
  type DirtyCloseAction,
  type DirtyCloseReason,
  type DirtyViewSummary,
} from './utils/dirtyGuardRegistry';
import { RECENT_PREVIEW_LIMIT } from './utils/recentFiles';
import { formatResourceUriLocation } from './utils/resourceUri';
import {
  DEFAULT_SNAPSHOT_SHORTCUT,
  parseShortcut,
  setActiveKeyMode,
  type ParsedShortcut,
} from './utils/shortcut';
import { parseStoredAnchor, publishViewerJump, textPosition } from './utils/viewerJumpBus';
import { contentDiffers } from './utils/contentDiffers';
import { propertiesCapability } from './viewers/propertiesCapability';
import { parseWindowLaunchContext, setLocalWindowId } from './utils/windowHandoff';
import {
  createCanvasViewTab,
  isNonFileViewUri,
  resolveViewCapabilities,
  resolveViewDescriptor,
} from './viewers/viewRegistry';

const SettingsModal = deferDialog(() =>
  import('./components/SettingsModal').then((m) => m.SettingsModal),
);
const ShortcutCheatsheetModal = deferDialog(() =>
  import('./components/ShortcutCheatsheetModal').then((m) => m.ShortcutCheatsheetModal),
);

const THEME_PREFS: ThemePreference[] = ['system', 'light', 'paper', 'sepia', 'dark'];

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
  const pinnedDocIds = useAppStore((s) => s.pinnedDocIds);
  const closedTabs = useAppStore((s) => s.closedTabs);
  const trayHibernated = useAppStore((s) => s.trayHibernated);
  const hibernatedDocIds = useAppStore((s) => s.hibernatedDocIds);
  const snapshotTriggerSeq = useAppStore((s) => s.snapshotTriggerSeq);
  const viewBindings = useAppStore((s) => s.viewBindings);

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
    focusedPane,
    activeDocId,
    activeDirectoryViewId,
    secondaryDocId,
    secondaryDirectoryViewId,
  });
  const focusedDocId = foreground?.kind === 'document' ? foreground.docId : null;
  const focusedTab =
    focusedDocId === null ? null : (tabs.find((tab) => tab.doc_id === focusedDocId) ?? null);
  const focusedDirectoryViewId = foreground?.kind === 'directory' ? foreground.viewId : null;
  const focusedDirectoryTab =
    directoryTabs.find((tab) => tab.viewId === focusedDirectoryViewId) ?? null;
  const primaryDocId = activeDirectoryTab ? null : activeDocId;
  const referenceTab =
    focusedTab && resolveViewDescriptor(focusedTab)?.kind === 'canvas_page'
      ? (() => {
          const companionId =
            focusedTab.doc_id === secondaryDocId ? primaryDocId : secondaryDocId;
          const companion =
            companionId !== null ? (tabs.find((tab) => tab.doc_id === companionId) ?? null) : null;
          return companion && resolveViewDescriptor(companion)?.kind !== 'canvas_page'
            ? companion
            : focusedTab;
        })()
      : focusedTab;
  const activeLocation = focusedTab
    ? formatResourceUriLocation(focusedTab.uri, focusedTab.metadata.title)
    : null;
  const activeLocaleEntry =
    defaultManifest.locales.find((l) => l.code === locale) ?? defaultManifest.locales[0];

  const [paletteOpen, setPaletteOpen] = useState<boolean>(false);
  const [splitChooserUri, setSplitChooserUri] = useState<string | null>(null);
  const closeSplitChooser = useCallback(() => setSplitChooserUri(null), []);
  const [settingsEntry, setSettingsEntry] = useState<'appearance' | 'subscription' | 'about' | null>(
    null,
  );
  const entitlementOpen = settingsEntry !== null;
  const [shortcutsOpen, setShortcutsOpen] = useState<boolean>(false);
  const [statusSlotEl, setStatusSlotEl] = useState<HTMLDivElement | null>(null);
  const [draggingOver, setDraggingOver] = useState<boolean>(false);
  const [adPrivacyConsent, setAdPrivacyConsent] = useState<boolean>(false);
  const [snapshotHotkey, setSnapshotHotkey] = useState<GlobalHotkeyStatus | null>(null);
  const [dirtyPrompt, setDirtyPrompt] = useState<{
    entries: DirtyViewSummary[];
    reason: DirtyCloseReason;
    resolve: (action: DirtyCloseAction) => void;
  } | null>(null);

  const needsQuickAccess =
    paletteOpen || activeDirectoryTab !== null || secondaryDirectoryViewId !== null;
  useEffect(() => {
    if (needsQuickAccess) void loadQuickAccess();
  }, [needsQuickAccess]);

  const dirtyViewIds = useSyncExternalStore(subscribeDirtyGuards, getDirtyViewIdsSnapshot);
  const dirtyDocIds = useMemo(() => {
    const out = new Set<number>();
    if (dirtyViewIds.size === 0) return out;
    for (const [docIdStr, binding] of Object.entries(viewBindings)) {
      if (dirtyViewIds.has(binding.viewId)) out.add(Number(docIdStr));
    }
    return out;
  }, [dirtyViewIds, viewBindings]);

  // Shared cross-hook lifecycle refs (assigned synchronously by owning hooks below).
  const mountedRef = useRef<boolean>(true);
  const closingWindowRef = useRef<boolean>(false);
  const sessionHydratedRef = useRef<boolean>(false);
  const closedBeforeHydrationUrisRef = useRef<Set<string>>(new Set());
  const pinWindowRequest = useRef<Promise<void> | null>(null);
  const mainWorkspaceRef = useRef<HTMLElement | null>(null);
  const modalBlockingRef = useRef<boolean>(false);
  modalBlockingRef.current = paletteOpen || entitlementOpen || shortcutsOpen;

  const openUriRef = useRef<(uri: string, fragment?: string | null) => Promise<boolean>>(
    async () => false,
  );
  const openManyRef = useRef<ReturnType<typeof useDocumentOpenActions>['handleOpenMany']>(
    async () => false,
  );
  const explorerPreviewRef = useRef<(uri: string) => Promise<void>>(async () => {});
  const pickFilesRef = useRef<() => Promise<void>>(async () => {});
  const closeTabRef = useRef<(docId: number) => Promise<void>>(async () => {});
  const closeOneTabRef = useRef<(docId: number) => Promise<boolean>>(async () => false);
  const reopenClosedTabRef = useRef<() => Promise<void>>(async () => {});
  const reloadTabRef = useRef<(docId: number) => Promise<boolean>>(async () => false);
  const returnToFolderRef = useRef<() => boolean>(() => false);
  const handleWindowCloseRef = useRef<() => Promise<void>>(async () => {});
  const handleAppQuitRef = useRef<(fromNativeEvent?: boolean) => Promise<void>>(async () => {});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setDirtyPromptResolver(
      (entries, reason) =>
        new Promise<DirtyCloseAction>((resolve) => {
          setDirtyPrompt({ entries, reason, resolve });
        }),
    );
    return () => setDirtyPromptResolver(null);
  }, []);

  // The in-app listener and labels follow the configured hotkey; when disabled,
  // the default combination still works inside the app window.
  const snapshotShortcut =
    snapshotHotkey?.enabled && snapshotHotkey.shortcut
      ? snapshotHotkey.shortcut
      : DEFAULT_SNAPSHOT_SHORTCUT;
  const snapshotKeysRef = useRef<ParsedShortcut | null>(null);
  snapshotKeysRef.current = useMemo(
    () => (snapshotShortcut ? parseShortcut(snapshotShortcut) : null),
    [snapshotShortcut],
  );

  const {
    hydrateUpdatePrefs,
    availableUpdate,
    homeUpdateDismissed,
    showUpdateToast,
    updateProps,
    handleDownloadUpdate,
    handleDismissUpdateToast,
    dismissHomeUpdateBanner,
    handleIgnoreUpdateVersion,
  } = useAppUpdateCheck({ isSecondaryWindow, zenMode });

  const menus = useShellMenus({
    tabsLength: tabs.length,
    directoryTabsLength: directoryTabs.length,
    zenMode,
    setZenMode,
    modalBlockingRef,
    paletteOpen,
    entitlementOpen,
    focusedTab,
    mainWorkspaceRef,
  });

  const closeAllMenusAndPalette = useCallback(() => {
    menus.closeAllMenus();
    setPaletteOpen(false);
    menus.setFileContextMenu(null);
  }, [menus.closeAllMenus, menus.setFileContextMenu]);

  const {
    activePropertiesCap,
    activeZoomFitCap,
    handleViewportFitAction,
    shellToast,
    showShellToast,
    zoomToast,
    triggerWindowSnapshot,
    triggerSnapshotRef,
  } = useShellViewportAndToasts({
    focusedDocId,
    snapshotTriggerSeq,
    closeAllMenusAndPalette,
    setViewMenuOpen: menus.setViewMenuOpen,
    t,
  });

  const historyAndPrefs = useShellHistoryAndPrefs({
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
  });

  const openUriViaRef = useCallback((uri: string) => openUriRef.current(uri), []);
  const {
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
  } = useEditorDraftLifecycle({
    isSecondaryWindow,
    sessionHydratedRef,
    openTab,
    replaceTab,
    setLastError,
    openUriRef,
    reloadTabRef,
    handleOpenUri: openUriViaRef,
    t,
  });

  const closeContextMenu = useCallback(
    () => menus.setFileContextMenu(null),
    [menus.setFileContextMenu],
  );
  const closeFileMenu = useCallback(
    () => menus.setFileMenuOpen(false),
    [menus.setFileMenuOpen],
  );
  const closeTabMenu = useCallback(
    () => menus.setTabMenuOpen(false),
    [menus.setTabMenuOpen],
  );

  const openActions = useDocumentOpenActions({
    trayHibernated,
    primaryDocId,
    secondaryDocId,
    hibernatedDocIds,
    wakeErrors,
    mountedRef,
    closeOneTabRef,
    history: historyAndPrefs.history,
    suppressLateEdit: historyAndPrefs.suppressLateEdit,
    refreshRecentFiles: historyAndPrefs.refreshRecentFiles,
    handleRequestEdit,
    editingSessionsRef,
    onReloadedEditSession: handleReloadedEditSession,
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
  });

  openUriRef.current = openActions.handleOpenUri;
  openManyRef.current = openActions.handleOpenMany;
  explorerPreviewRef.current = openActions.handleExplorerPreview;
  pickFilesRef.current = openActions.handlePickFiles;
  reloadTabRef.current = openActions.handleReloadTab;
  returnToFolderRef.current = openActions.handleReturnToFolder;

  const closeActions = useTabCloseAndWindowLifecycle({
    sessionDraftIds: historyAndPrefs.sessionDraftIds,
    windowId: windowLaunchCtx.windowId,
    isSecondaryWindow,
    sessionHydratedRef,
    closedBeforeHydrationUrisRef,
    historyGeneration: historyAndPrefs.historyGeneration,
    recordRecentRef: historyAndPrefs.recordRecentRef,
    closeToTrayRef: historyAndPrefs.closeToTrayRef,
    trayReadyRef: historyAndPrefs.trayReadyRef,
    closePrefReadyRef: historyAndPrefs.closePrefReadyRef,
    sendTrayLabelsRef: historyAndPrefs.sendTrayLabelsRef,
    closingWindowRef,
    pinWindowRequest,
    editingSessionsRef,
    closeOneTabRef,
    handleAppQuitRef,
    handleWindowCloseRef,
    cleanupEditSessionOnClose,
    handleExitEditMode,
    persistWorkspaceSession: historyAndPrefs.persistWorkspaceSession,
    openDuplicateInstance: openActions.openDuplicateInstance,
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
  });

  closeTabRef.current = closeActions.handleCloseTab;
  reopenClosedTabRef.current = closeActions.handleReopenClosedTab;

  const { pasteNotice, setPasteNotice } = useHomeClipboardPaste({
    modalBlockingRef,
    openTab,
    markDocOpenReady,
  });

  useAppBootstrap({
    initialLocale,
    initialThemePref,
    themePrefs: THEME_PREFS,
    windowId: windowLaunchCtx.windowId,
    handoffToken: windowLaunchCtx.handoffToken,
    isSecondaryWindow,
    restoreSessionDrafts,
    tabsLength: tabs.length,
    primaryDocId,
    secondaryDocId,
    focusedDocId,
    themePreference,
    i18n,
    t,
    history: historyAndPrefs.history,
    historyGeneration: historyAndPrefs.historyGeneration,
    restoreGeneration: historyAndPrefs.restoreGeneration,
    clearedSessionKeyRef: historyAndPrefs.clearedSessionKeyRef,
    sessionHydratedRef,
    closingWindowRef,
    closedBeforeHydrationUrisRef,
    closeToTrayRef: historyAndPrefs.closeToTrayRef,
    closePrefReadyRef: historyAndPrefs.closePrefReadyRef,
    recordRecentRef: historyAndPrefs.recordRecentRef,
    restoreSessionRef: historyAndPrefs.restoreSessionRef,
    shortcutWrites,
    openManyRef,
    explorerPreviewRef,
    handleWindowCloseRef,
    handleAppQuitRef,
    reloadTabRef,
    editingSessionsRef,
    currentWorkspaceKey: historyAndPrefs.currentWorkspaceKey,
    publishHistory: historyAndPrefs.publishHistory,
    persistWorkspaceSession: historyAndPrefs.persistWorkspaceSession,
    hydrateUpdatePrefs,
    setLocale,
    setThemePreference,
    syncSystemTheme,
    setDefaultFitMode,
    setPdfLosslessRender,
    setTocSide,
    setFavorites,
    setShortcutOverrides,
    setCloseToTray: historyAndPrefs.setCloseToTray,
    setRecordRecentFiles: historyAndPrefs.setRecordRecentFiles,
    setRestoreSession: historyAndPrefs.setRestoreSession,
    setRecentFiles,
    setTrayReady: historyAndPrefs.setTrayReady,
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
  });

  const handleOpenNotesCanvas = useCallback(
    (initialPageId?: string, opts?: { forceNewTab?: boolean; beside?: boolean }) => {
      if (!opts?.forceNewTab) {
        const state = useAppStore.getState();
        const canvasTabs = state.tabs.filter(
          (tb) => resolveViewDescriptor(tb)?.kind === 'canvas_page',
        );
        const exact = canvasTabs.filter(
          (tb) =>
            !initialPageId ||
            tb.uri === `note://${initialPageId}` ||
            tb.uri === 'note://workspace',
        );
        const pool = exact.length > 0 ? exact : canvasTabs;
        // Two canvases can be open. The one already on screen is the one meant.
        const existing =
          (opts?.beside &&
            pool.find((tb) => tb.doc_id === state.secondaryDocId ||
              (tb.doc_id === state.activeDocId && !state.activeDirectoryViewId))) ||
          pool[0];
        if (existing) {
          if (initialPageId && existing.uri !== `note://${initialPageId}`) {
            useAppStore.setState((st) => ({
              tabs: st.tabs.map((tb) =>
                tb.doc_id === existing.doc_id ? { ...tb, uri: `note://${initialPageId}` } : tb,
              ),
            }));
          }
          if (opts?.beside) {
            // The page put beside a document is the one its excerpts go to.
            const shownPageId = initialPageId ?? existing.uri.slice('note://'.length);
            if (shownPageId !== 'workspace') setActiveNotesPageId(shownPageId);
            state.showDocBeside(existing.doc_id);
          } else state.selectTab(existing.doc_id);
          return;
        }
      }
      const canvasTab = createCanvasViewTab({
        pageId: initialPageId ?? (opts?.beside ? getActiveNotesPageId() ?? undefined : undefined),
        title: t('notes.open_canvas'),
      });
      openTab(canvasTab, { activate: !opts?.beside, allowDuplicate: Boolean(opts?.forceNewTab) });
      if (opts?.beside) useAppStore.getState().showDocBeside(canvasTab.doc_id);
    },
    [openTab, t],
  );

  /** "Go to card": keeps a split as it is, and the document being read in its pane. */
  const handleOpenExcerpt = useCallback(
    (pageId: string, blockId: string) => {
      const { secondaryDocId: doc, secondaryDirectoryViewId: folder } = useAppStore.getState();
      handleOpenNotesCanvas(pageId, { beside: doc !== null || folder !== null });
      requestNotesBlock(pageId, blockId);
    },
    [handleOpenNotesCanvas],
  );
  /** A note that quotes the open file, shown next to it. */
  const handleOpenReference = useCallback(
    (pageId: string, blockId: string) => {
      handleOpenNotesCanvas(pageId, { beside: true });
      requestNotesBlock(pageId, blockId);
    },
    [handleOpenNotesCanvas],
  );
  const canOpenNotesBeside =
    focusedDirectoryTab !== null ||
    (focusedTab !== null && resolveViewDescriptor(focusedTab)?.kind !== 'canvas_page');
  const openNotesBeside = canOpenNotesBeside
    ? () => handleOpenNotesCanvas(undefined, { beside: true })
    : undefined;

  const handleUpdateTab = useCallback(
    (docId: number, updater: (tab: DocOpenResponse) => DocOpenResponse) => {
      useAppStore.setState((st) => ({
        tabs: st.tabs.map((tb) => (tb.doc_id === docId ? updater(tb) : tb)),
      }));
    },
    [],
  );

  const handleJumpToCanvasRef = useCallback(
    async (uri: string, anchorJson?: string | null, source?: { canonicalKey?: string | null; excerpt?: string }) => {
      const anchor = parseStoredAnchor(anchorJson);
      if (!(await openActions.handleOpenUri(uri)) || !anchor) return;
      const state = useAppStore.getState();
      const view = focusedView(state);
      if (view?.kind !== 'document') return;
      const tab = state.tabs.find((item) => item.doc_id === view.docId);
      const sameUri =
        tab?.uri === uri ||
        Boolean(
          tab?.uri.startsWith('file:') &&
            uri.startsWith('file:') &&
            tab.uri.toLowerCase() === uri.toLowerCase(),
        );
      if (!sameUri) return;
      const changed = contentDiffers(view.docId, source?.canonicalKey);
      const located = new Promise<boolean>((resolve) => {
        if (!textPosition(anchor)) resolve(false);
        publishViewerJump({ uri, anchor, excerpt: source?.excerpt, changed, onLocated: resolve }, view.docId);
      });
      if (await changed && !(await located)) {
        showShellToast(t('notes.docref_source_changed'));
      }
    },
    [openActions.handleOpenUri, showShellToast, t],
  );

  const reloadTabForMonitor = useCallback((docId: number) => reloadTabRef.current(docId), []);
  const visiblePaneDocIds = useMemo(() => {
    const ids = new Set<number>();
    if (!activeDirectoryTab && activeTab) ids.add(activeTab.doc_id);
    if (secondaryTab) ids.add(secondaryTab.doc_id);
    return ids;
  }, [activeDirectoryTab, activeTab, secondaryTab]);

  const visibleShellErrors = useMemo(
    () =>
      shellErrors.filter((err) => {
        if (err.docId !== undefined && (err.retryKind === 'reload' || err.retryKind === 'wake')) {
          return visiblePaneDocIds.has(err.docId);
        }
        return true;
      }),
    [shellErrors, visiblePaneDocIds],
  );

  const visibleTabs = [activeDirectoryTab ? null : activeTab, secondaryTab].filter(
    (tab): tab is DocOpenResponse =>
      tab !== null &&
      resolveViewCapabilities(tab, { isEditing: Boolean(editingSessions[tab.doc_id]) })
        .hasDiskFile &&
      !editingSessions[tab.doc_id],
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

  // Callbacks of the active viewer: stable, so the memoized host skips the viewer when only the
  // shell re-renders; they call the handlers of the latest render.
  const viewerHandlersRef = useRef({
    handleOpenUri: openActions.handleOpenLinkedUri,
    handleRevealInFolder: openActions.handleRevealInFolder,
    handleReplaceTabUri: openActions.handleReplaceTabUri,
    handleReloadTab: openActions.handleReloadTab,
    handleCloseTab: closeActions.handleCloseTab,
    handleOpenWithDefaultApp: openActions.handleOpenWithDefaultApp,
  });
  viewerHandlersRef.current = {
    handleOpenUri: openActions.handleOpenLinkedUri,
    handleRevealInFolder: openActions.handleRevealInFolder,
    handleReplaceTabUri: openActions.handleReplaceTabUri,
    handleReloadTab: openActions.handleReloadTab,
    handleCloseTab: closeActions.handleCloseTab,
    handleOpenWithDefaultApp: openActions.handleOpenWithDefaultApp,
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

  const recentTabsSwitcher = useRecentTabSwitcher();
  useShellShortcuts({
    snapshotKeysRef,
    triggerSnapshotRef,
    modalBlockingRef,
    menubarButtonsRef: menus.menubarButtonsRef,
    menubarReturnFocusRef: menus.menubarReturnFocusRef,
    pickFilesRef,
    closeTabRef,
    reopenClosedTabRef,
    reloadTabRef,
    returnToFolderRef,
    recentTabsKeyHandler: recentTabsSwitcher.handleKey,
    selectTab,
    selectDirectoryTab,
    handleCloseDirectory: closeActions.handleCloseDirectory,
    closePreviewAndRestoreFocus: openActions.closePreviewAndRestoreFocus,
    promotePreviewTab: openActions.promotePreviewTab,
    handleOpenNotesCanvas,
    handleNewDraft,
    closeAllMenus: menus.closeAllMenus,
    closeTopMenus: () => {
      menus.setFileMenuOpen(false);
      menus.setViewMenuOpen(false);
      menus.setHelpMenuOpen(false);
    },
    togglePalette: () => setPaletteOpen((prev) => !prev),
    toggleSettings: () => setSettingsEntry((prev) => (prev ? null : 'appearance')),
    toggleShortcuts: () => setShortcutsOpen((prev) => !prev),
    openWithDefaultApp: (uri: string) => void openActions.handleOpenWithDefaultApp(uri),
    revealInFolder: (uri: string) => void openActions.handleRevealInFolder(uri),
    copyFilePath: (fullPath: string) => void openActions.handleCopyFilePath(fullPath),
    toggleFavorite: (uri: string) => historyAndPrefs.handleToggleFavoriteByUri(uri),
  });

  function retryShellError(error: (typeof shellErrors)[number]) {
    dismissShellError(error.id);
    switch (error.retryKind) {
      case 'pick':
        void openActions.handlePickFiles();
        break;
      case 'pick_directory':
        void openActions.handlePickDirectory();
        break;
      case 'close':
        if (error.docId !== undefined) void closeActions.handleCloseTab(error.docId);
        break;
      case 'reload':
        if (error.docId !== undefined) void openActions.handleReloadTab(error.docId);
        break;
      case 'wake':
        if (error.docId !== undefined) void openActions.wakeTabIfHibernated(error.docId);
        break;
      default:
        if (error.uri) void openActions.handleOpenUri(error.uri);
    }
  }

  const closeActiveTab =
    focusedDirectoryTab && !focusedDirectoryTab.pinned
      ? () => closeActions.handleCloseDirectory(focusedDirectoryTab.viewId)
      : focusedTab && !pinnedDocIds.includes(focusedTab.doc_id)
        ? () => void closeActions.handleCloseTab(focusedTab.doc_id)
        : undefined;

  const showHomeAd = shouldShowAdSlot({
    tier: entitlement.tier,
    viewport: activeTab ? 'reading_viewport' : 'home_empty',
    elapsedSinceFirstFrameMs: adDelayElapsed ? adConfig.delay_ms : 0,
    consentGranted: adPrivacyConsent,
    config: adConfig,
  });

  const contextFavorites = useMemo(
    () => ({
      uris: favoriteUriSet,
      toggle: historyAndPrefs.handleToggleFavoriteByUri,
      shortcuts: shortcutOverrides,
      previewUris: new Set(tabs.filter(isPreviewTab).map((tab) => tab.uri)),
    }),
    [favoriteUriSet, historyAndPrefs.handleToggleFavoriteByUri, shortcutOverrides, tabs],
  );

  useEffect(() => {
    setActiveExplorerDirUri(focusedDirectoryTab?.uri ?? null);
  }, [focusedDirectoryTab?.uri]);

  useEffect(() => {
    if (!focusedDirectoryViewId) {
      setActiveKeyMode(null);
    }
  }, [focusedDirectoryViewId]);

  const explorerSplit =
    secondaryDirectoryTab !== null || (activeDirectoryTab !== null && secondaryTab !== null);
  const splitActive = explorerSplit || secondaryTab !== null;
  const canSplitDocuments = tabs.length + directoryTabs.length >= 2;
  const focusedDocSourceAlive = useAppStore(
    (s) => !!focusedTab && !!s.docSources[s.viewBindings[focusedTab.doc_id]?.viewId],
  );
  const folderLabel = t(focusedDocSourceAlive ? 'explorer.return_to_source' : 'explorer.locate');
  const primaryPaneTitle = activeDirectoryTab
    ? directoryDisplayName(activeDirectoryTab.uri, t('explorer.location_this_pc')) ||
      t('explorer.directory')
    : (activeTab?.metadata.title ?? '');
  const secondaryPaneTitle = secondaryDirectoryTab
    ? directoryDisplayName(secondaryDirectoryTab.uri, t('explorer.location_this_pc')) ||
      t('explorer.directory')
    : (secondaryTab?.metadata.title ?? '');

  return (
    <FileFavorites.Provider value={contextFavorites}>
    <ShellSlotsProvider statusSlot={statusSlotEl}>
      <div
        onContextMenu={menus.handleAppContextMenu}
        className="relative flex h-full flex-col overflow-hidden bg-[var(--ov-bg)] text-[var(--ov-fg)]"
      >
        <ShellTitleBar
          zenMode={zenMode}
          tabsLength={tabs.length}
          directoryTabsLength={directoryTabs.length}
          shortcutOverrides={shortcutOverrides}
          fileMenuOpen={menus.fileMenuOpen}
          viewMenuOpen={menus.viewMenuOpen}
          helpMenuOpen={menus.helpMenuOpen}
          openTopMenuName={menus.openTopMenuName}
          setTopMenu={menus.setTopMenu}
          stepOpenTopMenu={menus.stepOpenTopMenu}
          handleMenubarKeyDown={menus.handleMenubarKeyDown}
          activeMenubarIndex={menus.menubarActiveIndex}
          onMenubarFocusIndex={menus.setMenubarActiveIndex}
          menubarButtonsRef={menus.menubarButtonsRef}
          fileMenuWrapRef={menus.fileMenuWrapRef}
          viewMenuWrapRef={menus.viewMenuWrapRef}
          helpMenuWrapRef={menus.helpMenuWrapRef}
          fileMenuRef={menus.fileMenuRef}
          viewMenuRef={menus.viewMenuRef}
          helpMenuRef={menus.helpMenuRef}
          recordRecentFiles={historyAndPrefs.recordRecentFiles}
          recentFilesMenu={recentFilesMenu}
          hasClosedDirectoryTabs={closedDirectoryTabs.length > 0}
          hasClosedTabs={closedTabs.length > 0}
          focusedTab={focusedTab}
          focusedDirectoryTab={focusedDirectoryTab}
          focusedPane={focusedPane}
          primaryPaneTitle={primaryPaneTitle}
          secondaryPaneTitle={secondaryPaneTitle}
          focusedDirty={focusedTab ? dirtyDocIds.has(focusedTab.doc_id) : false}
          activeLocation={activeLocation}
          focusedDocSourceAlive={focusedDocSourceAlive}
          folderLabel={folderLabel}
          hasPreviousLocation={hasPreviousLocation}
          isHomeForeground={foreground === null}
          activePropertiesCap={activePropertiesCap}
          activeZoomFitCap={activeZoomFitCap}
          alwaysOnTop={alwaysOnTop}
          themePreference={themePreference}
          snapshotShortcut={snapshotShortcut}
          updateVersion={availableUpdate?.version}
          closeActiveTab={closeActiveTab}
          onPreviousLocation={() => goPreviousLocation()}
          onGoHome={() => selectTab(null)}
          onPickFiles={() => void openActions.handlePickFiles()}
          onPickDirectory={() => void openActions.handlePickDirectory()}
          onNewDraft={() => void handleNewDraft()}
          onOpenNotesCanvas={() => handleOpenNotesCanvas()}
          onOpenNotesBeside={openNotesBeside}
          onOpenUri={(uri) => void openActions.handleOpenUri(uri)}
          onClearRecentFiles={() =>
            void historyAndPrefs
              .handleClearRecentFiles()
              .catch((err) => setLastError(normalizeAppError(err)))
          }
          onReopenClosedTab={() => void closeActions.handleReopenClosedTab()}
          onReopenDirectory={() => reopenClosedDirectoryTab()}
          onReloadTab={(docId) => void openActions.handleReloadTab(docId)}
          onViewportFit={handleViewportFitAction}
          onOpenSettings={() => setSettingsEntry('appearance')}
          onQuit={() => void closeActions.handleAppQuit(false)}
          onToggleZenMode={() => setZenMode(!zenMode)}
          onToggleAlwaysOnTop={() => void historyAndPrefs.handleToggleAlwaysOnTop()}
          onThemeChange={historyAndPrefs.handleThemeChange}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onOpenPalette={() => setPaletteOpen(true)}
          onOpenAbout={() => setSettingsEntry('about')}
          onOpenFileContextMenu={menus.openFileContextMenu}
          onReturnToFolder={() => openActions.handleReturnToFolder()}
          onSnapshot={() => void triggerWindowSnapshot()}
          onWindowClose={() => void closeActions.handleWindowClose()}
        />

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
              if (at >= 0) void closeActions.closeViews(order.slice(at + 1));
            }}
            onCloseOtherViews={(viewId) => {
              selectDirectoryTab(viewId);
              void closeActions.closeViews(
                displayViewOrder(useAppStore.getState()).filter(
                  (ref) => ref.kind !== 'directory' || ref.viewId !== viewId,
                ),
              );
            }}
            onSelectDirectoryTab={selectDirectoryTab}
            onCloseDirectoryTab={closeActions.handleCloseDirectory}
            tabMenuOpen={menus.tabMenuOpen}
            recentViews={menus.tabMenuOpen ? recentTabsSwitcher.recentViews() : undefined}
            tabMenuWrapRef={menus.tabMenuWrapRef}
            onSelectTab={selectTab}
            onCloseTab={(docId) => void closeActions.handleCloseTab(docId)}
            onReorderTab={reorderTab}
            onCloseOtherTabs={() => void closeActions.handleCloseOtherTabs()}
            onCloseAllTabs={() => void closeActions.handleCloseAllTabs()}
            onToggleTabMenu={() => {
              menus.setTopMenu(null);
              menus.setTabMenuOpen((o) => !o);
            }}
            onCloseTabMenu={closeTabMenu}
            onOpenContextMenu={(e, uri, id) => menus.openFileContextMenu(e, uri, id, [], 'tab')}
            showFilePaths={historyAndPrefs.recordRecentFiles}
            wakeErrorDocIds={Object.keys(wakeErrors).map(Number)}
            pinnedDocIds={pinnedDocIds}
            dirtyDocIds={dirtyDocIds}
          />
        )}

        {recentTabsSwitcher.snapshot && (
          <RecentTabsSwitcher
            keys={recentTabsSwitcher.snapshot.keys}
            index={recentTabsSwitcher.snapshot.index}
            onSelect={recentTabsSwitcher.commit}
            showFilePaths={historyAndPrefs.recordRecentFiles}
          />
        )}

        <ShellErrorBanner
          errors={visibleShellErrors}
          onDismiss={dismissShellError}
          onRetry={retryShellError}
          onReveal={(uri) => void openActions.handleRevealInFolder(uri)}
          onOpenWithDefaultApp={(uri) => void openActions.handleOpenWithDefaultApp(uri)}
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

        {/* Main Content Workspace */}
        <main ref={mainWorkspaceRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <WorkspacePaneRenderer
            trayHibernated={trayHibernated}
            hasDirtyViews={hasDirtyViews('all')}
            hasActiveEditingSessions={Object.keys(editingSessions).length > 0}
            tabs={tabs}
            activeTab={activeTab}
            secondaryTab={secondaryTab}
            activeDirectoryTab={activeDirectoryTab}
            secondaryDirectoryTab={secondaryDirectoryTab}
            explorerSplit={explorerSplit}
            primaryPaneTitle={primaryPaneTitle}
            secondaryPaneTitle={secondaryPaneTitle}
            splitRatio={splitRatio}
            focusedPane={focusedPane}
            locale={locale}
            locateRequest={locateRequest}
            hibernatedDocIds={hibernatedDocIds}
            wakingDocIds={openActions.wakingDocIds}
            wakeErrors={wakeErrors}
            viewBindings={viewBindings}
            dirtyDocIds={dirtyDocIds}
            editingSessions={editingSessions}
            editorJumpRequests={editorJumpRequests}
            viewerCallbacks={viewerCallbacks}
            onFocusPane={focusPane}
            onChangeSplitRatio={setSplitRatio}
            onSwapSplitPanes={swapSplitPanes}
            onExitSplit={exitSplit}
            onNavigateDirectory={navigateDirectoryTab}
            onOpenDirectory={(uri) => openDirectoryTab(uri)}
            onOpenDirectoryInBackground={(uri) => openDirectoryTab(uri, { activate: false })}
            onOpenDocumentInBackground={(uri, source) =>
              void openActions.openUriInternal(uri, { activate: false, source })
            }
            onOpenInSplit={(uri) => setSplitChooserUri(uri)}
            onCompareSelected={(mode, targets) => void openActions.handleCompareSelected(mode, targets)}
            onEditDocument={openActions.handleExplorerEditDocument}
            onOpenDocument={openActions.handleExplorerOpenDocument}
            onWakeTab={(docId) => void openActions.wakeTabIfHibernated(docId)}
            onRequestEdit={(tab, ctx) => void handleRequestEdit(tab, ctx)}
            onExitEditMode={(docId, saved, line) => void handleExitEditMode(docId, saved, line)}
            onReloadedEditSession={handleReloadedEditSession}
            onSavedEditUri={handleSavedEditUri}
            onLocateInExplorer={(uri) => locateInExplorer(uri)}
            onOpenUriForEdit={(uri, line, opts) => void handleOpenUriForEdit(uri, line, opts)}
            onJumpToCanvasRef={handleJumpToCanvasRef}
            onOpenNotesCanvas={handleOpenNotesCanvas}
            onUpdateTab={handleUpdateTab}
            homeContent={
              <HomeLaunchpad
                shortcutOverrides={shortcutOverrides}
                availableUpdate={availableUpdate}
                homeUpdateDismissed={homeUpdateDismissed}
                pasteNotice={pasteNotice}
                favorites={favorites}
                unavailableFavoriteSet={unavailableFavoriteSet}
                recordRecentFiles={historyAndPrefs.recordRecentFiles}
                recentFiles={recentFiles}
                favoriteUriSet={favoriteUriSet}
                locale={locale}
                showHomeAd={showHomeAd}
                onPickFiles={() => void openActions.handlePickFiles()}
                onPickDirectory={() => void openActions.handlePickDirectory()}
                onOpenPalette={() => setPaletteOpen(true)}
                onNewDraft={() => void handleNewDraft()}
                onOpenNotesCanvas={() => handleOpenNotesCanvas()}
                onDownloadUpdate={handleDownloadUpdate}
                onIgnoreUpdateVersion={handleIgnoreUpdateVersion}
                onDismissUpdateBanner={dismissHomeUpdateBanner}
                onDismissPasteNotice={() => setPasteNotice(null)}
                onOpenUri={(uri) => void openActions.handleOpenUri(uri)}
                onToggleFavoritePin={historyAndPrefs.handleToggleFavoritePin}
                onRevealInFolder={(uri) => void openActions.handleRevealInFolder(uri)}
                onRemoveFavorite={historyAndPrefs.handleRemoveFavorite}
                onToggleFavoriteByInput={historyAndPrefs.handleToggleFavoriteByInput}
                onOpenContextMenu={menus.openFileContextMenu}
                onRemoveRecent={historyAndPrefs.handleRemoveRecent}
                onClearRecentFiles={() =>
                  void historyAndPrefs
                    .handleClearRecentFiles()
                    .catch((err) => setLastError(normalizeAppError(err)))
                }
              />
            }
          />
        </main>

        {/* Persistent Bottom Status Bar & Zen Exit Pill */}
        <ShellStatusBar
          zenMode={zenMode}
          activeTab={focusedTab}
          referenceTab={referenceTab}
          hasActiveDirectory={focusedDirectoryTab !== null}
          isEditingActive={Boolean(focusedTab && editingSessions[focusedTab.doc_id])}
          recentCount={recentFiles.length}
          locale={locale}
          activeLocaleNativeName={activeLocaleEntry.native_name}
          themePreference={themePreference}
          theme={theme}
          entitlementTier={entitlement.tier}
          setStatusSlotEl={setStatusSlotEl}
          onOpenEntitlement={() => setSettingsEntry('subscription')}
          onExitZenMode={() => setZenMode(false)}
          onOpenReference={handleOpenReference}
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
          recentFiles={historyAndPrefs.recordRecentFiles ? recentFiles : []}
          themeIds={THEME_PREFS}
          onPickFile={() => void openActions.handlePickFiles()}
          onPickDirectory={() => void openActions.handlePickDirectory()}
          onNewDraft={() => void handleNewDraft()}
          onOpenNotesCanvas={(pageId, blockId) => {
            handleOpenNotesCanvas(pageId);
            if (pageId && blockId) requestNotesBlock(pageId, blockId);
          }}
          onOpenNotesBeside={openNotesBeside}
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
            historyAndPrefs.recordRecentFiles ? quickAccess.recent.map((r) => r.uri) : []
          }
          onSelectDirectoryTab={selectDirectoryTab}
          onOpenDirectory={(uri) => openDirectoryTab(uri)}
          onLocateLoadedFile={(viewId, name) =>
            useAppStore.getState().locateLoadedFile(viewId, name)
          }
          onSelectTab={selectTab}
          onCloseActiveTab={closeActiveTab}
          isActiveTabPinned={focusedTab ? pinnedDocIds.includes(focusedTab.doc_id) : false}
          onTogglePinActiveTab={focusedTab ? () => togglePinTab(focusedTab.doc_id) : undefined}
          onDuplicateActiveTab={
            focusedTab && resolveViewCapabilities(focusedTab).allowDuplicate
              ? () => void openActions.handleDuplicateTab(focusedTab.doc_id)
              : undefined
          }
          onDuplicateActiveInSplit={
            focusedTab && resolveViewCapabilities(focusedTab).allowDuplicate
              ? () => void openActions.handleDuplicateTab(focusedTab.doc_id, true)
              : undefined
          }
          canReopenClosedTab={closedTabs.length > 0}
          onReopenClosedTab={() => void closeActions.handleReopenClosedTab()}
          alwaysOnTop={alwaysOnTop}
          onToggleAlwaysOnTop={() => void historyAndPrefs.handleToggleAlwaysOnTop()}
          zenMode={zenMode}
          onToggleZenMode={focusedTab ? () => setZenMode(!zenMode) : undefined}
          closeToTray={historyAndPrefs.closeToTray}
          onToggleCloseToTray={() => {
            void historyAndPrefs
              .handleToggleCloseToTray(!historyAndPrefs.closeToTray)
              .catch(() => {});
          }}
          recordRecentFiles={historyAndPrefs.recordRecentFiles}
          onToggleRecordRecentFiles={() => {
            void historyAndPrefs
              .changeHistory({ kind: 'set_recording', enabled: !historyAndPrefs.recordRecentFiles })
              .catch((err) => setLastError(normalizeAppError(err)));
          }}
          onOpenAbout={() => setSettingsEntry('about')}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onOpenWithDefaultApp={
            focusedTab && resolveViewCapabilities(focusedTab).hasDiskFile
              ? () => void openActions.handleOpenWithDefaultApp(focusedTab.uri)
              : undefined
          }
          onOpenRecent={(uri) => void openActions.handleOpenUri(uri)}
          onSetTheme={historyAndPrefs.handleThemeChange}
          onChangeLocale={(loc) => void historyAndPrefs.handleLocaleChange(loc)}
          onOpenEntitlement={() => setSettingsEntry('appearance')}
          onCaptureSnapshot={() => void triggerWindowSnapshot()}
          snapshotShortcut={snapshotShortcut}
          shortcutOverrides={shortcutOverrides}
          fitCapabilities={{
            fitWidth: Boolean(activeZoomFitCap?.fitWidth),
            fitPage: Boolean(activeZoomFitCap?.fitPage),
            actualSize: Boolean(activeZoomFitCap?.actualSize),
          }}
          onViewportFit={handleViewportFitAction}
        />

        <ExcerptNotice onOpen={handleOpenExcerpt} />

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
          initialPage={settingsEntry ?? 'appearance'}
          onClose={() => setSettingsEntry(null)}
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
          closeToTray={historyAndPrefs.closeToTray}
          onToggleCloseToTray={historyAndPrefs.handleToggleCloseToTray}
          recordRecentFiles={historyAndPrefs.recordRecentFiles}
          onToggleRecordRecentFiles={(enabled) =>
            historyAndPrefs.changeHistory({ kind: 'set_recording', enabled })
          }
          restoreSession={historyAndPrefs.restoreSession}
          onToggleRestoreSession={(enabled) =>
            historyAndPrefs.changeHistory({ kind: 'set_restore', enabled })
          }
          onClearRecentFiles={historyAndPrefs.handleClearRecentFiles}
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
          onChangeDefaultFitMode={historyAndPrefs.handleDefaultFitChange}
          themePreference={themePreference}
          onChangeTheme={historyAndPrefs.handleThemeChange}
          locale={locale}
          onChangeLocale={historyAndPrefs.handleLocaleChange}
          shortcutOverrides={shortcutOverrides}
          onChangeShortcutOverrides={(next: ShortcutOverrides) => {
            shortcutWrites.current = shortcutWrites.current
              .then(() => engineClient.prefsSet(CUSTOM_SHORTCUTS_PREF_KEY, next))
              .then(() => setShortcutOverrides(next))
              .catch((err) => setLastError(normalizeAppError(err)));
          }}
          updateProps={updateProps}
        />

        {(recoveries.length > 0 || (showUpdateToast && availableUpdate)) && (
          <div
            data-testid="shell-floating-notices"
            className="pointer-events-none fixed bottom-9 end-4 z-40 flex max-w-[calc(100vw-2rem)] flex-col items-end gap-2"
          >
            <EditorRecoveryBanner
              recoveries={recoveries}
              busy={recoveryBusy}
              locale={locale}
              onRestore={(item) => void handleNewDraft(item)}
              onDiscard={(draftId) => void dismissRecovery(draftId)}
              onRestoreAll={() => {
                void (async () => {
                  for (const item of [...recoveries]) {
                    await handleNewDraft(item);
                  }
                })();
              }}
              onDiscardAll={() => {
                void (async () => {
                  for (const item of [...recoveries]) {
                    await dismissRecovery(item.draft_id);
                  }
                })();
              }}
            />
            {showUpdateToast && availableUpdate && (
              <UpdateToast
                stacked
                version={availableUpdate.version}
                publishedAt={availableUpdate.publishedAt}
                onDownload={() =>
                  handleDownloadUpdate(availableUpdate.releaseUrl, availableUpdate.version)
                }
                onLater={handleDismissUpdateToast}
                onIgnore={() => handleIgnoreUpdateVersion(availableUpdate.version)}
              />
            )}
          </div>
        )}

        <ShortcutCheatsheetModal
          open={shortcutsOpen}
          onClose={() => setShortcutsOpen(false)}
          activeViewerKind={
            focusedTab && editingSessions[focusedTab.doc_id]
              ? 'editor'
              : (focusedTab?.viewer_kind ?? null)
          }
          isExplorerActive={focusedDirectoryTab !== null}
          viewId={
            shortcutsOpen && focusedDocId != null
              ? useAppStore.getState().viewBindings[focusedDocId]?.viewId
              : undefined
          }
          format={focusedTab?.metadata.mime_or_ext.toLowerCase()}
          fileActions={
            focusedTab && !isNonFileViewUri(focusedTab.uri)
              ? isPreviewTab(focusedTab)
                ? 'preview'
                : 'document'
              : undefined
          }
          propertiesCap={
            shortcutsOpen && focusedDocId != null
              ? (propertiesCapability(
                  useAppStore.getState().viewBindings[focusedDocId]?.viewId ?? `document:${focusedDocId}`,
                ) ?? null)
              : null
          }
          snapshotShortcut={snapshotShortcut}
          shortcutOverrides={shortcutOverrides}
        />

        <ShellFileContextMenu
          menu={menus.fileContextMenu}
          menuRef={menus.contextMenuRef}
          tabs={tabs}
          directoryTabs={directoryTabs}
          viewOrder={viewOrder}
          pinnedDocIds={pinnedDocIds}
          shortcutOverrides={shortcutOverrides}
          onCloseMenu={closeContextMenu}
          onReloadTab={(docId) => void openActions.handleReloadTab(docId)}
          onRevealInFolder={(uri) => void openActions.handleRevealInFolder(uri)}
          onOpenWithDefaultApp={(uri) => void openActions.handleOpenWithDefaultApp(uri)}
          onCopyFilePath={(fullPath) => void openActions.handleCopyFilePath(fullPath)}
          onTogglePinTab={togglePinTab}
          onDuplicateTab={(docId) => void openActions.handleDuplicateTab(docId)}
          onDuplicateInSplit={(docId) => void openActions.handleDuplicateTab(docId, true)}
          onDetachTab={
            menus.fileContextMenu && menus.fileContextMenu.docId !== null
              ? (docId) => void closeActions.handleDetachTab(docId)
              : undefined
          }
          onCloseTab={(docId) => void closeActions.handleCloseTab(docId)}
          onCloseTabsToRight={(docId) => void closeActions.handleCloseTabsToRight(docId)}
          onCloseOtherTabs={(docId) => void closeActions.handleCloseOtherTabs(docId)}
          onCloseAllTabs={() => void closeActions.handleCloseAllTabs()}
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
        <QuitHoldOverlay />
      </div>
    </ShellSlotsProvider>
    </FileFavorites.Provider>
  );
}
