import type { CanvasBlockDto, CanvasEdgeDto } from '../../generated/core';
import { cellsToText, parseCells } from './tableClipboard';
import { fitsCanvasPayload, parseTablePayload, rectangular } from './blockSchemas';
import { boundsOf, stackOrder, withFrameContents } from './canvasFrames';
import { makeId } from './canvasGeometry';
import { readingOrder } from './readingOrder';
import { docToText } from './noteDoc';
import { parseTextPayload } from './textPayload';

export const CANVAS_CLIP_MIME = 'application/x-omniview-canvas+json';

const CLIP_VERSION = 1;
const MAX_CLIP_BLOCKS = 2000;
const MAX_CLIP_CHARS = 16 * 1024 * 1024;

export interface CanvasClip {
  version: number;
  pageId: string;
  blocks: CanvasBlockDto[];
  edges: CanvasEdgeDto[];
}

/**
 * The async clipboard API used by "Paste here" cannot read custom formats. Remembering the
 * last copy, and the text put next to it, tells whether the clipboard still holds that copy.
 */
let lastCopy: { clip: CanvasClip; text: string } | null = null;

export function rememberCopy(clip: CanvasClip, text: string): void {
  lastCopy = { clip, text };
}

export function recallCopy(clipboardText: string): CanvasClip | null {
  return lastCopy && normalizeText(lastCopy.text) === normalizeText(clipboardText)
    ? lastCopy.clip
    : null;
}

// Windows hands text back with CRLF line ends.
function normalizeText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

/** Every picture on the clipboard. Some sources list them only as items, not as files. */
export function clipboardImages(data: DataTransfer | null | undefined): File[] {
  const isImage = (f: File | null | undefined): f is File =>
    Boolean(f && f.type.startsWith('image/'));
  const files = Array.from(data?.files ?? []).filter(isImage);
  if (files.length > 0) return files;
  return Array.from(data?.items ?? [])
    .filter((item) => item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter((f): f is File => f !== null);
}

function copiedBody(html: string): HTMLElement {
  // An inert document: nothing in it runs or loads.
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  body.querySelectorAll('script, style').forEach((el) => el.remove());
  return body;
}

/**
 * Whether formatted text was copied. Spreadsheets and word processors add a picture of it, which
 * can be neither edited nor searched. A picture copied by itself has no text in its HTML.
 */
export function hasReadableText(html: string, plain: string): boolean {
  return Boolean(html && plain.trim() && copiedBody(html).textContent?.trim());
}

/** The pictures to paste: none if they only show the text that was copied with them. */
export function pastedImages(data: DataTransfer | null | undefined): File[] {
  const images = clipboardImages(data);
  if (!data || images.length === 0) return images;
  return hasReadableText(data.getData('text/html'), data.getData('text/plain')) ? [] : images;
}

/** Copied cells. Null unless one table is all there is and its text splits into the same rows. */
export function copiedTable(html: string, plain: string): string[][] | null {
  if (!/<table/i.test(html)) return null;
  const body = copiedBody(html);
  const [table, ...others] = body.querySelectorAll('table');
  if (!table || others.length > 0) return null;
  const rows = parseCells(plain);
  if (!rows || rows.length !== table.rows.length) return null;
  if (rows.length === 1 && rows[0]!.length === 1) return null;
  table.remove();
  return body.textContent?.trim() ? null : rectangular(rows);
}

/** The given blocks, what their frames hold, and the connectors between them. */
export function buildClip(
  ids: ReadonlySet<string>,
  blocks: readonly CanvasBlockDto[],
  edges: readonly CanvasEdgeDto[],
  pageId: string,
): CanvasClip | null {
  const all = withFrameContents(ids, blocks);
  const picked = blocks.filter((b) => all.has(b.id)).sort((a, b) => stackOrder(a) - stackOrder(b));
  if (picked.length === 0) return null;
  return {
    version: CLIP_VERSION,
    pageId,
    blocks: picked,
    edges: edges.filter((e) => all.has(e.from_block_id) && all.has(e.to_block_id)),
  };
}

/** What other programs receive: the readable text, in reading order. */
export function clipToText(clip: CanvasClip): string {
  return readingOrder(clip.blocks)
    .map((block) => {
      try {
        const p = JSON.parse(block.payload_json) as Record<string, unknown>;
        const pick = (key: string) => (typeof p[key] === 'string' ? (p[key] as string).trim() : '');
        if (block.block_type === 'text') return docToText(parseTextPayload(block.payload_json).doc, { links: true }).trim();
        if (block.block_type === 'table') return cellsToText(parseTablePayload(block.payload_json).rows);
        if (block.block_type === 'link') return pick('url');
        return pick('excerpt') || pick('text') || pick('caption') || pick('title');
      } catch {
        return '';
      }
    })
    .filter(Boolean)
    .join('\n\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isJsonObject(value: unknown): value is string {
  if (typeof value !== 'string' || !fitsCanvasPayload(value)) return false;
  try {
    return isRecord(JSON.parse(value));
  } catch {
    return false;
  }
}

const optionalText = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function readBlock(raw: unknown): CanvasBlockDto | null {
  if (!isRecord(raw)) return null;
  const { id, block_type, x, y, w, h, z_index, payload_json, schema_version } = raw;
  if (typeof id !== 'string' || !id || typeof block_type !== 'string' || !block_type) return null;
  if (![x, y, w, h, z_index, schema_version].every((n) => Number.isFinite(n))) return null;
  if ((w as number) <= 0 || (h as number) <= 0 || !isJsonObject(payload_json)) return null;
  return {
    id,
    page_id: '',
    block_type,
    x: x as number,
    y: y as number,
    w: w as number,
    h: h as number,
    z_index: z_index as number,
    payload_json,
    attachment_ids: Array.isArray(raw.attachment_ids)
      ? raw.attachment_ids.filter((a): a is string => typeof a === 'string')
      : [],
    file_id: optionalText(raw.file_id),
    canonical_key: optionalText(raw.canonical_key),
    source_uri: optionalText(raw.source_uri),
    anchor_json: optionalText(raw.anchor_json),
    source_missing: raw.source_missing === true,
    fallback_text: optionalText(raw.fallback_text),
    schema_version: Math.max(1, Math.trunc(schema_version as number)),
    updated_at: 0,
  };
}

function readEdge(raw: unknown): CanvasEdgeDto | null {
  if (!isRecord(raw)) return null;
  const { from_block_id, to_block_id, from_port, to_port, style_json } = raw;
  if (typeof from_block_id !== 'string' || typeof to_block_id !== 'string') return null;
  if (from_block_id === to_block_id || !isJsonObject(style_json)) return null;
  return {
    id: '',
    page_id: '',
    from_block_id,
    to_block_id,
    from_port: typeof from_port === 'string' ? from_port : 'right',
    to_port: typeof to_port === 'string' ? to_port : 'left',
    style_json,
    label: optionalText(raw.label),
    updated_at: 0,
  };
}

/** Any page or program can put data under this format, so every field is checked. */
export function parseClip(raw: string): CanvasClip | null {
  if (!raw || raw.length > MAX_CLIP_CHARS) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== CLIP_VERSION || !Array.isArray(parsed.blocks)) {
    return null;
  }
  if (parsed.blocks.length === 0 || parsed.blocks.length > MAX_CLIP_BLOCKS) return null;
  const blocks = parsed.blocks.map(readBlock);
  if (blocks.some((b) => !b)) return null;
  const ids = new Set(blocks.map(b => b!.id));
  if (ids.size !== blocks.length) return null;
  const edges = Array.isArray(parsed.edges) ? parsed.edges.map(readEdge) : [];
  if (edges.some(e => !e || !ids.has(e.from_block_id) || !ids.has(e.to_block_id))) return null;
  return {
    version: CLIP_VERSION,
    pageId: typeof parsed.pageId === 'string' ? parsed.pageId : '',
    blocks: blocks as CanvasBlockDto[],
    edges: edges as CanvasEdgeDto[],
  };
}

/** Validate the exact wire representation before allowing any cut to remove its originals. */
export function serializeClip(clip: CanvasClip): string | null {
  if (clip.blocks.length > MAX_CLIP_BLOCKS) return null;
  // Bound the allocation even for a selection containing many large blocks.
  let remaining = MAX_CLIP_CHARS;
  for (const block of clip.blocks) {
    remaining -= block.payload_json.length + (block.anchor_json?.length ?? 0) + (block.fallback_text?.length ?? 0);
    if (remaining < 0) return null;
  }
  for (const edge of clip.edges) {
    remaining -= edge.style_json.length + (edge.label?.length ?? 0);
    if (remaining < 0) return null;
  }
  const raw = JSON.stringify(clip);
  return parseClip(raw) ? raw : null;
}

/** New blocks and connectors for `pageId`, with the top left corner of the whole at `at`. */
export function instantiateClip(
  clip: CanvasClip,
  pageId: string,
  at: { wx: number; wy: number },
  firstZ: number,
): { blocks: CanvasBlockDto[]; edges: CanvasEdgeDto[] } {
  const origin = boundsOf(clip.blocks) ?? { x: 0, y: 0, w: 0, h: 0 };
  const now = Date.now();
  const ids = new Map(clip.blocks.map((b) => [b.id, makeId('blk')]));
  return {
    blocks: clip.blocks.map((b, i) => ({
      ...b,
      id: ids.get(b.id)!,
      page_id: pageId,
      x: b.x - origin.x + at.wx,
      y: b.y - origin.y + at.wy,
      z_index: firstZ + i,
      updated_at: now,
    })),
    edges: clip.edges.flatMap((e) => {
      const from = ids.get(e.from_block_id);
      const to = ids.get(e.to_block_id);
      if (!from || !to) return [];
      return [
        {
          ...e,
          id: makeId('edg'),
          page_id: pageId,
          from_block_id: from,
          to_block_id: to,
          updated_at: now,
        },
      ];
    }),
  };
}
