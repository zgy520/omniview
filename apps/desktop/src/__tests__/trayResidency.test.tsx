import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocOpenResponse } from '../types/core';
import { App } from '../App';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import * as transport from '../services/transport';
import { editorClient } from '../services/editorClient';
import { initEditorSessionCache, removeEditorSessionCache } from '../services/editorSessionCache';
import { updateEditorPrefs } from '../services/phase2Prefs';
import {
  clearImageDirectoryCache,
  getHeldSiblingWindow,
  holdSiblingWindow,
} from '../components/image/imageDirectoryCache';
import { useAppStore } from '../store/appStore';
import { registerDirtyGuard } from '../utils/dirtyGuardRegistry';
import { wholeDirectory } from './support/imageSiblings';

function makeDoc(docId: number, uri: string, title: string, viewerKind = 'text'): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `fid-${docId}`,
    fast_fingerprint: `fp-${docId}`,
    canonical_key: `key-${docId}`,
    identity_verified: true,
    uri,
    viewer_kind: viewerKind,
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: true,
      edit: false,
      export: false,
    },
    last_anchor: null,
    zoom_scale: 1.0,
    view_state: null,
    metadata: {
      title,
      mime_or_ext: viewerKind === 'pdf' ? 'pdf' : 'txt',
      size_bytes: 128,
    },
    open_ms: 5,
  };
}

/**
 * Renders the shell and waits until startup has finished: the tray texts are sent only after
 * the saved preferences are applied and the close / quit listeners are registered.
 */
async function renderShell(options: { closeToTrayPref?: boolean | null } = {}) {
  const { closeToTrayPref = null } = options;
  if (closeToTrayPref !== null) {
    const prevPrefsGet = vi.spyOn(engineClient, 'prefsGet');
    prevPrefsGet.mockImplementation(async (key) =>
      key === 'close_to_tray' ? (closeToTrayPref as never) : null,
    );
  }
  const labelsSpy = vi.spyOn(engineClient, 'traySetLabels').mockResolvedValue();
  const destroySpy = vi.spyOn(engineClient, 'trayDestroy').mockResolvedValue();
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  render(
    <I18nextProvider i18n={i18n}>
      <App />
    </I18nextProvider>,
  );
  if (closeToTrayPref !== false) {
    await waitFor(() => {
      expect(labelsSpy).toHaveBeenCalled();
    });
  } else {
    await waitFor(() => {
      expect(destroySpy).toHaveBeenCalled();
    });
  }
  return { i18n, labelsSpy, destroySpy };
}

function clickWindowClose() {
  fireEvent.click(within(screen.getByTestId('app-titlebar')).getByLabelText('Close'));
}

describe('tray residency: closing hides the window, quitting ends the app', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      viewerStates: {},
      recentFiles: [],
      lastError: null,
      shellErrors: [],
      wakeErrors: {},
      zenMode: false,
      trayHibernated: false,
      hibernatedDocIds: [],
      protectedDocIds: [],
    });
  });

  it('creates the tray icon and hides to tray by default when close_to_tray preference is unset', async () => {
    const hideSpy = vi.spyOn(engineClient, 'windowHideToTray').mockResolvedValue(true);
    const closeSpy = vi.spyOn(engineClient, 'windowClose').mockResolvedValue();
    const { labelsSpy, destroySpy } = await renderShell({ closeToTrayPref: null });

    expect(labelsSpy).toHaveBeenCalled();
    expect(destroySpy).not.toHaveBeenCalled();
    clickWindowClose();
    await waitFor(() => {
      expect(hideSpy).toHaveBeenCalledTimes(1);
    });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('saves state, hides to the tray instead of closing, and can do so again', async () => {
    const order: string[] = [];
    vi.spyOn(engineClient, 'workspaceSave').mockImplementation(async () => {
      order.push('prefs:workspace_session');
      return true;
    });
    const hideSpy = vi.spyOn(engineClient, 'windowHideToTray').mockImplementation(async () => {
      order.push('hide');
      return true;
    });
    const closeSpy = vi.spyOn(engineClient, 'windowClose').mockResolvedValue();
    vi.spyOn(engineClient, 'docClose').mockResolvedValue();
    useAppStore.getState().openTab(makeDoc(1, 'file:///note.txt', 'note.txt'));
    await renderShell();

    clickWindowClose();
    await waitFor(() => {
      expect(hideSpy).toHaveBeenCalledTimes(1);
    });
    expect(order).toContain('prefs:workspace_session');
    expect(order.indexOf('prefs:workspace_session')).toBeLessThan(order.indexOf('hide'));

    // Still running in the tray: the next close has to work too.
    clickWindowClose();
    await waitFor(() => {
      expect(hideSpy).toHaveBeenCalledTimes(2);
    });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['reports no tray icon', async () => false],
    [
      'fails',
      async (): Promise<boolean> => {
        throw new Error('ipc unavailable');
      },
    ],
  ])('closes for real when hiding %s', async (_case, hide) => {
    const hideSpy = vi.spyOn(engineClient, 'windowHideToTray').mockImplementation(hide);
    const closeSpy = vi.spyOn(engineClient, 'windowClose').mockResolvedValue();
    vi.spyOn(engineClient, 'docClose').mockResolvedValue();
    useAppStore.getState().openTab(makeDoc(1, 'file:///note.txt', 'note.txt'));
    await renderShell();

    clickWindowClose();
    await waitFor(() => {
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
    expect(hideSpy).toHaveBeenCalledTimes(1);
  });

  it('closes for real when the saved preference turns close-to-tray off', async () => {
    const workspaceSave = vi.spyOn(engineClient, 'workspaceSave').mockResolvedValue(true);
    const hideSpy = vi.spyOn(engineClient, 'windowHideToTray').mockResolvedValue(true);
    const closeSpy = vi.spyOn(engineClient, 'windowClose').mockResolvedValue();
    useAppStore.getState().openTab(makeDoc(1, 'file:///note.txt', 'note.txt'));
    await renderShell({ closeToTrayPref: false });

    clickWindowClose();
    await waitFor(() => {
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
    expect(workspaceSave).toHaveBeenCalledWith(expect.objectContaining({ snapshot: expect.anything() }));
    expect(hideSpy).not.toHaveBeenCalled();
  });

  it('persists the settings toggle and applies it to the next close', async () => {
    const prefsSetSpy = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    const hideSpy = vi.spyOn(engineClient, 'windowHideToTray').mockResolvedValue(true);
    const closeSpy = vi.spyOn(engineClient, 'windowClose').mockResolvedValue();
    const { destroySpy } = await renderShell();

    fireEvent.click(screen.getByLabelText('Settings'));
    fireEvent.click(await screen.findByTestId('settings-category-desktop'));
    const toggle = await screen.findByTestId('close-to-tray-toggle');
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(prefsSetSpy).toHaveBeenCalledWith('close_to_tray', false);
      expect(destroySpy).toHaveBeenCalled();
    });
    expect(screen.getByTestId('close-to-tray-toggle')).not.toBeChecked();
    fireEvent.click(within(screen.getByTestId('settings-modal')).getByText('Close'));

    clickWindowClose();
    await waitFor(() => {
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
    expect(hideSpy).not.toHaveBeenCalled();
  });

  it('saves state and closes when Quit is chosen from the tray menu', async () => {
    let requestQuit: (() => void) | undefined;
    vi.spyOn(engineClient, 'onQuitRequested').mockImplementation(async (handler) => {
      requestQuit = handler;
      return () => {};
    });
    const order: string[] = [];
    vi.spyOn(engineClient, 'workspaceSave').mockImplementation(async () => {
      order.push('prefs:workspace_session');
      return true;
    });
    const hideSpy = vi.spyOn(engineClient, 'windowHideToTray').mockResolvedValue(true);
    const closeSpy = vi.spyOn(engineClient, 'windowClose').mockImplementation(async () => {
      order.push('close');
    });
    useAppStore.getState().openTab(makeDoc(1, 'file:///note.txt', 'note.txt'));
    await renderShell();
    expect(requestQuit).toBeDefined();

    act(() => {
      requestQuit?.();
    });
    await waitFor(() => {
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
    expect(order).toContain('prefs:workspace_session');
    expect(order.indexOf('prefs:workspace_session')).toBeLessThan(order.indexOf('close'));
    expect(hideSpy).not.toHaveBeenCalled();
  });

  it('vetoes native quit if the draft changes during workspace save and respects a peer cancellation', async () => {
    let quit!: () => void;
    vi.spyOn(engineClient, 'onQuitRequested').mockImplementation(async (handler) => {
      quit = handler;
      return () => {};
    });
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    const persist = vi.spyOn(engineClient, 'workspaceSave').mockResolvedValue(true);
    const close = vi.spyOn(engineClient, 'windowClose').mockResolvedValue();
    const defer = vi.spyOn(engineClient, 'trayDeferQuit').mockResolvedValue();
    const report = vi.spyOn(engineClient, 'windowReportQuitReady').mockResolvedValue(false);
    const write = vi.spyOn(editorClient, 'writeRecovery').mockResolvedValue();
    useAppStore.getState().openTab(makeDoc(1, 'file:///note.txt', 'note.txt'));
    await renderShell();
    await updateEditorPrefs({ preserveDraftsOnExit: true });
    const runtime = vi.spyOn(transport, 'isTauriRuntime').mockReturnValue(true);
    const entry = initEditorSessionCache({
      draftId: 'quit', viewId: 'draft-view', docId: -1, content: 'first', title: 'draft', uri: null,
      encoding: 'utf8', lineEnding: 'lf', dirty: true, missing: false, savedAny: false,
      wordWrap: false, fontSize: 13, mdPreviewOpen: false, autoSave: false, revision: 1,
    });
    try {
      persist.mockImplementationOnce(async () => {
        entry.content = 'latest';
        entry.revision = 2;
        return true;
      });
      act(quit);
      await waitFor(() => expect(report).toHaveBeenCalledWith(false));
      expect(defer).toHaveBeenCalledBefore(write);
      expect(write).toHaveBeenCalledWith(expect.objectContaining({ content: 'first' }));
      act(quit);
      await waitFor(() => expect(report).toHaveBeenCalledWith(true));
      expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ content: 'latest' }));
      expect(close).not.toHaveBeenCalled();
    } finally {
      runtime.mockRestore();
      removeEditorSessionCache(entry.draftId);
      await updateEditorPrefs({ preserveDraftsOnExit: false });
    }
  });

  it('holds input after agreeing to quit and takes the discard back when a peer cancels', async () => {
    let quit!: () => void;
    let cancelled!: () => void;
    vi.spyOn(engineClient, 'onQuitRequested').mockImplementation(async (handler) => {
      quit = handler;
      return () => {};
    });
    vi.spyOn(engineClient, 'onQuitCancelled').mockImplementation(async (handler) => {
      cancelled = handler;
      return () => {};
    });
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    vi.spyOn(engineClient, 'workspaceSave').mockResolvedValue(true);
    vi.spyOn(engineClient, 'trayDeferQuit').mockResolvedValue();
    const report = vi.spyOn(engineClient, 'windowReportQuitReady').mockResolvedValue(true);
    const write = vi.spyOn(editorClient, 'writeRecovery').mockResolvedValue();
    vi.spyOn(editorClient, 'discardRecovery').mockResolvedValue();
    const closeDraft = vi.spyOn(editorClient, 'closeDraft').mockResolvedValue();
    useAppStore.getState().openTab(makeDoc(1, 'file:///note.txt', 'note.txt'));
    await renderShell();
    const runtime = vi.spyOn(transport, 'isTauriRuntime').mockReturnValue(true);
    const entry = initEditorSessionCache({
      draftId: 'hold', viewId: 'hold-view', docId: -1, content: 'mine', title: 'draft', uri: null,
      encoding: 'utf8', lineEnding: 'lf', dirty: true, missing: false, savedAny: false,
      wordWrap: false, fontSize: 13, mdPreviewOpen: false, autoSave: false, revision: 1,
    });
    try {
      act(quit);
      fireEvent.click(await screen.findByTestId('dirty-close-discard'));
      await waitFor(() => expect(report).toHaveBeenCalledWith(true));
      const hold = screen.getByTestId('quit-hold');
      expect(hold).toHaveAttribute('aria-modal', 'true');
      await waitFor(() => expect(hold.contains(document.activeElement)).toBe(true));
      expect(entry.dirty).toBe(false);

      act(cancelled);
      await waitFor(() => expect(screen.queryByTestId('quit-hold')).toBeNull());
      expect(entry.dirty).toBe(true);
      expect(closeDraft).not.toHaveBeenCalled();
      await waitFor(() => expect(write).toHaveBeenCalledWith(expect.objectContaining({ content: 'mine' })));

      // This window can call it off as well.
      act(quit);
      fireEvent.click(await screen.findByTestId('dirty-close-discard'));
      fireEvent.click(await screen.findByTestId('quit-hold-cancel'));
      expect(report).toHaveBeenLastCalledWith(false);
      expect(entry.dirty).toBe(true);
    } finally {
      runtime.mockRestore();
      removeEditorSessionCache(entry.draftId);
    }
  });

  it('does not agree to quit while a canvas has become dirty again', async () => {
    let quit!: () => void;
    vi.spyOn(engineClient, 'onQuitRequested').mockImplementation(async (handler) => {
      quit = handler;
      return () => {};
    });
    let quitting = false;
    let canvasDirty = false;
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    vi.spyOn(engineClient, 'workspaceSave').mockImplementation(async () => {
      canvasDirty = quitting;
      return true;
    });
    const report = vi.spyOn(engineClient, 'windowReportQuitReady').mockResolvedValue(true);
    useAppStore.getState().openTab(makeDoc(1, 'file:///note.txt', 'note.txt'));
    await renderShell();
    const runtime = vi.spyOn(transport, 'isTauriRuntime').mockReturnValue(true);
    const unregister = registerDirtyGuard({
      viewId: 'canvas-view', isDirty: () => canvasDirty, getTitle: () => 'Page',
    });
    try {
      quitting = true;
      act(quit);
      await waitFor(() => expect(report).toHaveBeenCalled());
      expect(report).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith(false);
      expect(screen.queryByTestId('quit-hold')).toBeNull();
    } finally {
      runtime.mockRestore();
      unregister();
    }
  });

  it('sends the tray texts in the active language and again after switching it', async () => {
    const { labelsSpy } = await renderShell();
    expect(labelsSpy).toHaveBeenLastCalledWith({
      tooltip: 'OmniView',
      open: 'Open OmniView',
      snapshot: 'Capture Snapshot',
      quit: 'Quit',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const langSelect = await screen.findByTestId('settings-language-select');
    fireEvent.change(langSelect, { target: { value: 'zh-CN' } });
    await waitFor(() => {
      expect(labelsSpy).toHaveBeenLastCalledWith({
        tooltip: 'OmniView',
        open: '打开 OmniView',
        snapshot: '截图',
        quit: '退出',
      });
    });
  });

  it('deep-hibernates open non-encrypted tabs on tray hide, skips protected encrypted PDF, and lazily wakes active tab first', async () => {
    const doc1 = makeDoc(101, 'file:///D:/a.txt', 'a.txt');
    const doc2 = makeDoc(102, 'file:///D:/b.txt', 'b.txt');
    const docProtected = makeDoc(103, 'file:///D:/secret.pdf', 'secret.pdf', 'pdf');
    useAppStore.setState({
      tabs: [doc1, doc2, docProtected],
      activeDocId: 101,
      protectedDocIds: [103],
    });

    vi.spyOn(engineClient, 'windowHideToTray').mockResolvedValue(true);
    const closeDocSpy = vi.spyOn(engineClient, 'docClose').mockResolvedValue();
    const reopened1 = makeDoc(201, 'file:///D:/a.txt', 'a.txt');
    const reopened2 = makeDoc(202, 'file:///D:/b.txt', 'b.txt');
    const openDocSpy = vi
      .spyOn(engineClient, 'docOpen')
      .mockImplementation(async (uri: string) => {
        if (uri === 'file:///D:/a.txt') return reopened1;
        if (uri === 'file:///D:/b.txt') return reopened2;
        throw new Error(`unexpected open ${uri}`);
      });
    const workspaceSave = vi.spyOn(engineClient, 'workspaceSave').mockResolvedValue(true);
    const closeWinSpy = vi.spyOn(engineClient, 'windowClose').mockResolvedValue();

    let requestQuit: (() => void) | undefined;
    vi.spyOn(engineClient, 'onQuitRequested').mockImplementation(async (handler) => {
      requestQuit = handler;
      return () => {};
    });

    await renderShell();

    // 1. Hide to tray: unmounts viewer, closes non-protected sessions 101 and 102, keeps protected 103.
    clickWindowClose();
    await waitFor(() => {
      expect(screen.getByTestId('tray-hibernated-placeholder')).toBeInTheDocument();
    });
    expect(closeDocSpy).toHaveBeenCalledWith(101);
    expect(closeDocSpy).toHaveBeenCalledWith(102);
    expect(closeDocSpy).not.toHaveBeenCalledWith(103);
    expect(useAppStore.getState().tabs).toHaveLength(3);
    expect(useAppStore.getState().hibernatedDocIds).toEqual([101, 102]);
    expect(openDocSpy).not.toHaveBeenCalled();

    // 2. Wake from tray via focus: lazily reopens ONLY active tab (101 -> 201), keeping 102 hibernated.
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => {
      expect(openDocSpy).toHaveBeenCalledTimes(1);
    });
    expect(openDocSpy).toHaveBeenCalledWith('file:///D:/a.txt', { recentEpoch: 1 });
    await waitFor(() => {
      expect(useAppStore.getState().activeDocId).toBe(201);
    });
    expect(useAppStore.getState().hibernatedDocIds).toEqual([102]);

    // 3. Selecting background tab 102 wakes it lazily -> 202.
    act(() => {
      useAppStore.getState().selectTab(102);
    });
    await waitFor(() => {
      expect(openDocSpy).toHaveBeenCalledWith('file:///D:/b.txt', { recentEpoch: 1 });
    });
    await waitFor(() => {
      expect(useAppStore.getState().activeDocId).toBe(202);
      expect(useAppStore.getState().hibernatedDocIds).toEqual([]);
    });

    // 4. Hide again and quit from tray: workspace_session retains all 3 tab URIs.
    clickWindowClose();
    await waitFor(() => {
      expect(screen.getByTestId('tray-hibernated-placeholder')).toBeInTheDocument();
    });
    act(() => {
      requestQuit?.();
    });
    await waitFor(() => {
      expect(closeWinSpy).toHaveBeenCalledTimes(1);
    });
    expect(workspaceSave).toHaveBeenCalledWith({ restoreEpoch: 1, seq: expect.any(Number), snapshot: {
      open_uris: ['file:///D:/a.txt', 'file:///D:/b.txt', 'file:///D:/secret.pdf'],
      active_uri: 'file:///D:/b.txt',
    } });
  });

  it('S7: closes non-protected sessions and clears frontend caches before windowHideToTray', async () => {
    clearImageDirectoryCache();
    const albumImage = 'file:///D:/album/01.jpg';
    holdSiblingWindow(
      albumImage,
      wholeDirectory([
        { uri: albumImage, display_name: '01.jpg', size_bytes: 1024, modified_at: null },
      ]),
    );
    expect(getHeldSiblingWindow(albumImage, 'name', 'en')).not.toBeNull();

    const doc1 = makeDoc(301, 'file:///D:/album/01.jpg', '01.jpg', 'image');
    const doc2 = makeDoc(302, 'file:///D:/notes.txt', 'notes.txt', 'text');
    const docProtected = makeDoc(303, 'file:///D:/secret.pdf', 'secret.pdf', 'pdf');
    useAppStore.setState({
      tabs: [doc1, doc2, docProtected],
      activeDocId: 301,
      protectedDocIds: [303],
    });

    const order: string[] = [];
    vi.spyOn(engineClient, 'docClose').mockImplementation(async (docId) => {
      order.push(`close:${docId}`);
    });
    const hideSpy = vi.spyOn(engineClient, 'windowHideToTray').mockImplementation(async () => {
      order.push('hide');
      return true;
    });
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();

    await renderShell();
    clickWindowClose();

    await waitFor(() => {
      expect(hideSpy).toHaveBeenCalledTimes(1);
    });
    expect(order.indexOf('close:301')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('close:302')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('close:301')).toBeLessThan(order.indexOf('hide'));
    expect(order.indexOf('close:302')).toBeLessThan(order.indexOf('hide'));
    expect(order).not.toContain('close:303');
    expect(useAppStore.getState().trayHibernated).toBe(true);
    expect(getHeldSiblingWindow(albumImage, 'name', 'en')).toBeNull();
  });
});
