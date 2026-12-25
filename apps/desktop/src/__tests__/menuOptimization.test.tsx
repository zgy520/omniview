import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import {
  getQuickAccess,
  loadQuickAccess,
  QUICK_ACCESS_PREF_KEY,
  togglePinned,
  updateQuickAccess,
} from '../components/explorer/quickAccess';
import { initI18nWithManifest } from '../i18n';
import { docClient } from '../services/docClient';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import { PRELOAD_TIMEOUT_MS, preloadViewers } from './support/preloadViewers';

function makeTextTab(docId: number, uri: string, title: string, ext = 'txt'): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `f-${docId}`,
    uri,
    viewer_kind: 'text',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: true,
      edit: false,
      export: false,
    },
    metadata: {
      title,
      mime_or_ext: ext,
      size_bytes: 256,
    },
    fast_fingerprint: `fp-${docId}`,
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 4,
  };
}

describe('Menu optimization (M1–M5)', () => {
  beforeAll(async () => {
    await preloadViewers();
  }, PRELOAD_TIMEOUT_MS);

  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      recentFiles: [],
      closedTabUris: [],
      pinnedUris: [],
      hibernatedDocIds: [],
      protectedDocIds: [],
      zenMode: false,
      theme: 'light',
      themePreference: 'light',
      locale: 'en',
      lastError: null,
      trayHibernated: false,
    });
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docClose').mockResolvedValue();
    vi.spyOn(engineClient, 'docClearRecent').mockResolvedValue();
    vi.spyOn(engineClient, 'windowClose').mockResolvedValue();
    vi.spyOn(engineClient, 'windowHideToTray').mockResolvedValue(true);
    vi.spyOn(engineClient, 'traySetLabels').mockResolvedValue();
    const mockDocInvoke = async (_docId: number, action: string) => {
      if (action === 'text.get_info') {
        return {
          encoding: 'UTF-8',
          detected_encoding: 'UTF-8',
          total_lines: 1,
          indexing_complete: true,
          file_size: 25,
          is_markdown: false,
          is_csv: false,
          has_bom: false,
          line_ending: 'LF',
          supported_encodings: ['UTF-8'],
        };
      }
      return {
        start_line: 0,
        total_lines: 1,
        indexing_complete: true,
        lines: [{ line_number: 0, byte_offset: 0, text: '{"a": 1}', truncated: false, total_line_bytes: 8 }],
      };
    };
    vi.spyOn(engineClient, 'docInvoke').mockImplementation(mockDocInvoke);
    vi.spyOn(docClient, 'docInvoke').mockImplementation(mockDocInvoke);
  });

  async function renderApp() {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );
    return i18n;
  }

  it('defers directory preferences until Ctrl+K and merges an early pin with a slow first read', async () => {
    let finish!: (value: { pinned: string[] }) => void;
    const saved = new Promise<{ pinned: string[] }>(resolve => { finish = resolve; });
    vi.mocked(engineClient.prefsGet).mockImplementation(async key =>
      key === QUICK_ACCESS_PREF_KEY ? saved : null,
    );
    await renderApp();
    await waitFor(() => expect(engineClient.prefsGet).toHaveBeenCalledWith('workspace_session'));
    expect(engineClient.prefsGet).not.toHaveBeenCalledWith(QUICK_ACCESS_PREF_KEY);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(engineClient.prefsGet).toHaveBeenCalledWith(QUICK_ACCESS_PREF_KEY);
    const otherPane = loadQuickAccess();
    updateQuickAccess(state => togglePinned(state, 'file:///new/'));
    expect(engineClient.prefsSet).not.toHaveBeenCalledWith(QUICK_ACCESS_PREF_KEY, expect.anything());
    await act(async () => {
      finish({ pinned: ['file:///saved/'] });
      await otherPane;
    });
    expect(getQuickAccess().pinned).toEqual(['file:///saved/', 'file:///new/']);
    expect(vi.mocked(engineClient.prefsGet).mock.calls.filter(([key]) => key === QUICK_ACCESS_PREF_KEY)).toHaveLength(1);
  });

  it('leaves sponsor IPC out of the initial frame and cancels a pending request on unmount', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const config = vi.spyOn(engineClient, 'adSlotConfig').mockResolvedValue({
      enabled: false, delay_ms: 1500, consent_required: true, payload_ready: false,
    });
    vi.useFakeTimers();
    try {
      const mount = () => render(<I18nextProvider i18n={i18n}><App /></I18nextProvider>);
      const first = mount();
      await act(async () => vi.advanceTimersByTimeAsync(500).then(() => {}));
      first.unmount();
      const second = mount();
      await act(async () => vi.advanceTimersByTimeAsync(1500).then(() => {}));
      expect(config).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(100).then(() => {}));
      expect(config).toHaveBeenCalledOnce();
      second.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the native appearance through bootstrap without re-reading or changing language', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'fr');
    const change = vi.spyOn(i18n, 'changeLanguage');
    useAppStore.getState().setLocale(i18n.language);
    useAppStore.getState().setThemePreference('dark');
    render(
      <I18nextProvider i18n={i18n}>
        <App initialLocale={i18n.language} initialThemePref="dark" />
      </I18nextProvider>,
    );
    await waitFor(() => expect(engineClient.prefsGet).toHaveBeenCalledWith('close_to_tray'));
    expect(engineClient.prefsGet).not.toHaveBeenCalledWith('theme');
    expect(engineClient.prefsGet).not.toHaveBeenCalledWith('locale');
    expect(change).not.toHaveBeenCalled();
    expect(document.documentElement.lang).toBe('fr');
    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('recovers a missing native snapshot without reloading the current dictionary', async () => {
    vi.mocked(engineClient.prefsGet).mockImplementation(async (key) =>
      key === 'locale' ? 'en' : key === 'theme' ? 'paper' : null,
    );
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const change = vi.spyOn(i18n, 'changeLanguage');
    render(<I18nextProvider i18n={i18n}><App /></I18nextProvider>);
    await waitFor(() => expect(useAppStore.getState().themePreference).toBe('paper'));
    expect(engineClient.prefsGet).toHaveBeenCalledWith('locale');
    expect(change).not.toHaveBeenCalled();
  });

  it('uses the same customized shortcuts in the title bar and application menus', async () => {
    const tab = makeTextTab(1, 'file:///D:/docs/report.txt', 'report.txt');
    useAppStore.setState({ tabs: [tab], activeDocId: 1 });
    await renderApp();
    const previous = useAppStore.getState().shortcutOverrides;
    try {
      act(() => useAppStore.setState({
        shortcutOverrides: { open_file: 'Alt+O', command_palette: 'Alt+K', open_settings: 'Alt+S', return_to_folder: 'Alt+E' },
      }));
      expect(screen.getByTestId('shell-open-file-btn').title).toContain('Alt+O');
      expect(screen.getByTestId('shell-command-palette-btn').title).toContain('Alt+K');
      expect(screen.getByTestId('shell-settings-btn').title).toContain('Alt+S');
      expect(screen.getByTestId('shell-locate-btn').title).toContain('Alt+E');
      const menu = within(screen.getByTestId('app-menubar'));
      fireEvent.click(menu.getByRole('menuitem', { name: 'File' }));
      expect(screen.getByTestId('file-menu-popover')).toHaveTextContent('Alt+O');
      fireEvent.click(menu.getByRole('menuitem', { name: 'Help' }));
      expect(screen.getByTestId('help-menu-palette-btn')).toHaveTextContent('Alt+K');
      expect(screen.getByTestId('help-menu-palette-btn')).not.toHaveTextContent('Ctrl+K');
    } finally {
      act(() => useAppStore.setState({ shortcutOverrides: previous }));
    }
  });

  it('M1 + M4: merges menubar into titlebar, separates menubar and toolbar ARIA roles, supports hover/arrow switch, F10 and solo Alt', async () => {
    const tab = makeTextTab(1, 'file:///D:/very/long/nested/folder/path/report.txt', 'report.txt');
    useAppStore.setState({ tabs: [tab], activeDocId: 1 });
    await renderApp();

    const titlebar = await screen.findByTestId('app-titlebar');
    const menubar = within(titlebar).getByTestId('app-menubar');
    const toolbar = within(titlebar).getByTestId('shell-quick-toolbar');

    expect(menubar).toHaveAttribute('role', 'menubar');
    expect(toolbar).toHaveAttribute('role', 'toolbar');

    const topItems = within(menubar).getAllByRole('menuitem');
    expect(topItems.map((el) => el.textContent)).toEqual(['File', 'View', 'Help']);

    // F10 focuses first menubar trigger; pressing again restores focus
    fireEvent.keyDown(window, { key: 'F10' });
    expect(document.activeElement).toBe(topItems[0]);

    // ArrowDown opens File menu and moves focus to first item
    fireEvent.keyDown(topItems[0], { key: 'ArrowDown' });
    const fileMenu = await screen.findByTestId('file-menu-popover');
    expect(fileMenu).toHaveAttribute('role', 'menu');
    expect(fileMenu.contains(document.activeElement)).toBe(true);

    // ArrowRight inside open menu switches directly to View menu (role="menu")
    fireEvent.keyDown(fileMenu, { key: 'ArrowRight' });
    const viewMenu = await screen.findByTestId('view-menu-popover');
    expect(viewMenu).toHaveAttribute('role', 'menu');
    expect(screen.queryByTestId('file-menu-popover')).not.toBeInTheDocument();
    const themes = within(viewMenu).getByTestId('view-menu-theme-btn');
    expect(themes).toHaveTextContent('Light');
    fireEvent.keyDown(themes, { key: 'ArrowRight' });
    expect(within(viewMenu).getByTestId('view-menu-theme-light')).toHaveAttribute('role', 'menuitemradio');
    expect(within(viewMenu).getByTestId('view-menu-theme-light')).toHaveAttribute('aria-checked', 'true');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(themes).toHaveFocus();
    expect(themes).toHaveAttribute('aria-expanded', 'false');

    // Hovering Help trigger while View menu is open switches to Help menu
    fireEvent.pointerEnter(topItems[2]);
    const helpMenu = await screen.findByTestId('help-menu-popover');
    expect(helpMenu).toHaveAttribute('role', 'menu');
    expect(screen.queryByTestId('view-menu-popover')).not.toBeInTheDocument();

    // Escape closes Help menu and returns focus to Help trigger
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('help-menu-popover')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(topItems[2]);

    // Clean solo Alt toggles menubar focus without firing on Alt+ArrowLeft
    topItems[2].blur();
    fireEvent.keyDown(window, { key: 'Alt', altKey: true });
    fireEvent.keyDown(window, { key: 'ArrowLeft', altKey: true });
    fireEvent.keyUp(window, { key: 'Alt' });
    expect(document.activeElement).not.toBe(topItems[0]);

    fireEvent.keyDown(window, { key: 'Alt', altKey: true });
    fireEvent.keyUp(window, { key: 'Alt' });
    expect(document.activeElement).toBe(topItems[0]);
  });

  it('M2: File menu shares pinned-tab availability, shows Open Recent submenu, Settings (Ctrl+,), and real Quit', async () => {
    const tab1 = makeTextTab(1, 'file:///D:/a.txt', 'a.txt');
    const tab2 = makeTextTab(2, 'file:///D:/b.txt', 'b.txt');
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([
      {
        file_id: 'r1',
        display_name: 'notes.md',
        local_uri: 'file:///D:/docs/notes.md',
        mime_or_ext: 'md',
        file_size: 100,
        last_opened_at: 1700000000,
      },
    ]);
    const openSpy = vi.spyOn(engineClient, 'docOpen').mockResolvedValue(
      makeTextTab(3, 'file:///D:/docs/notes.md', 'notes.md', 'md'),
    );
    const quitSpy = vi.spyOn(engineClient, 'windowClose').mockResolvedValue();

    // tab2 is pinned; tab1 is active -> no closable "other" or "to right" tabs
    useAppStore.setState({
      tabs: [tab1, tab2],
      activeDocId: 1,
      pinnedDocIds: [tab2.doc_id],
      pinnedUris: [tab2.uri],
    });
    await renderApp();

    // Open File menu
    fireEvent.click(within(screen.getByTestId('app-menubar')).getByRole('menuitem', { name: 'File' }));
    const fileMenu = await screen.findByTestId('file-menu-popover');
    expect(within(fileMenu).queryByText('Close Tabs to Right')).not.toBeInTheDocument();
    expect(within(fileMenu).queryByText('Close Other Tabs')).not.toBeInTheDocument();
    expect(within(fileMenu).queryByText('Close All Tabs')).toBeNull();
    expect(within(fileMenu).getByTestId('file-menu-close-btn')).toHaveTextContent('Ctrl+W');

    // Open Recent submenu lists recent item and opens it on click
    const recentTrigger = within(fileMenu).getByTestId('file-menu-recent-btn');
    fireEvent.pointerEnter(recentTrigger);
    const recentSub = await screen.findByTestId('file-menu-recent-submenu');
    fireEvent.click(within(recentSub).getByText('notes.md'));
    await waitFor(() => {
      expect(openSpy).toHaveBeenCalledWith('file:///D:/docs/notes.md', { recentEpoch: 1 });
    });

    // Ctrl+, opens Settings modal
    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    expect(await screen.findByTestId('settings-modal')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('settings-modal')).not.toBeInTheDocument();

    // File -> Exit performs real quit (windowClose), not hide to tray
    fireEvent.click(within(screen.getByTestId('app-menubar')).getByRole('menuitem', { name: 'File' }));
    fireEvent.click(await screen.findByTestId('file-menu-quit-btn'));
    await waitFor(() => {
      expect(quitSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('M3: Help opens the shared About page after changing language in Settings', async () => {
    await renderApp();

    // Open Settings -> change theme and language
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const settings = await screen.findByTestId('settings-modal');
    expect(within(settings).getByTestId('settings-appearance-section')).toBeInTheDocument();

    fireEvent.click(within(settings).getByTestId('settings-theme-dark'));
    expect(useAppStore.getState().themePreference).toBe('dark');

    fireEvent.change(within(settings).getByTestId('settings-language-select'), {
      target: { value: 'ja' },
    });
    await waitFor(() => {
      expect(useAppStore.getState().locale).toBe('ja');
    });
    fireEvent.keyDown(window, { key: 'Escape' });

    // Help opens the same page as the Settings navigation.
    fireEvent.click(screen.getByTestId('help-menu-btn'));
    fireEvent.click(await screen.findByTestId('help-menu-about-btn'));
    const about = await screen.findByTestId('about-section');
    expect(screen.getByTestId('settings-category-about')).toHaveAttribute('aria-current', 'page');
    expect(within(about).getByTestId('about-tier')).toBeVisible();
    expect(within(about).getByTestId('about-update-check-btn')).toBeVisible();
    expect(about).toHaveTextContent('OmniView');
    expect(about).toHaveTextContent(__APP_VERSION__);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('settings-modal')).not.toBeInTheDocument();
  });

  it('M5: JSON text viewer uses segmented Source/Tree toggle with explicit aria-pressed state', async () => {
    const jsonTab = makeTextTab(10, 'file:///D:/config.json', 'config.json', 'json');
    useAppStore.setState({ tabs: [jsonTab], activeDocId: 10 });
    await renderApp();

    const sourceBtn = await screen.findByTestId('text-mode-source-btn');
    const jsonBtn = screen.getByTestId('json-tree-toggle-btn');
    expect(sourceBtn).toHaveAttribute('aria-pressed', 'true');
    expect(jsonBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(jsonBtn);
    await waitFor(() => {
      expect(jsonBtn).toHaveAttribute('aria-pressed', 'true');
      expect(sourceBtn).toHaveAttribute('aria-pressed', 'false');
    });

    fireEvent.click(sourceBtn);
    await waitFor(() => {
      expect(sourceBtn).toHaveAttribute('aria-pressed', 'true');
      expect(jsonBtn).toHaveAttribute('aria-pressed', 'false');
    });
  });

  it('W5: menubar maintains WAI-ARIA roving tabIndex across File / View / Help', async () => {
    await renderApp();
    const menubar = screen.getByTestId('app-menubar');
    const fileBtn = within(menubar).getByRole('menuitem', { name: 'File' });
    const viewBtn = within(menubar).getByRole('menuitem', { name: 'View' });
    const helpBtn = within(menubar).getByRole('menuitem', { name: 'Help' });

    expect(fileBtn).toHaveAttribute('tabindex', '0');
    expect(viewBtn).toHaveAttribute('tabindex', '-1');
    expect(helpBtn).toHaveAttribute('tabindex', '-1');

    fireEvent.keyDown(fileBtn, { key: 'ArrowRight' });
    expect(fileBtn).toHaveAttribute('tabindex', '-1');
    expect(viewBtn).toHaveAttribute('tabindex', '0');
    expect(helpBtn).toHaveAttribute('tabindex', '-1');

    fireEvent.keyDown(viewBtn, { key: 'ArrowRight' });
    expect(helpBtn).toHaveAttribute('tabindex', '0');
    expect(viewBtn).toHaveAttribute('tabindex', '-1');

    fireEvent.keyDown(helpBtn, { key: 'ArrowLeft' });
    expect(viewBtn).toHaveAttribute('tabindex', '0');
    expect(helpBtn).toHaveAttribute('tabindex', '-1');
  });
});
