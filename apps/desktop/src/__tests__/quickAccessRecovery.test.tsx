import { render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExplorerSidebar } from '../components/explorer/ExplorerSidebar';
import {
  flushQuickAccess,
  getQuickAccess,
  getQuickAccessSaveFailed,
  loadQuickAccess,
  noteRecent,
  pruneRecent,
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
          mode="tree" onMode={vi.fn()} workRoot={null} onWorkRoot={vi.fn()} canSetRoot focusPanel={null}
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

  it.each([
    { initial: [] as string[], afterRecovery: ['file:///a/', 'file:///b/'], final: ['file:///b/'] },
    { initial: ['file:///a/'], afterRecovery: ['file:///b/'], final: ['file:///b/', 'file:///a/'] },
  ])('acknowledges only the recovered prefix, then persists a reversal made during that write', async ({ initial, afterRecovery, final }) => {
    const a = 'file:///a/';
    const b = 'file:///b/';
    let stored = { pinned: initial, recent: [] };
    vi.spyOn(engineClient, 'historyGet').mockResolvedValue({ recent_epoch: 1, record_recent_files: true } as never);
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async () => stored as never);
    let release!: () => void;
    let releaseLast!: () => void;
    const writes = vi.spyOn(engineClient, 'prefsSet')
      .mockRejectedValueOnce(new Error('transient'))
      .mockImplementationOnce(async (_key, value) => {
        await new Promise<void>(resolve => { release = resolve; });
        stored = value as typeof stored;
      })
      .mockImplementationOnce(async (_key, value) => {
        await new Promise<void>(resolve => { releaseLast = resolve; });
        stored = value as typeof stored;
      });
    resetQuickAccessForTest(stored);
    updateQuickAccess(s => togglePinned(s, a));
    await waitFor(() => expect(getQuickAccessSaveFailed()).toBe(true));
    updateQuickAccess(s => togglePinned(s, b));
    await waitFor(() => expect(release).toBeDefined());
    expect(getQuickAccess().pinned).toEqual(afterRecovery);
    updateQuickAccess(s => togglePinned(s, a));
    expect(getQuickAccess().pinned).toEqual(final);
    release();
    await waitFor(() => expect(releaseLast).toBeDefined());
    expect(stored.pinned).toEqual(afterRecovery);
    expect(getQuickAccess().pinned).toEqual(final);
    expect(getQuickAccessSaveFailed()).toBe(true);
    releaseLast();
    await waitFor(() => expect(getQuickAccessSaveFailed()).toBe(false));
    expect(writes).toHaveBeenCalledTimes(3);
    expect(stored.pinned).toEqual(final);
    expect(getQuickAccess().pinned).toEqual(final);
  });

  it('retains repeated failures, merges another window’s pin, and does not revive cleared history', async () => {
    const a = 'file:///a/', b = 'file:///b/', remote = 'file:///remote/';
    let policy = { recent_epoch: 1, record_recent_files: true };
    let stored = { pinned: [] as string[], recent: [] as {uri: string; at: number; epoch: number}[] };
    vi.spyOn(engineClient, 'historyGet').mockImplementation(async () => policy as never);
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async () => stored as never);
    const writes = vi.spyOn(engineClient, 'prefsSet')
      .mockRejectedValueOnce(new Error('first'))
      .mockRejectedValueOnce(new Error('second'))
      .mockImplementation(async (_key, value) => { stored = value as typeof stored; });
    resetQuickAccessForTest(stored);
    updateQuickAccess(s => togglePinned(s, a));
    await waitFor(() => expect(getQuickAccessSaveFailed()).toBe(true));
    updateQuickAccess(s => noteRecent(s, a, { privacy: false, epoch: 1, now: 10 }));
    await waitFor(() => expect(writes).toHaveBeenCalledTimes(2));
    // Another window clears history and adds its own pin while both our edits
    // are still unacknowledged. The final save must preserve that intent.
    policy = { recent_epoch: 2, record_recent_files: true };
    stored = { pinned: [remote], recent: [{ uri: remote, at: 20, epoch: 2 }] };
    updateQuickAccess(s => pruneRecent(s, { privacy: false, epoch: 2 }));
    updateQuickAccess(s => togglePinned(s, b));
    await waitFor(() => expect(getQuickAccessSaveFailed()).toBe(false));
    expect(stored).toEqual({ pinned: [remote, a, b], recent: [{ uri: remote, at: 20, epoch: 2 }] });
    expect(getQuickAccess()).toEqual(stored);
  });

  it('keeps queued first-load edits if write-back fails and a newer edit arrives before recovery', async () => {
    const savedPin = 'file:///saved/', a = 'file:///a/', b = 'file:///b/';
    let stored = { pinned: [savedPin], recent: [] };
    let releaseRead!: () => void;
    let rejectFirst!: () => void;
    vi.spyOn(engineClient, 'historyGet').mockResolvedValue({ recent_epoch: 1, record_recent_files: true } as never);
    vi.spyOn(engineClient, 'prefsGet').mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { releaseRead = resolve; });
      return stored as never;
    }).mockImplementation(async () => stored as never);
    vi.spyOn(engineClient, 'prefsSet').mockImplementationOnce(async () => {
      await new Promise<void>((_resolve, reject) => { rejectFirst = () => reject(new Error('write failed')); });
    }).mockImplementation(async (_key, value) => { stored = value as typeof stored; });
    resetQuickAccessForTest(undefined, { loaded: false });
    const firstLoad = loadQuickAccess();
    updateQuickAccess(s => togglePinned(s, a));
    releaseRead();
    await waitFor(() => expect(rejectFirst).toBeDefined());
    updateQuickAccess(s => togglePinned(s, a));
    updateQuickAccess(s => togglePinned(s, b));
    rejectFirst();
    await firstLoad;
    await waitFor(() => expect(stored.pinned).toEqual([savedPin, b]));
    expect(getQuickAccess().pinned).toEqual([savedPin, b]);
    expect(getQuickAccessSaveFailed()).toBe(false);
  });


  it('serializes a second window between recovery and a later reversal without replaying confirmed edits', async () => {
    const a = 'file:///a/', b = 'file:///b/', other = 'file:///other/';
    let stored = { pinned: [] as string[], recent: [] };
    let shared = Promise.resolve();
    const request = vi.fn((_key: string, run: () => Promise<void>) => {
      const next = shared.then(run);
      shared = next.catch(() => {});
      return next;
    });
    vi.stubGlobal('navigator', { locks: { request } });
    try {
      vi.spyOn(engineClient, 'historyGet').mockResolvedValue({ recent_epoch: 1, record_recent_files: true } as never);
      vi.spyOn(engineClient, 'prefsGet').mockImplementation(async () => stored as never);
      let release!: () => void;
      vi.spyOn(engineClient, 'prefsSet').mockRejectedValueOnce(new Error('transient'))
        .mockImplementationOnce(async (_, value) => {
          await new Promise<void>(resolve => { release = resolve; });
          stored = value as typeof stored;
        }).mockImplementation(async (_, value) => { stored = value as typeof stored; });
      resetQuickAccessForTest(stored);
      updateQuickAccess(s => togglePinned(s, a));
      await waitFor(() => expect(getQuickAccessSaveFailed()).toBe(true));
      updateQuickAccess(s => togglePinned(s, b));
      await waitFor(() => expect(release).toBeDefined());
      // An independent window uses the same named preference lock.
      void request('explorer.quick_access', async () => {
        stored = { ...stored, pinned: [...stored.pinned, other] };
      });
      updateQuickAccess(s => togglePinned(s, a));
      release();
      await shared;
      expect(stored.pinned).toEqual([b, other]);
      expect(getQuickAccess().pinned).toEqual([b, other]);
      expect(getQuickAccessSaveFailed()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('flushQuickAccess waits for an in-flight prefsSet before resolving', async () => {
    const a = 'file:///a/';
    let release!: () => void;
    let settled = false;
    vi.spyOn(engineClient, 'historyGet').mockResolvedValue(
      { recent_epoch: 1, record_recent_files: true } as never,
    );
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue({ pinned: [], recent: [] });
    vi.spyOn(engineClient, 'prefsSet').mockImplementation(
      () => new Promise<void>((resolve) => { release = resolve; }),
    );
    resetQuickAccessForTest();

    updateQuickAccess((s) => togglePinned(s, a));
    await waitFor(() => expect(release).toBeDefined());
    const flushing = flushQuickAccess().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await flushing;
    expect(settled).toBe(true);
    expect(getQuickAccessSaveFailed()).toBe(false);
  });

});
