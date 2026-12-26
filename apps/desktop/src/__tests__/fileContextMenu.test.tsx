import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, RecentFileSummary } from '../types/engine';
import { mockImageSiblings } from './support/imageSiblings';
import { PRELOAD_TIMEOUT_MS, preloadViewers } from './support/preloadViewers';

const tabReport: DocOpenResponse = {
  doc_id: 1,
  file_id: 'f-report',
  uri: 'file:///D:/docs/report.pdf',
  viewer_kind: 'pdf',
  capabilities: {
    read: true,
    search: true,
    outline: true,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'report.pdf', mime_or_ext: 'pdf', size_bytes: 2048 },
  fast_fingerprint: 'fp-1',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 5,
};

const tabNotes: DocOpenResponse = {
  doc_id: 2,
  file_id: 'f-notes',
  uri: 'file:///D:/docs/notes.md',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'notes.md', mime_or_ext: 'md', size_bytes: 512 },
  fast_fingerprint: 'fp-2',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 2,
};

const recentEpub: RecentFileSummary = {
  file_id: 'f-recent',
  display_name: 'recent.epub',
  local_uri: 'file:///D:/docs/recent.epub',
  mime_or_ext: 'epub',
  file_size: 4096,
  last_opened_at: 1700000000,
};

describe('File tab and recent card right-click context menu', () => {
  // The app loads viewers lazily; see preloadViewers.
  beforeAll(() => preloadViewers('text', 'pdf', 'image', 'office'), PRELOAD_TIMEOUT_MS);

  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [tabReport, tabNotes],
      activeDocId: null,
      shortcutOverrides: {},
      recentFiles: [recentEpub],
      lastError: null,
      shellErrors: [],
      wakeErrors: {},
      zenMode: false,
    });
  });

  it('reveals containing folder from tab and recent card context menus and closes on Escape', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([recentEpub]);
    vi.spyOn(engineClient, 'docClose').mockResolvedValue(undefined);
    const revealSpy = vi
      .spyOn(engineClient, 'revealInFileManager')
      .mockResolvedValue(undefined);
    const openDefaultSpy = vi
      .spyOn(engineClient, 'openWithDefaultApp')
      .mockResolvedValue(undefined);

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    const notesTabBtn = await screen.findByText('notes.md');
    fireEvent.contextMenu(notesTabBtn);

    const menu = await screen.findByTestId('file-context-menu');
    expect(menu).toBeInTheDocument();
    expect(screen.getByText('Close Tab')).toBeInTheDocument();
    expect(screen.getByText('Close Other Tabs')).toBeInTheDocument();
    expect(screen.getByText('Close All Tabs')).toBeInTheDocument();

    expect(screen.getByText('Open Containing Folder')).toBeInTheDocument();
    expect(screen.getByText('Open with Default App')).toBeInTheDocument();
    expect(within(menu).getByTestId('ctx-copy-path-btn')).toHaveTextContent('Copy path');
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });
    fireEvent.click(within(menu).getByTestId('ctx-copy-path-btn'));
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith('D:\\docs\\notes.md');
    });
    expect(screen.queryByTestId('file-context-menu')).not.toBeInTheDocument();

    fireEvent.contextMenu(notesTabBtn);
    await screen.findByTestId('file-context-menu');

    fireEvent.click(screen.getByText('Open Containing Folder'));
    await waitFor(() => {
      expect(revealSpy).toHaveBeenCalledWith('file:///D:/docs/notes.md');
    });
    expect(screen.queryByTestId('file-context-menu')).not.toBeInTheDocument();

    // Opening on report.pdf tab and dismissing with Escape
    fireEvent.contextMenu(screen.getByText('report.pdf'));
    expect(await screen.findByTestId('file-context-menu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('file-context-menu')).not.toBeInTheDocument();

    // Right-clicking Home recent file card opens menu with Open Containing Folder
    const recentCard = await screen.findByText('recent.epub');
    fireEvent.contextMenu(recentCard);
    expect(await screen.findByTestId('file-context-menu')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Open Containing Folder'));
    await waitFor(() => {
      expect(revealSpy).toHaveBeenCalledWith('file:///D:/docs/recent.epub');
    });

    fireEvent.contextMenu(screen.getByText('report.pdf'));
    fireEvent.click(await screen.findByTestId('ctx-open-default-app-btn'));
    await waitFor(() => {
      expect(openDefaultSpy).toHaveBeenCalledWith('file:///D:/docs/report.pdf');
    });
  });

  it('does not re-open a second file picker dialog when the user cancels pickFileUris', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    const multiSpy = vi.spyOn(engineClient, 'pickFileUris').mockResolvedValue([]);
    const singleSpy = vi.spyOn(engineClient, 'pickFileUri').mockResolvedValue(null);

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    const openBtn = await screen.findByText('Open Files');
    fireEvent.click(openBtn);

    await waitFor(() => {
      expect(multiSpy).toHaveBeenCalledTimes(1);
    });
    expect(singleSpy).not.toHaveBeenCalled();
  });

  it('S0: unifies F5 as presentation/Zen fullscreen vs Ctrl+R reload, avoids PDF Ctrl+1/2 conflict, uses distinct Command Palette icon, and exposes full file actions on Image context menu', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue(undefined);
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue(undefined);
    const docOpenSpy = vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => {
      if (uri.endsWith('.docx')) {
        return {
          doc_id: 104,
          file_id: 'f-docx-reloaded',
          uri,
          viewer_kind: 'office',
          capabilities: { read: true, search: true, outline: true, text_extract: true, edit: false, export: false },
          metadata: { title: 'spec.docx', mime_or_ext: 'docx', size_bytes: 1024 },
          fast_fingerprint: 'fp-docx',
          canonical_key: null,
          identity_verified: false,
          last_anchor: null,
          zoom_scale: 1,
          view_state: null,
          open_ms: 4,
        };
      }
      return {
        doc_id: 103,
        file_id: 'f-img-reloaded',
        uri,
        viewer_kind: 'image',
        capabilities: { read: true, search: false, outline: false, text_extract: false, edit: false, export: false },
        metadata: { title: 'photo.png', mime_or_ext: 'png', size_bytes: 2048 },
        fast_fingerprint: 'fp-img',
        canonical_key: null,
        identity_verified: false,
        last_anchor: null,
        zoom_scale: 1,
        view_state: null,
        open_ms: 4,
      };
    });
    const docCloseSpy = vi.spyOn(engineClient, 'docClose').mockResolvedValue(undefined);
    const openDefaultSpy = vi.spyOn(engineClient, 'openWithDefaultApp').mockResolvedValue(undefined);
    const revealSpy = vi.spyOn(engineClient, 'revealInFileManager').mockResolvedValue(undefined);

    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue({
      plugin_installed: true,
      password_required: false,
      page_count: 1,
      title: 'report.pdf',
      pages: [{ page_index: 0, width_pt: 595, height_pt: 842, label: null }],
      outline: [],
      metadata: {
        title: null,
        author: null,
        subject: null,
        keywords: null,
        creator: null,
        producer: null,
        creation_date: null,
        mod_date: null,
        pdf_version: '1.7',
        permissions: 0,
        encrypted: false,
      },
      attachments: [],
    });
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 800,
      height: 600,
      format: 'PNG',
      color_space: 'sRGB',
      color_profile: null,
      bit_depth: 8,
      has_alpha: false,
      file_size: 2048,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 0,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 800,
      preview_height: 600,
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
    vi.spyOn(engineClient, 'officeGetInfo').mockImplementation(async (docId) => {
      if (docId === 3) {
        return {
          kind: 'pptx',
          title: 'deck.pptx',
          format_ext: 'pptx',
          sheets: [],
          docx_outline: [],
          docx_page_layout: null,
          slides: [{ slide_index: 0, title: 'Slide 1' }],
          slide_count: 1,
          canvas_width: 960,
          canvas_height: 540,
          aspect_ratio: 16 / 9,
          has_complex_elements: false,
          complex_element_reasons: [],
        };
      }
      return {
        kind: 'docx',
        title: 'spec.docx',
        format_ext: 'docx',
        sheets: [],
        docx_outline: [],
        docx_page_layout: null,
        slides: [],
        slide_count: 0,
        canvas_width: 0,
        canvas_height: 0,
        aspect_ratio: 1,
        has_complex_elements: false,
        complex_element_reasons: [],
      };
    });
    vi.spyOn(engineClient, 'officeGetSlide').mockResolvedValue({
      slide_index: 0,
      title: 'Slide 1',
      html: '<h2>Slide 1</h2>',
      aspect_ratio: 16 / 9,
      canvas_width: 960,
      canvas_height: 540,
      notes: null,
    });
    vi.spyOn(engineClient, 'officeFetchDocxHtml').mockResolvedValue('<p>Hello DOCX</p>');

    const pdfTab: DocOpenResponse = { ...tabReport, doc_id: 1 };
    const imageTab: DocOpenResponse = {
      doc_id: 2,
      file_id: 'f-img',
      uri: 'file:///D:/docs/photo.png',
      viewer_kind: 'image',
      capabilities: { read: true, search: false, outline: false, text_extract: false, edit: false, export: false },
      metadata: { title: 'photo.png', mime_or_ext: 'png', size_bytes: 2048 },
      fast_fingerprint: 'fp-img',
      canonical_key: null,
      identity_verified: false,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 3,
    };
    const pptxTab: DocOpenResponse = {
      doc_id: 3,
      file_id: 'f-pptx',
      uri: 'file:///D:/docs/deck.pptx',
      viewer_kind: 'office',
      capabilities: { read: true, search: true, outline: true, text_extract: true, edit: false, export: false },
      metadata: { title: 'deck.pptx', mime_or_ext: 'pptx', size_bytes: 4096 },
      fast_fingerprint: 'fp-pptx',
      canonical_key: null,
      identity_verified: false,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 4,
    };
    const docxTab: DocOpenResponse = {
      doc_id: 4,
      file_id: 'f-docx',
      uri: 'file:///D:/docs/spec.docx',
      viewer_kind: 'office',
      capabilities: { read: true, search: true, outline: true, text_extract: true, edit: false, export: false },
      metadata: { title: 'spec.docx', mime_or_ext: 'docx', size_bytes: 1024 },
      fast_fingerprint: 'fp-docx',
      canonical_key: null,
      identity_verified: false,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 4,
    };

    useAppStore.setState({
      tabs: [pdfTab, imageTab, pptxTab, docxTab],
      activeDocId: pdfTab.doc_id,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    // 1. Command Palette uses distinct IconCommand rather than magnifying glass IconSearch
    const paletteBtn = await screen.findByTestId('shell-command-palette-btn');
    expect(paletteBtn.querySelector('svg')).toHaveAttribute('data-icon', 'command');

    // 2. Ctrl+2 from active PDF tab switches to tab 2 (photo.png) without PDF stealing Ctrl+2
    await screen.findByTestId('pdf-view-menu-btn');
    fireEvent.keyDown(window, { key: '2', ctrlKey: true });
    await waitFor(() => {
      expect(useAppStore.getState().activeDocId).toBe(imageTab.doc_id);
    });

    // 3. Ctrl+3 switches to PPTX; F5 enters presentation mode and does NOT reload tab
    fireEvent.keyDown(window, { key: '3', ctrlKey: true });
    expect(await screen.findByTestId('pptx-slide-stage')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'F5' });
    expect(await screen.findByTestId('pptx-presentation-overlay')).toBeInTheDocument();
    expect(docOpenSpy).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('pptx-presentation-overlay')).toBeNull();
    });

    // 4. Ctrl+4 switches to DOCX; F5 toggles Zen Mode fullscreen without reloading, Escape exits, and Ctrl+R reloads
    fireEvent.keyDown(window, { key: '4', ctrlKey: true });
    expect(await screen.findByText('Hello DOCX')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'F5' });
    expect(useAppStore.getState().zenMode).toBe(true);
    expect(await screen.findByTestId('zen-exit-btn')).toBeInTheDocument();
    expect(docOpenSpy).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useAppStore.getState().zenMode).toBe(false);
    expect(screen.queryByTestId('zen-exit-btn')).toBeNull();

    fireEvent.keyDown(window, { key: 'F5' });
    expect(useAppStore.getState().zenMode).toBe(true);
    fireEvent.keyDown(window, { key: 'F5' });
    expect(useAppStore.getState().zenMode).toBe(false);

    fireEvent.keyDown(window, { key: 'r', ctrlKey: true });
    await waitFor(() => {
      expect(docOpenSpy).toHaveBeenCalledWith('file:///D:/docs/spec.docx', { recentEpoch: 1 });
    });

    // 5. Switch back to image tab (now index 1 -> Ctrl+2): image context menu groups file actions and leaves close on the tab
    fireEvent.keyDown(window, { key: '2', ctrlKey: true });
    const stage = await screen.findByTestId('image-stage');
    const chord = (key: string) => fireEvent.keyDown(window, { key, ctrlKey: true, shiftKey: true });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    chord('n');
    expect(writeText).toHaveBeenLastCalledWith('photo.png');
    chord('p');
    expect(writeText).toHaveBeenLastCalledWith('D:\\docs\\photo.png');
    chord('r');
    expect(revealSpy).toHaveBeenCalledExactlyOnceWith(imageTab.uri);
    chord('o');
    expect(openDefaultSpy).toHaveBeenCalledExactlyOnceWith(imageTab.uri);
    act(() => useAppStore.getState().setShortcutOverrides({
      open_default: 'Ctrl+Shift+J', properties: 'Ctrl+Shift+I',
    }));
    chord('o');
    expect(openDefaultSpy).toHaveBeenCalledTimes(1);
    chord('j');
    expect(openDefaultSpy).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    expect(screen.queryByTestId('image-exif-sidebar')).toBeNull();
    chord('i');
    expect(await screen.findByTestId('image-exif-sidebar')).toBeVisible();
    chord('i');
    chord('d');
    fireEvent.contextMenu(stage, { clientX: 160, clientY: 160 });
    const imgMenu = await screen.findByTestId('image-context-menu');
    expect(within(imgMenu).getByTestId('ctx-toggle-favorite')).toHaveTextContent('Remove from Favorites');
    expect(imgMenu.querySelector('kbd')).toBeNull();
    expect(imgMenu).not.toHaveTextContent(/Ctrl\+|Shift\+/);
    expect(within(imgMenu).getByTestId('ctx-properties')).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+I');
    expect(within(imgMenu).getByTestId('image-ctx-open-default-app')).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+J');
    expect(within(imgMenu).getByTestId('image-ctx-reload')).toHaveAttribute('aria-keyshortcuts', 'Control+R');
    chord('j');
    expect(openDefaultSpy).toHaveBeenCalledTimes(2);
    openDefaultSpy.mockClear();
    revealSpy.mockClear();
    expect(within(imgMenu).getByTestId('image-ctx-open-default-app')).toBeInTheDocument();
    expect(within(imgMenu).getByTestId('image-ctx-copy-path')).toBeInTheDocument();
    expect(within(imgMenu).getByTestId('image-ctx-reveal-folder')).toBeInTheDocument();
    expect(within(imgMenu).queryByTestId('image-ctx-close-tab')).not.toBeInTheDocument();

    fireEvent.click(within(imgMenu).getByTestId('image-ctx-open-default-app'));
    expect(openDefaultSpy).toHaveBeenCalledWith('file:///D:/docs/photo.png');

    fireEvent.contextMenu(stage, { clientX: 160, clientY: 160 });
    fireEvent.click(within(await screen.findByTestId('image-context-menu')).getByTestId('image-ctx-reveal-folder'));
    expect(revealSpy).toHaveBeenCalledWith('file:///D:/docs/photo.png');

    fireEvent.contextMenu(stage, { clientX: 160, clientY: 160 });
    fireEvent.click(within(await screen.findByTestId('image-context-menu')).getByTestId('image-ctx-reload'));
    await waitFor(() => {
      expect(docOpenSpy).toHaveBeenCalledWith('file:///D:/docs/photo.png', { recentEpoch: 1 });
    });

    const reopenedStage = await screen.findByTestId('image-stage');
    fireEvent.contextMenu(reopenedStage, { clientX: 160, clientY: 160 });
    expect(screen.queryByTestId('image-ctx-close-tab')).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.contextMenu(screen.getByTestId('open-tab-103'));
    fireEvent.click(await screen.findByTestId('ctx-close-tab'));
    await waitFor(() => {
      expect(docCloseSpy).toHaveBeenCalledWith(103);
    });
  });
});
