import type { PdfRenderCrop, PdfRenderPriority } from '../types/pdf';
import { safeDecodeURIComponent } from '../utils/resourceUri';
import { isWindowsWebViewOrigin } from './transport';

const ASSET_SESSION_NONCE = Date.now().toString(36);

export function buildImageAssetUrl(docId: number, assetPath: string): string {
  const normalized = assetPath.replace(/^\/+/, '');
  if (isWindowsWebViewOrigin()) {
    return `http://omniview-asset.localhost/image/${docId}/${normalized}`;
  }
  return `omniview-asset://localhost/image/${docId}/${normalized}`;
}

export interface PdfPageAssetOptions {
  rotation?: number;
  crop?: PdfRenderCrop | null;
  priority?: PdfRenderPriority;
  lossless?: boolean;
  /** `region-copy` opts into strict backend permission/budget enforcement. */
  purpose?: 'region-copy';
}

export function buildPdfPageAssetUrl(
  docId: number,
  pageIndex: number,
  scale: number,
  requestId = 0,
  options?: PdfPageAssetOptions,
): string {
  const params: string[] = [`scale=${scale.toFixed(2)}`];
  const rot = options?.rotation ? ((options.rotation % 360) + 360) % 360 : 0;
  if (rot !== 0) {
    params.push(`rot=${rot}`);
  }
  if (options?.crop) {
    const c = options.crop;
    params.push(
      `cx=${c.x.toFixed(4)}`,
      `cy=${c.y.toFixed(4)}`,
      `cw=${c.w.toFixed(4)}`,
      `ch=${c.h.toFixed(4)}`,
    );
  }
  if (options?.priority && options.priority !== 'high') {
    params.push(`pri=${options.priority}`);
  }
  if (options?.lossless) {
    params.push('lossless=1');
  }
  if (options?.purpose) {
    params.push(`purpose=${options.purpose}`);
  }
  if (requestId > 0) {
    params.push(`req=${requestId}`);
  }
  params.push(`s=${ASSET_SESSION_NONCE}`);
  const q = params.join('&');
  if (isWindowsWebViewOrigin()) {
    return `http://omniview-asset.localhost/pdf/${docId}/page/${pageIndex}?${q}`;
  }
  return `omniview-asset://localhost/pdf/${docId}/page/${pageIndex}?${q}`;
}

export function buildOfficeMediaAssetUrl(docId: number, mediaId: string): string {
  const safeId = encodeURIComponent(mediaId);
  const query = `s=${ASSET_SESSION_NONCE}`;
  if (isWindowsWebViewOrigin()) {
    return `http://omniview-asset.localhost/office/${docId}/media/${safeId}?${query}`;
  }
  return `omniview-asset://localhost/office/${docId}/media/${safeId}?${query}`;
}

/**
 * Rendered, sanitized DOCX HTML of an Office document, served as raw bytes by the engine (never JSON IPC).
 */
export function buildOfficeDocxHtmlUrl(docId: number, requestId = 0): string {
  const params = [`s=${ASSET_SESSION_NONCE}`];
  if (requestId > 0) {
    params.push(`req=${requestId}`);
  }
  const query = `?${params.join('&')}`;
  if (isWindowsWebViewOrigin()) {
    return `http://omniview-asset.localhost/office/${docId}/docx-html${query}`;
  }
  return `omniview-asset://localhost/office/${docId}/docx-html${query}`;
}

/**
 * Rendered Markdown HTML of a text document, served as raw bytes by the engine (never JSON IPC).
 * A non-zero `requestId` registers the render as cancellable through `requestCancel`.
 */
export function buildMarkdownHtmlUrl(docId: number, requestId = 0): string {
  const query = requestId > 0 ? `?req=${requestId}` : '';
  if (isWindowsWebViewOrigin()) {
    return `http://omniview-asset.localhost/text/${docId}/md-html${query}`;
  }
  return `omniview-asset://localhost/text/${docId}/md-html${query}`;
}

export function buildCsvWindowUrl(docId: number, assetId: string): string {
  const origin = isWindowsWebViewOrigin() ? 'http://omniview-asset.localhost' : 'omniview-asset://localhost';
  return `${origin}/text/${docId}/csv-window/${encodeURIComponent(assetId)}`;
}

/** Original bytes of any open text document. The route keeps its first name, `md-source`. */
export function buildTextSourceUrl(docId: number, size: number, offset: number, length: number): string {
  const origin = isWindowsWebViewOrigin() ? 'http://omniview-asset.localhost' : 'omniview-asset://localhost';
  return `${origin}/text/${docId}/md-source/${size}/${offset}/${length}`;
}

/** Read-only diff window body (TXT-04), raw bytes like the CSV window. */
export function buildDiffWindowUrl(docId: number, assetId: string): string {
  const origin = isWindowsWebViewOrigin() ? 'http://omniview-asset.localhost' : 'omniview-asset://localhost';
  return `${origin}/text/${docId}/diff-window/${encodeURIComponent(assetId)}`;
}

/**
 * Asset URL of a local Markdown image, given as the renderer wrote it (`omniview-md-rel://…`).
 * The renderer puts parent folders first (`../../img/a.png`); URL parsers would drop `..` from
 * the path, so the count travels as `?up=N` and the engine climbs (bounded by the drive root).
 */
export function buildMarkdownLocalImageUrl(docId: number, relPath: string): string {
  const segments = relPath
    .replace(/^omniview-md-rel:\/\//i, '')
    .replace(/^\/+/, '')
    .split('/');
  let up = 0;
  while (up < segments.length && segments[up] === '..') up += 1;
  // Re-encode each segment; malformed escapes such as `100%.png` are kept literally (as `%25`).
  const encodedPath = segments
    .slice(up)
    .map((seg) => encodeURIComponent(safeDecodeURIComponent(seg)))
    .join('/');
  const query = up > 0 ? `?up=${up}` : '';
  if (isWindowsWebViewOrigin()) {
    return `http://omniview-asset.localhost/md-img/${docId}/${encodedPath}${query}`;
  }
  return `omniview-asset://localhost/md-img/${docId}/${encodedPath}${query}`;
}

/**
 * Proxies an explicitly user-approved `https://` Markdown image through the shell's WinHTTP
 * protocol handler so remote origins stay out of CSP (`img-src`) with zero cookies/referer.
 */
export function buildMarkdownRemoteImageProxyUrl(docId: number, remoteUrl: string): string {
  const query = `doc_id=${encodeURIComponent(String(docId))}&url=${encodeURIComponent(remoteUrl)}`;
  if (isWindowsWebViewOrigin()) {
    return `http://omniview-asset.localhost/remote-img?${query}`;
  }
  return `omniview-asset://localhost/remote-img?${query}`;
}

function epubOrigin(docId: number): string {
  return isWindowsWebViewOrigin()
    ? `http://omniview-epub.localhost/${docId}/`
    : `omniview-epub://localhost/${docId}/`;
}

export function rewriteEpubResourceUrls(html: string, docId: number): string {
  return html.replaceAll('omniview-epub://res/', epubOrigin(docId));
}

/**
 * Content-Security-Policy source that admits the resources of book `docId` in its frames
 * (ADR-006): the book's own path on the protocol origin where that origin is a host (Windows),
 * the protocol scheme elsewhere.
 */
export function epubResourceCspSource(docId: number): string {
  return isWindowsWebViewOrigin() ? epubOrigin(docId) : 'omniview-epub:';
}

export type EpubChapterPart = 'body' | 'css';

/**
 * Processed body HTML or publisher CSS of the chapter at `href` (its archive path), served as
 * raw bytes by the engine instead of JSON IPC (ADR-006). Path segments are percent-encoded; the
 * engine decodes them the same way as resource paths.
 */
export function buildEpubChapterPartUrl(docId: number, href: string, part: EpubChapterPart): string {
  const encodedPath = href
    .replace(/^\/+/, '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${epubOrigin(docId)}${encodedPath}?ov=${part}`;
}

/**
 * In-package resource (e.g. a SMIL narration track, EPUB-05) on the epub protocol.
 * The session nonce lets the shell cache it privately; Range seeking is handled
 * by the protocol handler.
 */
export function buildEpubResourceUrl(docId: number, href: string): string {
  const encodedPath = href
    .replace(/^\/+/, '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${epubOrigin(docId)}${encodedPath}?s=${ASSET_SESSION_NONCE}`;
}

/**
 * EXP-13 explorer thumbnail: opaque snapshot-constrained route
 * (snapshot id + stable item index + session nonce). No doc_id and no
 * file URI ever appear in the URL; the engine resolves the item inside
 * the live snapshot and refuses cloud placeholders without recalling them.
 */
export function buildExplorerThumbUrl(snapshotId: number, itemIndex: number): string {
  const origin = isWindowsWebViewOrigin() ? 'http://omniview-asset.localhost' : 'omniview-asset://localhost';
  return `${origin}/explorer-thumb/${snapshotId}/${itemIndex}?s=${ASSET_SESSION_NONCE}`;
}

/**
 * P2-07 notes media/image asset route supporting HTTP 206 Byte-Range streaming
 * for managed BLAKE3 CAS objects and linked local audio/video files.
 */
export function buildNotesAssetUrl(
  pageId: string,
  attId: string,
  bust?: string | number,
): string {
  const origin = isWindowsWebViewOrigin()
    ? 'http://omniview-asset.localhost'
    : 'omniview-asset://localhost';
  const suffix = bust !== undefined ? `&v=${encodeURIComponent(String(bust))}` : '';
  return `${origin}/notes/${encodeURIComponent(pageId)}/att/${encodeURIComponent(attId)}?s=${ASSET_SESSION_NONCE}${suffix}`;
}
