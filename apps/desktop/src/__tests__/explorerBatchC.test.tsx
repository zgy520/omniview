import { fireEvent, render, screen } from '@testing-library/react';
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
