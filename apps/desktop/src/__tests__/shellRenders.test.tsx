import { Profiler, Suspense, useContext } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { App } from '../App';
import { ShellSlotsContext } from '../components/ShellSlots';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import { registerZoomFitCapability } from '../viewers/zoomFitCapability';
import { getViewerComponent, registerViewer, type ViewerHostProps } from '../viewers/registry';

/**
 * How much of the app re-renders when state changes that the shell does not show: a viewer
 * saving its reading position, a viewport-fit re-registration, shell-only state. A probe viewer
 * counts its renders and records the `tab` objects it receives; a Profiler counts commits of the
 * whole app.
 */

const renders = { viewer: 0, slots: 0, app: 0 };
const receivedTabs: DocOpenResponse[] = [];

function SlotProbe() {
  useContext(ShellSlotsContext);
  renders.slots += 1;
  return null;
}

function ProbeViewer({ tab }: ViewerHostProps) {
  renders.viewer += 1;
  receivedTabs.push(tab);
  return (
    <div data-testid="probe-viewer">
      {tab.metadata.title}
      <SlotProbe />
    </div>
  );
}

function makeTab(docId: number, title: string): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `f-${docId}`,
    uri: `file:///D:/docs/${title}`,
    viewer_kind: 'probe',
    capabilities: { read: true, search: false, outline: false, text_extract: false, edit: false, export: false },
    metadata: { title, mime_or_ext: 'probe', size_bytes: 2048 },
    fast_fingerprint: `fp-${docId}`,
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 4,
  };
}

const first = makeTab(301, 'first.probe');
const second = makeTab(302, 'second.probe');

function resetCounters() {
  renders.viewer = 0;
  renders.slots = 0;
  renders.app = 0;
  receivedTabs.length = 0;
}

/** Lets effects, microtasks and a timer tick run. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

let workspaceSave: MockInstance<typeof engineClient.workspaceSave>;

async function renderApp() {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  render(
    <I18nextProvider i18n={i18n}>
      <Profiler
        id="app"
        onRender={() => {
          renders.app += 1;
        }}
      >
        <App />
      </Profiler>
    </I18nextProvider>,
  );
  await screen.findByTestId('probe-viewer');
  // The bootstrap reads its preferences, then marks the session as restored.
  await waitFor(() => expect(engineClient.prefsGet).toHaveBeenCalledWith('close_to_tray'));
  await settle();
  workspaceSave.mockClear();
  resetCounters();
}

const sessionWrites = () => workspaceSave.mock.calls.length;

/** Current counts, compared as one object so a failure shows all of them (the comparisons are
 *  `expect.soft`, so one run reports every scenario). */
const counts = () => ({
  app: renders.app,
  viewer: renders.viewer,
  slots: renders.slots,
  sessionWrites: sessionWrites(),
});

async function showsInViewer(title: string) {
  await waitFor(() => expect(screen.getByTestId('probe-viewer')).toHaveTextContent(title));
}

describe('shell and viewer re-renders', () => {
  beforeAll(() => {
    registerViewer('probe', ProbeViewer);
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    workspaceSave = vi.spyOn(engineClient, 'workspaceSave').mockResolvedValue(true);
    useAppStore.setState({
      tabs: [first, second],
      activeDocId: first.doc_id,
      secondaryDocId: null,
      focusedPane: 'primary',
      hibernatedDocIds: [],
      viewerStates: {},
      docStartPerf: {},
      recentFiles: [],
      lastError: null,
      shellErrors: [],
      wakeErrors: {},
      zenMode: false,
    });
  });

  afterEach(() => {
    resetCounters();
  });

  it('keeps the healthy pane visible when the primary document fails to wake', async () => {
    await renderApp();
    act(() => {
      useAppStore.setState({
        secondaryDocId: second.doc_id,
        focusedPane: 'secondary',
        hibernatedDocIds: [first.doc_id],
        wakeErrors: {
          [first.doc_id]: { code: 'FILE_NOT_FOUND', params: {}, recoverable: true },
        },
      });
    });
    expect(screen.getByTestId('wake-error-placeholder')).toBeVisible();
    expect(screen.getByTestId('probe-viewer')).toHaveTextContent(second.metadata.title);
    act(() => useAppStore.getState().swapSplitPanes());
    expect(screen.getByTestId('probe-viewer')).toHaveTextContent(second.metadata.title);
    expect(screen.getByTestId('wake-error-placeholder')).toBeVisible();
  });

  it('keeps the other pane visible while the first text viewer chunk loads', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const Text = getViewerComponent('text')!;
    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <Suspense fallback={<div data-testid="shell-loading" />}>
          <ProbeViewer tab={first} />
          <Text tab={{ ...second, viewer_kind: 'text' }} />
        </Suspense>
      </I18nextProvider>,
    );
    expect(screen.getByTestId('probe-viewer')).toBeVisible();
    expect(screen.queryByTestId('shell-loading')).not.toBeInTheDocument();
    unmount();
  });

  it('does not re-render the shell or the viewer when a viewer saves its reading position', async () => {
    await renderApp();
    const store = useAppStore.getState();
    // What every viewer does once scrolling or paging settles.
    act(() => {
      store.setViewerState(first.doc_id, { startLine: 40 });
      store.updateTabViewState(first.doc_id, { startLine: 40 }, 1.2);
      store.updateTabAnchor(first.doc_id, {
        kind: 'text_byte_range',
        start_byte: 900,
        end_byte: 900,
        line_hint: 40,
      });
    });
    await settle();
    // The open files did not change: no session write either.
    expect.soft(counts()).toEqual({ app: 0, viewer: 0, slots: 0, sessionWrites: 0 });
    // The saved state is still in the store for the viewer's next mount.
    expect(useAppStore.getState().tabs[0].last_anchor).toMatchObject({ line_hint: 40 });
  });

  it('writes the session when the open files or the active tab change, and only then', async () => {
    await renderApp();
    act(() => useAppStore.getState().selectTab(second.doc_id));
    await settle();
    expect.soft(sessionWrites()).toBe(1);
    await showsInViewer('second.probe');

    act(() => useAppStore.getState().openTab(makeTab(303, 'third.probe')));
    await settle();
    expect.soft(sessionWrites()).toBe(2);
  });

  it('shows a new open time without re-rendering the viewer, and gives the viewer the latest saved state on mount', async () => {
    await renderApp();
    act(() => useAppStore.getState().updateTabOpenMs(first.doc_id, 321));
    await settle();
    expect(within(screen.getByTestId('app-statusbar')).getByText(/321/)).toBeInTheDocument();
    expect.soft(counts()).toMatchObject({ viewer: 0, slots: 0, sessionWrites: 0 });

    // Saved while shown, read on the next mount (switching back).
    act(() => useAppStore.getState().updateTabViewState(first.doc_id, { startLine: 77 }));
    act(() => useAppStore.getState().selectTab(second.doc_id));
    await showsInViewer('second.probe');
    act(() => useAppStore.getState().selectTab(first.doc_id));
    await showsInViewer('first.probe');
    expect(receivedTabs.at(-1)?.view_state).toEqual({ startLine: 77 });
  });

  it('keeps the viewer out of shell-only updates (menus) and skips writes that change nothing', async () => {
    await renderApp();
    fireEvent.click(within(screen.getByTestId('common-menu-group')).getByText('File'));
    await settle();
    expect.soft(renders.app).toBeGreaterThan(0);
    expect.soft({ viewer: renders.viewer, slots: renders.slots }).toEqual({ viewer: 0, slots: 0 });

    resetCounters();
    act(() => {
      const store = useAppStore.getState();
      store.setZenMode(false);
      store.setLastError(null);
      store.confirmIdentity({ doc_id: 999, file_id: 'no-such-file', canonical_key: 'k' });
    });
    await settle();
    expect.soft(counts()).toEqual({ app: 0, viewer: 0, slots: 0, sessionWrites: 0 });
  });

  it('re-renders the shell for viewport-fit changes only when the capabilities or the mode change', async () => {
    await renderApp();
    const viewId = `document:${first.doc_id}`;
    let unregister = registerZoomFitCapability(viewId, { fitWidth: () => {} });
    await settle();
    expect.soft(renders.app).toBeGreaterThan(0);
    expect.soft(renders.viewer).toBe(0);

    // What a viewer does on every resize: unregister and register the same capabilities again.
    resetCounters();
    for (let i = 0; i < 5; i++) {
      act(() => {
        unregister();
        unregister = registerZoomFitCapability(viewId, { fitWidth: () => {} });
      });
    }
    await settle();
    expect.soft(counts()).toEqual({ app: 0, viewer: 0, slots: 0, sessionWrites: 0 });

    act(() => {
      unregister();
      unregister = registerZoomFitCapability(viewId, { fitWidth: () => {}, fitPage: () => {} });
    });
    await settle();
    expect.soft(renders.app).toBeGreaterThan(0);
    unregister();
  });
});
