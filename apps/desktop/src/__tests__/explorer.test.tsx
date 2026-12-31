import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExplorerView } from '../components/explorer/ExplorerView';
import * as sidebar from '../components/explorer/ExplorerSidebar';
import * as preview from '../components/explorer/ExplorerPreviewPane';
import * as toolbar from '../components/explorer/ExplorerToolbar';
import * as formatters from '../components/explorer/formatters';
import { clearLoadedFiles, getLoadedFiles } from '../components/explorer/loadedFiles';
import { ExplorerWindowCache } from '../components/explorer/windowCache';
import { clearExplorerSessions } from '../components/explorer/sessionCache';

beforeEach(() => {
  clearExplorerSessions(null, () => {});
});
import {
  breadcrumbSegments,
  isDirectoryUri,
  parentDirectoryUri,
  partitionDirectoryUris,
} from '../components/explorer/directoryUri';
import {
  shouldSubmitWorkspaceSnapshot,
  workspaceSnapshot,
} from '../components/explorer/workspaceSnapshot';
import { OpenTabsBar } from '../components/OpenTabsBar';
import { initI18nWithManifest } from '../i18n';
import { explorerClient } from '../services/explorerClient';
import { docClient } from '../services/docClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/core';
import {
  collectViewCommands,
  registerViewCommandProvider,
} from '../utils/commandRegistry';
import {
  getActiveKeyMode,
  registerModeKeyHandler,
  registerShellKeyHandlers,
  setActiveKeyMode,
} from '../utils/shortcut';

function makeDoc(docId: number, uri: string): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `file-${docId}`,
    uri,
    viewer_kind: 'text',
    capabilities: {
      read: true, search: true, outline: false, text_extract: true, edit: false, export: false,
    },
    metadata: { title: uri.split('/').pop() ?? 'doc.txt', mime_or_ext: 'txt', size_bytes: 100 },
    fast_fingerprint: 'a'.repeat(64),
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 1,
  };
}

const attrs = {
  hidden: false, system: false, reparse: false,
  cloud_placeholder: false, offline: false, unknown: false,
};

describe('EXP-02 directory routing and URI helpers', () => {
  it('classifies directory URIs for the three entries (CLI, drag-drop, picker)', () => {
    expect(isDirectoryUri('file:///D:/docs/')).toBe(true);
    expect(isDirectoryUri('disk://volumes/')).toBe(true);
    expect(isDirectoryUri('file:///D:/docs/a.txt')).toBe(false);
    expect(isDirectoryUri('memory://clipboard/')).toBe(false);
    const { directories, documents } = partitionDirectoryUris([
      'file:///D:/docs/',
      'file:///D:/docs/a.txt',
      'file:///home/u/pics/',
    ]);
    expect(directories).toEqual(['file:///D:/docs/', 'file:///home/u/pics/']);
    expect(documents).toEqual(['file:///D:/docs/a.txt']);
  });

  it('computes logical parents and breadcrumbs', () => {
    expect(parentDirectoryUri('file:///D:/docs/sub/')).toBe('file:///D:/docs/');
    expect(parentDirectoryUri('file:///D:/docs/')).toBe('file:///D:/');
    expect(parentDirectoryUri('file:///D:/')).toBeNull();
    expect(parentDirectoryUri('file://server/share/dir/')).toBe('file://server/share/');
    expect(parentDirectoryUri('file://server/share/')).toBeNull();
    expect(parentDirectoryUri('disk://volumes/')).toBeNull();
    expect(breadcrumbSegments('file:///D:/docs/sub/').map((s) => s.label)).toEqual([
      'D:', 'docs', 'sub',
    ]);
  });
});

describe('EXP-02 §4.1 snapshot semantics', () => {
  it('only submits an empty snapshot after holding a restorable tab', () => {
    const empty = { open_uris: [], active_uri: null };
    expect(shouldSubmitWorkspaceSnapshot(empty, false)).toBe(false);
    expect(shouldSubmitWorkspaceSnapshot(empty, true)).toBe(true);
    expect(shouldSubmitWorkspaceSnapshot({ ...empty, open_uris: ['file:///a.txt'] }, false)).toBe(true);
  });

  it('a folder-only window submits its location without an engine document or lock', () => {
    const uri = 'file:///D:/docs/';
    const snapshot = workspaceSnapshot({ ...useAppStore.getInitialState(),
      directoryTabs: [{ viewId: 'd', uri, pinned: true, lockedRootUri: 'file:///D:/' }],
      activeDirectoryViewId: 'd',
    });
    expect(snapshot).toEqual({ open_uris: [], active_uri: uri, directory_tabs: [{ uri, index: 0, pinned: true }] });
    expect(shouldSubmitWorkspaceSnapshot(snapshot, false)).toBe(true);
  });
});

describe('EXP-02 store coexistence', () => {
  beforeEach(() => {
    useAppStore.setState({
      tabs: [], directoryTabs: [], activeDirectoryViewId: null, viewOrder: [],
      activeDocId: null, viewBindings: {}, activeViewId: null,
      secondaryDocId: null, pinnedDocIds: [], pinnedUris: [], closedTabs: [], closedTabUris: [],
      hibernatedDocIds: [],
    });
  });

  it('directory and document tabs coexist without fabricated doc_id', () => {
    const store = useAppStore.getState();
    store.openTab(makeDoc(1, 'file:///D:/docs/a.txt'));
    const viewId = store.openDirectoryTab('file:///D:/docs/');
    let state = useAppStore.getState();
    expect(viewId.startsWith('dir-')).toBe(true);
    expect(state.activeDirectoryViewId).toBe(viewId);
    expect(state.activeDocId).toBe(1); // last formal focus retained
    expect(state.tabs).toHaveLength(1);
    expect(state.viewOrder).toEqual([
      { kind: 'document', docId: 1 },
      { kind: 'directory', viewId },
    ]);
    // Directory never enters closed stack / hibernation / pins.
    expect(state.closedTabs).toHaveLength(0);
    expect(state.hibernatedDocIds).toHaveLength(0);

    // Reopening the same directory focuses the existing tab.
    expect(store.openDirectoryTab('file:///D:/docs/')).toBe(viewId);
    expect(useAppStore.getState().directoryTabs).toHaveLength(1);

    // Selecting the document leaves the directory view.
    store.selectTab(1);
    expect(useAppStore.getState().activeDirectoryViewId).toBeNull();

    // Navigate + close falls back to the document.
    store.selectDirectoryTab(viewId);
    store.navigateDirectoryTab(viewId, 'file:///D:/pics/');
    expect(useAppStore.getState().directoryTabs[0].uri).toBe('file:///D:/pics/');
    store.closeDirectoryTab(viewId);
    state = useAppStore.getState();
    expect(state.directoryTabs).toHaveLength(0);
    expect(state.activeDirectoryViewId).toBeNull();
    expect(state.activeDocId).toBe(1);
    expect(state.viewOrder).toEqual([{ kind: 'document', docId: 1 }]);
  });
});

describe('EXP-02 mode:explorer registry dimension', () => {
  it('view commands register under viewId+mode', () => {
    const off = registerViewCommandProvider('dir-x', 'mode:explorer', () => [
      { id: 'explorer.up', label: 'Up', run: () => {} },
    ]);
    expect(collectViewCommands('dir-x').map((c) => c.id)).toEqual(['explorer.up']);
    expect(collectViewCommands('dir-other')).toEqual([]);
    off();
    expect(collectViewCommands('dir-x')).toEqual([]);
  });

  it('mode handler consumes only while its mode+view is active', () => {
    const seen: string[] = [];
    const offShell = registerShellKeyHandlers({ reserved: () => false });
    const offMode = registerModeKeyHandler('mode:explorer', 'dir-x', (e) => {
      seen.push(e.key);
      return e.key === 'ArrowDown';
    });
    const press = () =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    press();
    expect(seen).toEqual([]);
    setActiveKeyMode('mode:explorer', 'dir-other');
    press();
    expect(seen).toEqual([]);
    setActiveKeyMode('mode:explorer', 'dir-x');
    press();
    expect(seen).toEqual(['ArrowDown']);
    expect(getActiveKeyMode()).toEqual({ mode: 'mode:explorer', viewId: 'dir-x' });
    setActiveKeyMode(null);
    offMode();
    offShell();
  });
});

describe('EXP-02 ExplorerView and tab strip', () => {
  it('renders snapshot items, truncated state, and opens on double click', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const longName = `${'very-long-name-'.repeat(12)}file.txt`;
    vi.spyOn(explorerClient, 'snapshotOpen').mockResolvedValue({
      requestId: 1,
      meta: {
        snapshot_id: 7, uri: 'file:///D:/docs/', status: 'truncated',
        total_known: 2, examined: 2, skipped: 0, can_continue: true, bytes_estimate: 0,
        view_total: 2, sort_state: 'stable', sort_key: 'name', sort_desc: false,
      },
    });
    vi.spyOn(explorerClient, 'snapshotWindow').mockResolvedValue({
      snapshot_id: 7, offset: 0, total_known: 2, view_total: 2, status: 'truncated', sort_state: 'stable',
      items: [
        {
          name: 'sub', uri: 'file:///D:/docs/sub/', kind: 'directory', is_link: false,
          size_bytes: null, modified_at: null, attrs,
        },
        {
          name: longName, uri: 'file:///D:/docs/long.txt', kind: 'file', is_link: false,
          size_bytes: 12, modified_at: 1700000000, attrs: { ...attrs, hidden: true },
        },
      ],
    });
    vi.spyOn(explorerClient, 'locations').mockResolvedValue({
      locations: [{ kind: 'documents', uri: 'file:///D:/docs/' }],
      volumes: [{ uri: 'file:///D:/', label: 'Data', total_bytes: null, free_bytes: null }], volume_generation: 0,
    });
    const onNavigate = vi.fn();
    const onOpenDocument = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-test"
          uri="file:///D:/docs/"
          locale="en"
          onNavigate={onNavigate}
          onOpenDocument={onOpenDocument}
        />
      </I18nextProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(2));
    expect(screen.getByText(/Showing the first/)).toBeTruthy();
    expect(screen.getAllByText('Documents').length).toBeGreaterThan(0);
    const rows = screen.getAllByTestId('explorer-item');
    fireEvent.doubleClick(rows[0]);
    expect(onNavigate).toHaveBeenCalledWith('dir-test', 'file:///D:/docs/sub/');
    fireEvent.doubleClick(rows[1]);
    expect(onOpenDocument).toHaveBeenCalledWith(
      'file:///D:/docs/long.txt',
      { viewId: 'dir-test', uri: 'file:///D:/docs/' },
      undefined,
    );
    vi.restoreAllMocks();
  });

  it('directory tabs render in the shared strip', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onSelectDirectoryTab = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <OpenTabsBar
          tabs={[makeDoc(1, 'file:///D:/docs/a.txt')]}
          activeDocId={null}
          directoryTabs={[{ viewId: 'dir-1', uri: 'file:///D:/docs/' }]}
          activeDirectoryViewId="dir-1"
          onSelectDirectoryTab={onSelectDirectoryTab}
          onCloseDirectoryTab={vi.fn()}
          tabMenuOpen={false}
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
    const dirTab = screen.getByTestId('directory-tab-dir-1');
    expect(dirTab.getAttribute('data-active')).toBe('true');
    expect(dirTab.textContent).toContain('docs');
  });
});

describe('EXP-03 selection model', () => {
  it('set + anchor + budget, overflow explicit and never truncated', async () => {
    const sel = await import('../components/explorer/selection');
    let model = sel.selectSingle(sel.emptySelection, 'a.txt').selection;
    expect([...model.keys]).toEqual(['a.txt']);
    expect(model.anchorKey).toBe('a.txt');
    model = sel.toggleKey(model, 'b.txt').selection;
    expect(model.keys.size).toBe(2);
    model = sel.toggleKey(model, 'a.txt').selection;
    expect([...model.keys]).toEqual(['b.txt']);
    // Range keeps the anchor.
    const ranged = sel.selectRange(model, ['b.txt', 'c.txt', 'd.txt'], 'd.txt');
    expect(ranged.ok).toBe(true);
    expect(ranged.selection.anchorKey).toBe('a.txt');
    // Over-budget select-all fails explicitly, previous selection intact.
    const many = Array.from({ length: sel.SELECTION_MAX_ITEMS + 1 }, (_, i) => `f${i}.txt`);
    const over = sel.selectAll(ranged.selection, many, null);
    expect(over.ok).toBe(false);
    expect(over.selection).toBe(ranged.selection);
    // Reconcile drops vanished keys, keeps identity of the rest.
    const reconciled = sel.reconcileSelection(ranged.selection, (k) => k !== 'c.txt');
    expect([...reconciled.keys].sort()).toEqual(['b.txt', 'd.txt']);
  });
});

describe('EXP-03 virtual list window pull', () => {
  it('keeps at most 2,000 rows across the entire 100k scan, including delayed offscreen replies', () => {
    const cache = new ExplorerWindowCache();
    const chunk = (n: number) => Array.from({ length: 200 }, (_, i) => ({
      name: `entry-${n * 200 + i}`, kind: 'file' as const, uri: null, is_link: false,
      modified_at: null, size_bytes: i, attrs,
    }));
    for (let n = 0; n < 500; n++) {
      cache.protect(Math.max(0, n * 200 - 10), n * 200 + 35);
      cache.store(n, chunk(n), 0);
      expect([...cache.items()].length).toBeLessThanOrEqual(2000);
      expect(cache.itemAt(0)?.name).toBe('entry-0');
    }
    const notify = vi.fn();
    const unsubscribe = cache.subscribe(notify);
    for (let n = 10; n <= 30; n++) cache.store(n, chunk(n), 0);
    expect(notify).not.toHaveBeenCalled();
    expect(cache.itemAt(99799)?.name).toBe('entry-99799');
    expect(cache.itemAt(99999)?.name).toBe('entry-99999');
    expect(cache.itemAt(0)?.name).toBe('entry-0');
    expect([...cache.items()]).toHaveLength(2000);
    cache.clear();
    expect(cache.itemAt(0)).toBeNull();
    expect([...cache.items()]).toHaveLength(0);
    unsubscribe();
  });

  it('evicts old windows without losing multi-selection, then reloads on return and rejects obsolete results', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    clearLoadedFiles();
    const uri = 'file:///D:/long/';
    const total = 100_000;
    const meta = {
      snapshot_id: 19, uri, status: 'complete' as const, total_known: total, examined: total,
      skipped: 0, can_continue: false, bytes_estimate: 10_000_000, view_total: total,
      sort_state: 'stable' as const, sort_key: 'name' as const, sort_desc: false,
    };
    const parentMeta = { ...meta, snapshot_id: 20, uri: 'file:///D:/', total_known: 0, view_total: 0, examined: 0 };
    vi.spyOn(explorerClient, 'snapshotOpen').mockImplementation(async args => ({
      requestId: args.requestId ?? 1, meta: args.uri === parentMeta.uri ? parentMeta : meta,
    }));
    vi.spyOn(explorerClient, 'locations').mockResolvedValue({ locations: [], volumes: [], volume_generation: 0 });
    vi.spyOn(docClient, 'historyGet').mockResolvedValue({
      record_recent_files: true, restore_session: true, recent_epoch: 1, restore_epoch: 1, workspace_seq: 0,
    });
    vi.spyOn(explorerClient, 'snapshotLocate').mockResolvedValue({ index: null, view_total: 1, sort_state: 'stable' });
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const windows = vi.spyOn(explorerClient, 'snapshotWindow').mockImplementation(async (id, offset, limit, options) => {
      if (id === parentMeta.snapshot_id) return { ...parentMeta, offset, items: [] };
      if (offset === 6000 && !options?.filterQuery) await delayed;
      const filtered = Boolean(options?.filterQuery);
      return { ...meta, offset, view_total: filtered ? 1 : total,
        items: Array.from({ length: filtered ? 1 : limit }, (_, i) => ({
          name: filtered ? 'only.txt' : `item-${offset + i}.txt`, uri: null, kind: 'file' as const,
          is_link: false, size_bytes: 8, modified_at: null, attrs,
        })),
      };
    });
    const { unmount } = render(<I18nextProvider i18n={i18n}>
      <ExplorerView viewId="dir-evict" uri={uri} locale="en" onNavigate={vi.fn()} onOpenDocument={vi.fn()} />
    </I18nextProvider>);
    const list = await screen.findByTestId('explorer-list');
    fireEvent.click(screen.getByTestId('explorer-toggle-preview'));
    const jump = async (index: number) => {
      await act(async () => { fireEvent.scroll(list, { target: { scrollTop: index * 32 } }); });
    };
    fireEvent.click(screen.getByText('item-1.txt'));
    // Drive the 50 ms adjacent-window timer independently of host load.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await jump(140);
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(windows.mock.calls.some(([id, offset]) => id === meta.snapshot_id && offset === 200)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(windows.mock.calls.some(([, offset]) => offset >= 400)).toBe(false);
    await jump(220);
    fireEvent.click(screen.getByText('item-220.txt'), { ctrlKey: true });
    for (let chunk = 2; chunk <= 12; chunk++) await jump(chunk * 200 + 20);
    expect(screen.getByText('item-2420.txt')).toBeTruthy();
    expect(screen.getByText(/2 selected/)).toHaveTextContent(/known size 16/);
    expect(getLoadedFiles()).toHaveLength(2_000);
    expect(getLoadedFiles().some(entry => entry.name === 'item-2420.txt')).toBe(true);
    const reads = (start: number) => windows.mock.calls.filter(([id, offset]) => id === meta.snapshot_id && offset === start).length;
    await jump(220);
    expect(reads(200)).toBe(1); // Focus survives eviction.
    await jump(0);
    expect(reads(0)).toBe(2);
    expect(screen.getByText('item-1.txt').closest('[role=option]')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/2 selected/)).toHaveTextContent(/known size 16/);
    await jump(6020);
    expect(reads(6000)).toBe(1);
    const pending = screen.getAllByTestId('explorer-row-placeholder');
    expect(pending[0]).toHaveAttribute('aria-hidden', 'true');
    expect(pending[0]).toHaveStyle({ height: '32px' });
    expect(list.querySelector('[role=option]')).toBeNull();
    fireEvent.change(screen.getByTestId('explorer-filter-input'), { target: { value: 'only' } });
    await screen.findByText('only.txt');
    await act(async () => { release(); await delayed; });
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(1);
    expect(getLoadedFiles().map(entry => entry.name)).toEqual(['only.txt']);
    unmount();
    clearLoadedFiles();
    vi.restoreAllMocks();
  });

  it('100k items render bounded rows and scroll pulls the right window', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const siblings = [vi.spyOn(sidebar, 'ExplorerSidebar'), vi.spyOn(preview, 'ExplorerPreviewPane'),
      vi.spyOn(toolbar, 'ExplorerToolbar')];
    const formatted = vi.spyOn(formatters, 'formatModified');
    const opened = vi.spyOn(docClient, 'docOpen').mockResolvedValue({ ...makeDoc(7, 'file:///D:/big/file000000.txt'), viewer_kind: 'unknown-kind' });
    vi.spyOn(explorerClient, 'snapshotResolve').mockResolvedValue({ found: true, item: {
      name: 'file000000.txt', uri: 'file:///D:/big/file000000.txt', kind: 'file', is_link: false,
      size_bytes: 0, modified_at: null, attrs,
    } });
    const total = 100_000;
    vi.spyOn(explorerClient, 'snapshotOpen').mockImplementation(async args => ({
      requestId: args.requestId ?? 1,
      meta: {
        snapshot_id: args.foldersOnly ? 10 : 9, uri: args.uri, status: 'complete' as const,
        total_known: args.foldersOnly ? 0 : total, examined: total, skipped: 0, can_continue: false,
        bytes_estimate: 11_400_000, view_total: args.foldersOnly ? 0 : total, sort_state: 'stable' as const,
        sort_key: 'name' as const, sort_desc: false,
      },
    }));
    const windowSpy = vi
      .spyOn(explorerClient, 'snapshotWindow')
      .mockImplementation(async (id, offset, limit) => id === 10 ? {
        snapshot_id: id, offset, total_known: 0, view_total: 0, items: [],
        status: 'complete' as const, sort_state: 'stable' as const,
      } : ({
        snapshot_id: 9, offset, total_known: total, view_total: total,
        status: 'complete' as const, sort_state: 'stable' as const,
        items: Array.from({ length: Math.min(limit, total - offset) }, (_, i) => ({
          name: `file${String(offset + i).padStart(6, '0')}.txt`,
          uri: null, kind: 'file' as const, is_link: false,
          size_bytes: offset + i, modified_at: null, attrs,
        })),
      }));
    vi.spyOn(explorerClient, 'locations').mockResolvedValue({ locations: [], volumes: [], volume_generation: 0 });
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-big"
          uri="file:///D:/big/"
          locale="en"
          onNavigate={vi.fn()}
          onOpenDocument={vi.fn()}
        />
      </I18nextProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId('explorer-item').length).toBeGreaterThan(0));
    // Only a viewport of rows exists in the DOM, never 100k.
    expect(screen.getAllByTestId('explorer-item').length).toBeLessThan(100);
    expect(windowSpy.mock.calls.every(([id, , limit]) => id === 9 ? limit <= 200 : id === 10 && limit <= 2000)).toBe(true);
    // Scroll deep: the engine window at that offset is pulled.
    const list = screen.getByTestId('explorer-list');
    Object.defineProperty(list, 'clientHeight', { value: 560, configurable: true });
    fireEvent.click(screen.getAllByTestId('explorer-item')[0]);
    await waitFor(() => expect(screen.getByTestId('explorer-preview')).toHaveAttribute('data-preview-ms'));
    for (const spy of siblings) {
      expect(spy).toHaveBeenCalled();
      spy.mockClear();
    }
    formatted.mockClear();
    fireEvent.scroll(list, { target: { scrollTop: 5 } });
    expect(formatted).not.toHaveBeenCalled();
    fireEvent.scroll(list, { target: { scrollTop: 32 } });
    expect(formatted).toHaveBeenCalledTimes(1);
    fireEvent.scroll(list, { target: { scrollTop: 50_000 * 32 } });
    await waitFor(() =>
      expect(windowSpy.mock.calls.some(([, offset]) => offset >= 49_800)).toBe(true),
    );
    await waitFor(() => expect(screen.getByText('file050000.txt')).toBeTruthy());
    expect(screen.getAllByTestId('explorer-item').length).toBeLessThan(100);
    for (const spy of siblings) expect(spy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('explorer-view-grid'));
    const grid = await screen.findByTestId('explorer-grid');
    for (const spy of siblings) spy.mockClear();
    fireEvent.scroll(grid, { target: { scrollTop: 600 * 148 } });
    expect(screen.getAllByTestId('explorer-card-placeholder')[0]).toHaveAttribute('aria-hidden', 'true');
    await waitFor(() => expect(Number(screen.getAllByTestId('explorer-grid-item')[0].ariaPosInSet)).toBeGreaterThan(200));
    for (const spy of siblings) expect(spy).not.toHaveBeenCalled();
    expect(opened).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });
});

describe('EXP-05a previous location round trip', () => {
  beforeEach(() => {
    useAppStore.setState({
      tabs: [], directoryTabs: [], activeDirectoryViewId: null, viewOrder: [],
      activeDocId: null, viewBindings: {}, activeViewId: null,
      secondaryDocId: null, pinnedDocIds: [], pinnedUris: [], closedTabs: [], closedTabUris: [],
      hibernatedDocIds: [],
      previousLocation: { current: null, previous: null },
    });
  });

  it('directory <-> document one-step swap by stable view identity', () => {
    const store = useAppStore.getState();
    const dirId = store.openDirectoryTab('file:///D:/docs/');
    store.openTab(makeDoc(1, 'file:///D:/docs/a.txt'));
    let state = useAppStore.getState();
    expect(state.activeDirectoryViewId).toBeNull();
    expect(state.previousLocation.previous).toEqual({ kind: 'directory', viewId: dirId });
    // One step back to the directory, one step forward to the document.
    expect(store.goPreviousLocation()).toBe(true);
    state = useAppStore.getState();
    expect(state.activeDirectoryViewId).toBe(dirId);
    expect(store.goPreviousLocation()).toBe(true);
    state = useAppStore.getState();
    expect(state.activeDirectoryViewId).toBeNull();
    expect(state.activeDocId).toBe(1);
  });

  it('background open and preview do not change the order', () => {
    const store = useAppStore.getState();
    const dirId = store.openDirectoryTab('file:///D:/docs/');
    store.openTab(makeDoc(1, 'file:///D:/docs/a.txt'));
    const before = useAppStore.getState().previousLocation;
    // Background (middle-click style) open.
    store.openTab(makeDoc(2, 'file:///D:/docs/b.txt'), { activate: false });
    expect(useAppStore.getState().previousLocation).toEqual(before);
    // Preview tab activation (OPEN-03 style) is not a location.
    store.openTab({ ...makeDoc(3, 'file:///D:/docs/c.txt'), preview: true });
    store.selectTab(3);
    expect(useAppStore.getState().previousLocation).toEqual(before);
    expect(before.previous).toEqual({ kind: 'directory', viewId: dirId });
  });

  it('closed target is skipped and never revived', () => {
    const store = useAppStore.getState();
    const dirId = store.openDirectoryTab('file:///D:/docs/');
    store.openTab(makeDoc(1, 'file:///D:/docs/a.txt'));
    // Close the directory in the background: previous target dies.
    store.closeDirectoryTab(dirId);
    expect(useAppStore.getState().previousLocation.previous).toBeNull();
    expect(store.goPreviousLocation()).toBe(false);
    expect(useAppStore.getState().directoryTabs).toHaveLength(0);
    expect(useAppStore.getState().activeDocId).toBe(1);
    // Closing the current document falls back without reviving the dir.
    store.openTab(makeDoc(2, 'file:///D:/docs/b.txt'));
    store.closeTab(2);
    const state = useAppStore.getState();
    expect(state.activeDocId).toBe(1);
    expect(state.directoryTabs).toHaveLength(0);
  });
});

describe('EXP-07a single-directory filter', () => {
  const names = ['budget-notes.pdf', 'budget-summary.xlsx', 'invoice.pdf', 'readme.txt'];
  async function renderFilter(status: 'complete' | 'truncated' = 'complete', canContinue = status === 'truncated') {
    clearExplorerSessions(null, () => {});
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(explorerClient, 'snapshotOpen').mockResolvedValue({
      requestId: 1,
      meta: {
        snapshot_id: 11, uri: 'file:///D:/docs/', status,
        total_known: names.length, examined: names.length, skipped: 0,
        can_continue: canContinue, bytes_estimate: 0,
        view_total: names.length, sort_state: 'stable', sort_key: 'name', sort_desc: false,
      },
    });
    vi.spyOn(explorerClient, 'snapshotWindow').mockImplementation(
      async (_id, offset, limit, options) => {
        const query = (options?.filterQuery ?? '').toLowerCase();
        const tokens = query.split(/\s+/).filter(Boolean);
        const filtered = names.filter((name) =>
          tokens.every((token) => name.toLowerCase().includes(token)),
        );
        return {
          snapshot_id: 11, offset, total_known: names.length,
          view_total: filtered.length, status, sort_state: 'stable' as const,
          items: filtered.slice(offset, offset + limit).map((name) => ({
            name, uri: null, kind: 'file' as const, is_link: false,
            size_bytes: 1, modified_at: null, attrs,
          })),
        };
      },
    );
    vi.spyOn(explorerClient, 'snapshotLocate').mockImplementation(
      async (_id, name, options) => {
        const query = (options?.filterQuery ?? '').toLowerCase();
        const tokens = query.split(/\s+/).filter(Boolean);
        const filtered = names.filter((n) =>
          tokens.every((token) => n.toLowerCase().includes(token)),
        );
        const index = filtered.indexOf(name);
        return {
          index: index >= 0 ? index : null,
          view_total: filtered.length,
          sort_state: 'stable' as const,
        };
      },
    );
    vi.spyOn(explorerClient, 'locations').mockResolvedValue({ locations: [], volumes: [], volume_generation: 0 });
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-filter"
          uri="file:///D:/docs/"
          locale="en"
          onNavigate={vi.fn()}
          onOpenDocument={vi.fn()}
        />
      </I18nextProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(4));
  }
  const press = (key: string, init: KeyboardEventInit = {}) =>
    screen.getByTestId('explorer-list').dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }));

  const typeFilter = (value: string) =>
    fireEvent.change(screen.getByTestId('explorer-filter-input'), { target: { value } });

  it('the filter field narrows within budget, space intersects, clear relocates selection', async () => {
    await renderFilter();
    const input = screen.getByTestId('explorer-filter-input');
    const list = screen.getByTestId('explorer-list');
    // Measure to the first committed filtered DOM, not the later end of act()
    // (which can include unrelated timers and Testing Library traversal).
    let committed = Infinity;
    const observer = new MutationObserver(() => {
      if (list.querySelectorAll('[role=option]').length === 2) committed = Math.min(committed, performance.now());
    });
    observer.observe(list, { childList: true, subtree: true });
    const started = performance.now();
    try {
      await act(async () => { fireEvent.change(input, { target: { value: 'b' } }); });
    } finally {
      observer.disconnect();
    }
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(2);
    // EXP-07a end-to-end (input -> filtered rows visible), Linux jsdom.
    expect(committed - started).toBeLessThan(50);
    typeFilter('b pdf');
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(1));
    expect(screen.getAllByText('budget-notes.pdf').length).toBeGreaterThan(0);
    // Esc clears and the selected item is located again in the full list.
    press('Escape');
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(4));
    const focused = screen
      .getAllByTestId('explorer-item')
      .find((row) => row.getAttribute('data-focused') === 'true');
    expect(focused?.textContent).toContain('budget-notes.pdf');
    vi.restoreAllMocks();
  });

  it('IME composition does not trigger type-ahead', async () => {
    await renderFilter();
    press('b', { isComposing: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(4);
    vi.restoreAllMocks();
  });

  it('offers to load more only while that can list more', async () => {
    await renderFilter('truncated');
    expect(await screen.findByRole('button', { name: 'Load more' })).toBeInTheDocument();
    cleanup();
    await renderFilter('truncated', false);
    expect(await screen.findByText(/Paste path and go/)).toHaveTextContent('showing 4');
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    vi.restoreAllMocks();
  });

  it('scanning shows found-so-far instead of claiming no results', async () => {
    await renderFilter('truncated');
    typeFilter('zz');
    await waitFor(() => expect(screen.getAllByText(/Found 0/).length).toBeGreaterThan(0));
    expect(screen.queryByText('No matching items')).toBeNull();
    vi.restoreAllMocks();
  });
});

describe('EXP-06a cache authorization tiers', () => {
  it('decideRestore tiers: local restore, generation skeleton, signals drop', async () => {
    const cache = await import('../components/explorer/sessionCache');
    const base = {
      viewId: 'dir-1', uri: 'file:///D:/docs/', snapshotId: 1,
      meta: {} as never, sortKey: 'name' as const, sortDesc: false,
      filterQuery: '', filterKind: 'all' as const, density: 'detailed' as const,
      focusKey: null, focusIndex: 0,
      selection: { keys: new Set<string>(), anchorKey: null, keyBytes: 0 },
      scrollTop: 0, focusZone: 'list' as const, savedAt: 0,
    };
    const auth = { generation: '1:0', recentEpoch: 1, volumeGeneration: 0, privacy: false };
    const local = { ...base, tier: 'local' as const, authorization: auth };
    expect(cache.decideRestore(local, auth)).toBe('restore_recheck_async');
    expect(
      cache.decideRestore(local, { ...auth, generation: '1:1', volumeGeneration: 1 }),
    ).toBe('skeleton_recheck');
    expect(
      cache.decideRestore(local, { ...auth, generation: '2:0', recentEpoch: 2 }),
    ).toBe('drop');
    expect(cache.decideRestore(local, { ...auth, privacy: true })).toBe('drop');
    expect(
      cache.decideRestore({ ...base, tier: 'other' as const, authorization: auth }, auth),
    ).toBe('skeleton_recheck');
    expect(cache.sourceTier('file:///D:/docs/')).toBe('local');
    expect(cache.sourceTier('file://server/share/')).toBe('other');
  });

  it('switch away and back restores filter/selection without rescan, P95 budget', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const names = ['budget-notes.pdf', 'invoice.pdf', 'readme.txt'];
    const openSpy = vi.spyOn(explorerClient, 'snapshotOpen').mockResolvedValue({
      requestId: 1,
      meta: {
        snapshot_id: 21, uri: 'file:///D:/docs/', status: 'complete',
        total_known: 3, examined: 3, skipped: 0, can_continue: false,
        bytes_estimate: 0, view_total: 3, sort_state: 'stable',
        sort_key: 'name', sort_desc: false,
      },
    });
    vi.spyOn(explorerClient, 'snapshotWindow').mockImplementation(
      async (_id, offset, limit, options) => {
        const query = (options?.filterQuery ?? '').toLowerCase();
        const filtered = names.filter((n) => n.includes(query));
        return {
          snapshot_id: 21, offset, total_known: 3, view_total: filtered.length,
          status: 'complete' as const, sort_state: 'stable' as const,
          items: filtered.slice(offset, offset + limit).map((name) => ({
            name, uri: null, kind: 'file' as const, is_link: false,
            size_bytes: 1, modified_at: null, attrs,
          })),
        };
      },
    );
    vi.spyOn(explorerClient, 'snapshotLocate').mockImplementation(async (_id, name, options) => {
      const query = (options?.filterQuery ?? '').toLowerCase();
      const filtered = names.filter((n) => n.includes(query));
      const index = filtered.indexOf(name);
      return { index: index >= 0 ? index : null, view_total: filtered.length, sort_state: 'stable' as const };
    });
    vi.spyOn(explorerClient, 'locations').mockResolvedValue({
      locations: [], volumes: [], volume_generation: 0,
    });
    vi.spyOn(explorerClient, 'snapshotRevalidate').mockResolvedValue({
      valid: true, volume_generation: 0, changed: false,
    });
    vi.spyOn(docClient, 'historyGet').mockResolvedValue({
      record_recent_files: true, restore_session: true,
      recent_epoch: 1, restore_epoch: 1, workspace_seq: 0,
    });
    const element = (
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-cache"
          uri="file:///D:/docs/"
          locale="en"
          onNavigate={vi.fn()}
          onOpenDocument={vi.fn()}
        />
      </I18nextProvider>
    );
    const first = render(element);
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(3));
    fireEvent.change(screen.getByTestId('explorer-filter-input'), { target: { value: 'pdf' } });
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(2));
    first.unmount();
    // Switch back repeatedly: no rescan, filter restored, restore < 50ms.
    const restoreTimes: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      const again = render(element);
      await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(2));
      const ms = Number(screen.getByTestId('explorer-view').getAttribute('data-restore-ms'));
      restoreTimes.push(ms);
      again.unmount();
    }
    // The sidebar reads the neighbouring folders on its own schedule.
    expect(openSpy.mock.calls.filter(([args]) => !args.foldersOnly)).toHaveLength(1);
    restoreTimes.sort((a, b) => a - b);
    const p95 = restoreTimes[Math.floor(restoreTimes.length * 0.95) - 1];
    expect(p95).toBeLessThan(50);
    vi.restoreAllMocks();
  });
});

describe('EXP-08a reselection preview', () => {
  it('EXP-48 drops queued work immediately and isolates a remount of the same view', async () => {
    const limiter = await import('../components/explorer/previewLimiter');
    const old = {};
    const current = {};
    let release!: () => void;
    const running = limiter.requestPreviewOpen('dir', () => new Promise<void>(resolve => { release = resolve; }), old);
    const open = vi.fn(async () => 'unused');
    const replaced = limiter.requestPreviewOpen('dir', open, old);
    const queued = limiter.requestPreviewOpen('dir', open, current);
    limiter.cancelWaitingPreview('dir', old);
    expect(limiter.previewLimiterStats()).toEqual({ running: 1, waiting: 1 });
    limiter.cancelWaitingPreview('dir', current);
    expect(limiter.previewLimiterStats()).toEqual({ running: 1, waiting: 0 });
    release();
    await running;
    await expect(replaced).resolves.toEqual({ status: 'superseded' });
    await expect(queued).resolves.toEqual({ status: 'superseded' });
    expect(open).not.toHaveBeenCalled();
  });

  it('limiter: per-view 1+1 replaceable, global 2, formal open drops waiting', async () => {
    const limiter = await import('../components/explorer/previewLimiter');
    const gates: (() => void)[] = [];
    const blocked = () =>
      new Promise<string>((resolve) => gates.push(() => resolve('done')));
    const a1 = limiter.requestPreviewOpen('view-a', blocked);
    const a2 = limiter.requestPreviewOpen('view-a', blocked);
    const a3 = limiter.requestPreviewOpen('view-a', blocked);
    // a2 was replaced by a3 while waiting.
    await expect(a2).resolves.toEqual({ status: 'superseded' });
    const b1 = limiter.requestPreviewOpen('view-b', blocked);
    const c1 = limiter.requestPreviewOpen('view-c', blocked);
    expect(limiter.previewLimiterStats()).toEqual({ running: 2, waiting: 2 });
    // Formal open drops waiting previews, running ones finish.
    limiter.noteFormalOpen();
    await expect(a3).resolves.toEqual({ status: 'superseded' });
    await expect(c1).resolves.toEqual({ status: 'superseded' });
    gates.forEach((release) => release());
    await expect(a1).resolves.toEqual({ status: 'opened', value: 'done' });
    await expect(b1).resolves.toEqual({ status: 'opened', value: 'done' });
    expect(limiter.previewLimiterStats()).toEqual({ running: 0, waiting: 0 });
  });

  it('arrow reselection previews debounced, placeholder never opens, Space/Esc zoom', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const items = [
      { name: 'a.txt', kind: 'file' as const, cloud: false },
      { name: 'b.pdf', kind: 'file' as const, cloud: false },
      { name: 'cloud.epub', kind: 'file' as const, cloud: true },
    ];
    vi.spyOn(explorerClient, 'snapshotOpen').mockResolvedValue({
      requestId: 1,
      meta: {
        snapshot_id: 31, uri: 'file:///D:/docs/', status: 'complete',
        total_known: 3, examined: 3, skipped: 0, can_continue: false,
        bytes_estimate: 0, view_total: 3, sort_state: 'stable',
        sort_key: 'name', sort_desc: false,
      },
    });
    vi.spyOn(explorerClient, 'snapshotWindow').mockImplementation(async (_id, offset, limit) => ({
      snapshot_id: 31, offset, total_known: 3, view_total: 3,
      status: 'complete' as const, sort_state: 'stable' as const,
      items: items.slice(offset, offset + limit).map((item) => ({
        name: item.name, uri: `file:///D:/docs/${item.name}`, kind: item.kind,
        is_link: false, size_bytes: 10, modified_at: null,
        attrs: { ...attrs, cloud_placeholder: item.cloud },
      })),
    }));
    vi.spyOn(explorerClient, 'locations').mockResolvedValue({
      locations: [], volumes: [], volume_generation: 0,
    });
    vi.spyOn(docClient, 'historyGet').mockResolvedValue({
      record_recent_files: true, restore_session: true,
      recent_epoch: 1, restore_epoch: 1, workspace_seq: 0,
    });
    let nextDoc = 100;
    const openSpy = vi.spyOn(docClient, 'docOpen').mockImplementation(async (uri) => ({
      ...makeDoc(nextDoc++, uri),
      viewer_kind: uri.endsWith('.pdf') ? 'pdf' : 'text',
    }));
    const closeSpy = vi.spyOn(docClient, 'docClose').mockResolvedValue(undefined);
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-preview"
          uri="file:///D:/docs/"
          locale="en"
          onNavigate={vi.fn()}
          onOpenDocument={vi.fn()}
        />
      </I18nextProvider>,
    );
    const firstRow = (await screen.findAllByTestId('explorer-item'))[0];
    expect(firstRow.dataset.focused).toBe('true');
    expect(firstRow.ariaSelected).toBe('false');
    expect(openSpy).not.toHaveBeenCalled();
    fireEvent.click(firstRow);
    expect(screen.getByTestId('explorer-preview')).toHaveTextContent('a.txt');
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
    expect(openSpy.mock.calls[0][1]).toMatchObject({ preview: true });
    // Rapid arrows: debounce coalesces, only the settled item opens.
    const press = (key: string) =>
      screen.getByTestId('explorer-list').dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    press('ArrowDown');
    press('ArrowDown');
    await waitFor(() =>
      expect(screen.getByText(/Cloud placeholder/)).toBeTruthy(),
    );
    // Placeholder was never opened (no recall), previous preview closed.
    expect(openSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(closeSpy).toHaveBeenCalled());
    // Space zooms, Esc returns to the list.
    press('ArrowUp');
    await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(2));
    press(' ');
    await waitFor(() =>
      expect(screen.getByTestId('explorer-preview').className).toContain('absolute'),
    );
    press('Escape');
    await waitFor(() =>
      expect(screen.getByTestId('explorer-preview').className).not.toContain('absolute'),
    );
    // EPUB iframe forwarded Escape (cross-realm origin) also unzooms.
    press(' ');
    await waitFor(() =>
      expect(screen.getByTestId('explorer-preview').className).toContain('absolute'),
    );
    const { markForwardedEventOrigin } = await import('../utils/shortcut');
    const forwarded = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    markForwardedEventOrigin(
      forwarded,
      { ownerDocument: {} } as unknown as EventTarget,
    );
    window.dispatchEvent(forwarded);
    await waitFor(() =>
      expect(screen.getByTestId('explorer-preview').className).not.toContain('absolute'),
    );
    vi.restoreAllMocks();
  });

  it('formats Unix-second modified_at as the real year (not 1970) and cancels in-flight snapshotOpen', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const attrs = { hidden: false, system: false, reparse: false, cloud_placeholder: false, offline: false, unknown: false };
    let resolveOpen!: (val: { requestId: number; meta: import('../generated/core').ExplorerSnapshotMeta }) => void;
    let firstRequestId: number | undefined;
    const cancelSpy = vi.spyOn(explorerClient, 'cancel').mockResolvedValue();
    vi.spyOn(explorerClient, 'locations').mockResolvedValue({ locations: [], volumes: [], volume_generation: 0 });
    vi.spyOn(explorerClient, 'snapshotOpen').mockImplementation((args) => {
      firstRequestId = args.requestId;
      return new Promise((resolve) => {
        resolveOpen = resolve;
      });
    });
    vi.spyOn(explorerClient, 'snapshotClose').mockResolvedValue();
    vi.spyOn(explorerClient, 'snapshotWindow').mockResolvedValue({
      snapshot_id: 42, offset: 0, total_known: 1, view_total: 1, status: 'complete', sort_state: 'stable',
      items: [{ name: 'real.txt', uri: 'file:///D:/a/real.txt', kind: 'file', is_link: false, size_bytes: 12, modified_at: 1700000000, attrs }],
    });
    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-cancel-test"
          uri="file:///D:/a/"
          locale="en"
          onNavigate={() => {}}
          onOpenDocument={() => {}}
        />
      </I18nextProvider>,
    );
    await waitFor(() => expect(firstRequestId).toBeGreaterThan(0));
    unmount();
    expect(cancelSpy).toHaveBeenCalledWith(firstRequestId);
    resolveOpen({
      requestId: firstRequestId!,
      meta: {
        snapshot_id: 42, uri: 'file:///D:/a/', status: 'complete',
        total_known: 1, examined: 1, skipped: 0, can_continue: false, bytes_estimate: 0,
        view_total: 1, sort_state: 'stable', sort_key: 'name', sort_desc: false,
      },
    });

    vi.spyOn(explorerClient, 'snapshotOpen').mockResolvedValue({
      requestId: 99,
      meta: {
        snapshot_id: 43, uri: 'file:///D:/a/', status: 'complete',
        total_known: 1, examined: 1, skipped: 0, can_continue: false, bytes_estimate: 0,
        view_total: 1, sort_state: 'stable', sort_key: 'name', sort_desc: false,
      },
    });
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-date-test"
          uri="file:///D:/a/"
          locale="en"
          onNavigate={() => {}}
          onOpenDocument={() => {}}
        />
      </I18nextProvider>,
    );
    await screen.findAllByText('real.txt');
    expect(screen.getAllByText(/2023/).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/1970/)).toBeNull();
    vi.restoreAllMocks();
  });

  it('Slice 2: split focus, Alt+P preview toggle, zoomed scrollToIndex, and CommandPalette explorer commands', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const attrs = { hidden: false, system: false, reparse: false, cloud_placeholder: false, offline: false, unknown: false };
    vi.spyOn(explorerClient, 'locations').mockResolvedValue({ locations: [], volumes: [], volume_generation: 0 });
    vi.spyOn(explorerClient, 'snapshotOpen').mockResolvedValue({
      requestId: 1,
      meta: {
        snapshot_id: 50, uri: 'file:///D:/s2/', status: 'complete',
        total_known: 2, examined: 2, skipped: 0, can_continue: false, bytes_estimate: 0,
        view_total: 2, sort_state: 'stable', sort_key: 'name', sort_desc: false,
      },
    });
    vi.spyOn(explorerClient, 'snapshotWindow').mockResolvedValue({
      snapshot_id: 50, offset: 0, total_known: 2, view_total: 2, status: 'complete', sort_state: 'stable',
      items: [
        { name: 'a.txt', uri: 'file:///D:/s2/a.txt', kind: 'file', is_link: false, size_bytes: 10, modified_at: 1700000000, attrs, item_index: 0 },
        { name: 'b.png', uri: 'file:///D:/s2/b.png', kind: 'file', is_link: false, size_bytes: 20, modified_at: 1700000000, attrs, item_index: 1 },
      ],
    });
    const { getActiveKeyMode } = await import('../utils/shortcut');
    const { unmount: unmountUnfocused } = render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-s2-unfocused"
          uri="file:///D:/s2/"
          locale="en"
          isFocusedPane={false}
          onNavigate={() => {}}
          onOpenDocument={() => {}}
        />
      </I18nextProvider>,
    );
    await screen.findAllByText('a.txt');
    expect(getActiveKeyMode()).toBeNull();
    unmountUnfocused();

    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-s2-focused"
          uri="file:///D:/s2/"
          locale="en"
          isFocusedPane={true}
          onNavigate={() => {}}
          onOpenDocument={() => {}}
        />
      </I18nextProvider>,
    );
    await screen.findAllByText('a.txt');
    expect(getActiveKeyMode()?.viewId).toBe('dir-s2-focused');

    // Alt+P toggles preview pane visibility.
    expect(screen.queryByTestId('explorer-preview')).toBeNull();
    fireEvent.click(screen.getAllByTestId('explorer-item')[0]);
    expect(screen.getByTestId('explorer-preview')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'p', altKey: true, bubbles: true });
    await waitFor(() => expect(screen.queryByTestId('explorer-preview')).toBeNull());
    fireEvent.keyDown(window, { key: 'p', altKey: true, bubbles: true });
    await waitFor(() => expect(screen.getByTestId('explorer-preview')).toBeTruthy());

    // Sidebar toggle works.
    expect(screen.getByTestId('explorer-toggle-sidebar').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTestId('explorer-toggle-sidebar'));
    expect(screen.getByTestId('explorer-toggle-sidebar').getAttribute('aria-pressed')).toBe('false');

    // Zoom updates data-explorer-zoom and keeps keyboard focus working.
    fireEvent.keyDown(window, { key: '+', ctrlKey: true, bubbles: true });
    fireEvent.keyDown(window, { key: '+', ctrlKey: true, bubbles: true });
    await waitFor(() =>
      expect(Number(document.querySelector('[data-explorer-zoom]')?.getAttribute('data-explorer-zoom'))).toBeGreaterThan(1),
    );

    // CommandPalette exposes explorer commands even when activeDocId is null.
    const { CommandPalette } = await import('../components/CommandPalette');
    render(
      <I18nextProvider i18n={i18n}>
        <CommandPalette
          open={true}
          onClose={() => {}}
          tabs={[]}
          activeDocId={null}
          recentFiles={[]}
          themeIds={['system']}
          onPickFile={() => {}}
          onSelectTab={() => {}}
          onOpenRecent={() => {}}
          onSetTheme={() => {}}
          onChangeLocale={() => {}}
          onOpenEntitlement={() => {}}
          activeDirectoryViewId="dir-s2-focused"
          onPreviousLocation={() => {}}
        />
      </I18nextProvider>,
    );
    expect(await screen.findByText('Previous Location')).toBeTruthy();
    expect(screen.getByText('Filter')).toBeTruthy();
    vi.restoreAllMocks();
  });
});
