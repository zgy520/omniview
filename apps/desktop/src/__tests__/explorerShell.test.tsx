import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { clearExplorerSessions } from '../components/explorer/sessionCache';
import type { ExplorerItem } from '../generated/core';
import { initI18nWithManifest } from '../i18n';
import { engineClient as client } from '../services/engineClient';
import { explorerClient } from '../services/explorerClient';
import { createDormantTabPlaceholder, normalizedViewOrder, useAppStore } from '../store/appStore';

const ROOT = 'file:///D:/x/';
const state = useAppStore.getState;
const bar = () => normalizedViewOrder(state()).map((ref) => (ref.kind === 'document' ? ref.docId : ref.viewId));
const doc = (docId: number, uri: string) => ({
  ...createDormantTabPlaceholder(uri, docId), viewer_kind: 'probe', identity_verified: true,
});
const attrs = {
  hidden: false, system: false, reparse: false, cloud_placeholder: false, offline: false, unknown: false,
};
const names = ['alpha', 'beta', 'left.png', 'right.png', 'notes.txt'];
const items: ExplorerItem[] = names.map((name) => ({
  name, uri: null, kind: name.includes('.') ? 'file' : 'directory', is_link: false,
  size_bytes: name.includes('.') ? 1 : null, modified_at: 1, attrs, item_index: null,
}));
const uriOf = (name: string) => `${ROOT}${name}${name.includes('.') ? '' : '/'}`;

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  clearExplorerSessions(null, () => {});
  vi.spyOn(client, 'onEngineEvent').mockResolvedValue(() => {});
  vi.spyOn(client, 'takeLaunchFileUris').mockResolvedValue([]);
  vi.spyOn(client, 'prefsGet').mockResolvedValue(null);
  vi.spyOn(client, 'docListRecent').mockResolvedValue([]);
  vi.spyOn(client, 'docClose').mockResolvedValue(undefined as never);
  let nextDoc = 50;
  vi.spyOn(client, 'docOpen').mockImplementation(async (uri: string) => doc(nextDoc++, uri));
  let nextId = 100;
  vi.spyOn(explorerClient, 'snapshotOpen').mockImplementation(async (args) => ({ requestId: 1, meta: {
    snapshot_id: nextId++, uri: args.uri, status: 'complete', total_known: items.length, examined: items.length,
    skipped: 0, can_continue: false, bytes_estimate: 0, view_total: items.length,
    sort_state: 'stable', sort_key: 'name', sort_desc: false,
  } }));
  vi.spyOn(explorerClient, 'snapshotWindow').mockImplementation(async (id, offset, limit) => ({
    snapshot_id: id, offset, total_known: items.length, view_total: items.length,
    status: 'complete', sort_state: 'stable', items: items.slice(offset, offset + limit),
  }));
  vi.spyOn(explorerClient, 'snapshotLocate').mockImplementation(async (_id, name) => ({
    index: Math.max(0, names.indexOf(name)), view_total: items.length, sort_state: 'stable',
  }));
  vi.spyOn(explorerClient, 'snapshotResolve').mockImplementation(async (_id, name) => ({
    found: true, item: { ...items.find((item) => item.name === name)!, uri: uriOf(name) },
  }));
  vi.spyOn(explorerClient, 'snapshotRevalidate').mockResolvedValue({ valid: true, changed: false, volume_generation: 0 });
  vi.spyOn(explorerClient, 'snapshotClose').mockResolvedValue(undefined as never);
  vi.spyOn(explorerClient, 'locations').mockResolvedValue({ locations: [], volumes: [], volume_generation: 0 });
});

afterEach(() => { vi.restoreAllMocks(); });

async function mount() {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  render(<I18nextProvider i18n={i18n}><App /></I18nextProvider>);
  await waitFor(() => expect(client.takeLaunchFileUris).toHaveBeenCalled());
}

async function mountFolder() {
  await mount();
  let folder = '';
  act(() => { folder = state().openDirectoryTab(ROOT); });
  await screen.findAllByTestId('explorer-item');
  return folder;
}

const row = (name: string) => screen.getAllByTestId('explorer-item')
  .find((el) => el.querySelector(`[title="${name}"]`))!;

async function compare(a: string, b: string) {
  fireEvent.click(row(a));
  fireEvent.click(row(b), { ctrlKey: true });
  fireEvent.click(await screen.findByTestId('explorer-compare-selected'));
}

const openUri = (docId: number | null) => state().tabs.find((tab) => tab.doc_id === docId)?.uri;
const folderUri = (viewId: string | null) => state().directoryTabs.find((tab) => tab.viewId === viewId)?.uri;

describe('EXP-53 comparing two selected items', () => {
  it('puts two images that were not open yet side by side, in the order they were picked', async () => {
    await mountFolder();
    await compare('left.png', 'right.png');
    await waitFor(() => expect(openUri(state().secondaryDocId)).toBe(uriOf('right.png')));
    expect(openUri(state().activeDocId)).toBe(uriOf('left.png'));
    expect(state().activeDirectoryViewId).toBeNull();
    expect(client.docOpen).toHaveBeenCalledTimes(2);
  });

  it('replaces both panes when the folder was itself in the right pane of a split', async () => {
    const folder = await mountFolder();
    act(() => {
      state().openTab(doc(1, 'file:///D:/other.txt'));
      state().setSecondaryDirectory(folder);
    });
    await screen.findAllByTestId('explorer-item');
    await compare('left.png', 'right.png');
    await waitFor(() => expect(openUri(state().secondaryDocId)).toBe(uriOf('right.png')));
    expect(openUri(state().activeDocId)).toBe(uriOf('left.png'));
  });

  it('shows two folders in two panes and never sends them to the document opener', async () => {
    await mountFolder();
    await compare('alpha', 'beta');
    await waitFor(() => expect(folderUri(state().secondaryDirectoryViewId)).toBe(uriOf('beta')));
    expect(folderUri(state().activeDirectoryViewId)).toBe(uriOf('alpha'));
    expect(client.docOpen).not.toHaveBeenCalled();
  });

  it('keeps the first file on screen when the second cannot be opened', async () => {
    await mountFolder();
    vi.mocked(client.docOpen).mockImplementation(async (uri: string) => {
      if (uri === uriOf('right.png')) throw new Error('unreadable');
      return doc(70, uri);
    });
    await compare('left.png', 'right.png');
    await waitFor(() => expect(openUri(state().activeDocId)).toBe(uriOf('left.png')));
    await waitFor(() => expect(state().shellErrors.at(-1)?.uri).toBe(uriOf('right.png')));
    expect(state().activeDirectoryViewId).toBeNull();
    expect(state().secondaryDocId).toBeNull();
  });
});

describe('EXP-55 split pane chooser', () => {
  it('takes focus, closes on Escape without changing panes and gives focus back', async () => {
    const folder = await mountFolder();
    const trigger = screen.getByTestId('explorer-open-in-split');
    trigger.focus();
    fireEvent.click(trigger);
    const chooser = screen.getByTestId('explorer-split-chooser');
    expect(chooser.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByTestId('explorer-split-chooser')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(state().activeDirectoryViewId).toBe(folder);
    expect(state().secondaryDirectoryViewId).toBeNull();
  });
});

describe('EXP-55 bar-wide close actions include folder tabs', () => {
  /** Bar: folder a, document 1, folder b (pinned on request), document 2. */
  async function mountBar(pinFolder = false) {
    await mount();
    let a = '';
    let b = '';
    act(() => {
      a = state().openDirectoryTab('file:///D:/a/', { activate: false });
      state().openTab(doc(1, 'file:///D:/1.txt'));
      b = state().openDirectoryTab('file:///D:/b/', { activate: false });
      state().openTab(doc(2, 'file:///D:/2.txt'));
      if (pinFolder) state().togglePinDirectoryTab(b);
    });
    return { a, b };
  }
  const menu = (docId: number) => fireEvent.contextMenu(screen.getByTestId(`open-tab-${docId}`));

  it('close all from a document menu', async () => {
    await mountBar();
    menu(1);
    fireEvent.click(screen.getByText('Close All Tabs'));
    await waitFor(() => expect(bar()).toEqual([]));
  });

  it('close others keeps the document it was called on and pinned folders', async () => {
    const { b } = await mountBar(true);
    menu(1);
    fireEvent.click(screen.getByText('Close Other Tabs'));
    await waitFor(() => expect(bar()).toEqual([b, 1]));
    expect(state().activeDocId).toBe(1);
  });

  it('close to the right follows the bar, not the document list', async () => {
    const { a } = await mountBar();
    menu(1);
    fireEvent.click(screen.getByText('Close Tabs to the Right'));
    await waitFor(() => expect(bar()).toEqual([a, 1]));
  });

  it('is offered to a lone document that only has folders beside it', async () => {
    const { a } = await mountBar();
    act(() => { state().closeTab(2); });
    menu(1);
    fireEvent.click(screen.getByText('Close Other Tabs'));
    await waitFor(() => expect(bar()).toEqual([1]));
    expect(a).not.toBe('');
  });

  it('close others in the tab list keeps the folder in front', async () => {
    const { a } = await mountBar();
    act(() => { state().selectDirectoryTab(a); });
    fireEvent.click(screen.getByTestId('tab-list-menu-btn'));
    fireEvent.click(screen.getByText('Close Other Tabs'));
    await waitFor(() => expect(bar()).toEqual([a]));
    expect(state().activeDirectoryViewId).toBe(a);
  });
});
