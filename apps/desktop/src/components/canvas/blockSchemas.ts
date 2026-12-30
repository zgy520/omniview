import type { NotesAttachmentMode } from '../../generated/core';
import { utf8ByteLength } from '../../utils/utf8';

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

export type StrokeStyle = 'solid' | 'dashed' | 'dotted';
export const STROKE_STYLES: readonly StrokeStyle[] = ['solid', 'dashed', 'dotted'];

export type TextBorderStyle = 'none' | StrokeStyle;
export const TEXT_BORDER_STYLES: readonly TextBorderStyle[] = ['none', 'solid', 'dashed', 'dotted'];

export type StrokeWidthPreset = 'thin' | 'medium' | 'thick';
export const STROKE_WIDTHS: readonly StrokeWidthPreset[] = ['thin', 'medium', 'thick'];

export type CornerStyle = 'sharp' | 'rounded';
export const CORNER_STYLES: readonly CornerStyle[] = ['sharp', 'rounded'];

export function readStrokeStyle(raw: unknown, fallbackDashed = false): StrokeStyle {
  if (raw === 'solid' || raw === 'dashed' || raw === 'dotted') return raw;
  return fallbackDashed ? 'dashed' : 'solid';
}

export function readTextBorderStyle(raw: unknown): TextBorderStyle {
  if (raw === 'none' || raw === 'solid' || raw === 'dashed' || raw === 'dotted') return raw;
  return 'none';
}

export function readStrokeWidth(raw: unknown, fallbackThick = false): StrokeWidthPreset {
  if (raw === 'thin' || raw === 'medium' || raw === 'thick') return raw;
  return fallbackThick ? 'thick' : 'thin';
}

export function readCornerStyle(raw: unknown): CornerStyle {
  return raw === 'sharp' ? 'sharp' : 'rounded';
}

export function strokeWidthToPx(preset: StrokeWidthPreset, base: 'default' | 'line' = 'default'): number {
  if (preset === 'medium') return base === 'line' ? 2.75 : 2.5;
  if (preset === 'thick') return base === 'line' ? 4.25 : 4;
  return base === 'line' ? 1.75 : 1.5;
}

export function svgDashArray(style: StrokeStyle, widthPx: number): string | undefined {
  if (style === 'dashed') return `${Math.round(widthPx * 4.5)} ${Math.round(widthPx * 3)}`;
  if (style === 'dotted') return `0.5 ${Math.round(widthPx * 2.6)}`;
  return undefined;
}

export interface TextBlockPayload {
  text: string;
  bg?: TextCardBg;
  fontFamily?: TextFontFamily;
  fontSize?: number;
  textAlign?: TextAlignKind;
  verticalAlign?: TextVerticalAlignKind;
  borderStyle?: TextBorderStyle;
  borderColor?: TextColorValue;
  borderWidth?: StrokeWidthPreset;
  cornerStyle?: CornerStyle;
}

/** The part of a picture that is shown, as fractions of the whole. */
export interface ImageCrop {
  x: number;
  y: number;
  w: number;
  h: number;
}

function readCrop(raw: unknown): ImageCrop | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { x, y, w, h } = raw as Record<string, unknown>;
  const values = [x, y, w, h];
  if (!values.every((v): v is number => typeof v === 'number' && Number.isFinite(v))) return undefined;
  const crop = { x: values[0]!, y: values[1]!, w: values[2]!, h: values[3]! };
  const inside =
    crop.x >= 0 && crop.y >= 0 && crop.w > 0 && crop.h > 0 &&
    crop.x + crop.w <= 1.0001 && crop.y + crop.h <= 1.0001;
  return inside ? crop : undefined;
}

/** Width divided by height of the picture as shown, after cropping. Null while unknown. */
export function shownImageAspect(image: ImageBlockPayload): number | null {
  if (!image.naturalWidth || !image.naturalHeight) return null;
  const { w, h } = image.crop ?? { w: 1, h: 1 };
  const aspect = (image.naturalWidth * w) / (image.naturalHeight * h);
  // Without a crop the box keeps the shape of the unturned picture.
  return image.crop && (image.rotation === 90 || image.rotation === 270) ? 1 / aspect : aspect;
}

export interface ImageBlockPayload {
  attachmentId: string;
  mime: string;
  crop?: ImageCrop;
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
  /** A small picture of the source, stored in the notes library. */
  attachmentId?: string;
  sourceMissing?: boolean;
}

export type EdgeCurveKind = 'bezier' | 'straight' | 'step';

export type EdgeArrows = 'none' | 'end' | 'both';

/** Added fields are optional: a connector without them looks as it always did. */
export interface EdgeStylePayload {
  curve?: EdgeCurveKind;
  arrows?: EdgeArrows;
  color?: TextColorValue;
  strokeStyle?: StrokeStyle;
  strokeWidth?: StrokeWidthPreset;
  dashed?: boolean;
  thick?: boolean;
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
  return {
    text,
    bg,
    fontFamily,
    fontSize,
    textAlign,
    verticalAlign,
    borderStyle: readTextBorderStyle(obj.borderStyle),
    borderColor: readCanvasColor(obj.borderColor),
    borderWidth: readStrokeWidth(obj.borderWidth),
    cornerStyle: readCornerStyle(obj.cornerStyle),
  };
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
  const crop = readCrop(obj.crop);
  return {
    attachmentId: obj.attachmentId,
    ...(crop ? { crop } : {}),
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
    ...(typeof obj.attachmentId === 'string' && obj.attachmentId ? { attachmentId: obj.attachmentId } : {}),
    sourceMissing: Boolean(obj.sourceMissing),
  };
}

export function parseEdgeStyle(raw: string): EdgeStylePayload {
  const obj = safeJsonParse<Partial<EdgeStylePayload>>(raw, {});
  const curve: EdgeCurveKind =
    obj.curve === 'straight' || obj.curve === 'step' ? obj.curve : 'bezier';
  const arrows: EdgeArrows = obj.arrows === 'none' || obj.arrows === 'both' ? obj.arrows : 'end';
  const strokeStyle = readStrokeStyle(obj.strokeStyle, obj.dashed === true);
  const strokeWidth = readStrokeWidth(obj.strokeWidth, obj.thick === true);
  return {
    curve,
    arrows,
    color: readCanvasColor(obj.color),
    strokeStyle,
    strokeWidth,
    dashed: strokeStyle === 'dashed',
    thick: strokeWidth === 'thick',
  };
}

/** Applies a change to stored JSON and keeps the fields this version does not know. */
export function patchJson(raw: string, patch: Record<string, unknown>): string {
  return JSON.stringify({ ...safeJsonParse<Record<string, unknown>>(raw, {}), ...patch });
}

export function readCanvasColor(value: unknown): TextColorValue {
  return ((typeof value === 'string' && normalizeTextColorValue(value)) ||
    'default') as TextColorValue;
}

/** CSS color of a frame, shape or connector. Named colors follow the light or dark theme. */
export function canvasColor(value: TextColorValue, fallback: string): string {
  if (value === 'default') return fallback;
  return value.startsWith('#') ? value : `var(--ov-tc-${value})`;
}

export function canvasTint(value: TextColorValue, percent: number): string {
  return `color-mix(in srgb, ${canvasColor(value, 'var(--ov-muted)')} ${percent}%, transparent)`;
}

export interface FramePayload {
  title: string;
  color: TextColorValue;
  strokeStyle: StrokeStyle;
  strokeWidth: StrokeWidthPreset;
  cornerStyle: CornerStyle;
  filled: boolean;
}

export type ShapeKind =
  | 'rect'
  | 'pill'
  | 'ellipse'
  | 'diamond'
  | 'triangle'
  | 'parallelogram'
  | 'line'
  | 'arrow'
  | 'double_arrow';
export const SHAPE_KINDS: readonly ShapeKind[] = [
  'rect',
  'pill',
  'ellipse',
  'diamond',
  'triangle',
  'parallelogram',
  'line',
  'arrow',
  'double_arrow',
];

export function isLineShape(kind: ShapeKind): boolean {
  return kind === 'line' || kind === 'arrow' || kind === 'double_arrow';
}

export interface ShapePayload {
  kind: ShapeKind;
  text: string;
  color: TextColorValue;
  filled: boolean;
  strokeStyle: StrokeStyle;
  strokeWidth: StrokeWidthPreset;
  cornerStyle: CornerStyle;
  /** Ends of a line as fractions of the block's box, so resizing the box scales the line. */
  from: { x: number; y: number };
  to: { x: number; y: number };
}

function readFraction(raw: unknown, fallback: { x: number; y: number }): { x: number; y: number } {
  if (!raw || typeof raw !== 'object') return fallback;
  const { x, y } = raw as Record<string, unknown>;
  if (typeof x !== 'number' || typeof y !== 'number') return fallback;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return fallback;
  return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
}

export function parseShapePayload(raw: string): ShapePayload {
  const obj = safeJsonParse<Record<string, unknown>>(raw, {});
  return {
    kind: SHAPE_KINDS.find((k) => k === obj.kind) ?? 'rect',
    text: typeof obj.text === 'string' ? obj.text : '',
    color: readCanvasColor(obj.color),
    filled: obj.filled === true,
    strokeStyle: readStrokeStyle(obj.strokeStyle),
    strokeWidth: readStrokeWidth(obj.strokeWidth),
    cornerStyle: readCornerStyle(obj.cornerStyle),
    from: readFraction(obj.from, { x: 0, y: 0.5 }),
    to: readFraction(obj.to, { x: 1, y: 0.5 }),
  };
}

// Matches omniview_core::MAX_CANVAS_PAYLOAD_BYTES. The stored JSON includes escaping.
export const MAX_CANVAS_PAYLOAD_BYTES = 512 * 1024;
export function fitsCanvasPayload(json: string): boolean {
  // A UTF-16 unit never contributes more than three UTF-8 bytes.
  return json.length * 3 <= MAX_CANVAS_PAYLOAD_BYTES ||
    (json.length <= MAX_CANVAS_PAYLOAD_BYTES && utf8ByteLength(json) <= MAX_CANVAS_PAYLOAD_BYTES);
}

export const MAX_TABLE_ROWS = 200;
export const MAX_TABLE_COLS = 26;

export interface TablePayload {
  /** Always rectangular, with at least one cell. The first row is the header. */
  rows: string[][];
}

export function parseTablePayload(raw: string): TablePayload {
  const obj = safeJsonParse<Record<string, unknown>>(raw, {});
  const source = Array.isArray(obj.rows) ? obj.rows.filter(Array.isArray) : [];
  return { rows: rectangular(source as unknown[][]) };
}

/** Evens out row lengths and drops what exceeds the size limits. */
export function rectangular(source: readonly (readonly unknown[])[]): string[][] {
  const kept = source.slice(0, MAX_TABLE_ROWS);
  const cols = Math.min(MAX_TABLE_COLS, Math.max(1, ...kept.map((r) => r.length)));
  const rows = kept.map((row) =>
    Array.from({ length: cols }, (_, i) => (typeof row[i] === 'string' ? (row[i] as string) : '')),
  );
  return rows.length > 0 ? rows : [Array.from({ length: cols }, () => '')];
}

export function parseFramePayload(raw: string): FramePayload {
  const obj = safeJsonParse<Record<string, unknown>>(raw, {});
  return {
    title: typeof obj.title === 'string' ? obj.title : '',
    color: readCanvasColor(obj.color),
    strokeStyle: readStrokeStyle(obj.strokeStyle),
    strokeWidth: readStrokeWidth(obj.strokeWidth),
    cornerStyle: readCornerStyle(obj.cornerStyle),
    filled: obj.filled !== false,
  };
}

/**
 * Lossless block position lock helper (`payload_json.locked`).
 * Preserves all other fields verbatim so unknown plugin block schemas stay intact.
 */
/**
 * Whether the page holds its own copy of the media, so losing the original changes nothing.
 * The picture on an excerpt card is only a preview: the card still needs its source.
 */
export function hasManagedCopy(block: { block_type: string; payload_json: string; attachment_ids: string[] }): boolean {
  if (block.attachment_ids.length === 0 || block.block_type === 'doc_ref') return false;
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
