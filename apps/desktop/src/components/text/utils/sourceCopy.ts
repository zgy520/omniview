import type { TextDocumentInfo } from '../../../types/engine';
import { buildTextSourceUrl } from '../../../services/assets';
import { notifyBlockedSourceFromResponse } from '../../../services/externalChangeRegistry';

export interface SourceCursor {
  line: number;
  byte: number; // Start of the displayed line (or the decoded search fragment).
  offset: number; // UTF-16 units into that fragment, just like a DOM text offset.
}

export type CopyRange = 'all' | { anchor: SourceCursor; focus: SourceCursor };

export function orderCursors(a: SourceCursor, b: SourceCursor): number {
  return a.line - b.line || a.byte - b.byte || a.offset - b.offset;
}

/** The clipboard holds the text in memory, so a multi-gigabyte log must be refused up front. */
export const MAX_SOURCE_COPY_BYTES = 64 * 1024 * 1024;

export function sourceCopyBytes(info: TextDocumentInfo, range: CopyRange): number {
  return range === 'all' ? info.file_size : Math.abs(range.anchor.byte - range.focus.byte);
}

/** Fetch only on copy. A new decoder at each endpoint's byte base preserves the
 * same column origin as the displayed line. Never infer source bytes by re-encoding DOM text. */
export async function readSourceCopy(docId: number, info: TextDocumentInfo, range: CopyRange, signal: AbortSignal): Promise<Blob> {
  const size = info.file_size;
  const parts: Blob[] = [];
  let revision: bigint | undefined;
  const append = async (base: number, limit: number, skip: number, takeUntil = Infinity) => {
    let units = 0;
    const decoder = new TextDecoder(info.encoding, { ignoreBOM: base !== 0 });
    for (let pos = base; pos < limit && units < takeUntil;) {
      const length = Math.min(limit - pos, 256 * 1024, (takeUntil - units) * 4 + 8);
      const res = await fetch(buildTextSourceUrl(docId, size, pos, length), { cache: 'no-store', signal });
      if (!res.ok) {
        notifyBlockedSourceFromResponse(docId, res, signal);
        throw new Error('source_copy_read');
      }
      const frame = await res.arrayBuffer();
      signal.throwIfAborted();
      if (frame.byteLength !== length + 8) throw new Error('source_copy_short');
      const rev = new DataView(frame).getBigUint64(0, true);
      if (revision !== undefined && rev !== revision) throw new Error('source_copy_changed');
      revision = rev;
      pos += length;
      const text = decoder.decode(new Uint8Array(frame, 8), { stream: pos < limit });
      if (units + text.length > skip) parts.push(new Blob([text.slice(Math.max(0, skip - units), takeUntil - units)]));
      units += text.length;
    }
    if (units < skip || (Number.isFinite(takeUntil) && units < takeUntil)) throw new Error('source_copy_endpoint');
  };
  if (range === 'all') {
    if (info.gzip && info.gzip !== 'complete') throw new Error('source_copy_incomplete');
    await append(0, size, 0);
  } else {
    const [lo, hi] = orderCursors(range.anchor, range.focus) <= 0
      ? [range.anchor, range.focus] : [range.focus, range.anchor];
    if (lo.byte !== hi.byte) await append(lo.byte, hi.byte, lo.offset);
    await append(hi.byte, size, lo.byte === hi.byte ? lo.offset : 0, hi.offset);
  }
  return new Blob(parts, { type: 'text/plain' });
}
