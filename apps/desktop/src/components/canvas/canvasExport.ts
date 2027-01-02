import type { TFunction } from 'i18next';
import type { CanvasBlockDto, NotesExportResult } from '../../generated/core';
import { docToMarkdown } from './noteDoc';
import { readingOrder } from './readingOrder';
import type { WorldRect } from './spatialIndex';
import { parseTextPayload } from './textPayload';

/** What an export wrote, and whether attachments had to be left out of it. */
export function exportSummary(t: TFunction, res: NotesExportResult): { text: string; incomplete: boolean } {
  const done = t('notes.export_success', {
    pages: res.pages_exported,
    assets: res.managed_assets_exported,
    linked: res.linked_assets_referenced,
  });
  return res.missing_assets > 0
    ? { text: `${done} ${t('notes.export_incomplete', { missing: res.missing_assets })}`, incomplete: true }
    : { text: done, incomplete: false };
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

/** Room around the content for frame titles, arrows and curves that reach past the blocks. */
const SCENE_PADDING = 48;
const MAX_SIDE = 16_384;
const MAX_PIXELS = 64_000_000;

// Keep just the latest local duration for each stage. Never include titles or file addresses.
export function measureExport(phase: 'scene' | 'decode' | 'draw' | 'encode' | 'save', start: number) {
  const name = `ov:canvas:export:${phase}`;
  const end = performance.now();
  try {
    performance.clearMeasures(name);
    performance.measure(name, { start, end });
  } catch {
    // Export must also work on hosts with limited User Timing support.
  }
  return end;
}

/** Larger pictures are redrawn at the size they are shown, so the scene stays manageable. */
const REDRAW_ABOVE_BYTES = 512 * 1024;

const CONTROLS =
  '[role="presentation"], [data-testid^="canvas-block-port-"], [data-testid="canvas-block-drag-handle"], [data-testid="canvas-frame-drag-handle"]';

export function sceneScale(width: number, height: number): number {
  return Math.min(
    2,
    MAX_SIDE / Math.max(width, height),
    Math.sqrt(MAX_PIXELS / (width * height)),
  );
}

export function exportFileName(title: string): string {
  const cleaned = title
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/, '')
    .trim()
    .slice(0, 120);
  return `${cleaned || 'canvas'}.png`;
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(blob);
  });
}

async function inlineImage(url: string, shownWidth: number, isSvgImage = false): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error('image unavailable');
  const blob = await response.blob();
  if (blob.size <= REDRAW_ABOVE_BYTES || blob.type === 'image/svg+xml') return readAsDataUrl(blob);
  const bitmap = await createImageBitmap(blob);
  try {
    const targetWidth = isSvgImage ? Math.min(bitmap.width, 2400) : Math.max(shownWidth, 1) * 2;
    const scale = Math.min(1, targetWidth / bitmap.width);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const outMime = blob.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
    return canvas.toDataURL(outMime);
  } finally {
    bitmap.close();
  }
}

/** Keep the rest of the page usable, and report every omitted image. */
async function inlineImages(live: HTMLElement, copy: HTMLElement): Promise<number> {
  const selector = 'img, image';
  const originals = Array.from(live.querySelectorAll(selector));
  const copies = Array.from(copy.querySelectorAll(selector));
  let missing = 0;
  let next = 0;
  async function embed() {
    while (next < copies.length) {
      const i = next++;
      const el = copies[i];
      const isImg = el instanceof HTMLImageElement;
      const url = isImg ? el.src : el.getAttribute('href') ?? el.getAttributeNS(XLINK_NS, 'href');
      const block = originals[i]?.closest<HTMLElement>('[data-block-id]');
      try {
        if (!url) throw new Error('image_missing');
        const data = url.startsWith('data:')
          ? url
          : await inlineImage(url, block?.offsetWidth ?? 1024, !isImg);
        el.removeAttributeNS(XLINK_NS, 'href');
        el.setAttribute(isImg ? 'src' : 'href', data);
        const image = isImg ? el : new Image();
        image.loading = 'eager';
        if (!isImg) image.src = data;
        await image.decode?.();
      } catch {
        missing++;
        el.removeAttribute(isImg ? 'src' : 'href');
        el.removeAttributeNS(XLINK_NS, 'href');
      }
    }
  }
  // Limit simultaneous fetches and bitmap decodes on image-heavy canvases.
  await Promise.all(Array.from({ length: Math.min(4, copies.length) }, embed));
  return missing;
}

/**
 * Gives the arrowheads of the copy names of their own. While printing, the page they were
 * copied from is hidden, and a reference to an arrowhead in there draws nothing.
 */
function renameMarkers(copy: HTMLElement): void {
  for (const marker of Array.from(copy.querySelectorAll('marker[id]'))) {
    const scope = marker.parentElement;
    const before = `url(#${marker.id})`;
    marker.id = `scene-${marker.id}`;
    for (const el of Array.from(scope?.querySelectorAll('[marker-start], [marker-end]') ?? [])) {
      for (const end of ['marker-start', 'marker-end']) {
        if (el.getAttribute(end) === before) el.setAttribute(end, `url(#${marker.id})`);
      }
    }
  }
}

export interface Scene {
  missingImages: number;
  svg: SVGSVGElement;
  width: number;
  height: number;
}

/**
 * Copies the blocks and connectors under `world` into an SVG of the size of `content`.
 * When `includeBlockIds` is provided, only matching blocks and their internal edges are kept.
 */
export async function buildScene(
  world: HTMLElement,
  content: WorldRect,
  includeBlockIds?: ReadonlySet<string>,
): Promise<Scene> {
  const width = Math.ceil(content.w + SCENE_PADDING * 2);
  const height = Math.ceil(content.h + SCENE_PADDING * 2);
  const copy = world.cloneNode(true) as HTMLElement;
  if (includeBlockIds) {
    for (const el of Array.from(copy.querySelectorAll<HTMLElement>('[data-block-id]'))) {
      const id = el.dataset.blockId;
      if (!id || !includeBlockIds.has(id)) el.remove();
    }
    for (const edgeEl of Array.from(copy.querySelectorAll<SVGElement>('[data-edge-from][data-edge-to]'))) {
      const from = edgeEl.getAttribute('data-edge-from');
      const to = edgeEl.getAttribute('data-edge-to');
      if (!from || !to || !includeBlockIds.has(from) || !includeBlockIds.has(to)) {
        edgeEl.remove();
      }
    }
  }
  const missingImages = await inlineImages(world, copy);
  renameMarkers(copy);
  for (const control of Array.from(copy.querySelectorAll(CONTROLS))) control.remove();
  copy.style.transform = `translate(${SCENE_PADDING - content.x}px, ${SCENE_PADDING - content.y}px)`;

  const page = document.createElement('div');
  page.style.cssText = `position:relative;width:${width}px;height:${height}px;overflow:hidden;`;
  page.appendChild(copy);

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  const holder = document.createElementNS(SVG_NS, 'foreignObject');
  holder.setAttribute('width', String(width));
  holder.setAttribute('height', String(height));
  holder.appendChild(page);
  svg.appendChild(holder);
  return { svg, width, height, missingImages };
}

/** All style rules of the app. An SVG drawn as a picture sees nothing of the page around it. */
function collectCss(): string {
  const parts: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      for (const rule of Array.from(sheet.cssRules)) {
        if (!/^@(font-face|import|charset)/.test(rule.cssText)) parts.push(rule.cssText);
      }
    } catch {
      // A sheet from another origin cannot be read. The app has none of its own there.
    }
  }
  return parts.join('\n');
}

/** Draws the scene in the current theme and returns it as PNG bytes. */
export async function sceneToPng(scene: Scene, themeSource: HTMLElement): Promise<Uint8Array> {
  const start = performance.now();
  const { svg, width, height } = scene;
  const scale = sceneScale(width, height);
  const page = svg.querySelector<HTMLElement>('foreignObject > div')!;
  const css = collectCss();
  const theme = getComputedStyle(themeSource);
  for (const name of new Set(css.match(/--ov-[\w-]+/g) ?? [])) {
    const value = theme.getPropertyValue(name);
    if (value) page.style.setProperty(name, value);
  }
  page.dir = themeSource.dir || document.documentElement.dir || 'ltr';
  const dataTheme =
    themeSource.getAttribute('data-theme') ?? document.documentElement.getAttribute('data-theme');
  if (dataTheme) page.setAttribute('data-theme', dataTheme);
  if (theme.colorScheme) page.style.colorScheme = theme.colorScheme;
  page.style.fontFamily = theme.fontFamily;
  page.style.fontSize = theme.fontSize;
  page.style.lineHeight = theme.lineHeight;
  page.style.color = theme.color;
  page.style.backgroundColor = theme.backgroundColor;
  const style = document.createElementNS(SVG_NS, 'style');
  style.textContent = css;
  svg.prepend(style);
  svg.style.fontSize = getComputedStyle(document.documentElement).fontSize;
  svg.setAttribute('width', String(Math.max(1, Math.round(width * scale))));
  svg.setAttribute('height', String(Math.max(1, Math.round(height * scale))));

  const image = new Image();
  // A blob address would mark the canvas as tainted, and its pixels could not be read back.
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    new XMLSerializer().serializeToString(svg),
  )}`;
  const canvas = document.createElement('canvas');
  try {
    await image.decode();
    const decoded = measureExport('decode', start);
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    // Export always reads the full surface back. Large GPU-backed surfaces can
    // encode as transparent PNGs even when toBlob succeeds.
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('canvas_context_unavailable');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    if (context.isContextLost?.()) throw new Error('canvas_context_lost');
    const drawn = measureExport('draw', decoded);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('png encoding failed');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    measureExport('encode', drawn);
    return bytes;
  } finally {
    // A full-size backing store can be 244 MiB. Release it before showing the picker.
    canvas.width = 0;
    image.removeAttribute('src');
  }
}

/** Converts a subset of canvas blocks (selection or frame) to readable Markdown in reading order. */
export function selectionToMarkdown(
  blocks: readonly CanvasBlockDto[],
  imageNote: string,
): string {
  const ordered = readingOrder(blocks);
  const parts: string[] = [];
  for (const block of ordered) {
    if (block.block_type === 'text') {
      const parsed = parseTextPayload(block.payload_json);
      const md = docToMarkdown(parsed.doc, (_, alt) => [`[${imageNote}]`, alt].filter(Boolean).join(' ')).trim();
      if (md) parts.push(md);
      continue;
    }
    try {
      const p = JSON.parse(block.payload_json) as Record<string, unknown>;
      const str = (k: string) => (typeof p[k] === 'string' ? (p[k] as string).trim() : '');
      if (block.block_type === 'frame') {
        const title = str('title');
        if (title) parts.push(`## ${title}`);
      } else if (block.block_type === 'doc_ref') {
        const title = str('title');
        const excerpt = str('excerpt');
        const lines: string[] = [];
        if (title) lines.push(`**${title}**`);
        if (excerpt) lines.push(`> ${excerpt.replace(/\r?\n/g, '\n> ')}`);
        if (lines.length) parts.push(lines.join('\n\n'));
      } else if (block.block_type === 'link') {
        const url = str('url');
        const title = str('title') || url;
        if (url) parts.push(`[${title}](${url})`);
      } else if (block.block_type === 'table' && Array.isArray(p.rows)) {
        const rows = (p.rows as unknown[][]).map((r) => r.map((c) => String(c ?? '').replace(/\|/g, '\\|')));
        if (rows.length > 0 && rows[0]!.length > 0) {
          const head = `| ${rows[0]!.join(' | ')} |`;
          const sep = `| ${rows[0]!.map(() => '---').join(' | ')} |`;
          const body = rows.slice(1).map((r) => `| ${r.join(' | ')} |`);
          parts.push([head, sep, ...body].join('\n'));
        }
      } else if (block.block_type === 'shape') {
        const text = str('text');
        if (text) parts.push(text);
      } else {
        const caption = str('caption') || str('title') || block.fallback_text || `[${block.block_type}]`;
        parts.push(caption);
      }
    } catch {
      if (block.fallback_text) parts.push(block.fallback_text);
    }
  }
  return parts.join('\n\n');
}

/** Puts the scene on one sheet, ready for `printReaderArticle`. Remove it after printing. */
export function mountPrintScene(scene: Scene, docId: number | undefined): HTMLElement {
  const root = document.createElement('div');
  root.className = 'ov-canvas-print';
  root.setAttribute('data-ov-print-root', '');
  if (docId !== undefined) root.dataset.ovPrintDoc = String(docId);
  const page = document.createElement('style');
  page.textContent = `@page { size: ${scene.width > scene.height ? 'landscape' : 'portrait'}; margin: 10mm; }`;
  scene.svg.removeAttribute('width');
  scene.svg.removeAttribute('height');
  root.append(page, scene.svg);
  document.body.appendChild(root);
  return root;
}
