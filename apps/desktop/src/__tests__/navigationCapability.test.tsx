import { useEffect, useLayoutEffect, useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '../components/CommandPalette';
import { ShortcutCheatsheetModal } from '../components/ShortcutCheatsheetModal';
import { ViewerDocumentBar } from '../components/ViewerDocumentBar';
import {
  InDocHistoryEngine,
  useInDocHistory,
} from '../features/navigation/inDocHistory';
import { defaultManifest, initI18nWithManifest } from '../i18n';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/core';
import {
  commandsForNavigationCapability,
  navigationCapability,
  notifyNavigationCapabilityChanged,
  registerNavigationCapability,
} from '../viewers/navigationCapability';
import {
  propertiesCapability,
  registerPropertiesCapability,
} from '../viewers/propertiesCapability';

function makeDoc(docId: number, viewId: string, viewerKind = 'custom'): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `nav-file-${docId}`,
    uri: `file:///D:/docs/sample-${docId}.custom`,
    viewer_kind: viewerKind,
    capabilities: {
      read: true,
      search: false,
      outline: false,
      text_extract: false,
      edit: false,
      export: false,
    },
    metadata: {
      title: `sample-${docId}.custom`,
      mime_or_ext: 'custom',
      size_bytes: 512,
    },
    fast_fingerprint: 'c'.repeat(64),
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: { _viewId: viewId },
    open_ms: 1,
  };
}

function SyntheticNavViewer({ docId, viewId }: { docId: number; viewId: string }) {
  const [pos, setPos] = useState(0);
  const history = useInDocHistory<number>({ maxEntries: 5 });

  useEffect(() => {
    notifyNavigationCapabilityChanged();
  }, [history.canGoBack, history.canGoForward]);

  useLayoutEffect(() => {
    return registerNavigationCapability(viewId, {
      canGoBack: () => history.canGoBack,
      canGoForward: () => history.canGoForward,
      goBack: () => {
        const dest = history.popBack(pos);
        if (dest !== null) setPos(dest);
      },
      goForward: () => {
        const dest = history.popForward(pos);
        if (dest !== null) setPos(dest);
      },
    });
  }, [viewId, history, pos]);

  return (
    <div data-testid={`synthetic-viewer-${docId}`}>
      <span data-testid={`synthetic-pos-${docId}`}>{pos}</span>
      <button
        type="button"
        data-testid={`synthetic-jump-10-${docId}`}
        onClick={() => {
          history.pushLocation(pos);
          setPos(10);
        }}
      >
        jump 10
      </button>
    </div>
  );
}

describe('CAP-04 navigationCapability, InDocHistory, and CAP-07 propertiesCapability', () => {
  beforeEach(() => {
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      viewBindings: {},
      activeViewId: null,
      viewerStates: {},
    });
  });

  it('maintains deduplication, symmetric back/forward stacks, and max-entry bounds', () => {
    const eng = new InDocHistoryEngine<number>({ maxEntries: 3 });
    expect(eng.canGoBack).toBe(false);
    expect(eng.canGoForward).toBe(false);

    expect(eng.pushLocation(1)).toBe(true);
    expect(eng.pushLocation(1)).toBe(false); // deduplicates identical consecutive spot
    expect(eng.pushLocation(2)).toBe(true);
    expect(eng.pushLocation(3)).toBe(true);
    expect(eng.pushLocation(4)).toBe(true); // trims to last 3 entries: [2, 3, 4]
    expect(eng.back).toEqual([2, 3, 4]);

    expect(eng.step(-1, () => 9)).toBe(4);
    expect(eng.forward).toEqual([9]);
    expect(eng.step(1, () => 4)).toBe(9);
    expect(eng.forward).toEqual([]);

    // New jump after stepping back invalidates forward branch
    expect(eng.step(-1, () => 9)).toBe(4);
    expect(eng.canGoForward).toBe(true);
    expect(eng.pushLocation(4)).toBe(true);
    expect(eng.canGoForward).toBe(false);
  });

  it('isolates in-doc navigation stacks across split viewIds for third-party viewers', async () => {
    render(
      <>
        <SyntheticNavViewer docId={1} viewId="view-nav-left" />
        <SyntheticNavViewer docId={2} viewId="view-nav-right" />
      </>,
    );

    expect(commandsForNavigationCapability(navigationCapability('view-nav-left'))).toHaveLength(2);
    expect(navigationCapability('view-nav-left')?.canGoBack()).toBe(false);
    expect(navigationCapability('view-nav-right')?.canGoBack()).toBe(false);

    // Jump only inside left split view
    fireEvent.click(screen.getByTestId('synthetic-jump-10-1'));
    expect(screen.getByTestId('synthetic-pos-1')).toHaveTextContent('10');
    expect(navigationCapability('view-nav-left')?.canGoBack()).toBe(true);
    expect(navigationCapability('view-nav-right')?.canGoBack()).toBe(false);

    // Step back via capability on left view -> right view unaffected
    fireEvent.click(screen.getByTestId('synthetic-jump-10-1')); // no-op jump keeps clean state
    navigationCapability('view-nav-left')?.goBack();
    await waitFor(() => {
      expect(screen.getByTestId('synthetic-pos-1')).toHaveTextContent('0');
    });
    expect(screen.getByTestId('synthetic-pos-2')).toHaveTextContent('0');
    expect(navigationCapability('view-nav-left')?.canGoForward()).toBe(true);
    expect(navigationCapability('view-nav-right')?.canGoForward()).toBe(false);
  });

  it('surfaces Back/Forward and Properties in CommandPalette, ViewerDocumentBar, and Cheatsheet by viewId', async () => {
    const i18n = await initI18nWithManifest(defaultManifest, undefined, 'en');
    const store = useAppStore.getState();
    store.openTab(makeDoc(501, 'view-cap-501'));
    const viewId = useAppStore.getState().viewBindings[501]?.viewId ?? 'document:501';

    const onBack = vi.fn();
    const onForward = vi.fn();
    const onOpenProps = vi.fn();
    let backAvail = true;
    const unregNav = registerNavigationCapability(viewId, {
      canGoBack: () => backAvail,
      canGoForward: () => false,
      goBack: onBack,
      goForward: onForward,
    });
    const unregProps = registerPropertiesCapability(viewId, {
      openProperties: onOpenProps,
      propertiesLabelKey: 'menu.document_properties',
    });

    try {
      expect(propertiesCapability(viewId)?.openProperties).toBe(onOpenProps);

      render(
        <I18nextProvider i18n={i18n}>
          <>
            <ViewerDocumentBar docId={501} />
            <CommandPalette
              open
              onClose={vi.fn()}
              tabs={[]}
              activeDocId={501}
              recentFiles={[]}
              themeIds={['light', 'dark']}
              onPickFile={vi.fn()}
              onSelectTab={vi.fn()}
              onCloseActiveTab={vi.fn()}
              onOpenRecent={vi.fn()}
              onSetTheme={vi.fn()}
              onChangeLocale={vi.fn()}
              onOpenEntitlement={vi.fn()}
            />
            <ShortcutCheatsheetModal
              open
              onClose={vi.fn()}
              activeViewerKind="custom"
              viewId={viewId}
              snapshotShortcut="Alt+Shift+S"
            />
          </>
        </I18nextProvider>,
      );

      // 1. ViewerDocumentBar shows properties action registered via propertiesCapability
      fireEvent.click(await screen.findByTestId('docbar-properties-btn'));
      expect(onOpenProps).toHaveBeenCalledTimes(1);

      // 2. CommandPalette shows enabled Go Back and omits unavailable Go Forward
      const paletteList = await screen.findByRole('listbox');
      fireEvent.click(within(paletteList).getByText('Back'));
      expect(onBack).toHaveBeenCalledTimes(1);
      expect(within(paletteList).queryByText('Forward')).toBeNull();
      fireEvent.click(within(paletteList).getByText('Document Properties'));
      expect(onOpenProps).toHaveBeenCalledTimes(2);

      // 3. ShortcutCheatsheetModal renders navigation shortcut in document group from CAP-04
      const docGroup = await screen.findByTestId('shortcuts-group-document');
      expect(within(docGroup).getByText('Alt+← / Alt+→')).toBeInTheDocument();
      backAvail = false;
    } finally {
      unregNav();
      unregProps();
    }
  });
});
