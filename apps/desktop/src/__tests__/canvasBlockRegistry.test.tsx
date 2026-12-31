import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CanvasBlockDto } from '../generated/core';
import {
  blockSupportsInlineEdit,
  extractBlockSearchText,
  getCanvasBlockDescriptor,
  registerCanvasBlock,
  renderCanvasBlockContent,
} from '../components/canvas/blockRegistry';

function makeBlock(blockType: string, payload: unknown, extra?: Partial<CanvasBlockDto>): CanvasBlockDto {
  return {
    id: `blk-${blockType}`,
    page_id: 'pg-reg',
    block_type: blockType,
    x: 0,
    y: 0,
    w: 200,
    h: 120,
    z_index: 1,
    payload_json: JSON.stringify(payload),
    attachment_ids: [],
    source_uri: null,
    anchor_json: null,
    source_missing: false,
    fallback_text: null,
    schema_version: 1,
    updated_at: 1,
    ...extra,
  };
}

describe('CanvasBlockRegistry', () => {
  it('registers all 7 built-in Phase 2 block types with accurate inline-edit flags', () => {
    for (const type of ['text', 'image', 'link', 'audio', 'video', 'file', 'doc_ref']) {
      expect(getCanvasBlockDescriptor(type)).toBeDefined();
    }
    expect(blockSupportsInlineEdit('text')).toBe(true);
    expect(blockSupportsInlineEdit('link')).toBe(true);
    for (const type of ['image', 'audio', 'video', 'file', 'doc_ref', 'future.unknown']) {
      expect(blockSupportsInlineEdit(type)).toBe(false);
    }
  });

  it('shows cards from a shared archive by name, with nothing to open', () => {
    const ctx = {
      pageId: 'pg-reg', selected: false, editing: false, onChangePayload: vi.fn(), onExitEdit: vi.fn(),
      onExportTextToFile: vi.fn(), onOpenLightbox: vi.fn(), onJumpToRef: vi.fn(), onOpenUri: vi.fn(),
    };
    const show = (block: CanvasBlockDto) => render(<>{renderCanvasBlockContent({ ...ctx, block }, () => 'unknown')}</>);

    const quote = show(makeBlock('doc_ref', { title: 'plan.pdf', excerpt: 'kept words' }));
    expect(quote.container).toHaveTextContent('plan.pdf');
    expect(quote.container).toHaveTextContent('kept words');
    expect(screen.getByTestId('canvas-docref-jump-btn')).toBeDisabled();
    quote.unmount();

    const file = show(makeBlock('file', { title: 'plan.pdf', sizeBytes: 7 }));
    expect(file.container).toHaveTextContent('plan.pdf');
    expect(screen.getByTestId('canvas-file-open-btn')).toBeDisabled();
    expect(screen.getByTestId('canvas-file-missing-badge')).toBeInTheDocument();
  });

  it('finds cards by what they show, not by where their file is', () => {
    const file = extractBlockSearchText(makeBlock('file', { title: 'Old name.pdf' }, { source_uri: 'file:///D:/work/%E5%B9%B4%E6%8A%A5%202026.pdf' }));
    expect(file).toContain('年报 2026.pdf');
    expect(file).toContain('old name.pdf');
    expect(file).not.toMatch(/file:|work|%e5/);
    // An address the user typed in is content.
    expect(extractBlockSearchText(makeBlock('link', { url: 'https://example.com/a' }))).toContain('example.com');
  });

  it('supports registering and cleanly unregistering custom plugin block types', () => {
    const block = makeBlock(
      'plugin.mindmap',
      { root: 'Architecture', branches: ['Sync', 'Plugins'] },
      { fallback_text: 'Fallback mindmap' },
    );
    const fallback = (b: CanvasBlockDto) => <div data-testid="unknown-fallback">{b.fallback_text}</div>;
    const baseCtx = {
      pageId: 'pg-reg',
      block,
      selected: false,
      editing: false,
      onChangePayload: vi.fn(),
      onExitEdit: vi.fn(),
      onExportTextToFile: vi.fn(),
      onOpenLightbox: vi.fn(),
    };

    // Unregistered -> renders lossless fallback.
    const first = render(<>{renderCanvasBlockContent(baseCtx, fallback)}</>);
    expect(screen.getByTestId('unknown-fallback')).toHaveTextContent('Fallback mindmap');
    first.unmount();

    // Register plugin handler.
    const unregister = registerCanvasBlock({
      type: 'plugin.mindmap',
      supportsInlineEdit: true,
      extractSearchText: (b) => {
        const parsed = JSON.parse(b.payload_json) as { root: string; branches: string[] };
        return [parsed.root, ...parsed.branches].join(' ');
      },
      render: (ctx) => <div data-testid="plugin-mindmap-view">{ctx.block.block_type}</div>,
    });

    expect(blockSupportsInlineEdit('plugin.mindmap')).toBe(true);
    expect(extractBlockSearchText(block)).toContain('plugins');
    const mounted = render(<>{renderCanvasBlockContent(baseCtx, fallback)}</>);
    expect(screen.getByTestId('plugin-mindmap-view')).toHaveTextContent('plugin.mindmap');
    mounted.unmount();

    // Unregister -> cleanly reverts to fallback.
    unregister();
    expect(blockSupportsInlineEdit('plugin.mindmap')).toBe(false);
    render(<>{renderCanvasBlockContent(baseCtx, fallback)}</>);
    expect(screen.getByTestId('unknown-fallback')).toHaveTextContent('Fallback mindmap');
  });
});
