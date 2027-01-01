import { history, undo } from '@codemirror/commands';
import { EditorSelection, EditorState, Text, type Extension } from '@codemirror/state';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { autoPairs } from '../components/editor/autoPairs';
import { diagnosticMarks, diagnosticPosition, setDiagnosticMarks } from '../components/editor/diagnosticMarks';
import type { EditorLanguageId } from '../components/editor/languageLoader';
import { createLiveFormatExtension } from '../components/editor/liveFormatExtension';
import { diskChange } from '../components/editor/useEditorDiskWatch';

if (typeof Range !== 'undefined' && !Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (typeof Range !== 'undefined' && !Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
}

afterEach(() => document.body.replaceChildren());

/** `|` marks the caret; two of them mark a selection. */
function open(marked: string, extension: Extension) {
  const parts = marked.split('|');
  const anchor = parts[0]!.length;
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: parts.join(''),
      selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
      extensions: [history(), EditorState.allowMultipleSelections.of(true), extension],
    }),
  });
  const shown = () => {
    const { from, to } = view.state.selection.main;
    const text = view.state.doc.toString();
    return from === to
      ? `${text.slice(0, from)}|${text.slice(from)}`
      : `${text.slice(0, from)}|${text.slice(from, to)}|${text.slice(to)}`;
  };
  const press = (key: string, mods: KeyboardEventInit = {}) =>
    runScopeHandlers(view, new KeyboardEvent('keydown', { key, ...mods }), 'editor');
  const type = (text: string) => {
    for (const ch of text) {
      const { from, to } = view.state.selection.main;
      const handled = view.state.facet(EditorView.inputHandler).some((run) =>
        run(view, from, to, ch, () => view.state.update(view.state.replaceSelection(ch))));
      if (!handled) view.dispatch({ ...view.state.replaceSelection(ch), userEvent: 'input.type' });
    }
  };
  return { view, shown, press, type };
}

describe('closing brackets and quotes', () => {
  const typed = (marked: string, text: string, language: EditorLanguageId = 'typescript') => {
    const editor = open(marked, autoPairs(language));
    editor.type(text);
    return editor.shown();
  };

  it('closes, types over and wraps', () => {
    expect(typed('f|', '(')).toBe('f(|)');
    expect(typed('f|', '(a[0])')).toBe('f(a[0])|');
    expect(typed('x = |', '"hi"')).toBe('x = "hi"|');
    expect(typed('|word|', '(')).toBe('(|word|)');
    expect(typed('|word|', '"')).toBe('"|word|"');
    expect(typed('a |', '{}')).toBe('a {}|');
  });

  it('stays out of the way', () => {
    expect(typed('|word', '(')).toBe('(|word');
    expect(typed('don|', "'t")).toBe("don't|");
    expect(typed('x = "abc|', '"')).toBe('x = "abc"|');
    expect(typed('"\\|', '"')).toBe('"\\"|');
    // A bracket that was there before is not typed over.
    expect(typed('f(|)', ')')).toBe('f()|)');
    expect(typed("&|", "'a", 'rust')).toBe("&'a|");
    expect(typed('{|', "'", 'json')).toBe("{'|");
    expect(typed('a,|', '"', 'plain')).toBe('a,"|');
    expect(typed('a |', '`', 'python')).toBe('a `|');
  });

  it('takes an untouched pair back with one key, and typing with one undo', () => {
    const editor = open('f|', autoPairs('typescript'));
    editor.type('(');
    expect(editor.press('Backspace')).toBe(true);
    expect(editor.shown()).toBe('f|');
    const existing = open('f(|)', autoPairs('typescript'));
    expect(existing.press('Backspace')).toBe(false);
    editor.type('("a")');
    undo(editor.view);
    expect(editor.view.state.doc.toString()).not.toContain('"');
  });

  it('serves every caret', () => {
    const { view, type } = open('a|', autoPairs('typescript'));
    view.dispatch({ changes: { from: 1, insert: '\nb\ncx' } });
    view.dispatch({ selection: EditorSelection.create([1, 3, 5].map((at) => EditorSelection.cursor(at))) });
    type('(1)');
    expect(view.state.doc.toString()).toBe('a(1)\nb(1)\nc(1)x');
    expect(view.state.selection.ranges.map((range) => range.head)).toEqual([4, 9, 14]);
  });
});

describe('keys beside hidden markers', () => {
  const live = () => createLiveFormatExtension(() => ({ openLinkHint: '' }) as never);
  const after = (marked: string, key: string, mods?: KeyboardEventInit) => {
    const editor = open(marked, live());
    const handled = editor.press(key, mods);
    return handled ? editor.shown() : null;
  };

  it('moves one visible character at a time', () => {
    expect(after('a |**bold** b', 'ArrowRight')).toBe('a **b|old** b');
    expect(after('a **bold|** b', 'ArrowRight')).toBe('a **bold** |b');
    expect(after('a **bold**| b', 'ArrowLeft')).toBe('a **bol|d** b');
    expect(after('a **b|old** b', 'ArrowLeft')).toBeNull();
    expect(after('see |[site](http://a.b) x', 'ArrowRight')).toBe('see [s|ite](http://a.b) x');
    // The last key of a line leaves the bold text, so that plain text can follow it.
    expect(after('a **bold|**', 'ArrowRight')).toBe('a **bold**|');
    expect(after('a |**bold** b', 'ArrowRight', { shiftKey: true })).toBe('a |**b|old** b');
    expect(after('a |**bold** b', 'ArrowRight', { ctrlKey: true })).toBe('a **bold|** b');
  });

  it('deletes what is seen and never half a marker', () => {
    // The caret stays outside, where the next letter is still plain.
    expect(after('a |**bold** b', 'Delete')).toBe('a |**old** b');
    expect(after('a **bold|** b', 'Delete')).toBe('a **bold|**b');
    expect(after('a **|bold** b', 'Backspace')).toBe('a**|bold** b');
    expect(after('a **b|** c', 'Backspace')).toBe('a | c');
    expect(after('a |~~**b**~~ c', 'Delete')).toBe('a | c');
    // With a visible neighbour the ordinary key does it.
    expect(after('a **b|old** c', 'Backspace')).toBeNull();
    expect(after('see [|a](http://a.b) x', 'Delete')).toBe('see | x');
    expect(after('a **bold|**', 'Delete')).toBe('a **bold|**');
    expect(after('a **bold|**\nnext', 'Delete')).toBe('a **bold|**next');
    expect(after('intro|\n# title', 'Delete')).toBe('intro|title');
    expect(after('|\n# title', 'Delete')).toBeNull();
    expect(after('plain| text', 'Delete')).toBeNull();
    expect(after('- |item', 'Backspace')).toBe('|item');
  });

  it('keeps the caret behind a hidden heading marker', () => {
    const editor = open('|intro\n# title\n```\n# code\n```', live());
    const select = (at: number) => editor.view.dispatch({ selection: { anchor: at }, userEvent: 'select' });
    select(6);
    expect(editor.view.state.selection.main.head).toBe(8);
    select(18);
    expect(editor.view.state.selection.main.head).toBe(18);
    expect(after('a\n# |title', 'Enter')).toBe('a\n\n# |title');
  });
});

describe('diagnostics in the text', () => {
  it('finds the character a column stands for', () => {
    const doc = Text.of(['{"名": x}', 'b: 🌱é "q', '']);
    // JSON columns count bytes: 名 takes three.
    expect(diagnosticPosition(doc, { line: 1, column: 9 }, 'json')).toBe(6);
    expect(diagnosticPosition(doc, { line: 1, column: 4 }, 'json')).toBe(2);
    expect(diagnosticPosition(doc, { line: 1, column: 99 }, 'json')).toBe(8);
    const second = doc.line(2);
    expect(doc.sliceString(diagnosticPosition(doc, { line: 2, column: 7 }, 'yaml'), second.to)).toBe('"q');
    expect(diagnosticPosition(doc, { line: 2, column: 99 }, 'yaml')).toBe(second.to);
    expect(diagnosticPosition(doc, { line: 9, column: 1 }, 'yaml')).toBe(doc.length);
  });

  it('underlines the word, the last character of a line, or marks an empty line', () => {
    const { view } = open('|key value\n\nend', diagnosticMarks);
    const mark = (at: number) => view.dispatch({
      effects: setDiagnosticMarks.of([{ at, severity: 'error', title: 'why' }]),
    });
    const text = () => view.dom.querySelector('.ov-cm-diag-error')?.textContent;
    mark(4);
    expect(text()).toBe('value');
    expect(view.dom.querySelector('.ov-cm-diag-error')).toHaveAttribute('title', 'why');
    view.dispatch({ changes: { from: 0, insert: 'my ' } });
    expect(text()).toBe('value');
    mark(12);
    expect(text()).toBe('e');
    mark(13);
    expect(view.dom.querySelector('.cm-line.ov-cm-diag-line-error')).not.toBeNull();
    view.dispatch({ effects: setDiagnosticMarks.of([]) });
    expect(view.dom.querySelector('[class*="ov-cm-diag"]')).toBeNull();
  });
});

describe('a file changed outside the editor', () => {
  const baseline = { size_bytes: 10, modified_unix_nanos: '1700000000123456700' };
  const status = { availability: 'available' as const, size_bytes: 10, modified_at: 1700000000123 };

  it('is told from the version that was opened or saved', () => {
    expect(diskChange(baseline, status)).toBeNull();
    expect(diskChange(baseline, { ...status, modified_at: 1700000000124 })).toBe('modified');
    expect(diskChange(baseline, { ...status, size_bytes: 11 })).toBe('modified');
    expect(diskChange(baseline, { ...status, availability: 'missing' })).toBe('missing');
  });

  it('is not claimed when nothing certain is known', () => {
    expect(diskChange(baseline, { ...status, availability: 'temporarily_unavailable', size_bytes: 99 })).toBeNull();
    expect(diskChange(baseline, { ...status, size_bytes: null })).toBeNull();
    expect(diskChange(baseline, { ...status, modified_at: null })).toBeNull();
    expect(diskChange({ size_bytes: 10 }, status)).toBeNull();
  });
});
