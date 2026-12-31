import { act } from '@testing-library/react';
import { Selection, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { noteEditorOf } from '../../components/canvas/blocks/RichTextEditor';
import { markdownToDoc } from '../../components/canvas/markdownToDoc';
import { docToMarkdown, docToText } from '../../components/canvas/noteDoc';
import { parseTextPayload } from '../../components/canvas/textPayload';

export function noteView(el: Element): EditorView {
  const view = noteEditorOf(el);
  if (!view) throw new Error('No note is being edited in this element');
  return view;
}

/** Text the way a key press or an input method hands it to the editor. */
export function typeInNote(el: Element, text: string): void {
  act(() => {
    const view = noteView(el);
    for (const ch of text) {
      const { from, to } = view.state.selection;
      const plain = () => view.state.tr.insertText(ch, from, to);
      if (!view.someProp('handleTextInput', (handle) => handle(view, from, to, ch, plain))) view.dispatch(plain());
    }
  });
}

/** Replaces everything in the note. */
export function writeNote(el: Element, text: string): void {
  act(() => {
    const view = noteView(el);
    const { doc, tr } = view.state;
    view.dispatch(tr.setSelection(TextSelection.between(Selection.atStart(doc).$from, Selection.atEnd(doc).$to)));
  });
  typeInNote(el, text);
}

/** Selects from the first character of `from` to the last of `to`; `from` alone puts the caret behind it. */
export function selectInNote(el: Element, from: string, to?: string): void {
  act(() => {
    const view = noteView(el);
    const find = (text: string) => {
      let found = -1;
      view.state.doc.descendants((node, pos) => {
        const at = found < 0 && node.isTextblock ? node.textContent.indexOf(text) : -1;
        if (at >= 0) found = pos + 1 + at;
      });
      if (found < 0) throw new Error(`Not in the note: ${text}`);
      return found;
    };
    const start = find(from);
    const selection = to === undefined
      ? TextSelection.create(view.state.doc, start + from.length)
      : TextSelection.create(view.state.doc, start, find(to) + to.length);
    view.dispatch(view.state.tr.setSelection(selection));
  });
}

/** The payload of a note with formats, written down as Markdown. */
export const noteJson = (markdown: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ doc: markdownToDoc(markdown), bg: 'default', ...extra });

export const plainOf = (payloadJson: string): string => docToText(parseTextPayload(payloadJson).doc);
export const markdownOf = (payloadJson: string): string =>
  docToMarkdown(parseTextPayload(payloadJson).doc, (id, alt) => `![${alt}](${id})`);
