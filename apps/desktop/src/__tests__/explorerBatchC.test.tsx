import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '../components/CommandPalette';
import {
  clearLoadedFiles,
  getLoadedFiles,
  registerLoadedFiles,
} from '../components/explorer/loadedFiles';
import { initI18nWithManifest } from '../i18n';
import { explorerClient } from '../services/explorerClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/core';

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

describe('EXP-10 unified find', () => {
  beforeEach(() => {
    clearLoadedFiles();
    useAppStore.setState({
      tabs: [], directoryTabs: [], activeDirectoryViewId: null, viewOrder: [],
      activeDocId: null, viewBindings: {}, activeViewId: null, locateRequest: null,
    });
  });

  it('loaded registry is bounded and dedupes by name', () => {
    registerLoadedFiles('dir-1', 'file:///a/', [
      { name: 'x.txt', kind: 'file' },
      { name: 'x.txt', kind: 'file' },
      { name: 'sub', kind: 'directory' },
    ]);
    expect(getLoadedFiles()).toEqual([
      { viewId: 'dir-1', dirUri: 'file:///a/', name: 'x.txt', kind: 'file' },
      { viewId: 'dir-1', dirUri: 'file:///a/', name: 'sub', kind: 'directory' },
    ]);
    registerLoadedFiles('dir-1', 'file:///a/', [{ name: 'next.txt', kind: 'file' }]);
    expect(getLoadedFiles().map(entry => entry.name)).toEqual(['x.txt', 'sub', 'next.txt']);
    registerLoadedFiles('dir-1', 'file:///b/', [{ name: 'other.txt', kind: 'file' }]);
    expect(getLoadedFiles().map(entry => entry.name)).toEqual(['other.txt']);
    const many = Array.from({ length: 2100 }, (_, i) => ({ name: `${i}.txt`, kind: 'file' }));
    for (let i = 2; i <= 7; i++) registerLoadedFiles(`dir-${i}`, `file:///root${i}/`, many);
    const snapshot = getLoadedFiles();
    expect(snapshot).toHaveLength(10_000);
    expect(snapshot[0]).toMatchObject({ viewId: 'dir-3', name: '100.txt' });
    expect(getLoadedFiles()).toBe(snapshot);
    clearLoadedFiles('dir-4');
    expect(getLoadedFiles()).toHaveLength(8_000);
    expect(getLoadedFiles().some(entry => entry.viewId === 'dir-4')).toBe(false);
  });

  it('groups tabs/pinned/recent/loaded with badges, parent for same names, no scan', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const scan = vi.spyOn(explorerClient, 'snapshotOpen');
    const onLocate = vi.fn();
    const loaded = [
      { viewId: 'dir-1', dirUri: 'file:///alpha/', name: 'report.txt', kind: 'file' as const },
      { viewId: 'dir-2', dirUri: 'file:///beta/', name: 'report.txt', kind: 'file' as const },
      // Already open as a tab: covered by the switch entry, not duplicated.
      { viewId: 'dir-1', dirUri: 'file:///alpha/', name: 'open.txt', kind: 'file' as const },
      ...Array.from({ length: 30 }, (_, i) => ({
        viewId: 'dir-1',
        dirUri: 'file:///alpha/',
        name: `bulk-${i}.txt`,
        kind: 'file' as const,
      })),
    ];
    render(
      <I18nextProvider i18n={i18n}>
        <CommandPalette
          open
          onClose={vi.fn()}
          tabs={[makeDoc(1, 'file:///alpha/open.txt')]}
          activeDocId={1}
          recentFiles={[]}
          themeIds={['light']}
          onPickFile={vi.fn()}
          directoryTabs={[{ viewId: 'dir-1', uri: 'file:///alpha/' }]}
          pinnedDirectories={['file:///alpha/', 'file:///pinned/']}
          recentDirectories={['file:///alpha/', 'file:///recent/']}
          loadedFiles={loaded}
          onLocateLoadedFile={onLocate}
          onSelectDirectoryTab={vi.fn()}
          onOpenDirectory={vi.fn()}
          onSelectTab={vi.fn()}
          onOpenRecent={vi.fn()}
          onSetTheme={vi.fn()}
          onChangeLocale={vi.fn()}
          onOpenEntitlement={vi.fn()}
        />
      </I18nextProvider>,
    );
    const input = await screen.findByPlaceholderText(/Type a command/);
    fireEvent.change(input, { target: { value: 'report' } });
    // Same name in two loaded directories shows the parent.
    expect(screen.getByText('report.txt — alpha')).toBeTruthy();
    expect(screen.getByText('report.txt — beta')).toBeTruthy();
    expect(screen.getAllByTestId('palette-action-badge').map((el) => el.textContent)).toEqual([
      'Locate',
      'Locate',
    ]);
    fireEvent.click(screen.getByText('report.txt — beta'));
    expect(onLocate).toHaveBeenCalledWith('dir-2', 'report.txt');
    expect(scan).not.toHaveBeenCalled();
    scan.mockRestore();
  });

  it('open document covers its loaded entry; groups do not squeeze out commands', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const loaded = [
      { viewId: 'dir-1', dirUri: 'file:///alpha/', name: 'open.txt', kind: 'file' as const },
      ...Array.from({ length: 30 }, (_, i) => ({
        viewId: 'dir-1',
        dirUri: 'file:///alpha/',
        name: `bulk-${i}.txt`,
        kind: 'file' as const,
      })),
    ];
    render(
      <I18nextProvider i18n={i18n}>
        <CommandPalette
          open
          onClose={vi.fn()}
          tabs={[makeDoc(1, 'file:///alpha/open.txt')]}
          activeDocId={1}
          recentFiles={[]}
          themeIds={['light']}
          onPickFile={vi.fn()}
          directoryTabs={[{ viewId: 'dir-1', uri: 'file:///alpha/' }]}
          pinnedDirectories={['file:///alpha/']}
          recentDirectories={['file:///alpha/']}
          loadedFiles={loaded}
          onLocateLoadedFile={vi.fn()}
          onSelectDirectoryTab={vi.fn()}
          onOpenDirectory={vi.fn()}
          onSelectTab={vi.fn()}
          onOpenRecent={vi.fn()}
          onSetTheme={vi.fn()}
          onChangeLocale={vi.fn()}
          onOpenEntitlement={vi.fn()}
        />
      </I18nextProvider>,
    );
    await screen.findByPlaceholderText(/Type a command/);
    // Exactly one open.txt (the tab, badge Switch); loaded bulk capped at 8
    // with no query; commands still present.
    expect(screen.getAllByText('open.txt')).toHaveLength(1);
    expect(screen.getAllByText('Switch')).toHaveLength(2); // doc tab + directory tab
    expect(screen.getAllByText(/^bulk-\d+\.txt$/)).toHaveLength(8);
    expect(screen.getByText('Open Local File (Ctrl+O)')).toBeTruthy();
    // Pinned/recent duplicates of the open directory are gone.
    expect(screen.getAllByText('alpha')).toHaveLength(1);
  });

  it('locateLoadedFile switches tab and records the locate request', () => {
    const store = useAppStore.getState();
    const viewId = store.openDirectoryTab('file:///alpha/');
    store.openTab(makeDoc(1, 'file:///alpha/open.txt'));
    expect(useAppStore.getState().activeDirectoryViewId).toBeNull();
    expect(useAppStore.getState().locateLoadedFile(viewId, 'report.txt')).toBe(true);
    const state = useAppStore.getState();
    expect(state.activeDirectoryViewId).toBe(viewId);
    expect(state.locateRequest).toMatchObject({ viewId, key: 'report.txt' });
    expect(state.locateLoadedFile('dir-missing', 'x')).toBe(false);
  });
});

import { ExplorerView } from '../components/explorer/ExplorerView';
import {
  branchAfterSelect,
  columnChain,
  visibleColumns,
} from '../components/explorer/columns';
import { clearExplorerSessions } from '../components/explorer/sessionCache';
import { docClient } from '../services/docClient';

const colAttrs = {
  hidden: false, system: false, reparse: false,
  cloud_placeholder: false, offline: false, unknown: false,
};

function mockDirs(dirs: Record<string, string[]>) {
  let nextId = 500;
  const idToUri = new Map<number, string>();
  vi.spyOn(explorerClient, 'snapshotOpen').mockImplementation(async ({ uri }) => {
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
      modified_at: null, attrs: name === 'cloud.png' ? { ...colAttrs, cloud_placeholder: true } : colAttrs,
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
        is_link: false, size_bytes: isDir ? null : 10, modified_at: null, attrs: colAttrs,
      },
    };
  });
  vi.spyOn(explorerClient, 'lookup').mockImplementation(async (uri, name) => {
    const isDir = (dirs[uri] ?? []).includes(`${name}/`);
    return {
      found: true,
      item: {
        name, uri: `${uri}${encodeURIComponent(name)}${isDir ? '/' : ''}`,
        kind: isDir ? ('directory' as const) : ('file' as const),
        is_link: false, size_bytes: isDir ? null : 10, modified_at: null, attrs: colAttrs,
      },
    };
  });
  vi.spyOn(explorerClient, 'snapshotLocate').mockImplementation(async (id, name) => {
    const children = (dirs[idToUri.get(id) ?? ''] ?? []).map((child) => child.replace(/\/$/, ''));
    const index = children.indexOf(name);
    return { index: index < 0 ? null : index, view_total: children.length, sort_state: 'stable' as const };
  });
  vi.spyOn(explorerClient, 'snapshotClose').mockResolvedValue(undefined);
  vi.spyOn(explorerClient, 'cancel').mockResolvedValue(undefined);
  vi.spyOn(explorerClient, 'snapshotRevalidate').mockResolvedValue({ valid: true, volume_generation: 0, changed: false });
  vi.spyOn(explorerClient, 'locations').mockResolvedValue({ locations: [], volumes: [], volume_generation: 0 });
  vi.spyOn(docClient, 'historyGet').mockResolvedValue({
    record_recent_files: true, recent_epoch: 1,
  } as never);
}

describe('EXP-11 multi-column browsing', () => {
  beforeEach(() => {
    clearExplorerSessions(null, () => {});
    vi.restoreAllMocks();
  });

  it('chain, capacity and branch replacement are pure', () => {
    expect(columnChain('file:///a/b/c/')).toEqual(['file:///a/', 'file:///a/b/', 'file:///a/b/c/']);
    // Narrow window keeps the current (deepest) column only.
    expect(visibleColumns(columnChain('file:///a/b/c/'), 300)).toEqual(['file:///a/b/c/']);
    expect(visibleColumns(columnChain('file:///a/b/c/'), 500)).toEqual(['file:///a/b/', 'file:///a/b/c/']);
    expect(branchAfterSelect('file:///a/', 'x', true)).toBe('file:///a/x/');
    expect(branchAfterSelect('file:///a/b/', 'f.txt', false)).toBe('file:///a/b/');
  });

  it('columns expand branch, ancestor change revokes old branch, keyboard crosses layers', async () => {
    mockDirs({
      'file:///root/': ['alpha/', 'beta/'],
      'file:///root/alpha/': ['a1.txt', 'deep/'],
      'file:///root/alpha/deep/': ['d1.txt'],
      'file:///root/beta/': ['b1.txt'],
    });
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-col"
          columnsView
          uri="file:///root/alpha/"
          locale="en"
          onNavigate={vi.fn()}
          onOpenDocument={vi.fn()}
        />
      </I18nextProvider>,
    );
    fireEvent.click(await screen.findByTestId('explorer-view-columns'));
    // The sidebar may independently display the same sibling folders.
    const columns = within(await screen.findByTestId('explorer-columns'));
    expect(await columns.findByText('beta')).toBeTruthy();
    expect(await columns.findByText('a1.txt')).toBeTruthy();
    // Select child directory: its column appears.
    fireEvent.click(screen.getAllByTestId('explorer-column-item').find((el) => el.textContent?.includes('deep'))!);
    expect(await columns.findByText('d1.txt')).toBeTruthy();
    // Change ancestor branch: old deep column disappears, beta column shows.
    fireEvent.click(screen.getAllByTestId('explorer-column-item').find((el) => el.textContent?.includes('beta'))!);
    expect(await columns.findByText('b1.txt')).toBeTruthy();
    expect(columns.queryByText('d1.txt')).toBeNull();
    expect(screen.getAllByTestId('explorer-column-item').some((el) => el.textContent?.includes('a1.txt'))).toBe(false);
  });
});

import { previewLimiterStats, requestPreviewOpen } from '../components/explorer/previewLimiter';

describe('EXP-12 dual-pane browsing', () => {
  beforeEach(() => {
    useAppStore.setState({
      tabs: [], directoryTabs: [], activeDirectoryViewId: null,
      secondaryDirectoryViewId: null, secondaryDocId: null, viewOrder: [],
      activeDocId: null, viewBindings: {}, activeViewId: null,
      focusedPane: 'primary', closedDirectoryTabs: [],
    });
  });

  it('directory-directory and directory-document compose, panes independent', () => {
    const store = useAppStore.getState();
    store.openTab(makeDoc(9, 'file:///a/keep.txt'));
    const a = store.openDirectoryTab('file:///a/');
    const b = store.openDirectoryInPane('file:///b/', 'secondary');
    let state = useAppStore.getState();
    expect(state.activeDirectoryViewId).toBe(a);
    expect(state.secondaryDirectoryViewId).toBe(b);
    expect(state.focusedPane).toBe('secondary');
    // Selecting the secondary directory focuses its pane, primary kept.
    store.selectDirectoryTab(a);
    expect(useAppStore.getState().focusedPane).toBe('primary');
    store.selectDirectoryTab(b);
    state = useAppStore.getState();
    expect(state.focusedPane).toBe('secondary');
    expect(state.activeDirectoryViewId).toBe(a);
    // Swap exchanges panes, both tabs retained.
    store.swapSplitPanes();
    state = useAppStore.getState();
    expect(state.activeDirectoryViewId).toBe(b);
    expect(state.secondaryDirectoryViewId).toBe(a);
    // Document into secondary replaces directory view, tab retained.
    store.openTab(makeDoc(1, 'file:///a/x.txt'), { activate: false });
    store.setSecondaryDoc(1);
    state = useAppStore.getState();
    expect(state.secondaryDocId).toBe(1);
    expect(state.secondaryDirectoryViewId).toBeNull();
    expect(state.directoryTabs.map((t) => t.viewId)).toContain(a);
    // Selecting secondary document keeps directory primary.
    store.selectTab(1);
    state = useAppStore.getState();
    expect(state.activeDirectoryViewId).toBe(b);
    expect(state.focusedPane).toBe('secondary');
    store.exitSplit();
    expect(useAppStore.getState().secondaryDocId).toBeNull();
  });

  it('EXP-67 a lone folder sent to the right pane is shown on both sides', () => {
    const store = useAppStore.getState();
    const only = store.openDirectoryTab('file:///a/');
    const right = store.openDirectoryInPane('file:///a/', 'secondary');
    let state = useAppStore.getState();
    expect(right).not.toBe(only);
    expect(state.activeDirectoryViewId).toBe(only);
    expect(state.secondaryDirectoryViewId).toBe(right);
    expect(state.viewOrder.map((ref) => ref.kind === 'directory' && ref.viewId)).toEqual([only, right]);
    // The two are independent from here on.
    store.navigateDirectoryTab(right, 'file:///a/sub/');
    state = useAppStore.getState();
    expect(state.directoryTabs.map((tab) => tab.uri)).toEqual(['file:///a/', 'file:///a/sub/']);
  });

  it('two documents split: choosing a pane replaces its view, tab retained', () => {
    const store = useAppStore.getState();
    store.openTab(makeDoc(1, 'file:///a/x.txt'));
    store.openTab(makeDoc(2, 'file:///a/y.txt'), { openInSecondary: true });
    let state = useAppStore.getState();
    expect(state.activeDocId).toBe(1);
    expect(state.secondaryDocId).toBe(2);
    const dir = store.openDirectoryInPane('file:///a/', 'secondary');
    state = useAppStore.getState();
    expect(state.secondaryDirectoryViewId).toBe(dir);
    expect(state.secondaryDocId).toBeNull();
    expect(state.tabs.map((t) => t.doc_id)).toEqual([1, 2]); // original tab kept
    // Closing primary directory promotes secondary directory.
    const dir2 = store.openDirectoryInPane('file:///b/', 'primary');
    store.closeDirectoryTab(dir2);
    state = useAppStore.getState();
    expect(state.activeDirectoryViewId).toBe(dir);
    expect(state.secondaryDirectoryViewId).toBeNull();
  });

  it('each directory view has at most one running preview, budgets separate', async () => {
    let releaseA!: () => void;
    let releaseB!: () => void;
    const a = requestPreviewOpen('dir-a', () => new Promise<string>((r) => { releaseA = () => r('a'); }));
    const b = requestPreviewOpen('dir-b', () => new Promise<string>((r) => { releaseB = () => r('b'); }));
    // Third view waits: global cap 2, per-view cap 1.
    const c = requestPreviewOpen('dir-c', async () => 'c');
    expect(previewLimiterStats()).toEqual({ running: 2, waiting: 1 });
    releaseA();
    await expect(a).resolves.toEqual({ status: 'opened', value: 'a' });
    await expect(c).resolves.toEqual({ status: 'opened', value: 'c' });
    releaseB();
    await expect(b).resolves.toEqual({ status: 'opened', value: 'b' });
  });
});

describe('EXP-13 grid and thumbnails', () => {
  beforeEach(() => {
    clearExplorerSessions(null, () => {});
    vi.restoreAllMocks();
  });

  it('grid shows opaque thumbs, cloud placeholder never requests, error falls back', async () => {
    mockDirs({
      'file:///pics/': ['a.png', 'b.pdf', 'c.txt', 'sub/', 'cloud.png'],
    });
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-grid"
          uri="file:///pics/"
          locale="en"
          onNavigate={vi.fn()}
          onOpenDocument={vi.fn()}
        />
      </I18nextProvider>,
    );
    fireEvent.click(await screen.findByTestId('explorer-view-grid'));
    const thumbs = await screen.findAllByTestId('explorer-thumb');
    // png + pdf attempt thumbnails; txt and folder use format icons.
    expect(thumbs).toHaveLength(2);
    expect(screen.getByText('cloud.png').closest('[role=option]')?.querySelector('img')).toBeNull();
    for (const img of thumbs) {
      const src = img.getAttribute('src') ?? '';
      expect(src).toContain('/explorer-thumb/');
      expect(src).not.toContain('file:');
      expect(src).not.toContain('a.png');
    }
    expect(screen.getAllByTestId('explorer-thumb-fallback').length).toBeGreaterThanOrEqual(2);
    // Decode failure falls back to the format icon.
    fireEvent.error(thumbs[0]);
    expect(screen.getAllByTestId('explorer-thumb')).toHaveLength(1);
    // Switching back to list keeps the same focused resource visible.
    fireEvent.click(screen.getByTestId('explorer-view-list'));
    expect(await screen.findByTestId('explorer-list')).toBeTruthy();
    expect(screen.getAllByText('a.png').length).toBeGreaterThan(0);
  });

  it('limits thumbnail requests, advances on load/error and drops queued cards on unmount', async () => {
    mockDirs({ 'file:///pics/': Array.from({ length: 15 }, (_, i) => `${i}.png`) });
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(<I18nextProvider i18n={i18n}><ExplorerView viewId="grid-queue" uri="file:///pics/"
      locale="en" onNavigate={vi.fn()} onOpenDocument={vi.fn()} /></I18nextProvider>);
    await screen.findAllByTestId('explorer-item');
    fireEvent.click(screen.getByTestId('explorer-view-grid'));
    const first = await screen.findAllByTestId('explorer-thumb');
    expect(first).toHaveLength(4);
    fireEvent.load(first[0]);
    expect(screen.getAllByTestId('explorer-thumb')).toHaveLength(5);
    fireEvent.error(first[1]);
    expect(screen.getAllByTestId('explorer-thumb')).toHaveLength(5);
    fireEvent.click(screen.getByTestId('explorer-view-list'));
    fireEvent.click(screen.getByTestId('explorer-view-grid'));
    expect(await screen.findAllByTestId('explorer-thumb')).toHaveLength(4);
  });

  it('changes a narrow grid pane only after a settled pointer click, and drops a retired click on navigation', async () => {
    // Wide panes keep the preview column in place (EXP-34); only narrow ones still move.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(500);
    mockDirs({ 'file:///pics/': ['a.txt', 'b.txt', 'sub/'], 'file:///next/': ['c.txt'] });
    const open = vi.spyOn(docClient, 'docOpen').mockImplementation(async uri => makeDoc(7, uri));
    vi.spyOn(docClient, 'docClose').mockResolvedValue(undefined);
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const view = (uri: string) => <I18nextProvider i18n={i18n}><ExplorerView viewId="grid-click"
      uri={uri} locale="en" onNavigate={vi.fn()} onOpenDocument={vi.fn()} /></I18nextProvider>;
    const { rerender } = render(view('file:///pics/'));
    await screen.findAllByTestId('explorer-item');
    fireEvent.click(screen.getByTestId('explorer-view-grid'));
    const [a, b, folder] = await screen.findAllByTestId('explorer-grid-item');
    vi.stubGlobal('__OV_DOUBLE_CLICK_MS__', 850);
    vi.useFakeTimers();
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    try {
      fireEvent.click(a, { detail: 1 });
      expect(a).toHaveAttribute('aria-selected', 'true');
      await advance(600);
      expect(screen.queryByTestId('explorer-preview')).toBeNull();
      fireEvent.click(b, { detail: 1 });
      await advance(849);
      expect(screen.queryByTestId('explorer-preview')).toBeNull();
      expect(open).not.toHaveBeenCalled();
      await advance(1);
      expect(screen.getByTestId('explorer-preview')).toHaveTextContent('b.txt');
      expect(open).toHaveBeenCalledTimes(1);
      fireEvent.click(a, { detail: 1 });
      expect(screen.getByTestId('explorer-preview')).toHaveTextContent('a.txt');
      await advance(150);
      expect(open).toHaveBeenCalledTimes(2);
      fireEvent.click(folder, { detail: 1 });
      await advance(849);
      expect(screen.getByTestId('explorer-preview')).toHaveTextContent('a.txt');
      await advance(1);
      expect(screen.queryByTestId('explorer-preview')).toBeNull();
      fireEvent.click(b, { detail: 1 });
      rerender(view('file:///next/'));
      await advance(1000);
      expect(screen.queryByTestId('explorer-preview')).toBeNull();
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

import {
  buildExplorerContextActions,
  summarizeSelection,
} from '../components/explorer/contextActions';
import { systemClient } from '../services/systemClient';

describe('EXP-14 multi-select and context actions', () => {
  beforeEach(() => {
    clearExplorerSessions(null, () => {});
    vi.restoreAllMocks();
  });

  it('summary counts known size and missing separately, never zero-fills', () => {
    const known = new Map([
      ['a.txt', { size_bytes: 100 }],
      ['b.txt', { size_bytes: null }],
    ]);
    expect(summarizeSelection(new Set(['a.txt', 'b.txt', 'c.txt']), known)).toEqual({
      count: 3,
      knownBytes: 100,
      missingCount: 2,
    });
    const single = buildExplorerContextActions({ selectedCount: 1 });
    expect(single.map((a) => a.id)).toEqual([
      'open', 'reveal', 'copy_name', 'copy_path', 'cut', 'copy', 'rename',
      'compress_zip', 'delete_trash', 'delete_permanent', 'properties', 'collect',
    ]);
    expect(single.every((a) => a.enabled)).toBe(true);
    const multi = buildExplorerContextActions({ selectedCount: 3 });
    expect(multi.find((a) => a.id === 'copy_name')?.enabled).toBe(true);
    expect(multi.find((a) => a.id === 'copy_path')?.enabled).toBe(false);
  });

  it('context menu copy path crosses host boundary with URI only; properties opens no session', async () => {
    mockDirs({ 'file:///docs/': ['a.txt', 'b.txt'] });
    const copyPath = vi.spyOn(systemClient, 'copySystemPath').mockResolvedValue(undefined);
    const docOpen = vi.spyOn(docClient, 'docOpen');
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-ctx"
          uri="file:///docs/"
          locale="en"
          onNavigate={vi.fn()}
          onOpenDocument={vi.fn()}
        />
      </I18nextProvider>,
    );
    const row = (await screen.findAllByTestId('explorer-item')).find((el) =>
      el.textContent?.includes('a.txt'),
    )!;
    fireEvent.contextMenu(row, { clientX: 10, clientY: 10 });
    const menu = await screen.findByTestId('explorer-context-menu');
    const moreTrigger = menu.querySelector('button[aria-haspopup="menu"]');
    if (moreTrigger) fireEvent.click(moreTrigger);
    fireEvent.click(screen.getByTestId('explorer-context-copy_path'));
    await vi.waitFor(() => expect(copyPath).toHaveBeenCalled());
    // Only the canonical URI crosses; no bare OS path argument.
    expect(copyPath.mock.calls[0][0]).toBe('file:///docs/a.txt');
    // Properties: metadata panel, no document session created for it.
    const opensBefore = docOpen.mock.calls.length;
    expect(opensBefore).toBe(0);
    fireEvent.contextMenu(row, { clientX: 10, clientY: 10 });
    fireEvent.click(await screen.findByTestId('explorer-context-properties'));
    expect(await screen.findByTestId('explorer-properties')).toBeTruthy();
    expect(docOpen.mock.calls.length).toBe(opensBefore);
  });
});

import { compareModeFor, requestTextDiff, takeTextDiff } from '../components/explorer/compare';

describe('EXP-15 pinned preview and compare', () => {
  beforeEach(() => {
    clearExplorerSessions(null, () => {});
    vi.restoreAllMocks();
  });

  it('compare routing: text diff, image compare, side by side, exactly two', () => {
    expect(compareModeFor(['a.txt', 'b.md'])).toBe('text_diff');
    expect(compareModeFor(['a.png', 'b.jpg'])).toBe('image_compare');
    expect(compareModeFor(['a.pdf', 'b.epub'])).toBe('side_by_side');
    expect(compareModeFor(['a.txt'])).toBeNull();
    expect(compareModeFor(['a.txt', 'b.txt', 'c.txt'])).toBeNull();
    requestTextDiff('file:///a.txt', 'file:///b.txt', 'b.txt');
    expect(takeTextDiff('file:///other.txt')).toBeNull();
    expect(takeTextDiff('file:///a.txt')).toEqual({
      rightUri: 'file:///b.txt',
      rightTitle: 'b.txt',
    });
    expect(takeTextDiff('file:///a.txt')).toBeNull();
  });

  it('pinned preview stays while selection moves; unpin follows', async () => {
    mockDirs({ 'file:///docs/': ['a.txt', 'b.txt'] });
    vi.spyOn(docClient, 'docOpen').mockImplementation(async (uri: string) => ({
      ...makeDoc(99, uri),
      viewer_kind: 'unknown-kind',
    }) as never);
    vi.spyOn(docClient, 'docClose').mockResolvedValue(undefined as never);
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-pin"
          uri="file:///docs/"
          locale="en"
          onNavigate={vi.fn()}
          onOpenDocument={vi.fn()}
          onCompareSelected={vi.fn()}
        />
      </I18nextProvider>,
    );
    const rows = await screen.findAllByTestId('explorer-item');
    fireEvent.click(rows.find((el) => el.textContent?.includes('a.txt'))!);
    const pin = await screen.findByTestId('explorer-pin-preview');
    fireEvent.click(pin);
    expect(screen.getByTestId('explorer-preview').textContent).toContain('Pinned');
    // Selection moves to b.txt; preview stays on a.txt.
    fireEvent.click(
      screen.getAllByTestId('explorer-item').find((el) => el.textContent?.includes('b.txt'))!,
    );
    expect(screen.getByTestId('explorer-preview').textContent).toContain('a.txt');
    // Unpin follows current selection.
    fireEvent.click(screen.getByTestId('explorer-pin-preview'));
    await vi.waitFor(() =>
      expect(screen.getByTestId('explorer-preview').textContent).toContain('b.txt'),
    );
  });
});

import {
  addToCollection,
  clearCollection,
  getCollection,
  removeFromCollection,
  setCollectionStatus,
  verifyCollectionEntry,
} from '../components/explorer/collection';

describe('EXP-16 temporary collection', () => {
  beforeEach(() => {
    clearCollection();
    clearExplorerSessions(null, () => {});
    vi.restoreAllMocks();
  });

  it('dedupes, marks missing, removes and clears without touching sources', () => {
    expect(
      addToCollection([
        { uri: 'file:///a/x.txt', name: 'x.txt', dirUri: 'file:///a/' },
        { uri: 'file:///a/x.txt', name: 'x.txt', dirUri: 'file:///a/' },
        { uri: 'file:///b/y.txt', name: 'y.txt', dirUri: 'file:///b/' },
      ]),
    ).toBe(2);
    setCollectionStatus('file:///b/y.txt', 'missing');
    expect(getCollection().map((e) => e.status)).toEqual(['unknown', 'missing']);
    removeFromCollection('file:///b/y.txt');
    expect(getCollection()).toHaveLength(1);
    clearCollection();
    expect(getCollection()).toEqual([]);
  });

  it('EXP-56 coalesces checks, ignores removed references and refuses changed targets', async () => {
    mockDirs({ 'file:///docs/': ['a.txt'] });
    const entry = { uri: 'file:///docs/a.txt', name: 'a.txt', dirUri: 'file:///docs/' };
    addToCollection([entry]);
    const pending = verifyCollectionEntry(getCollection()[0]);
    expect(verifyCollectionEntry(getCollection()[0])).toBe(pending);
    removeFromCollection(entry.uri);
    addToCollection([entry]);
    expect(await pending).toBeNull();
    expect(getCollection()[0].status).toBe('unknown');
    const changed = await explorerClient.lookup('file:///elsewhere/', entry.name);
    vi.mocked(explorerClient.lookup).mockResolvedValueOnce(changed);
    expect(await verifyCollectionEntry(getCollection()[0])).toBeNull();
    expect(getCollection()[0].status).toBe('missing');
  });

  it('collect from context menu, panel previews/opens, missing is visible', async () => {
    mockDirs({ 'file:///docs/': ['a.txt'] });
    const onOpenDocument = vi.fn();
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-collect"
          uri="file:///docs/"
          locale="en"
          onNavigate={vi.fn()}
          onOpenDocument={onOpenDocument}
        />
      </I18nextProvider>,
    );
    const row = (await screen.findAllByTestId('explorer-item'))[0];
    fireEvent.contextMenu(row, { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByTestId('explorer-context-collect'));
    await vi.waitFor(() => expect(getCollection()).toHaveLength(1));
    fireEvent.click(screen.getByTestId('explorer-collection-toggle'));
    expect(await screen.findByTestId('explorer-collection-entry')).toBeTruthy();
    fireEvent.click(screen.getByTestId('explorer-collection-open'));
    await vi.waitFor(() => expect(onOpenDocument).toHaveBeenCalledWith(
      'file:///docs/a.txt',
      expect.objectContaining({ viewId: 'dir-collect' }),
    ));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      fireEvent.click(screen.getByTestId('explorer-collection-copy'));
      expect(await screen.findByText('URI list copied')).toBeVisible();
      expect(writeText).toHaveBeenCalledWith('file:///docs/a.txt');
      writeText.mockRejectedValueOnce(new Error('blocked'));
      fireEvent.click(screen.getByTestId('explorer-collection-copy'));
      expect(await screen.findByText('Could not copy the list')).toBeVisible();
    } finally {
      vi.unstubAllGlobals();
    }
    fireEvent.click(screen.getByTestId('explorer-collection-clear'));
    expect(getCollection()).toEqual([]);
  });
});

describe('EXP-17 recursive search UI', () => {
  beforeEach(() => {
    clearExplorerSessions(null, () => {});
    vi.restoreAllMocks();
  });

  it('cancels a late search start after clearing the scope and never steps the retired job', async () => {
    mockDirs({ 'file:///docs/': ['a.txt'] });
    let resolve!: (value: { search_id: number; root_uri: string }) => void;
    const start = vi.spyOn(explorerClient, 'searchStart').mockImplementation(() => new Promise(done => { resolve = done; }));
    const step = vi.spyOn(explorerClient, 'searchStep');
    const cancel = vi.spyOn(explorerClient, 'searchCancel').mockResolvedValue();
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(<I18nextProvider i18n={i18n}><ExplorerView viewId="cancel-search" uri="file:///docs/"
      locale="en" onNavigate={vi.fn()} onOpenDocument={vi.fn()} /></I18nextProvider>);
    await screen.findAllByTestId('explorer-item');
    const input = screen.getByTestId('explorer-filter-input');
    fireEvent.change(input, { target: { value: 'a' } });
    fireEvent.click(screen.getByTestId('explorer-recursive-toggle'));
    fireEvent.change(input, { target: { value: '*.txt' } });
    await vi.waitFor(() => expect(start).toHaveBeenCalledWith('file:///docs/', '*.txt', 'all', true));
    expect(start).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('explorer-recursive-toggle'));
    resolve({ search_id: 41, root_uri: 'file:///docs/' });
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith(41));
    expect(step).not.toHaveBeenCalled();
    expect(screen.queryByTestId('explorer-search-results')).toBeNull();
  });

  it('explicit toggle runs incremental steps, shows scope/stats/completeness', async () => {
    mockDirs({ 'file:///docs/': ['a.txt'] });
    const hit = (name: string, dir: string) => ({
      dir_uri: dir,
      item: {
        name, uri: `${dir}${name}`, kind: 'file', is_link: false,
        size_bytes: 1, modified_at: null,
        attrs: { hidden: false, system: false, reparse: false, cloud_placeholder: false, offline: false, unknown: false },
      },
    });
    vi.spyOn(explorerClient, 'searchStart').mockResolvedValue({
      search_id: 7, root_uri: 'file:///docs/',
    } as never);
    const step = vi
      .spyOn(explorerClient, 'searchStep')
      .mockResolvedValueOnce({
        search_id: 7, hits: [hit('report-a.txt', 'file:///docs/')],
        dirs_scanned: 1, examined: 3, matched: 1, skipped: 1,
        done: false, complete: false, cancelled: false,
      } as never)
      .mockResolvedValueOnce({
        search_id: 7, hits: [hit('report-b.txt', 'file:///docs/sub/')],
        dirs_scanned: 2, examined: 5, matched: 2, skipped: 1,
        done: true, complete: true, cancelled: false,
      } as never);
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-search"
          uri="file:///docs/"
          locale="en"
          onNavigate={vi.fn()}
          onOpenDocument={vi.fn()}
        />
      </I18nextProvider>,
    );
    await screen.findAllByTestId('explorer-item');
    fireEvent.change(screen.getByTestId('explorer-filter-input'), {
      target: { value: 'report' },
    });
    expect(step).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('explorer-recursive-toggle'));
    await vi.waitFor(() =>
      expect(screen.getAllByTestId('explorer-search-hit')).toHaveLength(2),
    );
    const panel = screen.getByTestId('explorer-search-results');
    expect(panel.textContent).toContain('Scope:');
    expect(panel.textContent).toContain('2 hits');
    expect(panel.textContent).toContain('1 skipped');
    expect(panel.textContent).toContain('Complete');
  });
});

import { RefreshCoalescer } from '../components/explorer/directoryChange';

describe('EXP-19 directory changes', () => {
  beforeEach(() => {
    clearExplorerSessions(null, () => {});
    vi.restoreAllMocks();
  });

  it('coalescer merges bursts into one follow-up and retries failures', async () => {
    const coalescer = new RefreshCoalescer();
    let runs = 0;
    const task = async () => {
      runs += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
    };
    await Promise.all([
      coalescer.run(task),
      coalescer.run(task),
      coalescer.run(task),
      coalescer.run(task),
    ]);
    expect(runs).toBe(2);

    let attempts = 0;
    await new RefreshCoalescer().run(async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('transient');
    }, 2, 1);
    expect(attempts).toBe(3);
  });

  it('focus return revalidates, rescans changed dir, keeps selection, shows notice', async () => {
    mockDirs({ 'file:///docs/': ['a.txt', 'b.txt'] });
    vi.spyOn(explorerClient, 'snapshotRevalidate').mockResolvedValue({
      valid: true, changed: true, volume_generation: 0,
    } as never);
    const openSpy = vi.spyOn(explorerClient, 'snapshotOpen');
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-change"
          uri="file:///docs/"
          locale="en"
          onNavigate={vi.fn()}
          onOpenDocument={vi.fn()}
        />
      </I18nextProvider>,
    );
    const rows = await screen.findAllByTestId('explorer-item');
    fireEvent.click(rows.find((el) => el.textContent?.includes('b.txt'))!);
    const opensBefore = openSpy.mock.calls.length;
    fireEvent(window, new Event('focus'));
    fireEvent(window, new Event('focus'));
    fireEvent(window, new Event('focus'));
    await vi.waitFor(() => expect(screen.getByTestId('explorer-auto-refresh')).toHaveTextContent('Updated'));
    // Burst coalesced: at most one rescan plus one queued follow-up.
    expect(openSpy.mock.calls.length - opensBefore).toBeLessThanOrEqual(2);
    const selected = screen
      .getAllByTestId('explorer-item')
      .find((el) => el.getAttribute('aria-selected') === 'true');
    expect(selected?.textContent).toContain('b.txt');
  });
});

import {
  parseDisplayPrefsStore,
  resolveDisplayPrefs,
  withDisplayPrefs,
  DEFAULT_DISPLAY_PREFS,
} from '../components/explorer/displayPrefs';
import { parseFilterQuery } from '../components/explorer/filterSyntax';

describe('EXP-20 advanced filtering and display prefs', () => {
  beforeEach(() => {
    clearExplorerSessions(null, () => {});
    vi.restoreAllMocks();
  });

  it('pref scope: directory override wins locally, global elsewhere', () => {
    let store = parseDisplayPrefsStore(null);
    store = withDisplayPrefs(store, 'global', 'file:///a/', {
      ...DEFAULT_DISPLAY_PREFS, density: 'compact',
    });
    store = withDisplayPrefs(store, 'directory', 'file:///a/', {
      ...DEFAULT_DISPLAY_PREFS, viewMode: 'grid',
    });
    expect(resolveDisplayPrefs(store, 'file:///a/')).toEqual({
      prefs: expect.objectContaining({ viewMode: 'grid', density: 'detailed' }),
      scope: 'directory',
    });
    expect(resolveDisplayPrefs(store, 'file:///b/')).toEqual({
      prefs: expect.objectContaining({ density: 'compact' }),
      scope: 'global',
    });
    expect(parseFilterQuery('size:>10mb modified:>2026-01-01 report').conditions)
      .toHaveLength(2);
  });

  it('EXP-60 choosing global again drops this folder\'s override and no other', () => {
    const own = { ...DEFAULT_DISPLAY_PREFS, viewMode: 'grid' as const };
    let store = withDisplayPrefs(parseDisplayPrefsStore(null), 'directory', 'file:///a/', own);
    store = withDisplayPrefs(store, 'directory', 'file:///b/', own);
    store = withDisplayPrefs(store, 'global', 'file:///a/', DEFAULT_DISPLAY_PREFS);
    // What the next visit reads back after a restart.
    store = parseDisplayPrefsStore(JSON.parse(JSON.stringify(store)));
    expect(resolveDisplayPrefs(store, 'file:///a/')).toEqual({ prefs: DEFAULT_DISPLAY_PREFS, scope: 'global' });
    expect(resolveDisplayPrefs(store, 'file:///b/').scope).toBe('directory');
  });

  it('visual builder adds removable size condition and pending note', async () => {
    mockDirs({ 'file:///docs/': ['a.txt'] });
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="dir-cond"
          uri="file:///docs/"
          locale="en"
          onNavigate={vi.fn()}
          onOpenDocument={vi.fn()}
        />
      </I18nextProvider>,
    );
    await screen.findAllByTestId('explorer-item');
    fireEvent.click(screen.getByTestId('explorer-view-options-btn'));
    expect(screen.getByTestId('explorer-pref-scope')).toBeTruthy();
    fireEvent.click(screen.getByTestId('explorer-advanced-filter-btn'));
    fireEvent.change(screen.getByLabelText('Size value'), {
      target: { value: '10' },
    });
    fireEvent.click(screen.getByTestId('explorer-condition-add-size'));
    await vi.waitFor(() =>
      expect(screen.getByTestId('explorer-filter-condition').textContent)
        .toContain('size:>10mb'),
    );
    expect(screen.getByTestId('explorer-unknown-pending')).toBeTruthy();
    fireEvent.click(
      screen.getByTestId('explorer-filter-condition').querySelector('button')!,
    );
    await vi.waitFor(() =>
      expect(screen.queryByTestId('explorer-filter-condition')).toBeNull(),
    );
  });
});

import { SplitPaneContainer } from '../components/SplitPaneContainer';
import { useState } from 'react';

describe('EXP-21 keyboard and accessibility', () => {
  beforeEach(() => {
    clearExplorerSessions(null, () => {});
    vi.restoreAllMocks();
  });

  it('F6 cycles pane focus; divider arrows are RTL-logical', async () => {
    const ratios: number[] = [];
    function Harness() {
      const [focused, setFocused] = useState<'primary' | 'secondary'>('primary');
      return (
        <SplitPaneContainer
          primaryTitle="A"
          secondaryTitle="B"
          splitRatio={0.5}
          focusedPane={focused}
          onFocusPane={setFocused}
          onChangeRatio={(ratio) => ratios.push(ratio)}
          onSwap={vi.fn()}
          onExit={vi.fn()}
          primaryContent={<div data-testid="explorer-list" tabIndex={0} />}
          secondaryContent={<div data-testid="explorer-list" tabIndex={0} />}
        />
      );
    }
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <div dir="rtl">
          <Harness />
        </div>
      </I18nextProvider>,
    );
    const lists = screen.getAllByTestId('explorer-list');
    lists[0].focus();
    fireEvent.keyDown(lists[0], { key: 'F6' });
    expect(screen.getByTestId('split-pane-secondary').dataset.focused).toBe('true');
    expect(document.activeElement).toBe(lists[1]);
    fireEvent.keyDown(lists[1], { key: 'F6', shiftKey: true });
    expect(screen.getByTestId('split-pane-primary').dataset.focused).toBe('true');
    // RTL: ArrowLeft widens the inline-start pane.
    fireEvent.keyDown(screen.getByTestId('split-pane-divider'), { key: 'ArrowLeft' });
    expect(ratios.at(-1)).toBeCloseTo(0.55);
    fireEvent.keyDown(screen.getByTestId('split-pane-divider'), { key: 'Home' });
    expect(ratios.at(-1)).toBe(0.5);
  });

  it('active row aria, IME composition guard, German + RTL layout', async () => {
    mockDirs({
      'file:///docs/': [
        'eine-sehr-lange-datei-mit-vielen-woertern-und-noch-mehr-text.txt',
        'b.txt',
      ],
    });
    const windowSpy = vi.spyOn(explorerClient, 'snapshotWindow');
    const i18n = await initI18nWithManifest(undefined, undefined, 'de');
    render(
      <I18nextProvider i18n={i18n}>
        <div dir="rtl">
          <ExplorerView
            viewId="dir-a11y"
            uri="file:///docs/"
            locale="de"
            onNavigate={vi.fn()}
            onOpenDocument={vi.fn()}
          />
        </div>
      </I18nextProvider>,
    );
    const rows = await screen.findAllByTestId('explorer-item');
    const list = screen.getByTestId('explorer-list');
    expect(list.getAttribute('aria-activedescendant')).toBe('dir-a11y-row-0');
    expect(rows[0].getAttribute('aria-posinset')).toBe('1');
    expect(rows[0].getAttribute('aria-setsize')).toBe('2');
    expect(list.className).toContain('ov-explorer-surface');
    // IME: composing input must not apply the filter until composition ends.
    const input = screen.getByTestId('explorer-filter-input');
    const callsBefore = windowSpy.mock.calls.length;
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: 'b' } });
    expect(windowSpy.mock.calls.length).toBe(callsBefore);
    fireEvent.compositionEnd(input, { target: { value: 'b' } });
    await vi.waitFor(() =>
      expect(windowSpy.mock.calls.length).toBeGreaterThan(callsBefore),
    );
  });
});
