import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { CommandPalette } from '../components/CommandPalette';
import { ExcerptNotice } from '../components/shell/ExcerptNotice';
import { contributeViewerCommands } from '../utils/commandRegistry';
import type { CanvasBlockDto, CanvasEdgeDto } from '../generated/core';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import {
  appendDocRefToCanvas,
  getActiveNotesPageId,
  moveExcerpt,
  requestNotesBlock,
  setActiveNotesPageId,
  subscribeNotesBlock,
  takePendingNotesBlock,
  type ExcerptReceipt,
} from '../services/notesBridge';
import { notesClient } from '../services/notesClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import { makeId } from '../components/canvas/canvasGeometry';

vi.mock('../services/notesClient', () => ({
  notesClient: {
    listTree: vi.fn(),
    loadPage: vi.fn(),
    savePagePatch: vi.fn(),
    appendDocRef: vi.fn(),
    appendImageBlock: vi.fn(),
  },
}));

const store = () => useAppStore.getState();
const doc = (id: number, uri = `file:///D:/${id}.txt`) =>
  ({ doc_id: id, uri, viewer_kind: 'text', metadata: { title: `${id}.txt` } }) as unknown as DocOpenResponse;
const layout = () => {
  const s = store();
  return [s.activeDirectoryViewId ?? s.activeDocId, s.secondaryDirectoryViewId ?? s.secondaryDocId, s.focusedPane];
};
const CANVAS = -5;
const FOLDER = 'file:///D:/work/';

describe('notes beside a document', () => {
  beforeEach(() => {
    useAppStore.setState({
      tabs: [doc(1), doc(2), doc(CANVAS, 'note://p1')],
      directoryTabs: [{ viewId: 'dir', uri: FOLDER }],
      viewBindings: {}, viewOrder: [], docSources: {},
      activeDocId: 1, activeDirectoryViewId: null,
      secondaryDocId: null, secondaryDirectoryViewId: null, focusedPane: 'primary',
    });
  });

  it('keeps the canvas on screen when one of its cards opens a file or folder', () => {
    // Canvas on the right, and it has the focus because a card on it was clicked.
    useAppStore.setState({ secondaryDocId: CANVAS, focusedPane: 'secondary' });
    store().focusPaneBeside(CANVAS);
    store().selectTab(2);
    expect(layout()).toEqual([2, CANVAS, 'primary']);
    useAppStore.setState({ focusedPane: 'secondary' });
    store().focusPaneBeside(CANVAS);
    store().openTab(doc(3));
    expect(layout()).toEqual([3, CANVAS, 'primary']);
    useAppStore.setState({ focusedPane: 'secondary' });
    store().focusPaneBeside(CANVAS);
    store().locateInExplorer(`${FOLDER}a.txt`);
    expect(layout()).toEqual(['dir', CANVAS, 'primary']);

    // Canvas on the left of a document, then of a folder.
    useAppStore.setState({ activeDocId: CANVAS, activeDirectoryViewId: null, secondaryDocId: 1, focusedPane: 'primary' });
    store().focusPaneBeside(CANVAS);
    store().locateInExplorer(`${FOLDER}a.txt`);
    expect(layout()).toEqual([CANVAS, 'dir', 'secondary']);
    useAppStore.setState({ focusedPane: 'primary' });
    store().focusPaneBeside(CANVAS);
    store().openTab(doc(4));
    expect(layout()).toEqual([CANVAS, 4, 'secondary']);
  });

  it('leaves a single pane alone, and a canvas that is not on screen', () => {
    useAppStore.setState({ activeDocId: CANVAS });
    store().focusPaneBeside(CANVAS);
    store().selectTab(2);
    expect(layout()).toEqual([2, null, 'primary']);
    useAppStore.setState({ secondaryDocId: 1 });
    store().focusPaneBeside(CANVAS);
    expect(layout()).toEqual([2, 1, 'primary']);
  });

  it('shows notes next to the focused view, never in place of it', () => {
    store().showDocBeside(CANVAS);
    expect(layout()).toEqual([1, CANVAS, 'secondary']);
    // Already there: only the focus moves.
    useAppStore.setState({ focusedPane: 'primary' });
    store().showDocBeside(CANVAS);
    expect(layout()).toEqual([1, CANVAS, 'secondary']);

    useAppStore.setState({ activeDocId: 1, secondaryDocId: 2, focusedPane: 'secondary' });
    store().showDocBeside(CANVAS);
    expect(layout()).toEqual([CANVAS, 2, 'primary']);

    // A folder in front, with the canvas as the last document behind it.
    useAppStore.setState({ activeDocId: CANVAS, activeDirectoryViewId: 'dir', secondaryDocId: null, focusedPane: 'primary' });
    store().showDocBeside(CANVAS);
    expect(layout()).toEqual(['dir', CANVAS, 'secondary']);

    useAppStore.setState({ activeDocId: null, activeDirectoryViewId: null, secondaryDocId: null, focusedPane: 'primary' });
    store().showDocBeside(CANVAS);
    expect(layout()).toEqual([CANVAS, null, 'primary']);
  });
});

it('lists notes beside after the commands of the open viewer', async () => {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const split = vi.fn();
  const beside = vi.fn();
  const stop = contributeViewerCommands(1, () => [{ id: 'epub.split', label: 'Split view', run: split }]);
  render(
    <I18nextProvider i18n={i18n}>
      <CommandPalette
        open onClose={vi.fn()} tabs={[]} activeDocId={1} recentFiles={[]} themeIds={[]}
        onPickFile={vi.fn()} onSelectTab={vi.fn()} onOpenRecent={vi.fn()} onSetTheme={vi.fn()}
        onChangeLocale={vi.fn()} onOpenEntitlement={vi.fn()} onOpenNotesBeside={beside}
      />
    </I18nextProvider>,
  );
  const input = screen.getByRole('combobox');
  fireEvent.change(input, { target: { value: 'split' } });
  expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
    expect.stringContaining('Split view'), expect.stringContaining('Open Notes Beside'),
  ]);
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(split).toHaveBeenCalledOnce();
  expect(beside).not.toHaveBeenCalled();
  stop();
});

const defaults = { defaultNotebookTitle: 'N', defaultSectionTitle: 'S', defaultPageTitle: 'P' };
const card = (id: string, pageId: string) =>
  ({ id, page_id: pageId, block_type: 'doc_ref', updated_at: 700 }) as CanvasBlockDto;

describe('excerpt notice', () => {
  let stored: Record<string, CanvasBlockDto[]>;
  let edges: CanvasEdgeDto[];

  beforeEach(() => {
    stored = { p1: [], p2: [] };
    edges = [];
    setActiveNotesPageId('p1');
    vi.mocked(notesClient.listTree).mockResolvedValue({
      notebooks: [{ id: 'n', title: 'Work', sort_order: 0, updated_at: 1 }],
      sections: [{ id: 's', notebook_id: 'n', title: 'Contracts', sort_order: 0, updated_at: 1 }],
      pages: [
        { id: 'p1', section_id: 's', title: 'Inbox', sort_order: 0, updated_at: 1 },
        { id: 'p2', section_id: 's', title: 'Payment terms', sort_order: 1, updated_at: 1 },
      ],
    });
    vi.mocked(notesClient.appendDocRef).mockReset().mockImplementation(async (args) => {
      const pageId = args.pageId ?? 'p1';
      const block = card(makeId('ref'), pageId);
      stored[pageId]!.push(block);
      return { page_id: pageId, block };
    });
    vi.mocked(notesClient.loadPage).mockReset().mockImplementation(async (id) =>
      ({ page: { id }, blocks: stored[id], edges }) as never);
    vi.mocked(notesClient.savePagePatch).mockReset().mockImplementation(async (patch) => {
      stored[patch.pageId] = stored[patch.pageId]!.filter((b) => !patch.deleteBlockIds.includes(b.id));
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    setActiveNotesPageId(null);
    applyLocaleToDocument(defaultManifest, 'en');
  });

  async function mount(onOpen = vi.fn(), locale = 'en') {
    const i18n = await initI18nWithManifest(undefined, undefined, locale);
    applyLocaleToDocument(defaultManifest, locale);
    render(<I18nextProvider i18n={i18n}><ExcerptNotice onOpen={onOpen} /></I18nextProvider>);
    return onOpen;
  }
  const excerpt = () => act(async () => {
    await appendDocRefToCanvas({ title: 'a.pdf', sourceUri: 'file:///D:/a.pdf', excerpt: '30 days', defaults });
  });
  const said = () => screen.getByTestId('excerpt-notice-text');

  it('names the page and goes to the card', async () => {
    const onOpen = await mount();
    await excerpt();
    await waitFor(() => expect(said()).toHaveTextContent('Excerpted to “Inbox”'));
    fireEvent.click(screen.getByTestId('excerpt-open-card'));
    expect(onOpen).toHaveBeenCalledWith('p1', stored.p1![0]!.id);
    expect(screen.queryByTestId('excerpt-notice')).toBeNull();
  });

  it('moves the excerpt to the page picked, which receives the next ones', async () => {
    const onOpen = await mount();
    await excerpt();
    const first = stored.p1![0]!;
    fireEvent.click(await screen.findByTestId('excerpt-change-page'));
    const filter = screen.getByTestId('excerpt-page-filter');
    expect(filter).toHaveFocus();
    expect(screen.queryByTestId('excerpt-page-p1')).toBeNull();
    fireEvent.change(filter, { target: { value: 'nothing like it' } });
    expect(screen.getByTestId('excerpt-page-list')).toHaveTextContent('No matches');
    fireEvent.change(filter, { target: { value: 'payment' } });
    fireEvent.keyDown(filter, { key: 'Enter' });
    await waitFor(() => expect(said()).toHaveTextContent('Moved to “Payment terms”'));
    expect(stored.p1).toHaveLength(0);
    expect(stored.p2).toHaveLength(1);
    expect(notesClient.savePagePatch).toHaveBeenCalledWith(expect.objectContaining({
      deleteBlockIds: [first.id], expectedDeletes: { blocks: { [first.id]: 700 }, edges: {} },
    }));
    expect(getActiveNotesPageId()).toBe('p2');
    fireEvent.click(screen.getByTestId('excerpt-open-card'));
    expect(onOpen).toHaveBeenCalledWith('p2', stored.p2![0]!.id);
  });

  it('never loses the excerpt when the page cannot be changed cleanly', async () => {
    const receipt = async (): Promise<ExcerptReceipt> => {
      const send = async (pageId: string): Promise<ExcerptReceipt> => {
        const res = await notesClient.appendDocRef({
          ...defaults, pageId, title: 'a', sourceUri: 'file:///D:/a', excerpt: 'x',
        });
        return { pageId, blockIds: [res.block.id], again: send };
      };
      return send('p1');
    };
    // Connected on the first page.
    const linked = await receipt();
    edges = [{ from_block_id: 'other', to_block_id: linked.blockIds[0] } as CanvasEdgeDto];
    expect((await moveExcerpt(linked, 'p2')).removed).toBe(false);
    expect(stored.p1).toHaveLength(1);
    // Changed by another window between reading and deleting.
    edges = [];
    vi.mocked(notesClient.savePagePatch).mockRejectedValueOnce(new Error('conflict'));
    expect((await moveExcerpt(linked, 'p2')).removed).toBe(false);
    expect(stored.p1).toHaveLength(1);
    // Deleted by the user already: nothing left to remove.
    stored.p1 = [];
    expect((await moveExcerpt(linked, 'p2')).removed).toBe(true);

    // The new page cannot be written: the first card is not touched.
    setActiveNotesPageId('p1');
    await mount();
    await excerpt();
    vi.mocked(notesClient.appendDocRef).mockRejectedValueOnce(new Error('disk full'));
    vi.mocked(notesClient.savePagePatch).mockClear();
    fireEvent.click(await screen.findByTestId('excerpt-change-page'));
    fireEvent.click(screen.getByTestId('excerpt-page-p2'));
    await waitFor(() => expect(said()).toHaveTextContent('still on “Inbox”'));
    expect(stored.p1).toHaveLength(1);
    expect(notesClient.savePagePatch).not.toHaveBeenCalled();
  });

  it('goes away by itself, but not while it is being used', async () => {
    await mount();
    vi.useFakeTimers();
    await excerpt();
    const notice = screen.getByTestId('excerpt-notice');
    fireEvent.mouseEnter(notice);
    act(() => { vi.advanceTimersByTime(20_000); });
    expect(notice).toBeInTheDocument();
    fireEvent.mouseLeave(notice);
    act(() => { vi.advanceTimersByTime(7_900); });
    expect(notice).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(200); });
    expect(notice).not.toBeInTheDocument();
  });

  it('bounds long page names and paths in the longest languages', async () => {
    const long = 'Vertragsbedingungen_'.repeat(20);
    const tree = await notesClient.listTree();
    vi.mocked(notesClient.listTree).mockResolvedValue({
      ...tree, pages: tree.pages.map((page) => ({ ...page, title: long + page.id })),
    });
    for (const locale of ['de', 'fr']) {
      await mount(vi.fn(), locale);
      await excerpt();
      fireEvent.click((await screen.findAllByTestId('excerpt-change-page')).at(-1)!);
      const option = screen.getAllByTestId('excerpt-page-p2').at(-1)!;
      for (const line of option.querySelectorAll('span')) expect(line).toHaveClass('min-w-0', 'truncate');
      expect(screen.getAllByTestId('excerpt-notice-text').at(-1)).toHaveClass('min-w-0', 'wrap-anywhere');
      expect(screen.getAllByTestId('excerpt-page-list').at(-1)).toHaveClass('max-h-48', 'overflow-y-auto');
      setActiveNotesPageId('p1');
    }
  });

  it('hands the wanted card to an open canvas, or to the next one that opens the page', () => {
    const seen: string[] = [];
    const stop = subscribeNotesBlock((pageId, blockId) => {
      if (pageId !== 'p1') return false;
      seen.push(blockId);
      return true;
    });
    requestNotesBlock('p1', 'a');
    expect(seen).toEqual(['a']);
    expect(takePendingNotesBlock('p1')).toBeNull();
    requestNotesBlock('p2', 'b');
    expect(takePendingNotesBlock('p1')).toBeNull();
    expect(takePendingNotesBlock('p2')).toBe('b');
    expect(takePendingNotesBlock('p2')).toBeNull();
    stop();
  });

  it('reads shared active notes page id across windows and emits excerpt receipt for snapshots (Package C)', async () => {
    const { appendSnapshotToCanvas, subscribeNotesToast } = await import('../services/notesBridge');
    window.localStorage.setItem('omniview:active-notes-page-id', 'pg-other-win');
    expect(getActiveNotesPageId()).toBe('pg-other-win');

    vi.mocked(notesClient.appendImageBlock).mockResolvedValue({
      page_id: 'pg-other-win',
      block: { id: 'img-snap-1', updated_at: 100 } as never,
    } as never);
    const toasts: Array<{ messageKey: string; hasExcerpt: boolean }> = [];
    const stop = subscribeNotesToast((p) => {
      toasts.push({ messageKey: p.messageKey, hasExcerpt: Boolean(p.excerpt) });
    });
    try {
      await appendSnapshotToCanvas({ pngBytes: new Uint8Array([1, 2, 3]), defaults });
      expect(toasts).toEqual([{ messageKey: 'notes.snapshot_sent', hasExcerpt: true }]);
    } finally {
      stop();
    }
  });
});
