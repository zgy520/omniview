import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '../components/CommandPalette';
import { ViewerDocumentBar } from '../components/ViewerDocumentBar';
import { ShellFileContextMenu } from '../components/shell/ShellFileContextMenu';
import { defaultManifest, initI18nWithManifest } from '../i18n';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import {
  invokeZoomFitAction,
  notifyZoomFitCapabilityChanged,
  registerZoomFitCapability,
  subscribeZoomFeedback,
  subscribeZoomFitCapability,
  zoomFitCapability,
} from '../viewers/zoomFitCapability';

function makeDoc(docId: number, title: string, ext = 'pdf'): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `file-${docId}`,
    uri: `file:///D:/docs/${title}`,
    viewer_kind: ext === 'png' ? 'image' : 'pdf',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: true,
      edit: false,
      export: false,
    },
    metadata: { title, mime_or_ext: ext, size_bytes: 512 },
    fast_fingerprint: `fp-${docId}`,
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 1,
  };
}

describe('CAP-03 zoomFitCapability (viewId-routed zoom & fit)', () => {
  it('isolates dual-open views by viewId, emits feedback, and notifies subscribers', () => {
    const events: number[] = [];
    const labels: string[] = [];
    const unsub = subscribeZoomFitCapability(() => events.push(events.length));
    const unsubFeedback = subscribeZoomFeedback((label) => labels.push(label));

    const leftZoom = { scale: 100, mode: 'fit_page' as const };
    const rightZoom = { scale: 100, mode: 'fit_page' as const };
    const leftFitWidth = vi.fn(() => {
      leftZoom.scale = 135;
    });
    const rightFitWidth = vi.fn(() => {
      rightZoom.scale = 150;
    });

    const unregLeft = registerZoomFitCapability('view-left', {
      fitWidth: leftFitWidth,
      zoomIn: () => {
        leftZoom.scale += 25;
      },
      getZoomLabel: () => `${leftZoom.scale}%`,
    });
    const unregRight = registerZoomFitCapability('view-right', {
      fitWidth: rightFitWidth,
      zoomIn: () => {
        rightZoom.scale += 10;
      },
      getZoomLabel: () => `${rightZoom.scale}%`,
    });

    expect(zoomFitCapability('view-left')?.getZoomLabel?.()).toBe('100%');
    expect(zoomFitCapability('view-right')?.getZoomLabel?.()).toBe('100%');

    expect(invokeZoomFitAction('view-left', 'fit_width')).toBe(true);
    expect(leftFitWidth).toHaveBeenCalledTimes(1);
    expect(rightFitWidth).not.toHaveBeenCalled();
    expect(zoomFitCapability('view-left')?.getZoomLabel?.()).toBe('135%');
    expect(zoomFitCapability('view-right')?.getZoomLabel?.()).toBe('100%');
    expect(labels).toEqual(['135%']);

    notifyZoomFitCapabilityChanged();
    expect(events.length).toBeGreaterThanOrEqual(3);

    unregLeft();
    expect(zoomFitCapability('view-left')).toBeNull();
    expect(zoomFitCapability('view-right')).not.toBeNull();
    expect(invokeZoomFitAction('view-left', 'fit_width')).toBe(false);

    unregRight();
    unsub();
    unsubFeedback();
  });

  it('routes ViewerDocumentBar, CommandPalette, and ShellFileContextMenu independently per viewId', async () => {
    const i18n = await initI18nWithManifest(defaultManifest, undefined, 'en');
    const docA = makeDoc(701, 'shared.pdf');
    const docB = makeDoc(702, 'shared.pdf');
    useAppStore.setState({
      tabs: [docA, docB],
      activeDocId: docA.doc_id,
      secondaryDocId: docB.doc_id,
      focusedPane: 'primary',
      viewBindings: {
        [docA.doc_id]: { viewId: 'view-split-a', docId: docA.doc_id, bindingGeneration: 1 },
        [docB.doc_id]: { viewId: 'view-split-b', docId: docB.doc_id, bindingGeneration: 1 },
      },
      zenMode: false,
    });

    let zoomA = 100;
    let zoomB = 100;
    const fitA = vi.fn();
    const fitB = vi.fn();
    const unregA = registerZoomFitCapability('view-split-a', {
      fitLabelKeys: { fit_width: 'pdf_viewer.fit_width' },
      fitWidth: fitA,
      zoomIn: () => {
        zoomA += 25;
      },
      zoomOut: () => {
        zoomA -= 25;
      },
      resetZoom: () => {
        zoomA = 100;
      },
      getZoomLabel: () => `${zoomA}%`,
    });
    const unregB = registerZoomFitCapability('view-split-b', {
      fitLabelKeys: { fit_width: 'pdf_viewer.fit_width' },
      fitWidth: fitB,
      zoomIn: () => {
        zoomB += 10;
      },
      zoomOut: () => {
        zoomB -= 10;
      },
      resetZoom: () => {
        zoomB = 100;
      },
      getZoomLabel: () => `${zoomB}%`,
    });

    try {
      const barView = render(
        <I18nextProvider i18n={i18n}>
          <div>
            <ViewerDocumentBar docId={docA.doc_id} />
            <ViewerDocumentBar docId={docB.doc_id} />
          </div>
        </I18nextProvider>,
      );
      const zoomInBtns = screen.getAllByTestId('docbar-zoom-in');
      fireEvent.click(zoomInBtns[0]);
      expect(zoomA).toBe(125);
      expect(zoomB).toBe(100);
      barView.unmount();

      const paletteZoomSpy = vi.fn((action) => invokeZoomFitAction('view-split-b', action));
      const paletteView = render(
        <I18nextProvider i18n={i18n}>
          <CommandPalette
            open
            onClose={vi.fn()}
            tabs={[docA, docB]}
            activeDocId={docB.doc_id}
            recentFiles={[]}
            themeIds={['light', 'dark']}
            fitCapabilities={{ fitWidth: true, fitPage: false, actualSize: false }}
            onViewportFit={paletteZoomSpy}
            onPickFile={vi.fn()}
            onSelectTab={vi.fn()}
            onOpenRecent={vi.fn()}
            onSetTheme={vi.fn()}
            onChangeLocale={vi.fn()}
            onOpenEntitlement={vi.fn()}
          />
        </I18nextProvider>,
      );
      fireEvent.click(await screen.findByText('Fit Width'));
      expect(fitB).toHaveBeenCalledTimes(1);
      expect(fitA).not.toHaveBeenCalled();
      paletteView.unmount();

      const menuView = render(
        <I18nextProvider i18n={i18n}>
          <ShellFileContextMenu
            menu={{
              x: 10,
              y: 10,
              uri: docB.uri,
              docId: docB.doc_id,
              origin: 'body',
              viewerItems: [],
            }}
            menuRef={{ current: null }}
            tabs={[docA, docB]}
            pinnedDocIds={[]}
            onCloseMenu={vi.fn()}
            onReloadTab={vi.fn()}
            onRevealInFolder={vi.fn()}
            onOpenWithDefaultApp={vi.fn()}
            onCopyFilePath={vi.fn()}
            onTogglePinTab={vi.fn()}
            onCloseTab={vi.fn()}
            onCloseTabsToRight={vi.fn()}
            onCloseOtherTabs={vi.fn()}
            onCloseAllTabs={vi.fn()}
          />
        </I18nextProvider>,
      );
      fireEvent.click(await screen.findByText('Zoom'));
      fireEvent.click(await screen.findByTestId('ctx-zoom-1'));
      expect(zoomB).toBe(90);
      expect(zoomA).toBe(125);
      menuView.unmount();
    } finally {
      unregA();
      unregB();
    }
  });
});
