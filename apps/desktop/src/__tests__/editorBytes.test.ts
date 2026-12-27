import { EditorState } from '@codemirror/state';
import { describe, expect, it, vi } from 'vitest';
import { editorBytes } from '../components/editor/editorBytes';

describe('normalized editor byte count', () => {
  it('matches UTF-8 across simultaneous edits, line breaks and split surrogate pairs', () => {
    const encoder = new TextEncoder();
    let state = EditorState.create({ doc: '中🌱\r\nA'.repeat(150), extensions: [editorBytes] });
    const check = () => expect(state.field(editorBytes)).toBe(encoder.encode(state.doc.toString()).length);
    check();
    state = state.update({ changes: [{ from: 2, insert: 'x' }, { from: 5, insert: '\r\n' }] }).state;
    check();
    state = state.update({ changes: { from: 2, to: 3 } }).state;
    check();
    for (let i = 0; i < 180; i++) {
      const from = (i * 47) % state.doc.length;
      const to = Math.min(state.doc.length, from + (i % 7));
      const insert = ['🧑‍💻', 'e\u0301', '\n换行\n', '', '\ud800', '\udc00'][i % 6];
      state = state.update({ changes: { from, to, insert } }).state;
      check();
    }
  });

  it('does no scan on selection and reads at most the removed range plus two neighbors', () => {
    const state = EditorState.create({ doc: 'sample\n'.repeat(20_000), extensions: [editorBytes] });
    const read = vi.spyOn(state.doc, 'iterRange');
    try {
      const moved = state.update({ selection: { anchor: 5000 } }).state;
      expect(moved.field(editorBytes)).toBe(140000);
      expect(read).not.toHaveBeenCalled();
      const edited = moved.update({ changes: { from: 5000, to: 5001, insert: '中' } }).state;
      expect(edited.field(editorBytes)).toBe(140002);
      expect(read.mock.calls).toEqual([[4999, 5002]]);
    } finally {
      read.mockRestore();
    }
  });
});
