import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AboutUpdateProps, UpdateCheckViewStatus } from '../components/AboutSection';
import { engineClient } from '../services/engineClient';
import { isTauriRuntime } from '../services/transport';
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
} from '../utils/updateCheck';

export interface UseAppUpdateCheckOptions {
  isSecondaryWindow: boolean;
  zenMode: boolean;
}

export function useAppUpdateCheck({ isSecondaryWindow, zenMode }: UseAppUpdateCheckOptions) {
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

  const currentAppVersion = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';

  const hydrateUpdatePrefs = useCallback(
    (saved: unknown) => {
      const parsed = parseUpdateCheckPrefs(saved);
      updatePrefsRef.current = parsed;
      setUpdatePrefs(parsed);
      if (getAvailableUpdate(parsed, currentAppVersion, { includeIgnored: true })) {
        setUpdateCheckStatus('available');
      }
      setUpdatePrefsLoaded(true);
    },
    [currentAppVersion],
  );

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

  const dismissHomeUpdateBanner = useCallback(() => {
    setHomeUpdateDismissed(true);
    handleDismissUpdateToast();
  }, [handleDismissUpdateToast]);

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

  return {
    hydrateUpdatePrefs,
    availableUpdate,
    homeUpdateDismissed,
    showUpdateToast,
    updateProps,
    handleDownloadUpdate,
    handleDismissUpdateToast,
    dismissHomeUpdateBanner,
    handleIgnoreUpdateVersion,
  };
}
