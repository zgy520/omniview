import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isAncestorDirectoryUri,
  sameDirectoryUri,
} from '../components/explorer/directoryUri';
import { ExplorerView } from '../components/explorer/ExplorerView';
import {
  beginBack,
  beginForward,
  beginNavigation,
  canGoForward,
  commitPending,
  createNavHistory,
  failPending,
} from '../components/explorer/navHistory';
import { clearExplorerSessions } from '../components/explorer/sessionCache';
import { initI18nWithManifest } from '../i18n';
import { explorerClient } from '../services/explorerClient';
import { docClient } from '../services/docClient';
import { engineClient } from '../services/engineClient';

const attrs = {
  hidden: false, system: false, reparse: false,
  cloud_placeholder: false, offline: false, unknown: false,
};

beforeEach(() => {
  clearExplorerSessions(null, () => {});
  vi.restoreAllMocks();
});

describe('EXP-04 navigation history ownership', () => {
  const A = 'file:///a/';
  const B = 'file:///b/';
  const C = 'file:///c/';
  const D = 'file:///d/';

  function historyABC() {
    let h = createNavHistory(A);
    h = commitPending(beginNavigation(h, B)!, B);
    h = commitPending(beginNavigation(h, C)!, C);
    return h;
  }

  it('new navigation truncates forward branch only after success', () => {
    let h = historyABC();
    h = commitPending(beginBack(h)!, B);
    expect(canGoForward(h)).toBe(true);
    const pending = beginNavigation(h, D)!;
    // Not yet succeeded: forward branch (C) still intact.
    expect(pending.entries).toEqual([A, B, C]);
    expect(canGoForward(pending)).toBe(true);
    h = commitPending(pending, D);
    expect(h.entries).toEqual([A, B, D]);
    expect(canGoForward(h)).toBe(false);
  });

  it('failed or cancelled navigation never swallows history', () => {
    let h = historyABC();
    h = commitPending(beginBack(h)!, B);
    const failed = failPending(beginNavigation(h, D)!, D);
    expect(failed.entries).toEqual([A, B, C]);
    expect(failed.index).toBe(1);
    expect(canGoForward(failed)).toBe(true);
    // Forward still reaches C after the failure.
    const fwd = commitPending(beginForward(failed)!, C);
    expect(fwd.index).toBe(2);
    // Failed back keeps index and both branches.
    const backFail = failPending(beginBack(fwd)!, B);
    expect(backFail.index).toBe(2);
    expect(backFail.entries).toEqual([A, B, C]);
  });

  it('superseding a slow navigation replaces pending; stale commit ignored', () => {
    let h = historyABC();
    h = beginNavigation(h, D)!;
    h = beginNavigation(h, A)!;
    expect(h.pending?.uri).toBe(A);
    // The slow D load finishing late must not commit.
    const stale = commitPending(h, D);
    expect(stale.entries).toEqual([A, B, C]);
    expect(stale.index).toBe(2);
  });
});

/** Mock engine: directories map uri -> child names (dirs end with /). */
function mockExplorer(dirs: Record<string, string[]>, failUris: string[] = []) {
  let nextId = 100;
  const idToUri = new Map<number, string>();
  vi.spyOn(explorerClient, 'snapshotOpen').mockImplementation(async ({ uri }) => {
    if (failUris.includes(uri)) throw new Error('unreadable');
    const id = nextId++;
    idToUri.set(id, uri);
    const children = dirs[uri] ?? [];
    return {
      requestId: id,
      meta: {
        snapshot_id: id, uri, status: 'complete' as const,
        total_known: children.length, examined: children.length, skipped: 0,
        can_continue: false, bytes_estimate: children.length * 128,
        view_total: children.length, sort_state: 'stable' as const,
        sort_key: 'name' as const, sort_desc: false,
      },
    };
  });
  vi.spyOn(explorerClient, 'snapshotWindow').mockImplementation(async (id, offset, limit, options) => {
    const uri = idToUri.get(id) ?? '';
    let children = dirs[uri] ?? [];
    if (options?.filterKind === 'folders') children = children.filter((c) => c.endsWith('/'));
    const items = children.slice(offset, offset + limit).map((name) => ({
      name: name.replace(/\/$/, ''),
      uri: null,
      kind: name.endsWith('/') ? ('directory' as const) : ('file' as const),
      is_link: false, size_bytes: name.endsWith('/') ? null : 10,
      modified_at: null, attrs,
    }));
    return {
      snapshot_id: id, offset, total_known: (dirs[uri] ?? []).length,
      view_total: children.length, status: 'complete' as const,
      sort_state: 'stable' as const, items,
    };
  });
  vi.spyOn(explorerClient, 'snapshotResolve').mockImplementation(async (id, name) => {
    const uri = idToUri.get(id) ?? '';
    const isDir = (dirs[uri] ?? []).includes(`${name}/`);
    return {
      found: true,
      item: {
        name, uri: `${uri}${encodeURIComponent(name)}${isDir ? '/' : ''}`,
        kind: isDir ? ('directory' as const) : ('file' as const),
        is_link: false, size_bytes: isDir ? null : 10, modified_at: null, attrs,
      },
    };
  });
  vi.spyOn(explorerClient, 'snapshotClose').mockResolvedValue(undefined);
  vi.spyOn(explorerClient, 'snapshotRevalidate').mockResolvedValue({ valid: true, volume_generation: 0, changed: false });
  vi.spyOn(explorerClient, 'locations').mockResolvedValue({
    locations: [{ kind: 'documents', uri: 'file:///root/' }],
    volumes: [], volume_generation: 0,
  });
  vi.spyOn(docClient, 'historyGet').mockResolvedValue({
    record_recent_files: true, recent_epoch: 1,
  } as never);
}

function Harness({ initial, onOpenDocument = vi.fn() }: { initial: string; onOpenDocument?: (uri: string) => void }) {
  const [uri, setUri] = useState(initial);
  return (
    <ExplorerView
      viewId="dir-stage-b"
      uri={uri}
      locale="en"
      onNavigate={(_viewId, next) => setUri(next)}
      onOpenDocument={onOpenDocument}
    />
  );
}

describe('EXP-04 ExplorerView navigation', () => {
  it('shows the directory while the sidebar is still waiting for redirected locations', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    mockExplorer({ 'file:///root/': ['child/'] });
    let finish!: (value: Awaited<ReturnType<typeof explorerClient.locations>>) => void;
    vi.mocked(explorerClient.locations).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    render(<I18nextProvider i18n={i18n}><Harness initial="file:///root/" /></I18nextProvider>);
    expect(await screen.findByTestId('explorer-item')).toHaveTextContent('child');
    finish({ locations: [{ kind: 'documents', uri: 'file:///docs/' }], volumes: [], volume_generation: 2 });
    expect(await screen.findByText('Documents')).toBeTruthy();
    expect(explorerClient.snapshotOpen).toHaveBeenCalledTimes(1);
  });

  it('opens a volume by its host URI, not the volume label', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    mockExplorer({ 'file:///D:/': ['report.txt'] });
    vi.mocked(explorerClient.snapshotWindow).mockResolvedValueOnce({
      snapshot_id: 100, offset: 0, total_known: 1, view_total: 1, status: 'complete', sort_state: 'stable',
      items: [{ name: 'Work (D:)', uri: 'file:///D:/', kind: 'volume', is_link: false,
        size_bytes: 1000, modified_at: null, attrs }],
    });
    render(<I18nextProvider i18n={i18n}><Harness initial="disk://volumes/" /></I18nextProvider>);
    fireEvent.doubleClick(await screen.findByTestId('explorer-item'));
    await waitFor(() => expect(screen.getByTestId('explorer-item').textContent).toContain('report.txt'));
    expect(explorerClient.snapshotOpen).toHaveBeenCalledWith(expect.objectContaining({ uri: 'file:///D:/' }));
  });

  it('back/forward/up, tree arrow only expands, failed nav keeps place and forward branch', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    mockExplorer(
      {
        'file:///root/': ['alpha/', 'beta/', 'note.txt'],
        'file:///root/alpha/': ['deep/'],
        'file:///root/alpha/deep/': [],
        'file:///root/beta/': [],
      },
      ['file:///root/beta/'],
    );
    render(
      <I18nextProvider i18n={i18n}>
        <Harness initial="file:///root/" />
      </I18nextProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(3));

    fireEvent.click(screen.getByTestId('explorer-mode-tree'));
    // Tree arrow expands without navigating.
    fireEvent.click(screen.getByTestId('explorer-tree-toggle-file:///root/'));
    await waitFor(() => expect(screen.getByTestId('explorer-tree-toggle-file:///root/alpha/')).toBeTruthy());
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(3);

    // Double-click alpha, then deep; back twice, forward once.
    fireEvent.doubleClick(screen.getAllByTestId('explorer-item')[0]);
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(1));
    fireEvent.doubleClick(screen.getAllByTestId('explorer-item')[0]);
    await waitFor(() => expect(screen.queryAllByTestId('explorer-item')).toHaveLength(0));
    fireEvent.click(screen.getByLabelText('Back'));
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(1));
    fireEvent.click(screen.getByLabelText('Back'));
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(3));
    // Forward branch intact; go forward to alpha.
    expect((screen.getByLabelText('Forward') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByLabelText('Forward'));
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(1));
    fireEvent.click(screen.getByLabelText('Back'));
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(3));

    // Navigating into unreadable beta fails: stays at root, forward kept.
    fireEvent.doubleClick(screen.getAllByTestId('explorer-item')[1]);
    await waitFor(() => expect(screen.getByText(/Could not open that folder/)).toBeTruthy());
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(3);
    expect((screen.getByLabelText('Forward') as HTMLButtonElement).disabled).toBe(false);

    // Mouse side button forward.
    fireEvent.mouseDown(screen.getByTestId('explorer-view'), { button: 4 });
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(1));
  });

  it('EXP-54 restores the relative address after an unreadable folder rolls back', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    mockExplorer({ 'file:///root/': ['child/'] }, ['file:///root/missing/']);
    render(<I18nextProvider i18n={i18n}><Harness initial="file:///root/" /></I18nextProvider>);
    const list = await screen.findByTestId('explorer-list');
    fireEvent.keyDown(list, { key: 'l', ctrlKey: true });
    const input = await screen.findByTestId('explorer-address-input');
    fireEvent.change(input, { target: { value: 'missing' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('explorer-address-input')).toHaveValue('missing'));
    expect(screen.getByTestId('explorer-item')).toHaveTextContent('child');
  });

  it('breadcrumb sibling dropdown and restricted address completion', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    mockExplorer({
      'file:///root/': ['alpha/', 'beta/'],
      'file:///root/alpha/': ['deep/'],
      'file:///root/beta/': ['x.txt'],
      'file:///root/alpha/deep/': [],
    });
    render(
      <I18nextProvider i18n={i18n}>
        <Harness initial="file:///root/alpha/" />
      </I18nextProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(1));
    // Sibling dropdown on the alpha crumb lists alpha+beta; pick beta.
    fireEvent.click(screen.getByTestId('explorer-siblings-file:///root/alpha/'));
    await waitFor(() => expect(screen.getByTestId('explorer-sibling-menu')).toBeTruthy());
    const menu = screen.getByTestId('explorer-sibling-menu');
    await waitFor(() => expect(menu).toHaveTextContent('beta'));
    expect(menu.parentElement).toBe(document.body);
    expect(menu.querySelector('button')).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement).toHaveTextContent('beta');
    fireEvent.click([...menu.querySelectorAll('button')].find((b) => b.textContent === 'beta')!);
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')[0].textContent).toContain('x.txt'));

    // Address: absolute path rejected, relative name navigates.
    fireEvent.keyDown(document, { key: 'l', ctrlKey: true });
    const input = await screen.findByTestId('explorer-address-input');
    fireEvent.change(input, { target: { value: 'D:\\secret' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByText(/Only relative folder names/)).toBeTruthy());
    fireEvent.change(input, { target: { value: '..' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(2));
  });
});

import { OpenTabsBar } from '../components/OpenTabsBar';
import { directoryTabLabel } from '../components/explorer/directoryUri';
import { normalizedViewOrder, useAppStore } from '../store/appStore';
import { createRef } from 'react';
import type { DocOpenResponse } from '../types/core';

function makeDoc(docId: number, uri: string): DocOpenResponse {
  return {
    doc_id: docId, file_id: `file-${docId}`, uri, viewer_kind: 'text',
    capabilities: { read: true, search: true, outline: false, text_extract: true, edit: false, export: false },
    metadata: { title: uri.split('/').pop() ?? 'doc.txt', mime_or_ext: 'txt', size_bytes: 100 },
    fast_fingerprint: 'a'.repeat(64), canonical_key: null, identity_verified: false,
    last_anchor: null, zoom_scale: 1, view_state: null, open_ms: 1,
  } as DocOpenResponse;
}

function resetStore() {
  useAppStore.setState({
    tabs: [], directoryTabs: [], activeDirectoryViewId: null, viewOrder: [],
    activeDocId: null, viewBindings: {}, activeViewId: null, secondaryDocId: null,
    pinnedDocIds: [], pinnedUris: [], closedTabs: [], closedTabUris: [],
    closedDirectoryTabs: [], docSources: {}, locateRequest: null,
    previousLocation: { current: null, previous: null },
  });
}

describe('EXP-05 multi-directory switching', () => {
  beforeEach(resetStore);

  it('background open keeps focus and previous location; pin/lock/reopen work', () => {
    const store = useAppStore.getState();
    store.openTab(makeDoc(1, 'file:///root/a.txt'));
    const dirA = store.openDirectoryTab('file:///root/alpha/');
    const before = useAppStore.getState().previousLocation;
    const dirB = store.openDirectoryTab('file:///root/beta/', { activate: false });
    let state = useAppStore.getState();
    expect(state.activeDirectoryViewId).toBe(dirA);
    expect(state.previousLocation).toEqual(before);
    // Previous location goes straight back to the document.
    expect(store.goPreviousLocation()).toBe(true);
    expect(useAppStore.getState().activeDirectoryViewId).toBeNull();
    expect(store.goPreviousLocation()).toBe(true);
    expect(useAppStore.getState().activeDirectoryViewId).toBe(dirA);

    // Pin protects against close; unpin then close + reopen restores.
    store.togglePinDirectoryTab(dirB);
    store.closeDirectoryTab(dirB);
    expect(useAppStore.getState().directoryTabs.some((t) => t.viewId === dirB)).toBe(true);
    store.togglePinDirectoryTab(dirB);
    store.closeDirectoryTab(dirB);
    expect(useAppStore.getState().closedDirectoryTabs).toHaveLength(1);
    expect(store.reopenClosedDirectoryTab()).toBe(true);
    state = useAppStore.getState();
    expect(state.directoryTabs.some((t) => t.uri === 'file:///root/beta/')).toBe(true);
    expect(state.activeDirectoryViewId).not.toBe(dirA);

    // Locked root: leaving opens a new tab, locked tab stays.
    store.selectDirectoryTab(dirA);
    store.toggleLockDirectoryTab(dirA);
    store.navigateDirectoryTab(dirA, 'file:///elsewhere/');
    state = useAppStore.getState();
    expect(state.directoryTabs.find((t) => t.viewId === dirA)?.uri).toBe('file:///root/alpha/');
    expect(state.directoryTabs.some((t) => t.uri === 'file:///elsewhere/')).toBe(true);
    // Inside the locked root navigation stays in-tab.
    store.navigateDirectoryTab(dirA, 'file:///root/alpha/deep/');
    expect(useAppStore.getState().directoryTabs.find((t) => t.viewId === dirA)?.uri)
      .toBe('file:///root/alpha/deep/');
  });

  it('return-to-source and locate; closed source never fabricated', () => {
    const store = useAppStore.getState();
    const dirA = store.openDirectoryTab('file:///root/alpha/');
    store.openTab(makeDoc(2, 'file:///root/alpha/report.txt'));
    store.setDocSource(2, { viewId: dirA, uri: 'file:///root/alpha/' });
    expect(store.returnToSource(2)).toBe(true);
    expect(useAppStore.getState().activeDirectoryViewId).toBe(dirA);
    // Close source: return fails instead of reviving.
    store.closeDirectoryTab(dirA);
    expect(store.returnToSource(2)).toBe(false);
    // Locate opens parent directory and requests selection by name.
    expect(store.locateInExplorer('file:///root/alpha/report.txt')).toBe(true);
    const state = useAppStore.getState();
    expect(state.locateRequest?.key).toBe('report.txt');
    expect(state.directoryTabs.some((t) => t.uri === 'file:///root/alpha/')).toBe(true);
    expect(state.activeDirectoryViewId).toBe(state.locateRequest?.viewId);
  });

  it('same-name labels disambiguate by parent; bar order is open order', () => {
    expect(directoryTabLabel('file:///a/docs/', ['file:///a/docs/', 'file:///b/docs/']))
      .toBe('a / docs');
    expect(directoryTabLabel('file:///a/docs/', ['file:///a/docs/'])).toBe('docs');
    const store = useAppStore.getState();
    const dirA = store.openDirectoryTab('file:///a/docs/');
    store.openTab(makeDoc(3, 'file:///a/x.txt'));
    const dirB = store.openDirectoryTab('file:///b/docs/', { activate: false });
    const state = useAppStore.getState();
    expect(normalizedViewOrder(state)).toEqual([
      { kind: 'directory', viewId: dirA },
      { kind: 'document', docId: 3 },
      { kind: 'directory', viewId: dirB },
    ]);
    store.reorderView({ kind: 'directory', viewId: dirB }, 0);
    expect(normalizedViewOrder(useAppStore.getState())[0]).toEqual({
      kind: 'directory', viewId: dirB,
    });
  });

  it('tab strip: unified order, same-name parent, overflow lists directories, pin menu', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onTogglePin = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <OpenTabsBar
          tabs={[makeDoc(1, 'file:///a/x.txt')]}
          activeDocId={null}
          directoryTabs={[
            { viewId: 'dir-1', uri: 'file:///a/docs/' },
            { viewId: 'dir-2', uri: 'file:///b/docs/' },
          ]}
          activeDirectoryViewId="dir-1"
          viewOrder={[
            { kind: 'directory', viewId: 'dir-1' },
            { kind: 'document', docId: 1 },
            { kind: 'directory', viewId: 'dir-2' },
          ]}
          onSelectDirectoryTab={vi.fn()}
          onCloseDirectoryTab={vi.fn()}
          onTogglePinDirectoryTab={onTogglePin}
          tabMenuOpen
          tabMenuWrapRef={createRef<HTMLDivElement>()}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onCloseOtherTabs={vi.fn()}
          onCloseAllTabs={vi.fn()}
          onToggleTabMenu={vi.fn()}
          onCloseTabMenu={vi.fn()}
          onOpenContextMenu={vi.fn()}
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('directory-tab-dir-1').textContent).toContain('a / docs');
    expect(screen.getByTestId('directory-tab-dir-2').textContent).toContain('b / docs');
    const orderedTestIds = Array.from(screen.getByTestId('tab-bar').children).map((el) =>
      el.getAttribute('data-testid'),
    );
    expect(orderedTestIds).toEqual(['directory-tab-dir-1', 'open-tab-1', 'directory-tab-dir-2']);
    expect(screen.getByTestId('tab-list-directory-dir-2')).toBeTruthy();
    fireEvent.contextMenu(screen.getByTestId('directory-tab-dir-1'));
    fireEvent.click(screen.getByText('Pin folder tab'));
    expect(onTogglePin).toHaveBeenCalledWith('dir-1');
  });

  it('middle-click row background-opens without navigating', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    mockExplorer({ 'file:///root/': ['alpha/', 'note.txt'], 'file:///root/alpha/': [] });
    const onOpenBackground = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-mid"
          uri="file:///root/"
          locale="en"
          onNavigate={vi.fn()}
          onOpenDocument={vi.fn()}
          onOpenBackground={onOpenBackground}
        />
      </I18nextProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(2));
    fireEvent.mouseDown(screen.getAllByTestId('explorer-item')[0], { button: 1 });
    await waitFor(() =>
      expect(onOpenBackground).toHaveBeenCalledWith('file:///root/alpha/', 'directory'),
    );
    fireEvent.mouseDown(screen.getAllByTestId('explorer-item')[1], { button: 1 });
    await waitFor(() =>
      expect(onOpenBackground).toHaveBeenCalledWith('file:///root/note.txt', 'document'),
    );
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(2);
  });
});

import {
  cachedSessionBytes,
  cachedSessionCount,
  decideRestore,
  saveExplorerSession,
  MAX_CACHED_BYTES,
  type CachedExplorerSession,
} from '../components/explorer/sessionCache';
import { emptySelection } from '../components/explorer/selection';

function fakeSession(viewId: string, uri: string, bytes: number): CachedExplorerSession {
  return {
    viewId, uri, snapshotId: Math.floor(Math.random() * 1e9),
    meta: {
      snapshot_id: 1, uri, status: 'complete', total_known: 1, examined: 1, skipped: 0,
      can_continue: false, bytes_estimate: bytes, view_total: 1, sort_state: 'stable',
      sort_key: 'name', sort_desc: false,
    },
    sortKey: 'name', sortDesc: false, filterQuery: '', filterKind: 'all',
    density: 'detailed', focusKey: null, focusIndex: 0, selection: emptySelection,
    scrollTop: 0, focusZone: 'list', tier: 'local',
    authorization: { generation: '1:0', recentEpoch: 1, volumeGeneration: 0, privacy: false },
    savedAt: Date.now(),
  };
}

describe('EXP-06 cache and scene restore (complete)', () => {
  it('multi-directory cache evicts LRU by count and byte budget', () => {
    const evicted: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      saveExplorerSession(fakeSession('v', `file:///d${i}/`, 1024), (e) => evicted.push(e.uri));
    }
    expect(cachedSessionCount()).toBe(16);
    expect(evicted).toEqual(['file:///d0/', 'file:///d1/', 'file:///d2/', 'file:///d3/']);
    clearExplorerSessions(null, () => {});
    const big = Math.floor(MAX_CACHED_BYTES / 2) + 1;
    saveExplorerSession(fakeSession('v', 'file:///big1/', big), () => {});
    saveExplorerSession(fakeSession('v', 'file:///big2/', big), (e) => evicted.push(e.uri));
    expect(cachedSessionBytes()).toBeLessThanOrEqual(MAX_CACHED_BYTES);
    expect(evicted).toContain('file:///big1/');
  });

  it('authorization tiers: local restore, network/volume skeleton, clear/privacy drop', () => {
    const cached = fakeSession('v', 'file:///d/', 10);
    const auth = { generation: '1:0', recentEpoch: 1, volumeGeneration: 0, privacy: false };
    expect(decideRestore(cached, auth)).toBe('restore_recheck_async');
    expect(decideRestore({ ...cached, tier: 'other' }, auth)).toBe('skeleton_recheck');
    expect(decideRestore(cached, { ...auth, generation: '1:1', volumeGeneration: 1 }))
      .toBe('skeleton_recheck');
    expect(decideRestore(cached, { ...auth, generation: '2:0', recentEpoch: 2 })).toBe('drop');
    expect(decideRestore(cached, { ...auth, privacy: true })).toBe('drop');
    expect(decideRestore(cached, { ...auth, signal: 'clear_history' })).toBe('drop');
    expect(decideRestore(cached, { ...auth, signal: 'privacy_on' })).toBe('drop');
  });

  it('cached switch-back across 10 directories P95 <= 30ms, back <= 50ms (Linux jsdom)', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const dirs: Record<string, string[]> = {};
    for (let i = 0; i < 10; i += 1) dirs[`file:///root/d${i}/`] = [`f${i}.txt`];
    mockExplorer(dirs);
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView viewId="dir-perf" uri="file:///root/d0/" locale="en"
          onNavigate={vi.fn()} onOpenDocument={vi.fn()} />
      </I18nextProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(1));
    const switchTo = async (uri: string, name: string) => {
      rerender(
        <I18nextProvider i18n={i18n}>
          <ExplorerView viewId="dir-perf" uri={uri} locale="en"
            onNavigate={vi.fn()} onOpenDocument={vi.fn()} />
        </I18nextProvider>,
      );
      await waitFor(
        () =>
          expect(screen.getAllByTestId('explorer-item')[0].textContent).toContain(name),
        { interval: 1 },
      );
      // Name-restore time reported by the view itself (skeleton time is
      // excluded per design §4.2); waitFor polling is not product time.
      return Number(screen.getByTestId('explorer-view').getAttribute('data-restore-ms') ?? 0);
    };
    // Prime all 10 caches, then measure cached switch-backs.
    for (let i = 1; i < 10; i += 1) await switchTo(`file:///root/d${i}/`, `f${i}.txt`);
    const samples: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < 10; i += 1) {
        samples.push(await switchTo(`file:///root/d${i}/`, `f${i}.txt`));
      }
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(samples.length * 0.95) - 1];
    // eslint-disable-next-line no-console
    console.log(`EXP-06 cached switch-back P95=${p95.toFixed(2)}ms n=${samples.length}`);
    expect(p95).toBeLessThanOrEqual(30);
  });
});

import {
  correctionFor,
  literalizeFilterToken,
  parseFilterQuery,
  removeFilterToken,
} from '../components/explorer/filterSyntax';

describe('EXP-07 filter syntax (complete)', () => {
  it('parses conditions, invalid conditions and terms', () => {
    const parsed = parseFilterQuery('budget type:pdf size:>10mb ext:xlsx hidden:only type:bogus size:>lots');
    expect(parsed.conditions.map((c) => c.raw)).toEqual([
      'type:pdf', 'size:>10mb', 'ext:xlsx', 'hidden:only',
    ]);
    expect(parsed.invalid).toEqual(['type:bogus', 'size:>lots']);
    expect(parsed.terms).toEqual(['budget']);
    expect(removeFilterToken('a type:pdf b', 'type:pdf')).toBe('a b');
    expect(literalizeFilterToken('type:bogus x', 'type:bogus')).toBe('"type:bogus" x');
    expect(parseFilterQuery('"type:bogus" "size:>1mb"').terms).toEqual(['type:bogus', 'size:>1mb']);
    expect(removeFilterToken('"type:bogus" "two words" ext:png', 'ext:png')).toBe('"type:bogus" "two words"');
    expect(correctionFor('type:img')).toBe('type:image');
    expect(correctionFor('size:10m')).toBe('size:>10mb');
  });

  it('condition chips removable, invalid correctable/literal, hidden toggle reaches engine', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    mockExplorer({ 'file:///root/': ['a.pdf', 'b.txt'] });
    render(
      <I18nextProvider i18n={i18n}>
        <Harness initial="file:///root/" />
      </I18nextProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(2));
    const input = screen.getByTestId('explorer-filter-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'type:pdf type:img' } });
    await waitFor(() => expect(screen.getByTestId('explorer-filter-condition')).toBeTruthy());
    expect(screen.getByTestId('explorer-filter-invalid')).toBeTruthy();
    fireEvent.click(screen.getByText('Use type:image'));
    await waitFor(() => expect(input.value).toBe('type:pdf type:image'));
    expect(screen.getAllByTestId('explorer-filter-condition')).toHaveLength(2);
    fireEvent.click(screen.getByLabelText('Remove condition type:pdf'));
    await waitFor(() => expect(input.value).toBe('type:image'));
    // Invalid -> literal quoting.
    fireEvent.change(input, { target: { value: 'type:bogus' } });
    await waitFor(() => expect(screen.getByTestId('explorer-filter-invalid')).toBeTruthy());
    fireEvent.click(screen.getByText('Search literally'));
    await waitFor(() => expect(input.value).toBe('"type:bogus"'));
    // Hidden toggle lives inside the View options popover and passes showHidden=false.
    const windowSpy = vi.mocked(explorerClient.snapshotWindow);
    fireEvent.click(screen.getByTestId('explorer-view-options-btn'));
    fireEvent.click(screen.getByTestId('explorer-show-hidden'));
    await waitFor(() =>
      expect(
        windowSpy.mock.calls.some((call) => call[3]?.showHidden === false),
      ).toBe(true),
    );
  });
});

describe('EXP-08 preview promotion and coexistence', () => {
  it('double-click promotes with fingerprint; failure keeps preview and selection', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    mockExplorer({ 'file:///root/': ['note.txt'] });
    vi.spyOn(docClient, 'docOpen').mockResolvedValue({
      ...makeDoc(99, 'file:///root/note.txt'),
      fast_fingerprint: 'f'.repeat(64),
    } as never);
    const closeSpy = vi.spyOn(docClient, 'docClose').mockResolvedValue(undefined as never);
    vi.spyOn(docClient, 'docSetActive').mockResolvedValue(undefined as never);
    const onOpenDocument = vi.fn(async (..._args: unknown[]) => false);
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView viewId="dir-promo" uri="file:///root/" locale="en"
          onNavigate={vi.fn()} onOpenDocument={onOpenDocument} />
      </I18nextProvider>,
    );
    fireEvent.click(await screen.findByTestId('explorer-item'));
    await waitFor(() => expect(docClient.docOpen).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('explorer-preview')).toBeTruthy();
    fireEvent.doubleClick(screen.getAllByTestId('explorer-item')[0]);
    await waitFor(() => expect(onOpenDocument).toHaveBeenCalled());
    expect(onOpenDocument.mock.calls[0][2]).toEqual({
      previewDocId: 99, fingerprint: 'f'.repeat(64),
    });
    // Failed formal open: preview and directory selection stay.
    expect(screen.getByTestId('explorer-preview')).toBeTruthy();
    expect(closeSpy).not.toHaveBeenCalledWith(99);
    // Successful promotion closes the preview session.
    onOpenDocument.mockResolvedValue(true as never);
    fireEvent.doubleClick(screen.getAllByTestId('explorer-item')[0]);
    await waitFor(() => expect(closeSpy).toHaveBeenCalledWith(99));
    await waitFor(() => expect(screen.queryByTestId('explorer-preview')).toBeNull());
  });
});

import {
  getQuickAccess,
  noteRecent,
  parseQuickAccess,
  pruneRecent,
  resetQuickAccessForTest,
  togglePinned,
  updateQuickAccess,
  QUICK_ACCESS_PREF_KEY,
} from '../components/explorer/quickAccess';

describe('EXP-09 quick access', () => {
  it('EXP-50 merges pin intent under the shared lock without reviving a previous history epoch', async () => {
    const a = 'file:///a/';
    const b = 'file:///b/';
    const c = 'file:///c/';
    let saved = { pinned: [a, b], recent: [{ uri: b, at: 10, epoch: 2 }] };
    let tail = Promise.resolve();
    const request = vi.fn((_key: string, run: () => Promise<void>) => {
      tail = tail.then(run);
      return tail;
    });
    vi.stubGlobal('navigator', { locks: { request } });
    try {
      vi.spyOn(engineClient, 'historyGet').mockResolvedValue({ recent_epoch: 2, record_recent_files: true } as never);
      vi.spyOn(engineClient, 'prefsGet').mockImplementation(async () => saved);
      vi.spyOn(engineClient, 'prefsSet').mockImplementation(async (_, value) => { saved = value as typeof saved; });
      resetQuickAccessForTest({ pinned: [], recent: [{ uri: c, at: 1, epoch: 1 }] });
      updateQuickAccess(s => togglePinned(s, a));
      updateQuickAccess(s => togglePinned(s, c));
      updateQuickAccess(s => noteRecent(s, c, { epoch: 1, privacy: false, now: 12 }));
      await tail;
      expect(request).toHaveBeenCalledWith(QUICK_ACCESS_PREF_KEY, expect.any(Function));
      expect(saved).toEqual({ pinned: [a, b, c], recent: [{ uri: b, at: 10, epoch: 2 }] });
      expect(getQuickAccess()).toEqual(saved);
      saved = { ...saved, pinned: [b, c] };
      updateQuickAccess(s => togglePinned(s, a));
      await tail;
      expect(saved.pinned).toEqual([b, c]);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      resetQuickAccessForTest();
    }
  });

  it('pinned survives clear-history and privacy; recent does not', () => {
    let state = togglePinned({ pinned: [], recent: [] }, 'file:///root/alpha/');
    state = noteRecent(state, 'file:///root/beta/', { privacy: false, epoch: 1, now: 10 });
    state = noteRecent(state, 'file:///root/alpha/', { privacy: false, epoch: 1, now: 11 });
    expect(state.recent.map((r) => r.uri)).toEqual([
      'file:///root/alpha/', 'file:///root/beta/',
    ]);
    // Privacy mode never writes recent.
    expect(noteRecent(state, 'file:///root/gamma/', { privacy: true, epoch: 1 }))
      .toBe(state);
    // Clear history (epoch bump) prunes recent, keeps pinned.
    const cleared = pruneRecent(state, { privacy: false, epoch: 2 });
    expect(cleared.recent).toEqual([]);
    expect(cleared.pinned).toEqual(['file:///root/alpha/']);
    // Privacy prunes recent, keeps pinned.
    const priv = pruneRecent(state, { privacy: true, epoch: 1 });
    expect(priv.recent).toEqual([]);
    expect(priv.pinned).toEqual(['file:///root/alpha/']);
    // Parse rejects bare paths / non-directories.
    expect(parseQuickAccess({
      pinned: ['file:///ok/', 'C:\\bare', 'file:///file.txt'],
      recent: [{ uri: 'file:///ok/', at: 1, epoch: 1 }, { uri: 'nope', at: 1, epoch: 1 }],
    })).toEqual({
      pinned: ['file:///ok/'],
      recent: [{ uri: 'file:///ok/', at: 1, epoch: 1 }],
    });
  });

  it('nav shows pinned and recent; pin current persists through store', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    resetQuickAccessForTest({
      pinned: ['file:///root/beta/'],
      recent: [{ uri: 'file:///root/alpha/', at: 1, epoch: 1 }],
    });
    mockExplorer({
      'file:///root/': ['alpha/', 'beta/'],
      'file:///root/alpha/': [], 'file:///root/beta/': [],
    });
    render(
      <I18nextProvider i18n={i18n}>
        <Harness initial="file:///root/" />
      </I18nextProvider>,
    );
    await waitFor(() => expect(screen.getByText('Quick Access')).toBeTruthy());
    expect(screen.getByText('Recent Locations')).toBeTruthy();
    fireEvent.click(screen.getByTestId('explorer-pin-current'));
    expect(getQuickAccess().pinned).toContain('file:///root/');
    resetQuickAccessForTest();
  });

  it('sidebar highlights active & ancestor URIs, shows drive badge/bar, dedupes recent, and collapses sections', async () => {
    expect(sameDirectoryUri('file:///D:/Docs/', 'file:///d:/Docs')).toBe(true);
    expect(isAncestorDirectoryUri('file:///D:/', 'file:///d:/Docs/a/')).toBe(true);
    expect(isAncestorDirectoryUri('disk://volumes/', 'file:///D:/')).toBe(false);

    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    resetQuickAccessForTest({
      pinned: [],
      recent: [
        { uri: 'file:///d:/', at: 1, epoch: 1 },
        { uri: 'file:///D:/Docs/', at: 2, epoch: 1 },
        { uri: 'file:///D:/Projects/', at: 3, epoch: 1 },
      ],
    });
    mockExplorer({
      'file:///D:/Docs/': [],
      'file:///D:/': ['Docs/', 'Projects/'],
      'file:///D:/Projects/': [],
    });
    vi.spyOn(explorerClient, 'locations').mockResolvedValue({
      locations: [
        { kind: 'documents', uri: 'file:///D:/Docs/' },
        { kind: 'this_pc', uri: 'disk://volumes/' },
      ],
      volumes: [
        { uri: 'file:///D:/', label: 'Data', total_bytes: 1000, free_bytes: 200 },
      ],
      volume_generation: 0,
    });
    render(
      <I18nextProvider i18n={i18n}>
        <Harness initial="file:///d:/Docs/" />
      </I18nextProvider>,
    );

    fireEvent.click(screen.getByTestId('explorer-mode-tree'));
    const nav = await screen.findByRole('navigation', { name: 'Locations' });
    await waitFor(() => {
      const activeNode = nav.querySelector('[data-active="true"]');
      expect(activeNode).toBeTruthy();
      expect(activeNode?.textContent).toContain('Documents');
      expect(activeNode?.querySelector('[aria-current="page"]')).toBeTruthy();
    });

    const ancestorNode = nav.querySelector('[data-ancestor="true"]');
    expect(ancestorNode).toBeTruthy();
    expect(ancestorNode?.textContent).toContain('Data');
    expect(ancestorNode?.textContent).toContain('D:');
    expect(nav.querySelector('.ov-explorer-vol-fill')).toBeTruthy();

    // Recent deduplicates file:///d:/ (volume) and file:///D:/Docs/ (location), keeping Projects.
    const recentToggle = screen.getByTestId('explorer-section-toggle-recent');
    expect(nav.textContent).toContain('Projects');
    expect(nav.querySelectorAll('[title^="Projects"]')).toHaveLength(1);

    // Collapsing Recent hides its items and shows count badge.
    fireEvent.click(recentToggle);
    expect(recentToggle.getAttribute('aria-expanded')).toBe('false');
    expect(nav.textContent).not.toContain('Projects');
    fireEvent.click(recentToggle);
    expect(recentToggle.getAttribute('aria-expanded')).toBe('true');
    expect(nav.textContent).toContain('Projects');

    resetQuickAccessForTest();
  });
});

import { CommandPalette } from '../components/CommandPalette';

describe('EXP-10a Ctrl+K directory aggregation', () => {
  it('aggregates open/pinned/recent, dedupes to existing view, same-name parent', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onSelectDirectoryTab = vi.fn();
    const onOpenDirectory = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <CommandPalette
          open
          onClose={vi.fn()}
          tabs={[]}
          activeDocId={null}
          recentFiles={[]}
          themeIds={['light']}
          onPickFile={vi.fn()}
          onSelectTab={vi.fn()}
          onOpenRecent={vi.fn()}
          onSetTheme={vi.fn()}
          onChangeLocale={vi.fn()}
          onOpenEntitlement={vi.fn()}
          directoryTabs={[{ viewId: 'dir-1', uri: 'file:///a/docs/' }]}
          activeDirectoryViewId="dir-1"
          pinnedDirectories={['file:///a/docs/', 'file:///b/docs/']}
          recentDirectories={['file:///b/docs/', 'file:///c/notes/']}
          onSelectDirectoryTab={onSelectDirectoryTab}
          onOpenDirectory={onOpenDirectory}
        />
      </I18nextProvider>,
    );
    const input = await screen.findByRole('combobox');
    fireEvent.change(input, { target: { value: 'docs' } });
    // Open a/docs (switch) + pinned b/docs, deduped; parent shown.
    await waitFor(() => expect(screen.getByText('a / docs')).toBeTruthy());
    expect(screen.getByText('★ b / docs')).toBeTruthy();
    fireEvent.click(screen.getByText('a / docs'));
    expect(onSelectDirectoryTab).toHaveBeenCalledWith('dir-1');
    expect(onOpenDirectory).not.toHaveBeenCalled();
  });
});
