import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { CommandPalette } from '../components/CommandPalette';
import { SettingsModal } from '../components/SettingsModal';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { createDormantTabPlaceholder, useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/core';
import { sanitizeErrorParamsForDisplay } from '../utils/appError';
import { trapModalFocusKeyDown } from '../utils/focusTrap';
import { attemptSessionCandidates } from '../utils/startup';

function makeDoc(docId: number, uri: string, title: string): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `fid-${docId}`,
    fast_fingerprint: `fp-${docId}`,
    canonical_key: null,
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

  it('pick failure is visible and retryable; multi-open refreshes recent once', async () => {
    const pickSpy = vi
      .spyOn(engineClient, 'pickFileUris')
      .mockRejectedValueOnce(new Error('dialog exploded at C:\\secret\\path'))
      .mockResolvedValue(['file:///D:/a.txt', 'file:///D:/b.txt', 'file:///D:/c.txt']);
    vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) =>
      makeDoc(uri.charCodeAt(9), uri, uri.split('/').pop() ?? uri),
    );
    const recentSpy = vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);

    await renderApp();
    fireEvent.click(screen.getByText('Open Files'));
    const banner = await screen.findByTestId('shell-error-banner');
    expect(banner).not.toHaveTextContent('secret');

    recentSpy.mockClear();
    fireEvent.click(screen.getByTestId('shell-error-retry-btn'));
    await waitFor(() => expect(useAppStore.getState().tabs).toHaveLength(3));
    expect(pickSpy).toHaveBeenCalledTimes(2);
    expect(recentSpy).toHaveBeenCalledTimes(1);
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
    const clearSpy = vi.spyOn(engineClient, 'docClearRecent').mockResolvedValue();
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue(
      useAppStore.getState().recentFiles,
    );

    await renderApp();
    expect(await screen.findByText('secret-plan.txt')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Settings'));
    fireEvent.click(await screen.findByTestId('record-recent-toggle'));
    await waitFor(() => expect(clearSpy).toHaveBeenCalled());
    fireEvent.click(within(screen.getByTestId('settings-modal')).getByText('Close'));

    await waitFor(() => expect(screen.queryByText('secret-plan.txt')).not.toBeInTheDocument());
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const palette = await screen.findByTestId('command-palette');
    expect(within(palette).queryByText(/secret-plan/)).not.toBeInTheDocument();
  });

  it('clearing recent also clears the saved session', async () => {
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
    vi.spyOn(engineClient, 'docClearRecent').mockResolvedValue();
    const prefsSetSpy = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();

    await renderApp();
    fireEvent.click(await screen.findByTestId('recent-clear-btn'));
    await waitFor(() => {
      expect(prefsSetSpy).toHaveBeenCalledWith('workspace_session', {
        open_uris: [],
        active_uri: null,
      });
    });
    expect(useAppStore.getState().recentFiles).toEqual([]);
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

  it('does not hijack Ctrl+W inside an editable control, but still closes from the shell', async () => {
    const tab = makeDoc(5, 'file:///D:/docs/a.txt', 'a.txt');
    useAppStore.setState({ tabs: [tab], activeDocId: 5 });
    const closeSpy = vi.spyOn(engineClient, 'docClose').mockResolvedValue();

    await renderApp();
    await screen.findByTestId('titlebar-filename');

    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    fireEvent.keyDown(input, { key: 'w', ctrlKey: true, bubbles: true });
    expect(closeSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().tabs).toHaveLength(1);

    input.remove();
    fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
    await waitFor(() => expect(useAppStore.getState().tabs).toEqual([]));
  });

  it('global hotkey off means no in-app shortcut either, and presets drop F1/Alt+A', async () => {
    vi.spyOn(engineClient, 'getSnapshotHotkeyStatus').mockResolvedValue({
      shortcut: '',
      enabled: false,
      registered: false,
      conflict: false,
      supported: true,
    });
    const captureSpy = vi.spyOn(engineClient, 'triggerSystemSnapshot').mockResolvedValue(true);

    await renderApp();
    // Wait for the deferred hotkey status to land.
    await waitFor(() =>
      expect(screen.getByTestId('shell-snapshot-btn')).toHaveAttribute(
        'aria-label',
        'Capture Snapshot',
      ),
    );
    fireEvent.keyDown(window, { key: 'S', code: 'KeyS', altKey: true, shiftKey: true });
    await act(async () => {});
    expect(captureSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText('Settings'));
    const select = await screen.findByTestId('snapshot-hotkey-select');
    const values = Array.from(select.querySelectorAll('option')).map((o) => o.value);
    expect(values).not.toContain('F1');
    expect(values).not.toContain('Alt+A');
    expect(screen.getByTestId('snapshot-hotkey-status')).toHaveTextContent(/no shortcut/);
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
      resolvePref?.(true);
    });
    await waitFor(() => expect(hideSpy).toHaveBeenCalledTimes(1));
    expect(closeSpy).not.toHaveBeenCalled();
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
    fireEvent.click(screen.getByRole('button', { name: 'Open Files (Ctrl+O)' }));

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
    await waitFor(() => expect(docOpenSpy).toHaveBeenCalledWith(dormant1.uri));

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
    await waitFor(() => expect(docOpenSpy).toHaveBeenCalledWith(dormant2.uri));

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
    await waitFor(() => expect(docOpenSpy).toHaveBeenCalledWith(tab.uri));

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
    fireEvent.click(screen.getByRole('button', { name: 'Open Files (Ctrl+O)' }));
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

    fireEvent.click(screen.getByRole('button', { name: 'Open Files (Ctrl+O)' }));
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
});
