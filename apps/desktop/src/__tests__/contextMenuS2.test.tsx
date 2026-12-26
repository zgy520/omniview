import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ViewerFileContextActions } from '../components/FileContextMenuActions';
import { TextViewer } from '../components/TextViewer';
import { EpubSelectionMenu } from '../components/epub/EpubSelectionMenu';
import { ImageContextMenu } from '../components/image/ImageContextMenu';
import { PdfSelectionContextMenu } from '../components/pdf/PdfSelectionContextMenu';
import { JsonTreeView } from '../components/text/JsonTreeView';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';

const s2LogTab: DocOpenResponse = {
  doc_id: 201,
  file_id: 's2-log',
  uri: 'file:///D:/logs/service.log',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'service.log', mime_or_ext: 'log', size_bytes: 1024 },
  fast_fingerprint: 'fp-s2-log',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 2,
};

function makeSafeActions(overrides?: Partial<ViewerFileContextActions>): ViewerFileContextActions {
  return {
    onReload: vi.fn(),
    onRevealInFolder: vi.fn(),
    onOpenWithDefaultApp: vi.fn(),
    onCopyPath: vi.fn(),
    ...overrides,
  };
}

describe('UI-11 context menu scope and navigation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      viewerStates: {},
      zenMode: false,
    });
  });

  it('Log rows separate file actions, selection and filters from tab management', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 1,
      buckets: [],
      sampled: false,
      level_counts: { error: 0, warn: 0, info: 1, debug: 0, other: 0 },
      has_timestamps: false,
      has_stack_traces: false,
    });
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      file_size: 1024,
      total_lines: 1,
      is_markdown: false,
      is_csv: false,
      indexing_complete: true,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, text: 'ERROR database timeout', truncated: false, total_line_bytes: 22 },
      ],
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const onReloadTab = vi.fn();
    const onRevealUri = vi.fn();
    const onOpenWithDefaultApp = vi.fn();
    const onCloseTab = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer
          tab={s2LogTab}
          onReloadTab={onReloadTab}
          onRevealUri={onRevealUri}
          onOpenWithDefaultApp={onOpenWithDefaultApp}
          onCloseTab={onCloseTab}
        />
      </I18nextProvider>,
    );

    const line = await screen.findByTestId('log-line-0');

    // File commands are reached through the group, never mixed with tab commands.
    vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => '' } as Selection);
    fireEvent.contextMenu(line, { clientX: 120, clientY: 120 });

    const menuEmpty = await screen.findByTestId('log-context-menu');
    expect(within(menuEmpty).getByTestId('ctx-inspect-line')).toBeInTheDocument();
    fireEvent.click(within(menuEmpty).getByTestId('ctx-file-actions'));
    expect(within(menuEmpty).getByTestId('text-ctx-reload')).toBeInTheDocument();
    expect(within(menuEmpty).getByTestId('text-ctx-reveal-folder')).toBeInTheDocument();
    expect(within(menuEmpty).getByTestId('text-ctx-open-default-app')).toBeInTheDocument();
    expect(within(menuEmpty).getByTestId('text-ctx-copy-path')).toBeInTheDocument();
    expect(within(menuEmpty).queryByTestId('text-ctx-close-tab')).not.toBeInTheDocument();

    fireEvent.click(within(menuEmpty).getByTestId('text-ctx-reload'));
    expect(onReloadTab).toHaveBeenCalledWith(s2LogTab.doc_id);

    fireEvent.contextMenu(line, { clientX: 120, clientY: 120 });
    fireEvent.click(screen.getByTestId('ctx-file-actions'));
    fireEvent.click(screen.getByTestId('text-ctx-copy-path'));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('D:\\logs\\service.log');
    });

    fireEvent.contextMenu(line, { clientX: 120, clientY: 120 });
    fireEvent.click(screen.getByTestId('ctx-file-actions'));
    fireEvent.click(screen.getByTestId('text-ctx-reveal-folder'));
    expect(onRevealUri).toHaveBeenCalledWith(s2LogTab.uri);
    expect(onCloseTab).not.toHaveBeenCalled();

    vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => 'ERROR' } as Selection);
    fireEvent.contextMenu(line, { clientX: 140, clientY: 140 });

    const menuSelected = await screen.findByTestId('log-context-menu');
    expect(within(menuSelected).getByTestId('ctx-highlight-selection')).toBeInTheDocument();
    expect(within(menuSelected).queryByTestId('ctx-file-actions')).not.toBeInTheDocument();
    const filter = within(menuSelected).getByTestId('ctx-filter');
    fireEvent.keyDown(filter, { key: 'ArrowRight' });
    const filterSubmenu = screen.getByTestId('ctx-filter-submenu');
    expect(within(menuSelected).queryByTestId('ctx-back')).not.toBeInTheDocument();
    expect(within(menuSelected).getByTestId('ctx-copy-selection')).toBeVisible();
    expect(within(filterSubmenu).getByTestId('ctx-filter-include')).toHaveFocus();
    fireEvent.keyDown(screen.getByTestId('ctx-filter-include'), { key: 'ArrowLeft' });
    expect(screen.queryByTestId('ctx-filter-submenu')).not.toBeInTheDocument();
    expect(screen.getByTestId('ctx-filter')).toHaveFocus();
    fireEvent.click(screen.getByTestId('ctx-copy-selection'));
    expect(writeText).toHaveBeenCalledWith('ERROR');
  });

  it('JsonTreeView node menu separates node paths from file actions and omits Close Tab', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const actions = makeSafeActions();

    render(
      <I18nextProvider i18n={i18n}>
        <JsonTreeView
          docId={202}
          fileSize={128}
          rawJson='{"service":"omniview","port":8080}'
          loading={false}
          tooLarge={false}
          fontSize={14}
          onSwitchToSource={vi.fn()}
          fileActions={actions}
        />
      </I18nextProvider>,
    );

    const keyNode = await screen.findByText(/"service"/);
    fireEvent.contextMenu(keyNode, { clientX: 160, clientY: 160 });

    const menu = await screen.findByTestId('json-node-context-menu');
    expect(within(menu).getByTestId('json-ctx-copy-value')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ctx-node-path'));
    const pathSubmenu = within(menu).getByTestId('ctx-node-path-submenu');
    expect(within(pathSubmenu).getByTestId('json-ctx-copy-path')).toBeInTheDocument();
    expect(within(menu).queryByTestId('ctx-back')).not.toBeInTheDocument();
    fireEvent.click(within(menu).getByTestId('ctx-file-actions'));
    expect(within(menu).queryByTestId('json-ctx-copy-path')).not.toBeInTheDocument();
    const fileSubmenu = within(menu).getByTestId('ctx-file-actions-submenu');
    expect(within(fileSubmenu).getByTestId('json-ctx-reload')).toBeInTheDocument();
    expect(within(fileSubmenu).getByTestId('json-ctx-reveal-folder')).toBeInTheDocument();
    expect(within(fileSubmenu).getByTestId('json-ctx-open-default-app')).toBeInTheDocument();
    expect(within(fileSubmenu).getByTestId('json-ctx-copy-file-path')).toBeInTheDocument();
    expect(within(menu).queryByText('Close Tab')).not.toBeInTheDocument();

    fireEvent.click(within(menu).getByTestId('json-ctx-open-default-app'));
    expect(actions.onOpenWithDefaultApp).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('json-node-context-menu')).not.toBeInTheDocument();
  });

  it('PdfSelectionContextMenu keeps top selection actions, omits unrelated file actions, and clamps near viewport edge', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const copy = vi.fn();
    const onClose = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <PdfSelectionContextMenu
          menu={{ x: 1180, y: 740, text: 'hello pdf', pageIndex: 0 }}
          onCopyRaw={copy}
          onCopySmart={vi.fn()}
          onSearchSelection={vi.fn()}
          onAddBookmark={vi.fn()}
          onClose={onClose}
        />
      </I18nextProvider>,
    );

    const menu = screen.getByTestId('pdf-selection-context-menu');
    expect(within(menu).getByTestId('pdf-ctx-copy-raw')).toBeInTheDocument();
    expect(within(menu).getByTestId('pdf-ctx-bookmark')).toBeInTheDocument();
    expect(within(menu).queryByTestId('ctx-file-actions')).not.toBeInTheDocument();
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(4);
    expect(within(menu).queryByText('Close Tab')).not.toBeInTheDocument();

    // Clamp to the viewport even when jsdom has no measured popover size.
    expect(parseInt(menu.style.insetInlineStart, 10)).toBeLessThan(1180);
    expect(parseInt(menu.style.top, 10)).toBeLessThan(720);

    fireEvent.click(within(menu).getByTestId('pdf-ctx-copy-raw'));
    expect(copy).toHaveBeenCalledWith('hello pdf');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('EpubSelectionMenu keeps top selection actions, omits unrelated file actions, and clamps near viewport edge', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const copy = vi.fn();
    const onClose = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubSelectionMenu
          menu={{ x: 1180, y: 740, text: 'hello epub', blockIndex: 1, charOffset: 0 }}
          onCopy={copy}
          onCopyCitation={vi.fn()}
          onSearchSelection={vi.fn()}
          onAddBookmark={vi.fn()}
          onClose={onClose}
        />
      </I18nextProvider>,
    );

    const menu = screen.getByTestId('epub-selection-menu');
    expect(within(menu).getByTestId('epub-ctx-copy')).toBeInTheDocument();
    expect(within(menu).getByTestId('epub-ctx-bookmark')).toBeInTheDocument();
    expect(within(menu).queryByTestId('ctx-file-actions')).not.toBeInTheDocument();
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(4);
    expect(within(menu).queryByText('Close Tab')).not.toBeInTheDocument();

    expect(parseInt(menu.style.insetInlineStart, 10)).toBeLessThan(1180);
    expect(parseInt(menu.style.top, 10)).toBeLessThan(720);

    fireEvent.click(within(menu).getByTestId('epub-ctx-copy'));
    expect(copy).toHaveBeenCalledWith('hello epub');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ImageContextMenu clamps near bottom-right viewport edge with a file submenu', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const actions = makeSafeActions();

    render(
      <I18nextProvider i18n={i18n}>
        <ImageContextMenu
          x={1200}
          y={760}
          onClose={vi.fn()}
          onCopyImage={vi.fn()}
          onPrint={vi.fn()}
          onFitWindow={vi.fn()}
          onActualSize={vi.fn()}
          onRotateCcw={vi.fn()}
          onRotateCw={vi.fn()}
          onReload={actions.onReload}
          onRevealInFolder={actions.onRevealInFolder}
          onOpenWithDefaultApp={actions.onOpenWithDefaultApp}
          onCopyPath={actions.onCopyPath!}
        />
      </I18nextProvider>,
    );

    const menu = screen.getByTestId('image-context-menu');
    fireEvent.click(screen.getByTestId('ctx-file-actions'));
    expect(within(menu).getByTestId('image-ctx-reload')).toBeInTheDocument();
    expect(within(menu).getByTestId('image-ctx-reveal-folder')).toBeInTheDocument();
    expect(within(menu).getByTestId('image-ctx-open-default-app')).toBeInTheDocument();
    expect(within(menu).getByTestId('image-ctx-copy-path')).toBeInTheDocument();
    expect(within(menu).queryByTestId('image-ctx-close-tab')).not.toBeInTheDocument();
    expect(parseInt(menu.style.insetInlineStart, 10)).toBeLessThan(1200);
    expect(parseInt(menu.style.top, 10)).toBeLessThan(720);
  });

  it('opens flyout on hover, keeps open on click, closes on sibling hover, and supports Escape stack & RTL arrows', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const actions = makeSafeActions();
    const onClose = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <ImageContextMenu
          x={120}
          y={120}
          onClose={onClose}
          onCopyImage={vi.fn()}
          onPrint={vi.fn()}
          onFitWindow={vi.fn()}
          onActualSize={vi.fn()}
          onRotateCcw={vi.fn()}
          onRotateCw={vi.fn()}
          onReload={actions.onReload}
          onRevealInFolder={actions.onRevealInFolder}
          onOpenWithDefaultApp={actions.onOpenWithDefaultApp}
          onCopyPath={actions.onCopyPath!}
        />
      </I18nextProvider>,
    );

    const trigger = screen.getByTestId('ctx-file-actions');
    const group = trigger.parentElement!;

    // Hover opens the flyout while keeping parent items visible.
    fireEvent.pointerEnter(group, { pointerType: 'mouse' });
    const submenu = await screen.findByTestId('ctx-file-actions-submenu');
    expect(screen.getByTestId('image-ctx-copy-image')).toBeVisible();
    expect(within(submenu).getByTestId('image-ctx-reload')).toBeInTheDocument();
    expect(screen.queryByTestId('ctx-back')).not.toBeInTheDocument();

    // Clicking an already-hovered trigger keeps the flyout open and focuses its first item.
    fireEvent.click(trigger);
    expect(screen.getByTestId('ctx-file-actions-submenu')).toBeInTheDocument();
    expect(screen.getByTestId('image-ctx-reload')).toHaveFocus();

    // Hovering a sibling non-group item immediately closes the flyout.
    fireEvent.pointerOver(screen.getByTestId('image-ctx-copy-image'), { pointerType: 'mouse' });
    expect(screen.queryByTestId('ctx-file-actions-submenu')).not.toBeInTheDocument();

    // Parent Up/Down never enters a closed submenu; reopen and test Escape layering.
    fireEvent.click(trigger);
    expect(screen.getByTestId('ctx-file-actions-submenu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('ctx-file-actions-submenu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    // RTL arrows: ArrowLeft opens the flyout, ArrowRight closes it and returns focus to trigger.
    const prevDir = document.documentElement.dir;
    document.documentElement.dir = 'rtl';
    try {
      fireEvent.keyDown(trigger, { key: 'ArrowLeft' });
      expect(screen.getByTestId('ctx-file-actions-submenu')).toBeInTheDocument();
      expect(screen.getByTestId('image-ctx-reload')).toHaveFocus();
      fireEvent.keyDown(screen.getByTestId('image-ctx-reload'), { key: 'ArrowRight' });
      expect(screen.queryByTestId('ctx-file-actions-submenu')).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    } finally {
      document.documentElement.dir = prevDir;
    }
  });
});
