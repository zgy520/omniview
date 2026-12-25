import { render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExplorerSidebar } from '../components/explorer/ExplorerSidebar';
import {
  getQuickAccess,
  getQuickAccessSaveFailed,
  loadQuickAccess,
  resetQuickAccessForTest,
  togglePinned,
  updateQuickAccess,
} from '../components/explorer/quickAccess';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';

describe('quick access recovery', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetQuickAccessForTest();
  });

  it('first read failure retries with backoff and merges edits queued meanwhile', async () => {
    vi.useFakeTimers();
    const a = 'file:///a/';
    const b = 'file:///b/';
    vi.spyOn(engineClient, 'historyGet').mockResolvedValue(
      { recent_epoch: 1, record_recent_files: true } as never,
    );
    const prefsGet = vi.spyOn(engineClient, 'prefsGet')
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue({ pinned: [a], recent: [] });
    const prefsSet = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    resetQuickAccessForTest(undefined, { loaded: false });

    await loadQuickAccess();
    expect(prefsGet).toHaveBeenCalledTimes(1);
    // Edit during the outage is queued, not dropped, and does not storm.
    updateQuickAccess((s) => togglePinned(s, b));
    updateQuickAccess((s) => togglePinned(s, 'file:///c/'));
    expect(prefsGet).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(prefsGet).toHaveBeenCalledTimes(2);
    expect(getQuickAccess().pinned).toEqual([a, b, 'file:///c/']);
    expect(prefsSet).toHaveBeenCalledWith(
      'explorer.quick_access',
      expect.objectContaining({ pinned: [a, b, 'file:///c/'] }),
    );
    expect(getQuickAccessSaveFailed()).toBe(false);
  });

  it('save failure is visible in the sidebar and clears after a successful save', async () => {
    const a = 'file:///a/';
    const b = 'file:///b/';
    vi.spyOn(engineClient, 'historyGet').mockResolvedValue(
      { recent_epoch: 1, record_recent_files: true } as never,
    );
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue({ pinned: [], recent: [] });
    const prefsSet = vi.spyOn(engineClient, 'prefsSet')
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValue();
    resetQuickAccessForTest();

    updateQuickAccess((s) => togglePinned(s, a));
    await waitFor(() => expect(getQuickAccessSaveFailed()).toBe(true));
    // Optimistic edit stays visible; it just is not pretending to persist.
    expect(getQuickAccess().pinned).toEqual([a]);

    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerSidebar
          uri="file:///root/"
          locale="en"
          width={200}
          quickAccess={getQuickAccess()}
          locations={{ locations: [], volumes: [], volume_generation: 0 } as never}
          collapsed={new Set()}
          onToggleSection={vi.fn()}
          onNavigate={vi.fn()}
          renderTreeNode={() => null}
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('quick-access-save-failed')).toHaveTextContent(/could not be saved/i);

    updateQuickAccess((s) => togglePinned(s, b));
    await waitFor(() => expect(getQuickAccessSaveFailed()).toBe(false));
    expect(prefsSet).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByTestId('quick-access-save-failed')).toBeNull());
  });

  it('a failed pin is not lost when a later pin saves successfully', async () => {
    const a = 'file:///a/';
    const b = 'file:///b/';
    vi.spyOn(engineClient, 'historyGet').mockResolvedValue(
      { recent_epoch: 1, record_recent_files: true } as never,
    );
    // prefsGet reflects only what prefsSet actually persisted.
    let stored: unknown = { pinned: [], recent: [] };
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async () => stored as never);
    const prefsSet = vi.spyOn(engineClient, 'prefsSet')
      .mockRejectedValueOnce(new Error('disk full'))
      .mockImplementation(async (_key: string, value: unknown) => { stored = value; });
    resetQuickAccessForTest();

    updateQuickAccess((s) => togglePinned(s, a));
    await waitFor(() => expect(getQuickAccessSaveFailed()).toBe(true));
    expect(stored).toEqual({ pinned: [], recent: [] });

    updateQuickAccess((s) => togglePinned(s, b));
    await waitFor(() => expect(getQuickAccessSaveFailed()).toBe(false));
    // Both intents persisted together; A must not silently vanish.
    expect(prefsSet).toHaveBeenLastCalledWith(
      'explorer.quick_access',
      expect.objectContaining({ pinned: [a, b] }),
    );
    expect(stored).toEqual(expect.objectContaining({ pinned: [a, b] }));
    expect(getQuickAccess().pinned).toEqual([a, b]);
  });

  it('pending intent retries on a later load trigger without a new edit', async () => {
    const a = 'file:///a/';
    vi.spyOn(engineClient, 'historyGet').mockResolvedValue(
      { recent_epoch: 1, record_recent_files: true } as never,
    );
    let stored: unknown = { pinned: [], recent: [] };
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async () => stored as never);
    vi.spyOn(engineClient, 'prefsSet')
      .mockRejectedValueOnce(new Error('disk full'))
      .mockImplementation(async (_key: string, value: unknown) => { stored = value; });
    resetQuickAccessForTest();

    updateQuickAccess((s) => togglePinned(s, a));
    await waitFor(() => expect(getQuickAccessSaveFailed()).toBe(true));

    // Reopening the explorer re-triggers load; that must flush the pending pin.
    await loadQuickAccess();
    await waitFor(() => expect(getQuickAccessSaveFailed()).toBe(false));
    expect(stored).toEqual(expect.objectContaining({ pinned: [a] }));
  });
});
