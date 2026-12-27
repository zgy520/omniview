import type { NotesAttachmentMode } from '../../generated/core';

export const LARGE_MEDIA_THRESHOLD_BYTES = 25 * 1024 * 1024;
export const MAX_MANAGED_ATTACHMENT_BYTES = 64 * 1024 * 1024;

export type TextCardBgPreset = 'default' | 'yellow' | 'blue' | 'green' | 'rose';
export type TextCardBg = TextCardBgPreset | `#${string}`;
export type TextFontFamily = 'sans' | 'serif' | 'kai' | 'mono';
export type TextColorKey =
  | 'default'
  | 'red'
  | 'orange'
  | 'amber'
  | 'green'
  | 'blue'
  | 'purple'
  | 'gray';

export const TEXT_FONT_FAMILIES: readonly TextFontFamily[] = ['sans', 'serif', 'kai', 'mono'];
export const TEXT_FONT_SIZES = [12, 14, 16, 18, 20, 24, 28] as const;
export const TEXT_COLOR_KEYS: readonly TextColorKey[] = [
  'default',
  'red',
  'orange',
  'amber',
  'green',
  'blue',
  'purple',
  'gray',
];

export type TextColorValue = TextColorKey | `#${string}`;

export const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

export function isHexColor(value: unknown): value is `#${string}` {
  return typeof value === 'string' && HEX_COLOR_RE.test(value);
}

const NAMED_TEXT_COLOR_SET = new Set<string>(['red', 'orange', 'amber', 'green', 'blue', 'purple', 'gray']);

export function isValidTextColorValue(value: string): boolean {
  return value === 'default' || NAMED_TEXT_COLOR_SET.has(value) || HEX_COLOR_RE.test(value);
}

export function normalizeTextColorValue(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === 'default' || NAMED_TEXT_COLOR_SET.has(trimmed)) return trimmed;
  if (HEX_COLOR_RE.test(trimmed)) return trimmed.toLowerCase();
  return null;
}

export const TEXT_FONT_STACKS: Record<TextFontFamily, string> = {
  sans: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", "PingFang SC", sans-serif',
  serif: 'Georgia, "Noto Serif SC", "Source Han Serif SC", "Songti SC", "SimSun", serif',
  kai: '"Kaiti SC", "STKaiti", "KaiTi", "FangSong", "BiauKai", serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Microsoft YaHei UI", monospace',
};

export type TextAlignKind = 'left' | 'center' | 'right' | 'justify';
export type TextVerticalAlignKind = 'top' | 'middle' | 'bottom';

export const TEXT_ALIGN_KINDS: readonly TextAlignKind[] = ['left', 'center', 'right', 'justify'];
export const TEXT_VERTICAL_ALIGN_KINDS: readonly TextVerticalAlignKind[] = ['top', 'middle', 'bottom'];

export interface TextBlockPayload {
  text: string;
  bg?: TextCardBg;
  fontFamily?: TextFontFamily;
  fontSize?: number;
  textAlign?: TextAlignKind;
  verticalAlign?: TextVerticalAlignKind;
}

export interface ImageBlockPayload {
  attachmentId: string;
  mime: string;
  caption?: string;
  rotation?: 0 | 90 | 180 | 270;
  originalUri?: string | null;
  naturalWidth?: number;
  naturalHeight?: number;
  autoSizePending?: boolean;
}

export interface LinkBlockPayload {
  url: string;
  title?: string;
  note?: string;
}

export interface MediaTimestampNote {
  id: string;
  timeMs: number;
  text: string;
}

export interface AudioBlockPayload {
  attachmentId: string;
  title: string;
  mime: string;
  storageMode: NotesAttachmentMode;
  localUri?: string | null;
  sizeBytes?: number;
  timestamps?: MediaTimestampNote[];
  sourceMissing?: boolean;
}

export interface VideoBlockPayload {
  attachmentId: string;
  title: string;
  mime: string;
  storageMode: NotesAttachmentMode;
  localUri?: string | null;
  sizeBytes?: number;
  timestamps?: MediaTimestampNote[];
  sourceMissing?: boolean;
}

export interface FileCardPayload {
  title: string;
  ext: string;
  sizeBytes: number;
  uri: string;
  sourceMissing?: boolean;
}

export interface DocRefPayload {
  title: string;
  sourceUri: string;
  viewerKind?: string;
  excerpt: string;
  lineHint?: number | null;
  sourceMissing?: boolean;
}

export type EdgeCurveKind = 'bezier' | 'straight' | 'step';

export interface EdgeStylePayload {
  curve?: EdgeCurveKind;
}

export type MediaKind = 'image' | 'audio' | 'video' | 'file';

export function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    const parsed = JSON.parse(raw) as T;
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function parseTextPayload(raw: string): TextBlockPayload {
  const obj = safeJsonParse<Partial<TextBlockPayload>>(raw, {});
  const text = typeof obj.text === 'string' ? obj.text : '';
  const bg =
    obj.bg === 'yellow' || obj.bg === 'blue' || obj.bg === 'green' || obj.bg === 'rose'
      ? obj.bg
      : isHexColor(obj.bg) ? obj.bg.toLowerCase() as `#${string}` : 'default';
  const fontFamily: TextFontFamily =
    obj.fontFamily === 'serif' || obj.fontFamily === 'kai' || obj.fontFamily === 'mono'
      ? obj.fontFamily
      : 'sans';
  const fontSize =
    typeof obj.fontSize === 'number' && Number.isFinite(obj.fontSize)
      ? Math.max(12, Math.min(28, Math.round(obj.fontSize)))
      : 14;
  const textAlign: TextAlignKind =
    obj.textAlign === 'center' || obj.textAlign === 'right' || obj.textAlign === 'justify'
      ? obj.textAlign
      : 'left';
  const verticalAlign: TextVerticalAlignKind =
    obj.verticalAlign === 'middle' || obj.verticalAlign === 'bottom'
      ? obj.verticalAlign
      : 'top';
  return { text, bg, fontFamily, fontSize, textAlign, verticalAlign };
}

export function parseImagePayload(raw: string): ImageBlockPayload | null {
  const obj = safeJsonParse<Partial<ImageBlockPayload>>(raw, {});
  if (typeof obj.attachmentId !== 'string' || !obj.attachmentId) return null;
  const rot = obj.rotation;
  const rotation: 0 | 90 | 180 | 270 =
    rot === 90 || rot === 180 || rot === 270 ? rot : 0;
  const naturalWidth =
    typeof obj.naturalWidth === 'number' && Number.isFinite(obj.naturalWidth) && obj.naturalWidth > 0
      ? obj.naturalWidth
      : undefined;
  const naturalHeight =
    typeof obj.naturalHeight === 'number' && Number.isFinite(obj.naturalHeight) && obj.naturalHeight > 0
      ? obj.naturalHeight
      : undefined;
  const autoSizePending =
    typeof obj.autoSizePending === 'boolean' ? obj.autoSizePending : undefined;
  return {
    attachmentId: obj.attachmentId,
    mime: typeof obj.mime === 'string' ? obj.mime : 'image/png',
    caption: typeof obj.caption === 'string' ? obj.caption : '',
    rotation,
    originalUri: typeof obj.originalUri === 'string' ? obj.originalUri : null,
    ...(naturalWidth !== undefined ? { naturalWidth } : {}),
    ...(naturalHeight !== undefined ? { naturalHeight } : {}),
    ...(autoSizePending !== undefined ? { autoSizePending } : {}),
  };
}

export function parseLinkPayload(raw: string): LinkBlockPayload {
  const obj = safeJsonParse<Partial<LinkBlockPayload>>(raw, {});
  return {
    url: typeof obj.url === 'string' ? obj.url : '',
    title: typeof obj.title === 'string' ? obj.title : '',
    note: typeof obj.note === 'string' ? obj.note : '',
  };
}

function normalizeTimestamps(raw: unknown): MediaTimestampNote[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is MediaTimestampNote =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as MediaTimestampNote).id === 'string' &&
        typeof (item as MediaTimestampNote).timeMs === 'number' &&
        Number.isFinite((item as MediaTimestampNote).timeMs) &&
        typeof (item as MediaTimestampNote).text === 'string',
    )
    .sort((a, b) => a.timeMs - b.timeMs);
}

export function parseAudioPayload(raw: string): AudioBlockPayload | null {
  const obj = safeJsonParse<Partial<AudioBlockPayload>>(raw, {});
  if (typeof obj.attachmentId !== 'string' || !obj.attachmentId) return null;
  return {
    attachmentId: obj.attachmentId,
    title: typeof obj.title === 'string' ? obj.title : '',
    mime: typeof obj.mime === 'string' ? obj.mime : 'audio/webm',
    storageMode: obj.storageMode === 'linked' ? 'linked' : 'managed',
    localUri: typeof obj.localUri === 'string' ? obj.localUri : null,
    sizeBytes: typeof obj.sizeBytes === 'number' ? obj.sizeBytes : undefined,
    timestamps: normalizeTimestamps(obj.timestamps),
    sourceMissing: Boolean(obj.sourceMissing),
  };
}

export function parseVideoPayload(raw: string): VideoBlockPayload | null {
  const obj = safeJsonParse<Partial<VideoBlockPayload>>(raw, {});
  if (typeof obj.attachmentId !== 'string' || !obj.attachmentId) return null;
  return {
    attachmentId: obj.attachmentId,
    title: typeof obj.title === 'string' ? obj.title : '',
    mime: typeof obj.mime === 'string' ? obj.mime : 'video/mp4',
    storageMode: obj.storageMode === 'linked' ? 'linked' : 'managed',
    localUri: typeof obj.localUri === 'string' ? obj.localUri : null,
    sizeBytes: typeof obj.sizeBytes === 'number' ? obj.sizeBytes : undefined,
    timestamps: normalizeTimestamps(obj.timestamps),
    sourceMissing: Boolean(obj.sourceMissing),
  };
}

export function parseFileCardPayload(raw: string, fallbackUri?: string | null): FileCardPayload | null {
  const obj = safeJsonParse<Partial<FileCardPayload>>(raw, {});
  const uri = fallbackUri || (typeof obj.uri === 'string' ? obj.uri : '');
  // Cards from a shared archive carry a name but no address.
  if (!uri && !obj.title) return null;
  return {
    title: typeof obj.title === 'string' ? obj.title : '',
    ext: typeof obj.ext === 'string' ? obj.ext : '',
    sizeBytes: typeof obj.sizeBytes === 'number' ? obj.sizeBytes : 0,
    uri,
    sourceMissing: Boolean(obj.sourceMissing),
  };
}

export function parseDocRefPayload(raw: string, fallbackUri?: string | null): DocRefPayload | null {
  const obj = safeJsonParse<Partial<DocRefPayload>>(raw, {});
  const sourceUri = fallbackUri || (typeof obj.sourceUri === 'string' ? obj.sourceUri : '');
  if (!sourceUri && !obj.title && !obj.excerpt) return null;
  return {
    title: typeof obj.title === 'string' ? obj.title : '',
    sourceUri,
    viewerKind: typeof obj.viewerKind === 'string' ? obj.viewerKind : 'doc',
    excerpt: typeof obj.excerpt === 'string' ? obj.excerpt : '',
    lineHint: typeof obj.lineHint === 'number' && Number.isFinite(obj.lineHint) ? obj.lineHint : null,
    sourceMissing: Boolean(obj.sourceMissing),
  };
}

export function parseEdgeStyle(raw: string): EdgeStylePayload {
  const obj = safeJsonParse<Partial<EdgeStylePayload>>(raw, {});
  const curve: EdgeCurveKind =
    obj.curve === 'straight' || obj.curve === 'step' ? obj.curve : 'bezier';
  return { curve };
}

/**
 * Lossless block position lock helper (`payload_json.locked`).
 * Preserves all other fields verbatim so unknown plugin block schemas stay intact.
 */
/** Whether the page holds its own copy of the media, so losing the original changes nothing. */
export function hasManagedCopy(block: { payload_json: string; attachment_ids: string[] }): boolean {
  if (block.attachment_ids.length === 0) return false;
  return safeJsonParse<{ storageMode?: string }>(block.payload_json, {}).storageMode !== 'linked';
}

export function isBlockLocked(payloadJson: string): boolean {
  const obj = safeJsonParse<Record<string, unknown>>(payloadJson, {});
  return obj.locked === true;
}

export function withBlockLocked(payloadJson: string, locked: boolean): string {
  try {
    const parsed = JSON.parse(payloadJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = { ...(parsed as Record<string, unknown>) };
      if (locked) {
        obj.locked = true;
      } else {
        delete obj.locked;
      }
      return JSON.stringify(obj);
    }
  } catch {
    // ignore malformed JSON
  }
  return locked ? JSON.stringify({ locked: true }) : payloadJson;
}

export function isSafeExternalHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function classifyMediaKind(mime: string, name: string): MediaKind {
  const m = mime.toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('video/')) return 'video';
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'bmp', 'avif'].includes(ext)) {
    return 'image';
  }
  if (['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'opus'].includes(ext)) {
    return 'audio';
  }
  if (['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi'].includes(ext)) {
    return 'video';
  }
  return 'file';
}

export function formatTimestampMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => n.toString().padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export function formatByteSize(bytes: number, locale?: string): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const fmt = (n: number, digits: number) =>
    new Intl.NumberFormat(locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(n);
  if (bytes < 1024) return `${fmt(bytes, 0)} B`;
  if (bytes < 1024 * 1024) return `${fmt(bytes / 1024, 1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${fmt(bytes / (1024 * 1024), 1)} MB`;
  return `${fmt(bytes / (1024 * 1024 * 1024), 2)} GB`;
}
