import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { clearExplorerSessions } from '../components/explorer/sessionCache';
import type { ExplorerItem } from '../generated/core';
import { initI18nWithManifest } from '../i18n';
import { engineClient as client } from '../services/engineClient';
import { editorClient } from '../services/editorClient';
import { clearAllEditorSessionCaches, getEditorSessionCache } from '../services/editorSessionCache';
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

describe('P2-66 mixed workspace restart', () => {
  const file = uriOf('notes.txt');
  const note = 'note://019bab16-d9d6-7000-8000-000000000001';
  const draft = 'draft://scratch';

  function startup(snapshot: object) {
    vi.mocked(client.prefsGet).mockImplementation(async key => key === 'workspace_session' ? snapshot as never : null);
    return vi.spyOn(client, 'workspaceSave').mockResolvedValue(true);
  }

  it('restores two instances of a canvas alongside an active file and pinned folder', async () => {
    const snapshot = { open_uris: [note, file, note], active_uri: file, pinned_uris: [note],
      directory_tabs: [{ uri: ROOT, index: 1, pinned: true }] };
    const save = startup(snapshot);
    await mount();
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ snapshot })));
    expect(openUri(state().activeDocId)).toBe(file);
    expect(state().tabs.map(tab => tab.viewer_kind)).toEqual(['canvas_page', 'probe', 'canvas_page']);
    expect(new Set(state().tabs.map(tab => tab.doc_id)).size).toBe(3);
    expect(bar()[1]).toBe(state().directoryTabs[0].viewId);
    expect(client.docOpen).toHaveBeenCalledTimes(1);
    expect(explorerClient.snapshotOpen).not.toHaveBeenCalled();
  });

  it('keeps the current folder in front and restores only referenced untitled drafts from WAL', async () => {
    const snapshot = { open_uris: [file, draft, note], active_uri: ROOT,
      directory_tabs: [{ uri: ROOT, index: 1, pinned: false }] };
    const save = startup({ ...snapshot, open_uris: [...snapshot.open_uris, 'draft://missing'] });
    vi.spyOn(editorClient, 'listRecoveries').mockResolvedValue(['unrelated', 'scratch'].map(draft_id =>
      ({ draft_id, title: 'untitled', updated_at_ms: 1, preview: 'private' })));
    vi.spyOn(editorClient, 'createDraft').mockResolvedValue({
      draft_id: 'scratch', title: 'untitled', uri: null, content: 'private', encoding: 'utf8',
      line_ending: 'lf', mixed_line_endings: false, size_bytes: 7, baseline: null, initial_line: null,
    });
    let quit!: () => void;
    vi.spyOn(client, 'onQuitRequested').mockImplementation(async cb => { quit = cb; return () => {}; });
    vi.spyOn(client, 'windowClose').mockResolvedValue();
    vi.spyOn(editorClient, 'writeRecovery').mockResolvedValue();
    try {
      await mount();
      await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ snapshot })));
      expect(folderUri(state().activeDirectoryViewId)).toBe(ROOT);
      expect(editorClient.createDraft).toHaveBeenCalledExactlyOnceWith({ recoveryDraftId: 'scratch' });
      expect(getEditorSessionCache('scratch')).toMatchObject({ content: 'private', dirty: true });
      expect(client.docOpen).not.toHaveBeenCalled();
      act(quit);
      await waitFor(() => expect(client.windowClose).toHaveBeenCalled());
      expect(editorClient.writeRecovery).toHaveBeenCalledWith(expect.objectContaining({ draftId: 'scratch', content: 'private' }));
      expect(JSON.stringify(save.mock.calls)).not.toContain('private');
    } finally {
      clearAllEditorSessionCaches();
    }
  });

  it('saves folder navigation and an explicit last close, even without documents', async () => {
    const save = startup({ open_uris: [], active_uri: ROOT, directory_tabs: [{ uri: ROOT, index: 0, pinned: false }] });
    await mount();
    await waitFor(() => expect(folderUri(state().activeDirectoryViewId)).toBe(ROOT));
    const id = state().activeDirectoryViewId!;
    act(() => state().navigateDirectoryTab(id, uriOf('alpha')));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ snapshot: {
      open_uris: [], active_uri: uriOf('alpha'), directory_tabs: [{ uri: uriOf('alpha'), index: 0, pinned: false }],
    } })));
    act(() => state().closeDirectoryTab(id));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
      snapshot: { open_uris: [], active_uri: null },
    })));
  });
});

describe('EXP-59 comparing two selected items', () => {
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

describe('EXP-61 split pane chooser', () => {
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

describe('EXP-67 shell leftovers', () => {
  it('brings back every saved tab and does not shrink the saved list', async () => {
    const uris = Array.from({ length: 40 }, (_, i) => `file:///D:/many/${i}.txt`);
    vi.mocked(client.prefsGet).mockImplementation(async (key) => (key === 'workspace_session'
      ? { open_uris: uris, active_uri: uris[3], pinned_uris: [uris[39]] } as never : null));
    const save = vi.spyOn(client, 'workspaceSave').mockResolvedValue(true);
    await mount();
    await waitFor(() => expect(state().tabs).toHaveLength(40));
    expect(openUri(state().activeDocId)).toBe(uris[3]);
    expect(state().pinnedUris).toEqual([uris[39]]);
    // Only the file in front is opened; the rest wait until they are chosen.
    expect(client.docOpen).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(save).toHaveBeenCalled());
    for (const [args] of save.mock.calls) {
      expect((args.snapshot as unknown as { open_uris: string[] }).open_uris).toHaveLength(40);
    }
  });

  it('retries a failed folder pick with the folder picker', async () => {
    const folder = vi.spyOn(client, 'pickDirectoryUri').mockRejectedValueOnce(new Error('busy')).mockResolvedValue(ROOT);
    const files = vi.spyOn(client, 'pickFileUris').mockResolvedValue([]);
    await mount();
    fireEvent.click(screen.getAllByText('Open Folder')[0]);
    fireEvent.click(await screen.findByTestId('shell-error-retry-btn'));
    await waitFor(() => expect(state().directoryTabs.map((tab) => tab.uri)).toEqual([ROOT]));
    expect(folder).toHaveBeenCalledTimes(2);
    expect(files).not.toHaveBeenCalled();
  });

  it('says so when a tab cannot move to a new window', async () => {
    await mount();
    act(() => { state().openTab(doc(1, 'file:///D:/1.txt')); });
    vi.spyOn(client, 'windowClaimTab').mockResolvedValue(1 as never);
    vi.spyOn(client, 'windowDetachTab').mockRejectedValue(new Error('no window'));
    fireEvent.contextMenu(screen.getByTestId('open-tab-1'));
    fireEvent.click(screen.getByText('Move to New Window'));
    expect(await screen.findByTestId('shell-error-banner')).toHaveTextContent('1.txt');
    expect(bar()).toEqual([1]);
  });

  it('keeps the chosen command in view and names it to assistive technology', async () => {
    await mount();
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');
    const current = () => document.getElementById(input.getAttribute('aria-activedescendant')!);
    expect(input).toHaveAttribute('aria-controls', screen.getByRole('listbox').id);
    expect(current()).toHaveAttribute('aria-selected', 'true');
    scroll.mockClear();
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    const options = screen.getAllByRole('option');
    expect(current()).toBe(options.at(-1));
    expect(scroll.mock.instances).toEqual([options.at(-1)]);
    fireEvent.change(input, { target: { value: 'no such command' } });
    expect(input).not.toHaveAttribute('aria-activedescendant');
  });
});

describe('EXP-61 bar-wide close actions include folder tabs', () => {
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

describe('TAB-03 recent-use switcher', () => {
  it('Ctrl+Tab toggles previous view on release, previews choices without selecting, Escape cancels', async () => {
    await mount();
    act(() => {
      state().openTab(doc(1, 'file:///D:/mr-a.txt'));
      state().openTab(doc(2, 'file:///D:/mr-b.txt'));
      state().openTab(doc(3, 'file:///D:/mr-c.txt'));
      state().selectTab(1);
      state().selectTab(3);
    });
    expect(state().activeDocId).toBe(3);
    fireEvent.keyDown(window, { key:'Tab', ctrlKey:true });
    expect(screen.getByTestId('recent-tabs-switcher')).toBeVisible();
    expect(screen.getByTestId('recent-tab-choice-1')).toHaveTextContent('mr-a.txt');
    expect(state().activeDocId).toBe(3);
    fireEvent.keyUp(window,{key:'Control'});
    expect(state().activeDocId).toBe(1);
    expect(screen.queryByTestId('recent-tabs-switcher')).toBeNull();
    fireEvent.keyDown(window,{key:'Tab',ctrlKey:true});
    fireEvent.keyUp(window,{key:'Control'});
    expect(state().activeDocId).toBe(3);
    fireEvent.keyDown(window,{key:'Tab',ctrlKey:true});
    fireEvent.keyDown(window,{key:'Tab',ctrlKey:true});
    expect(state().activeDocId).toBe(3);
    expect(screen.getByTestId('recent-tab-choice-2')).toHaveTextContent('mr-b.txt');
    fireEvent.keyDown(window,{key:'Escape',ctrlKey:true});
    fireEvent.keyUp(window,{key:'Control'});
    expect(state().activeDocId).toBe(3);
    expect(screen.queryByTestId('recent-tabs-switcher')).toBeNull();
    fireEvent.keyDown(window,{key:'Tab',ctrlKey:true});
    fireEvent.keyDown(window,{key:'Tab',ctrlKey:true});
    fireEvent.keyUp(window,{key:'Control'});
    expect(state().activeDocId).toBe(2);
    expect(client.docOpen).not.toHaveBeenCalled();
  });

  it('MRU includes folders; numbered/adjacent shortcuts follow the fixed visual partition', async () => {
    await mount();
    let folder = '';
    act(()=>{
      state().openTab(doc(1,'file:///D:/mr-a.txt'));
      folder=state().openDirectoryTab('file:///D:/reports/');
      state().openTab(doc(2,'file:///D:/mr-b.txt'));
      state().togglePinDirectoryTab(folder);
    });
    expect(state().activeDocId).toBe(2);
    fireEvent.keyDown(window,{key:'Tab',ctrlKey:true});
    expect(screen.getByTestId('recent-tab-choice-1')).toHaveTextContent('reports');
    expect(state().activeDirectoryViewId).toBeNull();
    fireEvent.keyUp(window,{key:'Control'});
    expect(state().activeDirectoryViewId).toBe(folder);
    fireEvent.keyDown(window,{key:'PageDown',ctrlKey:true});
    expect(state().activeDocId).toBe(1);
    fireEvent.keyDown(window,{key:'1',ctrlKey:true});
    expect(state().activeDirectoryViewId).toBe(folder);
    expect(screen.getByTestId('pinned-tab-zone')).toContainElement(screen.getByTestId(`directory-tab-${folder}`));
  });
});
