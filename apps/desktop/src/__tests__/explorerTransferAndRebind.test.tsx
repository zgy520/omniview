import { cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import {
  canDropExplorerItems,
  clearFileClipboard,
  cutUriKeySet,
  EXPLORER_DRAG_MIME,
  getFileClipboard,
  setActiveExplorerDrag,
  setFileClipboard,
} from '../components/explorer/fileClipboard';
import { ExplorerView } from '../components/explorer/ExplorerView';
import { explorerClient } from '../services/explorerClient';
import { publishFileOpProgress } from '../services/resourceMutationBus';
import { systemClient } from '../services/systemClient';
import { useAppStore } from '../store/appStore';
import { setActiveKeyMode } from '../utils/shortcut';
import type { ExplorerItem } from '../generated/core';

vi.mock('../services/explorerClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/explorerClient')>();
  return {
    explorerClient: {
      ...actual.explorerClient,
      locations: vi.fn(),
      snapshotOpen: vi.fn(),
      snapshotWindow: vi.fn(),
      snapshotResolve: vi.fn(),
      snapshotLocate: vi.fn(),
      snapshotClose: vi.fn(),
      snapshotContinue: vi.fn(),
      snapshotRevalidate: vi.fn(),
      lookup: vi.fn(),
      cancel: vi.fn(),
      searchStart: vi.fn(),
      searchStep: vi.fn(),
      searchCancel: vi.fn(),
      createFile: vi.fn(),
      createDir: vi.fn(),
      rename: vi.fn(),
      deleteEntries: vi.fn(),
      transferEntries: vi.fn(),
    },
  };
});

const DIR_URI = 'file:///D:/work/';
const SUB_URI = 'file:///D:/work/sub/';
const SAMPLE_ITEMS: ExplorerItem[] = [
  {
    name: 'alpha.md',
    uri: 'file:///D:/work/alpha.md',
    kind: 'file',
    is_link: false,
    size_bytes: 120,
    modified_at: 1700000000,
    attrs: { hidden: false, system: false, reparse: false, cloud_placeholder: false, offline: false, unknown: false },
    item_index: 0,
  },
  {
    name: 'beta.txt',
    uri: 'file:///D:/work/beta.txt',
    kind: 'file',
    is_link: false,
    size_bytes: 240,
    modified_at: 1700000000,
    attrs: { hidden: false, system: false, reparse: false, cloud_placeholder: false, offline: false, unknown: false },
    item_index: 1,
  },
  {
    name: 'sub',
    uri: SUB_URI,
    kind: 'directory',
    is_link: false,
    size_bytes: null,
    modified_at: 1700000000,
    attrs: { hidden: false, system: false, reparse: false, cloud_placeholder: false, offline: false, unknown: false },
    item_index: 2,
  },
];

function setupMocks() {
  vi.mocked(explorerClient.locations).mockResolvedValue({
    locations: [],
    volumes: [],
    volume_generation: 1,
  });
  vi.mocked(explorerClient.snapshotOpen).mockResolvedValue({
    requestId: 1,
    meta: {
      snapshot_id: 77,
      uri: DIR_URI,
      status: 'complete',
      total_known: SAMPLE_ITEMS.length,
      examined: SAMPLE_ITEMS.length,
      skipped: 0,
      can_continue: false,
      bytes_estimate: 512,
      view_total: SAMPLE_ITEMS.length,
      sort_state: 'stable',
      sort_key: 'name',
      sort_desc: false,
    },
  });
  vi.mocked(explorerClient.snapshotWindow).mockResolvedValue({
    snapshot_id: 77,
    offset: 0,
    total_known: SAMPLE_ITEMS.length,
    view_total: SAMPLE_ITEMS.length,
    status: 'complete',
    sort_state: 'stable',
    items: SAMPLE_ITEMS,
  });
  vi.mocked(explorerClient.snapshotClose).mockResolvedValue(undefined);
  vi.mocked(explorerClient.snapshotRevalidate).mockResolvedValue({
    valid: true,
    volume_generation: 1,
    changed: false,
  });
  vi.mocked(explorerClient.snapshotLocate).mockResolvedValue({
    index: 0,
    view_total: SAMPLE_ITEMS.length,
    sort_state: 'stable',
  });
  vi.mocked(explorerClient.cancel).mockResolvedValue(undefined);
}

async function renderExplorer(locale = 'en', uri = DIR_URI) {
  const instance = await initI18nWithManifest(undefined, undefined, locale);
  applyLocaleToDocument(defaultManifest, locale);
  return render(
    <I18nextProvider i18n={instance}>
      <ExplorerView
        viewId="exp-p203"
        uri={uri}
        locale={locale}
        isFocusedPane={true}
        onNavigate={vi.fn()}
        onOpenDocument={vi.fn()}
      />
    </I18nextProvider>,
  );
}

function makeDataTransfer() {
  const store = new Map<string, string>();
  return {
    effectAllowed: 'all',
    dropEffect: 'none',
    get types() {
      return Array.from(store.keys());
    },
    setData: (type: string, value: string) => {
      store.set(type, value);
    },
    getData: (type: string) => store.get(type) ?? '',
  };
}

describe('P2-03 fileClipboard & canDropExplorerItems unit tests', () => {
  afterEach(() => {
    clearFileClipboard();
    setActiveExplorerDrag(null);
  });

  it('tracks cut/copy clipboard state and builds normalized cut key set', () => {
    expect(getFileClipboard()).toBeNull();
    setFileClipboard({
      mode: 'cut',
      uris: ['file:///D:/work/alpha.md'],
      names: ['alpha.md'],
      sourceDirUri: DIR_URI,
    });
    expect(getFileClipboard()?.mode).toBe('cut');
    expect(cutUriKeySet(getFileClipboard()).has('file:///d:/work/alpha.md')).toBe(true);

    setFileClipboard({
      mode: 'copy',
      uris: ['file:///D:/work/alpha.md'],
      names: ['alpha.md'],
      sourceDirUri: DIR_URI,
    });
    expect(cutUriKeySet(getFileClipboard()).size).toBe(0);

    clearFileClipboard();
    expect(getFileClipboard()).toBeNull();
  });

  it('guards against cycles, non-writable roots, and same-dir moves while allowing same-dir copy', () => {
    const dirPayload = {
      uris: ['file:///D:/work/sub/'],
      names: ['sub'],
      sourceDirUri: DIR_URI,
    };
    expect(canDropExplorerItems(dirPayload, 'file:///D:/work/sub/', 'move')).toBe(false);
    expect(canDropExplorerItems(dirPayload, 'file:///D:/work/sub/deep/', 'move')).toBe(false);
    expect(canDropExplorerItems(dirPayload, 'file:///D:/work/sub/deep/', 'copy')).toBe(false);
    expect(canDropExplorerItems(dirPayload, 'disk://volumes/', 'move')).toBe(false);
    expect(canDropExplorerItems(dirPayload, DIR_URI, 'move')).toBe(false);
    expect(canDropExplorerItems(dirPayload, DIR_URI, 'copy')).toBe(true);
    expect(canDropExplorerItems(dirPayload, 'file:///D:/other/', 'move')).toBe(true);
  });
});

describe('P2-03 appStore.applyResourceMutation unit tests', () => {
  const initialState = useAppStore.getState();

  beforeEach(() => {
    useAppStore.setState({
      tabs: [],
      directoryTabs: [],
      pinnedDocIds: [],
      pinnedUris: [],
      docSources: {},
      closedTabs: [],
      closedTabUris: [],
      closedDirectoryTabs: [],
      recentFiles: [],
      viewBindings: {},
      viewOrder: [],
      activeDocId: null,
      activeDirectoryViewId: null,
      secondaryDocId: null,
      secondaryDirectoryViewId: null,
      activeViewId: null,
    });
  });

  afterEach(() => {
    useAppStore.setState(initialState);
  });

  it('hot-rebinds open tab, pinnedUris, recentFiles, and closedTabs on direct file rename while preserving reading state', () => {
    const anchor = { kind: 'text_byte_range' as const, start_byte: 42, end_byte: 84, line_hint: 5 };
    useAppStore.setState({
      tabs: [
        {
          doc_id: 10,
          file_id: 'fid-10',
          uri: 'file:///D:/work/alpha.md',
          viewer_kind: 'text',
          capabilities: { read: true, search: true, outline: true, text_extract: true, edit: false, export: false },
          metadata: { title: 'alpha.md', mime_or_ext: 'md', size_bytes: 120 },
          fast_fingerprint: 'fp-10',
          canonical_key: 'ck-10',
          identity_verified: true,
          last_anchor: anchor,
          zoom_scale: 1.5,
          view_state: { scrollTop: 320 },
          open_ms: 8,
        },
      ],
      pinnedDocIds: [10],
      pinnedUris: ['file:///D:/work/alpha.md'],
      closedTabs: [
        { uri: 'file:///D:/work/alpha.md', viewState: null, anchor: null, zoomScale: 1, wasDuplicate: false },
      ],
      closedTabUris: ['file:///D:/work/alpha.md'],
      recentFiles: [
        {
          file_id: 'fid-10',
          local_uri: 'file:///D:/work/alpha.md',
          display_name: 'alpha.md',
          mime_or_ext: 'md',
          file_size: 120,
          last_opened_at: 100,
        },
      ],
    });

    const impact = useAppStore.getState().applyResourceMutation({
      event: 'resource_mutated',
      op_id: 1,
      kind: 'renamed',
      uri: 'file:///D:/work/alpha.md',
      target_uri: 'file:///D:/work/gamma.txt',
      is_dir: false,
      trashed: false,
    });

    expect(impact.updatedDocIds).toEqual([10]);
    const st = useAppStore.getState();
    const tab = st.tabs[0];
    expect(tab.doc_id).toBe(10);
    expect(tab.file_id).toBe('fid-10');
    expect(tab.uri).toBe('file:///D:/work/gamma.txt');
    expect(tab.metadata.title).toBe('gamma.txt');
    expect(tab.metadata.mime_or_ext).toBe('txt');
    expect(tab.last_anchor).toEqual(anchor);
    expect(tab.zoom_scale).toBe(1.5);
    expect(tab.view_state).toEqual({ scrollTop: 320 });
    expect(st.pinnedUris).toEqual(['file:///D:/work/gamma.txt']);
    expect(st.closedTabs[0].uri).toBe('file:///D:/work/gamma.txt');
    expect(st.recentFiles[0].local_uri).toBe('file:///D:/work/gamma.txt');
    expect(st.recentFiles[0].display_name).toBe('gamma.txt');
    expect(st.recentFiles[0].mime_or_ext).toBe('txt');
  });

  it('hot-rebinds descendant tabs, docSources, and directoryTabs on ancestor directory move', () => {
    useAppStore.setState({
      tabs: [
        {
          doc_id: 21,
          file_id: 'fid-21',
          uri: 'file:///D:/work/sub/doc.pdf',
          viewer_kind: 'pdf',
          capabilities: { read: true, search: true, outline: true, text_extract: true, edit: false, export: false },
          metadata: { title: 'doc.pdf', mime_or_ext: 'pdf', size_bytes: 500 },
          fast_fingerprint: 'fp-21',
          canonical_key: null,
          identity_verified: false,
          last_anchor: null,
          zoom_scale: 1.25,
          view_state: { page: 7 },
          open_ms: 12,
        },
      ],
      directoryTabs: [
        { viewId: 'dir-1', uri: 'file:///D:/work/sub/child/', lockedRootUri: 'file:///D:/work/sub/' },
      ],
      docSources: {
        'v-21': { viewId: 'dir-1', uri: 'file:///D:/work/sub/' },
      },
    });

    const impact = useAppStore.getState().applyResourceMutation({
      event: 'resource_mutated',
      op_id: 2,
      kind: 'moved',
      uri: 'file:///D:/work/sub/',
      target_uri: 'file:///D:/archive/sub/',
      is_dir: true,
      trashed: false,
    });

    expect(impact.updatedDocIds).toEqual([21]);
    expect(impact.updatedDirViewIds).toEqual(['dir-1']);
    const st = useAppStore.getState();
    expect(st.tabs[0].uri).toBe('file:///D:/archive/sub/doc.pdf');
    expect(st.tabs[0].view_state).toEqual({ page: 7 });
    expect(st.directoryTabs[0].uri).toBe('file:///D:/archive/sub/child/');
    expect(st.directoryTabs[0].lockedRootUri).toBe('file:///D:/archive/sub/');
    expect(st.docSources['v-21'].uri).toBe('file:///D:/archive/sub/');
  });

  it('never closes open tabs on deletion and reports only live non-preview docIds', () => {
    useAppStore.setState({
      tabs: [
        {
          doc_id: 30,
          file_id: 'fid-30',
          uri: 'file:///D:/work/sub/live.md',
          viewer_kind: 'text',
          capabilities: { read: true, search: true, outline: false, text_extract: true, edit: false, export: false },
          metadata: { title: 'live.md', mime_or_ext: 'md', size_bytes: 10 },
          fast_fingerprint: 'fp',
          canonical_key: null,
          identity_verified: false,
          last_anchor: null,
          zoom_scale: 1,
          view_state: null,
          open_ms: 1,
        },
        {
          doc_id: 31,
          file_id: 'fid-31',
          uri: 'file:///D:/work/sub/preview.md',
          viewer_kind: 'text',
          preview: true,
          capabilities: { read: true, search: true, outline: false, text_extract: true, edit: false, export: false },
          metadata: { title: 'preview.md', mime_or_ext: 'md', size_bytes: 10 },
          fast_fingerprint: 'fp',
          canonical_key: null,
          identity_verified: false,
          last_anchor: null,
          zoom_scale: 1,
          view_state: null,
          open_ms: 1,
        },
        {
          doc_id: -1,
          file_id: 'dormant:file:///D:/work/sub/dormant.md',
          uri: 'file:///D:/work/sub/dormant.md',
          viewer_kind: 'text',
          capabilities: { read: true, search: false, outline: false, text_extract: false, edit: false, export: false },
          metadata: { title: 'dormant.md', mime_or_ext: 'md', size_bytes: 10 },
          fast_fingerprint: '',
          canonical_key: null,
          identity_verified: false,
          last_anchor: null,
          zoom_scale: 1,
          view_state: null,
          open_ms: 0,
        },
      ],
    });

    const impact = useAppStore.getState().applyResourceMutation({
      event: 'resource_mutated',
      op_id: 3,
      kind: 'deleted',
      uri: 'file:///D:/work/sub/',
      target_uri: null,
      is_dir: true,
      trashed: true,
    });

    expect(impact.deletedDocIds).toEqual([30]);
    expect(useAppStore.getState().tabs).toHaveLength(3);
  });
});

describe('P2-03 ExplorerView clipboard, conflict dialog, DnD and progress flows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearFileClipboard();
    setActiveExplorerDrag(null);
    applyLocaleToDocument(defaultManifest, 'en');
    setupMocks();
    setActiveKeyMode('mode:explorer');
  });

  afterEach(() => {
    clearFileClipboard();
    setActiveExplorerDrag(null);
    applyLocaleToDocument(defaultManifest, 'en');
  });

  it('supports context-menu cut dimming, paste into folder, and clearing cut clipboard after paste', async () => {
    vi.mocked(explorerClient.transferEntries).mockResolvedValue({
      status: 'completed',
      completed: [
        {
          src_uri: 'file:///D:/work/alpha.md',
          dest_uri: 'file:///D:/work/sub/alpha.md',
          name: 'alpha.md',
          kind: 'file',
          op_id: 1,
        },
      ],
      skipped: [],
      conflicts: [],
      failed: [],
      op_ids: [1],
    });

    await renderExplorer('en');
    const alphaRow = (await screen.findByText('alpha.md')).closest('[role="option"]')!;
    fireEvent.contextMenu(alphaRow);
    fireEvent.click(await screen.findByTestId('explorer-context-cut'));

    await waitFor(() => {
      expect(alphaRow).toHaveAttribute('data-cut', 'true');
    });

    // The sidebar lists the same folder a moment later.
    const subRow = screen.getAllByText('sub').map((el) => el.closest('[role="option"]')).find(Boolean)!;
    fireEvent.contextMenu(subRow);
    fireEvent.click(await screen.findByTestId('explorer-context-paste_into'));

    await waitFor(() => {
      expect(explorerClient.transferEntries).toHaveBeenCalledWith({
        uris: ['file:///D:/work/alpha.md'],
        destDirUri: SUB_URI,
        mode: 'move',
        policy: 'ask',
        requestId: expect.any(Number),
      });
    });
    await waitFor(() => {
      expect(getFileClipboard()).toBeNull();
    });
  });

  it('dims cut rows and marks the drop folder when rows carry no address, as listings arrive', async () => {
    const names = ['报告 #1 & [终稿] 100%.md', 'sub'];
    const lazy = names.map((name, i) => ({
      ...SAMPLE_ITEMS[i === 0 ? 0 : 2]!, name, uri: null, item_index: i,
    }));
    vi.mocked(explorerClient.snapshotWindow).mockResolvedValue({
      snapshot_id: 77, offset: 0, total_known: 2, view_total: 2, status: 'complete', sort_state: 'stable', items: lazy,
    });
    // The address as the engine spells it.
    const uri = 'file:///D:/work/%E6%8A%A5%E5%91%8A%20%231%20&%20[%E7%BB%88%E7%A8%BF]%20100%25.md';
    vi.mocked(explorerClient.snapshotResolve).mockResolvedValue({ found: true, item: { ...lazy[0]!, uri } });

    await renderExplorer('en');
    const row = (await screen.findByText(names[0]!)).closest('[role="option"]')!;
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByTestId('explorer-context-cut'));
    await waitFor(() => expect(getFileClipboard()?.uris).toEqual([uri]));
    expect(row).toHaveAttribute('data-cut', 'true');

    const folder = screen.getAllByText('sub').map((el) => el.closest('[role="option"]')).find(Boolean)!;
    expect(folder).not.toHaveAttribute('data-cut');
    const dataTransfer = makeDataTransfer();
    fireEvent.dragStart(row, { dataTransfer });
    fireEvent.dragOver(folder, { dataTransfer });
    await waitFor(() => expect(folder).toHaveAttribute('data-drop-target', 'true'));
    expect(row).not.toHaveAttribute('data-drop-target');
  });

  it('supports sequential conflict resolution and apply-to-all batch choice', async () => {
    setFileClipboard({
      mode: 'copy',
      uris: ['file:///D:/work/alpha.md', 'file:///D:/work/beta.txt'],
      names: ['alpha.md', 'beta.txt'],
      sourceDirUri: DIR_URI,
    });
    vi.mocked(explorerClient.transferEntries)
      .mockResolvedValueOnce({
        status: 'conflicts_detected',
        completed: [],
        skipped: [],
        conflicts: [
          { src_uri: 'file:///D:/work/alpha.md', dest_uri: 'file:///D:/work/sub/alpha.md', name: 'alpha.md', src_is_dir: false, dest_is_dir: false },
          { src_uri: 'file:///D:/work/beta.txt', dest_uri: 'file:///D:/work/sub/beta.txt', name: 'beta.txt', src_is_dir: false, dest_is_dir: false },
        ],
        failed: [],
        op_ids: [],
      })
      .mockResolvedValueOnce({
        status: 'completed',
        completed: [
          { src_uri: 'file:///D:/work/alpha.md', dest_uri: 'file:///D:/work/sub/alpha (2).md', name: 'alpha (2).md', kind: 'file', op_id: 2 },
        ],
        skipped: [],
        conflicts: [],
        failed: [],
        op_ids: [2],
      })
      .mockResolvedValueOnce({
        status: 'completed',
        completed: [],
        skipped: ['file:///D:/work/beta.txt'],
        conflicts: [],
        failed: [],
        op_ids: [],
      });

    await renderExplorer('en');
    const subRow = (await screen.findByText('sub')).closest('[role="option"]')!;
    fireEvent.contextMenu(subRow);
    fireEvent.click(await screen.findByTestId('explorer-context-paste_into'));

    const dialog = await screen.findByTestId('explorer-dialog-transfer_conflict');
    expect(dialog.textContent).toContain('alpha.md');
    expect(screen.getByTestId('explorer-conflict-apply-all')).toBeInTheDocument();

    // First conflict without apply-all -> keep both
    fireEvent.click(screen.getByTestId('explorer-conflict-auto-rename'));
    await waitFor(() => {
      expect(explorerClient.transferEntries).toHaveBeenNthCalledWith(2, expect.objectContaining({
        uris: ['file:///D:/work/alpha.md'],
        policy: 'auto_rename',
      }));
    });

    // Second conflict -> skip
    await waitFor(() => {
      expect(screen.getByTestId('explorer-dialog-transfer_conflict').textContent).toContain('beta.txt');
    });
    fireEvent.click(screen.getByTestId('explorer-conflict-skip'));
    await waitFor(() => {
      expect(explorerClient.transferEntries).toHaveBeenNthCalledWith(3, expect.objectContaining({
        uris: ['file:///D:/work/beta.txt'],
        policy: 'skip',
      }));
    });
    await waitFor(() => {
      expect(screen.queryByTestId('explorer-dialog-transfer_conflict')).not.toBeInTheDocument();
    });
  });

  it('handles drag-and-drop move (default) and copy (Ctrl+Drop) onto subfolder', async () => {
    vi.mocked(explorerClient.transferEntries).mockResolvedValue({
      status: 'completed',
      completed: [
        { src_uri: 'file:///D:/work/alpha.md', dest_uri: 'file:///D:/work/sub/alpha.md', name: 'alpha.md', kind: 'file', op_id: 5 },
      ],
      skipped: [],
      conflicts: [],
      failed: [],
      op_ids: [5],
    });

    await renderExplorer('en');
    const alphaRow = (await screen.findByText('alpha.md')).closest('[role="option"]')!;
    const subRow = screen.getByText('sub').closest('[role="option"]')!;
    const dt = makeDataTransfer();

    fireEvent.dragStart(alphaRow, { dataTransfer: dt });
    expect(dt.getData(EXPLORER_DRAG_MIME)).toContain('alpha.md');

    const dragOverEv = createEvent.dragOver(subRow);
    Object.defineProperty(dragOverEv, 'dataTransfer', { value: dt });
    Object.defineProperty(dragOverEv, 'ctrlKey', { value: true });
    fireEvent(subRow, dragOverEv);
    expect(subRow).toHaveAttribute('data-drop-target', 'true');

    const dropCopyEv = createEvent.drop(subRow);
    Object.defineProperty(dropCopyEv, 'dataTransfer', { value: dt });
    Object.defineProperty(dropCopyEv, 'ctrlKey', { value: true });
    fireEvent(subRow, dropCopyEv);
    await waitFor(() => {
      expect(explorerClient.transferEntries).toHaveBeenCalledWith({
        uris: ['file:///D:/work/alpha.md'],
        destDirUri: SUB_URI,
        mode: 'copy',
        policy: 'ask',
        requestId: expect.any(Number),
      });
    });

    // Default drop without Ctrl performs move.
    vi.mocked(explorerClient.transferEntries).mockClear();
    const dtMove = makeDataTransfer();
    fireEvent.dragStart(alphaRow, { dataTransfer: dtMove });
    fireEvent.drop(subRow, { dataTransfer: dtMove });
    await waitFor(() => {
      expect(explorerClient.transferEntries).toHaveBeenCalledWith({
        uris: ['file:///D:/work/alpha.md'],
        destDirUri: SUB_URI,
        mode: 'move',
        policy: 'ask',
        requestId: expect.any(Number),
      });
    });

    // Dropping a folder onto itself must not call transferEntries.
    vi.mocked(explorerClient.transferEntries).mockClear();
    const dtSelf = makeDataTransfer();
    fireEvent.dragStart(subRow, { dataTransfer: dtSelf });
    fireEvent.drop(subRow, { dataTransfer: dtSelf });
    expect(explorerClient.transferEntries).not.toHaveBeenCalled();
  });

  it('shows cancellable transfer progress bar and partial failure notice outside toolbar', async () => {
    let resolveTransfer!: (val: Awaited<ReturnType<typeof explorerClient.transferEntries>>) => void;
    let capturedRequestId = 0;
    vi.mocked(explorerClient.transferEntries).mockImplementation((args) => {
      capturedRequestId = args.requestId ?? 0;
      return new Promise((resolve) => {
        resolveTransfer = resolve;
      });
    });

    await renderExplorer('en');
    const subRow = (await screen.findByText('sub')).closest('[role="option"]')!;
    setFileClipboard({
      mode: 'copy',
      uris: ['file:///D:/work/alpha.md', 'file:///D:/work/beta.txt'],
      names: ['alpha.md', 'beta.txt'],
      sourceDirUri: DIR_URI,
    });
    fireEvent.contextMenu(subRow);
    fireEvent.click(await screen.findByTestId('explorer-context-paste_into'));

    const progressBar = await screen.findByTestId('explorer-transfer-progress');
    expect(progressBar.closest('.ov-explorer-toolbar')).toBeNull();

    publishFileOpProgress({
      event: 'file_op_progress',
      request_id: capturedRequestId,
      bytes_copied: 1024,
      total_bytes: null,
      items_done: 1,
      total_items: 2,
    });
    await waitFor(() => {
      expect(progressBar.textContent).toContain('1 / 2');
    });

    fireEvent.click(screen.getByTestId('explorer-transfer-cancel'));
    await waitFor(() => {
      expect(explorerClient.cancel).toHaveBeenCalledWith(capturedRequestId);
    });

    resolveTransfer({
      status: 'completed',
      completed: [{ src_uri: 'file:///D:/work/alpha.md', dest_uri: 'file:///D:/work/sub/alpha.md', name: 'alpha.md', kind: 'file', op_id: 9 }],
      skipped: [],
      conflicts: [],
      failed: [{ uri: 'file:///D:/work/beta.txt', error: { code: 'PERMISSION_DENIED', params: { uri: 'beta.txt' }, recoverable: true } }],
      op_ids: [9],
    });

    const notice = await screen.findByTestId('explorer-file-op-notice');
    expect(notice.closest('.ov-explorer-toolbar')).toBeNull();
  });

  describe('what a finished cut leaves on the clipboard', () => {
    const ALPHA = 'file:///D:/work/alpha.md';
    const BETA = 'file:///D:/work/beta.txt';
    const NEWER = 'file:///D:/other/new.txt';
    type Transfer = Awaited<ReturnType<typeof explorerClient.transferEntries>>;
    const moved = (src: string) => {
      const name = src.split('/').pop()!;
      return { src_uri: src, dest_uri: `${SUB_URI}${name}`, name, kind: 'file' as const, op_id: 1 };
    };
    const result = (part: Partial<Transfer>): Transfer => ({
      status: 'completed', completed: [], skipped: [], conflicts: [], failed: [], op_ids: [], ...part,
    });
    const failure = (uri: string) => (
      { uri, error: { code: 'PERMISSION_DENIED' as const, params: { uri }, recoverable: true } }
    );
    const conflict = (src: string) => {
      const { dest_uri, name } = moved(src);
      return { src_uri: src, dest_uri, name, src_is_dir: false, dest_is_dir: false };
    };
    const cutBoth = () => setFileClipboard({
      mode: 'cut', uris: [ALPHA, BETA], names: ['alpha.md', 'beta.txt'], sourceDirUri: DIR_URI,
    });
    // As in the shell, reading the system clipboard leaves out files that are gone.
    let os: { mode: string; uris: string[] } | null;
    const write = vi.fn<typeof systemClient.writeOsFileClipboard>();

    beforeEach(() => {
      os = null;
      vi.spyOn(systemClient, 'readOsFileClipboard').mockImplementation(async () => os);
      write.mockReset().mockImplementation(async (uris, isCut) => {
        os = uris.length > 0 ? { mode: isCut ? 'cut' : 'copy', uris } : null;
      });
      vi.spyOn(systemClient, 'writeOsFileClipboard').mockImplementation(write);
    });
    afterEach(() => vi.restoreAllMocks());

    async function paste() {
      await renderExplorer('en');
      const subRow = (await screen.findByText('sub')).closest('[role="option"]')!;
      fireEvent.contextMenu(subRow);
      fireEvent.click(await screen.findByTestId('explorer-context-paste_into'));
      await waitFor(() => expect(explorerClient.transferEntries).toHaveBeenCalled());
    }

    it('keeps only the items that failed, in both clipboards', async () => {
      cutBoth();
      os = { mode: 'cut', uris: [ALPHA, BETA] };
      vi.mocked(explorerClient.transferEntries).mockImplementation(async () => {
        os = { mode: 'cut', uris: [BETA] };
        return result({ completed: [moved(ALPHA)], failed: [failure(BETA)] });
      });
      await paste();
      await waitFor(() => expect(getFileClipboard()).toEqual({
        mode: 'cut', uris: [BETA], names: ['beta.txt'], sourceDirUri: DIR_URI,
      }));
      await waitFor(() => expect(write).toHaveBeenCalledWith([BETA], true));
    });

    it('drops moved items after a cancellation and keeps the rest', async () => {
      cutBoth();
      vi.mocked(explorerClient.transferEntries).mockResolvedValue(
        result({ status: 'cancelled', completed: [moved(ALPHA)] }),
      );
      await paste();
      await waitFor(() => expect(getFileClipboard()?.uris).toEqual([BETA]));
    });

    it('keeps the items of a conflict dialog that was closed', async () => {
      cutBoth();
      vi.mocked(explorerClient.transferEntries)
        .mockResolvedValueOnce(result({ status: 'conflicts_detected', conflicts: [conflict(ALPHA), conflict(BETA)] }))
        .mockResolvedValueOnce(result({ completed: [moved(ALPHA)] }));
      await paste();
      fireEvent.click(await screen.findByTestId('explorer-conflict-auto-rename'));
      await waitFor(() => {
        expect(screen.getByTestId('explorer-dialog-transfer_conflict').textContent).toContain('beta.txt');
      });
      fireEvent.keyDown(screen.getByTestId('explorer-dialog-transfer_conflict'), { key: 'Escape' });
      await waitFor(() => expect(getFileClipboard()?.uris).toEqual([BETA]));
    });

    it('clears a cut whose items were moved or skipped', async () => {
      cutBoth();
      os = { mode: 'cut', uris: [ALPHA, BETA] };
      vi.mocked(explorerClient.transferEntries).mockImplementation(async () => {
        os = { mode: 'cut', uris: [BETA] };
        return result({ completed: [moved(ALPHA)], skipped: [BETA] });
      });
      await paste();
      await waitFor(() => expect(getFileClipboard()).toBeNull());
      await waitFor(() => expect(write).toHaveBeenCalledWith([], false));
    });

    it('leaves files copied meanwhile, here or in another program', async () => {
      const newer = { mode: 'copy' as const, uris: [NEWER], names: ['new.txt'], sourceDirUri: 'file:///D:/other/' };
      for (const here of [true, false]) {
        vi.mocked(explorerClient.transferEntries).mockClear();
        cutBoth();
        os = { mode: 'cut', uris: [ALPHA, BETA] };
        vi.mocked(explorerClient.transferEntries).mockImplementation(async () => {
          os = { mode: 'copy', uris: [NEWER] };
          if (here) setFileClipboard(newer);
          return result({ completed: [moved(ALPHA), moved(BETA)] });
        });
        await paste();
        // The finished cut never comes back once the newer files are gone.
        await waitFor(() => expect(getFileClipboard()).toEqual(here ? newer : null));
        expect(os).toEqual({ mode: 'copy', uris: [NEWER] });
        expect(write).not.toHaveBeenCalled();
        cleanup();
      }
    });

    it('does not touch a system clipboard that cannot be read', async () => {
      cutBoth();
      vi.mocked(explorerClient.transferEntries).mockImplementation(async () => {
        vi.mocked(systemClient.readOsFileClipboard).mockRejectedValue(new Error('busy'));
        return result({ completed: [moved(ALPHA), moved(BETA)] });
      });
      await paste();
      await waitFor(() => expect(getFileClipboard()).toBeNull());
      expect(write).not.toHaveBeenCalled();
    });
  });
});
