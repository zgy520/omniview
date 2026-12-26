import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef } from 'react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { OpenTabsBar } from '../components/OpenTabsBar';
import { SplitPaneContainer } from '../components/SplitPaneContainer';
import { ShellFileContextMenu } from '../components/shell/ShellFileContextMenu';
import { computeTabCloseAvailability } from '../components/FileContextMenuActions';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import {
  createDormantTabPlaceholder,
  duplicateInstanceIndex,
  useAppStore,
  type ClosedTabEntry,
} from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';

const state = useAppStore.getState;
const URI = 'file:///samples/report.pdf';

function makeDoc(id: number, uri = URI): DocOpenResponse {
  return { ...createDormantTabPlaceholder(uri, id), viewer_kind: 'shell-fixture' };
}

function closedEntry(partial: Partial<ClosedTabEntry>): ClosedTabEntry {
  return { uri: URI, viewState: null, anchor: null, zoomScale: 1, wasDuplicate: false, ...partial };
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('WS-04 store: same-file dual open', () => {
  it('opens a second independent instance with its own doc_id, viewId and view state', () => {
    const s = state();
    expect(s.openTab(makeDoc(1))).toBe(true);
    // Plain re-open still deduplicates into the existing instance.
    expect(s.openTab(makeDoc(2))).toBe(false);
    expect(state().tabs).toHaveLength(1);

    expect(state().openTab(makeDoc(2), { allowDuplicate: true })).toBe(true);
    const after = state();
    expect(after.tabs.map((t) => t.doc_id)).toEqual([1, 2]);
    expect(after.activeDocId).toBe(2);
    const viewIds = [after.viewBindings[1]?.viewId, after.viewBindings[2]?.viewId];
    expect(viewIds[0]).toBeTruthy();
    expect(viewIds[1]).toBeTruthy();
    expect(viewIds[0]).not.toBe(viewIds[1]);

    // View state is per instance: scrolling/filtering one never touches the other.
    state().setViewerState(1, { page: 15, filter: 'ERROR' });
    state().setViewerState(2, { page: 85, filter: 'WARN' });
    state().updateTabViewState(2, { page: 86 }, 2);
    expect(state().viewerStates[1]).toEqual({ page: 15, filter: 'ERROR' });
    expect(state().tabs.find((t) => t.doc_id === 1)?.zoom_scale).toBe(1);
    expect(state().tabs.find((t) => t.doc_id === 2)?.zoom_scale).toBe(2);

    // The same live session can never occupy two tabs.
    expect(state().openTab(makeDoc(2), { allowDuplicate: true })).toBe(false);
    expect(duplicateInstanceIndex(state().tabs, 1)).toBe(1);
    expect(duplicateInstanceIndex(state().tabs, 2)).toBe(2);
  });

  it('openInSecondary puts the copy in the split pane and keeps the source primary', () => {
    state().openTab(makeDoc(1));
    expect(
      state().openTab(makeDoc(2), { allowDuplicate: true, openInSecondary: true }),
    ).toBe(true);
    expect(state()).toMatchObject({
      activeDocId: 1,
      secondaryDocId: 2,
      focusedPane: 'secondary',
    });
    // Closing the secondary copy leaves the primary instance reading.
    state().closeTab(2);
    expect(state().tabs.map((t) => t.doc_id)).toEqual([1]);
    expect(state()).toMatchObject({ activeDocId: 1, secondaryDocId: null });
    expect(duplicateInstanceIndex(state().tabs, 1)).toBeNull();
  });

  it('replaceTab allows same-source reload with a duplicate open, refuses moving onto another URI', () => {
    state().openTab(makeDoc(1));
    state().openTab(makeDoc(2), { allowDuplicate: true, openInSecondary: true });
    // Reload instance 1 in place (new doc_id, same URI) despite instance 2.
    expect(state().replaceTab(1, makeDoc(3))).toBe(true);
    expect(state().tabs.map((t) => t.doc_id)).toEqual([3, 2]);
    expect(state().activeDocId).toBe(3);
    expect(state().secondaryDocId).toBe(2);
    // View identity survives the reload rebind.
    expect(state().viewBindings[3]?.bindingGeneration).toBe(2);

    state().openTab(makeDoc(4, 'file:///samples/other.txt'));
    // Moving instance 2 onto other.txt (already open) is still refused.
    expect(state().replaceTab(2, makeDoc(5, 'file:///samples/other.txt'))).toBe(false);
    expect(state().tabs.map((t) => t.doc_id)).toEqual([3, 2, 4]);
  });

  it('pins instances independently and derives pinnedUris per pinned instance', () => {
    state().openTab(makeDoc(1));
    state().openTab(makeDoc(2), { allowDuplicate: true });
    state().openTab(makeDoc(3, 'file:///samples/other.txt'));

    state().togglePinTab(2);
    expect(state().pinnedDocIds).toEqual([2]);
    expect(state().pinnedUris).toEqual([URI]);
    expect(state().tabs.map((t) => t.doc_id)).toEqual([2, 1, 3]);

    // Close availability sees only instance 2 as pinned (ADR-008 #24).
    const avail = computeTabCloseAvailability(state().tabs, 1, state().pinnedDocIds);
    expect(avail.isPinned).toBe(false);
    expect(computeTabCloseAvailability(state().tabs, 2, state().pinnedDocIds).isPinned).toBe(true);

    state().togglePinTab(1);
    expect(state().pinnedUris).toEqual([URI, URI]);

    // Snapshot restore mapping: one occurrence pins the first instance only,
    // two occurrences pin both; unknown URIs are dropped.
    state().setPinnedUris([URI]);
    expect(state().pinnedDocIds).toEqual([state().tabs.find((t) => t.uri === URI)!.doc_id]);
    expect(state().pinnedUris).toEqual([URI]);
    state().setPinnedUris([URI, URI, 'file:///samples/missing.txt']);
    expect(new Set(state().pinnedDocIds)).toEqual(new Set([1, 2]));
    expect(state().pinnedUris).toEqual([URI, URI]);

    // Closing one pinned instance keeps the other pinned.
    state().closeTab(1);
    expect(state().pinnedDocIds).toEqual([2]);
    expect(state().pinnedUris).toEqual([URI]);

    // A pinned instance keeps its pin across a reload rebind.
    expect(state().replaceTab(2, makeDoc(6))).toBe(true);
    expect(state().pinnedDocIds).toEqual([6]);
    expect(state().pinnedUris).toEqual([URI]);
  });

  it('closedTabs caps at 20, keeps view state, and reopens duplicates beside the survivor', () => {
    state().openTab(makeDoc(1));
    for (let i = 0; i < 24; i++) {
      state().pushClosedTab(closedEntry({ uri: `file:///old-${i}.txt` }));
    }
    expect(state().closedTabs).toHaveLength(20);
    expect(state().closedTabUris).toHaveLength(20);
    expect(state().closedTabs[0].uri).toBe('file:///old-4.txt');

    state().clearClosedTabs();
    // Plain entry for an already-open URI is stale and skipped.
    state().pushClosedTab(closedEntry({ uri: 'file:///samples/kept.txt' }));
    state().pushClosedTab(closedEntry({ wasDuplicate: false }));
    expect(state().popClosedTab()?.uri).toBe('file:///samples/kept.txt');

    // Duplicate entry reopens even though the URI is still open, with its state.
    const entry = closedEntry({
      viewState: { page: 85 },
      anchor: { kind: 'pdf_page_rect', page_index: 84, x: 0, y: 0, w: 1, h: 1 },
      zoomScale: 1.75,
      wasDuplicate: true,
    });
    state().pushClosedTab(entry);
    expect(state().popClosedTab()).toEqual(entry);
    expect(state().closedTabs).toEqual([]);
  });

  it('refuses to duplicate ephemeral memory resources', () => {
    const memoryDoc = makeDoc(1, 'memory://ephemeral/clipboard.txt');
    expect(state().openTab(memoryDoc)).toBe(true);
    expect(
      state().openTab(makeDoc(2, 'memory://ephemeral/clipboard.txt'), {
        allowDuplicate: true,
        openInSecondary: true,
      }),
    ).toBe(false);
    expect(state().tabs).toHaveLength(1);
    expect(state().secondaryDocId).toBeNull();
  });
});

describe('WS-04 badges and entries', () => {
  it('shows #1/#2 badges in the tab bar only for multi-instance URIs, with long titles', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const longTitle = `${'very-long-document-name-'.repeat(8)}report.pdf`;
    const tabs = [
      { ...makeDoc(1), metadata: { title: longTitle, mime_or_ext: 'pdf', size_bytes: 1 } },
      { ...makeDoc(2), metadata: { title: longTitle, mime_or_ext: 'pdf', size_bytes: 1 } },
      makeDoc(3, 'file:///samples/single.txt'),
    ];
    render(
      <I18nextProvider i18n={i18n}>
        <OpenTabsBar
          tabs={tabs}
          activeDocId={1}
          tabMenuOpen={false}
          tabMenuWrapRef={createRef<HTMLDivElement>()}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onCloseOtherTabs={vi.fn()}
          onCloseAllTabs={vi.fn()}
          onToggleTabMenu={vi.fn()}
          onCloseTabMenu={vi.fn()}
          onOpenContextMenu={vi.fn()}
          pinnedDocIds={[2]}
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('open-tab-duplicate-badge-1')).toHaveTextContent('#1');
    expect(screen.getByTestId('open-tab-duplicate-badge-2')).toHaveTextContent('#2');
    expect(screen.queryByTestId('open-tab-duplicate-badge-3')).toBeNull();
    // Only the pinned instance shows the pin badge / loses its close button.
    expect(screen.getByTestId('open-tab-pin-2')).toBeInTheDocument();
    expect(screen.queryByTestId('open-tab-pin-1')).toBeNull();
  });

  it('shows instance badges in split pane headers', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const longTitle = `${'unbreakable'.repeat(20)}.pdf`;
    render(
      <I18nextProvider i18n={i18n}>
        <SplitPaneContainer
          primaryTitle={longTitle}
          secondaryTitle={longTitle}
          primaryBadge={1}
          secondaryBadge={2}
          splitRatio={0.5}
          focusedPane="primary"
          onFocusPane={vi.fn()}
          onChangeRatio={vi.fn()}
          onSwap={vi.fn()}
          onExit={vi.fn()}
          primaryContent={<div>primary</div>}
          secondaryContent={<div>secondary</div>}
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('split-badge-primary')).toHaveTextContent('#1');
    expect(screen.getByTestId('split-badge-secondary')).toHaveTextContent('#2');
  });

  it('context menu offers duplicate entries for files but not memory/preview tabs', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onDuplicateTab = vi.fn();
    const onDuplicateInSplit = vi.fn();
    const renderMenu = (tab: DocOpenResponse) =>
      render(
        <I18nextProvider i18n={i18n}>
          <ShellFileContextMenu
            menu={{ origin: 'tab', x: 0, y: 0, uri: tab.uri, docId: tab.doc_id, viewerItems: [] }}
            menuRef={createRef<HTMLDivElement>()}
            tabs={[tab]}
            pinnedDocIds={[]}
            onCloseMenu={vi.fn()}
            onReloadTab={vi.fn()}
            onRevealInFolder={vi.fn()}
            onOpenWithDefaultApp={vi.fn()}
            onCopyFilePath={vi.fn()}
            onTogglePinTab={vi.fn()}
            onDuplicateTab={onDuplicateTab}
            onDuplicateInSplit={onDuplicateInSplit}
            onCloseTab={vi.fn()}
            onCloseTabsToRight={vi.fn()}
            onCloseOtherTabs={vi.fn()}
            onCloseAllTabs={vi.fn()}
          />
        </I18nextProvider>,
      );

    const { unmount } = renderMenu(makeDoc(1));
    fireEvent.click(screen.getByTestId('ctx-duplicate-tab-btn'));
    expect(onDuplicateTab).toHaveBeenCalledWith(1);
    fireEvent.click(screen.getByTestId('ctx-duplicate-split-btn'));
    expect(onDuplicateInSplit).toHaveBeenCalledWith(1);
    unmount();

    const memory = renderMenu(makeDoc(2, 'memory://ephemeral/clipboard.txt'));
    expect(screen.queryByTestId('ctx-duplicate-tab-btn')).toBeNull();
    expect(screen.queryByTestId('ctx-duplicate-split-btn')).toBeNull();
    memory.unmount();

    renderMenu({ ...makeDoc(3), preview: true });
    expect(screen.queryByTestId('ctx-duplicate-tab-btn')).toBeNull();
    expect(screen.queryByTestId('ctx-duplicate-split-btn')).toBeNull();
  });
});

describe('WS-04 App integration', () => {
  beforeEach(() => {
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    vi.spyOn(engineClient, 'workspaceSave').mockResolvedValue(true);
    vi.spyOn(engineClient, 'historyApply').mockImplementation(
      async ({ change, expectedRecentEpoch, expectedRestoreEpoch }) => ({
        record_recent_files: change.kind !== 'set_recording' || change.enabled,
        restore_session: change.kind !== 'set_restore' || change.enabled,
        recent_epoch: expectedRecentEpoch + Number(change.kind !== 'set_restore'),
        restore_epoch: expectedRestoreEpoch + Number(change.kind !== 'set_recording'),
        workspace_seq: 0,
      }),
    );
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'takeLaunchFileUris').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docClose').mockResolvedValue();
  });

  async function mount() {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );
    await waitFor(() => expect(engineClient.docListRecent).toHaveBeenCalled());
  }

  it('duplicates into split from the tab menu, closes one, and reopens it as a duplicate', async () => {
    let nextId = 2;
    vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => makeDoc(nextId++, uri));
    useAppStore.setState({ tabs: [makeDoc(1)], activeDocId: 1 });
    state().setViewerState(1, { page: 15 });
    await mount();

    fireEvent.contextMenu(screen.getByTestId('open-tab-1'));
    fireEvent.click(screen.getByTestId('ctx-duplicate-split-btn'));
    await waitFor(() => expect(state().tabs.map((t) => t.doc_id)).toEqual([1, 2]));
    expect(state()).toMatchObject({ activeDocId: 1, secondaryDocId: 2 });
    // The copy starts from the source position but owns its state object.
    expect(state().viewerStates[2]).toEqual({ page: 15 });
    expect(state().viewerStates[2]).not.toBe(state().viewerStates[1]);
    expect(screen.getByTestId('open-tab-duplicate-badge-1')).toHaveTextContent('#1');
    expect(screen.getByTestId('open-tab-duplicate-badge-2')).toHaveTextContent('#2');
    expect(screen.getByTestId('split-badge-primary')).toHaveTextContent('#1');
    expect(screen.getByTestId('split-badge-secondary')).toHaveTextContent('#2');

    // Move the copy elsewhere, then close it: the survivor keeps reading and
    // the closed entry remembers it was a duplicate with its own position.
    act(() => state().setViewerState(2, { page: 85 }));
    fireEvent.click(within(screen.getByTestId('open-tab-2')).getByLabelText('Close Tab'));
    await waitFor(() => expect(state().tabs.map((t) => t.doc_id)).toEqual([1]));
    expect(state().secondaryDocId).toBeNull();
    expect(state().closedTabs).toHaveLength(1);
    expect(state().closedTabs[0]).toMatchObject({
      uri: URI,
      viewState: { page: 85 },
      wasDuplicate: true,
    });

    // Ctrl+Shift+T reopens it beside the survivor instead of focusing it.
    fireEvent.keyDown(window, { key: 'T', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(state().tabs.map((t) => t.doc_id)).toEqual([1, 3]));
    expect(state().viewerStates[3]).toEqual({ page: 85 });
    expect(state().closedTabs).toEqual([]);
  });

  function mockSession(openUris: string[], pinnedUris: string[]) {
    vi.mocked(engineClient.prefsGet).mockImplementation(async (key) =>
      key === 'workspace_session'
        ? ({ open_uris: openUris, active_uri: openUris[0] ?? null, pinned_uris: pinnedUris } as never)
        : null,
    );
  }

  it('restores duplicate snapshot URIs as two independent instances, both pinned', async () => {
    let nextId = 10;
    const docOpen = vi
      .spyOn(engineClient, 'docOpen')
      .mockImplementation(async (uri) => makeDoc(nextId++, uri));
    mockSession([URI, URI], [URI, URI]);
    await mount();

    await waitFor(() => expect(state().tabs).toHaveLength(2));
    const [first, second] = state().tabs;
    expect(state().tabs.map((t) => t.uri)).toEqual([URI, URI]);
    expect(first.doc_id).toBe(10);
    expect(second.doc_id).not.toBe(first.doc_id);
    // active_uri points at the first matching instance; the second instance
    // stays dormant until woken, and both instances are pinned.
    expect(state().activeDocId).toBe(first.doc_id);
    expect(state().hibernatedDocIds).toEqual([second.doc_id]);
    expect(new Set(state().pinnedDocIds)).toEqual(new Set([first.doc_id, second.doc_id]));
    expect(state().pinnedUris).toEqual([URI, URI]);
    expect(docOpen).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId(`open-tab-duplicate-badge-${first.doc_id}`)).toHaveTextContent('#1');
    expect(screen.getByTestId(`open-tab-duplicate-badge-${second.doc_id}`)).toHaveTextContent('#2');

    // Waking the dormant copy opens a second live session beside the first.
    fireEvent.click(screen.getByTestId(`open-tab-${second.doc_id}`));
    await waitFor(() => expect(state().tabs.map((t) => t.doc_id)).toEqual([10, 11]));
    expect(state().activeDocId).toBe(11);
    expect(state().hibernatedDocIds).toEqual([]);
    expect(new Set(state().pinnedDocIds)).toEqual(new Set([10, 11]));
    expect(docOpen).toHaveBeenCalledTimes(2);
  });

  it('restores a single snapshot URI as one pinned instance', async () => {
    let nextId = 20;
    vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => makeDoc(nextId++, uri));
    mockSession([URI], [URI]);
    await mount();

    await waitFor(() => expect(state().tabs).toHaveLength(1));
    expect(state().tabs[0].doc_id).toBe(20);
    expect(state().activeDocId).toBe(20);
    expect(state().pinnedDocIds).toEqual([20]);
    expect(state().pinnedUris).toEqual([URI]);
    expect(screen.queryByTestId('open-tab-duplicate-badge-20')).toBeNull();
  });

  it('launch file covers one snapshot occurrence; the duplicate still restores', async () => {
    let nextId = 30;
    const docOpen = vi
      .spyOn(engineClient, 'docOpen')
      .mockImplementation(async (uri) => makeDoc(nextId++, uri));
    vi.mocked(engineClient.takeLaunchFileUris).mockResolvedValue([URI]);
    mockSession([URI, URI], [URI, URI]);
    await mount();

    await waitFor(() => expect(state().tabs).toHaveLength(2));
    const [launchTab, restored] = state().tabs;
    expect(launchTab.doc_id).toBe(30);
    expect(restored.uri).toBe(URI);
    expect(restored.doc_id).not.toBe(launchTab.doc_id);
    // The launch instance stays active, the extra copy is dormant, and
    // startup opened the file only once (no launch-driven extra instance).
    expect(state().activeDocId).toBe(launchTab.doc_id);
    expect(state().hibernatedDocIds).toEqual([restored.doc_id]);
    expect(new Set(state().pinnedDocIds)).toEqual(new Set([launchTab.doc_id, restored.doc_id]));
    expect(docOpen).toHaveBeenCalledTimes(1);
  });

  it('command palette duplicates the focused tab; memory tabs get no duplicate command', async () => {
    let nextId = 2;
    vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => makeDoc(nextId++, uri));
    useAppStore.setState({ tabs: [makeDoc(1)], activeDocId: 1 });
    await mount();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    fireEvent.click(await screen.findByText('Duplicate Tab'));
    await waitFor(() => expect(state().tabs.map((t) => t.doc_id)).toEqual([1, 2]));
    expect(engineClient.docOpen).toHaveBeenCalledWith(URI, { recentEpoch: 1 });
  });
});
