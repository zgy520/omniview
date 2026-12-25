import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import { flushViewerState } from '../utils/viewerFlush';
import { mockImageSiblings } from './support/imageSiblings';
import { PRELOAD_TIMEOUT_MS, preloadViewers } from './support/preloadViewers';

describe('Full workspace session & per-file view state restoration', () => {
  // The app loads viewers lazily; see preloadViewers.
  beforeAll(() => preloadViewers('text', 'image'), PRELOAD_TIMEOUT_MS);

  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      viewerStates: {},
      recentFiles: [],
      theme: 'light',
      locale: 'en',
      entitlement: { tier: 'free', offline_grace_active: false },
      lastError: null,
      shellErrors: [],
      wakeErrors: {},
      trayHibernated: false,
      hibernatedDocIds: [],
      protectedDocIds: [],
    });
  });

  it('restores complete TextViewer troubleshooting state on reopen and flushes full viewState snapshot', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    const restoredTab: DocOpenResponse = {
      doc_id: 701,
      file_id: 'f-restore-text',
      uri: 'file:///D:/logs/prod.log',
      viewer_kind: 'text',
      capabilities: {
        read: true,
        search: true,
        outline: false,
        text_extract: true,
        edit: false,
        export: false,
      },
      metadata: { title: 'prod.log', mime_or_ext: 'log', size_bytes: 4096 },
      fast_fingerprint: 'fp-restore-text',
      canonical_key: null,
      identity_verified: false,
      last_anchor: {
        kind: 'text_byte_range',
        start_byte: 40,
        end_byte: 40,
        line_hint: 1,
      },
      zoom_scale: 18 / 14,
      view_state: {
        startLine: 1,
        colStart: 0,
        wrap: true,
        fontSize: 18,
        viewMode: 'source',
        encodingOverride: 'GB18030',
        foldAllStacks: true,
        highlightRules: [
          { id: 'hl-1', pattern: 'timeout', slot: 1, enabled: true, caseSensitive: false },
        ],
        searchOpen: true,
        searchMode: 'filter',
        searchQuery: '',
        excludeQuery: '',
        includeChips: [{ id: 'c1', term: 'gateway', enabled: true }],
        excludeChips: [{ id: 'c2', term: 'healthcheck', enabled: true }],
        includeMode: 'all',
        selectedLevels: ['ERROR'],
        includeStackTraces: true,
        caseSensitive: false,
        useRegex: false,
        histogramOpen: true,
        bookmarksOpen: false,
        filterStartIndex: 0,
      },
      open_ms: 3,
    };

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    const saveSpy = vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([
      {
        id: 'bm-1',
        title: 'Keep note even if panel collapsed',
        anchor: { kind: 'text_byte_range', start_byte: 0, end_byte: 30, line_hint: 0 },
        preview: '2026-12-05T01:00:00Z INFO ok',
        stale: false,
        needs_review: false,
        created_at: 1733300000,
      },
    ]);
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8', 'GB18030'],
      total_lines: 20,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 4096,
    });
    const setEncSpy = vi.spyOn(engineClient, 'textSetEncoding').mockResolvedValue({
      encoding: 'GB18030',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8', 'GB18030'],
      total_lines: 20,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 4096,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 1,
      total_lines: 20,
      indexing_complete: true,
      lines: [
        {
          line_number: 1,
          byte_offset: 40,
          text: '2026-12-05T01:00:01Z ERROR [gateway] timeout upstream',
          truncated: false,
          total_line_bytes: 53,
        },
      ],
    });
    const filterSpy = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 1,
      scanned_lines: 20,
      level_counts: { error: 1, warn: 0, info: 19, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0,
      scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 1,
      total_lines: 20,
      lines: [
        {
          line_number: 1,
          byte_offset: 40,
          text: '2026-12-05T01:00:01Z ERROR [gateway] timeout upstream',
          truncated: false,
          total_line_bytes: 53,
        },
      ],
    });
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 20,
      buckets: [],
      sampled: false,
      level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: 0 },
      has_timestamps: false, has_stack_traces: false,
    });
    vi.spyOn(engineClient, 'textGetTimeHistogram').mockResolvedValue({
      has_timestamps: true,
      min_ms: 1764896400000,
      max_ms: 1764896460000,
      buckets: [],
      sampled: false,
      total_matched: 1,
      total_errors: 1,
      total_warns: 0,
      filtered: true,
      peak_error_bucket_idx: null, peak_total_bucket_idx: null,
      largest_gap_start_idx: null, largest_gap_end_idx: null,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={restoredTab} />
      </I18nextProvider>,
    );

    // Manual encoding override & active multi-term filter restored automatically
    await waitFor(() => {
      expect(setEncSpy).toHaveBeenCalledWith(701, 'GB18030');
    });
    await waitFor(() => {
      expect(filterSpy).toHaveBeenCalledWith(
        701,
        expect.objectContaining({
          include_terms: ['gateway'],
          exclude_terms: ['healthcheck'],
          levels: ['ERROR'],
        }),
        expect.any(Number),
      );
    });

    // Highlight chips, filter chips, histogram panel, and font size restored; explicit bookmarksOpen=false honored
    expect(await screen.findByTestId('highlight-chip-1')).toHaveTextContent('timeout');
    expect(screen.getByTestId('include-chip-toggle-0')).toHaveTextContent('gateway');
    expect(screen.getByTestId('exclude-chip-toggle-0')).toHaveTextContent('!healthcheck');
    expect(screen.getByTestId('log-histogram-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('log-bookmarks-panel')).not.toBeInTheDocument();

    // Hydration alone never promotes a default; a user edit does.
    await flushViewerState(701);
    expect(saveSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('text-wrap-toggle-btn'));
    fireEvent.click(screen.getByTestId('text-wrap-toggle-btn'));
    await flushViewerState(701);
    expect(saveSpy).toHaveBeenCalledWith(
      701,
      expect.objectContaining({ kind: 'text_byte_range', line_hint: 1, start_byte: 40 }),
      18 / 14,
      expect.objectContaining({
        startLine: 1,
        wrap: true,
        fontSize: 18,
        encodingOverride: 'GB18030',
        foldAllStacks: true,
        searchMode: 'filter',
        histogramOpen: true,
        bookmarksOpen: false,
      }),
      expect.objectContaining({ actionSeq: expect.any(Number) }),
    );
  });

  it('restores workspace open tabs across app restart, skips missing files, and flushes state before closing tabs or window', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const callOrder: string[] = [];

    const tabA: DocOpenResponse = {
      doc_id: 801,
      file_id: 'f-a',
      uri: 'file:///D:/docs/a.log',
      viewer_kind: 'text',
      capabilities: {
        read: true,
        search: true,
        outline: false,
        text_extract: true,
        edit: false,
        export: false,
      },
      metadata: { title: 'a.log', mime_or_ext: 'log', size_bytes: 512 },
      fast_fingerprint: 'fp-a',
      canonical_key: null,
      identity_verified: false,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 2,
    };

    const tabB: DocOpenResponse = {
      doc_id: 802,
      file_id: 'f-b',
      uri: 'file:///D:/docs/b.png',
      viewer_kind: 'image',
      capabilities: {
        read: true,
        search: false,
        outline: false,
        text_extract: false,
        edit: false,
        export: false,
      },
      metadata: { title: 'b.png', mime_or_ext: 'png', size_bytes: 1024 },
      fast_fingerprint: 'fp-b',
      canonical_key: null,
      identity_verified: false,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 3,
    };

    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) => {
      if (key === 'workspace_session') {
        return {
          open_uris: [tabA.uri, 'file:///D:/docs/deleted.log', tabB.uri],
          active_uri: tabA.uri,
        } as never;
      }
      return null;
    });
    const workspaceSave = vi.spyOn(engineClient, 'workspaceSave').mockResolvedValue(true);

    const docOpenSpy = vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => {
      if (uri === tabA.uri) return tabA;
      if (uri === tabB.uri) return tabB;
      throw { code: 'FILE_NOT_FOUND', params: {}, recoverable: true };
    });

    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 2,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 100,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 2,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, text: 'hello', truncated: false, total_line_bytes: 5 },
      ],
    });
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 64,
      height: 64,
      format: 'png',
      color_space: 'RGBA8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: true,
      file_size: 1024,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 0,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 64,
      preview_height: 64,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    });
    mockImageSiblings([]);

    vi.spyOn(engineClient, 'docSaveReadingState').mockImplementation(async (docId) => {
      callOrder.push(`save:${docId}`);
    });
    vi.spyOn(engineClient, 'docClose').mockImplementation(async (docId) => {
      callOrder.push(`close:${docId}`);
    });
    const winCloseSpy = vi.spyOn(engineClient, 'windowClose').mockImplementation(async () => {
      callOrder.push('window_close');
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    // Active tab a.log is eagerly opened while background tabs remain dormant placeholders until activated
    const tabBar = await screen.findByTestId('tab-bar');
    await waitFor(() => {
      expect(within(tabBar).getByText('a.log')).toBeInTheDocument();
      expect(within(tabBar).getByText('b.png')).toBeInTheDocument();
    });
    expect(useAppStore.getState().activeDocId).toBe(801);
    expect(docOpenSpy).toHaveBeenCalledTimes(1);
    expect(docOpenSpy).toHaveBeenCalledWith(tabA.uri, { recentEpoch: 1, restoreEpoch: 1 });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();

    // Closing active tab a.log flushes save:801 BEFORE close:801 and lazily wakes b.png
    fireEvent.click(screen.getByTestId('text-wrap-toggle-btn'));
    const closeTabBtns = within(tabBar).getAllByLabelText('Close Tab');
    fireEvent.click(closeTabBtns[0]);
    await waitFor(() => {
      expect(callOrder).toContain('close:801');
      expect(docOpenSpy).toHaveBeenCalledWith(tabB.uri, { recentEpoch: 1 });
      expect(useAppStore.getState().activeDocId).toBe(802);
    });
    const saveIdx = callOrder.indexOf('save:801');
    const closeIdx = callOrder.indexOf('close:801');
    expect(saveIdx).toBeGreaterThanOrEqual(0);
    expect(saveIdx).toBeLessThan(closeIdx);

    // Clicking the dormant deleted.log tab surfaces FILE_NOT_FOUND and keeps
    // the placeholder (marked, retryable) instead of dropping the session entry
    const deletedBtn = within(tabBar).getByRole('tab', { name: 'deleted.log' });
    fireEvent.click(deletedBtn);
    expect(await screen.findByTestId('wake-error-placeholder')).toBeInTheDocument();
    expect(within(tabBar).getByRole('tab', { name: 'deleted.log' })).toBeInTheDocument();
    // Removing it explicitly is what drops it; b.png becomes active again
    fireEvent.click(screen.getByTestId('wake-error-remove-btn'));
    await waitFor(() => {
      expect(within(tabBar).queryByText('deleted.log')).not.toBeInTheDocument();
      expect(useAppStore.getState().activeDocId).toBe(802);
    });

    // Closing the window flushes remaining active viewer & workspace_session before windowClose
    const titlebar = screen.getByTestId('app-titlebar');
    fireEvent.click(within(titlebar).getByLabelText('Close'));
    await waitFor(() => {
      expect(winCloseSpy).toHaveBeenCalledTimes(1);
    });
    expect(workspaceSave).toHaveBeenCalledWith({ restoreEpoch: 1, seq: expect.any(Number),
      snapshot: expect.objectContaining({ open_uris: [tabB.uri], active_uri: tabB.uri }),
    });
  });

  it('reordering tabs preserves active viewer without remounting, updates Ctrl+1..9 order, and persists workspace_session', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    const tabA: DocOpenResponse = {
      doc_id: 901,
      file_id: 'f-order-a',
      uri: 'file:///D:/docs/order-a.log',
      viewer_kind: 'text',
      capabilities: {
        read: true,
        search: true,
        outline: false,
        text_extract: true,
        edit: false,
        export: false,
      },
      metadata: { title: 'order-a.log', mime_or_ext: 'log', size_bytes: 512 },
      fast_fingerprint: 'fp-order-a',
      canonical_key: null,
      identity_verified: false,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 2,
    };

    const tabB: DocOpenResponse = {
      doc_id: 902,
      file_id: 'f-order-b',
      uri: 'file:///D:/docs/order-b.png',
      viewer_kind: 'image',
      capabilities: {
        read: true,
        search: false,
        outline: false,
        text_extract: false,
        edit: false,
        export: false,
      },
      metadata: { title: 'order-b.png', mime_or_ext: 'png', size_bytes: 1024 },
      fast_fingerprint: 'fp-order-b',
      canonical_key: null,
      identity_verified: false,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 3,
    };

    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) => {
      if (key === 'workspace_session') {
        return {
          open_uris: [tabA.uri, tabB.uri],
          active_uri: tabA.uri,
        } as never;
      }
      return null;
    });
    const workspaceSave = vi.spyOn(engineClient, 'workspaceSave').mockResolvedValue(true);
    const docOpenSpy = vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => {
      if (uri === tabA.uri) return tabA;
      return tabB;
    });
    const textInfoSpy = vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 2,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 100,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 2,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, text: 'hello', truncated: false, total_line_bytes: 5 },
      ],
    });
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 64,
      height: 64,
      format: 'png',
      color_space: 'RGBA8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: true,
      file_size: 1024,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 0,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 64,
      preview_height: 64,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    });
    mockImageSiblings([]);

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    const strip = await screen.findByTestId('tab-bar');
    const tabAEl = await screen.findByTestId('open-tab-901');
    const tabBText = await within(strip).findByRole('tab', { name: 'order-b.png' });
    const tabBEl = tabBText.closest('[data-testid^="open-tab-"]') as HTMLElement;
    expect(tabBEl).not.toBeNull();
    expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
    const initialInfoCalls = textInfoSpy.mock.calls.length;
    expect(docOpenSpy).toHaveBeenCalledTimes(1);

    const makeRect = (left: number, right: number): DOMRect => ({
      left,
      right,
      top: 0,
      bottom: 36,
      width: right - left,
      height: 36,
      x: left,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(strip, 'getBoundingClientRect').mockReturnValue(makeRect(0, 400));
    vi.spyOn(tabAEl, 'getBoundingClientRect').mockReturnValue(makeRect(0, 120));
    vi.spyOn(tabBEl, 'getBoundingClientRect').mockReturnValue(makeRect(120, 240));

    // Drag inactive dormant tab B before active tab A
    fireEvent(
      tabBEl,
      new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 180, clientY: 16 }),
    );
    fireEvent(
      window,
      new MouseEvent('pointermove', { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: 16 }),
    );
    expect(screen.getByTestId('tab-drop-indicator')).toHaveAttribute('data-insert-slot', '0');
    fireEvent(
      window,
      new MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: 16 }),
    );

    // Order updated, activeDocId preserved, active viewer not remounted, dormant B not eagerly opened
    expect(useAppStore.getState().tabs.map((tb) => tb.uri)).toEqual([tabB.uri, tabA.uri]);
    expect(useAppStore.getState().activeDocId).toBe(901);
    expect(textInfoSpy.mock.calls.length).toBe(initialInfoCalls);
    expect(docOpenSpy).toHaveBeenCalledTimes(1);

    // Persisted workspace_session reflects new tab order
    await waitFor(() => {
      expect(workspaceSave).toHaveBeenCalledWith({ restoreEpoch: 1, seq: expect.any(Number),
        snapshot: expect.objectContaining({
          open_uris: [tabB.uri, tabA.uri],
          active_uri: tabA.uri,
        }),
      });
    });

    // Ctrl+1 selects the new first tab and lazily opens tab B (902)
    fireEvent.keyDown(window, { key: '1', ctrlKey: true });
    await waitFor(() => {
      expect(docOpenSpy).toHaveBeenCalledWith(tabB.uri, { recentEpoch: 1 });
      expect(useAppStore.getState().activeDocId).toBe(902);
    });
  });

  it('opens launch file before restoring historical session tabs and keeps launch file active', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const openedOrder: string[] = [];

    const makeTextTab = (docId: number, name: string): DocOpenResponse => ({
      doc_id: docId,
      file_id: `f-${docId}`,
      uri: `file:///D:/docs/${name}`,
      viewer_kind: 'text',
      capabilities: {
        read: true,
        search: true,
        outline: false,
        text_extract: true,
        edit: false,
        export: false,
      },
      metadata: { title: name, mime_or_ext: 'log', size_bytes: 256 },
      fast_fingerprint: `fp-${docId}`,
      canonical_key: null,
      identity_verified: false,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 1,
    });

    const launchTab = makeTextTab(950, 'double-clicked.log');
    const hist1 = makeTextTab(951, 'old-1.log');
    const hist2 = makeTextTab(952, 'old-2.log');

    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'takeLaunchFileUri').mockResolvedValue(launchTab.uri);
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) => {
      if (key === 'workspace_session') {
        return {
          open_uris: [hist1.uri, launchTab.uri, hist2.uri],
          active_uri: hist1.uri,
        } as never;
      }
      return null;
    });
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => {
      openedOrder.push(uri);
      if (uri === launchTab.uri) return launchTab;
      if (uri === hist1.uri) return hist1;
      return hist2;
    });
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 1,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 10,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [{ line_number: 0, byte_offset: 0, text: 'ok', truncated: false, total_line_bytes: 2 }],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    const tabBar = await screen.findByTestId('tab-bar');
    await waitFor(() => {
      expect(within(tabBar).getByRole('tab', { name: 'double-clicked.log' })).toBeInTheDocument();
      expect(within(tabBar).getByText('old-1.log')).toBeInTheDocument();
      expect(within(tabBar).getByText('old-2.log')).toBeInTheDocument();
    });

    // Startup only opened the launch file; historical tabs stay dormant until clicked.
    expect(openedOrder).toEqual([launchTab.uri]);
    expect(useAppStore.getState().activeDocId).toBe(launchTab.doc_id);

    fireEvent.click(within(tabBar).getByText('old-1.log'));
    await waitFor(() => {
      expect(openedOrder).toEqual([launchTab.uri, hist1.uri]);
      expect(useAppStore.getState().activeDocId).toBe(hist1.doc_id);
    });
  });

  it('silently skips a missing active_uri at startup and lazily restores from the next valid tab', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const openedOrder: string[] = [];

    const fallbackTab: DocOpenResponse = {
      doc_id: 955,
      file_id: 'f-955',
      uri: 'file:///D:/docs/valid-next.log',
      viewer_kind: 'text',
      capabilities: {
        read: true,
        search: true,
        outline: false,
        text_extract: true,
        edit: false,
        export: false,
      },
      metadata: { title: 'valid-next.log', mime_or_ext: 'log', size_bytes: 128 },
      fast_fingerprint: 'fp-955',
      canonical_key: null,
      identity_verified: false,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 2,
    };

    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) => {
      if (key === 'workspace_session') {
        return {
          open_uris: ['file:///D:/docs/gone.log', fallbackTab.uri, 'file:///D:/docs/later.log'],
          active_uri: 'file:///D:/docs/gone.log',
        } as never;
      }
      return null;
    });
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => {
      openedOrder.push(uri);
      if (uri === fallbackTab.uri) return fallbackTab;
      throw { code: 'FILE_NOT_FOUND', params: {}, recoverable: true };
    });
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 1,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 10,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [{ line_number: 0, byte_offset: 0, text: 'fallback', truncated: false, total_line_bytes: 8 }],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    const tabBar = await screen.findByTestId('tab-bar');
    await waitFor(() => {
      expect(within(tabBar).getByRole('tab', { name: 'valid-next.log' })).toBeInTheDocument();
      expect(within(tabBar).getByText('later.log')).toBeInTheDocument();
    });
    expect(within(tabBar).queryByText('gone.log')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(openedOrder).toEqual(['file:///D:/docs/gone.log', fallbackTab.uri]);
    expect(useAppStore.getState().activeDocId).toBe(955);
  });

  it('survives non-critical startup IPC failures and still completes listeners, tray, launch, and restore', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    const launchTab: DocOpenResponse = {
      doc_id: 960,
      file_id: 'f-960',
      uri: 'file:///D:/docs/urgent.log',
      viewer_kind: 'text',
      capabilities: {
        read: true,
        search: true,
        outline: false,
        text_extract: true,
        edit: false,
        export: false,
      },
      metadata: { title: 'urgent.log', mime_or_ext: 'log', size_bytes: 64 },
      fast_fingerprint: 'fp-960',
      canonical_key: null,
      identity_verified: false,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 1,
    };

    vi.spyOn(engineClient, 'docListRecent').mockRejectedValue(new Error('recent failed'));
    vi.spyOn(engineClient, 'adSlotConfig').mockRejectedValue(new Error('ad config failed'));
    vi.spyOn(engineClient, 'getSnapshotHotkeyStatus').mockRejectedValue(
      new Error('hotkey failed'),
    );
    vi.spyOn(engineClient, 'takeLaunchFileUri').mockResolvedValue(launchTab.uri);
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    vi.spyOn(engineClient, 'onEngineEvent').mockRejectedValue(new Error('event listen failed'));
    const traySpy = vi.spyOn(engineClient, 'traySetLabels').mockResolvedValue();
    const trayDestroySpy = vi.spyOn(engineClient, 'trayDestroy').mockResolvedValue();
    vi.spyOn(engineClient, 'docOpen').mockResolvedValue(launchTab);
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 1,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 10,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [{ line_number: 0, byte_offset: 0, text: 'hi', truncated: false, total_line_bytes: 2 }],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    await waitFor(() => {
      expect(traySpy).toHaveBeenCalled();
      expect(useAppStore.getState().activeDocId).toBe(960);
    });
    expect(trayDestroySpy).not.toHaveBeenCalled();
    expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
  });

  it('opens all files passed via multi-file cold start and honors restore_session = false', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const makeSimpleDoc = (docId: number, title: string): DocOpenResponse => ({
      doc_id: docId,
      file_id: `f-${docId}`,
      uri: `file:///D:/docs/${title}`,
      viewer_kind: 'text',
      capabilities: {
        read: true,
        search: true,
        outline: false,
        text_extract: true,
        edit: false,
        export: false,
      },
      metadata: { title, mime_or_ext: 'txt', size_bytes: 12 },
      fast_fingerprint: `fp-${docId}`,
      canonical_key: null,
      identity_verified: false,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 1,
    });
    const docA = makeSimpleDoc(971, 'alpha.txt');
    const docB = makeSimpleDoc(972, 'beta.txt');

    vi.spyOn(engineClient, 'takeLaunchFileUris').mockResolvedValue([docA.uri, docB.uri]);
    const recent = vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'historyGet').mockResolvedValue({ record_recent_files: true, restore_session: false,
      recent_epoch: 1, restore_epoch: 1, workspace_seq: 0 });
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) => {
      if (key === 'workspace_session') {
        return {
          open_uris: ['file:///D:/docs/stale-should-not-restore.txt'],
          active_uri: 'file:///D:/docs/stale-should-not-restore.txt',
        };
      }
      return null;
    });
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    const openSpy = vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => {
      if (uri === docA.uri) return docA;
      if (uri === docB.uri) return docB;
      throw new Error(`unexpected restore ${uri}`);
    });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 1,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 12,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [{ line_number: 0, byte_offset: 0, text: 'ok', truncated: false, total_line_bytes: 2 }],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    await waitFor(() => {
      expect(useAppStore.getState().tabs.map((t) => t.uri)).toEqual([docA.uri, docB.uri]);
    });
    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(openSpy.mock.calls.map(([uri]) => uri)).not.toContain('file:///D:/docs/stale-should-not-restore.txt');
    await waitFor(() => expect(recent).toHaveBeenCalledTimes(1));
  });
});
