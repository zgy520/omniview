import { StateField, type Text } from '@codemirror/state';
import { utf8ByteLength } from '../../utils/utf8';

function bytesIn(doc: Text, from: number, to: number): number {
  const cursor = doc.iterRange(from, to);
  let bytes = 0;
  while (!cursor.next().done) bytes += utf8ByteLength(cursor.value);
  return bytes;
}

/** UTF-8 size of CodeMirror's LF-normalized text. Retained across tab switches. */
export const editorBytes = StateField.define<number>({
  create: ({ doc }) => bytesIn(doc, 0, doc.length),
  update(bytes, tr) {
    if (!tr.docChanged) return bytes;
    const before = tr.startState.doc;
    const after = tr.newDoc;
    tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      // One adjacent UTF-16 unit on either side accounts for split or joined surrogate pairs.
      const left = fromA > 0 ? 1 : 0;
      const right = toA < before.length ? 1 : 0;
      bytes -= bytesIn(before, fromA - left, toA + right);
      bytes += bytesIn(after, fromB - left, toB + right);
    });
    return bytes;
  },
});
