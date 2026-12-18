import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../App';
import { initI18nWithManifest } from '../i18n';
import { engineClient as client } from '../services/engineClient';
import { createWorkspaceHistory } from '../services/workspaceHistory';
import { createDormantTabPlaceholder, useAppStore } from '../store/appStore';
import type { HistoryState } from '../generated/core';

const uri = 'file:///samples/ws07.txt';
const doc = { ...createDormantTabPlaceholder(uri, 700), viewer_kind: 'shell-fixture' };
const state = useAppStore.getState;
const existing = { open_uris: [uri], active_uri: uri };
const initial: HistoryState = { record_recent_files: true, restore_session: true,
  recent_epoch: 5, restore_epoch: 7, workspace_seq: 12 };
const cleared = { ...initial, recent_epoch: 6, restore_epoch: 8, workspace_seq: 0 };
const recent = [{file_id: doc.file_id, display_name:'ws07.txt', local_uri:uri, mime_or_ext:'txt', file_size:3, last_opened_at:1}];

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return {wait, release};
}

async function mount() {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  render(<I18nextProvider i18n={i18n}><App /></I18nextProvider>);
  fireEvent.click(await screen.findByLabelText('Settings'));
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  vi.spyOn(client, 'prefsGet').mockResolvedValue(null);
  vi.spyOn(client, 'prefsSet').mockResolvedValue();
  vi.spyOn(client, 'historyGet').mockResolvedValue(initial);
  vi.spyOn(client, 'historyApply').mockResolvedValue(cleared);
  vi.spyOn(client, 'workspaceSave').mockResolvedValue(true);
  vi.spyOn(client, 'docListRecent').mockResolvedValue(recent);
  vi.spyOn(client, 'takeLaunchFileUris').mockResolvedValue([]);
  vi.spyOn(client, 'docClose').mockResolvedValue();
  vi.spyOn(client, 'docOpen').mockResolvedValue(doc);
});
afterEach(() => { vi.restoreAllMocks(); });

it.each(['settings-clear-recent-btn', 'restore-session-toggle'])('discards a late restore after %s', async button => {
  const hold = gate();
  if (button === 'restore-session-toggle') {
    vi.mocked(client.historyApply).mockResolvedValue({ ...initial, restore_epoch: 8, restore_session: false, workspace_seq: 0 });
  }
  vi.mocked(client.prefsGet).mockImplementation(async key => key === 'workspace_session' ? existing : null);
  vi.mocked(client.docOpen).mockImplementation(async () => { await hold.wait; return doc; });
  await mount();
  await waitFor(() => expect(client.docOpen).toHaveBeenCalledWith(uri, { recentEpoch: 5, restoreEpoch: 7 }));
  fireEvent.click(screen.getByTestId(button));
  await waitFor(() => expect(client.historyApply).toHaveBeenCalledTimes(1));
  await act(async () => { hold.release(); });
  await waitFor(() => expect(client.docClose).toHaveBeenCalledWith(doc.doc_id));
  expect(client.docClose).toHaveBeenCalledTimes(1);
  expect(state().tabs).toEqual([]);
  expect(client.workspaceSave).not.toHaveBeenCalled();
});

it('retains a clear across late writes but allows a subsequent structural change', async () => {
  const hold = gate();
  useAppStore.setState({ tabs: [doc], activeDocId: doc.doc_id });
  vi.mocked(client.workspaceSave).mockImplementationOnce(async () => { await hold.wait; return false; });
  await mount();
  await waitFor(() => expect(client.workspaceSave).toHaveBeenCalledWith({ restoreEpoch: 7, seq: 13, snapshot: existing }));
  fireEvent.click(screen.getByTestId('settings-clear-recent-btn'));
  await waitFor(() => expect(client.historyApply).toHaveBeenCalledTimes(1));
  await act(async () => { hold.release(); });
  expect(state().tabs).toHaveLength(1);
  expect(client.workspaceSave).toHaveBeenCalledTimes(1);
  act(() => state().togglePinTab(uri));
  await waitFor(() => expect(client.workspaceSave).toHaveBeenLastCalledWith({
    restoreEpoch: 8, seq: 14, snapshot: { ...existing, pinned_uris: [uri] },
  }));
});

it('does not republish the cleared workspace on quit', async () => {
  let quit!: () => void;
  vi.spyOn(client, 'onQuitRequested').mockImplementation(async callback => { quit = callback; return () => {}; });
  vi.spyOn(client, 'windowClose').mockResolvedValue();
  useAppStore.setState({ tabs: [doc], activeDocId: doc.doc_id });
  await mount();
  await waitFor(() => expect(client.workspaceSave).toHaveBeenCalled());
  fireEvent.click(screen.getByTestId('settings-clear-recent-btn'));
  await waitFor(() => expect(client.historyApply).toHaveBeenCalled());
  vi.mocked(client.workspaceSave).mockClear();
  act(() => quit());
  await waitFor(() => expect(client.windowClose).toHaveBeenCalled());
  expect(client.workspaceSave).not.toHaveBeenCalled();
});

it('keeps a delayed manual launch visible without restoring the cleared session on disk', async () => {
  const hold = gate();
  vi.mocked(client.takeLaunchFileUris).mockResolvedValue([uri]);
  vi.mocked(client.docOpen).mockImplementation(async () => { await hold.wait; return doc; });
  await mount();
  await waitFor(() => expect(client.docOpen).toHaveBeenCalledWith(uri, { recentEpoch: 5 }));
  fireEvent.click(screen.getByTestId('settings-clear-recent-btn'));
  await waitFor(() => expect(client.historyApply).toHaveBeenCalledTimes(1));
  vi.mocked(client.docListRecent).mockResolvedValue([]);
  await act(async () => { hold.release(); });
  await waitFor(() => expect(state().activeDocId).toBe(doc.doc_id));
  expect(state().recentFiles).toEqual([]);
  expect(client.workspaceSave).not.toHaveBeenCalled();
});

it('keeps the ticket for queued batch items even if clearing completes before they start', async () => {
  const hold = gate();
  const uris = Array.from({length: 6}, (_, i) => `file:///samples/${i}.txt`);
  vi.mocked(client.takeLaunchFileUris).mockResolvedValue(uris);
  vi.mocked(client.docOpen).mockImplementation(async item => {
    await hold.wait;
    return { ...doc, doc_id: 800 + uris.indexOf(item), uri: item };
  });
  await mount();
  await waitFor(() => expect(client.docOpen).toHaveBeenCalledTimes(4));
  fireEvent.click(screen.getByTestId('settings-clear-recent-btn'));
  await waitFor(() => expect(client.historyApply).toHaveBeenCalled());
  await act(async () => { hold.release(); });
  await waitFor(() => expect(client.docOpen).toHaveBeenCalledTimes(6));
  for (const [,ticket] of vi.mocked(client.docOpen).mock.calls) expect(ticket).toEqual({ recentEpoch: 5 });
  expect(client.historyGet).toHaveBeenCalledTimes(1);
});

it('rereads authoritative state after a lost acknowledgement without replaying clear', async () => {
  vi.mocked(client.historyGet).mockResolvedValueOnce(initial).mockResolvedValue(cleared);
  vi.mocked(client.historyApply).mockRejectedValueOnce(new Error('lost reply'));
  vi.mocked(client.docListRecent).mockResolvedValueOnce(recent).mockResolvedValue([]);
  await mount();
  await waitFor(() => expect(state().recentFiles).toHaveLength(1));
  fireEvent.click(screen.getByTestId('settings-clear-recent-btn'));
  await waitFor(() => expect(client.docListRecent).toHaveBeenCalledTimes(2));
  expect(client.historyApply).toHaveBeenCalledTimes(1);
  expect(state().recentFiles).toEqual([]);
  expect(screen.queryByTestId('settings-error')).toBeNull();
});

it.each(['settings-clear-recent-btn', 'restore-session-toggle', 'record-recent-toggle'])('restores committed settings on failure of %s', async button => {
  state().pushClosedTabUri(uri);
  vi.mocked(client.historyApply).mockRejectedValueOnce(new Error('rollback'));
  await mount();
  await waitFor(() => expect(state().recentFiles).toHaveLength(1));
  fireEvent.click(screen.getByTestId(button));
  await screen.findByTestId('settings-error');
  expect(screen.getByTestId('restore-session-toggle')).toBeChecked();
  expect(screen.getByTestId('record-recent-toggle')).toBeChecked();
  expect(state().closedTabUris).toEqual([uri]);
  expect(state().recentFiles).toEqual(recent);
  expect(client.historyGet).toHaveBeenCalledTimes(2);
  expect(client.prefsSet).not.toHaveBeenCalledWith('workspace_session', expect.anything());
});

it('pins requests before the barrier and queues new requests behind the pending decision', async () => {
  const hold = gate();
  vi.mocked(client.historyApply).mockImplementationOnce(async () => { await hold.wait; return cleared; });
  const history = createWorkspaceHistory();
  const before = history.capture();
  const change = history.apply({ kind: 'clear_all' });
  const after = history.capture();
  const save = history.save(existing);
  expect(await before).toEqual(initial);
  expect(client.workspaceSave).not.toHaveBeenCalled();
  hold.release();
  await change;
  expect(await after).toEqual(cleared);
  await save;
  expect(client.workspaceSave).toHaveBeenCalledWith({ restoreEpoch: 8, seq: 13, snapshot: existing });
  expect(client.historyGet).toHaveBeenCalledTimes(1);
});
