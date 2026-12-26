import type { MutableRefObject } from 'react';
import type { HistoryState } from '../../generated/core';
import { applyLocaleToDocument, defaultManifest } from '../../i18n';
import { engineClient } from '../../services/engineClient';
import { systemClient } from '../../services/systemClient';
import { isTauriRuntime } from '../../services/transport';
import {
  useAppStore,
  type DefaultViewportFitMode,
  type ShellErrorInput,
  type ThemePreference,
} from '../../store/appStore';
import type { EntitlementStatus, RecentFileSummary } from '../../types/core';
import type { DocOpenResponse, GlobalHotkeyStatus } from '../../types/engine';
import { normalizeAppError } from '../../utils/appError';
import {
  CUSTOM_SHORTCUTS_PREF_KEY,
  parseShortcutOverrides,
  type ShortcutOverrides,
} from '../../utils/customShortcuts';
import { syncHomeFavorites, type HomeFavoriteEntry } from '../../utils/favorites';
import { markBootStage } from '../../utils/perfTrace';
import { settled } from '../../utils/startup';
import { UPDATE_CHECK_PREF_KEY } from '../../utils/updateCheck';
import { defaultWindowHandoffGuard } from '../../utils/windowHandoff';

export function startLaunchUrisRead(isSecondaryWindow: boolean): Promise<string[]> {
  if (isSecondaryWindow) return Promise.resolve([]);
  const useMulti =
    isTauriRuntime() ||
    engineClient.takeLaunchFileUris !== systemClient.takeLaunchFileUris ||
    engineClient.takeLaunchFileUri === systemClient.takeLaunchFileUri;
  return useMulti
    ? settled(engineClient.takeLaunchFileUris(), [])
    : settled(engineClient.takeLaunchFileUri(), null).then((u) => (u ? [u] : []));
}

export interface StartupPrefsContext {
  isCancelled: () => boolean;
  restoreExpired: () => boolean;
  unlisteners: Array<() => void>;
  initialLocale?: string;
  initialThemePref?: ThemePreference | null;
  themePrefs: readonly ThemePreference[];
  isSecondaryWindow: boolean;
  i18n: { language: string; changeLanguage: (locale: string) => Promise<unknown> };
  launchPolicy: Promise<HistoryState>;
  startupRecent: number;
  historyGeneration: MutableRefObject<number>;
  closeToTrayRef: MutableRefObject<boolean>;
  closePrefReadyRef: MutableRefObject<{ promise: Promise<void>; resolve: () => void } | null>;
  recordRecentRef: MutableRefObject<boolean>;
  restoreSessionRef: MutableRefObject<boolean>;
  shortcutWrites: MutableRefObject<Promise<void>>;
  publishHistory: (state: HistoryState) => void;
  hydrateUpdatePrefs: (saved: unknown) => void;
  setLocale: (locale: string) => void;
  setThemePreference: (pref: ThemePreference) => void;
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
  setLastError: (err: ShellErrorInput | null) => void;
}

export function loadStartupPrefs(ctx: StartupPrefsContext): {
  policyDone: Promise<HistoryState | null>;
  sessionDone: Promise<unknown> | null;
  pref: (key: string) => Promise<unknown>;
} {
  // Critical preferences apply individually as they land; none of them
  // gates opening the launch files.
  const pref = (key: string) => settled(engineClient.prefsGet(key), null);

  if (!ctx.initialThemePref) {
    void pref('theme').then((savedTheme) => {
      if (
        !ctx.isCancelled() &&
        typeof savedTheme === 'string' &&
        ctx.themePrefs.includes(savedTheme as ThemePreference)
      ) {
        ctx.setThemePreference(savedTheme as ThemePreference);
      }
    });
  }

  const localeDone = ctx.initialLocale
    ? Promise.resolve()
    : pref('locale').then(async (savedLocale) => {
        if (
          !ctx.isCancelled() &&
          typeof savedLocale === 'string' &&
          savedLocale !== ctx.i18n.language &&
          defaultManifest.locales.some((l) => l.code === savedLocale)
        ) {
          try {
            await ctx.i18n.changeLanguage(savedLocale);
            if (ctx.isCancelled()) return;
            applyLocaleToDocument(defaultManifest, savedLocale);
            ctx.setLocale(savedLocale);
          } catch {
            // Keep the initial locale if changing language fails during startup.
          }
        }
      });

  const closeToTrayDone = pref('close_to_tray').then((saved) => {
    if (!ctx.isCancelled() && typeof saved === 'boolean') {
      ctx.setCloseToTray(saved);
      // A close request waiting on this preference reads the ref before
      // React re-renders, so update it synchronously here.
      ctx.closeToTrayRef.current = saved;
    }
    ctx.closePrefReadyRef.current?.resolve();
  });

  const policyDone = settled(ctx.launchPolicy, null).then((policy) => {
    if (!ctx.isCancelled() && ctx.startupRecent === ctx.historyGeneration.current && !ctx.restoreExpired()) {
      if (policy) ctx.publishHistory(policy);
      else {
        ctx.recordRecentRef.current = ctx.restoreSessionRef.current = false;
        ctx.setRecordRecentFiles(false);
        ctx.setRestoreSession(false);
        ctx.setRecentFiles([]);
      }
    }
    return policy;
  });

  const sessionDone = ctx.isSecondaryWindow ? null : pref('workspace_session');
  void pref('default_fit_mode').then((saved) => {
    if (
      !ctx.isCancelled() &&
      (saved === 'auto' ||
        saved === 'fit_width' ||
        saved === 'fit_page' ||
        saved === 'actual_size')
    ) {
      ctx.setDefaultFitMode(saved);
    }
  });
  void pref(UPDATE_CHECK_PREF_KEY).then((saved) => {
    if (!ctx.isCancelled()) ctx.hydrateUpdatePrefs(saved);
  });
  void pref('pdf.lossless_render').then((saved) => {
    if (!ctx.isCancelled() && typeof saved === 'boolean') ctx.setPdfLosslessRender(saved);
  });

  if (isTauriRuntime()) {
    const refreshFavorites = () => {
      void syncHomeFavorites(engineClient, (items) => {
        if (!ctx.isCancelled()) ctx.setFavorites(items);
      }).catch((err) => {
        if (!ctx.isCancelled()) ctx.setLastError(normalizeAppError(err));
      });
    };
    refreshFavorites();
    window.addEventListener('focus', refreshFavorites);
    ctx.unlisteners.push(() => window.removeEventListener('focus', refreshFavorites));
  }

  const initialWrites = ctx.shortcutWrites.current;
  void pref(CUSTOM_SHORTCUTS_PREF_KEY).then((saved) => {
    if (!ctx.isCancelled() && saved !== null && ctx.shortcutWrites.current === initialWrites) {
      ctx.setShortcutOverrides(parseShortcutOverrides(saved));
    }
  });
  void pref('reader_toc_side').then((saved) => {
    if (!ctx.isCancelled()) ctx.setTocSide(saved === 'right' ? 'right' : 'left');
  });

  // The tray icon may appear once the saved language is active for its
  // menu and the close preference is known.
  void Promise.all([localeDone, closeToTrayDone]).then(() => {
    if (!ctx.isCancelled()) ctx.setTrayReady(true);
  });

  return { policyDone, sessionDone, pref };
}

export interface OpenLaunchTargetsContext {
  isCancelled: () => boolean;
  windowId: string;
  handoffToken: string | null;
  launchUrisPromise: Promise<string[]>;
  launchPolicy: Promise<HistoryState>;
  openManyRef: MutableRefObject<
    (
      uris: string[],
      batchHistory?: Promise<HistoryState>,
      source?: 'startup' | 'interactive',
    ) => Promise<boolean>
  >;
  openTab: ReturnType<typeof useAppStore.getState>['openTab'];
  togglePinTab: ReturnType<typeof useAppStore.getState>['togglePinTab'];
}

export async function openLaunchTargets(
  ctx: OpenLaunchTargetsContext,
): Promise<{ aborted: boolean; launchOpened: boolean }> {
  // Launch files first: the first one opens immediately, the rest in
  // parallel, with a single recent-list refresh for the batch.
  // Detached secondary windows accept their handed-off tab instead of stealing launch files.
  let launchOpened = false;
  if (ctx.handoffToken) {
    const token = ctx.handoffToken;
    let provisionalId: number | undefined;
    try {
      const raw = await engineClient.windowTakeHandoffPayload(token);
      if (!raw || ctx.isCancelled()) throw new Error('handoff_unavailable');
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
        !ctx.openTab(tab, { activate: true, viewId })
      ) {
        throw new Error('invalid_handoff');
      }
      provisionalId = tab.doc_id;
      const accepted = await engineClient.windowAcceptHandoff(token, ctx.windowId);
      provisionalId = undefined;
      defaultWindowHandoffGuard.claim(accepted.tab_key, ctx.windowId, accepted.epoch);
      if (pinned && !useAppStore.getState().pinnedDocIds.includes(tab.doc_id)) {
        ctx.togglePinTab(tab.doc_id);
      }
      launchOpened = true;
    } catch {
      if (provisionalId !== undefined) useAppStore.getState().closeTab(provisionalId);
      await engineClient.windowRollbackHandoff(token).catch(() => {});
      return { aborted: true, launchOpened: false };
    }
  }

  const launchUris = await ctx.launchUrisPromise;
  markBootStage('launch_uris_known');
  if (!ctx.isCancelled() && launchUris.length > 0) {
    // One generation-checked recent refresh covers both launch and restoration below.
    launchOpened =
      (await ctx.openManyRef.current(launchUris, ctx.launchPolicy, 'startup')) || launchOpened;
  }
  return { aborted: false, launchOpened };
}

export interface DeferredStartupStateContext {
  isCancelled: () => boolean;
  policyDone: Promise<HistoryState | null>;
  pref: (key: string) => Promise<unknown>;
  startupRecent: number;
  historyGeneration: MutableRefObject<number>;
  recordRecentRef: MutableRefObject<boolean>;
  setRecentFiles: (files: RecentFileSummary[]) => void;
  setEntitlement: (status: EntitlementStatus) => void;
  setSnapshotHotkey: (status: GlobalHotkeyStatus | null) => void;
  setAdPrivacyConsent: (granted: boolean) => void;
}

export function loadDeferredStartupState(ctx: DeferredStartupStateContext): void {
  // Non-core state, deferred until the shell is already usable.
  void ctx.policyDone.then(async (initial) => {
    if (
      !initial?.record_recent_files ||
      ctx.isCancelled() ||
      ctx.startupRecent !== ctx.historyGeneration.current
    ) {
      return;
    }
    const generation = ctx.historyGeneration.current;
    const recent = await settled(engineClient.docListRecent(100), null);
    if (
      !ctx.isCancelled() &&
      recent &&
      ctx.recordRecentRef.current &&
      generation === ctx.historyGeneration.current
    ) {
      ctx.setRecentFiles(recent);
    }
  });
  void settled(engineClient.entitlementStatus(), {
    tier: 'free' as const,
    offline_grace_active: false,
  }).then((ent) => {
    if (!ctx.isCancelled()) ctx.setEntitlement(ent);
  });
  void settled(engineClient.getSnapshotHotkeyStatus(), null).then((status) => {
    if (!ctx.isCancelled()) ctx.setSnapshotHotkey(status);
  });
  void ctx.pref('ad_privacy_consent').then((saved) => {
    if (!ctx.isCancelled() && typeof saved === 'boolean') ctx.setAdPrivacyConsent(saved);
  });
}
