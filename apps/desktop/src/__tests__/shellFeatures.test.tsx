import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../App';
import { ShortcutCheatsheetModal } from '../components/ShortcutCheatsheetModal';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { createDormantTabPlaceholder, useAppStore } from '../store/appStore';
import { registerFindCapability } from '../viewers/findCapability';

const state = useAppStore.getState;
const docs = [1, 2, 3, 4].map((id) => ({
  ...createDormantTabPlaceholder(`file:///samples/${id}.txt`, id),
  viewer_kind: 'shell-fixture',
}));
const uris = () => state().tabs.map((t) => t.uri);
const key = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(window, { key, ...init });

async function mount() {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  render(<I18nextProvider i18n={i18n}><App /></I18nextProvider>);
  await waitFor(() => expect(engineClient.docListRecent).toHaveBeenCalled());
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
  vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
  vi.spyOn(engineClient, 'workspaceSave').mockResolvedValue(true);
  vi.spyOn(engineClient, 'historyApply').mockImplementation(async ({change, expectedRecentEpoch, expectedRestoreEpoch}) => ({
    record_recent_files: change.kind !== 'set_recording' || change.enabled,
    restore_session: change.kind !== 'set_restore' || change.enabled,
    recent_epoch: expectedRecentEpoch + Number(change.kind !== 'set_restore'),
    restore_epoch: expectedRestoreEpoch + Number(change.kind !== 'set_recording'), workspace_seq: 0,
  }));
  vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
  vi.spyOn(engineClient, 'docClearRecent').mockResolvedValue();
  vi.spyOn(engineClient, 'takeLaunchFileUris').mockResolvedValue([]);
  vi.spyOn(engineClient, 'docClose').mockResolvedValue();
  vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => ({
    ...docs.find((doc) => doc.uri === uri)!, doc_id: 50 + docs.findIndex((doc) => doc.uri === uri),
  }));
});

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('closes to the right of the clicked tab, protects pinned tabs, and reopens in reverse close order', async () => {
  useAppStore.setState({ tabs: docs, activeDocId: 1 });
  await mount();
  const menu = (id: number) => fireEvent.contextMenu(screen.getByTestId(`open-tab-${id}`));
  menu(4);
  fireEvent.click(screen.getByTestId('ctx-toggle-pin-tab-btn'));
  expect(state().tabs.map((doc) => doc.doc_id)).toEqual([4, 1, 2, 3]);
  act(() => state().reorderTab(1, 0));
  expect(state().tabs[0].doc_id).toBe(4);
  menu(2);
  fireEvent.click(screen.getByTestId('ctx-close-right-tabs-btn'));
  await waitFor(() => expect(state().tabs.map((doc) => doc.doc_id)).toEqual([4, 1, 2]));
  menu(1);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Close Other Tabs' }));
  await waitFor(() => expect(state().tabs.map((doc) => doc.doc_id)).toEqual([4, 1]));
  menu(1);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Close All Tabs' }));
  await waitFor(() => expect(uris()).toEqual([docs[3].uri]));
  key('w', { ctrlKey: true });
  expect(engineClient.docClose).not.toHaveBeenCalledWith(4);
  for (const doc of docs.slice(0, 3)) {
    key('T', { ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(state().tabs.find((t) => t.doc_id === state().activeDocId)?.uri).toBe(doc.uri));
  }
  expect(state().closedTabUris).toEqual([]);
});

it('restores pins before a new launch tab, ignores stale pins and persists unpinning without switching tabs', async () => {
  vi.mocked(engineClient.takeLaunchFileUris).mockResolvedValue([docs[0].uri]);
  vi.mocked(engineClient.prefsGet).mockImplementation(async (k) => k === 'workspace_session' ? {
    open_uris: [docs[1].uri, docs[2].uri], active_uri: docs[1].uri,
    pinned_uris: [docs[2].uri, 'file:///missing.txt'],
  } : null);
  await mount();
  expect(uris()).toEqual([docs[2].uri, docs[0].uri, docs[1].uri]);
  expect(state().pinnedUris).toEqual([docs[2].uri]);
  expect(engineClient.workspaceSave).toHaveBeenCalledWith({ restoreEpoch: 1, seq: expect.any(Number), snapshot: {
    open_uris: uris(), active_uri: docs[0].uri, pinned_uris: [docs[2].uri],
  } });
  const [pin] = state().tabs;
  fireEvent.contextMenu(screen.getByTestId(`open-tab-${pin.doc_id}`));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Unpin Tab' }));
  expect(state().pinnedUris).toEqual([]);
  await waitFor(() => expect(engineClient.workspaceSave).toHaveBeenLastCalledWith({ restoreEpoch: 1, seq: expect.any(Number), snapshot: {
    open_uris: uris(), active_uri: docs[0].uri,
  } }));
});

it('bounds closed history, skips already-open URIs, and clears it on history removal or opt-out', async () => {
  for (let i = 0; i < 24; i++) state().pushClosedTab({ uri: `file:///old-${i}.txt`, viewState: null, anchor: null, zoomScale: 1, wasDuplicate: false });
  expect(state().closedTabUris).toHaveLength(20);
  useAppStore.setState({ tabs: docs, activeDocId: 1 });
  state().pushClosedTab({ uri: docs[0].uri, viewState: null, anchor: null, zoomScale: 1, wasDuplicate: false });
  expect(state().popClosedTab()?.uri).toBe('file:///old-23.txt');
  await mount();
  fireEvent.click(screen.getByLabelText('Settings'));
  fireEvent.click(await screen.findByTestId('settings-category-privacy'));
  fireEvent.click(await screen.findByTestId('settings-clear-recent-btn'));
  expect(state().closedTabUris).toEqual([]);
  act(() => state().pushClosedTab({ uri: 'file:///previous.txt', viewState: null, anchor: null, zoomScale: 1, wasDuplicate: false }));
  fireEvent.click(screen.getByTestId('record-recent-toggle'));
  expect(state().closedTabUris).toEqual([]);
  key('Escape');
  key('w', { ctrlKey: true });
  await waitFor(() => expect(uris()).not.toContain(docs[0].uri));
  key('T', { ctrlKey: true, shiftKey: true });
  expect(engineClient.docOpen).not.toHaveBeenCalled();
  expect(state().closedTabUris).toEqual([]);
});

it('reflects native topmost success, retains state on failure and resets after tray hide', async () => {
  const pin = vi.spyOn(engineClient, 'windowSetAlwaysOnTop').mockImplementation(async (enabled) => enabled);
  vi.spyOn(engineClient, 'windowHideToTray').mockResolvedValue(true);
  await mount();
  const pinButton = screen.getByTestId('titlebar-pin-window-btn');
  fireEvent.click(pinButton);
  await waitFor(() => expect(pinButton).toHaveAttribute('aria-pressed', 'true'));
  pin.mockRejectedValueOnce({ code: 'INTERNAL_ERROR', params: {}, recoverable: true });
  fireEvent.click(screen.getByRole('menuitem', { name: 'View' }));
  fireEvent.click(screen.getByTestId('view-menu-always-on-top-btn'));
  await screen.findByTestId('shell-error-banner');
  expect(pinButton).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(within(screen.getByTestId('app-titlebar')).getByLabelText('Close'));
  await waitFor(() => expect(pinButton).toHaveAttribute('aria-pressed', 'false'));
  expect(engineClient.windowHideToTray).toHaveBeenCalled();
});

it('restores system preference, follows live OS changes, and stops following after manual selection', async () => {
  let dark = true;
  const events = new EventTarget();
  vi.stubGlobal('matchMedia', () => ({ matches: dark, addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) }));
  vi.mocked(engineClient.prefsGet).mockImplementation(async (k) => k === 'theme' ? 'system' : null);
  await mount();
  expect(document.documentElement.dataset.theme).toBe('dark');
  expect(screen.getByTestId('app-statusbar')).toHaveTextContent('System (Dark)');
  act(() => { dark = false; events.dispatchEvent(new Event('change')); });
  expect(document.documentElement.dataset.theme).toBe('light');
  fireEvent.click(screen.getByRole('menuitem', { name: 'View' }));
  fireEvent.click(screen.getByTestId('view-menu-theme-btn'));
  fireEvent.click(within(screen.getByTestId('view-menu-theme-submenu')).getByText('Paper'));
  act(() => { dark = true; events.dispatchEvent(new Event('change')); });
  expect(document.documentElement.dataset.theme).toBe('paper');
  expect(engineClient.prefsSet).toHaveBeenCalledWith('theme', 'paper');
});

it('offers help from the palette and keyboard without intercepting a typed question mark', async () => {
  await mount();
  key('k', { ctrlKey: true });
  const palette = screen.getByTestId('command-palette');
  fireEvent.keyDown(within(palette).getByRole('combobox'), { key: '?' });
  expect(screen.queryByTestId('shortcuts-modal')).not.toBeInTheDocument();
  fireEvent.click(within(palette).getByRole('option', { name: /Keyboard Shortcuts/ }));
  const close = within(await screen.findByTestId('shortcuts-modal')).getByRole('button', { name: 'Close' });
  expect(close).toHaveFocus();
  expect(screen.queryByTestId('shortcuts-group-document')).not.toBeInTheDocument();
  key('Escape');
  key('?');
  expect(screen.getByTestId('shortcuts-group-tabs')).toHaveTextContent('Ctrl+Shift+T');
  key('Escape');
  expect(screen.queryByTestId('shortcuts-modal')).not.toBeInTheDocument();
});

it('shows only the current document’s shortcuts: a sheet has Copy but no presentation, printing or zoom', async () => {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const unregisterFind = registerFindCapability('sheet-test-view', {
    open: vi.fn(),
    toggle: vi.fn(),
    close: vi.fn(),
    step: vi.fn(),
  });
  try {
    render(<I18nextProvider i18n={i18n}><ShortcutCheatsheetModal open onClose={() => {}}
      activeViewerKind="office" format="xlsx" viewId="sheet-test-view" propertiesCap={null} snapshotShortcut="Ctrl+Alt+A" />
    </I18nextProvider>);
    expect(screen.getByTestId('shortcuts-group-global')).toHaveTextContent('Ctrl+Alt+A');
    expect(screen.getByTestId('shortcuts-group-viewer-office')).toHaveTextContent('Ctrl+C');
    expect(screen.queryByText('F5')).not.toBeInTheDocument();
    const common = screen.getByTestId('shortcuts-group-document');
    expect(common).toHaveTextContent('Ctrl+F');
    expect(common).not.toHaveTextContent('Ctrl+P');
    expect(common).not.toHaveTextContent('Ctrl+0');
  } finally {
    unregisterFind();
  }
});
