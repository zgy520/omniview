import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { CommandPalette } from '../components/CommandPalette';
import { SettingsModal } from '../components/SettingsModal';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import {
  clearImageDirectoryCache,
  getHeldSiblingWindow,
  holdSiblingWindow,
} from '../components/image/imageDirectoryCache';
import { createDormantTabPlaceholder, useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/core';
import { sanitizeErrorParamsForDisplay } from '../utils/appError';
import { trapModalFocusKeyDown } from '../utils/focusTrap';
import { attemptSessionCandidates } from '../utils/startup';
import { wholeDirectory } from './support/imageSiblings';

function makeDoc(docId: number, uri: string, title: string): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `fid-${docId}`,
    fast_fingerprint: `fp-${docId}`,
    canonical_key: null,
    identity_verified: false,
    uri,
    viewer_kind: 'shell-hardening-unknown',
    capabilities: {
      read: true,
      search: false,
      outline: false,
      text_extract: false,
      edit: false,
      export: false,
    },
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    metadata: { title, mime_or_ext: 'txt', size_bytes: 128 },
    open_ms: 5,
  };
}

async function renderApp() {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  render(
    <I18nextProvider i18n={i18n}>
      <App />
    </I18nextProvider>,
  );
  return i18n;
}

describe('shell hardening (review item 9)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      viewerStates: {},
      recentFiles: [],
      lastError: null,
      shellErrors: [],
      wakeErrors: {},
      zenMode: false,
      trayHibernated: false,
      hibernatedDocIds: [],
      protectedDocIds: [],
      entitlement: { tier: 'free', offline_grace_active: false },
    });
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'takeLaunchFileUris').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'onOpenExternalUri').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'onDragState').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'onCloseRequested').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'onQuitRequested').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'traySetLabels').mockResolvedValue();
    vi.spyOn(engineClient, 'trayDestroy').mockResolvedValue();
  });

  it('registers listeners first and opens the launch file without waiting for entitlement/recent', async () => {
    const order: string[] = [];
    vi.spyOn(engineClient, 'onOpenExternalUri').mockImplementation(async () => {
      order.push('listen');
      return () => {};
    });
    vi.spyOn(engineClient, 'takeLaunchFileUris').mockImplementation(async () => {
      order.push('take-launch');
      return ['file:///D:/docs/launch.txt'];
    });
    // Non-core work that never lands must not hold the first file hostage.
    vi.spyOn(engineClient, 'entitlementStatus').mockReturnValue(new Promise(() => {}));
    vi.spyOn(engineClient, 'docListRecent').mockReturnValue(new Promise(() => {}));
    vi.spyOn(engineClient, 'docOpen').mockResolvedValue(
      makeDoc(11, 'file:///D:/docs/launch.txt', 'launch.txt'),
    );

    await renderApp();

    expect(await screen.findByTestId('titlebar-filename')).toHaveTextContent('launch.txt');
    expect(order).toEqual(['listen', 'take-launch']);
  });

  it('bounds session candidate attempts and reports late opens for cleanup', async () => {
    let resolveLate: ((v: string) => void) | undefined;
    const late = new Promise<string>((resolve) => {
      resolveLate = resolve;
    });
    const onLateOpened = vi.fn();
    const result = await attemptSessionCandidates(
      ['file:///slow.txt', 'file:///fast.txt'],
      (uri) => (uri.includes('slow') ? late : Promise.resolve('fast-doc')),
      { totalMs: 500, perCandidateMs: 30, onLateOpened },
    );
    expect(result.opened).toBe('fast-doc');
    expect(result.timedOutUris.has('file:///slow.txt')).toBe(true);
    resolveLate?.('slow-doc');
    await waitFor(() => expect(onLateOpened).toHaveBeenCalledWith('file:///slow.txt', 'slow-doc'));
  });

  it('keeps a dormant tab whose wake fails, with retry/remove actions', async () => {
    const dormant = createDormantTabPlaceholder('file:///D:/docs/gone.txt', -42);
    useAppStore.setState({
      tabs: [dormant],
      activeDocId: dormant.doc_id,
      hibernatedDocIds: [dormant.doc_id],
    });
    const openSpy = vi
      .spyOn(engineClient, 'docOpen')
      .mockRejectedValue({ code: 'FILE_NOT_FOUND', params: { uri: dormant.uri }, recoverable: true });

    await renderApp();

    const placeholder = await screen.findByTestId('wake-error-placeholder');
    expect(placeholder).toHaveTextContent('gone.txt');
    // The session entry survives the failed wake.
    expect(useAppStore.getState().tabs.map((tb) => tb.doc_id)).toContain(-42);
    expect(screen.getByTestId('open-tab--42')).toHaveAttribute('data-wake-error', 'true');

    openSpy.mockResolvedValue(makeDoc(43, dormant.uri, 'gone.txt'));
    fireEvent.click(screen.getByTestId('wake-error-retry-btn'));
    await waitFor(() => {
      expect(useAppStore.getState().tabs.map((tb) => tb.doc_id)).toEqual([43]);
    });
    expect(screen.queryByTestId('wake-error-placeholder')).not.toBeInTheDocument();
  });

  it('close-all continues past a failing tab and keeps it open with a retryable error', async () => {
    const tabs = [1, 2, 3].map((id) => makeDoc(id, `file:///D:/docs/${id}.txt`, `${id}.txt`));
    useAppStore.setState({ tabs, activeDocId: 1 });
    const closeSpy = vi.spyOn(engineClient, 'docClose').mockImplementation(async (docId) => {
      if (docId === 2) throw { code: 'INTERNAL_ERROR', params: { detail: 'x' }, recoverable: true };
    });

    await renderApp();
    fireEvent.click(await screen.findByTestId('tab-list-menu-btn'));
    fireEvent.click(screen.getByRole('button', { name: 'Close All Tabs' }));

    await waitFor(() => {
      expect(useAppStore.getState().tabs.map((tb) => tb.doc_id)).toEqual([2]);
    });
    const banner = await screen.findByTestId('shell-error-banner');
    expect(banner).toHaveTextContent('2.txt');

    closeSpy.mockResolvedValue();
    fireEvent.click(screen.getByTestId('shell-error-retry-btn'));
    await waitFor(() => expect(useAppStore.getState().tabs).toEqual([]));
  });

  it('focuses quick open immediately, filters during I/O and cancels stale listings', async () => {
    let finish!: (result: Awaited<ReturnType<typeof engineClient.pickerList>>) => void;
    const scan = vi.spyOn(engineClient, 'pickerList')
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue({ entries: [{ name: 'new.txt', uri: 'file:///docs/new.txt', directory: false }], truncated: false });
    const cancel = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    const native = vi.spyOn(engineClient, 'pickFileUris').mockResolvedValue([]);
    await renderApp();
    const trigger = screen.getByRole('button', { name: 'Open File' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'o', ctrlKey: true });
    const input = screen.getByRole('combobox', { name: 'Filter by name' });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'report' } });
    expect(input).toHaveValue('report');
    fireEvent.click(screen.getByRole('button', { name: 'Documents' }));
    expect(cancel).toHaveBeenCalledWith(scan.mock.calls[0][0].requestId);
    expect(await screen.findByText('new.txt')).toBeVisible();
    await act(async () => finish({ entries: [], truncated: false }));
    expect(screen.getByText('new.txt')).toBeVisible();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('quick-picker')).toBeNull();
    expect(trigger).toHaveFocus();
    expect(native).not.toHaveBeenCalled();
  });

  it('navigates folders, orders by locale, and opens the selected files once', async () => {
    const folder = { name: 'archive', uri: 'file:///docs/archive/', directory: true };
    const files = [10, 2].map((n) => ({ name: n + '.txt', uri: folder.uri + n + '.txt', directory: false }));
    const scan = vi.spyOn(engineClient, 'pickerList').mockResolvedValueOnce({ entries: [folder], truncated: false })
      .mockResolvedValue({ entries: files, truncated: false });
    const open = vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) =>
      makeDoc(files.findIndex((f) => f.uri === uri) + 21, uri, 'test'));
    await renderApp();
    fireEvent.click(screen.getByText('Open Files'));
    const input = screen.getByRole('combobox', { name: 'Filter by name' });
    await screen.findByText('archive');
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByText('10.txt');
    expect(scan.mock.calls[1][0].directory).toBe(folder.uri);
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('2.txt');
    fireEvent.keyDown(input, { key: ' ', ctrlKey: true });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: ' ', ctrlKey: true });
    expect(screen.getByRole('button', { name: 'Open (2)' })).toBeEnabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    expect(open.mock.calls.map(([uri]) => uri)).toEqual([files[1].uri, files[0].uri]);
    expect(screen.queryByTestId('quick-picker')).toBeNull();
  });

  it('keeps the system picker available after a directory error', async () => {
    vi.spyOn(engineClient, 'pickerList').mockRejectedValue(new Error('sensitive-path'));
    const native = vi.spyOn(engineClient, 'pickFileUris').mockResolvedValue([]);
    await renderApp();
    fireEvent.click(screen.getByRole('menuitem', { name: 'File' }));
    fireEvent.click(within(await screen.findByTestId('file-menu-popover')).getByText('Open File'));
    expect(await screen.findByText(/Cannot read this folder/)).toBeVisible();
    expect(screen.queryByText(/sensitive-path/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'System dialog…' }));
    expect(native).toHaveBeenCalledTimes(1);
  });

  it('shares one pending file picker across shortcuts, home, toolbar and menu until cancellation', async () => {
    let cancel!: (uris: string[]) => void;
    const pending = new Promise<string[]>((resolve) => { cancel = resolve; });
    const pick = vi.spyOn(engineClient, 'pickFileUris').mockResolvedValue([]).mockReturnValueOnce(pending);
    const open = vi.spyOn(engineClient, 'docOpen');
    await renderApp();

    const shortcut = { key: 'o', ctrlKey: true };
    fireEvent.keyDown(window, shortcut);
    fireEvent.click(screen.getByRole('button', { name: 'System dialog…' }));
    fireEvent.keyDown(window, shortcut);
    fireEvent.click(screen.getByText('Open Files'));
    fireEvent.click(screen.getByRole('button', { name: 'Open File' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'File' }));
    const menu = await screen.findByTestId('file-menu-popover');
    fireEvent.click(within(menu).getByText('Open File'));
    expect(pick).toHaveBeenCalledTimes(1);

    await act(async () => cancel([]));
    expect(open).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { ...shortcut, repeat: true });
    expect(pick).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Open Files'));
    fireEvent.click(screen.getByRole('button', { name: 'System dialog…' }));
    expect(pick).toHaveBeenCalledTimes(2);
  });

  it('allows a fresh picker while the previous selection is still opening', async () => {
    const uri = 'file:///docs/one.txt';
    const pick = vi.spyOn(engineClient, 'pickFileUris').mockResolvedValue([]).mockResolvedValueOnce([uri]);
    let finish!: (doc: DocOpenResponse) => void;
    const open = vi.spyOn(engineClient, 'docOpen').mockReturnValue(
      new Promise<DocOpenResponse>((resolve) => { finish = resolve; }),
    );
    await renderApp();
    fireEvent.click(screen.getByText('Open Files'));
    fireEvent.click(screen.getByRole('button', { name: 'System dialog…' }));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(window, { key: 'o', ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'System dialog…' }));
    expect(pick).toHaveBeenCalledTimes(2);
    await act(async () => finish(makeDoc(51, uri, 'one.txt')));
    expect(await screen.findByTestId('titlebar-filename')).toHaveTextContent('one.txt');
  });

  it('pick failure is visible and retryable; multi-open refreshes recent once', async () => {
    const uris = ['file:///D:/a.txt', `file:///D:/long%20${'b'.repeat(120)}.txt`, 'file:///D:/c.txt'];
    const pickSpy = vi
      .spyOn(engineClient, 'pickFileUris')
      .mockRejectedValueOnce(new Error('dialog exploded at C:\\secret\\path'))
      .mockResolvedValue(uris);
    vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) =>
      makeDoc(uris.indexOf(uri) + 1, uri, uri.split('/').pop() ?? uri),
    );
    const recentSpy = vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);

    await renderApp();
    fireEvent.click(screen.getByText('Open Files'));
    fireEvent.click(screen.getByRole('button', { name: 'System dialog…' }));
    const banner = await screen.findByTestId('shell-error-banner');
    expect(banner).not.toHaveTextContent('secret');

    recentSpy.mockClear();
    fireEvent.click(screen.getByTestId('shell-error-retry-btn'));
    await waitFor(() => expect(useAppStore.getState().tabs).toHaveLength(3));
    await waitFor(() => expect(useAppStore.getState().tabs.map((tab) => tab.uri)).toEqual(uris));
    expect(pickSpy).toHaveBeenCalledTimes(2);
    expect(recentSpy).toHaveBeenCalledTimes(1);
  });

  it('searches beyond the home preview without another request and preserves shell shortcuts', async () => {
    const files = Array.from({ length: 25 }, (_, i) => ({
      file_id: `r${i}`, display_name: `report-${i}.txt`, local_uri: `file:///docs/report-${i}.txt`,
      mime_or_ext: 'txt', file_size: 2048, last_opened_at: 100 - i,
    }));
    const target = files[24];
    const list = vi.spyOn(engineClient, 'docListRecent').mockResolvedValue(files);
    const pick = vi.spyOn(engineClient, 'pickFileUris').mockResolvedValue([]);
    const open = vi.spyOn(engineClient, 'docOpen').mockResolvedValue(makeDoc(25, target.local_uri, target.display_name));
    await renderApp();
    const input = await screen.findByRole('searchbox');
    expect(screen.queryByText(target.display_name)).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: '24 report' } });
    expect(screen.getByText(target.display_name)).toBeInTheDocument();
    expect(fireEvent.keyDown(input, { key: 'a', ctrlKey: true })).toBe(true);
    fireEvent.keyDown(input, { key: 'o', ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'System dialog…' }));
    await waitFor(() => expect(pick).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(input, { key: 'k', ctrlKey: true });
    expect(await screen.findByTestId('command-palette')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(input).toHaveValue('24 report');
    expect(list).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(useAppStore.getState().activeDocId).toBe(25));
    expect(open).toHaveBeenCalledWith(target.local_uri, { recentEpoch: 1 });
  });

  it('turning off recent recording clears the UI, palette and backend immediately', async () => {
    useAppStore.setState({
      recentFiles: [
        {
          file_id: 'r1',
          display_name: 'secret-plan.txt',
          local_uri: 'file:///D:/private/secret-plan.txt',
          mime_or_ext: 'txt',
          file_size: 10,
          last_opened_at: 1,
        },
      ],
    });
    const clearSpy = vi.spyOn(engineClient, 'historyApply').mockResolvedValue({
      record_recent_files: false, restore_session: true, recent_epoch: 2, restore_epoch: 1, workspace_seq: 0,
    });
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue(
      useAppStore.getState().recentFiles,
    );

    await renderApp();
    expect(await screen.findByText('secret-plan.txt')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'secret-plan' } });

    fireEvent.click(screen.getByLabelText('Settings'));
    fireEvent.click(await screen.findByTestId('record-recent-toggle'));
    await waitFor(() => expect(clearSpy).toHaveBeenCalledWith({
      expectedRecentEpoch: 1, expectedRestoreEpoch: 1, change: { kind: 'set_recording', enabled: false },
    }));
    fireEvent.click(within(screen.getByTestId('settings-modal')).getByText('Close'));

    await waitFor(() => expect(screen.queryByText('secret-plan.txt')).not.toBeInTheDocument());
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('secret-plan')).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const palette = await screen.findByTestId('command-palette');
    expect(within(palette).queryByText(/secret-plan/)).not.toBeInTheDocument();
  });

  it('clearing while filtered clears the saved session and discards delayed history responses', async () => {
    useAppStore.setState({
      recentFiles: [
        {
          file_id: 'r1',
          display_name: 'a.txt',
          local_uri: 'file:///D:/a.txt',
          mime_or_ext: 'txt',
          file_size: 10,
          last_opened_at: 1,
        },
      ],
    });
    const before = useAppStore.getState().recentFiles;
    let finish!: (files: typeof before) => void;
    const list = vi.spyOn(engineClient, 'docListRecent').mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const clear = vi.spyOn(engineClient, 'historyApply').mockResolvedValue({
      record_recent_files: true, restore_session: true, recent_epoch: 2, restore_epoch: 2, workspace_seq: 0,
    });

    await renderApp();
    await waitFor(() => expect(list).toHaveBeenCalledWith(100));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'missing' } });
    expect(screen.queryByTestId('recent-remove-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('recent-clear-btn')).toHaveTextContent('Clear All Recent Files & Saved Session');
    fireEvent.click(await screen.findByTestId('recent-clear-btn'));
    await waitFor(() => {
      expect(clear).toHaveBeenCalledWith({
        expectedRecentEpoch: 1, expectedRestoreEpoch: 1, change: { kind: 'clear_all' },
      });
    });
    await act(async () => finish(before));
    expect(list).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().recentFiles).toEqual([]);
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
  });

  it('error banner never renders raw detail and offers retry/reveal/default-app', async () => {
    expect(
      sanitizeErrorParamsForDisplay({ detail: 'token=abc C:\\Users\\x\\file.txt', uri: 'file:///D:/private/a.txt' }),
    ).toEqual({ detail: 'internal', uri: 'a.txt' });

    useAppStore.setState({
      shellErrors: [
        {
          id: 7,
          code: 'INTERNAL_ERROR',
          params: { detail: 'bearer abc123 at C:\\Users\\x' },
          recoverable: true,
          uri: 'file:///D:/private/a.txt',
          retryKind: 'open',
        },
      ],
    });
    vi.spyOn(engineClient, 'docOpen').mockResolvedValue(makeDoc(9, 'file:///D:/private/a.txt', 'a.txt'));

    await renderApp();
    const banner = await screen.findByTestId('shell-error-banner');
    expect(banner).toHaveTextContent('a.txt');
    expect(banner).not.toHaveTextContent('abc123');
    expect(banner).not.toHaveTextContent('private');
    expect(screen.getByTestId('shell-error-reveal-btn')).toBeInTheDocument();
    expect(screen.getByTestId('shell-error-open-default-btn')).toBeInTheDocument();
    // Dismiss uses the generic Close label, not "Close Tab".
    expect(within(banner).getByLabelText('Close')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('shell-error-retry-btn'));
    await waitFor(() => expect(useAppStore.getState().tabs).toHaveLength(1));
    expect(screen.queryByTestId('shell-error-banner')).not.toBeInTheDocument();
  });

  it('settings toggle rolls back and shows the error when saving fails', async () => {
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) =>
      key === 'close_to_tray' ? (true as never) : null,
    );
    vi.spyOn(engineClient, 'prefsSet').mockRejectedValue(new Error('disk full at C:\\secret'));

    await renderApp();
    fireEvent.click(screen.getByLabelText('Settings'));
    const toggle = await screen.findByTestId('close-to-tray-toggle');
    await waitFor(() => expect(toggle).toBeChecked());
    fireEvent.click(toggle);

    const error = await screen.findByTestId('settings-error');
    expect(error).not.toHaveTextContent('secret');
    expect(screen.getByTestId('close-to-tray-toggle')).toBeChecked();
  });

  it('keeps common shell shortcuts (Ctrl+W, Ctrl+K, F11) active even when focus is in an input', async () => {
    const tab = makeDoc(5, 'file:///D:/docs/a.txt', 'a.txt');
    useAppStore.setState({ tabs: [tab], activeDocId: 5 });
    const closeSpy = vi.spyOn(engineClient, 'docClose').mockResolvedValue();

    await renderApp();
    await screen.findByTestId('titlebar-filename');

    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();

    fireEvent.keyDown(input, { key: 'F11', bubbles: true });
    expect(useAppStore.getState().zenMode).toBe(true);
    fireEvent.keyDown(input, { key: 'F11', bubbles: true });
    expect(useAppStore.getState().zenMode).toBe(false);

    fireEvent.keyDown(input, { key: 'k', ctrlKey: true, bubbles: true });
    expect(await screen.findByTestId('command-palette')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument());

    input.focus();
    fireEvent.keyDown(input, { key: 'w', ctrlKey: true, bubbles: true });
    await waitFor(() => expect(closeSpy).toHaveBeenCalledWith(5));
    expect(useAppStore.getState().tabs).toEqual([]);
    input.remove();
  });

  it('keeps the in-app default snapshot shortcut when global hotkey is off, and presets drop F1/Alt+A', async () => {
    vi.spyOn(engineClient, 'getSnapshotHotkeyStatus').mockResolvedValue({
      shortcut: '',
      enabled: false,
      registered: false,
      conflict: false,
      supported: true,
    });
    const captureSpy = vi.spyOn(engineClient, 'triggerSystemSnapshot').mockResolvedValue(true);

    await renderApp();
    await waitFor(() =>
      expect(screen.getByTestId('shell-snapshot-btn')).toHaveAttribute(
        'aria-label',
        'Capture & Annotate Snapshot (Alt+Shift+S)',
      ),
    );
    fireEvent.keyDown(window, { key: 'S', code: 'KeyS', altKey: true, shiftKey: true });
    await waitFor(() => expect(captureSpy).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByLabelText('Settings'));
    const select = await screen.findByTestId('snapshot-hotkey-select');
    const values = Array.from(select.querySelectorAll('option')).map((o) => o.value);
    expect(values).not.toContain('F1');
    expect(values).not.toContain('Alt+A');
    expect(screen.getByTestId('snapshot-hotkey-status')).toHaveTextContent(/in-app capture only/);
  });

  it('closing before bootstrap finishes waits for the close-to-tray preference', async () => {
    let resolvePref: ((v: boolean) => void) | undefined;
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) => {
      if (key === 'close_to_tray') {
        return new Promise<boolean>((resolve) => {
          resolvePref = resolve;
        }) as never;
      }
      return null;
    });
    const hideSpy = vi.spyOn(engineClient, 'windowHideToTray').mockResolvedValue(true);
    const closeSpy = vi.spyOn(engineClient, 'windowClose').mockResolvedValue();

    await renderApp();
    fireEvent.click(within(screen.getByTestId('app-titlebar')).getByLabelText('Close'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(closeSpy).not.toHaveBeenCalled();
    expect(hideSpy).not.toHaveBeenCalled();

    await act(async () => {
      resolvePref?.(false);
    });
    await waitFor(() => expect(closeSpy).toHaveBeenCalledTimes(1));
    expect(hideSpy).not.toHaveBeenCalled();
  });

  it('tablist and menubar expose semantics and arrow-key navigation', async () => {
    const tabs = [1, 2].map((id) => makeDoc(id, `file:///D:/docs/${id}.txt`, `${id}.txt`));
    useAppStore.setState({ tabs, activeDocId: 1 });

    await renderApp();
    const tablist = await screen.findByRole('tablist');
    const tabButtons = within(tablist).getAllByRole('tab');
    expect(tabButtons[0]).toHaveAttribute('aria-selected', 'true');
    tabButtons[0].focus();
    fireEvent.keyDown(tabButtons[0], { key: 'ArrowRight' });
    expect(useAppStore.getState().activeDocId).toBe(2);
    expect(document.activeElement).toBe(tabButtons[1]);

    const menubar = screen.getByTestId('app-menubar');
    const fileButton = within(menubar).getByRole('menuitem', { name: 'File' });
    fileButton.focus();
    fireEvent.keyDown(fileButton, { key: 'ArrowDown' });
    const menu = await screen.findByRole('menu', { name: 'File' });
    const items = within(menu).getAllByRole('menuitem');
    await waitFor(() => expect(document.activeElement).toBe(items[0]));
    fireEvent.keyDown(items[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
  });

  it('settings dialog traps focus and restores it on close', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <SettingsModal
          open
          onClose={() => {}}
          entitlement={{ tier: 'free', offline_grace_active: false }}
          adPrivacyConsent={false}
          onToggleAdPrivacy={async () => {}}
          onApplyToken={async () => {}}
          onClearToken={async () => {}}
        />
      </I18nextProvider>,
    );
    const dialog = await screen.findByTestId('settings-modal');
    expect(dialog).toHaveAttribute('aria-labelledby', 'settings-modal-title');
    expect(dialog.contains(document.activeElement)).toBe(true);

    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input, select, textarea'),
    );
    focusables[focusables.length - 1].focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(focusables[0]);

    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('command palette traps focus and restores it on close', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <CommandPalette
          open
          onClose={() => {}}
          tabs={[]}
          activeDocId={null}
          recentFiles={[]}
          themeIds={['light']}
          onPickFile={() => {}}
          onSelectTab={() => {}}
          onCloseActiveTab={() => {}}
          onOpenRecent={() => {}}
          onSetTheme={() => {}}
          onChangeLocale={() => {}}
          onOpenEntitlement={() => {}}
        />
      </I18nextProvider>,
    );
    const dialog = await screen.findByTestId('command-palette');
    expect(dialog).toHaveAttribute('aria-labelledby', 'command-palette-title');
    expect(dialog.contains(document.activeElement)).toBe(true);
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('file menu ArrowUp and Home stay inside menu items without focusing the trigger', async () => {
    useAppStore.getState().openTab(makeDoc(31, 'file:///D:/Work/Sample.txt', 'Sample.txt'));
    await renderApp();
    const trigger = screen.getByRole('menuitem', { name: 'File' });
    fireEvent.click(trigger);
    const popover = await screen.findByTestId('file-menu-popover');
    const items = within(popover).getAllByRole('menuitem');
    expect(items.length).toBeGreaterThan(1);

    items[0].focus();
    fireEvent.keyDown(popover, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[items.length - 1]);
    expect(document.activeElement).not.toBe(trigger);

    fireEvent.keyDown(popover, { key: 'Home' });
    expect(document.activeElement).toBe(items[0]);
  });

  it('trapModalFocusKeyDown wraps Shift+Tab from container itself to last focusable', () => {
    const dialog = document.createElement('div');
    dialog.tabIndex = -1;
    const first = document.createElement('button');
    const last = document.createElement('button');
    dialog.append(first, last);
    document.body.appendChild(dialog);
    dialog.focus();

    const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, cancelable: true });
    trapModalFocusKeyDown(dialog, event);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);
    dialog.remove();
  });

  it('session restore activates tab when docOpen returns a canonicalized URI', async () => {
    const requestedUri = 'file:///D:/Work/Notes.txt';
    const canonicalUri = 'file:///d:/Work/Notes.txt';
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) => {
      if (key === 'workspace_session') {
        return {
          open_uris: [requestedUri],
          active_uri: requestedUri,
        };
      }
      return null;
    });
    vi.spyOn(engineClient, 'docOpen').mockImplementation(async () =>
      makeDoc(41, canonicalUri, 'Notes.txt'),
    );

    await renderApp();
    await waitFor(() => {
      const state = useAppStore.getState();
      expect(state.tabs.map((tb) => tb.doc_id)).toEqual([41]);
      expect(state.activeDocId).toBe(41);
      expect(state.hibernatedDocIds).toEqual([]);
    });
  });

  it('attemptSessionCandidates invokes onLateOpened once when cancelled mid-flight', async () => {
    let cancelled = false;
    let resolveOpen!: (doc: DocOpenResponse) => void;
    const lateCalls: Array<[string, DocOpenResponse]> = [];

    const run = attemptSessionCandidates(
      ['file:///D:/slow.txt'],
      () =>
        new Promise<DocOpenResponse>((resolve) => {
          resolveOpen = resolve;
        }),
      {
        totalMs: 1000,
        perCandidateMs: 500,
        isCancelled: () => cancelled,
        onLateOpened: (uri, doc) => lateCalls.push([uri, doc]),
      },
    );

    cancelled = true;
    resolveOpen(makeDoc(52, 'file:///D:/slow.txt', 'slow.txt'));
    const res = await run;

    expect(res.opened).toBeNull();
    expect(lateCalls).toHaveLength(1);
    expect(lateCalls[0][1].doc_id).toBe(52);
  });

  it('opening an alias URI closes duplicate doc_id when canonical URI matches an existing tab', async () => {
    const canonicalUri = 'file:///D:/Real/Target.txt';
    const aliasUri = 'file:///D:/Link/Alias.txt';
    useAppStore.getState().openTab(makeDoc(61, canonicalUri, 'Target.txt'), { activate: true });
    vi.spyOn(engineClient, 'pickFileUris').mockResolvedValue([aliasUri]);
    const docCloseSpy = vi.spyOn(engineClient, 'docClose').mockResolvedValue(undefined);
    vi.spyOn(engineClient, 'docOpen').mockResolvedValue(makeDoc(62, canonicalUri, 'Target.txt'));

    await renderApp();
    fireEvent.click(screen.getByRole('button', { name: 'Open File' }));
    fireEvent.click(screen.getByRole('button', { name: 'System dialog…' }));

    await waitFor(() => {
      expect(docCloseSpy).toHaveBeenCalledWith(62);
    });
    const state = useAppStore.getState();
    expect(state.tabs.map((tb) => tb.doc_id)).toEqual([61]);
    expect(state.activeDocId).toBe(61);
  });

  it('S3: closing a waking dormant tab via Ctrl+W prevents resurrection, closes orphan session, and ignores late wake error', async () => {
    const dormant1 = createDormantTabPlaceholder('file:///D:/docs/wake1.txt', -42);
    useAppStore.setState({
      tabs: [dormant1],
      activeDocId: dormant1.doc_id,
      hibernatedDocIds: [dormant1.doc_id],
    });

    let resolveWake1!: (doc: DocOpenResponse) => void;
    const docOpenSpy = vi.spyOn(engineClient, 'docOpen').mockImplementation(
      () =>
        new Promise<DocOpenResponse>((resolve) => {
          resolveWake1 = resolve;
        }),
    );
    const docCloseSpy = vi.spyOn(engineClient, 'docClose').mockResolvedValue();

    await renderApp();
    await waitFor(() => expect(docOpenSpy).toHaveBeenCalledWith(dormant1.uri, { recentEpoch: 1 }));

    // Close the waking dormant tab before docOpen resolves
    fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
    await waitFor(() => {
      expect(useAppStore.getState().tabs).toEqual([]);
      expect(useAppStore.getState().activeDocId).toBeNull();
    });

    await act(async () => {
      resolveWake1(makeDoc(100, dormant1.uri, 'wake1.txt'));
    });

    await waitFor(() => expect(docCloseSpy).toHaveBeenCalledWith(100));
    expect(useAppStore.getState().tabs).toEqual([]);
    expect(useAppStore.getState().activeDocId).toBeNull();

    // Also verify late wake error on a closed dormant tab does not leave wakeErrors or shell error banner
    let rejectWake2!: (err: unknown) => void;
    docOpenSpy.mockImplementationOnce(
      () =>
        new Promise<DocOpenResponse>((_resolve, reject) => {
          rejectWake2 = reject;
        }),
    );
    const dormant2 = createDormantTabPlaceholder('file:///D:/docs/wake2.txt', -43);
    act(() => {
      useAppStore.getState().appendDormantTabs([dormant2], { activateDocId: dormant2.doc_id });
    });
    await waitFor(() => expect(docOpenSpy).toHaveBeenCalledWith(dormant2.uri, { recentEpoch: 1 }));

    fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
    await waitFor(() => expect(useAppStore.getState().tabs).toEqual([]));

    await act(async () => {
      rejectWake2({ code: 'FILE_NOT_FOUND', params: { uri: dormant2.uri }, recoverable: true });
    });

    expect(useAppStore.getState().wakeErrors).toEqual({});
    expect(screen.queryByTestId('shell-error-banner')).not.toBeInTheDocument();
  });

  it('S3: closing a reloading tab via Ctrl+W prevents resurrection and closes orphan session', async () => {
    const tab = makeDoc(10, 'file:///D:/docs/reload.txt', 'reload.txt');
    useAppStore.setState({ tabs: [tab], activeDocId: 10 });

    let resolveReload!: (doc: DocOpenResponse) => void;
    const docOpenSpy = vi.spyOn(engineClient, 'docOpen').mockImplementation(
      () =>
        new Promise<DocOpenResponse>((resolve) => {
          resolveReload = resolve;
        }),
    );
    const docCloseSpy = vi.spyOn(engineClient, 'docClose').mockResolvedValue();

    await renderApp();
    await screen.findByTestId('titlebar-filename');

    fireEvent.keyDown(window, { key: 'r', ctrlKey: true });
    await waitFor(() => expect(docOpenSpy).toHaveBeenCalledWith(tab.uri, { recentEpoch: 1 }));

    fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
    await waitFor(() => expect(docCloseSpy).toHaveBeenCalledWith(10));
    expect(useAppStore.getState().tabs).toEqual([]);
    expect(useAppStore.getState().activeDocId).toBeNull();

    await act(async () => {
      resolveReload(makeDoc(11, tab.uri, 'reload.txt'));
    });

    await waitFor(() => expect(docCloseSpy).toHaveBeenCalledWith(11));
    expect(useAppStore.getState().tabs).toEqual([]);
    expect(useAppStore.getState().activeDocId).toBeNull();
  });

  it('S3: session restore vs manual open of same URI preserves user tab when manual finishes first', async () => {
    const dupUri = 'file:///D:/work/dup.txt';
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) => {
      if (key === 'workspace_session') {
        return { open_uris: [dupUri], active_uri: dupUri };
      }
      return null;
    });

    let resolveRestore!: (doc: DocOpenResponse) => void;
    let resolveManual!: (doc: DocOpenResponse) => void;
    let openCalls = 0;
    const docOpenSpy = vi.spyOn(engineClient, 'docOpen').mockImplementation(() => {
      openCalls += 1;
      if (openCalls === 1) {
        return new Promise<DocOpenResponse>((resolve) => {
          resolveRestore = resolve;
        });
      }
      return new Promise<DocOpenResponse>((resolve) => {
        resolveManual = resolve;
      });
    });
    vi.spyOn(engineClient, 'pickFileUris').mockResolvedValue([dupUri]);
    const docCloseSpy = vi.spyOn(engineClient, 'docClose').mockResolvedValue();

    await renderApp();
    await waitFor(() => expect(docOpenSpy).toHaveBeenCalledTimes(1));

    // User manually opens the same URI while restore is still pending
    fireEvent.click(screen.getByRole('button', { name: 'Open File' }));
    fireEvent.click(screen.getByRole('button', { name: 'System dialog…' }));
    await waitFor(() => expect(docOpenSpy).toHaveBeenCalledTimes(2));

    // Manual open returns first (321), then session restore returns second (320)
    await act(async () => {
      resolveManual(makeDoc(321, dupUri, 'dup.txt'));
    });
    await waitFor(() => {
      expect(useAppStore.getState().tabs.map((tb) => tb.doc_id)).toEqual([321]);
      expect(useAppStore.getState().activeDocId).toBe(321);
    });

    await act(async () => {
      resolveRestore(makeDoc(320, dupUri, 'dup.txt'));
    });
    await waitFor(() => expect(docCloseSpy).toHaveBeenCalledWith(320));

    const state = useAppStore.getState();
    expect(state.tabs.map((tb) => tb.doc_id)).toEqual([321]);
    expect(state.activeDocId).toBe(321);
    expect(state.tabs.some((tb) => tb.doc_id === state.activeDocId)).toBe(true);
  });

  it('S3: session restore vs manual open of same URI closes duplicate when restore finishes first', async () => {
    const dupUri = 'file:///D:/work/dup-rev.txt';
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) => {
      if (key === 'workspace_session') {
        return { open_uris: [dupUri], active_uri: dupUri };
      }
      return null;
    });

    let resolveRestore!: (doc: DocOpenResponse) => void;
    let resolveManual!: (doc: DocOpenResponse) => void;
    let openCalls = 0;
    const docOpenSpy = vi.spyOn(engineClient, 'docOpen').mockImplementation(() => {
      openCalls += 1;
      if (openCalls === 1) {
        return new Promise<DocOpenResponse>((resolve) => {
          resolveRestore = resolve;
        });
      }
      return new Promise<DocOpenResponse>((resolve) => {
        resolveManual = resolve;
      });
    });
    vi.spyOn(engineClient, 'pickFileUris').mockResolvedValue([dupUri]);
    const docCloseSpy = vi.spyOn(engineClient, 'docClose').mockResolvedValue();

    await renderApp();
    await waitFor(() => expect(docOpenSpy).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'Open File' }));
    fireEvent.click(screen.getByRole('button', { name: 'System dialog…' }));
    await waitFor(() => expect(docOpenSpy).toHaveBeenCalledTimes(2));

    // Session restore returns first (320), then manual open returns second (321)
    await act(async () => {
      resolveRestore(makeDoc(320, dupUri, 'dup-rev.txt'));
    });
    await waitFor(() => {
      expect(useAppStore.getState().tabs.map((tb) => tb.doc_id)).toEqual([320]);
      expect(useAppStore.getState().activeDocId).toBe(320);
    });

    await act(async () => {
      resolveManual(makeDoc(321, dupUri, 'dup-rev.txt'));
    });
    await waitFor(() => expect(docCloseSpy).toHaveBeenCalledWith(321));

    const state = useAppStore.getState();
    expect(state.tabs.map((tb) => tb.doc_id)).toEqual([320]);
    expect(state.activeDocId).toBe(320);
    expect(state.tabs.some((tb) => tb.doc_id === state.activeDocId)).toBe(true);
  });

  it('S3: store invariants prevent missing replaceTab append, duplicate URI replace, dangling selectTab, and active tab theft', () => {
    const store = useAppStore.getState();
    const docA = makeDoc(1, 'file:///D:/a.txt', 'a.txt');
    const docB = makeDoc(2, 'file:///D:/b.txt', 'b.txt');
    const docC = makeDoc(322, 'file:///D:/c.txt', 'c.txt');

    // replaceTab on missing docId returns false and does not append
    expect(store.replaceTab(999, docA)).toBe(false);
    expect(useAppStore.getState().tabs).toEqual([]);

    // selectTab for nonexistent docId is ignored
    store.openTab(docA, { activate: true });
    store.selectTab(999);
    expect(useAppStore.getState().activeDocId).toBe(1);

    // replaceTab refuses to duplicate another tab's URI
    store.openTab(docB, { activate: false });
    expect(store.replaceTab(2, makeDoc(3, 'file:///D:/a.txt', 'a.txt'))).toBe(false);
    expect(useAppStore.getState().tabs.map((t) => t.doc_id)).toEqual([1, 2]);

    // replaceTab preserves activeDocId === null (Home) when background tab is replaced
    store.selectTab(null);
    expect(store.replaceTab(2, makeDoc(20, 'file:///D:/b2.txt', 'b2.txt'))).toBe(true);
    expect(useAppStore.getState().activeDocId).toBeNull();

    // restoreSessionTabs keeps user's active tab 322 (c.txt) while restoring [a.txt, b.txt]
    useAppStore.setState({ tabs: [docC], activeDocId: 322, hibernatedDocIds: [] });
    const discarded = store.restoreSessionTabs(
      [docA, createDormantTabPlaceholder('file:///D:/b.txt', -10)],
      1,
      [-10],
    );
    expect(discarded).toEqual([]);
    const finalState = useAppStore.getState();
    expect(finalState.tabs.map((t) => t.uri)).toEqual([
      'file:///D:/a.txt',
      'file:///D:/b.txt',
      'file:///D:/c.txt',
    ]);
    expect(finalState.activeDocId).toBe(322);
  });

  it('S6: 25-file launch batch streams finished tabs immediately with bounded concurrency (<= 4) while last file is slow', async () => {
    const uris = Array.from({ length: 25 }, (_, i) => `file:///D:/batch/f${String(i + 1).padStart(2, '0')}.txt`);
    vi.spyOn(engineClient, 'takeLaunchFileUris').mockResolvedValue(uris);
    const recentSpy = vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);

    let inFlight = 0;
    let maxInFlight = 0;
    let resolveLast!: (doc: DocOpenResponse) => void;

    vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (uri === uris[24]) {
          return await new Promise<DocOpenResponse>((resolve) => {
            resolveLast = resolve;
          });
        }
        await Promise.resolve();
        const idx = uris.indexOf(uri);
        return makeDoc(500 + idx, uri, `f${String(idx + 1).padStart(2, '0')}.txt`);
      } finally {
        inFlight -= 1;
      }
    });

    await renderApp();

    await waitFor(() => {
      const st = useAppStore.getState();
      const liveTabs = st.tabs.filter((tb) => !st.hibernatedDocIds.includes(tb.doc_id));
      expect(liveTabs).toHaveLength(24);
    });

    const midState = useAppStore.getState();
    expect(midState.tabs.map((tb) => tb.uri)).toEqual(uris);
    expect(midState.activeDocId).toBe(500);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(recentSpy).not.toHaveBeenCalled();

    await act(async () => {
      resolveLast(makeDoc(524, uris[24], 'f25.txt'));
    });

    await waitFor(() => {
      const st = useAppStore.getState();
      const liveTabs = st.tabs.filter((tb) => !st.hibernatedDocIds.includes(tb.doc_id));
      expect(liveTabs).toHaveLength(25);
    });
    expect(useAppStore.getState().tabs.map((tb) => tb.uri)).toEqual(uris);
    expect(useAppStore.getState().activeDocId).toBe(500);
    // 1 refresh from handleOpenMany for the whole 25-file batch + 1 from bootstrap non-core startup.
    expect(recentSpy).toHaveBeenCalledTimes(2);
  });

  it('S6: slow first file and failing middle/last files never stall remaining files or steal user focus', async () => {
    const uris = [
      'file:///D:/batch/slow1.txt',
      'file:///D:/batch/ok2.txt',
      'file:///D:/batch/failMid.txt',
      'file:///D:/batch/ok4.txt',
      'file:///D:/batch/ok5.txt',
      'file:///D:/batch/failLast.txt',
    ];
    vi.spyOn(engineClient, 'pickFileUris').mockResolvedValue(uris);

    let resolveSlow1!: (doc: DocOpenResponse) => void;
    vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => {
      if (uri === uris[0]) {
        return new Promise<DocOpenResponse>((resolve) => {
          resolveSlow1 = resolve;
        });
      }
      if (uri === uris[2] || uri === uris[5]) {
        throw { code: 'FILE_NOT_FOUND', params: { uri }, recoverable: true };
      }
      const idx = uris.indexOf(uri);
      return makeDoc(600 + idx, uri, uri.split('/').pop() ?? uri);
    });

    await renderApp();
    fireEvent.click(screen.getByRole('button', { name: 'Open File' }));
    fireEvent.click(screen.getByRole('button', { name: 'System dialog…' }));

    // ok2, ok4, ok5 become live and activeDocId promotes to ok2 while slow1 is still pending
    await waitFor(() => {
      const st = useAppStore.getState();
      const liveTabs = st.tabs.filter((tb) => !st.hibernatedDocIds.includes(tb.doc_id));
      expect(liveTabs.map((tb) => tb.uri)).toEqual([uris[1], uris[3], uris[4]]);
    });
    expect(useAppStore.getState().activeDocId).toBe(601);
    expect(useAppStore.getState().tabs.map((tb) => tb.uri)).toEqual([uris[0], uris[1], uris[3], uris[4]]);
    const banners = await screen.findAllByTestId('shell-error-banner');
    expect(banners).toHaveLength(2);
    expect(banners.map((b) => b.textContent).join(' ')).toContain('failMid.txt');
    expect(banners.map((b) => b.textContent).join(' ')).toContain('failLast.txt');

    // User manually switches focus to ok4; late arrival of slow1 must NOT steal focus back
    act(() => {
      useAppStore.getState().selectTab(603);
    });
    expect(useAppStore.getState().activeDocId).toBe(603);

    await act(async () => {
      resolveSlow1(makeDoc(600, uris[0], 'slow1.txt'));
    });

    await waitFor(() => {
      const st = useAppStore.getState();
      expect(st.hibernatedDocIds).toEqual([]);
      expect(st.tabs.map((tb) => tb.doc_id)).toEqual([600, 601, 603, 604]);
    });
    expect(useAppStore.getState().activeDocId).toBe(603);
  });

  it('S6: failing first file removes placeholder cleanly and activates next ready file', async () => {
    const uris = [
      'file:///D:/batch/fail1.txt',
      'file:///D:/batch/ok2.txt',
      'file:///D:/batch/ok3.txt',
    ];
    vi.spyOn(engineClient, 'pickFileUris').mockResolvedValue(uris);
    vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => {
      if (uri === uris[0]) {
        throw { code: 'FILE_NOT_FOUND', params: { uri }, recoverable: true };
      }
      const idx = uris.indexOf(uri);
      return makeDoc(700 + idx, uri, uri.split('/').pop() ?? uri);
    });

    await renderApp();
    fireEvent.click(screen.getByRole('button', { name: 'Open File' }));
    fireEvent.click(screen.getByRole('button', { name: 'System dialog…' }));

    await waitFor(() => {
      const st = useAppStore.getState();
      expect(st.tabs.map((tb) => tb.uri)).toEqual([uris[1], uris[2]]);
      expect(st.activeDocId).toBe(701);
      expect(st.hibernatedDocIds).toEqual([]);
    });
    expect(await screen.findByTestId('shell-error-banner')).toHaveTextContent('fail1.txt');
  });

  it('S6: drag-and-drop burst via onOpenExternalUri coalesces into bounded batch with one recent refresh', async () => {
    let externalHandler: ((uri: string) => void) | null = null;
    vi.spyOn(engineClient, 'onOpenExternalUri').mockImplementation(async (cb) => {
      externalHandler = cb;
      return () => {};
    });
    const recentSpy = vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);

    let inFlight = 0;
    let maxInFlight = 0;
    vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await Promise.resolve();
        const idx = Number(uri.match(/drop-(\d+)\.txt/)?.[1] ?? 0);
        return makeDoc(800 + idx, uri, `drop-${idx}.txt`);
      } finally {
        inFlight -= 1;
      }
    });

    await renderApp();
    await waitFor(() => expect(externalHandler).not.toBeNull());
    recentSpy.mockClear();

    const dropUris = Array.from({ length: 10 }, (_, i) => `file:///D:/drop/drop-${i}.txt`);
    act(() => {
      for (const uri of dropUris) {
        externalHandler?.(uri);
      }
    });

    await waitFor(() => {
      const st = useAppStore.getState();
      const liveTabs = st.tabs.filter((tb) => !st.hibernatedDocIds.includes(tb.doc_id));
      expect(liveTabs).toHaveLength(10);
    });

    const st = useAppStore.getState();
    expect(st.tabs.map((tb) => tb.uri)).toEqual(dropUris);
    expect(st.activeDocId).toBe(800);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(recentSpy).toHaveBeenCalledTimes(1);
  });

  it('S7: closing the last open tab clears frontend image directory cache while keeping it across non-empty closes', async () => {
    clearImageDirectoryCache();
    const albumImage = 'file:///D:/album/01.jpg';
    holdSiblingWindow(
      albumImage,
      wholeDirectory([
        { uri: albumImage, display_name: '01.jpg', size_bytes: 1024, modified_at: null },
      ]),
    );
    expect(getHeldSiblingWindow(albumImage, 'name', 'en')).not.toBeNull();

    const closeSpy = vi.spyOn(engineClient, 'docClose').mockResolvedValue();
    const t1 = makeDoc(901, 'file:///D:/one.txt', 'one.txt');
    const t2 = makeDoc(902, 'file:///D:/two.txt', 'two.txt');
    useAppStore.setState({ tabs: [t1, t2], activeDocId: 902 });

    await renderApp();

    // Closing the active tab when another tab remains keeps shared shell caches warm.
    fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
    await waitFor(() => expect(closeSpy).toHaveBeenCalledWith(902));
    await waitFor(() => expect(useAppStore.getState().tabs).toHaveLength(1));
    expect(getHeldSiblingWindow(albumImage, 'name', 'en')).not.toBeNull();

    // Closing the final remaining tab reclaims shell caches immediately.
    fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
    await waitFor(() => expect(closeSpy).toHaveBeenCalledWith(901));
    await waitFor(() => expect(useAppStore.getState().tabs).toEqual([]));
    expect(getHeldSiblingWindow(albumImage, 'name', 'en')).toBeNull();
  });
});
