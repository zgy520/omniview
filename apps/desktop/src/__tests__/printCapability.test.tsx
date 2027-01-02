import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '../components/CommandPalette';
import { ShortcutCheatsheetModal } from '../components/ShortcutCheatsheetModal';
import { ViewerDocumentBar } from '../components/ViewerDocumentBar';
import { ShellFileContextMenu } from '../components/shell/ShellFileContextMenu';
import { ShellTopMenubar } from '../components/shell/ShellTopMenubar';
import { defaultManifest, initI18nWithManifest } from '../i18n';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import {
  commandsForPrintCapability,
  notifyPrintCapabilityChanged,
  printCapability,
  registerPrintCapability,
} from '../viewers/printCapability';

function makeTab(docId: number, uri: string, title: string): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `file-${uri}`,
    uri,
    viewer_kind: 'pdf',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: false,
      edit: false,
      export: false,
    },
    metadata: {
      title,
      mime_or_ext: 'pdf',
      size_bytes: 1024,
    },
    fast_fingerprint: `fp-${docId}`,
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 1,
  };
}

describe('CAP-02 printCapability', () => {
  afterEach(() => {
    useAppStore.setState({ viewBindings: {} });
  });

  it('isolates dual-open split views by viewId and exposes commands from the same capability', () => {
    let printingA = false;
    const printA = vi.fn();
    const printB = vi.fn();

    const unregA = registerPrintCapability('pane-a', {
      print: printA,
      isPrinting: () => printingA,
    });
    const unregB = registerPrintCapability('pane-b', {
      print: printB,
      isPrinting: () => false,
    });

    try {
      printingA = true;
      expect(printCapability('pane-a')?.isPrinting?.()).toBe(true);
      expect(printCapability('pane-b')?.isPrinting?.()).toBe(false);
      expect(commandsForPrintCapability(printCapability('pane-a'))).toHaveLength(1);
      expect(commandsForPrintCapability(undefined)).toEqual([]);

      printCapability('pane-b')?.print();
      expect(printB).toHaveBeenCalledTimes(1);
      expect(printA).not.toHaveBeenCalled();
    } finally {
      unregA();
      unregB();
    }

    expect(printCapability('pane-a')).toBeUndefined();
    expect(printCapability('pane-b')).toBeUndefined();
  });

  it('routes ViewerDocumentBar, ShellTopMenubar, CommandPalette, ShellFileContextMenu, and ShortcutCheatsheetModal through CAP-02', async () => {
    const i18n = await initI18nWithManifest(defaultManifest, undefined, 'en');
    const docId = 551;
    const viewId = 'view-print-551';
    const tab = makeTab(docId, 'file:///D:/docs/report.pdf', 'report.pdf');
    useAppStore.setState({
      viewBindings: {
        [docId]: { viewId, docId, bindingGeneration: 1 },
      },
    });

    let isPrinting = false;
    const printFn = vi.fn();
    const unregister = registerPrintCapability(viewId, {
      print: printFn,
      isPrinting: () => isPrinting,
    });

    const baseMenubarProps = {
      fileMenuOpen: true,
      viewMenuOpen: false,
      helpMenuOpen: false,
      openTopMenuName: 'file' as const,
      setTopMenu: () => {},
      stepOpenTopMenu: () => {},
      handleMenubarKeyDown: () => {},
      menubarButtonsRef: { current: [] },
      fileMenuWrapRef: createRef<HTMLDivElement>(),
      viewMenuWrapRef: createRef<HTMLDivElement>(),
      helpMenuWrapRef: createRef<HTMLDivElement>(),
      fileMenuRef: createRef<HTMLDivElement>(),
      viewMenuRef: createRef<HTMLDivElement>(),
      helpMenuRef: createRef<HTMLDivElement>(),
      recordRecentFiles: false,
      recentFiles: [],
      activeTab: tab,
      onViewportFit: () => {},
      zenMode: false,
      alwaysOnTop: false,
      themePreference: 'light' as const,
      onPickFiles: () => {},
      onOpenUri: () => {},
      onClearRecentFiles: () => {},
      onReloadTab: () => {},
      onOpenSettings: () => {},
      onQuit: () => {},
      onToggleZenMode: () => {},
      onToggleAlwaysOnTop: () => {},
      onThemeChange: () => {},
      onOpenShortcuts: () => {},
      onOpenPalette: () => {},
      onOpenAbout: () => {},
    };

    try {
      const view = render(
        <I18nextProvider i18n={i18n}>
          <ShellTopMenubar {...baseMenubarProps} />
          <ViewerDocumentBar docId={docId} />
          <CommandPalette
            open
            onClose={() => {}}
            tabs={[tab]}
            activeDocId={docId}
            recentFiles={[]}
            themeIds={['system', 'light', 'dark']}
            onPickFile={() => {}}
            onSelectTab={() => {}}
            onOpenRecent={() => {}}
            onSetTheme={() => {}}
            onChangeLocale={() => {}}
            onOpenEntitlement={() => {}}
          />
          <ShellFileContextMenu
            menu={{
              x: 10,
              y: 10,
              uri: tab.uri,
              docId,
              origin: 'body',
              viewerItems: [],
            }}
            menuRef={createRef()}
            tabs={[tab]}
            pinnedDocIds={[]}
            onCloseMenu={() => {}}
            onReloadTab={() => {}}
            onRevealInFolder={() => {}}
            onOpenWithDefaultApp={() => {}}
            onCopyFilePath={() => {}}
            onTogglePinTab={() => {}}
            onCloseTab={() => {}}
            onCloseTabsToRight={() => {}}
            onCloseOtherTabs={() => {}}
            onCloseAllTabs={() => {}}
          />
          <ShortcutCheatsheetModal
            open
            onClose={() => {}}
            activeViewerKind="pdf"
            viewId={viewId}
            propertiesCap={null}
            snapshotShortcut="Ctrl+Alt+S"
          />
        </I18nextProvider>,
      );

      // 1. DocumentBar print button
      const docbarPrint = screen.getByTestId('docbar-print-btn');
      expect(docbarPrint).not.toBeDisabled();
      fireEvent.click(docbarPrint);
      expect(printFn).toHaveBeenCalledTimes(1);

      // 2. ShellTopMenubar File -> Print button
      const menuPrint = screen.getByTestId('file-menu-print-btn');
      expect(menuPrint).not.toBeDisabled();
      fireEvent.click(menuPrint);
      expect(printFn).toHaveBeenCalledTimes(2);

      // 3. ShellFileContextMenu Print item
      fireEvent.click(screen.getByTestId('ctx-print'));
      expect(printFn).toHaveBeenCalledTimes(3);

      // 4. CommandPalette Print item
      const printOption = screen
        .getAllByRole('option')
        .find((el) => el.textContent?.includes('Print'));
      expect(printOption).toBeDefined();
      fireEvent.click(printOption!);
      expect(printFn).toHaveBeenCalledTimes(4);

      // 5. ShortcutCheatsheetModal lists Ctrl+P
      expect(screen.getByTestId('shortcuts-group-document')).toHaveTextContent('Ctrl+P');

      // Flipping isPrinting disables DocumentBar button & omits Print on freshly opened context menu
      act(() => {
        isPrinting = true;
        notifyPrintCapabilityChanged();
      });
      await waitFor(() => {
        expect(screen.getByTestId('docbar-print-btn')).toBeDisabled();
      });
      view.rerender(
        <I18nextProvider i18n={i18n}>
          <ShellFileContextMenu
            menu={{
              x: 20,
              y: 20,
              uri: tab.uri,
              docId,
              origin: 'body',
              viewerItems: [],
            }}
            menuRef={createRef()}
            tabs={[tab]}
            pinnedDocIds={[]}
            onCloseMenu={() => {}}
            onReloadTab={() => {}}
            onRevealInFolder={() => {}}
            onOpenWithDefaultApp={() => {}}
            onCopyFilePath={() => {}}
            onTogglePinTab={() => {}}
            onCloseTab={() => {}}
            onCloseTabsToRight={() => {}}
            onCloseOtherTabs={() => {}}
            onCloseAllTabs={() => {}}
          />
        </I18nextProvider>,
      );
      expect(screen.queryByTestId('ctx-print')).toBeNull();

      view.unmount();
    } finally {
      unregister();
    }
  });
});
