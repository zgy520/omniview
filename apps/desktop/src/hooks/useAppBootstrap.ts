import { useEffect, type MutableRefObject } from 'react';
import type { HistoryState } from '../generated/core';
import { applyLocaleToDocument, defaultManifest } from '../i18n';
import { clearImageDirectoryCache } from '../components/image/imageDirectoryCache';
import { engineClient } from '../services/engineClient';
import { clearEpubSpineCache } from '../services/epubClient';
import { notifySourceChangedBlocked } from '../services/externalChangeRegistry';
import { publishNotesPageChanged } from '../services/notesBridge';
import { publishFileOpProgress, publishResourceMutated } from '../services/resourceMutationBus';
import { systemClient } from '../services/systemClient';
import { isTauriRuntime } from '../services/transport';
import type { EntitlementStatus, RecentFileSummary } from '../types/core';
import {
  allocateDormantDocId,
  createDormantTabPlaceholder,
  useAppStore,
  type DefaultViewportFitMode,
  type ShellErrorInput,
  type ThemePreference,
} from '../store/appStore';
import { sameShellTabs } from '../store/useAppStoreEq';
import type { DocOpenResponse, GlobalHotkeyStatus } from '../types/engine';
import { normalizeAppError } from '../utils/appError';
import { isEphemeralUri } from '../utils/clipboardPreview';
import {
  CUSTOM_SHORTCUTS_PREF_KEY,
  parseShortcutOverrides,
  type ShortcutOverrides,
} from '../utils/customShortcuts';
import { syncHomeFavorites, type HomeFavoriteEntry } from '../utils/favorites';
import { markBootStage } from '../utils/perfTrace';
import { attemptSessionCandidates, settled } from '../utils/startup';
import { UPDATE_CHECK_PREF_KEY } from '../utils/updateCheck';
import { defaultWindowHandoffGuard } from '../utils/windowHandoff';
import { allocateSyntheticDocId, getViewDescriptorForUri } from '../viewers/viewRegistry';
import { markDocOpenReady } from './useDocumentOpenActions';

const EXTERNAL_URI_BATCH_MS = 20;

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
  handleAppQuitRef: MutableRefObject<() => Promise<void>>;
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
            } else if (evt.event === 'notes_page_changed') {
              publishNotesPageChanged(evt.page_id, evt.source_view_id ?? undefined);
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
            if (cancelled || handoff.source_window_id !== windowId) return;
            if (
              !defaultWindowHandoffGuard.acceptRemoteHandoff(
                handoff.tab_key,
                handoff.target_window_id,
                handoff.epoch,
              )
            ) {
              return;
            }
            // Ownership transferred to the target window; drop local tab without closing doc_id.
            useAppStore.getState().closeTab(handoff.doc_id);
          }),
        ),
      ]);
      if (cancelled) return;
      markBootStage('listeners_ready');

      // Subscribe before taking snapshots: an early event is recoverable, a later one
      // wins over a pending query. Only accepted live bindings need a lookup.
      function checkBindings(
        state: ReturnType<typeof useAppStore.getState>,
        previous?: typeof state,
      ) {
        if (
          previous &&
          previous.hibernatedDocIds === state.hibernatedDocIds &&
          sameShellTabs(previous.tabs, state.tabs)
        ) {
          return;
        }
        const existing = new Set(previous?.tabs.map((tab) => tab.doc_id));
        for (const id of previous?.hibernatedDocIds ?? []) existing.delete(id);
        const dormant = new Set(state.hibernatedDocIds);
        for (const { doc_id, identity_verified } of state.tabs) {
          if (doc_id <= 0 || identity_verified || existing.has(doc_id) || dormant.has(doc_id)) {
            continue;
          }
          void engineClient
            .docGetIdentity(doc_id)
            .then((identity) => {
              if (!cancelled && identity?.doc_id === doc_id) {
                useAppStore.getState().confirmIdentity(identity);
              }
            })
            .catch(() => {}); // HashComputed can still finish the confirmation.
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
          if (
            !cancelled &&
            typeof savedTheme === 'string' &&
            themePrefs.includes(savedTheme as ThemePreference)
          ) {
            setThemePreference(savedTheme as ThemePreference);
          }
        });
      }
      const localeDone = initialLocale
        ? Promise.resolve()
        : pref('locale').then(async (savedLocale) => {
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
          (saved === 'auto' ||
            saved === 'fit_width' ||
            saved === 'fit_page' ||
            saved === 'actual_size')
        ) {
          setDefaultFitMode(saved);
        }
      });
      void pref(UPDATE_CHECK_PREF_KEY).then((saved) => {
        if (!cancelled) hydrateUpdatePrefs(saved);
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
      if (handoffToken) {
        const token = handoffToken;
        let provisionalId: number | undefined;
        try {
          const raw = await engineClient.windowTakeHandoffPayload(token);
          if (!raw || cancelled) throw new Error('handoff_unavailable');
          const { tab, viewId, pinned } = JSON.parse(raw) as {
            tab: DocOpenResponse;
            viewId: string;
            pinned: boolean;
          };
          if (
            !Number.isSafeInteger(tab?.doc_id) ||
            tab.doc_id <= 0 ||
            !tab.uri ||
            !viewId ||
            !openTab(tab, { activate: true, viewId })
          ) {
            throw new Error('invalid_handoff');
          }
          provisionalId = tab.doc_id;
          const accepted = await engineClient.windowAcceptHandoff(token, windowId);
          provisionalId = undefined;
          defaultWindowHandoffGuard.claim(accepted.tab_key, windowId, accepted.epoch);
          if (pinned && !useAppStore.getState().pinnedDocIds.includes(tab.doc_id)) {
            togglePinTab(tab.doc_id);
          }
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
        launchOpened =
          (await openManyRef.current(launchUris, launchPolicy, 'startup')) || launchOpened;
      }

      // Session restore, bounded: a vanished or stalled file cannot hold the
      // shell hostage; whatever does not open in time stays a dormant tab.
      const [policy, savedSession] = await Promise.all([policyDone, sessionDone]);
      if (!isSecondaryWindow && policy?.restore_session && !restoreExpired()) {
        const sessionObj =
          savedSession && typeof savedSession === 'object' && !Array.isArray(savedSession)
            ? (savedSession as Record<string, unknown>)
            : null;
        const rawOpenUris =
          sessionObj && Array.isArray(sessionObj.open_uris) ? sessionObj.open_uris : [];
        const rawPinnedUris =
          sessionObj && Array.isArray(sessionObj.pinned_uris)
            ? sessionObj.pinned_uris.filter(
                (u): u is string => typeof u === 'string' && u.length > 0,
              )
            : [];
        const activeSessionUri =
          sessionObj && typeof sessionObj.active_uri === 'string' ? sessionObj.active_uri : null;
        // WS-04: a repeated URI is a separate instance, so keep every
        // occurrence. All of them come back: the list is saved again below, so
        // leaving some out would lose them. Tabs not in front stay dormant.
        // Ephemeral memory resources exist exactly once and never duplicate.
        const restoreUris: string[] = [];
        const restoreSyntheticEntries: Array<{
          uri: string;
          descriptor: NonNullable<ReturnType<typeof getViewDescriptorForUri>>;
        }> = [];
        const seenSyntheticUris = new Set<string>();
        for (const raw of rawOpenUris) {
          if (typeof raw !== 'string' || raw.length === 0) continue;
          const desc = getViewDescriptorForUri(raw);
          if (desc && !desc.capabilities.hasDiskFile) {
            if (
              desc.capabilities.persistInSession &&
              desc.createRestoredTab &&
              !seenSyntheticUris.has(raw)
            ) {
              seenSyntheticUris.add(raw);
              restoreSyntheticEntries.push({ uri: raw, descriptor: desc });
            }
            continue;
          }
          if (isEphemeralUri(raw) && restoreUris.includes(raw)) continue;
          restoreUris.push(raw);
        }
        for (const { uri: synUri, descriptor } of restoreSyntheticEntries) {
          if (closedBeforeHydrationUrisRef.current.has(synUri)) continue;
          const synDocId = allocateSyntheticDocId();
          openTab(descriptor.createRestoredTab!({ uri: synUri, docId: synDocId, t }), {
            activate: activeSessionUri === synUri,
            allowDuplicate: true,
          });
          if (rawPinnedUris.includes(synUri)) {
            useAppStore.getState().togglePinTab(synDocId);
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
                  recentEpoch: policy.recent_epoch,
                  restoreEpoch: policy.restore_epoch,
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
                  ) ?? (placedOpened && effectiveOpened ? effectiveOpened : orderedTabs[0]);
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
        if (!initial?.record_recent_files || cancelled || startupRecent !== historyGeneration.current) {
          return;
        }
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
