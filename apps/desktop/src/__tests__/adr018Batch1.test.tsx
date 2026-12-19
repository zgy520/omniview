import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LargeJsonTreeView } from '../components/text/json/LargeJsonTreeView';
import {
  PDF_REGION_MAX_PIXELS,
  canCopyPdfDocument,
  computeRegionCopyPlan,
  inverseTransformRectForRotation,
  transformRectForRotation,
  type PdfRotation,
} from '../components/pdf/pdfGeometry';
import {
  MAX_MOUNTED_EPUB_FRAMES,
  computeMountedChapterWindow,
  resolveActiveChapterFromOffsets,
} from '../components/epub/epubContinuousWindow';
import { EpubContinuousStage } from '../components/epub/EpubContinuousStage';
import { engineClient } from '../services/engineClient';
import type { EpubBookInfo, EpubChapterContent } from '../types/engine';
import type { EpubViewState } from '../components/epub/useEpubViewState';

const TEST_EPUB_VIEW = {
  fontSize: 16,
  lineHeight: 1.6,
  padPx: 24,
  fontFamily: 'publisher',
  measureWidth: 'normal',
} as unknown as EpubViewState;

describe('ADR-018 Batch 1 (JSON-01, PDF-01, EPUB-04)', () => {
  it('JSON-01 searches lazy JSON tree, shows truncation badge, and expands exact duplicate-key index', async () => {
    vi.spyOn(engineClient, 'textJsonInspectChildren').mockImplementation(
      async (_docId, startByte) => {
        if (startByte === 0) {
          return {
            container_kind: 'object',
            start_byte: 0,
            end_byte: 200,
            offset: 0,
            has_more: false,
            is_jsonl: false,
            error: null,
            children: [
              {
                key: 'dup',
                index: 0,
                kind: 'string',
                start_byte: 10,
                end_byte: 18,
                preview: 'first',
              },
              {
                key: 'dup',
                index: 1,
                kind: 'object',
                start_byte: 25,
                end_byte: 90,
                preview: '{…}',
              },
            ],
          };
        }
        return {
          container_kind: 'object',
          start_byte: 25,
          end_byte: 90,
          offset: 0,
          has_more: false,
          is_jsonl: false,
          error: null,
          children: [
            {
              key: 'big',
              index: 0,
              kind: 'number',
              start_byte: 35,
              end_byte: 57,
              preview: '9007199254740993123456',
            },
          ],
        };
      },
    );
    const searchSpy = vi.spyOn(engineClient, 'textJsonSearch').mockResolvedValue({
      query: '9007199254740993123456',
      truncated: true,
      cancelled: false,
      error: null,
      matches: [
        {
          match_in: 'value',
          kind: 'number',
          start_byte: 35,
          end_byte: 57,
          preview: '9007199254740993123456',
          path: [
            { key: 'dup', index: 1, start_byte: 25 },
            { key: 'big', index: 0, start_byte: 35 },
          ],
        },
      ],
    });

    render(
      <LargeJsonTreeView
        docId={7}
        fileSize={12 * 1024 * 1024}
        fontSize={13}
        onSwitchToSource={() => {}}
      />,
    );

    await screen.findAllByTestId('lazy-json-node-$.dup');
    fireEvent.change(screen.getByTestId('large-json-search-input'), {
      target: { value: '9007199254740993123456' },
    });
    fireEvent.click(screen.getByTestId('large-json-search-btn'));

    expect(searchSpy).toHaveBeenCalledWith(7, '9007199254740993123456', false, 500);
    expect(await screen.findByTestId('large-json-search-truncated')).toBeTruthy();

    fireEvent.click(screen.getByTestId('large-json-search-hit-0'));
    await waitFor(() => {
      expect(screen.getByTestId('lazy-json-node-$.dup.big')).toBeTruthy();
    });
    expect(screen.getByTestId('lazy-json-value-$.dup.big').textContent).toBe(
      '9007199254740993123456',
    );
  });

  it('PDF-01 checks copy permissions, rotation inverse math, and 16 MP hard pixel budget', () => {
    expect(canCopyPdfDocument({ encrypted: false, permissions: 0 })).toBe(true);
    expect(canCopyPdfDocument({ encrypted: true, permissions: 0x04 })).toBe(false);
    expect(canCopyPdfDocument({ encrypted: true, permissions: 0x10 })).toBe(true);

    const sample = { x: 0.1, y: 0.2, w: 0.3, h: 0.25 };
    for (const rot of [0, 90, 180, 270] as PdfRotation[]) {
      const roundTrip = inverseTransformRectForRotation(transformRectForRotation(sample, rot), rot);
      expect(roundTrip.x).toBeCloseTo(sample.x, 4);
      expect(roundTrip.y).toBeCloseTo(sample.y, 4);
      expect(roundTrip.w).toBeCloseTo(sample.w, 4);
      expect(roundTrip.h).toBeCloseTo(sample.h, 4);
    }

    // Normal Letter selection at 300 DPI fits well within 16 MP.
    const okPlan = computeRegionCopyPlan(
      { page_index: 0, width_pt: 612, height_pt: 792, label: null },
      90,
      { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
    );
    expect(okPlan.ok).toBe(true);
    if (okPlan.ok) {
      expect(okPlan.outWidth * okPlan.outHeight).toBeLessThanOrEqual(PDF_REGION_MAX_PIXELS);
    }

    // Huge A0 poster full selection at 8x exceeds 16 MP budget.
    const overPlan = computeRegionCopyPlan(
      { page_index: 0, width_pt: 2384, height_pt: 3370, label: null },
      0,
      { x: 0, y: 0, w: 1, h: 1 },
      8,
    );
    expect(overPlan.ok).toBe(false);
    if (!overPlan.ok) {
      expect(overPlan.reason).toBe('over_budget');
      expect(overPlan.estimatedPixels).toBeGreaterThan(PDF_REGION_MAX_PIXELS);
    }
  });

  it('EPUB-04 mounts at most 3 isolated sandboxed iframes across a 6-chapter book', async () => {
    expect(computeMountedChapterWindow(6, 0)).toEqual([0, 1]);
    expect(computeMountedChapterWindow(6, 2)).toEqual([1, 2, 3]);
    expect(computeMountedChapterWindow(6, 5)).toEqual([4, 5]);
    expect(MAX_MOUNTED_EPUB_FRAMES).toBe(3);

    expect(
      resolveActiveChapterFromOffsets(
        [
          { spineIndex: 1, top: 0, height: 600 },
          { spineIndex: 2, top: 600, height: 600 },
          { spineIndex: 3, top: 1200, height: 600 },
        ],
        700,
        400,
        1,
      ),
    ).toBe(2);

    const book: EpubBookInfo = {
      title: 'Six Chapter Book',
      author: '',
      language: 'en',
      publisher: '',
      description: '',
      unique_identifier: 'book-6',
      cover_href: null,
      page_progression: 'ltr',
      rendition_layout: 'reflowable',
      rendition_spread: 'auto',
      total_spine_bytes: 600,
      spine_count: 6,
      spine: Array.from({ length: 6 }, (_, i) => ({
        index: i,
        id: `ch${i}`,
        href: `ch${i}.xhtml`,
        media_type: 'application/xhtml+xml',
        linear: true,
        properties: '',
        byte_len: 100,
      })),
      toc: [],
      landmarks: [],
      page_list: [],
      epub_version: '3.0',
      pub_date: '',
      rights: '',
      subjects: [],
      writing_mode_hint: null,
      direction_hint: null,
    };
    const readSpy = vi.spyOn(engineClient, 'epubReadChapter').mockImplementation(
      async (_docId, idx): Promise<EpubChapterContent> => ({
        spine_index: idx,
        href: `ch${idx}.xhtml`,
        title: `Chapter ${idx + 1}`,
        html: `<p>Chapter ${idx + 1} body</p>`,
        css: '',
        is_fixed_layout: false,
        linear: true,
        fixed_viewport: null,
        root: { html: {}, body: {} },
        prev_index: idx > 0 ? idx - 1 : null,
        next_index: idx < 5 ? idx + 1 : null,
      }),
    );

    const stage = (active: number) => (
      <EpubContinuousStage
        docId={42}
        book={book}
        activeSpineIndex={active}
        view={TEST_EPUB_VIEW}
        onActiveChapterChange={() => {}}
      />
    );
    const { rerender } = render(stage(2));

    await waitFor(() => {
      expect(screen.getAllByTestId(/^epub-continuous-frame-/).length).toBe(3);
    });
    expect(readSpy).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('epub-continuous-stage').getAttribute('data-mounted-frames')).toBe(
      '3',
    );
    expect(screen.getByTestId('epub-continuous-slot-0').getAttribute('data-mounted')).toBe('false');
    expect(screen.getByTestId('epub-continuous-slot-2').getAttribute('data-mounted')).toBe('true');
    expect(screen.getByTestId('epub-continuous-slot-5').getAttribute('data-mounted')).toBe('false');
    rerender(stage(4));
    await screen.findByTestId('epub-continuous-frame-5');
    expect(readSpy).toHaveBeenCalledTimes(5);
    rerender(stage(2));
    await screen.findByTestId('epub-continuous-frame-1');
    expect(readSpy).toHaveBeenCalledTimes(7);
    expect(readSpy.mock.calls.filter(([, idx]) => idx === 3)).toHaveLength(1);
    const cancel = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    readSpy.mockImplementation(() => new Promise(() => {}));
    rerender(stage(4));
    const [, , requestId, signal] = readSpy.mock.calls.at(-1)!;
    rerender(stage(2));
    expect(signal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledWith(requestId);
  });
});
