import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import { formatResourceUriLocation } from '../utils/resourceUri';
import { mockImageSiblings } from './support/imageSiblings';
import { PRELOAD_TIMEOUT_MS, preloadViewers } from './support/preloadViewers';
import {
  grantRemoteImageConsent,
  hasRemoteImageConsent,
  resetRemoteImageConsent,
} from '../components/text/utils/remoteImages';

const textTab: DocOpenResponse = {
  doc_id: 101,
  file_id: 'f-txt',
  uri: 'file:///D:/docs/%E6%8A%80%E6%9C%AF%E6%96%87%E6%A1%A3/notes.md',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'notes.md', mime_or_ext: 'md', size_bytes: 2048 },
  fast_fingerprint: 'fp-txt',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 4,
};

const imageTab: DocOpenResponse = {
  doc_id: 102,
  file_id: 'f-img',
  uri: 'file:///E:/photos/2026/hero%20shot.png',
  viewer_kind: 'image',
  capabilities: {
    read: true,
    search: false,
    outline: false,
    text_extract: false,
    edit: false,
    export: false,
  },
  metadata: { title: 'hero shot.png', mime_or_ext: 'png', size_bytes: 4096 },
  fast_fingerprint: 'fp-img',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 7,
};

describe('formatResourceUriLocation', () => {
  it('formats Windows drive, UNC, POSIX, non-file URIs, and malformed sequences safely', () => {
    expect(formatResourceUriLocation('file:///D:/docs/my%20folder/report.pdf')).toEqual({
      fileName: 'report.pdf',
      directory: 'D:\\docs\\my folder',
      fullPath: 'D:\\docs\\my folder\\report.pdf',
      isLocalFile: true,
    });

    expect(formatResourceUriLocation('file://fileserver/team/specs/plan.docx')).toEqual({
      fileName: 'plan.docx',
      directory: '\\\\fileserver\\team\\specs',
      fullPath: '\\\\fileserver\\team\\specs\\plan.docx',
      isLocalFile: true,
    });

    expect(formatResourceUriLocation('file:///Users/alice/notes/readme.md')).toEqual({
      fileName: 'readme.md',
      directory: '/Users/alice/notes',
      fullPath: '/Users/alice/notes/readme.md',
      isLocalFile: true,
    });

    expect(formatResourceUriLocation('https://example.com/library/guide.epub?dl=1')).toEqual({
      fileName: 'guide.epub',
      directory: 'https://example.com/library',
      fullPath: 'https://example.com/library/guide.epub',
      isLocalFile: false,
    });

    const malformed = formatResourceUriLocation('file:///D:/bad%ZZpath/a.txt', 'a.txt');
    expect(malformed.fileName).toBe('a.txt');
    expect(malformed.directory).toBe('D:\\bad%ZZpath');
  });
});

describe('3-part desktop shell layout (Title+Path, Common->Contextual Menu, Bottom Status Bar)', () => {
  // The app loads viewers lazily; see preloadViewers.
  beforeAll(() => preloadViewers('text', 'image'), PRELOAD_TIMEOUT_MS);

  beforeEach(() => {
    vi.restoreAllMocks();
    resetRemoteImageConsent();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      viewerStates: {},
      recentFiles: [],
      theme: 'light',
      locale: 'en',
      entitlement: { tier: 'free', offline_grace_active: false },
      lastError: null,
    });
  });

  it('shows only common menus on Home without file path or format-specific controls, and displays status bar', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([
      {
        file_id: 'f-recent',
        local_uri: 'file:///D:/docs/recent.md',
        display_name: 'recent.md',
        mime_or_ext: 'md',
        file_size: 1024,
        last_opened_at: 1700000000,
      },
    ]);

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    const recentBtn = (await screen.findByText('recent.md')).closest('button');
    expect(recentBtn).toHaveClass('cursor-pointer');

    const titlebar = await screen.findByTestId('app-titlebar');
    expect(within(titlebar).getByText('OmniView')).toBeInTheDocument();
    expect(screen.queryByTestId('titlebar-filename')).not.toBeInTheDocument();
    expect(screen.queryByTestId('titlebar-filepath')).not.toBeInTheDocument();

    const commonMenu = screen.getByTestId('common-menu-group');
    expect(within(commonMenu).getByText('File')).toBeInTheDocument();
    expect(within(commonMenu).getByText('View')).toBeInTheDocument();

    expect(screen.queryByTestId('contextual-menu-slot')).not.toBeInTheDocument();
    expect(screen.queryByTestId('viewer-document-bar')).not.toBeInTheDocument();

    const statusbar = screen.getByTestId('app-statusbar');
    expect(within(statusbar).getByText('Ready')).toBeInTheDocument();
    expect(within(statusbar).getByText('Light')).toBeInTheDocument();
    expect(within(statusbar).getByText('English')).toBeInTheDocument();
    expect(within(statusbar).getByText('Plan: Free')).toBeInTheDocument();
    expect(i18n.t('entitlement.tiers.pro_ai_addon')).toBe('Pro + AI');
  });

  it('updates top title/path, Row 2 personalized controls, and bottom status bar when selecting and switching files', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) => key === 'reader_toc_side' ? 'right' : null);
    const savePref = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    const supportedList = [
      'UTF-8',
      'UTF-16LE',
      'GB18030',
      'Shift_JIS',
      'windows-1252',
      'windows-1251',
      'windows-1256',
      'windows-874',
    ];
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: supportedList,
      total_lines: 12,
      indexing_complete: true,
      is_markdown: true,
      is_csv: false,
      file_size: 2048,
    });
    const setEncodingSpy = vi
      .spyOn(engineClient, 'textSetEncoding')
      .mockImplementation(async (_docId, nextEnc) => ({
        encoding: nextEnc,
        detected_encoding: 'UTF-8',
        supported_encodings: supportedList,
        total_lines: 12,
        indexing_complete: true,
        is_markdown: true,
        is_csv: false,
        file_size: 2048,
      }));
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 12,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, text: '# Notes', truncated: false, total_line_bytes: 7 },
      ],
    });
    vi.spyOn(engineClient, 'textRenderMarkdown').mockResolvedValue('<h1 id="ov-md-h-0">Notes</h1>');
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 1600,
      height: 1200,
      format: 'PNG',
      color_space: 'Rgba8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: true,
      file_size: 4096,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 1600,
      preview_height: 1200,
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
    mockImageSiblings([
      { uri: imageTab.uri, display_name: 'hero shot.png', size_bytes: 4096, modified_at: null },
    ]);

    useAppStore.setState({
      tabs: [textTab, imageTab],
      activeDocId: textTab.doc_id,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    // 1. Active text file: Top bar shows decoded file name + directory
    expect(await screen.findByTestId('titlebar-filename')).toHaveTextContent('notes.md');
    const pathEl = screen.getByTestId('titlebar-filepath');
    expect(pathEl).toHaveTextContent('D:\\docs\\技术文档');
    expect(pathEl).toHaveAttribute('title', 'D:\\docs\\技术文档\\notes.md');

    // Row 2 application menu stays strictly global (File, View, Home, Open, Snapshot, Command, Settings)
    // without format-specific controls or jumping Find buttons.
    const commonMenu = screen.getByTestId('common-menu-group');
    expect(screen.queryByTestId('contextual-menu-slot')).not.toBeInTheDocument();
    expect(within(commonMenu).queryByTestId('shell-find-btn')).not.toBeInTheDocument();

    // Document-scoped toolbar renders below the tab bar inside the active viewer:
    // leading side has common document actions (Find, Zoom/Fit capsule, Print);
    // trailing side has format-specific controls (source toggle, width, bookmark).
    const docBar = await screen.findByTestId('viewer-document-bar');
    const docCommon = within(docBar).getByTestId('docbar-common-group');
    const docSpecific = within(docBar).getByTestId('docbar-specific-group');
    const source = await within(docSpecific).findByRole('button', { name: 'Switch to source view' });
    const iconTools = docSpecific.querySelectorAll('.ov-md-tool');
    expect(iconTools).toHaveLength(4);
    for (const button of iconTools) {
      expect(button.querySelector('svg')).not.toBeNull();
      expect(button.textContent).toBe('');
      expect(button).toHaveAccessibleName();
    }
    expect(within(docBar).queryByLabelText('Encoding')).not.toBeInTheDocument();
    expect(await within(docCommon).findByTestId('docbar-find-btn')).toBeInTheDocument();
    expect(within(docCommon).getByTestId('docbar-print-btn')).toBeInTheDocument();

    // Document bar zoom capsule adjusts zoom & resets cleanly; Ctrl++ triggers transient zoom toast
    expect(within(docCommon).getByTestId('docbar-zoom-trigger')).toHaveTextContent('100%');
    fireEvent.click(within(docCommon).getByTestId('docbar-zoom-in'));
    expect(within(docCommon).getByTestId('docbar-zoom-trigger')).toHaveTextContent('107%');
    fireEvent.click(within(docCommon).getByTestId('docbar-zoom-trigger'));
    fireEvent.click(within(docCommon).getByTestId('docbar-zoom-reset'));
    expect(within(docCommon).getByTestId('docbar-zoom-trigger')).toHaveTextContent('100%');

    // Top View menu exposes global controls plus consistent document zoom commands
    fireEvent.click(within(commonMenu).getByRole('menuitem', { name: 'View' }));
    const viewPopover = await screen.findByTestId('view-menu-popover');
    expect(within(viewPopover).getByTestId('view-menu-zoom-in-btn')).toBeInTheDocument();
    expect(within(viewPopover).getByTestId('view-menu-zen-btn')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });

    fireEvent.keyDown(window, { key: '=', ctrlKey: true });
    expect(await screen.findByTestId('shell-zoom-toast')).toHaveTextContent('107%');

    // Top File menu holds cross-format file actions (including Reload) plus consistent Print & Properties
    fireEvent.click(within(commonMenu).getByRole('menuitem', { name: 'File' }));
    const filePopover = await screen.findByTestId('file-menu-popover');
    expect(within(filePopover).getByTestId('file-menu-reload-btn')).toBeInTheDocument();
    expect(within(filePopover).getByTestId('file-menu-print-btn')).toBeInTheDocument();
    expect(within(filePopover).getByTestId('file-menu-properties-btn')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });

    // Restore the global side preference, then change it with this outline open.
    // The outline handle appears once the rendered headings have been collected.
    const edge = await screen.findByRole('button', { name: 'Show table of contents' });
    expect(edge.parentElement).toHaveAttribute('data-side', 'right');
    fireEvent.click(edge);
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Markdown outline position' }), { target: { value: 'left' } });
    expect(savePref).toHaveBeenCalledWith('reader_toc_side', 'left');
    expect(edge.parentElement).toHaveAttribute('data-side', 'left');
    expect(edge).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));

    // Bottom status bar shows file metrics, live line stats, and globalized encoding switcher
    const statusbar = screen.getByTestId('app-statusbar');
    expect(within(statusbar).getByText('MD')).toBeInTheDocument();
    expect(within(statusbar).getByText('2 KB')).toBeInTheDocument();
    expect(await within(statusbar).findByText('12 lines')).toBeInTheDocument();
    // Markdown files open in Reader View by default; switching to Source reveals line indicator
    fireEvent.click(source);
    expect(within(statusbar).getByText('Ln 1')).toBeInTheDocument();
    expect(within(docSpecific).getByTestId('text-wrap-toggle-btn')).toBeInTheDocument();
    fireEvent.click(within(docSpecific).getByRole('button', { name: 'More' }));
    expect(within(docSpecific).getByRole('menuitem', { name: /Go To/ })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });

    const encodingSelect = within(statusbar).getByLabelText('Encoding') as HTMLSelectElement;
    expect(encodingSelect.value).toBe('UTF-8');
    expect(encodingSelect.querySelector('optgroup[label="Cyrillic"]')).not.toBeNull();
    expect(encodingSelect.querySelector('optgroup[label="Middle East (Arabic / Hebrew)"]')).not.toBeNull();
    expect(within(statusbar).queryByTestId('status-encoding-reset')).not.toBeInTheDocument();

    fireEvent.change(encodingSelect, { target: { value: 'windows-1251' } });
    await waitFor(() => {
      expect(setEncodingSpy).toHaveBeenCalledWith(textTab.doc_id, 'windows-1251');
      expect((within(statusbar).getByLabelText('Encoding') as HTMLSelectElement).value).toBe(
        'windows-1251',
      );
    });

    const resetBtn = within(statusbar).getByTestId('status-encoding-reset');
    expect(resetBtn).toHaveAttribute('title', 'Reset to detected encoding (UTF-8)');
    expect(resetBtn.textContent).toBe('');
    fireEvent.click(resetBtn);

    await waitFor(() => {
      expect(setEncodingSpy).toHaveBeenCalledWith(textTab.doc_id, 'UTF-8');
      expect((within(statusbar).getByLabelText('Encoding') as HTMLSelectElement).value).toBe(
        'UTF-8',
      );
      expect(within(statusbar).queryByTestId('status-encoding-reset')).not.toBeInTheDocument();
    });

    // 2. Switch to Image tab -> top menu & quick toolbar stay stable, document bar and status swap cleanly
    const quickToolbar = screen.getByTestId('shell-quick-toolbar');
    expect(within(quickToolbar).getAllByRole('button').map(btn => btn.dataset.testid)).toEqual([
      'shell-snapshot-btn', 'shell-command-palette-btn', 'shell-settings-btn',
    ]);
    expect(within(screen.getByTestId('shell-navigation')).getAllByRole('button').map(btn => btn.dataset.testid)).toEqual([
      'shell-previous-location-btn', 'shell-home-btn', 'shell-open-file-btn',
    ]);
    const topButtonCountBefore = within(quickToolbar).getAllByRole('button').length;
    const topMenuCountBefore = within(commonMenu).getAllByRole('menuitem').length;
    const imageTabBtn = screen.getByRole('tab', { name: 'hero shot.png' });
    expect(imageTabBtn).toHaveTextContent('hero shot.png');
    expect(imageTabBtn).toHaveClass('cursor-pointer');
    fireEvent.click(imageTabBtn);

    expect(await screen.findByTestId('titlebar-filename')).toHaveTextContent('hero shot.png');
    expect(screen.getByTestId('titlebar-filepath')).toHaveTextContent('E:\\photos\\2026');
    expect(within(quickToolbar).getAllByRole('button')).toHaveLength(topButtonCountBefore);
    expect(within(commonMenu).getAllByRole('menuitem')).toHaveLength(topMenuCountBefore);

    const imgDocBar = await screen.findByTestId('viewer-document-bar');
    await waitFor(() => {
      expect(within(imgDocBar).getByTestId('image-more-tools-btn')).toBeInTheDocument();
    });
    expect(within(imgDocBar).queryByTestId('docbar-find-btn')).not.toBeInTheDocument();
    expect(within(imgDocBar).getByTestId('docbar-print-btn')).toBeInTheDocument();
    expect(within(imgDocBar).getByTestId('docbar-properties-btn')).toBeInTheDocument();
    expect(within(imgDocBar).queryByLabelText('Encoding')).not.toBeInTheDocument();
    expect(await within(statusbar).findByText('1600 × 1200 · PNG')).toBeInTheDocument();

    // 3. Return to Home -> document bar disappears, status bar returns to Ready
    fireEvent.click(screen.getByLabelText('Home'));
    expect(screen.queryByTestId('titlebar-filepath')).not.toBeInTheDocument();
    expect(screen.queryByTestId('viewer-document-bar')).not.toBeInTheDocument();
    expect(within(statusbar).getByText('Ready')).toBeInTheDocument();
  });

  it('suppresses WebView2 native context menu and reloads only the targeted file on right-click Reload or Ctrl+R', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 1,
      indexing_complete: true,
      is_markdown: true,
      is_csv: false,
      file_size: 64,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [{ line_number: 0, byte_offset: 0, text: '# Initial', truncated: false, total_line_bytes: 9 }],
    });
    const renderMdSpy = vi
      .spyOn(engineClient, 'textRenderMarkdown')
      .mockResolvedValueOnce('<h1>Initial</h1>')
      .mockResolvedValueOnce('<h1>Updated From Disk</h1>');

    const reloadedTextTab: DocOpenResponse = {
      ...textTab,
      doc_id: 201,
      open_ms: 3,
    };
    const keyboardReloadedTextTab: DocOpenResponse = {
      ...textTab,
      doc_id: 301,
      open_ms: 2,
    };
    const docOpenSpy = vi
      .spyOn(engineClient, 'docOpen')
      .mockResolvedValueOnce(reloadedTextTab)
      .mockResolvedValueOnce(keyboardReloadedTextTab);
    const docCloseSpy = vi.spyOn(engineClient, 'docClose').mockResolvedValue();

    useAppStore.setState({
      tabs: [textTab, imageTab],
      activeDocId: textTab.doc_id,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    expect(await screen.findByRole('heading', { level: 1, name: 'Initial' })).toBeInTheDocument();

    // Right-clicking on the app toolbar suppresses native WebView2 menu without opening file menu
    const toolbar = screen.getByTestId('app-titlebar');
    const toolbarCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    toolbar.dispatchEvent(toolbarCtx);
    expect(toolbarCtx.defaultPrevented).toBe(true);
    expect(screen.queryByTestId('file-context-menu')).not.toBeInTheDocument();

    // Right-clicking inside an active Markdown document opens OmniView's context menu and suppresses browser menu
    const article = screen.getByTestId('md-article');
    const docCtx = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 120,
      clientY: 160,
    });
    article.dispatchEvent(docCtx);
    expect(docCtx.defaultPrevented).toBe(true);

    const ctxMenu = await screen.findByTestId('file-context-menu');
    // The reader's own entries come first, above the file actions of the same menu.
    expect(within(ctxMenu).getByTestId('ctx-viewer-md-select-all')).toHaveTextContent('Select All');
    // Remote images were allowed for this opening; reloading keeps that choice.
    grantRemoteImageConsent(textTab.doc_id);
    fireEvent.click(await screen.findByTestId('ctx-file-actions'));
    fireEvent.click(within(ctxMenu).getByTestId('ctx-reload-file-btn'));

    await waitFor(() => {
      expect(docOpenSpy).toHaveBeenCalledWith(textTab.uri, { recentEpoch: 1 });
      expect(docCloseSpy).toHaveBeenCalledWith(textTab.doc_id);
      expect(screen.getByRole('heading', { level: 1, name: 'Updated From Disk' })).toBeInTheDocument();
    });
    expect(hasRemoteImageConsent(reloadedTextTab.doc_id)).toBe(true);
    expect(hasRemoteImageConsent(textTab.doc_id)).toBe(false);

    // Only the targeted tab was replaced; the sibling image tab remains open and untouched
    expect(useAppStore.getState().tabs.map((t) => t.doc_id)).toEqual([
      reloadedTextTab.doc_id,
      imageTab.doc_id,
    ]);
    expect(useAppStore.getState().activeDocId).toBe(reloadedTextTab.doc_id);
    expect(docCloseSpy).not.toHaveBeenCalledWith(imageTab.doc_id);
    expect(renderMdSpy).toHaveBeenCalledTimes(2);

    // Ctrl+R prevents browser reload and reloads only the active document
    const ctrlREvent = new KeyboardEvent('keydown', {
      key: 'r',
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(ctrlREvent);
    expect(ctrlREvent.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(docOpenSpy).toHaveBeenCalledTimes(2);
      expect(docCloseSpy).toHaveBeenCalledWith(reloadedTextTab.doc_id);
      expect(useAppStore.getState().activeDocId).toBe(keyboardReloadedTextTab.doc_id);
    });

    // Right-clicking inside an editable input preserves native Cut/Copy/Paste menu
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const findInput = await screen.findByPlaceholderText('Find in document...');
    const inputCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    findInput.dispatchEvent(inputCtx);
    expect(inputCtx.defaultPrevented).toBe(false);
  });

  it('clears stale error banner and shows skipped filename toast when stepping over a corrupted sibling image', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docClose').mockResolvedValue();
    vi.spyOn(engineClient, 'imagePrefetch').mockResolvedValue();

    const aTab = {
      doc_id: 201,
      file_id: 'img-a',
      uri: 'file:///D:/images/a.png',
      viewer_kind: 'image',
      capabilities: {
        read: true,
        search: false,
        outline: false,
        text_extract: false,
        edit: false,
        export: false,
      },
      metadata: { title: 'a.png', mime_or_ext: 'png', size_bytes: 1024 },
      fast_fingerprint: 'fp-a',
      canonical_key: null,
      identity_verified: false,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 1,
    };
    const webpTab = {
      ...aTab,
      doc_id: 202,
      file_id: 'img-webp',
      uri: 'file:///D:/images/sample.webp',
      metadata: { title: 'sample.webp', mime_or_ext: 'webp', size_bytes: 512 },
      fast_fingerprint: 'fp-webp',
    };

    const siblings = mockImageSiblings([
      { uri: aTab.uri, display_name: 'a.png', size_bytes: 512, modified_at: null },
      { uri: 'file:///D:/images/corrupted.png', display_name: 'corrupted.png', size_bytes: 512, modified_at: null },
      { uri: webpTab.uri, display_name: 'sample.webp', size_bytes: 512, modified_at: null },
    ]);
    vi.spyOn(engineClient, 'imageGetInfo').mockImplementation(async (docId) => ({
      width: docId === webpTab.doc_id ? 16 : 64,
      height: docId === webpTab.doc_id ? 16 : 64,
      format: docId === webpTab.doc_id ? 'WebP' : 'PNG',
      color_space: 'Rgba8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: true,
      file_size: 512,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 16,
      preview_height: 16,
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
    }));

    vi.spyOn(engineClient, 'docOpen').mockImplementation(async (uri) => {
      if (uri.endsWith('corrupted.png')) {
        throw { code: 'CORRUPTED_DOCUMENT', params: {}, recoverable: true };
      }
      return webpTab;
    });

    useAppStore.setState({
      tabs: [aTab],
      activeDocId: aTab.doc_id,
      lastError: {
        id: 1,
        code: 'CORRUPTED_DOCUMENT',
        params: {},
        recoverable: true,
        uri: 'file:///D:/images/corrupted.png',
      },
      shellErrors: [
        {
          id: 1,
          code: 'CORRUPTED_DOCUMENT',
          params: {},
          recoverable: true,
          uri: 'file:///D:/images/corrupted.png',
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    expect(await screen.findByText(/64 × 64 · PNG/)).toBeInTheDocument();
    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('1 / 3');
    // The image only looks at its directory again when a step did not land where it aimed.
    expect(siblings.spy).toHaveBeenLastCalledWith(
      aTab.doc_id,
      expect.objectContaining({ refresh: false }),
      expect.any(Number),
    );
    fireEvent.keyDown(window, { key: 'ArrowRight' });

    expect(await screen.findByText(/16 × 16 · WebP/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('shell-toast')).toHaveTextContent(
      'corrupted.png: The document appears corrupted or unreadable',
    );
    // The step asked for corrupted.png and landed on the image after it: the listing the
    // viewer held named an image that cannot be opened, so the engine is told to look again.
    await waitFor(() => {
      expect(siblings.spy).toHaveBeenLastCalledWith(
        webpTab.doc_id,
        expect.objectContaining({ refresh: true }),
        expect.any(Number),
      );
    });
    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('3 / 3');
  });

  it('preserves reading position when reloading a modified file (new file_id with empty backend reading state)', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    const saveStateSpy = vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});

    const totalLines = 300;
    const makeLines = (start: number, count: number) =>
      Array.from({ length: Math.min(count, Math.max(0, totalLines - start)) }, (_, i) => ({
        line_number: start + i,
        byte_offset: (start + i) * 32,
        text: `line ${start + i + 1}`,
        truncated: false,
        total_line_bytes: 16,
      }));

    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: totalLines,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 9600,
    });
    const viewportSpy = vi
      .spyOn(engineClient, 'textReadViewport')
      .mockImplementation(async (_docId, start, count) => ({
        start_line: start,
        total_lines: totalLines,
        indexing_complete: true,
        lines: makeLines(start, count),
      }));

    const initialLogTab: DocOpenResponse = {
      ...textTab,
      doc_id: 501,
      file_id: 'f-log-v1',
      uri: 'file:///D:/logs/service.log',
      metadata: { title: 'service.log', mime_or_ext: 'log', size_bytes: 9600 },
      last_anchor: { kind: 'text_byte_range', start_byte: 120 * 32, end_byte: 120 * 32, line_hint: 120 },
      view_state: { startLine: 120, viewMode: 'source', wrap: true, fontSize: 16 },
    };

    // Simulate the file being edited on disk: storage detaches the old binding and allocates
    // a new file_id with null last_anchor / view_state.
    const modifiedReloadTab: DocOpenResponse = {
      ...initialLogTab,
      doc_id: 502,
      file_id: 'f-log-v2',
      fast_fingerprint: 'fp-modified',
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      open_ms: 4,
    };
    vi.spyOn(engineClient, 'docOpen').mockResolvedValueOnce(modifiedReloadTab);
    vi.spyOn(engineClient, 'docClose').mockResolvedValue();

    useAppStore.setState({
      tabs: [initialLogTab],
      activeDocId: initialLogTab.doc_id,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    expect(await screen.findByText('line 121')).toBeInTheDocument();

    // Only a real action can carry write authority through reload.
    fireEvent.click(screen.getByTestId('text-wrap-toggle-btn'));
    fireEvent.click(screen.getByTestId('text-wrap-toggle-btn'));
    // Trigger Ctrl+R reload
    fireEvent.keyDown(window, { key: 'r', ctrlKey: true });

    await waitFor(() => {
      expect(useAppStore.getState().activeDocId).toBe(modifiedReloadTab.doc_id);
      expect(viewportSpy).toHaveBeenCalledWith(
        modifiedReloadTab.doc_id,
        120,
        expect.any(Number),
        0,
        expect.any(Number),
      );
    });

    expect(await screen.findByText('line 121')).toBeInTheDocument();
    // Carried state is also persisted onto the new file_id so future reopens keep the spot.
    expect(saveStateSpy).toHaveBeenCalledWith(
      modifiedReloadTab.doc_id,
      expect.objectContaining({ kind: 'text_byte_range', line_hint: 120 }),
      expect.any(Number),
      expect.objectContaining({ startLine: 120, wrap: true, fontSize: 16 }),
      saveStateSpy.mock.calls[0][4],
    );
  });

  it('does not carry over viewer state when reload changes viewer_kind', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 100,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 2048,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 40,
      total_lines: 100,
      indexing_complete: true,
      lines: [{ line_number: 40, byte_offset: 800, text: 'line 41', truncated: false, total_line_bytes: 7 }],
    });
    mockImageSiblings([]);
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 32,
      height: 32,
      format: 'PNG',
      color_space: 'Rgba8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: true,
      file_size: 512,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 32,
      preview_height: 32,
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

    const oldTextTab: DocOpenResponse = {
      ...textTab,
      doc_id: 601,
      file_id: 'f-kind-old',
      uri: 'file:///D:/samples/artifact.dat',
      metadata: { title: 'artifact.dat', mime_or_ext: 'txt', size_bytes: 2048 },
      view_state: { startLine: 40, viewMode: 'source' },
    };
    const replacedAsImageTab: DocOpenResponse = {
      ...imageTab,
      doc_id: 602,
      file_id: 'f-kind-new',
      uri: oldTextTab.uri,
      metadata: { title: 'artifact.dat', mime_or_ext: 'png', size_bytes: 512 },
      last_anchor: null,
      view_state: null,
    };
    vi.spyOn(engineClient, 'docOpen').mockResolvedValueOnce(replacedAsImageTab);
    vi.spyOn(engineClient, 'docClose').mockResolvedValue();

    useAppStore.setState({
      tabs: [oldTextTab],
      activeDocId: oldTextTab.doc_id,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    expect(await screen.findByText('line 41')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'r', ctrlKey: true });

    await waitFor(() => {
      expect(useAppStore.getState().activeDocId).toBe(replacedAsImageTab.doc_id);
    });
    const newTab = useAppStore.getState().tabs.find((tb) => tb.doc_id === replacedAsImageTab.doc_id);
    expect(newTab?.viewer_kind).toBe('image');
    expect(useAppStore.getState().viewerStates[replacedAsImageTab.doc_id]).toBeUndefined();
    expect(newTab?.view_state).toBeNull();
  });
});
