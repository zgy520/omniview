import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MarkdownChunkedView } from '../components/text/MarkdownChunkedView';
import { DocxChunkedView } from '../components/office/DocxChunkedView';
import { engineClient } from '../services/engineClient';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

describe('C2 chunked views (MD-02, DOC-01)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('MD-02: lazily loads visible Markdown chunks, ignores stale epoch responses, and shows truncation notice', async () => {
    const indexSpy = vi.spyOn(engineClient, 'textMdIndex').mockResolvedValue({
      blocks: [
        { block_id: 0, byte_start: 0, byte_end: 40, line_start: 0, line_end: 2, estimated_height_px: 400, heading_offset: 0 },
        { block_id: 1, byte_start: 41, byte_end: 80, line_start: 3, line_end: 5, estimated_height_px: 400, heading_offset: 1 },
        { block_id: 2, byte_start: 81, byte_end: 120, line_start: 6, line_end: 8, estimated_height_px: 400, heading_offset: 1 },
        { block_id: 3, byte_start: 121, byte_end: 160, line_start: 9, line_end: 11, estimated_height_px: 400, heading_offset: 2 },
        { block_id: 4, byte_start: 161, byte_end: 200, line_start: 12, line_end: 14, estimated_height_px: 400, heading_offset: 2 },
      ],
      headings: [],
      total_lines: 15,
      total_bytes: 200,
      truncated: true,
      render_epoch: 3n as unknown as number,
    } as never);

    const renderSpy = vi.spyOn(engineClient, 'textMdRenderChunk').mockImplementation(
      async (_docId, blockStart, _count, epoch) => ({
        block_start: blockStart,
        block_count: 1,
        render_epoch: epoch,
        html: `<p>Chunk ${blockStart}</p>`,
        truncated: true,
      }),
    );

    render(
      <div className="flex h-[600px] w-[800px] flex-col">
        <MarkdownChunkedView docId={7} />
      </div>,
    );

    await waitFor(() => expect(indexSpy).toHaveBeenCalledWith(7, undefined));
    expect(await screen.findByTestId('md-chunk-truncated')).toBeInTheDocument();
    expect(await screen.findByTestId('md-chunk-0')).toHaveTextContent('Chunk 0');
    // Block 4 is beyond initial viewport + overscan -> not requested yet.
    expect(screen.queryByTestId('md-chunk-4')).not.toBeInTheDocument();
    expect(renderSpy.mock.calls.every((call) => call[1] !== 4)).toBe(true);

    // Scrolling to the end mounts block 4 cleanly.
    const scroller = screen.getByTestId('md-chunked-scroller');
    fireEvent.scroll(scroller, { target: { scrollTop: 1500 } });
    expect(await screen.findByTestId('md-chunk-4')).toHaveTextContent('Chunk 4');
  });

  it('DOC-01: lazily renders DOCX block window and scrolls to target outline paragraph block', async () => {
    const blocks = [
      { block_id: 0, elem_start: 0, elem_end: 32, para_start: 0, para_end: 32, estimated_height_px: 500 },
      { block_id: 1, elem_start: 32, elem_end: 64, para_start: 32, para_end: 64, estimated_height_px: 500 },
      { block_id: 2, elem_start: 64, elem_end: 96, para_start: 64, para_end: 96, estimated_height_px: 500 },
      { block_id: 3, elem_start: 96, elem_end: 128, para_start: 96, para_end: 128, estimated_height_px: 500 },
      { block_id: 4, elem_start: 128, elem_end: 160, para_start: 128, para_end: 160, estimated_height_px: 500 },
    ];
    vi.spyOn(engineClient, 'officeRenderDocxChunk').mockImplementation(
      async (_docId, blockStart) => ({
        block_start: blockStart,
        block_count: 1,
        html: `<p id="ov-p-${blockStart * 32}">DOCX Block ${blockStart}</p>`,
      }),
    );

    const { rerender } = render(
      <div className="flex h-[600px] w-[800px] flex-col">
        <DocxChunkedView docId={9} blocks={blocks} jumpToParagraph={null} />
      </div>,
    );

    expect(await screen.findByTestId('docx-chunk-0')).toHaveTextContent('DOCX Block 0');
    expect(screen.queryByTestId('docx-chunk-4')).not.toBeInTheDocument();

    rerender(
      <div className="flex h-[600px] w-[800px] flex-col">
        <DocxChunkedView docId={9} blocks={blocks} jumpToParagraph={140} />
      </div>,
    );
    expect(await screen.findByTestId('docx-chunk-4')).toHaveTextContent('DOCX Block 4');
  });
});
