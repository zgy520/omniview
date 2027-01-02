import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanvasResizeHandles } from '../components/canvas/CanvasResizeHandles';
import { CommandPalette } from '../components/CommandPalette';
import { ShortcutCheatsheetModal } from '../components/ShortcutCheatsheetModal';
import { ViewerDocumentBar } from '../components/ViewerDocumentBar';
import { ShellFileContextMenu } from '../components/shell/ShellFileContextMenu';
import { FindSession } from '../features/find/findSession';
import { useDocumentFind } from '../features/find/useDocumentFind';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import {
  findCapability,
  notifyFindCapabilityChanged,
  registerFindCapability,
  type FindCapability,
} from '../viewers/findCapability';

function makeTab(docId: number, uri: string, title: string): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `file-${uri}`,
    uri,
    viewer_kind: 'synthetic_custom',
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
      mime_or_ext: 'custom',
      size_bytes: 128,
    },
    fast_fingerprint: 'fp',
    canonical_key: null,
    identity_verified: true,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 1,
  };
}

function SyntheticFindViewer({
  docId,
  viewId,
  capability,
}: {
  docId: number;
  viewId: string;
  capability: FindCapability;
}) {
  useDocumentFind<string>({ docId, viewId, capability });
  return <div data-testid={`synthetic-viewer-${viewId}`} />;
}

describe('CAP-01 FindCapability & FindSession', () => {
  afterEach(() => {
    vi.useRealTimers();
    useAppStore.setState({ tabs: [], viewBindings: {}, activeDocId: null });
  });

  it('aborts superseded searches, suppresses late progress/final responses, and distinguishes statuses', async () => {
    const session = new FindSession<string>();
    const cancelled: string[] = [];
    let resolveFirst!: () => void;
    let firstCtx!: Parameters<Parameters<FindSession<string>['run']>[0]>[0];
    let secondCtx!: Parameters<Parameters<FindSession<string>['run']>[0]>[0];

    expect(session.getSnapshot().status).toBe('idle');

    session.run((ctx) => {
      firstCtx = ctx;
      ctx.onCancel(() => cancelled.push('first'));
      return new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });
    });
    await Promise.resolve();
    expect(session.getSnapshot().status).toBe('scanning');

    // Supersede the first search before it finishes.
    session.run((ctx) => {
      secondCtx = ctx;
      ctx.onCancel(() => cancelled.push('second'));
      ctx.appendHits(['hit-1'], { totalHits: 1 });
      ctx.setHits(['hit-1', 'hit-2'], { truncated: true, totalHits: 9 });
      ctx.finish({ truncated: true, totalHits: 9 });
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(cancelled).toEqual(['first']);
    expect(firstCtx.signal.aborted).toBe(true);
    expect(session.getSnapshot()).toMatchObject({
      status: 'truncated',
      hits: ['hit-1', 'hit-2'],
      totalHits: 9,
      truncated: true,
      progress: null,
    });

    // Late progress and final writes from superseded run AND post-finish writes must be ignored.
    firstCtx.appendHits(['stale-hit'], { totalHits: 99 });
    firstCtx.setProgress({ scanned: 1, total: 10 });
    firstCtx.finish({ error: true });
    secondCtx.appendHits(['double-appended']);
    resolveFirst();
    await Promise.resolve();

    expect(session.getSnapshot().hits).toEqual(['hit-1', 'hit-2']);
    expect(session.getSnapshot().status).toBe('truncated');
    expect(session.getSnapshot().progress).toBeNull();

    // Error state transition
    session.run((ctx) => {
      ctx.finish({ error: true });
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(session.getSnapshot().status).toBe('error');

    // Ready state transition + cancel without losing collected hits
    session.run((ctx) => {
      ctx.setHits(['a', 'b']);
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(session.getSnapshot().status).toBe('scanning');
    session.cancel();
    expect(session.getSnapshot().status).toBe('ready');
    expect(session.getSnapshot().hits).toEqual(['a', 'b']);

    // Reset clears everything back to idle
    session.reset();
    expect(session.getSnapshot()).toMatchObject({
      status: 'idle',
      hits: [],
      totalHits: 0,
      truncated: false,
      activeIndex: 0,
    });
    session.dispose();
  });

  it('isolates dual-open views for the same file so stepping one never moves the other', async () => {
    const left = new FindSession<string>();
    const right = new FindSession<string>();

    left.run((ctx) => {
      ctx.setHits(['alpha-1', 'alpha-2', 'alpha-3']);
      ctx.finish();
    });
    right.run((ctx) => {
      ctx.setHits(['beta-1', 'beta-2']);
      ctx.finish();
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(left.step(1)).toEqual({ index: 1, hit: 'alpha-2' });
    expect(left.getSnapshot().activeIndex).toBe(1);
    expect(right.getSnapshot().activeIndex).toBe(0);
    expect(right.step(-1)).toEqual({ index: 1, hit: 'beta-2' });
    expect(left.getSnapshot().activeIndex).toBe(1);

    left.dispose();
    right.dispose();
  });

  it('exposes Find across DocumentBar, CommandPalette, ContextMenu, and Cheatsheet solely via FindCapability', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    applyLocaleToDocument(defaultManifest, 'en');
    const docId = 701;
    const viewId = 'view-synthetic-701';
    const tab = makeTab(docId, 'file:///D:/qa/sample.custom', 'sample.custom');
    useAppStore.setState({
      tabs: [tab],
      activeDocId: docId,
      zenMode: false,
      viewBindings: { [docId]: { viewId, docId, bindingGeneration: 1 } },
    });

    const cap: FindCapability = {
      open: vi.fn(),
      toggle: vi.fn(),
      close: vi.fn(),
      step: vi.fn(),
      isOpen: () => false,
    };

    const view = render(
      <I18nextProvider i18n={i18n}>
        <SyntheticFindViewer docId={docId} viewId={viewId} capability={cap} />
        <ViewerDocumentBar docId={docId} />
      </I18nextProvider>,
    );

    expect(findCapability(viewId)).toBeDefined();

    // 1. ViewerDocumentBar Find button updates automatically on sibling registration
    fireEvent.click(await screen.findByTestId('docbar-find-btn'));
    expect(cap.toggle).toHaveBeenCalledTimes(1);

    // Mount user-triggered overlays after the viewer is live (matching real usage).
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <SyntheticFindViewer docId={docId} viewId={viewId} capability={cap} />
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
          activeViewerKind="synthetic_custom"
          viewId={viewId}
          propertiesCap={null}
          snapshotShortcut="Ctrl+Alt+S"
        />
      </I18nextProvider>,
    );

    // 2. ShellFileContextMenu Find item
    fireEvent.click(screen.getByTestId('ctx-find'));
    expect(cap.toggle).toHaveBeenCalledTimes(2);

    // 3. CommandPalette Find entry
    const paletteOptions = screen.getAllByRole('option');
    const findOption = paletteOptions.find((el) => el.textContent?.includes('Find'));
    expect(findOption).toBeDefined();
    fireEvent.click(findOption!);
    expect(cap.toggle).toHaveBeenCalledTimes(3);

    // 4. ShortcutCheatsheetModal displays F3 / Shift+F3
    expect(screen.getByText('F3 / Shift+F3')).toBeInTheDocument();

    // Unmounting removes the capability and hides DocumentBar Find button automatically.
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ViewerDocumentBar docId={docId} />
      </I18nextProvider>,
    );
    await waitFor(() => {
      expect(findCapability(viewId)).toBeUndefined();
      expect(screen.queryByTestId('docbar-find-btn')).toBeNull();
    });
  });

  it('updates docbar-find-btn aria-expanded when find state changes and expands lone west/east text resize grips', async () => {
    const i18n = await initI18nWithManifest(defaultManifest, undefined, 'en');
    let openState = false;
    const unregister = registerFindCapability('document:777', {
      open: () => {
        openState = true;
        notifyFindCapabilityChanged();
      },
      close: () => {
        openState = false;
        notifyFindCapabilityChanged();
      },
      toggle: () => {
        openState = !openState;
        notifyFindCapabilityChanged();
      },
      isOpen: () => openState,
    });
    try {
      render(
        <I18nextProvider i18n={i18n}>
          <ViewerDocumentBar docId={777} />
        </I18nextProvider>,
      );
      const btn = screen.getByTestId('docbar-find-btn');
      expect(btn).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(btn);
      expect(btn).toHaveAttribute('aria-expanded', 'true');
      act(() => {
        openState = false;
        notifyFindCapabilityChanged();
      });
      expect(btn).toHaveAttribute('aria-expanded', 'false');
    } finally {
      unregister();
    }

    const { rerender } = render(<CanvasResizeHandles handles={['w']} onStart={() => {}} />);
    expect(screen.getByTestId('canvas-resize-w').className).toContain('inset-y-0.5');
    rerender(
      <CanvasResizeHandles handles={['n', 'e', 's', 'w', 'ne', 'sw', 'nw']} onStart={() => {}} />,
    );
    expect(screen.getByTestId('canvas-resize-w').className).toContain('inset-y-3');
    expect(screen.getByTestId('canvas-resize-e').className).toContain('inset-y-3');
  });
});
