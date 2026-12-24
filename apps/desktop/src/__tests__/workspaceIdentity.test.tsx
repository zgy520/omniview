import { act, render, renderHook, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../App';
import { useEpubBookmarks } from '../components/epub/useEpubBookmarks';
import { usePdfBookmarks } from '../components/pdf/usePdfBookmarks';
import type { DocIdentity, EngineEvent } from '../generated/core';
import { initI18nWithManifest } from '../i18n';
import { engineClient as client } from '../services/engineClient';
import { createDormantTabPlaceholder, useAppStore } from '../store/appStore';
import { createReadingProgress } from '../utils/readingProgress';

const state = useAppStore.getState;
const uri = 'file:///samples/identity.log';
const opened = { ...createDormantTabPlaceholder(uri, 41), viewer_kind: 'probe', file_id: 'initial' };
const identity = { doc_id: opened.doc_id, file_id: 'confirmed', canonical_key: 'blake3:final' };
const event = { ...identity, event: 'hash_computed', previous_file_id: opened.file_id } as const;
let send: (event: EngineEvent) => void;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  vi.spyOn(client, 'onEngineEvent').mockImplementation(async fn => { send = fn; return () => {}; });
  vi.spyOn(client, 'takeLaunchFileUris').mockResolvedValue([]);
  vi.spyOn(client, 'prefsGet').mockResolvedValue(null);
  vi.spyOn(client, 'docListRecent').mockResolvedValue([]);
  vi.spyOn(client, 'docGetIdentity').mockResolvedValue(identity);
  vi.spyOn(client, 'docSaveReadingState').mockResolvedValue();
});

afterEach(() => { vi.restoreAllMocks(); });

async function mount() {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  render(<I18nextProvider i18n={i18n}><App /></I18nextProvider>);
  await waitFor(() => expect(client.takeLaunchFileUris).toHaveBeenCalled());
}

it.each(['open', 'restore', 'replace'])('recovers a hash delivered before %s without trusting a previous hash', async path => {
  const response = { ...opened, canonical_key: 'blake3:old' };
  if (path === 'open') {
    vi.mocked(client.takeLaunchFileUris).mockResolvedValue([uri]);
  } else if (path === 'restore') {
    vi.mocked(client.prefsGet).mockImplementation(async key => key === 'workspace_session'
      ? { open_uris: [uri], active_uri: uri } : null);
  }
  vi.spyOn(client, 'docOpen').mockImplementation(async () => { send(event); return response; });
  await mount();
  if (path === 'replace') {
    act(() => {
      state().appendDormantTabs([createDormantTabPlaceholder(uri, -1)], { activateDocId: null });
      send(event);
      expect(state().replaceTab(-1, response)).toBe(true);
    });
  }
  await waitFor(() => expect(state().tabs[0]).toMatchObject({ ...identity, identity_verified: true }));
  act(() => send(event));
  expect(state().identityRevisions).toEqual({ 41: 1 });
  expect(client.docGetIdentity).toHaveBeenCalledExactlyOnceWith(41);
  expect(client.docSaveReadingState).not.toHaveBeenCalled();
});

it('does not query verified opens, discarded duplicates or dormant tabs', async () => {
  await mount();
  act(() => {
    state().openTab({ ...opened, ...identity, identity_verified: true });
    expect(state().openTab({ ...opened, doc_id: 42 })).toBe(false);
    state().appendDormantTabs([createDormantTabPlaceholder(`${uri}.other`, -2)]);
    send(event);
  });
  expect(client.docGetIdentity).not.toHaveBeenCalled();
  expect(state().identityRevisions).toEqual({});
});

it.each(['text', 'image', 'pdf', 'epub', 'office'])('preserves the active %s reading snapshot across an event and a late lookup', async viewer_kind => {
  const pending = deferred<DocIdentity>();
  vi.mocked(client.docGetIdentity).mockReturnValue(pending.promise);
  await mount();
  const view = { position: 77, mode: viewer_kind };
  const anchor = { kind: 'text_byte_range', start_byte: 99, end_byte: 99, line_hint: 77 } as const;
  act(() => {
    state().openTab({ ...opened, viewer_kind }, { activate: false });
    state().selectTab(null);
    state().updateTabAnchor(41, anchor);
    state().updateTabViewState(41, view, 1.75);
    state().setViewerState(41, view);
    send(event);
  });
  await act(async () => pending.resolve({ ...identity, file_id: 'obsolete', canonical_key: 'obsolete' }));
  expect(state().tabs[0]).toMatchObject({ ...identity, last_anchor: anchor, view_state: view, zoom_scale: 1.75 });
  expect(state().viewerStates[41]).toBe(view);
  expect(state().identityRevisions).toEqual({ 41: 1 });
  expect(client.docGetIdentity).toHaveBeenCalledExactlyOnceWith(41);
  expect(client.docSaveReadingState).not.toHaveBeenCalled();
});

it.each(['null', 'error'])('continues listening after a lookup returns %s', async result => {
  if (result === 'null') vi.mocked(client.docGetIdentity).mockResolvedValue(null);
  else vi.mocked(client.docGetIdentity).mockRejectedValue(new Error('unavailable'));
  await mount();
  await act(async () => { state().openTab(opened); });
  expect(state().tabs[0].identity_verified).toBe(false);
  act(() => send({ ...event, file_id: opened.file_id }));
  expect(state().tabs[0]).toMatchObject({ identity_verified: true, canonical_key: identity.canonical_key });
  expect(state().identityRevisions).toEqual({});
  expect(client.docGetIdentity).toHaveBeenCalledTimes(1);
});

it.each(['closed', 'replaced', 'hibernated'])('drops results and events for a %s session', async path => {
  const pending = deferred<DocIdentity>();
  vi.mocked(client.docGetIdentity).mockReturnValue(pending.promise);
  await mount();
  act(() => {
    state().openTab(opened);
    if (path === 'closed') state().closeTab(41);
    if (path === 'replaced') state().replaceTab(41, { ...opened, doc_id: 42, identity_verified: true, canonical_key: 'new' });
    if (path === 'hibernated') { state().selectTab(null); state().markDocHibernated(41); }
  });
  const before = state().tabs;
  await act(async () => { pending.resolve(identity); send(event); });
  expect(state().tabs).toBe(before);
  expect(state().identityRevisions).toEqual({});
  expect(client.docGetIdentity).toHaveBeenCalledExactlyOnceWith(41);
});

it('refreshes PDF and EPUB bookmark consumers once and ignores obsolete lists', async () => {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const old = deferred<[]>();
  const list = vi.spyOn(client, 'docListBookmarks').mockReturnValueOnce(old.promise).mockReturnValueOnce(old.promise)
    .mockImplementation(async id => [{ id: `new-${id}`, title: 'WS08', stale: false, needs_review: false, preview: null,
       created_at: 1, anchor: id === 41 ? { kind: 'pdf_page_rect', page_index: 0, x:0, y:0, w:1, h:1 } :
         {kind:'epub_cfi',spine_index:0,cfi:'epubcfi(/6/2!/4/0)'} }]);
  state().openTab({ ...opened, viewer_kind: 'pdf' });
  state().openTab({ ...opened, doc_id: 42, uri: `${uri}.epub`, viewer_kind: 'epub' });
  const progress = createReadingProgress(42);
  const { result } = renderHook(() => {
    const pdf = usePdfBookmarks({...opened, viewer_kind:'pdf'}, [], true, 'main', 0, vi.fn(), vi.fn());
    const epub = useEpubBookmarks({tab:{...opened, doc_id:42, viewer_kind:'epub'}, progress, spine:[], ready:true,
      currentPosition:() => null, surface:'main', setStaleAnchorToast: vi.fn(), navigate:vi.fn(), navigationVersion:() => 1});
    return [pdf.items, epub.bookmarks];
  }, { wrapper: ({ children }) => <I18nextProvider i18n={i18n}>{children}</I18nextProvider> });
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  await act(async () => {
    state().confirmIdentity(identity);
    state().confirmIdentity({ ...identity, doc_id: 42 });
  });
  expect(result.current).toMatchObject([[{ id: 'new-41' }], [{ id: 'new-42' }]]);
  await act(async () => { old.resolve([]); state().confirmIdentity(identity); });
  expect(result.current).toMatchObject([[{ id: 'new-41' }], [{ id: 'new-42' }]]);
  expect(list).toHaveBeenCalledTimes(4);
});
