import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addToCollection, clearCollection, getCollection } from '../components/explorer/collection';
import {
  DEFAULT_DISPLAY_PREFS, parseDisplayPrefsStore, withDisplayPrefs, type DisplayPrefsStore,
} from '../components/explorer/displayPrefs';
import { ExplorerView, type ExplorerViewProps } from '../components/explorer/ExplorerView';
import { engineFilterQuery, parseFilterQuery } from '../components/explorer/filterSyntax';
import { clearExplorerSessions } from '../components/explorer/sessionCache';
import type { ExplorerItem } from '../generated/core';
import { initI18nWithManifest } from '../i18n';
import { docClient } from '../services/docClient';
import { explorerClient } from '../services/explorerClient';
import { systemClient } from '../services/systemClient';
import { registerViewer, type ViewerHostProps } from '../viewers/registry';

const attrs = {
  hidden: false, system: false, reparse: false, cloud_placeholder: false, offline: false, unknown: false,
};
const sleep = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
const file = (name: string): ExplorerItem => ({
  name, uri: null, kind: 'file', is_link: false, size_bytes: 1, modified_at: 1, attrs, item_index: null,
});

/** Directory contents by URI; tests edit this to change the "disk". */
let disk: Record<string, ExplorerItem[]>;
let saved: { global: Record<string, unknown> }[];
let scanDelay: number;

beforeEach(() => {
  vi.restoreAllMocks();
  clearExplorerSessions(null, () => {});
  clearCollection();
  disk = { 'file:///D:/x/': ['a.txt', 'b.txt', 'c.txt'].map(file) };
  saved = [];
  scanDelay = 0;
  let nextId = 100;
  const snapshots = new Map<number, ExplorerItem[]>();
  const viewOf = (id: number, query = '') =>
    (snapshots.get(id) ?? []).filter((item) => item.name.includes(query));
  vi.spyOn(explorerClient, 'snapshotOpen').mockImplementation(async (args) => {
    if (scanDelay) await new Promise((resolve) => setTimeout(resolve, scanDelay));
    const items = disk[args.uri];
    if (!items) throw new Error('unreadable');
    const id = nextId++;
    snapshots.set(id, items);
    return { requestId: 1, meta: {
      snapshot_id: id, uri: args.uri, status: 'complete', total_known: items.length, examined: items.length,
      skipped: 0, can_continue: false, bytes_estimate: 0, view_total: viewOf(id, args.filterQuery).length,
      sort_state: 'stable', sort_key: args.sortKey ?? 'name', sort_desc: args.sortDesc ?? false,
    } };
  });
  vi.spyOn(explorerClient, 'snapshotWindow').mockImplementation(async (id, offset, limit, options) => {
    const view = viewOf(id, options?.filterQuery);
    return {
      snapshot_id: id, offset, total_known: (snapshots.get(id) ?? []).length, view_total: view.length,
      status: 'complete', sort_state: 'stable', items: view.slice(offset, offset + limit),
    };
  });
  vi.spyOn(explorerClient, 'snapshotLocate').mockImplementation(async (id, name, options) => {
    const view = viewOf(id, options?.filterQuery);
    if (options?.prefix !== undefined) {
      const prefix = options.prefix.toLowerCase();
      const matches = view.flatMap((item, i) => item.name.toLowerCase().startsWith(prefix) ? [i] : []);
      const anchor = matches.findIndex(i => view[i].name === name);
      return { index: matches[anchor + 1] ?? matches[0] ?? null, view_total: view.length, sort_state: 'stable' };
    }
    const index = view.findIndex((item) => item.name === name);
    return { index: index < 0 ? null : index, view_total: view.length, sort_state: 'stable' };
  });
  vi.spyOn(explorerClient, 'snapshotResolve').mockImplementation(async (id, name) => {
    const item = (snapshots.get(id) ?? []).find((entry) => entry.name === name);
    return { found: Boolean(item), item: item ? { ...item, uri: `file:///D:/x/${name}` } : null };
  });
  vi.spyOn(explorerClient, 'snapshotRevalidate').mockResolvedValue({ valid: true, changed: false, volume_generation: 0 });
  vi.spyOn(explorerClient, 'locations').mockResolvedValue({ locations: [], volumes: [], volume_generation: 0 });
  vi.spyOn(docClient, 'historyGet').mockResolvedValue({
    record_recent_files: true, restore_session: true, recent_epoch: 1, restore_epoch: 1, workspace_seq: 0,
  });
  vi.spyOn(docClient, 'docOpen').mockRejectedValue(new Error('not under test'));
  vi.spyOn(systemClient, 'prefsGet').mockImplementation(async () => (saved.at(-1) ?? {
    global: { viewMode: 'list', density: 'detailed', sortKey: 'modified', sortDesc: true, showHidden: true },
    perDirectory: {},
  }) as never);
  vi.spyOn(systemClient, 'prefsSet').mockImplementation(async (_key, value) => { saved.push(value as never); });
});

async function mount(props: Partial<ExplorerViewProps> = {}) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const element = (uri: string) => (
    <I18nextProvider i18n={i18n}>
      <ExplorerView viewId="dir-t" uri={uri} locale="en" onNavigate={vi.fn()} onOpenDocument={vi.fn()} {...props} />
    </I18nextProvider>
  );
  const view = render(element('file:///D:/x/'));
  await screen.findAllByTestId('explorer-item');
  await sleep(20);
  return { ...view, go: async (uri: string) => { view.rerender(element(uri)); await sleep(60); } };
}

/** Scans of the folder on screen. The sidebar reads its neighbours on its own schedule. */
const folderScans = () => vi.mocked(explorerClient.snapshotOpen).mock.calls
  .filter(([args]) => !args.foldersOnly).length;
const row = (name: string) => screen.getAllByTestId('explorer-item')
  .find((el) => el.querySelector(`[title="${name}"]`))!;
const selectedNames = () => screen.queryAllByRole('option', { selected: true })
  .map((el) => el.querySelector('[title]')?.getAttribute('title'));

it('keeps a manual refresh requested before the initial snapshot is bound', async () => {
  const scan = vi.mocked(explorerClient.snapshotOpen).getMockImplementation()!;
  let release!: () => void;
  vi.mocked(explorerClient.snapshotOpen).mockImplementationOnce(async (args) => {
    const result = await scan(args);
    await new Promise<void>((resolve) => { release = resolve; });
    return result;
  });
  const mounted = mount();
  await waitFor(() => expect(release).toBeTypeOf('function'));
  disk['file:///D:/x/'] = [file('replacement.txt')];
  fireEvent.click(screen.getByTestId('explorer-refresh-now'));
  await act(async () => release());
  await mounted;
  await waitFor(() => expect(row('replacement.txt')).toBeDefined());
  expect(folderScans()).toBe(2);
});

it('keeps what "Load more" listed when the folder is refreshed', async () => {
  const scan = vi.mocked(explorerClient.snapshotOpen).getMockImplementation()!;
  const ENGINE_DEFAULT = 200_000;
  vi.mocked(explorerClient.snapshotOpen).mockImplementation(async (args) => {
    const result = await scan(args);
    const cut = (args.maxExamined ?? ENGINE_DEFAULT) < 205_000;
    return { ...result, meta: {
      ...result.meta, examined: cut ? ENGINE_DEFAULT : 205_000, status: cut ? 'truncated' : 'complete', can_continue: cut,
    } };
  });
  vi.spyOn(explorerClient, 'snapshotContinue').mockImplementation(async () => {
    const { meta } = await scan({ uri: 'file:///D:/x/', viewId: 'more', generation: 1 });
    return { ...meta, examined: 205_000 };
  });
  await mount();
  const budgets = () => vi.mocked(explorerClient.snapshotOpen).mock.calls
    .filter(([args]) => !args.foldersOnly).map(([args]) => args.maxExamined);

  // Without "Load more" a refresh stays within the default.
  fireEvent.click(screen.getByTestId('explorer-refresh-now'));
  await waitFor(() => expect(budgets()).toEqual([undefined, undefined]));
  await sleep(60);

  fireEvent.click(screen.getByText('Load more'));
  await waitFor(() => expect(screen.queryByText('Load more')).toBeNull());
  await sleep(60);
  fireEvent.click(screen.getByTestId('explorer-refresh-now'));
  await waitFor(() => expect(budgets()).toHaveLength(3));
  await sleep(60);
  expect(budgets()[2]).toBeGreaterThan(205_000);
  expect(screen.queryByText('Load more')).toBeNull();
});

it('EXP-42 ignores a late continuation after navigation and closes its unused result', async () => {
  const scan = vi.mocked(explorerClient.snapshotOpen).getMockImplementation()!;
  vi.mocked(explorerClient.snapshotOpen).mockImplementationOnce(async (args) => {
    const result = await scan(args);
    return { ...result, meta: { ...result.meta, status: 'truncated', can_continue: true } };
  });
  let release!: () => void;
  const more = vi.spyOn(explorerClient, 'snapshotContinue').mockImplementation(async () => {
    await new Promise<void>((resolve) => { release = resolve; });
    return (await scan({ uri: 'file:///D:/x/', viewId: 'old', generation: 1 })).meta;
  });
  const close = vi.spyOn(explorerClient, 'snapshotClose');
  disk['file:///D:/y/'] = [file('other.txt')];
  const { go } = await mount();
  fireEvent.click(screen.getByText('Load more'));
  fireEvent.click(screen.getByText('Load more'));
  expect(more).toHaveBeenCalledTimes(1);
  await go('file:///D:/y/');
  await act(async () => release());
  expect(close).toHaveBeenCalledWith(102);
  expect(row('other.txt')).toBeVisible();
  expect(row('a.txt')).toBeUndefined();
  const [first, second] = vi.mocked(explorerClient.snapshotOpen).mock.calls;
  expect(second[0].generation).toBeGreaterThan(first[0].generation);
});

describe('EXP-54 address suggestions', () => {
  it('opens with Alt+D, ignores composition and prevents obsolete suggestions after clearing', async () => {
    const onNavigate = vi.fn();
    await mount({ onNavigate });
    const list = screen.getByTestId('explorer-list');
    fireEvent.keyDown(list, { key: 'd', altKey: true });
    const input = screen.getByTestId('explorer-address-input');
    disk['file:///D:/x/'] = [{ ...file('child'), kind: 'directory' }];
    scanDelay = 90;
    fireEvent.change(input, { target: { value: 'chi' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onNavigate).not.toHaveBeenCalled();
    await sleep(115);
    fireEvent.change(input, { target: { value: '' } });
    await sleep(150);
    expect(screen.queryByTestId('explorer-address-suggestions')).toBeNull();
    fireEvent.change(input, { target: { value: 'ch' } });
    const suggestions = await screen.findByTestId('explorer-address-suggestions');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveAttribute('aria-activedescendant', suggestions.querySelector('[role=option]')!.id);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(list).toHaveFocus();
    expect(screen.queryByTestId('explorer-address-input')).toBeNull();
  });
});

describe('EXP-53 toolbar focus and sizing', () => {
  it('anchors options outside the clipping pane and returns focus on Escape', async () => {
    await mount();
    const trigger = screen.getByTestId('explorer-view-options-btn');
    fireEvent.click(trigger);
    const panel = screen.getByTestId('explorer-view-options-menu');
    expect(panel.parentElement).toBe(document.body);
    expect(panel.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(trigger).toHaveFocus();
    expect(panel).not.toBeInTheDocument();
  });

  it('does not open a late sibling list over a newer toolbar action', async () => {
    await mount();
    disk['file:///D:/'] = [{ ...file('x'), kind: 'directory' }];
    scanDelay = 30;
    fireEvent.click(screen.getByTestId('explorer-siblings-file:///D:/x/'));
    fireEvent.click(screen.getByTestId('explorer-view-options-btn'));
    await sleep(70);
    expect(screen.queryByTestId('explorer-sibling-menu')).toBeNull();
    expect(screen.getByTestId('explorer-view-options-menu')).toBeVisible();
  });
});

describe('EXP-46 query publication', () => {
  it('holds the previous rows inert and commits only the latest query and focus', async () => {
    const open = vi.fn();
    const { container } = await mount({ onOpenDocument: open });
    const input = screen.getByTestId('explorer-filter-input');
    const list = screen.getByTestId('explorer-list');
    const read = vi.mocked(explorerClient.snapshotWindow).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(explorerClient.snapshotWindow).mockImplementationOnce(async (...args) => {
      await new Promise<void>(resolve => { release = resolve; });
      return read(...args);
    });
    fireEvent.change(input, { target: { value: 'a' } });
    await waitFor(() => expect(release).toBeTypeOf('function'));
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(3);
    expect(container.querySelector('.ov-explorer-results')).toHaveAttribute('aria-busy', 'true');
    fireEvent.doubleClick(row('a.txt'));
    fireEvent.contextMenu(row('b.txt'));
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(list, { key: 'a', ctrlKey: true });
    await sleep(0);
    expect(open).not.toHaveBeenCalled();
    expect(screen.queryByTestId('explorer-context-menu')).toBeNull();
    expect(selectedNames()).toEqual([]);
    fireEvent.change(input, { target: { value: 'c' } });
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(1));
    expect(row('c.txt').dataset.focused).toBe('true');
    await act(async () => release());
    expect(row('c.txt').dataset.focused).toBe('true');
    expect(container.querySelector('.ov-statusbar')).toHaveTextContent('Showing 1 of 3');
    expect(container.querySelector('.ov-explorer-results')).not.toHaveAttribute('aria-busy');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(open).toHaveBeenCalledWith('file:///D:/x/c.txt', expect.anything(), undefined));
  });
});

describe('EXP-34 preview pane', () => {
  const opened: string[] = [];
  beforeEach(() => {
    opened.length = 0;
    registerViewer('probe', function Probe({ tab, onOpenUri, onReplaceTabUri, onReloadTab }: ViewerHostProps) {
      return (
        <div>
          <span data-testid="probe-body">{tab.uri}</span>
          <button type="button" onClick={() => onOpenUri?.('file:///D:/other/linked.md', { fragment: 'part' })}>follow</button>
          <button type="button" onClick={() => onReplaceTabUri?.(tab.doc_id, 'file:///D:/x/c.txt')}>next</button>
          <button type="button" onClick={() => onReloadTab?.(tab.doc_id)}>reload</button>
        </div>
      );
    });
    let id = 0;
    vi.mocked(docClient.docOpen).mockImplementation(async (uri) => {
      opened.push(uri);
      return {
        doc_id: ++id, file_id: 'f', uri, viewer_kind: 'probe',
        capabilities: { read: true, search: false, outline: false, text_extract: false, edit: false, export: false },
        metadata: { title: uri, mime_or_ext: 'txt', size_bytes: 1 }, fast_fingerprint: 'a', canonical_key: null,
        identity_verified: false, last_anchor: null, zoom_scale: 1, view_state: null, open_ms: 1,
      };
    });
    vi.spyOn(docClient, 'docClose').mockResolvedValue(undefined);
  });
  const body = () => screen.queryByTestId('probe-body')?.textContent;

  it('keeps its place whether nothing, a file or a folder is selected', async () => {
    disk['file:///D:/x/'] = [{ ...file('sub'), kind: 'directory' }, file('a.txt')];
    await mount();
    const width = screen.getByTestId('explorer-preview-empty').style.width;
    expect(width).toContain('60%');
    fireEvent.click(row('a.txt'));
    expect(screen.getByTestId('explorer-preview').style.width).toBe(width);
    fireEvent.click(row('sub'));
    expect(screen.getByTestId('explorer-preview').style.width).toBe(width);
    expect(screen.getByTestId('explorer-preview')).toHaveTextContent('sub');
  });

  it('follows links inside the pane and comes back; Ctrl+click opens a tab', async () => {
    const onOpenDocument = vi.fn();
    await mount({ onOpenDocument });
    fireEvent.click(row('a.txt'));
    await waitFor(() => expect(body()).toBe('file:///D:/x/a.txt'));
    fireEvent.click(screen.getByText('follow'));
    await waitFor(() => expect(body()).toBe('file:///D:/other/linked.md'));
    expect(screen.getByTestId('explorer-preview')).toHaveTextContent('linked.md');
    expect(onOpenDocument).not.toHaveBeenCalled();
    expect(selectedNames()).toEqual(['a.txt']);
    fireEvent.click(screen.getByTestId('explorer-preview-back'));
    await waitFor(() => expect(body()).toBe('file:///D:/x/a.txt'));
    expect(screen.queryByTestId('explorer-preview-back')).toBeNull();
    fireEvent.click(screen.getByText('follow'), { ctrlKey: true });
    expect(onOpenDocument).toHaveBeenCalledWith('file:///D:/other/linked.md', { viewId: 'dir-t', uri: 'file:///D:/x/' });
    expect(body()).toBe('file:///D:/x/a.txt');
  });

  it('previous / next moves the list selection, and reload opens the file again', async () => {
    await mount();
    fireEvent.click(row('a.txt'));
    await waitFor(() => expect(body()).toBe('file:///D:/x/a.txt'));
    fireEvent.click(screen.getByText('next'));
    await waitFor(() => expect(selectedNames()).toEqual(['c.txt']));
    await waitFor(() => expect(body()).toBe('file:///D:/x/c.txt'));
    const before = opened.length;
    fireEvent.click(screen.getByText('reload'));
    await waitFor(() => expect(opened.length).toBe(before + 1));
  });

  it('remembers its width for new folder tabs, up to three quarters', async () => {
    const first = await mount();
    const handle = screen.getByRole('separator', { name: 'Preview' });
    for (let i = 0; i < 10; i += 1) fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    await waitFor(() => expect(saved.at(-1)).toMatchObject({ layout: { previewWidthPct: 75, previewHidden: false } }));
    first.unmount();
    clearExplorerSessions(null, () => {});
    await mount({ viewId: 'dir-new' });
    expect(screen.getByTestId('explorer-preview-empty').style.width).toContain('75%');
  });
});

describe('EXP-35 live folder', () => {
  let notify: (id: string) => void;
  let watched: string[];
  beforeEach(() => {
    watched = [];
    notify = () => {};
    vi.spyOn(systemClient, 'onDirectoryChanged').mockImplementation(async (handler) => {
      notify = handler;
      return () => { notify = () => {}; };
    });
    vi.spyOn(systemClient, 'watchDirectory').mockImplementation(async (id) => { watched.push(id); return true; });
    vi.spyOn(systemClient, 'unwatchDirectory').mockImplementation(async (id) => {
      watched = watched.filter((entry) => entry !== id);
    });
    vi.spyOn(explorerClient, 'snapshotClose').mockResolvedValue(undefined);
  });
  const change = async () => { await act(async () => { notify(watched[0]); }); };

  async function pauseRefreshWindow() {
    const read = vi.mocked(explorerClient.snapshotWindow).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(explorerClient.snapshotWindow).mockImplementationOnce(async (...args) => {
      const page = await read(...args);
      await new Promise<void>((resolve) => { release = resolve; });
      return page;
    });
    fireEvent.click(screen.getByTestId('explorer-refresh-now'));
    await waitFor(() => expect(release).toBeTypeOf('function'));
    return () => act(async () => release());
  }

  it('EXP-43 reanchors a pending refresh to the latest viewport and selection', async () => {
    const items = Array.from({ length: 650 }, (_, i) => file(`f${i}.txt`));
    disk['file:///D:/x/'] = items;
    await mount();
    fireEvent.click(row('f1.txt'));
    disk['file:///D:/x/'] = [file('new.txt'), ...items];
    const release = await pauseRefreshWindow();
    const list = screen.getByTestId('explorer-list');
    fireEvent.scroll(list, { target: { scrollTop: 32 * 410 + 3 } });
    await waitFor(() => expect(row('f415.txt')).toBeTruthy());
    fireEvent.click(row('f415.txt'));
    await release();
    await waitFor(() => expect(screen.getByText(/of 651/)).toBeVisible());
    expect(list.scrollTop).toBe(32 * 411 + 3);
    expect(row('f415.txt').dataset.focused).toBe('true');
    expect(selectedNames()).toEqual(['f415.txt']);
  });

  it('EXP-43 uses a filter applied during a manual refresh without losing the refresh', async () => {
    await mount();
    disk['file:///D:/x/'] = [file('b.txt'), file('bb.txt'), file('c.txt')];
    const release = await pauseRefreshWindow();
    fireEvent.change(screen.getByTestId('explorer-filter-input'), { target: { value: 'b' } });
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(1));
    await release();
    await waitFor(() => expect(row('bb.txt')).toBeTruthy());
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(2);
    expect(row('c.txt')).toBeUndefined();
    expect(folderScans()).toBe(2);
  });

  it('EXP-43 immediately withdraws the folder when a refresh confirms revocation', async () => {
    await mount();
    fireEvent.contextMenu(row('a.txt'));
    expect(screen.getByTestId('explorer-context-menu')).toBeVisible();
    vi.mocked(explorerClient.snapshotOpen).mockRejectedValueOnce({
      code: 'PERMISSION_DENIED', params: {}, recoverable: false,
    });
    await act(async () => { fireEvent.click(screen.getByTestId('explorer-refresh-now')); });
    expect(screen.queryByTestId('explorer-context-menu')).toBeNull();
    expect(screen.queryByTestId('explorer-list')).toBeNull();
    expect(screen.getByText('Retry')).toBeVisible();
    expect(explorerClient.snapshotClose).toHaveBeenCalledWith(100);
  });

  it('EXP-43 a delayed refresh cannot block or replace the next directory', async () => {
    const { go } = await mount();
    const release = await pauseRefreshWindow();
    disk['file:///D:/y/'] = [file('other.txt')];
    await go('file:///D:/y/');
    disk['file:///D:/y/'] = [file('updated.txt')];
    fireEvent.click(screen.getByTestId('explorer-refresh-now'));
    await waitFor(() => expect(row('updated.txt')).toBeTruthy());
    await release();
    expect(row('updated.txt')).toBeVisible();
    expect(row('a.txt')).toBeUndefined();
    expect(explorerClient.snapshotClose).toHaveBeenCalledWith(101);
  });

  it('shows a new file without any focus change, keeping selection and place', async () => {
    disk['file:///D:/x/'] = Array.from({ length: 100 }, (_, i) => file(`f${String(i).padStart(3, '0')}.txt`));
    await mount();
    const list = screen.getByTestId('explorer-list');
    await act(async () => { fireEvent.scroll(list, { target: { scrollTop: 32 * 40 + 5 } }); });
    fireEvent.click(row('f045.txt'));
    disk['file:///D:/x/'] = [file('a-new.txt'), ...disk['file:///D:/x/']];
    await change();
    await waitFor(() => expect(screen.getByTestId('explorer-auto-refresh')).toHaveTextContent('Updated'));
    expect(screen.getByText(/of 101/)).toBeTruthy();
    // One row came in above, so the same rows are now one row further down.
    expect(list.scrollTop).toBe(32 * 41 + 5);
    expect(selectedNames()).toEqual(['f045.txt']);
    expect(row('f045.txt').dataset.focused).toBe('true');
  });

  it('never blanks the list while the folder is being read again', async () => {
    await mount();
    scanDelay = 500;
    disk['file:///D:/x/'] = [file('a.txt'), file('z.txt')];
    await change();
    await sleep(20);
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(3);
    await waitFor(() => expect(row('z.txt')).toBeTruthy());
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(2);
  });

  it('watches only the folder on screen and releases it', async () => {
    disk['file:///D:/y/'] = [file('y.txt')];
    const { go, unmount } = await mount();
    expect(watched).toHaveLength(1);
    const first = watched[0];
    await go('file:///D:/y/');
    expect(watched).toHaveLength(1);
    expect(watched[0]).not.toBe(first);
    unmount();
    await sleep(0);
    expect(watched).toHaveLength(0);
  });

  it('can be switched off, and says so', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('explorer-auto-refresh'));
    await sleep(0);
    expect(watched).toHaveLength(0);
    expect(screen.getByTestId('explorer-auto-refresh')).toHaveTextContent('off');
    await waitFor(() => expect(saved.at(-1)).toMatchObject({ layout: { autoRefresh: false } }));
    const scans = folderScans();
    vi.mocked(explorerClient.snapshotRevalidate).mockResolvedValue({ valid: true, changed: true, volume_generation: 0 });
    fireEvent(window, new Event('focus'));
    await sleep(30);
    expect(folderScans()).toBe(scans);
    disk['file:///D:/x/'] = [file('later.txt')];
    fireEvent.click(screen.getByTestId('explorer-refresh-now'));
    await waitFor(() => expect(row('later.txt')).toBeTruthy());
  });

  it('reloads the previewed file once its writes settle, and drops it when it is deleted', async () => {
    const opened = vi.mocked(docClient.docOpen);
    await mount();
    fireEvent.click(row('a.txt'));
    await waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
    disk['file:///D:/x/'] = [{ ...file('a.txt'), size_bytes: 9, modified_at: 9 }, file('b.txt')];
    await change();
    await sleep(300);
    expect(opened).toHaveBeenCalledTimes(1);
    await sleep(900);
    expect(opened).toHaveBeenCalledTimes(2);
    disk['file:///D:/x/'] = [file('b.txt')];
    await change();
    await waitFor(() => expect(screen.queryByTestId('explorer-preview')).toBeNull());
  });
});

describe('EXP-36 moving around', () => {
  const folder = (name: string): ExplorerItem => ({ ...file(name), kind: 'directory', size_bytes: null });

  it('keeps the old rows, out of reach, until a fast folder is ready; says loading only when slow', async () => {
    disk['file:///D:/y/'] = [file('y.txt')];
    const onOpenDocument = vi.fn();
    const { rerender } = await mount({ onOpenDocument });
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const view = (uri: string) => <I18nextProvider i18n={i18n}><ExplorerView viewId="dir-t" uri={uri}
      locale="en" onNavigate={vi.fn()} onOpenDocument={onOpenDocument} /></I18nextProvider>;
    // The scan answers when told to, so a busy machine cannot change the outcome.
    const scan = vi.mocked(explorerClient.snapshotOpen).getMockImplementation()!;
    let finish!: () => void;
    const holdNext = () => vi.mocked(explorerClient.snapshotOpen).mockImplementationOnce(async (args) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return scan(args);
    });
    holdNext();
    rerender(view('file:///D:/y/'));
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(3);
    expect(screen.queryByText('Loading…')).toBeNull();
    fireEvent.doubleClick(row('a.txt'));
    await act(async () => { finish(); });
    await waitFor(() => expect(row('y.txt')).toBeTruthy());
    expect(onOpenDocument).not.toHaveBeenCalled();
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(1);
    disk['file:///D:/z/'] = [file('z.txt')];
    holdNext();
    rerender(view('file:///D:/z/'));
    expect(await screen.findByText('Loading…')).toBeTruthy();
    await act(async () => { finish(); });
    await waitFor(() => expect(row('z.txt')).toBeTruthy());
  });

  it('going up selects the folder just left', async () => {
    disk['file:///D:/'] = [...Array.from({ length: 40 }, (_, i) => folder(`d${i}`)), folder('x')];
    const { go } = await mount();
    await go('file:///D:/');
    expect(selectedNames()).toEqual(['x']);
    expect(row('x').dataset.focused).toBe('true');
    expect(screen.getByTestId('explorer-list').scrollTop).toBeGreaterThan(0);
  });

  it('EXP-70 follows a single safe chain and stops before a link or ambiguous result', async () => {
    disk['file:///D:/'] = [folder('x'), folder('other')];
    disk['file:///D:/x/'] = [folder('src'), file('README')];
    disk['file:///D:/x/src/'] = [folder('main')];
    disk['file:///D:/x/src/main/'] = [{ ...folder('junction'), is_link: true }];
    const onNavigate = vi.fn();
    await mount({ onNavigate });
    expect(screen.getByTestId('explorer-mode-focus')).toHaveAttribute('aria-pressed', 'true');
    const trail = await screen.findByTestId('explorer-direct');
    expect(trail).toHaveTextContent('main');
    expect(trail).not.toHaveTextContent('junction');
    expect(vi.mocked(explorerClient.snapshotOpen).mock.calls.some(([args]) => args.uri.endsWith('junction/'))).toBe(false);
    fireEvent.click(trail.querySelectorAll('button')[1]);
    expect(onNavigate).toHaveBeenCalledWith('dir-t', 'file:///D:/x/src/main/');
    expect(row('README')).toBeVisible();
  });

  it('EXP-70 cancels delayed sibling reads and ignores obsolete results after switching modes', async () => {
    disk['file:///D:/'] = [folder('x'), folder('obsolete')];
    const cancel = vi.spyOn(explorerClient, 'cancel').mockResolvedValue(undefined);
    const scan = vi.mocked(explorerClient.snapshotOpen).getMockImplementation()!;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    vi.mocked(explorerClient.snapshotOpen).mockImplementation(async args => {
      const result = await scan(args);
      if (args.foldersOnly) await pending;
      return result;
    });
    await mount();
    await waitFor(() => expect(explorerClient.snapshotOpen).toHaveBeenCalledWith(
      expect.objectContaining({ uri: 'file:///D:/', foldersOnly: true })));
    fireEvent.click(screen.getByTestId('explorer-mode-tree'));
    expect(cancel).toHaveBeenCalledTimes(1);
    disk['file:///D:/'] = [folder('x'), folder('fresh')];
    fireEvent.click(screen.getByTestId('explorer-mode-focus'));
    await act(async () => finish());
    await waitFor(() => expect(screen.getByTestId('explorer-focus')).toHaveTextContent('fresh'));
    expect(screen.getByTestId('explorer-focus')).not.toHaveTextContent('obsolete');
  });

  it('EXP-70 keeps quick location separate from filtering and cancels an explicit recursive search', async () => {
    disk['file:///D:/x/'] = [folder('reports'), folder('projects'), file('notes.txt')];
    const search = vi.spyOn(explorerClient, 'searchStart').mockResolvedValue({ search_id: 62, root_uri: 'file:///D:/x/' });
    const cancel = vi.spyOn(explorerClient, 'searchCancel').mockResolvedValue(undefined);
    vi.spyOn(explorerClient, 'searchStep').mockImplementation(() => new Promise(() => {}));
    const onNavigate = vi.fn();
    await mount({ onNavigate });
    fireEvent.click(screen.getByTestId('explorer-set-root'));
    expect(screen.getByLabelText('Up one level')).toBeDisabled();
    const input = screen.getByTestId('explorer-focus-find');
    fireEvent.change(input, { target: { value: 'proj' } });
    await waitFor(() => expect(explorerClient.snapshotWindow).toHaveBeenCalledWith(
      expect.any(Number), 0, 2000, expect.objectContaining({ applySort: false, filterKind: 'folders', filterQuery: 'proj' })));
    expect(search).not.toHaveBeenCalled();
    expect(row('notes.txt')).toBeVisible();
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onNavigate).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onNavigate).toHaveBeenCalledWith('dir-t', 'file:///D:/x/projects/');
    fireEvent.click(screen.getByTestId('explorer-focus-recursive'));
    await waitFor(() => expect(search).toHaveBeenCalledWith('file:///D:/x/', 'proj', 'folders', true));
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(cancel).toHaveBeenCalledWith(62);
    expect(input).toHaveValue('');
  });

  it('opens the tree down to the current folder and keeps it on return', async () => {
    disk['file:///D:/'] = [folder('x'), folder('other')];
    disk['file:///D:/x/'] = [folder('deep'), file('a.txt')];
    disk['file:///D:/x/deep/'] = [file('in.txt')];
    vi.mocked(explorerClient.locations).mockResolvedValue({
      locations: [], volumes: [{ uri: 'file:///D:/', label: 'Data', total_bytes: null, free_bytes: null }], volume_generation: 0,
    });
    const { go } = await mount();
    fireEvent.click(screen.getByTestId('explorer-mode-tree'));
    await go('file:///D:/x/deep/');
    const tree = screen.getByRole('navigation');
    await waitFor(() => expect(tree.querySelector('.ov-explorer-tree-branch [data-active="true"]')).toHaveTextContent('deep'));
    expect(tree).toHaveTextContent('other');
  });

  it('EXP-55 caps branch reads, labels incomplete results and moves focus without navigating', async () => {
    const roots = ['file:///D:/x/', 'file:///D:/second/', 'file:///D:/third/'];
    vi.mocked(explorerClient.locations).mockResolvedValue({
      locations: [], volume_generation: 0,
      volumes: roots.map((uri, i) => ({ uri, label: `Root ${i}`, total_bytes: null, free_bytes: null })),
    });
    const onNavigate = vi.fn();
    await mount({ onNavigate });
    fireEvent.click(screen.getByTestId('explorer-mode-tree'));
    roots.forEach((uri, i) => { disk[uri] = [folder(`child-${i}`)]; });
    const open = vi.mocked(explorerClient.snapshotOpen);
    const scan = open.getMockImplementation()!;
    const read = vi.mocked(explorerClient.snapshotWindow).getMockImplementation()!;
    vi.mocked(explorerClient.snapshotWindow).mockImplementation(async (...args) => ({
      ...await read(...args), status: 'truncated' as const,
    }));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    open.mockClear().mockImplementation(async args => { await gate; return scan(args); });
    roots.forEach(uri => fireEvent.click(screen.getByTestId(`explorer-tree-toggle-${uri}`)));
    expect(open).toHaveBeenCalledTimes(2);
    release();
    const tree = screen.getByRole('navigation');
    await waitFor(() => expect(tree).toHaveTextContent('child-2'));
    expect(tree).toHaveTextContent('Incomplete');
    const links = tree.querySelectorAll<HTMLButtonElement>('[data-tree-link]');
    fireEvent.keyDown(links[0], { key: 'ArrowRight' });
    expect(links[1]).toHaveFocus();
    fireEvent.keyDown(links[1], { key: 'ArrowLeft' });
    expect(links[0]).toHaveFocus();
    fireEvent.keyDown(links[0], { key: 'End' });
    expect(links[links.length - 1]).toHaveFocus();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('EXP-40 retries a failed branch and refreshes only the expanded folder', async () => {
    const uri = 'file:///D:/x/';
    vi.mocked(explorerClient.locations).mockResolvedValue({
      locations: [{ kind: 'documents', uri }], volumes: [], volume_generation: 0,
    });
    await mount();
    const tree = screen.getByRole('navigation');
    fireEvent.click(screen.getByTestId('explorer-mode-tree'));
    // The mode left behind may already have read the neighbouring folders.
    vi.mocked(explorerClient.snapshotOpen).mockClear();
    const toggle = screen.getByTestId(`explorer-tree-toggle-${uri}`);
    vi.mocked(explorerClient.snapshotOpen).mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(toggle);
    const retry = await screen.findByTestId('explorer-tree-retry');
    expect(tree).not.toHaveTextContent('This folder is empty');
    disk[uri] = [folder('old')];
    fireEvent.click(retry);
    await waitFor(() => expect(tree).toHaveTextContent('old'));
    disk[uri] = [folder('new')];
    fireEvent.click(screen.getByTestId('explorer-refresh-now'));
    await waitFor(() => expect(tree).toHaveTextContent('new'));
    expect(tree).not.toHaveTextContent('old');
    expect(row('new')).toBeTruthy();
    fireEvent.click(toggle);
    disk[uri] = [];
    fireEvent.click(toggle);
    await waitFor(() => expect(tree).toHaveTextContent('This folder is empty'));
    expect(vi.mocked(explorerClient.snapshotOpen).mock.calls.every(([args]) => args.uri === uri)).toBe(true);
  });

  it('EXP-40 ignores a late tree response after collapse and re-expansion', async () => {
    const uri = 'file:///D:/x/';
    vi.mocked(explorerClient.locations).mockResolvedValue({
      locations: [{ kind: 'documents', uri }], volumes: [], volume_generation: 0,
    });
    const cancel = vi.spyOn(explorerClient, 'cancel').mockResolvedValue(undefined);
    await mount();
    fireEvent.click(screen.getByTestId('explorer-mode-tree'));
    const toggle = screen.getByTestId(`explorer-tree-toggle-${uri}`);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const open = vi.mocked(explorerClient.snapshotOpen).getMockImplementation()!;
    vi.mocked(explorerClient.snapshotOpen).mockImplementationOnce(async args => {
      const result = await open(args);
      await pending;
      return result;
    });
    disk[uri] = [folder('stale')];
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(cancel).toHaveBeenCalledTimes(1);
    disk[uri] = [folder('fresh')];
    fireEvent.click(toggle);
    const tree = screen.getByRole('navigation');
    await waitFor(() => expect(tree).toHaveTextContent('fresh'));
    await act(async () => release());
    expect(tree).not.toHaveTextContent('stale');
    expect(tree).toHaveTextContent('fresh');
  });

  it.each(['window', 'locate'])('EXP-44 discards a late a %s when ab finishes first', async (phase) => {
    const items = Array.from({ length: 450 }, (_, i) => file(`other-${i}.txt`));
    items[212] = file('aa.txt');
    items[421] = file('ab.txt');
    disk['file:///D:/x/'] = items;
    await mount();
    let release!: () => void;
    const hold = () => new Promise<void>((resolve) => { release = resolve; });
    const read = vi.mocked(explorerClient.snapshotWindow).getMockImplementation()!;
    vi.mocked(explorerClient.snapshotWindow).mockImplementation(async (id, offset, limit, options) => {
      if (phase === 'window' && offset === 200) await hold();
      return read(id, offset, limit, options);
    });
    const locate = vi.mocked(explorerClient.snapshotLocate).getMockImplementation()!;
    vi.mocked(explorerClient.snapshotLocate).mockImplementation(async (...args) => {
      if (phase === 'locate' && args[2]?.prefix === 'a') await hold();
      return locate(...args);
    });
    const list = screen.getByTestId('explorer-list');
    list.focus();
    fireEvent.keyDown(list, { key: 'a' });
    await waitFor(() => expect(release).toBeTypeOf('function'));
    fireEvent.keyDown(list, { key: 'b' });
    await waitFor(() => expect(selectedNames()).toEqual(['ab.txt']));
    await act(async () => release());
    expect(selectedNames()).toEqual(['ab.txt']);
    expect(row('ab.txt').dataset.focused).toBe('true');
    expect(screen.getByText(/of 450/)).toBeVisible();
    expect(vi.mocked(explorerClient.snapshotWindow).mock.calls.every(call => !call[3]?.filterQuery)).toBe(true);
  });

  it('EXP-44 never writes a prefix into the active filter and rejects a pending jump on click', async () => {
    await mount();
    fireEvent.change(screen.getByTestId('explorer-filter-input'), { target: { value: '.txt' } });
    const list = screen.getByTestId('explorer-list');
    await waitFor(() => expect(row('b.txt')).toBeTruthy());
    list.focus();
    const windows = vi.mocked(explorerClient.snapshotWindow);
    windows.mockClear();
    await act(async () => { fireEvent.keyDown(list, { key: 'z' }); });
    expect(explorerClient.snapshotLocate).toHaveBeenLastCalledWith(100, '', expect.objectContaining({
      prefix: 'z', filterQuery: '.txt',
    }));
    expect(windows).not.toHaveBeenCalled();
    fireEvent.click(row('b.txt'));
    let release!: () => void;
    vi.mocked(explorerClient.snapshotLocate).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { index: 0, view_total: 3, sort_state: 'stable' };
    });
    list.focus();
    fireEvent.keyDown(list, { key: 'a' });
    fireEvent.click(row('c.txt'));
    await act(async () => release());
    expect(selectedNames()).toEqual(['c.txt']);
    expect(windows).not.toHaveBeenCalled();
  });

  it('EXP-44 ignores a prefix result from before a sort and filter change', async () => {
    await mount();
    const list = screen.getByTestId('explorer-list');
    list.focus();
    let release!: () => void;
    vi.mocked(explorerClient.snapshotLocate).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { index: 0, view_total: 3, sort_state: 'stable' };
    });
    fireEvent.keyDown(list, { key: 'a' });
    fireEvent.click(screen.getByRole('button', { name: 'Size' }));
    fireEvent.change(screen.getByTestId('explorer-filter-input'), { target: { value: 'b' } });
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(1));
    await act(async () => release());
    expect(selectedNames()).toEqual([]);
    expect(row('b.txt')).toBeVisible();
    expect(vi.mocked(explorerClient.snapshotWindow).mock.lastCall?.[3]).toMatchObject({
      filterQuery: 'b', sortKey: 'size', sortDesc: false,
    });
  });

  it('EXP-44 never publishes a stale count inherited by a continuation', async () => {
    const scan = vi.mocked(explorerClient.snapshotOpen).getMockImplementation()!;
    vi.mocked(explorerClient.snapshotOpen).mockImplementationOnce(async (args) => {
      const result = await scan(args);
      return { ...result, meta: { ...result.meta, status: 'truncated', can_continue: true } };
    });
    const { container } = await mount();
    const input = screen.getByTestId('explorer-filter-input');
    fireEvent.change(input, { target: { value: 'b' } });
    await waitFor(() => expect(screen.getAllByTestId('explorer-item')).toHaveLength(1));
    disk['file:///D:/x/'] = ['a.txt', 'b.txt', 'bb.txt', 'c.txt'].map(file);
    vi.spyOn(explorerClient, 'snapshotContinue').mockImplementationOnce(async () =>
      (await scan({ uri: 'file:///D:/x/', viewId: 'more', generation: 2, filterQuery: 'b z*' })).meta);
    const read = vi.mocked(explorerClient.snapshotWindow).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(explorerClient.snapshotWindow).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return read(...args);
    });
    fireEvent.click(screen.getByText('Load more'));
    await waitFor(() => expect(release).toBeTypeOf('function'));
    expect(container.querySelector('.ov-statusbar')).not.toHaveTextContent('Showing 0');
    await act(async () => release());
    expect(container.querySelector('.ov-statusbar')).toHaveTextContent('Showing 2 of 4');
    expect(row('bb.txt')).toBeVisible();
    expect(input).toHaveValue('b');
  });

  it('typing goes to names, the same letter walks on, and nothing is filtered', async () => {
    disk['file:///D:/x/'] = ['alpha.txt', 'beta.txt', 'bravo.txt', 'gamma.txt'].map(file);
    await mount();
    const list = screen.getByTestId('explorer-list');
    list.focus();
    const press = (key: string) => fireEvent.keyDown(list, { key });
    press('a');
    await waitFor(() => expect(selectedNames()).toEqual(['alpha.txt']));
    await sleep(950);
    press('b');
    await waitFor(() => expect(selectedNames()).toEqual(['beta.txt']));
    press('b');
    await waitFor(() => expect(selectedNames()).toEqual(['bravo.txt']));
    await sleep(950);
    press('B'); press('e');
    await waitFor(() => expect(selectedNames()).toEqual(['beta.txt']));
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(4);
    expect(screen.getByTestId('explorer-filter-input')).toHaveValue('');
  });

  it('goes to a pasted system path without ever holding it', async () => {
    const onNavigate = vi.fn();
    await mount({ onNavigate });
    const paste = vi.spyOn(systemClient, 'pastedLocation').mockResolvedValue('file:///D:/work/plan.txt');
    fireEvent.keyDown(screen.getByTestId('explorer-list'), { key: 'l', ctrlKey: true });
    const input = await screen.findByTestId('explorer-address-input');
    fireEvent.paste(input, { clipboardData: { getData: () => '"D:\\work\\plan.txt"' } });
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('dir-t', 'file:///D:/work/'));
    expect(input).toHaveValue('');
    const pasteFromMenu = async () => {
      fireEvent.contextMenu(screen.getByTestId('explorer-list'));
      fireEvent.click(await screen.findByTestId('explorer-folder-paste_path'));
    };
    paste.mockResolvedValue('file:///D:/x/c.txt');
    await pasteFromMenu();
    await waitFor(() => expect(selectedNames()).toEqual(['c.txt']));
    paste.mockResolvedValue(null);
    await pasteFromMenu();
    expect(await screen.findByRole('alert')).toHaveTextContent('no path');
  });

  it('opens a pasted file that a folder too large to list leaves out, and says when there is none', async () => {
    const onOpenDocument = vi.fn().mockResolvedValue(true);
    const onNavigate = vi.fn();
    const { go } = await mount({ onOpenDocument, onNavigate });
    const lookup = vi.spyOn(explorerClient, 'lookup').mockImplementation(async (uri, name) =>
      name.startsWith('unlisted') ? { found: true, item: { ...file(name), uri: `${uri}${name}` } } : { found: false, item: null });
    const paste = vi.spyOn(systemClient, 'pastedLocation').mockResolvedValue('file:///D:/x/unlisted.txt');
    const pasteFromMenu = async () => {
      fireEvent.contextMenu(screen.getByTestId('explorer-list'));
      fireEvent.click(await screen.findByTestId('explorer-folder-paste_path'));
    };
    await pasteFromMenu();
    await waitFor(() => expect(onOpenDocument).toHaveBeenCalledWith(
      'file:///D:/x/unlisted.txt', { viewId: 'dir-t', uri: 'file:///D:/x/' }));
    expect(screen.queryByRole('alert')).toBeNull();

    // The same on arriving from another folder.
    disk['file:///D:/y/'] = [file('listed.txt')];
    paste.mockResolvedValue('file:///D:/y/unlisted-too.txt');
    await pasteFromMenu();
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('dir-t', 'file:///D:/y/'));
    await go('file:///D:/y/');
    await waitFor(() => expect(onOpenDocument).toHaveBeenLastCalledWith(
      'file:///D:/y/unlisted-too.txt', { viewId: 'dir-t', uri: 'file:///D:/y/' }));

    // A listed file is only selected.
    lookup.mockClear();
    paste.mockResolvedValue('file:///D:/y/listed.txt');
    await pasteFromMenu();
    await waitFor(() => expect(selectedNames()).toEqual(['listed.txt']));
    expect(lookup).not.toHaveBeenCalled();
    expect(onOpenDocument).toHaveBeenCalledTimes(2);

    paste.mockResolvedValue('file:///D:/y/deleted.txt');
    await pasteFromMenu();
    expect(await screen.findByRole('alert')).toHaveTextContent('no path');
    expect(onOpenDocument).toHaveBeenCalledTimes(2);
  });

  it('column widths can be changed by keyboard and are remembered', async () => {
    await mount();
    fireEvent.keyDown(screen.getByTestId('explorer-resize-modified'), { key: 'ArrowLeft' });
    await waitFor(() => expect(saved.at(-1)).toMatchObject({ layout: { columnWidths: { modified: 156, kind: 80, size: 96 } } }));
  });

  it('EXP-58 keeps a pending collection action bound to the original snapshot across navigation', async () => {
    disk['file:///D:/y/'] = [file('b.txt')];
    const { go } = await mount();
    const resolve = vi.mocked(explorerClient.snapshotResolve);
    const lookup = resolve.getMockImplementation()!;
    let resume!: () => void;
    const pending = new Promise<void>(done => { resume = done; });
    fireEvent.contextMenu(row('b.txt'));
    resolve.mockImplementationOnce(async (...args) => {
      await pending;
      return lookup(...args);
    });
    fireEvent.click(await screen.findByTestId('explorer-context-collect'));
    await go('file:///D:/y/');
    await act(async () => resume());
    expect(getCollection()).toMatchObject([{ uri: 'file:///D:/x/b.txt', dirUri: 'file:///D:/x/' }]);
  });

  it('EXP-57 reports host failures without exposing errors and ignores late failures after navigation', async () => {
    const { go } = await mount();
    const reveal = vi.spyOn(systemClient, 'revealInFileManager').mockRejectedValue(new Error('sensitive detail'));
    fireEvent.contextMenu(row('b.txt'));
    const menu = await screen.findByTestId('explorer-context-menu');
    const moreTrigger = menu.querySelector('button[aria-haspopup="menu"]');
    if (moreTrigger) fireEvent.click(moreTrigger);
    fireEvent.click(await screen.findByTestId('explorer-context-reveal'));
    const notice = await screen.findByTestId('explorer-system-error');
    expect(reveal).toHaveBeenCalledWith('file:///D:/x/b.txt');
    expect(notice).not.toHaveTextContent('sensitive detail');
    fireEvent.click(notice.querySelector('button')!);
    expect(notice).not.toBeInTheDocument();
    let fail!: () => void;
    const copy = vi.spyOn(systemClient, 'copySystemPath').mockImplementation(() =>
      new Promise((_, reject) => { fail = reject; }));
    fireEvent.contextMenu(screen.getByTestId('explorer-list'));
    fireEvent.click(await screen.findByTestId('explorer-folder-copy_path'));
    expect(copy).toHaveBeenCalledWith('file:///D:/x/');
    await go('file:///D:/y/');
    await act(async () => fail());
    expect(screen.queryByTestId('explorer-system-error')).toBeNull();
  });

  it('EXP-57 offers an explicit system fallback when opening a local folder fails', async () => {
    vi.mocked(explorerClient.snapshotOpen).mockRejectedValue(new Error('offline'));
    const reveal = vi.spyOn(systemClient, 'revealInFileManager').mockResolvedValue(undefined);
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(<I18nextProvider i18n={i18n}>
      <ExplorerView viewId="unavailable" uri="file:///D:/lost/" locale="en" onNavigate={vi.fn()} onOpenDocument={vi.fn()} />
    </I18nextProvider>);
    const fallback = await screen.findByTestId('explorer-error-reveal');
    expect(reveal).not.toHaveBeenCalled();
    fireEvent.click(fallback);
    expect(reveal).toHaveBeenCalledWith('file:///D:/lost/');
  });

  it('offers the default app for files and folder actions on the empty area', async () => {
    const onOpenWithDefaultApp = vi.fn();
    await mount({ onOpenWithDefaultApp });
    fireEvent.contextMenu(row('b.txt'));
    fireEvent.click(await screen.findByTestId('explorer-context-open_default'));
    await waitFor(() => expect(onOpenWithDefaultApp).toHaveBeenCalledWith('file:///D:/x/b.txt'));
    const scans = folderScans();
    fireEvent.contextMenu(screen.getByTestId('explorer-list'));
    fireEvent.click(await screen.findByTestId('explorer-folder-refresh'));
    await waitFor(() => expect(folderScans()).toBe(scans + 1));
  });
});

describe('EXP-37 search takes the list', () => {
  const hit = (name: string, dir: string) => ({
    dir_uri: dir, item: { ...file(name), uri: `${dir}${name}` },
  });
  beforeEach(() => {
    vi.spyOn(explorerClient, 'searchStart').mockResolvedValue({ search_id: 5, root_uri: 'file:///D:/x/' });
    vi.spyOn(explorerClient, 'searchCancel').mockResolvedValue(undefined);
    vi.spyOn(explorerClient, 'searchStep').mockResolvedValue({
      search_id: 5, hits: [hit('a.txt', 'file:///D:/x/'), hit('deep.txt', 'file:///D:/x/R%26D/year%202026/')],
      dirs_scanned: 3, examined: 9, matched: 2, skipped: 0, done: true, complete: true, cancelled: false,
    });
  });
  const search = async () => {
    fireEvent.change(screen.getByTestId('explorer-filter-input'), { target: { value: 'txt' } });
    fireEvent.click(screen.getByTestId('explorer-recursive-toggle'));
    await waitFor(() => expect(screen.getAllByTestId('explorer-search-hit')).toHaveLength(2));
  };
  const picked = () => screen.getAllByTestId('explorer-search-hit').findIndex((el) => el.getAttribute('aria-selected') === 'true');

  it.each(['complete', 'stopped', 'incomplete', 'failed'] as const)(
    'EXP-39 reports zero hits only for a fully searched scope (%s)',
    async (outcome) => {
      await mount();
      if (outcome === 'failed') vi.mocked(explorerClient.searchStep).mockRejectedValueOnce(new Error('read'));
      else vi.mocked(explorerClient.searchStep).mockResolvedValueOnce({
        search_id: 5, hits: [], dirs_scanned: 1, examined: 4, matched: 0, skipped: 0,
        done: true, complete: outcome === 'complete', cancelled: false,
      });
      fireEvent.change(screen.getByTestId('explorer-filter-input'), { target: { value: 'txt' } });
      fireEvent.click(screen.getByTestId('explorer-recursive-toggle'));
      const panel = screen.getByTestId('explorer-search-results');
      expect(panel).not.toHaveTextContent('No matching items');
      if (outcome === 'stopped') fireEvent.click(screen.getByTestId('explorer-search-stop'));
      await waitFor(() => expect(screen.queryByTestId('explorer-search-stop')).toBeNull());
      if (outcome === 'complete') expect(panel).toHaveTextContent('No matching items');
      else {
        expect(panel).toHaveTextContent(outcome === 'stopped' ? 'Stopped' : 'Incomplete');
        expect(panel).not.toHaveTextContent('No matching items');
      }
    },
  );

  it.each([1, 200, 2000, 10000])('EXP-52 renders a bounded window of %i hits and opens the last hit by keyboard', async count => {
    const onOpenDocument = vi.fn();
    await mount({ onOpenDocument });
    const hits = Array.from({ length: count }, (_, i) => hit(`match-${i}.txt`, 'file:///D:/x/'));
    vi.mocked(explorerClient.searchStep).mockResolvedValueOnce({
      search_id: 5, hits, dirs_scanned: 1, examined: count, matched: count, skipped: 0,
      done: true, complete: true, cancelled: false,
    });
    fireEvent.change(screen.getByTestId('explorer-filter-input'), { target: { value: 'txt' } });
    fireEvent.click(screen.getByTestId('explorer-recursive-toggle'));
    await screen.findAllByTestId('explorer-search-hit');
    const results = screen.getByRole('listbox');
    const rows = () => screen.getAllByTestId('explorer-search-hit');
    expect(rows().length).toBeLessThan(60);
    fireEvent.keyDown(results, { key: 'End' });
    expect(rows().at(-1)).toHaveAttribute('aria-posinset', String(count));
    expect(rows().at(-1)).toHaveAttribute('aria-selected', 'true');
    expect(results.getAttribute('aria-activedescendant')).toBe(rows().at(-1)?.id);
    if (count > 1) {
      fireEvent.scroll(results, { target: { scrollTop: 0 } });
      expect(rows()[0]).toHaveAttribute('aria-posinset', '1');
      expect(results).not.toHaveAttribute('aria-activedescendant');
      fireEvent.keyDown(results, { key: 'Home' });
      fireEvent.keyDown(results, { key: 'End' });
      expect(rows().length).toBeLessThan(60);
    }
    fireEvent.keyDown(results, { key: 'Enter' });
    await waitFor(() => expect(onOpenDocument.mock.calls[0]?.[0]).toBe(hits[count - 1].item.uri));
  });

  it('replaces the rows, says where each hit is, and is driven by keys', async () => {
    const onOpenDocument = vi.fn();
    await mount({ onOpenDocument });
    await search();
    expect(screen.queryByTestId('explorer-list')).toBeNull();
    expect(screen.getAllByTestId('explorer-search-hit')[1]).toHaveTextContent('x › R&D › year 2026');
    fireEvent.keyDown(screen.getByTestId('explorer-filter-input'), { key: 'ArrowDown' });
    expect(picked()).toBe(0);
    const results = screen.getByRole('listbox');
    fireEvent.keyDown(results, { key: 'ArrowDown' });
    fireEvent.keyDown(results, { key: 'ArrowDown' });
    expect(picked()).toBe(1);
    expect(screen.getByTestId('explorer-preview')).toHaveTextContent('deep.txt');
    fireEvent.keyDown(results, { key: 'Enter' });
    await waitFor(() => expect(onOpenDocument.mock.calls[0][0]).toBe('file:///D:/x/R%26D/year%202026/deep.txt'));
    fireEvent.click(screen.getByTestId('explorer-recursive-toggle'));
    expect(await screen.findByTestId('explorer-list')).toBeTruthy();
  });

  it('acts on the hit from the menu and does not start over when the folder changes', async () => {
    await mount();
    fireEvent.click(row('a.txt'));
    await search();
    fireEvent.contextMenu(screen.getAllByTestId('explorer-search-hit')[1]);
    fireEvent.click(await screen.findByTestId('explorer-context-collect'));
    await waitFor(() => expect(getCollection()).toMatchObject([{ name: 'deep.txt', dirUri: 'file:///D:/x/R%26D/year%202026/' }]));
    fireEvent.click(screen.getByTestId('explorer-refresh-now'));
    await waitFor(() => expect(screen.getByTestId('explorer-auto-refresh')).toHaveTextContent('Updated'));
    expect(explorerClient.searchStart).toHaveBeenCalledTimes(1);
  });

  it('EXP-41 scopes counts, compare and Ctrl+A to the visible list and restores the folder selection', async () => {
    const { container } = await mount({ onCompareSelected: vi.fn() });
    const status = () => container.querySelector('.ov-statusbar');
    fireEvent.click(row('a.txt'));
    fireEvent.click(row('b.txt'), { ctrlKey: true });
    expect(status()).toHaveTextContent('2 selected');
    expect(screen.getByTestId('explorer-compare-selected')).toBeVisible();
    await search();
    expect(status()).toHaveTextContent('Showing 2 of 2');
    expect(status()).toHaveTextContent('0 selected');
    expect(screen.queryByTestId('explorer-compare-selected')).toBeNull();
    fireEvent.click(screen.getAllByTestId('explorer-search-hit')[1]);
    expect(status()).toHaveTextContent('1 selected');
    expect(status()).toHaveTextContent('known size 1');
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'a', ctrlKey: true });
    await sleep(20);
    expect(picked()).toBe(1);
    fireEvent.click(screen.getByTestId('explorer-recursive-toggle'));
    expect(status()).toHaveTextContent('Showing 3 of 3');
    expect(selectedNames()).toEqual(['a.txt', 'b.txt']);
    expect(status()).toHaveTextContent('2 selected');
    expect(screen.getByTestId('explorer-compare-selected')).toBeVisible();
  });

  it('EXP-41 reports partial hits, unknown sizes and clears the old menu on a new query', async () => {
    const { container } = await mount();
    const folder = hit('data', 'file:///D:/x/sub/');
    vi.mocked(explorerClient.searchStep).mockResolvedValueOnce({
      search_id: 5, hits: [{ ...folder, item: { ...folder.item, kind: 'directory', size_bytes: null } }],
      dirs_scanned: 2, examined: 9, matched: 1, skipped: 1, done: true, complete: false, cancelled: false,
    });
    const input = screen.getByTestId('explorer-filter-input');
    fireEvent.change(input, { target: { value: 'data' } });
    fireEvent.click(screen.getByTestId('explorer-recursive-toggle'));
    fireEvent.contextMenu(await screen.findByTestId('explorer-search-hit'));
    const status = container.querySelector('.ov-statusbar');
    expect(status).toHaveTextContent('Incomplete');
    expect(status).toHaveTextContent('1 unknown size');
    expect(status).not.toHaveTextContent('known size 0');
    expect(screen.getByTestId('explorer-context-menu')).toBeVisible();
    fireEvent.change(input, { target: { value: 'new' } });
    expect(screen.queryByTestId('explorer-context-menu')).toBeNull();
    expect(status).toHaveTextContent('0 selected');
  });

  it('withholds the columns view and opens a folder saved with it as a list', async () => {
    vi.mocked(systemClient.prefsGet).mockResolvedValue({
      global: { viewMode: 'columns', density: 'detailed', sortKey: 'name', sortDesc: false, showHidden: true }, perDirectory: {},
    });
    await mount();
    expect(screen.queryByTestId('explorer-view-columns')).toBeNull();
    expect(screen.getByTestId('explorer-list')).toBeTruthy();
  });
});

describe('EXP-67 choices made in several places', () => {
  type Saved = DisplayPrefsStore;
  const last = () => saved.at(-1) as unknown as Saved;

  it('adds one change to what another pane saved meanwhile', async () => {
    await mount();
    const elsewhere = parseDisplayPrefsStore({
      global: { viewMode: 'list', density: 'compact', sortKey: 'size', sortDesc: true, showHidden: false },
      perDirectory: { 'file:///D:/other/': { viewMode: 'grid' } },
      layout: { previewWidthPct: 40, columnWidths: { modified: 200 } },
    });
    saved.push(elsewhere as never);
    fireEvent.click(screen.getByRole('button', { name: /^Name/ }));
    await waitFor(() => expect(last().global.sortKey).toBe('name'));
    expect(last().global).toEqual({ ...elsewhere.global, sortKey: 'name', sortDesc: false });
    expect(last().perDirectory).toEqual(elsewhere.perDirectory);

    fireEvent.click(screen.getByTestId('explorer-toggle-preview'));
    await waitFor(() => expect(last().layout.previewHidden).toBe(true));
    expect(last().layout).toEqual({ ...elsewhere.layout, previewHidden: true });
  });

  it('shows a choice in the next folder even while it is still being saved', async () => {
    disk['file:///D:/y/'] = [file('other.txt')];
    const { go } = await mount();
    const save = vi.mocked(systemClient.prefsSet).getMockImplementation()!;
    vi.mocked(systemClient.prefsSet).mockImplementationOnce(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return save(...args);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Size' }));
    await go('file:///D:/y/');
    await waitFor(() => expect(vi.mocked(explorerClient.snapshotWindow).mock.calls.at(-1)?.[3])
      .toMatchObject({ sortKey: 'size', sortDesc: false }));
  });

  it('writes nothing over saved choices it cannot read', async () => {
    await mount();
    vi.mocked(systemClient.prefsGet).mockRejectedValue(new Error('locked'));
    fireEvent.click(screen.getByRole('button', { name: /^Name/ }));
    await sleep(30);
    expect(saved).toEqual([]);
  });

  it('drops the oldest folders before the store would refuse the value', () => {
    const own = { ...DEFAULT_DISPLAY_PREFS, viewMode: 'grid' as const };
    const uriOf = (i: number) => `file:///D:/${encodeURIComponent('很长的资料目录名称'.repeat(6))}/${i}/`;
    let store = parseDisplayPrefsStore(null);
    for (let i = 0; i < 190; i += 1) store = withDisplayPrefs(store, 'directory', uriOf(i), own);
    expect(new TextEncoder().encode(JSON.stringify(store)).length).toBeLessThan(64 * 1024);
    const kept = Object.keys(store.perDirectory);
    expect(kept.length).toBeGreaterThan(50);
    expect(kept.at(-1)).toBe(uriOf(189));
    // Changing the oldest surviving folder again makes it the newest.
    store = withDisplayPrefs(store, 'directory', kept[0], { ...own, density: 'compact' });
    store = withDisplayPrefs(store, 'directory', uriOf(500), own);
    expect(store.perDirectory[kept[0]]?.density).toBe('compact');
  });

  it('opens the menu of the current row from the keyboard, and of the folder by pointer', async () => {
    await mount();
    const keyboardMenu = (target: Element) => {
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: -1 });
      fireEvent(target, event);
      return event;
    };
    const list = screen.getByTestId('explorer-list');
    fireEvent.click(row('b.txt'));
    expect(keyboardMenu(list).defaultPrevented).toBe(true);
    fireEvent.click(await screen.findByTestId('explorer-context-properties'));
    expect(await screen.findByTestId('explorer-properties')).toHaveTextContent('b.txt');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    fireEvent.contextMenu(list);
    expect(await screen.findByText('Paste path and go')).toBeVisible();
    expect(screen.queryByTestId('explorer-context-properties')).toBeNull();
  });

  it('reports items the full collection left out', async () => {
    addToCollection(Array.from({ length: 499 }, (_, i) => ({
      uri: `file:///D:/z/${i}.txt`, name: `${i}.txt`, dirUri: 'file:///D:/z/',
    })));
    await mount();
    fireEvent.click(row('a.txt'));
    fireEvent.click(row('b.txt'), { ctrlKey: true });
    fireEvent.contextMenu(row('b.txt'));
    fireEvent.click(await screen.findByTestId('explorer-context-collect'));
    expect(await screen.findByTestId('explorer-collection-full')).toHaveTextContent('500');
    expect(getCollection()).toHaveLength(500);
  });
});

describe('EXP-33 defects found in daily use', () => {
  it('a saved order survives a scan that finishes after the preference is read', async () => {
    scanDelay = 30;
    await mount();
    const lastWindow = vi.mocked(explorerClient.snapshotWindow).mock.calls.at(-1)?.[3];
    expect(lastWindow).toMatchObject({ sortKey: 'modified', sortDesc: true });
    // Opening a folder is not an edit: nothing is written back.
    expect(saved).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Size' }));
    await waitFor(() => expect(saved.at(-1)?.global).toMatchObject({ sortKey: 'size', sortDesc: false }));
  });

  it('a slow disk keeps the list and says so; only a real answer takes it down', async () => {
    await mount();
    let answer!: (value: { valid: boolean; changed: boolean; volume_generation: number }) => void;
    vi.mocked(explorerClient.snapshotRevalidate).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent(window, new Event('focus'));
    await sleep(1100);
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(3);
    expect(screen.getByTestId('explorer-slow-check')).toBeTruthy();
    await act(async () => { answer({ valid: true, changed: false, volume_generation: 0 }); });
    await waitFor(() => expect(screen.queryByTestId('explorer-slow-check')).toBeNull());
    expect(screen.getAllByTestId('explorer-item')).toHaveLength(3);
    fireEvent(window, new Event('focus'));
    await sleep(0);
    await act(async () => { answer({ valid: false, changed: false, volume_generation: 0 }); });
    await waitFor(() => expect(screen.queryAllByTestId('explorer-item')).toHaveLength(0));
  });

  it('collecting from the menu takes the row it opened on, or the selection when that row is part of it', async () => {
    await mount();
    const collect = async (name: string) => {
      fireEvent.contextMenu(row(name));
      fireEvent.click(await screen.findByTestId('explorer-context-collect'));
    };
    fireEvent.click(row('a.txt'));
    await collect('c.txt');
    await waitFor(() => expect(getCollection().map((entry) => entry.name)).toEqual(['c.txt']));
    fireEvent.click(row('a.txt'));
    fireEvent.click(row('b.txt'), { ctrlKey: true });
    await collect('b.txt');
    await waitFor(() => expect(getCollection().map((entry) => entry.name).sort()).toEqual(['a.txt', 'b.txt', 'c.txt']));
  });

  it('EXP-68 rows carry no icon buttons and every toolbar icon says what it does', async () => {
    const { container } = await mount();
    for (const item of screen.getAllByTestId('explorer-item')) expect(item.querySelector('button')).toBeNull();
    const toolbar = container.querySelector('.ov-explorer-toolbar')!;
    const unnamed = () => [...toolbar.querySelectorAll('button')]
      .filter((button) => !button.textContent?.trim() && !button.title);
    expect(unnamed()).toEqual([]);
    expect(screen.getByTestId('explorer-siblings-file:///D:/x/')).toHaveAttribute('title', 'Switch to a sibling folder');
    expect(screen.getAllByRole('button', { name: 'Refresh' })).toHaveLength(1);
    fireEvent.keyDown(screen.getByTestId('explorer-list'), { key: 'l', ctrlKey: true });
    await screen.findByTestId('explorer-address-input');
    expect(unnamed()).toEqual([]);
  });

  it('the first arrow press selects the first row, in the list and from the filter', async () => {
    await mount();
    const list = screen.getByTestId('explorer-list');
    list.focus();
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    await waitFor(() => expect(selectedNames()).toEqual(['a.txt']));
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    await waitFor(() => expect(selectedNames()).toEqual(['b.txt']));
    const input = screen.getByTestId('explorer-filter-input');
    fireEvent.change(input, { target: { value: 'c' } });
    await waitFor(() => expect(selectedNames()).toEqual([]));
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    await waitFor(() => expect(selectedNames()).toEqual(['c.txt']));
  });

  it('the update time belongs to the folder it was about', async () => {
    disk['file:///D:/y/'] = [file('y.txt')];
    const { go } = await mount();
    vi.mocked(explorerClient.snapshotRevalidate).mockResolvedValue({ valid: true, changed: true, volume_generation: 0 });
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(screen.getByTestId('explorer-auto-refresh')).toHaveTextContent('Updated'));
    await go('file:///D:/y/');
    expect(row('y.txt')).toBeTruthy();
    expect(screen.getByTestId('explorer-auto-refresh')).not.toHaveTextContent('Updated');
  });

  it('a filter drops rows it hides from the selection and brings them back when cleared', async () => {
    await mount();
    fireEvent.click(row('a.txt'));
    fireEvent.click(row('b.txt'), { ctrlKey: true });
    const input = screen.getByTestId('explorer-filter-input');
    fireEvent.change(input, { target: { value: 'b' } });
    await waitFor(() => expect(screen.getByText(/1 selected/)).toBeTruthy());
    fireEvent.change(input, { target: { value: '' } });
    await waitFor(() => expect(selectedNames()).toEqual(['a.txt', 'b.txt']));
    fireEvent.change(input, { target: { value: 'c' } });
    await waitFor(() => expect(screen.getByText(/0 selected/)).toBeTruthy());
    fireEvent.change(input, { target: { value: '' } });
    await waitFor(() => expect(selectedNames()).toEqual(['a.txt', 'b.txt']));
  });

  it('a typed day is the local day the list shows', () => {
    const start = new Date(2026, 11, 23).getTime() / 1000;
    const end = new Date(2026, 11, 24).getTime() / 1000;
    expect(engineFilterQuery('report modified:>=2026-12-23')).toBe(`report modified:>=@${start},${end}`);
    expect(engineFilterQuery('date:2026-12-23')).toBe(`modified:@${start},${end}`);
    // Quoted text and everything else stays literal.
    expect(engineFilterQuery('"modified:2026-12-23" *.pdf')).toBe('"modified:2026-12-23" *.pdf');
  });

  it('ends a day that starts at 01:00 at the next local midnight (D1)', () => {
    vi.stubEnv('TZ', 'America/Santiago');
    try {
      const start = Date.UTC(2026, 8, 6, 4) / 1000;
      const next = Date.UTC(2026, 8, 7, 3) / 1000;
      expect(new Date(start * 1000).getHours()).toBe(1);
      expect(engineFilterQuery('modified:2026-09-06')).toBe(`modified:@${start},${next}`);
      expect(engineFilterQuery('date:2026-09-07')).toBe(`modified:@${next},${next + 86400}`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a day the calendar does not have is reported, not moved to another day (D1)', () => {
    for (const token of ['modified:2026-02-29', 'date:2026-04-31', 'modified:2026-13-01', 'modified:>=2026-01-00', 'date:2100-02-29']) {
      expect(parseFilterQuery(token), token).toMatchObject({ conditions: [], invalid: [token] });
      expect(engineFilterQuery(`a ${token}`)).toBe(`a ${token}`);
    }
    for (const [token, y, m, d] of [
      ['modified:2024-02-29', 2024, 1, 29], ['date:2026-12-31', 2026, 11, 31],
      // Clock changes in Europe and the US: a day may last 23 or 25 hours.
      ['modified:2026-03-29', 2026, 2, 29], ['modified:2026-11-01', 2026, 10, 1],
    ] as const) {
      expect(parseFilterQuery(token).invalid, token).toEqual([]);
      const [start, end] = [new Date(y, m, d), new Date(y, m, d + 1)].map((x) => x.getTime() / 1000);
      expect(engineFilterQuery(token)).toBe(`modified:@${start},${end}`);
    }
    expect(engineFilterQuery('"modified:2026-02-29"')).toBe('"modified:2026-02-29"');
  });
});
