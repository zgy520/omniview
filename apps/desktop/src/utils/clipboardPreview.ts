export const MAX_EPHEMERAL_TEXT_BYTES = 8 * 1024 * 1024;
export const MAX_EPHEMERAL_IMAGE_BYTES = 16 * 1024 * 1024;

/** Reject oversized text without allocating an unbounded UTF-8 copy. */
export function encodeClipboardText(text: string): Uint8Array | null {
  if (text.length > MAX_EPHEMERAL_TEXT_BYTES) return null;
  const encoder = new TextEncoder();
  if (text.length * 3 <= MAX_EPHEMERAL_TEXT_BYTES) return encoder.encode(text);
  const buffer = new Uint8Array(MAX_EPHEMERAL_TEXT_BYTES);
  const { read, written } = encoder.encodeInto(text, buffer);
  return read === text.length ? buffer.subarray(0, written) : null;
}

const IMAGE_EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
};

export function isEphemeralUri(uri: string): boolean {
  return uri.toLowerCase().startsWith('memory://');
}

export function isSyntheticViewUri(uri: string): boolean {
  const lower = uri.toLowerCase();
  return lower.startsWith('draft://') || lower.startsWith('note://');
}

/** True for in-memory ephemeral previews and synthetic workspace views (`draft://`, `note://`). */
export function isNonFileResourceUri(uri: string): boolean {
  return isEphemeralUri(uri) || isSyntheticViewUri(uri);
}

export function isEditablePasteTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest(
    '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="dialog"], [role="textbox"]',
  ));
}

export function imageFilenameForMime(mime: string): string | null {
  const ext = IMAGE_EXT_BY_MIME[mime.toLowerCase().trim()];
  return ext ? `clipboard.${ext}` : null;
}

/**
 * Classifies pasted plain text into a safe virtual filename so the engine's
 * existing sniffers select the matching read-only viewer (JSON / XML / Log / Text).
 */
export function detectTextPreviewFilename(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return 'clipboard.txt';

  // JSON check (fast boundary gate before JSON.parse).
  if (
    trimmed.length <= 2 * 1024 * 1024 &&
    ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']')))
  ) {
    try {
      JSON.parse(trimmed);
      return 'clipboard.json';
    } catch {
      // Fall through to XML / log / plain text.
    }
  }

  // XML check.
  if (
    trimmed.startsWith('<?xml') ||
    /^<[A-Za-z_][\w:.-]*[\s>]/.test(trimmed) && /<\/[A-Za-z_][\w:.-]*>\s*$/.test(trimmed)
  ) {
    return 'clipboard.xml';
  }

  // Log check: ISO timestamp + common log severity token.
  if (
    /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(trimmed.slice(0, 2048)) &&
    /\b(ERROR|WARN|WARNING|INFO|DEBUG|TRACE|FATAL)\b/.test(trimmed.slice(0, 2048))
  ) {
    return 'clipboard.log';
  }

  return 'clipboard.txt';
}

/**
 * Packs an ephemeral resource request into a single raw binary frame:
 * `[u32_le header_len][utf8_json_header][raw_payload_bytes]` (zero JSON Base64).
 */
export function encodeEphemeralPayload(
  name: string,
  bytes: Uint8Array,
  isImage: boolean,
): Uint8Array {
  const headerBytes = new TextEncoder().encode(JSON.stringify({ name, is_image: isImage }));
  const frame = new Uint8Array(4 + headerBytes.byteLength + bytes.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint32(0, headerBytes.byteLength, true);
  frame.set(headerBytes, 4);
  frame.set(bytes, 4 + headerBytes.byteLength);
  return frame;
}
