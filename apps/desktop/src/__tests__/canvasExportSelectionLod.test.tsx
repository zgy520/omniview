import { createRef } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import type { CanvasBlockDto } from '../generated/core';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { buildScene, selectionToMarkdown } from '../components/canvas/canvasExport';
import { CanvasStageBlock } from '../components/canvas/CanvasStageBlock';
import { CanvasToolbar } from '../components/canvas/CanvasToolbar';

async function renderWithI18n(ui: React.ReactElement, locale = 'en') {
  const instance = await initI18nWithManifest(undefined, undefined, locale);
  applyLocaleToDocument(defaultManifest, locale);
  return render(<I18nextProvider i18n={instance}>{ui}</I18nextProvider>);
}

function makeBlock(
  id: string,
  blockType: string,
  x: number,
  y: number,
  payload: unknown,
  extra: Partial<CanvasBlockDto> = {},
): CanvasBlockDto {
  return {
    id,
    page_id: 'pg-1',
    block_type: blockType,
    x,
    y,
    w: 280,
    h: 140,
    z_index: 1,
    payload_json: JSON.stringify(payload),
    attachment_ids: [],
    file_id: null,
    canonical_key: null,
    source_uri: null,
    anchor_json: null,
    source_missing: false,
    fallback_text: null,
    schema_version: 1,
    updated_at: 1,
    ...extra,
  };
}

describe('P2-88 selection export & low-zoom LOD', () => {
  it('selectionToMarkdown exports mixed selected blocks in reading order', () => {
    const blocks: CanvasBlockDto[] = [
      makeBlock('b-bottom', 'link', 0, 220, { url: 'https://omniview.local', title: 'OmniView' }),
      makeBlock('b-top', 'doc_ref', 0, 40, { title: 'Spec', excerpt: 'Line 1\nLine 2' }),
      makeBlock('b-table', 'table', 340, 220, { rows: [['ColA', 'ColB'], ['1', '2']] }),
    ];
    const md = selectionToMarkdown(blocks, 'image omitted');
    const idxSpec = md.indexOf('**Spec**');
    const idxLink = md.indexOf('[OmniView](https://omniview.local)');
    const idxTable = md.indexOf('| ColA | ColB |');
    expect(idxSpec).toBeGreaterThanOrEqual(0);
    expect(idxLink).toBeGreaterThan(idxSpec);
    expect(idxTable).toBeGreaterThan(idxLink);
    expect(md).toContain('> Line 1\n> Line 2');
  });

  it('CanvasStageBlock renders lightweight LOD outline only when lowDetail && !selected && !editing', async () => {
    const block = makeBlock('b-1', 'doc_ref', 10, 20, { title: 'Doc', excerpt: 'Hello' });
    const baseProps = {
      block,
      allBlocks: [block],
      hovered: false,
      isEphemeralEmpty: false,
      onHover: vi.fn(),
      onBeginDrag: vi.fn(),
      onBeginResize: vi.fn(),
      onBeginLineEndDrag: vi.fn(),
      onBeginConnect: vi.fn(),
      onSelectForEdit: vi.fn(),
      onExitEdit: vi.fn(),
      onUpdatePayload: vi.fn(),
      renderContent: () => <div data-testid="full-block-content">Rich DOM</div>,
    };

    const view = await renderWithI18n(
      <CanvasStageBlock
        {...baseProps}
        state={{
          selected: false,
          alone: false,
          editing: false,
          connecting: false,
          connected: false,
          mediaKey: 'k',
          lowDetail: true,
        }}
      />,
    );
    expect(screen.getByTestId('canvas-block-lod')).toBeInTheDocument();
    expect(screen.queryByTestId('full-block-content')).not.toBeInTheDocument();

    const instance = await initI18nWithManifest(undefined, undefined, 'en');
    view.rerender(
      <I18nextProvider i18n={instance}>
        <CanvasStageBlock
          {...baseProps}
          state={{
            selected: true,
            alone: true,
            editing: false,
            connecting: false,
            connected: false,
            mediaKey: 'k',
            lowDetail: true,
          }}
        />
      </I18nextProvider>,
    );
    expect(screen.queryByTestId('canvas-block-lod')).not.toBeInTheDocument();
    expect(screen.getByTestId('full-block-content')).toBeInTheDocument();
  });

  it('CanvasToolbar wires selection PNG and Markdown export actions cleanly', async () => {
    const onExportSelectionPng = vi.fn();
    const onExportSelectionMarkdown = vi.fn();
    await renderWithI18n(
      <CanvasToolbar
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        canUndo={false}
        canRedo={false}
        onUndo={vi.fn()}
        onRedo={vi.fn()}
        canDelete={true}
        onDeleteSelection={vi.fn()}
        selectedEdge={null}
        onUpdateSelectedEdge={vi.fn()}
        textFormat={null}
        searchOpen={false}
        onToggleSearch={vi.fn()}
        moreMenuWrapRef={createRef<HTMLDivElement>()}
        moreMenuOpen={true}
        onToggleMoreMenu={vi.fn()}
        onCloseMoreMenu={vi.fn()}
        paperStyle="grid"
        onChangePaperStyle={vi.fn()}
        onExportOvnote={vi.fn()}
        onExportMarkdownDir={vi.fn()}
        onExportPng={vi.fn()}
        canExportSelection={true}
        onExportSelectionPng={onExportSelectionPng}
        onExportSelectionMarkdown={onExportSelectionMarkdown}
        onPrint={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('canvas-export-selection-png-btn'));
    fireEvent.click(screen.getByTestId('canvas-export-selection-md-btn'));
    expect(onExportSelectionPng).toHaveBeenCalledTimes(1);
    expect(onExportSelectionMarkdown).toHaveBeenCalledTimes(1);
  });

  it('buildScene prunes unselected blocks and external edges when includeBlockIds is set', async () => {
    const world = document.createElement('div');
    const b1 = document.createElement('div');
    b1.setAttribute('data-block-id', 'blk-a');
    b1.textContent = 'KeepA';
    const b2 = document.createElement('div');
    b2.setAttribute('data-block-id', 'blk-b');
    b2.textContent = 'KeepB';
    const b3 = document.createElement('div');
    b3.setAttribute('data-block-id', 'blk-c');
    b3.textContent = 'DropC';

    const edgeLayer = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const eInside = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    eInside.setAttribute('data-edge-id', 'ed-in');
    eInside.setAttribute('data-edge-from', 'blk-a');
    eInside.setAttribute('data-edge-to', 'blk-b');
    const eCross = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    eCross.setAttribute('data-edge-id', 'ed-out');
    eCross.setAttribute('data-edge-from', 'blk-a');
    eCross.setAttribute('data-edge-to', 'blk-c');
    edgeLayer.append(eInside, eCross);

    world.append(edgeLayer, b1, b2, b3);
    document.body.appendChild(world);
    try {
      const scene = await buildScene(
        world,
        { x: 0, y: 0, w: 600, h: 400 },
        new Set(['blk-a', 'blk-b']),
      );
      expect(scene.svg.querySelector('[data-block-id="blk-a"]')).not.toBeNull();
      expect(scene.svg.querySelector('[data-block-id="blk-b"]')).not.toBeNull();
      expect(scene.svg.querySelector('[data-block-id="blk-c"]')).toBeNull();
      expect(scene.svg.querySelector('[data-edge-id="ed-in"]')).not.toBeNull();
      expect(scene.svg.querySelector('[data-edge-id="ed-out"]')).toBeNull();
    } finally {
      world.remove();
    }
  });
});
