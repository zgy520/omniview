import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import {
  didExtensionChange,
  isLightweightEditableExt,
  stemSelectionRange,
  validateClientEntryName,
} from '../components/explorer/fileOps';
import { buildExplorerContextActions } from '../components/explorer/contextActions';
import { FileUndoStack } from '../components/explorer/fileUndoStack';
import { ExplorerOverlays } from '../components/explorer/ExplorerOverlays';
import { ExplorerView } from '../components/explorer/ExplorerView';
import { explorerClient } from '../services/explorerClient';
import {
  clearFileClipboard,
  getFileClipboard,
} from '../services/fileClipboard';
import { registerCanvasOsDropHandler } from '../services/notesBridge';
import { pointerDrag } from './support/pointerDrag';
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
const SAMPLE_ITEMS: ExplorerItem[] = [
  {
    name: 'notes.md',
    uri: 'file:///D:/work/notes.md',
    kind: 'file',
    is_link: false,
    size_bytes: 120,
    modified_at: 1700000000,
    attrs: { hidden: false, system: false, reparse: false, cloud_placeholder: false, offline: false, unknown: false },
    item_index: 0,
  },
  {
    name: 'linked-dir',
    // As the engine reports it: a link row opens its target.
    uri: 'file:///D:/real-target/',
    kind: 'directory',
    is_link: true,
    size_bytes: null,
    modified_at: 1700000000,
    attrs: { hidden: false, system: false, reparse: true, cloud_placeholder: false, offline: false, unknown: false },
    item_index: 1,
  },
];

function setupMocks() {
  // A pending resolution from a previous cut must not stall preview refresh
  // after a later paste. clearAllMocks only clears call records.
  vi.mocked(explorerClient.snapshotResolve).mockImplementation(async (_id, name) => {
    const item = SAMPLE_ITEMS.find(entry => entry.name === name) ?? null;
    return { found: item !== null, item };
  });
  vi.mocked(explorerClient.locations).mockResolvedValue({
    locations: [],
    volumes: [],
    volume_generation: 1,
  });
  vi.mocked(explorerClient.snapshotOpen).mockResolvedValue({
    requestId: 1,
    meta: {
      snapshot_id: 42,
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
    snapshot_id: 42,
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
}

async function renderExplorer(locale = 'en') {
  const instance = await initI18nWithManifest(undefined, undefined, locale);
  applyLocaleToDocument(defaultManifest, locale);
  return render(
    <I18nextProvider i18n={instance}>
      <ExplorerView
        viewId="exp-p202"
        uri={DIR_URI}
        locale={locale}
        isFocusedPane={true}
        onNavigate={vi.fn()}
        onOpenDocument={vi.fn()}
      />
    </I18nextProvider>,
  );
}

describe('P2-02 fileOps pure helpers', () => {
  it('allows lightweight editable extensions and rejects Office/PDF/EPUB/images/binaries', () => {
    for (const ok of ['txt', 'md', 'markdown', 'mdx', 'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'app.properties', 'xml', 'rs', 'ts', 'tsx', 'py', 'go', 'csv', '.gitignore', '.env.local', 'Cargo.lock', 'Dockerfile', 'script.sh']) {
      expect(isLightweightEditableExt(ok), ok).toBe(true);
    }
    for (const bad of ['docx', 'xlsx', 'xlsm', 'xlsb', 'xls', 'ods', 'pptx', 'doc', 'ppt', 'pdf', 'epub', 'png', 'jpg', 'svg', 'exe', 'dll', 'msi']) {
      expect(isLightweightEditableExt(bad), bad).toBe(false);
    }
  });

  it('selects stem properly and detects extension changes', () => {
    expect(stemSelectionRange('report.md', false)).toEqual([0, 6]);
    expect(stemSelectionRange('.gitignore', false)).toEqual([0, 10]);
    expect(stemSelectionRange('folder.v1', true)).toEqual([0, 9]);
    expect(didExtensionChange('a.txt', 'a.md', false)).toBe(true);
    expect(didExtensionChange('a.txt', 'b.txt', false)).toBe(false);
    expect(didExtensionChange('dir.a', 'dir.b', true)).toBe(false);
  });

  it('validates entry names against illegal and Windows reserved names', () => {
    expect(validateClientEntryName('')).toBe('empty');
    for (const bad of ['.', '..', 'a/b', 'a\\b', 'a:b', 'bad ', 'bad.', 'CON', 'nul.txt', 'COM1']) {
      expect(validateClientEntryName(bad), bad).toBe('invalid');
    }
    expect(validateClientEntryName('notes.md')).toBeNull();
  });

  it('gates edit slot behind editEnabled and write actions behind writable', () => {
    const readOnly = buildExplorerContextActions({ selectedCount: 1, isFile: true, name: 'notes.md', writable: false });
    expect(readOnly.some((a) => a.id === 'rename')).toBe(false);
    expect(readOnly.some((a) => a.id === 'edit')).toBe(false);

    const p202 = buildExplorerContextActions({ selectedCount: 1, isFile: true, name: 'notes.md', writable: true });
    expect(p202.some((a) => a.id === 'rename')).toBe(true);
    expect(p202.some((a) => a.id === 'delete_trash')).toBe(true);
    expect(p202.some((a) => a.id === 'edit')).toBe(false);

    const futureEditMd = buildExplorerContextActions({ selectedCount: 1, isFile: true, name: 'notes.md', writable: true, editEnabled: true });
    expect(futureEditMd.some((a) => a.id === 'edit')).toBe(true);
    const futureEditDocx = buildExplorerContextActions({ selectedCount: 1, isFile: true, name: 'spec.docx', writable: true, editEnabled: true });
    expect(futureEditDocx.some((a) => a.id === 'edit')).toBe(false);
  });
});

describe('P2-02 ExplorerView file management flows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyLocaleToDocument(defaultManifest, 'en');
    clearFileClipboard();
    setupMocks();
    setActiveKeyMode('mode:explorer');
  });

  afterEach(() => {
    applyLocaleToDocument(defaultManifest, 'en');
  });

  it('selects the suggested name at once and leaves letters typed right away alone', async () => {
    await renderExplorer('en');
    await screen.findByText('notes.md');
    for (let round = 0; round < 2; round += 1) {
      fireEvent.click(screen.getByTestId('explorer-new-file'));
      const input = screen.getByTestId('explorer-dialog-input') as HTMLInputElement;
      expect(input).toHaveFocus();
      expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.lastIndexOf('.')]);
      if (round === 0) {
        fireEvent.click(screen.getByTestId('explorer-dialog-cancel'));
        continue;
      }
      fireEvent.change(input, { target: { value: 'n' } });
      input.setSelectionRange(1, 1);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      expect([input.selectionStart, input.selectionEnd]).toEqual([1, 1]);
    }
  });

  it('creates a file from template and keeps dialog open on conflict error', async () => {
    vi.mocked(explorerClient.createFile)
      .mockRejectedValueOnce({ code: 'INTERNAL_ERROR', params: { reason: 'already_exists', name: 'note.md' }, recoverable: true })
      .mockResolvedValueOnce({ uri: 'file:///D:/work/new.md', name: 'new.md', kind: 'file', op_id: 1 });

    await renderExplorer('en');
    await screen.findByText('notes.md');

    fireEvent.click(screen.getByTestId('explorer-new-file'));
    await screen.findByTestId('explorer-dialog-create_file');
    fireEvent.click(screen.getByTestId('explorer-template-markdown'));

    const input = screen.getByTestId('explorer-dialog-input') as HTMLInputElement;
    expect(input.value).toBe('note.md');
    fireEvent.click(screen.getByTestId('explorer-dialog-submit'));
    await screen.findByTestId('explorer-dialog-error');
    expect(screen.getByTestId('explorer-dialog-create_file')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'new.md' } });
    fireEvent.click(screen.getByTestId('explorer-dialog-submit'));

    await waitFor(() => {
      expect(explorerClient.createFile).toHaveBeenLastCalledWith(DIR_URI, 'new.md', '# \n');
    });
    await waitFor(() => {
      expect(screen.queryByTestId('explorer-dialog-create_file')).not.toBeInTheDocument();
    });
  });

  it('renames via context menu with extension-change hint and ignores F2 in filter input / IME', async () => {
    vi.mocked(explorerClient.rename).mockResolvedValue({
      uri: 'file:///D:/work/notes.txt',
      name: 'notes.txt',
      kind: 'file',
      op_id: 2,
    });

    await renderExplorer('en');
    const row = await screen.findByText('notes.md');
    const option = row.closest('[role="option"]')!;
    fireEvent.click(option);

    // Filter input must never trigger F2 rename.
    const filterInput = screen.getByTestId('explorer-filter-input');
    filterInput.focus();
    fireEvent.keyDown(filterInput, { key: 'F2' });
    expect(screen.queryByTestId('explorer-dialog-rename')).not.toBeInTheDocument();

    // Open rename via context menu (list view uses inline rename directly in the row).
    fireEvent.contextMenu(option);
    fireEvent.click(await screen.findByTestId('explorer-context-rename'));
    const input = (await screen.findByTestId('explorer-inline-rename-input')) as HTMLInputElement;
    expect(input.value).toBe('notes.md');

    fireEvent.change(input, { target: { value: 'notes.txt' } });
    expect(screen.getByText(/extension/i)).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(explorerClient.rename).toHaveBeenCalledWith('file:///D:/work/notes.md', 'notes.txt');
    });
  });

  it('never silently permanently deletes when Recycle Bin is unsupported, and shows partial failure', async () => {
    vi.mocked(explorerClient.deleteEntries)
      .mockResolvedValueOnce({
        status: 'trash_unsupported',
        deleted: [],
        failed: [],
        trashed: false,
        op_ids: [],
      })
      .mockResolvedValueOnce({
        status: 'completed',
        deleted: ['file:///D:/work/notes.md'],
        failed: [{ uri: 'file:///D:/work/linked-dir/', error: { code: 'PERMISSION_DENIED', params: { uri: 'linked-dir' }, recoverable: true } }],
        trashed: false,
        op_ids: [3],
      });

    await renderExplorer('en');
    const linkRow = (await screen.findByText('linked-dir')).closest('[role="option"]')!;
    fireEvent.contextMenu(linkRow);
    fireEvent.click(await screen.findByTestId('explorer-context-delete_trash'));

    await waitFor(() => {
      expect(explorerClient.deleteEntries).toHaveBeenCalledWith(['file:///D:/work/linked-dir/'], false, expect.any(Number));
    });
    const confirmDialog = await screen.findByTestId('explorer-dialog-delete_confirm');
    expect(confirmDialog.textContent).toContain('Recycle Bin unavailable');
    expect(confirmDialog.textContent).toContain('links');

    fireEvent.click(screen.getByTestId('explorer-dialog-confirm-delete'));
    await waitFor(() => {
      expect(explorerClient.deleteEntries).toHaveBeenLastCalledWith(['file:///D:/work/linked-dir/'], true, expect.any(Number));
    });
    await screen.findByTestId('explorer-file-op-notice');
  });

  it('reuses the selected snapshot range and keeps links at their logical addresses', async () => {
    vi.mocked(explorerClient.snapshotWindow).mockResolvedValue({
      snapshot_id: 42, offset: 0, total_known: 2, view_total: 2, status: 'complete', sort_state: 'stable',
      items: SAMPLE_ITEMS.map(item => ({ ...item, uri: null })),
    });
    await renderExplorer();
    const list = await screen.findByRole('listbox');
    fireEvent.click(await screen.findByRole('option', { name: /notes\.md/ }));
    fireEvent.keyDown(list, { key: 'a', ctrlKey: true });
    await waitFor(() => expect(screen.getAllByRole('option', { selected: true })).toHaveLength(2));
    // The clicked file may have been resolved for its preview by now. Only the cut counts here.
    vi.mocked(explorerClient.snapshotResolve).mockClear();
    fireEvent.keyDown(list, { key: 'x', ctrlKey: true });
    await waitFor(() => expect(getFileClipboard()?.uris).toEqual([DIR_URI + 'notes.md', DIR_URI + 'linked-dir/']));
    expect(vi.mocked(explorerClient.snapshotResolve).mock.calls.filter(([, name]) => name !== 'notes.md')).toEqual([]);
  });

  it.each(['missing', 'changed'])('aborts a pending cut when the selection is %s', async reason => {
    vi.mocked(explorerClient.snapshotWindow).mockResolvedValue({
      snapshot_id: 42, offset: 0, total_known: 2, view_total: 2, status: 'complete', sort_state: 'stable',
      items: [{ ...SAMPLE_ITEMS[0], uri: null }, SAMPLE_ITEMS[1]],
    });
    let finish!: () => void;
    vi.mocked(explorerClient.snapshotResolve).mockImplementation(() => new Promise(resolve => {
      finish = () => resolve(reason === 'missing' ? { found: false, item: null } : { found: true, item: SAMPLE_ITEMS[0] });
    }));
    await renderExplorer();
    const list = await screen.findByRole('listbox');
    fireEvent.click(await screen.findByRole('option', { name: /notes\.md/ }));
    const link = screen.getByRole('option', { name: /linked-dir/ });
    fireEvent.click(link, { ctrlKey: true });
    fireEvent.keyDown(list, { key: 'x', ctrlKey: true });
    if (reason === 'changed') fireEvent.click(link);
    finish();
    await screen.findByTestId('explorer-file-op-notice');
    expect(getFileClipboard()).toBeNull();
  });

  it('cuts, copies, renames and drags a link by its own place in the folder', async () => {
    vi.mocked(explorerClient.transferEntries).mockResolvedValue({
      status: 'completed', completed: [], conflicts: [], skipped: [], failed: [], op_ids: [],
    });
    vi.mocked(explorerClient.rename).mockResolvedValue({
      uri: 'file:///D:/work/renamed', name: 'renamed', kind: 'file', op_id: 9,
    });
    await renderExplorer('en');
    const row = (await screen.findByText('linked-dir')).closest('[role="option"]')!;
    fireEvent.click(row);
    const listbox = screen.getByRole('listbox');

    fireEvent.keyDown(listbox, { key: 'x', ctrlKey: true });
    expect(getFileClipboard()?.uris).toEqual(['file:///D:/work/linked-dir/']);
    // The engine reads through the link, so the copy keeps the name shown here.
    fireEvent.keyDown(listbox, { key: 'c', ctrlKey: true });
    expect(getFileClipboard()?.uris).toEqual(['file:///D:/work/linked-dir/']);

    const canvas = document.createElement('div');
    canvas.dataset.fileCanvas = '';
    const handleDrop = vi.fn();
    const unregister = registerCanvasOsDropHandler({ containsPoint: () => true, handleDrop });
    try {
      pointerDrag(row, canvas);
      expect(handleDrop).toHaveBeenCalledExactlyOnceWith(['file:///D:/real-target/'], 80, 20);
      expect(explorerClient.transferEntries).not.toHaveBeenCalled();
    } finally { unregister(); }
    pointerDrag(row, listbox, 'up', true);
    expect(explorerClient.transferEntries).toHaveBeenCalledWith(expect.objectContaining({
      uris: ['file:///D:/work/linked-dir/'], mode: 'copy',
    }));
    await waitFor(() => expect(screen.getByTestId('explorer-view')).toHaveAttribute('data-file-drop-ready'));

    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByTestId('explorer-context-rename'));
    const input = await screen.findByTestId('explorer-inline-rename-input');
    fireEvent.change(input, { target: { value: 'renamed' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(explorerClient.rename).toHaveBeenCalledWith('file:///D:/work/linked-dir/', 'renamed');
    });
    clearFileClipboard();
  });

  it('renders dialogs cleanly under German long strings and RTL direction', async () => {
    await renderExplorer('de');
    document.documentElement.dir = 'rtl';
    await screen.findByText('notes.md');
    fireEvent.click(screen.getByTestId('explorer-new-folder'));
    expect(await screen.findByTestId('explorer-dialog-create_dir')).toBeInTheDocument();
  });

  it('preserves remaining redo entries when pushFromRedo is called after multiple undos', () => {
    const stack = new FileUndoStack();
    const e1 = {
      kind: 'rename' as const,
      currentUri: 'file:///D:/work/b.txt',
      previousName: 'a.txt',
      label: 'a.txt → b.txt',
    };
    const e2 = {
      kind: 'move' as const,
      destDirUri: 'file:///D:/work/sub/',
      moves: [
        {
          currentUri: 'file:///D:/work/sub/b (2).txt',
          originalParentUri: 'file:///D:/work/',
          name: 'b (2).txt',
          originalName: 'b.txt',
        },
      ],
      label: 'b (2).txt',
    };
    stack.push(e1);
    stack.push(e2);

    const undone2 = stack.pop()!;
    stack.pushRedo(undone2);
    const undone1 = stack.pop()!;
    stack.pushRedo(undone1);
    expect(stack.size).toBe(0);
    expect(stack.redoSize).toBe(2);

    const redone1 = stack.popRedo()!;
    stack.pushFromRedo(redone1);
    expect(stack.size).toBe(1);
    expect(stack.redoSize).toBe(1);

    const redone2 = stack.popRedo()!;
    expect(redone2).toEqual(e2);
    expect(redone2.kind === 'move' ? redone2.moves[0].originalName : undefined).toBe('b.txt');
    stack.pushFromRedo(redone2);
    expect(stack.size).toBe(2);
    expect(stack.redoSize).toBe(0);
  });

  it('clamps ExplorerOverlays context menu within short viewport with scroll overflow protection', async () => {
    const prevHeight = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { value: 520, configurable: true });
    try {
      const i18n = await initI18nWithManifest(undefined, undefined, 'en');
      const surfaceRef = { current: document.createElement('div') };
      const noopPopover = {
        panelRef: { current: null },
        panelId: 'test-popover',
        close: vi.fn(),
        toggle: vi.fn(),
        open: false,
      } as unknown as Parameters<typeof ExplorerOverlays>[0]['collectionPanel'];

      render(
        <I18nextProvider i18n={i18n}>
          <ExplorerOverlays
            locale="en"
            collectionOpen={false}
            collectionPanel={noopPopover}
            collection={[]}
            onCloseCollection={vi.fn()}
            onPreviewCollectionEntry={vi.fn()}
            onVerifyCollectionEntry={vi.fn()}
            onOpenCollectionEntry={vi.fn()}
            contextMenu={{ x: 120, y: 400, item: SAMPLE_ITEMS[0] }}
            onCloseContextMenu={vi.fn()}
            onRunFolderAction={vi.fn()}
            selectedCount={1}
            surfaceRef={surfaceRef}
            onRunContextAction={vi.fn()}
            propertiesItem={null}
            onCloseProperties={vi.fn()}
            writable
            hasClipboard
          />
        </I18nextProvider>,
      );

      const menu = await screen.findByTestId('explorer-context-menu');
      expect(menu.className).toContain('ov-context-menu');
      expect(menu.className).toContain('overflow-y-auto');
      const top = parseFloat(menu.style.top);
      expect(top).toBeGreaterThanOrEqual(8);
      expect(top).toBeLessThan(400);
    } finally {
      Object.defineProperty(window, 'innerHeight', { value: prevHeight, configurable: true });
    }
  });

  it('handles zero-delay Ctrl+C followed immediately by Ctrl+V without dropping paste', async () => {
    vi.mocked(explorerClient.transferEntries).mockResolvedValue({
      status: 'completed',
      completed: [
        {
          src_uri: 'file:///D:/work/notes.md',
          dest_uri: 'file:///D:/work/notes (2).md',
          name: 'notes (2).md',
          kind: 'file',
          op_id: 7,
        },
      ],
      conflicts: [],
      skipped: [],
      failed: [],
      op_ids: [7],
    });
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <ExplorerView
          viewId="v-exp-copy-paste"
          uri="file:///D:/work/"
          locale="en"
          onNavigate={vi.fn()}
          onOpenDocument={vi.fn()}
        />
      </I18nextProvider>,
    );
    const row = await screen.findByText('notes.md');
    const option = row.closest('[role="option"]')!;
    fireEvent.click(option);
    const listbox = screen.getByRole('listbox');
    fireEvent.keyDown(listbox, { key: 'c', ctrlKey: true });
    fireEvent.keyDown(listbox, { key: 'v', ctrlKey: true });
    await waitFor(() => {
      expect(explorerClient.transferEntries).toHaveBeenCalledWith(
        expect.objectContaining({
          uris: ['file:///D:/work/notes.md'],
          destDirUri: 'file:///D:/work/',
          mode: 'copy',
          policy: 'ask',
        }),
      );
    });
    await waitFor(() => expect(screen.getByTestId('explorer-view')).toHaveAttribute('data-file-drop-ready'));
  });
});
