export interface ImageDimensions {
  w: number;
  h: number;
}

const MAX_DIM = 32768;
const INITIAL_MAX_W = 480;
const INITIAL_MAX_H = 420;
const INITIAL_MIN_W = 120;
const INITIAL_MIN_H = 80;
const FALLBACK_BOX: ImageDimensions = { w: 360, h: 240 };

function isValidDims(w: number, h: number): boolean {
  return (
    Number.isFinite(w) &&
    Number.isFinite(h) &&
    w > 0 &&
    h > 0 &&
    w <= MAX_DIM &&
    h <= MAX_DIM
  );
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0;
}

function readU24LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)) >>> 0;
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function readI32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! |
    (bytes[offset + 1]! << 8) |
    (bytes[offset + 2]! << 16) |
    (bytes[offset + 3]! << 24)
  );
}

function matchAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Synchronously probes intrinsic pixel dimensions from common raster image
 * container headers (PNG, GIF, BMP, WebP, JPEG) without allocating bitmaps.
 */
export function probeImageDimensionsFromBytes(
  bytes: Uint8Array,
  _mime?: string,
): ImageDimensions | null {
  if (bytes.length < 10) return null;

  // PNG: 8-byte signature + IHDR chunk (width u32be at 16, height u32be at 20).
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    matchAscii(bytes, 12, 'IHDR')
  ) {
    const w = readU32BE(bytes, 16);
    const h = readU32BE(bytes, 20);
    return isValidDims(w, h) ? { w, h } : null;
  }

  // GIF: GIF87a / GIF89a (width u16le at 6, height u16le at 8).
  if (matchAscii(bytes, 0, 'GIF87a') || matchAscii(bytes, 0, 'GIF89a')) {
    const w = readU16LE(bytes, 6);
    const h = readU16LE(bytes, 8);
    return isValidDims(w, h) ? { w, h } : null;
  }

  // BMP: 'BM' (width i32le at 18, height i32le at 22; top-down BMPs use negative height).
  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const w = readI32LE(bytes, 18);
    const h = Math.abs(readI32LE(bytes, 22));
    return isValidDims(w, h) ? { w, h } : null;
  }

  // WebP: RIFF....WEBP followed by VP8X / VP8L / 'VP8 ' chunk.
  if (bytes.length >= 30 && matchAscii(bytes, 0, 'RIFF') && matchAscii(bytes, 8, 'WEBP')) {
    if (matchAscii(bytes, 12, 'VP8X')) {
      const w = readU24LE(bytes, 24) + 1;
      const h = readU24LE(bytes, 27) + 1;
      return isValidDims(w, h) ? { w, h } : null;
    }
    if (matchAscii(bytes, 12, 'VP8L') && bytes[20] === 0x2f) {
      const b0 = bytes[21]!;
      const b1 = bytes[22]!;
      const b2 = bytes[23]!;
      const b3 = bytes[24]!;
      const w = 1 + (((b1 & 0x3f) << 8) | b0);
      const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return isValidDims(w, h) ? { w, h } : null;
    }
    if (matchAscii(bytes, 12, 'VP8 ') && bytes.length >= 30) {
      const w = readU16LE(bytes, 26) & 0x3fff;
      const h = readU16LE(bytes, 28) & 0x3fff;
      return isValidDims(w, h) ? { w, h } : null;
    }
  }

  // JPEG: SOI (FF D8), then walk markers to SOF0/SOF1/SOF2 (C0/C1/C2).
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < bytes.length && bytes[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= bytes.length) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 2 > bytes.length) break;
      const segmentLen = readU16BE(bytes, offset);
      if (segmentLen < 2 || offset + segmentLen > bytes.length) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (offset + 7 > bytes.length) break;
        const h = readU16BE(bytes, offset + 3);
        const w = readU16BE(bytes, offset + 5);
        return isValidDims(w, h) ? { w, h } : null;
      }
      if (marker === 0xda) break;
      offset += segmentLen;
    }
  }

  return null;
}

/**
 * Probes image dimensions synchronously via header parsing first, falling back
 * to `createImageBitmap` when available.
 */
export async function probeImageDimensions(
  bytes: Uint8Array,
  mime: string,
): Promise<ImageDimensions | null> {
  const sync = probeImageDimensionsFromBytes(bytes, mime);
  if (sync) return sync;

  if (typeof createImageBitmap === 'function') {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy], { type: mime || 'image/png' });
      const bitmap = await createImageBitmap(blob);
      const dims = isValidDims(bitmap.width, bitmap.height)
        ? { w: bitmap.width, h: bitmap.height }
        : null;
      bitmap.close?.();
      return dims;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Computes a comfortable initial canvas box preserving natural aspect ratio.
 * Small images stay crisp at 1:1 (only nudged up when tiny), while large
 * images scale down within 480x420.
 */
export function fitImageInitialBox(natW: number, natH: number): ImageDimensions {
  if (!isValidDims(natW, natH)) {
    return { ...FALLBACK_BOX };
  }
  const downScale = Math.min(1, INITIAL_MAX_W / natW, INITIAL_MAX_H / natH);
  let w = natW * downScale;
  let h = natH * downScale;

  if (w < INITIAL_MIN_W && h < INITIAL_MIN_H) {
    const upScale = Math.min(
      INITIAL_MAX_W / natW,
      INITIAL_MAX_H / natH,
      Math.max(INITIAL_MIN_W / natW, INITIAL_MIN_H / natH),
    );
    w = natW * upScale;
    h = natH * upScale;
  }

  return {
    w: Math.max(64, Math.round(w)),
    h: Math.max(48, Math.round(h)),
  };
}
