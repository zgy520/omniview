import { describe, expect, it } from 'vitest';
import {
  detectTextPreviewFilename,
  encodeClipboardText,
  MAX_EPHEMERAL_TEXT_BYTES,
  encodeEphemeralPayload,
  imageFilenameForMime,
  isEditablePasteTarget,
  isEphemeralUri,
} from '../utils/clipboardPreview';

describe('clipboardPreview (OPEN-02 / ADR-013)', () => {
  it('classifies JSON, XML, log, plain text, and image clipboard payloads', () => {
    expect(detectTextPreviewFilename('{"ok": true, "n": 1}')).toBe('clipboard.json');
    expect(detectTextPreviewFilename('[1, 2, 3]')).toBe('clipboard.json');
    expect(detectTextPreviewFilename('<?xml version="1.0"?><root/>')).toBe('clipboard.xml');
    expect(detectTextPreviewFilename('<config><a/></config>')).toBe('clipboard.xml');
    expect(
      detectTextPreviewFilename('2026-12-19T12:00:00Z ERROR failed to connect'),
    ).toBe('clipboard.log');
    expect(detectTextPreviewFilename('plain notes line 1\nline 2')).toBe('clipboard.txt');

    expect(imageFilenameForMime('image/png')).toBe('clipboard.png');
    expect(imageFilenameForMime('image/jpeg')).toBe('clipboard.jpg');
    expect(imageFilenameForMime('image/webp')).toBe('clipboard.webp');
    expect(imageFilenameForMime('image/bmp')).toBe('clipboard.bmp');
    expect(imageFilenameForMime('application/octet-stream')).toBeNull();
  });

  it('never hijacks paste inside inputs, textareas, dialogs, or contenteditable targets', () => {
    const input = document.createElement('input');
    const textarea = document.createElement('textarea');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const inner = document.createElement('div');
    dialog.appendChild(inner);
    const plain = document.createElement('div');

    expect(isEditablePasteTarget(input)).toBe(true);
    expect(isEditablePasteTarget(textarea)).toBe(true);
    expect(isEditablePasteTarget(editable)).toBe(true);
    expect(isEditablePasteTarget(inner)).toBe(true);
    expect(isEditablePasteTarget(plain)).toBe(false);
    expect(isEphemeralUri('memory://ephemeral/abc/clipboard.txt')).toBe(true);
    expect(isEphemeralUri('file:///D:/a.txt')).toBe(false);
  });

  it('checks the exact UTF-8 budget without splitting multibyte characters', () => {
    const limit = MAX_EPHEMERAL_TEXT_BYTES;
    expect(encodeClipboardText('abc')?.byteLength).toBe(3);
    expect(encodeClipboardText('x'.repeat(limit + 1))).toBeNull();
    expect(encodeClipboardText('x'.repeat(limit - 3) + '文')?.byteLength).toBe(limit);
    expect(encodeClipboardText('x'.repeat(limit - 3) + '😀')).toBeNull();
    expect(encodeClipboardText('文'.repeat(Math.ceil(limit / 3)))).toBeNull();
  });

  it('leaves nested plaintext-only and implicit editing hosts alone', () => {
    for (const mode of ['', 'plaintext-only']) {
      const host = document.createElement('div');
      host.setAttribute('contenteditable', mode);
      const child = host.appendChild(document.createElement('span'));
      expect(isEditablePasteTarget(child)).toBe(true);
    }
  });

  it('encodes raw binary frame without Base64 overhead', () => {
    const raw = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const frame = encodeEphemeralPayload('clipboard.png', raw, true);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const headerLen = view.getUint32(0, true);
    const header = JSON.parse(new TextDecoder().decode(frame.slice(4, 4 + headerLen)));
    expect(header).toEqual({ name: 'clipboard.png', is_image: true });
    expect(Array.from(frame.slice(4 + headerLen))).toEqual(Array.from(raw));
  });
});
