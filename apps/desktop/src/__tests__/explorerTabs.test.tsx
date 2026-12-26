import { fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenTabsBar } from '../components/OpenTabsBar';
import { initI18nWithManifest } from '../i18n';
import { normalizedViewOrder, useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/core';

function makeDoc(docId: number, uri: string): DocOpenResponse {
  return {
    doc_id: docId, file_id: `file-${docId}`, uri, viewer_kind: 'text',
    capabilities: { read: true, search: true, outline: false, text_extract: true, edit: false, export: false },
    metadata: { title: uri.split('/').pop() ?? '', mime_or_ext: 'txt', size_bytes: 1 },
    fast_fingerprint: 'a'.repeat(64), canonical_key: null, identity_verified: false,
    last_anchor: null, zoom_scale: 1, view_state: null, open_ms: 1,
  };
}

const store = () => useAppStore.getState();
const bar = () => normalizedViewOrder(store()).map((ref) => (ref.kind === 'document' ? ref.docId : ref.viewId));

describe('EXP-32 files opened from a folder stay next to it', () => {
  beforeEach(() => {
    useAppStore.setState({
      tabs: [], directoryTabs: [], activeDirectoryViewId: null, secondaryDirectoryViewId: null, viewOrder: [],
      previousLocation: { current: null, previous: null }, closedDirectoryTabs: [], docSources: {},
      activeDocId: null, viewBindings: {}, activeViewId: null, secondaryDocId: null, focusedPane: 'primary',
      pinnedDocIds: [], pinnedUris: [], closedTabs: [], closedTabUris: [], hibernatedDocIds: [],
    });
  });

  function openFrom(viewId: string, docId: number) {
    const uri = `file:///D:/work/${docId}.txt`;
    store().openTab(makeDoc(docId, uri), { source: { viewId, uri: 'file:///D:/work/' } });
  }

  it('EXP-49 keeps independent sources through split, reload and close of a duplicate URI', () => {
    const a = 'file:///D:/a/';
    const b = 'file:///D:/b/';
    const first = { viewId: store().openDirectoryTab(a), uri: a };
    const second = { viewId: store().openDirectoryTab(b), uri: b };
    const uri = 'file:///D:/shared.txt';
    store().openTab(makeDoc(1, uri), { source: first });
    store().openTab(makeDoc(2, uri), { source: second, allowDuplicate: true, openInSecondary: true });
    expect(bar()).toEqual([first.viewId, 1, second.viewId, 2]);
    expect(store().secondaryDocId).toBe(2);
    expect(store().replaceTab(1, makeDoc(3, uri), { allowDuplicate: true })).toBe(true);
    expect(store().returnToSource(1)).toBe(false);
    store().exitSplit();
    expect(store().returnToSource(3)).toBe(true);
    expect(store().activeDirectoryViewId).toBe(first.viewId);
    store().closeTab(3);
    expect(Object.values(store().docSources)).toEqual([second]);
    expect(store().returnToSource(2)).toBe(true);
    expect(store().activeDirectoryViewId).toBe(second.viewId);
    store().closeDirectoryTab(second.viewId);
    store().setDocSource(2, second);
    expect(store().returnToSource(2)).toBe(false);
    expect(store().docSources).toEqual({});
  });

  it('groups them after the folder, in open order, however many tabs follow', () => {
    const dir = store().openDirectoryTab('file:///D:/work/');
    for (let id = 1; id <= 20; id += 1) store().openTab(makeDoc(id, `file:///D:/other/${id}.txt`));
    openFrom(dir, 101);
    openFrom(dir, 102);
    expect(bar().slice(0, 4)).toEqual([dir, 101, 102, 1]);
    // The strip drags by document order, so it must agree with what is shown.
    expect(store().tabs.map((tab) => tab.doc_id).slice(0, 3)).toEqual([101, 102, 1]);
  });

  it('closing the file in front returns to its folder, not to the last tab', () => {
    const dir = store().openDirectoryTab('file:///D:/work/');
    store().openTab(makeDoc(1, 'file:///D:/other/1.txt'));
    openFrom(dir, 101);
    expect(store().activeDirectoryViewId).toBeNull();
    store().closeTab(101);
    expect(store().activeDirectoryViewId).toBe(dir);
    expect(store().docSources).toEqual({});
  });

  it('closing a file in the background, or without a live folder, keeps the old fallback', () => {
    const dir = store().openDirectoryTab('file:///D:/work/');
    openFrom(dir, 101);
    store().openTab(makeDoc(1, 'file:///D:/other/1.txt'));
    store().closeTab(101);
    expect(store().activeDirectoryViewId).toBeNull();
    expect(store().activeDocId).toBe(1);
    openFrom(dir, 102);
    store().closeDirectoryTab(dir);
    store().closeTab(102);
    expect(store().activeDirectoryViewId).toBeNull();
    expect(store().activeDocId).toBe(1);
  });

  it('never places a new file ahead of pinned documents', () => {
    const dir = store().openDirectoryTab('file:///D:/work/');
    store().openTab(makeDoc(1, 'file:///D:/other/1.txt'));
    store().togglePinTab(1);
    openFrom(dir, 101);
    expect(bar()).toEqual([dir, 1, 101]);
    expect(store().tabs.map((tab) => tab.doc_id)).toEqual([1, 101]);
  });

  it('a pinned folder moves to the start of the bar', () => {
    store().openTab(makeDoc(1, 'file:///D:/other/1.txt'));
    const first = store().openDirectoryTab('file:///D:/a/');
    const second = store().openDirectoryTab('file:///D:/b/');
    store().togglePinDirectoryTab(second);
    store().togglePinDirectoryTab(first);
    expect(bar()).toEqual([second, first, 1]);
    store().closeDirectoryTab(second);
    expect(bar()).toContain(second);
  });
});

describe('EXP-61 folder tabs drag with the pointer', () => {
  // HTML5 drag never starts in WebView2 while the native file-drop handler is on.
  const pointer = (target: Element | Window, type: string, clientX: number) =>
    fireEvent(target, new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY: 16 }));

  async function mount(pinned: string[] = []) {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const calls = { reorder: vi.fn(), select: vi.fn(), close: vi.fn() };
    render(
      <I18nextProvider i18n={i18n}>
        <OpenTabsBar
          tabs={[makeDoc(1, 'file:///D:/other/1.txt')]}
          activeDocId={1}
          directoryTabs={['dir-1', 'dir-2'].map((viewId) => ({
            viewId, uri: `file:///D:/${viewId}/`, pinned: pinned.includes(viewId),
          }))}
          viewOrder={[
            { kind: 'directory', viewId: 'dir-1' }, { kind: 'document', docId: 1 }, { kind: 'directory', viewId: 'dir-2' },
          ]}
          onReorderView={calls.reorder}
          onSelectDirectoryTab={calls.select}
          onCloseDirectoryTab={calls.close}
          tabMenuOpen={false}
          tabMenuWrapRef={createRef<HTMLDivElement>()}
          onSelectTab={vi.fn()} onCloseTab={vi.fn()} onCloseOtherTabs={vi.fn()} onCloseAllTabs={vi.fn()}
          onToggleTabMenu={vi.fn()} onCloseTabMenu={vi.fn()} onOpenContextMenu={vi.fn()}
        />
      </I18nextProvider>,
    );
    const place = (id: string, left: number, right: number) =>
      vi.spyOn(screen.getByTestId(id), 'getBoundingClientRect').mockReturnValue(new DOMRect(left, 0, right - left, 36));
    place('tab-bar', 0, 400);
    place('directory-tab-dir-1', 0, 100);
    place('open-tab-1', 100, 200);
    place('directory-tab-dir-2', 200, 300);
    return calls;
  }

  it('moves past documents and folders alike without selecting the tab', async () => {
    const calls = await mount();
    const last = screen.getByTestId('directory-tab-dir-2');
    expect(last).not.toHaveAttribute('draggable', 'true');
    pointer(last, 'pointerdown', 250);
    pointer(window, 'pointermove', 252);
    expect(last).not.toHaveAttribute('data-dragging');
    pointer(window, 'pointermove', 120);
    expect(last).toHaveAttribute('data-dragging', 'true');
    expect(screen.getByTestId('tab-drop-indicator')).toHaveAttribute('data-insert-slot', '1');
    pointer(window, 'pointerup', 120);
    fireEvent.click(last.querySelector('[role=tab]')!);
    expect(calls.reorder).toHaveBeenCalledExactlyOnceWith({ kind: 'directory', viewId: 'dir-2' }, 1);
    expect(calls.select).not.toHaveBeenCalled();
    expect(screen.queryByTestId('tab-drop-indicator')).toBeNull();
  });

  it('stops at pinned folders, and a press on the close button is not a drag', async () => {
    const calls = await mount(['dir-1']);
    const last = screen.getByTestId('directory-tab-dir-2');
    pointer(last, 'pointerdown', 250);
    pointer(window, 'pointermove', 10);
    pointer(window, 'pointerup', 10);
    expect(calls.reorder).toHaveBeenCalledExactlyOnceWith({ kind: 'directory', viewId: 'dir-2' }, 1);
    calls.reorder.mockClear();
    pointer(last.querySelector('[data-tab-no-drag]')!, 'pointerdown', 290);
    pointer(window, 'pointermove', 10);
    pointer(window, 'pointerup', 10);
    pointer(screen.getByTestId('directory-tab-dir-1'), 'pointerdown', 50);
    pointer(window, 'pointermove', 290);
    pointer(window, 'pointerup', 290);
    expect(calls.reorder).not.toHaveBeenCalled();
  });
});

describe('EXP-32 folder tab menu', () => {
  async function mount(pinned = false) {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const calls = { pin: vi.fn(), right: vi.fn(), others: vi.fn(), close: vi.fn() };
    render(
      <I18nextProvider i18n={i18n}>
        <OpenTabsBar
          tabs={[makeDoc(1, 'file:///D:/other/1.txt')]}
          activeDocId={null}
          directoryTabs={[{ viewId: 'dir-1', uri: 'file:///D:/work/', pinned }]}
          activeDirectoryViewId="dir-1"
          viewOrder={[{ kind: 'directory', viewId: 'dir-1' }, { kind: 'document', docId: 1 }]}
          onTogglePinDirectoryTab={calls.pin}
          onToggleLockDirectoryTab={vi.fn()}
          onCloseDirectoryTab={calls.close}
          onCloseViewsToRight={calls.right}
          onCloseOtherViews={calls.others}
          tabMenuOpen={false}
          tabMenuWrapRef={createRef<HTMLDivElement>()}
          onSelectTab={vi.fn()} onCloseTab={vi.fn()} onCloseOtherTabs={vi.fn()} onCloseAllTabs={vi.fn()}
          onToggleTabMenu={vi.fn()} onCloseTabMenu={vi.fn()} onOpenContextMenu={vi.fn()}
        />
      </I18nextProvider>,
    );
    fireEvent.contextMenu(screen.getByTestId('directory-tab-dir-1'), { clientX: 40, clientY: 50 });
    return calls;
  }

  it('opens outside the scrolling strip, which would clip it', async () => {
    const calls = await mount();
    const menu = screen.getByTestId('directory-tab-menu-dir-1');
    expect(screen.getByTestId('open-tabs-container').contains(menu)).toBe(false);
    expect(menu.style.insetInlineStart).toBe('40px');
    fireEvent.click(screen.getByTestId('directory-tab-menu-pin'));
    expect(calls.pin).toHaveBeenCalledWith('dir-1');
    expect(screen.queryByTestId('directory-tab-menu-dir-1')).toBeNull();
  });

  it('closes on an outside press and offers the bar-wide actions', async () => {
    const calls = await mount();
    fireEvent.click(screen.getByTestId('directory-tab-menu-close-others'));
    expect(calls.others).toHaveBeenCalledWith('dir-1');
    fireEvent.contextMenu(screen.getByTestId('directory-tab-dir-1'));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId('directory-tab-menu-dir-1')).toBeNull();
  });

  it('a pinned folder offers unpin but not close', async () => {
    await mount(true);
    expect(screen.getByTestId('directory-tab-menu-pin')).toHaveTextContent('Unpin');
    expect(screen.queryByTestId('directory-tab-menu-close')).toBeNull();
  });
});
