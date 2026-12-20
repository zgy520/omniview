import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { createRef, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
  vi.spyOn(explorerClient, 'snapshotRevalidate').mockResolvedValue({ valid: true, volume_generation: 0 });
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
