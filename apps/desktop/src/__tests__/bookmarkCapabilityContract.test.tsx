import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { I18nextProvider } from 'react-i18next';
import { BookmarkTools } from '../features/bookmarks/BookmarkTools';
import { initI18nWithManifest } from '../i18n';
import { docClient, engineClient } from '../services/engineClient';
import { collectViewerCommands } from '../utils/commandRegistry';
import { getViewerComponent, registerViewer, type ViewerHostProps } from '../viewers/registry';
import { ViewerHostModeContext } from '../viewers/ViewerHostModeContext';
import { startRustContractBridge, type RustContractBridge } from './support/rustContractBridge.mjs';

// The probe owns only its local location, its display, and the mapping to a stable anchor.
function SectionProbe({ tab }: ViewerHostProps) {
  const [section, setSection] = useState(1);
  return <div className="flex min-h-0 min-w-0 flex-col">
    <output data-testid="probe-location">{section}</output>
    <button onClick={() => setSection(2)}>B</button>
    <BookmarkTools tab={tab} capability={{
      capture: () => ({ title: `Section ${section}`, preview: null,
        anchor: { kind: 'custom', format: 'section-probe', payload: section } }),
      reveal: ({anchor}) => { if (anchor.kind === 'custom' && typeof anchor.payload === 'number') setSection(anchor.payload); },
    }} />
  </div>;
}

let bridge: RustContractBridge | undefined;
afterEach(async () => { vi.restoreAllMocks(); clearMocks(); await bridge?.close(); bridge = undefined; });

it('an unlisted viewer inherits bookmark controls, persistent toggle and ID deletion with only a position adapter', async () => {
  bridge = await startRustContractBridge();
  const backend = bridge;
  mockIPC((command, args) => backend.request(command, args));
  vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const uri = bridge.fixtures.unicode;
  const kind = 'section-probe';
  registerViewer(kind, SectionProbe);
  const Viewer = getViewerComponent(kind)!;
  const mount = async (preview = false) => {
    const tab = { ...await docClient.docOpen(uri), viewer_kind: kind };
    const view = render(<I18nextProvider i18n={i18n}><ViewerHostModeContext.Provider value={preview ? 'preview' : 'formal'}>
      <Viewer tab={tab} /></ViewerHostModeContext.Provider></I18nextProvider>);
    return { ...view, docId: tab.doc_id };
  };
  const first = await mount();
  fireEvent.click(await screen.findByTestId('viewer-bookmark-add-btn'));
  await screen.findByRole('button', { name:'Section 1' });
  fireEvent.click(screen.getByText('B'));
  fireEvent.keyDown(window, { key:'F2' });
  await screen.findByRole('button', { name:'Section 2' });
  const saved = await docClient.docListBookmarks(first.docId);
  expect(saved.map(b => b.anchor).map(a => a.kind === 'custom' && a.payload).sort()).toEqual([1,2]);
  act(() => collectViewerCommands(first.docId).find(c => c.id === 'bookmark.toggle')!.run());
  await waitFor(() => expect(screen.queryByRole('button', { name:'Section 2' })).toBeNull());
  expect(screen.getByRole('button', {name:'Section 1'})).toBeVisible();
  first.unmount();
  await docClient.docClose(first.docId);
  await bridge.request('contract.restart_engine', null);
  const second = await mount();
  fireEvent.click(screen.getByText('B'));
  fireEvent.click(await screen.findByRole('button', { name:'Section 1' }));
  expect(screen.getByTestId('probe-location')).toHaveTextContent('1');
  const id = saved.find(b => b.title === 'Section 1')!.id;
  fireEvent.click(within(screen.getByTestId(`viewer-bookmark-item-${id}`)).getByRole('button', {name:'Delete bookmark'}));
  await waitFor(() => expect(screen.queryByRole('button', {name:'Section 1'})).toBeNull());
  expect(await docClient.docListBookmarks(second.docId)).toEqual([]);
  second.unmount();
  const list = vi.spyOn(engineClient, 'docListBookmarks');
  const write = vi.spyOn(engineClient, 'docApplyBookmarkIntent');
  const isolated = await mount(true);
  fireEvent.keyDown(window, {key:'F2'});
  expect(screen.queryByTestId('viewer-bookmark-add-btn')).toBeNull();
  expect(collectViewerCommands(isolated.docId)).toEqual([]);
  expect(list).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
  isolated.unmount();
}, 180_000);

it('ADR-022: replaced content lists old bookmarks for review; confirming keeps one, clearing drops the rest', async () => {
  bridge = await startRustContractBridge();
  const backend = bridge;
  mockIPC((command, args) => backend.request(command, args));
  vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const uri = bridge.fixtures.tail;
  registerViewer('section-probe', SectionProbe);
  const old = await docClient.docOpen(uri);
  for (const payload of [1, 2]) {
    await docClient.docUpsertBookmark(old.doc_id, null, `Section ${payload}`, { kind: 'custom', format: 'section-probe', payload });
  }
  await docClient.docClose(old.doc_id);
  await bridge.request('contract.mutate_tail', { operation: 'replace' });
  const tab = { ...await docClient.docOpen(uri), viewer_kind: 'section-probe' };
  const Viewer = getViewerComponent('section-probe')!;
  const view = render(<I18nextProvider i18n={i18n}><ViewerHostModeContext.Provider value="formal"><Viewer tab={tab} />
    </ViewerHostModeContext.Provider></I18nextProvider>);
  expect(await screen.findByTestId('bookmark-review-header')).toHaveTextContent('Content changed, check positions (2)');
  const [keep] = await docClient.docListBookmarks(tab.doc_id);
  fireEvent.click(screen.getByTestId(`bookmark-confirm-${keep.id}`));
  await waitFor(() => expect(screen.getByTestId('bookmark-review-header')).toHaveTextContent('(1)'));
  fireEvent.click(screen.getByTestId('bookmark-review-clear-btn'));
  fireEvent.click(screen.getByTestId('bookmark-review-clear-btn'));
  await waitFor(() => expect(screen.queryByTestId('bookmark-review-header')).toBeNull());
  expect(await docClient.docListBookmarks(tab.doc_id)).toMatchObject([{ id: keep.id, needs_review: false }]);
  view.unmount();
}, 180_000);
