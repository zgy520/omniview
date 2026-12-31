import { history, undo } from 'prosemirror-history';
import { EditorState, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';
import {
  activeFormats,
  insertDivider,
  insertImage,
  noteKeys,
  pasteDoc,
  pasteText,
  setAlign,
  setColor,
  setLineKind,
  toggleCode,
  toggleCodeBlock,
  toggleFormat,
  toggleHighlight,
  typedTrigger,
  withoutForeignImages,
} from '../components/canvas/blocks/noteCommands';
import { editorDoc, noteSchema, storedDoc } from '../components/canvas/blocks/noteSchema';
import { markdownToDoc } from '../components/canvas/markdownToDoc';
import { docToMarkdown, docToText, isSupportedDoc } from '../components/canvas/noteDoc';
import { DEFAULT_TEXT_STYLE } from '../components/canvas/textPayload';

/** A note from Markdown. `|` marks the caret, or both ends of the selection. */
function at(markdown: string): EditorState {
  let state = EditorState.create({ doc: editorDoc(markdownToDoc(markdown), DEFAULT_TEXT_STYLE), plugins: [history()] });
  const ends: number[] = [];
  for (;;) {
    let pos = -1;
    state.doc.descendants((node, start) => {
      if (pos < 0 && node.isText && node.text!.includes('|')) pos = start + node.text!.indexOf('|');
    });
    if (pos < 0) break;
    state = state.apply(state.tr.delete(pos, pos + 1).setMeta('addToHistory', false));
    ends.push(pos);
  }
  return state.apply(state.tr.setSelection(TextSelection.create(state.doc, ends[0] ?? 1, ends[1] ?? ends[0] ?? 1)));
}

function run(state: EditorState, ...commands: Command[]): EditorState {
  for (const command of commands) {
    command(state, (tr) => { state = state.apply(tr); });
    state.doc.check();
    expect(isSupportedDoc(storedDoc(state.doc).doc)).toBe(true);
  }
  return state;
}
const md = (state: EditorState) => docToMarkdown(storedDoc(state.doc).doc, (id) => `![](${id})`);
const text = (state: EditorState) => docToText(storedDoc(state.doc).doc);
const key = (name: string) => noteKeys[name]!;
const change = (state: EditorState, tr: Transaction | null) => (tr ? state.apply(tr) : state);
const write = (state: EditorState, value: string) => state.apply(state.tr.insertText(value));

describe('lines', () => {
  it('change their kind and back, keeping their formats', () => {
    const start = at('a **b|** c\nnext');
    const h2 = run(start, setLineKind('h2'));
    expect(md(h2)).toBe('## a **b** c\n\nnext');
    expect(activeFormats(h2)).toMatchObject({ h2: true, bold: true });
    expect(md(run(h2, setLineKind('todo')))).toBe('- [ ] a **b** c\n\nnext');
    expect(md(run(h2, setLineKind('todo'), setLineKind('todo')))).toBe('a **b** c\n\nnext');
    expect(md(run(h2, setLineKind('h2')))).toBe('a **b** c\n\nnext');
  });

  it('become one list and fall apart again', () => {
    const list = run(at('a|a\nb\nc|c\nd'), setLineKind('orderedList'));
    expect(md(list)).toBe('1. aa\n2. b\n3. cc\n\nd');
    expect(md(run(list, setLineKind('bulletList')))).toBe('- aa\n- b\n- cc\n\nd');
    expect(text(run(list, setLineKind('orderedList')))).toBe('aa\nb\ncc\nd');
    // Neighbours of the same kind are joined, others are not.
    expect(md(run(at('1. a\n\n2. c'.replace('\n\n', '\nb|\n')), setLineKind('orderedList')))).toBe('1. a\n2. b\n3. c');
    expect(text(run(at('- a\nb|'), setLineKind('orderedList')))).toBe('- a\n1. b');
  });

  it('leave a list alone, whatever stands around them', () => {
    expect(text(run(at('- one\n- two|\n- three'), setLineKind('todo')))).toBe('- one\n- [ ] two\n- three');
    expect(text(run(at('- one\n- two|\n- three'), setLineKind('orderedList')))).toBe('- one\n1. two\n- three');
    expect(text(run(at('- one\n    - two|\n        - deep\n    - three'), setLineKind('h1')))).toBe('- one\ntwo\n- deep\n- three');
    expect(text(run(at('- one\n    - t|wo\n- th|ree\n- four'), setLineKind('paragraph')))).toBe('- one\ntwo\nthree\n- four');
  });

  it('turn into code together and back into lines', () => {
    expect(md(run(at('- one\n- |two\n- three|\n- four'), toggleCodeBlock))).toBe('- one\n\n```\ntwo\nthree\n```\n\n- four');
    const code = run(at('x|\n\n**y**|\nz'), toggleCodeBlock);
    expect(md(code)).toBe('```\nx\n\ny\n```\n\nz');
    expect(text(run(code, toggleCodeBlock))).toBe('x\n\ny\nz');
    expect(md(run(at('|a\n---\nb|'), toggleCodeBlock))).toBe('```\na\n```\n\n---\n\n```\nb\n```');
  });

  it('do not include one a selection only reaches the start of', () => {
    const state = at('one\ntwo');
    const triple = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1, 6)));
    expect(md(run(triple, toggleFormat('bold')))).toBe('**one**\n\ntwo');
    expect(md(run(triple, setLineKind('h1')))).toBe('# one\n\ntwo');
  });

  it('are aligned one by one', () => {
    const state = run(at('- [ ] a\n- b|b\n\nc|'), setAlign('center'));
    expect(JSON.stringify(storedDoc(state.doc).doc.content.slice(1)).match(/center/g)).toHaveLength(3);
    expect(activeFormats(state).textAlign).toBe('center');
    expect(storedDoc(run(state, setAlign('left')).doc).json).not.toContain('align');
  });

  it('get a divider below without losing text', () => {
    expect(text(run(at('> quote|'), insertDivider))).toBe('quote\n---\n');
    expect(text(run(at('a\n|\nb'), insertDivider))).toBe('a\n---\n\nb');
    expect(text(run(at('- a\n- |'), insertDivider))).toBe('- a\n---\n');
  });
});

describe('formats', () => {
  it('apply to all of a selection before they are taken away', () => {
    const some = run(at('a |b **c**|'), toggleFormat('bold'));
    expect(md(some)).toBe('a **b c**');
    expect(md(run(some, toggleFormat('bold')))).toBe('a b c');
  });

  it('take in the line for a bare caret', () => {
    const red = (state: EditorState, value: string) => change(state, setColor(state, value));
    const colored = red(at('whole| line\nnext'), 'red');
    expect(storedDoc(colored.doc).doc.content[0]!.content).toEqual([{ type: 'text', text: 'whole line', marks: [{ type: 'color', attrs: { value: 'red' } }] }]);
    expect(storedDoc(red(colored, 'default').doc).json).not.toContain('color');
    const part = red(at('Hello |World|'), 'blue');
    const inside = part.apply(part.tr.setSelection(TextSelection.create(part.doc, 9)));
    expect(storedDoc(red(inside, 'green').doc).doc.content[0]!.content!.map((node) => node.text)).toEqual(['Hello ', 'World']);
    expect(md(run(at('mark| it'), toggleHighlight))).toBe('==mark it==');
    expect(md(run(at('mark| it'), toggleHighlight, toggleHighlight))).toBe('mark it');
  });

  it('go on in what is typed next, code until it is left', () => {
    let state = write(run(at('|'), toggleCode), 'foo');
    expect(activeFormats(state).code).toBe(true);
    state = write(run(state, toggleCode), ' bar');
    expect(md(state)).toBe('`foo` bar');
    expect(md(write(run(at('`foo|`'), key('ArrowRight')), 'x'))).toBe('`foo`x');
    // Several lines are a block of code.
    expect(md(run(at('|a\nb|'), toggleCode))).toBe('```\na\nb\n```');
  });
});

describe('keys', () => {
  it('Enter goes on with a line and ends an empty one', () => {
    expect(text(run(at('- [x] milk|'), key('Enter')))).toBe('- [x] milk\n- [ ] ');
    expect(text(run(at('- [x] milk|'), key('Enter'), key('Enter')))).toBe('- [x] milk\n');
    expect(md(run(at('- [ ] hello |**world**'), key('Enter')))).toBe('- [ ] hello \n- [ ] **world**');
    expect(md(run(at('# Head|Body'), key('Enter')))).toBe('# Head\n\nBody');
    expect(text(run(at('# |Head'), key('Enter')))).toBe('\nHead');
    expect(text(run(at('> said|'), key('Enter'), key('Enter')))).toBe('said\n');
    expect(text(run(at('\tFirst|Second'), key('Enter')))).toBe('\tFirst\n\tSecond');
    expect(text(run(at('\tx|'), key('Enter'), key('Enter')))).toBe('\tx\n');
    expect(storedDoc(run(run(at('mid|'), setAlign('center')), key('Enter')).doc).json.match(/center/g)).toHaveLength(2);
  });

  it('Enter in code keeps the indent, and the second one at the end leaves it', () => {
    const once = run(at('```\n  pass|\n```'), key('Enter'));
    expect(text(once)).toBe('  pass\n  ');
    expect(md(write(run(once, key('Enter')), 'after'))).toBe('```\n  pass\n```\n\nafter');
  });

  it('moves list items with what is below them', () => {
    const start = '- root\n- o|ne\n    - **child**\n- tw|o\n- end';
    const down = run(at(start), key('Tab'));
    expect(text(down)).toBe('- root\n    - one\n        - child\n    - two\n- end');
    expect(text(run(down, key('Shift-Tab')))).toBe('- root\n- one\n    - child\n- two\n- end');
    // Nothing above to go under: the key does nothing, and types no tab either.
    expect(text(run(at('- ro|ot'), key('Tab')))).toBe('- root');
    expect(text(run(at('- root\n- o|ne\n    - child\n- two'), key('Enter')))).toBe('- root\n- o\n- ne\n    - child\n- two');
  });

  it('takes a list item up one level at a time', () => {
    const nested = '1. parent\n    1. |**one**\n    2. two\n    3. three\n2. end';
    expect(text(run(at(nested), key('Backspace')))).toBe('1. parent\n2. one\n    1. two\n    2. three\n3. end');
    const empty = run(at('1. a\n    1. b|'), key('Enter'));
    expect(text(empty)).toBe('1. a\n    1. b\n    2. ');
    expect(text(run(empty, key('Enter')))).toBe('1. a\n    1. b\n2. ');
    expect(text(run(empty, key('Enter'), key('Enter')))).toBe('1. a\n    1. b\n');
  });

  it('Delete at the end of an item takes in the next one', () => {
    expect(text(run(at('- a\n    - alpha|\n    - beta'), key('Delete')))).toBe('- a\n    - alphabeta');
    expect(text(run(at('- a\n    - alpha|\n- beta\n- c'), key('Delete')))).toBe('- a\n    - alphabeta\n- c');
  });

  it('Backspace takes away what the line is, then joins it', () => {
    for (const line of ['# |x', '> |x', '- [ ] |x', '- |x']) expect(md(run(at(line), key('Backspace')))).toBe('x');
    expect(md(run(at('```\ncode\n```\n|para'), key('Backspace')))).toBe('```\ncodepara\n```');
    expect(text(run(at('a\n```\n|\n```'), key('Backspace')))).toBe('a\n');
  });

  it('indents plain lines with tabs', () => {
    expect(text(run(at('|x'), key('Tab')))).toBe('\tx');
    expect(text(run(at('    x|'), key('Shift-Tab')))).toBe('x');
    expect(text(run(at('x|'), key('Shift-Enter')))).toBe('x\n');
  });

  it('undoes a change of structure apart from the typing after it', () => {
    let state = run(at('1. a|'), key('Enter'), key('Tab'));
    state = state.apply(state.tr.insertText('child').setMeta('test', true));
    expect(text(state)).toBe('1. a\n    1. child');
    state = run(state, undo);
    expect(text(state)).not.toContain('child');
  });
});

describe('typing at the start of a line', () => {
  it.each([
    ['# ', 'h1'], ['## ', 'h2'], ['### ', 'h3'], ['> ', 'quote'], ['- ', 'ul'], ['* ', 'ul'], ['1. ', 'ol'], ['1、', 'ol'],
    ['[] ', 'todo'], ['【】 ', 'todo'], ['- [ ] ', 'todo'], ['```py ', 'codeBlock'],
  ])('%s gives it a kind', (typed, kind) => {
    const state = at('before\n|');
    const next = change(write(state, typed.slice(0, -1)), typedTrigger(write(state, typed.slice(0, -1)), typed));
    next.doc.check();
    expect(activeFormats(next)).toMatchObject({ [kind]: true });
    expect(text(next).startsWith('before\n')).toBe(true);
    expect(next.selection.$from.parent.content.size).toBe(0);
  });

  it('leaves marks within a line and in code as they are', () => {
    for (const typed of ['**x**', '==x==', 'a # ', '#']) expect(typedTrigger(at('|'), typed)).toBeNull();
    expect(typedTrigger(at('```\n|\n```'), '# ')).toBeNull();
    expect(text(change(at('--|'), typedTrigger(at('--|'), '---')))).toBe('---\n');
  });
});

describe('pasting', () => {
  const pasted = (note: string, value: string) => {
    const state = at(note);
    const next = state.apply(pasteText(state.tr, value));
    next.doc.check();
    return next;
  };
  const rich = (note: string, value: string) => {
    const state = at(note);
    const next = state.apply(pasteDoc(state.tr, markdownToDoc(value)));
    next.doc.check();
    expect(isSupportedDoc(storedDoc(next.doc).doc)).toBe(true);
    return next;
  };

  it('keeps every line, and items within their list', () => {
    expect(text(pasted('a|b **cd** ef\nlast', '1\n\n2'))).toBe('a1\n\n2b cd ef\nlast');
    expect(md(pasted('a|b **cd**', '1\n2'))).toBe('a1\n\n2b **cd**');
    expect(text(pasted('- one|\n- two', 'P1\nP2'))).toBe('- oneP1\n- P2\n- two');
    expect(text(pasted('1. parent\n    - before|after\n    - next\n2. end', 'A\nB')))
      .toBe('1. parent\n    - beforeA\n    - Bafter\n    - next\n2. end');
    expect(text(pasted('```\nlet a;|\nlet b;\n```', '\nx\n  y'))).toBe('let a;\nx\n  y\nlet b;');
    expect(text(pasted('- [ ] todo| item', '1\n2'))).toBe('- [ ] todo1\n2 item');
    expect(text(write(pasted('- on|e', 'A\nB'), '^'))).toBe('- onA\n- B^e');
  });

  it('puts formats in the line, and blocks between', () => {
    expect(md(rich('before |after', '**HOT** '))).toBe('before **HOT** after');
    expect(md(rich('start |end', '**First**\n# Second\nLast '))).toBe('start **First**\n\n# Second\n\nLast end');
    expect(md(rich('|', '# T\n- [ ] a\n- b'))).toBe('# T\n\n- [ ] a\n\n- b');
    expect(text(rich('x|y', '```\ncode\n```'))).toBe('x\ncode\ny');
  });

  it('takes no pictures of other pages', () => {
    const state = at('a|');
    const withPicture = state.apply(insertImage(state.tr, 'mine', 3));
    expect(text(withPicture)).toBe('a\n');
    const slice = withPicture.doc.slice(0, withPicture.doc.content.size);
    expect(withoutForeignImages(slice, new Set(['mine']))).toBe(slice);
    const kept = withoutForeignImages(slice, new Set());
    expect(kept.content.textBetween(0, kept.content.size)).toBe('a');
    kept.content.descendants((node) => expect(node.type).not.toBe(noteSchema.nodes.image));
  });
});
