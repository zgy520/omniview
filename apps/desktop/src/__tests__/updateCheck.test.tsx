import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { AboutSection } from '../components/AboutSection';
import { UpdateToast } from '../components/UpdateToast';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import {
  DEFAULT_UPDATE_CHECK_PREFS,
  UPDATE_CHECK_INITIAL_DELAY_MS,
  UPDATE_CHECK_PREF_KEY,
  UPDATE_CHECK_RELEASES_FALLBACK_URL,
  applyUpdateCheckResult,
  compareSemver,
  formatLocalCalendarDate,
  getAvailableUpdate,
  isVersionNewer,
  msUntilNextDailyCheck,
  parseUpdateCheckPrefs,
  sanitizeReleaseUrl,
  shouldRunStartupCheck,
  shouldShowUpdateToast,
} from '../utils/updateCheck';

async function withMockTauriRuntime<T>(fn: () => Promise<T> | T): Promise<T> {
  const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
  const prev = win.__TAURI_INTERNALS__;
  win.__TAURI_INTERNALS__ = { invoke: vi.fn() };
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete win.__TAURI_INTERNALS__;
    else win.__TAURI_INTERNALS__ = prev;
  }
}

async function renderAppWithI18n() {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  return render(
    <I18nextProvider i18n={i18n}>
      <App />
    </I18nextProvider>,
  );
}

describe('UI-03 update check pure helpers', () => {
  it('compares SemVer versions and rejects prerelease remotes', () => {
    expect(compareSemver('0.3.0', 'v0.3.1')).toBeLessThan(0);
    expect(compareSemver('v0.3.0', '0.3.0+build.1')).toBe(0);
    expect(compareSemver('0.10.0', '0.3.9')).toBeGreaterThan(0);
    expect(compareSemver('0.3.0-beta.1', '0.3.0')).toBeLessThan(0);
    expect(compareSemver('bad', '0.3.0')).toBeNull();

    expect(isVersionNewer('0.3.0', 'v0.4.0')).toBe(true);
    expect(isVersionNewer('0.3.0', 'v0.3.0')).toBe(false);
    expect(isVersionNewer('0.3.0', 'v0.2.9')).toBe(false);
    expect(isVersionNewer('0.3.0', 'v0.5.0-rc.1')).toBe(false);
  });

  it('sanitizes persisted prefs and release URLs defensively', () => {
    expect(sanitizeReleaseUrl('https://github.com/zgy520/omniview/releases/tag/v0.4.0')).toBe(
      'https://github.com/zgy520/omniview/releases/tag/v0.4.0',
    );
    expect(sanitizeReleaseUrl('https://evil.example/zgy520/omniview/releases/tag/v0.4.0')).toBe(
      UPDATE_CHECK_RELEASES_FALLBACK_URL,
    );

    const parsed = parseUpdateCheckPrefs({
      enabled: false,
      lastCheckedDate: '2026-12-20',
      ignoredVersion: 'v0.4.0',
      notifiedVersion: 'v0.4.0',
      cachedLatest: {
        version: 'v0.4.0',
        releaseUrl: 'https://evil.example/phish',
        publishedAt: '2026-12-20T02:00:00Z',
        notesExcerpt: 'Release notes',
      },
    });
    expect(parsed.enabled).toBe(false);
    expect(parsed.ignoredVersion).toBe('0.4.0');
    expect(parsed.notifiedVersion).toBe('0.4.0');
    expect(parsed.cachedLatest?.releaseUrl).toBe(UPDATE_CHECK_RELEASES_FALLBACK_URL);
  });

  it('handles daily startup and fixed 10:00 scheduling accurately', () => {
    const morning = new Date(2026, 11, 20, 8, 30, 0);
    const today = formatLocalCalendarDate(morning);
    expect(shouldRunStartupCheck(DEFAULT_UPDATE_CHECK_PREFS, morning)).toBe(true);
    expect(
      shouldRunStartupCheck({ ...DEFAULT_UPDATE_CHECK_PREFS, enabled: false }, morning),
    ).toBe(false);
    expect(
      shouldRunStartupCheck({ ...DEFAULT_UPDATE_CHECK_PREFS, lastCheckedDate: today }, morning),
    ).toBe(false);

    // Already checked today -> next trigger is tomorrow at 10:00 (25.5h later).
    const msTomorrow = msUntilNextDailyCheck(
      { ...DEFAULT_UPDATE_CHECK_PREFS, lastCheckedDate: today },
      morning,
      10,
    );
    expect(msTomorrow).toBe(25.5 * 3600 * 1000);

    // Not yet checked today at 08:30 -> today at 10:00 (1.5h later).
    const msToday = msUntilNextDailyCheck(DEFAULT_UPDATE_CHECK_PREFS, morning, 10);
    expect(msToday).toBe(1.5 * 3600 * 1000);

    // Not yet checked today at 11:00 -> due immediately (0 ms).
    const late = new Date(2026, 11, 20, 11, 0, 0);
    expect(msUntilNextDailyCheck(DEFAULT_UPDATE_CHECK_PREFS, late, 10)).toBe(0);
  });

  it('applies check results, clears stale updates after upgrade, and enforces once-per-version toast', () => {
    const now = new Date(2026, 11, 20, 10, 0, 0);
    const updated = applyUpdateCheckResult(
      DEFAULT_UPDATE_CHECK_PREFS,
      {
        status: 'update_available',
        current_version: '0.3.0',
        latest_version: '0.4.0',
        release_url: 'https://github.com/zgy520/omniview/releases/tag/v0.4.0',
        published_at: '2026-12-20T01:00:00Z',
        notes_excerpt: 'Fixes and improvements.',
      },
      now,
    );
    expect(updated.lastCheckedDate).toBe('2026-12-20');
    expect(getAvailableUpdate(updated, '0.3.0')?.version).toBe('0.4.0');
    // After user upgrades to 0.4.0, cached 0.4.0 is no longer an update.
    expect(getAvailableUpdate(updated, '0.4.0')).toBeNull();

    expect(
      shouldShowUpdateToast(updated, '0.3.0', {
        isPrimaryWindow: true,
        zenMode: false,
        dismissedThisSession: false,
      }),
    ).toBe(true);
    expect(
      shouldShowUpdateToast(updated, '0.3.0', {
        isPrimaryWindow: false,
        zenMode: false,
        dismissedThisSession: false,
      }),
    ).toBe(false);
    expect(
      shouldShowUpdateToast(updated, '0.3.0', {
        isPrimaryWindow: true,
        zenMode: true,
        dismissedThisSession: false,
      }),
    ).toBe(false);
    expect(
      shouldShowUpdateToast({ ...updated, notifiedVersion: '0.4.0' }, '0.3.0', {
        isPrimaryWindow: true,
        zenMode: false,
        dismissedThisSession: false,
      }),
    ).toBe(false);
    expect(
      shouldShowUpdateToast({ ...updated, ignoredVersion: '0.4.0' }, '0.3.0', {
        isPrimaryWindow: true,
        zenMode: false,
        dismissedThisSession: false,
      }),
    ).toBe(false);
  });
});

describe('UI-03 UpdateToast and AboutSection UI', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders UpdateToast non-blockingly and fires download/later/ignore actions', async () => {
    const onDownload = vi.fn();
    const onLater = vi.fn();
    const onIgnore = vi.fn();
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <UpdateToast
          version="0.4.0"
          publishedAt="2026-12-20T08:00:00Z"
          onDownload={onDownload}
          onLater={onLater}
          onIgnore={onIgnore}
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('update-toast')).toHaveTextContent('0.4.0');
    fireEvent.click(screen.getByTestId('update-toast-download-btn'));
    fireEvent.click(screen.getByTestId('update-toast-later-btn'));
    fireEvent.click(screen.getByTestId('update-toast-ignore-btn'));
    expect(onDownload).toHaveBeenCalledTimes(1);
    expect(onLater).toHaveBeenCalledTimes(1);
    expect(onIgnore).toHaveBeenCalledTimes(1);
  });

  it('shows error state with retry and Releases fallback link in AboutSection', async () => {
    vi.spyOn(engineClient, 'pluginStatus').mockRejectedValue(new Error('no bridge'));
    const onCheckNow = vi.fn();
    const onOpenReleasesPage = vi.fn();
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <AboutSection
          version="0.3.0"
          update={{
            autoCheckEnabled: true,
            onToggleAutoCheck: vi.fn(),
            status: 'error',
            checking: false,
            lastCheckedDate: null,
            availableUpdate: null,
            ignoredVersion: null,
            onCheckNow,
            onDownload: vi.fn(),
            onIgnoreVersion: vi.fn(),
            onOpenReleasesPage,
          }}
        />
      </I18nextProvider>,
    );
    fireEvent.click(screen.getByTestId('about-update-retry-btn'));
    fireEvent.click(screen.getByTestId('about-update-releases-link'));
    expect(onCheckNow).toHaveBeenCalledTimes(1);
    expect(onOpenReleasesPage).toHaveBeenCalledTimes(1);
  });
});

describe('UI-03 App scheduling and once-per-version reminder flow', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      secondaryDocId: null,
      zenMode: false,
      viewerStates: {},
      lastError: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  it('delays auto-check by 2000ms, shows toast once, and persists notifiedVersion on Later', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const prefsStore: Record<string, unknown> = {};
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) =>
      (prefsStore[key] ?? null) as never,
    );
    const prefsSetSpy = vi.spyOn(engineClient, 'prefsSet').mockImplementation(async (key, val) => {
      prefsStore[key] = val;
    });
    const checkSpy = vi.spyOn(engineClient, 'appCheckUpdate').mockResolvedValue({
      status: 'update_available',
      current_version: '0.3.0',
      latest_version: '9.9.9',
      release_url: 'https://github.com/zgy520/omniview/releases/tag/v9.9.9',
      published_at: '2026-12-20T01:00:00Z',
      notes_excerpt: 'Major update notes.',
    });
    vi.spyOn(engineClient, 'openExternalUrl').mockResolvedValue(undefined);
    vi.useFakeTimers();

    await withMockTauriRuntime(async () => {
      render(
        <I18nextProvider i18n={i18n}>
          <App />
        </I18nextProvider>,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(checkSpy).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INITIAL_DELAY_MS - 10);
      });
      expect(checkSpy).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(checkSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('update-toast')).toBeVisible();
      expect(screen.getByTestId('settings-update-dot')).toBeVisible();
      expect(screen.getByTestId('home-update-banner')).toBeVisible();

      fireEvent.click(screen.getByTestId('update-toast-later-btn'));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.queryByTestId('update-toast')).not.toBeInTheDocument();
      // Dot & Home banner remain visible after "Later".
      expect(screen.getByTestId('settings-update-dot')).toBeVisible();
      expect(screen.getByTestId('home-update-banner')).toBeVisible();
      expect(prefsSetSpy).toHaveBeenCalledWith(
        UPDATE_CHECK_PREF_KEY,
        expect.objectContaining({ notifiedVersion: '9.9.9' }),
      );
    });
  });

  it('skips auto-check when disabled in preferences', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) => {
      if (key === UPDATE_CHECK_PREF_KEY) {
        return { ...DEFAULT_UPDATE_CHECK_PREFS, enabled: false } as never;
      }
      return null;
    });
    const checkSpy = vi.spyOn(engineClient, 'appCheckUpdate');
    vi.useFakeTimers();

    await withMockTauriRuntime(async () => {
      render(
        <I18nextProvider i18n={i18n}>
          <App />
        </I18nextProvider>,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INITIAL_DELAY_MS + 5_000);
      });
      expect(checkSpy).not.toHaveBeenCalled();
    });
  });

  it('fails silently on automatic check without showing shell error banners', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    const prefsSetSpy = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue(undefined);
    const checkSpy = vi
      .spyOn(engineClient, 'appCheckUpdate')
      .mockRejectedValue(new Error('offline'));
    vi.useFakeTimers();

    await withMockTauriRuntime(async () => {
      render(
        <I18nextProvider i18n={i18n}>
          <App />
        </I18nextProvider>,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INITIAL_DELAY_MS + 10);
      });
      expect(checkSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('shell-error-banner')).not.toBeInTheDocument();
      expect(screen.queryByTestId('update-toast')).not.toBeInTheDocument();
      expect(prefsSetSpy).not.toHaveBeenCalledWith(UPDATE_CHECK_PREF_KEY, expect.anything());
    });
  });

  it('opens validated release URL and marks version notified on Download', async () => {
    const today = formatLocalCalendarDate(new Date());
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) => {
      if (key === UPDATE_CHECK_PREF_KEY) {
        return {
          enabled: true,
          lastCheckedDate: today,
          ignoredVersion: null,
          notifiedVersion: null,
          cachedLatest: {
            version: '9.9.9',
            releaseUrl: 'https://github.com/zgy520/omniview/releases/tag/v9.9.9',
            publishedAt: '2026-12-20T01:00:00Z',
            notesExcerpt: 'Release notes.',
          },
        } as never;
      }
      return null;
    });
    const prefsSetSpy = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue(undefined);
    const openSpy = vi.spyOn(engineClient, 'openExternalUrl').mockResolvedValue(undefined);

    await renderAppWithI18n();
    await waitFor(() => expect(screen.getByTestId('update-toast')).toBeVisible());
    fireEvent.click(screen.getByTestId('update-toast-download-btn'));
    expect(openSpy).toHaveBeenCalledWith('https://github.com/zgy520/omniview/releases/tag/v9.9.9');
    await waitFor(() =>
      expect(prefsSetSpy).toHaveBeenCalledWith(
        UPDATE_CHECK_PREF_KEY,
        expect.objectContaining({ notifiedVersion: '9.9.9' }),
      ),
    );
  });

  it('backs off until next day 10:00 without spin-looping after a silent failure past 10:00', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    const checkSpy = vi
      .spyOn(engineClient, 'appCheckUpdate')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({
        status: 'up_to_date',
        current_version: '0.3.0',
        latest_version: '0.3.0',
        release_url: 'https://github.com/zgy520/omniview/releases/latest',
        published_at: null,
        notes_excerpt: null,
      });
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 11, 0, 0));

    await withMockTauriRuntime(async () => {
      render(
        <I18nextProvider i18n={i18n}>
          <App />
        </I18nextProvider>,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INITIAL_DELAY_MS + 10);
      });
      expect(checkSpy).toHaveBeenCalledTimes(1);

      // Must not spin every 1s after a failed check past 10:00.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(checkSpy).toHaveBeenCalledTimes(1);

      // Advance to the next day at 10:00 (23h from 11:00 minus ~62s already elapsed).
      const nextDayTenAm = new Date(2026, 11, 21, 10, 0, 0).getTime();
      const remaining = Math.max(0, nextDayTenAm - Date.now()) + 1_000;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(remaining);
      });
      expect(checkSpy).toHaveBeenCalledTimes(2);
    });
  });
});
