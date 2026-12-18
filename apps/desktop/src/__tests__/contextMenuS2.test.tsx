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
    onCloseTab: vi.fn(),
    ...overrides,
  };
}

describe('S2 unified context menu file actions (Scheme A)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      viewerStates: {},
      zenMode: false,
    });
  });

  it('TextViewer renders 5 file actions on empty-selection line right-click and omits Close Tab when text is selected', async () => {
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

    // Case 1: Empty selection -> all 5 file actions present
    vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => '' } as Selection);
    fireEvent.contextMenu(line, { clientX: 120, clientY: 120 });

    const menuEmpty = await screen.findByTestId('log-context-menu');
    expect(within(menuEmpty).getByTestId('ctx-inspect-line')).toBeInTheDocument();
    expect(within(menuEmpty).getByTestId('text-ctx-reload')).toBeInTheDocument();
    expect(within(menuEmpty).getByTestId('text-ctx-reveal-folder')).toBeInTheDocument();
    expect(within(menuEmpty).getByTestId('text-ctx-open-default-app')).toBeInTheDocument();
    expect(within(menuEmpty).getByTestId('text-ctx-copy-path')).toBeInTheDocument();
    expect(within(menuEmpty).getByTestId('text-ctx-close-tab')).toBeInTheDocument();

    fireEvent.click(within(menuEmpty).getByTestId('text-ctx-reload'));
    expect(onReloadTab).toHaveBeenCalledWith(s2LogTab.doc_id);

    fireEvent.contextMenu(line, { clientX: 120, clientY: 120 });
    fireEvent.click(within(await screen.findByTestId('log-context-menu')).getByTestId('text-ctx-copy-path'));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('D:\\logs\\service.log');
    });

    fireEvent.contextMenu(line, { clientX: 120, clientY: 120 });
    fireEvent.click(within(await screen.findByTestId('log-context-menu')).getByTestId('text-ctx-close-tab'));
    expect(onCloseTab).toHaveBeenCalledWith(s2LogTab.doc_id);

    // Case 2: Non-empty selection -> selection items stay on top + 4 safe file actions, NO Close Tab
    vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => 'ERROR' } as Selection);
    fireEvent.contextMenu(line, { clientX: 140, clientY: 140 });

    const menuSelected = await screen.findByTestId('log-context-menu');
    expect(within(menuSelected).getByTestId('ctx-highlight-selection')).toBeInTheDocument();
    expect(within(menuSelected).getByTestId('ctx-filter-include')).toBeInTheDocument();
    expect(within(menuSelected).getByTestId('text-ctx-reload')).toBeInTheDocument();
    expect(within(menuSelected).getByTestId('text-ctx-reveal-folder')).toBeInTheDocument();
    expect(within(menuSelected).getByTestId('text-ctx-open-default-app')).toBeInTheDocument();
    expect(within(menuSelected).getByTestId('text-ctx-copy-path')).toBeInTheDocument();
    expect(within(menuSelected).queryByTestId('text-ctx-close-tab')).not.toBeInTheDocument();

    fireEvent.click(within(menuSelected).getByTestId('text-ctx-reveal-folder'));
    expect(onRevealUri).toHaveBeenCalledWith(s2LogTab.uri);
  });

  it('JsonTreeView node menu renders top copy actions + 4 safe file actions and omits Close Tab', async () => {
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
    expect(within(menu).getByTestId('json-ctx-copy-path')).toBeInTheDocument();
    expect(within(menu).getByTestId('json-ctx-reload')).toBeInTheDocument();
    expect(within(menu).getByTestId('json-ctx-reveal-folder')).toBeInTheDocument();
    expect(within(menu).getByTestId('json-ctx-open-default-app')).toBeInTheDocument();
    expect(within(menu).getByTestId('json-ctx-copy-file-path')).toBeInTheDocument();
    expect(within(menu).queryByText('Close Tab')).not.toBeInTheDocument();

    fireEvent.click(within(menu).getByTestId('json-ctx-open-default-app'));
    expect(actions.onOpenWithDefaultApp).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('json-node-context-menu')).not.toBeInTheDocument();
  });

  it('PdfSelectionContextMenu keeps top selection actions, adds 4 safe file actions without Close Tab, and clamps near viewport edge', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const actions = makeSafeActions();
    const onClose = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <PdfSelectionContextMenu
          menu={{ x: 1180, y: 740, text: 'hello pdf', pageIndex: 0 }}
          onCopyRaw={vi.fn()}
          onCopySmart={vi.fn()}
          onSearchSelection={vi.fn()}
          onAddBookmark={vi.fn()}
          fileActions={actions}
          onClose={onClose}
        />
      </I18nextProvider>,
    );

    const menu = screen.getByTestId('pdf-selection-context-menu');
    expect(within(menu).getByTestId('pdf-ctx-copy-raw')).toBeInTheDocument();
    expect(within(menu).getByTestId('pdf-ctx-bookmark')).toBeInTheDocument();
    expect(within(menu).getByTestId('pdf-ctx-reload')).toBeInTheDocument();
    expect(within(menu).getByTestId('pdf-ctx-reveal-folder')).toBeInTheDocument();
    expect(within(menu).getByTestId('pdf-ctx-open-default-app')).toBeInTheDocument();
    expect(within(menu).getByTestId('pdf-ctx-copy-path')).toBeInTheDocument();
    expect(within(menu).queryByText('Close Tab')).not.toBeInTheDocument();

    // Clamped inside default 1280x720 jsdom viewport (1180+224 > 1280, 740+320 > 720)
    expect(parseInt(menu.style.left, 10)).toBeLessThan(1180);
    expect(parseInt(menu.style.top, 10)).toBeLessThan(720);

    fireEvent.click(within(menu).getByTestId('pdf-ctx-copy-path'));
    expect(actions.onCopyPath).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('EpubSelectionMenu keeps top selection actions, adds 4 safe file actions without Close Tab, and clamps near viewport edge', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const actions = makeSafeActions();
    const onClose = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <EpubSelectionMenu
          menu={{ x: 1180, y: 740, text: 'hello epub', blockIndex: 1, charOffset: 0 }}
          onCopy={vi.fn()}
          onCopyCitation={vi.fn()}
          onSearchSelection={vi.fn()}
          onAddBookmark={vi.fn()}
          fileActions={actions}
          onClose={onClose}
        />
      </I18nextProvider>,
    );

    const menu = screen.getByTestId('epub-selection-menu');
    expect(within(menu).getByTestId('epub-ctx-copy')).toBeInTheDocument();
    expect(within(menu).getByTestId('epub-ctx-bookmark')).toBeInTheDocument();
    expect(within(menu).getByTestId('epub-ctx-reload')).toBeInTheDocument();
    expect(within(menu).getByTestId('epub-ctx-reveal-folder')).toBeInTheDocument();
    expect(within(menu).getByTestId('epub-ctx-open-default-app')).toBeInTheDocument();
    expect(within(menu).getByTestId('epub-ctx-copy-path')).toBeInTheDocument();
    expect(within(menu).queryByText('Close Tab')).not.toBeInTheDocument();

    expect(parseInt(menu.style.left, 10)).toBeLessThan(1180);
    expect(parseInt(menu.style.top, 10)).toBeLessThan(720);

    fireEvent.click(within(menu).getByTestId('epub-ctx-reload'));
    expect(actions.onReload).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ImageContextMenu clamps near bottom-right viewport edge while keeping all 5 file actions', async () => {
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
          onCloseTab={actions.onCloseTab}
        />
      </I18nextProvider>,
    );

    const menu = screen.getByTestId('image-context-menu');
    expect(within(menu).getByTestId('image-ctx-reload')).toBeInTheDocument();
    expect(within(menu).getByTestId('image-ctx-reveal-folder')).toBeInTheDocument();
    expect(within(menu).getByTestId('image-ctx-open-default-app')).toBeInTheDocument();
    expect(within(menu).getByTestId('image-ctx-copy-path')).toBeInTheDocument();
    expect(within(menu).getByTestId('image-ctx-close-tab')).toBeInTheDocument();
    expect(parseInt(menu.style.insetInlineStart, 10)).toBeLessThan(1200);
    expect(parseInt(menu.style.top, 10)).toBeLessThan(720);
  });
});
