import { describe, expect, it } from 'vitest';
import fixture from '../../../../tests/fixtures/canvas_reading_order.json';
import { clipToText } from '../components/canvas/canvasClipboard';
import { readingOrder } from '../components/canvas/readingOrder';
import type { CanvasBlockDto } from '../generated/core';

type Row = [string, string, number, number, number, number, number];

const toBlock = ([id, block_type, x, y, w, h, z_index]: Row): CanvasBlockDto => ({
  id, page_id: 'p', block_type, x, y, w, h, z_index,
  // A picture is copied by its caption, a frame by its title, a note by its text.
  payload_json: JSON.stringify({ text: id, title: id, caption: id }),
  attachment_ids: [], file_id: null, canonical_key: null, source_uri: null, anchor_json: null,
  source_missing: false, fallback_text: null, schema_version: 1, updated_at: 0,
});

describe('canvas reading order (M4)', () => {
  it.each(fixture.cases)('$name', ({ blocks, order }) => {
    const page = (blocks as Row[]).map(toBlock);
    // The order of creation must not matter.
    for (const given of [page, [...page].reverse()]) {
      expect(readingOrder(given).map((b) => b.id)).toEqual(order);
      expect(clipToText({ version: 1, pageId: 'p', blocks: given, edges: [] })).toBe(order.join('\n\n'));
    }
  });
});
