import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LightweightTextEditor } from '../components/editor/LightweightTextEditor';
import { useEditorDraftLifecycle } from '../hooks/useEditorDraftLifecycle';
import { reloadTabDocument, type DocTabMutationsContext } from '../hooks/documentOpen/docTabMutations';
import { initI18nWithManifest } from '../i18n';
import { editorClient } from '../services/editorClient';
import {
  clearAllEditorSessionCaches,
  getEditorSessionCache,
  initEditorSessionCache,
  scheduleDraftRecovery,
} from '../services/editorSessionCache';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import {
  confirmCloseViewsDetailed,
  hasDirtyViews,
  resetDirtyGuardRegistryForTests,
  setDirtyPromptResolver,
} from '../utils/dirtyGuardRegistry';

vi.mock('../services/editorClient', () => ({
  editorClient: {
    openFile: vi.fn(),
    save: vi.fn(),
    saveAs: vi.fn(),
    diffWithDisk: vi.fn(),
    writeRecovery: vi.fn(),
    listRecoveries: vi.fn(),
    discardRecovery: vi.fn(),
    closeDraft: vi.fn(),
    pickSaveUri: vi.fn(),
    validateConfig: vi.fn(),
    formatJson: vi.fn(),
    renderMarkdownPreview: vi.fn(),
    savePastedImage: vi.fn(),
  },
}));

const URI = 'file:///D:/work/demo.txt';
const undecodable = { code: 'ENCODING_DETECTION_FAILED', params: {}, recoverable: true };

function draft(overrides: Record<string, unknown> = {}) {
  return initEditorSessionCache({
    draftId: 'd1', viewId: 'v1', docId: 1, uri: URI, title: 'demo.txt', content: 'typed',
    encoding: 'utf8', lineEnding: 'lf', dirty: true, missing: false, savedAny: false,
    wordWrap: false, fontSize: 13, mdPreviewOpen: false, autoSave: false, revision: 1,
    ...overrides,
  });
}

describe('draft safety', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAllEditorSessionCaches();
    resetDirtyGuardRegistryForTests();
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    vi.mocked(editorClient.writeRecovery).mockResolvedValue();
    vi.mocked(editorClient.discardRecovery).mockResolvedValue();
    vi.mocked(editorClient.closeDraft).mockResolvedValue();
    setDirtyPromptResolver(async () => 'discard');
  });

  afterEach(() => {
    vi.useRealTimers();
    clearAllEditorSessionCaches();
    resetDirtyGuardRegistryForTests();
  });

  it('writes the recovery copy while typing never pauses', async () => {
    vi.useFakeTimers();
    const entry = draft();
    for (let second = 0; second < 25; second += 1) {
      entry.content = `typed ${second}`;
      scheduleDraftRecovery('d1');
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(vi.mocked(editorClient.writeRecovery).mock.calls.length).toBe(2);
    // A pause still writes the latest text at the usual delay.
    await vi.advanceTimersByTimeAsync(2500);
    expect(editorClient.writeRecovery).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: 'typed 24' }),
    );
  });

  it('keeps a discarded draft usable until its replacement exists', async () => {
    const entry = draft();
    const decision = await confirmCloseViewsDetailed(['v1'], 'tab');
    expect(decision.proceed).toBe(true);
    expect(hasDirtyViews(['v1'])).toBe(false);
    expect(editorClient.discardRecovery).toHaveBeenCalledWith('d1');
    // The shell refuses every save once the draft is closed, so only the close itself may do it.
    expect(editorClient.closeDraft).not.toHaveBeenCalled();

    decision.restore();
    expect(entry.dirty).toBe(true);
    expect(hasDirtyViews(['v1'])).toBe(true);
    await waitFor(() => expect(editorClient.writeRecovery).toHaveBeenCalledTimes(1));
  });

  it('takes the discard back when reloading from disk fails', async () => {
    draft();
    vi.mocked(editorClient.openFile).mockRejectedValue(undecodable);
    useAppStore.setState({
      tabs: [{
        doc_id: 1, uri: URI, viewer_kind: 'text', metadata: { title: 'demo.txt' },
      }] as never,
      viewBindings: { 1: { viewId: 'v1' } } as never,
    });
    const setLastError = vi.fn();
    const reloaded = await reloadTabDocument({
      closeContextMenu: () => {},
      reloadingDocIdsRef: { current: new Set<number>() },
      editingSessionsRef: { current: { 1: { draft_id: 'd1', uri: URI, encoding: 'utf8' } } },
      setLastError,
    } as unknown as DocTabMutationsContext, 1);
    expect(reloaded).toBe(false);
    expect(setLastError).toHaveBeenCalled();
    expect(hasDirtyViews(['v1'])).toBe(true);
    expect(editorClient.closeDraft).not.toHaveBeenCalled();
    useAppStore.setState({ tabs: [], viewBindings: {} });
  });

  it('can still save after reopening with another encoding fails', async () => {
    vi.mocked(editorClient.openFile).mockRejectedValue(undecodable);
    vi.mocked(editorClient.save).mockResolvedValue({
      status: 'saved', uri: URI, title: 'demo.txt', size_bytes: 5, baseline: null,
      conflict_diff: [], conflict_truncated: false,
    });
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <LightweightTextEditor
          viewId="v1" docId={1} draftId="d1" initialUri={URI} initialTitle="demo.txt"
          initialContent="disk" initialEncoding="utf8" initialLineEnding="lf"
          onReloadedSession={vi.fn()}
        />
      </I18nextProvider>,
    );
    const root = screen.getByTestId('lightweight-text-editor');
    const view = EditorView.findFromDOM(root.querySelector<HTMLElement>('.cm-editor')!)!;
    act(() => view.dispatch({ changes: { from: 0, insert: 'mine ' } }));
    expect(hasDirtyViews(['v1'])).toBe(true);

    fireEvent.click(screen.getByTestId('editor-more-menu-btn'));
    fireEvent.click(await screen.findByTestId('editor-reopen-encoding-toggle'));
    fireEvent.click(await screen.findByTestId('editor-reopen-enc-gb18030'));
    await waitFor(() => expect(editorClient.openFile).toHaveBeenCalled());
    await waitFor(() => expect(hasDirtyViews(['v1'])).toBe(true));
    expect(editorClient.closeDraft).not.toHaveBeenCalled();

    fireEvent.keyDown(root, { key: 's', ctrlKey: true });
    await waitFor(() => expect(editorClient.save).toHaveBeenCalledWith(
      expect.objectContaining({ draftId: 'd1', content: 'mine disk' }),
    ));
  });

  it('rebinds Save As on an existing file to the new engine document and resumes disk watching', async () => {
    const oldDocId = 41;
    const newDocId = 42;
    const oldUri = 'file:///D:/work/original.txt';
    const newUri = 'file:///D:/work/renamed-copy.txt';
    const oldTab = {
      doc_id: oldDocId,
      uri: oldUri,
      file_id: 'f-41',
      viewer_kind: 'text',
      capabilities: { read: true, search: true, outline: false, text_extract: true, edit: true, export: false },
      metadata: { title: 'original.txt', mime_or_ext: 'txt', size_bytes: 5 },
      fast_fingerprint: '',
      canonical_key: null,
      identity_verified: false,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 0,
    };
    const newTab = {
      ...oldTab,
      doc_id: newDocId,
      uri: newUri,
      file_id: 'f-42',
      metadata: { title: 'renamed-copy.txt', mime_or_ext: 'txt', size_bytes: 9 },
    };
    const docOpenSpy = vi.spyOn(engineClient, 'docOpen').mockResolvedValue(newTab as never);
    const docCloseSpy = vi.spyOn(engineClient, 'docClose').mockResolvedValue(undefined as never);
    useAppStore.setState({
      tabs: [oldTab as never],
      activeDocId: oldDocId,
      viewOrder: [{ kind: 'document', docId: oldDocId }],
      viewBindings: { [oldDocId]: { viewId: 'v-41', docId: oldDocId, bindingGeneration: 1 } },
    });
    draft({
      draftId: 'd-saveas',
      viewId: 'v-41',
      docId: oldDocId,
      uri: oldUri,
      title: 'original.txt',
      diskUnwatched: true,
      ignoredDiskChange: 'modified|5|1',
    });

    const { result } = renderHook(() =>
      useEditorDraftLifecycle({
        isSecondaryWindow: false,
        sessionHydratedRef: { current: true },
        openTab: useAppStore.getState().openTab,
        replaceTab: useAppStore.getState().replaceTab,
        setLastError: vi.fn(),
        openUriRef: { current: async () => false },
        reloadTabRef: { current: async () => false },
        handleOpenUri: async () => false,
        t: (k) => k,
      }),
    );

    act(() => {
      result.current.editingSessionsRef.current = {
        [oldDocId]: {
          draft_id: 'd-saveas',
          uri: oldUri,
          title: 'original.txt',
          content: 'hello',
          size_bytes: 5,
          encoding: 'utf8',
          line_ending: 'lf',
          mixed_line_endings: false,
          initial_line: 1,
          baseline: null,
        } as never,
      };
      result.current.handleSavedEditUri(oldTab as never, 'd-saveas', newUri, 'renamed-copy.txt', 9);
    });

    await waitFor(() => expect(docOpenSpy).toHaveBeenCalledWith(newUri));
    await waitFor(() => expect(docCloseSpy).toHaveBeenCalledWith(oldDocId));
    const cache = getEditorSessionCache('d-saveas');
    expect(cache?.docId).toBe(newDocId);
    expect(cache?.diskUnwatched).toBe(false);
    expect(cache?.ignoredDiskChange).toBeUndefined();
    expect(useAppStore.getState().tabs.some((tb) => tb.doc_id === newDocId && tb.uri === newUri)).toBe(true);
    expect(result.current.editingSessionsRef.current[oldDocId]).toBeUndefined();
    expect(result.current.editingSessionsRef.current[newDocId]?.draft_id).toBe('d-saveas');
    docOpenSpy.mockRestore();
    docCloseSpy.mockRestore();
    useAppStore.setState({ tabs: [], activeDocId: null, viewOrder: [], viewBindings: {} });
  });
});
