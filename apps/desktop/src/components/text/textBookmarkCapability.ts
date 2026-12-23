import { engineClient } from '../../services/engineClient';
import type { TextLineSlice } from '../../types/engine';
import type { BookmarkCapability, BookmarkPosition } from '../../viewers/bookmarkCapability';

export function lineBookmark(line: TextLineSlice): BookmarkPosition {
  return { title: '', preview: line.text.slice(0, 120), anchor: { kind: 'text_byte_range', start_byte: line.byte_offset,
    end_byte: line.byte_offset + line.total_line_bytes, line_hint: line.line_number } };
}

export function textBookmarkCapability(docId: number, source: boolean, currentLine: () => number,
  sourceSlice: () => TextLineSlice | undefined, jump: (n: number) => void): BookmarkCapability {
  return {
    async capture() {
      if (source) { const slice = sourceSlice(); return slice ? lineBookmark(slice) : null; }
      const n = currentLine();
      const [line] = await engineClient.textReadLines(docId, [n], 0, 120);
      return line?.line_number === n ? lineBookmark(line) : null;
    },
    reveal({ anchor }) { if (anchor.kind === 'text_byte_range' && anchor.line_hint != null) jump(anchor.line_hint); },
    step(items, direction) {
      const sorted = items.flatMap(item => item.anchor.kind === 'text_byte_range' && item.anchor.line_hint != null
        ? [{ item, line: item.anchor.line_hint }] : []).sort((a, b) => direction * (a.line - b.line));
      const here = currentLine();
      return (sorted.find(b => direction * (b.line - here) > 0) ?? sorted[0])?.item;
    },
  };
}
